- **Hosts:** an agent's history is now compressed while its turn runs. A new compression call waited for the turn to end,
  so an agent in long turns added messages faster than they were summarized, until its context no longer fit its budget.
  Since 0.35.0 a turn starts beside a compression call; now a compression call starts beside a turn too.
  - **Who needs to act:** a host with an agent on a model whose provider refuses a large call for the rate its input
    tokens per minute grow at, as Claude 3 Opus does (#114).
  - **Migration:** set `primaryWaitsForAuxiliary: true` in that agent's config. It now keeps turns and compression calls
    apart in both directions. An agent that has it already keeps today's behavior.
  - **Unchanged:** compression calls run one at a time, and a provider's stated wait, an acceleration cooldown and a
    host's hold still stop them.
