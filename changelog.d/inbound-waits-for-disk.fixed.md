- An inbound channel message or push event that arrives while the store's disk
  is full is no longer lost. Its server had already been told it was accepted,
  so nothing sent it again. It now waits in memory with those that come after
  it, and they reach the agent in order once the disk has 10 MB free. An ops
  alert (`store-disk-full`) says so, and another when they are delivered.
