- `create()` no longer waits on a slow or unanswering MCPL server: startup
  connects run concurrently and are waited for at most `mcplStartupWaitMs`
  (new `FrameworkConfig` field, default 10 s). A connect still under way
  then goes on in the background, and its planes open and its tools are
  listed when it settles. Startup's first `tools/list` asks every server at
  once and publishes what has answered by the deadline (at least 5 s after
  the connects); a server that answers later is listed then. Before, each
  connect (up to its 30 s handshake timeout) and each first `tools/list` (up
  to its 60 s request timeout) ran in series, so a few unanswering servers
  held a host's start for minutes. `mcplStartupWaitMs: Infinity` keeps the
  old wait-for-every-server behaviour.
