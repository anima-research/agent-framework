- **Workspace mounts:** a mount whose config leaves out `mode` is writable, and
  a `materialize` that names no mount now writes its files to disk too. It
  passed over such a mount and answered with success and a count of 0. The
  mount's watcher now also treats it as writable: where the mount is watched
  continuously, a root directory that's missing at start, or deleted later, is
  made, as for a `'read-write'` mount. A `'read-only'` mount is unchanged.
