/**
 * Removes the games that nobody has touched for a month, which frees their codes: a started game
 * moves to `archivedGames`, and a lobby that never started is deleted. This is the only code that
 * removes a game by itself.
 *
 * There is no scheduled job, which would cost money: each new game cleans up a few old ones, so
 * the games removed keep up with the games created.
 */
import * as admin from "firebase-admin"

import * as constants from "./constants"
import { archiveGame, closeLobby } from "./game-store"
import { decodeGameData } from "./handlers/game-data-handler"
import { acquireGameLock, GameLock, GameLockContext, releaseGameLock } from "./handlers/game-lock"
import { ChamberStatus } from "./objects"

import Reference = admin.database.Reference

/** How long after its last change a game is removed. */
export const GAME_MAX_IDLE_MS: number = 30 * 24 * 60 * 60 * 1000

/** How many games one new game removes at most, so that creating it stays quick. */
export const MAX_GAMES_PER_CLEANUP: number = 5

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
    await Promise.race([_removeOldGames(Date.now() - GAME_MAX_IDLE_MS), timeout])
  } catch (err: any) {
    console.error("Cleaning up old games failed", err)
  } finally {
    clearTimeout(timer)
  }
}

/** @param lastChange games last changed after this time are left alone. */
async function _removeOldGames(lastChange: number): Promise<void> {
  // A game without `updatedAt` isn't in this range: nobody knows how old it is, so it stays.
  // once() and not get(): where the index on updatedAt is missing (functions deployed before the
  // rules, or the emulator), get() fails, while once() logs a warning and downloads every game.
  const oldGames: admin.database.DataSnapshot = await _gamesRef()
    .orderByChild(constants.DATABASE_NODE_UPDATED_AT)
    .startAt(1)
    .endAt(lastChange)
    .limitToFirst(MAX_GAMES_PER_CLEANUP)
    .once("value")

  // The games themselves are the list of what to clean up, so a game that is gone can't stay in it
  const gameCodes: string[] = Object.keys(oldGames.val() ?? {})
  await Promise.all(
    gameCodes.map((gameCode: string) =>
      // One that fails doesn't keep the others from being removed
      _removeIfOld(gameCode, lastChange).catch((err: any) =>
        console.error("Removing an old game failed", err),
      ),
    ),
  )
}

/** Removes a game, unless someone is using it. */
async function _removeIfOld(gameCode: string, lastChange: number): Promise<void> {
  // A busy game isn't abandoned: don't wait for it
  const lock: GameLock | undefined = await acquireGameLock(gameCode, async () => true)
  if (lock === undefined) return
  try {
    // Read again now that nothing else can change it: someone may have come back to it, or
    // another new game may have removed it, since the old games were read
    const snapshot: admin.database.DataSnapshot = await _gamesRef().child(gameCode).get()
    const updatedAt: unknown = snapshot.child(constants.DATABASE_NODE_UPDATED_AT).val()
    if (typeof updatedAt !== "number" || updatedAt > lastChange) return

    const context: GameLockContext = { gameCode, ...lock }
    if (neverStarted(snapshot.val())) {
      await closeLobby(context, gameCode, decodeGameData(snapshot.val()))
    } else {
      await archiveGame(context, gameCode, snapshot)
    }
  } finally {
    await releaseGameLock(gameCode, lock.token)
  }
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
