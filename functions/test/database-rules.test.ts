/** database.rules.json, checked against the database emulator with signed-in test users. */
import * as assert from "node:assert/strict"
import { before, test } from "node:test"

import { RULES_NAMESPACE } from "./helpers"

const DATABASE_URL: string = "http://127.0.0.1:9000"

const base64url: (value: object) => string = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url")

/** An unsigned ID token, which the emulator accepts. */
function idToken(uid: string): string {
  const header: string = base64url({ alg: "none", typ: "JWT" })
  const payload: string = base64url({
    sub: uid,
    user_id: uid,
    iat: 0,
    exp: 9999999999,
    aud: "demo-shtest",
    iss: "https://securetoken.google.com/demo-shtest",
  })
  return `${header}.${payload}.`
}

/** Sends a request as `uid`: "admin" bypasses the rules, null is signed out. */
async function request(
  method: string,
  path: string,
  uid: string | null,
  body?: unknown,
): Promise<number> {
  const headers: Record<string, string> = uid === "admin" ? { Authorization: "Bearer owner" } : {}
  const auth: string = uid !== null && uid !== "admin" ? `&auth=${idToken(uid)}` : ""
  const res: Response = await fetch(`${DATABASE_URL}/${path}.json?${RULES_NAMESPACE}${auth}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return res.status
}

/** What the database holds at `path`, priorities included, read as an admin. */
async function stored(path: string): Promise<unknown> {
  const res: Response = await fetch(
    `${DATABASE_URL}/${path}.json?${RULES_NAMESPACE}&format=export`,
    { headers: { Authorization: "Bearer owner" } },
  )
  return res.json()
}

/**
 * A priority is a second, hidden value the database can keep next to any value or object: a
 * number, or a string of any length. A value with a priority still counts as a boolean.
 */
const PRIORITY: string = "p".repeat(100_000)

const GAME: string = "ongoingGames/111111"

before(async () => {
  assert.equal(
    await request("PUT", GAME, "admin", {
      ownerId: "alice",
      players: [
        { id: "alice", role: "hitler" },
        { id: "bob", role: "liberal" },
      ],
      connected: { alice: true, bob: false },
    }),
    200,
  )
})

test("nobody can read the full game, not even its players: it holds every secret", async () => {
  for (const uid of ["alice", "bob", "mallory", null]) {
    assert.equal(await request("GET", GAME, uid), 401, `${uid}: the game`)
    assert.equal(await request("GET", `${GAME}/players`, uid), 401, `${uid}: the roles`)
    assert.equal(await request("GET", `${GAME}/ownerId`, uid), 401, `${uid}: any other part`)
    assert.equal(await request("GET", "ongoingGames", uid), 401, `${uid}: the list of games`)
  }
})

test("players can only set their own presence, to true or false", async () => {
  assert.equal(await request("PUT", `${GAME}/connected/bob`, "bob", true), 200)
  assert.equal(await request("PUT", `${GAME}/connected/bob`, "bob", false), 200)
  assert.equal(await request("PUT", `${GAME}/connected/alice`, "bob", false), 401, "someone else's")
  assert.equal(
    await request("PUT", `${GAME}/connected/mallory`, "mallory", true),
    401,
    "joining by adding oneself",
  )
  assert.equal(
    await request("PUT", `${GAME}/connected/bob`, "bob", { junk: "x".repeat(1000) }),
    401,
    "not a boolean",
  )
  assert.equal(await request("DELETE", `${GAME}/connected/bob`, "bob"), 401, "deleting it")
  assert.equal(
    await request("GET", `${GAME}/connected`, "bob"),
    200,
    "bob still sees who is online",
  )
})

test("presence can't carry a priority", async () => {
  const presence: string = `${GAME}/connected/bob`
  assert.equal(await request("PUT", presence, "bob", true), 200)

  assert.equal(
    await request("PUT", presence, "bob", { ".value": false, ".priority": PRIORITY }),
    401,
    "written with the value",
  )
  assert.equal(await request("PUT", presence, "bob", { ".value": false, ".priority": 1 }), 401)
  assert.equal(await request("PUT", `${presence}/.priority`, "bob", PRIORITY), 401, "added after")
  assert.equal(await request("PUT", `${GAME}/connected/.priority`, "bob", PRIORITY), 401)
  assert.deepEqual(await stored(`${GAME}/connected`), { alice: true, bob: true })
})

test("players can't write the game itself", async () => {
  assert.equal(await request("PUT", `${GAME}/players/0/role`, "alice", "liberal"), 401)
  assert.equal(await request("PUT", `${GAME}/ownerId`, "bob", "bob"), 401)
})

test("the game's players can read who is online, and nobody else can", async () => {
  assert.equal(await request("GET", `${GAME}/connected`, "alice"), 200)
  assert.equal(await request("GET", `${GAME}/connected`, "bob"), 200, "a player marked offline")
  assert.equal(await request("GET", `${GAME}/connected`, "mallory"), 401)
  assert.equal(await request("GET", `${GAME}/connected`, null), 401)
})

test("a player can only read their own view of a game, and can't write it", async () => {
  const views: string = "playerViews/111111"
  assert.equal(await request("PUT", views, "admin", { alice: { rev: 1 }, bob: { rev: 1 } }), 200)
  assert.equal(await request("GET", `${views}/alice`, "alice"), 200)
  assert.equal(await request("GET", `${views}/bob`, "alice"), 401, "someone else's")
  assert.equal(await request("GET", `${views}/bob/rev`, "alice"), 401, "a part of it")
  assert.equal(await request("GET", `${views}/alice`, null), 401, "signed out")
  assert.equal(await request("GET", views, "alice"), 401, "everyone's")
  assert.equal(await request("GET", "playerViews", "alice"), 401, "every game's")
  assert.equal(await request("PUT", `${views}/alice`, "alice", { rev: 2 }), 401)
  assert.equal(await request("PUT", `${views}/alice/hand`, "alice", "liberal"), 401)
  assert.equal(await request("DELETE", `${views}/alice`, "alice"), 401)
})

test("anyone signed in can watch a public game, and nobody can list or write them", async () => {
  const view: string = "spectatorViews/111111"
  assert.equal(await request("PUT", view, "admin", { rev: 1, players: [{ id: "alice" }] }), 200)
  assert.equal(await request("GET", view, "alice"), 200)
  assert.equal(await request("GET", view, "mallory"), 200, "someone who isn't in the game")
  assert.equal(await request("GET", "spectatorViews/222222", "mallory"), 200, "none: just empty")
  assert.equal(await request("GET", view, null), 401, "signed out")
  assert.equal(await request("GET", "spectatorViews", "alice"), 401, "every game's")
  for (const uid of ["alice", "mallory", null]) {
    assert.equal(await request("PUT", view, uid, { rev: 2 }), 401)
    assert.equal(await request("PUT", `${view}/players/0/role`, uid, "liberal"), 401)
    assert.equal(await request("PUT", "spectatorViews/222222", uid, { rev: 1 }), 401)
    assert.equal(await request("DELETE", view, uid), 401)
  }
})

test("a spectator adds only themselves to those who watch, while there is something to watch", async () => {
  assert.equal(await request("PUT", "spectatorViews/444444", "admin", { rev: 1 }), 200)
  const watcher: string = "watchers/444444/mallory"
  assert.equal(await request("PUT", watcher, "alice", true), 401, "someone else")
  assert.equal(await request("PUT", watcher, null, true), 401, "signed out")
  for (const value of [false, "x".repeat(1000), { a: 1 }, { ".value": true, ".priority": 1 }]) {
    assert.equal(await request("PUT", watcher, "mallory", value), 401, JSON.stringify(value))
  }
  assert.equal(await request("PUT", "watchers/444444", "mallory", { mallory: true }), 401)
  assert.equal(await request("PUT", watcher, "mallory", true), 200)
  assert.equal(await stored(watcher), true)
  for (const uid of ["alice", "mallory", null]) {
    assert.equal(await request("GET", "watchers/444444", uid), 401, `${uid}: who watches`)
    assert.equal(await request("GET", "watchers", uid), 401)
  }
  // Private again, or a code without a game
  assert.equal(await request("DELETE", "spectatorViews/444444", "admin"), 200)
  assert.equal(await request("PUT", "watchers/444444/alice", "alice", true), 401)
})

const NOW: object = { ".sv": "timestamp" }

test("a player sends their own reactions, one of the eight, with the server's time", async () => {
  const views: object = { alice: { canReact: "all" }, bob: { rev: 1 } }
  assert.equal(await request("PUT", "playerViews/555555", "admin", views), 200)
  const own: string = "reactions/555555/alice"
  const liar: object = { name: "liar", at: NOW }

  const refused: [string, unknown][] = [
    ["not one of them", { name: "hello", at: NOW }],
    ["more than a name", { name: "liar bravo", at: NOW }],
    ["no name", { at: NOW }],
    ["no time", { name: "liar" }],
    ["an old time", { name: "liar", at: 1 }],
    ["a time to come, to never wait", { name: "liar", at: Date.now() + 1e9 }],
    ["something else with it", { name: "liar", at: NOW, text: "x".repeat(1000) }],
    ["a priority", { name: "liar", at: NOW, ".priority": PRIORITY }],
    ["not an object", "liar"],
  ]
  for (const [why, value] of refused)
    assert.equal(await request("PUT", own, "alice", value), 401, why)

  assert.equal(await request("PUT", own, "bob", liar), 401, "someone else's")
  assert.equal(await request("PUT", own, null, liar), 401, "signed out")
  assert.equal(await request("PUT", "reactions/555555/bob", "bob", liar), 401, "not now")
  assert.equal(await request("PUT", "reactions/555555/mallory", "mallory", liar), 401, "no player")
  assert.equal(await request("PUT", "reactions/666666/alice", "alice", liar), 401, "no game")
  assert.equal(await stored("reactions"), null)

  assert.equal(await request("PUT", own, "alice", liar), 200)
  assert.equal(await request("PUT", own, "alice", { name: "bravo", at: NOW }), 401, "too soon")
  assert.equal(await request("PUT", `${own}/name`, "alice", "bravo"), 401, "a part of it")
  assert.equal(await request("DELETE", own, "alice"), 401, "removing it, not to wait")
  assert.equal(await request("PUT", own, "admin", { name: "liar", at: Date.now() - 2000 }), 200)
  assert.equal(await request("PUT", own, "alice", { name: "bravo", at: NOW }), 200, "after 2 s")
})

test("an executed player only sends two of the reactions", async () => {
  assert.equal(
    await request("PUT", "playerViews/555556", "admin", { alice: { canReact: "executed" } }),
    200,
  )
  const names: string[] = [
    ...["trust-me", "liar", "not-me", "no-choice", "hmm", "hurry-up"],
    ...["bravo", "what"],
  ]
  for (const name of names) {
    const status: number = await request("PUT", "reactions/555556/alice", "alice", {
      name,
      at: NOW,
    })
    assert.equal(status, ["bravo", "what"].includes(name) ? 200 : 401, name)
    await request("DELETE", "reactions/555556", "admin")
  }
})

test("the players and those who may watch read the reactions, and nobody else", async () => {
  assert.equal(await request("PUT", "playerViews/555557", "admin", { alice: { rev: 1 } }), 200)
  assert.equal(await request("GET", "reactions/555557", "alice"), 200)
  assert.equal(await request("GET", "reactions/555557", "mallory"), 401, "a private game")
  assert.equal(await request("PUT", "spectatorViews/555557", "admin", { rev: 1 }), 200)
  assert.equal(await request("GET", "reactions/555557", "mallory"), 200)
  assert.equal(await request("GET", "reactions/555557", null), 401, "signed out")
  assert.equal(await request("GET", "reactions", "alice"), 401, "every game's")
})

test("only those who were there can read an archived game, each their own view", async () => {
  const views: string = "archivedViews/1000-111111"
  assert.equal(await request("PUT", views, "admin", { alice: { rev: 1 }, bob: { rev: 1 } }), 200)
  assert.equal(await request("GET", `${views}/alice`, "alice"), 200)
  assert.equal(await request("GET", `${views}/bob`, "alice"), 401, "someone else's")
  assert.equal(await request("GET", `${views}/alice`, null), 401, "signed out")
  for (const uid of ["alice", "mallory", null]) {
    assert.equal(await request("GET", views, uid), 401, `${uid}: everyone's`)
    assert.equal(await request("GET", "archivedViews", uid), 401, `${uid}: every game's`)
    assert.equal(await request("PUT", `${views}/${uid ?? "alice"}`, uid, { rev: 2 }), 401)
    assert.equal(await request("DELETE", `${views}/alice`, uid), 401)
  }
})

