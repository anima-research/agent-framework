- An idle event loop waits for the next event and otherwise looks 10 times a
  second, not 100. A request made outside an event can start up to 0.1 s later.
  `ProcessQueueImpl.pop()`, which nothing called, is replaced by `waitForPush()`.
