import { Request, Response } from "express"
import { NextFunction } from "express-serve-static-core"
import * as admin from "firebase-admin"
import { database } from "firebase-admin"

import { NAME_REQUIRED_MESSAGE } from "./auth/display-name"
import * as constants from "./constants"
import { isSimulated } from "./dev-mode"
import { Action, apply, ApplyResult, GameState, Player, rules, setupGame, shuffle } from "./engine"
import {
  databaseUpdates,
  hasStarted,
  pendingTransition,
  toDatabase,
  toEngineState,
} from "./engine-adapter"
import { sendError, sendInternalError, sendRuleError } from "./errors"
import { cleanUpOldGames } from "./game-cleanup"
import { claimGameCode, recordGameCreation } from "./game-creation"
import { gameKey, playerIds } from "./game-index"
import { archiveGame, closeLobby, commitGame, withChanges } from "./game-store"
import { scheduleGameCheck } from "./game-tasks"
import { getGameData, releaseLockBeforeResponding } from "./handlers/game-data-handler"
import { acquireGameLock, assertLockHeld, GameLock, GameLockContext } from "./handlers/game-lock"
import { ChamberStatus, GameVisibility } from "./objects"
import { handleCreated, handleSuccess, secureRandom } from "./utils"

import Reference = database.Reference

export async function newGame(req: Request, res: Response): Promise<void> {
  try {
    const gameCode: string | undefined = await _createLobby(res)
    if (gameCode === undefined) return
    await cleanUpOldGames()
    handleCreated(res, { code: gameCode })
  } catch (err) {
    sendInternalError(res, err)
  }
}

/**
 * Creates a private lobby owned by the caller, and returns its code. Sends the error and returns
 * undefined if it can't.
 *
 * @param previousCode the finished game this lobby follows, if any (see playAgain).
 */
async function _createLobby(res: Response, previousGame?: string): Promise<string | undefined> {
  const userId: string = isSimulated(res) ? "randId0" : res.locals.uid
  if (_lacksEmail(res)) {
    sendError(res, "EMAIL_REQUIRED")
    return undefined
  }
  const userName: string | undefined = isSimulated(res) ? "randName0" : res.locals.name
  if (userName === undefined) {
    sendError(res, "INVALID_REQUEST", NAME_REQUIRED_MESSAGE)
    return undefined
  }

  // Simulated requests all act as the same player, so they aren't limited
  if (!isSimulated(res) && !(await recordGameCreation(userId))) {
    sendError(res, "RATE_LIMITED")
    return undefined
  }

  const game: Record<string, unknown> = {
    [constants.DATABASE_NODE_OWNER_ID]: userId,
    [constants.DATABASE_NODE_CREATED_AT]: Date.now(),
    [constants.DATABASE_NODE_PLAYERS]: [_user(userId, userName)],
    [constants.DATABASE_NODE_CONNECTED]: { [userId]: true },
    [constants.DATABASE_NODE_VISIBILITY]: GameVisibility.PRIVATE,
    [constants.DATABASE_NODE_STATUS]: ChamberStatus[ChamberStatus.waiting],
    [constants.DATABASE_NODE_ELECTION_TRACKER]: 0,
    ...(previousGame !== undefined
      ? { [constants.DATABASE_NODE_PREVIOUS_GAME]: previousGame }
      : {}),
  }
  const gameCode: string | undefined = await claimGameCode(game)
  if (gameCode === undefined) {
    sendError(res, "INTERNAL", "No free game code found")
    return undefined
  }
  await Promise.all([
    // The owner's view. If this fails, the next request on the game makes it (playerViewsHandler).
    commitGame(undefined, gameCode, game, {}),
    scheduleGameCheck({
      code: gameCode,
      createdAt: game[constants.DATABASE_NODE_CREATED_AT] as number,
    }),
  ])
  return gameCode
}

/**
 * POST /playAgain { code, id }: the lobby that follows a finished game, for the app to join with
 * /joinGame. The first player to ask creates it, and owns it. The others get the same code: this
 * runs under the finished game's lock, so even simultaneous calls agree on one lobby.
 *
 * A finished game is archived at once, so its `id` finds it (the `key` in the players' views). This
 * runs before the code is used, which may be another game's by now. Without an id, or for a game
 * that isn't archived, the request goes on to `playAgain`.
 */
