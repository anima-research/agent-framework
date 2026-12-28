- `MessageQuery` (`ModuleContext.queryMessages`) types `limit` and `reverse`,
  which context-manager already applied: `reverse` returns newest first, and
  `limit` cuts the page after it while `totalCount` counts every match.
  While a module's removals wait in memory (a hold or a recovery), they are
  overlaid before `reverse` and `limit` now, so a removed row no longer takes
  a place in the page: `{ limit: 1, reverse: true }` with the newest match's
  removal held returned no row, and now returns the next newest.
