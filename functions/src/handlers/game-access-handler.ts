import { Request, RequestHandler, Response } from "express"
import { NextFunction } from "express-serve-static-core"

import * as constants from "../constants"
import { isSimulated } from "../dev-mode"
import { hasStarted } from "../engine-adapter"
import { sendError, sendInternalError, TOO_MANY_JOINS_MESSAGE } from "../errors"
import { recordGameProbe } from "../game-creation"
import {
  advanceWhileGameBusy,
  advanceWithoutLock,
  retriedActionResponse,
} from "../gameplay-controller"
import { ChamberStatus } from "../objects"
import { handleSuccess } from "../utils"

import { getGameData, isGameCode } from "./game-data-handler"

/** The routes with more to answer without the lock than the checks every game route gets. */
export type GameRoute = "joinGame" | "action" | "advance"

/**
 * Runs before gameDataHandler, without the game's lock. Answers every request that one read of
 * the game is enough to answer, so that it neither waits for the lock nor makes the players'
 * moves wait for it:
 *
 * - a malformed game code, before the code is used in any database path;
 * - a game that doesn't exist;
 * - a caller who isn't one of the game's players. Otherwise anyone logged in could keep any game
 *   busy, just by sending requests with its code;
 * - a caller who tried too many codes of games they aren't in (see recordGameProbe);
 * - /joinGame on a game that has started, from someone who isn't one of its players;
 * - /action sent again for a move that already succeeded (see retriedActionResponse);
 * - /advance when no transition is due (see advanceWithoutLock).
 *
 * Reading without the lock is safe here. Each of these answers depends on what a single write
 * sets (the player list, the status, the pending transition, a receipt), so a read never sees it
 * half written. It may be out of date a moment later, exactly like the answer of a request that
 * has just released the lock.
 *
 * Every other request goes on to the lock, where the same checks as before run again on the
 * game loaded under it: those remain the ones that count.
 */
export function gameAccessHandler(route?: GameRoute): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { code } = req.body
      if (!isGameCode(code)) {
        sendError(res, "INVALID_REQUEST")
        return
      }

      // Both reads at once, so that a move only waits for one more round trip to the database
      const [data, retried] = await Promise.all([
        getGameData(code),
        route === "action" ? retriedActionResponse(req, res, code) : undefined,
      ])

      const isPlayer: boolean =
        res.locals.uid !== undefined &&
        data !== undefined &&
        data[constants.DATABASE_NODE_PLAYERS].some(
          (player: any) => player[constants.DATABASE_NODE_ID] === res.locals.uid,
        )

      // Counted before any answer that tells whether the game exists, on every route: they all do.
      // Players of the game never count, so the limit can't stop anyone from playing.
      if (!isPlayer && !isSimulated(res) && !(await recordGameProbe(res.locals.uid))) {
        // The same answer whether or not the game exists. Only the page to join a game shows a
        // RATE_LIMITED: on the other routes, the app would send the request again until the limit
        // is over, where NOT_IN_GAME makes it leave a game that is gone.
        if (route === "joinGame") sendError(res, "RATE_LIMITED", TOO_MANY_JOINS_MESSAGE)
        else sendError(res, "NOT_IN_GAME")
        return
      }

      if (data === undefined) {
        sendError(res, "GAME_NOT_FOUND")
        return
      }

      const status: unknown = data[constants.DATABASE_NODE_STATUS]
      if (status === ChamberStatus[ChamberStatus.deleted]) {
        // A lobby being closed, or left half closed: gameDataHandler sorts it out under the lock
        next()
        return
      }

      const players: any[] = data[constants.DATABASE_NODE_PLAYERS]
      if (route === "joinGame") {
        // A lobby goes on to the lock, and so does a player of the game (ALREADY_IN_GAME).
        // The others get the answers joinGame would give them.
        if (status !== ChamberStatus[ChamberStatus.waiting] && !isPlayer) {
          sendError(res, players.length >= 10 ? "GAME_FULL" : "GAME_STARTED")
          return
        }
        next()
        return
      }

      // Simulated dev mode requests act as whoever's turn it is (see verifyInGameHandler)
      if (!isPlayer && !isSimulated(res)) {
        sendError(res, "NOT_IN_GAME")
        return
      }

      if (retried !== undefined && hasStarted(data)) {
        handleSuccess(res, retried)
        return
      }

      if (route === "advance") {
        if (advanceWithoutLock(res, code, data)) return
        res.locals.answerWhileGameBusy = () => advanceWhileGameBusy(res, code)
      }

      next()
      return
    } catch (err: any) {
      sendInternalError(res, err)
      return
    }
  }
}
