- An agent whose turns keep failing for the same reason, one the provider calls
  final (a spent balance, a revoked token), no longer sends one more request at
  every wake. From the third equal failure in a row its wakes are held for about
  a minute, then twice as long after each further one, up to 10 minutes, and
  start one turn afterwards. `/unstick`, a nudge, `release-provider-wait` and a
  restart end the pause at once.
