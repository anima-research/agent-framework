- `FrameworkConfig.externalContent` marks what host-named MCPL servers bring
  in as outside content: a per-message nonce block with host-side
  `src`/`from`/`signed` attributes, the body (and the author line in front of
  a channel message) escaped so it can't close the block or open like a host
  line. It covers channel messages, pushes, `channel_open` backscroll and
  context injections from `sources`, and the tool results of `toolServers`.
  Marking happens where a body is stored, so the wake gate and body digests
  read it as sent. Optional size cap (a preview plus the full text in the
  agent's workspace), the cap for named tool servers' results, and a
  per-sender flood hold that stores one line per run, doesn't wake the agent
  and never holds an addressed message. Off when absent; `ExternalContent`
  is exported.
