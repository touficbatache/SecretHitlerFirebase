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

interface GameLock {
  token: string
  expiresAt: number
}

/** The lock held by the current request. `token` is undefined once released. */
export interface GameLockContext {
  gameCode: string
  token: string | undefined
}

/**
 * Waits until this request holds the game's lock. Returns the lock token, or undefined
 * if the lock stayed busy for LOCK_MAX_WAIT_MS.
 */
export async function acquireGameLock(gameCode: string): Promise<string | undefined> {
  const token: string = randomUUID()
  const ref: admin.database.Reference = admin.database().ref(LOCKS_NODE).child(gameCode)
  const deadline: number = Date.now() + LOCK_MAX_WAIT_MS

  while (Date.now() < deadline) {
    // The transaction may first run with `null` even if a lock exists (nothing cached yet).
    // Writing a lock then fails on the server, which reruns this with the real value.
    const result: { committed: boolean; snapshot: admin.database.DataSnapshot } =
      await ref.transaction((current: GameLock | null) => {
        const now: number = Date.now()
        if (current === null || current.expiresAt <= now) {
          return { token, expiresAt: now + LOCK_TTL_MS }
        }
        return undefined // held by another request: abort and retry after a pause
      })

    if (result.committed && result.snapshot.val()?.token === token) {
      return token
    }

    await sleep(LOCK_RETRY_MS + Math.random() * LOCK_RETRY_MS)
  }

  return undefined
}

/** Releases the lock if this token still holds it. */
export async function releaseGameLock(gameCode: string, token: string): Promise<void> {
  let lostLock: boolean = false
  await admin
    .database()
    .ref(LOCKS_NODE)
    .child(gameCode)
    .transaction((current: GameLock | null) => {
      // `current` may not be the server's value: nothing is cached yet, or it's the unconfirmed
      // write of another request waiting in this instance. So never abort (return undefined)
      // here, which would leave the game locked until the lock expires. Any returned value is
      // checked by the server, which reruns this with the real value if `current` was wrong.
      lostLock = current !== null && current.token !== token
      return lostLock ? current : null // someone else's lock (ours expired): leave it as is
    })
  if (lostLock) {
    console.warn("A request held its game lock past its expiry, and another request took it")
  }
}
