- A WebSocket MCPL connection pings its server every 15 s and ends the socket
  once it has heard nothing back, no pong and no frame, for 45 s. A link that
  died without a close frame (a network stall, a sleeping laptop, a NAT
  timeout) used to look open until the OS gave up on it, and calls and pushes
  meanwhile were lost; it now closes with `no answer to keepalive pings for
  N s`, and a server with `reconnect` on is dialed again.
