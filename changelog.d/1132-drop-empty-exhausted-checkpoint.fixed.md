- An exhausted start that wrote no rows (no round ran and no tool calls were
  cut off) now drops the turn checkpoint it recorded and restores any evicted
  entry (#1132). Previously, each failed re-arm during an outage left an empty
  checkpoint on the 20-entry stack, pushing real turns off and making `/undo`
  step through empty starts before reaching turns from before the outage.
