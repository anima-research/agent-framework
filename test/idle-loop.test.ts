/** An idle framework waits for work instead of polling for it 100 times a second. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentFramework, ProcessQueueImpl } from '../src/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

const HOUR = 60 * 60_000;
const EVENT = { type: 'timer-fired', timerId: 't', reason: 'test' } as const;

for (const waiting of [0, 1]) {
  test(`the loop looks about 10 times a second with ${waiting} requests waiting for a busy agent`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'idle-loop-'));
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: new MockMembrane().asMembrane(),
      agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test' }],
      modules: [],
    });
    try {
      const loop = framework as unknown as {
        pendingRequests: unknown[]; hasTurn(name: string): boolean; processInferenceRequests(): Promise<void>;
      };
      let passes = 0;
      const pass = loop.processInferenceRequests.bind(framework);
      loop.processInferenceRequests = async () => { passes++; await pass(); };
      loop.hasTurn = () => true;
      framework.start();
      if (waiting) loop.pendingRequests.push({ agentName: 'agent', reason: 'test', source: 'test', timestamp: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(loop.pendingRequests.length, waiting, 'premise: what waits still waits');
      assert.ok(passes >= 2 && passes <= 15, `${passes} passes in a second`);
    } finally {
      await framework.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('a wait for a push ends at a push or a close, and at once when an event is queued', { timeout: 10_000 }, async () => {
  const queue = new ProcessQueueImpl();
  const pushed = queue.waitForPush(HOUR);
  queue.push(EVENT);
  await pushed;
  await queue.waitForPush(HOUR);
  assert.deepEqual(queue.tryPop(), EVENT, 'the event that ended the wait is still queued');
  const closed = queue.waitForPush(HOUR);
  queue.close();
  await closed;
  await queue.waitForPush(HOUR);
});
