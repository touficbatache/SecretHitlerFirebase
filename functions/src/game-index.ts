/**
 * Each player's list of games, for the Game history page: `userGames/<uid>/<createdAt>-<code>`
 * holds the few facts the page shows about one game. Opening the page reads this player's list,
 * and not every game ever played.
 *
 * Every write to a game rewrites its entries in full (see commitGame), so they can't drift away
 * from it. The database rules grant clients no access to this node: the API reads it for them.
 *
 * Once a game is over, each player's entry also has their own `team`: with the winner, which is in
 * `subStatus`, the app counts their wins. The entries from before that get it when their player's
 * list is read (see _addTeams).
 */
import * as admin from "firebase-admin"

import * as constants from "./constants"
import { acquireGameLock, assertLockHeld, GameLock, releaseGameLock } from "./handlers/game-lock"
import { ChamberStatus, ChamberSubStatus, GameVisibility } from "./objects"

import Reference = admin.database.Reference

/** "unknown" if the game doesn't say, such as a damaged one. */
export type Team = "liberal" | "fascist" | "unknown"

export interface GameInfo {
  code: string
  createdAt: number
  playerCount: number
  startedAt: number
  visibility: GameVisibility
  status: ChamberStatus
  subStatus: ChamberSubStatus
  /** True once the game is no longer in ongoingGames: its code may be another game's by now. */
  archived?: boolean
  /** The team this player was in. Only once the game is over. Hitler is a fascist. */
  team?: Team
}

/** An entry as stored, with the `rev` of the game it was made from (0 if the game has none). */
type GameEntry = GameInfo & { rev: number }

/** How many games are read at the same time to complete the index (see _fillIndex and _addTeams). */
const FILL_BATCH_SIZE: number = 20

/**
 * The writes, by path from the root, that bring the index up to date when a game changes from
 * `before` to `after`: an entry for each of its players, and none for those who left.
 *
 * Part of every write to a game, so it never throws, nor returns anything the database refuses,
 * whatever an old game holds or lacks: that would block the game's moves.
 */
export function indexChanges(gameCode: string, before: any, after: any): Record<string, unknown> {
  const key: string = gameKey(gameCode, after)
  return Object.fromEntries([
    ...playerIds(before).map((id: string) => [_entryPath(id, key), null]),
    ...playerIds(after).map((id: string) => [_entryPath(id, key), _entry(gameCode, after, id)]),
  ])
}

/**
 * The writes that mark a game as archived in its players' lists. Each entry is written whole: it
 * then says what it should even if it was missing.
 */
export function archivedIndexChanges(gameCode: string, game: any): Record<string, unknown> {
  return Object.fromEntries(
    playerIds(game).map((id: string) => [
      _entryPath(id, gameKey(gameCode, game)),
      { ..._entry(gameCode, game, id), archived: true },
    ]),
  )
}

/**
 * Whether every game is in its players' lists. Until then, a list may lack the games from before
 * the index, and only gamesOfPlayer, which also fills it, gives them all.
 */
export async function isIndexFilled(): Promise<boolean> {
  return (await _ref(constants.DATABASE_NODE_USER_GAMES_FILLED).get()).exists()
}

