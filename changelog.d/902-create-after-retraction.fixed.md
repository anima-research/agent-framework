- **Event coalescing (RFC-006):** a deletion notice now stays in the agent's
  context when its subject comes back before the agent has read it. While the
  host still tracks the subject, the next create or edit after a retraction
  answered `noted` is answered `appended`, or `first` when it's deferred. It
  was answered `replaced` and removed the notice, so the agent never learned
  of the deletion. A second retraction leaves an earlier notice in place too,
  and nothing sent later for the subject withdraws the wake that a notice
  queued: that wake no longer carries `coalescingSubject`, though the stored
  message still does. `priorEventId` no longer names a notice recorded by this
  version; state and receipts from an older one can still name one.
