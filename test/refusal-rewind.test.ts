import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ContentBlock, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import { AgentFramework } from '../src/framework.js';
import type { InferenceRequest, Module, ProcessEvent, ProcessState, EventResponse, ToolCall, ToolDefinition, ToolResult } from '../src/index.js';
import { storeOwnRow } from '../src/index.js';
import { audienceOf } from '../src/dendrite/audience.js';
import { MockMembrane, MockYieldingStream, createMockResponse } from './helpers/mock-membrane.js';
import { AutobiographicalStrategy } from '@animalabs/context-manager';
import { NOTICE_TAG } from '../src/notice-tags.js';

const REWIND_TAG = `[${NOTICE_TAG.refusalRewind}]`;

/**
 * The refusal auto-rewind sheds the newest turn (in sequence, newest first,
 * INCLUDING the agent's own turns) with the rest of its exchange — a
 * tool_result is removed together with its paired tool_use turn, when that
 * pair is found (adjacent) or, across notices on a presented window, proven.
 * A result with no found or proven pair goes alone and can leave its call;
 * a carried call whose result isn't so paired goes alone and leaves the
 * result. It maintains exactly ONE consolidated marker per episode.
 */
function makeAgentHarness(messages: any[]) {
  const removed: string[] = [];
  const added: Array<{ participant: string; content: any[]; meta: any }> = [];
  const edited: Array<{ id: string; content: any[] }> = [];
  const cm = {
    getAllMessages: () => messages,
    removeMessage: (id: string) => {
      removed.push(id);
      const i = messages.findIndex((m) => m.id === id);
      if (i >= 0) messages.splice(i, 1);
    },
    // A range by its two ends, inclusive, as context-manager's removeMessages.
    removeMessages: (fromId: string, toId: string) => {
      const from = messages.findIndex((m) => m.id === fromId);
      const to = messages.findIndex((m) => m.id === toId);
      if (from < 0 || to < from) throw new Error(`no range ${fromId}..${toId}`);
      for (const m of messages.splice(from, to - from + 1)) removed.push(m.id);
    },
    addMessage: (participant: string, content: any[], meta: any) => {
      const id = `marker-${added.length}`;
      added.push({ participant, content, meta });
      messages.push({ id, participant, content, metadata: meta });
      return id;
    },
    editMessage: (id: string, content: any[]) => {
      edited.push({ id, content });
      const m = messages.find((x) => x.id === id);
      if (m) m.content = content;
    },
  };
  const fw = Object.create(AgentFramework.prototype) as any;
  // No view is recorded for its manager, so agentSees reads it as seeing
  // every row but a reasoning-loss row, as for a manager opened with no view.
  fw.storeSees = new WeakMap();
  fw.rewindEpisode = new Map();
  const agent = { name: 'labclaude', getContextManager: () => cm };
  return { fw, agent, removed, added, edited, messages };
}

test('shed: tool_result removes its paired tool_use turn too (complete exchange)', () => {
  const msgs = [
    { id: 'u1', participant: 'simulect', content: [{ type: 'text', text: 'do it' }], metadata: { messageId: '1' } },
    { id: 'a1', participant: 'labclaude', content: [{ type: 'thinking', thinking: '…' }, { type: 'tool_use', name: 'shell', id: 't1' }] },
    { id: 'r1', participant: 'user', content: [{ type: 'tool_result', toolUseId: 't1', content: 'X'.repeat(320 * 1024) }] },
  ];
  const { fw, agent, removed, added } = makeAgentHarness(msgs);
  const rec = fw.shedNewestTurn(agent);
  assert.equal(rec.descriptor, 'a tool exchange (~320KB)');
  assert.deepEqual([...removed].sort(), ['a1', 'r1'], 'removes the tool_result AND its tool_use turn — no orphan');
  assert.deepEqual([...rec.removedIds].sort(), ['a1', 'r1']);
  assert.equal(added.length, 0, 'shedNewestTurn must not add a marker');
});

test('shed: human message → described as an incoming message, single removal', () => {
  const msgs = [
    { id: 'a0', participant: 'labclaude', content: [{ type: 'text', text: 'hi' }] },
    { id: 'm2', participant: 'simulect', content: [{ type: 'text', text: 'sketchy' }], metadata: { messageId: '999', channelId: 'discord:g:c' } },
  ];
  const { fw, agent, removed } = makeAgentHarness(msgs);
  const rec = fw.shedNewestTurn(agent);
  assert.equal(rec.descriptor, 'an incoming message from simulect (7 chars)');
  assert.deepEqual(removed, ['m2']);
});

test('shed: agent turns ARE shed too (newest-first includes the agent own turns)', () => {
  const msgs = [
    { id: 'u1', participant: 'simulect', content: [{ type: 'text', text: 'q' }], metadata: { messageId: '1' } },
    { id: 'a1', participant: 'labclaude', content: [{ type: 'text', text: 'my narration' }] },
  ];
  const { fw, agent, removed } = makeAgentHarness(msgs);
  const rec = fw.shedNewestTurn(agent);
  assert.ok(rec, 'sheds the agent turn (no longer skipped)');
  assert.deepEqual(removed, ['a1']);
});

