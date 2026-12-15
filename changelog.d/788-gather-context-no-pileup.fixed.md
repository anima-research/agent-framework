- A module whose `gatherContext` is still running past its budget isn't called
  again for that agent until the call settles or ten minutes pass, and each turn
  that skips it says so on stderr. Before, every turn started another call
  beside it (#788).
