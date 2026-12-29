/**
 * What each player may see of a game, ready to store: one node per player, that only this player
 * can read (`playerViews/<code>/<uid>`, see database.rules.json). The full game stays in
 * `ongoingGames/<code>`.
 *
 * The rules engine decides what a player may know (`viewFor`). This only adds the public facts
 * the rules don't cover (names, settings...), in the same field names as the game node wherever
 * the meaning is the same. A picture names its player's role, so it follows the role: it's only
 * in the views of the players who know it.
 *
 * A public game also has one view for everyone who watches it (`spectatorViews/<code>`).
 *
 * Once a game is archived, its views are kept in `archivedViews/<key>/<uid>`: each player's own, and
 * a copy of the spectators' for each account that watched it.
 */
import * as constants from "./constants"
import { PlayerInfo, PlayerView, Policy, PublicSession, Role, rules, viewFor } from "./engine"
import { csv, hasStarted, phaseFields, toEngineState } from "./engine-adapter"
import { gameKey } from "./game-index"
import { ChamberStatus, GameVisibility } from "./objects"

/**
 * Who a spectator is for the rules engine, which compares ids: nobody. Player ids are keys in the
 * database, and a key can't have a "#", so this is never a player's id. It must not be undefined
 * either: that would match a government that has no chancellor yet.
 */
const SPECTATOR_ID: string = "#spectator"

/** To raise when the format changes in a way that apps already open can't read. */
export const PLAYER_VIEW_SCHEMA: number = 1

/** The facts about a game that every player may know, and that the rules engine doesn't have. */
interface Table {
  /** The game's key once it's archived, for the app to find it there. Undefined in some tests. */
  key: string | undefined
  rev: number
  ownerId: string
  visibility: string
  status: string
  gameType?: string
  startedAt?: number
  settings?: Record<string, unknown>
  pendingTransition?: Record<string, unknown>
  /**
   * The lobby where this game's players play again. Only for them: it's a private game, so a
   * spectator's view must never have this (see spectatorView).
   */
  nextGameCode?: string
  names: Record<string, string>
  /** Secret: only for the players whose role the viewer knows. */
  pictures: Record<string, string>
}

type StoredView = Record<string, unknown>

/**
 * Every player's view of a game, by player id. `game` is the game as `getGameData` returns it.
 */
export function playerViews(game: any, gameCode?: string): Record<string, StoredView> {
  const players: any[] = game[constants.DATABASE_NODE_PLAYERS] ?? []
  const table: Table = _table(game, players, gameCode)
  const ids: string[] = players.map((player: any) => player[constants.DATABASE_NODE_ID])

  if (!hasStarted(game)) {
    const lobby: StoredView = _stored({
      ..._tableFields(table),
      [constants.DATABASE_NODE_STATUS]: table.status,
      [constants.DATABASE_NODE_PLAYERS]: ids.map((id: string) => ({
        [constants.DATABASE_NODE_ID]: id,
        [constants.DATABASE_NODE_NAME]: table.names[id],
      })),
    })
    return Object.fromEntries(ids.map((id: string) => [id, lobby]))
  }

  const state: ReturnType<typeof toEngineState> = toEngineState(game)
  return Object.fromEntries(ids.map((id: string) => [id, _encode(viewFor(state, id), table)]))
}

/**
 * What anyone may see of a public game that has started: the players' view without anything that
 * only some of them know. Null for any other game, to store as is: that removes the view.
 *
 * Part of every write to a game, so it never throws: at worst nobody can watch, but the players
 * can still play.
 */
export function spectatorView(game: any, gameCode?: string): StoredView | null {
  if (game[constants.DATABASE_NODE_VISIBILITY] !== GameVisibility.PUBLIC || !hasStarted(game)) {
    return null
  }
  try {
    const table: Table = _table(game, game[constants.DATABASE_NODE_PLAYERS] ?? [], gameCode)
    return _encode(viewFor(toEngineState(game), SPECTATOR_ID), {
      ...table,
      nextGameCode: undefined,
    })
  } catch (err: any) {
    console.error("Making a spectator view failed", err)
    return null
  }
}

/**
 * What is kept of these views once the game is archived, by account id. A game that stopped before
 * its end still hides from each player what they didn't know.
 *
 * Never throws: a damaged game is archived without views, and can't be opened.
 *
 * @param watchers the accounts that watched the game. They get nothing if it isn't public.
 */
