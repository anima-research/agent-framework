- A tool call made by a code_execution script names the script on
  `ToolCall.script` (its `id` and the starting call's `runCallId`), and
  `tool:started` carries it on every route. `id` is unique within one run of
  the process, and `runCallId` can repeat across turns.