test('shed: skips the episode marker and sheds the real turn beneath it', () => {
  const msgs = [
    { id: 'm1', participant: 'simulect', content: [{ type: 'text', text: 'real msg' }], metadata: { messageId: '1' } },
    { id: 'mk', participant: 'user', content: [{ type: 'text', text: '[refusal-rewind] ...' }], metadata: { system: true, kind: 'refusal-rewind' } },
  ];
  const { fw, agent, removed } = makeAgentHarness(msgs);
  const rec = fw.shedNewestTurn(agent);
  assert.ok(rec);
  assert.deepEqual(removed, ['m1']);
});

test('shed: null when only the episode marker remains', () => {
  const msgs = [{ id: 'mk', participant: 'user', content: [{ type: 'text', text: 'x' }], metadata: { system: true } }];
  const { fw, agent } = makeAgentHarness(msgs);
  assert.equal(fw.shedNewestTurn(agent), null);
});

test('marker: six rewinds produce ONE marker, updated in place (not six)', () => {
  const msgs = [{ id: 'm1', participant: 'labclaude', content: [{ type: 'text', text: 'a' }] }];
  const { fw, agent, added, edited } = makeAgentHarness(msgs);

  const c1 = fw.updateRewindMarker(agent, 'cyber');
  const c2 = fw.updateRewindMarker(agent, 'cyber');
  fw.updateRewindMarker(agent, 'cyber');
  fw.updateRewindMarker(agent, 'cyber');
  fw.updateRewindMarker(agent, 'cyber');
  const c6 = fw.updateRewindMarker(agent, 'cyber');

  assert.equal(c1, 1);
  assert.equal(c2, 2);
  assert.equal(c6, 6);
  assert.equal(added.length, 1, 'exactly ONE marker message added for the whole episode');
  assert.equal(edited.length, 5, 'subsequent rewinds edit that one marker in place');
  assert.match(edited[edited.length - 1].content[0].text, /6 earlier turn/, 'marker reflects the running total');
  assert.equal(added[0].meta.kind, 'refusal-rewind');
});

const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);

class Surface implements Module {
  readonly name = 'surface';
  framework?: AgentFramework;
  heardWhileLooking?: string;
  /** The agents a message wakes, when not all of them. */
  wakes?: string[];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  getTools(): ToolDefinition[] { return [{ name: 'look', description: 'Look at something.', inputSchema: { type: 'object', properties: {} } }]; }
  async handleToolCall(_call: ToolCall): Promise<ToolResult> {
    if (this.heardWhileLooking) {
      const heard = new Promise<void>((resolve) => {
        const off = this.framework!.onTrace((trace) => {
          if (trace.type === 'message:added' && (trace as { source?: string }).source === 'external-message') { off(); resolve(); }
        });
      });
      this.framework!.pushEvent({ type: 'external-message', source: 'tui', content: this.heardWhileLooking, metadata: {}, triggerInference: false } as never);
      let bound: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([heard, new Promise((r) => { bound = setTimeout(r, 5000); })]);
      clearTimeout(bound);
    }
    return { success: true, data: 'what the tool saw' };
  }
  async onProcess(event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    if (event.type !== 'external-message') return {};
    const wakes = (event as { triggerInference?: boolean }).triggerInference !== false;
    return { addMessages: [{ participant: 'user', content: [text(String(event.content))] }], requestInference: wakes && this.wakes ? this.wakes : wakes };
  }
}

