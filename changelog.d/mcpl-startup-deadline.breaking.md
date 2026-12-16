- **Hosts:** `AgentFramework.create()` no longer waits for every MCPL server.
  Startup connects run at once and get 10 s
  (`FrameworkConfig.mcplStartupWaitMs`), and the first `tools/list` 5 s more;
  a server still under way is opened and listed when it settles. A host that
  checks its servers right after `create()` must wait for those that
  `listMcplServers()` shows as `connecting`; one that needs every server and
  tool by then sets `mcplStartupWaitMs: Infinity`. Tools now come in the
  servers' configured order. Unchanged: how a failed connect is reported and
  retried.
