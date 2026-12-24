import { randomUUID } from "crypto"

import * as admin from "firebase-admin"

import * as constants from "./constants"

/** How many codes are drawn for a new game before giving up. */
const MAX_CODE_ATTEMPTS: number = 10

/**
 * When each player created their last games, to limit how many they create (see
 * recordGameCreation). The database rules grant clients no access to this node.
 */
const GAME_CREATIONS_NODE: string = "gameCreations"

/** How many games one account can create per GAME_CREATION_WINDOW_MS. */
export const MAX_GAME_CREATIONS: number = 10

export const GAME_CREATION_WINDOW_MS: number = 60 * 60 * 1000

/** A game code: 6 digits from 1 to 9. */
export function randomGameCode(): string {
  const digitCount: number = 6
  const min: number = 1
  const max: number = 9

  let generated: string = ""
  for (let i: number = 0; i < digitCount; i++) {
    generated += Math.floor(Math.random() * (max + 1 - min) + min).toString()
  }

  return generated
}

/**
 * Stores `game` under a code no game has, and returns the code. Draws a new code on each
 * attempt, and returns undefined if none of them was free.
 *
 * A code is claimed by a transaction that only writes where there is no game, so a game that
 * exists is never overwritten, even by another creation drawing the same code at the same moment.
 */
export async function claimGameCode(
  game: object,
  drawCode: () => string = randomGameCode,
): Promise<string | undefined> {
  for (let attempt: number = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
    const code: string = drawCode()
    const result: { committed: boolean } = await admin
      .database()
      .ref(constants.DATABASE_NODE_ONGOING_GAMES)
      .child(code)
      // `current` may not be the server's value: nothing is cached yet (null), or it's the
      // unconfirmed write of another creation in this instance. Writing over a game that exists
      // fails on the server, which reruns this with the real value. Aborting on another
      // creation's unconfirmed game only skips a code: whether that write succeeds or fails, the
      // code is taken.
      // The last argument (applyLocally) keeps this unconfirmed write out of the other requests'
      // reads: when the code is taken, they would see the new lobby in place of the real game
      // until the server refuses it.
      .transaction((current: unknown) => (current === null ? game : undefined), undefined, false)

    // Only true once the server has stored the game
    if (result.committed) {
      return code
    }
  }

  return undefined
}

/**
 * Counts a game creation for this player. Returns false, counting nothing, if they already
 * created MAX_GAME_CREATIONS games in the last GAME_CREATION_WINDOW_MS.
 */
export async function recordGameCreation(userId: string): Promise<boolean> {
  const id: string = randomUUID()
  const result: { committed: boolean; snapshot: admin.database.DataSnapshot } = await admin
    .database()
    .ref(GAME_CREATIONS_NODE)
    .child(userId)
    .transaction((current: Record<string, number> | null) => {
      const now: number = Date.now()
      const recent: Record<string, number> = Object.fromEntries(
        Object.entries(current ?? {}).filter(
          ([, createdAt]: [string, number]) => createdAt > now - GAME_CREATION_WINDOW_MS,
        ),
      )
      // `current` may not be the server's value: nothing is cached yet, or it holds the
      // unconfirmed creations of this player's other requests in this instance. So never abort
      // (return undefined) here, and never decide from what this function saw. Any returned
      // value is checked by the server, which reruns this with the real value if `current`
      // was wrong.
      if (Object.keys(recent).length >= MAX_GAME_CREATIONS) {
        return recent
      }
      return { ...recent, [id]: now }
    })

  // The list the server stored: the creation counts if it's in it
  return result.committed && result.snapshot.child(id).exists()
}
