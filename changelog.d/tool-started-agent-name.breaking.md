- **Hosts that tell trace events apart by whether they carry `agentName`:**
  `tool:started`, `tool:completed` and `tool:failed` now name the agent
  whose call it is. For a code_execution script's inner call (a `pytc-`
  id) that is the agent that ran the script. A call a module or the host
  makes names the `callerAgentName` it was given, or `'__ephemeral__'`.
  `tool:started` is now also raised for the tool-presentation, tune-out,
  reader, `prose_help` and `prose_locus` routes.
  - **Who needs to act:** a host that routes traces with an `agentName` to
    an inference handler and the rest to a tool handler, as connectome-host's
    subagent stream does. Handle `tool:*` events before that check. Code
    that builds a typed `tool:started`, `tool:completed` or `tool:failed`
    must now set `agentName`.
  - **Unchanged:** the events' other fields, their order, and that
    `tool:started` comes before the tool runs. A call refused before
    routing still raises only `tool:failed`. A module's, channel's or MCPL
    tool called through `executeToolCall` or `ModuleContext.callTool` still
    raises no `tool:started`.
