- A finished turn's inference-log entry stores its context once. It stored the
  compiled request, and again, inside the response, the last request membrane
  sent, each a blob of the whole context. The entry's `request` is now that
  last request, in the provider's form, which holds every round of the turn,
  and `response` leaves it out. Entries already stored are read as before.
