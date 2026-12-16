- **Hosts:** `AgentFramework.create()` no longer waits for every MCPL server.
  Startup connects run at once and get 10 s
  (`FrameworkConfig.mcplStartupWaitMs`), and the first `tools/list` 5 s more; a
  server still under way is opened and listed when it settles. A host that
  checks its servers right after `create()` must first poll `listMcplServers()`
  until none is `connecting`: one that rolls an update back when a server isn't
  connected would otherwise refuse a good update. `connecting` turns false
  before that server's tools are listed. A host that needs every server and
  tool at once sets `mcplStartupWaitMs: Infinity`. Tools come in the servers'
  configured order. Unchanged: how a failed connect is reported and retried.
