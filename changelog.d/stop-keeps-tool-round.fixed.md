- After a host stop or a quiesce's abandon, an agent keeps the tool round it
  was in (#420). The round was dropped with nothing said, so after a restart
  the agent couldn't tell that it had sent a message or written a file, and
  could do it again. The round is now stored with the results that came back,
  and each other call says its outcome is unknown.
