- `queryInferenceLogs` and `queryProcessLogs` without a filter, and so each
  `health--snapshot`, read only the entries they return. They parsed the whole
  log, which grows by an entry per stream and is never trimmed (#293). A
  filtered query still reads all of it, since its `total` counts every match.
