// A raw node:net WebSocket server, so this file runs under Bun's own `ws` too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { openTransport, type TransportCloseInfo } from '../src/mcpl/transport.js';
import { serverConfigProblems } from '../src/mcpl/protocol-family.js';
import type { McplServerConfig } from '../src/mcpl/types.js';

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const pong = (socket: net.Socket, payload: Buffer) => socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));

/** Accepts one upgrade per connection, and hands `onPing` each ping. */
function rawWsServer(onPing: (socket: net.Socket, payload: Buffer) => void): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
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
        if (opcode === 0x9) onPing(socket, payload);
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/mcpl`,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  })));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `body` on an open link; it reads how the link closed, if it has. */
async function withLink(
  onPing: Parameters<typeof rawWsServer>[0],
  keepalive: McplServerConfig['keepalive'],
  body: (closed: () => TransportCloseInfo | undefined) => Promise<void>,
  fields: Partial<McplServerConfig> = {},
): Promise<void> {
  const server = await rawWsServer(onPing);
  const transport = await openTransport({ id: 'editor', url: server.url, keepalive, ...fields });
  let info: TransportCloseInfo | undefined;
  transport.once('close', (i: TransportCloseInfo) => { info = i; });
  try {
    await body(() => info);
  } finally {
    server.close(); // first: it answers no close frame, which transport.close() would wait 30 s for
    await transport.close();
  }
}

const closing = async (closed: () => TransportCloseInfo | undefined) => {
  for (let i = 0; i < 40 && closed() === undefined; i++) await sleep(50);
  return closed();
};

test('a server that answers its pings stays connected past the dead time', async () => {
  let pings = 0;
  await withLink((socket, payload) => { pings++; pong(socket, payload); }, { pingMs: 50, deadMs: 200 }, async (closed) => {
    await sleep(600);
    assert.equal(closed(), undefined);
    assert.ok(pings >= 5, `pinged ${pings} times`);
  });
});

test('a server heard only by its own pings stays connected', async () => {
  await withLink((socket) => socket.write(Buffer.from([0x89, 0])), { pingMs: 50, deadMs: 200 }, async (closed) => {
    await sleep(600);
    assert.equal(closed(), undefined);
  });
});

test('a server that never answers is closed once the dead time of pings in a row has gone unanswered', async () => {
  await withLink(() => {}, { pingMs: 50, deadMs: 200 }, async (closed) => {
    assert.equal((await closing(closed))?.reason, 'no answer to 4 keepalive pings in a row');
  });
});

test('one unanswered ping never closes a link, even with deadMs below pingMs', async () => {
  const keepalive = { pingMs: 250, deadMs: 100 };
  let pings = 0;
  await withLink((socket, payload) => {
    // This process stalls right after its first ping, past the next one's time.
    const until = Date.now() + (pings++ === 0 ? 400 : 0);
    while (Date.now() < until) { /* blocked */ }
    pong(socket, payload);
  }, keepalive, async (closed) => {
    await sleep(1_300);
    assert.equal(closed(), undefined);
    assert.ok(pings >= 3, `pinged ${pings} times`);
  });
  await withLink(() => {}, keepalive, async (closed) => {
    assert.equal((await closing(closed))?.reason, 'no answer to 2 keepalive pings in a row');
  });
});

test('a credentialRequired server keeps its own keepalive settings', async () => {
  await withLink(() => {}, { pingMs: 50, deadMs: 200 }, async (closed) => {
    assert.equal((await closing(closed))?.reason, 'no answer to 4 keepalive pings in a row');
  }, { credentialRequired: true, tokenTransport: 'header', accessProvider: async () => 'synthetic' });
});

test("a peer's close code is kept when its socket ends after the dead time", async () => {
  let ending = false;
  await withLink((socket) => {
    if (ending) return;
    ending = true;
    socket.write(Buffer.from([0x88, 2, 0x0f, 0xa1])); // close, 4001
    setTimeout(() => socket.destroy(), 500);
  }, { pingMs: 50, deadMs: 150 }, async (closed) => {
    assert.equal((await closing(closed))?.code, 4001);
  });
});

test('a host stalled past the dead time keeps a healthy link: the answer waiting in the socket counts', async () => {
  await withLink(pong, { pingMs: 50, deadMs: 150 }, async (closed) => {
    await sleep(200);
    const until = Date.now() + 500;
    while (Date.now() < until) { /* the event loop is blocked, as by a long sync call or SIGSTOP */ }
    await sleep(300);
    assert.equal(closed(), undefined);
  });
});

test('keepalive: false sends no pings', async () => {
  let pings = 0;
  await withLink(() => { pings++; }, false, async (closed) => {
    await sleep(300);
    assert.equal(pings, 0);
    assert.equal(closed(), undefined);
  });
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
