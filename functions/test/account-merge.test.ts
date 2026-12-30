/**
 * Merging the two accounts of a player (see src/account-merge.ts), with real accounts and tokens
 * from the auth emulator. The routes run in this process, outside dev mode, so that a test can
 * choose what happens in the middle of a request.
 *
 * Assertion messages never include tokens, emails or player ids.
 */
import * as assert from "node:assert/strict"
import { once } from "node:events"
import { Server } from "node:http"
import { AddressInfo } from "node:net"
import { after, before, beforeEach, test, TestContext } from "node:test"

import * as express from "express"
import * as admin from "firebase-admin"
import { Auth, DeleteUsersResult, UserInfo, UserRecord } from "firebase-admin/lib/auth"

import {
  DELETION_MAX_MS,
  MERGE_RECORD_MS,
  QUIET_GAME_MS,
  RECENT_SIGN_IN_MS,
} from "../src/account-merge"
import { gamesOfPlayer } from "../src/game-index"
import { archiveGame } from "../src/game-store"
import { acquireGameLock, GameLock, lockDatabase, releaseGameLock } from "../src/handlers/game-lock"
import { routesConfig } from "../src/routes-config"

import { act, api, API_URL, ApiResult, game, getGame, read, sleep, write } from "./helpers"

const HOUR_MS: number = 60 * 60 * 1000
const hoursAgo: (hours: number) => number = (hours: number) => Date.now() - hours * HOUR_MS

type Keep = "both" | "this" | "other"
const CHOICES: Keep[] = ["both", "this", "other"]

let server: Server
let url: string
let realAuth: Auth
/** What the routes use as Firebase Auth. Each test starts with one that behaves as deployed. */
let auth: Pick<Auth, "verifyIdToken" | "getUser" | "updateUser" | "deleteUsers">

before(async () => {
  assert.ok(process.env.FIREBASE_DATABASE_EMULATOR_HOST, "only runs against the emulator")
  assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "only runs against the emulator")
  delete process.env.DEV
  admin.initializeApp({
    projectId: "demo-shtest",
    databaseURL: "http://127.0.0.1:9000?ns=demo-shtest",
  })
  // Accounts left by an earlier run, if the emulator is still the same
  const res: Response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/demo-shtest/accounts`,
    { method: "DELETE", headers: { Authorization: "Bearer owner" } },
  )
  assert.equal(res.status, 200)
  realAuth = admin.auth()
  Object.defineProperty(admin, "auth", { configurable: true, value: () => auth })
  const app: express.Express = express()
  app.use(express.json())
  routesConfig(app)
  server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  server.closeAllConnections()
  server.close()
  await write("", null)
  await admin.app().delete()
})

beforeEach(async () => {
  auth = {
    // The emulator always checks that the session wasn't ended and that the account exists. A
    // deployed function only does when asked to, so without that this only reads the token.
    verifyIdToken: async (token: string, checkRevoked?: boolean) => {
      if (checkRevoked) return realAuth.verifyIdToken(token, true)
      try {
        const claims: any = JSON.parse(
          Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
        )
        return { ...claims, uid: claims.sub }
      } catch {
        throw Object.assign(new Error("Not a token"), { code: "auth/argument-error" })
      }
    },
    getUser: (uid: string) => realAuth.getUser(uid),
    updateUser: (uid: string, changes: object) => realAuth.updateUser(uid, changes),
    deleteUsers: (uids: string[]) => realAuth.deleteUsers(uids),
  }
  // The whole database, so that a test can compare all of it
  await write("", null)
  await write("migrations/userGames", true)
})

/// Accounts

let accountCount: number = 0

interface Player {
  uid: string
  email: string
  phone: string
  token: string
}

/** Calls the auth emulator like the app's Firebase SDK does. */
async function identity(method: string, body: object): Promise<any> {
  const res: Response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:${method}?key=fake`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, returnSecureToken: true }),
    },
  )
  assert.equal(res.status, 200, `accounts:${method}`)
  return res.json()
}

const signInByEmail: (email: string) => Promise<string> = async (email: string) =>
  (await identity("signInWithPassword", { email, password: "password" })).idToken

