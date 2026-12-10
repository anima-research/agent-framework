- A turn the agent ends with `skip_reply` answers every message it had read,
  as a publish into the message's channel does: a wake queued during that
  turn for a message the turn already read is dropped, instead of starting a
  fresh turn right after the `skip_reply` with nothing new in it. A message
  stored after the turn ended keeps its wake.
