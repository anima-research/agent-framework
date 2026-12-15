- An idle framework sleeps until something is queued. Its event loop used to
  look for work every 10 ms, 100 times a second for each host, and now looks
  once a second when nothing wakes it. What is queued wakes it at once, and is
  still handled about 10 ms later.
- `ApiServer` polls its store subscriptions only while a client has one. It
  polled every 50 ms from `start()` on.
