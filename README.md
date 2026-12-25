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

The other tests play games through the API against the Firebase emulators (functions and database), in
dev mode. They cover the game rules, concurrent requests, phase timing, lobbies and the database
security rules. From `functions/`:

```shell
npm test
```

This runs the engine tests, then builds the functions, starts the emulators on the `demo-shtest` project (`DEV=true` comes from
`functions/.env.demo-shtest`), runs every file in `functions/test/` and stops the emulators. A
`functions/.env.local` file also applies to the emulator: make sure it doesn't set `DEV=false`.

`npm run lint` checks the formatting and the lint rules (`npm run lint:fix` fixes what it can). GitHub
Actions runs the lint and all the tests on every pull request and on `master`
(`.github/workflows/ci.yml`).

It also plays full games in real browsers, with the app from
[SecretHitlerSvelte](https://github.com/touficbatache/SecretHitlerSvelte) against this version of the
API (`.github/workflows/full-games.yml`). A failure there doesn't stop a deploy: check it before
merging. The app's README says how to run these games on your machine.

## Deploy to production

Every merge to `master` deploys itself: once the tests pass, GitHub Actions deploys the functions,
then the database security rules, to the Firebase project (`.github/workflows/ci.yml`). The rules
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

The database holds three things about a game:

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

Every write to a game goes through `commitGame` (`functions/src/game-store.ts`), which rewrites all
the views, the spectators' included, and each player's entry in `userGames` (see below), in the same
atomic write. The rules engine decides what each player may know (`viewFor`).

Never store a secret where a database rule lets players or spectators read.

### Game history

`userGames/[UID]/[CREATED_AT]-[GAMECODE]` holds what the Game history page shows about each of a
player's games. Only the API reads it (`/getGamesForSelf`), so opening the page doesn't download
every game (`functions/src/game-index.ts`).

The games from before this list are added to it by the first call to `/getGamesForSelf`, which then
sets `migrations/userGames`. Until that is set, every call still reads all the games. If the
functions are ever rolled back to a version without the list and then deployed again, delete
`migrations/userGames` in the Firebase console: the next call adds what is missing.

### Old games

A game that nobody has changed for 30 days (see its `updatedAt`) is old. Each call to `/newGame`
removes up to 5 of them, the oldest first, which frees their codes
(`functions/src/game-cleanup.ts`). There is no scheduled job, so this costs nothing while nobody
plays.

- A lobby that never started is deleted. It also leaves its players' Game history.
- Any other game moves to `archivedGames/[CREATED_AT]-[GAMECODE]`, exactly as it was. It stays in
  its players' Game history, marked `archived`. Only the API can read the archive: it has all the
  secrets.

A game that a request is working on is skipped, and so is a game without `updatedAt`. To bring a
game back by hand, copy it from the archive to `ongoingGames/[GAMECODE]` if that code is still free,
set its `updatedAt` to now, then have one of its players join it with its code.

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

The player needs a nickname (`INVALID_REQUEST` without one). The name of their Google account doesn't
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

The player needs a nickname (`INVALID_REQUEST` without one). A player who is already in the game
gets `ALREADY_IN_GAME`, even if the game is full or has started: this is how the app brings a
player back into their game.

To keep private games from being found by trying codes, an account can send 30 requests per hour on
games it isn't in, joining one included. After that, `/joinGame` answers `RATE_LIMITED` and every
other route `NOT_IN_GAME`, whether or not the game exists. The games a player is in never count.

### ==== Game owner: start the game ====

*⚠️ GAME OWNER ONLY ⚠️*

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

| `action` | Who | When |
|---|---|---|
| `{ "type": "nominate", "chancellorId": "[PLAYER_ID]" }` | President | Choosing a Chancellor |
| `{ "type": "vote", "ja": [BOOLEAN] }` | Every living player, once | Voting |
| `{ "type": "discard", "policy": "liberal" \| "fascist" }` | President, then Chancellor | Legislative session |
| `{ "type": "proposeVeto" }` | Chancellor | Discarding, with 5 fascist policies enacted |
| `{ "type": "answerVeto", "accept": [BOOLEAN] }` | President | A veto was proposed |
| `{ "type": "usePower", "targetId": "[PLAYER_ID]" }` | President | A presidential power. No target for the policy peek |
| `{ "type": "endPower" }` | President | Closing the policy peek or the investigation result |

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
lobby and owns it. The others get the same code, which also shows as `nextGameCode` in everyone's
view. The app then joins it with `/joinGame`: its creator gets `ALREADY_IN_GAME`.

If that lobby was closed, or its own game is over, the next call creates a new one. So always call
this rather than joining `nextGameCode` directly.

**Request:**

`POST /playAgain/`

```json
{
  "code": "[GAMECODE OF THE FINISHED GAME]"
}
```

**Response:**

```http request
HTTP/1.1 200 OK
content-type: application/json

{ "code": "[GAMECODE OF THE NEXT GAME]" }
```

A game that isn't over gets `WRONG_PHASE`. Creating the lobby needs a nickname and counts as a
game creation, like `/newGame`. Getting the code of one that exists doesn't.

### ==== GAME END ====

Game will end automatically and a team will win depending on one of these conditions:

**Liberal team:**

- 5 liberal policies have been enacted, or
- Hitler is executed

**Fascist team:**

- 6 fascist policies have been enacted, or
- Hitler is elected Chancellor after 3 or more fascist policies are enacted

### Error responses

Every error has a standard HTTP status and a code to act on:

```http request
HTTP/1.1 403 Forbidden
content-type: application/json

{ "error": { "code": "NOT_YOUR_TURN", "message": "It's not this player's turn" } }
```

| Code | Status | Meaning |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Not logged in, or the login token is invalid |
| `INVALID_REQUEST` | 400 | A field is missing or has the wrong type, the game code isn't 6 digits, or the player has no nickname to create or join a game with |
| `GAME_NOT_FOUND` | 404 | No game with this code |
| `NOT_IN_GAME` | 403 | The player isn't in this game, or has tried too many codes of games they aren't in |
| `NOT_OWNER` | 403 | Only the game's owner can do this |
| `NOT_YOUR_TURN` | 403 | Another player has to act now |
| `WRONG_PHASE` | 409 | The game has moved on, or hasn't started: the move was meant for another phase. For `/playAgain`, the game isn't over |
| `PAUSED` | 409 | A result is showing: moves resume when the pause is over |
| `GAME_BUSY` | 409 | Another request on this game took more than 15 seconds, or this one ran out of time before saving. The move was not played: retrying is safe |
| `ALREADY_IN_GAME` | 409 | The player already joined this game |
| `GAME_FULL` | 409 | The game has 10 players |
| `GAME_STARTED` | 409 | The game has already started |
| `INELIGIBLE` | 422 | This player can't be chosen: dead, term-limited, investigated before... |
| `INVALID_ACTION` | 422 | This move isn't possible, like discarding a policy that isn't in hand |
| `NOT_ENOUGH_PLAYERS` | 422 | A game needs at least 5 players |
| `RATE_LIMITED` | 429 | This account created 10 games, or tried 30 codes of games it isn't in, in the last hour. It can go on when the oldest is an hour old |
| `INTERNAL` | 500 | Something went wrong. The details are only in the function logs |
