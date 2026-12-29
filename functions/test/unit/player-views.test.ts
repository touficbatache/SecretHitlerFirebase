/**
 * What each player is sent holds nothing they may not know. Runs without the emulators, with
 * npm run test:engine.
 */
import * as assert from "node:assert/strict"
import { test, TestContext } from "node:test"

import {
  Action,
  apply,
  ApplyResult,
  GameState,
  HistoryEntry,
  legalActions,
  Player,
  Policy,
  Rng,
  Role,
  seededRng,
  Session,
  setupGame,
  shuffle,
} from "../../src/engine"
import {
  databaseUpdates,
  pendingTransition,
  toDatabase,
  toEngineState,
} from "../../src/engine-adapter"
import { archiveChanges, withChanges } from "../../src/game-store"
import { archivedViews, playerViews, spectatorView } from "../../src/player-views"

type Views = Record<string, any>

const PICTURES: Record<Role, string[]> = {
  hitler: ["hitler"],
  fascist: ["fascist_frog", "fascist_lizard", "fascist_snake"],
  liberal: ["liberal_1", "liberal_2", "liberal_3", "liberal_4", "liberal_5", "liberal_6"],
}

/** A game as `getGameData` returns it. Pictures are dealt by role, like startGame does. */
function gameOf(state: GameState, pictures: Record<string, string>): any {
  const stored: any = toDatabase(state)
  return {
    ...stored,
    rev: 3,
    ownerId: state.players[0].id,
    visibility: "private",
    gameType: "sevenEight",
    createdAt: 500,
    startedAt: 1000,
    updatedAt: 2000,
    settings: { hidePicsGameInfo: false, skipLongIntro: true },
    connected: {},
    ...(state.next !== undefined ? { pendingTransition: pendingTransition(state, {}, 0) } : {}),
    players: stored.players.map((player: any) => ({
      ...player,
      name: `name of ${player.id}`,
      assetReference: pictures[player.id],
    })),
  }
}

function dealPictures(players: Player[]): Record<string, string> {
  const left: Record<Role, string[]> = {
    hitler: [...PICTURES.hitler],
    fascist: [...PICTURES.fascist],
    liberal: [...PICTURES.liberal],
  }
  return Object.fromEntries(players.map((p: Player) => [p.id, left[p.role].pop() as string]))
}

/** Every state of a game played with random legal moves. */
function* randomGame(players: number, seed: number): Generator<GameState> {
  const rng: Rng = seededRng(seed)
  const ids: string[] = Array.from({ length: players }, (_: unknown, i: number) => `p${i}`)
  let state: GameState = setupGame(ids, rng)
  yield state
  while (state.phase.name !== "gameOver") {
    const legal: Action[] = legalActions(state)
    const result: ApplyResult = apply(state, legal[Math.floor(rng() * legal.length)], rng)
    state = result.state as GameState
    yield state
  }
}

const flipped: (policies: Policy[] | undefined) => Policy[] | undefined = (
  policies: Policy[] | undefined,
) => policies?.map((p: Policy) => (p === "liberal" ? "fascist" : "liberal"))

/**
 * The same game as far as `viewerId` may know, with everything they may not know changed. Written
 * from the rules of the game, not from the code that builds the views. For the id of nobody in the
 * game, it's everything a spectator may not know.
 */
