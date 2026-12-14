- `resume()` no longer hangs on a maintenance pass whose provider call waits
  behind a turn the quiesce holds: it waits at most 30 s for the pass, then
  goes on.