async function rewindRig(
  script: NormalizedResponse[][],
  refusalHandling: Record<string, unknown>,
  setup: {
    strategy?: unknown;
    onRequest?: (count: number, framework: AgentFramework) => void;
    heardWhileLooking?: string;
    /** Scout observes a second resident, oren, in this foreign-rounds mode. */
    observe?: 'transcript' | 'raw';
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'refusal-rewind-'));
  const membrane = new MockMembrane();
  if (setup.heardWhileLooking) membrane.supportsInjectedMessages = true;
  const surface = new Surface();
  surface.heardWhileLooking = setup.heardWhileLooking;
  if (setup.observe) surface.wakes = ['scout'];
  const requests: NormalizedRequest[] = [];
  const streams: MockYieldingStream[] = [];
  const streamYielding = membrane.streamYielding.bind(membrane);
  let replies = 0;
  membrane.streamYielding = (request, options) => {
    requests.push(structuredClone(request));
    setup.onRequest?.(requests.length, framework);
    const scripted = script.shift() ?? [];
    for (const response of scripted.length > 0 ? scripted : [createMockResponse([text(`reply ${++replies}`)])]) membrane.pushResponse(response);
    const stream = streamYielding(request, options) as MockYieldingStream;
    streams.push(stream);
    return stream;
  };
  const framework: AgentFramework = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane: membrane.asMembrane(),
    agents: [
      { name: 'scout', model: 'test-model', systemPrompt: 'scout', refusalHandling, ...(setup.strategy ? { strategy: setup.strategy } : {}),
        ...(setup.observe ? { observes: ['oren'], foreignRounds: setup.observe } : {}) },
      ...(setup.observe ? [{ name: 'oren', model: 'test-model', systemPrompt: 'oren' }] : []),
    ],
    modules: [surface],
  } as never);
  surface.framework = framework;
  const say = async (content: string, until: number) => {
    framework.pushEvent({ type: 'external-message', source: 'tui', content, metadata: {}, triggerInference: true } as never);
    for (let i = 0; i < 200 && requests.length < until; i++) { await framework.runUntilIdle(); await new Promise((r) => setTimeout(r, 10)); }
    await framework.runUntilIdle();
  };
  const texts = (request: NormalizedRequest) => request.messages.map((m) => JSON.stringify(m.content));
  const stored = () => framework.getAgent('scout')!.getContextManager().getAllMessages();
  return {
    framework, requests, streams, say, texts, stored,
    close: async () => { await framework.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const refused = (partial?: string) => createMockResponse(partial ? [text(partial)] : [], 'refusal');

test('main-turn refusal alerts preserve provider category presence without changing stats', async () => {
  for (const category of ['test-category', 'unknown', undefined, null]) {
    const refusal = {
      ...refused(), raw: { request: {}, response: { stop_details: category === undefined ? {} : { category } } },
    };
    const rig = await rewindRig([[refusal], [refusal]], {});
    try {
      const alerts: Array<Record<string, unknown> | undefined> = [];
      rig.framework.onTrace((event) => {
        if (event.type === 'ops:alert' && event.kind === 'refusal') alerts.push(event.data);
      });
      await rig.say('first question', 1);
      await rig.say('second question', 2);
      const derived = category ?? 'unknown';
      const stats = rig.framework['refusalStats'].get('scout');
      assert.equal(stats?.lastCategory, derived);
      assert.deepEqual(stats?.byCategory, { [derived]: 2 });
      assert.deepEqual(alerts, [category == null ? { streak: 2 } : { category, streak: 2 }]);
      if (category == null) assert.equal(Object.hasOwn(alerts[0]!, 'category'), false, 'no category key at all');
    } finally { await rig.close(); }
  }
});

const markerOf = (request: NormalizedRequest) => {
  const last = request.messages.at(-1)!;
  const said = JSON.stringify(last.content);
  return said.includes(REWIND_TAG) ? said : undefined;
};

test("a refusal's rewind tells the agent its turns couldn't be completed, naming no refusal, filter or category, and the record keeps the category", async () => {
  const SENTINEL = 'zz-provider-category-7f3a';
  const refusal = { ...refused(), raw: { request: {}, response: { stop_details: { category: SENTINEL } } } } as unknown as NormalizedResponse;
  const rig = await rewindRig([[], [refusal]], { autoRewind: true, maxRewinds: 3 });
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 3);
    assert.equal(rig.requests.length, 3, 'the turn, the refused request and the retry');
    const retry = rig.requests[2]!;
    const marker = markerOf(retry) ?? '';
    assert.ok(marker.includes('[turns-set-aside] The 1 earlier turn(s)'), `the marker opens with its documented tag and "The ", as before: ${marker}`);
    assert.ok(marker.includes(
      `${REWIND_TAG} The 1 earlier turn(s) were set aside after requests couldn't be completed. ` +
      "Their content isn't shown here. The originals remain in the raw record. You are clear to continue",
    ), marker);
    assert.doesNotMatch(marker, /refus|filter|categor/i);
    assert.ok(!rig.texts(retry).some((t) => t.includes(SENTINEL)), 'the retry carries none of the category');
    const row = rig.stored().find((m) => (m.metadata as { kind?: string } | undefined)?.kind === 'refusal-rewind');
    assert.equal((row?.metadata as { category?: string } | undefined)?.category, SENTINEL, 'the record keeps it');
  } finally { await rig.close(); }
});

test("an unstick that gives up tells its channel its requests couldn't be completed, and only stderr names the category", () => {
  const SENTINEL = 'zz-provider-category-7f3a';
  const fw = Object.create(AgentFramework.prototype) as any;
  fw.forcedRewind = new Map([['scout', { remaining: 0, removed: [{ descriptor: 'an incoming message from simulect (7 chars)' }], serverId: 'srv', channelId: 'room' }]]);
  fw.unstickAnswers = new Map();
  fw.unstickWaiters = new Map();
  const posted: string[] = [];
  fw.postToChannel = async (_serverId: string, _channelId: string, content: string) => { posted.push(content); };
  const errs: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { errs.push(args.map(String).join(' ')); };
  try {
    fw.finishUnstick('scout', false, SENTINEL);
  } finally { console.error = orig; }
  assert.deepEqual(posted, ["⚠️ Couldn't unstick **scout** — its requests still couldn't be completed after 1 rewind(s).\n• an incoming message from simulect (7 chars)"]);
  assert.ok(errs.some((line) => line.startsWith('[unstick] agent=scout gave up') && line.includes(SENTINEL)), errs.join('\n'));
});

