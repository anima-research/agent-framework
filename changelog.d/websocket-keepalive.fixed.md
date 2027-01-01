- A WebSocket MCPL connection pings its server every 15 s and closes once
  45 s of pings in a row go unanswered, so a link that died without a close
  frame is noticed within about a minute. With `reconnect` it is redialed;
  without it the server is removed. A call sent meanwhile fails as unanswered.
  A working server is cut off too if it is too busy to answer for 45 to 60 s,
  or if one message takes that long to arrive. For such a server, raise
  `deadMs` in `McplServerConfig.keepalive` (`{ pingMs, deadMs }`), or set
  `keepalive` to `false` to turn it off.
