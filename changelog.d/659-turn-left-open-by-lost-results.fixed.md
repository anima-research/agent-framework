- An agent answers again after the store refuses a write while its tool round
  is saved, as on a full disk (#659). The turn's stream kept waiting for the
  round's results, so the agent stayed silent until a restart. Now the turn
  ends as a failed one, and the agent is told its calls may have taken effect.
