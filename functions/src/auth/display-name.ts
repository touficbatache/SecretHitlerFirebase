import { Request, Response } from "express"
import { NextFunction } from "express-serve-static-core"
import * as admin from "firebase-admin"
import { UserInfo, UserRecord } from "firebase-admin/lib/auth"

import { isDevMode } from "../dev-mode"
import { sendError, sendInternalError } from "../errors"

/**
 * Longer names are cut. The app's nickname forms stop at 10 characters, but a name set another
 * way (an older app, another sign-in method) must keep working, so this is only a safety limit.
 */
export const DISPLAY_NAME_MAX_LENGTH: number = 32

/**
 * Characters that don't show but change what players see: control characters, zero-width spaces
 * (two names could look the same) and text direction marks (they can reverse the text around the
 * name). The joiners that emojis and some scripts need are kept.
 */
const HIDDEN_CHARACTERS: RegExp = /[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu

/**
 * A player's name as it's stored in a game: without hidden characters or surrounding spaces,
 * and cut at DISPLAY_NAME_MAX_LENGTH. Returns undefined if nothing visible is left.
 */
export function cleanDisplayName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined

  // Cut by character, not by UTF-16 unit, so an emoji is never cut in half
  const cleaned: string = Array.from(name.replace(HIDDEN_CHARACTERS, "").trim())
    .slice(0, DISPLAY_NAME_MAX_LENGTH)
    .join("")
    .trim()

  // Only spaces and invisible characters (zero-width space, text direction marks...)
  if (!/[^\p{Z}\p{Cf}]/u.test(cleaned)) return undefined

  return cleaned
}

/**
 * The name the player chose for their account. Signing in with Google can put the Google account's
 * name there, often a real name the player never chose to show. So a name that is exactly Google's
 * counts as missing, and the player is asked for a nickname.
 */
export function chosenName(userRecord: UserRecord): string | undefined {
  const isGoogleName: boolean = userRecord.providerData.some(
    (provider: UserInfo) =>
      provider.providerId === "google.com" && provider.displayName === userRecord.displayName,
  )
  return isGoogleName ? undefined : userRecord.displayName
}

/** What a player without a usable name is told when they create or join a game. */
export const NAME_REQUIRED_MESSAGE: string = "Choose a nickname first"

/**
 * Loads the player's name into `res.locals.name`, for the routes that store it in a game:
 * newGame, joinGame and playAgain. It stays undefined if the player has no usable name, and those
 * routes then answer INVALID_REQUEST.
 *
 * Also sets `res.locals.hasVerifiedEmail`, from the same account: those routes answer
 * EMAIL_REQUIRED without it. The ID token isn't used for this either: right after the player
 * opens the link in the email, it still says that the email isn't verified.
 *
 * The name is read from the player's account, not from the ID token: the token keeps the name it
 * was issued with for up to an hour, so it can be missing or out of date after a rename. Reading
 * it here keeps that call to Firebase Auth out of every other request. This runs before
 * gameDataHandler, so the game isn't locked while Firebase Auth answers.
 */
export async function displayNameHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // In dev mode the name is already there: the X-Dev-Uid header, or none for a simulated request
    let name: unknown = res.locals.name
    let hasVerifiedEmail: boolean = true
    if (!isDevMode()) {
      const userRecord: UserRecord = await admin.auth().getUser(res.locals.uid)
      name = chosenName(userRecord)
      hasVerifiedEmail = userRecord.email !== undefined && userRecord.emailVerified
    }
    res.locals = { ...res.locals, name: cleanDisplayName(name), hasVerifiedEmail }
    next()
    return
  } catch (err: any) {
    if (err?.code === "auth/user-not-found") {
      // The account was deleted after its token was issued
      sendError(res, "UNAUTHENTICATED")
      return
    }
    sendInternalError(res, err)
    return
  }
}
