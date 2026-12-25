/**
 * Creating a game: claiming a code, the limit per account and the player's name. The source
 * functions are called directly, so that all callers share one database SDK instance, like
 * concurrent requests in one function instance (see lock.test.ts), and so that the real login
 * path runs: outside the functions emulator there is no dev mode. Firebase Auth is replaced by
 * a stand-in.
 */
import * as assert from "node:assert/strict"
import { after, afterEach, before, test, TestContext } from "node:test"

import * as admin from "firebase-admin"

import { displayNameHandler } from "../src/auth/display-name"
import {
  claimGameCode,
  GAME_CREATION_WINDOW_MS,
  MAX_GAME_CREATIONS,
  recordGameCreation,
} from "../src/game-creation"
import { joinGame, newGame, playAgain } from "../src/gameplay-controller"
import { lockDatabase } from "../src/handlers/game-lock"

import { act, api, ApiResult, game, getGame, putGame, read, waitForGame, write } from "./helpers"

before(() => {
  assert.ok(process.env.FIREBASE_DATABASE_EMULATOR_HOST, "only runs against the emulator")
  // Not in dev mode, like a deployed function
  delete process.env.DEV
  admin.initializeApp({
    projectId: "demo-shtest",
    databaseURL: "http://127.0.0.1:9000?ns=demo-shtest",
  })
})

after(async () => {
  await admin.app().delete()
})

afterEach(() => {
  delete (admin as any).auth
})

/**
 * Replaces Firebase Auth: every account has this display name, and this email, a verified one
 * unless told otherwise. Returns the ids looked up.
 */
function stubAccounts(
  displayName: unknown,
  email: { email?: string; emailVerified: boolean } = {
    email: "player@example.com",
    emailVerified: true,
  },
): string[] {
  const lookups: string[] = []
  const auth: object = {
    getUser: async (uid: string) => {
      lookups.push(uid)
      return { uid, displayName, ...email, providerData: [] }
    },
  }
  Object.defineProperty(admin, "auth", { configurable: true, value: () => auth })
  return lookups
}

interface HandlerResult {
  status: number | undefined
  body: any
}

/** Runs a route as the logged-in player `uid`, from past the login check and the game's loading. */
async function call(
  handler: (req: any, res: any) => Promise<void>,
  uid: string,
  locals: Record<string, unknown> = {},
): Promise<HandlerResult> {
  const result: HandlerResult = { status: undefined, body: undefined }
  const res: object = {
    locals: { uid, ...locals },
    status: (code: number) => {
      result.status = code
      return res
    },
    send: (body?: unknown) => {
      result.body = body
      return res
    },
  }
  let named: boolean = false
  await displayNameHandler({} as any, res as any, () => {
    named = true
  })
  if (named) await handler({ body: {} }, res)
  return result
}

/** A lobby as newGame stores it. */
const lobby: (ownerId: string) => Record<string, unknown> = (ownerId: string) => ({
  ownerId,
  createdAt: Date.now(),
  players: [{ id: ownerId, name: ownerId }],
  connected: { [ownerId]: true },
  visibility: "private",
  status: "waiting",
  electionTracker: 0,
})

/** Hands out these codes in turn, and counts how many were drawn. */
function codes(...list: string[]): { draw: () => string; drawn: () => number } {
  let drawn: number = 0
  return {
    draw: () => list[Math.min(drawn++, list.length - 1)],
    drawn: () => drawn,
  }
}

test("while a taken code is being claimed, other requests still read its real game", async () => {
  await putGame("950010", lobby("real-owner"))
  await write("ongoingGames/950011", null)
  const { draw } = codes("950010", "950011")

  let claimed: boolean = false
  const claim: Promise<string | undefined> = claimGameCode(lobby("new-owner"), draw).finally(
    () => (claimed = true),
  )
  // These share the claim's database connection, like other requests in the same instance
  const reads: Promise<any>[] = []
  while (!claimed) {
    reads.push(admin.database().ref("ongoingGames/950010").get())
    await new Promise<void>((resolve: () => void) => setImmediate(resolve))
  }
  assert.equal(await claim, "950011", "the free code was claimed")
  const owners: string[] = (await Promise.all(reads)).map((game: any) => game.val().ownerId)
  assert.ok(owners.length > 0)
  assert.ok(
    owners.every((owner: string) => owner === "real-owner"),
    "a request saw the new lobby in place of the real game",
  )
})

