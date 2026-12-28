/** The Game history page: the index behind it (see src/game-index.ts), and filling it once. */
import * as assert from "node:assert/strict"
import { after, before, beforeEach, test, TestContext } from "node:test"

import * as admin from "firebase-admin"

import { gamesOfPlayer } from "../src/game-index"
import { lockDatabase } from "../src/handlers/game-lock"

import { act, api, ApiResult, game, getGame, lockOf, putGame, read, sleep, write } from "./helpers"

const FILLED: string = "migrations/userGames"

const started: Record<string, unknown> = {
  status: "election",
  subStatus: "election_presidentChoosingChancellor",
  currentSession: { presidentId: "randId1" },
  policies: { drawPile: "liberal,liberal,fascist,fascist" },
}
const ended: Record<string, unknown> = { status: "gameEnded", subStatus: "gameEnded_fascist" }
/** A lobby as stored before the index and the player views. */
const oldLobby: Record<string, unknown> = {
  status: "waiting",
  startedAt: null,
  gameType: null,
  executiveActions: null,
  lastPresidentId: null,
}

// Some tests run the fill in this process, to choose what happens in the middle of it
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
  for (const node of ["ongoingGames", "gameLocks", "userGames", FILLED]) await write(node, null)
})

async function call(path: string, code: string, as: string, body: object = {}): Promise<void> {
  const res: ApiResult = await api(path, { code, ...body }, { as })
  assert.equal(res.status, 200, `${path} as ${as}: ${res.body}`)
}

async function historyOf(player: string): Promise<any[]> {
  const res: ApiResult = await api("getGamesForSelf", {}, { as: player })
  assert.equal(res.status, 200, res.body)
  return JSON.parse(res.body)
}

const codesOf: (player: string) => Promise<string[]> = async (player: string) =>
  (await historyOf(player)).map((info: any) => info.code)

test("a player's history follows a game from its creation to its end", async () => {
  await write(FILLED, true)
  const created: ApiResult = await api("newGame", {}, { as: "ann" })
  assert.equal(created.status, 201, created.body)
  const { code } = JSON.parse(created.body)
  const { createdAt } = await getGame(code)
  const lobby: object = { code, createdAt, visibility: "private", status: "waiting" }
  assert.deepEqual(await historyOf("ann"), [{ ...lobby, playerCount: 1 }])
  assert.deepEqual(await historyOf("ben"), [])

  for (const player of ["ben", "cat", "dan", "eve", "fay"]) await call("joinGame", code, player)
  for (const player of ["ann", "ben", "fay"]) {
    assert.deepEqual(await historyOf(player), [{ ...lobby, playerCount: 6 }], player)
  }

  await call("unJoinGame", code, "fay")
  assert.deepEqual(await historyOf("fay"), [])
  assert.deepEqual(await historyOf("ben"), [{ ...lobby, playerCount: 5 }])

  await call("setGameVisibility", code, "ann", { visibility: "public" })
  await call("startGame", code, "ann", { hidePicsGameInfo: false, skipLongIntro: true })
  const { startedAt } = await getGame(code)
  const playing: object = { ...lobby, playerCount: 5, startedAt, visibility: "public" }
  assert.deepEqual(await historyOf("ben"), [{ ...playing, status: "settingUp" }])

  // Skip the intro
  await write(`ongoingGames/${code}/pendingTransition/at`, Date.now() - 1)
  await call("advance", code, "ann")
  const nominating: any = await getGame(code)
  const president: string = nominating.currentSession.presidentId
  const chancellor: string = president === "ben" ? "cat" : "ben"
  const nomination: Record<string, unknown> = { type: "nominate", chancellorId: chancellor }
  assert.equal((await act(code, nomination, { as: president })).status, 200)
  const voting: any = await getGame(code)
  assert.deepEqual(await historyOf("cat"), [
    { ...playing, status: "election", subStatus: "election_voting" },
  ])
  assert.ok(voting.updatedAt >= nominating.updatedAt && voting.updatedAt <= Date.now())
})

test("a game that ends shows how it ended to all its players, executed ones included", async () => {
  await write(FILLED, true)
  const code: string = "980001"
  await putGame(
    code,
    game({
      status: "presidentialPower",
      subStatus: "presidentialPower_execution",
      currentSession: { presidentId: "randId1", chancellorId: "randId3" },
      policies: { drawPile: "liberal,liberal,fascist", board: { fascist: 4 } },
    }),
  )
  assert.equal(
    (await act(code, { type: "usePower", targetId: "randId0" }, { as: "randId1" })).status,
    200,
  )
  for (const [player, team] of [
    ["randId0", "fascist"],
    ["randId6", "liberal"],
  ]) {
    const [info] = await historyOf(player)
    assert.equal(info.status, "gameEnded")
    assert.equal(info.subStatus, "gameEnded_liberal")
    assert.equal(info.team, team)
  }
})

