- A start whose inference ends exhausted without running a round or cutting
  off tool calls now drops the turn checkpoint it recorded and restores any
  evicted entry (#1132); rows the framework wrote for such a start (stored
  context injections, routing and draft notices) then go with the previous
  turn's undo. Previously, each failed re-arm or retried silent heartbeat
  during an outage left an empty checkpoint on the 20-entry stack, pushing
  real turns off and making `/undo` step through empty starts before reaching
  turns from before the outage.
