# The game lock

Two moves on the same game must not be played at the same time, so each request takes the game's lock
first. The code is in [`game-lock.ts`](../functions/src/handlers/game-lock.ts).

| Limit                        | Value                    | Why                                                   |
| ---------------------------- | ------------------------ | ----------------------------------------------------- |
| A lock lives                 | 10 s                     | A request that dies can't freeze its game for longer  |
| A request waits for its turn | 15 s                     | Longer than the lock of a dead request                |
| A request stops writing      | 1 s before its lock ends | Its last write arrives before the next request starts |

After 15 s, the player gets `GAME_BUSY`. The move was not played, so sending it again is safe.

Requests never wait during the pauses of a game: they would hold the lock. The next step is written in the
game with its time, and applied by a later request (see
[`pending-transition.ts`](../functions/src/pending-transition.ts)).
