# The statistics of the players

What the endpoints answer is in "Statistics" of the [`README`](../README.md). Why it is so:

- **Counted from the archived games, not with counters.** A counter would have to be right after every
  retry, every merge of accounts and every repair by hand. The games hold everything, including those from
  before the profile pages existed.
- **Saved with a mark of the games they come from** (a hash of the finished games in the player's list). A
  date would do for a new game, but not for a merge of two accounts, which adds older ones. When
  [`stats.ts`](../functions/src/stats.ts) changes what it counts, raise `VERSION` in
  [`player-stats.ts`](../functions/src/player-stats.ts): everyone's are then counted again.
- **Never saved with a game missing**, so an error while reading can't leave wrong numbers for good.
- **Names are never saved as the truth**: they come from the accounts at each request. The name in the last
  game together is only for an account that is gone or has no nickname.
- **A record can be seen by those who finished a game with the player**, and only the record: not who else
  they play with.

## Traps

- The reason a game ended isn't stored. It follows from the board: a side that won without its last policy
  won with Hitler, elected or executed. Who executed Hitler is the last President. In old games,
  `executedPlayerId` is often missing.
- Merging two accounts removes the saved statistics of everyone who played with the old one: they are saved
  under its id, which nobody has any more.
