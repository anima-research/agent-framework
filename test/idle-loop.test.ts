/**
 * An idle framework sleeps instead of polling, and nothing that is added
 * while it falls asleep, or sleeps, waits for its next look.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

import { AgentFramework, ApiServer } from '../src/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

interface Loop {
  start(): void;
  stop(): Promise<void>;
  pushEvent(event: unknown): void;
  pendingRequests: unknown[];
  wakeLoop: (() => void) | null;
  idleLookMs: number;
  keepStartRetryError(error: unknown): void;
  handleProcessEvent(event: unknown): Promise<void>;
  processInferenceRequests(): Promise<void>;
  sweepExpiredConversations(): void;
}

const EVENT = { type: 'timer-fired', timerId: 't', reason: 'test' };
const REQUEST = { agentName: 'agent', reason: 'test', source: 'test', timestamp: 0 };
/** Longer than any test: a loop that misses its wake-up sleeps through it. */
const NO_LOOK = 60 * 60_000;

async function withLoop(fn: (loop: Loop, framework: AgentFramework) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'idle-loop-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test' }],
    modules: [],
  });
  try {
    await fn(framework as unknown as Loop, framework);
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function until(what: string, cond: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!cond()) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Counts what reaches the loop, in place of handling it. */
function countArrivals(loop: Loop): { arrived: number } {
  const count = { arrived: 0 };
  loop.handleProcessEvent = async () => { count.arrived++; };
  loop.processInferenceRequests = async () => {
    count.arrived += loop.pendingRequests.length;
    loop.pendingRequests.length = 0;
  };
  return count;
}

test('an idle loop sleeps instead of polling', async () => {
  await withLoop(async (loop) => {
    let turns = 0;
    loop.sweepExpiredConversations = () => { turns++; };
    loop.start();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.ok(turns <= 5, `${turns} turns of the loop in an idle second`);
  });
});

test('a request that waits for its busy agent is not polled for every 10 ms', async () => {
  await withLoop(async (loop, framework) => {
    let passes = 0;
    const pass = loop.processInferenceRequests.bind(framework);
    loop.processInferenceRequests = async () => { passes++; await pass(); };
    (framework as unknown as { hasTurn(name: string): boolean }).hasTurn = () => true;
    loop.start();
    loop.pendingRequests.push({ ...REQUEST, timestamp: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(loop.pendingRequests.length, 1, 'premise: the request still waits');
    assert.ok(passes <= 15, `${passes} passes in a second`);
  });
});

test('whatever is added wakes a sleeping loop', async () => {
  await withLoop(async (loop) => {
    const count = countArrivals(loop);
    loop.idleLookMs = NO_LOOK;
    loop.start();
    const adds: Array<[string, () => void]> = [
      ['pushEvent', () => loop.pushEvent(EVENT)],
      ['push', () => loop.pendingRequests.push(REQUEST)],
      ['unshift', () => loop.pendingRequests.unshift(REQUEST)],
      ['splice', () => loop.pendingRequests.splice(0, 0, REQUEST)],
      ['assignment', () => { loop.pendingRequests = [REQUEST]; }],
    ];
    for (const [name, add] of adds) {
      await until('the loop to sleep', () => loop.wakeLoop !== null);
      const before = count.arrived;
      add();
      await until(`what ${name} added`, () => count.arrived === before + 1);
    }
  });
});

test('nothing added as the loop falls asleep is missed', async () => {
  await withLoop(async (loop) => {
    const count = countArrivals(loop);
    loop.idleLookMs = NO_LOOK;
    // Each is added a number of microtasks after the loop found its queue
    // empty, so the additions land on every step from there to the sleep.
    let depth = 0;
    let add: (() => void) | null = null;
    loop.sweepExpiredConversations = () => {
      const adding = add;
      if (!adding) return;
      add = null;
      let step = Promise.resolve();
      for (let i = 0; i < depth; i++) step = step.then(() => {});
      void step.then(adding);
    };
    loop.start();
    for (const kind of [() => loop.pushEvent(EVENT), () => { loop.pendingRequests.push(REQUEST); }]) {
      for (depth = 0; depth < 25; depth++) {
        await until('the loop to sleep', () => loop.wakeLoop !== null);
        const before = count.arrived;
        add = kind;
        loop.wakeLoop!();
        await until(`what was added ${depth} microtasks into the pass`, () => count.arrived === before + 1);
      }
    }
  });
});

test('stop() and a failed start retry do not wait for the next look', async (t) => {
  await withLoop(async (loop) => {
    loop.idleLookMs = NO_LOOK;
    loop.start();
    await until('the loop to sleep', () => loop.wakeLoop !== null);
    const errors = t.mock.method(console, 'error', () => {});
    loop.keepStartRetryError(new Error('retry failed'));
    await until('the loop to report the retry', () => errors.mock.calls.some((call) => call.arguments[0] === 'Error in event loop:'));
    errors.mock.restore();
    await until('the loop to sleep', () => loop.wakeLoop !== null);
    // withLoop's stop() waits for the loop: it would hang on a missed wake.
  });
});

test('the API server polls the store only while a client subscribes', async () => {
  await withLoop(async (_loop, framework) => {
    const server = new ApiServer(framework, { port: 0, host: '127.0.0.1' });
    await server.start();
    const internals = server as unknown as {
      httpServer: { address(): { port: number } };
      config: { path: string };
      subscriptionPollInterval: unknown;
    };
    const ws = new WebSocket(`ws://127.0.0.1:${internals.httpServer.address().port}${internals.config.path}`);
    try {
      assert.equal(internals.subscriptionPollInterval, null, 'no client, no poll');
      const seen: string[] = [];
      ws.on('message', (data) => { seen.push(data.toString()); });
      await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      ws.send(JSON.stringify({
        type: 'request', id: '1', command: 'store.subscribe', params: { filter: { includeRecords: true } },
      }));
      await until('a store event', () => seen.some((message) => message.includes('"store:')));
      ws.close();
      await until('the poll to end', () => internals.subscriptionPollInterval === null);
    } finally {
      ws.terminate();
      await server.stop();
    }
  });
});
