- **Module authors:** `ModuleContext.callToolAs(handled, call)` runs a tool
  call for the agent whose call a module was handed, held to that agent's
  `allowedTools` and `denyToolsAtDispatch` (#1124). A module tool that runs
  other tools for the agent that called it should use it, passing the call
  object its `handleToolCall` was given (not a copy), and refuse where the
  method is missing (an earlier framework). That object works for the module
  it was given to, until the agent or the module stops, also after the tool
  has answered. Through `ctx.callTool`, which is unchanged and stays for work a
  module starts itself, such a tool lets its caller reach tools it may not
  call. The call doesn't run, and the result is a failure that says why, when
  the agent's lists keep the tool from it, when no running agent made the
  handled call, and for the agent's own verbs (`think`, `journal`,
  `skip_reply`, `drafts`, `prose_locus`), as through `callTool`; a
  `code_execution` script it starts can still use the first four, as one
  `callTool` starts can. It belongs to no turn. A `channel_close` made through
  it is recorded as the module's, as one made through `callTool` is, so the
  agent isn't told that it closed the channel itself.
- A `module:tool-call` trace names the module behind each call it makes for an
  agent through `callToolAs`, under the call's id (#1124).
- `Agent.deniedAtDispatchTools` is the agent's `denyToolsAtDispatch` list, so a
  host that derives an agent can copy it to the child, entries for tools that
  aren't offered yet included (#1124).
