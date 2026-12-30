/**
 * A connected server whose transport closes while no request is pending, and
 * which this host didn't ask to close, is logged (#1042): one console.error
 * line, at the close, naming the server, the close's code, signal and reason,
 * and whether this host reconnects or the server is removed. A close this
 * host asks for, with no request pending, writes no line.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';

import type { McplConnectionCloseInfo, McplServerConnection } from '../src/mcpl/server-connection.js';
import { McplServerRegistry } from '../src/mcpl/server-registry.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/tool-listing-mcpl-server.mjs');

/** Long enough that no reconnect starts while a test runs. */
const NO_RECONNECT_YET_MS = 60_000;

/** console.error's lines while a test runs. */
function captureConsoleError(t: TestContext): string[] {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  return logged;
}

/** Settles with the promise's value, or with `fallback` after `ms` (5 s), so a
 *  test that waits for something that never comes still reaches its cleanup. */
async function within<T, F>(promise: Promise<T>, fallback: F, ms = 5000): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<F>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A real stdio MCPL server, connected through the registry, closed when the test ends. */
async function connect(t: TestContext, id: string, reconnect: boolean): Promise<{ registry: McplServerRegistry; connection: McplServerConnection }> {
  const registry = new McplServerRegistry();
  const connection = await registry.addServer(
    {
      id,
      command: process.execPath,
      args: [FIXTURE],
      ...(reconnect ? { reconnect: true, reconnectIntervalMs: NO_RECONNECT_YET_MS, reconnectMaxIntervalMs: NO_RECONNECT_YET_MS } : {}),
    },
    { version: '0.5' },
  );
  t.after(() => connection.close());
  assert.equal(connection.isConnected, true);
  return { registry, connection };
}

/** The next 'close', with the console.error lines written by the time it came. */
function nextClose(connection: McplServerConnection, logged: string[]): Promise<{ info: McplConnectionCloseInfo; linesAtClose: string[] }> {
  return new Promise((resolve) => {
    connection.once('close', (_code: unknown, _signal: unknown, info: McplConnectionCloseInfo) => {
      resolve({ info, linesAtClose: [...logged] });
    });
  });
}

const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 50); });

for (const reconnect of [false, true]) {
  test(`a connected server whose child is killed while no request is pending is logged once, at its close, saying ${reconnect ? 'this host reconnects' : 'the server is removed'}`, { timeout: 15_000 }, async (t) => {
    const id = reconnect ? 'lost-idle-reconnecting' : 'lost-idle';
    const { registry, connection } = await connect(t, id, reconnect);
    const logged = captureConsoleError(t);
    const closed = nextClose(connection, logged);
    const child = (connection as unknown as { transport: { child: ChildProcess } }).transport.child;
    process.kill(child.pid!, 'SIGKILL');

    const seen = await within(closed, null);
    assert.ok(seen, 'the close came within 5 s');
    assert.deepEqual(
      { byHost: seen.info.byHost, code: seen.info.code, signal: seen.info.signal, reason: seen.info.reason },
      { byHost: false, code: null, signal: 'SIGKILL', reason: 'child process exited' },
    );
    const next = reconnect ? 'this host is reconnecting to it' : "this host won't reconnect to it, and the server is removed";
    const line = `MCPL server "${id}" disconnected (code=n/a, signal=SIGKILL, reason=child process exited) with no request pending; ${next}`;
    assert.deepEqual(seen.linesAtClose, [line], 'one line, written by the time the close came');
    await settle();
    assert.deepEqual(logged, [line], 'and nothing more after it');

    assert.equal(connection.willReconnect, reconnect);
    assert.equal(registry.getServer(id), reconnect ? connection : null, reconnect ? 'the registry keeps it to reconnect' : 'the registry removed it');
  });
}

test('an explicit close() of a connected server with no request pending writes no line', { timeout: 15_000 }, async (t) => {
  const { registry, connection } = await connect(t, 'closed-idle', false);
  const logged = captureConsoleError(t);
  const closed = nextClose(connection, logged);
  await connection.close();

  const seen = await within(closed, null);
  assert.ok(seen, 'the close came within 5 s');
  assert.equal(seen.info.byHost, true);
  await settle();
  assert.deepEqual(logged, []);
  assert.equal(registry.getServer('closed-idle'), null);
});

test('a recycle this host asks for (reconnectAfterFailure) with no request pending writes no line, and the connection reconnects', { timeout: 15_000 }, async (t) => {
  const { registry, connection } = await connect(t, 'recycled-idle', true);
  const logged = captureConsoleError(t);
  const closed = nextClose(connection, logged);
  await connection.reconnectAfterFailure();

  const seen = await within(closed, null);
  assert.ok(seen, 'the close came within 5 s');
  assert.equal(seen.info.byHost, true);
  await settle();
  assert.deepEqual(logged, []);
  assert.equal(connection.willReconnect, true);
  assert.equal(registry.getServer('recycled-idle'), connection);
});
