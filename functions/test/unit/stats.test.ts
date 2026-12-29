/** What the profile pages and the leaderboard count. Runs without the emulators. */
import * as assert from "node:assert/strict"
import { test } from "node:test"

import { countStats, Stats } from "../../src/stats"

/** A finished game: `roles` by player id, with "+" after the role of an executed player. */
function game(
  winner: string,
  roles: Record<string, string>,
  board: object = {},
  president: string = "a",
): object {
  return {
    status: "gameEnded",
    subStatus: `gameEnded_${winner}`,
    policies: { board },
    players: Object.entries(roles).map(([id, role]: [string, string]) => ({
      id,
      name: `${id}-name`,
      role: role.replace("+", ""),
      ...(role.endsWith("+") ? { isExecuted: true } : {}),
    })),
    sessions: [{ presidentId: "z" }, { presidentId: president }],
  }
}

const byPolicies: object = { liberal: 5, fascist: 6 }

test("Hitler's games count as fascist too, and an executed player wins with their team", () => {
  const { record }: Stats = countStats("a", [
    game("liberal", { a: "liberal+", b: "hitler" }, byPolicies),
    game("fascist", { a: "liberal", b: "hitler" }, byPolicies),
    game("fascist", { a: "fascist", b: "liberal" }, byPolicies),
    game("fascist", { a: "hitler", b: "liberal" }, byPolicies),
    game("liberal", { a: "hitler", b: "liberal" }, byPolicies),
  ])
  assert.deepEqual(record, {
    liberal: { won: 1, lost: 1 },
    fascist: { won: 2, lost: 1 },
    hitler: { won: 1, lost: 1 },
    streak: 0,
    bestStreak: 2,
    electedAsHitler: 0,
    executedHitler: 0,
    timesExecuted: 1,
  })
})

test("the wins in a row stop at a defeat, and the best row stays", () => {
  const won: object = game("liberal", { a: "liberal", b: "hitler" }, byPolicies)
  const lost: object = game("fascist", { a: "liberal", b: "hitler" }, byPolicies)
  const { record }: Stats = countStats("a", [won, won, won, lost, won])
  assert.equal(record.streak, 1)
  assert.equal(record.bestStreak, 3)
})

test("an election or an execution of Hitler counts for those who did it", () => {
  const elected: object = game(
    "fascist",
    { a: "fascist", b: "hitler", c: "liberal" },
    { fascist: 3 },
  )
  assert.equal(countStats("b", [elected]).record.electedAsHitler, 1)
  assert.equal(countStats("a", [elected]).record.electedAsHitler, 0)

  const executed: object = game(
    "liberal",
    { a: "liberal", b: "hitler+", c: "liberal" },
    { fascist: 4 },
    "c",
  )
  assert.equal(countStats("c", [executed]).record.executedHitler, 1)
  assert.equal(countStats("a", [executed]).record.executedHitler, 0)
  assert.equal(countStats("b", [executed]).record.timesExecuted, 1)
  // The game may have ended before its last session was moved to the others
  const current: object = { ...executed, currentSession: { presidentId: "a" } }
  assert.equal(countStats("a", [current]).record.executedHitler, 1)

  // Won with policies: nobody did either, whoever was President
  const policies: object = game("liberal", { a: "liberal", b: "hitler" }, { liberal: 5 })
  assert.equal(countStats("a", [policies]).record.executedHitler, 0)
  const sixth: object = game("fascist", { a: "hitler", b: "liberal" }, { fascist: 6 })
  assert.equal(countStats("a", [sixth]).record.electedAsHitler, 0)
})

test("the games with each other player are counted by team, with their last name", () => {
  const renamed: any = game("fascist", { a: "liberal", b: "hitler" }, byPolicies)
  renamed.players[1].name = "new"
  const { companions }: Stats = countStats("a", [
    game("liberal", { a: "liberal", b: "liberal", c: "fascist" }, byPolicies),
    game("fascist", { a: "liberal", b: "liberal" }, byPolicies),
    game("liberal", { a: "liberal", b: "fascist" }, byPolicies),
    renamed,
  ])
  assert.deepEqual(companions, {
    b: {
      name: "new",
      theirs: { won: 2, lost: 2 },
      together: { won: 1, lost: 1 },
      against: { won: 1, lost: 1 },
    },
    c: {
      name: "c-name",
      theirs: { won: 0, lost: 1 },
      together: { won: 0, lost: 0 },
      against: { won: 1, lost: 0 },
    },
  })
})

test("a damaged game counts for nobody whose team it doesn't say, and breaks nothing", () => {
  const strange: any[] = [
    {},
    { subStatus: "gameEnded_liberal" },
    { subStatus: "election_voting", players: [{ id: "a", role: "liberal" }] },
    { subStatus: "gameEnded_liberal", players: [{ id: "a" }, { id: "b", role: "liberal" }] },
    {
      subStatus: "gameEnded_liberal",
      players: [
        { id: "a", role: "liberal" },
        null,
        { id: "b" },
        { id: "no/path", role: "liberal" },
      ],
    },
  ]
  const { record, companions }: Stats = countStats("a", strange)
  assert.deepEqual(record.liberal, { won: 1, lost: 0 })
  assert.deepEqual(companions, {})
})
