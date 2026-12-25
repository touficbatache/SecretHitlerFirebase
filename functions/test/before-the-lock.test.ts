/**
 * Requests that one read of the game is enough to answer never take the game's lock, and never
 * wait for it: malformed codes, strangers (and how many codes they can try), retries of a move
 * that succeeded, and /advance with nothing to do.
 */
import * as assert from "node:assert/strict"
import { test } from "node:test"

import {
  act,
  api,
  ApiResult,
  game,
  getGame,
  lockOf,
  putGame,
  read,
  receiptsOf,
  sleep,
  write,
} from "./helpers"

const nominating: (playerCount?: number) => Record<string, unknown> = (playerCount: number = 7) =>
  game(
    {
      status: "election",
      subStatus: "election_presidentChoosingChancellor",
      currentSession: { presidentId: "randId1" },
      policies: { drawPile: "liberal,liberal,liberal", board: { liberal: 0, fascist: 0 } },
    },
    playerCount,
  )

/** A 5-player game where everyone but randId4 has voted. */
const lastVoteLeft: () => Record<string, unknown> = () =>
  game(
    {
      status: "election",
      subStatus: "election_voting",
      currentSession: {
        presidentId: "randId1",
        chancellorId: "randId3",
        votes: { randId0: true, randId1: true, randId2: true, randId3: true },
      },
      policies: { drawPile: "liberal,liberal,liberal,liberal", board: { liberal: 0, fascist: 0 } },
    },
    5,
  )

const lobby: (playerCount: number) => Record<string, unknown> = (playerCount: number) =>
  game(
    { status: "waiting", gameType: null, executiveActions: null, lastPresidentId: null },
    playerCount,
  )

const HOLDER: string = "another-request"

/**
 * Sends a request while another request holds the game's lock for the next 10 seconds, and checks
 * that it was answered without waiting for the lock or touching it.
 */
async function whileLocked(code: string, request: () => Promise<ApiResult>): Promise<ApiResult> {
  await write(`gameLocks/${code}`, { token: HOLDER, expiresAt: Date.now() + 10_000 })
  const res: ApiResult = await request()
  assert.equal((await lockOf(code))?.token, HOLDER, "the lock was left alone")
  await write(`gameLocks/${code}`, null)
  assert.ok(res.ms < 4_000, `answered after ${res.ms}ms: ${res.body}`)
  return res
}

/** A request body that is valid on every route, for the game `code`. */
const body: (code: unknown) => Record<string, unknown> = (code: unknown) => ({
  code,
  action: { type: "nominate", chancellorId: "randId3" },
  vote: true,
  visibility: "public",
  hidePicsGameInfo: false,
  skipLongIntro: true,
})

const ROUTES: string[] = [
  "action",
  "advance",
  "joinGame",
  "unJoinGame",
  "startGame",
  "setGameVisibility",
  "vote",
  "playAgain",
]

test("a malformed game code is rejected before it is used in a database path", async () => {
  const code: string = "950001"
  await putGame(code, nominating())
  // The lock of another game, held by a request in flight
  await write("gameLocks/950099", { token: HOLDER, expiresAt: Date.now() + 60_000 })

  const malformed: unknown[] = [
    "95.0001",
    `${code}/zz`,
    `${code}/token`,
    "/",
    "..",
    "",
    ` ${code}`,
    `${code}\n`,
    "95000",
    "9500011",
    "95000a",
    950001,
    null,
    [code],
    { code },
  ]
  for (const bad of malformed) {
    for (const route of bad === `${code}/zz` ? ROUTES : ["action", "joinGame"]) {
      const res: ApiResult = await api(route, body(bad), { as: "randId1" })
      assert.deepEqual(
        [res.status, res.error],
        [400, "INVALID_REQUEST"],
        `${route} ${JSON.stringify(bad)}: ${res.body}`,
      )
      assert.ok(res.ms < 4_000, `${route} ${JSON.stringify(bad)} took ${res.ms}ms`)
    }
  }

  assert.equal(await lockOf(code), null, "nothing was written inside the game's lock")
  assert.equal((await read("gameLocks/950099"))?.token, HOLDER, "other locks are untouched")
  assert.equal((await getGame(code)).currentSession.chancellorId, undefined, "nor is the game")
  await write("gameLocks/950099", null)
})

