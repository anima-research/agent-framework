- `FrameworkStartRefusal`, the class of every start `AgentFramework.create`
  refuses on purpose: the agent registry, the usage totals, the host mode,
  the tool-result guards, the deferred context writes, an agent's persisted
  settings, the coalescing receipts, the MCPL checkpoint trees and a server's
  host-managed state that can't be read or hold the wrong shape, and
  `framework/state` holding a non-object. The messages and causes are as they
  were; the class lets a host print the sentence as a refusal instead of a
  crash with a trace (#1108).
