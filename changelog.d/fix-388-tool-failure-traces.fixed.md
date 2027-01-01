- A module tool's call from the model or a script that fails is now traced as
  `tool:failed` with its error, where it was traced as `tool:completed`, so
  failure counts and dashboards see it (#388). That covers a result with
  `isError` or `success: false`, a module's throw, and a call whose arguments
  don't fit the tool, which the module never gets. The same goes for a
  `drafts` or `sleep` call that fails, a `drafts` resend that didn't deliver
  every draft included. With no error text, the trace says
  `tool returned an error`. A listener that counts `tool:completed` for every
  finished call needs to count `tool:failed` too. What the agent reads is unchanged.
