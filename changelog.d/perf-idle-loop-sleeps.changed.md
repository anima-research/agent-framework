- The event loop sleeps until something is queued. It used to look for work
  every 10 ms, 100 times a second for each host. It now looks once a second
  when nothing is queued, and 10 times a second while a request waits for its
  busy agent, which can start that request's turn up to a tenth of a second
  later than before. What is queued still wakes it at once.
- `ApiServer` polls its store subscriptions only while a client has one. It
  polled every 50 ms from `start()` on.
