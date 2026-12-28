/** /playAgain: the players of a finished game all end up in the same next lobby. */
import * as assert from "node:assert/strict"
import { test } from "node:test"

import { MAX_GAME_CREATIONS } from "../src/game-creation"

import {
  act,
  api,
  ApiResult,
  game,
  getArchived,
  getGame,
  lockOf,
  putGame,
  read,
  write,
} from "./helpers"

const PLAYERS: string[] = ["randId0", "randId1", "randId2", "randId3", "randId4"]

/** Stores a finished 5-player game, and forgets how many games its players created. */
async function finishedGame(code: string, extra: Record<string, unknown> = {}): Promise<void> {
  await putGame(
    code,
    game(
      {
        status: "gameEnded",
        subStatus: "gameEnded_liberal",
        policies: { board: { liberal: 5, fascist: 0 } },
        ...extra,
      },
      5,
    ),
  )
  await write(`playerViews/${code}`, null)
  for (const player of PLAYERS) await write(`gameCreations/${player}`, null)
}

const playAgain: (code: string, as?: string) => Promise<ApiResult> = (code: string, as?: string) =>
  api("playAgain", { code }, { as })

function codeIn(res: ApiResult): string {
  assert.equal(res.status, 200, res.body)
  return JSON.parse(res.body).code
}

const creationsOf: (player: string) => Promise<number> = async (player: string) =>
  Object.keys((await read(`gameCreations/${player}`)) ?? {}).length

test("the first player to ask creates the next lobby, and the others join it", async () => {
  const code: string = "980001"
  await finishedGame(code)

  const next: string = codeIn(await playAgain(code, "randId3"))
  assert.notEqual(next, code)
  const lobby: any = await getGame(next)
  delete lobby.updatedAt // a time that any write to a game may set, not something of this lobby
  assert.deepEqual(lobby, {
    ownerId: "randId3",
    createdAt: lobby.createdAt,
    players: [{ id: "randId3", name: "randId3" }],
    connected: { randId3: true },
    visibility: "private",
    status: "waiting",
    electionTracker: 0,
    previousCode: code,
    rev: 1,
  })

  // Everyone in the finished game sees it, and the game is otherwise as it was
  const views: any = await read(`playerViews/${code}`)
  assert.deepEqual(Object.keys(views).sort(), PLAYERS)
  for (const player of PLAYERS) assert.equal(views[player].nextGameCode, next, player)
  assert.equal((await getGame(code)).status, "gameEnded")

  // The code of the finished game stays out of the lobby's views
  assert.equal(JSON.stringify(await read(`playerViews/${next}`)).includes(code), false)

  // Then what the app does: /joinGame with the code it got
  assert.equal(codeIn(await playAgain(code, "randId3")), next, "asking again changes nothing")
  assert.equal((await api("joinGame", { code: next }, { as: "randId3" })).error, "ALREADY_IN_GAME")
  assert.equal(codeIn(await playAgain(code, "randId1")), next)
  assert.equal((await api("joinGame", { code: next }, { as: "randId1" })).status, 200)
  const ids: string[] = Object.values((await getGame(next)).players).map((p: any) => p.id)
  assert.deepEqual(ids, ["randId3", "randId1"])
  assert.equal(await creationsOf("randId3"), 1, "counted once")
  assert.equal(await creationsOf("randId1"), 0, "getting the code isn't creating a game")
})

test("simultaneous calls all get the same lobby", async () => {
  const code: string = "980002"
  await finishedGame(code)
  const results: ApiResult[] = await Promise.all(
    PLAYERS.map((player: string) => playAgain(code, player)),
  )
  const codes: string[] = results.map(codeIn)
  assert.equal(new Set(codes).size, 1, `${codes}`)
  const lobby: any = await getGame(codes[0])
  assert.equal(lobby.previousCode, code)
  assert.equal((await getGame(code)).nextGameCode, codes[0])

  const created: number[] = await Promise.all(PLAYERS.map(creationsOf))
  const owner: number = PLAYERS.indexOf(lobby.ownerId)
  assert.deepEqual(
    created,
    PLAYERS.map((_: string, i: number) => (i === owner ? 1 : 0)),
    "only one lobby was created",
  )
  assert.equal(await lockOf(code), null)
})

