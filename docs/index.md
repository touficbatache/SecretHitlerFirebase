# Docs

What isn't obvious from the code. The rules for adding to it are in [`AGENTS.md`](../AGENTS.md). How to
install, run and deploy the API, and its endpoints, are in the [`README`](../README.md). The rules engine
has [its own README](../functions/src/engine/README.md).

| File                                   | What it contains                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| [`testing.md`](testing.md)             | Running the tests on a computer, what GitHub runs and when, what the Auth emulator doesn't do |
| [`game-lock.md`](game-lock.md)         | Why each game has a lock, its limits, and what `GAME_BUSY` means                              |
| [`archive.md`](archive.md)             | Why finished games are archived at once, one task per game, who may open them                 |
| [`hosting.md`](hosting.md)             | Where the API runs, why no instance is kept warm, and the order of a deploy                   |
| [`stats.md`](stats.md)                 | How statistics are counted, saved and counted again, and who may see them                     |
| [`direct-writes.md`](direct-writes.md) | When the app may write in the database itself instead of calling the API, and what it writes  |
