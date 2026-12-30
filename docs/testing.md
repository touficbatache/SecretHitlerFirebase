# Testing

From `functions/`:

- `npm run test:engine`: the rules engine and the unit tests, without emulators. The quickest check.
- `npm test`: the same, then the API's tests against the Functions and Realtime Database emulators.
- `npm run lint`: Prettier and ESLint.

The emulators need Java. GitHub uses version 21.

GitHub also plays full games in real browsers against this version of the API (`full-games.yml`). Those
games are in [SecretHitlerSvelte](https://github.com/touficbatache/SecretHitlerSvelte), in
`tests/full-game`. They don't hold back a deploy.

## What GitHub runs

A script, [`what-to-run.sh`](../.github/scripts/what-to-run.sh), decides at the start of each workflow. The
app's repository has the same one: change both together.

| What happens                                                         | Tests | Deploy |
| -------------------------------------------------------------------- | ----- | ------ |
| A pull request                                                       | All   | No     |
| A merge, with exactly the code that the pull request was tested with | None  | Yes    |
| Any other merge                                                      | All   | Yes    |
| Only documentation changes, in a pull request or a merge             | None  | No     |

- "Exactly the code" means that all the checks of the pull request passed, the full games included, that it had
  everything `master` had, and that no file differs. So rebase a pull request on `master` before merging it:
  otherwise everything runs again.
- The full games also run again after a merge when the app has changed since the pull request.
- When the script can't tell, everything runs.
- Documentation is `docs/`, `.claude/` and the `.md` files at the root.

## The database rules

The app's tests have a copy of `database.rules.json`, in `tests/e2e/`. Update it when the rules change.

## What the Auth emulator doesn't do

The project has Firebase's "email enumeration protection". Checked on the real Firebase on 2026-12-30:

- It refuses to add an email and a password to an account that exists (`linkWithCredential`), with
  `OPERATION_NOT_ALLOWED : Please verify the new email before changing email`. The emulator accepts it, so
  the tests passed while nobody with a phone number could add their email. Only the API can do it
  (`/finishMerge`).
- When the API changes the email or the password of an account, its sessions end: the app signs in again.
- `unlink` takes the password off an account, but its email stays, and nobody else can use it. The emulator
  takes off both. The API removes the email (`/removeEmail`), with a request that the Admin SDK doesn't have.
  The mark that the email is verified has to be taken off too.

So try whatever changes an account's email on the real Firebase too, with a throwaway account.
