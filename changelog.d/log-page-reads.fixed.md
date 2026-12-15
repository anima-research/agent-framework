- `queryInferenceLogs` and `queryProcessLogs` without a filter, and so each
  `health--snapshot`, read the log only as far back as the page goes, and
  usually no further. They parsed all of it, and it grows by an entry per
  stream and is never trimmed (#293). A
  filtered query still reads all of it, since its `total` counts every match.
