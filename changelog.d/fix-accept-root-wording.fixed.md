- **Workspace mounts:** the two messages for a mount root that isn't the
  directory disk last agreed with now say who does what: whoever runs the
  host says which directory it is, and the agent can take the root itself, by
  calling `sync` with the mount and `acceptRoot: true`. The old words could
  be read as saying that only whoever runs the host can make that sync. What
  `sync` does, and when a root is refused, is unchanged.
