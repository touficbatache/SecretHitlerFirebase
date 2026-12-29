/** Lobbies and games that everyone left, and what is done with them (see src/game-cleanup.ts). */
import * as assert from "node:assert/strict"
import { after, before, beforeEach, test, TestContext } from "node:test"

import * as admin from "firebase-admin"

import { checkGame, CLEANUP_MAX_MS, cleanUpOldGames } from "../src/game-cleanup"
import { claimGameCode } from "../src/game-creation"
import { GameTask, runGameTask, scheduleGameCheck, taskQueue } from "../src/game-tasks"
import { lockDatabase } from "../src/handlers/game-lock"

import { act, api, ApiResult, game, getGame, lockOf, putGame, read, write } from "./helpers"

const HOUR_MS: number = 60 * 60 * 1000
const DAY_MS: number = 24 * HOUR_MS
const daysAgo: (days: number) => number = (days: number) => Date.now() - days * DAY_MS

const PLAYERS: string[] = Array.from({ length: 7 }, (_: unknown, i: number) => `randId${i}`)

const nominating: Record<string, unknown> = {
  status: "election",
  subStatus: "election_presidentChoosingChancellor",
  currentSession: { presidentId: "randId1" },
  policies: { drawPile: "liberal,liberal,fascist,fascist" },
}
const lobby: Record<string, unknown> = {
  status: "waiting",
  startedAt: null,
  gameType: null,
  executiveActions: null,
  lastPresidentId: null,
}

// Some tests run the cleanup in this process, to choose what happens in the middle of it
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

/** Without the games that the other test files leave behind. */
beforeEach(async () => {
  const nodes: string[] = ["ongoingGames", "archivedGames", "gameLocks", "userGames"]
  const views: string[] = ["playerViews", "spectatorViews", "archivedViews", "watchers"]
  for (const node of [...nodes, ...views, "actionReceipts"]) {
    await write(node, null)
  }
  await write("migrations/userGames", true)
})

/** Stores a game through the API, then as if nothing had happened to it for `days`. */
async function putIdleGame(
  code: string,
  days: number,
  overrides: Record<string, unknown> = nominating,
): Promise<void> {
  await putGame(code, game({ createdAt: daysAgo(days), ...overrides }))
  const res: ApiResult = await api("syncView", { code }, { as: "randId1" })
  assert.equal(res.status, 200, res.body)
  await write(`actionReceipts/${code}/randId1`, { id: "x", response: {} })
  await write(`ongoingGames/${code}/updatedAt`, daysAgo(days))
}

async function newGame(): Promise<string> {
  await write("gameCreations/creator", null)
  const res: ApiResult = await api("newGame", {}, { as: "creator" })
  assert.equal(res.status, 201, res.body)
  const { code } = JSON.parse(res.body)
  assert.equal((await getGame(code)).ownerId, "creator")
  return code
}

async function historyOf(player: string): Promise<any[]> {
  const res: ApiResult = await api("getGamesForSelf", {}, { as: player })
  assert.equal(res.status, 200, res.body)
  return JSON.parse(res.body)
}

/** With the priorities, which `read` leaves out. */
const exported: (path: string) => Promise<any> = async (path: string) =>
  (await admin.database().ref(path).get()).exportVal()

const stateNow: () => Promise<string> = async () =>
  JSON.stringify([await read("ongoingGames"), await read("userGames"), await read("playerViews")])

test("a lobby left by everyone is deleted, and leaves its players' history", async () => {
  await putIdleGame("990001", 31, lobby)
  assert.equal((await historyOf("randId3")).length, 1)

  const created: string = await newGame()

  assert.deepEqual(Object.keys(await read("ongoingGames")), [created])
  assert.deepEqual(Object.keys(await read("playerViews")), [created])
  assert.equal(await read("actionReceipts"), null)
  assert.equal(await read("archivedGames"), null, "there is nothing to keep")
  assert.equal(await read("gameLocks"), null)
  for (const player of PLAYERS) assert.deepEqual(await historyOf(player), [], player)
})

test("a lobby left half closed is deleted too", async () => {
  await putIdleGame("990002", 31, lobby)
  await write("ongoingGames/990002/players", null)
  await write("ongoingGames/990002/status", "deleted")
  await newGame()
  assert.equal(await getGame("990002"), null)
  assert.equal(await read("archivedGames"), null)
})

