/**
 * Logging in, and the name a player gets in a game. Firebase Auth is replaced by a stand-in, so
 * this runs without the emulators, with npm run test:engine.
 */
import * as assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"

import * as admin from "firebase-admin"

import { isAuthenticatedHandler } from "../../src/auth/authenticated"
import {
  cleanDisplayName,
  DISPLAY_NAME_MAX_LENGTH,
  displayNameHandler,
} from "../../src/auth/display-name"
import { gameDataHandler } from "../../src/handlers/game-data-handler"
import { routesConfig } from "../../src/routes-config"

interface FakeAuth {
  verifyIdToken?: (token: string) => Promise<object>
  getUser?: (uid: string) => Promise<object>
}

/** Replaces admin.auth(), which is a getter of the firebase-admin module. */
function stubAuth(auth: FakeAuth): void {
  Object.defineProperty(admin, "auth", { configurable: true, value: () => auth })
}

interface FakeResponse {
  locals: Record<string, unknown>
  statusCode: number | undefined
  body: any
  status: (code: number) => FakeResponse
  send: (body?: unknown) => FakeResponse
}

function response(locals: Record<string, unknown> = {}): FakeResponse {
  const res: FakeResponse = {
    locals,
    statusCode: undefined,
    body: undefined,
    status: (code: number) => {
      res.statusCode = code
      return res
    },
    send: (body?: unknown) => {
      res.body = body
      return res
    },
  }
  return res
}

/** Runs the login check on a request with these headers. Returns the response and whether it passed. */
async function authenticate(
  headers: Record<string, string>,
): Promise<{ res: FakeResponse; passed: boolean }> {
  const res: FakeResponse = response()
  let passed: boolean = false
  const req: object = {
    headers,
    header: (name: string) => headers[name.toLowerCase()],
  }
  await isAuthenticatedHandler(req as any, res as any, () => {
    passed = true
  })
  return { res, passed }
}

/** Loads the name of the player the login check left in `locals`. */
async function loadName(
  locals: Record<string, unknown>,
): Promise<{ res: FakeResponse; passed: boolean }> {
  const res: FakeResponse = response(locals)
  let passed: boolean = false
  await displayNameHandler({} as any, res as any, () => {
    passed = true
  })
  return { res, passed }
}

const ENV_KEYS: string[] = ["FUNCTIONS_EMULATOR", "DEV"]
let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  // Not in dev mode, like a deployed function
  savedEnv = Object.fromEntries(ENV_KEYS.map((key: string) => [key, process.env[key]]))
  ENV_KEYS.forEach((key: string) => delete process.env[key])
})

