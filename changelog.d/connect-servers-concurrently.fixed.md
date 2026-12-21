- Startup connects its MCPL servers at once instead of one after another,
  so a start costs the slowest handshake, not the sum: a server that
  doesn't answer `initialize` used to hold every server after it in the
  list for its whole 30 s timeout (two such servers, 60 s before the
  framework was up). Each server keeps its own fail-open on error, and a
  Discord-awareness accounting failure still ends the start, once the other
  connections have settled (#1128).
