- MCPL streamed tool input (RFC-017 draft): a server that advertises
  `toolInput.streaming` and declares `_meta["mcpl/streamInput"]` on a tool
  gets that string argument as the model writes the call, in
  `tools/input/chunk` notifications (`last` on the one that completes it),
  before the `tools/call`, which then carries `_meta["mcpl/toolCallId"]`. A
  call that doesn't follow (a refused attempt, a stream that ends without
  it, a call the host doesn't run) ends with `tools/input/abort`. Such a
  tool is sent to the provider with membrane's `eagerInputStreaming`, and
  only turns that offer one ask membrane for argument fragments. Native tool
  mode only. A round the tool result guard may still discard streams
  nothing: with the guard on, only a call in the first round of a turn
  streams. On a membrane before 0.10.0 nothing streams, and on Bedrock
  nothing does before 0.11.0. On Anthropic with a 0.10 membrane an argument
  arrives in one chunk just before the call. An operator turns it off for a server
  with `disabledCapabilities: ['toolInput.streaming']`.
