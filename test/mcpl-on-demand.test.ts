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
import { ON_DEMAND_IDLE_MS } from '../src/mcpl/transport.js';

/** Writes its pid at each start, answers the tool list and calls, and does as
 *  MODE says besides. */
const SERVER = `
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.STARTS, process.pid + '\\n');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const experimental = process.env.MODE === 'mcpl' ? { mcpl: { version: '0.5' } } : undefined;
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {}, experimental }, serverInfo: { name: 's', version: '1' } } });
  if (method === 'notifications/initialized' && process.env.MODE === 'talks') send({ method: 'notifications/resources/list_changed' });
  if (method === 'tools/list') send({ id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } });
  if (method === 'tools/call' && params.name === 'die') process.exit(3);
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

async function connected(t: TestContext, mode = '', onDemand = true) {
  const dir = mkdtempSync(join(tmpdir(), 'on-demand-'));
  const script = join(dir, 'server.cjs');
  writeFileSync(script, SERVER);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connection = await McplServerConnection.connect(
    { id: 'tools', command: process.execPath, args: [script], env: { STARTS: join(dir, 'starts'), MODE: mode }, onDemand },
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
  return { connection, script, logged, starts, call, idle: () => t.mock.timers.tick(ON_DEMAND_IDLE_MS) };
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
  const { connection, script, starts, call, idle } = await connected(t);
  await connection.sendToolsList();
  idle();
  rmSync(script);
  await assert.rejects(call(), /this host had stopped it while idle and couldn't start it again, so nothing ran \(it exited before it answered initialize\)/);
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

test('close() during a start leaves no child behind', { timeout: 30_000 }, async (t) => {
  const { connection, starts, call, idle } = await connected(t);
  await connection.sendToolsList();
  idle();
  const refused = assert.rejects(call());
  await connection.close();
  await refused;
  assert.ok(starts().every((pid) => !alive(pid)));
});

test('it is refused for a network server and for a modern one', () => {
  const refusal = /"onDemand" applies only to a legacy stdio \(command\) server/;
  assert.match(serverConfigProblems({ id: 'a', url: 'ws://127.0.0.1:1', onDemand: true }).join(), refusal);
  assert.match(serverConfigProblems({ id: 'a', command: 'x', protocol: 'modern', onDemand: true }).join(), refusal);
  assert.deepEqual(serverConfigProblems({ id: 'a', command: 'x', onDemand: true }), []);
});
