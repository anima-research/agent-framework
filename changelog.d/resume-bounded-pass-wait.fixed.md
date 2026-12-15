- `resume()` no longer hangs on a maintenance call parked behind a turn the
  quiesce holds, or behind a provider hold: the call is withdrawn, as under a
  surgery, and a later pass makes it.
