/** Joining a lobby, getting back into a game, the public games list and the creation limit. */
import * as assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { api, ApiResult, game, getGame, putGame, read, recordEvents, sleep, write } from "./helpers"

const waiting: Record<string, unknown> = {
  status: "waiting",
  gameType: null,
  executiveActions: null,
  lastPresidentId: null,
  startedAt: null,
}

const started: Record<string, unknown> = {
  status: "election",
  subStatus: "election_presidentChoosingChancellor",
  currentSession: { presidentId: "randId1" },
  policies: {
    drawPile: "liberal,liberal,fascist,fascist,liberal",
    board: { liberal: 0, fascist: 0 },
  },
}

for (const [what, code, overrides] of [
  ["waiting", "940001", waiting],
  ["started", "940002", started],
] as [string, string, Record<string, unknown>][]) {
  test(`a full ${what} game lets its own players back in, and turns others away`, async () => {
    await putGame(code, game({ ...overrides, rev: 1 }, 10))
    const before: any = await getGame(code)

    for (const member of ["randId0", "randId3", "randId9"]) {
      const res: ApiResult = await api("joinGame", { code }, { as: member })
      assert.equal(res.error, "ALREADY_IN_GAME", `${member}: ${res.body}`)
      assert.equal(res.status, 409)
    }
    const outsider: ApiResult = await api("joinGame", { code }, { as: "outsider" })
    assert.equal(outsider.error, "GAME_FULL", outsider.body)
    assert.equal(outsider.status, 409)

    assert.deepEqual(await getGame(code), before, "nothing changed in the game")
  })
}

test("an outsider can't join a started game that has room", async () => {
  const code: string = "940003"
  await putGame(code, game(started, 7))
  assert.equal((await api("joinGame", { code }, { as: "randId6" })).error, "ALREADY_IN_GAME")
  assert.equal((await api("joinGame", { code }, { as: "outsider" })).error, "GAME_STARTED")
  assert.equal(Object.keys((await getGame(code)).players).length, 7)
})

test("a member who lost their right to read the game gets it back by joining again", async () => {
  const code: string = "940004"
  const stored: Record<string, unknown> = game(started, 10)
  const connected: Record<string, boolean> = stored.connected as Record<string, boolean>
  delete connected.randId3
  connected.randId4 = false
  await putGame(code, stored)

  assert.equal((await api("joinGame", { code }, { as: "randId3" })).error, "ALREADY_IN_GAME")
  assert.equal((await api("joinGame", { code }, { as: "randId4" })).error, "ALREADY_IN_GAME")
  assert.equal((await api("joinGame", { code }, { as: "outsider" })).error, "GAME_FULL")

  const after: any = await getGame(code)
  assert.equal(after.connected.randId3, true, "restored")
  assert.equal(after.connected.randId4, false, "a player marked offline stays as they are")
  assert.ok(!("outsider" in after.connected), "an outsider gets nothing")
})

test("joining adds the player and their right to read the game in a single write", async () => {
  const code: string = "940005"
  await putGame(code, game({ ...waiting, rev: 1 }, 5))
  const recording: { events: { type: string; data: any }[]; stop: () => void } = recordEvents(
    `ongoingGames/${code}`,
  )
  await sleep(500)
  const before: number = Date.now()
  const res: ApiResult = await api("joinGame", { code }, { as: "joiner" })
  assert.equal(res.status, 200, res.body)
  assert.deepEqual(JSON.parse(res.body), { code })
  await sleep(500)
  recording.stop()

  // The first event is the game as it was
  const writes: { type: string; data: any }[] = recording.events.slice(1)
  assert.equal(writes.length, 1, JSON.stringify(writes))
  const written: string = JSON.stringify(writes[0].data)
  assert.ok(written.includes('"id":"joiner"'), `the player: ${written}`)
  assert.ok(/"connected\/joiner":true|"connected":\{"joiner":true\}/.test(written), written)

  // Stored as before: under a new push key, with the time of the join as priority
  const exported: any = await (
    await fetch(`http://127.0.0.1:9000/ongoingGames/${code}.json?ns=demo-shtest&format=export`, {
      headers: { Authorization: "Bearer owner" },
    })
  ).json()
  const [key, player] = Object.entries(exported.players).at(-1) as [string, any]
  assert.match(key, /^-[\w-]{19}$/, "a push key")
  assert.deepEqual(Object.keys(player).sort(), [".priority", "id", "name"])
  assert.deepEqual([player.id, player.name], ["joiner", "joiner"])
  assert.ok(player[".priority"] >= before && player[".priority"] <= Date.now())
  assert.equal(exported.connected.joiner, true)
  assert.equal(Object.keys(exported.players).length, 6)
})

