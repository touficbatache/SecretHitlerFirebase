/**
 * Merging two accounts, for what the emulators can't show: old sign-ins, and tokens whose session
 * was ended (the auth emulator always refuses them, even when the code forgets to ask). Firebase
 * Auth and the database are replaced by stand-ins, so this runs with npm run test:engine. The
 * merge itself is in test/account-merge.test.ts.
 */
import * as assert from "node:assert/strict"
import { afterEach, beforeEach, test, TestContext } from "node:test"

import * as admin from "firebase-admin"

import {
  finishMerge,
  mergeAccounts,
  previewMerge,
  removeEmail,
  RECENT_SIGN_IN_MS,
  renamedPaths,
} from "../../src/account-merge"
import { lockDatabase } from "../../src/handlers/game-lock"

const FROM: string = "from-id"
const TO: string = "to-id"
const renamed: (value: unknown) => Record<string, unknown> = (value: unknown) =>
  renamedPaths("games/1", value, FROM, TO)

test("only the paths that hold the id are written, whether it's a value or a key", () => {
  const game: object = {
    ownerId: FROM,
    createdAt: 1000,
    players: { "-Na": { id: "ann", name: FROM + "!" }, "-Nb": { id: FROM, name: "ben" } },
    connected: { ann: true, [FROM]: false },
    sessions: [
      { presidentId: "ann", votes: { [FROM]: true, ann: false } },
      { presidentId: FROM, chancellorId: "ann" },
    ],
    someday: { deep: { [FROM]: { by: FROM, for: ["ann", FROM] } } },
  }
  assert.deepEqual(renamed(game), {
    "games/1/ownerId": TO,
    "games/1/players/-Nb/id": TO,
    [`games/1/connected/${FROM}`]: null,
    [`games/1/connected/${TO}`]: false,
    [`games/1/sessions/0/votes/${FROM}`]: null,
    [`games/1/sessions/0/votes/${TO}`]: true,
    "games/1/sessions/1/presidentId": TO,
    [`games/1/someday/deep/${FROM}`]: null,
    [`games/1/someday/deep/${TO}`]: { by: TO, for: { 0: "ann", 1: TO } },
  })
})

test("priorities are kept", () => {
  assert.deepEqual(
    renamed({
      ".priority": 1,
      a: { ".value": FROM, ".priority": 2 },
      b: { ".priority": 3, id: FROM },
      [FROM]: { ".value": true, ".priority": 4 },
    }),
    {
      "games/1/a": { ".value": TO, ".priority": 2 },
      "games/1/b/id": TO,
      [`games/1/${FROM}`]: null,
      [`games/1/${TO}`]: { ".value": true, ".priority": 4 },
    },
  )
})

test("something old under the new id is replaced, and never written twice", () => {
  const both: object = { [TO]: { seenBy: FROM }, [FROM]: { seenBy: "ann" } }
  assert.deepEqual(renamed({ connected: both }), {
    [`games/1/connected/${FROM}`]: null,
    [`games/1/connected/${TO}`]: { seenBy: "ann" },
  })
  assert.deepEqual(renamed({ [FROM]: both })[`games/1/${TO}`], { [TO]: { seenBy: "ann" } })
})

test("nothing is written when the id isn't there", () => {
  for (const value of [null, true, 3, "ann", {}, { a: { b: [null, "ann"] } }]) {
    assert.deepEqual(renamed(value), {})
  }
  assert.deepEqual(renamed(FROM), { "games/1": TO })
})

/// The proof of both accounts

interface Account {
  uid: string
  phoneNumber?: string
  provider: string
  /** How long ago the player signed in. */
  signedInMsAgo: number
  /** Whether the session was ended since. */
  isRevoked: boolean
}

const ENV_KEYS: string[] = ["FUNCTIONS_EMULATOR", "DEV"]
let savedEnv: Record<string, string | undefined> = {}
const realTransaction: typeof lockDatabase.transaction = lockDatabase.transaction
let accounts: Record<string, Account>
let deleted: string[]

