- **Workspace mounts:** a mount whose config leaves out `mode` is writable, and
  a `materialize` with neither `path` nor `mount` now covers it too. It passed
  over such a mount, and if nothing else was written, answered with success and
  a count of 0. It still skips mounts running direct, but covers one configured
  direct that runs as `'chronicle'` because it has held changes. The mount's
  watcher now also treats it as writable: where the mount is watched
  continuously, a root directory that's missing at start, or deleted later, is
  made, as for a `'read-write'` mount. A `'read-only'` mount is unchanged.
