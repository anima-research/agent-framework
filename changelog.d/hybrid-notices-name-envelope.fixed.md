- **Hybrid prose routing:** notices no longer say plain speech lands in the
  turn's channel while an earlier `>>>` of the turn decides otherwise (#713,
  #757). The `channel_open` result, the `[routing]` notices that the
  conversation moved or that someone addressed the agent from another channel,
  and the `focus` or all-except `tune_out` result now name the channel the last
  `>>>` named, or say the speech stays private or is held as drafts. If words
  from earlier in the turn may still be waiting to be routed, the notice says a
  `>>>` among them decides. The next turn whose plain speech
  lands in the new channel is then told so when it starts. Where speech goes is
  unchanged.
