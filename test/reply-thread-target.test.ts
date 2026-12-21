/**
 * The message servers are told a turn replies to (#1100): the channel
 * context's `incoming` (`context/beforeInference`, §14.4), with its thread.
 * That is the message that woke the turn, kept per turn as its locus is, so a
 * message delivered in another thread while the agent answers doesn't take
 * its place; and, once a later message re-pins the turn, that message, in
 * whichever channel it came from, the turn's own included.
 *
 * Harness: the RFC-006 loopback MCPL server and a mocked model; the event
 * loop is driven explicitly. Channel and thread ids are Slack-shaped (a
 * conversation id, and a thread named by its parent's ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FrameworkConfig } from '../src/types/framework.js';
import type { Module } from '../src/types/module.js';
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
};
type Routing = { answers?: { channel: Ref; messageId?: string }; triggerChannel?: Ref; locus?: Ref; locked?: true };
const registry = (f: Fixture) => (f.framework as unknown as { channelRegistry: Registry }).channelRegistry;
const routingOf = (f: Fixture) => (f.framework as unknown as { turnRouting: Map<string, Routing> }).turnRouting.get('agent');
const told = (f: Fixture) => registry(f).buildChannelContext('agent', 'editor')?.incoming;

const CHAT = 'C0CHAT0001';
const SIDE = 'C0SIDE0002';
// Thread ids, as a Slack thread is named: its parent message's ts.
const T0 = '1728291000.000000';
const T1 = '1728291001.000100';
const T2 = '1728291002.000200';
const T3 = '1728291003.000300';
const T4 = '1728291004.000400';

/** An addressed message in `channelId` (CHAT by default), in thread `threadId`. */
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
      { id: CHAT, type: 'chat', label: 'chat', initiallyOpen: true },
      { id: SIDE, type: 'chat', label: 'side', initiallyOpen: true },
    ],
  });
  await eventually(() => registry(f).getDesiredState('editor', CHAT) === 'open', 'chat is open');
  await f.send('channels/incoming', { messages: [message('m0', T0, 'hello')] });
  await f.framework.runUntilIdle();
}

const publish = (id: string, content: string, channelId?: string) =>
  createMockResponse([{ type: 'tool_use', id, name: 'channel_publish', input: { content, ...(channelId ? { channelId } : {}) } }], 'tool_use');

/**
 * The reviewer's probe (R1-3), under `speech.locus: 'latest-inbound'`: a turn
 * woken by m1 in thread T1 of CHAT calls channel_publish, held; an addressed
 * m3 in thread T3 of `followUpChannel` is delivered meanwhile. The publish's
 * answer is released, so the tool boundary injects m3 into the running
 * stream, and the turn publishes again, held. Returns the turn's routing and
 * the stream at that point, with the turn's idle promise.
 */
async function followUpInjectedMidTurn(f: Fixture, followUpChannel: string) {
  await ready(f);
  f.holdReplies('channels/publish');
  f.membrane.pushResponse(publish('p1', 'first reply'));
  f.membrane.pushResponse(publish('p2', 'second reply'));
  f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
  await f.send('channels/incoming', { messages: [message('m1', T1, 'please answer in my thread')] });
  const idle = f.framework.runUntilIdle();
  await eventually(() => JSON.stringify(f.published).includes('first reply'), 'the turn calls channel_publish');
  const stream = f.membrane.lastStream as MockYieldingStream & {
    receivedToolResultOptions: Array<{ injectedMessages?: Array<{ content: unknown[] }> } | undefined>;
  };

  await f.send('channels/incoming', { messages: [message('m3', T3, 'and a follow-up, in another thread', followUpChannel)] });
  await eventually(() => registry(f).incomingFor()?.messageId === 'm3', 'm3 is delivered');

  f.releaseReplies();
  f.holdReplies('channels/publish');
  await eventually(() => JSON.stringify(f.published).includes('second reply'), 'the turn publishes again, after the boundary');
  const injected = JSON.stringify(stream.receivedToolResultOptions.map((o) => o?.injectedMessages ?? []));
  assert.match(injected, /and a follow-up, in another thread/, 'premise: m3 was injected into the running stream at the boundary');
  const finish = async () => {
    f.alwaysRespond();
    f.releaseReplies();
    await idle;
  };
  return { routing: routingOf(f)!, finish };
}

