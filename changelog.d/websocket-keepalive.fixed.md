- A WebSocket MCPL connection pings its server every 15 s and closes once
  45 s of pings in a row go unanswered, so a link that died without a close
  frame is noticed within about a minute and, with `reconnect`, redialed. A
  call sent meanwhile fails as unanswered when the link closes.
  `McplServerConfig.keepalive` sets
  `{ pingMs, deadMs }` per server, or `false` to turn it off.
