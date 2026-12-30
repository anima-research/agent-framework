- **Hosts:** agent-framework now depends on `@animalabs/context-manager`
  `^0.31.0` (was `^0.30.2`), and accepts `@animalabs/membrane`
  `^0.8.0 || ^0.9.0 || ^0.10.0 || ^0.11.0` (was
  `^0.8.0 || ^0.9.0 || ^0.10.0`), the range that context-manager 0.31.0
  declares. So an install beside a host's own membrane 0.11.0 holds that one
  membrane. Before, it nested a 0.10 under agent-framework and
  context-manager.
  - **Who needs to act:** a host that depends on context-manager itself, that
    passes membrane its own `ModelRegistry` rows for OpenAI models, or whose
    own adapter sends the items of membrane's `OpenAIResponsesFormatter`.
  - **Migration:** take context-manager `^0.31.0` too. Beside a 0.30.x, an
    install holds two copies of context-manager, and a check of a class fails
    for what the other copy made. A host that declares membrane may stay on
    0.8, 0.9 or 0.10, or move to 0.11. With 0.11, one with OpenAI rows of its
    own adds `cacheWritePerMillion` to them, and `cacheWrite1hPerMillion` on
    the GPT-5.6 and GPT-6 rows that have a write price. One whose own adapter
    sends the formatter's items takes the new `cache_control` off each item
    first.
    [membrane 0.11.0's release](https://github.com/antra-tess/membrane/releases/tag/v0.11.0)
    has the rates. A host with no membrane of its own gets 0.11.0 on a fresh install.
  - **What changes with context-manager 0.31.0:** the history that the
    passthrough strategy (the default) and the windowed one select holds no
    tool result without its call. Where the newest message is a tool result,
    and it doesn't fit the budget together with its call and every message
    between them, the compile is refused: a turn ends with `over_budget`, and
    a direct `Agent.runInference` rejects with `OverBudgetError`, also where
    the compile is for the tool result guard's retry. With the direct API,
    rows stored in the agent's context manager before the round's first request
    count among those messages too (#1153). Before, the results
    could go out without their call, or the request had no messages. Where
    newer messages follow the pair and fit without it, passthrough leaves the
    call and its results out together, and the turn goes on. The first request
    after the upgrade can differ from the last one before it, which misses the
    provider's cache. On an agent with `thinkingBinding.binds`, the replies
    after the first changed message are then sent without their thinking. Under
    the windowed strategy, a result stored after its call has left the window
    moves the window's start back to the call, with the same miss and loss each
    time.
  - **Not covered:** a direct `Agent.runInference` with the tool result guard
    off (the default) adds the round's results after the compile, so they can
    still go out without their call, as before. A strategy of the host's own
    selects what it did.
  - **Unchanged:** the framework passes membrane no registry, so its own calls
    need nothing for the pricing change.
