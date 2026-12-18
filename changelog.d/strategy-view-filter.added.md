- `subconscious.viewFilter` (PersistentReaderConfig): a host's own filter on
  the persistent reader's view, set as its windowed-passthrough strategy's own
  `viewFilter` (context-manager's `ContextStrategy.viewFilter`), the seam a
  host's strategies for its residents take. A host that keeps rows out of its
  residents' conversation (an agent's dreams, shown in a block of their own)
  keeps them out of the reader's window too. `subconsciousContextOptions`
  takes it as `viewFilter`. It changes what the reader's arrivals read too:
  the reader's `agentSees` asks it (`noteArrival`, `noteSpokenTo`,
  `defaultAudience`), so a row it hides isn't one the reader sees.
- One rule everywhere with a strategy's own view: `agentSees` (arrivals,
  unread readers, passed-over pairs), `batchIsNewest` and `windowHolds` AND
  in the manager's strategy's `viewFilter`, read live, as compiles do. A
  strategy without one (every strategy before this) changes nothing, and so
  does any context-manager that doesn't export `STRATEGY_VIEW_FILTER`, which
  doesn't compose a strategy's filter either.
- `ModuleContext.queryMessages` takes `limit` and `reverse` (context-manager's
  query took them already).
- `HistoryModule.rowFilter`: a subclass's own filter on the rows `extract` (a
  range) and `search` read, applied before the page is cut, as the author
  filter is.
