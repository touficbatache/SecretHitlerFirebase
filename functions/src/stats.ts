/**
 * A player's statistics, counted from their finished games: for their profile and the
 * leaderboard. Only counts: player-stats.ts reads the games and saves the result.
 *
 * Hitler counts as a fascist, and an executed player wins or loses with their team. A game that
 * doesn't say which team the player was in isn't counted.
 */
import * as constants from "./constants"
import { Team, teamOf } from "./game-index"

export interface Score {
  won: number
  lost: number
}

/** What a player's profile shows. */
export interface PlayerRecord {
  liberal: Score
  /** Hitler's games too. */
  fascist: Score
  hitler: Score
  /** Wins in a row, up to their last game. */
  streak: number
  bestStreak: number
  /** Games they won as Hitler, by being elected Chancellor. */
  electedAsHitler: number
  /** Games they won as the President who executed Hitler. */
  executedHitler: number
  timesExecuted: number
}

/** The games of the player with one other player. */
export interface Companion {
  /** Their name in the last of those games. */
  name: string
  /** What the other player won and lost in all of them. */
  theirs: Score
  /** What both won and lost in the same team. */
  together: Score
  /** What the player won and lost against the other one. */
  against: Score
}

export interface Stats {
  record: PlayerRecord
  /** By player id. */
  companions: Record<string, Companion>
}

const noScore: () => Score = () => ({ won: 0, lost: 0 })

/** @param games the player's finished games, as stored, from the oldest to the newest. */
export function countStats(userId: string, games: readonly any[]): Stats {
  const record: PlayerRecord = {
    liberal: noScore(),
    fascist: noScore(),
    hitler: noScore(),
    streak: 0,
    bestStreak: 0,
    electedAsHitler: 0,
    executedHitler: 0,
    timesExecuted: 0,
  }
  const companions: Record<string, Companion> = {}

  for (const game of games) {
    const winner: Team | undefined = _winnerOf(game)
    const team: Team = teamOf(game, userId)
    if (winner === undefined || team === "unknown") continue

    const players: any[] = Object.values(game[constants.DATABASE_NODE_PLAYERS] ?? {})
    const player: any = players.find((p: any) => p?.[constants.DATABASE_NODE_ID] === userId)
    const isHitler: boolean = player[constants.DATABASE_NODE_ROLE] === "hitler"
    const result: keyof Score = team === winner ? "won" : "lost"

    record[team][result]++
    if (isHitler) record.hitler[result]++
    record.streak = result === "won" ? record.streak + 1 : 0
    record.bestStreak = Math.max(record.bestStreak, record.streak)
    if (player[constants.DATABASE_NODE_IS_EXECUTED] === true) record.timesExecuted++
    const ending: Ending = _endingOf(game, winner)
    if (ending === "hitlerElected" && isHitler) record.electedAsHitler++
    if (ending === "hitlerExecuted" && _lastPresidentId(game) === userId) record.executedHitler++

    for (const other of players) {
      const id: unknown = other?.[constants.DATABASE_NODE_ID]
      // An id that can't be part of a database path is a damaged game's
      if (typeof id !== "string" || !/^[^.#$/[\]]+$/.test(id) || id === userId) continue
      const theirTeam: Team = teamOf(game, id)
      if (theirTeam === "unknown") continue
      const companion: Companion = (companions[id] ??= {
        name: "",
        theirs: noScore(),
        together: noScore(),
        against: noScore(),
      })
      companion.name = String(other[constants.DATABASE_NODE_NAME] ?? companion.name)
      companion.theirs[theirTeam === winner ? "won" : "lost"]++
      companion[theirTeam === team ? "together" : "against"][result]++
    }
  }
  return { record, companions }
}

function _winnerOf(game: any): "liberal" | "fascist" | undefined {
  const winner: string | undefined = String(game[constants.DATABASE_NODE_SUB_STATUS]).split(
    "gameEnded_",
  )[1]
  return winner === "liberal" || winner === "fascist" ? winner : undefined
}

type Ending = "policies" | "hitlerElected" | "hitlerExecuted"

/** The reason isn't stored: it follows from the board, as in engine-adapter.ts. */
function _endingOf(game: any, winner: "liberal" | "fascist"): Ending {
  const enacted: number =
    game[constants.DATABASE_NODE_CHAMBER_POLICIES]?.[constants.DATABASE_NODE_BOARD]?.[winner] ?? 0
  if (enacted >= (winner === "liberal" ? 5 : 6)) return "policies"
  return winner === "liberal" ? "hitlerExecuted" : "hitlerElected"
}

/** Who was President when the game ended. */
function _lastPresidentId(game: any): unknown {
  const sessions: any[] = Object.values(game[constants.DATABASE_NODE_SESSIONS] ?? {})
  return (
    game[constants.DATABASE_NODE_CURRENT_SESSION]?.[constants.DATABASE_NODE_PRESIDENT_ID] ??
    sessions[sessions.length - 1]?.[constants.DATABASE_NODE_PRESIDENT_ID]
  )
}
