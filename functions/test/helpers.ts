/**
 * Helpers for the emulator tests. They call the API like a client would, and read and write the
 * database emulator directly as an admin.
 *
 * The functions run in dev mode (DEV=true in .env.demo-shtest), so requests need no login and
 * each request acts as the next fake player: randId0, randId1... in the order they arrive.
 */
import * as assert from "node:assert/strict"

export const API_URL: string = "http://127.0.0.1:5001/demo-shtest/europe-west1/api"
const DATABASE_URL: string = "http://127.0.0.1:9000"
/** Where the functions keep their data in the emulator. */
const FUNCTIONS_NAMESPACE: string = "ns=demo-shtest"
/** The database instance the security rules apply to in the emulator. */
export const RULES_NAMESPACE: string = "ns=demo-shtest-default-rtdb"
const ADMIN: Record<string, string> = {
  Authorization: "Bearer owner",
  "Content-Type": "application/json",
}

export interface ApiResult {
  status: number
  body: string
  /** The error code of an error response, like "WRONG_PHASE". */
  error: string | undefined
  /** How long the request took. */
  ms: number
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve: () => void) => setTimeout(resolve, ms))
}

export interface ApiOptions {
  /** Act as this player, with every check applied. Without it, dev mode picks whose turn it is. */
  as?: string
  /** Where the API is served, if not by the functions emulator (see same-instance.test.ts). */
  url?: string
}