test("refused before the end of the game, and for someone who wasn't in it", async () => {
  const code: string = "980003"
  await finishedGame(code, {
    status: "election",
    subStatus: "election_presidentChoosingChancellor",
    currentSession: { presidentId: "randId1" },
  })
  const early: ApiResult = await playAgain(code, "randId1")
  assert.deepEqual([early.status, early.error], [409, "WRONG_PHASE"], early.body)

  const lobby: string = "980004"
  await putGame(lobby, game({ status: "waiting" }, 5))
  const waiting: ApiResult = await playAgain(lobby, "randId1")
  assert.deepEqual([waiting.status, waiting.error], [409, "WRONG_PHASE"], waiting.body)

  await finishedGame(code)
  const stranger: ApiResult = await playAgain(code, "mallory")
  assert.deepEqual([stranger.status, stranger.error], [403, "NOT_IN_GAME"], stranger.body)
  codeIn(await playAgain(code, "randId1"))
  const late: ApiResult = await playAgain(code, "mallory")
  assert.equal(late.error, "NOT_IN_GAME", "nor do they get the code of the lobby")
})

test("a next lobby that was closed is replaced by a new one", async () => {
  const code: string = "980005"
  await finishedGame(code)
  const closed: string = codeIn(await playAgain(code, "randId1"))
  assert.equal((await api("unJoinGame", { code: closed }, { as: "randId1" })).status, 200)
  assert.equal(await getGame(closed), null)

  const next: string = codeIn(await playAgain(code, "randId2"))
  assert.equal((await getGame(next)).ownerId, "randId2")
  assert.equal((await read(`playerViews/${code}/randId4`)).nextGameCode, next)

  // Left half closed by a request that stopped between its two writes (see unJoinGame)
  await write(`ongoingGames/${next}/status`, "deleted")
  await write(`ongoingGames/${next}/players`, null)
  const again: string = codeIn(await playAgain(code, "randId3"))
  assert.equal((await getGame(again)).ownerId, "randId3")
})

test("a next code that another group's game now has isn't given out", async () => {
  const code: string = "980006"
  const reused: string = "980007"
  for (const previousCode of [undefined, "980099"]) {
    const strangers: Record<string, unknown> = game({
      status: "waiting",
      ownerId: "stranger",
      ...(previousCode !== undefined ? { previousCode } : {}),
    })
    await putGame(reused, strangers)
    const before: any = await getGame(reused)
    await finishedGame(code, { nextGameCode: reused })

    const next: string = codeIn(await playAgain(code, "randId1"))
    assert.notEqual(next, reused)
    assert.equal((await getGame(next)).previousCode, code)
    assert.deepEqual(await getGame(reused), before, "their game is untouched")
  }
})

test("a next game that has started is still the one, until it's over too", async () => {
  const code: string = "980008"
  await finishedGame(code)
  const next: string = codeIn(await playAgain(code, "randId1"))

  await write(`ongoingGames/${next}/status`, "settingUp")
  assert.equal(codeIn(await playAgain(code, "randId2")), next)
  // The app shows this answer to the player who comes too late
  assert.equal((await api("joinGame", { code: next }, { as: "randId2" })).error, "GAME_STARTED")

  await write(`ongoingGames/${next}/status`, "gameEnded")
  assert.notEqual(codeIn(await playAgain(code, "randId2")), next)
})

test("the limit on creations applies, but not to a lobby that already exists", async () => {
  const code: string = "980009"
  await finishedGame(code)
  const justNow: number = Date.now()
  await write(
    "gameCreations/randId1",
    Object.fromEntries(
      Array.from({ length: MAX_GAME_CREATIONS }, (_: unknown, i: number) => [
        `creation-${i}`,
        justNow,
      ]),
    ),
  )
  const refused: ApiResult = await playAgain(code, "randId1")
  assert.deepEqual([refused.status, refused.error], [429, "RATE_LIMITED"], refused.body)
  assert.equal((await getGame(code)).nextGameCode, undefined)

  const next: string = codeIn(await playAgain(code, "randId2"))
  assert.equal(codeIn(await playAgain(code, "randId1")), next)
})