function differentSecrets(
  state: GameState,
  pictures: Record<string, string>,
  viewerId: string,
  rng: Rng,
): { state: GameState; pictures: Record<string, string> } {
  const other: GameState = structuredClone(state)
  const otherPictures: Record<string, string> = { ...pictures }
  const viewer: Player | undefined = state.players.find((p: Player) => p.id === viewerId)
  const phase: string = state.phase.name

  const sessions: Session[] = [
    ...state.history.filter((e: HistoryEntry): e is Session => !("chaos" in e)),
    ...(state.session !== undefined ? [state.session] : []),
  ]
  const investigated: (string | undefined)[] = sessions
    .filter((s: Session) => s.presidentId === viewerId)
    .map((s: Session) => s.investigatedId)
  const knowsRoles: boolean =
    phase === "gameOver" ||
    viewer?.role === "fascist" ||
    (viewer?.role === "hitler" && state.players.length <= 6)

  if (!knowsRoles) {
    const unknown: Player[] = other.players.filter(
      (p: Player) => p.id !== viewerId && !investigated.includes(p.id),
    )
    const dealt: [Role, string][] = shuffle(
      unknown.map((p: Player): [Role, string] => [p.role, pictures[p.id]]),
      rng,
    )
    unknown.forEach((p: Player, i: number) => {
      p.role = dealt[i][0]
      otherPictures[p.id] = dealt[i][1]
    })
    // An investigation shows the team: whether a fascist is Hitler stays unknown
    const fascists: Player[] = other.players.filter(
      (p: Player) => p.id !== viewerId && p.role !== "liberal",
    )
    const roles: [Role, string][] = shuffle(
      fascists.map((p: Player): [Role, string] => [p.role, otherPictures[p.id]]),
      rng,
    )
    fascists.forEach((p: Player, i: number) => {
      p.role = roles[i][0]
      otherPictures[p.id] = roles[i][1]
    })
  }

  other.drawPile = flipped(other.drawPile) as Policy[]
  other.discardPile = {
    liberal: state.discardPile.fascist,
    fascist: state.discardPile.liberal,
  }
  for (const entry of other.history) {
    if ("chaos" in entry) continue
    entry.presidentPolicies = flipped(entry.presidentPolicies)
    entry.chancellorPolicies = flipped(entry.chancellorPolicies)
    entry.peekedPolicies = flipped(entry.peekedPolicies)
  }
  const session: Session | undefined = other.session
  if (session !== undefined) {
    const isPresident: boolean = session.presidentId === viewerId
    const isChancellor: boolean = session.chancellorId === viewerId
    if (!(isPresident && phase === "presidentDiscard")) {
      session.presidentPolicies = flipped(session.presidentPolicies)
    }
    if (
      !(isChancellor && phase === "chancellorDiscard") &&
      !((isChancellor || isPresident) && phase === "vetoRequested")
    ) {
      session.chancellorPolicies = flipped(session.chancellorPolicies)
    }
    if (!isPresident) session.peekedPolicies = flipped(session.peekedPolicies)
    if (phase === "voting") {
      for (const id of Object.keys(session.votes)) {
        if (id !== viewerId) session.votes[id] = !session.votes[id]
      }
    }
  }
  return { state: other, pictures: otherPictures }
}

test("a player's view stays the same when what they may not know changes", () => {
  let compared: number = 0
  const phases: Set<string> = new Set()
  for (let players: number = 5; players <= 10; players++) {
    for (let seed: number = 1; seed <= 4; seed++) {
      const rng: Rng = seededRng(seed)
      let pictures: Record<string, string> | undefined
      for (const state of randomGame(players, seed * 100 + players)) {
        pictures ??= dealPictures(state.players)
        phases.add(state.phase.name)
        const views: Views = playerViews(gameOf(state, pictures))
        for (const { id } of state.players) {
          const changed: ReturnType<typeof differentSecrets> = differentSecrets(
            state,
            pictures,
            id,
            rng,
          )
          assert.deepEqual(
            playerViews(gameOf(changed.state, changed.pictures))[id],
            views[id],
            `${id} in ${state.phase.name}, ${players} players, seed ${seed}`,
          )
          compared++
        }
      }
    }
  }
  assert.ok(compared > 10_000, `only ${compared} views compared`)
  assert.equal(phases.size, 11, `phases reached: ${[...phases]}`)
})

test("a view never has a role without the right to it, nor any field of the full game", () => {
  const secretKeys: RegExp =
    /"(drawPile|discardPile|presidentPolicies|chancellorPolicies|policyPeekThreePolicies|sessions|connected|updatedAt)"/
  for (const players of [5, 7, 10]) {
    for (const state of randomGame(players, players)) {
      const views: Views = playerViews(gameOf(state, dealPictures(state.players)))
      for (const viewer of state.players) {
        const view: any = views[viewer.id]
        assert.doesNotMatch(JSON.stringify(view), secretKeys)
        const known: number = view.players.filter((p: any) => p.role !== undefined).length
        const knowsAll: boolean =
          state.phase.name === "gameOver" ||
          viewer.role === "fascist" ||
          (viewer.role === "hitler" && players <= 6)
        assert.equal(known, knowsAll ? players : 1)
        for (const player of view.players) {
          assert.equal(player.assetReference === undefined, player.role === undefined)
        }
      }
    }
  }
})

