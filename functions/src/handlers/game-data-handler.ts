import { Request, Response } from "express"
import { NextFunction } from "express-serve-static-core"
import * as admin from "firebase-admin"

import * as constants from "../constants"
import { sendError, sendInternalError } from "../errors"
import { ChamberStatus } from "../objects"

import {
  acquireGameLock,
  assertLockHeld,
  GameLock,
  GameLockContext,
  releaseGameLock,
} from "./game-lock"

const GAME_CODE: RegExp = /^\d{6}$/

/**
 * Whether `code` has the format of a game code. To check before a code from a request is used in
 * a database path: "123456/x" or "/" would otherwise read, lock or delete other nodes.
 */
export function isGameCode(code: unknown): code is string {
  return typeof code === "string" && GAME_CODE.test(code)
}

/**
 * Loads the game for the rest of the request, after taking the game's lock.
 *
 * Requests on the same game run one at a time: a request holds the lock until its
 * response is sent, which (since every request finishes its work before responding)
 * covers all of its reads and writes. A concurrent request waits, then reads the
 * updated game. This prevents double votes, double taps, joins past 10 players and
 * any other read-then-write race.
 *
 * Requests never wait out the pauses between phases (see pending-transition.ts), so the
 * lock is only held for a few quick reads and writes.
 *
 * Runs after gameAccessHandler, which answers the requests that don't need the lock.
 */
export async function gameDataHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { code } = req.body
    if (!isGameCode(code)) {
      sendError(res, "INVALID_REQUEST")
      return
    }

    // A route may be able to answer while it waits for a busy lock (see advanceWhileGameBusy)
    const answerWhileGameBusy: (() => Promise<boolean>) | undefined = res.locals.answerWhileGameBusy
    let answered: boolean = false
    const acquired: GameLock | undefined = await acquireGameLock(
      code,
      answerWhileGameBusy && (async () => (answered = await answerWhileGameBusy())),
    )
    if (acquired === undefined) {
      if (!answered) sendError(res, "GAME_BUSY")
      return
    }
    const lock: GameLockContext = { gameCode: code, ...acquired }
    releaseLockBeforeResponding(res, lock)

    const data: any = await getGameData(code)
    if (data == null) {
      sendError(res, "GAME_NOT_FOUND")
      return
    }
    if (data[constants.DATABASE_NODE_STATUS] === ChamberStatus[ChamberStatus.deleted]) {
      // A lobby whose owner closed it, left behind by a request that ended between the two
      // writes of unJoinGame. It has no players left to close it again: finish removing it.
      assertLockHeld(lock)
      await admin.database().ref().child(constants.DATABASE_NODE_ONGOING_GAMES).child(code).remove()
      sendError(res, "GAME_NOT_FOUND")
      return
    }
    res.locals = { ...res.locals, gameCode: code, gameData: data, gameLock: lock }
    next()
    return
  } catch (err: any) {
    sendInternalError(res, err)
    return
  }
}

/**
 * Delays the end of the response until the lock is released. Releasing after the
 * response would run with no guaranteed CPU, and could leave the game locked until
 * the lock expires. This also covers every way a request ends: success, an error
 * response from any middleware, or a client that disconnected mid-request.
 */
function releaseLockBeforeResponding(res: Response, lock: GameLockContext): void {
  const end: Response["end"] = res.end.bind(res)

  res.end = ((...args: any[]) => {
    const token: string | undefined = lock.token
    if (token === undefined) {
      return (end as any)(...args)
    }
    lock.token = undefined
    releaseGameLock(lock.gameCode, token)
      .catch((err: any) => console.error("Failed to release a game lock", err))
      .finally(() => (end as any)(...args))
    return res
  }) as Response["end"]
}

export async function getGameData(gameCode: string) {
  const data: any = (
    await admin.database().ref().child(constants.DATABASE_NODE_ONGOING_GAMES).child(gameCode).get()
  ).val()
  if (data == null) {
    return
  }
  return decodeGameData(data)
}