test("a code that is taken is skipped, and its game is left as it is", async () => {
  await putGame("950001", lobby("first-owner"))
  await putGame("950002", game({ status: "election" }))
  await write("ongoingGames/950003", null)

  const sequence: { draw: () => string; drawn: () => number } = codes("950001", "950002", "950003")
  assert.equal(await claimGameCode(lobby("second-owner"), sequence.draw), "950003")
  assert.equal(sequence.drawn(), 3, "a new code is drawn on each attempt")
  assert.equal((await getGame("950001")).ownerId, "first-owner", "the lobby wasn't overwritten")
  assert.equal((await getGame("950002")).status, "election", "the started game neither")
  assert.equal((await getGame("950003")).ownerId, "second-owner")
})

test("creation gives up after 10 codes that are all taken", async () => {
  await putGame("950010", lobby("first-owner"))
  const sequence: { draw: () => string; drawn: () => number } = codes("950010")
  assert.equal(await claimGameCode(lobby("second-owner"), sequence.draw), undefined)
  assert.equal(sequence.drawn(), 10)
  assert.equal((await getGame("950010")).ownerId, "first-owner")
})

test("two creations drawing the same code at the same moment: one gets it, the other the next code", async () => {
  for (const code of ["950020", "950021", "950022"]) {
    await write(`ongoingGames/${code}`, null)
  }
  const claimed: (string | undefined)[] = await Promise.all([
    claimGameCode(lobby("owner-a"), codes("950020", "950021").draw),
    claimGameCode(lobby("owner-b"), codes("950020", "950022").draw),
  ])
  assert.equal(claimed.filter((code?: string) => code === "950020").length, 1, `${claimed}`)
  const [codeA, codeB] = claimed
  assert.ok(codeA && codeB && codeA !== codeB, `${claimed}`)
  assert.equal((await getGame(codeA)).ownerId, "owner-a", "each owner has their own game")
  assert.equal((await getGame(codeB)).ownerId, "owner-b")
  const winner: string = codeA === "950020" ? "owner-a" : "owner-b"
  assert.equal((await getGame("950020")).players[0].id, winner, "the winner's game is whole")
})

test("the same code claimed 8 times at once has exactly one winner", async () => {
  await write("ongoingGames/950030", null)
  const claimed: (string | undefined)[] = await Promise.all(
    Array.from({ length: 8 }, (_: unknown, i: number) =>
      claimGameCode(lobby(`owner-${i}`), codes("950030").draw),
    ),
  )
  const winners: number[] = claimed.flatMap((code: string | undefined, i: number) =>
    code === undefined ? [] : [i],
  )
  assert.equal(winners.length, 1, `${claimed}`)
  assert.equal((await getGame("950030")).ownerId, `owner-${winners[0]}`)
})

test("a code that starts with 0 can be created, joined and played", async () => {
  const code: string = "012345"
  await write(`ongoingGames/${code}`, null)
  assert.equal(await claimGameCode(lobby("zero-0"), codes(code).draw), code)

  for (const uid of ["zero-1", "zero-2", "zero-3", "zero-4"]) {
    const join: ApiResult = await api("joinGame", { code }, { as: uid })
    assert.equal(join.status, 200, join.body)
    assert.deepEqual(JSON.parse(join.body), { code })
  }
  const start: ApiResult = await api(
    "startGame",
    { code, hidePicsGameInfo: false, skipLongIntro: true },
    { as: "zero-0" },
  )
  assert.equal(start.status, 200, start.body)
  const started: any = await waitForGame(
    code,
    (g: any) => g.pendingTransition === undefined,
    "the end of the intro",
  )

  const presidentId: string = started.currentSession.presidentId
  const chancellorId: string = presidentId === "zero-0" ? "zero-1" : "zero-0"
  const move: ApiResult = await act(code, { type: "nominate", chancellorId }, { as: presidentId })
  assert.equal(move.status, 200, move.body)
  assert.equal((await getGame(code)).currentSession.chancellorId, chancellorId)

  const list: ApiResult = await api("getGamesForSelf", {}, { as: "zero-0" })
  assert.deepEqual(
    JSON.parse(list.body).map((info: any) => info.code),
    [code],
    "the 0 is still there in the list of games",
  )
})

