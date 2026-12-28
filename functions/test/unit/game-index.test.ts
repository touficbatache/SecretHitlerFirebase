/** The history entries written along with every move. Runs without the emulators. */
import * as assert from "node:assert/strict"
import { test } from "node:test"

import { archivedIndexChanges, indexChanges } from "../../src/game-index"

const lobby: Record<string, unknown> = {
  rev: 2,
  createdAt: 1000,
  ownerId: "a",
  visibility: "private",
  status: "waiting",
  connected: { a: true },
  players: [
    { id: "a", name: "Ann" },
    { id: "b", name: "Ben" },
  ],
}

test("each player gets an entry with what the history page shows, and nothing else", () => {
  const entry: object = {
    code: "123456",
    rev: 2,
    createdAt: 1000,
    playerCount: 2, // from the players, not from who is connected
    visibility: "private",
    status: "waiting",
  }
  assert.deepEqual(indexChanges("123456", {}, lobby), {
    "userGames/a/1000-123456": entry,
    "userGames/b/1000-123456": entry,
  })
})

test("once a game is over, each player's entry has their own team, and never before", () => {
  const game: Record<string, unknown> = {
    ...lobby,
    status: "presidentialPower",
    players: [
      { id: "a", role: "hitler" },
      { id: "b", role: "fascist" },
      { id: "c", role: "liberal", isExecuted: true },
      { id: "d" },
    ],
  }
  const teams: (changes: Record<string, unknown>) => unknown[] = (
    changes: Record<string, unknown>,
  ) =>
    ["a", "b", "c", "d"].map((id: string) => (changes[`userGames/${id}/1000-123456`] as any).team)
  assert.deepEqual(teams(indexChanges("123456", {}, game)), Array(4).fill(undefined))

  const over: object = { ...game, status: "gameEnded", subStatus: "gameEnded_liberal" }
  const expected: string[] = ["fascist", "fascist", "liberal", "unknown"]
  assert.deepEqual(teams(indexChanges("123456", game, over)), expected)
  assert.deepEqual(teams(archivedIndexChanges("123456", over)), expected)
})

test("players who leave lose their entry", () => {
  const alone: object = { ...lobby, players: [{ id: "a", name: "Ann" }] }
  const changes: Record<string, unknown> = indexChanges("123456", lobby, alone)
  assert.equal(changes["userGames/b/1000-123456"], null)
  assert.equal((changes["userGames/a/1000-123456"] as any).playerCount, 1)

  const closed: object = { ...lobby, status: "deleted", players: undefined }
  assert.deepEqual(indexChanges("123456", lobby, closed), {
    "userGames/a/1000-123456": null,
    "userGames/b/1000-123456": null,
  })
})

test("an archived game keeps its whole entry, for the players who had one", () => {
  const entry: any = indexChanges("123456", {}, lobby)["userGames/a/1000-123456"]
  assert.deepEqual(archivedIndexChanges("123456", { ...lobby, rev: 9 }), {
    "userGames/a/1000-123456": { ...entry, rev: 9, archived: true },
    "userGames/b/1000-123456": { ...entry, rev: 9, archived: true },
  })
  assert.deepEqual(archivedIndexChanges("123456", { players: [{ name: "no id" }] }), {})
})

test("a damaged or very old game never blocks a write: nothing throws or is refused", () => {
  const odd: any[] = [
    {},
    { players: null },
    { players: [] },
    { players: "?" },
    { players: 5 },
    { players: [null, undefined, "x", 3, {}, { id: null }, { id: 7 }, { id: "" }] },
    { players: { "-key": { id: "a" } } },
    { players: [{ id: "a/b" }, { id: "a.b" }, { id: "$[#]" }, { id: "a" }] },
    { players: [{ id: "a" }], createdAt: "2020-01-01" },
    { players: [{ id: "a" }], createdAt: 1.5 },
    { players: [{ id: "a" }], createdAt: { x: 1 }, startedAt: null, status: null },
  ]
  // Every key of a path and value the database would refuse
  const refused: RegExp = /[.#$[\]]|\/\/|\/$/
  for (const before of odd) {
    for (const after of odd) {
      for (const [path, entry] of Object.entries(indexChanges("123456", before, after))) {
        const what: string = `${path} from ${JSON.stringify(after)}`
        assert.doesNotMatch(path, refused, what)
        assert.equal(path.split("/").length, 3, what)
        if (entry === null) continue
        assert.ok(!Object.values(entry as object).includes(undefined), what)
      }
    }
  }
  assert.deepEqual(indexChanges("123456", {}, { players: { "-key": { id: "a" } } }), {
    "userGames/a/0-123456": { code: "123456", rev: 0, playerCount: 1 },
  })
})
