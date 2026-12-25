/** viewFor: each player sees exactly what the rules let them know. */
import * as assert from "node:assert/strict"
import { describe, test } from "node:test"

import { GameState, Policy, PlayerInfo, PlayerView, viewFor } from "../../src/engine"

import { elect, enact, game, must, play, voteAll } from "./helpers"

const knownRoles: (view: PlayerView) => Record<string, string> = (view: PlayerView) =>
  Object.fromEntries(
    view.players
      .filter((p: PlayerInfo) => p.role !== undefined)
      .map((p: PlayerInfo) => [p.id, p.role as string]),
  )

describe("roles", () => {
  // 7 players: p0 Hitler, p1 and p2 fascists, p3 to p6 liberals
  const seven: GameState = game({ players: 7 })

  test("a liberal only knows their own role", () => {
    assert.deepEqual(knownRoles(viewFor(seven, "p4")), { p4: "liberal" })
    assert.deepEqual(viewFor(seven, "p4").you, { id: "p4", role: "liberal", team: "liberal" })
  })

  test("a fascist knows the other fascists and Hitler, so the liberals too", () => {
    assert.deepEqual(knownRoles(viewFor(seven, "p1")), {
      p0: "hitler",
      p1: "fascist",
      p2: "fascist",
      p3: "liberal",
      p4: "liberal",
      p5: "liberal",
      p6: "liberal",
    })
  })

  test("Hitler doesn't know the fascists in a 7 to 10 player game", () => {
    assert.deepEqual(knownRoles(viewFor(seven, "p0")), { p0: "hitler" })
  })

  test("Hitler knows the fascist in a 5 or 6 player game", () => {
    assert.deepEqual(knownRoles(viewFor(game({ players: 5 }), "p0")), {
      p0: "hitler",
      p1: "fascist",
      p2: "liberal",
      p3: "liberal",
      p4: "liberal",
    })
  })

  test("a spectator knows no role, and everyone knows every role once the game is over", () => {
    assert.deepEqual(knownRoles(viewFor(seven, "spectator")), {})
    assert.equal(viewFor(seven, "spectator").you, undefined)
    const over: GameState = elect(
      game({ players: 7, president: "p1", board: { liberal: 0, fascist: 3 } }),
      "p0",
    )
    assert.equal(Object.keys(knownRoles(viewFor(over, "p4"))).length, 7)
  })

  test("an investigation shows the President the target's team, not their role", () => {
    const investigated: GameState = must(
      enact(
        game({
          players: 7,
          president: "p3",
          board: { liberal: 0, fascist: 1 },
          drawPile: Array<Policy>(9).fill("fascist"),
        }),
        "p4",
        "fascist",
      ),
      { type: "usePower", by: "p3", targetId: "p0" },
    )
    const president: PlayerInfo | undefined = viewFor(investigated, "p3").players.find(
      (p: PlayerInfo) => p.id === "p0",
    )
    assert.deepEqual(president, {
      id: "p0",
      isAlive: true,
      wasInvestigated: true,
      team: "fascist",
    })
    const other: PlayerInfo | undefined = viewFor(investigated, "p4").players.find(
      (p: PlayerInfo) => p.id === "p0",
    )
    assert.deepEqual(
      other,
      { id: "p0", isAlive: true, wasInvestigated: true },
      "only the President learns it",
    )
  })
})

describe("cards", () => {
  const drawn: GameState = must(
    elect(game({ president: "p1", drawPile: ["liberal", "fascist", "fascist", "liberal"] }), "p4"),
    { type: "continue" },
  )

  test("nobody sees the draw pile, only how many policies are left", () => {
    for (const id of ["p0", "p1", "p4", "spectator"]) {
      const view: PlayerView = viewFor(drawn, id)
      assert.equal(view.drawPileCount, 1)
      assert.equal(JSON.stringify(view).includes('drawPile"'), false)
    }
  })

  test("only the President sees the policies they drew", () => {
    assert.deepEqual(viewFor(drawn, "p1").hand, ["liberal", "fascist", "fascist"])
    assert.equal(viewFor(drawn, "p4").hand, undefined)
    assert.equal(JSON.stringify(viewFor(drawn, "p4")).includes("presidentPolicies"), false)
  })

  test("then only the Chancellor sees the two they were passed", () => {
    const passed: GameState = must(drawn, { type: "discard", by: "p1", policy: "fascist" })
    assert.deepEqual(viewFor(passed, "p4").hand, ["liberal", "fascist"])
    assert.equal(viewFor(passed, "p1").hand, undefined)
    assert.equal(JSON.stringify(viewFor(passed, "p0")).includes("chancellorPolicies"), false)
  })

  test("a President asked for a veto sees the two policies again, and nobody else does", () => {
    const asked: GameState = play(
      elect(
        game({
          president: "p1",
          board: { liberal: 0, fascist: 5 },
          drawPile: ["liberal", "fascist", "fascist", "liberal"],
        }),
        "p4",
      ),
      { type: "continue" },
      { type: "discard", by: "p1", policy: "fascist" },
      { type: "proposeVeto", by: "p4" },
    )
    assert.deepEqual(viewFor(asked, "p1").hand, ["liberal", "fascist"])
    assert.deepEqual(viewFor(asked, "p4").hand, ["liberal", "fascist"])
    for (const id of ["p0", "p2", "p3", "spectator"]) {
      assert.equal(viewFor(asked, id).hand, undefined)
    }
  })

  test("only the President sees a policy peek, and only while it's on", () => {
    const peeked: GameState = must(
      enact(
        game({
          players: 5,
          president: "p1",
          board: { liberal: 0, fascist: 2 },
          drawPile: ["fascist", "fascist", "fascist", "liberal", "fascist", "liberal"],
        }),
        "p3",
        "fascist",
      ),
      { type: "usePower", by: "p1" },
    )
    assert.deepEqual(viewFor(peeked, "p1").peekedPolicies, ["liberal", "fascist", "liberal"])
    assert.equal(viewFor(peeked, "p3").peekedPolicies, undefined)
    const done: GameState = must(peeked, { type: "endPower", by: "p1" })
    assert.equal(viewFor(done, "p1").peekedPolicies, undefined)
  })
})

