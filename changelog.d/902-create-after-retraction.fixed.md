- **Event coalescing (RFC-006):** a deletion notice now stays in the agent's
  context when its subject comes back before the agent has read it. A new
  occurrence after a retraction is answered `appended`, or `first` when it's
  deferred, and is added after the notice. It was answered `replaced` and
  removed the notice, so the agent never learned of the deletion. A second
  retraction leaves an earlier notice in place too, and nothing sent later for
  the subject withdraws the wake that a notice queued. After a retraction,
  `priorEventId` no longer names the notice.
