/**
 * The whole API, served by this process, so that its requests share one database SDK instance
 * like concurrent requests in a deployed function instance do (see lock.test.ts). It also lets
 * a test change how the lock reaches the database, which the functions emulator can't.
 */
import * as assert from "node:assert/strict"
import { once } from "node:events"
import { Server } from "node:http"
import { AddressInfo } from "node:net"
import { after, before, test, TestContext } from "node:test"

import * as express from "express"
import * as admin from "firebase-admin"

import { LOCK_WRITE_MARGIN_MS, lockDatabase } from "../src/handlers/game-lock"
import { routesConfig } from "../src/routes-config"

import {
  act,
  api,
  ApiOptions,
  ApiResult,
  cards,
  game,
  getGame,
  lockOf,
  putGame,
  receiptsOf,
  sleep,
  write,
} from "./helpers"

let server: Server
let url: string

before(async () => {
  assert.ok(process.env.FIREBASE_DATABASE_EMULATOR_HOST, "only runs against the emulator")
  // Dev mode, as in the functions emulator: the X-Dev-Uid header says who is calling
  process.env.FUNCTIONS_EMULATOR = "true"
  process.env.DEV = "true"
  admin.initializeApp({
    projectId: "demo-shtest",
    databaseURL: "http://127.0.0.1:9000?ns=demo-shtest",
  })
  const app: express.Express = express()
  app.use(express.json())
  routesConfig(app)
  server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  server.closeAllConnections()
  server.close()
  await admin.app().delete()
})

const as: (player: string) => ApiOptions = (player: string) => ({ as: player, url })

/** A game whose votes have been shown for long enough: the next step is due. */
async function putGameWithDueTransition(code: string): Promise<void> {
  await putGame(
    code,
    game({
      status: "election",
      subStatus: "election_voting",
      currentSession: {
        presidentId: "randId1",
        chancellorId: "randId3",
        votes: { randId0: true, randId1: true, randId2: true, randId3: true, randId4: true },
      },
      policies: {
        drawPile: "liberal,liberal,fascist,fascist,liberal,fascist,fascist,fascist,liberal",
        board: { liberal: 0, fascist: 0 },
      },
    }),
  )
  for (const voter of ["randId5", "randId6"]) {
    assert.equal((await act(code, { type: "vote", ja: true }, as(voter))).status, 200)
  }
  assert.equal((await getGame(code)).subStatus, "election_votingEnded")
  await write(`ongoingGames/${code}/pendingTransition/at`, Date.now() - 1)
}

/** Counts how many times the game lock is taken from now on. */
function countLocksTaken(t: TestContext): { count: number } {
  const taken: { count: number } = { count: 0 }
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = async (...args: Parameters<typeof real>) => {
    const result: Awaited<ReturnType<typeof real>> = await real(...args)
    if (result.committed && result.snapshot.val() !== null) taken.count++
    return result
  }
  return taken
}

const everyone: string[] = Array.from({ length: 7 }, (_: unknown, i: number) => `randId${i}`)

test("7 players call /advance at once: the transition is applied once, and they don't queue for the lock", async (t: TestContext) => {
  const code: string = "960001"
  await putGameWithDueTransition(code)
  const taken: { count: number } = countLocksTaken(t)

  const start: number = Date.now()
  const results: ApiResult[] = await Promise.all(
    everyone.map((player: string) => api("advance", { code }, as(player))),
  )
  const ms: number = Date.now() - start
  t.diagnostic(`7 calls answered in ${ms}ms, the lock was taken ${taken.count} time(s)`)

  for (const res of results) {
    assert.equal(res.status, 200, res.body)
    assert.deepEqual(JSON.parse(res.body), { code })
  }
  const after: any = await getGame(code)
  assert.equal(after.subStatus, "legislativeSession_presidentDiscardingPolicy")
  assert.equal(cards(after.policies.drawPile).length, 6, "3 cards drawn once")
  assert.equal(await lockOf(code), null, "the lock is free at the end")
  // Before, each of the 7 calls took the lock in turn. A call that arrives late may still find
  // the lock free before it sees the transition applied, so allow for a couple
  assert.ok(taken.count >= 1 && taken.count <= 3, `the lock was taken ${taken.count} times`)
  assert.ok(ms < 3_000, `took ${ms}ms`)
})