export function archivedViews(
  game: any,
  gameCode: string,
  watchers: string[],
): Record<string, StoredView> {
  try {
    const forWatchers: StoredView | null = spectatorView(game, gameCode)
    const views: Record<string, StoredView> = {
      ...(forWatchers !== null
        ? Object.fromEntries(watchers.map((id: string) => [id, forWatchers]))
        : {}),
      // After the watchers: a player may have watched their own game
      ...playerViews(game, gameCode),
    }
    const isOver: boolean =
      game[constants.DATABASE_NODE_STATUS] === ChamberStatus[ChamberStatus.gameEnded]
    return Object.fromEntries(
      Object.entries(views)
        // A damaged game may have ids that can't be part of a database path
        .filter(([id]: [string, StoredView]) => /^[^.#$/[\]]+$/.test(id))
        .map(([id, view]: [string, StoredView]) => [
          id,
          _stored({
            ...view,
            // Nothing moves an archived game on
            [constants.DATABASE_NODE_PENDING_TRANSITION]: undefined,
            [constants.DATABASE_NODE_CAN_REACT]: undefined,
            [constants.DATABASE_NODE_ENDED_AT]: isOver
              ? game[constants.DATABASE_NODE_UPDATED_AT]
              : undefined,
          }),
        ]),
    )
  } catch (err: any) {
    console.error("Making the views of an archived game failed", err)
    return {}
  }
}

function _table(game: any, players: any[], gameCode: string | undefined): Table {
  const byId: (field: string) => Record<string, string> = (field: string) =>
    Object.fromEntries(
      players.map((player: any) => [player[constants.DATABASE_NODE_ID], player[field]]),
    )
  return {
    key: gameCode === undefined ? undefined : gameKey(gameCode, game),
    rev: game[constants.DATABASE_NODE_REV] ?? 0,
    ownerId: game[constants.DATABASE_NODE_OWNER_ID],
    visibility: game[constants.DATABASE_NODE_VISIBILITY],
    status: game[constants.DATABASE_NODE_STATUS],
    gameType: game[constants.DATABASE_NODE_GAME_TYPE],
    startedAt: game[constants.DATABASE_NODE_STARTED_AT],
    settings: game[constants.DATABASE_NODE_SETTINGS],
    pendingTransition: game[constants.DATABASE_NODE_PENDING_TRANSITION],
    nextGameCode: game[constants.DATABASE_NODE_NEXT_GAME_CODE],
    names: byId(constants.DATABASE_NODE_NAME),
    pictures: byId(constants.DATABASE_NODE_ASSET_REFERENCE),
  }
}

function _tableFields(table: Table): StoredView {
  return {
    schema: PLAYER_VIEW_SCHEMA,
    key: table.key,
    [constants.DATABASE_NODE_REV]: table.rev,
    [constants.DATABASE_NODE_OWNER_ID]: table.ownerId,
    [constants.DATABASE_NODE_VISIBILITY]: table.visibility,
    [constants.DATABASE_NODE_GAME_TYPE]: table.gameType,
    [constants.DATABASE_NODE_STARTED_AT]: table.startedAt,
    [constants.DATABASE_NODE_SETTINGS]: table.settings,
    [constants.DATABASE_NODE_PENDING_TRANSITION]: table.pendingTransition,
    [constants.DATABASE_NODE_NEXT_GAME_CODE]: table.nextGameCode,
  }
}

/** Takes the engine's view and never its state, so nothing the view leaves out can get in. */
function _encode(view: PlayerView, table: Table): StoredView {
  return _stored({
    ..._tableFields(table),
    ...phaseFields(view.phase),
    [constants.DATABASE_NODE_PLAYERS]: view.players.map((player: PlayerInfo) =>
      _player(player, view, table),
    ),
    // The pictures dealt in this game, for the "Game info" window. Sorted, so that the order
    // doesn't tell who has which.
    pictures: Object.values(table.pictures)
      .filter((picture: string | undefined) => picture !== undefined)
      .sort(),
    [constants.DATABASE_NODE_EXECUTIVE_ACTIONS]: Object.fromEntries(Object.entries(view.powers)),
    [constants.DATABASE_NODE_ELECTION_TRACKER]: view.electionTracker,
    [constants.DATABASE_NODE_LAST_SUCCESSFUL_PRESIDENT_ID]: view.termLimits.presidentId,
    [constants.DATABASE_NODE_LAST_SUCCESSFUL_CHANCELLOR_ID]: view.termLimits.chancellorId,
    [constants.DATABASE_NODE_CHAMBER_POLICIES]: {
      [constants.DATABASE_NODE_BOARD]: view.board,
      drawPileCount: view.drawPileCount,
      discardPileCount: view.discardPileCount,
    },
    [constants.DATABASE_NODE_CURRENT_SESSION]: view.session && _session(view.session),
    [constants.DATABASE_NODE_SPECIAL_ELECTION_PLAYER]: view.session?.specialElectionPresidentId,
    [constants.DATABASE_NODE_CAN_REACT]: _canReact(view),
    // What only this player knows
    ownVote: view.ownVote,
    hand: csv(view.hand as Policy[] | undefined),
    peekedPolicies: csv(view.peekedPolicies),
  })
}

/**
 * Which reactions this player may send now: all of them, only those of an executed player, or none.
 * The government sends none from the draw to the enactment: "I had no choice!" would tell what they
 * drew. Players write their reactions in the database themselves, and its rules read this.
 */
function _canReact(view: PlayerView): "all" | "executed" | undefined {
  const id: string | undefined = view.you?.id
  if (id === undefined || ["intro", "gameOver"].includes(view.phase.name)) return undefined

  const isLegislating: boolean = [
    "presidentDiscard",
    "chancellorDiscard",
    "vetoRequested",
  ].includes(view.phase.name)
  if (isLegislating && [view.session?.presidentId, view.session?.chancellorId].includes(id)) {
    return undefined
  }
  const isAlive: boolean = view.players.some((p: PlayerInfo) => p.id === id && p.isAlive)
  return isAlive ? "all" : "executed"
}

function _player(player: PlayerInfo, view: PlayerView, table: Table): StoredView {
  const role: Role | undefined = player.role
  return {
    [constants.DATABASE_NODE_ID]: player.id,
    [constants.DATABASE_NODE_NAME]: table.names[player.id],
    [constants.DATABASE_NODE_IS_EXECUTED]: player.isAlive ? undefined : true,
    [constants.DATABASE_NODE_IS_INVESTIGATED]: player.wasInvestigated ? true : undefined,
    [constants.DATABASE_NODE_ROLE]: role,
    [constants.DATABASE_NODE_ASSET_REFERENCE]:
      role === undefined ? undefined : table.pictures[player.id],
    membership: role === undefined ? player.team : rules.teamOf(role),
  }
}

function _session(session: PublicSession): StoredView {
  return {
    [constants.DATABASE_NODE_PRESIDENT_ID]: session.presidentId,
    [constants.DATABASE_NODE_IS_SPECIAL_ELECTION]: session.isSpecialElection,
    [constants.DATABASE_NODE_CHANCELLOR_ID]: session.chancellorId,
    // Who has voted. How they voted is in `votes`, once everyone has.
    voted: Object.fromEntries(session.voted.map((id: string) => [id, true])),
    [constants.DATABASE_NODE_VOTES]: session.votes,
    [constants.DATABASE_NODE_HAS_SUCCEEDED]: session.passed,
    [constants.DATABASE_NODE_IS_VETO_REFUSED]: session.vetoRefused,
    [constants.DATABASE_NODE_ENACTED_POLICY]: session.enactedPolicy,
    [constants.DATABASE_NODE_BEING_INVESTIGATED_PLAYER_ID]: session.investigatedId,
    [constants.DATABASE_NODE_EXECUTED_PLAYER_ID]: session.executedId,
  }
}

/** The value as the database gives it back: nothing undefined, null or empty, at any depth. */
function _stored<T>(value: T): T {
  return (_withoutEmpty(value) ?? {}) as T
}

function _withoutEmpty(value: unknown): unknown {
  if (value === null || value === undefined) return undefined
  if (typeof value !== "object") return value
  if (Array.isArray(value)) return value.length > 0 ? value.map(_withoutEmpty) : undefined
  const entries: [string, unknown][] = Object.entries(value)
    .map(([key, child]: [string, unknown]): [string, unknown] => [key, _withoutEmpty(child)])
    .filter(([, child]: [string, unknown]) => child !== undefined)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}