test("a lock node damaged by a malformed code no longer keeps its game busy", async () => {
  const code: string = "950002"
  await putGame(code, nominating())
  // What a request with the code "950002/zz" left behind before codes were validated
  await write(`gameLocks/${code}`, { zz: { token: "nested", expiresAt: Date.now() + 60_000 } })

  const res: ApiResult = await act(
    code,
    { type: "nominate", chancellorId: "randId3" },
    { as: "randId1" },
  )
  assert.equal(res.status, 200, res.body)
  assert.ok(res.ms < 4_000, `answered after ${res.ms}ms`)
  assert.equal(await lockOf(code), null, "the lock is free again")
})

test("someone who isn't in the game is turned away without the lock", async () => {
  const code: string = "950003"
  await putGame(code, nominating())

  for (const route of ROUTES.filter((route: string) => route !== "joinGame")) {
    const res: ApiResult = await whileLocked(code, () => api(route, body(code), { as: "mallory" }))
    assert.deepEqual([res.status, res.error], [403, "NOT_IN_GAME"], `${route}: ${res.body}`)
  }
  const join: ApiResult = await whileLocked(code, () =>
    api("joinGame", { code }, { as: "mallory" }),
  )
  assert.deepEqual([join.status, join.error], [409, "GAME_STARTED"], join.body)

  const full: string = "950004"
  await putGame(full, nominating(10))
  const joinFull: ApiResult = await whileLocked(full, () =>
    api("joinGame", { code: full }, { as: "mallory" }),
  )
  assert.deepEqual([joinFull.status, joinFull.error], [409, "GAME_FULL"], joinFull.body)

  for (const route of ROUTES) {
    const res: ApiResult = await whileLocked("950098", () =>
      api(route, body("950098"), { as: "mallory" }),
    )
    assert.deepEqual([res.status, res.error], [404, "GAME_NOT_FOUND"], `${route}: ${res.body}`)
  }

  const after: any = await getGame(code)
  assert.equal(after.currentSession.chancellorId, undefined, "the game is unchanged")
  assert.equal(after.visibility, "private")
  assert.equal(Object.keys(after.players).length, 7)
})

test("the game's players, and requests without a player in dev mode, still get through", async () => {
  const code: string = "950005"
  await putGame(code, nominating())

  const rejoin: ApiResult = await api("joinGame", { code }, { as: "randId2" })
  assert.deepEqual([rejoin.status, rejoin.error], [409, "ALREADY_IN_GAME"], rejoin.body)
  const move: ApiResult = await act(
    code,
    { type: "nominate", chancellorId: "randId3" },
    { as: "randId1" },
  )
  assert.equal(move.status, 200, move.body)
  assert.equal((await api("advance", { code }, { as: "randId6" })).status, 200)
  // No X-Dev-Uid header: dev mode votes as each player in turn
  for (let i: number = 0; i < 7; i++) {
    assert.equal((await act(code, { type: "vote", ja: true })).status, 200)
  }
  assert.equal(Object.keys((await getGame(code)).currentSession.votes).length, 7)
})

test("joining a lobby still waits for the lock", async () => {
  const code: string = "950006"
  await putGame(code, lobby(5))
  await write(`gameLocks/${code}`, { token: HOLDER, expiresAt: Date.now() + 1_500 })

  const join: ApiResult = await api("joinGame", { code }, { as: "newcomer" })
  assert.equal(join.status, 200, join.body)
  assert.ok(join.ms > 1_000, `joined after ${join.ms}ms`)
  const ids: string[] = Object.values((await getGame(code)).players).map((p: any) => p.id)
  assert.ok(ids.includes("newcomer"))
})

/** Makes it look like this player tried `count` codes of games they aren't in, a minute ago. */
async function putProbes(uid: string, count: number): Promise<void> {
  await write(
    `gameProbes/${uid}`,
    Object.fromEntries(
      Array.from({ length: count }, (_: unknown, i: number) => [`p${i}`, Date.now() - 60_000]),
    ),
  )
}

const probesOf: (uid: string) => Promise<number> = async (uid: string) =>
  Object.keys((await read(`gameProbes/${uid}`)) ?? {}).length

