/**
 * Puts the two accounts of one player together. "This account" is the one signed in to the app: it
 * has a phone number. "The other account" is the one that already has the email the player wants
 * to add. The app proves it holds both by sending a recent ID token of each.
 *
 * - /previewMerge says what would happen, and changes nothing.
 * - /mergeAccounts gives the other account's games to this one, then deletes the other account. If
 *   both were in the same game, that isn't possible, because one person can't be two of its
 *   players: the player can only choose which account to keep.
 * - /finishMerge gives this account the other one's email, already verified, and the password that
 *   the player chose. The app can't do it: Firebase refuses to add an email that isn't verified yet
 *   to an account ("email enumeration protection"), which the emulator doesn't do.
 * - /removeEmail takes the email off an account that isn't the player's, so that they can have it.
 *   Firebase leaves it on the account when the app takes the password off.
 *
 * A request can stop anywhere, and sending the same one again finishes the job. The order of the
 * steps is what makes that true, so change it with care: everything is saved in one write before
 * an account is deleted, and `accountMerges` remembers whose account that was. `accountDeletions`
 * says which account is about to go, so that the one meant to stay is never deleted too.
 *
 * Tokens, emails, passwords and player ids are never logged.
 */
import { createHash } from "crypto"

import { Request, Response } from "express"
import * as admin from "firebase-admin"
import { DecodedIdToken, DeleteUsersResult, UserInfo, UserRecord } from "firebase-admin/lib/auth"

import { bearerToken } from "./auth/authenticated"
import * as constants from "./constants"
import { ErrorCode, sendError, sendInternalError } from "./errors"
import { neverStarted } from "./game-cleanup"
import { GAME_CREATIONS_NODE, GAME_PROBES_NODE } from "./game-creation"
import { gameKey, gamesOfPlayer, isIndexFilled, playerIds } from "./game-index"
import { closeLobby } from "./game-store"
import { decodeGameData } from "./handlers/game-data-handler"
import {
  acquireGameLock,
  assertLockHeld,
  GameLock,
  GameLockContext,
  releaseGameLock,
} from "./handlers/game-lock"
import { ChamberStatus } from "./objects"
import { handleSuccess } from "./utils"

import DataSnapshot = admin.database.DataSnapshot
import Reference = admin.database.Reference

/** How recent the sign-in to each account must be: a token alone can come from an old session. */
export const RECENT_SIGN_IN_MS: number = 10 * 60 * 1000

/**
 * An unfinished game stops a merge until nobody has touched it for this long. It can't be left
 * once it has started, so without this a game that everyone gave up on would block its players.
 */
export const QUIET_GAME_MS: number = 24 * 60 * 60 * 1000

/** How long after a merge its email can still be marked as verified. */
export const MERGE_RECORD_MS: number = 24 * 60 * 60 * 1000

/**
 * How long a deletion sent to Firebase Auth may still go through, well after the locks expired. The
 * SDK gives up after 6 minutes at most: 5 tries of 25 seconds, and up to a minute between them.
 */
export const DELETION_MAX_MS: number = 10 * 60 * 1000

/** Both histories in this account, or only this account, or only the other one. */
type Keep = "both" | "this" | "other"
const KEEP: unknown[] = ["both", "this", "other"]

/** The last merge into an account, stored under its id in `accountMerges`. */
interface MergeRecord {
  /** The id of the other account. */
  from: string
  keep: Keep
  emailHash: string
  emailVerified: boolean
  createdAt: number
}

/** The games of one account. */
interface AccountGames {
  /** Each game's key in the Game history (see game-index.ts). */
  keys: string[]
  /** The keys of those still in ongoingGames, finished or not. */
  ongoingKeys: string[]
  /** The keys of the lobbies that never started. Nothing was played in them. */
  lobbyKeys: string[]
  /** For each game still being played, when it won't count as such if nobody touches it. */
  blockedUntil: number[]
}

