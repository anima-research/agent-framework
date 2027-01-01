- **Workspace mounts:** on a read-only mount that keeps its files in the store,
  `read` now shows disk's current text for an `unknown-provenance` conflict with
  no store-origin mark or disk evidence for the path, as in a store from before
  0.22.0 (#1060). It used to show the stored copy, so an agent could read
  months-old files. The stored copy, which may be an old one or an unpushed
  draft, isn't replaced, and a note says so. Conflicts are recorded as before.
  Where disk's file is binary or over the mount's size limit, `read` shows the
  stored copy, with a warning.