test("an old started game is archived whole, and its code can be used again", async () => {
  const code: string = "990003"
  await putIdleGame(code, 40, { ...nominating, visibility: "public" })
  assert.notEqual(await read(`spectatorViews/${code}`), null)
  await admin
    .database()
    .ref(`ongoingGames/${code}/players/0`)
    .setPriority(7, () => undefined)
  const original: any = await exported(`ongoingGames/${code}`)
  assert.equal(original.players[0][".priority"], 7)
  const { createdAt } = await getGame(code)
  const [before] = await historyOf("randId4")
  // A player may have watched their own game
  await write(`watchers/${code}`, { zoe: true, randId4: true })
  await write(`reactions/${code}/randId4`, { name: "liar", at: 1 })
  const seen: any = await read(`playerViews/${code}`)
  const watched: any = await read(`spectatorViews/${code}`)

  await newGame()

  assert.deepEqual(await exported(`archivedGames/${createdAt}-${code}`), original)
  assert.equal(await getGame(code), null)
  assert.equal(await read(`playerViews/${code}`), null)
  assert.equal(await read(`spectatorViews/${code}`), null)
  assert.equal(await read(`watchers/${code}`), null)
  assert.equal(await read(`reactions/${code}`), null)
  assert.equal(await read(`actionReceipts/${code}`), null)
  assert.equal(await lockOf(code), null)
  // Each still sees what they knew, and nobody can react any more
  assert.equal(seen.randId4.key, `${createdAt}-${code}`)
  for (const view of Object.values<any>(seen)) delete view.canReact
  assert.deepEqual(await read(`archivedViews/${createdAt}-${code}`), { ...seen, zoe: watched })
  for (const player of PLAYERS) {
    assert.deepEqual(await historyOf(player), [{ ...before, archived: true }], player)
  }
  // An app still open on the game leaves it
  assert.equal((await api("syncView", { code }, { as: "randId1" })).error, "GAME_NOT_FOUND")

  // Another game with the same code: both show, and only the old one is archived
  const again: Record<string, unknown> = game({ ...nominating, createdAt: Date.now() })
  assert.equal(await claimGameCode(again, () => code), code)
  assert.equal((await api("syncView", { code }, { as: "randId4" })).status, 200)
  assert.deepEqual(
    (await historyOf("randId4")).map((info: any) => [info.code, info.createdAt, info.archived]),
    [
      [code, again.createdAt, undefined],
      [code, createdAt, true],
    ],
  )
  assert.deepEqual(await exported(`archivedGames/${createdAt}-${code}`), original)
})

test("finished games are archived, and so are games in a state nobody knows", async () => {
  const states: Record<string, Record<string, unknown>> = {
    "990010": { status: "gameEnded", subStatus: "gameEnded_fascist" },
    "990011": { status: "somethingElse" },
    "990012": { status: "waiting", startedAt: 5 },
    "990013": { status: null, players: [{ name: "no id" }, { id: "a/b" }], createdAt: null },
  }
  for (const [code, state] of Object.entries(states)) {
    await putGame(code, game({ createdAt: 1000, ...state, updatedAt: daysAgo(31) }))
  }
  await newGame()
  assert.deepEqual(Object.keys(await read("archivedGames")).sort(), [
    "0-990013",
    "1000-990010",
    "1000-990011",
    "1000-990012",
  ])
  for (const code of Object.keys(states)) assert.equal(await getGame(code), null, code)
  const over: any = await read("archivedViews/1000-990010")
  assert.deepEqual(Object.keys(over).sort(), PLAYERS)
  for (const view of Object.values<any>(over)) {
    assert.equal(view.endedAt, (await read("archivedGames/1000-990010")).updatedAt)
    assert.ok(view.players.every((player: any) => player.role !== undefined))
  }
  // Even an entry that was missing says all the page needs
  assert.deepEqual(
    (await historyOf("randId1")).find((info: any) => info.code === "990010"),
    {
      code: "990010",
      createdAt: 1000,
      startedAt: (await read("archivedGames/1000-990010")).startedAt,
      playerCount: 7,
      visibility: "private",
      status: "gameEnded",
      subStatus: "gameEnded_fascist",
      archived: true,
      team: "fascist",
    },
  )
})

