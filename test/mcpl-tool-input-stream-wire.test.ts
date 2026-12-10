/**
 * RFC-017 on the wire: a real framework and a real membrane with its
 * Anthropic adapter (and the Anthropic SDK), against a local endpoint that
 * streams a response the way the API does, event by event, and a real MCPL
 * server over stdio.
 *
 * The endpoint holds the rest of a response back until the server has
 * logged the chunk for what it has sent so far. So a response that finishes
 * at all shows that each part of the argument reached the server while the
 * rest of the response did not exist yet. No assertion rests on a clock.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnthropicAdapter, Membrane, NativeFormatter } from '@animalabs/membrane';

import { AgentFramework } from '../src/index.js';
import type { EventResponse, Module, ModuleContext, ProcessEvent, ProcessState, ToolDefinition, ToolResult } from '../src/index.js';
import { jsonLines } from './helpers/json-lines.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/tool-input-stream-mcpl-server.mjs');

// The framework runs on a range of membranes. One before 0.10.0 reports no
// argument fragments (emitToolInputDeltas), so nothing streams and calls
// arrive whole; one before ToolDefinition.eagerInputStreaming sends the tool
// without the eager flag. Each test here needs one of the two.
function membraneVersion(): number[] {
  let dir = dirname(fileURLToPath(import.meta.resolve('@animalabs/membrane')));
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (manifest.name === '@animalabs/membrane') return String(manifest.version).split('.').map(Number);
    } catch { /* not this directory */ }
    const up = dirname(dir);
    if (up === dir) return [0, 0, 0];
    dir = up;
  }
}
const [major = 0, minor = 0] = membraneVersion();
const NO_FRAGMENTS = major === 0 && minor < 10 ? 'this membrane reports no argument fragments (before 0.10.0)' : false;
const eagerTool = { name: 'probe', description: 'probe', inputSchema: { type: 'object' as const, properties: {} }, eagerInputStreaming: true };
const NO_EAGER = (new NativeFormatter().buildMessages([{ participant: 'User', content: [{ type: 'text', text: 'probe' }] }], {
  participantMode: 'multiuser', assistantParticipant: 'Claude', tools: [eagerTool],
} as never).nativeTools as Array<{ eager_input_streaming?: boolean }> | undefined)?.[0]?.eager_input_streaming === true
  ? false : 'this membrane has no ToolDefinition.eagerInputStreaming';

class Trigger implements Module {
  readonly name = 'trigger';
  async start(_ctx: ModuleContext): Promise<void> {}
  async stop(): Promise<void> {}
  getTools(): ToolDefinition[] { return []; }
  async handleToolCall(): Promise<ToolResult> { return { success: false, error: 'no tools', isError: true }; }
  async onProcess(event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    if (event.type !== 'external-message') return {};
    return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: 'go' }] }], requestInference: true };
  }
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

type Logged = { event: string; params: Record<string, unknown> };
/** A response as the endpoint sends it: an SSE event, or a hold until the server has logged something. */
type Step = Record<string, unknown> | { hold: (log: Logged[]) => boolean; until: string };

const messageStart = { type: 'message_start', message: { id: 'msg_wire', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } };
const blockStart = (id: string, name: string) => ({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } });
const fragment = (partial_json: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } });
const blockStop = { type: 'content_block_stop', index: 0 };
const stop = (stop_reason: string): Step[] => [
  { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } },
  { type: 'message_stop' },
];
const text = (value: string): Step[] => [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } },
  { type: 'content_block_stop', index: 0 },
];
/** Hold until the server has logged chunk `index` of call `id`. */
const chunkLogged = (id: string, index: number): Step => ({
  until: `chunk ${index} of ${id} at the server`,
  hold: (log) => log.some((e) => e.event === 'tools/input/chunk' && e.params.toolCallId === id && e.params.index === index),
});

