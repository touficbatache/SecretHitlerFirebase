/**
 * The game lock, called directly, so that all callers share one database SDK instance, like
 * concurrent requests in one function instance. Through the functions emulator they don't: each
 * of its workers runs one request at a time.
 *
 * Assertion messages never include tokens.
 */
import * as assert from "node:assert/strict"
import { after, before, test, TestContext } from "node:test"

import * as admin from "firebase-admin"

import {
  acquireGameLock,
  assertLockHeld,
  GameLock,
  LOCK_TTL_MS,
  LOCK_WRITE_MARGIN_MS,
  lockDatabase,
  LockExpiredError,
  RELEASE_RETRY_MAX_MS,
  releaseGameLock,
} from "../src/handlers/game-lock"

import { lockOf, sleep, write } from "./helpers"

before(() => {
  assert.ok(process.env.FIREBASE_DATABASE_EMULATOR_HOST, "only runs against the emulator")
  admin.initializeApp({
    projectId: "demo-shtest",
    databaseURL: "http://127.0.0.1:9000?ns=demo-shtest",
  })
})

after(async () => {
  await admin.app().delete()
})

test("a release takes effect while another caller is trying to get the lock", async (t: TestContext) => {
  const code: string = "930001"
  await write(`gameLocks/${code}`, null)
  const a: string | undefined = (await acquireGameLock(code))?.token
  assert.ok(a, "A got the lock")
  // Lets A's listener detach, so B starts with nothing cached
  await sleep(50)

  const start: number = Date.now()
  let bWaited: number = -1
  const b: Promise<string | undefined> = acquireGameLock(code).then((lock?: GameLock) => {
    bWaited = Date.now() - start
    return lock?.token
  })
  await releaseGameLock(code, a)
  const stillHeldByA: boolean = (await lockOf(code))?.token === a
  const bToken: string | undefined = await b
  t.diagnostic(`A still holds the lock after release: ${stillHeldByA}; B waited ${bWaited}ms`)

  assert.ok(bToken, "B got the lock")
  await releaseGameLock(code, bToken)
  assert.ok(!stillHeldByA, "the release did nothing")
  assert.ok(bWaited < 2_000, `B waited ${bWaited}ms`)
})

test("callers waiting together each get the lock in turn, without waiting for it to expire", async (t: TestContext) => {
  const code: string = "930002"
  await write(`gameLocks/${code}`, null)
  let holders: number = 0
  let maxHolders: number = 0
  const start: number = Date.now()
  const got: boolean[] = await Promise.all(
    Array.from({ length: 7 }, async () => {
      const token: string | undefined = (await acquireGameLock(code))?.token
      if (token === undefined) return false
      maxHolders = Math.max(maxHolders, ++holders)
      await sleep(30)
      holders--
      await releaseGameLock(code, token)
      return true
    }),
  )
  const ms: number = Date.now() - start
  t.diagnostic(`7 callers done in ${ms}ms, at most ${maxHolders} at once`)
  assert.ok(got.every(Boolean), "everyone got the lock")
  assert.equal(maxHolders, 1, "one at a time")
  assert.ok(ms < 8_000, `took ${ms}ms`)
  assert.ok((await lockOf(code)) === null, "the lock is free at the end")
})

test("releasing an expired lock leaves its new owner's lock alone", async () => {
  const code: string = "930003"
  const owned: () => Promise<boolean> = async () => (await lockOf(code))?.token === "new-owner"
  await write(`gameLocks/${code}`, { token: "new-owner", expiresAt: Date.now() + 3_000 })
  await releaseGameLock(code, "old-owner")
  assert.ok(await owned(), "with nobody waiting")

  const waiting: Promise<GameLock | undefined> = acquireGameLock(code)
  await releaseGameLock(code, "old-owner")
  assert.ok(await owned(), "with a caller waiting")
  const token: string | undefined = (await waiting)?.token
  assert.ok(token, "the waiting caller got the lock once it expired")
  await releaseGameLock(code, token)
})

test("a lock node without an expiry counts as free, and is replaced by a real lock", async () => {
  const code: string = "930004"
  // What a request with the code "930004/zz" left behind before game codes were validated
  await write(`gameLocks/${code}`, { zz: { token: "nested", expiresAt: Date.now() + 60_000 } })

  const start: number = Date.now()
  const lock: GameLock | undefined = await acquireGameLock(code)
  assert.ok(lock, "the lock was taken")
  assert.ok(Date.now() - start < 2_000, `waited ${Date.now() - start}ms`)
  assert.deepEqual(Object.keys(await lockOf(code)).sort(), ["expiresAt", "token"])
  await releaseGameLock(code, lock.token)
  assert.equal(await lockOf(code), null)
})

test("a caller stops waiting for a busy lock once it no longer needs it", async () => {
  const code: string = "930005"
  await write(`gameLocks/${code}`, { token: "other", expiresAt: Date.now() + 10_000 })

  let checks: number = 0
  const start: number = Date.now()
  const lock: GameLock | undefined = await acquireGameLock(code, async () => ++checks === 3)
  const waited: number = Date.now() - start
  assert.equal(lock, undefined)
  assert.equal(checks, 3, "asked before each new try")
  assert.ok(waited < 2_000, `waited ${waited}ms`)
  assert.equal((await lockOf(code)).token, "other", "the lock was left alone")

  // A check that fails means "keep waiting"
  await write(`gameLocks/${code}`, { token: "other", expiresAt: Date.now() + 1_000 })
  const patient: GameLock | undefined = await acquireGameLock(code, async () => {
    throw new Error("the check failed")
  })
  assert.ok(patient, "got the lock once it expired")
  await releaseGameLock(code, patient.token)
})