test("a view holds only what the database stores as it is", () => {
  const check: (value: unknown, path: string) => void = (value: unknown, path: string) => {
    assert.ok(value !== undefined && value !== null, path)
    if (typeof value !== "object") return
    const entries: [string, unknown][] = Object.entries(value as object)
    assert.ok(entries.length > 0, `${path} is empty`)
    for (const [key, child] of entries) check(child, `${path}/${key}`)
  }
  for (const state of randomGame(8, 42)) {
    for (const [id, view] of Object.entries(
      playerViews(gameOf(state, dealPictures(state.players))),
    )) {
      check(view, id)
    }
  }
})

test("in a lobby everyone sees the same: who is there", () => {
  const views: Views = playerViews({
    rev: 2,
    ownerId: "a",
    visibility: "public",
    status: "waiting",
    electionTracker: 0,
    createdAt: 5,
    updatedAt: 6,
    connected: { a: true, b: true },
    players: [
      { id: "a", name: "Ann" },
      { id: "b", name: "Ben" },
    ],
  })
  const lobby: object = {
    schema: 1,
    rev: 2,
    ownerId: "a",
    visibility: "public",
    status: "waiting",
    players: [
      { id: "a", name: "Ann" },
      { id: "b", name: "Ben" },
    ],
  }
  assert.deepEqual(views, { a: lobby, b: lobby })
  assert.deepEqual(playerViews({ status: "deleted", players: [] }), {})
})

test("after a Hitler election, every stored view has the ballots and both names", () => {
  let elections: number = 0
  let otherEndings: number = 0
  for (let seed: number = 1; seed <= 60; seed++) {
    const states: GameState[] = [...randomGame(7, seed)]
    const over: GameState = states[states.length - 1]
    const lastVote: GameState = states[states.length - 2]
    const views: Views = playerViews(gameOf(over, dealPictures(over.players)))
    if (over.phase.name !== "gameOver" || over.phase.reason !== "hitlerElected") {
      otherEndings++
      for (const view of Object.values(views)) assert.equal(view.currentSession, undefined)
      continue
    }
    elections++
    const alive: string[] = over.players.filter((p: Player) => p.isAlive).map((p: Player) => p.id)
    const hitler: Player = over.players.find((p: Player) => p.role === "hitler") as Player
    for (const view of Object.values(views)) {
      assert.equal(view.currentSession.presidentId, lastVote.session?.presidentId)
      assert.equal(view.currentSession.chancellorId, hitler.id)
      assert.equal(view.currentSession.hasSucceeded, true)
      assert.deepEqual(Object.keys(view.currentSession.votes).sort(), alive.sort())
      assert.equal(view.hand, undefined)
    }
  }
  assert.ok(elections > 0 && otherEndings > 0, `${elections} elections, ${otherEndings} others`)
})

test("the code of the next game is in the views of the finished game's players", () => {
  const states: GameState[] = [...randomGame(5, 1)]
  const over: any = gameOf(states[states.length - 1], {})
  for (const view of Object.values(playerViews(over))) assert.ok(!("nextGameCode" in view))
  const views: Views = playerViews({ ...over, nextGameCode: "123456", previousGame: "1-654321" })
  assert.equal(Object.keys(views).length, 5)
  for (const view of Object.values(views)) {
    assert.equal(view.nextGameCode, "123456")
    assert.ok(!JSON.stringify(view).includes("654321"), "but not the game before this one")
  }
})

/** A public game that says more than it ever should at once, to see what gets through. */
const publicGame: (state: GameState, pictures: Record<string, string>) => any = (
  state: GameState,
  pictures: Record<string, string>,
) => ({
  ...gameOf(state, pictures),
  visibility: "public",
  nextGameCode: "123456",
  previousGame: "1-654321",
})

