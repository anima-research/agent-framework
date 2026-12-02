import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.js';
import type { ContextManager } from '@animalabs/context-manager';
import { Membrane, NativeFormatter } from '@animalabs/membrane';
import type { NormalizedRequest, ProviderAdapter, ProviderRequest, ProviderResponse } from '@animalabs/membrane';
import type { KvUnifiedRequestHooks } from '../src/kv-unified-wire.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The membrane version actually installed (the CI floor legs install 0.8.0 and 0.9.0). */
function installedMembraneVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve('@animalabs/membrane')));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@animalabs/membrane' && pkg.version) return pkg.version;
    } catch { /* no package.json here; keep climbing */ }
    const up = dirname(dir);
    if (up === dir) throw new Error('could not find @animalabs/membrane package.json');
    dir = up;
  }
}

test('agent wires immutable-prefix and exact wire receipt only for kv-unified', async () => {
  let compileOptions: unknown;
  let begun: unknown;
  const strategy = {
    isKvUnifiedEnabled: () => true,
    beginKvUnifiedSubmission: (args: unknown) => { begun = args; },
  };
  const cm = {
    getStrategy: () => strategy,
    setToolDefinitions: () => {},
    compile: async (_budget: unknown, _injections: unknown, options: unknown) => {
      compileOptions = options;
      return {
        messages: [{ participant: 'user', content: [{ type: 'text', text: 'hello' }] }],
        systemInjections: [],
      };
    },
  } as unknown as ContextManager;
  const membrane = {
    streamYielding: () => ({}) as never,
  } as unknown as Membrane;
  const agent = new Agent(
    { name: 'resident', model: 'test', systemPrompt: 'system' },
    cm,
    membrane,
  );
  const started = await agent.startStreamWithInjections([], undefined);
  const kvRequest = started.request as typeof started.request & KvUnifiedRequestHooks;
  assert.equal(kvRequest.cacheMarkers, 'cm-owned');
  assert.equal(typeof (compileOptions as { kvUnifiedImmutablePrefixHash?: string }).kvUnifiedImmutablePrefixHash, 'string');
  kvRequest.onCacheWireReceipt?.({ requestHash: 'wire-hash', markers: [] });
  const submission = started.takeKvSubmission?.();
  assert.equal(typeof submission?.submissionId, 'string');
  assert.equal(submission?.wireReceipt.requestHash, 'wire-hash');
  assert.deepEqual(begun, {
    submissionId: submission?.submissionId,
    requestHash: 'wire-hash',
    layoutHash: (begun as { layoutHash: string }).layoutHash,
  });
  assert.ok((begun as { layoutHash: string }).layoutHash.length > 0, 'a layout hash');
});

test('agent leaves marker ownership unchanged for non-kv strategies', async () => {
  let compileOptions: unknown = 'unset';
  const cm = {
    getStrategy: () => ({ isKvUnifiedEnabled: () => false }),
    setToolDefinitions: () => {},
    compile: async (_budget: unknown, _injections: unknown, options: unknown) => {
      compileOptions = options;
      return { messages: [], systemInjections: [] };
    },
  } as unknown as ContextManager;
  const agent = new Agent(
    { name: 'resident', model: 'test', systemPrompt: 'system' },
    cm,
    {} as Membrane,
  );
  const request = await agent.buildActivationRequest([]);
  assert.equal((request as typeof request & KvUnifiedRequestHooks).cacheMarkers, undefined);
  assert.equal(compileOptions, undefined);
});

for (const enabled of [true, false, undefined]) {
  test(`kv-unified sends the floating cache marker opt-in to membrane: ${enabled}`, async () => {
    const cm = {
      getStrategy: () => ({ isKvUnifiedEnabled: () => true }),
      setToolDefinitions: () => {},
      compile: async () => ({ messages: [], systemInjections: [] }),
    } as unknown as ContextManager;
    const sent: NormalizedRequest[] = [];
    const membrane = {
      streamYielding: (request: NormalizedRequest) => { sent.push(request); return {} as never; },
    } as unknown as Membrane;
    const agent = new Agent({
      name: 'resident', model: 'test', systemPrompt: 'system',
      ...(enabled === undefined ? {} : { floatingCacheMarker: enabled }),
    }, cm, membrane);

    await agent.startStreamWithInjections([], undefined);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.cacheMarkers, 'cm-owned');
    if (enabled === undefined) {
      assert.equal(Object.hasOwn(sent[0]!, 'floatingCacheMarker'), false, 'left out, the request is as before');
    } else {
      assert.equal(sent[0]!.floatingCacheMarker, enabled, 'true and false both reach membrane');
    }
  });
}

