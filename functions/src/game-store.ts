import * as admin from "firebase-admin"

import * as constants from "./constants"
import { archivedIndexChanges, gameKey, indexChanges, playerIds } from "./game-index"
import { decodeGameData } from "./handlers/game-data-handler"
import { assertLockHeld, GameLockContext } from "./handlers/game-lock"
import { ChamberStatus } from "./objects"
import { archivedViews, playerViews, spectatorView } from "./player-views"

/**
 * Saves changes to a game. Every write to a game goes through this file, because each one must
 * also rewrite what every player sees, and the spectators if there may be some (see
 * player-views.ts), and the game's entry in the players' Game history (see game-index.ts). It's
 * all one atomic write: a player never sees a phase without the cards that go with it.
 *
 * All of it is rewritten in full from the game each time, so it can't drift away from it.
 *
 * @param lock the request's lock on the game: nothing is written if it has expired. Undefined
 *   only for a game that nobody else knows about yet.
 * @param game the game before the changes, as `getGameData` returns it.
 * @param changes new values by path in the game ("players/0/isExecuted"). Null removes a value.
 * @param extra other values to write at the same time, by path from the root.
 */
export async function commitGame(
  lock: GameLockContext | undefined,
  gameCode: string,
  game: any,
  changes: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const allChanges: Record<string, unknown> = {
    ...changes,
    [constants.DATABASE_NODE_REV]: (game[constants.DATABASE_NODE_REV] ?? 0) + 1,
    [constants.DATABASE_NODE_UPDATED_AT]: Date.now(),
  }
  const changedGame: any = withChanges(game, allChanges)
  const views: Record<string, unknown> = playerViews(changedGame, gameCode)
  const forSpectators: Record<string, unknown> | null = spectatorView(changedGame, gameCode)
  const gamePath: string = `${constants.DATABASE_NODE_ONGOING_GAMES}/${gameCode}`

  if (lock !== undefined) assertLockHeld(lock)
  await admin
    .database()
    .ref()
    .update({
      ...Object.fromEntries(
        Object.entries(allChanges).map(([path, value]: [string, unknown]) => [
          `${gamePath}/${path}`,
          value,
        ]),
      ),
      [`${constants.DATABASE_NODE_PLAYER_VIEWS}/${gameCode}`]: views,
      // Null unless the game can be watched, so making it private cuts the spectators off at once
      [`${constants.DATABASE_NODE_SPECTATOR_VIEWS}/${gameCode}`]: forSpectators,
      // Nor can they open the game later
      ...(forSpectators === null
        ? { [`${constants.DATABASE_NODE_WATCHERS}/${gameCode}`]: null }
        : {}),
      ...indexChanges(gameCode, game, changedGame),
      ...extra,
    })
}

/**
 * Closes a lobby for everyone in it. Clients see the empty player list from the first write and
 * leave, then the game goes. Nothing can join in between: requests on a game run one at a time.
 *
 * @param reason if nobody asked for it, why: its players find it where an archived game would be,
 * even those whose phone was asleep. The game's task removes it later (see checkGame).
 */
export async function closeLobby(
  lock: GameLockContext,
  gameCode: string,
  game: any,
  reason?: "inactive",
): Promise<void> {
  const changes: Record<string, unknown> = {
    [constants.DATABASE_NODE_PLAYERS]: null,
    // Marked in the same write: if this request ends here, the next one on the game deletes it
    [constants.DATABASE_NODE_STATUS]: ChamberStatus[ChamberStatus.deleted],
  }
  const note: Record<string, unknown> = {
    [constants.DATABASE_NODE_STATUS]: ChamberStatus[ChamberStatus.deleted],
    [constants.DATABASE_NODE_CLOSED_REASON]: reason,
    [constants.DATABASE_NODE_CLOSED_AT]: Date.now(),
  }
  const notes: Record<string, unknown> =
    reason === undefined
      ? {}
      : Object.fromEntries(
          playerIds(game).map((id: string) => [
            `${constants.DATABASE_NODE_ARCHIVED_VIEWS}/${gameKey(gameCode, game)}/${id}`,
            note,
          ]),
        )
  // The link goes with the first write. Until then this lobby is still the next one, and nobody can
  // make another: once they can, there is nothing left here to remove.
  const unlinked: Record<string, null> = await _linksTo(gameCode, game)
  await commitGame(lock, gameCode, game, changes, { ...notes, ...unlinked })
  await deleteGame(lock, gameCode)
}