/** Makes the lock's next transactions fail, like a dropped database connection does. */
function failTransactions(
  t: TestContext,
  failures: ("before" | "after" | "hang")[],
): (GameLock | null)[] {
  const landed: (GameLock | null)[] = []
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = async (...args: Parameters<typeof real>) => {
    const failure: "before" | "after" | "hang" | undefined = failures.shift()
    if (failure === undefined) return real(...args)
    if (failure === "hang") return new Promise<never>(() => undefined)
    // "after": the write reached the database, but its confirmation was lost
    if (failure === "after") landed.push((await real(...args)).snapshot.val())
    throw new Error("disconnect")
  }
  return landed
}

test("a lock transaction that fails is tried again", async (t: TestContext) => {
  const code: string = "930006"
  await write(`gameLocks/${code}`, null)
  failTransactions(t, ["before", "before"])

  const start: number = Date.now()
  const lock: GameLock | undefined = await acquireGameLock(code)
  assert.ok(lock, "the lock was taken on the third try")
  assert.ok(Date.now() - start < 2_000, `waited ${Date.now() - start}ms`)
  assert.ok((await lockOf(code)).token === lock.token, "the stored lock is the caller's")
  await releaseGameLock(code, lock.token)
})

test("a caller whose lock was written before its transaction failed knows the lock is its own", async (t: TestContext) => {
  const code: string = "930007"
  await write(`gameLocks/${code}`, null)
  const writes: (GameLock | null)[] = failTransactions(t, ["after"])

  const start: number = Date.now()
  const lock: GameLock | undefined = await acquireGameLock(code)
  const landed: GameLock | null = writes[0]
  assert.ok(landed, "the first try wrote the lock")
  const waited: number = Date.now() - start
  assert.ok(lock, "the lock was taken")
  // Without recognising its own token, the caller waits for its own lock to expire
  assert.ok(waited < 2_000, `waited ${waited}ms`)
  assert.ok(lock.token === landed.token, "it is the lock of the first try")
  assert.ok(lock.expiresAt > landed.expiresAt, "with an expiry counted from the second try")
  assert.equal(lock.expiresAt, (await lockOf(code)).expiresAt)
  await releaseGameLock(code, lock.token)
  assert.equal(await lockOf(code), null)
})

test("a caller that leaves after a failed try doesn't leave its lock behind", async (t: TestContext) => {
  const code: string = "930011"
  await write(`gameLocks/${code}`, null)
  const writes: (GameLock | null)[] = failTransactions(t, ["after"])

  const lock: GameLock | undefined = await acquireGameLock(code, async () => true)
  assert.equal(lock, undefined, "the caller no longer needed the lock")
  assert.ok(writes[0], "the failed try wrote the lock")
  assert.equal(await lockOf(code), null, "and it was removed")
})

test("a caller that leaves after a failed try leaves another request's lock alone", async (t: TestContext) => {
  const code: string = "930012"
  await write(`gameLocks/${code}`, { token: "other", expiresAt: Date.now() + 5_000 })
  failTransactions(t, ["before"])

  assert.equal(await acquireGameLock(code, async () => true), undefined)
  assert.ok((await lockOf(code))?.token === "other", "still held by the other request")
  await write(`gameLocks/${code}`, null)
})

test("a release that fails is tried once more", async (t: TestContext) => {
  const code: string = "930008"
  await write(`gameLocks/${code}`, null)
  const lock: GameLock | undefined = await acquireGameLock(code)
  assert.ok(lock)

  failTransactions(t, ["before"])
  await releaseGameLock(code, lock.token)
  assert.equal(await lockOf(code), null, "the second try released the lock")
})

test("a release gives up if its second try fails or takes too long", async (t: TestContext) => {
  const code: string = "930009"
  await write(`gameLocks/${code}`, null)
  failTransactions(t, ["before", "before", "before", "hang"])
  await assert.rejects(releaseGameLock(code, "some-token"), /disconnect/)

  const start: number = Date.now()
  await assert.rejects(releaseGameLock(code, "some-token"), /took too long/)
  const waited: number = Date.now() - start
  assert.ok(
    waited >= RELEASE_RETRY_MAX_MS - 100 && waited < RELEASE_RETRY_MAX_MS + 1_000,
    `gave up after ${waited}ms`,
  )
})

test("a request may write until shortly before its lock expires", () => {
  const lock: (msLeft: number) => { gameCode: string; token: string; expiresAt: number } = (
    msLeft: number,
  ) => ({ gameCode: "930010", token: "held", expiresAt: Date.now() + msLeft })
  assertLockHeld(lock(LOCK_TTL_MS))
  assertLockHeld(lock(LOCK_WRITE_MARGIN_MS + 500))
  assert.throws(() => assertLockHeld(lock(LOCK_WRITE_MARGIN_MS - 500)), LockExpiredError)
  assert.throws(() => assertLockHeld(lock(-1)), LockExpiredError)
})
