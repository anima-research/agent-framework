- The channel context's `incoming` reference (`context/beforeInference`,
  MCPL §14.4) now tells servers the message the agent's current turn replies
  to, with its thread (#1100). That is the message that woke the turn, or,
  under `speech.locus: 'latest-inbound'`, the last message that re-pinned it
  since (an addressed message, or a follow-up in a channel the turn sent
  into), in whichever thread or channel, the turn's own included. It used to
  be the latest message delivered anywhere, which during a turn could be one
  in another thread or channel that the turn isn't answering, and the turn's
  later starts (a retry, a budget restart) were told that one. This changes
  only what AF tells servers: where a connector places a reply is up to the
  connector. A turn no single message woke or re-pinned (a batch, a timer),
  and one a `channel_open` moved to another channel, are told the latest
  delivered message, as before. A `channel_open` doesn't move a locked
  agent's turn (`proseRouting: 'locked'`), so that turn is still told its
  own message. A turn whose message's channel is no longer registered, or
  whose message came from an endpoint its server no longer connects to (a
  restart onto another url or command), is told none. An ephemeral run is
  still told none.
