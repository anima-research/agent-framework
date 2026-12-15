- A tool call that a legacy MCP or MCPL server's dropped connection left
  unanswered is sent once more after the reconnect, when the server lists the
  tool with `readOnlyHint` or `idempotentHint`. Any other call still fails as
  unknown.
