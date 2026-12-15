/**
 * A thread-aware reply target (#1100).
 *
 * 1. Servers are told the message a turn replies to (the channel context's
 *    `incoming`, §14.4), with its thread. That is the message that woke the
 *    turn, kept per turn as its locus is: a message delivered in another
 *    thread while the agent answers doesn't take its place.
 * 2. `channel_publish` (and a host's `publishForAgent`) may name a thread,
 *    sent as channels/publish's `threadId`.
 * 3. A delivered `channel_publish` says where it was posted: channel and,
 *    where known, thread.
 *
 * Harness: the RFC-006 loopback MCPL server and a mocked model; the event
 * loop is driven explicitly.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, eventually, TS } from './helpers/coalescing-fixture.js';
import { createMockResponse, type MockYieldingStream } from './helpers/mock-membrane.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Ref = { serverId: string; channelId: string };
type Incoming = { channelId: string; messageId: string; threadId?: string };
type Registry = {
  getDesiredState(serverId: string, channelId: string): string | undefined;
  buildChannelContext(agentName: string | undefined, serverId: string): { incoming?: Incoming } | undefined;
  incomingFor(agentName?: string): { channel: Ref; messageId: string; threadId?: string } | undefined;
  noteDelivered(channel: Ref, messageId: string, threadId?: string): void;
  handleChannelToolCall(toolName: string, input: unknown, origin?: unknown): Promise<{ success: boolean; data?: unknown; error?: string }>;
  publishForAgent(channel: string | Ref, text: string, agentName: string, options?: { threadId?: string }): Promise<{ success: boolean; data?: unknown; error?: string }>;
};
type Routing = { answers?: { channel: Ref; messageId?: string }; triggerChannel?: Ref; locus?: Ref; locked?: true };
const registry = (f: Fixture) => (f.framework as unknown as { channelRegistry: Registry }).channelRegistry;
const routingOf = (f: Fixture) => (f.framework as unknown as { turnRouting: Map<string, Routing> }).turnRouting.get('agent');

const CHAT = 'discord:g1:chat';
const SIDE = 'discord:g1:side';

/** An addressed message in `CHAT`, in thread `threadId`. */
function message(messageId: string, threadId: string, text: string, channelId = CHAT) {
  return {
    channelId, messageId, threadId, timestamp: TS, author: { id: 'U1', name: 'antra' },
    tags: ['chat:mention', 'chat:addressed', 'chat:from-human'], content: [{ type: 'text', text }],
  };
}

/** Register and open CHAT and SIDE, then let a first turn take the fixture's scripted 'ok'. */
async function ready(f: Fixture): Promise<void> {
  await f.send('channels/register', {
    channels: [
      { id: CHAT, type: 'discord', label: 'chat', initiallyOpen: true, metadata: { channelType: 'guild_text' } },
      { id: SIDE, type: 'discord', label: 'side', initiallyOpen: true, metadata: { channelType: 'guild_text' } },
    ],
  });
  await eventually(() => registry(f).getDesiredState('editor', CHAT) === 'open', 'chat is open');
  await f.send('channels/incoming', { messages: [message('m0', 'T0', 'hello')] });
  await f.framework.runUntilIdle();
}

/**
 * The issue's case: a turn woken by m1 in thread T1 calls channel_publish
 * with `publish`; while the server holds that publish's answer, m2 arrives in
 * thread T2 of the same channel and is delivered. Returns what the server
 * would be told at that point (the turn's next start reads the same), the
 * channels/publish request the call sent, and the tool result the model got.
 */
async function answeringWhileAnotherThreadArrives(f: Fixture, publish: Record<string, unknown>) {
  await ready(f);
  f.holdReplies('channels/publish');
  f.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'p1', name: 'channel_publish', input: publish }], 'tool_use'));
  f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
  await f.send('channels/incoming', { messages: [message('m1', 'T1', 'please answer in my thread')] });
  const idle = f.framework.runUntilIdle();
  await eventually(() => JSON.stringify(f.published).includes('the reply'), 'the turn calls channel_publish');
  const stream = f.membrane.lastStream as MockYieldingStream & { receivedToolResults: unknown[][] };
  f.alwaysRespond(); // m2's own turn, after this one

  await f.send('channels/incoming', { messages: [message('m2', 'T2', 'something in another thread')] });
  await eventually(() => registry(f).incomingFor()?.messageId === 'm2', 'm2 is delivered: the latest inbound message');
  const told = registry(f).buildChannelContext('agent', 'editor')?.incoming;
  const sent = f.published.find((p) => JSON.stringify(p.content).includes('the reply'))!;

  f.releaseReplies();
  await idle;
  await eventually(() => stream.receivedToolResults.length > 0, 'the publish result reaches the model');
  return { told, sent, result: JSON.stringify(stream.receivedToolResults[0]) };
}

