/** The views the API stores for each player, through a whole game (see src/player-views.ts). */
import * as assert from "node:assert/strict"
import { test } from "node:test"

import { Action, GameState, legalActions, Rng, seededRng } from "../src/engine"
import { toEngineState } from "../src/engine-adapter"
import { decodeGameData } from "../src/handlers/game-data-handler"
import { playerViews, spectatorView } from "../src/player-views"

import {
  act,
  api,
  ApiResult,
  game,
  getGame,
  putGame,
  read,
  recordEvents,
  sleep,
  write,
} from "./helpers"

const PLAYERS: string[] = ["ann", "ben", "cat", "dan", "eve", "fay", "gus"]

const viewsOf: (code: string) => Promise<any> = (code: string) => read(`playerViews/${code}`)

const spectatorViewOf: (code: string) => Promise<any> = (code: string) =>
  read(`spectatorViews/${code}`)

async function call(path: string, code: string, as: string, body: object = {}): Promise<void> {
  const res: ApiResult = await api(path, { code, ...body }, { as })
  assert.equal(res.status, 200, `${path} as ${as}: ${res.body}`)
}

/** The stored views are exactly what the stored game gives, and the game was written once. */
async function checkViews(code: string, rev: number, after: string): Promise<any> {
  const stored: any = await getGame(code)
  assert.equal(stored.rev, rev, `${after}: written once`)
  const views: any = await viewsOf(code)
  // Through JSON, as the database gives lists back: an object with number keys may be a list
  const decoded: any = decodeGameData(structuredClone(stored))
  assert.deepEqual(normal(views), normal(playerViews(decoded, code)), after)
  assert.deepEqual(normal(await spectatorViewOf(code)), normal(spectatorView(decoded, code)), after)
  return stored
}

/** Lists as objects by index, so a list and the object the database makes of it are equal. */
function normal(value: any): any {
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]: [string, unknown]) => child !== null)
      .map(([key, child]: [string, unknown]) => [key, normal(child)]),
  )
}

async function lobby(): Promise<{ code: string; rev: number }> {
  const res: ApiResult = await api("newGame", {}, { as: PLAYERS[0] })
  assert.equal(res.status, 201, res.body)
  const { code } = JSON.parse(res.body)
  let rev: number = 1
  await checkViews(code, rev, "newGame")
  for (const player of PLAYERS.slice(1)) {
    await call("joinGame", code, player)
    await checkViews(code, ++rev, `${player} joins`)
  }
  return { code, rev }
}

test("every write from the lobby to the end of a game keeps every player's view up to date", async () => {
  const { code, rev: lobbyRev } = await lobby()
  let rev: number = lobbyRev
  await call("setGameVisibility", code, "ann", { visibility: "public" })
  await checkViews(code, ++rev, "setGameVisibility")
  assert.equal(await spectatorViewOf(code), null, "there is nothing to watch in a lobby")
  await call("unJoinGame", code, "gus")
  await checkViews(code, ++rev, "gus leaves")
  assert.equal((await viewsOf(code)).gus, undefined, "gus's view is gone")
  await call("joinGame", code, "gus")
  await checkViews(code, ++rev, "gus is back")

  await call("startGame", code, "ann", { hidePicsGameInfo: false, skipLongIntro: true })
  let stored: any = await checkViews(code, ++rev, "startGame")
  assert.equal((await spectatorViewOf(code)).status, "settingUp")

  const rng: Rng = seededRng(5)
  for (let move: number = 0; stored.status !== "gameEnded"; move++) {
    assert.ok(move < 600, "the game never ends")
    if (stored.pendingTransition !== undefined) {
      // Skip the pause
      await write(`ongoingGames/${code}/pendingTransition/at`, Date.now() - 1)
      await call("advance", code, "ann")
      stored = await checkViews(code, ++rev, `advance from ${stored.subStatus}`)
      continue
    }
    const state: GameState = toEngineState(decodeGameData(stored))
    const legal: Action[] = legalActions(state)
    const { by, ...action } = legal[Math.floor(rng() * legal.length)] as any
    const res: ApiResult = await act(code, action, { as: by, actionId: `move-${move}` })
    assert.equal(res.status, 200, `${JSON.stringify(action)}: ${res.body}`)
    stored = await checkViews(code, ++rev, `${action.type} in ${stored.subStatus}`)
  }
  const views: any = await viewsOf(code)
  for (const player of PLAYERS) {
    assert.ok(
      Object.values(views[player].players).every((p: any) => p.role !== undefined),
      "everyone's role shows at the end",
    )
  }

  // The players go on to a private lobby: spectators don't get its code
  await call("playAgain", code, "ann")
  await checkViews(code, ++rev, "playAgain")
  assert.match((await viewsOf(code)).ben.nextGameCode, /^\d{6}$/)
  const watched: any = await spectatorViewOf(code)
  assert.equal(watched.rev, rev)
  assert.equal(watched.status, "gameEnded")
  assert.equal(watched.nextGameCode, undefined)
})

