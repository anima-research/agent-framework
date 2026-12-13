- The liveness watchdog no longer reads the main thread's wall clock from its
  worker. The main thread stamped `Date.now()` into shared memory on each beat
  and the worker compared it with its own `Date.now()`, so a step of the wall
  clock between the threads read as silence: a step forward of `thresholdMs`
  (30 s by default), as at a fresh VM's first NTP sync, killed a healthy
  process with `main thread unresponsive 30000ms`, and a step back hid a real
  wedge for that long. The main thread now bumps a heartbeat count (`Atomics`),
  and the worker measures on its own monotonic clock how long the count has
  stood still. The wedge report's `ageMs` is that measured silence (#1090).