test("games played recently, or of an unknown age, are left alone", async () => {
  await putIdleGame("990020", 47 / 24)
  await putIdleGame("990021", 0.9 / 24, lobby)
  await putIdleGame("990022", 0)
  // Created long ago, but played yesterday
  await putIdleGame("990023", 300)
  await write("ongoingGames/990023/updatedAt", daysAgo(1))
  // From before updatedAt, or damaged
  await putGame("990024", game({ ...nominating, createdAt: daysAgo(300) }))
  await putGame("990025", game({ ...lobby, createdAt: daysAgo(300) }))
  for (const [i, odd] of ["long ago", true, 0, -5, { a: 1 }].entries()) {
    await putGame(`99003${i}`, game({ ...nominating, updatedAt: odd }))
  }
  const before: any = await read("ongoingGames")

  const created: string = await newGame()

  const after: any = await read("ongoingGames")
  delete after[created]
  assert.deepEqual(after, before)
  assert.equal(await read("archivedGames"), null)
  assert.equal(Object.keys(await read("playerViews/990020")).length, 7)
})

test("games in progress don't keep the new one from closing an old lobby", async () => {
  // Older than the lobby, but a game may be left for longer
  for (let i: number = 0; i < 7; i++) await putIdleGame(`99009${i}`, (40 - i) / 24)
  await putIdleGame("990099", 2 / 24, lobby)
  await newGame()
  assert.equal(await getGame("990099"), null)
  assert.equal(Object.keys(await read("ongoingGames")).length, 8)
  assert.equal(await read("archivedGames"), null)
})

test("a game that a request is working on is left alone", async () => {
  await putIdleGame("990040", 31)
  await putIdleGame("990041", 31, lobby)
  for (const code of ["990040", "990041"]) {
    await write(`gameLocks/${code}`, { token: "a move", expiresAt: Date.now() + 60_000 })
  }
  const before: string = await stateNow()
  await cleanUpOldGames()
  assert.equal(await stateNow(), before)
  assert.equal(await read("archivedGames"), null)
  for (const code of ["990040", "990041"]) assert.equal((await lockOf(code)).token, "a move")
})

/**
 * Runs each game's change right before the cleanup, which has already read the game, locks it. One
 * change at a time: together, they'd each wait for the emulator to start one more process, and the
 * cleanup only has CLEANUP_MAX_MS.
 */
function beforeLock(t: TestContext, changes: Record<string, () => Promise<unknown>>): void {
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  let previous: Promise<unknown> = Promise.resolve()
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = async (...args: Parameters<typeof real>) => {
    const code: string = args[0].key as string
    const change: (() => Promise<unknown>) | undefined = changes[code]
    delete changes[code]
    if (change !== undefined) await (previous = previous.then(change))
    return real(...args)
  }
}

test("a game someone comes back to during the cleanup is left alone", async (t: TestContext) => {
  await putIdleGame("990050", 31)
  await putIdleGame("990051", 31, lobby)
  await putIdleGame("990052", 31, lobby)
  await putIdleGame("990053", 31)
  let played: ApiResult | undefined
  beforeLock(t, {
    "990050": async () => {
      played = await act("990050", { type: "nominate", chancellorId: "randId3" }, { as: "randId1" })
    },
    "990051": () => api("unJoinGame", { code: "990051" }, { as: "randId5" }),
    // Closed by its owner meanwhile: it must not come back
    "990052": () => api("unJoinGame", { code: "990052" }, { as: "randId0" }),
  })
  await cleanUpOldGames()

  assert.equal(played?.status, 200, played?.body)
  assert.equal((await getGame("990050")).subStatus, "election_voting")
  assert.equal(Object.keys(await read("playerViews/990050")).length, 7)
  assert.equal(Object.keys((await getGame("990051")).players).length, 6)
  assert.deepEqual(Object.keys(await read("ongoingGames")).sort(), ["990050", "990051"])
  assert.equal(Object.keys(await read("archivedGames")).length, 1, "only the game left alone")
  assert.equal(await read("gameLocks"), null)
})