for (const partial of [undefined, 'Here is the start of an answer']) {
  const kind = partial ? ', with partial text on the refused reply' : '';
  test(`after one refusal on a message${kind}, the retry doesn't carry that message and the marker says 1`, async () => {
    const rig = await rewindRig([[], [refused(partial)]], { autoRewind: true, maxRewinds: 3 });
    try {
      await rig.say('first question', 1);
      await rig.say('second question', 3);
      assert.equal(rig.requests.length, 3, 'the turn, the refused request and the retry');
      assert.ok(rig.texts(rig.requests[1]!).some((t) => t.includes('second question')), 'the premise: the refused request carried it');
      const retry = rig.requests[2]!;
      assert.ok(!rig.texts(retry).some((t) => t.includes('second question')), 'the retry leaves the refused message out');
      if (partial) assert.ok(!rig.texts(retry).some((t) => t.includes(partial)), "and the refused attempt's text");
      assert.ok(rig.texts(retry).some((t) => t.includes('first question') && !t.includes(REWIND_TAG)), 'what came before stays');
      assert.match(markerOf(retry) ?? '', /1 earlier turn\(s\) were set aside/);
    } finally { await rig.close(); }
  });

  test(`after two refusals${kind}, the two newest messages that reached a request are gone and the marker says 2`, async () => {
    const rig = await rewindRig([[], [refused(partial)], [refused(partial)]], { autoRewind: true, maxRewinds: 3 });
    try {
      await rig.say('first question', 1);
      await rig.say('second question', 4);
      assert.equal(rig.requests.length, 4, 'the turn, two refused requests and the retry');
      const retry = rig.requests[3]!;
      assert.ok(!rig.texts(retry).some((t) => t.includes('second question')), 'the refused message is gone');
      assert.ok(!rig.texts(retry).some((t) => t.includes('reply 1')), 'and the reply before it');
      assert.ok(rig.texts(retry).some((t) => t.includes('first question') && !t.includes(REWIND_TAG)), 'what came before stays');
      assert.match(markerOf(retry) ?? '', /2 earlier turn\(s\) were set aside/);
    } finally { await rig.close(); }
  });
}

for (const partial of [undefined, 'Here is the start of an answer']) {
  const kind = partial ? ', with partial text on the refused reply' : '';
  test(`after a refused tool round${kind}, the retry carries neither the tool call, its result nor the refused reply, and the marker says 1`, async () => {
    const call = { type: 'tool_use', id: 'look-1', name: 'surface--look', input: {} } as ContentBlock;
    const toolCall = createMockResponse([text('let me look'), call], 'tool_use');
    const refusedRound = {
      ...createMockResponse([
        text('let me look'), call, { type: 'tool_result', toolUseId: 'look-1', content: 'what the tool saw' } as ContentBlock,
        ...(partial ? [text(partial)] : []),
      ], 'refusal'),
      toolCalls: [],
    };
    const rig = await rewindRig([[], [toolCall, refusedRound]], { autoRewind: true, maxRewinds: 3 });
    try {
      await rig.say('first question', 1);
      await rig.say('look at it', 3);
      assert.equal(rig.requests.length, 3, 'the turn, the stream whose tool round was refused, and the retry');
      assert.match(JSON.stringify(rig.streams[1]!.receivedToolResults), /what the tool saw/, "the premise: the refused round's stream was given the tool's result");
      const retry = rig.requests[2]!;
      const sent = JSON.stringify(retry.messages);
      assert.doesNotMatch(sent, /what the tool saw/, "the tool's result is gone");
      assert.doesNotMatch(sent, /look-1/, 'and the call it answered');
      if (partial) assert.ok(!rig.texts(retry).some((t) => t.includes(partial)), "and the refused attempt's text");
      assert.ok(rig.texts(retry).some((t) => t.includes('look at it')), 'the message before the exchange stays');
      assert.match(markerOf(retry) ?? '', /1 earlier turn\(s\) were set aside/);
    } finally { await rig.close(); }
  });
}

test("a refused turn its batch gave no channel is retried with the batch's channels", async () => {
  const channels = [{ serverId: 'discord', channelId: 'discord:g:room' }];
  let retried: InferenceRequest | undefined;
  const rig = await rewindRig([[], [refused()]], { autoRewind: true, maxRewinds: 3 }, {
    onRequest: (count, framework) => { if (count === 3) retried = framework.getActiveTurnTrigger('scout'); },
  });
  try {
    await rig.say('first question', 1);
    rig.framework.pushEvent({ type: 'external-message', source: 'tui', content: 'second question', metadata: {}, triggerInference: false } as never);
    await rig.framework.runUntilIdle();
    (rig.framework as unknown as { pendingRequests: InferenceRequest[] }).pendingRequests.push(
      { agentName: 'scout', reason: 'gate:debounce', source: 'gate', timestamp: Date.now(), wakeChannels: channels });
    for (let i = 0; i < 200 && rig.requests.length < 3; i++) { await rig.framework.runUntilIdle(); await new Promise((r) => setTimeout(r, 10)); }
    assert.equal(rig.requests.length, 3, 'the turn, the refused request and the retry');
    assert.equal(retried?.reason, 'refusal-rewind-retry');
    assert.deepEqual(retried?.wakeChannels, channels);
  } finally { await rig.close(); }
});