test("players can't touch the game locks", async () => {
  assert.equal(await request("GET", "gameLocks/111111", "alice"), 401)
  assert.equal(await request("PUT", "gameLocks/111111", "alice", { token: "x", expiresAt: 0 }), 401)
})

test("players can't read or write action receipts", async () => {
  assert.equal(await request("GET", "actionReceipts/111111", "alice"), 401)
  assert.equal(await request("GET", "actionReceipts/111111/alice", "alice"), 401)
  assert.equal(
    await request("PUT", "actionReceipts/111111/alice", "alice", { id: "x", response: {} }),
    401,
  )
})

test("players can't read or write how many game codes anyone tried", async () => {
  assert.equal(await request("PUT", "gameProbes/alice", "admin", { first: 1 }), 200)
  assert.equal(await request("GET", "gameProbes/alice", "alice"), 401, "their own count")
  assert.equal(await request("PUT", "gameProbes/alice", "alice", {}), 401, "resetting it")
  assert.equal(await request("DELETE", "gameProbes/alice/first", "alice"), 401)
  assert.equal(await request("PUT", "gameProbes/bob/first", "alice", 1), 401, "someone else's")
})

test("players can't read or write how many games anyone created", async () => {
  assert.equal(await request("PUT", "gameCreations/alice", "admin", { first: 1 }), 200)
  assert.equal(await request("GET", "gameCreations/alice", "alice"), 401, "their own count")
  assert.equal(await request("GET", "gameCreations", "alice"), 401)
  assert.equal(await request("PUT", "gameCreations/alice", "alice", {}), 401, "resetting it")
  assert.equal(await request("DELETE", "gameCreations/alice/first", "alice"), 401)
  assert.equal(await request("PUT", "gameCreations/bob/first", "alice", 1), 401, "someone else's")
})

