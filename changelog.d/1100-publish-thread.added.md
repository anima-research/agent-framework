- `channel_publish` takes an optional `threadId`, and
  `ChannelRegistry.publishForAgent` an optional `{ threadId }`, sent as an
  optional `threadId` on `channels/publish` (a host extension of MCPL §14.3:
  a server that doesn't read it places the message as before) (#1100). Left
  out, nothing changes on the wire. A delivered `channel_publish` now says
  where it was posted: its result is the connector's receipt plus
  `serverId`, `channelId` and, where the server's receipt or the call names
  one, `threadId`. Plain speech names no thread.
