- **Workspace mounts:** the two messages for a mount root that isn't the
  directory disk last agreed with now say that the agent can take the root
  itself, by calling `sync` with the mount and `acceptRoot: true`. The old
  words could be read as saying that only whoever runs the host can make that
  sync. For a root with the same inode on another device, as after a reboot
  that renumbers a volume, the message no longer sends the agent to whoever
  runs the host first: the sync overwrites nothing, and `ls` then shows
  whether it was another volume. For a replaced root, it does so only where
  the agent doesn't know why the root changed. What `sync` does, and when a
  root is refused, is unchanged.
