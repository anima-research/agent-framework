import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

import { AgentFramework } from '../src/framework.js';
import type { McplServerConfig } from '../src/mcpl/types.js';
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

async function create(t: TestContext, mcplServers: McplServerConfig[], mcplStartupWaitMs: number): Promise<AgentFramework> {
  const dir = mkdtempSync(join(tmpdir(), 'mcpl-startup-deadline-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'agent', model: 'test', systemPrompt: 'test' }],
    modules: [],
    maintenanceIntervalMs: 0,
    mcplServers,
    mcplStartupWaitMs,
  });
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
  await waitFor('the slow server\'s tools', () => toolNames(framework).includes('mcpl--slow--ping'));
  assert.deepEqual(toolNames(framework).sort(), ['mcpl--quick--ping', 'mcpl--slow--ping']);
  assert.ok(framework.listMcplServers().every((entry) => entry.connected), JSON.stringify(framework.listMcplServers()));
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

test('mcplStartupWaitMs Infinity waits for every startup connect, as before', { timeout: 30_000 }, async (t) => {
  const slow = await server(t, { initializeDelayMs: 1_000 });
  const began = Date.now();
  const framework = await create(t, [{ id: 'slow', url: slow.url, reconnect: true }], Infinity);
  assert.ok(slow.answered.has('initialize') && Date.now() - began >= 1_000);
  assert.deepEqual(toolNames(framework), ['mcpl--slow--ping']);
});