test('a new activation closes the receipt flight its predecessor left open before it submits', async () => {
  const order: string[] = [];
  const strategy = {
    isKvUnifiedEnabled: () => true,
    beginKvUnifiedSubmission: (args: { submissionId: string }) => { order.push(`begin:${args.submissionId}`); },
    reportKvUnifiedFailed: (submissionId: string) => { order.push(`fail:${submissionId}`); },
  };
  const cm = {
    getStrategy: () => strategy,
    setToolDefinitions: () => {},
    compile: async () => ({
      messages: [{ participant: 'user', content: [{ type: 'text', text: 'hello' }] }],
      systemInjections: [],
    }),
  } as unknown as ContextManager;
  const membrane = { streamYielding: () => ({}) as never } as unknown as Membrane;
  const agent = new Agent({ name: 'devops', model: 'test', systemPrompt: 'system' }, cm, membrane);

  // Activation 1: the provider attempt fires its receipt and then dies with no
  // usage event (transport error / idle timeout / framework cancel). Nothing
  // takes the submission; the stream's own teardown has not run yet.
  const first = await agent.startStreamWithInjections([], undefined);
  (first.request as typeof first.request & KvUnifiedRequestHooks)
    .onCacheWireReceipt?.({ requestHash: 'wire-1', markers: [] });
  const firstId = order[0]?.slice('begin:'.length);
  assert.ok(firstId, 'first activation must have begun a submission');
  agent.reset();

  // Activation 2 (retry, restart, or the next wake) must supersede that flight
  // BEFORE its own receipt reaches the ledger.
  const second = await agent.startStreamWithInjections([], undefined);
  (second.request as typeof second.request & KvUnifiedRequestHooks)
    .onCacheWireReceipt?.({ requestHash: 'wire-2', markers: [] });
  assert.equal(order.length, 3, JSON.stringify(order));
  assert.equal(order[1], `fail:${firstId}`);
  assert.ok(order[2]!.startsWith('begin:') && order[2] !== order[0]);
  // The predecessor's late teardown finds nothing left to fail.
  assert.deepEqual(first.drainKvSubmissionIds?.(), []);
  // The successor's own flight is still live for its usage event.
  assert.equal(second.takeKvSubmission?.()?.wireReceipt.requestHash, 'wire-2');
});

/**
 * The setting through a real Membrane, to the second call of a native tool
 * loop: an in-process adapter that declares markers on every block (as
 * Anthropic's and Bedrock's do) answers the first call with a tool call and
 * the second with text, and records which messages carry cache_control.
 */
class ScriptedAdapter implements ProviderAdapter {
  readonly name = 'scripted';
  readonly sendsCacheMarkersOn = true as const;
  /** Per call, the index of each message with a cache_control block, and the last message's block types. */
  readonly calls: Array<{ marked: number[]; lastTypes: string[] }> = [];
  supportsModel(): boolean { return true; }
  async complete(): Promise<ProviderResponse> { throw new Error('not used'); }
  async stream(request: ProviderRequest): Promise<ProviderResponse> {
    const messages = request.messages as Array<{ content: unknown }>;
    const blocks = (m: { content: unknown }) => (Array.isArray(m.content) ? m.content : []) as Array<Record<string, unknown>>;
    this.calls.push({
      marked: messages.flatMap((m, i) => blocks(m).some((b) => b.cache_control) ? [i] : []),
      lastTypes: blocks(messages.at(-1)!).map((b) => String(b.type)),
    });
    const first = this.calls.length === 1;
    return {
      content: first ? [{ type: 'tool_use', id: 'call-1', name: 'probe', input: {} }] : [{ type: 'text', text: 'done' }],
      stopReason: first ? 'tool_use' : 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      model: 'test',
      raw: {},
      rawRequest: request,
    };
  }
}