/** Ends the request with this error. */
class Refusal extends Error {
  constructor(readonly code: ErrorCode) {
    super(code)
  }
}

/** The other account's token was real, but the account is gone. */
class OtherAccountDeleted extends Refusal {
  constructor() {
    super("OTHER_ACCOUNT_UNPROVEN")
  }
}

/** POST /previewMerge { otherToken }: what a merge would do. Changes no account and no game. */
export async function previewMerge(req: Request, res: Response): Promise<void> {
  try {
    const account: UserRecord = await _proveThisAccount(bearerToken(req))
    const other: UserRecord = await _proveOtherAccount(req.body.otherToken)
    if (account.uid === other.uid) throw new Refusal("INVALID_REQUEST")

    const [games, otherGames] = await _gamesOfBoth(account.uid, other.uid)
    const sharedGames: number = _sharedKeys(games, otherGames).length
    const blockedUntil: number[] = _blockingGames(games, otherGames, "both")
    handleSuccess(res, {
      outcome:
        blockedUntil.length > 0 ? "unfinishedGame" : sharedGames > 0 ? "sharedGame" : "merge",
      sharedGames,
      thisAccount: { games: games.keys.length, unfinishedGames: games.blockedUntil.length },
      otherAccount: {
        games: otherGames.keys.length,
        unfinishedGames: otherGames.blockedUntil.length,
      },
      ...(blockedUntil.length > 0 ? { availableAt: Math.max(...blockedUntil) } : {}),
    })
  } catch (err: any) {
    _sendFailure(res, err)
  }
}

/** POST /mergeAccounts { otherToken, keep }: see the top of this file. */
export async function mergeAccounts(req: Request, res: Response): Promise<void> {
  try {
    const token: string | undefined = bearerToken(req)
    const { otherToken, keep } = req.body

    // Only to know which locks to take: whether the accounts still exist is checked under them
    const uid: string = await _uidOf(token, "UNAUTHENTICATED")
    if (!KEEP.includes(keep)) throw new Refusal("INVALID_REQUEST")
    const otherUid: string = await _uidOf(otherToken, "OTHER_ACCOUNT_UNPROVEN")
    if (uid === otherUid) throw new Refusal("INVALID_REQUEST")

    await _withLocks([uid, otherUid], (locks: GameLockContext[]) =>
      _merge(locks, token, otherToken, uid, otherUid, keep),
    )
    handleSuccess(res, {})
  } catch (err: any) {
    _sendFailure(res, err)
  }
}

/**
 * POST /finishMerge { email?, password? }: with both, gives this account the email of the one merged
 * into it, if it was verified there. Firebase then ends the sessions of the account: the app signs in
 * again. Without them, only marks the email that the account already has as verified, if it is that
 * one. Answers whether the account's email is verified.
 */
export async function finishMerge(req: Request, res: Response): Promise<void> {
  try {
    const { account, decoded } = await _signedIn(bearerToken(req))
    const { email, password } = req.body ?? {}
    const recordRef: Reference = _ref(`${constants.DATABASE_NODE_ACCOUNT_MERGES}/${account.uid}`)
    const record: MergeRecord | null = (await recordRef.get()).val()
    const isProven: (email: string | undefined) => boolean = (email?: string) =>
      record !== null &&
      record.emailVerified &&
      Date.now() - record.createdAt <= MERGE_RECORD_MS &&
      record.emailHash === _emailHash(email)

    if (email !== undefined && !account.emailVerified) {
      if (typeof email !== "string" || typeof password !== "string") {
        throw new Refusal("INVALID_REQUEST")
      }
      // It becomes a way to sign in
      if (!_isRecent(decoded)) throw new Refusal("RECENT_SIGN_IN_REQUIRED")
      const isAdded: boolean = isProven(email) && (await _addEmail(account.uid, email, password))
      // Last, so that the same request can be sent again
      if (isAdded) await recordRef.remove()
      handleSuccess(res, { emailVerified: isAdded })
      return
    }

    if (!isProven(account.email)) {
      handleSuccess(res, { emailVerified: account.emailVerified })
      return
    }

    // First, so that each merge gives one try
    await recordRef.remove()
    await admin.auth().updateUser(account.uid, { emailVerified: true })
    // The email may have changed since it was compared: the new one was never verified
    let updated: UserRecord = await admin.auth().getUser(account.uid)
    if (!isProven(updated.email)) {
      updated = await admin.auth().updateUser(account.uid, { emailVerified: false })
    }
    handleSuccess(res, { emailVerified: updated.emailVerified })
  } catch (err: any) {
    _sendFailure(res, err)
  }
}

