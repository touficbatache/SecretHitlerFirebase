# What the app writes in the database itself

Everything goes through the API. The app may write in the Realtime Database itself only when all of these are
true:

1. It changes nothing in the game: not its state, its result, its statistics or who may see what.
2. The player only writes under their own id.
3. The database rules can check it completely, and tests prove what they refuse
   ([`database-rules.test.ts`](../functions/test/database-rules.test.ts)).
4. The API would be clearly worse: it has to be instant, or only the open connection knows it.

If one is missing, or in doubt: an endpoint. A new direct write is always named in the plan, with its reason,
and needs the owner's OK.

| What                               | Where                                    | Why not the API                                                                                                                      |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Who is connected                   | `ongoingGames/<code>/connected/<player>` | Only the open connection knows when a player drops: the database itself writes it then                                               |
| Reactions                          | `reactions/<code>/<player>`              | One that comes after a cold start comes too late. The server still decides who can react: it writes `canReact` in each player's view |
| Who watches a public game          | `watchers/<code>/<user>`                 | Older than this rule: it passes the first three, and doesn't have to move                                                            |
| The player's nickname and settings | `users/<user>`                           | The same                                                                                                                             |
