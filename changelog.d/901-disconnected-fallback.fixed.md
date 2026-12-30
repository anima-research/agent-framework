- **Event coalescing (RFC-006):** an accepted deferred push whose server
  disconnected before it was rendered now reaches the agent as the content of
  its latest notice (the fallback, §5.3). It was dropped as if its authority
  had been revoked, and neither that turn nor one after a reconnect showed it.
  The same holds for a server that drops during the render, one that isn't set
  to reconnect, and one that has reconnected but not finished its policy
  exchange. A push whose grant, feature set or channel was withdrawn is still
  dropped. As before, so is one whose server is down after a restart of the
  host or after an operator disconnected, restarted or connected it, and one
  whose server's policy exchange ended without a grant.