test("the 31st code a player tries within an hour is refused, on every route alike", async () => {
  const uid: string = "code-guesser"
  await write(`gameProbes/${uid}`, null)
  const noGame: string = "950097"
  await write(`ongoingGames/${noGame}`, null)

  // All routes share the limit: they all tell whether a game exists
  const routes: string[] = ["joinGame", "advance", "syncView"]
  for (let i: number = 0; i < 30; i++) {
    const route: string = routes[i % routes.length]
    const res: ApiResult = await api(route, { code: noGame }, { as: uid })
    assert.deepEqual([res.status, res.error], [404, "GAME_NOT_FOUND"], `try ${i + 1}: ${res.body}`)
  }

  const started: string = "950014"
  await putGame(started, nominating())
  const waiting: string = "950015"
  await putGame(waiting, lobby(5))
  const full: string = "950016"
  await putGame(full, nominating(10))
  const joins: Set<string> = new Set()
  const others: Set<string> = new Set()
  for (const code of [noGame, started, waiting, full]) {
    const join: ApiResult = await whileLocked(code, () => api("joinGame", { code }, { as: uid }))
    assert.deepEqual([join.status, join.error], [429, "RATE_LIMITED"], join.body)
    joins.add(join.body)
    // Not 429: the app would keep asking, instead of leaving a game that is gone
    for (const route of [...ROUTES.filter((route: string) => route !== "joinGame"), "syncView"]) {
      const res: ApiResult = await whileLocked(code, () => api(route, body(code), { as: uid }))
      assert.deepEqual([res.status, res.error], [403, "NOT_IN_GAME"], `${route}: ${res.body}`)
      others.add(res.body)
    }
  }
  assert.equal(joins.size, 1, "the answer doesn't tell which games exist")
  assert.equal(others.size, 1)
  assert.match([...joins][0], /Too many game codes tried/)
  assert.equal(Object.keys((await getGame(waiting)).players).length, 5, "nobody joined")
  assert.equal(await probesOf(uid), 30, "refused requests don't extend the limit")

  await write("gameProbes/newcomer", null)
  const other: ApiResult = await api("joinGame", { code: waiting }, { as: "newcomer" })
  assert.equal(other.status, 200, `other accounts aren't limited: ${other.body}`)
})

test("a player who tried too many codes still plays, and gets back into, their own game", async () => {
  const uid: string = "limited-player"
  const code: string = "950017"
  await putGame(
    code,
    game(
      {
        status: "election",
        subStatus: "election_presidentChoosingChancellor",
        currentSession: { presidentId: uid },
        policies: { drawPile: "liberal,liberal,liberal", board: { liberal: 0, fascist: 0 } },
      },
      7,
      { 1: { id: uid } },
    ),
  )
  await putProbes(uid, 30)
  assert.equal((await api("joinGame", { code: "950097" }, { as: uid })).error, "RATE_LIMITED")

  const rejoin: ApiResult = await api("joinGame", { code }, { as: uid })
  assert.deepEqual([rejoin.status, rejoin.error], [409, "ALREADY_IN_GAME"], rejoin.body)
  assert.equal((await api("syncView", { code }, { as: uid })).status, 200)
  assert.equal((await api("advance", { code }, { as: uid })).status, 200)
  const move: ApiResult = await act(
    code,
    { type: "nominate", chancellorId: "randId3" },
    { as: uid },
  )
  assert.equal(move.status, 200, move.body)
})

test("only requests on games the player isn't in count, and an hour later they no longer do", async () => {
  const uid: string = "patient-player"
  const code: string = "950018"
  await putGame(code, lobby(5))
  await putProbes(uid, 29)

  // Joining a lobby counts too: it tells that the game exists
  assert.equal((await api("joinGame", { code }, { as: uid })).status, 200)
  assert.equal(await probesOf(uid), 30)
  for (const route of ["joinGame", "syncView", "advance"]) {
    await api(route, { code }, { as: uid })
  }
  assert.equal(await probesOf(uid), 30, "their own game never counts")

  const next: string = "950019"
  await putGame(next, lobby(5))
  assert.equal((await api("joinGame", { code: next }, { as: uid })).error, "RATE_LIMITED")
  await write(`gameProbes/${uid}/p0`, Date.now() - 60 * 60 * 1000 - 1000)
  const join: ApiResult = await api("joinGame", { code: next }, { as: uid })
  assert.equal(join.status, 200, join.body)
  assert.equal(await probesOf(uid), 30, "the old one is forgotten")
})

