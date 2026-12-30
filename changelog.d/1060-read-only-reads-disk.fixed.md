- **Workspace mounts:** on a read-only mount, `read` now shows disk's text for a
  file whose stored copy differs from it with no record of where that copy came
  from (an `unknown-provenance` conflict, as in a store from before 0.22.0), and
  a note says so (#1060). It used to show the stored copy, so an agent could read
  months-old files. Nothing in the store changes: the stored copy and the
  conflict stay until the path is synced by name, and a change recorded as the
  agent's own is still the one shown. Where disk's copy can't be shown (a binary
  file, for example), the read shows the stored copy, and says that it's probably
  out of date and why disk's isn't shown.