export async function playAgainArchived(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { id } = req.body
    if (typeof id !== "string" || !ARCHIVED_GAME_ID.test(id)) return next()
    const gameRef: Reference = admin
      .database()
      .ref(`${constants.DATABASE_NODE_ARCHIVED_GAMES}/${id}`)
    const game: any = (await gameRef.get()).val()
    if (game === null) return next()

    const players: string[] = playerIds(game)
    if (!isSimulated(res) && !players.includes(res.locals.uid)) {
      sendError(res, "NOT_IN_GAME")
      return
    }
    if (game[constants.DATABASE_NODE_STATUS] !== ChamberStatus[ChamberStatus.gameEnded]) {
      sendError(res, "WRONG_PHASE", "The game isn't over")
      return
    }

    // By id: its code may be locked for another game
    const acquired: GameLock | undefined = await acquireGameLock(id)
    if (acquired === undefined) {
      sendError(res, "GAME_BUSY")
      return
    }
    const lock: GameLockContext = { gameCode: id, ...acquired }
    releaseLockBeforeResponding(res, lock)

    const nextCode: string | undefined = (
      await gameRef.child(constants.DATABASE_NODE_NEXT_GAME_CODE).get()
    ).val()
    await _sendNextLobby(res, id, nextCode ?? undefined, async (code: string) => {
      const viewsPath: string = `${constants.DATABASE_NODE_ARCHIVED_VIEWS}/${id}`
      const views: any = (await admin.database().ref(viewsPath).get()).val() ?? {}
      assertLockHeld(lock)
      await admin
        .database()
        .ref()
        .update(
          Object.fromEntries(
            [
              `${constants.DATABASE_NODE_ARCHIVED_GAMES}/${id}`,
              // Not those who only watched
              ...players
                .filter((player: string) => player in views)
                .map((player: string) => `${viewsPath}/${player}`),
            ].map((path: string) => [`${path}/${constants.DATABASE_NODE_NEXT_GAME_CODE}`, code]),
          ),
        )
    })
  } catch (err) {
    sendInternalError(res, err)
  }
}

/** As in the players' views: when the game was created, and its code (see gameKey). */
const ARCHIVED_GAME_ID: RegExp = /^\d{1,16}-\d{6}$/

/** /playAgain for a finished game that isn't archived yet. */
export async function playAgain(req: Request, res: Response): Promise<void> {
  try {
    const { gameLock, gameCode, gameData } = res.locals

    if (gameData[constants.DATABASE_NODE_STATUS] !== ChamberStatus[ChamberStatus.gameEnded]) {
      sendError(res, "WRONG_PHASE", "The game isn't over")
      return
    }

    const nextCode: string | undefined = gameData[constants.DATABASE_NODE_NEXT_GAME_CODE]
    await _sendNextLobby(res, gameKey(gameCode, gameData), nextCode, (createdCode: string) =>
      commitGame(gameLock, gameCode, gameData, {
        [constants.DATABASE_NODE_NEXT_GAME_CODE]: createdCode,
      }),
    )
  } catch (err) {
    sendInternalError(res, err)
  }
}

/**
 * Answers with the lobby that follows a finished game, made now unless there is one. Runs while
 * holding that game's lock.
 *
 * @param id which game it follows (see gameKey). The lobby keeps it, to unlink itself if it closes.
 * @param save remembers the new lobby in the game, and tells the other players through their views.
 */
async function _sendNextLobby(
  res: Response,
  id: string,
  nextCode: string | undefined,
  save: (createdCode: string) => Promise<void>,
): Promise<void> {
  if (nextCode !== undefined && (await _isNextGame(nextCode, id))) {
    handleSuccess(res, { code: nextCode })
    return
  }
  const createdCode: string | undefined = await _createLobby(res, id)
  if (createdCode === undefined) return
  await save(createdCode)
  handleSuccess(res, { code: createdCode })
}

/**
 * Whether `nextCode` is still the game that follows the game `id`. It isn't if its lobby was closed:
 * its code may even be another group's game by now, hence the check on `previousGame`. Nor if it
 * is over too. One that has started still is: /joinGame then says so.
 */
