// Firebase & Express.js imports
import * as cors from "cors"
import * as express from "express"
import { Express } from "express-serve-static-core"
import * as admin from "firebase-admin"
import * as functions from "firebase-functions"

// import { onSchedule } from "firebase-functions/v2/scheduler"
import { isDevMode } from "./dev-mode"
import { routesConfig } from "./routes-config"
// import { getGameData, getInactiveGameCodes } from "./handlers/game-data-handler"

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
 */
export const api: functions.https.HttpsFunction = functions.https.onRequest(app)
