- `FrameworkConfig.mcplStartupWaitMs` bounds how long `create()` waits for its
  MCPL servers' startup connects and first `tools/list`; a server still under
  way is opened and listed when it settles (`listMcplServers()` shows it as
  `connecting`). Unset, nothing changes.
