- **Workspace mounts:** on a read-only mount, a file whose stored copy differs
  from disk's, with no record of where that copy came from (one stored before
  0.22.0, for example), now takes disk's copy (#1060). Reads used to show the
  old copy and call it a conflict (`unknown-provenance`) until each path was
  synced by name. Conflicts of that kind already in the store clear as the
  files are next read, listed or synced. A change recorded as the agent's own,
  from when the mount was read-write, stays a conflict, and `sync` with
  `acceptRoot` on a read-only mount records its drafts so before it takes disk's
  copy of the other files. An unpushed change with no such record gives way to
  disk: one from before 0.22.0, or one whose record was cleared by a changed
  mount path or by an `acceptRoot` while the mount was still read-write. A
  stored file that disk no longer has is still kept, and read-write mounts are
  unchanged.