test("one new game removes at most 5 old ones, oldest first, and the next goes on", async () => {
  for (let i: number = 0; i < 7; i++) await putIdleGame(`99006${i}`, 50 - i)
  const first: string = await newGame()
  assert.deepEqual(
    Object.keys(await read("ongoingGames")).sort(),
    ["990065", "990066", first].sort(),
  )
  const second: string = await newGame()
  assert.deepEqual(Object.keys(await read("ongoingGames")).sort(), [first, second].sort())
  assert.equal(Object.keys(await read("archivedGames")).length, 7)
})

test("several games created at once remove the same old games without harm", async () => {
  for (let i: number = 0; i < 4; i++) await putIdleGame(`99007${i}`, 31)
  await write("gameCreations/creator", null)
  const results: ApiResult[] = await Promise.all(
    Array.from({ length: 4 }, () => api("newGame", {}, { as: "creator" })),
  )
  const codes: string[] = results.map((res: ApiResult) => {
    assert.equal(res.status, 201, res.body)
    return JSON.parse(res.body).code
  })
  // Any that all four found busy goes with the next game
  codes.push(await newGame())
  assert.deepEqual(Object.keys(await read("ongoingGames")).sort(), codes.sort())
  assert.equal(Object.keys(await read("archivedGames")).length, 4)
  assert.equal(await read("gameLocks"), null)
})

test("a cleanup that fails or hangs changes nothing, and never fails the caller", async (t: TestContext) => {
  await putIdleGame("990080", 31)
  await putIdleGame("990081", 31, lobby)
  const before: string = await stateNow()
  t.mock.method(console, "warn", () => undefined)
  const errors: { mock: { callCount: () => number } } = t.mock.method(
    console,
    "error",
    () => undefined,
  )

  // The locks can't be taken
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = () => Promise.reject(new Error("disconnect"))
  await cleanUpOldGames()
  assert.equal(await stateNow(), before)

  // A lock about to expire: another request may already have the game
  lockDatabase.transaction = (ref: admin.database.Reference, update: (current: any) => any) =>
    real(ref, (current: any) => {
      const lock: any = update(current)
      return lock?.expiresAt === undefined ? lock : { ...lock, expiresAt: Date.now() + 500 }
    })
  await cleanUpOldGames()
  assert.equal(await stateNow(), before)
  lockDatabase.transaction = real

  // The old games can't be read, then the database doesn't answer
  const query: object = Object.getPrototypeOf(admin.database().ref("x").orderByKey())
  const once: any = t.mock.method(query as any, "once", () => Promise.reject(new Error("no")))
  await cleanUpOldGames()
  once.mock.mockImplementation(() => new Promise(() => undefined))
  const start: number = Date.now()
  await cleanUpOldGames()
  assert.ok(Date.now() - start < CLEANUP_MAX_MS + 1_000)
  once.mock.restore()
  assert.equal(await stateNow(), before)
  assert.ok(errors.mock.callCount() >= 4, "each failure is logged")

  await cleanUpOldGames()
  assert.equal(await read("ongoingGames"), null, "and the next cleanup removes them")
})

/// The task that each game has

const keyOf: (code: string) => Promise<string> = async (code: string) =>
  `${(await getGame(code)).createdAt}-${code}`

/** Wakes the task of a stored game. Returns in how many hours it wakes up again. */
async function wake(key: string): Promise<number | undefined> {
  const [createdAt, code]: string[] = key.split("-")
  const delay: number | undefined = await checkGame(code, Number(createdAt))
  return delay === undefined ? undefined : Math.round((delay / HOUR_MS) * 10) / 10
}