async function signInByPhone(phoneNumber: string): Promise<string> {
  const { sessionInfo } = await identity("sendVerificationCode", { phoneNumber })
  const res: Response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/demo-shtest/verificationCodes`,
  )
  const { verificationCodes } = (await res.json()) as any
  const { code } = verificationCodes.find((sent: any) => sent.sessionInfo === sessionInfo)
  return (await identity("signInWithPhoneNumber", { sessionInfo, code })).idToken
}

/** An account that can be used on either side of a merge: phone, and verified email. */
async function account(changes: object = {}): Promise<Player> {
  const number: number = ++accountCount
  const email: string = `Player${number}@example.com`
  const phone: string = `+336000${String(number).padStart(5, "0")}`
  const { uid } = await realAuth.createUser({
    email,
    password: "password",
    emailVerified: true,
    phoneNumber: phone,
    displayName: `player${number}`,
    ...changes,
  })
  return { uid, email, phone, token: await signInByEmail(email) }
}

/** A phone-only account and an email-only one: what a merge is for. */
async function phoneAndEmail(): Promise<[Player, Player]> {
  const phone: string = `+336100${String(++accountCount).padStart(5, "0")}`
  const { uid } = await realAuth.createUser({ phoneNumber: phone, displayName: "sam" })
  return [
    { uid, email: "", phone, token: await signInByPhone(phone) },
    await account({ phoneNumber: undefined }),
  ]
}

async function exists(player: Player): Promise<boolean> {
  return (await realAuth.getUsers([{ uid: player.uid }])).users.length === 1
}

/// Games

const nominating: Record<string, unknown> = {
  status: "election",
  subStatus: "election_presidentChoosingChancellor",
  currentSession: { presidentId: "randId1" },
  policies: { drawPile: "liberal,liberal,fascist,fascist", board: { liberal: 0, fascist: 1 } },
}
const ended: Record<string, unknown> = {
  status: "gameEnded",
  subStatus: "gameEnded_fascist",
  visibility: "public",
  lastSuccessfulPresidentId: "randId1",
  lastSuccessfulChancellorId: "randId3",
  specialElectionPlayer: "randId1",
  policies: { board: { liberal: 1, fascist: 6 } },
  sessions: [
    {
      presidentId: "randId1",
      chancellorId: "randId3",
      votes: Object.fromEntries([0, 1, 2, 3, 4].map((i: number) => [`randId${i}`, i !== 2])),
      hasSucceeded: true,
      presidentPolicies: "fascist,liberal",
      enactedPolicy: "fascist",
      beingInvestigatedPlayerId: "randId3",
    },
    { presidentId: "randId3", chancellorId: "randId1", executedPlayerId: "randId4" },
  ],
}

/**
 * Stores a game of 5 through the API, so with its views and its entries in the history, then as
 * if nobody had touched it for `hours`. `seats` are the ids of some of its players, by position.
 */
async function putGameOf(
  code: string,
  seats: Record<number, string>,
  overrides: Record<string, unknown> = ended,
  hours: number = 100,
): Promise<void> {
  const createdAt: number = 1_700_000_000_000 + Number(code)
  let stored: string = JSON.stringify(game({ createdAt, startedAt: createdAt, ...overrides }, 5))
  for (const [seat, uid] of Object.entries(seats)) {
    stored = stored.replaceAll(`"randId${seat}"`, `"${uid}"`)
  }
  await write(`ongoingGames/${code}`, JSON.parse(stored))
  const someone: string = ["randId4", "randId2"].find((id: string) => stored.includes(id)) as string
  const res: ApiResult = await api("syncView", { code }, { as: someone })
  assert.equal(res.status, 200, "the game is stored")
  await write(`ongoingGames/${code}/updatedAt`, hoursAgo(hours))
}

/** Moves a game to the archive, like the cleanup of old games does. */
async function archive(code: string): Promise<void> {
  const lock: GameLock = (await acquireGameLock(code)) as GameLock
  const snapshot: admin.database.DataSnapshot = await admin
    .database()
    .ref(`ongoingGames/${code}`)
    .get()
  await archiveGame({ gameCode: code, ...lock }, code, snapshot)
  await releaseGameLock(code, lock.token)
}

/** The whole database, priorities included. */
const everything: () => Promise<any> = async () => (await admin.database().ref().get()).exportVal()

const codesOf: (player: Player) => Promise<string[]> = async (player: Player) =>
  (await gamesOfPlayer(player.uid)).map((info: any) => info.code)

/// Requests

/** @param base where the API is served: by this process, or by the functions emulator. */
async function post(
  path: string,
  token: string | undefined,
  body: object = {},
  base: string = url,
): Promise<any> {
  const res: Response = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  const answer: any = await res.json()
  return res.status === 200 ? answer : [res.status, answer.error.code]
}

const preview: (player: Player, other: Player) => Promise<any> = (player: Player, other: Player) =>
  post("previewMerge", player.token, { otherToken: other.token })

const merge: (player: Player, other: Player, keep: Keep, base?: string) => Promise<any> = (
  player: Player,
  other: Player,
  keep: Keep,
  base?: string,
) => post("mergeAccounts", player.token, { otherToken: other.token, keep }, base)

/** Runs a request that must be refused, and checks that it changed no account and no data. */
async function refused(
  request: () => Promise<any>,
  expected: [number, string],
  what: string,
  players: Player[] = [],
): Promise<void> {
  const accounts: () => Promise<object[]> = () =>
    Promise.all(
      players.map(async ({ uid }: Player) => (await realAuth.getUser(uid)).toJSON() as object),
    )
  const data: any = await everything()
  const before: object[] = await accounts()
  const answer: any = await request()
  assert.ok(Array.isArray(answer), `${what}: refused`)
  assert.deepEqual(answer, expected, what)
  assert.ok(same(await everything(), data), `${what}: the database is as it was`)
  assert.ok(same(await accounts(), before), `${what}: the accounts are as they were`)
}

/** Like deepEqual, without printing the ids they hold when they differ. */
function same(actual: unknown, expected: unknown): boolean {
  try {
    assert.deepEqual(actual, expected)
    return true
  } catch {
    return false
  }
}

/// What a test makes happen in the middle of a request

type Transaction = typeof lockDatabase.transaction

/** Runs `hook` before each try at taking a lock, with the name of the lock. */
function beforeLocks(t: TestContext, hook: (name: string) => Promise<void> | void): void {
  const real: Transaction = lockDatabase.transaction
  t.after(() => (lockDatabase.transaction = real))
  lockDatabase.transaction = async (...args: Parameters<Transaction>) => {
    await hook(args[0].key as string)
    return real(...args)
  }
}

/** Runs `hook` around each write of several paths at once, given its paths. */
function aroundUpdates(
  t: TestContext,
  hook: (paths: string[], update: () => Promise<void>) => Promise<void>,
): void {
  const reference: any = Object.getPrototypeOf(admin.database().ref())
  const real: (this: unknown, changes: object) => Promise<void> = reference.update
  t.mock.method(reference, "update", function (this: unknown, changes: object) {
    return hook(Object.keys(changes), () => real.call(this, changes))
  })
}

/** Returns a function that moves the clock forward, which makes the locks taken so far expire. */
function clock(t: TestContext): (ms: number) => void {
  const now: () => number = Date.now
  let offset: number = 0
  t.mock.method(Date, "now", () => now() + offset)
  return (ms: number) => (offset += ms)
}

/** Hides the errors that a test causes on purpose. Returns them. */
function silence(t: TestContext): unknown[][] {
  const errors: unknown[][] = []
  t.mock.method(console, "warn", () => undefined)
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args))
  return errors
}

/// The merge

test("a merge leaves the other account nowhere, and changes nothing else", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()

  // Finished, still in ongoingGames, with views for its players and its spectators
  await putGameOf("100001", { 1: other.uid, 0: "ann" })
  await write(`actionReceipts/100001/${other.uid}`, { id: "a", response: { by: other.uid } })
  await write("actionReceipts/100001/ann", { id: "b", response: {} })
  assert.ok((await read("spectatorViews/100001")) !== null, "it can be watched")
  assert.ok((await read(`playerViews/100001/${other.uid}`)) !== null)

  // Archived, with players who joined one by one: push keys, and priorities
  await putGameOf("100002", { 3: other.uid })
  const joined: any[] = Object.values((await getGame("100002")).players)
  await write(
    "ongoingGames/100002/players",
    Object.fromEntries(
      joined.map((player: object, i: number) => [
        `-Nk${9 - i}`,
        { ...player, ".priority": 5000 + i },
      ]),
    ),
  )
  await write(`ongoingGames/100002/connected/${other.uid}`, { ".value": true, ".priority": 7 })
  await write("ongoingGames/100002/lastPresidentId", { ".value": other.uid, ".priority": 8 })
  await archive("100002")
  // Its code is another group's game by now
  await putGameOf("100002", { 1: "ann" }, { ...nominating, createdAt: 1 }, 1)

  // From an old version, in a phase that nobody knows any more
  await putGameOf("100003", { 0: other.uid }, nominating)
  await write("ongoingGames/100003/subStatus", "election_someOldPhase")
  await write("ongoingGames/100003/someOldField", { by: [other.uid, "ann"], [other.uid]: "x" })

  // Abandoned while voting: the other account has voted, with a receipt
  await putGameOf(
    "100004",
    { 3: other.uid },
    {
      ...nominating,
      subStatus: "election_voting",
      currentSession: { presidentId: "randId1", chancellorId: "randId3" },
    },
  )
  const vote: object = { type: "vote", ja: true }
  for (const as of [other.uid, "randId1"]) {
    assert.equal((await act("100004", vote as any, { as, actionId: "vote" })).status, 200)
  }
  await write("ongoingGames/100004/updatedAt", hoursAgo(25))

  // A lobby nobody came to
  const lobby: object = { status: "waiting", startedAt: null, gameType: null }
  await putGameOf("100005", { 0: other.uid }, lobby as any, 48)

  // Sam's own games, and games of neither
  await putGameOf("100006", { 1: sam.uid })
  await putGameOf("100007", { 2: sam.uid }, nominating, 30)
  await putGameOf("100008", {}, nominating, 1)

  await write(`users/${sam.uid}/settings`, { skipLongIntro: false })
  await write(`users/${other.uid}/settings`, { skipLongIntro: true, streamerMode: true })
  await write("users/ann/settings", { streamerMode: false })
  for (const node of ["gameCreations", "gameProbes"]) {
    await write(node, { [sam.uid]: { a: 1 }, [other.uid]: { b: 2 }, ann: { c: 3 } })
  }
  await write(`accountMerges/${other.uid}`, { from: "someone", keep: "this" })
  await write("accountMerges/ann", { from: "ben", keep: "both" })

  const original: any = await everything()
  const archivedKey: string = "1700000100002-100002"
  assert.ok(other.uid in original.archivedViews[archivedKey], "the archived game can be opened")
  assert.deepEqual(await preview(sam, other), {
    outcome: "merge",
    sharedGames: 0,
    thisAccount: { games: 2, unfinishedGames: 0 },
    otherAccount: { games: 5, unfinishedGames: 0 },
  })
  assert.ok(same(await everything(), original), "the preview changes nothing")

  // Saved statistics name the players of a game: those of everyone who played with the account go
  await write("stats", {
    [other.uid]: { mark: "old" },
    randId1: { mark: "old", companions: { [other.uid]: { name: "o" } } },
    zoe: { mark: "kept" },
  })

  assert.deepEqual(await merge(sam, other, "both"), {})

  const merged: any = await everything()
  const record: any = merged.accountMerges[sam.uid]
  assert.equal(record.from === other.uid, true, "the record says who was merged")
  assert.equal(record.keep, "both")
  assert.equal(record.emailVerified, true)
  assert.match(record.emailHash, /^[0-9a-f]{64}$/)
  assert.ok(Date.now() - record.createdAt < 60_000)
  delete merged.accountMerges[sam.uid]
  assert.ok(!JSON.stringify(merged).includes(other.uid), "no trace of the other account")

  // What must be there now: the same data, with one id in the place of the other
  const expected: any = JSON.parse(JSON.stringify(original).replaceAll(other.uid, sam.uid))
  for (const node of ["users", "gameCreations", "gameProbes", "userGames"]) {
    expected[node] = { ...original[node] }
    delete expected[node][other.uid]
  }
  expected.users[sam.uid] = { settings: { skipLongIntro: false, streamerMode: true } }
  expected.userGames[sam.uid] = {
    ...original.userGames[sam.uid],
    ...original.userGames[other.uid],
  }
  expected.accountMerges = { ann: { from: "ben", keep: "both" } }
  expected.stats = { zoe: { mark: "kept" } }
  assert.ok(
    Object.values(original.userGames[other.uid]).some((entry: any) => entry.team !== undefined),
    "with the team of each finished game, so that the wins of both add up",
  )
  for (const node of new Set([...Object.keys(expected), ...Object.keys(merged)])) {
    assert.ok(same(merged[node], expected[node]), `${node}: only the id has changed`)
  }
  assert.ok(sam.uid in merged.archivedViews[archivedKey])
  assert.deepEqual(
    Object.keys(merged.archivedGames["1700000100002-100002"].players),
    Object.keys(original.archivedGames["1700000100002-100002"].players),
    "the players keep their order",
  )

  assert.equal(await exists(other), false)
  const kept: UserRecord = await realAuth.getUser(sam.uid)
  assert.equal(kept.displayName, "sam")
  assert.equal(kept.phoneNumber, sam.phone)
  assert.deepEqual(
    await codesOf(sam),
    [7, 6, 5, 4, 3, 2, 1].map((i: number) => `10000${i}`),
  )

  // The abandoned game can go on, and Sam sits where the other account did
  assert.equal(
    (await act("100004", vote as any, { as: sam.uid, actionId: "vote" })).status,
    200,
    "the vote sent again gets its receipt",
  )
  assert.equal(Object.keys((await getGame("100004")).currentSession.votes).length, 2)
  for (const as of ["randId0", "randId2", "randId4"]) {
    assert.equal((await act("100004", vote as any, { as })).status, 200)
  }
  assert.equal((await getGame("100004")).subStatus, "election_votingEnded")
  assert.ok((await read(`playerViews/100004/${sam.uid}`)) !== null)
})

test("an account made with Google can be merged too, and one with no games", async () => {
  const [sam]: Player[] = await phoneAndEmail()
  const email: string = `google${++accountCount}@gmail.com`
  const claims: string = JSON.stringify({ sub: email, email, email_verified: true, name: "Real" })
  const { idToken, localId } = await identity("signInWithIdp", {
    postBody: `id_token=${encodeURIComponent(claims)}&providerId=google.com`,
    requestUri: "http://localhost",
  })
  const other: Player = { uid: localId, email, phone: "", token: idToken }
  assert.equal((await preview(sam, other)).outcome, "merge")
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.equal(await exists(other), false)
  assert.equal(await exists(sam), true)
  assert.deepEqual(await codesOf(sam), [])
})

test("the lists of games are completed first", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("110001", { 1: other.uid })
  await write("migrations/userGames", null)
  await write("userGames", null)

  // One game can't be added yet: its players' lists may lack it
  await write("gameLocks/110001", { token: "a move", expiresAt: Date.now() + 60_000 })
  assert.deepEqual(await preview(sam, other), [409, "GAME_BUSY"])
  assert.deepEqual(await merge(sam, other, "both"), [409, "GAME_BUSY"])
  assert.equal(await exists(other), true)

  await write("gameLocks/110001", null)
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.deepEqual(await codesOf(sam), ["110001"])
})

test("a game brought back from the archive by hand is changed in both places", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("110002", { 1: other.uid })
  const copy: any = await getGame("110002")
  await archive("110002")
  await write("ongoingGames/110002", copy)
  assert.deepEqual(await merge(sam, other, "both"), {})
  await write("accountMerges", null)
  assert.ok(!JSON.stringify(await everything()).includes(other.uid))
})

/// When both were in the same game

test("with a shared game, the player can only keep one of the two accounts", async () => {
  for (const keep of ["this", "other"] as Keep[]) {
    const [sam, other]: Player[] = await phoneAndEmail()
    await write("", null)
    await write("migrations/userGames", true)
    await putGameOf("120001", { 1: sam.uid, 3: other.uid })
    await putGameOf("120002", { 1: sam.uid })
    await putGameOf("120003", { 1: other.uid })
    for (const node of ["users", "gameCreations", "gameProbes"]) {
      await write(node, { [sam.uid]: { a: { b: 1 } }, [other.uid]: { a: { b: 2 } } })
    }
    await write(`accountMerges/${sam.uid}`, { from: "someone", keep: "both" })
    const original: any = await everything()

    assert.deepEqual(await preview(sam, other), {
      outcome: "sharedGame",
      sharedGames: 1,
      thisAccount: { games: 2, unfinishedGames: 0 },
      otherAccount: { games: 2, unfinishedGames: 0 },
    })
    await refused(() => merge(sam, other, "both"), [409, "SHARED_GAME"], "both", [sam, other])

    assert.deepEqual(await merge(sam, other, keep), {})
    const [kept, deleted]: Player[] = keep === "this" ? [sam, other] : [other, sam]
    assert.equal(await exists(kept), true)
    assert.equal(await exists(deleted), false)
    const now: any = await everything()
    for (const node of ["ongoingGames", "playerViews", "spectatorViews"]) {
      assert.ok(same(now[node], original[node]), `${node}: the others keep the games as they were`)
    }
    for (const node of ["users", "gameCreations", "gameProbes", "userGames"]) {
      const expected: any = { ...original[node] }
      delete expected[deleted.uid]
      assert.ok(same(now[node], expected), `${node}: only the deleted account's data is gone`)
    }
    if (keep === "this") {
      assert.equal(now.accountMerges[sam.uid].keep, "this")
      assert.equal(now.accountMerges[sam.uid].from === other.uid, true)
    } else {
      assert.equal(now.accountMerges, undefined)
    }
  }
})