test("a retried move is answered without the lock", async () => {
  const code: string = "950007"
  await putGame(code, lastVoteLeft())
  await write(`actionReceipts/${code}`, null)
  const vote: Record<string, unknown> = { type: "vote", ja: true }
  const first: ApiResult = await act(code, vote, { as: "randId4", actionId: "last-vote" })
  assert.equal(first.status, 200, first.body)
  const played: any = await getGame(code)

  const retry: ApiResult = await whileLocked(code, () =>
    act(code, vote, { as: "randId4", actionId: "last-vote" }),
  )
  assert.equal(retry.status, 200, retry.body)
  assert.equal(retry.body, first.body)
  assert.deepEqual(await getGame(code), played, "the game is unchanged")
  assert.deepEqual(Object.keys(await receiptsOf(code)), ["randId4"])

  // The id only answers for the player who made the move, and for a well-formed request
  const stranger: ApiResult = await whileLocked(code, () =>
    act(code, vote, { as: "mallory", actionId: "last-vote" }),
  )
  assert.equal(stranger.error, "NOT_IN_GAME", stranger.body)
  const other: ApiResult = await act(code, vote, { as: "randId3", actionId: "last-vote" })
  assert.equal(other.error, "PAUSED", other.body)
  const malformed: ApiResult = await act(
    code,
    { type: "vote", ja: "yes" },
    { as: "randId4", actionId: "last-vote" },
  )
  assert.equal(malformed.error, "INVALID_REQUEST", malformed.body)
})

test("/advance answers without the lock when no transition is due", async () => {
  const code: string = "950008"
  await putGame(code, lastVoteLeft())
  assert.equal((await act(code, { type: "vote", ja: true }, { as: "randId4" })).status, 200)
  const showingVotes: any = await getGame(code)
  assert.ok(showingVotes.pendingTransition.at > Date.now() + 2_000, "the pause has just started")

  const early: ApiResult = await whileLocked(code, () =>
    api("advance", { code }, { as: "randId0" }),
  )
  assert.equal(early.status, 200, early.body)
  assert.deepEqual(JSON.parse(early.body), {
    code,
    pendingTransitionAt: showingVotes.pendingTransition.at,
  })
  assert.deepEqual(await getGame(code), showingVotes, "the game is unchanged")

  const idle: string = "950009"
  await putGame(idle, nominating())
  const nothing: ApiResult = await whileLocked(idle, () =>
    api("advance", { code: idle }, { as: "randId0" }),
  )
  assert.equal(nothing.status, 200, nothing.body)
  assert.deepEqual(JSON.parse(nothing.body), { code: idle })

  const waiting: string = "950010"
  await putGame(waiting, lobby(5))
  const inLobby: ApiResult = await whileLocked(waiting, () => api("advance", { code: waiting }))
  assert.deepEqual(JSON.parse(inLobby.body), { code: waiting })
})

test("/advance stops waiting for the lock once another request has applied the transition", async () => {
  const code: string = "950011"
  await putGame(code, lastVoteLeft())
  assert.equal((await act(code, { type: "vote", ja: true }, { as: "randId4" })).status, 200)
  // The pause is over, and another request holds the lock: it is applying the transition
  await write(`ongoingGames/${code}/pendingTransition/at`, Date.now() - 1)

  const res: ApiResult = await whileLocked(code, async () => {
    const advancing: Promise<ApiResult> = api("advance", { code }, { as: "randId0" })
    await sleep(700)
    await write(`ongoingGames/${code}/pendingTransition`, null)
    return advancing
  })
  assert.equal(res.status, 200, res.body)
  assert.deepEqual(JSON.parse(res.body), { code })
  assert.ok(res.ms > 600, `it waited while the transition was due: ${res.ms}ms`)
})

test("a lobby left half closed is removed by the next request on it", async () => {
  // What unJoinGame leaves if the request ends between its two writes: no players, and still there
  const halfClosed: () => Record<string, unknown> = () => ({
    ownerId: "randId0",
    createdAt: Date.now(),
    connected: { randId0: true, randId1: true },
    visibility: "private",
    status: "deleted",
    electionTracker: 0,
  })

  const code: string = "950012"
  await putGame(code, halfClosed())
  const leave: ApiResult = await api("unJoinGame", { code }, { as: "randId1" })
  assert.deepEqual([leave.status, leave.error], [404, "GAME_NOT_FOUND"], leave.body)
  assert.equal(await getGame(code), null, "the lobby is gone")
  assert.equal(await lockOf(code), null)

  const other: string = "950013"
  await putGame(other, halfClosed())
  const join: ApiResult = await api("joinGame", { code: other }, { as: "newcomer" })
  assert.deepEqual([join.status, join.error], [404, "GAME_NOT_FOUND"], join.body)
  assert.equal(await getGame(other), null, "the lobby is gone")
})
