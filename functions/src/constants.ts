/**
 * Realtime Database Nodes
 */
/// global
export const DATABASE_NODE_ID: string = "id"

/// root
export const DATABASE_NODE_ONGOING_GAMES: string = "ongoingGames"
/**
 * Each player's last successful action, so a retry gets the same response (see /action). Kept
 * outside ongoingGames: the database rules grant clients no access to it.
 */
export const DATABASE_NODE_ACTION_RECEIPTS: string = "actionReceipts"

/** What each player may see of their game, by game code and player id (see player-views.ts). */
export const DATABASE_NODE_PLAYER_VIEWS: string = "playerViews"
/** What anyone may see of a public game that has started, by game code (see player-views.ts). */
export const DATABASE_NODE_SPECTATOR_VIEWS: string = "spectatorViews"

/** Who watches a public game, by game code and account id. The app writes it. */
export const DATABASE_NODE_WATCHERS: string = "watchers"

/** Each player's last reaction, by game code and player id. The app writes it. */
export const DATABASE_NODE_REACTIONS: string = "reactions"
/** In a player's view: which reactions they may send now. The database rules read it. */
export const DATABASE_NODE_CAN_REACT: string = "canReact"

/** Copies of old started games, by creation time and code (see game-cleanup.ts). */
export const DATABASE_NODE_ARCHIVED_GAMES: string = "archivedGames"
/** What each player and watcher may see of an archived game, by the same key and account id. */
export const DATABASE_NODE_ARCHIVED_VIEWS: string = "archivedViews"

/** What the Game history page shows, by player id (see game-index.ts). */
export const DATABASE_NODE_USER_GAMES: string = "userGames"
/** Set once the games from before `userGames` are all in it. */
export const DATABASE_NODE_USER_GAMES_FILLED: string = "migrations/userGames"

/** What each player's profile shows, by player id, until they finish another game (see player-stats.ts). */
export const DATABASE_NODE_STATS: string = "stats"

/** What each player chose on the settings page, and their nickname, by player id. The app writes it. */
export const DATABASE_NODE_USERS: string = "users"

/**
 * The last merge into each account, by player id, to finish one that stopped halfway (see
 * account-merge.ts). The database rules grant clients no access to it.
 */
export const DATABASE_NODE_ACCOUNT_MERGES: string = "accountMerges"
/**
 * When the deletion of an account was sent to Firebase Auth, by player id, until it's done (see
 * account-merge.ts). The database rules grant clients no access to it.
 */
export const DATABASE_NODE_ACCOUNT_DELETIONS: string = "accountDeletions"

/// Chamber
/** Counts the writes to the game. A game without it has no player views yet. */
export const DATABASE_NODE_REV: string = "rev"
export const DATABASE_NODE_OWNER_ID: string = "ownerId"
export const DATABASE_NODE_CREATED_AT: string = "createdAt"
export const DATABASE_NODE_STARTED_AT: string = "startedAt"
/** When the game was last written, on the server's clock. */
export const DATABASE_NODE_UPDATED_AT: string = "updatedAt"
/** Only in what is left of a lobby that was closed by itself: when, and why. */
export const DATABASE_NODE_CLOSED_AT: string = "closedAt"
export const DATABASE_NODE_CLOSED_REASON: string = "reason"
/** Only in the views of an archived game that was finished: when it ended. */
export const DATABASE_NODE_ENDED_AT: string = "endedAt"
export const DATABASE_NODE_PLAYERS: string = "players"
export const DATABASE_NODE_CONNECTED: string = "connected"
export const DATABASE_NODE_GAME_TYPE: string = "gameType"
export const DATABASE_NODE_CURRENT_SESSION: string = "currentSession"
export const DATABASE_NODE_SESSIONS: string = "sessions"
export const DATABASE_NODE_ELECTION_TRACKER: string = "electionTracker"
export const DATABASE_NODE_LAST_PRESIDENT_ID: string = "lastPresidentId"
export const DATABASE_NODE_LAST_SUCCESSFUL_PRESIDENT_ID: string = "lastSuccessfulPresidentId"
export const DATABASE_NODE_LAST_SUCCESSFUL_CHANCELLOR_ID: string = "lastSuccessfulChancellorId"
export const DATABASE_NODE_CHAMBER_POLICIES: string = "policies"
export const DATABASE_NODE_EXECUTIVE_ACTIONS: string = "executiveActions"
export const DATABASE_NODE_PRESIDENTIAL_POWER: string = "presidentialPower"
export const DATABASE_NODE_SPECIAL_ELECTION_PLAYER: string = "specialElectionPlayer"
export const DATABASE_NODE_SETTINGS: string = "settings"
export const DATABASE_NODE_STATUS: string = "status"
export const DATABASE_NODE_SUB_STATUS: string = "subStatus"
export const DATABASE_NODE_PENDING_TRANSITION: string = "pendingTransition"
/** In a finished game, the code of the lobby its players made to play again (see playAgain). */
export const DATABASE_NODE_NEXT_GAME_CODE: string = "nextGameCode"
/** In that lobby, the key of the finished game (see gameKey). */
export const DATABASE_NODE_PREVIOUS_GAME: string = "previousGame"

