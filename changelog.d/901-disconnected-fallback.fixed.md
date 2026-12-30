- **Event coalescing (RFC-006):** an accepted deferred push whose server
  disconnected before or while it was rendered now reaches the agent as the
  content of its latest notice (the fallback, §5.3), whether or not the server
  is set to reconnect. It was dropped as if its authority had been revoked, and
  neither that turn nor one after a reconnect showed it. Until the server's next
  policy exchange ends, the host checks the push against the grant and feature
  sets the server had when it dropped. On a reconnect, what the server's new
  declaration takes away is gone at once, and what it adds waits for the policy
  to be accepted. As before, a push is dropped if its grant, feature set or
  channel is missing when the turn is assembled, and also if the server is down
  after a restart of the host or after an operator disconnected, restarted or
  connected it, or if its policy exchange ended without a grant.
