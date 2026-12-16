/**
 * What logs/failures.log gets from a trouble that lasts: its start, a change
 * of its reason and its end, not a record for every attempt.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MembraneError, type NormalizedRequest } from '@animalabs/membrane';
import type { ContextStrategy, ReadinessState, StrategyContext } from '@animalabs/context-manager';
import { AgentFramework } from '../src/framework.js';
import { MockMembrane } from './helpers/mock-membrane.js';

type Logged = { agent: string; kind: string; reason: string };
const MINUTE = 60_000;

/** A clock the test moves on, over the real one. */
function movableClock(t: TestContext): (ms: number) => void {
  const real = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => real() + offset);
  return (ms) => { offset += ms; };
}

/** Memory work that calls the provider, stays quiet as a paused lane does, or fails. */
class MemoryWork implements ContextStrategy {
  readonly name = 'memory-work-test';
  next: 'call' | 'quiet' | 'fail' = 'quiet';
  checkReadiness(): ReadinessState { return { ready: false, description: 'a compression queued' }; }
  async tick(ctx: StrategyContext): Promise<void> {
    if (this.next === 'fail') throw new Error('invalid model selection');
    if (this.next === 'quiet') return;
    await ctx.membrane!.complete({
      messages: [{ participant: 'user', content: [{ type: 'text', text: 'compress' }] }],
      config: { model: 'test-model', maxTokens: 10 },
    } as unknown as NormalizedRequest);
  }
  select(): [] { return []; }
}

async function heldAgent(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'failures-log-repeats-'));
  const work = new MemoryWork();
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane: membrane.asMembrane(),
    agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test', strategy: work }],
    modules: [], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const logged: Logged[] = [];
  const internals = framework as unknown as {
    logFailure(record: Logged): void;
    recordProviderWait(agentName: string, model: string, error: Error): unknown;
  };
  internals.logFailure = (record) => { logged.push(record); };
  t.mock.method(console, 'error', () => {});
  framework.start();
  t.after(async () => { await framework.stop(); rmSync(dir, { recursive: true, force: true }); });
  let left = 64 * 60;
  /** The provider asks for another minute, in words that count down. */
  const quota = () => new MembraneError({
    type: 'rate_limit', retryable: true, httpStatus: 429, retryAfterMs: MINUTE,
    message: `plan quota exhausted. Resets in ${left--} min`, rawError: undefined,
  });
  return {
    logged,
    kinds: () => logged.map((record) => record.kind),
    pass: async (next: MemoryWork['next']) => { work.next = next; await framework.maintenanceTick(); },
    /** Another of the agent's calls meets the quota, and its wait is recorded. */
    wait: () => internals.recordProviderWait('agent', 'test-model', quota()),
    /** The memory work's own next call meets it. */
    nextCallMeetsQuota: () => {
      membrane.complete = async () => { delete (membrane as { complete?: unknown }).complete; throw quota(); };
    },
  };
}

test('memory work held by a provider wait is recorded as held once, however often the wait is renewed, and as over once a call gets through', async (t) => {
  const forward = movableClock(t);
  const h = await heldAgent(t);
  for (let renewed = 0; renewed < 30; renewed++) {
    h.wait();
    await h.pass('call');
    await h.pass('quiet');
    await h.pass('call');
    forward(MINUTE + 1);
  }
  assert.deepEqual(h.kinds(), ['context-maintenance-held']);
  assert.match(h.logged[0]!.reason, /Provider wait: test-model is held for agent .*Resets in 3840 min/);

  await h.pass('call');
  assert.deepEqual(h.kinds(), ['context-maintenance-held', 'context-maintenance-held-clear']);
  assert.match(h.logged[1]!.reason, /after 30 min/);
});

test('a real failure of held memory work is recorded, and the end of its wait still is after it', async (t) => {
  const forward = movableClock(t);
  const h = await heldAgent(t);
  h.wait();
  await h.pass('call');
  await h.pass('fail');
  forward(MINUTE + 1);
  await h.pass('call');
  assert.deepEqual(h.kinds(), ['context-maintenance-held', 'context-maintenance-failed', 'context-maintenance-held-clear']);
  assert.equal(h.logged[1]!.reason, 'invalid model selection');
});

