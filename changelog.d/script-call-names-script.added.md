- A tool call made by a code_execution script names the script on
  `ToolCall.script`: its `id`, and `runCallId`, the id of the code_execution
  call that started it. The module that handles the call reads it there,
  and `tool:started` carries it on every route (module, MCPL, channel and
  the framework's own tools), so a host can tell which of an agent's
  running scripts made a call. Only the script bridge sets it: a call made
  with `executeToolCall` or a module's `callTool` carries none, whatever its
  caller put on it. `id` is unique within one run of the process;
  `runCallId` is the call's id as dispatched, not RFC-007's `toolCallId`.