test("players can't read or write anyone's list of games, not even their own", async () => {
  const entry: string = "userGames/alice/1000-111111"
  assert.equal(await request("PUT", entry, "admin", { code: "111111", rev: 1 }), 200)
  assert.equal(await request("GET", entry, "alice"), 401, "one game")
  assert.equal(await request("GET", "userGames/alice", "alice"), 401, "their own list")
  assert.equal(await request("GET", "userGames", "alice"), 401, "everyone's")
  assert.equal(await request("PUT", entry, "alice", { code: "222222" }), 401)
  assert.equal(await request("PUT", "userGames/alice/2000-222222", "alice", { rev: 1 }), 401)
  assert.equal(await request("DELETE", "userGames/alice", "alice"), 401)
})

test("players can't read or write saved statistics, not even their own", async () => {
  for (const uid of ["alice", "bob"]) {
    assert.equal(await request("GET", "stats/alice", uid), 401)
    assert.equal(await request("PUT", "stats/alice", uid, { mark: "x" }), 401)
  }
})

test("players can't read or write what tells whether the lists of games are complete", async () => {
  assert.equal(await request("GET", "migrations", "alice"), 401)
  assert.equal(await request("GET", "migrations/userGames", "alice"), 401)
  assert.equal(await request("PUT", "migrations/userGames", "alice", true), 401)
  assert.equal(await request("DELETE", "migrations/userGames", "alice"), 401)
})