test("a closed lobby leaves everyone's history, and its code can be used again", async () => {
  await write(FILLED, true)
  const code: string = "980002"
  await putGame(code, game({ ...oldLobby, createdAt: 1000 }, 3))
  await call("syncView", code, "randId1")
  assert.deepEqual(await codesOf("randId1"), [code])
  await call("unJoinGame", code, "randId0")
  assert.equal(await getGame(code), null)
  assert.equal(await read("userGames"), null, "nothing left")

  // Another game with the code of one that stays in the history
  await putGame(code, game({ ...started, createdAt: 2000 }))
  await call("syncView", code, "randId1")
  await putGame(code, game({ ...started, createdAt: 3000 }))
  await call("syncView", code, "randId1")
  assert.deepEqual(
    (await historyOf("randId1")).map((info: any) => info.createdAt),
    [3000, 2000],
  )
})

test("the games that ended before entries had a team get it once, wherever they are", async (t: TestContext) => {
  await write(FILLED, true)
  const entry: (code: string, createdAt: number, extra?: object) => object = (
    code: string,
    createdAt: number,
    extra: object = {},
  ) => ({ code, createdAt, rev: 3, playerCount: 7, visibility: "private", ...ended, ...extra })
  await putGame("980030", game({ ...ended, createdAt: 1000 }))
  await write("archivedGames/2000-980031", game({ ...ended, createdAt: 2000 }))
  // This code is another game's by now
  await putGame("980031", game({ ...started, createdAt: 9000 }, 7, { 1: { role: "liberal" } }))
  await write("userGames/randId1", {
    "1000-980030": entry("980030", 1000),
    "2000-980031": entry("980031", 2000, { archived: true }),
    "3000-980032": entry("980032", 3000),
    "4000-980033": entry("980033", 4000, started),
  })
  const teams: () => Promise<unknown[]> = async () =>
    (await historyOf("randId1")).map((info: any) => info.team)

  // The newest first: still being played, nowhere to be found, archived, still there
  const expected: unknown[] = [undefined, "unknown", "fascist", "fascist"]
  assert.deepEqual(await teams(), expected)
  assert.deepEqual(await read("userGames/randId1/2000-980031"), {
    ...entry("980031", 2000, { archived: true }),
    team: "fascist",
  })

  // The games aren't read again
  await write("ongoingGames/980030/players/1/role", "liberal")
  assert.deepEqual(await teams(), expected)

  // One that can't be read leaves the others alone, and is tried again
  await write("userGames/randId1/1000-980030/team", null)
  t.mock.method(console, "error", () => undefined)
  const real: typeof admin.database.prototype.ref = admin.database().ref
  const database: admin.database.Database = admin.database()
  database.ref = ((path: string) => {
    if (path === "ongoingGames") throw new Error("disconnect")
    return real.call(database, path)
  }) as typeof real
  t.after(() => (database.ref = real))
  const failed: any[] = await gamesOfPlayer("randId1")
  assert.deepEqual(
    failed.map((info: any) => info.team),
    [undefined, "unknown", "fascist", undefined],
  )
  database.ref = real
  assert.deepEqual(await teams(), [undefined, "unknown", "fascist", "liberal"])
})

/** Games written straight in the format from before the index. */
async function putOldGames(): Promise<void> {
  await putGame("980010", game({ ...oldLobby, createdAt: 1000, connected: { randId0: true } }, 2))
  await putGame("980011", game({ ...started, createdAt: 3000, startedAt: 3500, rev: 4 }))
  await putGame("980012", game({ ...ended, createdAt: 2000, startedAt: 2500 }, 5))
  // As damaged as a game can be
  await putGame("980013", { connected: { randId0: true } })
  await putGame("980014", { players: [{ id: "randId0" }, { name: "no id" }, { id: "a/b" }] })
  await putGame("980015", true)
}

test("the first call shows the games from before the index, and adds them to it", async () => {
  await putOldGames()
  const lobby: object = { code: "980010", createdAt: 1000, status: "waiting" }
  const over: object = { code: "980012", createdAt: 2000, startedAt: 2500, ...ended }
  const playing: object = { code: "980011", createdAt: 3000, startedAt: 3500 }
  const { status, subStatus } = started
  const expected: object[] = [
    { ...playing, visibility: "private", playerCount: 7, status, subStatus },
    { ...over, visibility: "private", playerCount: 5, team: "fascist" },
    { ...lobby, visibility: "private", playerCount: 2 },
  ]
  assert.deepEqual(await historyOf("randId1"), expected, "from every game")
  assert.equal(await read(FILLED), true)
  assert.deepEqual(await historyOf("randId1"), expected, "from the index")
  assert.deepEqual(await codesOf("randId4"), ["980011", "980012"], "only their own games")
  assert.deepEqual(await codesOf("randId0"), ["980011", "980012", "980010", "980014"])
  assert.deepEqual(await historyOf("stranger"), [])

  assert.equal(await read("ongoingGames/980010/updatedAt"), 1000, "a lobby: its creation")
  assert.equal(await read("ongoingGames/980011/updatedAt"), 3500, "a started game: its start")
  assert.equal(await read("ongoingGames/980013/updatedAt"), null, "unknown")
  assert.equal(await read("ongoingGames/980011/rev"), 4, "the game isn't changed otherwise")
  assert.equal(await read("gameLocks"), null, "every lock is released")

  // The games aren't read again: this one, written behind the API's back, doesn't show
  await putGame("980016", game({ ...started, createdAt: 4000 }))
  assert.deepEqual(await codesOf("randId4"), ["980011", "980012"])
})