async function _isNextGame(nextCode: string, id: string): Promise<boolean> {
  const next: any = await getGameData(nextCode)
  const over: string[] = [
    ChamberStatus[ChamberStatus.deleted],
    ChamberStatus[ChamberStatus.gameEnded],
  ]
  return (
    next !== undefined &&
    next[constants.DATABASE_NODE_PREVIOUS_GAME] === id &&
    !over.includes(next[constants.DATABASE_NODE_STATUS])
  )
}

export async function setGameVisibility(req: Request, res: Response): Promise<void> {
  try {
    const gameCode: string = res.locals.gameCode

    const visibility: any = req.body[constants.REQUEST_VISIBILITY]

    if (
      visibility == null ||
      typeof visibility !== "string" ||
      !Object.values(GameVisibility).includes(visibility)
    ) {
      sendError(res, "INVALID_REQUEST")
      return
    }

    await commitGame(res.locals.gameLock, gameCode, res.locals.gameData, {
      [constants.DATABASE_NODE_VISIBILITY]: visibility,
    })

    handleSuccess(res, { code: gameCode })
    return
  } catch (err) {
    sendInternalError(res, err)
    return
  }
}

export async function joinGame(req: Request, res: Response): Promise<void> {
  try {
    const userId: string = isSimulated(res)
      ? `randId${res.locals.gameData[constants.DATABASE_NODE_PLAYERS].length}`
      : res.locals.uid
    const gameCode: string = res.locals.gameCode
    const gameData: any = res.locals.gameData

    const players: any[] = gameData[constants.DATABASE_NODE_PLAYERS]
    const gameRef: Reference = _gameRef(gameCode)

    // Checked first: joining again is how a player gets back into their game, even a full one
    if (players.some((player: any) => player[constants.DATABASE_NODE_ID] === userId)) {
      // Without this flag the database rules don't let the player read their game
      if (gameData[constants.DATABASE_NODE_CONNECTED]?.[userId] == null) {
        await gameRef.child(constants.DATABASE_NODE_CONNECTED).child(userId).set(true)
      }
      sendError(res, "ALREADY_IN_GAME")
      return
    }

    // should never be > 10 but just in case...
    if (players.length >= 10) {
      sendError(res, "GAME_FULL")
      return
    }

    if (gameData[constants.DATABASE_NODE_STATUS] === ChamberStatus[ChamberStatus.deleted]) {
      sendError(res, "GAME_NOT_FOUND")
      return
    }

    if (gameData[constants.DATABASE_NODE_STATUS] != ChamberStatus[ChamberStatus.waiting]) {
      sendError(res, "GAME_STARTED")
      return
    }

    // Only checked here: a player already in the game gets back in whatever their email and name
    // are now
    if (_lacksEmail(res)) {
      sendError(res, "EMAIL_REQUIRED")
      return
    }
    const userName: string | undefined = isSimulated(res)
      ? `randName${players.length}`
      : res.locals.name
    if (userName === undefined) {
      sendError(res, "INVALID_REQUEST", NAME_REQUIRED_MESSAGE)
      return
    }

    // The player and their right to read the game, in one write: a player is never left in the
    // game without being able to read it
    const playerKey: string = gameRef.child(constants.DATABASE_NODE_PLAYERS).push().key as string
    await commitGame(res.locals.gameLock, gameCode, gameData, {
      [`${constants.DATABASE_NODE_PLAYERS}/${playerKey}`]: {
        ..._user(userId, userName),
        ".priority": Date.now(),
      },
      [`${constants.DATABASE_NODE_CONNECTED}/${userId}`]: true,
    })

    handleSuccess(res, { code: gameCode })
    return
  } catch (err) {
    sendInternalError(res, err)
    return
  }
}

/** Whether the caller still has to add or verify an email before they create or join a game. */
function _lacksEmail(res: Response): boolean {
  return !isSimulated(res) && res.locals.hasVerifiedEmail !== true
}

function _user(id: string, name: string) {
  return {
    [constants.DATABASE_NODE_ID]: id,
    [constants.DATABASE_NODE_NAME]: name,
  }
}