afterEach(() => {
  delete (admin as any).auth
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

test("a request is authenticated from its ID token alone, with no call to Firebase Auth", async () => {
  const lookups: string[] = []
  stubAuth({
    verifyIdToken: async (token: string) => {
      assert.equal(token, "valid-token")
      return { uid: "user-1", name: "name in the token", phone_number: "+33600000000" }
    },
    getUser: async (uid: string) => {
      lookups.push(uid)
      return { uid, displayName: "name in the account" }
    },
  })
  const { res, passed } = await authenticate({ authorization: "Bearer valid-token" })
  assert.ok(passed, "the request goes on")
  assert.equal(res.statusCode, undefined)
  assert.deepEqual(res.locals, { uid: "user-1" }, "only the player's id is kept")
  assert.deepEqual(lookups, [], "no account lookup")
})

test("a request without a valid ID token is rejected", async () => {
  const realWarn: typeof console.warn = console.warn
  console.warn = () => undefined // the rejected token is logged
  try {
    stubAuth({
      verifyIdToken: async () => {
        throw Object.assign(new Error("Decoding the token failed"), {
          code: "auth/argument-error",
        })
      },
    })
    const cases: Record<string, Record<string, string>> = {
      "no Authorization header": {},
      "not a Bearer token": { authorization: "Basic abc" },
      "two tokens": { authorization: "Bearer a Bearer b" },
      "a token Firebase refuses": { authorization: "Bearer forged" },
      // Only read in dev mode, which is off
      "a dev player id": { "x-dev-uid": "randId0" },
    }
    for (const [what, headers] of Object.entries(cases)) {
      const { res, passed } = await authenticate(headers)
      assert.ok(!passed, what)
      assert.equal(res.statusCode, 401, what)
      assert.equal(res.body.error.code, "UNAUTHENTICATED", what)
      assert.deepEqual(res.locals, {}, what)
    }
  } finally {
    console.warn = realWarn
  }
})

test("in dev mode, X-Dev-Uid is the player's id and name, and no header is a simulated request", async () => {
  process.env.FUNCTIONS_EMULATOR = "true"
  process.env.DEV = "true"
  stubAuth({}) // any call to Firebase Auth would throw

  const asPlayer: { res: FakeResponse; passed: boolean } = await authenticate({
    "x-dev-uid": "randId3",
  })
  assert.ok(asPlayer.passed)
  assert.deepEqual(asPlayer.res.locals, { uid: "randId3", name: "randId3" })
  const named: { res: FakeResponse; passed: boolean } = await loadName(asPlayer.res.locals)
  assert.ok(named.passed)
  assert.deepEqual(named.res.locals, {
    uid: "randId3",
    name: "randId3",
    hasVerifiedEmail: true,
  })

  const simulated: { res: FakeResponse; passed: boolean } = await authenticate({})
  assert.ok(simulated.passed)
  assert.deepEqual(simulated.res.locals, {})
  assert.ok((await loadName({})).passed)
})

test("the name comes from the player's account, cleaned", async () => {
  const lookups: string[] = []
  stubAuth({
    getUser: async (uid: string) => {
      lookups.push(uid)
      return { uid, displayName: "  new\u0000 name\n", providerData: [] }
    },
  })
  // What the login check leaves: a name in the token is not even kept
  const { res, passed } = await loadName({ uid: "user-1" })
  assert.ok(passed)
  assert.deepEqual(res.locals, { uid: "user-1", name: "new name", hasVerifiedEmail: false })
  assert.deepEqual(lookups, ["user-1"])
})

test("whether the player has a verified email comes from their account too", async () => {
  const cases: [object, boolean][] = [
    [{ emailVerified: false }, false],
    [{ email: "sam@example.com", emailVerified: false }, false],
    [{ email: "sam@example.com", emailVerified: true }, true],
  ]
  for (const [email, expected] of cases) {
    stubAuth({
      getUser: async (uid: string) => ({ uid, displayName: "sam", ...email, providerData: [] }),
    })
    const { res } = await loadName({ uid: "user-1" })
    assert.equal(res.locals.hasVerifiedEmail, expected, JSON.stringify(email))
  }
})

test("a player without a usable name goes on without one, for the route to refuse", async () => {
  for (const displayName of [undefined, null, "", "   ", "\u200b\u200b", "\n\t", 42]) {
    stubAuth({ getUser: async (uid: string) => ({ uid, displayName, providerData: [] }) })
    const { res, passed } = await loadName({ uid: "user-1" })
    const what: string = JSON.stringify(displayName) ?? "undefined"
    assert.ok(passed, what)
    assert.equal(res.locals.name, undefined, what)
    assert.equal(res.statusCode, undefined, what)
  }
})

test("the name of a Google account is never used, only a nickname the player chose", async () => {
  const phone: object = { providerId: "phone", uid: "+33600000000" }
  const password: object = { providerId: "password", uid: "sam@example.com" }
  const google: object = { providerId: "google.com", uid: "1234", displayName: "Sam Example" }
  const namelessGoogle: object = { providerId: "google.com", uid: "1234" }
  const cases: {
    what: string
    displayName?: string
    providerData: object[]
    expected: string | undefined
  }[] = [
    {
      what: "a new Google account",
      displayName: "Sam Example",
      providerData: [google],
      expected: undefined,
    },
    {
      what: "Google's name on an account with other sign-in methods",
      displayName: "Sam Example",
      providerData: [phone, password, google],
      expected: undefined,
    },
    {
      what: "Google and no name",
      providerData: [phone, google],
      expected: undefined,
    },
    {
      what: "Google and a nickname",
      displayName: "sam",
      providerData: [phone, google],
      expected: "sam",
    },
    {
      what: "a nickname and a Google account without a name",
      displayName: "sam",
      providerData: [phone, namelessGoogle],
      expected: "sam",
    },
    {
      what: "a phone account",
      displayName: "sam",
      providerData: [phone],
      expected: "sam",
    },
    {
      // Only Google's own entry counts
      what: "a name repeated by another sign-in method",
      displayName: "sam",
      providerData: [{ ...password, displayName: "sam" }],
      expected: "sam",
    },
  ]
  for (const { what, displayName, providerData, expected } of cases) {
    stubAuth({ getUser: async (uid: string) => ({ uid, displayName, providerData }) })
    const { res, passed } = await loadName({ uid: "user-1" })
    assert.ok(passed, what)
    assert.equal(res.locals.name, expected, what)
    assert.equal(res.statusCode, undefined, what)
  }
})

test("a player whose account was deleted is UNAUTHENTICATED, and Firebase Auth failing is an INTERNAL error", async () => {
  stubAuth({
    getUser: async () => {
      throw Object.assign(new Error("No such user"), { code: "auth/user-not-found" })
    },
  })
  const deleted: { res: FakeResponse; passed: boolean } = await loadName({ uid: "user-1" })
  assert.ok(!deleted.passed)
  assert.equal(deleted.res.statusCode, 401)
  assert.equal(deleted.res.body.error.code, "UNAUTHENTICATED")

  const realError: typeof console.error = console.error
  console.error = () => undefined // the failure is logged
  try {
    stubAuth({
      getUser: async () => {
        throw Object.assign(new Error("Firebase Auth is down"), { code: "auth/internal-error" })
      },
    })
    const down: { res: FakeResponse; passed: boolean } = await loadName({ uid: "user-1" })
    assert.ok(!down.passed)
    assert.equal(down.res.statusCode, 500)
    assert.equal(down.res.body.error.code, "INTERNAL")
  } finally {
    console.error = realError
  }
})

test("only newGame, joinGame and playAgain load the name, after the login check and before the game is locked", () => {
  const routes: Record<string, unknown[]> = {}
  const app: object = {
    post: (path: string, handlers: unknown[]) => {
      routes[path] = handlers
    },
  }
  routesConfig(app as any)

  const withName: string[] = Object.keys(routes).filter((path: string) =>
    routes[path].includes(displayNameHandler),
  )
  assert.deepEqual(withName.sort(), ["/joinGame", "/newGame", "/playAgain"])
  // The routes of account-merge.ts check the login themselves (see account-merge.test.ts)
  const mergeRoutes: string[] = ["/previewMerge", "/mergeAccounts", "/finishMerge", "/removeEmail"]
  for (const [path, handlers] of Object.entries(routes)) {
    const isMergeRoute: boolean = mergeRoutes.includes(path)
    assert.equal(handlers.includes(isAuthenticatedHandler), !isMergeRoute, `${path}: the login`)
  }
  for (const path of withName) {
    const login: number = routes[path].indexOf(isAuthenticatedHandler)
    assert.equal(routes[path].indexOf(displayNameHandler), login + 1, path)
  }
  const join: unknown[] = routes["/joinGame"]
  assert.ok(join.indexOf(displayNameHandler) < join.indexOf(gameDataHandler), "before the lock")
  // Every other route on a game starts with the same handlers as /joinGame, minus the name.
  // Compared by name: gameAccessHandler makes a new handler for each route.
  const names: (handlers: any[]) => string[] = (handlers: any[]) =>
    handlers.map((handler: any) => handler.name)
  assert.deepEqual(
    names(join.filter((handler: unknown) => handler !== displayNameHandler).slice(0, -1)),
    names(routes["/advance"].slice(0, join.length - 2)),
  )
})

test("names are trimmed, lose their control characters and are cut when too long", () => {
  // What the app's nickname forms produce stays as it is
  assert.equal(cleanDisplayName("toufic"), "toufic")
  assert.equal(cleanDisplayName("a"), "a")
  assert.equal(cleanDisplayName("abcdefghij"), "abcdefghij")
  // Names the forms can't produce, but another sign-in method or an older app could
  assert.equal(cleanDisplayName("Jean-Baptiste Emmanuel Zorg"), "Jean-Baptiste Emmanuel Zorg")
  assert.equal(cleanDisplayName("Zoë 🎩"), "Zoë 🎩")
  assert.equal(cleanDisplayName("👨‍👩‍👧"), "👨‍👩‍👧", "an emoji made of joined characters")

  assert.equal(cleanDisplayName("  spaced out \t"), "spaced out")
  assert.equal(cleanDisplayName("line\r\nbreak\u0007\u009f"), "linebreak")
  assert.equal(cleanDisplayName("alice\u200b"), "alice", "a zero-width space")
  assert.equal(cleanDisplayName("\u202eevil\u2066"), "evil", "text direction marks")

  const long: string = "x".repeat(DISPLAY_NAME_MAX_LENGTH + 50)
  assert.equal(cleanDisplayName(long), "x".repeat(DISPLAY_NAME_MAX_LENGTH), "cut, not refused")
  const emojis: string | undefined = cleanDisplayName("🎩".repeat(DISPLAY_NAME_MAX_LENGTH + 1))
  assert.equal(emojis, "🎩".repeat(DISPLAY_NAME_MAX_LENGTH), "never cut in the middle of an emoji")
  assert.equal(
    cleanDisplayName("y".repeat(DISPLAY_NAME_MAX_LENGTH - 1) + "  z"),
    "y".repeat(DISPLAY_NAME_MAX_LENGTH - 1),
    "no space left at the cut",
  )
})
