import { randomUUID } from "crypto"

import * as admin from "firebase-admin"

import { sleep } from "../utils"

/**
 * Per-game locks, kept outside `ongoingGames` so a lock can never recreate a deleted game.
 * The database rules grant clients no access to this node.
 */
const LOCKS_NODE: string = "gameLocks"

/**
 * How long a lock lives if its request never releases it, e.g. a killed instance.
 *
 * Requests never pause (see pending-transition.ts), so a request only holds the lock for a few
 * quick database reads and writes in a row. 10s is far longer than that, and caps how long a
 * crash can freeze a game.
 */
export const LOCK_TTL_MS: number = 10_000

/** How long a request waits for its turn before giving up. Longer than a crashed lock lives. */
export const LOCK_MAX_WAIT_MS: number = 15_000

const LOCK_RETRY_MS: number = 100

/**
 * A request stops writing to its game this long before its lock expires (see assertLockHeld), so
 * that a write sent just in time still reaches the database before another request can take the
 * lock.
 */
export const LOCK_WRITE_MARGIN_MS: number = 1_000

/** How long a try at releasing a lock may take after a failure: the response waits for it. */
export const RELEASE_RETRY_MAX_MS: number = 3_000

export interface GameLock {
  token: string
  expiresAt: number
}

/** The lock held by the current request. `token` is undefined once released. */
export interface GameLockContext {
  gameCode: string
  token: string | undefined
  /** When the lock expires if it isn't released first, on this instance's clock. */
  expiresAt: number
}

type LockTransaction = (
  ref: admin.database.Reference,
  update: (current: any) => any,
) => Promise<{ committed: boolean; snapshot: admin.database.DataSnapshot }>

/**
 * How the lock reaches the database. Only tests replace it (see lock.test.ts), to make a
 * transaction fail the way it does when the database connection drops.
 */
export const lockDatabase: { transaction: LockTransaction } = {
  transaction: (ref: admin.database.Reference, update: (current: any) => any) =>
    ref.transaction(update),
}

/**
 * Whether the lock node holds a lock that hasn't expired. Anything else counts as free, including
 * a node without a numeric `expiresAt`: nothing would ever expire it, and its game would stay
 * busy for good.
 */
function _isHeld(current: any, now: number): current is GameLock {
  return current !== null && typeof current.expiresAt === "number" && current.expiresAt > now
}

/**
 * Waits until this request holds the game's lock. Returns the lock, or undefined if it stayed
 * busy for LOCK_MAX_WAIT_MS.
 *
 * `stopWaiting` is called before each new try, once one has found the lock busy or failed. If it
 * resolves to true, the request no longer needs the lock: the wait ends and this returns undefined.
 */
export async function acquireGameLock(
  gameCode: string,
  stopWaiting?: () => Promise<boolean>,
): Promise<GameLock | undefined> {
  const token: string = randomUUID()
  const ref: admin.database.Reference = admin.database().ref(LOCKS_NODE).child(gameCode)
  const deadline: number = Date.now() + LOCK_MAX_WAIT_MS
  let lastError: unknown

  while (Date.now() < deadline) {
    try {
      // The transaction may first run with `null` even if a lock exists (nothing cached yet).
      // Writing a lock then fails on the server, which reruns this with the real value.
      const result: { committed: boolean; snapshot: admin.database.DataSnapshot } =
        await lockDatabase.transaction(ref, (current: GameLock | null) => {
          const now: number = Date.now()
          // Our own token is already there when an earlier try failed after its write had reached
          // the database (see the catch below). The lock is ours: take it again, so that its
          // expiry counts from now.
          if (!_isHeld(current, now) || current.token === token) {
            return { token, expiresAt: now + LOCK_TTL_MS }
          }
          return undefined // held by another request: abort and retry after a pause
        })

      const lock: GameLock | null = result.snapshot.val()
      if (result.committed && lock?.token === token) {
        return { token, expiresAt: lock.expiresAt }
      }
    } catch (err: any) {
      // A transaction fails when the database connection drops while it's in flight, and its
      // write may or may not have reached the database. Giving up here would fail the request
      // and could leave a lock that nobody releases: the next try finds out which it was.
      if (lastError === undefined) {
        console.warn("A game lock transaction failed, trying again", err)
      }
      lastError = err ?? new Error("Unknown error")
    }

    await sleep(LOCK_RETRY_MS + Math.random() * LOCK_RETRY_MS)

    // A check that fails counts as "keep waiting"
    if (stopWaiting !== undefined && (await stopWaiting().catch(() => false))) {
      if (lastError !== undefined) await _removeLeftover(gameCode, token)
      return undefined
    }
  }

  if (lastError !== undefined) {
    console.error("Gave up on a game lock after transactions failed. The last error:", lastError)
    await _removeLeftover(gameCode, token)
  }
  return undefined
}