test('a message injected into the refused round is the newest turn it carried, and is shed first', async () => {
  const call = { type: 'tool_use', id: 'look-1', name: 'surface--look', input: {} } as ContentBlock;
  const toolCall = createMockResponse([text('let me look'), call], 'tool_use');
  const refusedRound = {
    ...createMockResponse([text('let me look'), call, { type: 'tool_result', toolUseId: 'look-1', content: 'what the tool saw' } as ContentBlock], 'refusal'),
    toolCalls: [],
  };
  const rig = await rewindRig([[], [toolCall, refusedRound]], { autoRewind: true, maxRewinds: 3 }, { heardWhileLooking: 'a message heard while the tool ran' });
  try {
    await rig.say('first question', 1);
    await rig.say('look at it', 3);
    const injected = rig.streams[1]!.receivedToolResultOptions.flatMap((o) => (o as { injectedMessages?: unknown[] } | undefined)?.injectedMessages ?? []);
    assert.match(JSON.stringify(injected), /heard while the tool ran/, 'the premise: the refused round carried the injected message');
    const retry = rig.requests[2]!;
    assert.ok(!rig.texts(retry).some((t) => t.includes('heard while the tool ran')), 'the injected message is gone');
    assert.match(JSON.stringify(retry.messages), /what the tool saw/, 'the tool exchange before it stays');
    assert.match(markerOf(retry) ?? '', /1 earlier turn\(s\) were set aside/);
  } finally { await rig.close(); }
});

test('an exchange the refused request carried only by its call is shed whole', async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], { autoRewind: true, maxRewinds: 3 });
  try {
    await rig.say('first question', 1);
    const cm = rig.framework.getAgent('scout')!.getContextManager();
    cm.addMessage('scout', [text('let me look'), { type: 'tool_use', id: 'look-9', name: 'surface--look', input: {} } as ContentBlock]);
    cm.addMessage('user', [{ type: 'tool_result', toolUseId: 'look-9', content: 'what the tool saw' } as ContentBlock], { tuneOut: { epochId: 'held' } } as never);
    await rig.say('second question', 4);
    const refusedRequest = JSON.stringify(rig.requests[1]!.messages);
    assert.ok(refusedRequest.includes('look-9') && !refusedRequest.includes('what the tool saw'), 'the premise: the refused request carried the call and not its stored result');
    const retry = rig.requests[3]!;
    assert.ok(!JSON.stringify(retry.messages).includes('look-9'), 'the call is gone');
    // Read onto #291: a shed is the window's (the record keeps what it sets
    // aside), so the result goes with its call out of the agent's window.
    const result = rig.stored().find((m) => JSON.stringify(m.content).includes('what the tool saw'))!;
    assert.notEqual(cm.windowStatusOf(result.id), 'in', 'and so is its result, from the window');
    assert.match(markerOf(retry) ?? '', /2 earlier turn\(s\) were set aside/);
  } finally { await rig.close(); }
});

// #737 through the public refusal path: a system notice between a call and
// its result no longer splits the exchange, and the notice stays.
test('a notice between a call and its result: the rewind sets the exchange aside whole and keeps the notice (#737)', async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], { autoRewind: true, maxRewinds: 3 });
  try {
    await rig.say('first question', 1);
    const scout = rig.framework.getAgent('scout')!;
    const cm = scout.getContextManager();
    const call = storeOwnRow(scout, 'scout', [{ type: 'tool_use', id: 'gap-look', name: 'surface--look', input: {} } as ContentBlock]);
    const notice = storeOwnRow(scout, 'user', [text('keep-notice')], { system: true });
    const result = storeOwnRow(scout, 'user', [{ type: 'tool_result', toolUseId: 'gap-look', content: 'gap-result' } as ContentBlock]);
    const order = [call, notice, result].map((id) => cm.ordinalOf(id));
    assert.ok(order.every((o) => o !== undefined) && order[0]! < order[1]! && order[1]! < order[2]!, 'the premise: the window holds the notice between the call and the result');
    await rig.say('second question', 4);
    assert.equal(rig.requests.length, 4, 'the turn, two refused requests and the retry');
    const sent = JSON.stringify(rig.requests[3]!.messages);
    assert.doesNotMatch(sent, /gap-look|gap-result/, 'neither endpoint, nor a synthesized result for the call');
    assert.match(sent, /keep-notice/);
    assert.deepEqual([call, notice, result].map((id) => cm.windowStatusOf(id)), ['undone', 'in', 'undone']);
  } finally { await rig.close(); }
});