test("players can't read or write archived games: they hold every secret too", async () => {
  const archived: string = "archivedGames/1000-111111"
  const copy: object = { ownerId: "alice", players: [{ id: "alice", role: "hitler" }] }
  assert.equal(
    await request("PUT", archived, "admin", { ...copy, connected: { alice: true } }),
    200,
  )
  for (const uid of ["alice", "mallory", null]) {
    assert.equal(await request("GET", archived, uid), 401, `${uid}: the game`)
    assert.equal(await request("GET", `${archived}/players/0/role`, uid), 401, `${uid}: a part`)
    assert.equal(await request("GET", `${archived}/connected`, uid), 401, `${uid}: who was online`)
    assert.equal(await request("GET", "archivedGames", uid), 401, `${uid}: the list`)
  }
  assert.equal(await request("PUT", `${archived}/connected/alice`, "alice", false), 401)
  assert.equal(await request("DELETE", archived, "alice"), 401)
})

test("a player whose game is gone can't bring part of it back", async () => {
  // Their app still says whether it's online
  assert.equal(await request("PUT", "ongoingGames/222222/connected/alice", "alice", false), 401)
  assert.equal(await stored("ongoingGames/222222"), null)
})

/** The games a query gives. The database refuses one that has no index, even from an admin. */
async function gamesWhere(query: string): Promise<string[]> {
  const res: Response = await fetch(
    `${DATABASE_URL}/ongoingGames.json?${RULES_NAMESPACE}&${query}`,
    { headers: { Authorization: "Bearer owner" } },
  )
  const body: string = await res.text()
  assert.equal(res.status, 200, body)
  return Object.keys(JSON.parse(body))
}