export async function unJoinGame(req: Request, res: Response): Promise<void> {
  try {
    const userId: string = isSimulated(res)
      ? `randId${res.locals.gameData[constants.DATABASE_NODE_PLAYERS].length}`
      : res.locals.uid
    const gameCode: string = res.locals.gameCode
    const gameData: any = res.locals.gameData

    if (gameData[constants.DATABASE_NODE_STATUS] != ChamberStatus[ChamberStatus.waiting]) {
      sendError(res, "GAME_STARTED")
      return
    }

    if (gameData[constants.DATABASE_NODE_OWNER_ID] === userId) {
      await closeLobby(res.locals.gameLock, gameCode, gameData)
    } else {
      await commitGame(res.locals.gameLock, gameCode, gameData, {
        [`${constants.DATABASE_NODE_CONNECTED}/${userId}`]: null,
        [constants.DATABASE_NODE_PLAYERS]: gameData[constants.DATABASE_NODE_PLAYERS].filter(
          (player: any) => player[constants.DATABASE_NODE_ID] !== userId,
        ),
      })
    }

    handleSuccess(res, { code: gameCode })
    return
  } catch (err) {
    sendInternalError(res, err)
    return
  }
}

export async function startGame(req: Request, res: Response): Promise<void> {
  try {
    const gameCode: string = res.locals.gameCode
    const gameData: any = res.locals.gameData

    const hidePicsGameInfo: any = req.body[constants.REQUEST_HIDE_PICS_GAME_INFO]
    const skipLongIntro: any = req.body[constants.REQUEST_SKIP_LONG_INTRO]

    if (
      hidePicsGameInfo == null ||
      typeof hidePicsGameInfo !== "boolean" ||
      skipLongIntro == null ||
      typeof skipLongIntro !== "boolean"
    ) {
      sendError(res, "INVALID_REQUEST")
      return
    }

    if (gameData[constants.DATABASE_NODE_STATUS] != ChamberStatus[ChamberStatus.waiting]) {
      sendError(res, "GAME_STARTED")
      return
    }

    const lobbyPlayers: any[] = gameData[constants.DATABASE_NODE_PLAYERS]
    if (lobbyPlayers.length < rules.MIN_PLAYERS) {
      sendError(res, "NOT_ENOUGH_PLAYERS")
      return
    }

    // Deals the roles and the policies, and picks the first President
    const state: GameState = setupGame(
      lobbyPlayers.map((player: any) => player[constants.DATABASE_NODE_ID]),
      secureRandom,
    )
    const stored: Record<string, any> = toDatabase(state)
    const pictures: string[] = _pictures(state.players)
    const now: number = Date.now()
    const settings: { skipLongIntro: boolean } = { skipLongIntro }

    await commitGame(res.locals.gameLock, gameCode, gameData, {
      [constants.DATABASE_NODE_PLAYERS]: lobbyPlayers.map((player: any, i: number) => ({
        ...player,
        [constants.DATABASE_NODE_ROLE]: state.players[i].role,
        [constants.DATABASE_NODE_ASSET_REFERENCE]: pictures[i],
      })),
      [constants.DATABASE_NODE_GAME_TYPE]: _gameType(lobbyPlayers.length),
      [constants.DATABASE_NODE_EXECUTIVE_ACTIONS]:
        stored[constants.DATABASE_NODE_EXECUTIVE_ACTIONS],
      [constants.DATABASE_NODE_CHAMBER_POLICIES]: stored[constants.DATABASE_NODE_CHAMBER_POLICIES],
      [constants.DATABASE_NODE_SETTINGS]: {
        [constants.DATABASE_NODE_HIDE_PICS_GAME_INFO]: hidePicsGameInfo,
        [constants.DATABASE_NODE_SKIP_LONG_INTRO]: skipLongIntro,
      },
      [constants.DATABASE_NODE_STATUS]: stored[constants.DATABASE_NODE_STATUS],
      [constants.DATABASE_NODE_CURRENT_SESSION]: {
        [constants.DATABASE_NODE_PRESIDENT_ID]: state.rotationPresidentId,
      },
      [constants.DATABASE_NODE_LAST_PRESIDENT_ID]: state.rotationPresidentId,
      [constants.DATABASE_NODE_STARTED_AT]: now,
      // The intro plays on every screen, then the first President chooses a Chancellor
      [constants.DATABASE_NODE_PENDING_TRANSITION]: pendingTransition(state, settings, now),
    })

    handleSuccess(res, { code: gameCode })
    return
  } catch (err) {
    sendInternalError(res, err)
    return
  }
}

