import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

import { AgentFramework } from '../src/framework.js';
import type { ChannelRegistry } from '../src/mcpl/channel-registry.js';
import type { McplServerConfig } from '../src/mcpl/types.js';
import type { FrameworkConfig, TraceEvent } from '../src/types/index.js';
import type { TuneOutCoordinator } from '../src/tune-out/coordinator.js';
import { MockMembrane } from './helpers/mock-membrane.js';

/** A legacy MCPL server over WebSocket that lists one tool, `ping`. Its
 *  initialize answer waits `initializeDelayMs`, and its tools/list answer
 *  `listDelayMs`; `Infinity` never answers. After `changeMs` it announces that
 *  its tool is now `pong`, and answers a later tools/list at once. With
 *  `listFails` its tools/list answer is an error. It registers the channel
 *  `channel` once it is initialized. */
async function server(t: TestContext, opts: { initializeDelayMs?: number; listDelayMs?: number; changeMs?: number; listFails?: boolean; channel?: string } = {}): Promise<{ url: string; answered: Set<string>; lists: () => number }> {
  const answered = new Set<string>();
  let lists = 0;
  let tool = 'ping';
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
      if (message.method === 'notifications/initialized' && opts.channel !== undefined) {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'channels/register', params: { channels: [{ id: opts.channel, type: 'discord', label: opts.channel }] } }));
      }
      if (message.id === undefined || message.id === null || message.method === undefined) return;
      const result = message.method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {}, experimental: { mcpl: { version: '0.5', channels: { incoming: true, register: true, lifecycle: true, publish: true } } } } }
        : message.method === 'tools/list'
          ? { tools: [{ name: tool, description: tool, inputSchema: { type: 'object', properties: {} } }] }
          : {};
      const delay = message.method === 'initialize' ? opts.initializeDelayMs ?? 0 : message.method === 'tools/list' && tool === 'ping' ? opts.listDelayMs ?? 0 : 0;
      if (message.method === 'tools/list' && ++lists === 1 && opts.changeMs !== undefined) {
        timers.add(setTimeout(() => {
          tool = 'pong';
          ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
        }, opts.changeMs));
      }
      if (delay === Infinity) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (ws.readyState !== ws.OPEN) return;
        answered.add(delay > 0 && message.method === 'tools/list' ? 'late' : message.method!);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...(opts.listFails && message.method === 'tools/list' ? { error: { code: -32603, message: 'no list today' } } : { result }) }));
      }, delay);
      timers.add(timer);
    });
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/mcpl`, answered, lists: () => lists };
}

const RAW_MODERN = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'modern-raw-server.mjs');

async function create(t: TestContext, mcplServers: McplServerConfig[], mcplStartupWaitMs: number | undefined, traces?: TraceEvent[], more: Partial<FrameworkConfig> = {}, shared?: string): Promise<AgentFramework> {
  const dir = shared ?? mkdtempSync(join(tmpdir(), 'mcpl-startup-deadline-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'agent', model: 'test', systemPrompt: 'test' }],
    modules: [],
    maintenanceIntervalMs: 0,
    mcplServers,
    ...(mcplStartupWaitMs === undefined ? {} : { mcplStartupWaitMs }),
    ...more,
  });
  if (traces) framework.onTrace((event) => { traces.push(event); });
  t.after(async () => {
    await framework.stop();
    if (shared === undefined) rmSync(dir, { recursive: true, force: true });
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

const channels = (framework: AgentFramework): ChannelRegistry => (framework as unknown as { channelRegistry: ChannelRegistry }).channelRegistry;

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

test('with no setting, a server that never answers its handshake holds create() up for ten seconds, not its own timeout', { timeout: 60_000 }, async (t) => {
  const dead = await server(t, { initializeDelayMs: Infinity });
  const quick = await server(t);
  const began = Date.now();
  const framework = await create(t, [{ id: 'dead', url: dead.url, reconnect: true }, { id: 'quick', url: quick.url, reconnect: true }], undefined);
  const waited = Date.now() - began;
  assert.ok(waited >= 9_900 && waited < 20_000, `create() waited ${waited} ms`);
  assert.deepEqual(toolNames(framework), ['mcpl--quick--ping']);
});

test('with Infinity, or a wait no timer can hold, create() waits for every startup connect', { timeout: 60_000 }, async (t) => {
  for (const wait of [Infinity, 2 ** 31]) {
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

test('a server, legacy or modern, that never answers its first tools/list holds up neither startup nor the others\' tools', { timeout: 30_000 }, async (t) => {
  const quick = await server(t);
  const mute = await server(t, { listDelayMs: Infinity });
  const dir = mkdtempSync(join(tmpdir(), 'mcpl-startup-modern-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const began = Date.now();
  const framework = await create(t, [
    { id: 'mute', url: mute.url, reconnect: true },
    { id: 'mute-modern', command: process.execPath, args: [RAW_MODERN, 'hang-tools-list', join(dir, 'mute.jsonl')], protocol: 'modern' },
    // Its answer takes a second, so it is in time only if it was asked along with the others.
    { id: 'slow-modern', command: process.execPath, args: [RAW_MODERN, 'slow-tools-list', join(dir, 'slow.jsonl')], protocol: 'modern' },
    { id: 'quick', url: quick.url, reconnect: true },
  ], 2_000);
  // The listing gets a few seconds past the connects, never a server's own request timeout.
  assert.ok(Date.now() - began < 15_000, `create() waited ${Date.now() - began} ms`);
  assert.deepEqual([...new Set(toolNames(framework).map((name) => name.split('--')[1]))].sort(), ['quick', 'slow-modern']);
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
  // Its answer is read, not asked for again, and the mute server holds the refresh up for a few seconds at most.
  await waitFor('the late server\'s tools', () => toolNames(framework).includes('mcpl--late--ping'), 20_000);
  assert.ok(Date.now() - began < 7_000 + 5_000 + 3_000, `its tools came ${Date.now() - began} ms after create() began`);
  assert.equal(late.lists(), 1);
});

test('a change announced while a late first answer is pending is not undone by that answer', { timeout: 40_000 }, async (t) => {
  const changing = await server(t, { listDelayMs: 7_000, changeMs: 6_000 });
  const framework = await create(t, [{ id: 'changing', url: changing.url, reconnect: true }], 300);
  await waitFor('the changed tools', () => toolNames(framework).includes('mcpl--changing--pong'));
  await waitFor('the first answer', () => changing.answered.has('late'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([toolNames(framework), changing.lists()], [['mcpl--changing--pong'], 2]);
});

test('a late tools/list that fails is logged', { timeout: 40_000 }, async (t) => {
  const failing = await server(t, { listDelayMs: 7_000, listFails: true });
  await create(t, [{ id: 'failing', url: failing.url, reconnect: true }], 300);
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  await waitFor('the log line', () => lines.some((line) => /^\[mcpl\] server "failing": its late tools\/list failed, .*no list today/.test(line)));
});

test('a late server\'s channels are registered once it connects', { timeout: 30_000 }, async (t) => {
  const slow = await server(t, { initializeDelayMs: 2_000, channel: 'chat' });
  const framework = await create(t, [{ id: 'slow', url: slow.url, reconnect: true }], 300);
  assert.deepEqual(channels(framework).listChannelsRaw(), [], 'premise: create() returned before the server connected');
  await waitFor('its channel', () => channels(framework).listChannelsRaw().some((entry) => entry.descriptor.id === 'chat'));
});

test('at a start, a tune-out on a server still connecting counts and a timed one ends at its time; one on a removed server does not count', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpl-startup-tune-out-'));
  const reader: Partial<FrameworkConfig> = { subconscious: { enabled: true, reader: 'persistent', systemPrompt: 'Read.' } };
  const quick = await server(t);
  const first = await create(t, [{ id: 'slow', url: quick.url }], undefined, undefined, reader, dir);
  const params = { cadenceSeconds: 1800, backlogCap: 200, maxWakes: 5, startedAtSequence: 0 };
  channels(first).enterTuneOut('removed', 'old', { ...params, epochId: 'on-removed' }, 'agent-tool');
  channels(first).enterTuneOut('slow', 'other', { ...params, epochId: 'open-ended' }, 'agent-tool');
  channels(first).enterTuneOut('slow', 'chat', { ...params, epochId: 'timed', expiresAtMs: Date.now() + 5_000 }, 'agent-tool');
  await first.stop();
  const dead = await server(t, { initializeDelayMs: Infinity });
  const second = await create(t, [{ id: 'slow', url: dead.url }], 300, undefined, reader, dir);
  // Hooks run in the order they are added: after both hosts have stopped.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tuneOutCoordinator } = second as unknown as { tuneOutCoordinator: TuneOutCoordinator };
  assert.deepEqual(tuneOutCoordinator.activeEpochIds().filter((id) => id !== 'timed'), ['open-ended']);
  await waitFor('the end of the tune-out', () => channels(second).getTuneOutState('slow', 'chat') === null);
  assert.equal(second.listMcplServers()[0]?.connecting, true, 'premise: its server never connected');
});

test('stop() waits until a startup connect it ended has reaped its launch', { timeout: 60_000 }, async (t) => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'mcpl-startup-pid-')), 'pid');
  t.after(() => rmSync(dirname(pidFile), { recursive: true, force: true }));
  // A legacy server that never answers its handshake and outlives SIGTERM.
  const script = `process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`;
  const framework = await create(t, [{ id: 'silent', command: process.execPath, args: ['-e', script] }], 300);
  await waitFor('the launch', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await framework.stop();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

for (const [how, end] of [
  ['a stop', (framework: AgentFramework) => framework.stop()],
  ['an operator disconnect', (framework: AgentFramework) => framework.disconnectMcplServer('slow')],
] as const) {
  test(`${how} while a startup connect is still under way raises no alert that the server is down`, { timeout: 30_000 }, async (t) => {
    const slow = await server(t, { initializeDelayMs: 5_000 });
    const traces: TraceEvent[] = [];
    const framework = await create(t, [{ id: 'slow', url: slow.url, reconnect: true }], 300, traces);
    assert.equal(framework.listMcplServers().find((entry) => entry.id === 'slow')?.connecting, true);
    await end(framework);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(traces.filter((event) => event.type === 'ops:alert' || event.type === 'mcpl:server-connect-failed').map((event) => event.type), []);
    assert.equal(framework.listMcplServers().find((entry) => entry.id === 'slow')?.connecting ?? false, false);
  });
}
