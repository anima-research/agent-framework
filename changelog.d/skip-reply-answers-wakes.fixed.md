- A turn the agent ends by calling `skip_reply` directly answers, in the
  channel its speech went to, the messages it had read there, as a publish
  into that channel does: a wake queued during that turn for a message there
  that the turn already read is dropped, instead of starting a fresh turn
  right after the `skip_reply` with nothing new in it. A message heard in
  another channel keeps its wake, as it does when the turn speaks only
  elsewhere, and so does one stored while the `skip_reply` round ran or
  after. A `skip_reply` made from a script, through `toolsets--act` or as a
  `>>skip_reply` envelope doesn't count yet. The scheduler's line for a
  dropped wake now says why each was dropped.
