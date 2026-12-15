- The heartbeat's texts reuse one date formatter per time zone. Each time they
  showed made its own, up to three per reminder, and `healthSnapshot` words
  every reminder at each read, so a host with many reminders spent much of a
  `/healthz` answer making formatters.