/**
 * POST /removeEmail: takes the email and its password off the account of this token, which keeps its
 * phone number to sign in with, and its session. Answers whether it has no email any more: one that
 * also opens with Google keeps it. Can be sent again.
 */
export async function removeEmail(req: Request, res: Response): Promise<void> {
  try {
    const { account } = await _signedIn(bearerToken(req))
    if (!account.phoneNumber) throw new Refusal("PHONE_REQUIRED")
    if (account.providerData.some(({ providerId }: UserInfo) => providerId === "google.com")) {
      handleSuccess(res, { removed: false })
      return
    }
    if (account.email !== undefined) await _takeEmailOff(account.uid)
    handleSuccess(res, { removed: true })
  } catch (err: any) {
    _sendFailure(res, err)
  }
}

/** The Admin SDK can't remove an email, only change it: this is the request it would send. */
async function _takeEmailOff(uid: string): Promise<void> {
  const emulator: string | undefined = process.env.FIREBASE_AUTH_EMULATOR_HOST
  const host: string = emulator
    ? `http://${emulator}/identitytoolkit.googleapis.com`
    : "https://identitytoolkit.googleapis.com"
  const token: string = emulator
    ? "owner"
    : (await admin.credential.applicationDefault().getAccessToken()).access_token
  const project: string | undefined = admin.app().options.projectId ?? process.env.GCLOUD_PROJECT
  const answer: globalThis.Response = await fetch(
    `${host}/v1/projects/${project}/accounts:update`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        localId: uid,
        deleteAttribute: ["EMAIL"],
        deleteProvider: ["password"],
        // This mark would stay, for the next email
        emailVerified: false,
      }),
    },
  )
  if (!answer.ok) throw new Error(`Taking an email off an account failed: ${answer.status}`)
}

/** Gives this account a verified email and its password. Answers false if another account has it. */
async function _addEmail(uid: string, email: string, password: string): Promise<boolean> {
  try {
    await admin.auth().updateUser(uid, { email, password, emailVerified: true })
    return true
  } catch (err: any) {
    if (err?.code === "auth/email-already-exists") return false
    if (["auth/invalid-email", "auth/invalid-password"].includes(err?.code)) {
      throw new Refusal("INVALID_REQUEST")
    }
    throw err
  }
}

/// Proof of both accounts

/** The id in a token, without checking that the account still exists or that it's still signed in. */
async function _uidOf(token: unknown, refusal: ErrorCode): Promise<string> {
  try {
    return (await admin.auth().verifyIdToken(token as string)).uid
  } catch (err: any) {
    console.warn("A token was refused:", err?.code)
    throw new Refusal(refusal)
  }
}

/** The account that sends the request, as it is now. */
async function _signedIn(
  token: string | undefined,
): Promise<{ account: UserRecord; decoded: DecodedIdToken }> {
  try {
    // `true` also refuses a session that was ended, and an account that was deleted
    const decoded: DecodedIdToken = await admin.auth().verifyIdToken(token as string, true)
    return { account: await admin.auth().getUser(decoded.uid), decoded }
  } catch (err: any) {
    console.warn("A token was refused:", err?.code)
    throw new Refusal("UNAUTHENTICATED")
  }
}

