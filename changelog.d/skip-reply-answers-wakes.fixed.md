- A turn ended by a direct `skip_reply` call answers the messages it had read
  in its own channel, so their queued wakes no longer start an empty turn
  right after it. They stay if a post of the turn's plain speech failed or was
  still on its way. (`skip_reply` in explicit prose mode, from a script,
  through `toolsets--act` or as `>>skip_reply` doesn't count yet.) The
  scheduler's line for dropped wakes now says why.
