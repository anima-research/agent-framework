- **Hosts:** agent-framework now depends on `@animalabs/context-manager`
  `^0.30.2` (was `^0.29.0 || ^0.30.0`), and accepts `@animalabs/chronicle`
  `^0.6.0 || ^0.7.0 || ^0.8.0 || ^0.9.0` (was `^0.6.0 || ^0.7.0 || ^0.8.0`),
  the range that context-manager 0.30.2 declares. So an install beside a
  host's own chronicle 0.9.0 holds that one chronicle. Before, it nested a 0.8
  under agent-framework and context-manager.
  - **Who needs to act:** a host that depends on context-manager itself.
  - **Migration:** take context-manager `^0.30.2` too. Beside a 0.29.x, or a
    0.30.0 or 0.30.1 pinned exactly, an install holds two copies of
    context-manager, and a check of a class fails for what the other copy
    made. A host that declares chronicle may stay on 0.6, 0.7 or 0.8, or move
    to 0.9. A lockfile's 0.6, 0.7 or 0.8 is still admitted.
  - **When the framework's chronicle becomes 0.9.0:** on a fresh install, a
    host with no chronicle of its own gets 0.9.0, where it got 0.8. chronicle
    0.9.0's stores open both ways with older releases. Its breaking changes
    reach a host through context-manager's history queries, which throw where
    the log can't be read; the framework's own code calls none of the changed
    queries and matches none of the messages 0.9.0 changes. The full notes are
    in
    [chronicle 0.9.0's release](https://github.com/anima-research/chronicle/releases/tag/v0.9.0).
