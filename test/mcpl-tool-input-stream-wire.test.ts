/**
 * RFC-017 on the wire: a real framework and a real membrane with its
 * Anthropic adapter (and the Anthropic SDK), against a local endpoint that
 * streams a response the way the API does, event by event with pauses, and
 * a real MCPL server over stdio.
 *
 * The request asks for eager input on the declared tool only; the server is
 * sent the argument while the response is still streaming, under the name
 * and id the call then carries; a response cut off inside the call aborts.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { AnthropicAdapter, Membrane, NativeFormatter } from '@animalabs/membrane';

import { AgentFramework } from '../src/index.js';
import type { EventResponse, Module, ModuleContext, ProcessEvent, ProcessState, ToolDefinition, ToolResult } from '../src/index.js';
import { jsonLines } from './helpers/json-lines.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/tool-input-stream-mcpl-server.mjs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    await sleep(25);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

type Logged = { event: string; params: Record<string, unknown>; at: number };
/** One scripted response: SSE events, each written `pauseMs` after the one before. */
type Script = { events: Array<Record<string, unknown>>; pauseMs: number };

const messageStart = { type: 'message_start', message: { id: 'msg_wire', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } };
const sayCall = (id: string, fragments: string[], whole = true): Array<Record<string, unknown>> => [
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'body--say', input: {} } },
  ...fragments.map((partial_json) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
  ...(whole ? [{ type: 'content_block_stop', index: 0 }] : []),
];
const stop = (stop_reason: string): Array<Record<string, unknown>> => [
  { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } },
  { type: 'message_stop' },
];
const text = (value: string): Array<Record<string, unknown>> => [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } },
  { type: 'content_block_stop', index: 0 },
];

describe('streamed tool input on the wire (RFC-017)', () => {
  let tempDir: string;
  let api: Server;
  let framework: AgentFramework;
  const scripts: Script[] = [];
  const requests: Array<{ tools?: Array<Record<string, unknown>> }> = [];
  /** When each scripted response gave its stop reason. */
  const finished: number[] = [];
  const log = (): Logged[] => jsonLines<Logged>(join(tempDir, 'body.jsonl')).filter((e) => e.event.startsWith('tools/'));

  async function stream(res: ServerResponse, script: Script): Promise<void> {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of script.events) {
      res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      // The stop reason is the response's end for its reader.
      if (event.type === 'message_delta') finished.push(Date.now());
      if (event.type !== 'message_stop') await sleep(script.pauseMs);
    }
    res.end();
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
        void stream(res, scripts.shift() ?? { events: [messageStart, ...text('Nothing more.'), ...stop('end_turn')], pauseMs: 0 });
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
    await framework.start();
    await waitFor(() => ['body--say', 'body--look'].every((n) => framework.getAllTools().some((t) => t.name === n)), 'MCPL tools listed');
  });

  after(async () => {
    await framework?.stop();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const go = (): void => framework.pushEvent({ type: 'external-message', source: 'test', content: [{ type: 'text', text: 'go' }], metadata: {}, triggerInference: true } as unknown as ProcessEvent);

  it("sends the argument to its server while the response is still streaming, then the call", { skip: NO_FRAGMENTS }, async () => {
    // 250 ms between events: the first words are written ~1.5 s before the
    // response gives its stop reason, the last ~1 s before.
    scripts.push({
      pauseMs: 250,
      events: [messageStart, ...sayCall('toolu_wire_1', ['{"voice": "Ava", "te', 'xt": "Hello th', 'ere. How ', 'are you?"', '}']), ...stop('tool_use')],
    });
    go();
    await waitFor(() => log().some((e) => e.event === 'tools/call'), 'the say call');

    const sent = log();
    assert.deepEqual(sent.map(({ event, params }) => ({ event, params })), [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_wire_1', name: 'say', index: 0, argument: 'text', delta: 'Hello th', arguments: { voice: 'Ava' } } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_wire_1', name: 'say', index: 1, argument: 'text', delta: 'ere. How ' } },
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_wire_1', name: 'say', index: 2, argument: 'text', delta: 'are you?', last: true } },
      { event: 'tools/call', params: { name: 'say', arguments: { voice: 'Ava', text: 'Hello there. How are you?' }, _meta: { 'mcpl/toolCallId': 'toolu_wire_1' } } },
    ]);
    const responseEnded = finished[0]!;
    const [first, , last, call] = sent;
    assert.ok(first!.at < responseEnded - 500, `the first words reached the server ${responseEnded - first!.at} ms before the response ended`);
    assert.ok(last!.at < responseEnded - 250, `the whole text reached it ${responseEnded - last!.at} ms before the response ended`);
    assert.ok(call!.at >= responseEnded - 50, 'the call came only once the response had ended');
  });

  it('asks the provider for eager input on the declared tool only', { skip: NO_EAGER }, async () => {
    if (requests.length === 0) {
      go();
      await waitFor(() => requests.length >= 1, 'a request');
    }
    const wire = requests[0]!.tools!.filter((t) => String(t.name).startsWith('body--'));
    assert.deepEqual(wire.map((t) => [t.name, t.eager_input_streaming]), [['body--say', true], ['body--look', undefined]]);
  });

  it('aborts when the response is cut off inside the call', { skip: NO_FRAGMENTS }, async () => {
    const before = log().length;
    // The turns before this one have finished: the scripted call's follow-up
    // request, or the default answer, has been asked for.
    await waitFor(() => finished.length >= requests.length && requests.length >= 1, 'earlier turns to finish');
    await sleep(300);
    const requestsBefore = requests.length;
    scripts.push({ pauseMs: 40, events: [messageStart, ...sayCall('toolu_wire_2', ['{"text": "I was going to say that the'], false), ...stop('max_tokens')] });
    go();
    await waitFor(() => requests.length > requestsBefore, 'the second turn to start');
    await waitFor(() => log().slice(before).some((e) => e.event === 'tools/input/abort'), 'the abort');
    await sleep(300);
    assert.deepEqual(log().slice(before).map(({ event, params }) => ({ event, params })), [
      { event: 'tools/input/chunk', params: { toolCallId: 'toolu_wire_2', name: 'say', index: 0, argument: 'text', delta: 'I was going to say that the', arguments: {} } },
      { event: 'tools/input/abort', params: { toolCallId: 'toolu_wire_2', name: 'say' } },
    ]);
  });
});