function _gameType(playerCount: number): string {
  return playerCount <= 6 ? "fiveSix" : playerCount <= 8 ? "sevenEight" : "nineTen"
}

/** Each player's picture: Hitler's own, and a shuffled one of their team's. */
function _pictures(players: Player[]): string[] {
  const fascists: string[] = shuffle(
    ["fascist_frog", "fascist_lizard", "fascist_snake"],
    secureRandom,
  )
  const liberals: string[] = shuffle(
    ["liberal_1", "liberal_2", "liberal_3", "liberal_4", "liberal_5", "liberal_6"],
    secureRandom,
  )
  return players.map((player: Player) =>
    player.role === "hitler"
      ? "hitler"
      : player.role === "fascist"
      ? (fascists.pop() as string)
      : (liberals.pop() as string),
  )
}

/**
 * The endpoints below only turn requests into rules engine actions: the engine decides whether an
 * action is allowed and what it changes (see engine/README.md).
 */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** An engine action that a player makes, rather than the server. */
type PlayedAction = Exclude<Action, { type: "continue" }>

/** A move as a client sends it: an engine action without `by`, since the server knows who asks. */
export type PlayerAction = DistributiveOmit<PlayedAction, "by">

/** Client-generated, so a retry can be recognized. A UUID fits. */
const ACTION_ID: RegExp = /^[A-Za-z0-9_-]{1,64}$/

/** Validates a client's action. Returns undefined if it's malformed. */
export function parseAction(raw: unknown): PlayerAction | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const action: Record<string, unknown> = raw as Record<string, unknown>
  switch (action.type) {
    case "nominate":
      return typeof action.chancellorId === "string"
        ? { type: "nominate", chancellorId: action.chancellorId }
        : undefined
    case "vote":
      return typeof action.ja === "boolean" ? { type: "vote", ja: action.ja } : undefined
    case "discard":
      return action.policy === "liberal" || action.policy === "fascist"
        ? { type: "discard", policy: action.policy }
        : undefined
    case "proposeVeto":
      return { type: "proposeVeto" }
    case "answerVeto":
      return typeof action.accept === "boolean"
        ? { type: "answerVeto", accept: action.accept }
        : undefined
    case "usePower":
      if (action.targetId === undefined) return { type: "usePower" }
      return typeof action.targetId === "string"
        ? { type: "usePower", targetId: action.targetId }
        : undefined
    case "endPower":
      return { type: "endPower" }
    default:
      return undefined
  }
}

/** Whether the game has a pending transition whose pause is over. */
function _hasDueTransition(gameData: any): boolean {
  const pending: any = gameData?.[constants.DATABASE_NODE_PENDING_TRANSITION]
  return pending != null && pending.at <= Date.now() && hasStarted(gameData)
}

/**
 * Applies the game's pending transition if its pause is over. Must run while holding the game's
 * lock, `lock`. Returns whether the game changed.
 */
export async function runDueTransitions(
  gameCode: string,
  gameData: any,
  lock: GameLockContext,
): Promise<boolean> {
  if (!_hasDueTransition(gameData)) return false
  const pending: any = gameData[constants.DATABASE_NODE_PENDING_TRANSITION]

  const before: GameState = toEngineState(gameData)
  const result: ApplyResult = apply(before, { type: "continue" }, secureRandom)
  if (result.error !== undefined) {
    // An unknown or impossible transition: drop it rather than retry it on every request
    console.error(`Transition ${pending.kind} failed:`, result.error.message)
    await commitGame(lock, gameCode, gameData, {
      [constants.DATABASE_NODE_PENDING_TRANSITION]: null,
    })
    return true
  }
  await _save(lock, gameCode, gameData, before, result.state as GameState)
  return true
}

/**
 * Lets a client move the game on once a pause is over: due transitions are applied before any
 * request reaches this handler (see pendingTransitionHandler). Responds with the time of the
 * transition still pending, if any, so a client whose clock ran ahead can try again then.
 */
export async function advance(req: Request, res: Response): Promise<void> {
  _sendAdvanced(
    res,
    res.locals.gameCode,
    res.locals.gameData[constants.DATABASE_NODE_PENDING_TRANSITION],
  )
}

function _sendAdvanced(res: Response, gameCode: string, pending: any): void {
  handleSuccess(res, {
    code: gameCode,
    ...(pending != null ? { pendingTransitionAt: pending.at } : {}),
  })
}