/** This account, if it can absorb another one. */
async function _proveThisAccount(token: string | undefined): Promise<UserRecord> {
  const { account, decoded } = await _signedIn(token)
  if (!account.phoneNumber) throw new Refusal("PHONE_REQUIRED")
  if (!_isRecent(decoded)) throw new Refusal("RECENT_SIGN_IN_REQUIRED")
  return account
}

/** The other account, if the player has just signed in to it by email or with Google. */
async function _proveOtherAccount(token: unknown): Promise<UserRecord> {
  let account: UserRecord
  let decoded: DecodedIdToken
  try {
    decoded = await admin.auth().verifyIdToken(token as string, true)
    account = await admin.auth().getUser(decoded.uid)
  } catch (err: any) {
    console.warn("The other account's token was refused:", err?.code)
    if (err?.code === "auth/user-not-found") throw new OtherAccountDeleted()
    throw new Refusal("OTHER_ACCOUNT_UNPROVEN")
  }
  const provider: string = decoded.firebase.sign_in_provider
  if (!["password", "google.com"].includes(provider) || !_isRecent(decoded)) {
    throw new Refusal("OTHER_ACCOUNT_UNPROVEN")
  }
  return account
}

function _isRecent(decoded: DecodedIdToken): boolean {
  // auth_time is in seconds
  return Date.now() - decoded.auth_time * 1000 <= RECENT_SIGN_IN_MS
}

/// Merging

/**
 * Runs while holding the locks of both accounts. The accounts are proven here and not before: of
 * two requests that overlap, the second one always sees which account the first one deleted, so
 * they can't delete both. A deletion that is still on its way when the locks expire leaves a mark
 * for that (see _deleteAccount).
 */
async function _merge(
  locks: GameLockContext[],
  token: string | undefined,
  otherToken: unknown,
  uid: string,
  otherUid: string,
  keep: Keep,
): Promise<void> {
  // Read before the proof: the mark goes once the account is deleted, and the proof then sees that
  const isKeptOneLeaving: boolean = await _isBeingDeleted(keep === "other" ? otherUid : uid)
  await _proveThisAccount(token)
  let other: UserRecord
  try {
    other = await _proveOtherAccount(otherToken)
  } catch (err: any) {
    // An earlier try of this same request may have stopped after deleting the other account
    if (!(err instanceof OtherAccountDeleted) || !(await _wasMerged(uid, otherUid, keep))) throw err
    await _removeLeftovers(otherUid)
    return
  }
  // An earlier request with the opposite choice may still delete the account to keep
  if (isKeptOneLeaving) throw new Refusal("GAME_BUSY")

  const [games, otherGames] = await _finishedGamesOfBoth(uid, otherUid, keep)
  const isShared: boolean = _sharedKeys(games, otherGames).length > 0

  if (keep === "both") {
    if (isShared) throw new Refusal("SHARED_GAME")
    await _moveEverything(locks, uid, other, otherGames)
    // The other account may have started a game in the meantime. The next try moves it. This can't
    // see a /joinGame that has checked the account and waits for a busy lobby (LOCK_MAX_WAIT_MS at
    // most): the lobby then gets a player whose account is gone.
    if ((await _gameKeys(otherUid)).length > 0) throw new Refusal("GAME_BUSY")
    await _deleteAccount(locks, otherUid)
    return
  }

  // Without a shared game, nothing has to be lost: "both" is the way
  if (!isShared) throw new Refusal("INVALID_REQUEST")

  if (keep === "this") {
    locks.forEach(assertLockHeld)
    await _ref(`${constants.DATABASE_NODE_ACCOUNT_MERGES}/${uid}`).set(_record(other, keep))
  }
  // Again, as late as possible: either account may have started a game in the meantime
  await _finishedGamesOfBoth(uid, otherUid, keep)
  await _deleteAccount(locks, keep === "this" ? otherUid : uid)
}

