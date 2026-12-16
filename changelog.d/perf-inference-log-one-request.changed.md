- A finished turn's inference-log entry stores its context once, not twice:
  `request` is the last request sent, in the provider's form, and `response`
  no longer repeats it. Entries already stored are read as before.