// Recovery of a valid pair an observer is sent stays as on main: in the
// default transcript mode, scout is sent oren's call and result as two lines
// of text, and the rewind sets them aside together and retries.
test("an observer's rewind sets aside an observed agent's adjacent call and result, and retries", async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], { autoRewind: true, maxRewinds: 3 }, { observe: 'transcript' });
  try {
    await rig.say('first question', 1);
    const scout = rig.framework.getAgent('scout')!, oren = rig.framework.getAgent('oren')!;
    const cm = scout.getContextManager();
    const call = storeOwnRow(oren, 'oren', [{ type: 'tool_use', id: 'probe-id', name: 'surface--look', input: {} } as ContentBlock]);
    const result = storeOwnRow(oren, 'user', [{ type: 'tool_result', toolUseId: 'probe-id', content: 'payload-probe' } as ContentBlock]);
    assert.ok(cm.ordinalOf(call) !== undefined && cm.ordinalOf(result) !== undefined, "the premise: scout's window holds both");
    await rig.say('second question', 4);
    assert.equal(rig.requests.length, 4, 'the second rewind sets the pair aside and the retry goes out');
    assert.doesNotMatch(JSON.stringify(rig.requests[3]!.messages), /payload-probe|surface--look/);
    assert.deepEqual([call, result].map((id) => cm.windowStatusOf(id)), ['undone', 'undone']);
  } finally { await rig.close(); }
});

// In a shared slot, a call and a result with the same ID from different
// writers are not one exchange: the rewind doesn't pair them across the
// notice, and scout's call stays in her window, as on main.
test("a rewind doesn't pair scout's call with an observed agent's result of the same ID across a notice", async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], { autoRewind: true, maxRewinds: 3 }, { observe: 'raw' });
  try {
    await rig.say('first question', 1);
    const scout = rig.framework.getAgent('scout')!, oren = rig.framework.getAgent('oren')!;
    const cm = scout.getContextManager();
    const call = storeOwnRow(scout, 'scout', [{ type: 'tool_use', id: 'probe-id', name: 'surface--look', input: {} } as ContentBlock]);
    storeOwnRow(scout, 'user', [text('probe-notice')], { system: true });
    const result = storeOwnRow(oren, 'user', [{ type: 'tool_result', toolUseId: 'probe-id', content: 'payload-probe' } as ContentBlock]);
    assert.ok(cm.ordinalOf(call) !== undefined && cm.ordinalOf(result) !== undefined, "the premise: scout's window holds both");
    await rig.say('second question', 4);
    assert.equal(cm.windowStatusOf(result), 'undone', "oren's result is set aside");
    assert.equal(cm.windowStatusOf(call), 'in', "scout's call isn't taken with it");
  } finally { await rig.close(); }
});

// Rows with no audience stamp are of unknown ownership, not one writer's:
// in a shared slot, scout's unstamped call and oren's unstamped result of the
// same ID across a notice aren't paired, and scout's call stays, as on main.
test("a rewind doesn't pair unstamped rows of two writers with the same ID across a notice", async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], { autoRewind: true, maxRewinds: 3 }, { observe: 'raw' });
  try {
    await rig.say('first question', 1);
    const scout = rig.framework.getAgent('scout')!, oren = rig.framework.getAgent('oren')!;
    const cm = scout.getContextManager();
    const call = cm.addMessage('scout', [{ type: 'tool_use', id: 'probe-id', name: 'surface--look', input: {} } as ContentBlock]);
    const notice = cm.addMessage('user', [text('probe-notice')], { system: true });
    const result = oren.getContextManager().addMessage('user', [{ type: 'tool_result', toolUseId: 'probe-id', content: 'payload-probe' } as ContentBlock]);
    assert.ok([call, result].every((id) => !audienceOf(cm.getMessage(id)?.metadata)), 'the premise: neither is stamped');
    await rig.say('second question', 4);
    assert.equal(rig.requests.length, 4, 'the second rewind sets the result aside and the retry goes out');
    assert.equal(cm.windowStatusOf(result), 'undone', "oren's result was in scout's window, and is set aside");
    assert.deepEqual([call, notice].map((id) => cm.windowStatusOf(id)), ['in', 'in'], "scout's call isn't taken with it");
  } finally { await rig.close(); }
});

test('a row no refused request carried, such as tuned-out traffic, is neither removed nor counted', async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], { autoRewind: true, maxRewinds: 3 });
  try {
    await rig.say('first question', 1);
    rig.framework.getAgent('scout')!.getContextManager()
      .addMessage('user', [text('traffic of a channel the agent tuned out')], { tuneOut: { epochId: 'tuned-out' } } as never);
    await rig.say('second question', 4);
    assert.equal(rig.requests.length, 4, 'the turn, two refused requests and the retry');
    assert.ok(rig.requests.every((request) => !rig.texts(request).some((t) => t.includes('tuned out'))), 'the premise: no request carries it');
    const retry = rig.requests[3]!;
    assert.ok(!rig.texts(retry).some((t) => t.includes('second question')), 'the refused message is gone');
    assert.ok(!rig.texts(retry).some((t) => t.includes('reply 1')), 'and the reply before it');
    assert.match(markerOf(retry) ?? '', /2 earlier turn\(s\) were set aside/);
    assert.ok(rig.stored().some((m) => JSON.stringify(m.content).includes('tuned out')), 'the tuned-out row stays stored');
  } finally { await rig.close(); }
});

