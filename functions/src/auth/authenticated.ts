import { Request, Response } from "express"
import { NextFunction } from "express-serve-static-core"
import * as admin from "firebase-admin"
import { DecodedIdToken } from "firebase-admin/lib/auth"

import { DEV_UID_HEADER, isDevMode } from "../dev-mode"
import { sendError } from "../errors"

/**
 * Sets `res.locals.uid` from the verified ID token, without a call to Firebase Auth per request.
 * The routes that need the player's name load it with displayNameHandler.
 */
export async function isAuthenticatedHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (isDevMode()) {
    const devUid: string | undefined = req.header(DEV_UID_HEADER)
    if (devUid) res.locals = { ...res.locals, uid: devUid, name: devUid }
    next()
    return
  }

  const { authorization } = req.headers

  if (!authorization) {
    sendError(res, "UNAUTHENTICATED")
    return
  }

  if (!authorization.startsWith("Bearer")) {
    sendError(res, "UNAUTHENTICATED")
    return
  }

  const split: string[] = authorization.split("Bearer ")
  if (split.length !== 2) {
    sendError(res, "UNAUTHENTICATED")
    return
  }

  const token: string = split[1]

  try {
    const decodedToken: DecodedIdToken = await admin.auth().verifyIdToken(token)
    res.locals = { ...res.locals, uid: decodedToken.uid }
    next()
    return
  } catch (err: any) {
    // A warning: an expired or invalid token is the caller's problem, not a failure of the server
    console.warn(`${err.code} -  ${err.message}`)
    sendError(res, "UNAUTHENTICATED")
    return
  }
}
