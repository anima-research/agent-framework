- **Module authors:** `ModuleContext.callToolAs(agentName, call)` runs a tool
  call for an agent, held to that agent's `allowedTools` and
  `denyToolsAtDispatch` (#1124). A module tool that runs other
  tools for the agent that called it should use it, with the `callerAgentName`
  of the call it is handling, and refuse where the method is missing (an
  earlier framework). A tool the agent's `allowedTools` leaves out
  or its `denyToolsAtDispatch` names doesn't run, and the result is a failure
  that says so. Through `ctx.callTool`, which is unchanged and stays for work a
  module starts itself, such a tool lets its caller reach tools it may not
  call. Called this way a tool sees the agent as its caller, so a
  `channel_close` is recorded as the agent's own.
- `Agent.deniedAtDispatchTools` is the agent's `denyToolsAtDispatch` list, so a
  host that derives an agent can copy it to the child, entries for tools that
  aren't offered yet included (#1124).
