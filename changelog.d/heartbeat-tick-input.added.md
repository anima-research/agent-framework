- **Hosts:** `FrameworkConfig.heartbeat.tickInput`, a function each
  scheduled tick asks for text as it falls due. What it returns is added to
  the tick's message on a line of its own, for a host with something current
  to tell the agent at each tick. Nothing, a rejection, or no answer within
  30 seconds leaves the tick its message alone; a manual tick doesn't ask.
