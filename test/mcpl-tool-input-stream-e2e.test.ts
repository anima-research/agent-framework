/**
 * RFC-017 end to end: a real framework, real MCPL servers over stdio, a
 * scripted model turn whose stream carries a call's argument fragments
 * before the call (membrane's emitToolInputDeltas).
 *
 *   body  — advertises toolInput.streaming; `say` declares its `text`
 *           argument, `look` declares nothing
 *   mute  — the same server with the capability masked by the operator
 *   plain — the same server not advertising the capability
 *
 * The server that asked gets the argument as it is written, then the call
 * carrying the same id; a call that never comes is aborted; nobody else gets
 * anything but the call.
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
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

type Logged = { event: string; params: Record<string, unknown> };

describe('streamed tool input end to end (RFC-017)', () => {
  let tempDir: string;
  let membrane: MockMembrane;
  let framework: AgentFramework;
  const traces: TraceEvent[] = [];
  const logOf = (id: string): string => join(tempDir, `${id}.jsonl`);
  const read = (id: string): Logged[] => jsonLines<Logged>(logOf(id));
  /** What a server was sent about calls: chunks, aborts and calls, in order. */
  const callsOf = (id: string): Logged[] => read(id).filter((e) => e.event.startsWith('tools/')).map(({ event, params }) => ({ event, params }));

  /** One turn: the scripted round(s), then everything the servers were sent since. */
  async function turn(responses: Array<ReturnType<typeof createMockResponse>>, settled: () => boolean, what: string): Promise<Record<string, Logged[]>> {
    const from = Object.fromEntries(['body', 'mute', 'plain'].map((id) => [id, callsOf(id).length]));
    const streamsBefore = membrane.calls.length;
    for (const response of responses) membrane.pushResponse(response);
    framework.pushEvent({
      type: 'external-message',
      source: 'test',
      content: [{ type: 'text', text: 'go' }],
      metadata: {},
      triggerInference: true,
    } as unknown as ProcessEvent);
    await waitFor(() => membrane.calls.length > streamsBefore, `${what}: the turn started`);
    await waitFor(settled, what);
    // Let the turn finish, so a stray notification would land before the read.
    await waitFor(() => traces.some((t) => t.type === 'inference:completed' && (t as { agentName?: string }).agentName === 'scout'), `${what}: the turn completed`);
    await new Promise((r) => setTimeout(r, 200));
    traces.length = 0;
    return Object.fromEntries(['body', 'mute', 'plain'].map((id) => [id, callsOf(id).slice(from[id])]));
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'tool-input-stream-e2e-'));
    membrane = new MockMembrane();
    const server = (id: string, extra: Record<string, unknown> = {}, env: Record<string, string> = {}) => ({
      id,
      toolPrefix: id,
      command: process.execPath,
      args: [FIXTURE],
      env: { LOG_PATH: logOf(id), ...env },
      ...extra,
    });
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.' }],
      modules: [new Trigger()],
      mcplServers: [
        server('body'),
        server('mute', { disabledCapabilities: ['toolInput.streaming'] }),
        server('plain', {}, { NO_CAPABILITY: '1' }),
      ],
    });
    framework.onTrace((event) => { traces.push(event); });
    await framework.start();
    await waitFor(
      () => ['body--say', 'body--look', 'mute--say', 'plain--say'].every((n) => framework.getAllTools().some((t) => t.name === n)),
      'MCPL tools listed',
    );
  });

  after(async () => {
    await framework?.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('tells every server it can stream tool input, and grants the path only where it was asked for and not masked', () => {
    for (const id of ['body', 'mute', 'plain']) {
      assert.deepEqual(read(id).find((e) => e.event === 'host')?.params.toolInput, { streaming: true }, id);
    }
    const granted = (id: string): boolean => (read(id).find((e) => e.event === 'policy')?.params.effectiveCapabilities as string[] | undefined ?? []).includes('toolInput.streaming');
    assert.equal(granted('body'), true);
    assert.equal(granted('mute'), false);
    assert.equal(granted('plain'), false);
  });

  it('asks the provider for eager input only on a declared tool of a granted server', () => {
    const eager = Object.fromEntries(framework.getAllTools().filter((t) => /^(body|mute|plain)--/.test(t.name)).map((t) => [t.name, (t as { eagerInputStreaming?: boolean }).eagerInputStreaming === true]));
    assert.deepEqual(eager, { 'body--say': true, 'body--look': false, 'mute--say': false, 'mute--look': false, 'plain--say': false, 'plain--look': false });
  });

  it("streams the declared argument to the tool's server, then sends the call under the same id", async () => {
    const sent = await turn([
      Object.assign(createMockResponse([
        { type: 'text', text: 'Speaking.' },
        { type: 'tool_use', id: 'toolu_01SAY', name: 'body--say', input: { voice: 'Ava', text: 'Hello there. How are you?' } },
      ] as never, 'tool_use'), {
        toolInput: [{ id: 'toolu_01SAY', name: 'body--say', fragments: ['{"voice": "Ava", "te', 'xt": "Hello th', 'ere. How ', 'are you?"}'] }],
      }),
      createMockResponse([{ type: 'text', text: 'Done.' }]),
    ], () => callsOf('body').some((e) => e.event === 'tools/call' && e.params.name === 'say'), 'the say call');

    assert.deepEqual(sent.body, [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_01SAY', name: 'say', index: 0, argument: 'text', delta: 'Hello th', arguments: { voice: 'Ava' } } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_01SAY', name: 'say', index: 1, argument: 'text', delta: 'ere. How ' } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_01SAY', name: 'say', index: 2, argument: 'text', delta: 'are you?', last: true } },
      { event: 'tools/call', params: { name: 'say', arguments: { voice: 'Ava', text: 'Hello there. How are you?' }, _meta: { 'mcpl/toolCallId': 'toolu_01SAY' } } },
    ]);
    assert.deepEqual(sent.mute, []);
    assert.deepEqual(sent.plain, []);
  });

  it('aborts a stream whose call never comes', async () => {
    const sent = await turn([
      Object.assign(createMockResponse([{ type: 'text', text: 'Never mind.' }]), {
        toolInput: [{ id: 'toolu_02GONE', name: 'body--say', fragments: ['{"text": "I was going to say'] }],
      }),
    ], () => callsOf('body').some((e) => e.event === 'tools/input/abort'), 'the abort');

    assert.deepEqual(sent.body, [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_02GONE', name: 'say', index: 0, argument: 'text', delta: 'I was going to say', arguments: {} } },
      { event: 'tools/input/abort', params: { toolCallId: 'toolu_02GONE', name: 'say' } },
    ]);
  });

  it('sends only the call where the tool declared nothing, the path is masked, or it was never advertised', async () => {
    const fragments = (text: string): string[] => [`{"text": "${text.slice(0, 4)}`, `${text.slice(4)}"}`];
    const sent = await turn([
      Object.assign(createMockResponse([
        { type: 'tool_use', id: 'toolu_03LOOK', name: 'body--look', input: { text: 'the window' } },
        { type: 'tool_use', id: 'toolu_03MUTE', name: 'mute--say', input: { text: 'masked words' } },
        { type: 'tool_use', id: 'toolu_03PLAIN', name: 'plain--say', input: { text: 'plain words' } },
      ] as never, 'tool_use'), {
        toolInput: [
          { id: 'toolu_03LOOK', name: 'body--look', fragments: fragments('the window') },
          { id: 'toolu_03MUTE', name: 'mute--say', fragments: fragments('masked words') },
          { id: 'toolu_03PLAIN', name: 'plain--say', fragments: fragments('plain words') },
        ],
      }),
      createMockResponse([{ type: 'text', text: 'Done.' }]),
    ], () => [['body', 'the window'], ['mute', 'masked words'], ['plain', 'plain words']].every(([id, text]) =>
      callsOf(id!).some((e) => e.event === 'tools/call' && (e.params.arguments as { text?: string }).text === text)), 'the three calls');

    assert.deepEqual(sent.body, [{ event: 'tools/call', params: { name: 'look', arguments: { text: 'the window' } } }]);
    assert.deepEqual(sent.mute, [{ event: 'tools/call', params: { name: 'say', arguments: { text: 'masked words' } } }]);
    assert.deepEqual(sent.plain, [{ event: 'tools/call', params: { name: 'say', arguments: { text: 'plain words' } } }]);
  });

  it("never traces a call's argument fragments as the round's tokens", async () => {
    const seen: TraceEvent[] = [];
    const off = framework.onTrace((event) => { seen.push(event); });
    await turn([
      Object.assign(createMockResponse([
        { type: 'text', text: 'Speaking.' },
        { type: 'tool_use', id: 'toolu_04SAY', name: 'body--say', input: { text: 'Quietly.' } },
      ] as never, 'tool_use'), {
        toolInput: [{ id: 'toolu_04SAY', name: 'body--say', fragments: ['{"text": "Quietly."}'] }],
      }),
      createMockResponse([{ type: 'text', text: 'Done.' }]),
    ], () => callsOf('body').some((e) => e.event === 'tools/call' && (e.params._meta as Record<string, unknown> | undefined)?.['mcpl/toolCallId'] === 'toolu_04SAY'), 'the say call');
    off();
    const tokens = seen.filter((t) => t.type === 'inference:tokens') as Array<{ blockType: string; content: string }>;
    assert.ok(tokens.some((t) => t.content === 'Speaking.'), 'the round\'s text is traced as before');
    assert.deepEqual(tokens.filter((t) => t.blockType === 'tool_call' || t.content.includes('Quietly')), []);
  });
});
