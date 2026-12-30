/**
 * The inference log and the process log are there to look at afterwards: an
 * entry the store refuses is left out and said once per outage, and the turn
 * or the event it describes goes on (#1155). A turn whose final text reply the
 * store refuses still fails, where it's seen.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamEvent, YieldingStream } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import type { ErrorPolicy, Module, ProcessEvent, TraceEvent } from '../src/index.js';
import { MockMembrane, createMockResponse } from './helpers/mock-membrane.js';
import { until } from './helpers/dendrite.js';

const INFERENCE_LOG = 'framework/inference-log';
const PROCESS_LOG = 'framework/process-log';

const chat = {
  name: 'chat',
  async start() {},
  async stop() {},
  getTools: () => [],
  handleToolCall: async () => ({ success: true }),
  onProcess: async (event: ProcessEvent) => event.type === 'external-message'
    ? { addMessages: [{ participant: 'user', content: [{ type: 'text', text: String(event.content) }] }], requestInference: true }
    : {},
} as unknown as Module;

const say = (content: string) => ({ type: 'external-message', source: 'chat', content, metadata: {} }) as unknown as ProcessEvent;
const reply = (text: string) => createMockResponse([{ type: 'text', text }]);

async function open(t: TestContext, { errorPolicy, systemPrompt = 'You are a test agent.' }: { errorPolicy?: ErrorPolicy; systemPrompt?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'log-write-refused-'));
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: membrane.asMembrane(),
    processLogging: { persist: true },
    ...(errorPolicy ? { errorPolicy } : {}),
    agents: [{ name: 'assistant', model: 'test-model', systemPrompt, proseRouting: 'disabled' }],
    modules: [chat],
  });
  const traces: TraceEvent[] = [];
  framework.onTrace((event) => { traces.push(event); });

  // The disk: while `refusing` holds a log's id, the store throws for its
  // entries, and while it holds 'blobs', for each blob as large as a logged request.
  const refusing = new Set<string>();
  const refused: string[] = [];
  const store = framework.getStore();
  const append = store.appendToStateJson.bind(store);
  store.appendToStateJson = (id, item) => {
    if (refusing.has(id)) {
      refused.push(id);
      throw new Error('EIO: refused by the test');
    }
    return append(id, item);
  };
  const storeBlob = store.storeBlob.bind(store);
  store.storeBlob = (...args) => {
    if (refusing.has('blobs') && args[0].length > 10_000) throw new Error('EIO: refused by the test');
    return storeBlob(...args);
  };

  const lines: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  t.after(async () => {
    refusing.clear();
    await framework.stop();
    console.error = consoleError;
    rmSync(dir, { recursive: true, force: true });
  });

  const turnEnds = () => traces.map((event) => event.type).filter((type) => /^inference:(completed|failed|exhausted)$/.test(type));
  return {
    framework, membrane, refusing, refused, turnEnds,
    logLines: () => lines.filter((line) => line.startsWith('[store-log]')),
    said: (text: string) => lines.filter((line) => line.includes(text)),
    /** One message, until the turn it starts has ended and its stream's frame has left. */
    async turn(text: string): Promise<void> {
      const before = turnEnds().length;
      framework.pushEvent(say(text));
      await until(() => turnEnds().length > before
        && framework.getAgent('assistant')!.state.status === 'idle'
        && (framework as unknown as { activeStreams: Map<string, unknown> }).activeStreams.size === 0, `the turn for "${text}" to end`);
    },
  };
}

for (const [what, refused, systemPrompt] of [
  ['entry', INFERENCE_LOG, undefined],
  // A request over 10 KB is stored as a blob its entry names.
  ["entry's blob", 'blobs', 'You are a test agent. '.repeat(1_000)],
] as const) {
  test(`an answered turn whose inference-log ${what} the store refuses stays answered, said once per outage`, { timeout: 60_000 }, async (t) => {
    const f = await open(t, { systemPrompt });
    f.framework.start();
    f.refusing.add(refused);
    for (const text of ['one', 'two', 'three']) {
      f.membrane.pushResponse(reply(`reply ${text}`));
      await f.turn(text);
    }
    assert.deepEqual(f.turnEnds(), Array(3).fill('inference:completed'), 'no answered turn is taken for a failed one');
    assert.equal(f.membrane.calls.length, 3, 'and none is run again');
    assert.equal(f.logLines().length, 1, 'three refused entries are said once');
    assert.match(f.logLines()[0]!, /framework\/inference-log could not be written \(agent=assistant\).*EIO: refused by the test/);

    f.refusing.clear();
    f.membrane.pushResponse(reply('reply four'));
    await f.turn('four');
    assert.equal(f.logLines().length, 2);
    assert.match(f.logLines()[1]!, /framework\/inference-log is written again; entries left out since it failed: 3$/);
    assert.equal(f.framework.queryInferenceLogs({}).entries.length, 1, 'the log holds the entry written after the outage');
    const request = JSON.stringify(f.membrane.calls[3]!.messages);
    for (const text of ['one', 'two', 'three']) assert.ok(request.includes(`reply ${text}`), `the record of the turn holds reply ${text}`);

    f.refusing.add(refused);
    f.membrane.pushResponse(reply('reply five'));
    await f.turn('five');
    assert.equal(f.logLines().length, 3, 'a new outage is said again');
  });
}

