- **Wake rules read the tags of events that don't come from an MCPL server**
  (#415): an `external-message`, an `api:message` or a module's own event. A
  rule that named tags in `tagsAny` or `tagsAll` never matched such an event,
  `tagsNone` always let it through, and a debounced one never counted as
  addressed. The gate, `gate.js` included, now gets the tags in the event's
  `metadata.tags` and in its own `tags` field as the event's `tags`, with the
  implied ones added as for an MCPL event (`chat:mention` adds
  `chat:addressed`). Events without tags reach the gate as before.
  - **Before upgrading, check each rule that names tags, each suppress rule,
    and a `gate.js` that reads `tags`:** a rule may start to match these
    events, or stop. To limit a rule to MCPL channel messages and pushes
    (heartbeats count as pushes), give it the scope
    `["mcpl:channel-incoming", "mcpl:push-event"]`.
  - **A `debounce` or `judge` rule that now takes such an event can wake more
    agents than the event asked for.** Its batch, once delivered, wakes every
    resident and conversation fork, and may quote the event, whatever agents
    the event's wake was for and whatever their `triggerSources`, as a batch
    of these events already did under a rule that names no tags. A `judge`
    rule sends the event's text to its judge first, which may decide to wake
    nobody.
  - Suppress rules, which read only a module event's `tags` field until now,
    read its `metadata.tags` too: one that names tags can now hide such an
    event, and an event whose `metadata.tags` say it's addressed is no longer
    hidden, even by one that names none.
  - In a debounced batch, one tagged `chat:system` is a notice, as an MCPL
    event is, and an addressed one doesn't take the reply away from a channel
    an MCPL event of the batch gives. The latter also holds for a host that
    runs `EventGate` itself and already passed tags, but no channel, for its
    own events: such a batch may now have a reply route where it had none.
  - A tag named as a property every object has, such as `constructor`, no
    longer makes the event that carries it fail, an MCPL event included.