test("a lobby that never started isn't a shared game: the merge closes it", async (t: TestContext) => {
  const [sam, other]: Player[] = await phoneAndEmail()
  const lobby: any = { status: "waiting", startedAt: null, gameType: null }
  await putGameOf("120010", { 1: sam.uid })
  await putGameOf("120011", { 1: other.uid })
  await putGameOf("120012", { 0: sam.uid, 3: other.uid }, lobby, 30)
  assert.ok((await read("userGames/randId4")) !== null, "someone else is in it")

  assert.deepEqual(await preview(sam, other), {
    outcome: "merge",
    sharedGames: 0,
    thisAccount: { games: 2, unfinishedGames: 0 },
    otherAccount: { games: 2, unfinishedGames: 0 },
  })
  for (const keep of ["this", "other"] as Keep[]) {
    await refused(() => merge(sam, other, keep), [400, "INVALID_REQUEST"], keep, [sam, other])
  }

  // Someone comes back to it just before it is locked
  let isTouched: boolean = false
  beforeLocks(t, async (name: string) => {
    if (name !== "120012" || isTouched) return
    isTouched = true
    await write("ongoingGames/120012/updatedAt", Date.now())
  })
  assert.deepEqual(await merge(sam, other, "both"), [409, "UNFINISHED_GAME"])
  assert.equal((await getGame("120012")).players.length, 5, "it is left alone")
  await write("ongoingGames/120012/updatedAt", hoursAgo(30))

  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.equal(await exists(other), false)
  assert.deepEqual(await codesOf(sam), ["120011", "120010"], "both histories")
  const now: any = await everything()
  delete now.accountMerges
  assert.ok(!JSON.stringify(now).includes(other.uid), "no trace of the other account")
  assert.ok(!JSON.stringify(now).includes("120012"), "nor of the lobby")
})

/// Refusals

