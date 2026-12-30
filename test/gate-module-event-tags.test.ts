/**
 * The gate reads the tags of events that don't come from an MCPL server
 * (#415): an `external-message`, an `api:message` and a module's own event,
 * tagged in `metadata.tags` or in a `tags` field, expanded as an MCPL
 * event's are. Before, a rule's `tagsAny` never matched one, its `tagsNone`
 * always passed, and a debounced one was never `addressed`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FrameworkConfig } from '../src/types/framework.js';
import type { EventResponse, Module, ModuleContext, ProcessEvent, ToolDefinition, ToolResult } from '../src/types/index.js';
import { fixture } from './helpers/coalescing-fixture.js';
import { AMBIENT, MENTION, find, incoming, internals, registerOpen, settle } from './helpers/admission.js';

/** Stores each event's text and asks for a wake, as a surface's module does. */
class Surface implements Module {
  readonly name = 'surface';
  async start(_ctx: ModuleContext): Promise<void> {}
  async stop(): Promise<void> {}
  getTools(): ToolDefinition[] { return []; }
  async handleToolCall(): Promise<ToolResult> { return { success: false, error: 'none', isError: true }; }
  async onProcess(event: ProcessEvent): Promise<EventResponse> {
    if (!SHAPES.some(([, type]) => type === event.type)) return {};
    const { content } = event as unknown as { content: string };
    return { addMessages: [{ participant: 'user', content: [{ type: 'text', text: content }] }], requestInference: true };
  }
}

/** Each kind of event, and where it carries its tags. */
const SHAPES: Array<[string, string, (tags: unknown) => Record<string, unknown>]> = [
  ['an external-message', 'external-message', (tags) => ({ source: 'bridge', metadata: { tags } })],
  ['an api:message', 'api:message', (tags) => ({ participant: 'user', metadata: { tags } })],
  ['a module event with metadata.tags', 'notes:new', (tags) => ({ source: 'notes', metadata: { tags } })],
  ['a module event with a tags field', 'notes:new', (tags) => ({ source: 'notes', tags })],
];

const host = (policies: unknown[], fallback = 'skip') => fixture({
  framework: { gate: { onboarding: false, config: { default: fallback, policies } }, modules: [new Surface()] } as unknown as Partial<FrameworkConfig>,
});
type Host = Awaited<ReturnType<typeof host>>;

const push = (f: Host, type: string, content: string, rest: Record<string, unknown>) =>
  f.framework.pushEvent({ type, content, ...rest } as unknown as ProcessEvent);
/** Whether the event starts a turn. */
async function wakes(f: Host, type: string, content: string, rest: Record<string, unknown>): Promise<boolean> {
  const before = f.membrane.calls.length;
  push(f, type, content, rest);
  await f.turn();
  assert.ok(find(f, content), 'the event was handled');
  return f.membrane.calls.length > before;
}