test('a message stored after the refused request was sent is neither removed nor counted', async () => {
  const rig = await rewindRig([[], [refused()]], { autoRewind: true, maxRewinds: 3 }, {
    onRequest: (count, framework) => {
      if (count === 2) framework.getAgent('scout')!.getContextManager().addMessage('user', [text('a message stored while it streams')]);
    },
  });
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 3);
    assert.ok(!rig.texts(rig.requests[1]!).some((t) => t.includes('while it streams')), 'the premise: the refused request was sent without it');
    const retry = rig.requests[2]!;
    assert.ok(!rig.texts(retry).some((t) => t.includes('second question')), 'the refused message is gone');
    assert.ok(rig.texts(retry).some((t) => t.includes('while it streams')), 'the message stored meanwhile stays');
    assert.ok(rig.texts(retry).some((t) => t.includes('reply 1')), 'and so does what came before');
    // Read onto #291: the message stored while the refused request streamed
    // enters the window as that turn ends, after the marker the rewind
    // stored, so the marker is the retry's last message but one.
    const markerAt = rig.texts(retry).findIndex((t) => t.includes(REWIND_TAG));
    assert.match(rig.texts(retry)[markerAt] ?? '', /1 earlier turn\(s\) were set aside/);
    assert.ok(rig.texts(retry).slice(markerAt + 1).some((t) => t.includes('while it streams')), 'the message stored meanwhile follows the marker');
  } finally { await rig.close(); }
});

test('when no turn the refused request carried is left, the rewind removes only the refused reply, and no later request carries it', async () => {
  const partial = 'Here is the start of an answer';
  const rig = await rewindRig([[refused()], [refused(partial)]], { autoRewind: true, maxRewinds: 3 });
  try {
    rig.framework.getAgent('scout')!.getContextManager().addMessage('scout', [text('   ')]);
    await rig.say('the only question', 2);
    assert.ok(rig.stored().some((m) => /"text":"   "/.test(JSON.stringify(m.content))), 'an older row that carries nothing stays');
    assert.ok(!rig.texts(rig.requests[1]!).some((t) => t.includes('the only question')), 'the premise: the retry carried no turn but the marker');
    await rig.say('a new question', 3);
    assert.equal(rig.requests.length, 3, 'the refused request, its refused retry, and the next turn');
    assert.ok(!rig.texts(rig.requests[2]!).some((t) => t.includes(partial)), "the next request doesn't carry the refused reply");
  } finally { await rig.close(); }
});

test("when the rewind gives up at its cap, no later request carries the refused reply's text", async () => {
  const partial = 'Here is the start of an answer';
  const rig = await rewindRig([[], [refused()], [refused(partial)]], { autoRewind: true, maxRewinds: 1 });
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 3);
    assert.ok(rig.texts(rig.requests[2]!).some((t) => t.includes(REWIND_TAG)), 'the premise: one rewind ran, and its retry was refused');
    await rig.say('a new question', 4);
    assert.equal(rig.requests.length, 4, 'the turn, the refused request, its refused retry, and the next turn');
    assert.ok(!rig.texts(rig.requests[3]!).some((t) => t.includes(partial)), "the next request doesn't carry the refused reply");
    assert.ok(rig.texts(rig.requests[3]!).some((t) => t.includes('reply 1')), 'and still carries the history before the shed turn');
  } finally { await rig.close(); }
});

test("with the rewind off, the next request still carries the refused reply's text", async () => {
  const partial = 'Here is the start of an answer';
  const rig = await rewindRig([[], [refused(partial)]], {});
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 2);
    await rig.say('a new question', 3);
    assert.equal(rig.requests.length, 3, 'the turn, the refused request, and the next turn, with no retry');
    assert.ok(rig.texts(rig.requests[2]!).some((t) => t.includes(partial)), 'the next request carries the refused reply, as on main');
  } finally { await rig.close(); }
});