/**
 * /advance without the game's lock. When a pause ends, every player's app calls /advance at the
 * same time, and only the first call has anything to do. The others shouldn't take the lock in
 * turn for nothing, while the next player's move waits behind them.
 *
 * Answers like `advance` if `gameData`, read without the lock, has no transition that is due.
 * Returns whether it answered.
 */
export function advanceWithoutLock(res: Response, gameCode: string, gameData: any): boolean {
  if (_hasDueTransition(gameData)) return false
  _sendAdvanced(res, gameCode, gameData[constants.DATABASE_NODE_PENDING_TRANSITION])
  return true
}

/**
 * /advance while it waits for the game's lock: the calls that arrive together all see the
 * transition as due, and queue for the lock. Called before each new try at the lock. Once the
 * first call has applied the transition, answers and returns true, so the others stop waiting.
 */
export async function advanceWhileGameBusy(res: Response, gameCode: string): Promise<boolean> {
  const pending: any = (
    await _gameRef(gameCode).child(constants.DATABASE_NODE_PENDING_TRANSITION).get()
  ).val()
  if (pending != null && pending.at <= Date.now()) return false
  _sendAdvanced(res, gameCode, pending)
  return true
}

interface Receipt {
  id: string
  response: Record<string, unknown>
}

/**
 * The response of the move that an /action request sends again, if that move already succeeded
 * (see `act`), read without the game's lock: a retry shouldn't wait for the lock to get an answer
 * that is already stored. Undefined for any other request.
 *
 * A receipt is saved in the same atomic write as its move (see _save), so finding it means the
 * move was fully applied. Simulated requests are left to `act`: only the game tells who plays.
 */
export async function retriedActionResponse(
  req: Request,
  res: Response,
  gameCode: string,
): Promise<Record<string, unknown> | undefined> {
  const actionId: unknown = req.body.actionId
  if (
    isSimulated(res) ||
    !(typeof actionId === "string" && ACTION_ID.test(actionId)) ||
    parseAction(req.body.action) === undefined
  ) {
    return undefined
  }
  const receipt: Receipt | null = (
    await admin.database().ref(_receiptPath(gameCode, res.locals.uid)).get()
  ).val()
  return receipt?.id === actionId ? receipt.response : undefined
}

/**
 * POST /action { code, actionId?, action }: plays one move.
 *
 * `action` is an engine action without `by`, e.g. `{ type: "vote", ja: true }`. The response is
 * `{ code }`, plus what a power showed the President: `policies` for a policy peek, `membership`
 * for an investigation.
 *
 * With an `actionId`, sending the same request again is safe: once an action has succeeded, a
 * retry with its id gets the same response and changes nothing.
 */
export async function act(req: Request, res: Response): Promise<void> {
  try {
    const gameCode: string = res.locals.gameCode
    const gameData: any = res.locals.gameData

    const actionId: unknown = req.body.actionId
    if (actionId !== undefined && !(typeof actionId === "string" && ACTION_ID.test(actionId))) {
      sendError(res, "INVALID_REQUEST", "Invalid actionId")
      return
    }

    if (!hasStarted(gameData)) {
      sendError(res, "WRONG_PHASE", "The game hasn't started")
      return
    }
    const before: GameState = toEngineState(gameData)

    const move: PlayerAction | undefined = parseAction(req.body.action)
    if (move === undefined) {
      sendError(res, "INVALID_REQUEST")
      return
    }
    const action: PlayedAction = { ...move, by: _actor(res, before, move) } as PlayedAction

    // A retry of an action that succeeded: same response, nothing changes. Checked before the
    // pause, since the action itself may have started it (the last vote, a discard...).
    const receiptPath: string = _receiptPath(gameCode, action.by)
    if (actionId !== undefined) {
      const receipt: Receipt | null = (await admin.database().ref(receiptPath).get()).val()
      if (receipt?.id === actionId) {
        handleSuccess(res, receipt.response)
        return
      }
    }

    if (gameData[constants.DATABASE_NODE_PENDING_TRANSITION] != null) {
      sendError(res, "PAUSED")
      return
    }

    const result: ApplyResult = apply(before, action, secureRandom)
    if (result.error !== undefined) {
      sendRuleError(res, result.error)
      return
    }
    const after: GameState = result.state as GameState

    const response: Record<string, unknown> = { code: gameCode, ..._shown(before, after, action) }
    const receipt: Record<string, unknown> =
      actionId === undefined ? {} : { [receiptPath]: { id: actionId, response } }
    await _save(res.locals.gameLock, gameCode, gameData, before, after, receipt)

    handleSuccess(res, response)
  } catch (err) {
    sendInternalError(res, err)
  }
}

