- The build no longer fails in the branch-move re-marking of held messages:
  held edits and removals, which carry no tune-out metadata, are skipped
  there instead of being read as held writes. 0.37.0 was tagged but never
  published because of this.
