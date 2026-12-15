/**
 * McplServerConfig.onDemand: a stdio server that is stopped while nothing uses
 * it and started again at the next call, under a connection that stays open.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { serverConfigProblems } from '../src/mcpl/protocol-family.js';
import { McplServerConnection } from '../src/mcpl/server-connection.js';
import { ON_DEMAND_IDLE_MS, openTransport } from '../src/mcpl/transport.js';

/** Writes its pid at each start, answers the tool list and calls, and does as
 *  MODE says besides. */
const SERVER = `
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { STARTS, MODE } = process.env;
appendFileSync(STARTS, process.pid + '\\n');
// MODE=slow: a second start answers initialize only once STARTS.go exists.
const slow = MODE === 'slow' && readFileSync(STARTS, 'utf8').trim().includes('\\n');
const whenReady = (then) => { if (!slow || existsSync(STARTS + '.go')) then(); else setTimeout(whenReady, 10, then); };
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const experimental = MODE === 'mcpl' ? { mcpl: { version: '0.5' } } : undefined;
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') whenReady(() => send({ id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {}, experimental }, serverInfo: { name: 's', version: '1' } } }));
  if (method === 'notifications/initialized' && MODE === 'talks') send({ method: 'notifications/resources/list_changed' });
  if (method === 'tools/list') send({ id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } });
  if (method === 'tools/call') appendFileSync(STARTS + '.calls', params.name + '\\n');
  if (method === 'tools/call' && params.name === 'die') process.exit(3);
  if (method === 'tools/call' && params.name === 'late') {
    // Its last line reaches the host after its exit.
    require('node:child_process').spawn('sh', ['-c', 'sleep 0.3; echo "$0"', '{"late":true}'], { stdio: ['ignore', 'inherit', 'ignore'] });
    process.exit(0);
  }
  if (method === 'tools/call' && params.name === 'echo') send({ id, result: { content: [{ type: 'text', text: String(process.pid) }] } });
});
`;

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (what: string, met: () => boolean): Promise<void> => {
  for (const end = performance.now() + 10_000; !met();) {
    assert.ok(performance.now() < end, `timed out waiting until ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** This process's running children. */
const children = (): number => process.getActiveResourcesInfo().filter((kind) => kind === 'ProcessWrap').length;

async function connected(t: TestContext, mode = '', onDemand = true, requestTimeoutMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'on-demand-'));
  const script = join(dir, 'server.cjs');
  writeFileSync(script, SERVER);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connection = await McplServerConnection.connect(
    { id: 'tools', command: process.execPath, args: [script], env: { STARTS: join(dir, 'starts'), MODE: mode }, onDemand, requestTimeoutMs },
    { version: '0.5' },
  );
  t.after(async () => {
    t.mock.timers.reset();
    await connection.close();
    rmSync(dir, { recursive: true, force: true });
  });
  connection.ready();
  const starts = (): number[] => readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').map(Number);
  const call = async (name = 'echo'): Promise<number> =>
    Number(((await connection.sendToolsCall(name, {})).content as unknown as Array<{ text: string }>)[0]!.text);
  return { connection, dir, script, logged, starts, call, tick: (ms: number) => t.mock.timers.tick(ms), idle: () => t.mock.timers.tick(ON_DEMAND_IDLE_MS) };
}

test('it is stopped once idle, its tool list still answers, and a call starts it again', { timeout: 30_000 }, async (t) => {
  const { connection, starts, call, idle } = await connected(t);
  const tools = await connection.sendToolsList();
  const [first] = starts();
  idle();
  await until('the idle child is gone', () => !alive(first!));
  assert.equal(connection.isConnected, true);
  assert.deepEqual(await connection.sendToolsList(), tools);
  assert.equal(starts().length, 1, 'listing the tools started nothing');

  let relist = 0;
  connection.on('tools-list-changed', () => { relist++; });
  const pids = await Promise.all([call(), call()]);
  assert.equal(starts().length, 2, 'two calls at once started one child');
  assert.deepEqual(pids, [starts()[1], starts()[1]]);
  await until('the host is told to read its tools again', () => relist === 1);

  idle();
  await until('the second child is gone too', () => !alive(pids[0]!));
  assert.notEqual(await call(), pids[0]);
  await connection.close();
  assert.ok(starts().every((pid) => !alive(pid)), 'close() leaves no child behind');
});

test('without onDemand, or with MCPL or messages of its own, it is kept running', { timeout: 30_000 }, async (t) => {
  for (const [mode, onDemand] of [['', false], ['mcpl', true], ['talks', true]] as const) {
    await t.test(mode || 'no onDemand', async (t) => {
      const { connection, starts, call, logged, idle } = await connected(t, mode, onDemand);
      await connection.sendToolsList();
      idle();
      assert.equal(await call(), starts()[0]);
      assert.equal(starts().length, 1);
      assert.equal(logged.some((line) => line.includes('onDemand has no effect')), onDemand);
    });
  }
});

test('a call whose start fails says nothing ran, and the next call tries again', { timeout: 30_000 }, async (t) => {
  const { connection, script, logged, starts, call, idle } = await connected(t);
  await connection.sendToolsList();
  idle();
  rmSync(script);
  await assert.rejects(call(), { outcome: 'not-sent', message: /it hasn't started again, so nothing ran/ });
  assert.ok(logged.some((line) => line.includes('not sent: "it exited before it answered initialize"')), logged.join('\n'));
  assert.equal(connection.isConnected, true);
  writeFileSync(script, SERVER);
  assert.equal(await call(), starts()[1]);
});

test('an exit with nothing to answer is made good by the next call; one during a call is a lost server', { timeout: 30_000 }, async (t) => {
  const { connection, starts, call, logged } = await connected(t);
  process.kill(starts()[0]!, 'SIGKILL');
  await until('the exit is logged', () => logged.some((line) => line.includes('exited with nothing to answer')));
  assert.equal(await call(), starts()[1]);
  await assert.rejects(call('die'), /closed before it answered, so whether the request took effect is unknown/);
  assert.equal(connection.isConnected, false);
});

test('reading the tool list is not use: it does not put the stop off', { timeout: 30_000 }, async (t) => {
  const { connection, starts, tick } = await connected(t);
  await connection.sendToolsList();
  tick(ON_DEMAND_IDLE_MS - 1);
  await connection.sendToolsList();
  tick(1);
  await until('the child is gone', () => !alive(starts()[0]!));
});

test('a call that times out while the server starts is never sent, and says so', { timeout: 30_000 }, async (t) => {
  const { dir, connection, starts, call, tick, idle } = await connected(t, 'slow', true, 10_000);
  await connection.sendToolsList();
  idle();
  const timedOut = assert.rejects(call(), { outcome: 'not-sent' });
  await until('the second child runs', () => starts().length === 2);
  tick(10_000);
  await timedOut;
  const again = call();
  writeFileSync(join(dir, 'starts.go'), '');
  assert.equal(await again, starts()[1]);
  assert.equal(readFileSync(join(dir, 'starts.calls'), 'utf8'), 'echo\n', 'only the second call ran');
});

test('a server that does not answer initialize within 30 seconds of a start is ended', { timeout: 30_000 }, async (t) => {
  const { connection, starts, call, tick, idle } = await connected(t, 'slow');
  await connection.sendToolsList();
  idle();
  const refused = assert.rejects(call(), { outcome: 'not-sent' });
  await until('the second child runs', () => starts().length === 2);
  tick(30_000);
  await refused;
  assert.ok(!alive(starts()[1]!));
});

test('close() leaves no child behind, whether a start has just begun or waits for initialize', { timeout: 30_000 }, async (t) => {
  for (const waits of [false, true]) {
    await t.test(waits ? 'waits for initialize' : 'just begun', async (t) => {
      const { connection, logged, starts, call, idle } = await connected(t, 'slow');
      await connection.sendToolsList();
      assert.equal(children(), 1);
      idle();
      const refused = assert.rejects(call());
      if (waits) await until('the second child runs', () => starts().length === 2);
      await connection.close();
      await refused;
      await until('no child is left', () => children() === 0);
      assert.ok(!logged.some((line) => line.includes('exited with nothing to answer')), logged.join('\n'));
    });
  }
});

test('what a kept-running server wrote before its exit still arrives', { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'on-demand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  writeFileSync(join(dir, 'server.cjs'), SERVER);
  const transport = await openTransport({ id: 'tools', command: process.execPath, args: [join(dir, 'server.cjs')], env: { STARTS: join(dir, 'starts'), MODE: 'mcpl' }, onDemand: true });
  t.after(() => transport.close());
  const seen: string[] = [];
  transport.on('line', (line: string) => seen.push(line));
  transport.on('close', () => seen.push('closed'));
  transport.writeLine(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }));
  await until('it has answered', () => seen.length === 1);
  transport.writeLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'late' } }));
  await until('its last line arrives', () => seen.length === 3);
  assert.deepEqual(seen.slice(1), ['closed', '{"late":true}']);
});

test("closing a server that is idle isn't logged as an exit of its own", { timeout: 30_000 }, async (t) => {
  const { connection, logged } = await connected(t);
  await connection.sendToolsList();
  await connection.close();
  assert.ok(!logged.some((line) => line.includes('exited with nothing to answer')), logged.join('\n'));
});

test('it is refused for a network server and for a modern one', () => {
  const refusal = /"onDemand" applies only to a legacy stdio \(command\) server/;
  assert.match(serverConfigProblems({ id: 'a', url: 'ws://127.0.0.1:1', onDemand: true }).join(), refusal);
  assert.match(serverConfigProblems({ id: 'a', command: 'x', protocol: 'modern', onDemand: true }).join(), refusal);
  assert.deepEqual(serverConfigProblems({ id: 'a', command: 'x', onDemand: true }), []);
});
