- `logs/failures.log` no longer fills up with repeats of two lasting troubles.
  - An agent's memory work that meets a provider wait isn't reported as
    `context-maintenance-failed` any more, since no call was made. It's
    alerted as `context-maintenance-held` when the wait starts and as
    `context-maintenance-held-clear` when it's over, however often the
    provider renews it.
  - A server that stays down (`mcpl-down`) gets a record at first, when its
    error changes and once per 15 minutes, not one per attempt, and an
    `mcpl-down-clear` record when it's back. Each attempt from the fifth is
    still an `ops:alert` trace.
