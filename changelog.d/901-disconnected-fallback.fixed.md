- **Event coalescing (RFC-006):** A deferred batch can now reach the agent as
  its latest fallback after a transport loss before or during rendering, even
  without automatic reconnect. Until the server's next policy exchange ends,
  the host checks the batch against what the server had when it dropped.
  Reconnect reductions apply immediately; expansions wait for acceptance. A
  host restart, explicit disconnect, restart or connect, or a policy exchange
  ending without a grant clears that saved decision. Assembly without fresh
  authority then drops the batch.
