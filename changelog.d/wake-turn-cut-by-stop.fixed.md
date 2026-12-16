- A resident whose turn an ordinary stop cuts off is woken after the next start,
  in the channel it was speaking in, and told when the host stopped. That covers
  a turn that was running, one still being assembled, and one waiting to be sent
  again. Before, the message it was answering stayed unanswered until something
  else woke it. Every `stop()` counts, so a host stopped to end a turn takes that
  turn up again at its next start; `quiesce({ abandon: true })` before the stop
  ends it for good. If the turn it is woken for is cut off by a stop too, it is
  woken once more. The third in a row is given up, with a line in the log that
  names the message; the count starts over once a turn of its completes. After a
  crash nobody is woken for it.
