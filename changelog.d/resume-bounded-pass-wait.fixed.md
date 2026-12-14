- `resume()` no longer waits without end for a maintenance pass in flight.
  It waits at most 30 seconds for the pass before its fit check, and at most
  5 seconds for one between preview retries, then goes on as it does when a
  preview is unavailable. A pass whose provider call waits behind a turn the
  quiesce holds can't end before the resume does, so the resume, and the
  host, waited forever.