test("a game that can't be added yet leaves the index incomplete, and the next call goes on", async () => {
  await putOldGames()
  await write("gameLocks/980011", { token: "a move", expiresAt: Date.now() + 60_000 })
  assert.deepEqual(
    await codesOf("randId1"),
    ["980011", "980012", "980010"],
    "still answers in full",
  )
  assert.equal(await read(FILLED), null)
  assert.equal((await lockOf("980011")).token, "a move", "the move keeps its lock")
  assert.deepEqual(Object.keys(await read("userGames/randId1")).sort(), [
    "1000-980010",
    "2000-980012",
  ])

  await write("gameLocks/980011", null)
  assert.deepEqual(await codesOf("randId1"), ["980011", "980012", "980010"])
  assert.equal(await read(FILLED), true)
  assert.deepEqual(await codesOf("randId1"), ["980011", "980012", "980010"])
})

/** Runs each game's change right before the fill, which has already read the game, locks it. */
function beforeLock(t: TestContext, changes: Record<string, () => Promise<void>>): void {
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = async (...args: Parameters<typeof real>) => {
    const code: string = args[0].key as string
    const change: (() => Promise<void>) | undefined = changes[code]
    delete changes[code]
    await change?.()
    return real(...args)
  }
}

test("a game that ends while the index is filled stays ended in the history", async (t: TestContext) => {
  const code: string = "980020"
  await putGame(code, game({ ...started, createdAt: 1000, rev: 8 }))
  beforeLock(t, {
    [code]: async () => {
      // What a move writes (see commitGame)
      await putGame(code, game({ ...ended, createdAt: 1000, rev: 9, updatedAt: 5000 }))
      await write(`userGames/randId1/1000-${code}`, { code, rev: 9, createdAt: 1000, ...ended })
    },
  })
  await gamesOfPlayer("randId1")

  assert.equal(await read(FILLED), true)
  const [info] = await historyOf("randId1")
  assert.deepEqual([info.status, info.subStatus], ["gameEnded", "gameEnded_fascist"])
  assert.equal((await read(`userGames/randId1/1000-${code}`)).rev, 9)
  assert.equal((await getGame(code)).updatedAt, 5000)
})

test("a lobby closed, or left, while the index is filled doesn't come back", async (t: TestContext) => {
  const [closed, left]: string[] = ["980021", "980022"]
  await putGame(closed, game({ ...oldLobby, createdAt: 1000 }, 3))
  await putGame(left, game({ ...oldLobby, createdAt: 2000 }, 3))
  beforeLock(t, {
    [closed]: () => call("unJoinGame", closed, "randId0"),
    [left]: () => call("unJoinGame", left, "randId2"),
  })
  await gamesOfPlayer("randId1")

  assert.equal(await read(FILLED), true)
  assert.equal(await getGame(closed), null, "the game isn't written again")
  assert.deepEqual(await codesOf("randId1"), [left])
  assert.deepEqual(await codesOf("randId2"), [])
})

test("filling the index that fails still shows the games, and is tried again", async (t: TestContext) => {
  await putOldGames()
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  t.mock.method(console, "warn", () => undefined)
  t.mock.method(console, "error", () => undefined)
  lockDatabase.transaction = () => Promise.reject(new Error("disconnect"))
  assert.equal((await gamesOfPlayer("randId1")).length, 3)
  assert.equal(await read(FILLED), null)

  lockDatabase.transaction = real
  assert.equal((await gamesOfPlayer("randId1")).length, 3)
  assert.equal(await read(FILLED), true)
})

test("players opening their history together, before the index is there, all get their games", async () => {
  await putOldGames()
  const all: string[][] = await Promise.all(
    ["randId0", "randId1", "randId2", "randId4"].map(codesOf),
  )
  assert.deepEqual(
    all.map((codes: string[]) => codes.length),
    [4, 3, 2, 2],
  )
  // A game that one call was adding looked busy to another: at worst, one more call completes it
  await sleep(100)
  await codesOf("randId1")
  assert.equal(await read(FILLED), true)
  assert.deepEqual(await codesOf("randId1"), ["980011", "980012", "980010"])
})