/** The games this player is in, newest first. */
export async function gamesOfPlayer(userId: string): Promise<GameInfo[]> {
  // Read before the entries, and not at the same time: once it's there, the entries are too
  const isFilled: boolean = await isIndexFilled()
  const entries: GameEntry[] = isFilled
    ? await _addTeams(
        userId,
        (await _ref(constants.DATABASE_NODE_USER_GAMES).child(userId).get()).val() ?? {},
      )
    : await _entriesFromEveryGame(userId)

  return entries
    .map(_info)
    .sort((a: GameInfo, b: GameInfo) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

/**
 * This player's entries, made from every game, for as long as the games from before the index
 * aren't all in it. Adds them on the way: normally, only the first call ever gets here.
 */
async function _entriesFromEveryGame(userId: string): Promise<GameEntry[]> {
  const games: Record<string, any> =
    (await _ref(constants.DATABASE_NODE_ONGOING_GAMES).get()).val() ?? {}
  try {
    await _fillIndex(games)
  } catch (err: any) {
    // The player still gets their games, and the next call tries again
    console.error("Filling the index of games failed", err)
  }
  return Object.entries(games)
    .filter(([, game]: [string, any]) => playerIds(game).includes(userId))
    .map(([code, game]: [string, any]) => _entry(code, game, userId))
}

/**
 * This player's entries, with their team in the games that ended before entries had one. It is
 * read from each of those games and saved, so normally only once. If that fails, the entry is
 * returned without a team, and the next call tries again.
 */
async function _addTeams(userId: string, entries: Record<string, GameEntry>): Promise<GameEntry[]> {
  const result: Record<string, GameEntry> = { ...entries }
  const missing: string[] = Object.keys(entries).filter(
    (key: string) => _isOver(entries[key]) && entries[key].team === undefined,
  )
  for (let i: number = 0; i < missing.length; i += FILL_BATCH_SIZE) {
    await Promise.all(
      missing.slice(i, i + FILL_BATCH_SIZE).map(async (key: string) => {
        try {
          const team: Team = teamOf(await _storedGame(key, entries[key]), userId)
          result[key] = { ...entries[key], team }
          // Not a plain write: a merge may have just moved this entry to another account
          await _ref(_entryPath(userId, key)).transaction((entry: GameEntry | null) =>
            entry === null ? null : { ...entry, team },
          )
        } catch (err: any) {
          console.error("Adding a player's team to their list of games failed", err)
        }
      }),
    )
  }
  return Object.values(result)
}

/** What is needed of the game an entry is about, wherever it is by now. */
async function _storedGame(key: string, { code }: GameEntry): Promise<any> {
  // In this order: a game that is archived in the meantime is then found in the archive
  const ongoing: Reference = _ref(constants.DATABASE_NODE_ONGOING_GAMES).child(code)
  const [createdAt, players] = await Promise.all(
    [constants.DATABASE_NODE_CREATED_AT, constants.DATABASE_NODE_PLAYERS].map((node: string) =>
      ongoing.child(node).get(),
    ),
  )
  // Its code may be another game's by now
  if (
    players.exists() &&
    gameKey(code, { [constants.DATABASE_NODE_CREATED_AT]: createdAt.val() }) === key
  ) {
    return { [constants.DATABASE_NODE_PLAYERS]: players.val() }
  }
  const archived: Reference = _ref(constants.DATABASE_NODE_ARCHIVED_GAMES).child(key)
  return {
    [constants.DATABASE_NODE_PLAYERS]: (
      await archived.child(constants.DATABASE_NODE_PLAYERS).get()
    ).val(),
  }
}

/**
 * Adds the games that aren't in the index yet, then notes that it's complete, only if every one
 * of them was added. Otherwise the next call carries on with those that are left.
 */
async function _fillIndex(games: Record<string, any>): Promise<void> {
  const index: any = (await _ref(constants.DATABASE_NODE_USER_GAMES).get()).val() ?? {}
  const missing: string[] = Object.keys(games).filter(
    (code: string) => !_isIndexed(code, games[code], index),
  )
  let allAdded: boolean = true
  for (let i: number = 0; i < missing.length; i += FILL_BATCH_SIZE) {
    const added: boolean[] = await Promise.all(
      missing.slice(i, i + FILL_BATCH_SIZE).map(_addToIndex),
    )
    allAdded &&= added.every(Boolean)
  }
  if (allAdded) await _ref(constants.DATABASE_NODE_USER_GAMES_FILLED).set(true)
}

/** Whether the index holds this version of the game, for each of its players. */
function _isIndexed(gameCode: string, game: any, index: any): boolean {
  const key: string = gameKey(gameCode, game)
  return (
    game[constants.DATABASE_NODE_UPDATED_AT] !== undefined &&
    playerIds(game).every((id: string) => index[id]?.[key]?.rev === _rev(game))
  )
}

/**
 * Adds a game from before the index. Returns whether that's done.
 *
 * The game is read again while holding its lock: it may have changed since all of them were read.
 * An entry made from that older read could undo the one a move has just written, for good if the
 * game is over by now, or bring back a lobby that was closed. Only the first save of a new lobby
 * doesn't take the lock (see newGame), and its entry says the same as the one made here.
 */
async function _addToIndex(gameCode: string): Promise<boolean> {
  // A busy game is left for the next call, rather than making the player wait for it
  const lock: GameLock | undefined = await acquireGameLock(gameCode, async () => true)
  if (lock === undefined) return false
  try {
    const game: any = (
      await _ref(constants.DATABASE_NODE_ONGOING_GAMES).child(gameCode).get()
    ).val()
    if (game === null) return true

    const updates: Record<string, unknown> = indexChanges(gameCode, {}, game)
    const updatedAt: unknown =
      game[constants.DATABASE_NODE_STARTED_AT] ?? game[constants.DATABASE_NODE_CREATED_AT]
    if (game[constants.DATABASE_NODE_UPDATED_AT] === undefined && updatedAt !== undefined) {
      updates[
        `${constants.DATABASE_NODE_ONGOING_GAMES}/${gameCode}/${constants.DATABASE_NODE_UPDATED_AT}`
      ] = updatedAt
    }
    assertLockHeld({ gameCode, ...lock })
    await admin.database().ref().update(updates)
    return true
  } catch (err: any) {
    console.error("Adding a game to the index failed", err)
    return false
  } finally {
    await releaseGameLock(gameCode, lock.token).catch((err: any) =>
      console.error("Failed to release a game lock", err),
    )
  }
}

/** What `userId`'s list says of this game. */
function _entry(gameCode: string, game: any, userId: string): GameEntry {
  const entry: Record<string, unknown> = {
    code: gameCode,
    rev: _rev(game),
    createdAt: game[constants.DATABASE_NODE_CREATED_AT],
    playerCount: _players(game).length,
    startedAt: game[constants.DATABASE_NODE_STARTED_AT],
    visibility: game[constants.DATABASE_NODE_VISIBILITY],
    status: game[constants.DATABASE_NODE_STATUS],
    subStatus: game[constants.DATABASE_NODE_SUB_STATUS],
    // Not before the end: nothing but the player's own view says it until then
    team: _isOver({ status: game[constants.DATABASE_NODE_STATUS] })
      ? teamOf(game, userId)
      : undefined,
  }
  // The database refuses undefined values, and an old game may lack any of these
  return Object.fromEntries(
    Object.entries(entry).filter(([, value]: [string, unknown]) => value != null),
  ) as unknown as GameEntry
}

function _isOver({ status }: Pick<GameInfo, "status">): boolean {
  return (status as unknown) === ChamberStatus[ChamberStatus.gameEnded]
}

/** The team this player was in, in a game as stored. */
export function teamOf(game: any, userId: string): Team {
  const role: unknown = _players(game).find(
    (player: any) => player?.[constants.DATABASE_NODE_ID] === userId,
  )?.[constants.DATABASE_NODE_ROLE]
  if (role === "liberal") return "liberal"
  return role === "fascist" || role === "hitler" ? "fascist" : "unknown"
}

/** An entry as the app gets it. */
function _info(entry: GameEntry): GameInfo {
  const info: GameInfo & { rev?: number } = { ...entry }
  delete info.rev
  return info
}

/** With the time of creation, so that a later game with the same code gets its own key. */
export function gameKey(gameCode: string, game: any): string {
  const createdAt: unknown = game[constants.DATABASE_NODE_CREATED_AT]
  return `${Number.isInteger(createdAt) ? createdAt : 0}-${gameCode}`
}

function _entryPath(userId: string, key: string): string {
  return `${constants.DATABASE_NODE_USER_GAMES}/${userId}/${key}`
}

function _rev(game: any): number {
  return game[constants.DATABASE_NODE_REV] ?? 0
}

/** The players, whether `game` is as stored (by key) or as `getGameData` returns it (a list). */
function _players(game: any): any[] {
  return Object.values(game[constants.DATABASE_NODE_PLAYERS] ?? {})
}

/** The ids that can be part of a database path: all of them, unless the game is damaged. */
export function playerIds(game: any): string[] {
  return _players(game)
    .map((player: any) => player?.[constants.DATABASE_NODE_ID])
    .filter((id: unknown) => typeof id === "string" && /^[^.#$/[\]]+$/.test(id))
}

function _ref(path: string): Reference {
  return admin.database().ref(path)
}
