import * as admin from "firebase-admin"

import * as constants from "./constants"
import { indexChanges } from "./game-index"
import { assertLockHeld, GameLockContext } from "./handlers/game-lock"
import { playerViews } from "./player-views"

/**
 * Saves changes to a game. Every write to a game goes through here or deleteGame, because each
 * one must also rewrite what every player sees (see player-views.ts), and the game's entry in
 * their Game history (see game-index.ts). It's all one atomic write: a player never sees a phase
 * without the cards that go with it.
 *
 * Both are rewritten in full from the game each time, so they can't drift away from it.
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
  const views: Record<string, unknown> = playerViews(changedGame)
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
      ...indexChanges(gameCode, game, changedGame),
      ...extra,
    })
}

/**
 * Removes a game, and everything stored about it elsewhere. Only for a lobby whose players were
 * removed first: that write takes it out of their Game history (see unJoinGame).
 */
export async function deleteGame(lock: GameLockContext, gameCode: string): Promise<void> {
  assertLockHeld(lock)
  await admin
    .database()
    .ref()
    .update({
      [`${constants.DATABASE_NODE_ONGOING_GAMES}/${gameCode}`]: null,
      [`${constants.DATABASE_NODE_PLAYER_VIEWS}/${gameCode}`]: null,
      [`${constants.DATABASE_NODE_ACTION_RECEIPTS}/${gameCode}`]: null,
    })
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
