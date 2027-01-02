- **Hosts and module authors whose own events carry `tags` or `metadata.tags`,
  and whoever writes the gate rules there:** the gate now reads those tags
  (#415). This covers an `external-message`, an `api:message` and a module's
  own event. Until now, a wake rule that named tags in `tagsAny` or `tagsAll`
  never matched such an event, `tagsNone` always let it through, and a
  debounced one never counted as addressed. The gate, `gate.js` included, now
  gets the tags in the event's `metadata.tags` and in its own `tags` field as
  the event's `tags`, with the implied ones added as for an MCPL event
  (`chat:mention` adds `chat:addressed`).
  - **Who needs to act:** a host that pushes such events or runs a module that
    does, if it has a rule that names tags, a suppress rule, a `debounce` or
    `judge` rule that takes these events, or a `gate.js` that reads `tags`;
    and a module author whose events carry either key.
  - **Migration, rules:** check each of those rules, since it may start to
    match these events, or stop. To limit a rule to MCPL channel messages and
    pushes (heartbeats count as pushes), give it the scope
    `["mcpl:channel-incoming", "mcpl:push-event"]`.
  - **Migration, modules:** don't pass on a `tags` list that came from someone
    else, in the event or in its `metadata`. Whoever wrote it could mark the
    event addressed, which no suppress rule hides. Set the tags yourself, or
    leave the key out.
  - **A `debounce` or `judge` rule that now takes such an event can wake more
    agents than the event asked for.** Its batch, once delivered, wakes every
    resident and conversation fork, and may quote the event, whatever agents
    the event's wake was for and whatever their `triggerSources`, as a batch
    of these events already did under a rule that names no tags (#243).
  - **A `judge` rule that now takes such an event asks its judge, a model, even
    if nobody is woken in the end.** The judge is sent a preview of an agent's
    system prompt and recent conversation, which may hold the event's whole
    text, and a list of the batch's events with up to 200 characters of each.
    The framework has a judge unless `gate.judge.enabled` is `false`; without
    one, the rule acts as a debounce. So check that this model may see these
    events, and what the calls cost.
  - **A `judge` rule that already took these events** now tells its judge when
    one is addressed to the agent, which may change the verdict.
  - **Suppress rules**, which read only a module event's `tags` field until
    now, read its `metadata.tags` too: one that names tags can now hide such
    an event, and an event whose `metadata.tags` say it's addressed is no
    longer hidden, even by one that names none.
  - **In a debounced batch**, one tagged `chat:system` is a notice, as an MCPL
    event is, and an addressed one doesn't take the reply away from a channel
    an MCPL event of the batch gives.
  - **Hosts that run `EventGate` themselves** and already passed tags for
    their own events: an addressed event of theirs with no channel now gives
    way to any addressed event that is from MCPL or has a channel, even an
    older one, where the newest won before. So a batch may now have a reply
    route where it had none. In a batch with no other addressed event, it no
    longer empties the wake's `batchChannels`.
  - **Unchanged:** events without tags, which reach the gate as before, with
    no `tags` key; how rules match MCPL events; and
    agent-framework's other events of its own, its built-in modules' and
    connectome-host's own inputs, none of which carry tags. No sibling package
    needs a new version.