describe('a thread-aware reply target (#1100)', () => {
  it("servers are told the turn's own message and thread, not one delivered in another thread meanwhile", async () => {
    const f = await fixture();
    try {
      const { told } = await answeringWhileAnotherThreadArrives(f, { content: 'the reply' });
      assert.deepEqual(told, { channelId: CHAT, messageId: 'm1', threadId: 'T1' });
    } finally {
      await f.close();
    }
  });

  it('channel_publish sends the thread it names as channels/publish threadId, and the result says where it was posted', async () => {
    const f = await fixture();
    try {
      const { sent, result } = await answeringWhileAnotherThreadArrives(f, { content: 'the reply', threadId: 'T1' });
      assert.equal(sent.channelId, CHAT);
      assert.equal(sent.threadId, 'T1', `the request names the thread: ${JSON.stringify(sent)}`);
      assert.match(result, /\\?"channelId\\?":\\?"discord:g1:chat\\?"/, `the result names the channel: ${result}`);
      assert.match(result, /\\?"serverId\\?":\\?"editor\\?"/, `and its server: ${result}`);
      assert.match(result, /\\?"threadId\\?":\\?"T1\\?"/, `and the thread: ${result}`);
    } finally {
      await f.close();
    }
  });

  it('channel_publish naming no thread sends none, and its result names none the server did not', async () => {
    const f = await fixture();
    try {
      const { sent, result } = await answeringWhileAnotherThreadArrives(f, { content: 'the reply' });
      assert.equal('threadId' in sent, false, `no thread is sent: ${JSON.stringify(sent)}`);
      assert.match(result, /\\?"channelId\\?":\\?"discord:g1:chat\\?"/, `the result still names the channel: ${result}`);
      assert.doesNotMatch(result, /threadId/, `and no thread: ${result}`);
    } finally {
      await f.close();
    }
  });

  it('an empty threadId is refused and nothing is sent', async () => {
    const f = await fixture();
    try {
      await ready(f);
      const before = f.published.length;
      const result = await registry(f).handleChannelToolCall('channel_publish', { channelId: CHAT, content: 'x', threadId: '' });
      assert.equal(result.success, false);
      assert.match(result.error ?? '', /threadId is empty/);
      assert.equal(f.published.length, before, 'nothing was sent');
    } finally {
      await f.close();
    }
  });

  it("a host's publishForAgent names a thread the same way", async () => {
    const f = await fixture();
    try {
      await ready(f);
      const result = await registry(f).publishForAgent(CHAT, 'host words', 'agent', { threadId: 'T7' });
      assert.equal(result.success, true, JSON.stringify(result));
      const sent = f.published.find((p) => JSON.stringify(p.content).includes('host words'))!;
      assert.equal(sent.threadId, 'T7');
      assert.deepEqual(result.data, { delivered: true, serverId: 'editor', channelId: CHAT, threadId: 'T7' });
    } finally {
      await f.close();
    }
  });

  it("a turn moved to another channel, or whose message's channel is gone, isn't told its old message", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await f.send('channels/incoming', { messages: [message('m1', 'T1', 'one')] });
      f.alwaysRespond();
      await f.framework.runUntilIdle();
      const routing = routingOf(f)!;
      assert.equal(routing.answers?.messageId, 'm1', 'control: the turn answered m1');
      // m2 recorded as delivered, as the framework records a message
      // admitted while the turn runs, without a turn of its own.
      registry(f).noteDelivered({ serverId: 'editor', channelId: CHAT }, 'm2', 'T2');
      assert.equal(registry(f).incomingFor()?.messageId, 'm2', 'control: m2 is the latest inbound message');
      assert.deepEqual(registry(f).buildChannelContext('agent', 'editor')?.incoming, { channelId: CHAT, messageId: 'm1', threadId: 'T1' },
        "while the turn is in m1's channel, it's told m1");

      // A re-pin or a channel_open moved the turn: it's told the latest
      // inbound message, as before.
      routing.locus = { serverId: 'editor', channelId: SIDE };
      assert.equal(registry(f).buildChannelContext('agent', 'editor')?.incoming?.messageId, 'm2');
      delete routing.locus;

      // m1's channel removed: no message, rather than the latest inbound one.
      await f.send('channels/changed', { removed: [CHAT] });
      const descriptor = (r: Ref) => (registry(f) as unknown as { getDescriptor(r: Ref): unknown }).getDescriptor(r);
      await eventually(() => descriptor({ serverId: 'editor', channelId: CHAT }) === undefined, 'chat is removed');
      assert.equal(registry(f).incomingFor('agent'), undefined);
    } finally {
      await f.close();
    }
  });

  it("a locked turn's channel_open moves neither its speech nor the message it answers", async () => {
    // The open rewrites the turn's trigger channel, but a locked turn speaks
    // at its lock (none here: drafts), and is still answering m1 in CHAT.
    const f = await fixture({ agents: [{ name: 'agent', model: 'test', systemPrompt: 'test', proseRouting: 'locked', primaryWaitsForAuxiliary: true }] });
    try {
      await ready(f);
      f.holdReplies('channels/publish');
      f.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'p1', name: 'channel_publish', input: { channelId: CHAT, content: 'before the open' } }], 'tool_use'));
      f.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'o1', name: 'channel_open', input: { channelId: SIDE } }], 'tool_use'));
      f.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'p2', name: 'channel_publish', input: { channelId: CHAT, content: 'after the open' } }], 'tool_use'));
      f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
      await f.send('channels/incoming', { messages: [message('m1', 'T1', 'please answer in my thread')] });
      const idle = f.framework.runUntilIdle();
      await eventually(() => JSON.stringify(f.published).includes('before the open'), 'the turn calls channel_publish');

      // m2, in another thread, is delivered while the publish is held.
      await f.send('channels/incoming', { messages: [message('m2', 'T2', 'something in another thread')] });
      await eventually(() => registry(f).incomingFor()?.messageId === 'm2', 'm2 is delivered: the latest inbound message');
      assert.deepEqual(registry(f).buildChannelContext('agent', 'editor')?.incoming, { channelId: CHAT, messageId: 'm1', threadId: 'T1' },
        'control: before the open, the turn is told m1');

      // The turn opens SIDE, then publishes again; that publish is held.
      f.releaseReplies();
      f.holdReplies('channels/publish');
      await eventually(() => JSON.stringify(f.published).includes('after the open'), 'the turn publishes after channel_open');
      const routing = routingOf(f)!;
      assert.equal(routing.locked, true, 'premise: the turn is locked');
      assert.equal(routing.answers?.messageId, 'm1', 'premise: the turn answers m1');
      assert.deepEqual(routing.triggerChannel, { serverId: 'editor', channelId: SIDE }, 'premise: the open moved the trigger channel, as it does for every turn');
      assert.equal(routing.locus, undefined, 'premise: and moved no speech (drafts)');
      const told = registry(f).buildChannelContext('agent', 'editor')?.incoming;

      f.alwaysRespond();
      f.releaseReplies();
      await idle;
      assert.deepEqual(told, { channelId: CHAT, messageId: 'm1', threadId: 'T1' }, 'after the open, the turn is still told m1 in T1');
    } finally {
      await f.close();
    }
  });
});

