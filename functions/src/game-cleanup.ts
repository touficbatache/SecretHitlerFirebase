/**
 * Takes the games that are over or abandoned out of the way, which frees their codes. A lobby that
 * never started is closed, and any other game moves to `archivedGames`.
 *
 * A finished game is archived as soon as it ends (see _save in gameplay-controller.ts). The others
 * each have one Google Cloud task (see game-tasks.ts), which wakes up when the game could have been
 * left alone for long enough, and looks at it with checkGame. As a backstop, each new game also
 * removes a few that a task or a move that failed left behind.
 */
import * as admin from "firebase-admin"

import * as constants from "./constants"
import { gameKey } from "./game-index"
import { archiveGame, closeLobby } from "./game-store"
import { decodeGameData } from "./handlers/game-data-handler"
import { acquireGameLock, GameLock, GameLockContext, releaseGameLock } from "./handlers/game-lock"
import { ChamberStatus } from "./objects"

import Reference = admin.database.Reference

/** How long after someone last joined or left a lobby is closed, even with players still in it. */
export const LOBBY_MAX_IDLE_MS: number = 60 * 60 * 1000

/** How long after its last move a game that wasn't finished is archived. */
export const GAME_MAX_IDLE_MS: number = 48 * 60 * 60 * 1000

/** How long the players of a lobby that was closed can still be told why. */
export const CLOSED_NOTE_MS: number = 48 * 60 * 60 * 1000

/** When to look again at a game that a request is working on. */
const BUSY_GAME_RETRY_MS: number = 60 * 1000

/** How many games one new game removes at most, so that creating it stays quick. */
export const MAX_GAMES_PER_CLEANUP: number = 5

/** How many are read to find them: some are games in progress, which stay longer than a lobby. */
const MAX_GAMES_READ: number = 25

/** How long the player creating a game waits for this. What isn't done is left for later. */
export const CLEANUP_MAX_MS: number = 3_000

/**
 * Removes the few games that have been left alone the longest, if that's long enough. Never throws
 * nor waits long: the caller has a new game to answer with, whatever happens here.
 */
export async function cleanUpOldGames(): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timeout: Promise<never> = new Promise<never>((_: unknown, reject: (err: Error) => void) => {
    timer = setTimeout(
      () => reject(new Error("Cleaning up old games took too long")),
      CLEANUP_MAX_MS,
    )
  })
  try {
    await Promise.race([_removeOldGames(), timeout])
  } catch (err: any) {
    console.error("Cleaning up old games failed", err)
  } finally {
    clearTimeout(timer)
  }
}

async function _removeOldGames(): Promise<void> {
  // A game without `updatedAt` isn't in this range: nobody knows how old it is, so it stays.
  // once() and not get(): where the index on updatedAt is missing (functions deployed before the
  // rules, or the emulator), get() fails, while once() logs a warning and downloads every game.
  const idleGames: admin.database.DataSnapshot = await _gamesRef()
    .orderByChild(constants.DATABASE_NODE_UPDATED_AT)
    .startAt(1)
    .endAt(Date.now() - LOBBY_MAX_IDLE_MS)
    .limitToFirst(MAX_GAMES_READ)
    .once("value")

  // The games themselves are the list of what to clean up, so a game that is gone can't stay in it
  const gameCodes: string[] = Object.entries<any>(idleGames.val() ?? {})
    .filter(([, game]: [string, any]) => _timeLeft(game) <= 0)
    .sort(([, a]: [string, any], [, b]: [string, any]) => _lastChange(a) - _lastChange(b))
    .slice(0, MAX_GAMES_PER_CLEANUP)
    .map(([gameCode]: [string, any]) => gameCode)
  await Promise.all(
    gameCodes.map((gameCode: string) =>
      // One that fails doesn't keep the others from being removed
      _removeIfIdle(gameCode).catch((err: any) =>
        console.error("Removing an old game failed", err),
      ),
    ),
  )
}