test("a player may react, except the government from the draw to the enactment", () => {
  const seen: Set<string> = new Set()
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    for (const state of randomGame(7, seed)) {
      const phase: string = state.phase.name
      const views: Views = playerViews(gameOf(state, dealPictures(state.players)))
      const { presidentId, chancellorId } = state.session ?? {}
      for (const player of state.players) {
        const isBusy: boolean =
          ["presidentDiscard", "chancellorDiscard", "vetoRequested"].includes(phase) &&
          [presidentId, chancellorId].includes(player.id)
        const expected: string | undefined =
          isBusy || phase === "intro" || phase === "gameOver"
            ? undefined
            : player.isAlive
            ? "all"
            : "executed"
        assert.equal(views[player.id].canReact, expected, `${phase}, ${player.id}`)
        seen.add(isBusy ? `busy in ${phase}` : `${expected}`)
      }
    }
  }
  for (const what of ["all", "executed", "busy in presidentDiscard", "busy in chancellorDiscard"]) {
    assert.ok(seen.has(what), what)
  }
})

test("a spectator's view stays the same whatever the secrets are, in every phase", () => {
  const phases: Set<string> = new Set()
  let rolesMoved: number = 0
  for (let players: number = 5; players <= 10; players++) {
    for (let seed: number = 1; seed <= 6; seed++) {
      const rng: Rng = seededRng(seed)
      let pictures: Record<string, string> | undefined
      for (const state of randomGame(players, seed * 100 + players)) {
        pictures ??= dealPictures(state.players)
        phases.add(state.phase.name)
        const changed: ReturnType<typeof differentSecrets> = differentSecrets(
          state,
          pictures,
          "nobody",
          rng,
        )
        if (
          changed.state.players.some((p: Player, i: number) => p.role !== state.players[i].role)
        ) {
          rolesMoved++
        }
        assert.deepEqual(
          spectatorView(publicGame(changed.state, changed.pictures)),
          spectatorView(publicGame(state, pictures)),
          `${state.phase.name}, ${players} players, seed ${seed}`,
        )
      }
    }
  }
  assert.equal(phases.size, 11, `phases reached: ${[...phases]}`)
  assert.ok(rolesMoved > 1000, `roles changed ${rolesMoved} times`)
})

test("a spectator's view has nothing but the known public facts, in every phase", () => {
  const publicKeys: string[] = [
    ...["schema", "rev", "ownerId", "visibility", "gameType", "startedAt", "settings"],
    ...["pendingTransition", "status", "subStatus", "presidentialPower", "players", "pictures"],
    ...["executiveActions", "electionTracker", "lastSuccessfulPresidentId"],
    ...["lastSuccessfulChancellorId", "policies", "currentSession", "specialElectionPlayer"],
  ]
  const phases: Set<string> = new Set()
  for (const players of [5, 6, 7, 8, 9, 10]) {
    for (const seed of [1, 2, 3, 4]) {
      for (const state of randomGame(players, seed * 100 + players)) {
        const phase: string = state.phase.name
        phases.add(phase)
        const view: any = spectatorView(publicGame(state, dealPictures(state.players)))
        const json: string = JSON.stringify(view)

        assert.doesNotMatch(json, /nextGameCode|123456|previousGame|654321/, phase)
        for (const key of Object.keys(view)) assert.ok(publicKeys.includes(key), `${phase}: ${key}`)
        assert.deepEqual(
          Object.keys(view.policies).filter(
            (key: string) => !["board", "drawPileCount", "discardPileCount"].includes(key),
          ),
          [],
          phase,
        )
        assert.equal(view.players.length, players)
        assert.deepEqual(view.pictures, [...view.pictures].sort(), "in an order that says nothing")
        if (phase === "voting") assert.equal(view.currentSession.votes, undefined, "secret ballots")
        // Two or three policies in a row: a hand, or the top of the draw pile
        assert.doesNotMatch(json, /(liberal|fascist),(liberal|fascist)/, phase)

        const known: any[] = view.players.filter(
          (player: any) =>
            player.role !== undefined ||
            player.membership !== undefined ||
            player.assetReference !== undefined,
        )
        assert.equal(known.length, phase === "gameOver" ? players : 0, phase)
      }
    }
  }
  assert.equal(phases.size, 11, `phases reached: ${[...phases]}`)
})

