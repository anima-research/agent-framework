- **`denyToolsAtDispatch`:** a heartbeat tool denied by one of its names,
  `heartbeat--x` or the older `mcpl--heartbeat--x`, is now refused by both, as
  `allowedTools` already allowed it by both. Before, a call by the other name
  still ran.