/**
 * Removes the lock that a failed try may have written, when the request leaves without the lock:
 * nothing else would release it, and the game would stay busy until it expires.
 */
async function _removeLeftover(gameCode: string, token: string): Promise<void> {
  try {
    await _releaseInTime(gameCode, token)
  } catch (err: any) {
    console.error("Failed to remove a game lock that may have been left behind", err)
  }
}

/**
 * Releases the lock if this token still holds it. If that fails (the database connection
 * dropped), tries once more, for at most RELEASE_RETRY_MAX_MS: a lock left behind keeps the game
 * busy until it expires.
 */
export async function releaseGameLock(gameCode: string, token: string): Promise<void> {
  let lostLock: boolean
  try {
    lostLock = await _release(gameCode, token)
  } catch (err: any) {
    console.warn("Releasing a game lock failed, trying once more", err)
    // Releasing twice is harmless: the lock is only removed if this token still holds it
    lostLock = await _releaseInTime(gameCode, token)
  }
  if (lostLock) {
    console.warn("A request held its game lock past its expiry, and another request took it")
  }
}

/** Releases the lock like _release, but gives up after RELEASE_RETRY_MAX_MS. */
async function _releaseInTime(gameCode: string, token: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const timeout: Promise<never> = new Promise<never>((_: unknown, reject: (err: Error) => void) => {
    timer = setTimeout(
      () => reject(new Error("Releasing a game lock took too long")),
      RELEASE_RETRY_MAX_MS,
    )
  })
  return Promise.race([_release(gameCode, token), timeout]).finally(() => clearTimeout(timer))
}

/** Removes the lock if this token holds it. Returns whether another request's lock is there. */
async function _release(gameCode: string, token: string): Promise<boolean> {
  let lostLock: boolean = false
  await lockDatabase.transaction(
    admin.database().ref(LOCKS_NODE).child(gameCode),
    (current: GameLock | null) => {
      // `current` may not be the server's value: nothing is cached yet, or it's the unconfirmed
      // write of another request waiting in this instance. So never abort (return undefined)
      // here, which would leave the game locked until the lock expires. Any returned value is
      // checked by the server, which reruns this with the real value if `current` was wrong.
      lostLock = current !== null && current.token !== token
      return lostLock ? current : null // someone else's lock (ours expired): leave it as is
    },
  )
  return lostLock
}

/** Thrown by assertLockHeld. The request ends with GAME_BUSY (see sendInternalError). */
export class LockExpiredError extends Error {
  constructor() {
    super("A request ran until its game lock was about to expire, and stopped before writing")
  }
}

/**
 * To call right before a request writes to its game. Throws if the request's lock has expired or
 * is about to: another request may hold the lock by now, and has read a game that this write
 * would change under it. The request then writes nothing and ends with GAME_BUSY, which clients
 * retry (a move keeps its actionId, so it can't be played twice).
 *
 * This narrows the window in which two requests can write to the same game, but it is not true
 * fencing. The database doesn't check the lock when it applies the write, so a write that passes
 * this check and then reaches the database late (a slow connection, a stalled instance) still
 * goes through. And the expiry is compared with this instance's clock, while the next request
 * may run in an instance whose clock differs.
 */
export function assertLockHeld(lock: GameLockContext): void {
  if (Date.now() > lock.expiresAt - LOCK_WRITE_MARGIN_MS) {
    throw new LockExpiredError()
  }
}