test('a refused reply stored in shards is removed whole, and the marker says 1', async () => {
  const long = (tag: string) => Array.from({ length: 400 }, (_, i) => `${tag}${i}`).join(' ');
  const rig = await rewindRig([[createMockResponse([text(long('answer'))])], [refused(long('partial'))]], { autoRewind: true, maxRewinds: 3 }, {
    strategy: new AutobiographicalStrategy({
      adaptiveResolution: true, foldingStrategy: 'kv-stable', recentWindowTokens: 16_000, kvStableReachTokens: 32_000,
      compressionModel: 'mock', targetChunkTokens: 100, autoTickOnNewMessage: false,
    } as never),
  });
  try {
    await rig.say('first question', 1);
    const shards = rig.stored().filter((m) => m.participant === 'scout');
    assert.ok(shards.length > 1, 'the premise: a reply this long is stored in shards');
    await rig.say('second question', 3);
    const retry = rig.requests[2]!;
    assert.ok(!rig.texts(retry).some((t) => t.includes('partial')), 'no shard of the refused reply is carried');
    assert.ok(!rig.texts(retry).some((t) => t.includes('second question')), 'the refused message is gone');
    assert.ok(rig.texts(retry).some((t) => t.includes('answer0')), 'what came before stays');
    assert.match(markerOf(retry) ?? '', /1 earlier turn\(s\) were set aside/);
  } finally { await rig.close(); }
});

test("/unstick after a refusal whose reply had text sheds that reply first, since the unstick's own request carried it", async () => {
  const partial = 'Here is the start of an answer';
  const rig = await rewindRig([[], [refused(partial)], [refused()]], {});
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 2);
    const started = await (rig.framework as unknown as {
      handleHostCommand(serverId: string, params: Record<string, unknown>): Promise<{ ok: boolean; started?: boolean }>;
    }).handleHostCommand('test-server', { command: 'unstick', agentName: 'scout' });
    assert.equal(started.started, true);
    for (let i = 0; i < 200 && rig.requests.length < 4; i++) { await rig.framework.runUntilIdle(); await new Promise((r) => setTimeout(r, 10)); }
    await rig.framework.runUntilIdle();
    assert.equal(rig.requests.length, 4, "the unstick's run, refused, and its retry");
    assert.ok(rig.texts(rig.requests[2]!).some((t) => t.includes(partial)), "the premise: the unstick's request carried the earlier refused reply");
    const retry = rig.requests[3]!;
    assert.ok(!rig.texts(retry).some((t) => t.includes(partial)), 'the retry leaves that reply out');
    assert.ok(rig.texts(retry).some((t) => t.includes('second question')), 'the message before it stays, for a later shed if the refusals go on');
    assert.match(markerOf(retry) ?? '', /1 earlier turn\(s\) were set aside/);
  } finally { await rig.close(); }
});

test("when /unstick gives up at its cap, no later request carries the refused reply's text", async () => {
  const partial = 'Here is the start of an answer';
  const rig = await rewindRig([[], [refused()], [refused()], [refused(partial)]], {});
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 2);
    const started = await (rig.framework as unknown as {
      handleHostCommand(serverId: string, params: Record<string, unknown>): Promise<{ ok: boolean; started?: boolean }>;
    }).handleHostCommand('test-server', { command: 'unstick', agentName: 'scout', maxRewinds: 1 });
    assert.equal(started.started, true);
    for (let i = 0; i < 200 && rig.requests.length < 4; i++) { await rig.framework.runUntilIdle(); await new Promise((r) => setTimeout(r, 10)); }
    await rig.framework.runUntilIdle();
    assert.equal(rig.requests.length, 4, "the premise: the unstick's run, refused, and its one retry, refused with text");
    assert.ok(markerOf(rig.requests[3]!), 'the premise: the retry followed a rewind');
    await rig.say('a new question', 5);
    assert.equal(rig.requests.length, 5, 'the unstick gave up, and the next turn ran');
    assert.ok(!rig.texts(rig.requests[4]!).some((t) => t.includes(partial)), "the next request doesn't carry the refused reply");
    assert.ok(rig.texts(rig.requests[4]!).some((t) => t.includes('reply 1')), 'and still carries the history before the shed turn');
  } finally { await rig.close(); }
});

test('/unstick after a refusal sheds the refused message, not the refused reply, and the marker says 1', async () => {
  const rig = await rewindRig([[], [refused()], [refused()]], {});
  try {
    await rig.say('first question', 1);
    await rig.say('second question', 2);
    assert.equal(rig.requests.length, 2, 'the premise: without autoRewind, the refusal stops there');
    const started = await (rig.framework as unknown as {
      handleHostCommand(serverId: string, params: Record<string, unknown>): Promise<{ ok: boolean; started?: boolean }>;
    }).handleHostCommand('test-server', { command: 'unstick', agentName: 'scout' });
    assert.equal(started.started, true);
    for (let i = 0; i < 200 && rig.requests.length < 4; i++) { await rig.framework.runUntilIdle(); await new Promise((r) => setTimeout(r, 10)); }
    await rig.framework.runUntilIdle();
    assert.equal(rig.requests.length, 4, "the unstick's run, refused, and its retry");
    const retry = rig.requests[3]!;
    assert.ok(!rig.texts(retry).some((t) => t.includes('second question')), 'the refused message is gone');
    assert.ok(rig.texts(retry).some((t) => t.includes('reply 1')), 'the reply before it stays');
    assert.match(markerOf(retry) ?? '', /1 earlier turn\(s\) were set aside/);
  } finally { await rig.close(); }
});