test("an account's creations are counted one by one, even when they arrive together", async () => {
  const uid: string = "creator-together"
  await write(`gameCreations/${uid}`, null)
  const allowed: boolean[] = await Promise.all(
    Array.from({ length: MAX_GAME_CREATIONS + 5 }, () => recordGameCreation(uid)),
  )
  assert.equal(allowed.filter(Boolean).length, MAX_GAME_CREATIONS)
  assert.equal(Object.keys(await read(`gameCreations/${uid}`)).length, MAX_GAME_CREATIONS)
  assert.equal(await recordGameCreation(uid), false, "and the next one is refused")
})

test("creations older than an hour no longer count, and are forgotten", async () => {
  const uid: string = "creator-earlier"
  const longAgo: number = Date.now() - GAME_CREATION_WINDOW_MS - 1000
  const recently: number = Date.now() - GAME_CREATION_WINDOW_MS + 60_000
  await write(
    `gameCreations/${uid}`,
    Object.fromEntries(
      Array.from({ length: MAX_GAME_CREATIONS }, (_: unknown, i: number) => [
        `creation-${i}`,
        i < 2 ? longAgo : recently,
      ]),
    ),
  )
  assert.equal(await recordGameCreation(uid), true)
  assert.equal(await recordGameCreation(uid), true)
  assert.equal(await recordGameCreation(uid), false, "8 recent ones, plus these 2")
  const stored: Record<string, number> = await read(`gameCreations/${uid}`)
  assert.equal(Object.keys(stored).length, MAX_GAME_CREATIONS)
  assert.ok(!("creation-0" in stored) && !("creation-1" in stored), "the old ones are gone")
})

test("a new game is stored as before, with the name from the player's account", async () => {
  const uid: string = "account-owner"
  await write(`gameCreations/${uid}`, null)
  const lookups: string[] = stubAccounts("  alice\u0000 ")
  const before: number = Date.now()
  const res: HandlerResult = await call(newGame, uid)
  assert.equal(res.status, 201, JSON.stringify(res.body))
  assert.match(res.body.code, /^\d{6}$/)
  assert.deepEqual(lookups, [uid])

  const stored: any = await getGame(res.body.code)
  assert.ok(stored.createdAt >= before && stored.createdAt <= Date.now())
  assert.deepEqual(stored, {
    ownerId: uid,
    createdAt: stored.createdAt,
    players: [{ id: uid, name: "alice" }],
    connected: { [uid]: true },
    visibility: "private",
    status: "waiting",
    electionTracker: 0,
    rev: 1,
    updatedAt: stored.updatedAt,
  })
  assert.ok(stored.updatedAt >= stored.createdAt && stored.updatedAt <= Date.now())
})

test("a game is created even when removing the old ones fails", async (t: TestContext) => {
  const uid: string = "account-cleanup"
  await write(`gameCreations/${uid}`, null)
  stubAccounts("alice")
  // The oldest of all the games here, so that the cleanup gets to it
  await putGame("950040", { ...lobby("first-owner"), updatedAt: 1 })
  const real: typeof lockDatabase.transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  t.mock.method(console, "warn", () => undefined)

  // Creating a game takes no lock, only the cleanup does
  let tries: number = 0
  lockDatabase.transaction = () => {
    tries++
    return Promise.reject(new Error("disconnect"))
  }
  assert.equal((await call(newGame, uid)).status, 201)
  assert.ok(tries > 0, "the cleanup ran")
  assert.equal((await getGame("950040")).ownerId, "first-owner")

  // The list of old games can't even be read
  lockDatabase.transaction = real
  const query: any = Object.getPrototypeOf(admin.database().ref("x").orderByKey())
  const once: any = t.mock.method(query, "once", () => Promise.reject(new Error("disconnect")))
  const errors: any = t.mock.method(console, "error", () => undefined)
  assert.equal((await call(newGame, uid)).status, 201)
  assert.equal(once.mock.callCount(), 1)
  assert.equal(errors.mock.callCount(), 1)
  once.mock.restore()

  assert.equal((await call(newGame, uid)).status, 201)
  assert.equal(await getGame("950040"), null, "the next one removes it")
})

test("a player without a name can't create a game: INVALID_REQUEST, and nothing is counted", async () => {
  const uid: string = "account-nameless"
  await write(`gameCreations/${uid}`, null)
  for (const displayName of [undefined, "   "]) {
    stubAccounts(displayName)
    const res: HandlerResult = await call(newGame, uid)
    assert.equal(res.status, 400, JSON.stringify(res.body))
    assert.equal(res.body.error.code, "INVALID_REQUEST")
  }
  assert.equal(await read(`gameCreations/${uid}`), null)
})