/**
 * What a game's task does when it wakes up: closes or archives the game if it was left alone for
 * long enough. Returns in how many milliseconds to look again, or undefined if there is nothing
 * left to do. Doing it twice is harmless.
 */
export async function checkGame(gameCode: string, createdAt: number): Promise<number | undefined> {
  const key: string = `${createdAt}-${gameCode}`
  const timeLeft: number | undefined = await _removeIfIdle(gameCode, key)
  if (timeLeft !== undefined) return timeLeft

  // The game is gone. If its lobby was closed, the note about it goes too once it's old.
  const views: Reference = admin.database().ref(`${constants.DATABASE_NODE_ARCHIVED_VIEWS}/${key}`)
  const [note]: any[] = Object.values((await views.get()).val() ?? {})
  const closedAt: unknown = note?.[constants.DATABASE_NODE_CLOSED_AT]
  if (typeof closedAt !== "number") return undefined
  const noteTimeLeft: number = closedAt + CLOSED_NOTE_MS - Date.now()
  if (noteTimeLeft > 0) return noteTimeLeft
  await views.remove()
  return undefined
}

/**
 * Closes or archives a game that was left alone for long enough. Returns undefined if it's gone,
 * and otherwise how many milliseconds it still has.
 *
 * @param key only this game, and not another one that has its code by now.
 */
async function _removeIfIdle(gameCode: string, key?: string): Promise<number | undefined> {
  // A busy game isn't abandoned: don't wait for it
  const lock: GameLock | undefined = await acquireGameLock(gameCode, async () => true)
  if (lock === undefined) return BUSY_GAME_RETRY_MS
  try {
    // Read now that nothing else can change it: someone may have come back to it, or something
    // else may have removed it
    const snapshot: admin.database.DataSnapshot = await _gamesRef().child(gameCode).get()
    const game: any = snapshot.val()
    if (game === null || (key !== undefined && gameKey(gameCode, game) !== key)) return undefined
    const timeLeft: number = _timeLeft(game)
    if (timeLeft > 0) return timeLeft

    const context: GameLockContext = { gameCode, ...lock }
    if (neverStarted(game)) {
      await closeLobby(context, gameCode, decodeGameData(game), "inactive")
    } else {
      await archiveGame(context, gameCode, snapshot)
    }
    return undefined
  } finally {
    await releaseGameLock(gameCode, lock.token)
  }
}

/** In how many milliseconds a game will have been left alone for long enough. */
function _timeLeft(game: any): number {
  const isOver: boolean =
    game[constants.DATABASE_NODE_STATUS] === ChamberStatus[ChamberStatus.gameEnded]
  const maxIdle: number = isOver ? 0 : neverStarted(game) ? LOBBY_MAX_IDLE_MS : GAME_MAX_IDLE_MS
  return _lastChange(game) + maxIdle - Date.now()
}

/** When a game last changed. Its creation if that's not known, or now: it's then left alone. */
function _lastChange(game: any): number {
  return (
    [game[constants.DATABASE_NODE_UPDATED_AT], game[constants.DATABASE_NODE_CREATED_AT]].find(
      (time: unknown) => typeof time === "number" && time > 0,
    ) ?? Date.now()
  )
}

/** Whether there is nothing to keep. A game in an unknown state isn't one: it gets archived. */
export function neverStarted(game: any): boolean {
  const lobby: string[] = [
    ChamberStatus[ChamberStatus.waiting],
    // Its owner closed it, and the request ended before removing it (see closeLobby)
    ChamberStatus[ChamberStatus.deleted],
  ]
  return (
    lobby.includes(game[constants.DATABASE_NODE_STATUS]) &&
    game[constants.DATABASE_NODE_STARTED_AT] === undefined
  )
}

function _gamesRef(): Reference {
  return admin.database().ref(constants.DATABASE_NODE_ONGOING_GAMES)
}