test("a spectator sees all that every player sees", () => {
  for (const players of [5, 8]) {
    for (const state of randomGame(players, players)) {
      const stored: any = publicGame(state, dealPictures(state.players))
      const views: Views = playerViews(stored)
      const liberal: Player = state.players.find((p: Player) => p.role === "liberal") as Player
      const { nextGameCode, ownVote, hand, peekedPolicies, canReact, ...common } = views[liberal.id]
      if (state.phase.name !== "gameOver") {
        for (const player of common.players) {
          for (const key of ["role", "membership", "assetReference"]) delete player[key]
        }
      }
      assert.deepEqual(spectatorView(stored), common, state.phase.name)
      void [nextGameCode, ownVote, hand, peekedPolicies, canReact]
    }
  }
})

test("only public games that have started have a spectator view, and making it never throws", (t: TestContext) => {
  const [state]: GameState[] = [...randomGame(5, 1)]
  const stored: any = publicGame(state, dealPictures(state.players))
  assert.notEqual(spectatorView(stored), null)
  for (const visibility of ["private", undefined, "PUBLIC", true]) {
    assert.equal(spectatorView({ ...stored, visibility }), null, `${visibility}`)
  }
  for (const status of ["waiting", "deleted", undefined]) {
    assert.equal(spectatorView({ ...stored, status }), null, `${status}`)
  }

  const errors: any = t.mock.method(console, "error", () => undefined)
  const damaged: object[] = [
    { status: "election", subStatus: "unknown" },
    { players: [null] },
    { players: 5 },
  ]
  for (const damage of damaged) assert.equal(spectatorView({ ...stored, ...damage }), null)
  assert.equal(errors.mock.callCount(), damaged.length, "but it's logged")
})

test("the changes saved to a game and the game its views are made from are the same", () => {
  for (const players of [5, 8]) {
    let before: GameState | undefined
    for (const after of randomGame(players, 7 + players)) {
      if (before !== undefined) {
        const pictures: Record<string, string> = dealPictures(after.players)
        const original: any = gameOf(before, pictures)
        const copy: any = structuredClone(original)
        const changed: any = withChanges(original, databaseUpdates(before, after, {}, 0))
        assert.deepEqual(toEngineState(changed), toEngineState(gameOf(after, pictures)))
        assert.deepEqual(original, copy, "the game before isn't changed")
        assert.equal(changed.players[0].name, "name of p0")
      }
      before = after
    }
  }
})

test("an archived game that wasn't finished still hides what each player didn't know", () => {
  let hidden: number = 0
  for (const state of randomGame(7, 3)) {
    const stored: any = gameOf(state, dealPictures(state.players))
    const views: Views = archivedViews(stored, "123456", ["zoe"])
    const live: Views = playerViews(stored, "123456")
    const isOver: boolean = state.phase.name === "gameOver"
    assert.deepEqual(Object.keys(views).sort(), Object.keys(live).sort(), "zoe: it's private")
    for (const [id, view] of Object.entries(views)) {
      const kept: any = { ...live[id] }
      delete kept.pendingTransition
      delete kept.canReact
      assert.deepEqual(view, isOver ? { ...kept, endedAt: 2000 } : kept, state.phase.name)
      assert.equal(view.key, "500-123456")
      if (view.players.some((player: any) => player.role === undefined)) hidden++
    }
  }
  assert.ok(hidden > 0)
})

test("those who watched an archived game get what they saw, and a player their own view", () => {
  const [state]: GameState[] = [...randomGame(7, 3)]
  const stored: any = publicGame(state, dealPictures(state.players))
  const views: Views = archivedViews(stored, "123456", ["zoe", "p1"])
  const watched: any = spectatorView(stored, "123456")
  delete watched.pendingTransition
  assert.deepEqual(views.zoe, watched)
  assert.ok(views.p1.players.find((player: any) => player.id === "p1").role)
  assert.equal(Object.keys(views).length, 8)
})

test("a damaged game is archived all the same, without views", (t: TestContext) => {
  t.mock.method(console, "error", () => undefined)
  const game: any = {
    createdAt: 5,
    startedAt: 6,
    status: "election",
    subStatus: "nobody knows",
    players: { a: { id: "a" } },
  }
  const changes: Record<string, unknown> = archiveChanges("123456", game, "the copy", { zoe: true })
  assert.equal(changes["archivedGames/5-123456"], "the copy")
  assert.equal(changes["ongoingGames/123456"], null)
  assert.equal(changes["watchers/123456"], null)
  assert.equal(changes["reactions/123456"], null)
  assert.deepEqual(changes["archivedViews/5-123456"], {})
})
