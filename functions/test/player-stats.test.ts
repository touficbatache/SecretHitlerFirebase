/** The profile pages and the leaderboard: the saved statistics (see src/player-stats.ts). */
import * as assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"

import * as admin from "firebase-admin"

import { act, api, ApiResult, game, putGame, read, write } from "./helpers"

before(() => {
  assert.ok(process.env.FIREBASE_DATABASE_EMULATOR_HOST, "only runs against the emulator")
  assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "only runs against the emulator")
  admin.initializeApp({ projectId: "demo-shtest" })
})

after(async () => {
  await write("", null)
  await admin.app().delete()
})

beforeEach(async () => {
  await write("", null)
  await write("migrations/userGames", true)
})

/** Plays the last move of a game: randId1 executes Hitler, so randId3 to randId6 win. */
async function finishGame(code: string): Promise<void> {
  await putGame(
    code,
    game({
      status: "presidentialPower",
      subStatus: "presidentialPower_execution",
      currentSession: { presidentId: "randId1", chancellorId: "randId3" },
      policies: { drawPile: "liberal,liberal,fascist", board: { fascist: 4 } },
    }),
  )
  const execution: Record<string, unknown> = { type: "usePower", targetId: "randId0" }
  assert.equal((await act(code, execution, { as: "randId1" })).status, 200)
}

async function statsOf(player: string): Promise<any> {
  const res: ApiResult = await api("getStats", {}, { as: player })
  assert.equal(res.status, 200, res.body)
  return JSON.parse(res.body)
}

test("a player's statistics follow their finished games, and are counted once", async () => {
  const { record, players } = await statsOf("randId3")
  assert.deepEqual(record.liberal, { won: 0, lost: 0 })
  assert.deepEqual(players, [])

  await finishGame("990001")
  const first: any = await statsOf("randId3")
  assert.deepEqual(first.record.liberal, { won: 1, lost: 0 })
  assert.equal(first.players.length, 6)
  const { id, name, theirs, together, against } = first.players.find(
    (player: any) => player.id === "randId0",
  )
  assert.deepEqual(
    { id, name, theirs, together, against },
    {
      id: "randId0",
      name: "p0",
      theirs: { won: 0, lost: 1 },
      together: { won: 0, lost: 0 },
      against: { won: 1, lost: 0 },
    },
  )
  assert.equal((await statsOf("randId1")).record.executedHitler, 1)
  assert.equal((await statsOf("randId0")).record.timesExecuted, 1)

  // Without the games, only the saved statistics can answer
  const archived: any = await read("archivedGames")
  await write("archivedGames", null)
  assert.deepEqual(await statsOf("randId3"), first)
  await write("archivedGames", archived)

  await finishGame("990002")
  const second: any = await statsOf("randId3")
  assert.deepEqual(second.record.liberal, { won: 2, lost: 0 })
  assert.equal(second.record.streak, 2)
})

test("statistics that miss a game aren't saved", async () => {
  await finishGame("990003")
  const archived: any = await read("archivedGames")
  await write("archivedGames", null)
  assert.deepEqual((await statsOf("randId3")).record.liberal, { won: 0, lost: 0 })
  await write("archivedGames", archived)
  assert.deepEqual((await statsOf("randId3")).record.liberal, { won: 1, lost: 0 })
})

test("the other players have the name of their account today", async () => {
  await finishGame("990004")
  await admin.auth().createUser({ uid: "randId4", displayName: " renamed " })
  try {
    const { players } = await statsOf("randId3")
    const names: string[] = players.map((player: any) => player.name).sort()
    assert.deepEqual(names, ["p0", "p1", "p2", "p5", "p6", "renamed"])
  } finally {
    await admin.auth().deleteUser("randId4")
  }
})

test("only somebody who finished a game with a player can see their record", async () => {
  await finishGame("990005")
  const playerId: string = "randId0"
  const seen: ApiResult = await api("getPlayerStats", { playerId }, { as: "randId3" })
  assert.equal(seen.status, 200, seen.body)
  assert.deepEqual(JSON.parse(seen.body).record.hitler, { won: 0, lost: 1 })
  assert.deepEqual(
    Object.keys(JSON.parse(seen.body)),
    ["record"],
    "and not who else they play with",
  )

  const refused: ApiResult = await api("getPlayerStats", { playerId }, { as: "stranger" })
  assert.equal(refused.status, 403)
  assert.equal(refused.error, "NOT_IN_GAME")
  for (const wrong of [undefined, "", 5, { a: 1 }, "__proto__", "a/b"]) {
    const res: ApiResult = await api("getPlayerStats", { playerId: wrong }, { as: "randId3" })
    assert.ok([400, 403].includes(res.status), JSON.stringify(wrong))
  }
})
