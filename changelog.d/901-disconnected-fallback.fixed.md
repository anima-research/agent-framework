- **Event coalescing (RFC-006):** an accepted deferred push whose server
  disconnected before it was rendered now reaches the agent as the text the
  push came with. It was dropped as if its authority had been revoked, and
  neither that turn nor one after a reconnect showed it. The same holds for a
  server that closes for good, one that drops during the render, one that has
  reconnected but not finished its policy exchange, and one still down after
  the host restarts. A push whose grant, feature set or channel was revoked
  before the disconnect, or that the server's configuration now denies, is
  still dropped. A revocation other than the configuration's isn't kept over
  a restart of the host: if the server is still down then, the push is
  delivered.
