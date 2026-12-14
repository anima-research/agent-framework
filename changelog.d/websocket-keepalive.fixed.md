- A WebSocket MCPL connection pings its server every 15 s and ends the socket
  once 45 s worth of pings in a row have gone unanswered (a pong, a ping or a
  frame from the server counts as an answer), so a link that died without a
  close frame (a network stall, a sleeping laptop, a NAT timeout) closes
  within about a minute, with `no answer to N keepalive pings in a row`, and
  a server with `reconnect` on is dialed again. It used to look open until
  the OS gave up on it, and calls and pushes meanwhile were lost; a call
  sent while the link is being found dead now fails as unanswered when it
  closes. A host that was itself stalled or suspended keeps a healthy link.
  `McplServerConfig.keepalive` sets `{ pingMs, deadMs }` per server, or
  `false` to turn it off, for a server that can't answer a ping while it
  works.
