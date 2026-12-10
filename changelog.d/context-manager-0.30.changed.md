- **Hosts:** agent-framework now accepts `@animalabs/context-manager`
  `^0.29.0 || ^0.30.0` (was `^0.29.0`). Beside a host's own context-manager
  0.30.0 an install holds that one copy; before, npm nested a 0.29.0 under
  agent-framework, and a check of a class failed for what the other copy
  made. A host on 0.29.x stays there, and a fresh install with no
  context-manager of its own gets 0.30.0. context-manager 0.30.0 declares the
  membrane and chronicle ranges that 0.29.0 does, and adds no bracket opening
  to an agent's context. Its own breaking change,
  `CompressionQuarantineRecordView.recordedCategory` widening to
  `string | null`, reaches a host that reads that view; this package doesn't.
  context-manager's changelog for 0.30.0 lists the rest.
