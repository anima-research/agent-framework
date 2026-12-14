- `AgentConfig.compressionSystemPrompt`: when true, the agent's context
  manager is served the agent's current system prompt, with its
  system-position injections as its requests carry them, before each
  request, so its summaries and merges are written in the agent's voice. A
  prompt whose injections are gone is replaced, an empty one clears it, and
  a preview (`dryRun`) changes nothing. It needs a context manager with
  `replaceSystemPrompt` (context-manager#518); with an older one it does
  nothing and the agent warns once. Off by default.
