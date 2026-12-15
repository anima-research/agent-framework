- A turn ended by a direct `skip_reply` call answers the messages it had read
  in its own channel, so their queued wakes no longer start an empty turn
  right after it. (`skip_reply` from a script, through `toolsets--act` or as
  `>>skip_reply` doesn't count yet.) The scheduler's line for dropped wakes
  now says why.
