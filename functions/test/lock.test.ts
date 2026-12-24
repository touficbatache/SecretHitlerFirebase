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

import { acquireGameLock, releaseGameLock } from "../src/handlers/game-lock"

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
  const a: string | undefined = await acquireGameLock(code)
  assert.ok(a, "A got the lock")
  // Lets A's listener detach, so B starts with nothing cached
  await sleep(50)

  const start: number = Date.now()
  let bWaited: number = -1
  const b: Promise<string | undefined> = acquireGameLock(code).then((token?: string) => {
    bWaited = Date.now() - start
    return token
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
      const token: string | undefined = await acquireGameLock(code)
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

  const waiting: Promise<string | undefined> = acquireGameLock(code)
  await releaseGameLock(code, "old-owner")
  assert.ok(await owned(), "with a caller waiting")
  const token: string | undefined = await waiting
  assert.ok(token, "the waiting caller got the lock once it expired")
  await releaseGameLock(code, token)
})
