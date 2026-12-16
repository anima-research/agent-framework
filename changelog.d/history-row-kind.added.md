- `history--extract` and `history--search` return a row's classification and
  filter by it. A returned row carries `rowKind` ("injection:<namespace>" for
  a stored context injection, otherwise its `metadata.kind`) and `tags` (its
  `metadata.tags`, such as an MCPL event's) where it has them; plain
  conversation carries neither. The new `rowKind` / `excludeRowKind`
  arguments (arrays of exact kinds) are applied where the author filter is,
  before the page is cut, with the same `maxScan`, `truncated` and `resume`.
  A resume hint now asks for "the same arguments", and the refusal of a
  resume without a filter names the row-kind filters too. `semantic_search`
  is unchanged: it keeps its own `kinds` and still leaves stored injections
  out.