export async function api(
  path: string,
  body: Record<string, unknown> = {},
  options: ApiOptions = {},
): Promise<ApiResult> {
  const start: number = Date.now()
  const res: Response = await fetch(`${options.url ?? API_URL}/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.as !== undefined ? { "X-Dev-Uid": options.as } : {}),
    },
    body: JSON.stringify(body),
  })
  const text: string = await res.text()
  let error: string | undefined
  try {
    error = JSON.parse(text)?.error?.code
  } catch {
    error = undefined
  }
  return { status: res.status, body: text, error, ms: Date.now() - start }
}

/** Plays a move through /action. */
export async function act(
  code: string,
  action: Record<string, unknown>,
  options: ApiOptions & { actionId?: string } = {},
): Promise<ApiResult> {
  const { actionId, ...apiOptions } = options
  return api(
    "action",
    { code, action, ...(actionId !== undefined ? { actionId } : {}) },
    apiOptions,
  )
}

/** Creates a lobby through the API and returns its code. */
export async function newGame(): Promise<string> {
  const res: ApiResult = await api("newGame")
  assert.equal(res.status, 201, res.body)
  return JSON.parse(res.body).code
}

export async function read(path: string): Promise<any> {
  const res: Response = await fetch(`${DATABASE_URL}/${path}.json?${FUNCTIONS_NAMESPACE}`, {
    headers: ADMIN,
  })
  return res.json()
}

export async function write(path: string, value: unknown): Promise<void> {
  const res: Response = await fetch(`${DATABASE_URL}/${path}.json?${FUNCTIONS_NAMESPACE}`, {
    method: "PUT",
    headers: ADMIN,
    body: JSON.stringify(value),
  })
  assert.equal(res.status, 200, await res.text())
}

export const getGame: (code: string) => Promise<any> = (code: string) =>
  read(`ongoingGames/${code}`)

/** The archived game that had this code, and its key. A finished game is archived at once. */
export async function getArchived(code: string): Promise<{ key: string; game: any }> {
  const games: any = (await read("archivedGames")) ?? {}
  const key: string | undefined = Object.keys(games).find((k: string) => k.endsWith(`-${code}`))
  assert.ok(key !== undefined, "the game is archived")
  return { key, game: games[key] }
}

export const putGame: (code: string, game: unknown) => Promise<void> = (
  code: string,
  game: unknown,
) => write(`ongoingGames/${code}`, game)

export const lockOf: (code: string) => Promise<any> = (code: string) => read(`gameLocks/${code}`)

export const receiptsOf: (code: string) => Promise<any> = (code: string) =>
  read(`actionReceipts/${code}`)

/**
 * Polls the game until `predicate` holds, and returns it. Like a client, calls /advance when a
 * pause between phases is over.
 */
export async function waitForGame(
  code: string,
  predicate: (game: any) => boolean,
  what: string,
  timeoutMs: number = 20_000,
): Promise<any> {
  const start: number = Date.now()
  while (Date.now() - start < timeoutMs) {
    const game: any = await getGame(code)
    if (game !== null && predicate(game)) return game
    if (game?.pendingTransition !== undefined && game.pendingTransition.at <= Date.now()) {
      await api("advance", { code })
    } else {
      await sleep(200)
    }
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

/** Waits for the game's pause to end and moves it on, like clients do. Returns the game. */
export async function advanceWhenDue(code: string): Promise<any> {
  return waitForGame(code, (g: any) => g.pendingTransition === undefined, "the end of the pause")
}

/** Records the events the database sends a listener of `path`, through its streaming API. */
export function recordEvents(path: string): {
  events: { type: string; data: any }[]
  stop: () => void
} {
  const events: { type: string; data: any }[] = []
  const controller: AbortController = new AbortController()
  const listen: () => Promise<void> = async () => {
    const res: Response = await fetch(`${DATABASE_URL}/${path}.json?${FUNCTIONS_NAMESPACE}`, {
      headers: { ...ADMIN, Accept: "text/event-stream" },
      signal: controller.signal,
    })
    const reader: ReadableStreamDefaultReader<Uint8Array> = (
      res.body as ReadableStream<Uint8Array>
    ).getReader()
    const decoder: TextDecoder = new TextDecoder()
    let buffer: string = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const [typeLine, dataLine] = buffer.slice(0, end).split("\n")
        buffer = buffer.slice(end + 2)
        const type: string = typeLine.replace("event: ", "")
        if (type === "put" || type === "patch") {
          events.push({ type, data: JSON.parse(dataLine.replace("data: ", "")).data })
        }
      }
    }
  }
  listen().catch(() => undefined)
  return { events, stop: () => controller.abort() }
}

export const cards: (pile: unknown) => string[] = (pile: unknown) =>
  pile ? String(pile).split(",") : []

/** Players randId0 (Hitler), randId1 and randId2 (fascists), then liberals. */
export function players(count: number, extra: Record<number, object> = {}): object[] {
  return Array.from({ length: count }, (_: unknown, i: number) => ({
    id: `randId${i}`,
    name: `p${i}`,
    role: i === 0 ? "hitler" : i < 3 ? "fascist" : "liberal",
    assetReference: "liberal_1",
    ...(extra[i] ?? {}),
  }))
}

/** A started 7-player game. Pass the phase and anything else to change in `overrides`. */
export function game(
  overrides: Record<string, unknown> = {},
  playerCount: number = 7,
  playerExtra: Record<number, object> = {},
): Record<string, unknown> {
  return {
    ownerId: "randId0",
    createdAt: Date.now(),
    startedAt: Date.now(),
    players: players(playerCount, playerExtra),
    connected: Object.fromEntries(
      Array.from({ length: playerCount }, (_: unknown, i: number) => [`randId${i}`, true]),
    ),
    gameType: playerCount <= 6 ? "fiveSix" : playerCount <= 8 ? "sevenEight" : "nineTen",
    executiveActions:
      playerCount <= 6
        ? { 3: "policyPeek", 4: "execution", 5: "execution" }
        : { 2: "investigateLoyalty", 3: "callSpecialElection", 4: "execution", 5: "execution" },
    settings: { hidePicsGameInfo: false, skipLongIntro: true },
    visibility: "private",
    electionTracker: 0,
    lastPresidentId: "randId1",
    ...overrides,
  }
}
