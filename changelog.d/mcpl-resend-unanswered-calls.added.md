- `McplServerConfig.resendUnansweredCalls`: for a legacy MCPL server whose
  tool calls are safe to repeat, a tool call whose connection closed before
  the server answered is sent once more when the host has reconnected
  (waiting at most the server's `requestTimeoutMs`), instead of failing as
  "whether the request took effect is unknown". Off by default.
