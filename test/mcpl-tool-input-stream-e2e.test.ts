/**
 * RFC-017 end to end: a real framework, real MCPL servers over stdio, a
 * scripted model turn whose stream carries a call's argument fragments
 * before the call, when the framework asked for them
 * (emitToolInputDeltas), as membrane's does.
 *
 *   body  — advertises toolInput.streaming; `say` declares its `text`
 *           argument, `look` declares nothing
 *   held  — the same server, whose `say` the agent is denied at dispatch
 *   mute  — the same server with the capability masked by the operator
 *   plain — the same server not advertising the capability
 *
 * The server that asked gets the argument as it is written, then the call
 * carrying the same id; a call that doesn't follow is aborted; nobody else
 * gets anything but the call.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { AgentFramework } from '../src/index.js';
import type {
  EventResponse,
  Module,
  ModuleContext,
  ProcessEvent,
  ProcessState,
  ToolDefinition,
  ToolResult,
  TraceEvent,
} from '../src/index.js';
import { MockMembrane, createMockResponse } from './helpers/mock-membrane.js';
import { jsonLines } from './helpers/json-lines.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/tool-input-stream-mcpl-server.mjs');

class Trigger implements Module {
  readonly name = 'trigger';
  async start(_ctx: ModuleContext): Promise<void> {}
  async stop(): Promise<void> {}
  getTools(): ToolDefinition[] { return []; }
  async handleToolCall(): Promise<ToolResult> { return { success: false, error: 'no tools', isError: true }; }
  async onProcess(event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    if (event.type === 'external-message') {
      return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: 'go' }] }], requestInference: true };
    }
    return {};
  }
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

type Logged = { event: string; params: Record<string, unknown> };
type Response = ReturnType<typeof createMockResponse>;
type ServerSpec = { id: string; config?: Record<string, unknown>; env?: Record<string, string> };

/** A framework with one agent, `scout`, and the fixture server once per spec. */
async function world(servers: ServerSpec[], agent: Record<string, unknown> = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'tool-input-stream-e2e-'));
  const membrane = new MockMembrane();
  const ids = servers.map((s) => s.id);
  const logOf = (id: string): string => join(tempDir, `${id}.jsonl`);
  const read = (id: string): Logged[] => jsonLines<Logged>(logOf(id));
  /** What a server was sent about calls: chunks, aborts and calls, in order. */
  const callsOf = (id: string): Logged[] => read(id).filter((e) => e.event.startsWith('tools/')).map(({ event, params }) => ({ event, params }));
  const traces: TraceEvent[] = [];
  let completions = 0;

  const framework = await AgentFramework.create({
    storePath: join(tempDir, 'test.chronicle'),
    membrane: membrane.asMembrane(),
    agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', ...agent }],
    modules: [new Trigger()],
    mcplServers: servers.map(({ id, config, env }) => ({
      id, toolPrefix: id, command: process.execPath, args: [FIXTURE], env: { LOG_PATH: logOf(id), ...env }, ...config,
    })),
  } as never);
  framework.onTrace((event) => {
    traces.push(event);
    if (event.type === 'inference:completed') completions++;
  });
  await framework.start();
  await waitFor(
    () => ids.every((id) => ['say', 'look'].every((tool) => framework.getAllTools().some((t) => t.name === `${id}--${tool}`))),
    'MCPL tools listed',
  );

  const go = (): void => framework.pushEvent({
    type: 'external-message', source: 'test', content: [{ type: 'text', text: 'go' }], metadata: {}, triggerInference: true,
  } as unknown as ProcessEvent);
  let marks = 0;

  /**
   * One turn of the scripted rounds, then everything each server was sent
   * during it. A second turn then calls `look` on every server with a
   * marker: a connection is ordered, so a server that has logged its marker
   * has logged all that the first turn sent it, and nothing is read early
   * or after a guessed wait.
   */
  async function turn(responses: Response[]): Promise<Record<string, Logged[]>> {
    const from = Object.fromEntries(ids.map((id) => [id, callsOf(id).length]));
    let before = completions;
    for (const response of responses) membrane.pushResponse(response);
    go();
    await waitFor(() => completions > before, 'the turn to complete');

    const marker = `marker-${++marks}`;
    const isMarker = (e: Logged): boolean => e.event === 'tools/call' && (e.params.arguments as { text?: string } | undefined)?.text === marker;
    before = completions;
    membrane.pushResponse(createMockResponse(
      ids.map((id, i) => ({ type: 'tool_use', id: `toolu_${marker}_${i}`, name: `${id}--look`, input: { text: marker } })) as never,
      'tool_use',
    ));
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'Marked.' }]));
    go();
    await waitFor(() => ids.every((id) => callsOf(id).some(isMarker)), 'every server to log its marker');
    await waitFor(() => completions > before, 'the marker turn to complete');
    return Object.fromEntries(ids.map((id) => [id, callsOf(id).slice(from[id]).filter((e) => !isMarker(e))]));
  }

  const stop = async (): Promise<void> => {
    await framework.stop();
    rmSync(tempDir, { recursive: true, force: true });
  };
  return { framework, membrane, read, traces, turn, stop };
}

