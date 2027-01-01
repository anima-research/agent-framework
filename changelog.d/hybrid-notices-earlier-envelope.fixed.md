- **Hybrid prose routing:** the in-turn `channel_open` result, and the
  `[routing]` notices that the conversation moved or that someone addressed
  the agent from another channel, no longer say flatly that plain speech lands
  in the turn's channel (#713, #757). They name it as the default, and say that
  the last `>>>` the router acted on this turn decides instead. The third also
  says when that default channel is inbound-only. Only the wording changes, and
  only in hybrid mode.