describe('the gate reads the tags of events that are not from an MCPL server (#415)', () => {
  for (const [what, type, tagged] of SHAPES) {
    it(`${what}: tagsAny matches it, by an implied tag too, and not without the tag`, async () => {
      const f = await host([{ name: 'addressed', match: { scope: [type], tagsAny: ['chat:addressed'] }, behavior: 'always' }]);
      try {
        assert.equal(await wakes(f, type, 'background', tagged(['chat:ambient'])), false);
        assert.equal(await wakes(f, type, 'for you', tagged(['chat:addressed'])), true);
        assert.equal(await wakes(f, type, 'a mention', tagged(['chat:mention'])), true, 'chat:mention implies chat:addressed');
      } finally { await f.close(); }
    });

    it(`${what}: tagsNone leaves it out by its tag, and takes one without`, async () => {
      const f = await host([{ name: 'not-ambient', match: { scope: [type], tagsNone: ['chat:ambient'] }, behavior: 'always' }]);
      try {
        assert.equal(await wakes(f, type, 'background', tagged(['chat:ambient'])), false);
        assert.equal(await wakes(f, type, 'no tags', tagged(undefined)), true);
      } finally { await f.close(); }
    });

    it(`${what}: debounced, it is addressed when its tags say so`, async () => {
      const f = await host([{ name: 'batch', match: { scope: [type] }, behavior: { debounce: 60_000 } }]);
      try {
        push(f, type, 'for you', tagged(['chat:mention']));
        push(f, type, 'background', tagged(['chat:ambient']));
        await settle(f);
        const batch = internals(f).eventGate!.debounceTimers.get('batch') as { events: Array<{ content: string; addressed: boolean }> };
        assert.deepEqual(batch.events.map((e) => [e.content, e.addressed]), [['for you', true], ['background', false]]);
      } finally { await f.close(); }
    });
  }

  /** The wake request of a batch: one message in the channel `room`, then an addressed external-message. */
  async function mixedBatch(roomTags: string[]): Promise<Record<string, unknown>> {
    const f = await host([{ name: 'batch', match: {}, behavior: { debounce: 60_000 } }]);
    try {
      await registerOpen(f, 'room');
      await incoming(f, 'room', 'r1', 'in the room', roomTags);
      await settle(f);
      push(f, 'external-message', 'for you', { source: 'bridge', metadata: { tags: ['chat:addressed'], authorId: 'U9' } });
      await settle(f);
      const gate = internals(f).eventGate as unknown as { debounceTimers: Map<string, { timer: NodeJS.Timeout; events: unknown[] }>; fireDebounce(name: string): void };
      const batch = gate.debounceTimers.get('batch')!;
      assert.equal(batch.events.length, 2, 'premise: one batch holds both');
      clearTimeout(batch.timer);
      gate.fireDebounce('batch');
      const [request] = internals(f).pendingRequests.splice(0);
      return request as unknown as Record<string, unknown>;
    } finally { await f.close(); }
  }

  it('an addressed one leaves the batch\'s reply to the channel of an MCPL mention', async () => {
    const request = await mixedBatch(MENTION);
    assert.equal(request.channelId, 'room');
    assert.equal(request.addressed, true);
    assert.equal(request.counterparty, 'editor:user:U1', 'the author is that mention\'s too');
  });

  it('an addressed one leaves an ambient batch its channels, and is the wake\'s author', async () => {
    const request = await mixedBatch(AMBIENT);
    assert.deepEqual(request.wakeChannels, [{ serverId: 'editor', channelId: 'room' }]);
    assert.equal(request.counterparty, 'bridge:user:U9');
  });

  it('tags in both places are read together, addressed winning over ambient', async () => {
    const f = await host([{ name: 'both', match: { tagsAll: ['chat:addressed', 'notes:urgent'], tagsNone: ['chat:ambient'] }, behavior: 'always' }]);
    try {
      assert.equal(await wakes(f, 'notes:new', 'half', { source: 'notes', tags: ['notes:urgent'] }), false);
      assert.equal(await wakes(f, 'notes:new', 'whole', { source: 'notes', tags: ['notes:urgent', 'chat:ambient'], metadata: { tags: ['chat:mention'] } }), true);
    } finally { await f.close(); }
  });

  it('tags that are not a list of text are left out, and the event is still gated', async () => {
    const f = await host([{ name: 'addressed', match: { tagsAny: ['chat:addressed'] }, behavior: 'always' }]);
    try {
      assert.equal(await wakes(f, 'external-message', 'one text', { source: 'bridge', metadata: { tags: 'chat:addressed' } }), false);
      assert.equal(await wakes(f, 'external-message', 'mixed', { source: 'bridge', metadata: { tags: [7, null, 'chat:addressed'] } }), true);
    } finally { await f.close(); }
  });

  it('a suppress rule reads a module event\'s metadata.tags: it hides one by its tag, and never an addressed one', async () => {
    const f = await host([{
      name: 'hide-notes', match: { scope: ['notes:new'], tagsAny: ['chat:*'] }, behavior: 'defer', suppress: { description: 'notes' },
    }], 'always');
    try {
      assert.equal(await wakes(f, 'notes:new', 'background', { source: 'notes', metadata: { tags: ['chat:ambient'] } }), false);
      assert.deepEqual(find(f, 'background').metadata?.suppressed, { rule: 'hide-notes', eventType: 'notes:new', source: 'notes' });
      assert.equal(await wakes(f, 'notes:new', 'for you', { source: 'notes', metadata: { tags: ['chat:mention'] } }), true);
      assert.equal(find(f, 'for you').metadata?.suppressed, undefined);
    } finally { await f.close(); }
  });
});