test("a held memory call that then meets the provider's 429 itself is recorded as a failure, and the wait it renews isn't recorded again", async (t) => {
  const forward = movableClock(t);
  const h = await heldAgent(t);
  h.wait();
  await h.pass('call');
  forward(MINUTE + 1);
  h.nextCallMeetsQuota();
  await h.pass('call');
  await h.pass('call');
  assert.deepEqual(h.kinds(), ['context-maintenance-held', 'context-maintenance-failed']);
  assert.match(h.logged[1]!.reason, /^plan quota exhausted/);
  forward(MINUTE + 1);
  await h.pass('call');
  assert.deepEqual(h.kinds().slice(2), ['context-maintenance-held-clear']);
});

test('short waits that come and go are recorded once per cooldown, and one that then lasts is recorded', async (t) => {
  const forward = movableClock(t);
  const h = await heldAgent(t);
  const startAndEnd = ['context-maintenance-held', 'context-maintenance-held-clear'];
  for (let i = 0; i < 5; i++) {
    h.wait();
    await h.pass('call');
    forward(MINUTE + 1);
    await h.pass('call');
  }
  assert.deepEqual(h.kinds(), startAndEnd);
  for (let i = 0; i < 15; i++) {
    h.wait();
    await h.pass('call');
    forward(MINUTE + 1);
  }
  assert.deepEqual(h.kinds(), [...startAndEnd, 'context-maintenance-held']);
});

for (const engine of ['MCPL', 'modern MCP'] as const) {
  test(`a ${engine} server that stays down is recorded at first, when its error changes, once per cooldown and when it is back`, async (t) => {
    const forward = movableClock(t);
    t.mock.method(console, 'error', () => {});
    // A prototype instance with only what the wiring and the alert touch, as in mcpl-stderr-tail.test.ts.
    const framework = Object.create(AgentFramework.prototype) as any;
    const logged: Logged[] = [];
    Object.assign(framework, {
      opsAlertLastSent: new Map(), opsAlertCooldownMs: 15 * MINUTE, traceListeners: [], mcplServerConfigs: new Map(),
      logFailure: (record: Logged) => { logged.push(record); },
      readyMcplPlanes() {}, handleToolsListChanged() {}, reattachToolsets() {}, deliverDiscordAwarenessInBackground() {},
    });
    let alerts = 0;
    framework.onTrace((event: { type: string }) => { if (event.type === 'ops:alert') alerts++; });
    const connection = Object.assign(new EventEmitter(), { id: 'relay', willReconnect: true, isConnected: true, transportEpoch: 1 });
    framework[engine === 'MCPL' ? 'wireMcplEvents' : 'wireModernEvents'](connection, { id: 'relay', url: 'wss://relay.invalid' });

    let attempt = 0;
    const fails = (error: string, times: number) => {
      for (let i = 0; i < times; i++) { connection.emit('reconnect-failed', { error, attempt: ++attempt }); forward(MINUTE / 2); }
    };
    fails('server response: 401', 4);
    assert.equal(logged.length, 0, 'an outage is alerted from its fifth attempt, as before');
    fails('server response: 401', 29);
    assert.equal(logged.length, 1, 'one record for the attempts within the cooldown');
    fails('server response: 401', 2);
    assert.equal(logged.length, 2, 'the outage is recorded again once the cooldown has passed');
    fails('ENOTFOUND', 3);
    assert.equal(logged.length, 3, 'a changed error is recorded at once');
    assert.match(logged[2]!.reason, /ENOTFOUND/);
    assert.equal(alerts, 34, 'every attempt from the fifth is still an ops:alert trace');

    connection.emit('reconnect', { attempts: ++attempt });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([logged.length, logged[3]?.kind], [4, 'mcpl-down-clear'], 'its return is recorded');
    attempt = 0;
    fails('ENOTFOUND', 6);
    assert.equal(logged.length, 5, 'the next outage is recorded anew, though its error is the last one');
    connection.emit('reconnect-failed', { error: 'ENOTFOUND', attempt: ++attempt, permanent: true });
    assert.equal(logged.length, 6, 'a failure no attempt will follow is always recorded');
  });
}