/// Once the game is archived, which is as soon as it ends

/** Plays the last move of a game: Hitler (randId0) is elected. Returns its key in the archive. */
async function playedToTheEnd(code: string): Promise<string> {
  const votes: Record<string, boolean> = { randId0: true, randId1: true, randId2: true }
  await putGame(
    code,
    game(
      {
        status: "election",
        subStatus: "election_voting",
        visibility: "public",
        currentSession: {
          presidentId: "randId1",
          chancellorId: "randId0",
          votes: { ...votes, randId3: true },
        },
        policies: { drawPile: "liberal,liberal,liberal", board: { liberal: 0, fascist: 3 } },
      },
      5,
    ),
  )
  await write(`watchers/${code}`, { zoe: true })
  for (const player of [...PLAYERS, "zoe"]) await write(`gameCreations/${player}`, null)
  const res: ApiResult = await act(code, { type: "vote", ja: true }, { as: "randId4" })
  assert.equal(res.status, 200, res.body)
  assert.equal(await getGame(code), null)
  return (await getArchived(code)).key
}

const playAgainFrom: (key: string, as: string) => Promise<ApiResult> = (key: string, as: string) =>
  api("playAgain", { code: key.split("-")[1], id: key }, { as })

test("the players of an archived game get the same next lobby, all at once or later", async () => {
  const code: string = "980020"
  const key: string = await playedToTheEnd(code)
  // Its code is another group's by now, and busy
  const strangers: Record<string, unknown> = game({ status: "waiting", ownerId: "stranger" }, 5)
  await putGame(code, strangers)
  await write(`gameLocks/${code}`, { token: "a move", expiresAt: Date.now() + 60_000 })
  const before: any = await getGame(code)

  const results: ApiResult[] = await Promise.all(
    PLAYERS.map((player: string) => playAgainFrom(key, player)),
  )
  const [next, ...others]: string[] = results.map(codeIn)
  assert.deepEqual(others, [next, next, next, next])
  assert.equal((await getGame(next)).previousCode, code)
  assert.equal(codeIn(await playAgainFrom(key, "randId2")), next, "asking again changes nothing")

  // The others see it, but not those who only watched
  const views: any = await read(`archivedViews/${key}`)
  for (const player of PLAYERS) assert.equal(views[player].nextGameCode, next, player)
  assert.equal(views.zoe.status, "gameEnded")
  assert.equal(views.zoe.nextGameCode, undefined)
  assert.equal((await playAgainFrom(key, "zoe")).error, "NOT_IN_GAME")
  assert.equal((await playAgainFrom(key, "mallory")).error, "NOT_IN_GAME")
  assert.deepEqual(await getGame(code), before, "the other group's game is untouched")
  assert.equal(await lockOf(key), null)
  await write(`gameLocks/${code}`, null)

  // Its lobby was closed: the next one to ask makes another
  const { ownerId } = await getGame(next)
  assert.equal((await api("unJoinGame", { code: next }, { as: ownerId })).status, 200)
  const again: string = codeIn(await playAgainFrom(key, "randId3"))
  assert.equal((await getGame(again)).ownerId, "randId3")
  assert.equal((await read(`archivedViews/${key}/randId1`)).nextGameCode, again)
})

test("an id that isn't an archived game's changes nothing, and an unfinished one is refused", async () => {
  const code: string = "980021"
  for (const id of ["1-980021", "x/y", "1-98002", "", 5, null, { a: 1 }]) {
    await finishedGame(code)
    const res: ApiResult = await api("playAgain", { code, id }, { as: "randId1" })
    assert.notEqual(codeIn(res), code, JSON.stringify(id))
  }
  const unfinished: any = game({ status: "election", createdAt: 7 }, 5)
  await write("archivedGames/7-980022", unfinished)
  assert.equal((await playAgainFrom("7-980022", "randId1")).error, "WRONG_PHASE")
  assert.equal((await playAgainFrom("8-980022", "randId1")).error, "GAME_NOT_FOUND")
})