/// Player
export const DATABASE_NODE_NAME: string = "name"
export const DATABASE_NODE_ROLE: string = "role"
export const DATABASE_NODE_ASSET_REFERENCE: string = "assetReference"
export const DATABASE_NODE_IS_EXECUTED: string = "isExecuted"
export const DATABASE_NODE_IS_INVESTIGATED: string = "isInvestigated"

/// Session
export const DATABASE_NODE_PRESIDENT_ID: string = "presidentId"
export const DATABASE_NODE_CHANCELLOR_ID: string = "chancellorId"
export const DATABASE_NODE_IS_SPECIAL_ELECTION: string = "isSpecialElection"
export const DATABASE_NODE_VOTES: string = "votes"
export const DATABASE_NODE_PRESIDENT_POLICIES: string = "presidentPolicies"
export const DATABASE_NODE_CHANCELLOR_POLICIES: string = "chancellorPolicies"
export const DATABASE_NODE_ENACTED_POLICY: string = "enactedPolicy"
export const DATABASE_NODE_HAS_SUCCEEDED: string = "hasSucceeded"
export const DATABASE_NODE_IS_VETO_REFUSED: string = "isVetoRefused"
export const DATABASE_NODE_BEING_INVESTIGATED_PLAYER_ID: string = "beingInvestigatedPlayerId"
export const DATABASE_NODE_EXECUTED_PLAYER_ID: string = "executedPlayerId"
export const DATABASE_NODE_POLICY_PEEK_THREE_POLICIES: string = "policyPeekThreePolicies"
export const DATABASE_NODE_ENACTMENT_BY_FRUSTRATED_POPULACE: string =
  "enactmentByFrustratedPopulace"

/// Policies
export const DATABASE_NODE_DRAW_PILE: string = "drawPile"
export const DATABASE_NODE_DISCARD_PILE: string = "discardPile"
export const DATABASE_NODE_BOARD: string = "board"
export const DATABASE_NODE_LIBERAL: string = "liberal"
export const DATABASE_NODE_FASCIST: string = "fascist"

/// Settings
export const DATABASE_NODE_HIDE_PICS_GAME_INFO: string = "hidePicsGameInfo"
export const DATABASE_NODE_SKIP_LONG_INTRO: string = "skipLongIntro"
export const DATABASE_NODE_VISIBILITY: string = "visibility"

/**
 * POST request constants
 */
export const REQUEST_HIDE_PICS_GAME_INFO: string = "hidePicsGameInfo"
export const REQUEST_SKIP_LONG_INTRO: string = "skipLongIntro"
export const REQUEST_VISIBILITY: string = "visibility"
