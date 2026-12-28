// First, so that everything below logs through it: gives each console.warn or console.error its
// severity in the function logs, where they would otherwise all look like plain messages
import "firebase-functions/logger/compat"

// Firebase & Express.js imports
import * as cors from "cors"
import * as express from "express"
import { Express } from "express-serve-static-core"
import * as admin from "firebase-admin"
import * as functions from "firebase-functions"

import { isDevMode } from "./dev-mode"
import { wakeGame } from "./game-tasks"
import { routesConfig } from "./routes-config"

if (process.env.DEV === "true" && !isDevMode()) {
  console.warn("DEV=true is ignored outside the Firebase emulator. Authentication stays enabled.")
}

/**
 * Initialize Express API,
 * allow cross-origin requests, and
 * add JSON middleware to authenticate requests
 */
const app: Express = express()
// A browser asks permission before each API call (an OPTIONS "preflight" request) and forgets the
// answer after 5 seconds unless told how long to keep it. Browsers cap it: 2 hours in Chrome.
app.use(cors({ origin: true, maxAge: 86400 }))
app.use(express.json())

/**
 * Initialize Firebase
 */
admin.initializeApp()

/**
 * Plug API into routes
 */
routesConfig(app)

/**
 * Expose Express API as a single Cloud Function,
 * accessible via "/api/"
 *
 * Every request finishes all of its work before it responds: Cloud Functions only guarantees
 * CPU while a request is open. Requests never wait out the pauses between game phases (see
 * pending-transition.ts), so they all respond quickly.
 *
 * Runs in europe-west1, next to the Realtime Database (also europe-west1) and the players: each
 * move makes several database round trips in a row, which crossed the Atlantic from us-central1.
 * us-central1 stays until the app has switched to the europe-west1 URL, then goes.
 * No instance is kept warm (minInstances), which would be billed even when nobody plays: the
 * first request after a quiet moment waits for a cold start instead.
 */
export const api: functions.https.HttpsFunction = functions.https.onRequest(
  { region: ["europe-west1", "us-central1"] },
  app,
)

/** Closes the lobbies and archives the games that everyone left (see game-tasks.ts). */
export { wakeGame }