test("without a shared game, no account can be given up", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("130001", { 1: sam.uid })
  await putGameOf("130002", { 1: other.uid })
  for (const keep of ["this", "other"] as Keep[]) {
    await refused(() => merge(sam, other, keep), [400, "INVALID_REQUEST"], keep, [sam, other])
  }
})

test("a game played in the last 24 hours refuses everything, on either side", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  const both: Player[] = [sam, other]
  // Shared, so that every choice would be possible, or refused for that, without the recent game
  await putGameOf("130010", { 1: sam.uid, 3: other.uid })
  const lobby: object = { status: "waiting", startedAt: null, gameType: null }
  for (const [player, overrides] of [
    [sam, nominating],
    [other, nominating],
    [sam, lobby],
    [other, lobby],
  ] as [Player, any][]) {
    await putGameOf("130011", { 1: player.uid }, overrides, 23)
    const updatedAt: number = (await getGame("130011")).updatedAt
    const answer: any = await preview(sam, other)
    assert.equal(answer.outcome, "unfinishedGame")
    assert.equal(answer.sharedGames, 1)
    assert.equal(answer.availableAt, updatedAt + QUIET_GAME_MS)
    assert.equal(answer.thisAccount.unfinishedGames, player === sam ? 1 : 0)
    assert.equal(answer.otherAccount.unfinishedGames, player === sam ? 0 : 1)
    for (const keep of CHOICES) {
      await refused(() => merge(sam, other, keep), [409, "UNFINISHED_GAME"], keep, both)
    }
    await write(`userGames/${player.uid}/1700000130011-130011`, null)
  }

  // The last of them to go quiet decides
  await putGameOf("130012", { 1: sam.uid }, nominating, 20)
  await putGameOf("130013", { 1: other.uid }, nominating, 3)
  const { availableAt } = await preview(sam, other)
  assert.equal(availableAt, (await getGame("130013")).updatedAt + QUIET_GAME_MS)
})

test("a game of this account doesn't stop a merge with an account that has no games", async () => {
  const lobby: object = { status: "waiting", startedAt: null, gameType: null }
  const nominate: any = { type: "nominate", chancellorId: "randId3" }
  for (const [code, overrides] of [
    ["130021", nominating],
    ["130022", lobby],
  ] as [string, any][]) {
    const [sam, other]: Player[] = await phoneAndEmail()
    await write("", null)
    await write("migrations/userGames", true)
    await putGameOf(code, { 1: sam.uid }, overrides, 0)
    await write(`actionReceipts/${code}/${sam.uid}`, { id: "a", response: {} })
    await write(`users/${sam.uid}/settings`, { skipLongIntro: false })
    await write(`users/${other.uid}/settings`, { skipLongIntro: true, streamerMode: true })
    // A move is being made: the merge doesn't wait for the game's lock
    await write(`gameLocks/${code}`, { token: "a move", expiresAt: Date.now() + 60_000 })
    const original: any = await everything()

    assert.deepEqual(await preview(sam, other), {
      outcome: "merge",
      sharedGames: 0,
      thisAccount: { games: 1, unfinishedGames: 1 },
      otherAccount: { games: 0, unfinishedGames: 0 },
    })
    // The other choices still need a shared game, and no unfinished one
    for (const keep of ["this", "other"] as Keep[]) {
      await refused(() => merge(sam, other, keep), [409, "UNFINISHED_GAME"], keep, [sam, other])
    }
    assert.deepEqual(await merge(sam, other, "both"), {})
    assert.equal(await exists(other), false)

    const merged: any = await everything()
    assert.equal(merged.accountMerges[sam.uid].from === other.uid, true)
    const expected: any = { ...original, accountMerges: merged.accountMerges }
    expected.users = { [sam.uid]: { settings: { skipLongIntro: false, streamerMode: true } } }
    assert.ok(same(merged, expected), "only the settings and the record of the merge are written")

    await link(sam, other.email)
    assert.deepEqual(await post("finishMerge", sam.token), { emailVerified: true })
    const finished: any = await everything()
    for (const node of ["ongoingGames", "playerViews", "actionReceipts", "userGames"]) {
      assert.ok(original[node] !== undefined, `${node}: there is something to compare`)
      const isUntouched: boolean = JSON.stringify(finished[node]) === JSON.stringify(original[node])
      assert.ok(isUntouched, `${node}: byte for byte as it was`)
    }

    await write(`gameLocks/${code}`, null)
    if (overrides === nominating) {
      assert.equal((await act(code, nominate, { as: sam.uid })).status, 200, "Sam plays on")
      assert.equal((await getGame(code)).subStatus, "election_voting")
    }
  }
})

test("a game of the other account still stops a merge into an account that has no games", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("130023", { 1: other.uid }, nominating, 1)
  const { updatedAt } = await getGame("130023")
  assert.deepEqual(await preview(sam, other), {
    outcome: "unfinishedGame",
    sharedGames: 0,
    thisAccount: { games: 0, unfinishedGames: 0 },
    otherAccount: { games: 1, unfinishedGames: 1 },
    availableAt: updatedAt + QUIET_GAME_MS,
  })
  for (const keep of CHOICES) {
    await refused(() => merge(sam, other, keep), [409, "UNFINISHED_GAME"], keep, [sam, other])
  }

  // Even a finished one: something of the other account then has to move
  await write("ongoingGames/130023/updatedAt", hoursAgo(30))
  await putGameOf("130024", { 1: sam.uid }, nominating, 1)
  assert.equal((await preview(sam, other)).outcome, "unfinishedGame")
  await refused(() => merge(sam, other, "both"), [409, "UNFINISHED_GAME"], "both", [sam, other])
})

test("accounts that aren't proven are refused", async (t: TestContext) => {
  silence(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  const noPhone: Player = await account({ phoneNumber: undefined })
  const byPhone: Player = await account()
  byPhone.token = await signInByPhone(byPhone.phone)
  const samByEmail: Player = await account()
  const revoked: Player = await account()
  await sleep(1100) // Sign-in times are in seconds
  await realAuth.revokeRefreshTokens(revoked.uid)
  const gone: Player = await account()
  await realAuth.deleteUser(gone.uid)
  await putGameOf("130020", { 1: other.uid })

  const unproven: [number, string] = [403, "OTHER_ACCOUNT_UNPROVEN"]
  const loggedOut: [number, string] = [401, "UNAUTHENTICATED"]
  const cases: [string, string | undefined, unknown, [number, string]][] = [
    ["no token for the other", sam.token, undefined, unproven],
    ["not a string", sam.token, { a: 1 }, unproven],
    ["malformed", sam.token, "abc", unproven],
    ["signed in by phone", sam.token, byPhone.token, unproven],
    ["revoked", sam.token, revoked.token, unproven],
    ["deleted, by no merge", sam.token, gone.token, unproven],
    ["the same account", samByEmail.token, samByEmail.token, [400, "INVALID_REQUEST"]],
    ["no phone number", noPhone.token, other.token, [403, "PHONE_REQUIRED"]],
    ["not signed in", undefined, other.token, loggedOut],
    ["this one malformed", "abc", other.token, loggedOut],
    ["this one revoked", revoked.token, other.token, loggedOut],
    ["this one deleted", gone.token, other.token, loggedOut],
  ]
  const players: Player[] = [sam, other, noPhone, byPhone, samByEmail, revoked]
  for (const [what, token, otherToken, expected] of cases) {
    await refused(() => post("previewMerge", token, { otherToken }), expected, what, players)
    for (const keep of CHOICES) {
      await refused(
        () => post("mergeAccounts", token, { otherToken, keep }),
        expected,
        `${what}, ${keep}`,
        players,
      )
    }
  }
  for (const keep of [undefined, "none", ["both"]]) {
    await refused(
      () => post("mergeAccounts", sam.token, { otherToken: other.token, keep }),
      [400, "INVALID_REQUEST"],
      "an unknown choice",
      players,
    )
  }
  for (const token of [undefined, "abc", revoked.token, gone.token]) {
    await refused(() => post("finishMerge", token), loggedOut, "finishMerge", players)
  }
})

/// Locks

test("a busy account or game refuses the merge, and the other locks are released", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("140001", { 1: other.uid })
  await putGameOf("140002", { 1: other.uid })
  for (const name of [sam.uid, other.uid, "140001"]) {
    // `refused` checks that this lock is the only one left
    await write("gameLocks", { [name]: { token: "busy", expiresAt: Date.now() + 60_000 } })
    await refused(() => merge(sam, other, "both"), [409, "GAME_BUSY"], "busy", [sam, other])
  }
  await write("gameLocks", null)
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.equal(await read("gameLocks"), null)
})