test('a failed call whose inference-log entry the store refuses is still retried', { timeout: 60_000 }, async (t) => {
  const f = await open(t, {
    errorPolicy: {
      maxRetries: 1,
      onInferenceError: (_error, _agent, attempt) => (attempt < 1 ? { retry: true, delayMs: 0 } : { retry: false }),
    },
  });
  const streamYielding = f.membrane.streamYielding.bind(f.membrane);
  f.membrane.streamYielding = (request, options) => {
    const stream = streamYielding(request, options);
    if (f.membrane.calls.length > 1) return stream;
    f.membrane.pushResponse(reply('here'));
    return Object.assign(Object.create(stream) as YieldingStream, {
      async *[Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
        yield { type: 'error', error: new Error('upstream connection reset') } as StreamEvent;
      },
    });
  };
  f.framework.start();
  f.refusing.add(INFERENCE_LOG);
  f.framework.pushEvent(say('hello'));
  await until(() => f.turnEnds().includes('inference:completed'), 'the retry to answer');
  assert.deepEqual(f.turnEnds(), ['inference:failed', 'inference:completed']);
});

test('a turn whose reply the store refuses fails, and says so, though its log entry is refused too', { timeout: 60_000 }, async (t) => {
  const f = await open(t);
  f.framework.start();
  const cm = f.framework.getAgent('assistant')!.getContextManager();
  const addMessage = cm.addMessage.bind(cm);
  let refusing = true;
  cm.addMessage = (...args) => {
    if (refusing && JSON.stringify(args[1]).includes('lost reply')) throw new Error('EIO: the reply is refused');
    return addMessage(...args);
  };
  f.refusing.add(INFERENCE_LOG);
  f.membrane.pushResponse(reply('lost reply'));
  await f.turn('hello');
  assert.deepEqual(f.turnEnds(), ['inference:failed', 'inference:exhausted']);
  assert.ok(f.said('[inference-failed] agent=assistant').some((line) => line.includes('the reply is refused')), 'the lost reply is said');
  assert.equal(f.logLines().length, 1);

  refusing = false;
  f.refusing.clear();
  f.membrane.pushResponse(reply('here'));
  await f.turn('again');
  assert.equal(f.turnEnds().at(-1), 'inference:completed', 'the next message is answered');
});

test('an event whose process-log entry the store refuses is handled, said once per outage', { timeout: 60_000 }, async (t) => {
  const f = await open(t);
  f.framework.start();
  const messagesLogged = () => f.framework.queryProcessLogs({ eventType: 'external-message' }).entries
    .map(({ entry }) => (entry.processEvent as { content?: unknown }).content);
  f.refusing.add(PROCESS_LOG);
  for (const text of ['one', 'two']) {
    f.membrane.pushResponse(reply(`reply ${text}`));
    await f.turn(text);
  }
  assert.deepEqual(f.said('Error in event loop'), [], 'the event loop sees no error');
  assert.equal(f.logLines().length, 1);
  assert.match(f.logLines()[0]!, /framework\/process-log could not be written.*EIO: refused by the test/);
  assert.equal(f.framework.queryInferenceLogs({}).entries.length, 2, 'the other log is written meanwhile');

  f.refusing.clear();
  f.membrane.pushResponse(reply('reply three'));
  await f.turn('three');
  assert.equal(f.logLines().length, 2);
  assert.ok(f.refused.length >= 2, "both messages' entries were refused");
  assert.ok(f.logLines()[1]!.endsWith(`framework/process-log is written again; entries left out since it failed: ${f.refused.length}`), f.logLines()[1]);
  assert.deepEqual(messagesLogged(), ['three'], 'the log holds the message handled after the outage');
});