test("a game can be watched only while it's public, from the moment that is set", async () => {
  const code: string = "970003"
  await putGame(
    code,
    game({
      status: "legislativeSession",
      subStatus: "legislativeSession_presidentDiscardingPolicy",
      currentSession: {
        presidentId: "randId1",
        chancellorId: "randId3",
        votes: Object.fromEntries(PLAYERS.map((_: string, i: number) => [`randId${i}`, true])),
        hasSucceeded: true,
        presidentPolicies: "liberal,fascist,fascist",
      },
      policies: { drawPile: "liberal,liberal,fascist,fascist" },
    }),
  )
  await call("syncView", code, "randId0")
  assert.equal(await spectatorViewOf(code), null, "private")

  await call("setGameVisibility", code, "randId0", { visibility: "public" })
  const view: any = await spectatorViewOf(code)
  assert.equal(view.currentSession.chancellorId, "randId3")
  assert.equal(view.hand, undefined)
  assert.equal((await viewsOf(code)).randId1.hand, "liberal,fascist,fascist")

  const recorder: ReturnType<typeof recordEvents> = recordEvents(`spectatorViews/${code}`)
  try {
    await sleep(300)
    const discard: Record<string, unknown> = { type: "discard", policy: "fascist" }
    assert.equal((await act(code, discard, { as: "randId1" })).status, 200)
    await sleep(300)
    assert.equal(recorder.events.length, 2, "a move is a single update for spectators too")
    assert.equal(recorder.events[1].data.subStatus, "legislativeSession_chancellorDiscardingPolicy")

    await call("setGameVisibility", code, "randId0", { visibility: "private" })
    await sleep(300)
    assert.equal(recorder.events[recorder.events.length - 1].data, null, "cut off at once")
  } finally {
    recorder.stop()
  }
  assert.equal(await spectatorViewOf(code), null)
  assert.equal(
    (await act(code, { type: "discard", policy: "fascist" }, { as: "randId3" })).status,
    200,
  )
  assert.equal(await spectatorViewOf(code), null, "and it stays private")
})

test("a move reaches a player's screen as a single update", async () => {
  const code: string = "970001"
  await putGame(
    code,
    game({
      status: "election",
      subStatus: "election_presidentChoosingChancellor",
      currentSession: { presidentId: "randId1" },
      policies: { drawPile: "liberal,liberal,fascist,fascist" },
    }),
  )
  await call("syncView", code, "randId4")
  const recorder: ReturnType<typeof recordEvents> = recordEvents(`playerViews/${code}/randId4`)
  try {
    await sleep(300)
    assert.equal(recorder.events.length, 1, "the view as it is")
    const res: ApiResult = await act(
      code,
      { type: "nominate", chancellorId: "randId3" },
      { as: "randId1" },
    )
    assert.equal(res.status, 200, res.body)
    await sleep(300)
    assert.equal(recorder.events.length, 2, JSON.stringify(recorder.events.slice(1)))
    assert.equal(recorder.events[1].data.subStatus, "election_voting")
    assert.equal(recorder.events[1].data.currentSession.chancellorId, "randId3")
  } finally {
    recorder.stop()
  }
})

test("a game from before the views gets them on the next request, whatever it is", async () => {
  const code: string = "970002"
  await putGame(
    code,
    game({
      status: "election",
      subStatus: "election_presidentChoosingChancellor",
      currentSession: { presidentId: "randId1" },
      policies: { drawPile: "liberal,liberal,fascist,fascist" },
    }),
  )
  assert.equal(await viewsOf(code), null)
  // Refused, but the views are made: this is how a player gets back into their game
  assert.equal((await api("joinGame", { code }, { as: "randId5" })).error, "ALREADY_IN_GAME")
  await checkViews(code, 1, "joining again")

  // A request that changes nothing doesn't write again
  assert.equal(
    (await act(code, { type: "vote", ja: true }, { as: "randId5" })).error,
    "WRONG_PHASE",
  )
  await checkViews(code, 1, "a refused move")
})

test("/syncView makes missing views again, only for the game's players", async () => {
  const { code, rev } = await lobby()
  await write(`playerViews/${code}`, null)
  assert.equal((await api("syncView", { code }, { as: "mallory" })).error, "NOT_IN_GAME")
  assert.equal(await viewsOf(code), null)
  await call("syncView", code, "ben")
  await checkViews(code, rev + 1, "syncView")
})

test("closing a lobby removes the views and everything else about the game", async () => {
  const { code } = await lobby()
  await write(`actionReceipts/${code}/ann`, { id: "x", response: {} })
  await write(`spectatorViews/${code}`, { rev: 1 })
  await call("unJoinGame", code, "ann")
  assert.equal(await getGame(code), null)
  assert.equal(await viewsOf(code), null)
  assert.equal(await read(`actionReceipts/${code}`), null)
  assert.equal(await spectatorViewOf(code), null)
})