/** What a power showed the President: the policy peek, or the investigated player's team. */
function _shown(before: GameState, after: GameState, action: Action): Record<string, unknown> {
  if (action.type !== "usePower" || before.phase.name !== "power") return {}
  if (before.phase.power === "policyPeek") {
    return { policies: (after.session?.peekedPolicies ?? []).join(",") }
  }
  if (before.phase.power === "investigateLoyalty") {
    const investigated: Player | undefined = after.players.find(
      (p: Player) => p.id === action.targetId,
    )
    return { membership: rules.teamOf(investigated?.role ?? "liberal") }
  }
  return {}
}

/** Who acts: the logged-in player, or in a simulated dev mode request, whoever's turn it is. */
function _actor(res: Response, state: GameState, action: PlayerAction): string {
  if (!isSimulated(res)) return res.locals.uid
  const session: GameState["session"] = state.session
  switch (action.type) {
    case "vote":
      return (
        state.players.find((p: Player) => p.isAlive && session?.votes[p.id] === undefined)?.id ?? ""
      )
    case "discard":
      return (
        (state.phase.name === "chancellorDiscard" ? session?.chancellorId : session?.presidentId) ??
        ""
      )
    case "proposeVeto":
      return session?.chancellorId ?? ""
    default:
      return session?.presidentId ?? ""
  }
}

/**
 * Saves the game's changes, and any `extra` root paths, in one atomic write. Writes nothing if
 * the request's lock has expired (see assertLockHeld).
 */
async function _save(
  lock: GameLockContext,
  gameCode: string,
  gameData: any,
  before: GameState,
  after: GameState,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const changes: Record<string, unknown> = databaseUpdates(
    before,
    after,
    gameData[constants.DATABASE_NODE_SETTINGS],
  )
  await commitGame(lock, gameCode, gameData, changes, extra)
  if (after.phase.name === "gameOver") await _archiveFinishedGame(lock, gameCode)
}

/**
 * Archives a game that has just ended. Not in the write of its last move: that one counts even if
 * this fails. The game's task then archives it later (see game-tasks.ts).
 */
async function _archiveFinishedGame(lock: GameLockContext, gameCode: string): Promise<void> {
  try {
    await archiveGame(lock, gameCode, await _gameRef(gameCode).get())
  } catch (err) {
    console.error("Archiving a finished game failed", err)
  }
}

/**
 * Runs after a game is loaded, holding its lock: makes the player views of a game that has none
 * yet, because it was last saved before they existed.
 */
export async function playerViewsHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (res.locals.gameData[constants.DATABASE_NODE_REV] === undefined) {
      await _rewriteViews(res)
    }
    next()
  } catch (err) {
    sendInternalError(res, err)
  }
}

/** POST /syncView { code }: makes the player views again, for an app that finds its own missing. */
export async function syncView(req: Request, res: Response): Promise<void> {
  try {
    await _rewriteViews(res)
    handleSuccess(res, { code: res.locals.gameCode })
  } catch (err) {
    sendInternalError(res, err)
  }
}

async function _rewriteViews(res: Response): Promise<void> {
  const { gameLock, gameCode, gameData } = res.locals
  await commitGame(gameLock, gameCode, gameData, {})
  // As it is now in the database, for the next write of this request
  res.locals.gameData = withChanges(gameData, {
    [constants.DATABASE_NODE_REV]: (gameData[constants.DATABASE_NODE_REV] ?? 0) + 1,
  })
}

function _gameRef(gameCode: string): Reference {
  return admin.database().ref().child(constants.DATABASE_NODE_ONGOING_GAMES).child(gameCode)
}

function _receiptPath(gameCode: string, playerId: string): string {
  return `${constants.DATABASE_NODE_ACTION_RECEIPTS}/${gameCode}/${playerId}`
}
