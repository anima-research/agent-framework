- `denyToolsAtDispatch` refuses a heartbeat tool under both of its names,
  `heartbeat--x` and `mcpl--heartbeat--x`, whichever one it lists, as
  `allowedTools` allows both (#1125). Before, the tool still ran under the name
  that wasn't listed.
