- The channel context's `incoming` reference (`context/beforeInference`,
  MCPL §14.4) names the message that woke the agent's current turn, with its
  thread, while the turn is still in that message's channel (#1100). It used
  to name the latest message delivered anywhere, so a message delivered in
  another thread while the agent was answering pointed a threaded connector
  at the wrong thread. A turn no single message woke (a batch, a timer), and
  one a re-pin or `channel_open` moved to another channel, are told the
  latest delivered message, as before. A `channel_open` doesn't move a
  locked agent's turn (`proseRouting: 'locked'`), so that turn is still told
  its own message. A turn whose message's channel is no longer registered is
  told none. An ephemeral run is still told none.