test("the games have an index on visibility, for the public games list", async () => {
  assert.deepEqual(await gamesWhere(`orderBy="visibility"&equalTo="public"`), [])
})

test("the games have an index on their last change, for the cleanup of old ones", async () => {
  const games: Record<string, number> = { "333331": 0, "333332": 1, "333333": 500, "333334": 501 }
  for (const [code, updatedAt] of Object.entries(games)) {
    assert.equal(await request("PUT", `ongoingGames/${code}`, "admin", { updatedAt }), 200)
  }
  const query: string = `orderBy="updatedAt"&startAt=1&endAt=500&limitToFirst=5`
  // Without 111111, which has no updatedAt
  assert.deepEqual((await gamesWhere(query)).sort(), ["333332", "333333"])
})

const SETTINGS: string = "users/alice/settings"

test("a player reads and writes only their own settings", async () => {
  assert.equal(await request("PUT", SETTINGS, "alice", { streamerMode: true }), 200)
  assert.equal(await request("GET", SETTINGS, "alice"), 200)
  assert.equal(await request("PATCH", SETTINGS, "alice", { skipLongIntro: false }), 200)

  assert.equal(await request("GET", SETTINGS, "bob"), 401, "someone else's")
  assert.equal(await request("PUT", `${SETTINGS}/streamerMode`, "bob", false), 401)
  assert.equal(await request("GET", SETTINGS, null), 401, "signed out")
  assert.equal(await request("GET", "users", "alice"), 401, "the list of all players")
})

test("settings are known switches, true or false", async () => {
  // The database refuses a write that fails validation as it refuses any other: 401
  assert.equal(await request("PUT", `${SETTINGS}/streamerMode`, "alice", "yes"), 401)
  assert.equal(await request("PUT", `${SETTINGS}/admin`, "alice", true), 401)
  assert.equal(await request("PUT", "users/alice/role", "alice", "owner"), 401)
  assert.equal(await request("PUT", `${SETTINGS}/hidePicsGameInfo`, "alice", true), 200)
})

test("a player reads and writes only their own nickname, which is a short text", async () => {
  const saved: string = "users/frank/nickname"
  assert.equal(await request("PUT", saved, "frank", "frank"), 200)
  assert.equal(await request("GET", saved, "frank"), 200)
  assert.equal(await request("GET", saved, "bob"), 401, "someone else's")
  assert.equal(await request("PUT", saved, "bob", "bob"), 401)
  assert.equal(await request("GET", saved, null), 401, "signed out")
  // The longest that the app accepts: 32 characters that take two units each
  assert.equal(await request("PUT", saved, "frank", "😀".repeat(32)), 200)
  for (const wrong of ["", "x".repeat(65), true, 1, { first: "frank" }]) {
    assert.equal(await request("PUT", saved, "frank", wrong), 401, JSON.stringify(wrong))
  }
  const withPriority: object = { ".value": "frank", ".priority": PRIORITY }
  assert.equal(await request("PUT", saved, "frank", withPriority), 401)
})

