/**
 * The WebSocket keepalive (McplServerConfig.keepalive), against a minimal
 * WebSocket server written on node:net, so the same file runs under Node
 * and under Bun, whose `ws` is its own: a server that answers pings, one
 * that never does, and a host stalled past the dead time.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { openTransport } from '../src/mcpl/transport.js';
import { serverConfigProblems } from '../src/mcpl/protocol-family.js';
import type { McplTransport } from '../src/mcpl/transport.js';

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Accepts one upgrade per connection; answers each ping with a pong when `answer` is on. */
function rawWsServer(answer: boolean): Promise<{ url: string; pings: () => number; close: () => void }> {
  let pings = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buffered = Buffer.alloc(0);
    let upgraded = false;
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!upgraded) {
        const end = buffered.indexOf('\r\n\r\n');
        if (end < 0) return;
        const key = /sec-websocket-key:\s*(\S+)/i.exec(buffered.subarray(0, end).toString())![1];
        const accept = createHash('sha1').update(key + ACCEPT_GUID).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        upgraded = true;
        buffered = buffered.subarray(end + 4);
      }
      // Client frames are masked; a ping's payload is at most 125 bytes.
      while (buffered.length >= 6) {
        const opcode = buffered[0] & 0x0f;
        const length = buffered[1] & 0x7f;
        if (length > 125 || buffered.length < 6 + length) return;
        const mask = buffered.subarray(2, 6);
        const payload = Buffer.from(buffered.subarray(6, 6 + length).map((b, i) => b ^ mask[i % 4]));
        buffered = buffered.subarray(6 + length);
        if (opcode === 0x9) {
          pings++;
          if (answer) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/mcpl`,
    pings: () => pings,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  })));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const closeOf = (transport: McplTransport) => {
  let info: { reason?: string } | undefined;
  transport.once('close', (i: { reason?: string }) => { info = i; });
  return () => info;
};

test('a server that answers its pings stays connected past the dead time', async () => {
  const server = await rawWsServer(true);
  const transport = await openTransport({ id: 'editor', url: server.url, keepalive: { pingMs: 50, deadMs: 200 } });
  const closed = closeOf(transport);
  try {
    await sleep(600);
    assert.equal(closed(), undefined);
    assert.ok(server.pings() >= 5, `pinged ${server.pings()} times`);
  } finally {
    await transport.close();
    server.close();
  }
});

test('a server that never answers is closed once the dead time of pings in a row has gone unanswered', async () => {
  const server = await rawWsServer(false);
  const transport = await openTransport({ id: 'editor', url: server.url, keepalive: { pingMs: 50, deadMs: 200 } });
  const closed = closeOf(transport);
  try {
    for (let i = 0; i < 40 && closed() === undefined; i++) await sleep(50);
    assert.equal(closed()?.reason, 'no answer to 4 keepalive pings in a row');
  } finally {
    await transport.close();
    server.close();
  }
});

test('a host stalled past the dead time keeps a healthy link: the answer waiting in the socket counts', async () => {
  const server = await rawWsServer(true);
  const transport = await openTransport({ id: 'editor', url: server.url, keepalive: { pingMs: 50, deadMs: 150 } });
  const closed = closeOf(transport);
  try {
    await sleep(200);
    const until = Date.now() + 500;
    while (Date.now() < until) { /* the event loop is blocked, as by a long sync call or SIGSTOP */ }
    await sleep(300);
    assert.equal(closed(), undefined);
  } finally {
    await transport.close();
    server.close();
  }
});

test('keepalive: false sends no pings', async () => {
  const server = await rawWsServer(false);
  const transport = await openTransport({ id: 'editor', url: server.url, keepalive: false });
  const closed = closeOf(transport);
  try {
    await sleep(300);
    assert.equal(server.pings(), 0);
    assert.equal(closed(), undefined);
  } finally {
    await transport.close();
    server.close();
  }
});

test('keepalive is checked with the rest of a server config', () => {
  assert.deepEqual(serverConfigProblems({ id: 's', url: 'wss://x/mcpl', keepalive: { pingMs: 5_000, deadMs: 20_000 } }), []);
  assert.deepEqual(serverConfigProblems({ id: 's', url: 'wss://x/mcpl', keepalive: false }), []);
  assert.deepEqual(serverConfigProblems({ id: 's', command: 'srv', keepalive: { pingMs: 5_000 } }),
    ['MCP server "s": "keepalive" applies only to a ws(s):// server']);
  assert.deepEqual(serverConfigProblems({ id: 's', url: 'wss://x/mcpl', keepalive: { pingMs: 0, deadMs: 1.5 } }), [
    'MCP server "s": keepalive.pingMs must be an integer from 1 to 2147483647 ms (got 0)',
    'MCP server "s": keepalive.deadMs must be an integer from 1 to 2147483647 ms (got 1.5)',
  ]);
  assert.deepEqual(serverConfigProblems({ id: 's', url: 'wss://x/mcpl', keepalive: true as never }),
    ['MCP server "s": keepalive must be false or an object with pingMs and deadMs (got true)']);
});
