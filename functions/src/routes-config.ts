import { Application, RequestHandler } from "express"

import { finishMerge, mergeAccounts, previewMerge, removeEmail } from "./account-merge"
import { isAuthenticatedHandler } from "./auth/authenticated"
import { displayNameHandler } from "./auth/display-name"
import { getActivePublicGames, getGamesForUser } from "./game-info-controller"
import {
  act,
  advance,
  joinGame,
  newGame,
  playAgain,
  playAgainArchived,
  playerViewsHandler,
  setGameVisibility,
  startGame,
  syncView,
  unJoinGame,
} from "./gameplay-controller"
import { gameAccessHandler, GameRoute } from "./handlers/game-access-handler"
import { gameDataHandler } from "./handlers/game-data-handler"
import { ownerOnlyHandler } from "./handlers/owner-only-handler"
import { pendingTransitionHandler } from "./handlers/pending-transition-handler"
import { verifyInGameHandler } from "./handlers/verify-in-game-handler"
import { getPlayerStats, getStats } from "./player-stats"

/**
 * Every request on a game is first answered without the game's lock if it can be (see
 * gameAccessHandler). Otherwise it takes the lock and loads the game, then applies the transition
 * whose pause is over, if any (see pending-transition.ts), and makes the player views of a game
 * from before they existed.
 */
function onGame(route?: GameRoute): RequestHandler[] {
  return [
    isAuthenticatedHandler,
    gameAccessHandler(route),
    gameDataHandler,
    pendingTransitionHandler,
    playerViewsHandler,
  ]
}

/**
 * The same handlers, with the player's name loaded right after the login check, for the routes
 * that store it. That's before the game is locked: the lock is never held while Firebase Auth
 * answers.
 *
 * @param afterName what else runs before the game is looked for.
 */
function withDisplayName(
  handlers: RequestHandler[],
  ...afterName: RequestHandler[]
): RequestHandler[] {
  const login: number = handlers.indexOf(isAuthenticatedHandler)
  return [
    ...handlers.slice(0, login + 1),
    displayNameHandler,
    ...afterName,
    ...handlers.slice(login + 1),
  ]
}

export function routesConfig(app: Application): void {
  app.post("/newGame", withDisplayName([isAuthenticatedHandler, newGame]))

  app.post("/setGameVisibility", [
    ...onGame(),
    verifyInGameHandler,
    ownerOnlyHandler,
    setGameVisibility,
  ])

  app.post("/joinGame", [...withDisplayName(onGame("joinGame")), joinGame])

  app.post("/unJoinGame", [...onGame(), verifyInGameHandler, unJoinGame])

  app.post("/startGame", [...onGame(), verifyInGameHandler, ownerOnlyHandler, startGame])

  // After a game is over. The caller's name is for the lobby they may create.
  app.post("/playAgain", [
    ...withDisplayName(onGame(), playAgainArchived),
    verifyInGameHandler,
    playAgain,
  ])

  // Every game move: the rules engine decides whose turn it is (see act)
  app.post("/action", [...onGame("action"), verifyInGameHandler, act])

  // Clients call this when a pause is over, to move the game on
  app.post("/advance", [...onGame("advance"), verifyInGameHandler, advance])

  app.post("/syncView", [...onGame(), verifyInGameHandler, syncView])

  app.post("/getGamesForSelf", [isAuthenticatedHandler, getGamesForUser])

  app.post("/getActivePublicGames", [isAuthenticatedHandler, getActivePublicGames])

  app.post("/getStats", [isAuthenticatedHandler, getStats])

  app.post("/getPlayerStats", [isAuthenticatedHandler, getPlayerStats])

  // These check the login themselves, more strictly than isAuthenticatedHandler: a merge deletes
  // an account (see account-merge.ts)
  app.post("/previewMerge", [previewMerge])
  app.post("/mergeAccounts", [mergeAccounts])
  app.post("/finishMerge", [finishMerge])
  app.post("/removeEmail", [removeEmail])
}
