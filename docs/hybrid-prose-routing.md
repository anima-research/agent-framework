# Hybrid prose routing (`>>>destination`)

Hybrid routing preserves ordinary frozen-locus speech while allowing a resident
to explicitly publish one or more prose envelopes elsewhere.

```text
ordinary prose                         # current frozen locus
>>>#cafe prose for the café            # unique authorized channel by name
>>> world:commons prose for the world  # canonical channel id
```

The grammar is permissive about leading whitespace and whitespace after `>>>`.
Resolution and authority are not permissive: the normal channel registry must
resolve exactly one authorized destination. Missing, ambiguous, malformed, or
unauthorized envelopes publish nowhere and create a model-visible bounce.

Two views are intentionally preserved:

- **author/source:** exact assistant text, including `>>>destination`, is stored
  in Chronicle and remains in recent context;
- **publication:** recipients receive only the envelope body.

At logical turn end, unless the turn failed or was stopped, a `[delivered]`
receipt names canonical destinations (or a bounce explains failure), so
authored intent cannot impersonate delivery. Failed and stopped turns write
no such receipt. A failure or stop note lists each destination where a server
confirmed the turn's speech before the turn ended.
Unprefixed prose after a successful envelope follows that explicit destination
for the remainder of the turn; a fresh turn begins at its ordinary locus.
After `>>>skip_reply`, or a `>>>` envelope that is malformed, doesn't resolve
or isn't delivered, unprefixed prose isn't published until a later `>>>`
names a destination that resolves; if that envelope's body then isn't
delivered, the hold returns. The sticky destination and this hold last for
the whole logical turn, across its later streams, such as a framework
retry's, a budget restart's or the compile a provider-capacity hold defers
the turn to. They govern publication, and with it the outgoing stream, which
carries only what delivery publishes, where delivery publishes it.

Only a `>>>` the router acts on counts, and the last one decides. One beside
a `think` call under `sameRoundThinkTextPolicy: 'private'` doesn't count, nor
does one beside a `skip_reply` call unless `sameRoundSkipReplyTextPolicy` is
`'ask'`: it sets neither a destination nor a hold, and leaves an earlier one
standing. A body held as a draft by `'ask'` or by `sendSilencing` hasn't
failed: a `>>>destination` that resolves is still set.

A destination or hold outranks the turn's locus, even one that moves later in
the turn, as with the agent's own `channel_open`. So in hybrid mode the
`channel_open` result, and the `[routing]` notices that the conversation moved
or that someone addressed the agent from another channel, name the locus as the
default channel for plain speech and give this rule. They don't name the
destination, since the turn's words may not all be routed when a notice is
written.

This is publication routing only. It creates no privacy meaning for `<think>`
or other prose tags, and grants no channel authority beyond the existing
registry/resolver.