describe("channel_publish's result (#1100), against a server that reports its thread", () => {
  it("names the thread the server's receipt names, over the one the call named", async () => {
    const { ChannelRegistry, destinationKey } = await import('../src/mcpl/channel-registry.js');
    const { CapabilityGrant, ALL_CAPABILITY_PATHS } = await import('../src/mcpl/capability-grant.js');
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      grant: new CapabilityGrant(new Set(ALL_CAPABILITY_PATHS), []),
      sendChannelsPublish: async (params: Record<string, unknown>) => {
        sent.push(params);
        return { delivered: true, messageId: 'posted-1', threadId: 'T9' };
      },
    };
    const reg = new ChannelRegistry(
      { getServer: () => server } as never, {} as never, () => {}, () => {},
    );
    (reg as unknown as { channels: Map<string, unknown> }).channels.set(
      destinationKey({ serverId: 'chat', channelId: 'room' }),
      { serverId: 'chat', descriptor: { id: 'room', type: 'chat', label: 'room' }, open: true },
    );
    const result = await reg.handleChannelToolCall('channel_publish', { channelId: 'room', content: 'hi', threadId: 'T1' });
    assert.equal(sent[0]?.threadId, 'T1', 'the call names its thread');
    assert.deepEqual(result.data, { delivered: true, messageId: 'posted-1', threadId: 'T9', serverId: 'chat', channelId: 'room' });
  });
});
