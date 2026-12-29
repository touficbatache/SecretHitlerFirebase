# Where games go when they are over

What happens to each kind of game is in "Old games" of the [`README`](../README.md). Why it is so:

- **A finished game is archived at once**, so that there is a single place to read it from: the end screen,
  "See the board", a page opened again, a phone that was asleep and the Game history all show the same
  copy. Its code is free straight away.
- **It takes two writes**: the last move, then the archive. The move counts even if the second one fails,
  and the game's task finishes the work.
- **The players' phones notice by themselves**: their view under the code goes away in the same write that
  puts it in `archivedViews`, so there is never a moment without either. They find it with the `key` that
  every view has.
- **A code alone doesn't identify a game** once it's archived. Use the `key`, creation time and code.
- **One task per game, never moved or removed.** The first idea was to remove it when the game starts and
  to make another after each move: every move would then depend on Google Cloud Tasks. Instead, the task
  looks at the game when it wakes up and goes back to sleep if it's too early. That is a few wake-ups per
  game, and the first million operations a month are
  [free](https://cloud.google.com/tasks/pricing).
- **No scheduled job**: it would run even when nobody plays.
- **A lobby is closed even with players in it.** Waiting an hour for nobody isn't waiting, and a phone left
  on a table would keep the lobby for good.
- **Who may open an archived game is decided by the database rules**, not by the app: its players, and those
  who watched it. Having been public isn't enough.
- **An unfinished game keeps its secrets**: each player still sees only what they knew.

## Traps

- `Play again` on an archived game takes a lock named after the `key`, not the code: the code may be locked
  by another group's move.
- The lobby made by `Play again` keeps the `key` of the game before it (`previousGame`). When the lobby closes,
  the game and its players' views forget it in the same write: once somebody can make another lobby, there is
  nothing left to remove, so a newer link is never lost.
- The tasks need Google's Cloud Tasks API and a few roles (see "Continuous deployment: one-time setup" in the
  README). Without them the deploy of the functions fails.
- In the emulators and the tests no task is made. The tests call `checkGame` themselves.
