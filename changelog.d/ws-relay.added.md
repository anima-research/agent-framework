- `McplServerConfig.relay` names a relay on this machine for a WebSocket server's
  dials, so a host can leave a link with a process that outlives it. The relay's
  address is dialed with the server's url in its path; checks, identity, reference
  origins and logs still read `url`.
