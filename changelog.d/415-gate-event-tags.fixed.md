- **Wake rules read the tags of events that don't come from an MCPL server**
  (#415): an `external-message`, an `api:message` or a module's own event. The
  gate was never given them, so a rule with `tagsAny` or `tagsAll` never
  matched such an event, `tagsNone` always let it through, and a debounced one
  never counted as addressed. The gate, `gate.js` included, now gets the tags
  in the event's `metadata.tags` and in its own `tags` field, with the implied
  ones added as for an MCPL event (`chat:mention` adds `chat:addressed`).
  **Existing rules may start to match, or stop matching, these events:** check
  each rule that names tags and can take them. Suppress rules, which read only
  a module event's `tags` field until now, read its `metadata.tags` too: one
  that names tags can now hide such an event, and an event whose
  `metadata.tags` say it's addressed is no longer hidden. In a debounced
  batch, one tagged `chat:system` is now a notice, as an MCPL event is, and an
  addressed one doesn't take the reply away from a channel an MCPL event of
  the batch gives. The gate still doesn't route a reply to a channel named in
  such an event's own metadata. Events without tags are gated as before.