describe('the message servers are told a turn replies to (#1100)', () => {
  it("is the turn's own message and thread, not one delivered in another thread meanwhile", async () => {
    const f = await fixture();
    try {
      await ready(f);
      f.holdReplies('channels/publish');
      f.membrane.pushResponse(publish('p1', 'the reply'));
      f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
      await f.send('channels/incoming', { messages: [message('m1', T1, 'please answer in my thread')] });
      const idle = f.framework.runUntilIdle();
      await eventually(() => JSON.stringify(f.published).includes('the reply'), 'the turn calls channel_publish');
      f.alwaysRespond(); // m2's own turn, after this one

      await f.send('channels/incoming', { messages: [message('m2', T2, 'something in another thread')] });
      await eventually(() => registry(f).incomingFor()?.messageId === 'm2', 'm2 is delivered: the latest inbound message');
      const atThatPoint = told(f);
      f.releaseReplies();
      await idle;
      assert.deepEqual(atThatPoint, { channelId: CHAT, messageId: 'm1', threadId: T1 });
    } finally {
      await f.close();
    }
  });

  it('is an addressed follow-up in another thread of the same channel, once a boundary injects it (R1-3)', async () => {
    const f = await fixture({ framework: { speech: { locus: 'latest-inbound' } } as Partial<FrameworkConfig> });
    try {
      const { routing, finish } = await followUpInjectedMidTurn(f, CHAT);
      assert.deepEqual(routing.locus, { serverId: 'editor', channelId: CHAT }, 'premise: the locus stays in CHAT');
      assert.equal(routing.answers?.messageId, 'm1', 'the turn still answers m1, for a refusal mark');
      const atThatPoint = told(f);
      await finish();
      assert.deepEqual(atThatPoint, { channelId: CHAT, messageId: 'm3', threadId: T3 });
    } finally {
      await f.close();
    }
  });

  it('is an addressed follow-up from another channel exactly, not whatever was delivered after it (R1-3)', async () => {
    const f = await fixture({ framework: { speech: { locus: 'latest-inbound' } } as Partial<FrameworkConfig> });
    try {
      const { routing, finish } = await followUpInjectedMidTurn(f, SIDE);
      assert.deepEqual(routing.locus, { serverId: 'editor', channelId: SIDE }, 'premise: the re-pin moved the locus to SIDE');
      // A later message, delivered as the framework records one admitted
      // while the turn runs, is the latest inbound message now.
      registry(f).noteDelivered({ serverId: 'editor', channelId: CHAT }, 'm4', T4);
      assert.equal(registry(f).incomingFor()?.messageId, 'm4', 'control: m4 is the latest inbound message');
      const atThatPoint = told(f);
      await finish();
      assert.deepEqual(atThatPoint, { channelId: SIDE, messageId: 'm3', threadId: T3 });
    } finally {
      await f.close();
    }
  });

  it("is an addressed follow-up in another thread of the same channel that an over-budget boundary leaves to the turn's restart (R1-3)", async () => {
    const f = await fixture({
      framework: { speech: { locus: 'latest-inbound' } } as Partial<FrameworkConfig>,
      agents: [{ name: 'agent', model: 'test', systemPrompt: 'test', primaryWaitsForAuxiliary: true, maxStreamTokens: 20 }],
    });
    try {
      await ready(f);
      f.holdReplies('channels/publish');
      const overBudget = publish('p1', 'first reply');
      overBudget.usage = { inputTokens: 100, outputTokens: 5 };
      f.membrane.pushResponse(overBudget);
      await f.send('channels/incoming', { messages: [message('m1', T1, 'please answer in my thread')] });
      const idle = f.framework.runUntilIdle();
      await eventually(() => JSON.stringify(f.published).includes('first reply'), 'the turn calls channel_publish');
      const calls = f.membrane.calls.length;

      await f.send('channels/incoming', { messages: [message('m3', T3, 'and a follow-up, in another thread')] });
      await eventually(() => registry(f).incomingFor()?.messageId === 'm3', 'm3 is delivered');
      // The restart's stream publishes again, held, so the turn is still open.
      f.membrane.pushResponse(publish('p2', 'second reply'));
      f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
      f.releaseReplies();
      f.holdReplies('channels/publish');
      await eventually(() => JSON.stringify(f.published).includes('second reply'), 'the restarted turn publishes again');
      assert.equal(f.membrane.calls.length, calls + 1, 'premise: the turn restarted for its budget, one new stream');
      assert.match(JSON.stringify(f.membrane.calls.at(-1)), /and a follow-up, in another thread/, "premise: m3 is in the restart's compile");
      const routing = routingOf(f)!;
      assert.deepEqual(routing.locus, { serverId: 'editor', channelId: CHAT }, 'premise: the locus stays in CHAT');
      assert.equal(routing.answers?.messageId, 'm1', 'the turn still answers m1, for a refusal mark');
      const atThatPoint = told(f);

      f.alwaysRespond();
      f.releaseReplies();
      await idle;
      assert.deepEqual(atThatPoint, { channelId: CHAT, messageId: 'm3', threadId: T3 });
    } finally {
      await f.close();
    }
  });

  it("isn't the turn's old message once the turn moved to another channel, or its channel is gone", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await f.send('channels/incoming', { messages: [message('m1', T1, 'one')] });
      f.alwaysRespond();
      await f.framework.runUntilIdle();
      const routing = routingOf(f)!;
      assert.equal(routing.answers?.messageId, 'm1', 'control: the turn answered m1');
      // m2 recorded as delivered, as the framework records a message
      // admitted while the turn runs, without a turn of its own.
      registry(f).noteDelivered({ serverId: 'editor', channelId: CHAT }, 'm2', T2);
      assert.equal(registry(f).incomingFor()?.messageId, 'm2', 'control: m2 is the latest inbound message');
      assert.deepEqual(told(f), { channelId: CHAT, messageId: 'm1', threadId: T1 }, "while the turn is in m1's channel, it's told m1");

      // A channel_open moved the turn: it's told the latest inbound message,
      // as before.
      routing.locus = { serverId: 'editor', channelId: SIDE };
      assert.equal(told(f)?.messageId, 'm2');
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

  it("isn't the turn's message once its server is restarted onto another endpoint (R1-4)", async () => {
    // A module tool the turn waits on keeps the turn open across both
    // restarts: nothing it waits on is the restarted server's.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let waiting = false;
    const module: Module = {
      name: 'gate',
      async start() {},
      async stop() {},
      getTools: () => [{ name: 'wait', description: 'Waits', inputSchema: { type: 'object', properties: {} } }],
      async handleToolCall() { waiting = true; await gate; return { success: true, data: 'waited' }; },
      async onProcess() { return {}; },
    };
    const f = await fixture({ framework: { modules: [module] } as Partial<FrameworkConfig> });
    try {
      await ready(f);
      f.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'w1', name: 'gate--wait', input: {} }], 'tool_use'));
      f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
      await f.send('channels/incoming', { messages: [message('m1', T1, 'please answer in my thread')] });
      const idle = f.framework.runUntilIdle();
      await eventually(() => waiting, 'the turn waits on its tool');
      const calls = f.membrane.calls.length;
      assert.deepEqual(told(f), { channelId: CHAT, messageId: 'm1', threadId: T1 }, 'control: the open turn is told m1');

      const fw = f.framework as unknown as {
        mcplServerConfigs: Map<string, { url: string }>;
        restartMcplServer(id: string, config?: unknown): Promise<void>;
        getMainRefusalBridge(): { serverBinding(id: string): string | undefined };
      };
      const reregister = async (restart: Promise<void>) => {
        await restart;
        await f.send('channels/register', { channels: [{ id: CHAT, type: 'chat', label: 'chat', initiallyOpen: true }] });
        await eventually(() => registry(f).getDesiredState('editor', CHAT) === 'open', 'chat is registered again');
      };
      const binding = fw.getMainRefusalBridge().serverBinding('editor');

      // Restarted on the same endpoint: the same binding, so still m1.
      await reregister(fw.restartMcplServer('editor'));
      assert.equal(fw.getMainRefusalBridge().serverBinding('editor'), binding, 'premise: the same endpoint keeps its binding');
      assert.deepEqual(told(f), { channelId: CHAT, messageId: 'm1', threadId: T1 }, 'control: a restart onto the same endpoint keeps m1');

      // Restarted onto another endpoint (the same loopback server, at a url
      // the binding hashes differently) that registers the same channel id.
      const config = fw.mcplServerConfigs.get('editor')!;
      await reregister(fw.restartMcplServer('editor', { ...config, url: `${config.url}/?endpoint=2` }));
      assert.notEqual(fw.getMainRefusalBridge().serverBinding('editor'), binding, 'premise: the binding changed');
      registry(f).noteDelivered({ serverId: 'editor', channelId: CHAT }, 'm9', T2);
      assert.equal(registry(f).incomingFor()?.messageId, 'm9', 'control: m9 is the latest inbound message');
      assert.equal(f.membrane.calls.length, calls, 'premise: the turn is still waiting on its tool (no later model call)');
      assert.equal(routingOf(f)?.answers?.messageId, 'm1', 'premise: and still answers m1');
      const atThatPoint = told(f);

      f.alwaysRespond();
      open();
      await idle;
      assert.equal(atThatPoint, undefined, "neither the old endpoint's message nor the latest inbound one");
    } finally {
      open();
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
      f.membrane.pushResponse(publish('p1', 'before the open', CHAT));
      f.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'o1', name: 'channel_open', input: { channelId: SIDE } }], 'tool_use'));
      f.membrane.pushResponse(publish('p2', 'after the open', CHAT));
      f.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'done' }]));
      await f.send('channels/incoming', { messages: [message('m1', T1, 'please answer in my thread')] });
      const idle = f.framework.runUntilIdle();
      await eventually(() => JSON.stringify(f.published).includes('before the open'), 'the turn calls channel_publish');

      // m2, in another thread, is delivered while the publish is held.
      await f.send('channels/incoming', { messages: [message('m2', T2, 'something in another thread')] });
      await eventually(() => registry(f).incomingFor()?.messageId === 'm2', 'm2 is delivered: the latest inbound message');
      assert.deepEqual(told(f), { channelId: CHAT, messageId: 'm1', threadId: T1 }, 'control: before the open, the turn is told m1');

      // The turn opens SIDE, then publishes again; that publish is held.
      f.releaseReplies();
      f.holdReplies('channels/publish');
      await eventually(() => JSON.stringify(f.published).includes('after the open'), 'the turn publishes after channel_open');
      const routing = routingOf(f)!;
      assert.equal(routing.locked, true, 'premise: the turn is locked');
      assert.equal(routing.answers?.messageId, 'm1', 'premise: the turn answers m1');
      assert.deepEqual(routing.triggerChannel, { serverId: 'editor', channelId: SIDE }, 'premise: the open moved the trigger channel, as it does for every turn');
      assert.equal(routing.locus, undefined, 'premise: and moved no speech (drafts)');
      const atThatPoint = told(f);

      f.alwaysRespond();
      f.releaseReplies();
      await idle;
      assert.deepEqual(atThatPoint, { channelId: CHAT, messageId: 'm1', threadId: T1 }, 'after the open, the turn is still told m1');
    } finally {
      await f.close();
    }
  });
});