/** Whether this account already absorbed the other one, with the same choice. */
async function _wasMerged(uid: string, otherUid: string, keep: Keep): Promise<boolean> {
  const record: MergeRecord | null = (
    await _ref(`${constants.DATABASE_NODE_ACCOUNT_MERGES}/${uid}`).get()
  ).val()
  return record?.from === otherUid && record.keep === keep
}

/**
 * Gives this account everything the other one has, in one atomic write: its games, its place in
 * them, and the settings this account hasn't chosen.
 *
 * @param otherGames the other account's games. Those in ongoingGames are locked meanwhile.
 */
async function _moveEverything(
  accountLocks: GameLockContext[],
  uid: string,
  other: UserRecord,
  { ongoingKeys, lobbyKeys }: AccountGames,
): Promise<void> {
  await _withLocks(ongoingKeys.map(_codeOf), async (gameLocks: GameLockContext[]) => {
    for (const key of lobbyKeys) {
      await _closeIfShared(gameLocks[ongoingKeys.indexOf(key)], key, uid)
    }
    // Read again now that nothing else can change these games
    const [entries, settings, otherSettings] = await Promise.all([
      _ref(`${constants.DATABASE_NODE_USER_GAMES}/${other.uid}`).get(),
      _ref(_settingsPath(uid)).get(),
      _ref(_settingsPath(other.uid)).get(),
    ])
    const changes: Record<string, unknown> = {
      ..._accountNodes(other.uid),
      [`${constants.DATABASE_NODE_ACCOUNT_MERGES}/${uid}`]: _record(other, "both"),
    }
    for (const [name, value] of Object.entries(otherSettings.val() ?? {})) {
      if (!settings.hasChild(name)) changes[`${_settingsPath(uid)}/${name}`] = value
    }
    // One by one, and not the whole list: a game that isn't in it yet must stay there to be seen
    for (const [key, entry] of Object.entries(entries.val() ?? {})) {
      changes[`${constants.DATABASE_NODE_USER_GAMES}/${other.uid}/${key}`] = null
      changes[`${constants.DATABASE_NODE_USER_GAMES}/${uid}/${key}`] = entry
    }
    const gameChanges: Record<string, unknown>[] = await Promise.all(
      Object.keys(entries.val() ?? {}).map((key: string) =>
        _gameChanges(key, ongoingKeys.includes(key), other.uid, uid),
      ),
    )
    Object.assign(changes, ...gameChanges)

    for (const lock of [...accountLocks, ...gameLocks]) assertLockHeld(lock)
    await admin.database().ref().update(changes)
  })
}

/**
 * Closes a lobby of the other account if this one is in it too, and nobody has touched it for a day.
 * One person can't be two of its players, and there is nothing to keep: the cleanup of old games
 * would close it as well. If it has changed since it was listed, _gameChanges refuses it.
 */
async function _closeIfShared(lock: GameLockContext, key: string, uid: string): Promise<void> {
  const game: any = (await _ongoingGame(key))?.val()
  if (
    game !== undefined &&
    neverStarted(game) &&
    _blockedUntil(game) === undefined &&
    _hasPlayer(game, uid)
  ) {
    await closeLobby(lock, lock.gameCode, decodeGameData(game))
  }
}

