- **Modules:** during a store surgery (`switchBranch`, `rollbackToMessage`,
  `suppressMessages`), a module's edits and removals now wait in memory with
  its writes, in the order they came, and the release applies them on the
  branch that the move lands on. Before, they changed the branch that the
  move was leaving. So a rollback lost them, and a removal of the
  rollback's target made the rollback fail. At the release, a change is
  skipped if the branch that the move lands on doesn't hold its row, as for
  a row after a rollback's target. The branch that the move left keeps that
  row as it was. Before, such a change reached that branch if it came
  before the move switched branches. Where the move leaves the
  delivery agent's context manager refusing its work, the release keeps the
  change for the agent's recovery instead. A module's edits and removals
  also wait while that context manager refuses its work, as its writes
  already did, and the agent's recovery applies them. Until then, the
  module's `getMessage` and `queryMessages` show the changes that wait, and
  its `findMessageByExternalId` keeps a removed row's entry. A malformed
  edit, an edit of a shard, and a change of a row that the store doesn't
  hold still throw at once. Two kinds of change no longer throw at the
  module during a hold. One is an edit that the store refuses at the
  release, such as one that would split a tool pair. The other is a change
  of a row that an earlier change in the same hold removed, such as a
  second removal of one row. The release logs each, and where the store
  threw, a `store-held-lost` alert tells the operator.