describe("votes", () => {
  test("hidden until everyone has voted, but who voted shows", () => {
    const voting: GameState = play(
      game({ president: "p1" }),
      { type: "nominate", by: "p1", chancellorId: "p4" },
      { type: "vote", by: "p2", ja: false },
    )
    const view: PlayerView = viewFor(voting, "p3")
    assert.deepEqual(view.session?.voted, ["p2"])
    assert.equal(view.session?.votes, undefined)
    assert.equal(viewFor(voting, "p2").session?.votes, undefined, "not even to the voter")
    assert.equal(viewFor(voting, "p2").ownVote, false, "who only sees their own")
    assert.equal(view.ownVote, undefined)

    const done: GameState = elect(game({ president: "p1" }), "p4", true)
    assert.equal(Object.keys(viewFor(done, "p3").session?.votes ?? {}).length, 7)
    assert.equal(viewFor(done, "p3").ownVote, undefined, "it's among the votes now")
  })

  test("shown to everyone when the last vote ends the game by electing Hitler", () => {
    const lastVote: GameState = play(
      game({ players: 7, president: "p1", board: { liberal: 0, fascist: 3 } }),
      { type: "nominate", by: "p1", chancellorId: "p0" },
      { type: "vote", by: "p4", ja: false },
      ...["p0", "p1", "p2", "p3", "p5"].map((by: string) => ({
        type: "vote" as const,
        by,
        ja: true,
      })),
    )
    assert.equal(viewFor(lastVote, "p3").session?.votes, undefined, "not before the last vote")

    const over: GameState = must(lastVote, { type: "vote", by: "p6", ja: false })
    assert.deepEqual(over.phase, { name: "gameOver", winner: "fascist", reason: "hitlerElected" })
    for (const id of ["p0", "p1", "p4", "p6", "spectator"]) {
      assert.deepEqual(viewFor(over, id).session, {
        presidentId: "p1",
        chancellorId: "p0",
        isSpecialElection: false,
        voted: ["p4", "p0", "p1", "p2", "p3", "p5", "p6"],
        votes: { p0: true, p1: true, p2: true, p3: true, p4: false, p5: true, p6: false },
        passed: true,
      })
    }
  })

  test("no government shows after any other ending", () => {
    const fascistPolicy: GameState = enact(
      game({
        president: "p1",
        board: { liberal: 0, fascist: 5 },
        drawPile: Array<Policy>(5).fill("fascist"),
      }),
      "p4",
      "fascist",
    )
    const hitlerExecuted: GameState = must(
      enact(
        game({
          president: "p1",
          board: { liberal: 0, fascist: 3 },
          drawPile: Array<Policy>(8).fill("fascist"),
        }),
        "p4",
        "fascist",
      ),
      { type: "usePower", by: "p1", targetId: "p0" },
    )
    // The third failed government: the policy on top of the pile is the last one
    const chaos: GameState = must(
      voteAll(
        must(
          game({
            president: "p1",
            board: { liberal: 4, fascist: 3 },
            drawPile: Array<Policy>(5).fill("liberal"),
            electionTracker: 2,
          }),
          { type: "nominate", by: "p1", chancellorId: "p4" },
        ),
        false,
      ),
      { type: "continue" },
    )
    const endings: [GameState, string][] = [
      [fascistPolicy, "fascistPolicies"],
      [hitlerExecuted, "hitlerExecuted"],
      [chaos, "liberalPolicies"],
    ]
    for (const [state, reason] of endings) {
      assert.ok(state.phase.name === "gameOver" && state.phase.reason === reason, reason)
      assert.equal(viewFor(state, "p3").session, undefined, reason)
    }
  })
})