/** The writes that put `to` in the place of `from` in one game, wherever that game is stored. */
async function _gameChanges(
  key: string,
  isLocked: boolean,
  from: string,
  to: string,
): Promise<Record<string, unknown>> {
  const code: string = _codeOf(key)
  // In this order: a game that was archived in the meantime is then found in the archive
  const ongoing: DataSnapshot | undefined = await _ongoingGame(key)
  const archivedPath: string = `${constants.DATABASE_NODE_ARCHIVED_GAMES}/${key}`
  const archived: DataSnapshot = await _ref(archivedPath).get()

  if (ongoing !== undefined) {
    // Started since the games were listed
    if (!isLocked) throw new Refusal("GAME_BUSY")
    if (_blockedUntil(ongoing.val()) !== undefined) throw new Refusal("UNFINISHED_GAME")
  }
  if ([ongoing, archived].some((game?: DataSnapshot) => _hasPlayer(game?.val(), to))) {
    throw new Refusal("SHARED_GAME")
  }

  const paths: string[] = [
    ...(ongoing !== undefined
      ? [
          `${constants.DATABASE_NODE_ONGOING_GAMES}/${code}`,
          `${constants.DATABASE_NODE_PLAYER_VIEWS}/${code}`,
          `${constants.DATABASE_NODE_SPECTATOR_VIEWS}/${code}`,
          `${constants.DATABASE_NODE_ACTION_RECEIPTS}/${code}`,
        ]
      : []),
    archivedPath,
    `${constants.DATABASE_NODE_ARCHIVED_VIEWS}/${key}`,
  ]
  const changes: Record<string, unknown>[] = await Promise.all(
    paths.map(async (path: string) =>
      // exportVal() keeps the priorities, which val() leaves out
      renamedPaths(path, (await _ref(path).get()).exportVal(), from, to),
    ),
  )
  // The saved statistics of everyone in the game name the old account: they are counted again
  const players: string[] = [ongoing, archived].flatMap((game?: DataSnapshot) =>
    playerIds(game?.val() ?? {}),
  )
  const statsChanges: Record<string, null> = Object.fromEntries(
    players.map((id: string) => [`${constants.DATABASE_NODE_STATS}/${id}`, null]),
  )
  return Object.assign(statsChanges, ...changes)
}

/**
 * The writes, by path, that put the id `to` everywhere the id `from` is in `value`: as a value, or
 * as a key. Only those paths: everything else stays exactly as it is, the order of the players and
 * what changes at the same moment included. It knows nothing about the format of a game, so it
 * works for old games and for fields added later.
 *
 * @param path where `value` is stored.
 * @param value as exportVal() returns it: a value with a priority is `{ .value, .priority }`.
 */
export function renamedPaths(
  path: string,
  value: any,
  from: string,
  to: string,
): Record<string, unknown> {
  if (value === from || value?.[".value"] === from) return { [path]: _renamed(value, from, to) }
  if (typeof value !== "object" || value === null) return {}

  const changes: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    // Something old left under the key `to`: what is under `from` replaces it
    if (key === to && from in value) continue

    if (key === from) {
      changes[`${path}/${from}`] = null
      changes[`${path}/${to}`] = _renamed(child, from, to)
    } else {
      Object.assign(changes, renamedPaths(`${path}/${key}`, child, from, to))
    }
  }
  return changes
}

/** A copy of `value` with `to` in the place of `from`, at any depth. */
function _renamed(value: any, from: string, to: string): unknown {
  if (value === from) return to
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]: [string, unknown]) => key !== to || !(from in value))
      .map(([key, child]: [string, unknown]) => [
        key === from ? to : key,
        _renamed(child, from, to),
      ]),
  )
}

/**
 * Deletes an account from Firebase Auth, then what it leaves in the database. One that is already
 * gone counts as deleted.
 *
 * Firebase Auth may answer long after the locks have expired, and delete the account even later. The
 * mark is there before they expire, so whoever gets the locks next knows about it. It stays if the
 * deletion fails, because the account may still go.
 */
async function _deleteAccount(locks: GameLockContext[], uid: string): Promise<void> {
  locks.forEach(assertLockHeld)
  await _ref(`${constants.DATABASE_NODE_ACCOUNT_DELETIONS}/${uid}`).set(Date.now())
  locks.forEach(assertLockHeld)
  const result: DeleteUsersResult = await admin.auth().deleteUsers([uid])
  if (result.failureCount > 0) {
    throw new Error(`Deleting an account failed: ${result.errors[0]?.error.code}`)
  }
  await _removeLeftovers(uid)
}