test("a lobby is closed an hour after its last change, even with players still in it", async () => {
  const code: string = "990101"
  await putIdleGame(code, 0.7 / 24, lobby)
  const key: string = await keyOf(code)
  assert.equal(await wake(key), 0.3, "not yet")
  assert.notEqual(await getGame(code), null)

  await write(`ongoingGames/${code}/updatedAt`, daysAgo(1.1 / 24))
  await write(`ongoingGames/${code}/connected/randId1`, true)
  assert.equal(await wake(key), 48, "to remove what it leaves")
  assert.equal(await getGame(code), null)
  assert.equal(await read(`playerViews/${code}`), null)
  assert.equal(await read("archivedGames"), null)
  for (const player of PLAYERS) assert.deepEqual(await historyOf(player), [], player)

  // Each of its players can still be told why
  const notes: any = await read(`archivedViews/${key}`)
  assert.deepEqual(Object.keys(notes).sort(), PLAYERS)
  for (const { closedAt, ...note } of Object.values<any>(notes)) {
    assert.deepEqual(note, { status: "deleted", reason: "inactive" })
    assert.ok(Date.now() - closedAt < 60_000)
  }

  await write(`archivedViews/${key}/randId0/closedAt`, daysAgo(1))
  assert.equal(await wake(key), 24)
  assert.notEqual(await read(`archivedViews/${key}`), null)
  await write(`archivedViews/${key}/randId0/closedAt`, daysAgo(2.1))
  assert.equal(await wake(key), undefined, "nothing is left to do")
  assert.equal(await read("archivedViews"), null)
})

test("a lobby that its owner closed leaves nothing", async () => {
  await putIdleGame("990102", 0, lobby)
  const key: string = await keyOf("990102")
  assert.equal((await api("unJoinGame", { code: "990102" }, { as: "randId0" })).status, 200)
  assert.equal(await read("archivedViews"), null)
  assert.equal(await wake(key), undefined)
})

test("a game that wasn't finished is archived 48 hours after its last move", async () => {
  await putIdleGame("990103", 47 / 24)
  const key: string = await keyOf("990103")
  assert.equal(await wake(key), 1)
  assert.notEqual(await getGame("990103"), null)
  await write("ongoingGames/990103/updatedAt", daysAgo(2.01))
  assert.equal(await wake(key), undefined)
  assert.equal(await getGame("990103"), null)
  const views: any = await read(`archivedViews/${key}`)
  assert.equal(views.randId1.status, "election")
  assert.equal(views.randId1.endedAt, undefined, "it never ended")
  assert.equal(await wake(key), undefined, "waking up again changes nothing")
  assert.deepEqual(await read(`archivedViews/${key}`), views)
})

test("a finished game that couldn't be archived at its end is archived by its task", async () => {
  await putIdleGame("990104", 0, { status: "gameEnded", subStatus: "gameEnded_liberal" })
  const key: string = await keyOf("990104")
  assert.equal(await wake(key), undefined)
  assert.equal(await getGame("990104"), null)
  assert.notEqual(await read(`archivedGames/${key}`), null)
})

test("a task leaves another game with the same code alone, and waits for a busy one", async () => {
  await putIdleGame("990105", 31)
  const before: string = await stateNow()
  assert.equal(await wake("1234-990105"), undefined)
  assert.equal(await stateNow(), before)

  await write("gameLocks/990105", { token: "a move", expiresAt: Date.now() + 60_000 })
  assert.equal(await checkGame("990105", (await getGame("990105")).createdAt), 60_000)
  assert.equal(await stateNow(), before)
})

test("a task goes back to sleep until its game may need it", async (t: TestContext) => {
  const added: [GameTask, number][] = []
  t.mock.method(taskQueue, "add", async (task: GameTask, delayMs: number) => {
    added.push([task, delayMs])
  })
  await putIdleGame("990106", 0)
  const { createdAt } = await getGame("990106")
  await runGameTask({ code: "990106", createdAt })
  assert.equal(added.length, 1)
  assert.deepEqual(added[0][0], { code: "990106", createdAt })
  assert.ok(Math.abs(added[0][1] - 48 * HOUR_MS) < 60_000)

  await runGameTask({ code: "990107", createdAt })
  assert.equal(added.length, 1, "the game is gone: so is its task")
})

test("a game is created even if its task can't be made", async (t: TestContext) => {
  const errors: { mock: { callCount: () => number } } = t.mock.method(
    console,
    "error",
    () => undefined,
  )
  const task: GameTask = { code: "990108", createdAt: 1 }
  const add: any = t.mock.method(taskQueue, "add", () => Promise.reject(new Error("no")))
  await scheduleGameCheck(task)
  assert.deepEqual(add.mock.calls[0].arguments, [task, HOUR_MS])
  add.mock.mockImplementation(() => new Promise(() => undefined))
  const start: number = Date.now()
  await scheduleGameCheck(task)
  assert.ok(Date.now() - start < 4_000)
  assert.equal(errors.mock.callCount(), 2)
})
