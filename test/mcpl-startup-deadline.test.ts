import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

import { AgentFramework } from '../src/framework.js';
import type { McplServerConfig } from '../src/mcpl/types.js';
import type { TraceEvent } from '../src/types/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

/** A legacy MCPL server over WebSocket that lists one tool, `ping`. Its
 *  initialize answer waits `initializeDelayMs`, and its tools/list answer
 *  `listDelayMs`; `Infinity` never answers. */
async function server(t: TestContext, opts: { initializeDelayMs?: number; listDelayMs?: number } = {}): Promise<{ url: string; answered: Set<string> }> {
  const answered = new Set<string>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const timers = new Set<ReturnType<typeof setTimeout>>();
  t.after(() => new Promise<void>((resolve) => {
    for (const timer of timers) clearTimeout(timer);
    for (const client of wss.clients) client.terminate();
    wss.close(() => resolve());
  }));
  await new Promise<void>((resolve) => (wss.address() ? resolve() : wss.once('listening', () => resolve())));
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { id?: unknown; method?: string };
      if (message.id === undefined || message.id === null || message.method === undefined) return;
      const result = message.method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {}, experimental: { mcpl: { version: '0.5' } } } }
        : message.method === 'tools/list'
          ? { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] }
          : {};
      const delay = message.method === 'initialize' ? opts.initializeDelayMs ?? 0 : message.method === 'tools/list' ? opts.listDelayMs ?? 0 : 0;
      if (delay === Infinity) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (ws.readyState !== ws.OPEN) return;
        answered.add(message.method!);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      }, delay);
      timers.add(timer);
    });
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/mcpl`, answered };
}

const RAW_MODERN = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'modern-raw-server.mjs');

async function create(t: TestContext, mcplServers: McplServerConfig[], mcplStartupWaitMs: number | undefined, traces?: TraceEvent[]): Promise<AgentFramework> {
  const dir = mkdtempSync(join(tmpdir(), 'mcpl-startup-deadline-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'agent', model: 'test', systemPrompt: 'test' }],
    modules: [],
    maintenanceIntervalMs: 0,
    mcplServers,
    ...(mcplStartupWaitMs === undefined ? {} : { mcplStartupWaitMs }),
  });
  if (traces) framework.onTrace((event) => { traces.push(event); });
  t.after(async () => {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return framework;
}

async function waitFor(what: string, predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const toolNames = (framework: AgentFramework): string[] => framework.getAllTools().map((tool) => tool.name).filter((name) => name.startsWith('mcpl--'));

test('a startup connect still under way at the deadline goes on in the background, and its tools come when it is done', { timeout: 30_000 }, async (t) => {
  const quick = await server(t);
  const slow = await server(t, { initializeDelayMs: 4_000 });
  const framework = await create(t, [
    { id: 'slow', url: slow.url, reconnect: true },
    { id: 'quick', url: quick.url, reconnect: true },
  ], 300);
  assert.ok(!slow.answered.has('initialize'), 'create() returned before the slow server answered its handshake');
  assert.deepEqual(toolNames(framework), ['mcpl--quick--ping'], 'the quick server, listed after the slow one, is not held up by it');
  // Still connecting is told apart from failed, for a host that checks its servers after create().
  const status = (id: string) => framework.listMcplServers().find((entry) => entry.id === id)!;
  assert.deepEqual([status('slow').connected, status('slow').connecting], [false, true]);
  assert.deepEqual([status('quick').connected, status('quick').connecting], [true, false]);
  await waitFor('the slow server\'s tools', () => toolNames(framework).includes('mcpl--slow--ping'));
  // In configured order, not the order the connects finished in.
  assert.deepEqual(toolNames(framework), ['mcpl--slow--ping', 'mcpl--quick--ping']);
  assert.ok(framework.listMcplServers().every((entry) => entry.connected && !entry.connecting), JSON.stringify(framework.listMcplServers()));
});

test('a server that never answers its first tools/list holds up neither startup nor the others\' tools', { timeout: 30_000 }, async (t) => {
  const quick = await server(t);
  const mute = await server(t, { listDelayMs: Infinity });
  const began = Date.now();
  const framework = await create(t, [
    { id: 'mute', url: mute.url, reconnect: true },
    { id: 'quick', url: quick.url, reconnect: true },
  ], 300);
  // The listing gets a few seconds past the connects, never the server's own 60 s request timeout.
  assert.ok(Date.now() - began < 15_000, `create() waited ${Date.now() - began} ms`);
  assert.deepEqual(toolNames(framework), ['mcpl--quick--ping']);
});

test('by default, and with Infinity or a wait no timer can hold, create() waits for every startup connect, in order', { timeout: 60_000 }, async (t) => {
  for (const wait of [undefined, Infinity, 2 ** 31]) {
    const slow = await server(t, { initializeDelayMs: 1_000 });
    const quick = await server(t);
    const began = Date.now();
    const framework = await create(t, [{ id: 'slow', url: slow.url, reconnect: true }, { id: 'quick', url: quick.url, reconnect: true }], wait);
    assert.ok(slow.answered.has('initialize') && Date.now() - began >= 1_000, String(wait));
    assert.deepEqual(toolNames(framework), ['mcpl--slow--ping', 'mcpl--quick--ping'], String(wait));
    assert.ok(framework.listMcplServers().every((entry) => entry.connected), String(wait));
  }
});

test('mcplStartupWaitMs that is not a number of milliseconds is refused', async (t) => {
  for (const wait of [-1, Number.NaN, '300' as unknown as number]) {
    await assert.rejects(create(t, [], wait), /mcplStartupWaitMs must be a number of milliseconds, 0 or more, or Infinity/, String(wait));
  }
});

test('a modern server that never answers its first tools/list holds up neither startup nor a legacy server\'s tools', { timeout: 30_000 }, async (t) => {
  const quick = await server(t);
  const dir = mkdtempSync(join(tmpdir(), 'mcpl-startup-modern-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const began = Date.now();
  const framework = await create(t, [
    { id: 'mute', command: process.execPath, args: [RAW_MODERN, 'hang-tools-list', join(dir, 'mute.jsonl')], protocol: 'modern' },
    { id: 'quick', url: quick.url, reconnect: true },
  ], 300);
  assert.ok(Date.now() - began < 15_000, `create() waited ${Date.now() - began} ms`);
  assert.deepEqual(toolNames(framework), ['mcpl--quick--ping']);
});

test('a server that answers its first tools/list late has its tools offered when it answers, beside one that never does', { timeout: 40_000 }, async (t) => {
  const late = await server(t, { listDelayMs: 7_000 });
  const mute = await server(t, { listDelayMs: Infinity });
  const began = Date.now();
  const framework = await create(t, [
    { id: 'late', url: late.url, reconnect: true },
    { id: 'mute', url: mute.url, reconnect: true },
  ], 300);
  assert.deepEqual(toolNames(framework), [], 'premise: create() stopped waiting before the late answer');
  // Its answer is kept, not asked for again (which would take another 7 s, past the bounded refresh),
  // and the mute server can't hold the refresh up past its few seconds.
  await waitFor('the late server\'s tools', () => toolNames(framework).includes('mcpl--late--ping'), 20_000);
  assert.ok(Date.now() - began < 7_000 + 5_000 + 3_000, `its tools came ${Date.now() - began} ms after create() began`);
});

test('a stop while a startup connect is still under way raises no alert that the server is down', { timeout: 30_000 }, async (t) => {
  const slow = await server(t, { initializeDelayMs: 5_000 });
  const traces: TraceEvent[] = [];
  const framework = await create(t, [{ id: 'slow', url: slow.url, reconnect: true }], 300, traces);
  await framework.stop();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(traces.filter((event) => event.type === 'ops:alert' || event.type === 'mcpl:server-connect-failed').map((event) => event.type), []);
});

test('an operator disconnect while a startup connect is still under way raises no alert that the server is down', { timeout: 30_000 }, async (t) => {
  const slow = await server(t, { initializeDelayMs: 5_000 });
  const traces: TraceEvent[] = [];
  const framework = await create(t, [{ id: 'slow', url: slow.url, reconnect: true }], 300, traces);
  assert.equal(framework.listMcplServers().find((entry) => entry.id === 'slow')?.connecting, true);
  await framework.disconnectMcplServer('slow');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(traces.filter((event) => event.type === 'ops:alert' || event.type === 'mcpl:server-connect-failed').map((event) => event.type), []);
  assert.equal(framework.listMcplServers().some((entry) => entry.id === 'slow'), false);
});