/**
 * A game as stored, in the shape the code works with: players and sessions as arrays, and policy
 * lists split from their comma-separated strings. Changes `data` in place.
 */
export function decodeGameData(data: any) {
  // A lobby being closed has no players left (see unJoinGame)
  data[constants.DATABASE_NODE_PLAYERS] = Object.values(data[constants.DATABASE_NODE_PLAYERS] ?? {})
  if (data[constants.DATABASE_NODE_SESSIONS] != null) {
    data[constants.DATABASE_NODE_SESSIONS] = Object.values(data[constants.DATABASE_NODE_SESSIONS])
  }
  if (
    data[constants.DATABASE_NODE_CURRENT_SESSION] != null &&
    data[constants.DATABASE_NODE_CURRENT_SESSION][constants.DATABASE_NODE_PRESIDENT_POLICIES] !=
      null
  ) {
    data[constants.DATABASE_NODE_CURRENT_SESSION][constants.DATABASE_NODE_PRESIDENT_POLICIES] =
      _stringToStringList(
        data[constants.DATABASE_NODE_CURRENT_SESSION][
          constants.DATABASE_NODE_PRESIDENT_POLICIES
        ].toString(),
      )
  }
  if (
    data[constants.DATABASE_NODE_CURRENT_SESSION] != null &&
    data[constants.DATABASE_NODE_CURRENT_SESSION][constants.DATABASE_NODE_CHANCELLOR_POLICIES] !=
      null
  ) {
    data[constants.DATABASE_NODE_CURRENT_SESSION][constants.DATABASE_NODE_CHANCELLOR_POLICIES] =
      _stringToStringList(
        data[constants.DATABASE_NODE_CURRENT_SESSION][
          constants.DATABASE_NODE_CHANCELLOR_POLICIES
        ].toString(),
      )
  }
  if (
    data[constants.DATABASE_NODE_CHAMBER_POLICIES] != null &&
    data[constants.DATABASE_NODE_CHAMBER_POLICIES][constants.DATABASE_NODE_DRAW_PILE] != null
  ) {
    data[constants.DATABASE_NODE_CHAMBER_POLICIES][constants.DATABASE_NODE_DRAW_PILE] =
      _stringToStringList(
        data[constants.DATABASE_NODE_CHAMBER_POLICIES][
          constants.DATABASE_NODE_DRAW_PILE
        ].toString(),
      )
  }
  return data
}

function _stringToStringList(str: string) {
  return str.split(",")
}

function _stringListToString(strList: string[]) {
  return strList.join(",")
}

export class GameDataUpdates {
  private readonly _updates: any = {}

  constructor(update?: any) {
    if (update !== undefined) this.push(update)
  }

  get updates() {
    return this._updates
  }

  public push(update: any) {
    Object.assign(this._updates, this.safeData(update))
  }

  private safeData(updateData: any, parentKey?: string): any {
    const safeUpdateData: any = {}

    for (const key in updateData) {
      if (Object.prototype.hasOwnProperty.call(updateData, key)) {
        const value: any = updateData[key]
        const newKey: string = parentKey ? `${parentKey}/${key}` : key

        if (
          typeof value === "object" &&
          value !== null &&
          !Object.prototype.hasOwnProperty.call(value, ".sv") &&
          !/^.*\.override$/.test(key) &&
          !Array.isArray(value)
        ) {
          const nestedData: any = this.safeData(value, newKey)
          Object.assign(safeUpdateData, nestedData)
        } else {
          let formattedValue: any = value

          if (
            Array.isArray(value) &&
            value.length > 0 &&
            value.every((val: any) => typeof val === "string")
          ) {
            formattedValue = _stringListToString(value)
          }

          if (/^.*\.override$/.test(key)) {
            const strippedKey: string = newKey.split(".override")[0]
            safeUpdateData[strippedKey] = Object.assign(
              this._updates[strippedKey] ?? {},
              formattedValue,
            )
          } else {
            safeUpdateData[newKey] = formattedValue
          }
        }
      }
    }

    return safeUpdateData
  }
}