test("playing again needs a name too, as it creates a game", async () => {
  await write("gameCreations/randId1", null)
  stubAccounts(undefined)
  const finished: Record<string, unknown> = game({ status: "gameEnded" }, 5)
  const res: HandlerResult = await call(playAgain, "randId1", {
    gameCode: "950050",
    gameData: finished,
  })
  assert.equal(res.status, 400, JSON.stringify(res.body))
  assert.equal(res.body.error.code, "INVALID_REQUEST")
  assert.equal(await read("gameCreations/randId1"), null)
})

test("a player without a verified email can't create a game: EMAIL_REQUIRED, and nothing is counted", async () => {
  const uid: string = "account-no-email"
  const finished: Record<string, unknown> = game({ status: "gameEnded" }, 5)
  await write(`gameCreations/${uid}`, null)
  await write("gameCreations/randId1", null)
  for (const email of [
    { emailVerified: false },
    { email: "sam@example.com", emailVerified: false },
  ]) {
    stubAccounts("sam", email)
    for (const res of [
      await call(newGame, uid),
      await call(playAgain, "randId1", { gameCode: "950051", gameData: finished }),
    ]) {
      assert.equal(res.status, 403, JSON.stringify(res.body))
      assert.equal(res.body.error.code, "EMAIL_REQUIRED")
    }
  }
  assert.equal(await read(`gameCreations/${uid}`), null)
  assert.equal(await read("gameCreations/randId1"), null)
})

test("a player without a verified email can't join a game, but gets back into their own", async () => {
  await putGame("950052", lobby("randId0"))
  const before: any = await getGame("950052")
  const join: (uid: string) => Promise<HandlerResult> = (uid: string) =>
    call(joinGame, uid, {
      gameCode: "950052",
      gameData: { ...before, players: [{ id: "randId0", name: "randId0" }] },
    })

  stubAccounts("sam", { email: "sam@example.com", emailVerified: false })
  const refused: HandlerResult = await join("account-no-email")
  assert.equal(refused.status, 403, JSON.stringify(refused.body))
  assert.equal(refused.body.error.code, "EMAIL_REQUIRED")
  assert.deepEqual(await getGame("950052"), before, "the game is untouched")

  assert.equal((await join("randId0")).body.error.code, "ALREADY_IN_GAME")
})

test("the 11th game an account creates within an hour is refused with RATE_LIMITED", async () => {
  const uid: string = "account-busy"
  await write(`gameCreations/${uid}`, null)
  stubAccounts("busy")
  for (let i: number = 1; i <= MAX_GAME_CREATIONS; i++) {
    assert.equal((await call(newGame, uid)).status, 201, `game ${i}`)
  }
  const refused: HandlerResult = await call(newGame, uid)
  assert.equal(refused.status, 429, JSON.stringify(refused.body))
  assert.equal(refused.body.error.code, "RATE_LIMITED")

  stubAccounts("someone else")
  await write("gameCreations/account-other", null)
  assert.equal((await call(newGame, "account-other")).status, 201, "other accounts are not")
})

test("joining stores the name from the player's account, and refuses a player without one", async () => {
  const code: string = "950040"
  const waiting: Record<string, unknown> = game({ status: "waiting" }, 5)
  await putGame(code, waiting)
  const locals: () => Record<string, unknown> = () => ({
    gameCode: code,
    gameData: { ...waiting, players: [...(waiting.players as object[])] },
  })

  stubAccounts(undefined)
  const nameless: HandlerResult = await call(joinGame, "account-nameless", locals())
  assert.equal(nameless.status, 400, JSON.stringify(nameless.body))
  assert.equal(nameless.body.error.code, "INVALID_REQUEST")
  const untouched: any = await getGame(code)
  assert.equal(Object.keys(untouched.players).length, 5, "not added to the players")
  assert.ok(!("account-nameless" in untouched.connected), "and can't read the game")

  // A member needs no name to get back in
  const member: HandlerResult = await call(joinGame, "randId2", locals())
  assert.equal(member.body.error.code, "ALREADY_IN_GAME")

  const lookups: string[] = stubAccounts(" bob ")
  const joined: HandlerResult = await call(joinGame, "account-bob", locals())
  assert.equal(joined.status, 200, JSON.stringify(joined.body))
  assert.deepEqual(lookups, ["account-bob"])
  const after: any = await getGame(code)
  assert.deepEqual(Object.values(after.players).at(-1), { id: "account-bob", name: "bob" })
  assert.equal(after.connected["account-bob"], true)
})
