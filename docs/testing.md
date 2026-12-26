# Testing

From `functions/`:

- `npm run test:engine`: the rules engine and the unit tests, without emulators. The quickest check.
- `npm test`: the same, then the API's tests against the Functions and Realtime Database emulators.
- `npm run lint`: Prettier and ESLint.

The emulators need Java. GitHub uses version 21.

GitHub also plays full games in real browsers against this version of the API (`full-games.yml`). Those
games are in [SecretHitlerSvelte](https://github.com/touficbatache/SecretHitlerSvelte), in
`tests/full-game`. They don't hold back a deploy.

The app's tests have a copy of `database.rules.json`, in `tests/e2e/`. Update it when the rules change.
