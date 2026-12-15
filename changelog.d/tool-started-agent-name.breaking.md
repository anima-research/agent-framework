- **Hosts that route traces by whether they carry `agentName`:** `tool:started`,
  `tool:completed` and `tool:failed` now name the calling agent (for a
  script's inner call, the agent that ran the script), so handle `tool:*`
  events before that check. `tool:started` is now also raised for the
  tool-presentation, tune-out, reader, `prose_help` and `prose_locus` routes.
  Code that builds one of these events typed must set `agentName`. Unchanged:
  a call refused before routing raises only `tool:failed`, and a module,
  channel or MCPL tool called through `executeToolCall` or
  `ModuleContext.callTool` raises no `tool:started`.
