/**
 * The statistics of the profile pages and the leaderboard (see stats.ts for the counting).
 *
 * They are counted once, then kept in `stats/<uid>` with a mark of the finished games they were
 * counted from. They are counted again only when that player has another finished game, so opening
 * a profile normally reads their list of games and nothing else. The database rules grant clients
 * no access to this node: the API reads it for them.
 */
import { createHash } from "crypto"

import { Request, Response } from "express"
import * as admin from "firebase-admin"
import { GetUsersResult, UserRecord } from "firebase-admin/lib/auth"

import { chosenName, cleanDisplayName } from "./auth/display-name"
import * as constants from "./constants"
import { isSimulated } from "./dev-mode"
import { sendError, sendInternalError } from "./errors"
import { GameInfo, gameKey, gamesOfPlayer } from "./game-index"
import { ChamberStatus } from "./objects"
import { Companion, countStats, PlayerRecord, Stats } from "./stats"
import { handleSuccess } from "./utils"

import Reference = admin.database.Reference

/** Change it when stats.ts counts something else or in another way: all of them are then redone. */
const VERSION: number = 1

/** How many games are read at the same time. */
const READ_BATCH_SIZE: number = 20
/** How many accounts Firebase Auth gives at once. */
const NAMES_BATCH_SIZE: number = 100

/** Another player, in the answer of /getStats. */
type CompanionInfo = Companion & { id: string }

/** POST /getStats: the player's own record, and their games with everyone they finished one with. */
export async function getStats(req: Request, res: Response): Promise<void> {
  try {
    const { record, companions } = await _statsOf(_userId(res))
    const names: Record<string, string> = await _currentNames(Object.keys(companions))
    const players: CompanionInfo[] = Object.entries(companions).map(
      ([id, companion]: [string, Companion]) => ({
        ...companion,
        id,
        name: names[id] ?? companion.name,
      }),
    )
    handleSuccess(res, { record, players })
  } catch (err) {
    sendInternalError(res, err)
  }
}

/** POST /getPlayerStats { playerId }: another player's record, if they finished a game together. */
export async function getPlayerStats(req: Request, res: Response): Promise<void> {
  try {
    const playerId: unknown = req.body.playerId
    if (typeof playerId !== "string" || playerId === "") {
      sendError(res, "INVALID_REQUEST")
      return
    }
    const { companions } = await _statsOf(_userId(res))
    if (!Object.keys(companions).includes(playerId)) {
      sendError(res, "NOT_IN_GAME")
      return
    }
    const record: PlayerRecord = (await _statsOf(playerId)).record
    handleSuccess(res, { record })
  } catch (err) {
    sendInternalError(res, err)
  }
}

function _userId(res: Response): string {
  // As in getGamesForUser
  return isSimulated(res) ? "randId0" : res.locals.uid
}

/** The player's statistics: the saved ones, unless they finished another game since. */
async function _statsOf(userId: string): Promise<Stats> {
  const saved: Reference = _ref(constants.DATABASE_NODE_STATS).child(userId)
  const [games, before] = await Promise.all([gamesOfPlayer(userId), saved.get()])
  const finished: GameInfo[] = games
    .filter(({ status }: GameInfo) => status === ChamberStatus.gameEnded)
    .sort((a: GameInfo, b: GameInfo) => _startOf(a) - _startOf(b))
  const mark: string = _markOf(finished)
  if (before.val()?.mark === mark) {
    // The database doesn't store an empty list
    return { record: before.val().record, companions: before.val().companions ?? {} }
  }

  const stored: any[] = []
  for (let i: number = 0; i < finished.length; i += READ_BATCH_SIZE) {
    stored.push(...(await Promise.all(finished.slice(i, i + READ_BATCH_SIZE).map(_readGame))))
  }
  const found: any[] = stored.filter((game: any) => game !== null)
  const stats: Stats = countStats(userId, found)
  if (found.length === stored.length) {
    // They are right even if that fails: they are then only counted again
    await saved
      .set({ mark, ...stats })
      .catch((err: any) => console.error("Saving a player's statistics failed", err))
  } else {
    console.error("A finished game of a player's list is missing")
  }
  return stats
}

function _startOf(game: GameInfo): number {
  return game.startedAt ?? game.createdAt ?? 0
}

/** Changes whenever the finished games aren't the same: a new one, or those of a merged account. */
function _markOf(finished: GameInfo[]): string {
  const keys: string[] = finished.map((game: GameInfo) => gameKey(game.code, game)).sort()
  return createHash("sha256")
    .update([VERSION, ...keys].join("\n"))
    .digest("hex")
}

/** A finished game, or null. Finished games are archived right after their last move. */
async function _readGame(info: GameInfo): Promise<any> {
  const key: string = gameKey(info.code, info)
  if (info.archived !== true) {
    // In this order: a game that is archived in the meantime is then found in the archive
    const ongoing: any = (
      await _ref(constants.DATABASE_NODE_ONGOING_GAMES).child(info.code).get()
    ).val()
    if (ongoing !== null && gameKey(info.code, ongoing) === key) return ongoing
  }
  return (await _ref(constants.DATABASE_NODE_ARCHIVED_GAMES).child(key).get()).val()
}

/**
 * The names these players have now, by id. One who has no account any more, or no nickname, is
 * left out: their name in the last game then stays, and so do all of them if this fails.
 */
async function _currentNames(ids: string[]): Promise<Record<string, string>> {
  const names: Record<string, string> = {}
  try {
    for (let i: number = 0; i < ids.length; i += NAMES_BATCH_SIZE) {
      const { users }: GetUsersResult = await admin
        .auth()
        .getUsers(ids.slice(i, i + NAMES_BATCH_SIZE).map((uid: string) => ({ uid })))
      users.forEach((user: UserRecord) => {
        const name: string | undefined = cleanDisplayName(chosenName(user))
        if (name !== undefined) names[user.uid] = name
      })
    }
  } catch (err: any) {
    console.error("Reading the current names of players failed:", err?.code)
  }
  return names
}

function _ref(path: string): Reference {
  return admin.database().ref(path)
}
