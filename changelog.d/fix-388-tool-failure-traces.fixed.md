- A module tool's call that fails is now traced as `tool:failed` with its
  error, where it was traced as `tool:completed`, so failure counts and
  dashboards see it (#388). That covers a result with `isError` or
  `success: false`, a module's throw, and a call refused before the module
  ran, such as one whose arguments don't fit. The same goes for a `drafts` or
  `sleep` call that fails, a `drafts` resend that didn't deliver every draft
  included. With no error text, the trace says `tool returned an error`. A
  listener that counts `tool:completed` for every finished call needs to
  count `tool:failed` too. What the agent reads is unchanged.