/** The writes that make a finished game forget the lobby that was to follow it, if this is the one. */
async function _linksTo(gameCode: string, lobby: any): Promise<Record<string, null>> {
  const previous: string | undefined = lobby[constants.DATABASE_NODE_PREVIOUS_GAME]
  if (previous === undefined) return {}
  const gamePath: string = `${constants.DATABASE_NODE_ARCHIVED_GAMES}/${previous}`
  const viewsPath: string = `${constants.DATABASE_NODE_ARCHIVED_VIEWS}/${previous}`
  const [code, views]: any[] = await Promise.all(
    [`${gamePath}/${constants.DATABASE_NODE_NEXT_GAME_CODE}`, viewsPath].map(async (path: string) =>
      (await admin.database().ref(path).get()).val(),
    ),
  )
  // Its players may have been given another lobby, if this one could never be saved in the game
  if (code !== gameCode) return {}
  return Object.fromEntries(
    [
      gamePath,
      ...Object.entries<any>(views ?? {})
        .filter(([, view]: [string, any]) => view[constants.DATABASE_NODE_NEXT_GAME_CODE] === code)
        .map(([id]: [string, any]) => `${viewsPath}/${id}`),
    ].map((path: string) => [`${path}/${constants.DATABASE_NODE_NEXT_GAME_CODE}`, null]),
  )
}

/**
 * Removes a game, and everything stored about it elsewhere. Only for a lobby whose players were
 * removed first: that write takes it out of their Game history (see closeLobby).
 */
export async function deleteGame(lock: GameLockContext, gameCode: string): Promise<void> {
  assertLockHeld(lock)
  await admin.database().ref().update(_removal(gameCode))
}

/**
 * Moves a started game out of the way, which frees its code. A copy stays in `archivedGames`, and
 * the game stays in its players' Game history, where they can still open it: what each of them may
 * see goes to `archivedViews`. All in one write: it's never in neither place.
 *
 * @param snapshot the game as stored, to copy it exactly.
 */
export async function archiveGame(
  lock: GameLockContext,
  gameCode: string,
  snapshot: admin.database.DataSnapshot,
): Promise<void> {
  const watchers: any = (
    await admin.database().ref(`${constants.DATABASE_NODE_WATCHERS}/${gameCode}`).get()
  ).val()
  assertLockHeld(lock)
  await admin
    .database()
    .ref()
    // exportVal() keeps the priorities, which val() leaves out
    .update(archiveChanges(gameCode, snapshot.val(), snapshot.exportVal(), watchers))
}

/**
 * The writes, by path from the root, that archive a game.
 *
 * @param game the game as stored. It is changed.
 * @param copy the same, to be kept as it is.
 * @param watchers what is stored in `watchers` for this game.
 */
export function archiveChanges(
  gameCode: string,
  game: any,
  copy: unknown,
  watchers: Record<string, unknown> | null,
): Record<string, unknown> {
  const key: string = gameKey(gameCode, game)
  const history: Record<string, unknown> = archivedIndexChanges(gameCode, game)
  const views: Record<string, unknown> = archivedViews(
    decodeGameData(game),
    gameCode,
    Object.keys(watchers ?? {}),
  )
  return {
    [`${constants.DATABASE_NODE_ARCHIVED_GAMES}/${key}`]: copy,
    [`${constants.DATABASE_NODE_ARCHIVED_VIEWS}/${key}`]: views,
    ...history,
    ..._removal(gameCode),
  }
}

/** The writes that remove a game and what is stored about it under its code. */
function _removal(gameCode: string): Record<string, null> {
  return {
    [`${constants.DATABASE_NODE_ONGOING_GAMES}/${gameCode}`]: null,
    [`${constants.DATABASE_NODE_PLAYER_VIEWS}/${gameCode}`]: null,
    [`${constants.DATABASE_NODE_SPECTATOR_VIEWS}/${gameCode}`]: null,
    [`${constants.DATABASE_NODE_WATCHERS}/${gameCode}`]: null,
    [`${constants.DATABASE_NODE_REACTIONS}/${gameCode}`]: null,
    [`${constants.DATABASE_NODE_ACTION_RECEIPTS}/${gameCode}`]: null,
  }
}

/** The game once `changes` are saved, in the shape `getGameData` returns. `game` isn't changed. */
export function withChanges(game: any, changes: Record<string, unknown>): any {
  const result: any = _asTree(game)
  for (const [path, value] of Object.entries(changes)) {
    const keys: string[] = path.split("/")
    const last: string = keys.pop() as string
    let node: any = result
    for (const key of keys) {
      node[key] = _asTree(node[key])
      node = node[key]
    }
    if (value === null || value === undefined) delete node[last]
    else node[last] = value
  }
  for (const list of [constants.DATABASE_NODE_PLAYERS, constants.DATABASE_NODE_SESSIONS]) {
    if (result[list] !== undefined) result[list] = Object.values(result[list])
  }
  return result
}

/** A copy with its keys as the database has them: a list's are its indexes. */
function _asTree(node: any): any {
  return typeof node === "object" && node !== null ? { ...node } : {}
}