test("locks that expire stop the merge before it writes, and before it deletes", async (t: TestContext) => {
  silence(t)
  const forward: (ms: number) => void = clock(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("140010", { 1: other.uid })
  let slowStep: "taking the game's lock" | "writing" | undefined = "taking the game's lock"
  const slowDown: (step: string) => void = (step: string) => {
    if (step !== slowStep) return
    slowStep = undefined
    forward(9_500)
  }
  beforeLocks(t, (name: string) => {
    // The locks of the accounts are taken by then
    if (name === "140010") slowDown("taking the game's lock")
  })
  aroundUpdates(t, async (_: string[], update: () => Promise<void>) => {
    await update()
    slowDown("writing")
  })
  await refused(() => merge(sam, other, "both"), [409, "GAME_BUSY"], "before writing", [sam, other])
  assert.equal(slowStep, undefined)

  slowStep = "writing"
  assert.deepEqual(await merge(sam, other, "both"), [409, "GAME_BUSY"])
  assert.equal(slowStep, undefined)
  assert.equal(await exists(other), true, "not deleted")
  assert.deepEqual(await codesOf(sam), ["140010"], "the games are safe")

  assert.deepEqual(await merge(sam, other, "both"), {}, "the same request again finishes")
  assert.equal(await exists(other), false)
})

test("locks that expire also stop the choice of one account before it deletes the other", async (t: TestContext) => {
  silence(t)
  const forward: (ms: number) => void = clock(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("140020", { 1: sam.uid, 3: other.uid })
  for (const keep of ["this", "other"] as Keep[]) {
    // The proof is the last thing that asks for an account
    const { getUser } = auth
    auth.getUser = async (uid: string) => {
      if (uid === other.uid) forward(9_500)
      return getUser(uid)
    }
    await refused(() => merge(sam, other, keep), [409, "GAME_BUSY"], keep, [sam, other])
    auth.getUser = getUser
  }

  // Saving the mark of the deletion is slow. It's the only thing this choice saves before it.
  const reference: any = Object.getPrototypeOf(admin.database().ref())
  const { set } = reference
  t.mock.method(reference, "set", async function (this: unknown, value: unknown) {
    await set.call(this, value)
    forward(9_500)
  })
  assert.deepEqual(await merge(sam, other, "other"), [409, "GAME_BUSY"])
  assert.equal(await exists(sam), true)
})

/// A merge that stops halfway

/** Makes the next deletion fail, before or after it happened. */
function failDeletion(when: "before" | "after" | "refused"): void {
  const { deleteUsers } = auth
  auth.deleteUsers = async (uids: string[]) => {
    auth.deleteUsers = deleteUsers
    if (when === "refused") {
      const error: any = { code: "auth/insufficient-permission" }
      return { successCount: 0, failureCount: 1, errors: [{ index: 0, error }] } as any
    }
    const result: DeleteUsersResult | undefined =
      when === "after" ? await deleteUsers(uids) : undefined
    throw new Error(`Stopped ${when} the deletion, ${result?.successCount ?? 0} deleted`)
  }
}

test("stopped before the write: nothing has changed, and the same request again finishes", async (t: TestContext) => {
  silence(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("150001", { 1: other.uid })
  let isStopped: boolean = true
  aroundUpdates(t, async (_: string[], update: () => Promise<void>) => {
    if (isStopped) throw new Error("Stopped")
    return update()
  })
  await refused(() => merge(sam, other, "both"), [500, "INTERNAL"], "stopped", [sam, other])
  isStopped = false
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.equal(await exists(other), false)
  assert.deepEqual(await codesOf(sam), ["150001"])
})

test("stopped between the write and the deletion: the same request again deletes the account", async (t: TestContext) => {
  const errors: unknown[][] = silence(t)
  for (const when of ["before", "refused"] as const) {
    const [sam, other]: Player[] = await phoneAndEmail()
    const code: string = when === "before" ? "150010" : "150011"
    await putGameOf(code, { 1: other.uid })
    failDeletion(when)
    assert.deepEqual(await merge(sam, other, "both"), [500, "INTERNAL"], when)
    assert.equal(await exists(other), true)
    assert.equal(await exists(sam), true)
    assert.deepEqual(await codesOf(sam), [code], "the history is already safe")
    assert.deepEqual(await codesOf(other), [])

    assert.deepEqual(await preview(sam, other), {
      outcome: "merge",
      sharedGames: 0,
      thisAccount: { games: 1, unfinishedGames: 0 },
      otherAccount: { games: 0, unfinishedGames: 0 },
    })
    const games: any = await read("ongoingGames")
    assert.deepEqual(await merge(sam, other, "both"), {})
    assert.equal(await exists(other), false)
    assert.ok(same(await read("ongoingGames"), games))
    const logged: string = errors.map((args: unknown[]) => String(args[0])).join()
    assert.ok(![sam.uid, other.uid].some((uid: string) => logged.includes(uid)), "no id is logged")
  }
})

test("stopped after the deletion: the same request again succeeds, and no other choice", async (t: TestContext) => {
  silence(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("150020", { 1: other.uid })
  failDeletion("after")
  assert.deepEqual(await merge(sam, other, "both"), [500, "INTERNAL"])
  assert.equal(await exists(other), false)
  for (const keep of ["this", "other"] as Keep[]) {
    await refused(() => merge(sam, other, keep), [403, "OTHER_ACCOUNT_UNPROVEN"], keep, [sam])
  }
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.deepEqual(await merge(sam, other, "both"), {}, "as many times as it takes")
  assert.equal(await exists(sam), true)
  assert.deepEqual(await codesOf(sam), ["150020"])
})

test("keeping this account, stopped before or after the deletion: the same request again finishes", async (t: TestContext) => {
  silence(t)
  for (const when of ["before", "after"] as const) {
    const [sam, other]: Player[] = await phoneAndEmail()
    const code: string = when === "before" ? "150030" : "150031"
    await putGameOf(code, { 1: sam.uid, 3: other.uid })
    await write(`users/${other.uid}/settings`, { streamerMode: true })
    failDeletion(when)
    assert.deepEqual(await merge(sam, other, "this"), [500, "INTERNAL"], when)
    assert.equal(await exists(other), when === "before")
    assert.ok((await read(`users/${other.uid}`)) !== null, "not cleaned up yet")
    if (when === "after") {
      for (const keep of ["both", "other"] as Keep[]) {
        await refused(() => merge(sam, other, keep), [403, "OTHER_ACCOUNT_UNPROVEN"], keep, [sam])
      }
    }
    assert.deepEqual(await merge(sam, other, "this"), {})
    assert.equal(await exists(other), false)
    assert.equal(await read(`users/${other.uid}`), null)
    assert.equal(await read(`userGames/${other.uid}`), null)
    assert.equal(await exists(sam), true)
    assert.deepEqual(await codesOf(sam), [code])
  }
})

test("keeping the other account, stopped before or after the deletion, leaves nobody stuck", async (t: TestContext) => {
  silence(t)
  for (const when of ["before", "after"] as const) {
    const [sam, other]: Player[] = await phoneAndEmail()
    const code: string = when === "before" ? "150040" : "150041"
    await putGameOf(code, { 1: sam.uid, 3: other.uid })
    failDeletion(when)
    assert.deepEqual(await merge(sam, other, "other"), [500, "INTERNAL"], when)
    assert.deepEqual(
      await merge(sam, other, "other"),
      when === "before" ? {} : [401, "UNAUTHENTICATED"],
    )
    assert.equal(await exists(sam), false)
    assert.equal(await exists(other), true)
    await signInByEmail(other.email)
    assert.deepEqual(await codesOf(other), [code])
  }
})

test("a cleanup that fails after the deletion is only logged", async (t: TestContext) => {
  const errors: unknown[][] = silence(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("150050", { 1: sam.uid, 3: other.uid })
  aroundUpdates(t, async () => {
    throw new Error("Stopped")
  })
  assert.deepEqual(await merge(sam, other, "this"), {})
  assert.equal(await exists(other), false)
  assert.equal(errors.length, 1)
})

/// Games started in the meantime

test("a game the other account starts during the merge is never lost with it", async (t: TestContext) => {
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("160001", { 1: other.uid })
  let step: "before the locks" | "before the write" | "after it" | undefined = "before the locks"
  const start: () => Promise<void> = async () => {
    step = undefined
    assert.equal((await api("newGame", {}, { as: other.uid })).status, 201)
  }
  beforeLocks(t, async (name: string) => {
    if (name === "160001" && step === "before the locks") await start()
  })
  // Left the day before, and not a lobby any more: the next new game would close it
  const leave: (code: string | undefined) => Promise<void> = async (code: string | undefined) => {
    await write(`ongoingGames/${code}/startedAt`, hoursAgo(26))
    await write(`ongoingGames/${code}/updatedAt`, hoursAgo(25))
  }
  aroundUpdates(t, async (_: string[], update: () => Promise<void>) => {
    if (step === "before the write") await start()
    await update()
    if (step === "after it") await start()
  })

  assert.deepEqual(await merge(sam, other, "both"), [409, "GAME_BUSY"], "before the locks")
  assert.equal(step, undefined)
  assert.equal(await exists(other), true)
  assert.deepEqual(await codesOf(sam), [], "nothing was written")

  const codes: string[] = ["160001", ...(await codesOf(other)).slice(0, 1)]
  for (const when of ["before the write", "after it"] as const) {
    assert.deepEqual(await merge(sam, other, "both"), [409, "UNFINISHED_GAME"], "that game is seen")
    await leave(codes.at(-1))
    step = when
    assert.deepEqual(await merge(sam, other, "both"), [409, "GAME_BUSY"], when)
    assert.equal(step, undefined)
    assert.equal(await exists(other), true)
    assert.deepEqual((await codesOf(sam)).sort(), [...codes].sort(), "the others are safe")
    const left: string[] = await codesOf(other)
    assert.equal(left.length, 1, "the new one is still in the list")
    codes.push(...left)
  }

  await leave(codes.at(-1))
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.equal(await exists(other), false)
  assert.deepEqual((await codesOf(sam)).sort(), [...codes].sort())
})

test("an account with no games that joins one during the merge isn't deleted", async (t: TestContext) => {
  for (const when of ["before the write", "after it"] as const) {
    const [sam, other]: Player[] = await phoneAndEmail()
    // Sam's own lobby: the worst one to join, as one person can't be two of its players
    const res: ApiResult = await api("newGame", {}, { as: sam.uid })
    assert.equal(res.status, 201)
    const { code } = JSON.parse(res.body)
    const join: () => Promise<void> = async () =>
      assert.equal((await api("joinGame", { code }, { as: other.uid })).status, 200)
    let isJoining: boolean = true
    aroundUpdates(t, async (_: string[], update: () => Promise<void>) => {
      const joinsNow: boolean = isJoining
      isJoining = false
      if (joinsNow && when === "before the write") await join()
      await update()
      if (joinsNow && when === "after it") await join()
    })

    assert.deepEqual(await merge(sam, other, "both"), [409, "GAME_BUSY"], when)
    t.mock.restoreAll()
    assert.equal(isJoining, false)
    assert.equal(await exists(other), true)
    assert.equal(Object.keys((await getGame(code)).players).length, 2, "both are in the lobby")
    assert.deepEqual(await codesOf(other), [code])
    assert.deepEqual(await merge(sam, other, "both"), [409, "UNFINISHED_GAME"], "seen from now on")
  }
})

test("a game started just before the choice of one account stops it", async (t: TestContext) => {
  const reference: any = Object.getPrototypeOf(admin.database().ref())
  const { set } = reference
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("160005", { 1: sam.uid, 3: other.uid })
  // The record is written after the first look at the games, and before the last one
  t.mock.method(reference, "set", async function (this: unknown, value: object) {
    assert.equal((await api("newGame", {}, { as: other.uid })).status, 201)
    return set.call(this, value)
  })
  assert.deepEqual(await merge(sam, other, "this"), [409, "UNFINISHED_GAME"])
  assert.equal(await exists(sam), true)
  assert.equal(await exists(other), true)
  assert.equal((await codesOf(other)).length, 2)
})

test("a game that changes before its lock is taken is checked again", async (t: TestContext) => {
  const [sam, other]: Player[] = await phoneAndEmail()
  let change: (() => Promise<void>) | undefined
  beforeLocks(t, async (name: string) => {
    if (!name.startsWith("1600")) return
    const now: (() => Promise<void>) | undefined = change
    change = undefined
    await now?.()
  })

  // Its players come back to it
  await putGameOf("160010", { 1: other.uid }, nominating, 30)
  change = () => write("ongoingGames/160010/updatedAt", Date.now())
  assert.deepEqual(await merge(sam, other, "both"), [409, "UNFINISHED_GAME"])
  assert.deepEqual(await codesOf(sam), [])

  // This account joins it
  await write("ongoingGames/160010/updatedAt", hoursAgo(30))
  change = () => write("ongoingGames/160010/players/0/id", sam.uid)
  assert.deepEqual(await merge(sam, other, "both"), [409, "SHARED_GAME"])
  assert.deepEqual(await codesOf(sam), [])
  await write("ongoingGames/160010/players/0/id", "randId0")

  // It is archived, and another game gets its code
  change = async () => {
    const copy: any = await getGame("160010")
    await write("archivedGames/1700000160010-160010", copy)
    await write("ongoingGames/160010", game({ createdAt: 5 }))
  }
  assert.deepEqual(await merge(sam, other, "both"), {})
  assert.equal(
    (await read("archivedGames/1700000160010-160010")).players[1].id === sam.uid,
    true,
    "changed in the archive",
  )
  assert.equal((await getGame("160010")).players[1].id, "randId1", "the new game is left alone")
})

/// Requests that overlap

/** Starts a request and stops it once it knows both ids, before it takes the locks. */
async function pausedBeforeLocks(
  t: TestContext,
  request: () => Promise<any>,
): Promise<() => Promise<any>> {
  let reached: () => void = () => undefined
  let resume: () => void = () => undefined
  const isReached: Promise<void> = new Promise((resolve: () => void) => (reached = resolve))
  const isResumed: Promise<void> = new Promise((resolve: () => void) => (resume = resolve))
  let isPausing: boolean = true
  beforeLocks(t, async () => {
    if (!isPausing) return
    reached()
    await isResumed
  })
  const answer: Promise<any> = request()
  await isReached
  isPausing = false
  return () => {
    resume()
    return answer
  }
}

/** Who sends the request (0 or 1, the other one being the other account), and their choice. */
type Choice = [number, Keep]

const send: (players: Player[], choice: Choice, base?: string) => Promise<any> = (
  players: Player[],
  [sender, keep]: Choice,
  base?: string,
) => merge(players[sender], players[1 - sender], keep, base)

test("a request that waited while another one finished never deletes the account that is left", async (t: TestContext) => {
  silence(t)
  const loggedOut: [number, string] = [401, "UNAUTHENTICATED"]
  const unproven: [number, string] = [403, "OTHER_ACCOUNT_UNPROVEN"]
  // The first request, the second one, who is left, and what the second one gets
  const cases: [Choice, Choice, number, unknown][] = [
    [[0, "both"], [1, "both"], 0, loggedOut],
    [[0, "both"], [0, "both"], 0, {}],
    [[0, "this"], [0, "other"], 0, unproven],
    [[0, "this"], [1, "this"], 0, loggedOut],
    [[0, "this"], [0, "this"], 0, {}],
    [[0, "other"], [0, "this"], 1, loggedOut],
    [[0, "other"], [1, "other"], 1, unproven],
    [[0, "other"], [0, "other"], 1, loggedOut],
  ]
  let isCleanupFailing: boolean = false
  aroundUpdates(t, async (paths: string[], update: () => Promise<void>) => {
    const isCleanup: boolean = paths.some((path: string) => /^userGames\/[^/]+$/.test(path))
    if (isCleanup && isCleanupFailing) throw new Error("Stopped")
    return update()
  })
  for (const withFailingCleanup of [false, true]) {
    for (const [first, second, left, expected] of cases) {
      const what: string = `${first} then ${second}, failing cleanup: ${withFailingCleanup}`
      const players: Player[] = [await account(), await account()]
      const isShared: boolean = first[1] !== "both"
      await write("ongoingGames", null)
      if (isShared) await putGameOf("170001", { 1: players[0].uid, 3: players[1].uid })
      else {
        await putGameOf("170002", { 1: players[0].uid })
        await putGameOf("170003", { 1: players[1].uid })
      }
      const games: any = await read("ongoingGames")

      const finish: () => Promise<any> = await pausedBeforeLocks(t, () => send(players, second))
      isCleanupFailing = withFailingCleanup
      assert.deepEqual(await send(players, first), {}, what)
      isCleanupFailing = false
      assert.deepEqual(await finish(), expected, what)

      assert.equal(await exists(players[left]), true, `${what}: one is left`)
      assert.equal(await exists(players[1 - left]), false, `${what}: only one`)
      if (isShared) {
        assert.ok(same(await read("ongoingGames"), games), `${what}: the games are as they were`)
        assert.deepEqual(await codesOf(players[left]), ["170001"], what)
      } else {
        assert.deepEqual(await codesOf(players[left]), ["170003", "170002"], what)
        assert.ok(!JSON.stringify(await read("ongoingGames")).includes(players[1 - left].uid))
      }
    }
  }
})

test("requests sent at the same time leave exactly one account, with all the games", async (t: TestContext) => {
  silence(t)
  const pairs: [Choice, Choice][] = [
    [
      [0, "both"],
      [1, "both"],
    ],
    [
      [0, "both"],
      [0, "both"],
    ],
    [
      [0, "this"],
      [0, "other"],
    ],
    [
      [0, "this"],
      [1, "this"],
    ],
    [
      [0, "other"],
      [1, "other"],
    ],
    [
      [0, "other"],
      [1, "this"],
    ],
  ]
  // In one process, then in the functions emulator, which runs each request in its own
  for (const base of [url, url, API_URL, API_URL, API_URL]) {
    for (const pair of pairs) {
      const players: Player[] = [await account(), await account()]
      const isShared: boolean = pair[0][1] !== "both"
      if (isShared) await putGameOf("170010", { 1: players[0].uid, 3: players[1].uid })
      else {
        await putGameOf("170011", { 1: players[0].uid })
        await putGameOf("170012", { 1: players[1].uid })
      }
      const answers: any[] = await Promise.all(
        pair.map((choice: Choice) => send(players, choice, base)),
      )
      assert.ok((await Promise.all(players.map(exists))).some(Boolean), `${pair}: not both deleted`)
      // Each may have found the other one busy, and is then sent again
      for (const [i, choice] of pair.entries()) {
        if (answers[i][1] === "GAME_BUSY") await send(players, choice, base)
      }

      const isLeft: boolean[] = await Promise.all(players.map(exists))
      assert.equal(isLeft.filter(Boolean).length, 1, `${pair}: one is left`)
      assert.deepEqual(
        await codesOf(players[isLeft.indexOf(true)]),
        isShared ? ["170010"] : ["170012", "170011"],
        `${pair}: with the games`,
      )
      assert.equal(await read("gameLocks"), null)
    }
  }
})

test("a deletion that is late never leaves the player without an account", async (t: TestContext) => {
  silence(t)
  const forward: (ms: number) => void = clock(t)
  const { deleteUsers, getUser } = auth
  const cases: [Choice, Choice][] = [
    [
      [0, "this"],
      [0, "other"],
    ],
    [
      [0, "other"],
      [0, "this"],
    ],
    [
      [0, "both"],
      [1, "both"],
    ],
  ]
  for (const isDoneMeanwhile of [false, true]) {
    for (const [first, second] of cases) {
      const what: string = `${first} then ${second}, done meanwhile: ${isDoneMeanwhile}`
      const players: Player[] = [await account(), await account()]
      const isShared: boolean = first[1] !== "both"
      await write("ongoingGames", null)
      await putGameOf(
        "170020",
        isShared ? { 1: players[0].uid, 3: players[1].uid } : { 1: players[1].uid },
      )

      let reached: () => void = () => undefined
      let resume: () => void = () => undefined
      const isReached: Promise<void> = new Promise((resolve: () => void) => (reached = resolve))
      const isResumed: Promise<void> = new Promise((resolve: () => void) => (resume = resolve))
      auth.deleteUsers = async (uids: string[]) => {
        auth.deleteUsers = deleteUsers
        reached()
        await isResumed
        return deleteUsers(uids)
      }
      const answer: Promise<any> = send(players, first)
      await isReached
      forward(10_500) // The locks expire

      let proven: number = 0
      auth.getUser = async (uid: string) => {
        const found: UserRecord = await getUser(uid)
        // Both accounts were there, and one goes right after that
        if (isDoneMeanwhile && ++proven === 2) {
          resume()
          await answer
        }
        return found
      }
      assert.deepEqual(await send(players, second), [409, "GAME_BUSY"], what)
      auth.getUser = getUser
      resume()
      assert.deepEqual(await answer, {}, what)

      const left: number = first[1] === "other" ? 1 : 0
      assert.equal(await exists(players[left]), true, `${what}: one is left`)
      assert.equal(await exists(players[1 - left]), false, `${what}: only one`)
      assert.deepEqual(await codesOf(players[left]), ["170020"], `${what}: with the games`)
      assert.equal(await read("accountDeletions"), null, `${what}: the mark is gone`)
    }
  }
})

test("after a deletion that failed, the opposite choice has to wait", async (t: TestContext) => {
  silence(t)
  const [sam, other]: Player[] = await phoneAndEmail()
  await putGameOf("170030", { 1: sam.uid, 3: other.uid })
  failDeletion("before")
  assert.deepEqual(await merge(sam, other, "this"), [500, "INTERNAL"])
  await refused(() => merge(sam, other, "other"), [409, "GAME_BUSY"], "other", [sam, other])

  await write(`accountDeletions/${other.uid}`, Date.now() - DELETION_MAX_MS - 1000)
  assert.deepEqual(await merge(sam, other, "other"), {})
  assert.equal(await exists(sam), false)
  assert.equal(await exists(other), true)
})

/// The email

/** Adds an email to an account like the app does. The player's token is a new one afterwards. */
async function link(player: Player, email: string): Promise<void> {
  player.token = (
    await identity("signUp", { idToken: player.token, email, password: "password" })
  ).idToken
  assert.equal((await realAuth.getUser(player.uid)).emailVerified, false)
}

test("the email of a merged account stays verified, once", async () => {
  for (const keep of ["both", "this"] as Keep[]) {
    const [sam, other]: Player[] = await phoneAndEmail()
    if (keep === "this") await putGameOf("180001", { 1: sam.uid, 3: other.uid })
    assert.deepEqual(await merge(sam, other, keep), {})
    assert.deepEqual(await post("finishMerge", sam.token), { emailVerified: false }, "no email yet")
    await link(sam, other.email)
    assert.deepEqual(await post("finishMerge", sam.token), { emailVerified: true }, keep)
    assert.equal(await read(`accountMerges/${sam.uid}`), null)
    const { uid, phoneNumber, emailVerified } = await realAuth.getUser(sam.uid)
    assert.ok(uid === sam.uid && phoneNumber === sam.phone && emailVerified)
    await realAuth.verifyIdToken(sam.token, true) // still signed in
    assert.deepEqual(await post("finishMerge", sam.token), { emailVerified: true }, "again")

    // One try for each merge
    await realAuth.updateUser(sam.uid, { emailVerified: false })
    const token: string = await signInByEmail(other.email)
    assert.deepEqual(await post("finishMerge", token), { emailVerified: false })
  }
})

test("the account gets the verified email and the password, and the app signs in with them", async () => {
  for (const keep of ["both", "this"] as Keep[]) {
    const [sam, other]: Player[] = await phoneAndEmail()
    if (keep === "this") await putGameOf("180002", { 1: sam.uid, 3: other.uid })
    assert.deepEqual(await merge(sam, other, keep), {})
    const email: string = other.email.toUpperCase()
    const added: object = { email, password: "password" }
    assert.deepEqual(await post("finishMerge", sam.token, added), { emailVerified: true }, keep)
    assert.equal(await read(`accountMerges/${sam.uid}`), null)
    const user: UserRecord = await realAuth.getUser(sam.uid)
    assert.ok(user.phoneNumber === sam.phone && user.emailVerified && user.displayName === "sam")
    assert.ok(user.email === other.email.toLowerCase())

    const token: string = await signInByEmail(other.email)
    assert.ok((await realAuth.verifyIdToken(token, true)).uid === sam.uid, "the same account")
    // Sent again, it changes nothing: neither the email nor the password
    const again: object = { email: "someone@example.com", password: "another" }
    assert.deepEqual(await post("finishMerge", token, again), { emailVerified: true }, "again")
    await signInByEmail(other.email)
  }
})

test("an account doesn't get an email that no recent merge proves, or that isn't free", async () => {
  for (const what of ["no merge", "another email", "too old", "wasn't verified", "taken"]) {
    const [sam]: Player[] = await phoneAndEmail()
    const other: Player = await account({ emailVerified: what !== "wasn't verified" })
    let { email } = other
    if (what === "no merge") email = `free${++accountCount}@example.com`
    else assert.deepEqual(await merge(sam, other, "both"), {})
    if (what === "another email") email = `free${++accountCount}@example.com`
    if (what === "too old") {
      await write(`accountMerges/${sam.uid}/createdAt`, Date.now() - MERGE_RECORD_MS - 1000)
    }
    if (what === "taken") await realAuth.createUser({ email })
    const record: any = await read(`accountMerges/${sam.uid}`)
    const answer: any = await post("finishMerge", sam.token, { email, password: "password" })
    assert.deepEqual(answer, { emailVerified: false }, what)
    const user: UserRecord = await realAuth.getUser(sam.uid)
    assert.ok(user.email === undefined && !user.emailVerified, what)
    assert.ok(same(await read(`accountMerges/${sam.uid}`), record), `${what}: nothing changes`)
  }
})

test("adding the email needs a recent sign-in and a real password", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  assert.deepEqual(await merge(sam, other, "both"), {})
  const { email } = other
  for (const body of [{ email }, { email, password: 1 }, { email: {}, password: "password" }]) {
    await refused(() => post("finishMerge", sam.token, body), [400, "INVALID_REQUEST"], "body", [
      sam,
    ])
  }
  const short: object = { email, password: "short" }
  await refused(() => post("finishMerge", sam.token, short), [400, "INVALID_REQUEST"], "short", [
    sam,
  ])

  const { verifyIdToken } = auth
  auth.verifyIdToken = async (token: string, checkRevoked?: boolean) => {
    const decoded: any = await verifyIdToken(token, checkRevoked)
    return { ...decoded, auth_time: decoded.auth_time - RECENT_SIGN_IN_MS / 1000 - 1 }
  }
  const added: object = { email, password: "password" }
  const old: [number, string] = [403, "RECENT_SIGN_IN_REQUIRED"]
  await refused(() => post("finishMerge", sam.token, added), old, "an old sign-in", [sam])
  auth.verifyIdToken = verifyIdToken
  assert.deepEqual(await post("finishMerge", sam.token, added), { emailVerified: true })
})

test("an email is taken off an account, which keeps its phone number and its session", async () => {
  const stranger: Player = await account()
  assert.deepEqual(await post("removeEmail", stranger.token), { removed: true })
  const user: UserRecord = await realAuth.getUser(stranger.uid)
  assert.ok(
    user.email === undefined && !user.emailVerified,
    "no email, and no mark for the next one",
  )
  assert.ok(user.phoneNumber === stranger.phone && user.displayName !== undefined)
  assert.deepEqual(
    user.providerData.map(({ providerId }: UserInfo) => providerId),
    ["phone"],
  )
  await realAuth.verifyIdToken(stranger.token, true) // still signed in
  assert.deepEqual(await post("removeEmail", stranger.token), { removed: true }, "again")

  // Another account can have it, and this one can have another
  await realAuth.createUser({ email: stranger.email })
  const other: Player = await account({ phoneNumber: undefined })
  const sam: Player = { ...stranger, token: await signInByPhone(stranger.phone) }
  assert.deepEqual(await merge(sam, other, "both"), {})
  const added: object = { email: other.email, password: "password" }
  assert.deepEqual(await post("finishMerge", sam.token, added), { emailVerified: true })
  assert.ok((await realAuth.getUser(sam.uid)).email === other.email.toLowerCase())
})

test("the only way into an account isn't taken off it", async (t: TestContext) => {
  silence(t)
  const noPhone: Player = await account({ phoneNumber: undefined })
  await refused(() => post("removeEmail", noPhone.token), [403, "PHONE_REQUIRED"], "phone", [
    noPhone,
  ])
  for (const token of [undefined, "abc"]) {
    await refused(() => post("removeEmail", token), [401, "UNAUTHENTICATED"], "token")
  }

  const withGoogle: Player = await account()
  await realAuth.updateUser(withGoogle.uid, {
    providerToLink: { providerId: "google.com", uid: "google", email: withGoogle.email },
  })
  assert.deepEqual(await post("removeEmail", withGoogle.token), { removed: false })
  assert.ok((await realAuth.getUser(withGoogle.uid)).email === withGoogle.email.toLowerCase())
})

test("an email isn't marked as verified without a recent merge that proves it", async () => {
  const [stranger]: Player[] = await phoneAndEmail()
  await link(stranger, `stranger${++accountCount}@example.com`)
  assert.deepEqual(await post("finishMerge", stranger.token), { emailVerified: false }, "no merge")

  for (const what of ["another email", "too old", "wasn't verified"]) {
    const [sam]: Player[] = await phoneAndEmail()
    const other: Player = await account({ emailVerified: what !== "wasn't verified" })
    assert.deepEqual(await merge(sam, other, "both"), {})
    if (what === "too old") {
      await write(`accountMerges/${sam.uid}/createdAt`, Date.now() - MERGE_RECORD_MS - 1000)
    }
    await link(sam, what === "another email" ? `new${++accountCount}@example.com` : other.email)
    const record: any = await read(`accountMerges/${sam.uid}`)
    assert.deepEqual(await post("finishMerge", sam.token), { emailVerified: false }, what)
    assert.equal((await realAuth.getUser(sam.uid)).emailVerified, false, what)
    assert.ok(same(await read(`accountMerges/${sam.uid}`), record), `${what}: nothing changes`)
  }
})

test("an email that changes while it is marked as verified ends up unverified", async () => {
  const [sam, other]: Player[] = await phoneAndEmail()
  assert.deepEqual(await merge(sam, other, "both"), {})
  await link(sam, other.email)
  const { updateUser } = auth
  auth.updateUser = async (uid: string, changes: object) => {
    auth.updateUser = updateUser
    await realAuth.updateUser(uid, { email: `changed${++accountCount}@example.com` })
    const updated: UserRecord = await updateUser(uid, changes)
    assert.equal(updated.emailVerified, true, "the new email was marked for a moment")
    return updated
  }
  assert.deepEqual(await post("finishMerge", sam.token), { emailVerified: false })
  assert.equal((await realAuth.getUser(sam.uid)).emailVerified, false)
})
