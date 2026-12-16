- A subagent in disabled prose mode no longer leaves an entry in
  `framework/state` for good. Every turn stores that state whole, so each entry
  made every later turn write more. The next start drops the entries already there.
