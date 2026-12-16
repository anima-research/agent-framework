- `framework.returnResultAsMessage(name)`: a host that stops waiting for a run
  whose result was to return as the call's own result says so, and the result
  returns as a message. If a restart cuts the run off, its recipient is told,
  as for a run started in the background.
