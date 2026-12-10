- `FrameworkConfig.externalContent` marks inbound channel messages and pushes
  from host-named MCPL servers as outside content: a per-message nonce block
  with host-side `src`/`from`/`signed` attributes, the body escaped so it
  can't close the block or open like a host line. Optional size cap (preview
  plus a spill file), per-sender flood hold (held messages go to disk and
  don't wake the agent), the cap for named tool servers' results, and
  external marking for named tool servers' results (`toolServers`, for tools
  that bring back third-party text such as a browser). Off when absent;
  `ExternalContent` is exported.
