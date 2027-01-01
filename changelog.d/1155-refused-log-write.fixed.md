- A turn goes on when the store refuses its inference-log entry, as on a
  failing disk (#1155). The error escaped as an unhandled rejection, which ends
  a plain Node process, and an answered turn could be taken for a failed one.
  The entry is now left out of the log, and `[store-log]` lines on stderr say
  so once per outage and give the number left out when the log is written
  again. The process log (`processLogging.persist`) does the same. A turn whose
  final text reply the store refuses still fails.
