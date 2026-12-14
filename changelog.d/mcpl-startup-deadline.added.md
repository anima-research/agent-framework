- `FrameworkConfig.mcplStartupWaitMs`: a host can bound how long `create()`
  waits for its MCPL servers. Unset (or `Infinity`), nothing changes: each
  startup connect, and the first `tools/list`, is waited for in turn. With
  a number of milliseconds, the startup connects run at once and `create()`
  waits for them at most that long. A connect still under way goes on in
  the background; `listMcplServers()` gives it `connecting: true` until it
  settles, and then its planes open and its tools are listed. The first
  `tools/list` asks every server, legacy and modern, at once, and publishes
  what has answered by the deadline, or 5 s after the connects if that is
  later. `create()` gives it at most 5 s more. A server that answers later
  has its answer kept and its tools offered when it answers, with the notice
  any tool change gives. The tools come in configured order. A stop while a
  startup connect is still under way raises no `mcpl-down` alert. A value
  that is not a number of milliseconds, 0 or more, is refused; one no timer
  can wait for (2^31 ms or more) waits for every server.