/** A response that calls `name` with `input`, whose arguments stream as `fragments`. */
function calling(id: string, name: string, input: Record<string, unknown>, fragments: string[], extra: Record<string, unknown> = {}): Response {
  return Object.assign(
    createMockResponse([{ type: 'text', text: 'Speaking.' }, { type: 'tool_use', id, name, input, ...extra }] as never, 'tool_use'),
    { toolInput: [{ id, name, fragments }] },
  );
}
const done = (): Response => createMockResponse([{ type: 'text', text: 'Done.' }]);

describe('streamed tool input end to end (RFC-017)', () => {
  let w: Awaited<ReturnType<typeof world>>;

  before(async () => {
    w = await world([
      { id: 'body' },
      { id: 'held' },
      { id: 'mute', config: { disabledCapabilities: ['toolInput.streaming'] } },
      { id: 'plain', env: { NO_CAPABILITY: '1' } },
    ], { denyToolsAtDispatch: ['held--say'] });
  });

  after(async () => { await w?.stop(); });

  it('tells every server it can stream tool input, and grants the path only where it was asked for and not masked', () => {
    for (const id of ['body', 'held', 'mute', 'plain']) {
      assert.deepEqual(w.read(id).find((e) => e.event === 'host')?.params.toolInput, { streaming: true }, id);
    }
    const granted = (id: string): boolean => (w.read(id).find((e) => e.event === 'policy')?.params.effectiveCapabilities as string[] | undefined ?? []).includes('toolInput.streaming');
    assert.deepEqual(Object.fromEntries(['body', 'held', 'mute', 'plain'].map((id) => [id, granted(id)])), { body: true, held: true, mute: false, plain: false });
  });

  it('asks the provider for eager input only on a declared tool of a granted server', () => {
    const eager = Object.fromEntries(w.framework.getAllTools().filter((t) => /^(body|mute|plain)--/.test(t.name)).map((t) => [t.name, (t as { eagerInputStreaming?: boolean }).eagerInputStreaming === true]));
    assert.deepEqual(eager, { 'body--say': true, 'body--look': false, 'mute--say': false, 'mute--look': false, 'plain--say': false, 'plain--look': false });
  });

  it("streams the declared argument to the tool's server, then sends the call under the same id", async () => {
    const sent = await w.turn([
      calling('toolu_01SAY', 'body--say', { voice: 'Ava', text: 'Hello there. How are you?' }, ['{"voice": "Ava", "te', 'xt": "Hello th', 'ere. How ', 'are you?"}']),
      done(),
    ]);
    assert.deepEqual(sent.body, [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_01SAY', name: 'say', index: 0, argument: 'text', delta: 'Hello th', arguments: { voice: 'Ava' } } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_01SAY', name: 'say', index: 1, argument: 'text', delta: 'ere. How ' } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_01SAY', name: 'say', index: 2, argument: 'text', delta: 'are you?', last: true } },
      { event: 'tools/call', params: { name: 'say', arguments: { voice: 'Ava', text: 'Hello there. How are you?' }, _meta: { 'mcpl/toolCallId': 'toolu_01SAY' } } },
    ]);
    assert.deepEqual([sent.held, sent.mute, sent.plain], [[], [], []]);
  });

  it('aborts a stream whose call never comes', async () => {
    const sent = await w.turn([
      Object.assign(createMockResponse([{ type: 'text', text: 'Never mind.' }]), {
        toolInput: [{ id: 'toolu_02GONE', name: 'body--say', fragments: ['{"text": "I was going to say'] }],
      }),
    ]);
    assert.deepEqual(sent.body, [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_02GONE', name: 'say', index: 0, argument: 'text', delta: 'I was going to say', arguments: {} } },
      { event: 'tools/input/abort', params: { toolCallId: 'toolu_02GONE', name: 'say' } },
    ]);
  });

  it('aborts a stream whose call the host refuses at dispatch, there and then, and sends no call', async () => {
    // The arguments never became an object: dispatch refuses the call. The
    // turn goes on to another round, and the abort is not left to its end.
    const sent = await w.turn([
      calling('toolu_03CUT', 'body--say', {}, ['{"text": "Half a'], { unparseableInput: '{"text": "Half a' }),
      createMockResponse([{ type: 'tool_use', id: 'toolu_03LOOK', name: 'body--look', input: { text: 'the next round' } }] as never, 'tool_use'),
      done(),
    ]);
    assert.deepEqual(sent.body, [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_03CUT', name: 'say', index: 0, argument: 'text', delta: 'Half a', arguments: {} } },
      { event: 'tools/input/abort', params: { toolCallId: 'toolu_03CUT', name: 'say' } },
      { event: 'tools/call', params: { name: 'look', arguments: { text: 'the next round' } } },
    ]);
  });

  it('aborts the stream of an attempt that is refused and retried, and streams the retry as a new call', async () => {
    const sent = await w.turn([
      Object.assign(calling('toolu_04NEW', 'body--say', { text: 'Second try.' }, ['{"text": "Second try."}']), {
        toolInputRefused: [{ id: 'toolu_04OLD', name: 'body--say', fragments: ['{"text": "First try'] }],
      }),
      done(),
    ]);
    assert.deepEqual(sent.body, [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_04OLD', name: 'say', index: 0, argument: 'text', delta: 'First try', arguments: {} } },
      { event: 'tools/input/abort', params: { toolCallId: 'toolu_04OLD', name: 'say' } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_04NEW', name: 'say', index: 0, argument: 'text', delta: 'Second try.', last: true, arguments: {} } },
      { event: 'tools/call', params: { name: 'say', arguments: { text: 'Second try.' }, _meta: { 'mcpl/toolCallId': 'toolu_04NEW' } } },
    ]);
  });

  it('sends nothing of a call to a tool the agent is denied, though its server asked for the stream', async () => {
    const sent = await w.turn([
      calling('toolu_05DENIED', 'held--say', { text: 'Not for this agent.' }, ['{"text": "Not for', ' this agent."}']),
      done(),
    ]);
    assert.deepEqual(sent.held, [], 'no chunk before the refusal, and no call after it');
  });

  it('sends only the call where the tool declared nothing, the path is masked, or it was never advertised', async () => {
    const fragments = (text: string): string[] => [`{"text": "${text.slice(0, 4)}`, `${text.slice(4)}"}`];
    const calls = [
      { id: 'toolu_06LOOK', name: 'body--look', text: 'the window' },
      { id: 'toolu_06MUTE', name: 'mute--say', text: 'masked words' },
      { id: 'toolu_06PLAIN', name: 'plain--say', text: 'plain words' },
    ];
    const sent = await w.turn([
      Object.assign(createMockResponse(calls.map(({ id, name, text }) => ({ type: 'tool_use', id, name, input: { text } })) as never, 'tool_use'), {
        toolInput: calls.map(({ id, name, text }) => ({ id, name, fragments: fragments(text) })),
      }),
      done(),
    ]);
    assert.deepEqual(sent.body, [{ event: 'tools/call', params: { name: 'look', arguments: { text: 'the window' } } }]);
    assert.deepEqual(sent.mute, [{ event: 'tools/call', params: { name: 'say', arguments: { text: 'masked words' } } }]);
    assert.deepEqual(sent.plain, [{ event: 'tools/call', params: { name: 'say', arguments: { text: 'plain words' } } }]);
  });

  it("never traces a call's argument fragments as the round's tokens", async () => {
    w.traces.length = 0;
    await w.turn([calling('toolu_07SAY', 'body--say', { text: 'Quietly.' }, ['{"text": "Quietly."}']), done()]);
    const tokens = w.traces.filter((t) => t.type === 'inference:tokens') as Array<{ blockType: string; content: string }>;
    assert.ok(tokens.some((t) => t.content === 'Speaking.'), "the round's text is traced as before");
    assert.deepEqual(tokens.filter((t) => t.blockType === 'tool_call' || t.content.includes('Quietly')), []);
  });
});

describe('streamed tool input and the tool result guard (RFC-017)', () => {
  let w: Awaited<ReturnType<typeof world>>;

  before(async () => { w = await world([{ id: 'body' }], { toolResultGuard: true }); });
  after(async () => { await w?.stop(); });

  it('streams a call in the first round of a turn', async () => {
    const sent = await w.turn([calling('toolu_11SAY', 'body--say', { text: 'At once.' }, ['{"text": "At once."}']), done()]);
    assert.deepEqual(sent.body.map((e) => e.event), ['tools/input/chunk', 'tools/call']);
  });

  it('streams nothing in a round that follows a tool result, which the guard may still discard: the call arrives whole', async () => {
    const sent = await w.turn([
      createMockResponse([{ type: 'tool_use', id: 'toolu_12LOOK', name: 'body--look', input: { text: 'first' } }] as never, 'tool_use'),
      calling('toolu_12SAY', 'body--say', { text: 'After a result.' }, ['{"text": "After', ' a result."}']),
      done(),
    ]);
    assert.deepEqual(sent.body, [
      { event: 'tools/call', params: { name: 'look', arguments: { text: 'first' } } },
      { event: 'tools/call', params: { name: 'say', arguments: { text: 'After a result.' } } },
    ]);
  });
});
