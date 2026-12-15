- **Hosts:** `McplServerConfig.onDemand: true` runs a stdio tool server only
  while it's used. It starts at connect, for its tool list, is stopped after
  five minutes with nothing to answer, and starts again at the next call,
  which waits for it. Its tools stay listed meanwhile. Set it only for a
  server that keeps nothing between calls and does nothing between them. A
  server that speaks MCPL, or has sent a message of its own, is kept running
  whatever the setting says. It's refused for a network server and for
  `protocol: 'modern'`. Without it, every server runs as before.