/** Whether a request has started to delete this account, and may still do it. */
async function _isBeingDeleted(uid: string): Promise<boolean> {
  const startedAt: number | null = (
    await _ref(`${constants.DATABASE_NODE_ACCOUNT_DELETIONS}/${uid}`).get()
  ).val()
  return startedAt !== null && Date.now() - startedAt <= DELETION_MAX_MS
}

/**
 * Removes what a deleted account leaves in the database, except in its games: the other players
 * keep them as they were. The account is gone by now, so a failure is only logged.
 */
async function _removeLeftovers(uid: string): Promise<void> {
  try {
    await admin
      .database()
      .ref()
      .update({
        ..._accountNodes(uid),
        [`${constants.DATABASE_NODE_USER_GAMES}/${uid}`]: null,
        [`${constants.DATABASE_NODE_ACCOUNT_DELETIONS}/${uid}`]: null,
      })
  } catch (err: any) {
    console.error("Removing what a deleted account left failed", err)
  }
}

/** The writes that remove what is stored about an account, except its list of games. */
function _accountNodes(uid: string): Record<string, null> {
  return {
    [`${constants.DATABASE_NODE_USERS}/${uid}`]: null,
    [`${constants.DATABASE_NODE_STATS}/${uid}`]: null,
    [`${GAME_CREATIONS_NODE}/${uid}`]: null,
    [`${GAME_PROBES_NODE}/${uid}`]: null,
    // From a merge the other way round, that stopped or is over
    [`${constants.DATABASE_NODE_ACCOUNT_MERGES}/${uid}`]: null,
  }
}

function _record(other: UserRecord, keep: Keep): MergeRecord {
  return {
    from: other.uid,
    keep,
    emailHash: _emailHash(other.email),
    emailVerified: other.email !== undefined && other.emailVerified,
    createdAt: Date.now(),
  }
}

/** Enough to recognize the email later, without keeping a copy of it. */
function _emailHash(email: string = ""): string {
  return createHash("sha256").update(email.toLowerCase()).digest("hex")
}

/// Reading the games

/** The games of both accounts. Refuses if the lists can't be trusted to be complete. */
async function _gamesOfBoth(uid: string, otherUid: string): Promise<[AccountGames, AccountGames]> {
  if (!(await isIndexFilled())) {
    // Listing one player's games adds every game to the lists
    await gamesOfPlayer(uid)
    if (!(await isIndexFilled())) throw new Refusal("GAME_BUSY")
  }
  return Promise.all([_gamesOf(uid), _gamesOf(otherUid)])
}

/** The same, refusing if a game that is still being played stops this choice. */
async function _finishedGamesOfBoth(
  uid: string,
  otherUid: string,
  keep: Keep,
): Promise<[AccountGames, AccountGames]> {
  const [games, otherGames] = await _gamesOfBoth(uid, otherUid)
  if (_blockingGames(games, otherGames, keep).length > 0) throw new Refusal("UNFINISHED_GAME")
  return [games, otherGames]
}

/**
 * For each game that stops this choice, when it won't any more. If the other account has no games,
 * none does: "both" then moves no game, and leaves those of this account as they are. A player in
 * the middle of a game can then add an email, which the app first gives to a new account.
 */
function _blockingGames(games: AccountGames, otherGames: AccountGames, keep: Keep): number[] {
  if (keep === "both" && otherGames.keys.length === 0) return []
  return [...games.blockedUntil, ...otherGames.blockedUntil]
}

