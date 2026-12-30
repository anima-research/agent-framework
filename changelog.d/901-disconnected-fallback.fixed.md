- **Event coalescing (RFC-006):** an accepted deferred push whose server
  disconnected before it was rendered now reaches the agent as the content of
  its latest notice (the fallback, §5.3). It was dropped as if its authority
  had been revoked, and neither that turn nor one after a reconnect showed it.
  The same holds for a server that drops during the render, one that isn't set
  to reconnect, and one that has reconnected but not finished its policy
  exchange. A push whose grant, feature set or channel was withdrawn before
  the disconnect is still dropped, as is one whose server the operator
  disconnected or restarted, or that is down when the host starts.
