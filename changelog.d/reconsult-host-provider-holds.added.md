- **Hosts:** `AgentFramework.reconsultHostProviderHolds()` asks the
  `providerHold` hook again at once about every running host hold, where it
  was asked only when the hold's slice ended. A hold the host still wants is
  extended in place; one it no longer wants is released as at the end of its
  slice. Wait holds (a provider's stated wait) are left alone. It returns
  the names of the agents asked. Use it when the host's reason to hold has
  just changed, as after switching to a credential with quota left.