async function _gamesOf(uid: string): Promise<AccountGames> {
  const keys: string[] = await _gameKeys(uid)
  const ongoing: (DataSnapshot | undefined)[] = await Promise.all(keys.map(_ongoingGame))
  return {
    keys,
    ongoingKeys: keys.filter((_: string, i: number) => ongoing[i] !== undefined),
    lobbyKeys: keys.filter((_: string, i: number) => {
      const game: DataSnapshot | undefined = ongoing[i]
      return game !== undefined && neverStarted(game.val())
    }),
    blockedUntil: ongoing
      .map((game?: DataSnapshot) => _blockedUntil(game?.val()))
      .filter((until?: number): until is number => until !== undefined),
  }
}

async function _gameKeys(uid: string): Promise<string[]> {
  const entries: DataSnapshot = await _ref(`${constants.DATABASE_NODE_USER_GAMES}/${uid}`).get()
  return Object.keys(entries.val() ?? {})
}

/** The games that both accounts played in: a lobby that never started isn't one. */
function _sharedKeys(games: AccountGames, otherGames: AccountGames): string[] {
  return games.keys.filter(
    (key: string) => otherGames.keys.includes(key) && !games.lobbyKeys.includes(key),
  )
}

/**
 * The game with this key, if it's still in ongoingGames. Its code may belong to a later game by
 * now, which has another key.
 */
async function _ongoingGame(key: string): Promise<DataSnapshot | undefined> {
  const code: string = _codeOf(key)
  const game: DataSnapshot = await _ref(`${constants.DATABASE_NODE_ONGOING_GAMES}/${code}`).get()
  return game.exists() && gameKey(code, game.val()) === key ? game : undefined
}

/** The game code at the end of a key (see gameKey). */
function _codeOf(key: string): string {
  return key.slice(key.lastIndexOf("-") + 1)
}

/** Until when this game counts as played. Undefined if it's over, or if nobody plays it any more. */
function _blockedUntil(game: any): number | undefined {
  const updatedAt: unknown = game?.[constants.DATABASE_NODE_UPDATED_AT]
  if (
    typeof updatedAt !== "number" ||
    game[constants.DATABASE_NODE_STATUS] === ChamberStatus[ChamberStatus.gameEnded]
  ) {
    return undefined
  }
  const until: number = updatedAt + QUIET_GAME_MS
  return until > Date.now() ? until : undefined
}

function _hasPlayer(game: any, uid: string): boolean {
  return Object.values(game?.[constants.DATABASE_NODE_PLAYERS] ?? {}).some(
    (player: any) => player?.[constants.DATABASE_NODE_ID] === uid,
  )
}

/// Helpers

/**
 * Runs `work` while holding a lock on each of these game codes or account ids. An account id can't
 * be mistaken for a game code, which is 6 digits.
 *
 * Each lock gets one try. Waiting for one while holding the others could make two requests wait
 * for each other, and the locks would expire meanwhile.
 */
async function _withLocks(
  names: string[],
  work: (locks: GameLockContext[]) => Promise<void>,
): Promise<void> {
  const taken: (GameLock | undefined)[] = await Promise.all(
    names.map((name: string) => acquireGameLock(name, async () => true)),
  )
  const locks: (GameLock & GameLockContext)[] = taken.flatMap(
    (lock: GameLock | undefined, i: number) =>
      lock === undefined ? [] : [{ gameCode: names[i], ...lock }],
  )
  try {
    if (locks.length < names.length) throw new Refusal("GAME_BUSY")
    await work(locks)
  } finally {
    await Promise.all(
      locks.map((lock: GameLock & GameLockContext) =>
        releaseGameLock(lock.gameCode, lock.token).catch((err: any) =>
          console.error("Failed to release a lock after a merge", err),
        ),
      ),
    )
  }
}

function _sendFailure(res: Response, err: unknown): void {
  if (err instanceof Refusal) sendError(res, err.code)
  else sendInternalError(res, err)
}

function _settingsPath(uid: string): string {
  return `${constants.DATABASE_NODE_USERS}/${uid}/${constants.DATABASE_NODE_SETTINGS}`
}

function _ref(path: string): Reference {
  return admin.database().ref(path)
}