beforeEach((t: any) => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key: string) => [key, process.env[key]]))
  ENV_KEYS.forEach((key: string) => delete process.env[key])
  ;(t as TestContext).mock.method(console, "warn", () => undefined) // refused tokens are logged

  deleted = []
  const account: Omit<Account, "uid"> = {
    provider: "password",
    signedInMsAgo: 1000,
    isRevoked: false,
  }
  accounts = {
    "this-token": { ...account, uid: "this", phoneNumber: "+33600000000", provider: "phone" },
    "other-token": { ...account, uid: "other" },
  }

  // Like the real one: a session that was ended is only noticed when asked to check it
  const auth: object = {
    verifyIdToken: async (token: string, checkRevoked: boolean = false) => {
      const found: Account | undefined = accounts[token]
      if (found === undefined) throw Object.assign(new Error(), { code: "auth/argument-error" })
      if (checkRevoked && found.isRevoked) {
        throw Object.assign(new Error(), { code: "auth/id-token-revoked" })
      }
      return {
        uid: found.uid,
        auth_time: Math.floor((Date.now() - found.signedInMsAgo) / 1000),
        firebase: { sign_in_provider: found.provider },
      }
    },
    getUser: async (uid: string) => ({
      ...Object.values(accounts).find((account: Account) => account.uid === uid),
      emailVerified: false,
    }),
    deleteUsers: async (uids: string[]) => {
      deleted.push(...uids)
      return { failureCount: 0, errors: [] }
    },
  }
  // An empty database, whose index of games is complete
  const reference: (path?: string) => object = (path?: string) => ({
    child: reference,
    get: async () => ({
      exists: () => path === "migrations/userGames",
      val: () => null,
      hasChild: () => false,
    }),
    set: async () => undefined,
    update: async () => undefined,
  })
  Object.defineProperty(admin, "auth", { configurable: true, value: () => auth })
  Object.defineProperty(admin, "database", {
    configurable: true,
    value: () => ({ ref: reference }),
  })
  lockDatabase.transaction = async (_: unknown, update: (current: any) => any) => {
    const value: unknown = update(null)
    return { committed: true, snapshot: { val: () => value } as admin.database.DataSnapshot }
  }
})

afterEach(() => {
  delete (admin as any).auth
  delete (admin as any).database
  lockDatabase.transaction = realTransaction
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

type Route = typeof previewMerge

/** Calls a route with the two tokens. Returns its status, and its error code if it has one. */
async function call(route: Route): Promise<[number | undefined, string | undefined]> {
  let status: number | undefined
  let error: string | undefined
  const res: any = {
    status: (code: number) => {
      status = code
      return res
    },
    send: (body: any) => {
      error = body?.error?.code
      return res
    },
  }
  const req: object = {
    headers: { authorization: "Bearer this-token" },
    body: { otherToken: "other-token", keep: "both" },
  }
  await route(req as any, res)
  return [status, error]
}

test("both accounts are accepted when they are proven", async () => {
  assert.deepEqual(await call(previewMerge), [200, undefined])
  assert.deepEqual(await call(finishMerge), [200, undefined])
  assert.deepEqual(deleted, [])
  assert.deepEqual(await call(mergeAccounts), [200, undefined])
  assert.deepEqual(deleted, ["other"])
})

test("both sign-ins must be recent", async () => {
  for (const route of [previewMerge, mergeAccounts]) {
    accounts["this-token"].signedInMsAgo = RECENT_SIGN_IN_MS + 2000
    assert.deepEqual(await call(route), [403, "RECENT_SIGN_IN_REQUIRED"])
    accounts["this-token"].signedInMsAgo = RECENT_SIGN_IN_MS - 2000

    accounts["other-token"].signedInMsAgo = RECENT_SIGN_IN_MS + 2000
    assert.deepEqual(await call(route), [403, "OTHER_ACCOUNT_UNPROVEN"])
    assert.deepEqual(deleted, [])
    accounts["other-token"].signedInMsAgo = RECENT_SIGN_IN_MS - 2000
    assert.deepEqual(await call(route), [200, undefined])
  }
  // It deletes nothing, so an older sign-in is enough
  accounts["this-token"].signedInMsAgo = RECENT_SIGN_IN_MS * 100
  assert.deepEqual(await call(finishMerge), [200, undefined])
})

test("a session that was ended proves nothing, for either account", async () => {
  accounts["this-token"].isRevoked = true
  for (const route of [previewMerge, mergeAccounts, finishMerge, removeEmail]) {
    assert.deepEqual(await call(route), [401, "UNAUTHENTICATED"], route.name)
  }
  accounts["this-token"].isRevoked = false
  accounts["other-token"].isRevoked = true
  for (const route of [previewMerge, mergeAccounts]) {
    assert.deepEqual(await call(route), [403, "OTHER_ACCOUNT_UNPROVEN"], route.name)
  }
  assert.deepEqual(deleted, [])
})

test("the other account must be signed in to by email or with Google", async () => {
  for (const provider of ["phone", "custom", "anonymous"]) {
    accounts["other-token"].provider = provider
    for (const route of [previewMerge, mergeAccounts]) {
      assert.deepEqual(await call(route), [403, "OTHER_ACCOUNT_UNPROVEN"], provider)
    }
  }
  accounts["other-token"].provider = "google.com"
  assert.deepEqual(await call(previewMerge), [200, undefined])
})