test("the public games list is unchanged: public games someone is connected to, newest first", async () => {
  const lobbyOf: (createdAt: number, overrides?: Record<string, unknown>) => object = (
    createdAt: number,
    overrides: Record<string, unknown> = {},
  ) => game({ ...waiting, visibility: "public", createdAt, ...overrides }, 5)

  await putGame("940010", lobbyOf(3000))
  await putGame(
    "940011",
    lobbyOf(5000, { ...started, startedAt: 6000, connected: { randId0: false, randId1: true } }),
  )
  await putGame("940012", lobbyOf(7000, { visibility: "private" }))
  await putGame("940013", lobbyOf(7000, { status: "gameEnded", subStatus: "gameEnded_liberal" }))
  await putGame("940014", lobbyOf(7000, { status: "deleted" }))
  await putGame("940015", lobbyOf(7000, { connected: { randId0: false, randId1: false } }))
  await putGame("940016", lobbyOf(7000, { connected: null }))
  await putGame("940017", lobbyOf(7000, { visibility: null }))
  await putGame("940018", lobbyOf(4000))

  /** The list, checked as a whole, then cut down to this test's games. */
  const listed: () => Promise<any[]> = async () => {
    const res: ApiResult = await api("getActivePublicGames")
    assert.equal(res.status, 200, res.body)
    const all: any[] = JSON.parse(res.body)
    assert.ok(
      all.every((info: any) => info.visibility === "public"),
      "only public games",
    )
    const createdAts: number[] = all.map((info: any) => info.createdAt)
    assert.deepEqual(
      createdAts,
      [...createdAts].sort((a: number, b: number) => b - a),
      "newest first",
    )
    return all.filter((info: any) => /^94001\d$/.test(info.code))
  }
  const expected: object[] = [
    {
      code: "940011",
      createdAt: 5000,
      playerCount: 2,
      startedAt: 6000,
      visibility: "public",
      status: "election",
      subStatus: "election_presidentChoosingChancellor",
    },
    { code: "940018", createdAt: 4000, playerCount: 5, visibility: "public", status: "waiting" },
    { code: "940010", createdAt: 3000, playerCount: 5, visibility: "public", status: "waiting" },
  ]

  // In the emulator the rules, and so the index, apply to another database than the functions'
  assert.deepEqual(await listed(), expected, "without the index: every game is downloaded")

  // The same rules on the functions' database: now only the public games are downloaded
  const rules: string = readFileSync(join(__dirname, "../../../database.rules.json"), "utf8")
  const database: string = "http://127.0.0.1:9000"
  const admin: Record<string, string> = { Authorization: "Bearer owner" }
  const uploaded: Response = await fetch(`${database}/.settings/rules.json?ns=demo-shtest`, {
    method: "PUT",
    headers: admin,
    body: rules,
  })
  assert.equal(uploaded.status, 200, await uploaded.text())
  // A query through the REST API is refused when it has no index
  const query: Response = await fetch(
    `${database}/ongoingGames.json?ns=demo-shtest&orderBy="visibility"&equalTo="public"`,
    { headers: admin },
  )
  assert.equal(query.status, 200, await query.text())
  assert.deepEqual(await listed(), expected, "with the index")
})

test("the 11th game a player creates within an hour is refused, until an hour has passed", async () => {
  const uid: string = "keen-creator"
  await write(`gameCreations/${uid}`, null)
  await write("gameCreations/another-creator", null)
  for (let i: number = 1; i <= 10; i++) {
    const res: ApiResult = await api("newGame", {}, { as: uid })
    assert.equal(res.status, 201, `game ${i}: ${res.body}`)
  }
  const refused: ApiResult = await api("newGame", {}, { as: uid })
  assert.equal(refused.status, 429, refused.body)
  assert.equal(refused.error, "RATE_LIMITED")
  assert.equal((await api("newGame", {}, { as: "another-creator" })).status, 201, "per account")

  // As if two of the ten had been created more than an hour ago
  const stored: Record<string, number> = await read(`gameCreations/${uid}`)
  const [first, second] = Object.keys(stored)
  const anHourAgo: number = Date.now() - 60 * 60 * 1000 - 1000
  await write(`gameCreations/${uid}`, { ...stored, [first]: anHourAgo, [second]: anHourAgo })

  assert.equal((await api("newGame", {}, { as: uid })).status, 201)
  assert.equal((await api("newGame", {}, { as: uid })).status, 201)
  assert.equal((await api("newGame", {}, { as: uid })).error, "RATE_LIMITED")
})

test("simulated dev requests can create any number of games", async () => {
  const results: ApiResult[] = []
  for (let i: number = 0; i < 12; i++) {
    results.push(await api("newGame"))
  }
  assert.deepEqual(
    results.map((res: ApiResult) => res.status),
    Array(12).fill(201),
  )
})