async function toolLoop(kvUnified: boolean, floatingCacheMarker: boolean | undefined, defaultFloatingCacheMarker?: boolean) {
  const text = (t: string) => [{ type: 'text', text: t }];
  // Eight alternating messages; a kv-unified compile marks four of them, all the slots.
  const messages = Array.from({ length: 8 }, (_, i) => ({
    participant: i % 2 === 0 ? 'user' : 'resident',
    content: text(`m${i}`),
    ...(kvUnified && i % 2 === 0 ? { cacheBreakpoint: true } : {}),
  }));
  messages.push({ participant: 'user', content: text('go') });
  const cm = {
    getStrategy: () => ({ isKvUnifiedEnabled: () => kvUnified, beginKvUnifiedSubmission: () => {} }),
    setToolDefinitions: () => {},
    compile: async () => ({ messages, systemInjections: [] }),
  } as unknown as ContextManager;
  const adapter = new ScriptedAdapter();
  const membrane = new Membrane(adapter, {
    formatter: new NativeFormatter(),
    ...(defaultFloatingCacheMarker === undefined ? {} : { defaultFloatingCacheMarker }),
  });
  const agent = new Agent({
    name: 'resident', model: 'test', systemPrompt: 'system',
    ...(floatingCacheMarker === undefined ? {} : { floatingCacheMarker }),
  }, cm, membrane);
  const tools = [{ name: 'probe', description: 'probe', inputSchema: { type: 'object' as const, properties: {} } }];
  const { stream } = await agent.startStreamWithInjections(tools, undefined);
  for await (const event of stream) {
    if (event.type === 'tool-calls') stream.provideToolResults(event.calls.map((call) => ({ toolUseId: call.id, content: 'ok' })));
    if (event.type === 'error') throw (event as { error: Error }).error;
    if (event.type === 'complete' || event.type === 'aborted') break;
  }
  assert.equal(adapter.calls.length, 2, 'a tool round and the round after it');
  const [first, second] = adapter.calls as [ScriptedAdapter['calls'][number], ScriptedAdapter['calls'][number]];
  assert.deepEqual(second.lastTypes, ['tool_result'], 'the second call ends on the tool results');
  return { first: first.marked, second: second.marked, last: 10 };
}

// Membrane floats a cm-owned request's marker from 0.10.0; before that the
// float needs membrane-owned markers, so kv-unified keeps the compile's.
const [major, minor] = installedMembraneVersion().split('.').map(Number) as [number, number];
const floatsCmOwned = major > 0 || minor >= 10;

test(`kv-unified with floatingCacheMarker true ${floatsCmOwned ? 'floats onto the tool results, taking the earliest message marker' : 'keeps the compile\'s markers before membrane 0.10'}`, async () => {
  const { first, second, last } = await toolLoop(true, true);
  assert.deepEqual(first, [0, 2, 4, 6]);
  assert.deepEqual(second, floatsCmOwned ? [2, 4, 6, last] : first);
});

for (const setting of [undefined, false]) {
  test(`kv-unified with floatingCacheMarker ${setting} keeps the compile's markers on the next round`, async () => {
    const { first, second } = await toolLoop(true, setting);
    assert.deepEqual(first, [0, 2, 4, 6]);
    assert.deepEqual(second, first);
  });
}

test('membrane-placed markers float by membrane\'s default when the setting is left out, and false turns that off', async () => {
  const unset = await toolLoop(false, undefined);
  assert.ok(unset.second.includes(unset.last), `membrane's default floats onto the tool results: ${unset.second}`);
  const off = await toolLoop(false, false);
  assert.equal(off.second.includes(off.last), false, `false sends no float: ${off.second}`);
  assert.deepEqual(off.second, off.first.filter((i) => i < off.last));
});

test('the agent\'s setting overrides the Membrane\'s defaultFloatingCacheMarker, and leaving it out keeps it', async () => {
  // kv-unified, Membrane default on: false keeps the compile's markers; left out, the default floats (0.10+).
  const kvOff = await toolLoop(true, false, true);
  assert.deepEqual(kvOff.second, kvOff.first);
  const kvUnset = await toolLoop(true, undefined, true);
  assert.deepEqual(kvUnset.second, floatsCmOwned ? [2, 4, 6, kvUnset.last] : kvUnset.first);
  // Membrane-placed markers, Membrane default off: true floats anyway.
  const nonKvOn = await toolLoop(false, true, false);
  assert.ok(nonKvOn.second.includes(nonKvOn.last), `true floats onto the tool results: ${nonKvOn.second}`);
  const nonKvUnset = await toolLoop(false, undefined, false);
  assert.equal(nonKvUnset.second.includes(nonKvUnset.last), false, `the default's false applies: ${nonKvUnset.second}`);
});
