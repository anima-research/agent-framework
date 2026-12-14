- An ephemeral run (a subagent or a fork) whose start is refused for its
  budget while its context has compression pending now runs that
  compression in the start, up to 4 ticks at a time, and compiles again, at
  most 16 times, instead of handing the first refusal to its error policy.
  Each tick counts as the run's progress for its idle watchdog, and each
  round writes one `[ephemeral-start]` stderr line. A fork's copied context,
  or a run that read large files, used to end at its first refused compile;
  a resident's refused start is still the budget hold's.
