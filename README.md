# Secret Hitler - Firebase API

This project is the backend for the Secret Hitler game, intended to be deployed to Firebase Functions. It is designed to
work with the frontend implemented using SvelteKit, deployed to Firebase Hosting.

Secret Hitler Svelte : https://github.com/touficbatache/SecretHitlerSvelte

## Credits and licence

This is the server of a free, open-source adaptation of [Secret Hitler](https://www.secrethitler.com),
a board game by Goat, Wolf, & Cabbage, adapted for the screen. This project isn't affiliated with them
or endorsed by them. Like the original game, it is licensed under
[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) (see `LICENSE.md`).

## Flow sheet

![flowsheet](/images/flowsheet.png)

## How to install?

```shell
git clone https://github.com/touficbatache/SecretHitlerFirebase.git
cd SecretHitlerFirebase
npm --prefix functions install
```

This API is supposed to be deployed to a Firebase project.

I - First, you will need to install the Firebase CLI using the following command:

```shell
npm install -g firebase-tools
```

**Note:** The `-g` flag installs a package (here Firebase CLI) globally, which allows you
to call it from any command line on your local computer.

II - Then, you'll have to create a Firebase project with the following features turned on:

- Authentication
- Functions
- Realtime Database

and login:

```shell
firebase login
```

III - Link the project you just created by running the following command:

```shell
npm run link --project=[PROJECTNAME]
```

## Run in dev mode

Inside to the `functions/` directory, make sure to set the correct environment variable values for development
in `.env`.

Then execute the following command, which listens to code changes when building and runs the Firebase Emulator locally:

```shell
npm run serve
```

The Emulator UI can be accessed using the URL shown in the terminal, usually http://localhost:4002/.

`DEV=true` turns on dev mode: authentication and role checks are skipped and fake player ids are generated, so one
client can simulate a whole game. It only works inside the emulator. Deployed functions ignore it, so a `DEV=true`
copied into `.env.[PROJECTNAME]` by `npm run link` can't disable authentication in production.

In dev mode, a request with an `X-Dev-Uid: [PLAYER_ID]` header acts as that player instead, with every check applied,
as if they were logged in. The tests use it to check whose turn it is.

## Tests

The rules engine (`functions/src/engine`, see its [README](functions/src/engine/README.md)) has its own
tests, which need no emulator and run in seconds, along with the tests of the adapter between the
database and the engine. From `functions/`:

```shell
npm run test:engine
```

The other tests play games through the API against the Firebase emulators (functions, database and
auth), in dev mode. They cover the game rules, concurrent requests, phase timing, lobbies, the
database security rules and merging accounts, which uses real accounts of the auth emulator. From
`functions/`:

```shell
npm test
```

This runs the engine tests, then builds the functions, starts the emulators on the `demo-shtest` project (`DEV=true` comes from
`functions/.env.demo-shtest`), runs every file in `functions/test/` and stops the emulators. A
`functions/.env.local` file also applies to the emulator: make sure it doesn't set `DEV=false`.

`npm run lint` checks the formatting and the lint rules (`npm run lint:fix` fixes what it can). GitHub
Actions runs the lint and all the tests on every pull request (`.github/workflows/ci.yml`). After a merge,
only code that wasn't tested yet is tested again: see "What GitHub runs" in
[`docs/testing.md`](docs/testing.md).

It also plays full games in real browsers, with the app from
[SecretHitlerSvelte](https://github.com/touficbatache/SecretHitlerSvelte) against this version of the
API (`.github/workflows/full-games.yml`). A failure there doesn't stop a deploy: check it before
merging. The app's README says how to run these games on your machine.

## Deploy to production

Every merge to `master` deploys itself, unless it only changes documentation. Once the tests have
passed, on the pull request or after the merge, GitHub Actions deploys the functions, then the
database security rules, to the Firebase project (`.github/workflows/ci.yml`). The rules
come second so that new rules never run with old functions, and stay as they were if the functions
fail to deploy. The app ([SecretHitlerSvelte](https://github.com/touficbatache/SecretHitlerSvelte))
deploys the same way from its own repository.

To deploy by hand instead, from `functions/`:

```shell
firebase deploy --only functions --project [PROJECTNAME]
firebase deploy --only database --project [PROJECTNAME]
```

### Roll back

If a deploy breaks the API, revert the merge on GitHub: the "Revert" button of the pull request, then
merge the pull request it creates. The older version goes through the tests and deploys itself, the
functions then the database rules, and `master` matches what is live again. Don't leave a deploy by
hand as the only fix: the next merge would put the broken change back online.

Before merging the revert, check two things:

- **The games in progress.** A rollback only changes the code, not the database. The older version has
  to be able to read the games that the newer one saved: if the reverted change altered how games are
  stored, fix the problem in a new change instead of reverting. The list of players' games has its own
  step, see [Game history](#game-history).
- **The app.** It deploys separately. If its live version calls something that only the newer API has,
  roll the app back first (see "Roll back" in
  [its README](https://github.com/touficbatache/SecretHitlerSvelte#roll-back)).

### Continuous deployment: one-time setup

GitHub Actions logs in to Google Cloud without a stored key (Workload Identity Federation): GitHub
proves to Google that the job runs on `master` of one of the two repositories, and Google lets it
act as a deploy-only service account. Run this once with the
[gcloud CLI](https://cloud.google.com/sdk/docs/install), logged in as an owner of the project:

```shell
PROJECT_ID=[PROJECTNAME]
PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
DEPLOYER=github-deploy@$PROJECT_ID.iam.gserviceaccount.com

# The keyless login, and the billing check the Firebase CLI runs before deploying functions
gcloud services enable iamcredentials.googleapis.com sts.googleapis.com cloudbilling.googleapis.com \
  --project $PROJECT_ID

# Only the master branch of these two repositories can log in
gcloud iam workload-identity-pools create github --project $PROJECT_ID --location global
gcloud iam workload-identity-pools providers create-oidc github --project $PROJECT_ID \
  --location global --workload-identity-pool github \
  --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping 'google.subject=assertion.sub,attribute.repository=assertion.repository' \
  --attribute-condition "assertion.repository in ['touficbatache/SecretHitlerFirebase', 'touficbatache/SecretHitlerSvelte'] && assertion.ref == 'refs/heads/master'"

# The account the deploys run as, with what deploying the functions, the rules and the app needs
gcloud iam service-accounts create github-deploy --project $PROJECT_ID
for role in firebase.admin cloudfunctions.admin run.admin cloudbuild.builds.editor \
  artifactregistry.writer iam.serviceAccountUser serviceusage.serviceUsageConsumer \
  serviceusage.apiKeysViewer; do
  gcloud projects add-iam-policy-binding $PROJECT_ID --member serviceAccount:$DEPLOYER \
    --role roles/$role --condition None
done

for repo in SecretHitlerFirebase SecretHitlerSvelte; do
  gcloud iam service-accounts add-iam-policy-binding $DEPLOYER --project $PROJECT_ID \
    --role roles/iam.workloadIdentityUser \
    --member "principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/touficbatache/$repo"
done

# The task that each game has (see "Old games"): the API makes it, and it calls the API's project back
RUNTIME=$PROJECT_NUMBER-compute@developer.gserviceaccount.com
gcloud services enable cloudtasks.googleapis.com --project $PROJECT_ID
gcloud projects add-iam-policy-binding $PROJECT_ID --member serviceAccount:$DEPLOYER \
  --role roles/cloudtasks.queueAdmin --condition None
for role in cloudtasks.enqueuer run.invoker; do
  gcloud projects add-iam-policy-binding $PROJECT_ID --member serviceAccount:$RUNTIME \
    --role roles/$role --condition None
done
gcloud iam service-accounts add-iam-policy-binding $RUNTIME --project $PROJECT_ID \
  --role roles/iam.serviceAccountUser --member serviceAccount:$RUNTIME

# Lets deploys clean up old function images without asking (a deploy can't answer questions)
firebase functions:artifacts:setpolicy --project $PROJECT_ID

echo "GCP_WORKLOAD_IDENTITY_PROVIDER = projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/github"
echo "GCP_SERVICE_ACCOUNT = $DEPLOYER"
echo "FIREBASE_PROJECT = $PROJECT_ID"
```

Then, in **both** repositories on GitHub (Settings, Secrets and variables, Actions, Variables), add
the three repository variables the last commands print. None of them is a secret. The app's
repository also needs three variables for the app's own settings, `PUBLIC_API_URL`,
`PUBLIC_FIREBASE_CONFIG` and `PUBLIC_RECAPTCHA_SITE_KEY`: see its README.

A deploy that can't log in fails with a message naming what's missing. The deploys appear under
the `production` environment on GitHub, where an approval step can be added later (Settings,
Environments, production, Required reviewers).

## What players can read

The database holds five things about a game:

- `ongoingGames/[GAMECODE]`: the whole game, secrets included (roles, draw pile, hands). Only
  the API can read it, except `connected` (who is online), which the game's players can read.
- `playerViews/[GAMECODE]/[UID]`: what this player may know, and nothing else. Only they can read
  it. It has the players (with a `role`, `membership` and picture only where the rules let this
  player know them), the phase, the board, how many policies are left, who has voted, and this
  player's own `hand`, `ownVote` and `peekedPolicies`. Once the game is over, it also has
  `nextGameCode` if someone chose to play again.
- `spectatorViews/[GAMECODE]`: what anyone may know, in the same format, for a public game that has
  started. Every signed-in user can read it, to watch the game live. It has no hand, no ballot
  before the votes are shown, no role before the end, and never `nextGameCode`. It goes away as
  soon as the game is made private.
- `reactions/[GAMECODE]/[UID]`: this player's last reaction (see [Reactions](#reactions)). The game's
  players can read it, and so can those who watch a public game.
- `archivedViews/[CREATED_AT]-[GAMECODE]/[UID]`: once the game is archived (see
  [Old games](#old-games)), what this account may still see of it, and only that account can read it.

Each view has the game's `key`, `[CREATED_AT]-[GAMECODE]`, with which the app finds the game again once
it's archived: by then, its code may be another game's.

Every write to a game goes through `commitGame` (`functions/src/game-store.ts`), which rewrites all
the views, the spectators' included, and each player's entry in `userGames` (see below), in the same
atomic write. The rules engine decides what each player may know (`viewFor`).

Never store a secret where a database rule lets players or spectators read.

### Reactions

A player sends a reaction by writing it in `reactions/[GAMECODE]/[UID]` themselves, without the API, so
it reaches the others at once (see [what the app writes itself](docs/direct-writes.md)). The database rules
check it:

- `name` is one of the eight reactions, and `at` is the time on the server.
- The player's view has `canReact`, which the API writes with every move: `all`, or `executed` for
  `bravo` and `what` only. It is missing when they may not react: in the intro, once the game is over,
  and for the government from the draw to the enactment.
- Their last one is at least 2 seconds old. The app shows a reaction for 2.3 seconds: the difference is
  for two messages that don't take as long to arrive.

Each reaction replaces the player's last one, and they are removed with the game. None is kept.

### Game history

`userGames/[UID]/[CREATED_AT]-[GAMECODE]` holds what the Game history page shows about each of a
player's games. Only the API reads it (`/getGamesForSelf`), so opening the page doesn't download
every game (`functions/src/game-index.ts`).

In a finished game, it also holds the player's own `team`, with which the app counts their wins:
`liberal`, `fascist` (Hitler too), or `unknown` if the game doesn't say. The games that ended before
this was added get it the first time their player's list is read.

The games from before this list are added to it by the first call to `/getGamesForSelf`, which then
sets `migrations/userGames`. Until that is set, every call still reads all the games. If the
functions are ever rolled back to a version without the list and then deployed again, delete
`migrations/userGames` in the Firebase console: the next call adds what is missing.

### Statistics

The profile pages and the leaderboard come from the finished games themselves
(`functions/src/player-stats.ts`): there is no counter to keep right. They are counted once per player
and kept in `stats/[UID]`, then counted again only when that player has another finished game. Only the API
reads them:

- `/getStats` answers the player's own `record`, and `players`: everyone they finished a game with, by the
  name of their account today, with what each won and lost.
- `/getPlayerStats { playerId }` answers the `record` of another player, or `NOT_IN_GAME` to somebody who
  never finished a game with them.

### Old games

A game leaves `ongoingGames`, which frees its code, in one of these ways:

| The game                 | When it leaves                                                  | What becomes of it                                                                          |
| ------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Is finished              | At once, right after its last move                              | It's archived                                                                               |
| Has started              | 48 hours after its last move                                    | It's archived                                                                               |
| Is a lobby               | When its owner leaves                                           | It's deleted                                                                                |
| Is a lobby left as it is | 1 hour after its last change, even if someone still has it open | It's deleted, and `archivedViews` tells its players why for 48 hours (`reason: "inactive"`) |

An archived game moves to `archivedGames/[CREATED_AT]-[GAMECODE]`, exactly as it was. It stays in its
players' Game history, marked `archived`. Only the API can read `archivedGames`: it has all the secrets.
A deleted lobby also leaves its players' Game history.

Each game has one Google Cloud task, made with it (`functions/src/game-tasks.ts`). It wakes up an hour
later, closes or archives the game if it's time, and otherwise goes back to sleep until it could be. If
a task is lost, `/newGame` does its work: each call also removes up to 5 games that should be gone. See
[`docs/archive.md`](docs/archive.md) for the reasons.

A game that a request is working on is left for later. To bring a game back by hand, copy it from the
archive to `ongoingGames/[GAMECODE]` if that code is still free, set its `updatedAt` to now, then have
one of its players join it with its code. It has no task any more.

An archived game can still be opened, by those who could see it before. In the same write, each player
gets their own view of it in `archivedViews`: if the game wasn't finished, it still hides what they
didn't know. If it was, `endedAt` says when it ended. Those who were watching it get a copy of the
spectators' view. Nobody else can open it, even if it was public.

The app says who is watching: it writes `watchers/[GAMECODE]/[UID]`. The database rules only let an
account add itself, and only while the game can be watched. Nobody can read the list. Making the game
private empties it.

A game that a request is working on is skipped, and so is a game without `updatedAt`. To bring a
game back by hand, copy it from the archive to `ongoingGames/[GAMECODE]` if that code is still free,
set its `updatedAt` to now, then have one of its players join it with its code.

### Merged accounts

`accountMerges/[UID]` remembers the last account merged into this one: its id (`from`), the player's
choice (`keep`), whether its email was verified, a hash of that email, and when. It lets a merge that
stopped halfway be finished (see [Merge two accounts](#-merge-two-accounts-)). Only the API can read
it. `/finishMerge` removes it.

`accountDeletions/[UID]` is the time when a merge asked Firebase Auth to delete that account. It goes
once that's done. Until then, and for 10 minutes at most (`DELETION_MAX_MS`), no merge can delete the
other account in favour of this one: a slow deletion could otherwise leave the player with none. Only
the API can read it.

## API description

The API runs in `europe-west1`, next to the database: `https://europe-west1-[project-id].cloudfunctions.net/api/[route]/`. Locally, in the emulator:

http://127.0.0.1:5001/[project-id]/europe-west1/api/[route]/

### ==== Create a new game ====

**Request:**

`POST /newGame/`

```
NO BODY
```

**Response:**

```http request
HTTP/1.1 201 Created
content-type: application/json

{ "code": "[GAMECODE]" }
```

The player needs a verified email on their account (`EMAIL_REQUIRED` without one), and a nickname
(`INVALID_REQUEST` without one). The name of their Google account doesn't
count as one, because it's often a real name (`functions/src/auth/display-name.ts`).

An account can create 10 games per hour, then gets `RATE_LIMITED`. The games created with
`/playAgain` count too.

### ==== Join a game ====

**Request:**

`POST /joinGame/`

```json
{
  "code": "[GAMECODE]"
}
```

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE]" }
```

The player needs a verified email (`EMAIL_REQUIRED` without one) and a nickname (`INVALID_REQUEST`
without one), like to create a game. A player who is already in the game
gets `ALREADY_IN_GAME`, even if the game is full or has started: this is how the app brings a
player back into their game.

To keep private games from being found by trying codes, an account can send 30 requests per hour on
games it isn't in, joining one included. After that, `/joinGame` answers `RATE_LIMITED` and every
other route `NOT_IN_GAME`, whether or not the game exists. The games a player is in never count.

### ==== Game owner: start the game ====

_⚠️ GAME OWNER ONLY ⚠️_

**Request:**

`POST /startGame/`

```json
{
  "code": "[GAMECODE]",
  "hidePicsGameInfo": "[BOOLEAN]",
  "skipLongIntro": "[BOOLEAN]"
}
```

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE]" }
```

### ==== Play a move ====

Every game move goes through this endpoint. The player is the one logged in, and the rules engine
decides whether it's their turn (see [the engine's README](functions/src/engine/README.md)).

**Request:**

`POST /action/`

```json
{
  "code": "[GAMECODE]",
  "actionId": "[A NEW ID FOR EACH MOVE, LIKE A UUID]",
  "action": { "type": "vote", "ja": true }
}
```

| `action`                                                  | Who                        | When                                                |
| --------------------------------------------------------- | -------------------------- | --------------------------------------------------- |
| `{ "type": "nominate", "chancellorId": "[PLAYER_ID]" }`   | President                  | Choosing a Chancellor                               |
| `{ "type": "vote", "ja": [BOOLEAN] }`                     | Every living player, once  | Voting                                              |
| `{ "type": "discard", "policy": "liberal" \| "fascist" }` | President, then Chancellor | Legislative session                                 |
| `{ "type": "proposeVeto" }`                               | Chancellor                 | Discarding, with 5 fascist policies enacted         |
| `{ "type": "answerVeto", "accept": [BOOLEAN] }`           | President                  | A veto was proposed                                 |
| `{ "type": "usePower", "targetId": "[PLAYER_ID]" }`       | President                  | A presidential power. No target for the policy peek |
| `{ "type": "endPower" }`                                  | President                  | Closing the policy peek or the investigation result |

`actionId` is optional but recommended (up to 64 letters, digits, `-` or `_`). Once a move has
succeeded, sending the same request again with the same `actionId` gets the same response and
changes nothing, so a client can safely retry a request whose response it never received.

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE]" }
```

A policy peek also returns `"policies": "[POLICY],[POLICY],[POLICY]"`, and an investigation
`"membership": "liberal" | "fascist"`.

### ==== Move on after a pause ====

The game pauses between some phases: the intro (5s, or 30s for the long intro), and 5s to show the
votes, an enacted policy or a power's result. The server doesn't wait during a pause: it writes the
next step in the game's `pendingTransition` node, as `{ "at": [SERVER TIME IN MS], "kind": "..." }`.

Clients show the pause until `at` (on the server's clock, with `.info/serverTimeOffset`), then call
this endpoint to apply it. Any request on the game also applies it once it's due. Moves sent
during a pause get a `PAUSED` error.

**Request:**

`POST /advance/`

```json
{
  "code": "[GAMECODE]"
}
```

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE]", "pendingTransitionAt": "[SERVER TIME IN MS, IF A PAUSE IS STILL ON]" }
```

### ==== Get a missing view back ====

Makes the views of a game's players again (see [What players can read](#what-players-can-read)).
Only needed by an app that finds its own view missing: any request that loads the game does it for a
game that has none.

**Request:**

`POST /syncView/`

```json
{
  "code": "[GAMECODE]"
}
```

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE]" }
```

### ==== Play again ====

Gives the lobby that follows a finished game. The first of its players to call this creates the
lobby and owns it. The others get the same code, which also shows as `nextGameCode` in every
player's view. The app then joins it with `/joinGame`: its creator gets `ALREADY_IN_GAME`.

If that lobby closes, `nextGameCode` goes with it, and the next call creates a new one. The same if its
own game is over. So always call this rather than joining `nextGameCode` directly.

**Request:**

`POST /playAgain/`

```json
{
  "code": "[GAMECODE OF THE FINISHED GAME]",
  "id": "[CREATED_AT]-[GAMECODE]"
}
```

`id` is the `key` in the player's view. A finished game is archived at once, and only its `id` finds it
there: its code may be another game's by now.

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE OF THE NEXT GAME]" }
```

A game that isn't over gets `WRONG_PHASE`. Creating the lobby needs a verified email and a
nickname, and counts as a game creation, like `/newGame`. Getting the code of one that exists doesn't.

### ==== Merge two accounts ====

For a player with two accounts: the one signed in to the app, which has a phone number, and another
one that already has the email they want to add. The code is in `functions/src/account-merge.ts`.

Both accounts must be proven: the `Authorization` header has the ID token of the first one as usual,
and `otherToken` is an ID token of the other one, signed in with its password or with Google. Both
sign-ins must be less than 10 minutes old. These routes check the tokens in dev mode too, so
`X-Dev-Uid` doesn't work on them.

**1. What would happen**

`POST /previewMerge/`

```json
{
  "otherToken": "[ID TOKEN OF THE OTHER ACCOUNT]"
}
```

```http request
HTTP/1.1 200 OK
content-type: application/json

{
  "outcome": "merge" | "sharedGame" | "unfinishedGame",
  "sharedGames": 0,
  "thisAccount": { "games": 12, "unfinishedGames": 0 },
  "otherAccount": { "games": 3, "unfinishedGames": 0 }
}
```

- `merge`: the accounts can be put together.
- `sharedGame`: both were in the same game, and one person can't be two players. The player can only
  choose which account to keep.
- `unfinishedGame`: one of them is in a game, or a lobby, that changed in the last 24 hours. Nothing is
  possible until it's over. An unfinished game that nobody has touched for 24 hours
  (`QUIET_GAME_MS`) counts as finished here, but it isn't changed: its players can still go on with
  it. The answer also has `availableAt`, the time in ms when the last of these games will have been
  left alone for that long.

If the other account has no games, the outcome is `merge` even if this account is in an unfinished
game, which `unfinishedGames` still counts: that game doesn't change, and can go on meanwhile.

**2. The merge**

`POST /mergeAccounts/`

```json
{
  "otherToken": "[ID TOKEN OF THE OTHER ACCOUNT]",
  "keep": "both"
}
```

The response is `{}`. `keep` is one of:

- `both`: in the other account's games, archived ones included, its id becomes this account's. Its
  settings fill those that this account hasn't set. Then the other account is deleted. It gets
  `SHARED_GAME` if both were in the same game. A lobby that never started doesn't count: if both are
  in one that nobody has touched for 24 hours, it's closed for everyone in it.
- `this` or `other`: deletes the other account, or this one, with its history and settings. The games
  themselves don't change. Only possible with a shared game (`INVALID_REQUEST` without one).

If the request fails or its answer is lost, sending the same one again finishes the merge. The games
are always saved before an account is deleted. If a deletion failed or is slow, a request that would
delete the opposite account gets `GAME_BUSY` for up to 10 minutes. After `other`, the account that
sent the request is gone, so a second one gets `UNAUTHENTICATED`: the player signs in to the account
they kept.

**3. The email**

`POST /finishMerge/`

```json
{
  "email": "[EMAIL OF THE OTHER ACCOUNT]",
  "password": "[THE ONE TO SIGN IN WITH FROM NOW ON]"
}
```

The response is `{ "emailVerified": [BOOLEAN] }`. If it's the email of an account merged in the last
24 hours, and it was verified there, this account gets it, already verified, with the password. Firebase
then ends its sessions, so the app signs in again with both. Otherwise nothing changes, and the answer is
`false`. The sign-in must be less than 10 minutes old (`RECENT_SIGN_IN_REQUIRED`).

The app can't add the email itself: see [`docs/testing.md`](docs/testing.md#what-the-auth-emulator-doesnt-do).

Without a body, it only answers whether the account's email is verified, and marks it as verified if it
is the one of an account merged in the last 24 hours.

**An email on somebody else's account**

`POST /removeEmail/`

```
NO BODY
```

With the ID token of the account that has the player's email by mistake. That account loses the email and
its password, and keeps its phone number, its games and its session. The response is
`{ "removed": [BOOLEAN] }`: `false` if it also opens with Google, and nothing changes then. An account
without a phone number gets `PHONE_REQUIRED`, since the email is the only way into it.

### ==== GAME END ====

Game will end automatically and a team will win depending on one of these conditions:

**Liberal team:**

- 5 liberal policies have been enacted, or
- Hitler is executed

**Fascist team:**

- 6 fascist policies have been enacted, or
- Hitler is elected Chancellor after 3 or more fascist policies are enacted

The game is then archived at once (see [Old games](#old-games)).

### Error responses

Every error has a standard HTTP status and a code to act on:

```http request
HTTP/1.1 403 Forbidden
content-type: application/json

{ "error": { "code": "NOT_YOUR_TURN", "message": "It's not this player's turn" } }
```

| Code                      | Status | Meaning                                                                                                                                                                                                                                   |
| ------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNAUTHENTICATED`         | 401    | Not logged in, or the login token is invalid                                                                                                                                                                                              |
| `INVALID_REQUEST`         | 400    | A field is missing or has the wrong type, the game code isn't 6 digits, or the player has no nickname to create or join a game with                                                                                                       |
| `GAME_NOT_FOUND`          | 404    | No game with this code                                                                                                                                                                                                                    |
| `NOT_IN_GAME`             | 403    | The player isn't in this game, or has tried too many codes of games they aren't in                                                                                                                                                        |
| `NOT_OWNER`               | 403    | Only the game's owner can do this                                                                                                                                                                                                         |
| `NOT_YOUR_TURN`           | 403    | Another player has to act now                                                                                                                                                                                                             |
| `WRONG_PHASE`             | 409    | The game has moved on, or hasn't started: the move was meant for another phase. For `/playAgain`, the game isn't over                                                                                                                     |
| `PAUSED`                  | 409    | A result is showing: moves resume when the pause is over                                                                                                                                                                                  |
| `GAME_BUSY`               | 409    | Another request on this game took more than 15 seconds, or this one ran out of time before saving. The move was not played: retrying is safe. For a merge: one of the accounts or games is in use, and the same request can be sent again |
| `ALREADY_IN_GAME`         | 409    | The player already joined this game                                                                                                                                                                                                       |
| `GAME_FULL`               | 409    | The game has 10 players                                                                                                                                                                                                                   |
| `GAME_STARTED`            | 409    | The game has already started                                                                                                                                                                                                              |
| `INELIGIBLE`              | 422    | This player can't be chosen: dead, term-limited, investigated before...                                                                                                                                                                   |
| `INVALID_ACTION`          | 422    | This move isn't possible, like discarding a policy that isn't in hand                                                                                                                                                                     |
| `NOT_ENOUGH_PLAYERS`      | 422    | A game needs at least 5 players                                                                                                                                                                                                           |
| `RATE_LIMITED`            | 429    | This account created 10 games, or tried 30 codes of games it isn't in, in the last hour. It can go on when the oldest is an hour old                                                                                                      |
| `EMAIL_REQUIRED`          | 403    | Creating or joining a game needs a verified email on the account. Playing on in a game doesn't                                                                                                                                            |
| `OTHER_ACCOUNT_UNPROVEN`  | 403    | For a merge: the other account's token is missing, not valid, too old or from a sign-in by phone, or that account no longer exists. Not a 401, which is about the account that sends the request                                          |
| `RECENT_SIGN_IN_REQUIRED` | 403    | For a merge: the player signed in to this account more than 10 minutes ago                                                                                                                                                                |
| `PHONE_REQUIRED`          | 403    | For a merge: this account has no phone number                                                                                                                                                                                             |
| `UNFINISHED_GAME`         | 409    | For a merge: one of the accounts is in a game that is still being played                                                                                                                                                                  |
| `SHARED_GAME`             | 409    | For a merge: both accounts were in the same game, so they can't be put together                                                                                                                                                           |
| `INTERNAL`                | 500    | Something went wrong. The details are only in the function logs                                                                                                                                                                           |