test("calls to /advance that wait for a busy lock leave once the transition has been applied", async (t: TestContext) => {
  const code: string = "960002"
  await putGameWithDueTransition(code)
  const taken: { count: number } = countLocksTaken(t)
  // Another request holds the lock: it is applying the transition
  await write(`gameLocks/${code}`, { token: "another-request", expiresAt: Date.now() + 10_000 })

  const calls: Promise<ApiResult[]> = Promise.all(
    everyone.map((player: string) => api("advance", { code }, as(player))),
  )
  await sleep(600)
  const next: number = Date.now() + 5_000
  await write(`ongoingGames/${code}/pendingTransition`, { at: next, kind: "nextElection" })

  for (const res of await calls) {
    assert.equal(res.status, 200, res.body)
    assert.deepEqual(JSON.parse(res.body), { code, pendingTransitionAt: next })
    assert.ok(res.ms > 500 && res.ms < 3_000, `answered after ${res.ms}ms`)
  }
  assert.equal(taken.count, 0, "nobody took the lock")
  assert.equal((await lockOf(code)).token, "another-request", "the lock was left alone")
  await write(`gameLocks/${code}`, null)
})

test("a request whose lock is about to expire writes nothing and answers GAME_BUSY", async (t: TestContext) => {
  const lobby: string = "960003"
  const closing: string = "960004"
  const started: string = "960005"
  const paused: string = "960006"
  for (const code of [lobby, closing]) await putGame(code, game({ status: "waiting" }, 5))
  await putGame(
    started,
    game({
      status: "election",
      subStatus: "election_presidentChoosingChancellor",
      currentSession: { presidentId: "randId1" },
      policies: { drawPile: "liberal,liberal,liberal", board: { liberal: 0, fascist: 0 } },
    }),
  )
  await putGameWithDueTransition(paused)
  await write(`actionReceipts/${started}`, null)
  const nominate: Record<string, unknown> = { type: "nominate", chancellorId: "randId3" }

  const requests: [string, () => Promise<ApiResult>][] = [
    [
      "setGameVisibility",
      () => api("setGameVisibility", { code: lobby, visibility: "public" }, as("randId0")),
    ],
    ["unJoinGame", () => api("unJoinGame", { code: lobby }, as("randId4"))],
    [
      "startGame",
      () =>
        api(
          "startGame",
          { code: lobby, hidePicsGameInfo: false, skipLongIntro: true },
          as("randId0"),
        ),
    ],
    ["unJoinGame by the owner", () => api("unJoinGame", { code: closing }, as("randId0"))],
    ["action", () => act(started, nominate, { ...as("randId1"), actionId: "nominate-1" })],
    [
      "a legacy route",
      () => api("chooseChancellor", { code: started, chancellorId: "randId3" }, as("randId1")),
    ],
    ["advance", () => api("advance", { code: paused }, as("randId0"))],
    [
      "an action after a pause",
      () => act(paused, { type: "discard", policy: "liberal" }, as("randId1")),
    ],
  ]
  const games: () => Promise<any[]> = () =>
    Promise.all([lobby, closing, started, paused].map((code: string) => getGame(code)))
  const before: any[] = await games()

  // Every lock taken from now on has already been held for most of its life: it expires just
  // inside the margin in which a request no longer writes
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = (ref: admin.database.Reference, update: (current: any) => any) =>
    real(ref, (current: any) => {
      const lock: any = update(current)
      return lock?.expiresAt === undefined
        ? lock
        : { ...lock, expiresAt: Date.now() + LOCK_WRITE_MARGIN_MS - 100 }
    })

  for (const [name, request] of requests) {
    const res: ApiResult = await request()
    assert.deepEqual([res.status, res.error], [409, "GAME_BUSY"], `${name}: ${res.body}`)
  }
  assert.deepEqual(await games(), before, "no game changed")
  assert.equal(await receiptsOf(started), null, "no move was recorded")
  for (const code of [lobby, closing, started, paused]) assert.equal(await lockOf(code), null)

  // With time left on its lock, the same move goes through when the client retries it
  lockDatabase.transaction = real
  const retry: ApiResult = await act(started, nominate, {
    ...as("randId1"),
    actionId: "nominate-1",
  })
  assert.equal(retry.status, 200, retry.body)
  assert.equal((await getGame(started)).currentSession.chancellorId, "randId3")
})