describe('streamed tool input on the wire (RFC-017)', () => {
  let tempDir: string;
  let api: Server;
  let framework: AgentFramework;
  const scripts: Step[][] = [];
  const requests: Array<{ tools?: Array<Record<string, unknown>> }> = [];
  /** Holds the endpoint gave up on: a part of the argument never reached the server early. */
  const missed: string[] = [];
  let turnsStarted = 0;
  let turnsCompleted = 0;
  let marks = 0;
  const log = (): Logged[] => jsonLines<Logged>(join(tempDir, 'body.jsonl'))
    .filter((e) => e.event.startsWith('tools/')).map(({ event, params }) => ({ event, params }));

  async function send(res: ServerResponse, script: Step[]): Promise<void> {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const step of script) {
      if ('hold' in step) {
        const { hold, until } = step as { hold: (log: Logged[]) => boolean; until: string };
        try {
          await waitFor(() => hold(log()), until, 10_000);
        } catch {
          missed.push(until);
        }
        continue;
      }
      res.write(`event: ${String(step.type)}\ndata: ${JSON.stringify(step)}\n\n`);
    }
    res.end();
  }

  const go = (): void => {
    turnsStarted++;
    framework.pushEvent({ type: 'external-message', source: 'test', content: [{ type: 'text', text: 'go' }], metadata: {}, triggerInference: true } as unknown as ProcessEvent);
  };
  const idle = (): Promise<void> => waitFor(() => turnsCompleted >= turnsStarted, 'the turns so far to complete');
  /** What the server was sent from `from` on, read once a marker call sent after it has arrived (a connection is ordered). */
  async function sentSince(from: number): Promise<Logged[]> {
    await idle();
    const marker = `marker-${++marks}`;
    const isMarker = (e: Logged): boolean => e.event === 'tools/call' && (e.params.arguments as { text?: string } | undefined)?.text === marker;
    scripts.push([messageStart, blockStart(`toolu_${marker}`, 'body--look'), fragment(JSON.stringify({ text: marker })), blockStop, ...stop('tool_use')]);
    go();
    await waitFor(() => log().some(isMarker), 'the marker call');
    await idle();
    return log().slice(from).filter((e) => !isMarker(e));
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'tool-input-stream-wire-'));
    api = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        if (String(req.url).includes('count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 10 }));
          return;
        }
        requests.push(JSON.parse(raw));
        void send(res, scripts.shift() ?? [messageStart, ...text('Nothing more.'), ...stop('end_turn')]);
      });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const adapter = new AnthropicAdapter({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, cacheKeepalive: { enabled: false } } as never);
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'store.chronicle'),
      membrane: new Membrane(adapter),
      agents: [{ name: 'scout', model: 'claude-opus-5-5', systemPrompt: 'You are scout.' }],
      modules: [new Trigger()],
      syncIntervalMs: 0,
      maintenanceIntervalMs: 0,
      mcplServers: [{ id: 'body', toolPrefix: 'body', command: process.execPath, args: [FIXTURE], env: { LOG_PATH: join(tempDir, 'body.jsonl') } }],
    } as never);
    framework.onTrace((event) => { if (event.type === 'inference:completed') turnsCompleted++; });
    await framework.start();
    await waitFor(() => ['body--say', 'body--look'].every((n) => framework.getAllTools().some((t) => t.name === n)), 'MCPL tools listed');
  });

  after(async () => {
    await framework?.stop();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('sends each part of the argument to its server before the rest of the response exists, then the call', { skip: NO_FRAGMENTS }, async () => {
    await idle();
    const from = log().length;
    const id = 'toolu_wire_1';
    scripts.push([
      messageStart, blockStart(id, 'body--say'),
      fragment('{"voice": "Ava", "te'), fragment('xt": "Hello th'), chunkLogged(id, 0),
      fragment('ere. How '), chunkLogged(id, 1),
      fragment('are you?"'), chunkLogged(id, 2),
      fragment('}'), blockStop, ...stop('tool_use'),
    ]);
    go();
    assert.deepEqual(await sentSince(from), [
      { event: 'tools/input/chunk', params: { toolCallId: id, name: 'say', index: 0, argument: 'text', delta: 'Hello th', arguments: { voice: 'Ava' } } },
      { event: 'tools/input/chunk', params: { toolCallId: id, name: 'say', index: 1, argument: 'text', delta: 'ere. How ' } },
      { event: 'tools/input/chunk', params: { toolCallId: id, name: 'say', index: 2, argument: 'text', delta: 'are you?', last: true } },
      { event: 'tools/call', params: { name: 'say', arguments: { voice: 'Ava', text: 'Hello there. How are you?' }, _meta: { 'mcpl/toolCallId': id } } },
    ]);
    assert.deepEqual(missed, [], 'every part was at the server before the endpoint sent the next');
  });

  it('asks the provider for eager input on the declared tool only', { skip: NO_EAGER }, async () => {
    await idle();
    const asked = requests.length;
    go();
    await waitFor(() => requests.length > asked, 'a request');
    const wire = requests[asked]!.tools!.filter((t) => String(t.name).startsWith('body--'));
    assert.deepEqual(wire.map((t) => [t.name, t.eager_input_streaming]), [['body--say', true], ['body--look', undefined]]);
  });

  it('aborts when the response is cut off inside the call', { skip: NO_FRAGMENTS }, async () => {
    await idle();
    const from = log().length;
    const id = 'toolu_wire_2';
    scripts.push([messageStart, blockStart(id, 'body--say'), fragment('{"text": "I was going to say that the'), chunkLogged(id, 0), ...stop('max_tokens')]);
    go();
    await waitFor(() => log().slice(from).some((e) => e.event === 'tools/input/abort'), 'the abort');
    assert.deepEqual(await sentSince(from), [
      { event: 'tools/input/chunk', params: { toolCallId: id, name: 'say', index: 0, argument: 'text', delta: 'I was going to say that the', arguments: {} } },
      { event: 'tools/input/abort', params: { toolCallId: id, name: 'say' } },
    ]);
    assert.deepEqual(missed, []);
  });
});
