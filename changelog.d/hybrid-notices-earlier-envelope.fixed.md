- **Hybrid prose routing:** a notice no longer says flatly that plain speech
  lands in the turn's channel when an earlier `>>>` of the turn may decide
  otherwise (#713, #757). The `channel_open` result, and the `[routing]`
  notices that the conversation moved or that someone addressed the agent from
  another channel, now add that such a `>>>` can still decide where plain
  speech goes, and that each lasts until the next one or the end of the turn.
  Only the wording changes, and only in hybrid mode.
