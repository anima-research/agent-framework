- A stored `afterUser` injection keeps its source reference. An injection
  whose `metadata.source` is `{ id, revision? }` has it copied into its
  row's mark (`contextInjection.source`, read by `storedInjectionMarkOf`),
  on every row of it, shards included, so a host can find the rows a record
  was placed as without matching their text. The id is kept up to 256
  characters and the revision up to 128; a longer id drops the source, a
  longer revision drops the revision only, and nothing is truncated
  (`injectionSourceOf`). The same-content check compares the source as
  well: identical text under another source id or a new revision is stored
  again. An injection without a source hashes as before, so rows stored by
  earlier versions still match.