test("an account and its settings can't be a single value", async () => {
  // What the app does, for a player with nothing saved yet: update(settings, { [name]: value })
  assert.equal(
    await request("PATCH", "users/carol/settings", "carol", { skipLongIntro: true }),
    200,
  )

  assert.equal(await request("PUT", "users/carol", "carol", "x".repeat(1000)), 401, "the account")
  assert.equal(await request("PUT", "users/carol", "carol", true), 401)
  assert.equal(
    await request("PUT", "users/carol/settings", "carol", "x".repeat(1000)),
    401,
    "the settings",
  )
  assert.equal(await request("PUT", "users/carol/settings", "carol", true), 401)
  assert.equal(
    await request("PUT", "users/dave", "dave", "x"),
    401,
    "an account with nothing saved",
  )
  assert.equal(await request("PUT", "users/dave/settings", "dave", "x"), 401)
  assert.deepEqual(await stored("users/carol"), { settings: { skipLongIntro: true } })
  assert.equal(await stored("users/dave"), null)

  assert.equal(
    await request("PUT", "users/carol", "carol", { settings: { streamerMode: false } }),
    200,
    "the whole account, as an object",
  )
  assert.equal(await request("DELETE", "users/carol/settings/streamerMode", "carol"), 200)
})

test("settings can't carry a priority", async () => {
  const account: string = "users/erin"
  const settings: string = `${account}/settings`
  const flag: { ".value": boolean; ".priority": string } = { ".value": true, ".priority": PRIORITY }
  assert.equal(await request("PUT", settings, "erin", { streamerMode: false }), 200)

  for (const name of ["streamerMode", "skipLongIntro", "hidePicsGameInfo"]) {
    assert.equal(await request("PUT", `${settings}/${name}`, "erin", flag), 401, `on ${name}`)
  }
  assert.equal(await request("PATCH", settings, "erin", { skipLongIntro: flag }), 401)
  assert.equal(
    await request("PUT", `${settings}/streamerMode`, "erin", { ".value": true, ".priority": 1 }),
    401,
  )
  assert.equal(
    await request("PUT", `${settings}/streamerMode/.priority`, "erin", PRIORITY),
    401,
    "added after",
  )
  assert.equal(
    await request("PUT", settings, "erin", { ".priority": PRIORITY, streamerMode: true }),
    401,
    "on the settings",
  )
  assert.equal(await request("PUT", `${settings}/.priority`, "erin", PRIORITY), 401)
  assert.equal(
    await request("PUT", account, "erin", {
      ".priority": PRIORITY,
      settings: { streamerMode: true },
    }),
    401,
    "on the account",
  )
  assert.equal(await request("PUT", `${account}/.priority`, "erin", PRIORITY), 401)
  assert.deepEqual(await stored(account), { settings: { streamerMode: false } })
})

test("clients can't read or write the record of a merge, not even their own", async () => {
  const record: object = { from: "bob", keep: "both", emailHash: "x", emailVerified: true }
  assert.equal(await request("PUT", "accountMerges/alice", "admin", record), 200)
  for (const uid of ["alice", "bob", null]) {
    assert.equal(await request("GET", "accountMerges/alice", uid), 401)
    assert.equal(await request("GET", "accountMerges", uid), 401)
    assert.equal(await request("PUT", "accountMerges/alice", uid, record), 401)
    assert.equal(await request("PUT", "accountMerges/bob", uid, record), 401)
    assert.equal(await request("DELETE", "accountMerges/alice", uid), 401)
  }
  assert.deepEqual(await stored("accountMerges"), { alice: record })

  assert.equal(await request("PUT", "accountDeletions/alice", "admin", 1), 200)
  for (const uid of ["alice", null]) {
    assert.equal(await request("GET", "accountDeletions/alice", uid), 401)
    assert.equal(await request("PUT", "accountDeletions/alice", uid, 2), 401)
    assert.equal(await request("DELETE", "accountDeletions/alice", uid), 401)
  }
  assert.deepEqual(await stored("accountDeletions"), { alice: 1 })
})
