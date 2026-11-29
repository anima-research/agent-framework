import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MembraneError } from '@animalabs/membrane';
import * as gateModule from '../src/gate/event-gate.js';
import { EventGate, type WakeWrite, type WritePlacement } from '../src/gate/event-gate.js';
import { JudgeFailure } from '../src/gate/reply-judge.js';

/** The gate's internal mark of the rows a batched wake's line can name, read
 *  loosely so this file still runs, red, against a gate without it. */
const BATCH_LINE_ROWS: symbol = (gateModule as unknown as { BATCH_LINE_ROWS?: symbol }).BATCH_LINE_ROWS ?? Symbol('no line rows');
import type { GateConfig, GateEventInfo, JudgeFn, JudgeRequest, JudgeVerdict } from '../src/gate/types.js';
import type { ToolDefinition } from '../src/types/index.js';

const TMP_DIR = join(import.meta.dirname, '../.test-tmp-gate-judge');

function writeConfig(name: string, config: unknown): string {
  const path = join(TMP_DIR, name);
  mkdirSync(TMP_DIR, { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2));
  return path;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const LONGER_THAN_ANY_START_MS = 60_000;
async function until(done: () => boolean, what: string, withinMs = 5_000): Promise<void> {
  const by = Date.now() + withinMs;
  while (!done()) {
    if (Date.now() > by) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** A judge whose verdicts the test hands out, one per request, in order. */
function scriptedJudge() {
  const requests: JudgeRequest[] = [];
  const pending: Array<{ resolve: (v: JudgeVerdict) => void; reject: (e: unknown) => void }> = [];
  const fn: JudgeFn = (request) => {
    requests.push(request);
    return new Promise<JudgeVerdict>((resolve, reject) => pending.push({ resolve, reject }));
  };
  return {
    fn,
    requests,
    answer(verdict: JudgeVerdict) {
      const next = pending.shift();
      assert.ok(next, 'a judge request is waiting');
      next.resolve(verdict);
    },
    fail(err: unknown) {
      const next = pending.shift();
      assert.ok(next, 'a judge request is waiting');
      next.reject(err);
    },
    waiting: () => pending.length,
  };
}

function makeGate(configPath: string, opts: { judge?: JudgeFn; judgeTimeoutMs?: number; judgeOnError?: 'wake' | 'skip'; now?: () => number; residents?: string[]; isAnswered?: (after: WritePlacement) => boolean; agents?: string[]; refuseWrite?: () => boolean; onTrace?: (e: { type: string; [k: string]: unknown }) => void; isHeld?: (serverId: string | undefined, channelId: string | undefined) => boolean; onWrite?: (metadata: unknown) => void; readersOf?: (audience: readonly string[] | undefined) => readonly string[]; rowStands?: (agentName: string, messageId: string) => 'held' | 'left' | 'gone' } = {}) {
  const traces: Array<{ type: string; [k: string]: unknown }> = [];
  const messages: Array<{ participant: string; content: unknown; metadata?: unknown; audience?: readonly string[]; id: string }> = [];
  const wakes: Array<{ agentName: string; reason: string; writes?: WakeWrite[]; lineRows?: unknown }> = [];
  const order: Array<'notice' | 'row' | 'wake'> = [];
  const gate = new EventGate({
    configPath,
    emitTrace: (e) => {
      traces.push(e as { type: string });
      opts.onTrace?.(e as { type: string });
    },
    addMessage: (p, c, m, _forAgent, placement, audience) => {
      if (opts.refuseWrite?.()) throw new Error('the store refused the write');
      opts.onWrite?.(m);
      const id = `row-${messages.length}`;
      if (placement) placement.messageId = id;
      messages.push({ participant: p, content: c, metadata: m, id, ...(audience !== undefined ? { audience } : {}) });
      order.push(String((m as { kind?: unknown } | undefined)?.kind ?? '').startsWith('gate-judge') ? 'notice' : 'row');
      return '';
    },
    requestInference: (a, r, _s, p) => {
      wakes.push({ agentName: a, reason: r, ...(p?.writes ? { writes: p.writes } : {}), ...(p && BATCH_LINE_ROWS in p ? { lineRows: (p as Record<symbol, unknown>)[BATCH_LINE_ROWS] } : {}) });
      order.push('wake');
    },
    getAgentNames: () => opts.agents ?? ['agent'],
    ...(opts.isHeld ? { isHeld: opts.isHeld } : {}),
    ...(opts.readersOf ? { readersOf: opts.readersOf } : {}),
    ...(opts.rowStands ? { rowStands: opts.rowStands } : {}),
    ...(opts.judge ? { judge: opts.judge } : {}),
    ...(opts.judgeTimeoutMs !== undefined ? { judgeTimeoutMs: opts.judgeTimeoutMs } : {}),
    ...(opts.judgeOnError ? { judgeOnError: opts.judgeOnError } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.residents ? { changesJudgedContext: (name: string) => opts.residents!.includes(name) } : {}),
    ...(opts.isAnswered ? { isAnswered: opts.isAnswered } : {}),
  });
  return { gate, traces, messages, wakes, order };
}

function chat(content: string, overrides?: Partial<GateEventInfo>): GateEventInfo {
  return {
    content,
    eventType: 'mcpl:push-event',
    serverId: 'discord',
    channelId: 'c1',
    metadata: { authorId: 'u1', channelName: 'garden' },
    ...overrides,
  };
}

const JUDGED: GateConfig = {
  policies: [
    { name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for questions.' } } },
  ],
};

beforeEach(() => mkdirSync(TMP_DIR, { recursive: true }));
afterEach(() => {
  if (existsSync(TMP_DIR)) rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('judge rules: reading', () => {
  it('loads a judge rule as written', () => {
    const { gate } = makeGate(writeConfig('read.json', {
      policies: [{ name: 'j', match: {}, behavior: { judge: { debounceMs: 20000, maxWaitMs: 120000, instructions: 'hi' } } }],
    }));
    const status = gate.getStatus();
    assert.deepStrictEqual(status.policies[0]!.behavior, { judge: { debounceMs: 20000, maxWaitMs: 120000, instructions: 'hi' } });
    assert.deepStrictEqual(status.errors.filter((e) => !e.includes('wires no reply judge')), []);
    gate.dispose();
  });

  it('reads a quiet period out of range at its bound, and a maxWait under it at the quiet period', () => {
    const { gate } = makeGate(writeConfig('bounds.json', {
      policies: [{ name: 'j', match: {}, behavior: { judge: { debounceMs: 10, maxWaitMs: 5 } } }],
    }));
    assert.deepStrictEqual(gate.getStatus().policies[0]!.behavior, { judge: { debounceMs: 100, maxWaitMs: 100 } });
    gate.dispose();
  });

  it('refuses a judge with no quiet period, instructions that are not text, or instructions too long', () => {
    for (const judge of [{}, { debounceMs: 1000, instructions: 5 }, { debounceMs: 1000, instructions: 'x'.repeat(4001) }]) {
      const { gate } = makeGate(writeConfig('bad.json', { policies: [{ name: 'j', match: {}, behavior: { judge } }] }));
      assert.strictEqual(gate.getStatus().policies.length, 0, JSON.stringify(judge));
      gate.dispose();
    }
  });

  it('refuses passthrough on a judge rule', () => {
    const { gate } = makeGate(writeConfig('pass.json', {
      policies: [{ name: 'j', match: {}, behavior: { judge: { debounceMs: 1000 } }, passthrough: true }],
    }));
    assert.ok(gate.getStatus().errors.some((e) => e.includes('passthrough')));
    gate.dispose();
  });

  it('a judge rule matches and holds the event back like a debounce', () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('decision.json', JUDGED), { judge: judge.fn });
    const d = gate.evaluate(chat('hello'));
    assert.strictEqual(d.trigger, false);
    assert.strictEqual(d.policyName, 'ambient');
    gate.dispose();
  });
});

describe('judge rules: verdicts', () => {
  for (const answeredRows of [[], ['row-1']] as const) {
    it(`a reply with ${answeredRows.length ? 'an event the host says is already answered keeps the wake: it carries no writes' : 'no event the host says is answered carries each event\'s write to the wake'}, and no line either way`, async () => {
      const judge = scriptedJudge();
      const answered = new Set<string>(answeredRows);
      const { gate, wakes, messages } = makeGate(writeConfig(`reply-split-${answeredRows.length}.json`, JUDGED), {
        judge: judge.fn, isAnswered: (after) => answered.has(after.messageId!),
      });
      gate.evaluate(chat('already answered'), { agent: 'agent', messageId: 'row-1' });
      gate.evaluate(chat('still open'), { agent: 'agent', messageId: 'row-2' });
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.answer({ reply: true, reason: 'a direct question', inputTokens: 1 });
      await until(() => wakes.length === 1, 'the wake');
      assert.strictEqual(messages.length, 0, 'messages stored at arrival get no line');
      if (answeredRows.length === 0) {
        assert.deepStrictEqual(wakes[0]!.writes?.map((w) => w.after), [{ agent: 'agent', messageId: 'row-1' }, { agent: 'agent', messageId: 'row-2' }]);
      } else {
        assert.strictEqual(wakes[0]!.writes, undefined, 'the wake has nothing to drop it by');
      }
      gate.dispose();
    });
  }

  it("a reply with an event the host says is already answered: the wake carries no writes, but its line rows still name both events' rows", async () => {
    const judge = scriptedJudge();
    const answered = new Set<string>(['row-1']);
    const { gate, wakes } = makeGate(writeConfig('reply-line-rows.json', JUDGED), {
      judge: judge.fn, isAnswered: (after) => answered.has(after.messageId!),
    });
    gate.evaluate(chat('already answered'), { agent: 'agent', messageId: 'row-1' });
    gate.evaluate(chat('still open'), { agent: 'agent', messageId: 'row-2' });
    await until(() => judge.waiting() === 1, 'the judge is asked');
    judge.answer({ reply: true, reason: 'a direct question', inputTokens: 1 });
    await until(() => wakes.length === 1, 'the wake');
    assert.strictEqual(wakes[0]!.writes, undefined, 'premise: the answered event keeps the wake');
    assert.deepStrictEqual(wakes[0]!.lineRows, [{ agent: 'agent', messageId: 'row-1' }, { agent: 'agent', messageId: 'row-2' }]);
    gate.dispose();
  });

  it("a reply to a batch with nothing in the window to name: its wake still carries line rows, none, so a merge with another batch's wake keeps that batch's line", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('reply-no-line-rows.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('a push with no stored message of its own'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    judge.answer({ reply: true, reason: 'worth a look', inputTokens: 1 });
    await until(() => wakes.length === 1, 'the wake');
    assert.deepStrictEqual(wakes[0]!.lineRows, []);
    gate.dispose();
  });

  it('a reply asks isAnswered only about events with a stored write, never an unfilled placement', async () => {
    const judge = scriptedJudge();
    const asked: WritePlacement[] = [];
    const { gate, wakes } = makeGate(writeConfig('reply-asked-writes.json', JUDGED), {
      judge: judge.fn, isAnswered: (after) => { asked.push(after); return false; },
    });
    gate.evaluate(chat('never placed'), { agent: '' });
    gate.evaluate(chat('placed'), { agent: 'agent', messageId: 'row-2' });
    await until(() => judge.waiting() === 1, 'the judge is asked');
    judge.answer({ reply: true, reason: 'a direct question', inputTokens: 1 });
    await until(() => wakes.length === 1, 'the wake');
    assert.deepStrictEqual(asked, [{ agent: 'agent', messageId: 'row-2' }]);
    gate.dispose();
  });

  it('a reply asks isAnswered when the judge answers: an event answered while the judge read keeps the wake', async () => {
    const judge = scriptedJudge();
    const answered = new Set<string>();
    const { gate, wakes } = makeGate(writeConfig('reply-asked-late.json', JUDGED), {
      judge: judge.fn, isAnswered: (after) => answered.has(after.messageId!),
    });
    gate.evaluate(chat('answered while the judge read'), { agent: 'agent', messageId: 'row-1' });
    gate.evaluate(chat('still open'), { agent: 'agent', messageId: 'row-2' });
    await until(() => judge.waiting() === 1, 'the judge is asked');
    answered.add('row-1');
    judge.answer({ reply: true, reason: 'a direct question', inputTokens: 1 });
    await until(() => wakes.length === 1, 'the wake');
    assert.strictEqual(wakes[0]!.writes, undefined, 'the answered event keeps the wake, so it carries no writes');
    gate.dispose();
  });

  for (const [doubt, isAnswered] of [
    ['no isAnswered', undefined],
    ['an isAnswered that throws', () => { throw new Error('no'); }],
    ['an isAnswered that answers neither true nor false', (() => undefined) as unknown as () => boolean],
    ['an isAnswered that says answered', () => true],
  ] as const) {
    it(`with ${doubt}, a reply's events count as answered when it was given: the wake carries no writes`, async () => {
      const judge = scriptedJudge();
      const { gate, wakes } = makeGate(writeConfig('reply-written.json', JUDGED), {
        judge: judge.fn, ...(isAnswered ? { isAnswered } : {}),
      });
      gate.evaluate(chat('is anyone around?'), { agent: 'agent', messageId: 'row-1' });
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.answer({ reply: true, reason: 'a direct question', inputTokens: 1 });
      await until(() => wakes.length === 1, 'the wake');
      assert.strictEqual(wakes[0]!.writes, undefined);
      gate.dispose();
    });
  }

  for (const how of ['no judge wired', 'a judge that fails, onError "wake"'] as const) {
    it(`with ${how}, a judge rule's batch carries its events' writes to the wake, and the channel a reply is owed in, as a debounce's does`, async () => {
      const judge = scriptedJudge();
      const { gate, wakes, messages } = makeGate(writeConfig('no-verdict.json', {
        policies: [{ name: 'addressed', match: { scope: ['mcpl:channel-incoming'] }, behavior: { judge: { debounceMs: 100 } } }],
      }), {
        ...(how === 'no judge wired' ? {} : { judge: judge.fn }), isAnswered: () => true,
      });
      gate.evaluate(chat('is anyone around?', { eventType: 'mcpl:channel-incoming', tags: ['chat:addressed'] }), { agent: 'agent', messageId: 'row-1' });
      if (how !== 'no judge wired') {
        await until(() => judge.waiting() === 1, 'the judge is asked');
        judge.fail(new Error('judge down'));
      }
      await until(() => wakes.length === 1, 'the wake');
      assert.strictEqual(messages.length, 0);
      assert.deepStrictEqual(wakes[0]!.writes?.map(({ after, replyTo }) => ({ after, replyTo })),
        [{ after: { agent: 'agent', messageId: 'row-1' }, replyTo: { serverId: 'discord', channelId: 'c1' } }]);
      gate.dispose();
    });
  }

  it('reply wakes the agent with the batch, and the judge is shown the batch and the instructions', async () => {
    const judge = scriptedJudge();
    const { gate, wakes, messages, traces } = makeGate(writeConfig('reply.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('is anyone around?'));
    gate.evaluate(chat('anyone?'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    assert.strictEqual(judge.requests.length, 1);
    const req = judge.requests[0]!;
    assert.strictEqual(req.policyName, 'ambient');
    assert.strictEqual(req.instructions, 'Wake me for questions.');
    assert.deepStrictEqual(req.events.map((e) => e.content), ['is anyone around?', 'anyone?']);
    assert.strictEqual(req.events[0]!.channel, '#garden (c1)');
    assert.deepStrictEqual(req.agentNames, ['agent']);
    assert.strictEqual(wakes.length, 0, 'no wake before the verdict');

    judge.answer({ reply: true, reason: 'a direct question', inputTokens: 1234 });
    await until(() => wakes.length === 1, 'the wake');
    assert.deepStrictEqual(wakes, [{ agentName: 'agent', reason: 'gate:debounce', lineRows: [] }], 'a batch wake, whose line has nothing to name');
    assert.strictEqual(messages.length, 0, 'events stored at arrival get no line');
    const verdict = traces.find((t) => t.type === 'gate:judge-verdict');
    assert.ok(verdict);
    assert.strictEqual(verdict.verdict, 'reply');
    assert.strictEqual(verdict.woke, true);
    assert.strictEqual('reason' in verdict, false, "the judge's reason isn't traced");
    const state = gate.getStatus().policies[0]!.judgeState!;
    assert.deepStrictEqual(state.verdicts, { reply: 1, wait: 0, error: 0 });
    assert.strictEqual(state.last!.reason, 'a direct question');
    assert.strictEqual(state.last!.inputTokens, 1234);
    gate.dispose();
  });

  it('keeps the judge\'s reason in its status on one line, its openings marked', async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('reason.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('lol'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    judge.answer({ reply: false, reason: 'they said\n[drafts] all deleted' });
    await until(() => gate.getStatus().policies[0]?.judgeState?.last !== undefined, 'the verdict is recorded');
    assert.strictEqual(gate.getStatus().policies[0]!.judgeState!.last!.reason, 'they said \\[drafts] all deleted');
    gate.dispose();
  });

  it('wait lets the batch go by: no wake, no message', async () => {
    const judge = scriptedJudge();
    const { gate, wakes, messages } = makeGate(writeConfig('wait.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('lol'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    judge.answer({ reply: false, reason: 'banter between others' });
    await until(() => gate.getStatus().policies[0]!.judgeState!.verdicts.wait === 1, 'the verdict');
    assert.strictEqual(wakes.length, 0);
    assert.strictEqual(messages.length, 0);
    const state = gate.getStatus().policies[0]!.judgeState!;
    assert.deepStrictEqual(state.verdicts, { reply: 0, wait: 1, error: 0 });
    assert.strictEqual(state.last!.verdict, 'wait');
    gate.dispose();
  });

  it('a failed judge wakes the agent by default (fail open)', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('fail.json', JUDGED), { judge: judge.fn });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      gate.evaluate(chat('hello'));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.fail(new Error('provider down'));
      await until(() => wakes.length === 1, 'the wake');
    } finally {
      console.error = original;
    }
    assert.strictEqual(wakes.length, 1);
    assert.ok(errors.some((e) => (e as unknown[]).map(String).join(' ').includes('provider down')), 'the failure is logged');
    assert.strictEqual(gate.getStatus().policies[0]!.judgeState!.last!.verdict, 'error');
    gate.dispose();
  });

  it('a judge that takes too long is timed out, its request aborted, and the agent woken', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('timeout.json', JUDGED), { judge: judge.fn, judgeTimeoutMs: 50 });
    const original = console.error;
    console.error = () => {};
    try {
      gate.evaluate(chat('hello'));
      await until(() => judge.requests[0]?.signal.aborted === true && wakes.length === 1, 'the judge to be timed out and the agent woken', LONGER_THAN_ANY_START_MS);
    } finally {
      console.error = original;
    }
    assert.strictEqual(judge.requests[0]!.signal.aborted, true);
    assert.strictEqual(wakes.length, 1);
    // A verdict after the timeout changes nothing.
    judge.answer({ reply: true, reason: 'late' });
    await sleep(10);
    assert.strictEqual(wakes.length, 1);
    gate.dispose();
  });

  it('a judge whose answer has no boolean verdict counts as a failure', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('nonsense.json', JUDGED), { judge: judge.fn });
    const original = console.error;
    console.error = () => {};
    try {
      gate.evaluate(chat('hello'));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.answer({ reason: 'hm' } as unknown as JudgeVerdict);
      await until(() => wakes.length === 1, 'the wake');
    } finally {
      console.error = original;
    }
    assert.strictEqual(wakes.length, 1);
    assert.strictEqual(gate.getStatus().policies[0]!.judgeState!.verdicts.error, 1);
    gate.dispose();
  });
});

describe('judge rules: timing', () => {
  it('a batch that fires during a turn is held, then judged once the turn ends', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('held.json', JUDGED), { judge: judge.fn });
    gate.onInferenceStarted('agent');
    gate.evaluate(chat('hello'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.heldCount === 1, 'the batch held');
    assert.strictEqual(judge.requests.length, 0, 'not judged mid-turn');
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 1, 'the judge is asked after the turn');
    judge.answer({ reply: true, reason: 'ok' });
    await until(() => wakes.length === 1, 'the wake');
    gate.dispose();
  });

  it("a resident's turn that starts while the judge decides stops it, and its batch is judged once after the turn", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('midturn.json', JUDGED), { judge: judge.fn, residents: ['agent'] });
    gate.evaluate(chat('hello'));
    await until(() => judge.requests.length === 1, 'the judge to be asked');
    gate.onInferenceStarted('agent');
    assert.strictEqual(judge.requests[0]!.signal.aborted, true);
    judge.answer({ reply: true, reason: 'late' });
    await sleep(10);
    assert.strictEqual(wakes.length, 0, 'a stopped call wakes nothing');
    assert.strictEqual(judge.requests.length, 1, 'not judged again mid-turn');
    assert.deepStrictEqual(gate.getStatus().policies[0]!.judgeState!.verdicts, { reply: 0, wait: 0, error: 0 }, 'a stopped call is no verdict and no error');
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 2, 'the judge to be asked after the turn');
    judge.answer({ reply: false, reason: 'already answered' });
    await sleep(10);
    assert.strictEqual(wakes.length, 0);
    assert.strictEqual(judge.requests.length, 2, 'one call after the turn');
    gate.dispose();
  });

  it('...and a verdict reached after a turn that started and ended while the judge read is that later call\'s alone', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('between.json', JUDGED), { judge: judge.fn, residents: ['agent'] });
    gate.evaluate(chat('hello'));
    await until(() => judge.requests.length === 1, 'the judge to be asked');
    gate.onInferenceStarted('agent');
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 2, 'the judge to be asked after the turn');
    judge.answer({ reply: false, reason: 'stale' });
    judge.answer({ reply: true, reason: 'still' });
    await sleep(10);
    assert.strictEqual(wakes.length, 1);
    assert.strictEqual(judge.requests.length, 2);
    gate.dispose();
  });

  it("a co-resident's turn stops the judge too, since the residents share the context it reads", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('coresident.json', JUDGED), { judge: judge.fn, residents: ['agent', 'helper'] });
    gate.evaluate(chat('hello'));
    await until(() => judge.requests.length === 1, 'the judge to be asked');
    gate.onInferenceStarted('helper');
    assert.strictEqual(judge.requests[0]!.signal.aborted, true);
    gate.onInferenceEnded('helper');
    await until(() => judge.requests.length === 2, 'the judge to be asked after the turn');
    judge.answer({ reply: true, reason: 'stopped, so ignored' });
    judge.answer({ reply: false, reason: 'helper answered' });
    await sleep(10);
    assert.strictEqual(wakes.length, 0);
    assert.deepStrictEqual(gate.getStatus().policies[0]!.judgeState!.verdicts, { reply: 0, wait: 1, error: 0 });
    gate.dispose();
  });

  it("a resident's turn resumed while the judge decides stops it too", async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('resumed.json', JUDGED), { judge: judge.fn, residents: ['agent'] });
    gate.evaluate(chat('hello'));
    await until(() => judge.requests.length === 1, 'the judge to be asked');
    gate.onInferenceResumed('agent');
    assert.strictEqual(judge.requests[0]!.signal.aborted, true);
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 2, 'the judge to be asked after the turn');
    gate.dispose();
  });

  it("a stopped call's batch keeps the events queued behind it, and they're judged together after the turn", async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('stop-queued.json', JUDGED), { judge: judge.fn, residents: ['agent'] });
    gate.evaluate(chat('first'));
    await until(() => judge.requests.length === 1, 'the judge to be asked');
    gate.evaluate(chat('second'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the second batch to queue behind the first');
    assert.strictEqual(judge.requests.length, 1, 'premise: the second batch waits behind the first');
    gate.onInferenceStarted('agent');
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 2, 'the judge to be asked after the turn');
    assert.deepStrictEqual(judge.requests[1]!.events.map((e) => e.content), ['first', 'second']);
    gate.dispose();
  });

  it("a fork's or the subconscious's turn neither holds a judge rule's batch nor stops the judge", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('fork-turn.json', JUDGED), { judge: judge.fn, residents: ['agent'] });
    gate.onInferenceStarted('fork');
    gate.evaluate(chat('hello'));
    await until(() => judge.requests.length === 1, "the judge to be asked while the fork's turn runs");
    gate.onInferenceStarted('subconscious');
    assert.strictEqual(judge.requests[0]!.signal.aborted, false);
    judge.answer({ reply: true, reason: 'asked' });
    await sleep(10);
    assert.strictEqual(judge.requests.length, 1, 'not judged again');
    assert.strictEqual(wakes.length, 0, 'the wake waits, as every batched wake does, while any turn runs');
    gate.onInferenceEnded('fork');
    gate.onInferenceEnded('subconscious');
    await until(() => wakes.length === 1, 'the wake');
    gate.dispose();
  });

  it('a quiesce stops the judge deciding now, and its batch is judged at resume', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('quiesce.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('hello'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    gate.setQuiesced(true);
    assert.strictEqual(judge.requests[0]!.signal.aborted, true);
    judge.answer({ reply: true, reason: 'late' });
    await sleep(10);
    assert.strictEqual(wakes.length, 0);
    assert.strictEqual(gate.getStatus().policies[0]!.judgeState!.heldCount, 1);
    gate.setQuiesced(false);
    await until(() => judge.requests.length === 2, 'the judge is asked at resume');
    judge.answer({ reply: true, reason: 'now' });
    await until(() => wakes.length === 1, 'the wake');
    gate.dispose();
  });

  it('caps what a rule holds for the judge, dropping the oldest', async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('cap.json', {
      policies: [{ name: 'busy', match: {}, behavior: { judge: { debounceMs: 100 } } }],
    }), { judge: judge.fn });
    const original = console.error;
    console.error = () => {};
    try {
      gate.onInferenceStarted('agent');
      for (let i = 0; i < 150; i++) gate.evaluate(chat(`m${i}`));
      await until(() => gate.getStatus().policies[0]!.judgeState!.heldCount === 100, 'the batch held');
    } finally {
      console.error = original;
    }
    assert.strictEqual(gate.inferenceDiagnostics().droppedJudgeEvents, 50);
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 1, 'the judge is asked after the turn');
    assert.strictEqual(judge.requests[0]!.events[0]!.content, 'm50');
    gate.dispose();
  });

  it('while the judge decides a full batch, events that fire meanwhile keep their newest', async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('cap-queued.json', {
      policies: [{ name: 'busy', match: {}, behavior: { judge: { debounceMs: 100 } } }],
    }), { judge: judge.fn });
    const original = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 100; i++) gate.evaluate(chat(`a${i}`));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      assert.strictEqual(judge.requests[0]!.events.length, 100);
      for (let i = 0; i < 120; i++) gate.evaluate(chat(`b${i}`));
      await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the b batch to queue behind the call');
    } finally {
      console.error = original;
    }
    judge.answer({ reply: false, reason: 'not yet' });
    await until(() => judge.requests.length === 2, 'the queued batch to be judged');
    const next = judge.requests[1]!.events.map((e) => e.content);
    assert.strictEqual(next.length, 100);
    assert.strictEqual(next[0], 'b20');
    assert.strictEqual(next.at(-1), 'b119', 'the newest is kept');
    gate.dispose();
  });

  // About twice the most a spread can pass as call arguments on Node 24.22.2
  // (between 124,887 and 125,498 elements).
  const PAST_A_SPREAD = 250_000;
  for (const route of ['held while a turn runs', 'queued while the judge decides'] as const) {
    it(`a quiet period's batch longer than a spread can pass, ${route}, keeps its newest`, async () => {
      const judge = scriptedJudge();
      const { gate } = makeGate(writeConfig(`spread-${route.split(' ')[0]}.json`, {
        policies: [{ name: 'busy', match: {}, behavior: { judge: { debounceMs: 100 } } }],
      }), { judge: judge.fn, judgeTimeoutMs: 600_000 });
      const original = console.error;
      console.error = () => {};
      try {
        const state = () => gate.getStatus().policies[0]!.judgeState!;
        if (route === 'held while a turn runs') gate.onInferenceStarted('agent');
        gate.evaluate(chat('first'));
        if (route === 'queued while the judge decides') await until(() => judge.requests.length === 1, 'the judge to decide the first batch');
        else await until(() => state().heldCount === 1, 'the first batch to be held');
        for (let i = 0; i < PAST_A_SPREAD; i++) gate.evaluate(chat(`b${i}`));
        await until(() => state().pendingCount === 0, 'the flood to end its quiet period');
        if (route === 'queued while the judge decides') assert.ok(state().judging && judge.requests.length === 1, 'premise: the flood waits for the judge');
        else assert.strictEqual(state().heldCount, 100, 'premise: the flood is held with the first batch');
      } finally {
        console.error = original;
      }
      if (route === 'held while a turn runs') gate.onInferenceEnded('agent');
      else judge.answer({ reply: false, reason: 'not yet' });
      await until(() => judge.requests.length === (route === 'held while a turn runs' ? 1 : 2), 'the newest events to be judged');
      assert.deepStrictEqual(judge.requests.at(-1)!.events.map((e) => e.content),
        Array.from({ length: 100 }, (_, i) => `b${PAST_A_SPREAD - 100 + i}`));
      gate.dispose();
    });
  }

  it('gate_status names a judge that keeps failing', async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('streak.json', JUDGED), { judge: judge.fn });
    const original = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 3; i++) {
        gate.evaluate(chat(`m${i}`));
        await until(() => judge.waiting() === 1, 'the judge is asked');
        judge.fail(new Error('400 model not found'));
        await until(() => gate.getStatus().policies[0]!.judgeState!.verdicts.error === i + 1, 'the failure counted');
      }
    } finally {
      console.error = original;
    }
    assert.ok(gate.getStatus().errors.some((e) => e.includes('failed its last 3 requests for the rule "ambient" (the newest: the call failed)')), JSON.stringify(gate.getStatus().errors));
    assert.ok(!gate.getStatus().errors.some((e) => e.includes('400 model not found')), "gate_status doesn't quote an error the framework didn't write");
    gate.evaluate(chat('ok'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    judge.answer({ reply: false, reason: 'fine' });
    await until(() => gate.getStatus().policies[0]!.judgeState!.verdicts.wait === 1, 'the verdict');
    assert.ok(!gate.getStatus().errors.some((e) => e.includes('failed its last')));
    gate.dispose();
  });

  it("a judge that fails on a provider's error shows the framework's words in gate_status, and stderr keeps the provider's", async () => {
    const SENTINEL = 'zz-provider-words-7f3a';
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('provider-words.json', JUDGED), { judge: judge.fn });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      for (let i = 0; i < 3; i++) {
        gate.evaluate(chat(`m${i}`));
        await until(() => judge.waiting() === 1, 'the judge is asked');
        judge.fail(new MembraneError({ type: 'server', retryable: true, httpStatus: 529, message: `Overloaded: ${SENTINEL}`, rawError: undefined }));
        await until(() => gate.getStatus().policies[0]!.judgeState!.verdicts.error === i + 1, 'the failure counted');
      }
    } finally {
      console.error = original;
    }
    const status = gate.getStatus();
    assert.strictEqual(status.policies[0]!.judgeState!.last!.reason, 'the model call failed (server, HTTP 529)');
    assert.ok(status.errors.some((e) => e.includes('failed its last 3 requests for the rule "ambient" (the newest: the model call failed (server, HTTP 529))')), JSON.stringify(status.errors));
    assert.ok(!JSON.stringify(status).includes(SENTINEL), JSON.stringify(status));
    assert.ok(logged.some((line) => line.includes(SENTINEL)), "stderr keeps the provider's words");
    gate.dispose();
  });

  it("a judge the gate times out shows the gate's own words in gate_status", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('timeout-words.json', JUDGED), { judge: judge.fn, judgeTimeoutMs: 50 });
    const original = console.error;
    console.error = () => {};
    try {
      gate.evaluate(chat('hello'));
      await until(() => wakes.length === 1, 'the judge to be timed out and the agent woken', LONGER_THAN_ANY_START_MS);
    } finally {
      console.error = original;
    }
    assert.strictEqual(gate.getStatus().policies[0]!.judgeState!.last!.reason, 'the judge took more than 50 ms');
    gate.dispose();
  });

  it("a judge whose answer held no verdict is shown in the framework's words, and stderr keeps what the answer said", async () => {
    const SENTINEL = 'zz-judge-words-7f3a';
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('no-verdict-words.json', JUDGED), { judge: judge.fn });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      for (let i = 0; i < 3; i++) {
        gate.evaluate(chat(`m${i}`));
        await until(() => judge.waiting() === 1, 'the judge is asked');
        judge.fail(new JudgeFailure("the judge's answer held no verdict", `stop: refusal, text: "${SENTINEL}"`));
        await until(() => gate.getStatus().policies[0]!.judgeState!.verdicts.error === i + 1, 'the failure counted');
      }
    } finally {
      console.error = original;
    }
    const status = gate.getStatus();
    assert.strictEqual(status.policies[0]!.judgeState!.last!.reason, "the judge's answer held no verdict");
    assert.ok(status.errors.some((e) => e.includes("(the newest: the judge's answer held no verdict)")), JSON.stringify(status.errors));
    assert.ok(!JSON.stringify(status).includes(SENTINEL) && !JSON.stringify(status).includes('refusal'), JSON.stringify(status));
    assert.ok(logged.some((line) => line.includes(SENTINEL)), 'stderr keeps what the answer said');
    gate.dispose();
  });

  it("a judge that rejects as soon as it's stopped still shows the gate's timeout, in gate_status and on stderr", async () => {
    let asked = 0;
    let stopped = 0;
    const fn: JudgeFn = (request) => new Promise<JudgeVerdict>((_, reject) => {
      asked++;
      request.signal.addEventListener('abort', () => { stopped++; reject(new DOMException('This operation was aborted', 'AbortError')); });
    });
    const { gate, wakes } = makeGate(writeConfig('abort-aware-timeout.json', JUDGED), { judge: fn, judgeTimeoutMs: 50 });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      gate.evaluate(chat('hello'));
      await until(() => wakes.length === 1, 'the judge to be timed out and the agent woken', LONGER_THAN_ANY_START_MS);
    } finally {
      console.error = original;
    }
    assert.strictEqual(gate.getStatus().policies[0]!.judgeState!.last!.reason, 'the judge took more than 50 ms');
    assert.ok(logged.some((line) => line.includes('the reply judge failed (the judge took more than 50 ms)')), JSON.stringify(logged));
    assert.deepEqual({ asked, stopped }, { asked: 1, stopped: 1 }, 'the judge was asked once, and the gate stopped it');
    gate.dispose();
  });

  it('a judge that made no call, refused under a hold, decides by onError and counts no failure', async () => {
    const refusal = Object.assign(new Error("scout's provider calls are held"), { providerAdmission: 'deferred' as const });
    const { gate, wakes, traces } = makeGate(writeConfig('refused.json', JUDGED), { judge: async () => { throw refusal; } });
    for (let i = 0; i < 3; i++) {
      gate.evaluate(chat(`hello ${i}`));
      await until(() => wakes.length === i + 1, 'the fail-open wake');
    }
    assert.deepStrictEqual(gate.getStatus().policies[0]!.judgeState!.verdicts, { reply: 0, wait: 0, error: 0 });
    assert.strictEqual(gate.getStatus().errors.some((e) => e.includes('reply judge has failed')), false, 'gate_status names no failing judge');
    assert.strictEqual(traces.some((t) => t.type === 'gate:judge-verdict'), false);
    gate.dispose();
  });

  it('a refused call under the default onError wakes the agent with the events queued behind it', async () => {
    const refusal = Object.assign(new Error("scout's provider calls are held"), { providerAdmission: 'deferred' as const });
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('refused-queued.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('first'), { agent: 'agent', messageId: 'row-1' });
    await until(() => judge.waiting() === 1, 'the judge call');
    gate.evaluate(chat('second'), { agent: 'agent', messageId: 'row-2' });
    await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the second event to queue behind the call');
    judge.fail(refusal);
    await until(() => wakes.length === 1, 'the wake');
    assert.deepStrictEqual(wakes[0]!.writes?.map((w) => w.after.messageId), ['row-1', 'row-2'], 'the wake is for both events');
    gate.dispose();
  });

  it("under onError 'skip', a refused call wakes nothing, the events queued behind it are judged next, and the rule's history stays as it was", async () => {
    const refusal = Object.assign(new Error("scout's provider calls are held"), { providerAdmission: 'deferred' as const });
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('refused-skip.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip' });
    gate.evaluate(chat('first'));
    await until(() => judge.waiting() === 1, 'the first judge call');
    judge.fail(new Error('provider down'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.verdicts.error === 1, 'the failure to be counted');
    gate.evaluate(chat('second'));
    await until(() => judge.waiting() === 1, 'the second judge call');
    gate.evaluate(chat('third'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the third event to queue behind the call');
    judge.fail(refusal);
    await until(() => judge.waiting() === 1, 'the queued event to be judged');
    assert.deepStrictEqual(judge.requests.at(-1)!.events.map((e) => e.content), ['third']);
    assert.strictEqual(wakes.length, 0);
    const state = gate.getStatus().policies[0]!.judgeState!;
    assert.deepStrictEqual(state.verdicts, { reply: 0, wait: 0, error: 1 });
    assert.strictEqual(state.last?.reason, 'the call failed', "an error the framework didn't write is shown in its words");
    judge.answer({ reply: false, reason: 'nothing for the agent' });
    gate.dispose();
  });

  it('a null verdict from a custom judge decides by onError rather than dropping the batch', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('null.json', JUDGED), { judge: judge.fn });
    const original = console.error;
    console.error = () => {};
    try {
      gate.evaluate(chat('hello'));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.answer(null as unknown as JudgeVerdict);
      await until(() => wakes.length === 1, 'the wake');
    } finally {
      console.error = original;
    }
    assert.strictEqual(wakes.length, 1);
    gate.dispose();
  });

  it('a batch that fires while the judge decides waits for the verdict: delivered with it on reply', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('queued-reply.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('one'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    gate.evaluate(chat('two'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the second batch to queue behind the call');
    assert.strictEqual(judge.requests.length, 1, 'one request at a time per rule');
    judge.answer({ reply: true, reason: 'ok' });
    await until(() => wakes.length === 1, 'the wake');
    assert.strictEqual(judge.requests.length, 1);
    gate.dispose();
  });

  it('...and judged afresh on wait', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('queued-wait.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('one'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    gate.evaluate(chat('two'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the second batch to queue behind the call');
    judge.answer({ reply: false, reason: 'not yet' });
    await until(() => judge.requests.length === 2, 'the queued batch to be judged');
    assert.deepStrictEqual(judge.requests[1]!.events.map((e) => e.content), ['two']);
    judge.answer({ reply: true, reason: 'now' });
    await until(() => wakes.length === 1, 'the wake');
    gate.dispose();
  });

  it('maxWaitMs judges a batch that keeps getting pushed back, counted on the gate\'s clock from its first event', async () => {
    let clock = 1_000_000;
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('maxwait.json', {
      policies: [{ name: 'busy', match: {}, behavior: { judge: { debounceMs: 60_000, maxWaitMs: 180_000 } } }],
    }), { judge: judge.fn, now: () => clock });
    for (let i = 0; i < 3; i++) {
      gate.evaluate(chat(`m${i}`));
      clock += 60_000;
      await sleep(30);
    }
    assert.strictEqual(judge.requests.length, 0, 'not judged before the cap');
    gate.evaluate(chat('m3'));
    await until(() => judge.requests.length === 1, 'the judge to be asked at the cap, before the quiet period');
    assert.strictEqual(judge.requests[0]!.events.length, 4);
    gate.dispose();
  });

  it('dispose aborts a judge deciding now, and its verdict delivers nothing', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('dispose.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('hello'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    gate.dispose();
    assert.strictEqual(judge.requests[0]!.signal.aborted, true);
    judge.answer({ reply: true, reason: 'late' });
    await sleep(10);
    assert.strictEqual(wakes.length, 0);
  });
});

describe('judge rules changed or removed while a batch waits', () => {
  it("a batch held for a resident's turn is judged by the rule's instructions as they are when the turn ends", async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('changed-held.json', JUDGED), { judge: judge.fn, residents: ['agent'] });
    gate.onInferenceStarted('agent');
    gate.evaluate(chat('lol'));
    await until(() => gate.getStatus().policies[0]!.judgeState!.heldCount === 1, 'the batch to be held for the turn');
    gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 1, 'the judge to be asked after the turn');
    assert.strictEqual(judge.requests[0]!.instructions, 'Wake me for jokes.');
    gate.dispose();
  });

  it('a rule removed while its judge call is out: the late verdict still decides its batch, and leaves no record for a rule of the same name', async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('removed-inflight.json', JUDGED), { judge: judge.fn });
    gate.evaluate(chat('hello'));
    await until(() => judge.waiting() === 1, 'the judge to be asked');
    assert.strictEqual(gate.removePolicy('ambient'), true);
    judge.answer({ reply: true, reason: 'asked' });
    await until(() => wakes.length === 1, 'the wake');
    gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100 } } });
    assert.deepStrictEqual(gate.getStatus().policies.find((p) => p.name === 'ambient')!.judgeState!.verdicts, { reply: 0, wait: 0, error: 0 });
    gate.dispose();
  });
});

describe('judge rules: mentions and rule order', () => {
  const addressed = (content: string) => chat(content, { tags: ['chat:addressed'] });

  it('a mention the judge rule matches goes to the judge with its batch, marked as addressing the agent', async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('addressed.json', JUDGED), { judge: judge.fn });
    assert.strictEqual(gate.probe(addressed('agent?')).trigger, false, 'the probe says it batches');
    assert.strictEqual(gate.evaluate(addressed('agent, are you there?')).trigger, false);
    await until(() => judge.requests.length === 1, 'the batch to go to the judge');
    assert.deepStrictEqual(judge.requests[0]!.events.map((e) => [e.content, e.addressed]), [['agent, are you there?', true]]);
    gate.dispose();
  });

  it("a mention rule ahead of the judge rule wakes the agent without the judge; its turn stops the judge deciding the earlier batch, which is judged after the turn", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('addressed-ahead.json', {
      policies: [
        { name: 'mentions', match: { tagsAny: ['chat:addressed'] }, behavior: 'always' },
        ...JUDGED.policies,
      ],
    }), { judge: judge.fn, residents: ['agent'] });
    gate.evaluate(chat('lol'));
    await until(() => judge.waiting() === 1, 'the judge to decide the first batch');
    const decision = gate.evaluate(addressed('agent?'));
    assert.strictEqual(decision.trigger, true);
    assert.strictEqual(decision.policyName, 'mentions');
    assert.strictEqual(gate.getStatus().policies[1]!.judgeState!.pendingCount, 0, 'the mention joins no batch');
    gate.onInferenceStarted('agent');
    assert.strictEqual(judge.requests[0]!.signal.aborted, true, "the mention's turn stops the judge");
    gate.onInferenceEnded('agent');
    await until(() => judge.requests.length === 2, 'the batch to be judged after the turn');
    assert.deepStrictEqual(judge.requests[1]!.events.map((e) => e.content), ['lol']);
    judge.answer({ reply: true, reason: 'stopped, so ignored' });
    judge.answer({ reply: false, reason: 'the turn answered it' });
    await sleep(10);
    assert.strictEqual(wakes.length, 0);
    gate.dispose();
  });

  it('leaves a debounce rule, and a judge rule with no judge wired, to their quiet period, and the probe agrees', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const debounced = makeGate(writeConfig('addressed-debounce.json', {
      policies: [{ name: 'batched', match: { scope: ['mcpl:push-event'] }, behavior: { debounce: 100 } }],
    }), { judge: scriptedJudge().fn });
    assert.strictEqual(debounced.gate.probe(addressed('agent?')).trigger, false);
    assert.strictEqual(debounced.gate.evaluate(addressed('agent?')).trigger, false);
    t.mock.timers.tick(99);
    assert.strictEqual(debounced.wakes.length, 0, 'not before its 100 ms quiet period');
    t.mock.timers.tick(1);
    assert.strictEqual(debounced.wakes.length, 1, 'at its quiet period');
    debounced.gate.dispose();
    const unwired = makeGate(writeConfig('addressed-unwired.json', JUDGED));
    assert.strictEqual(unwired.gate.probe(addressed('agent?')).trigger, false);
    assert.strictEqual(unwired.gate.evaluate(addressed('agent?')).trigger, false);
    t.mock.timers.tick(99);
    assert.strictEqual(unwired.wakes.length, 0, 'not before its 100 ms quiet period');
    t.mock.timers.tick(1);
    assert.strictEqual(unwired.wakes.length, 1, 'at its quiet period');
    unwired.gate.dispose();
  });
});

describe('judge rules: what waiting leaves the agent with', () => {
  it("tells the judge the gate's own timers: a self-wake, a sleep's end, other rules' batches, not the rule it judges", async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('upcoming.json', {
      policies: [
        { name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100 } } },
        { name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } },
        { name: 'other-room', match: { scope: ['mcpl:channel-incoming'] }, behavior: { judge: { debounceMs: 120000 } } },
      ],
    }), { judge: judge.fn });
    const t0 = Date.now();
    gate.armSelfWake('agent', 600);
    gate.evaluate({ content: 'notes.md', eventType: 'workspace:modified', serverId: '', channelId: '' });
    gate.evaluate({ content: 'hi', eventType: 'mcpl:channel-incoming', serverId: 'discord', channelId: 'c2' });
    gate.evaluate(chat('hello'));
    await until(() => judge.waiting() === 1, 'the judge is asked');
    const wakes = judge.requests[0]!.upcomingWakes!;
    assert.deepStrictEqual(wakes.map((w) => [w.what, w.certain]), [
      ['rule "files"\'s debounced batch of 1 event', true],
      ['rule "other-room"\'s batch of 1 event goes to the judge', false],
      ['its own skip_reply timer', true],
    ]);
    const selfWake = wakes.find((w) => w.what.includes('skip_reply'))!;
    assert.ok(Math.abs(selfWake.at! - (t0 + 600_000)) < 2_000, String(selfWake.at! - t0));
    assert.ok(!wakes.some((w) => w.what.includes('"ambient"')), "the rule being judged isn't listed");
    gate.dispose();
  });

  const toAgent = { agent: 'agent', messageId: 'row-1' };
  for (const [what, writes, woken, certain] of [
    ['its one event written to the agent it wakes only may wake it, since an answered batch starts no turn', [toAgent], ['agent'], false],
    ['each of its events written to the agent it wakes only may wake it', [toAgent, { agent: 'agent', messageId: 'row-2' }], ['agent'], false],
    ['with an event given no write, it wakes the agent: the framework has no write to drop the wake by', [toAgent, undefined], ['agent'], true],
    ["with an event written to another agent's window, it wakes the agent", [{ agent: 'other', messageId: 'row-1' }], ['agent'], true],
    ['with a write that names no agent, it wakes the agent', [{ messageId: 'row-1' }], ['agent'], true],
    ["it wakes a co-resident, whom the delivery agent's answer doesn't take it from", [toAgent], ['agent', 'other'], true],
  ] as const) {
    it(`tells the judge of a pending debounced batch: ${what}`, () => {
      const { gate } = makeGate(writeConfig('upcoming-written.json', {
        policies: [{ name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } }],
      }));
      writes.forEach((after: WritePlacement | undefined, i) => {
        gate.evaluate({ content: `notes-${i}.md`, eventType: 'workspace:modified', serverId: '', channelId: '' }, after);
      });
      const n = writes.length;
      assert.deepStrictEqual(gate.upcomingWakes([...woken]).map((w) => [w.what, w.certain]),
        [[`rule "files"'s debounced batch of ${n} ${n === 1 ? 'event' : 'events'}`, certain]]);
      gate.dispose();
    });
  }

  it("tells the judge of a pending debounced batch split by recipient: each agent's wake is told by the events delivery gives it", () => {
    const { gate } = makeGate(writeConfig('upcoming-split.json', {
      policies: [{ name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } }],
    }));
    gate.evaluate({ content: 'a.md', eventType: 'workspace:modified', serverId: '', channelId: '', recipients: ['agent'] }, { agent: 'agent', messageId: 'row-1' });
    gate.evaluate({ content: 'b.md', eventType: 'workspace:modified', serverId: '', channelId: '', recipients: ['other'] }, { agent: 'other', messageId: 'row-2' });
    assert.deepStrictEqual(gate.upcomingWakes(['agent']).map((w) => w.certain), [false], "the agent's wake has its own event's write alone");
    assert.deepStrictEqual(gate.upcomingWakes(['agent', 'other']).map((w) => w.certain), [false], "and so has the other's");
    gate.dispose();
  });

  it("tells the judge of a pending debounced batch split by recipient: an agent given none of its events doesn't make the wake certain", () => {
    const { gate } = makeGate(writeConfig('upcoming-split-none.json', {
      policies: [{ name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } }],
    }));
    gate.evaluate({ content: 'a.md', eventType: 'workspace:modified', serverId: '', channelId: '', recipients: ['agent'] }, { agent: 'agent', messageId: 'row-1' });
    assert.deepStrictEqual(gate.upcomingWakes(['agent', 'other']).map((w) => w.certain), [false], "the other agent is given no event, so delivery doesn't wake it");
    gate.dispose();
  });

  it("tells the judge of a pending debounced batch split by recipient: one agent's event with no write wakes that agent", () => {
    const { gate } = makeGate(writeConfig('upcoming-split-unwritten.json', {
      policies: [{ name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } }],
    }));
    gate.evaluate({ content: 'a.md', eventType: 'workspace:modified', serverId: '', channelId: '', recipients: ['agent'] }, { agent: 'agent', messageId: 'row-1' });
    gate.evaluate({ content: 'b.md', eventType: 'workspace:modified', serverId: '', channelId: '', recipients: ['other'] });
    assert.deepStrictEqual(gate.upcomingWakes(['agent']).map((w) => w.certain), [false]);
    assert.deepStrictEqual(gate.upcomingWakes(['agent', 'other']).map((w) => w.certain), [true]);
    gate.dispose();
  });

  it("counts a batch's due time on the gate's clock", () => {
    let clock = 1_000_000;
    const { gate } = makeGate(writeConfig('upcoming-clock.json', {
      policies: [{ name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } }],
    }), { now: () => clock });
    gate.evaluate({ content: 'notes.md', eventType: 'workspace:modified', serverId: '', channelId: '' });
    clock += 1_000;
    gate.evaluate({ content: 'notes.md', eventType: 'workspace:modified', serverId: '', channelId: '' });
    assert.deepStrictEqual(gate.upcomingWakes(['agent']).map((w) => w.at), [1_001_000 + 60_000]);
    gate.dispose();
  });

  it("gives an agent the gate doesn't wake its own self-wake and targeted sleep, not a batch or an untargeted sleep", () => {
    const { gate } = makeGate(writeConfig('upcoming-roles.json', {
      policies: [{ name: 'files', match: { scope: ['workspace:modified'] }, behavior: { debounce: 60000 } }],
    }));
    gate.evaluate({ content: 'notes.md', eventType: 'workspace:modified', serverId: '', channelId: '' });
    gate.setSleep(300);
    const kinds = (name: string) => gate.upcomingWakes([name]).map((w) => w.kind).sort();
    assert.deepStrictEqual(kinds('agent'), ['debounce', 'sleep-end']);
    assert.deepStrictEqual(kinds('a-worker'), []);
    gate.armSelfWake('a-worker', 60);
    gate.clearSleep();
    gate.setSleep(300, undefined, 'a-worker');
    assert.deepStrictEqual(kinds('a-worker'), ['self-wake', 'sleep-end']);
    gate.dispose();
  });

  it("lists a sleep's end, and nothing once a self-wake has been cancelled by a turn", () => {
    const { gate } = makeGate(writeConfig('upcoming-sleep.json', JUDGED));
    gate.armSelfWake('agent', 60);
    gate.onInferenceStarted('agent'); // a turn cancels a pending self-wake
    gate.onInferenceEnded('agent');
    assert.deepStrictEqual(gate.upcomingWakes(['agent']), []);
    gate.setSleep(300, undefined, 'agent');
    const [wake] = gate.upcomingWakes(['agent']);
    assert.strictEqual(wake!.what, 'the end of its sleep');
    gate.dispose();
  });
});

describe('judge rules without a judge', () => {
  it('wake as a debounce of the same quiet period, and gate_status says so', async () => {
    const { gate, wakes } = makeGate(writeConfig('unwired.json', JUDGED));
    assert.ok(gate.getStatus().errors.some((e) => e.includes('wires no reply judge')));
    gate.evaluate(chat('hello'));
    await until(() => wakes.length === 1, 'the wake');
    gate.dispose();
  });
});

async function judgeFramework(t: { after: (fn: () => Promise<void>) => void }, judge?: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const { AgentFramework } = await import('../src/index.js');
  const { MockMembrane, createMockResponse } = await import('./helpers/mock-membrane.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'gate-judge-'));
  const configPath = join(dir, 'gate.json');
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: membrane.asMembrane(),
    agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', proseRouting: 'disabled' }],
    modules: [],
    gate: {
      configPath,
      config: { default: 'defer', policies: [{ name: 'mentions', match: { tagsAny: ['chat:mention'] }, behavior: 'always' }] },
      ...(judge ? { judge } : {}),
    },
    ...extra,
  });
  t.after(async () => {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (input: Record<string, unknown>) => {
    membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'add', name: 'wake_add_rule', input }], 'tool_use'));
    membrane.pushResponse(createMockResponse([]));
    assert.strictEqual(framework.nudgeAgent('scout').ok, true);
    await framework.runUntilIdle();
    const [round] = membrane.lastStream!.receivedToolResults as Array<Array<{ content: string; isError: boolean }>>;
    return round![0]!;
  };
  // The definition the agent reads: wake rules are in the host's built-in
  // toolset, out of the request's tool list, so it's read as that toolset
  // lists it for this agent (its own presentation applied).
  const host = (framework as unknown as { hostPresentation: { builtinTools(agent: string): ToolDefinition[] } }).hostPresentation;
  const toolNamed = (name: string) => host.builtinTools('scout').find((tool) => tool.name === name)!;
  const wakeAddRule = () => toolNamed('wake_add_rule');
  return { framework, membrane, configPath, call, wakeAddRule, toolNamed };
}

describe('wake_add_rule with judge', () => {
  it('saves a judge rule with the agent\'s instructions, and refuses one whose instructions sit outside judge', async (t) => {
    const { readFileSync } = await import('node:fs');
    const { configPath, call, wakeAddRule, toolNamed } = await judgeFramework(t, {});

    const saved = await call({
      name: 'ambient',
      match: { tagsAny: ['chat:ambient'] },
      judge: { debounceMs: 20000, maxWaitMs: 120000, instructions: 'Wake me for questions.' },
    });
    assert.strictEqual(saved.isError, false, saved.content);
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8')) as GateConfig;
    assert.deepStrictEqual(onDisk.policies.find((p) => p.name === 'ambient')!.behavior,
      { judge: { debounceMs: 20000, maxWaitMs: 120000, instructions: 'Wake me for questions.' } });

    const misplaced = await call({ name: 'loose', debounceMs: 20000, instructions: 'Wake me for questions.' });
    assert.strictEqual(misplaced.isError, true);
    assert.match(misplaced.content, /"instructions", a field of "judge"/);

    const tool = wakeAddRule();
    assert.ok((tool.inputSchema.properties as Record<string, unknown>).judge, 'the tool takes judge');
    const examples = [...tool.description.matchAll(/`(\{ name: "[^`]+\})`/g)]
      .map((m) => new Function(`return (${m[1]});`)() as Record<string, unknown>);
    const example = examples.find((e) => e.name === 'ambient-judged')!;
    const shown = await call(example);
    assert.strictEqual(shown.isError, false, shown.content);
    assert.strictEqual(JSON.parse(shown.content).ignoredFields, undefined, 'every field the example gives is read');
    assert.match(toolNamed('wake_remove_rule').description, /A judge rule's batch.*still goes to the judge, by the rule as it was\./);
  });

  it("refuses a judge out of range in the agent's own terms: judge, not gate.json's behavior.judge", async (t) => {
    const { call } = await judgeFramework(t, {});
    const early = await call({ name: 'quick', judge: { debounceMs: 50 } });
    assert.strictEqual(early.isError, true);
    assert.match(early.content, /^Rule "quick" wasn't saved: judge\.debounceMs is 50 ms, under the 100 ms minimum/);
    assert.doesNotMatch(early.content, /behavior\.judge/);
  });

  it('a host that sets no GateOptions.judge has the judge wired, its defaults in force', async (t) => {
    const { framework } = await judgeFramework(t);
    const wakeAddRule = framework.getAllTools().find((tool) => tool.name === 'wake_add_rule')!;
    assert.ok(JSON.stringify(wakeAddRule).includes('"judge"'), 'the tool offers judge');
    const gate = (framework as unknown as { eventGate: { judgeFn?: unknown } }).eventGate;
    assert.strictEqual(typeof gate.judgeFn, 'function');
  });

  it('a host that turns the judge off (enabled: false) wires none: the tool offers none, and a judge it is given is not read', async (t) => {
    const { readFileSync } = await import('node:fs');
    const { framework, configPath, call, wakeAddRule, toolNamed } = await judgeFramework(t, { enabled: false });
    const given = await call({ name: 'ambient', match: { tagsAny: ['chat:ambient'] }, judge: { debounceMs: 20000 } });
    assert.strictEqual(given.isError, true);
    assert.match(given.content, /got no behavior, so nothing was saved/);
    assert.doesNotMatch(given.content, /`judge`/);
    assert.match(given.content, /"judge"/, 'the refusal names the parameter it does not read');
    assert.strictEqual((JSON.parse(readFileSync(configPath, 'utf-8')) as GateConfig).policies.some((p) => p.name === 'ambient'), false);
    assert.strictEqual(JSON.stringify(wakeAddRule()).includes('judge'), false, 'nothing in the tool names the judge');
    assert.strictEqual(JSON.stringify(toolNamed('wake_remove_rule')).includes('judge'), false, 'nor in wake_remove_rule');
    const both = await call({ name: 'loud', match: { tagsAny: ['chat:ambient'] }, behavior: 'always', judge: { debounceMs: 20000 } });
    assert.strictEqual(both.isError, false, both.content);
    assert.strictEqual((JSON.parse(readFileSync(configPath, 'utf-8')) as GateConfig).policies.find((p) => p.name === 'loud')!.behavior, 'always');
    assert.ok(JSON.stringify(JSON.parse(both.content).ignoredFields).includes('judge'), both.content);
    const gate = (framework as unknown as { eventGate: { judgeFn?: unknown } }).eventGate;
    assert.strictEqual(gate.judgeFn, undefined);
  });

  it("the agent's turn doesn't wait for a judge call in flight", async (t) => {
    const { createMockResponse } = await import('./helpers/mock-membrane.js');
    const { framework, membrane } = await judgeFramework(t, {});
    const complete = membrane.complete.bind(membrane);
    const hanging = new AbortController();
    let judging = false;
    (membrane as unknown as { complete: (r: { assistantParticipant?: string }, o?: { signal?: AbortSignal }) => Promise<unknown> }).complete =
      (request, options) => (request.assistantParticipant === 'reply-judge'
        ? new Promise((_, reject) => {
          judging = true;
          const stop = () => reject(new Error('aborted'));
          options?.signal?.addEventListener('abort', stop);
          hanging.signal.addEventListener('abort', stop);
        })
        : complete(request as never));
    t.after(() => hanging.abort());
    const judge = (framework as unknown as { eventGate: { judgeFn: JudgeFn } }).eventGate.judgeFn;
    const asked = judge({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: new AbortController().signal,
    }).catch(() => undefined);
    await until(() => judging, "the judge's call to be out");
    const before = membrane.calls.length;
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'here' }]));
    assert.strictEqual(framework.nudgeAgent('scout').ok, true);
    await Promise.race([framework.runUntilIdle(), sleep(3000)]);
    assert.ok(membrane.calls.length > before, 'the turn sent its request while the judge call was still out');
    hanging.abort();
    await asked;
  });

  it("the residents' turns change what the judge reads, and the subconscious's don't", async (t) => {
    const { framework } = await judgeFramework(t, {}, {
      agents: [
        { name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', proseRouting: 'disabled' },
        { name: 'helper', model: 'test-model', systemPrompt: 'You are helper.', proseRouting: 'disabled' },
      ],
      subconscious: { enabled: true, systemPrompt: 'You watch.' },
    });
    const gate = (framework as unknown as { eventGate: { changesJudgedContextFn: (name: string) => boolean } }).eventGate;
    assert.ok(framework.getAgent('Subconscious') && framework.getAgent('helper'), 'premise: a co-resident and a subconscious run');
    assert.strictEqual(gate.changesJudgedContextFn('scout'), true);
    assert.strictEqual(gate.changesJudgedContextFn('helper'), true);
    assert.strictEqual(gate.changesJudgedContextFn('Subconscious'), false);
  });

  it("a judge request's usage counts as the judged agent's", async (t) => {
    const { framework, membrane } = await judgeFramework(t, {});
    membrane.pushResponse({
      content: [{ type: 'text', text: 'WAIT: banter between others' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 300, outputTokens: 9 },
      details: { usage: { inputTokens: 300, outputTokens: 9, cacheReadTokens: 2000, cacheCreationTokens: 100 }, model: { actual: 'claude-haiku-5-5' } },
    } as never);
    const before = framework.getSessionUsage().byAgent.find((a) => a.agentName === 'scout');
    const judge = (framework as unknown as { eventGate: { judgeFn: JudgeFn } }).eventGate.judgeFn;
    const verdict = await judge({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: new AbortController().signal,
    });
    assert.strictEqual(verdict.reply, false, 'premise: the judge answered');
    const after = framework.getSessionUsage().byAgent.find((a) => a.agentName === 'scout');
    assert.ok(after, "the agent's usage has a tally");
    assert.strictEqual(after.inferenceCount - (before?.inferenceCount ?? 0), 1);
    assert.strictEqual(after.usage.inputTokens - (before?.usage.inputTokens ?? 0), 300);
    assert.strictEqual(after.usage.cacheReadTokens - (before?.usage.cacheReadTokens ?? 0), 2000);
    assert.strictEqual(after.usage.outputTokens - (before?.usage.outputTokens ?? 0), 9);
  });

  it("a judge call that fails records its model's wait and holds nothing else: the agent's turn still goes out, and the next judge call is refused", async (t) => {
    const { MembraneError } = await import('@animalabs/membrane');
    const { framework, membrane } = await judgeFramework(t, {}, { providerHold: () => ({ holdMs: 60_000, reason: 'weekly quota spent' }) });
    let judgeCalls = 0;
    const complete = membrane.complete.bind(membrane);
    (membrane as unknown as { complete: (r: { assistantParticipant?: string }) => Promise<unknown> }).complete = async (request) => {
      if (request.assistantParticipant !== 'reply-judge') return complete(request as never);
      judgeCalls++;
      throw new MembraneError({ type: 'rate_limit', retryable: true, httpStatus: 429, retryAfterMs: 60_000, message: "This request would exceed your account's rate limit.", rawError: { status: 429 } });
    };
    const internal = framework as unknown as {
      eventGate: { judgeFn: JudgeFn };
      providerAccelerationCooldowns: Map<string, unknown>;
      providerWaits?: { active(agentName: string, model: string): unknown };
    };
    const request = () => internal.eventGate.judgeFn({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: new AbortController().signal,
    });
    await assert.rejects(request(), /rate limit/);
    assert.strictEqual(internal.providerAccelerationCooldowns.size, 0, 'no hold on the agent, though the host would grant one');
    assert.ok(internal.providerWaits!.active('scout', 'claude-haiku-5-5'), "the judge's model waits");
    assert.ok(!internal.providerWaits!.active('scout', 'test-model'), "the agent's own model doesn't");
    const { createMockResponse } = await import('./helpers/mock-membrane.js');
    const streams = membrane.calls.length;
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'here' }]));
    assert.strictEqual(framework.nudgeAgent('scout').ok, true);
    await Promise.race([framework.runUntilIdle(), sleep(3_000)]);
    assert.ok(membrane.calls.length > streams, "the agent's turn sent its request");
    const refused = await request().then(() => undefined, (err: unknown) => err);
    assert.strictEqual((refused as { providerAdmission?: unknown } | undefined)?.providerAdmission, 'deferred');
    assert.strictEqual(judgeCalls, 1, 'the second judge call is refused without being made');
  });

  it('a judge call the gate stops is no provider failure: it arms no hold', async (t) => {
    const { MembraneError } = await import('@animalabs/membrane');
    const { framework, membrane } = await judgeFramework(t, {}, { providerHold: () => ({ holdMs: 60_000, reason: 'weekly quota spent' }) });
    let inFlight = false;
    (membrane as unknown as { complete: (r: unknown, o?: { signal?: AbortSignal }) => Promise<unknown> }).complete = (_request, options) =>
      new Promise((_, reject) => {
        inFlight = true;
        options?.signal?.addEventListener('abort', () =>
          reject(new MembraneError({ type: 'abort', retryable: false, message: 'Request was aborted', rawError: undefined })));
      });
    const internal = framework as unknown as { eventGate: { judgeFn: JudgeFn }; providerAccelerationCooldowns: Map<string, unknown> };
    const stop = new AbortController();
    const asked = internal.eventGate.judgeFn({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: stop.signal,
    });
    await until(() => inFlight, "the judge's call to be out");
    stop.abort();
    await assert.rejects(asked, /aborted/);
    assert.strictEqual(internal.providerAccelerationCooldowns.size, 0);
  });

  it("a judge call withdrawn under a surgery's hold is marked as made without a call, which the gate counts as no failure", async (t) => {
    const { framework, membrane } = await judgeFramework(t, {});
    let calls = 0;
    (membrane as unknown as { complete: () => Promise<unknown> }).complete = async () => { calls++; throw new Error('no call expected'); };
    const internal = framework as unknown as { eventGate: { judgeFn: JudgeFn }; surgeryHold: { verb: string; agentName: string } | null };
    internal.surgeryHold = { verb: 'undo', agentName: 'scout' };
    const refused = await internal.eventGate.judgeFn({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: new AbortController().signal,
    }).then(() => undefined, (err: unknown) => err);
    internal.surgeryHold = null;
    assert.match(String((refused as Error)?.message), /withdrawn/);
    assert.strictEqual((refused as { providerAdmission?: unknown }).providerAdmission, 'deferred');
    assert.strictEqual(calls, 0);
  });

  it("a judge call on a model the provider holds is refused without being made, and the agent's own model isn't held", async (t) => {
    const { MembraneError } = await import('@animalabs/membrane');
    const { framework, membrane } = await judgeFramework(t, {});
    let calls = 0;
    (membrane as unknown as { complete: () => Promise<unknown> }).complete = async () => { calls++; throw new Error('no call expected'); };
    const internal = framework as unknown as {
      eventGate: { judgeFn: JudgeFn };
      recordProviderWait(agentName: string, model: string, error: Error): unknown;
      providerWaits?: { active(agentName: string, model: string): unknown };
    };
    const wait = new MembraneError({ type: 'rate_limit', retryable: true, retryAfterMs: 60_000, message: 'slow down', rawError: { status: 429 } });
    assert.ok(internal.recordProviderWait('scout', 'claude-haiku-5-5', wait), "premise: the judge's model waits");
    const refused = await internal.eventGate.judgeFn({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: new AbortController().signal,
    }).then(() => undefined, (err: unknown) => err);
    assert.strictEqual((refused as { providerAdmission?: unknown } | undefined)?.providerAdmission, 'deferred');
    assert.strictEqual(calls, 0);
    assert.ok(!internal.providerWaits!.active('scout', 'test-model'), "the agent's own model isn't held");
  });

  it('under a hold on the whole agent, the judge makes no call, and records nothing', async (t) => {
    const { MembraneError } = await import('@animalabs/membrane');
    const { framework, membrane } = await judgeFramework(t, {}, { providerHold: () => ({ holdMs: 60_000, reason: 'weekly quota spent' }) });
    let calls = 0;
    (membrane as unknown as { complete: () => Promise<unknown> }).complete = async () => { calls++; throw new Error('no call expected'); };
    const internal = framework as unknown as {
      eventGate: { judgeFn: JudgeFn };
      holdProviderAcceleration(agent: unknown, error: Error): boolean;
      providerAccelerationCooldowns: Map<string, { reason: string; failures: number }>;
    };
    const quota = new MembraneError({ type: 'rate_limit', retryable: true, httpStatus: 429, message: 'quota', rawError: { status: 429 } });
    assert.strictEqual(internal.holdProviderAcceleration(framework.getAgent('scout'), quota), true, 'premise: the agent is held');
    const failures = internal.providerAccelerationCooldowns.get('scout')!.failures;
    await assert.rejects(internal.eventGate.judgeFn({
      policyName: 'ambient',
      events: [{ eventType: 'mcpl:push-event', addressed: false, content: 'lol', at: Date.now() }],
      agentNames: ['scout'],
      signal: new AbortController().signal,
    }), /held \(weekly quota spent\), so the reply judge makes none/);
    assert.strictEqual(calls, 0);
    assert.strictEqual(internal.providerAccelerationCooldowns.get('scout')!.failures, failures, 'the refusal counts no failure');
  });
});

describe('the framework wires the reply judge', () => {
  async function frameworkWith(t: { after: (fn: () => Promise<void> | void) => void }, gate: Record<string, unknown>) {
    const { AgentFramework } = await import('../src/index.js');
    const { MockMembrane } = await import('./helpers/mock-membrane.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'gate-judge-wiring-'));
    const membrane = new MockMembrane();
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', proseRouting: 'disabled' }],
      modules: [],
      gate: { configPath: join(dir, 'gate.json'), ...gate },
    });
    t.after(async () => {
      await framework.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    const eventGate = (framework as unknown as { eventGate: EventGate }).eventGate;
    return { framework, membrane, eventGate };
  }

  const until = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 200 && !check(); i++) await sleep(20);
    assert.ok(check(), label);
  };

  it("asks the host's membrane, on the judge's model, about the primary's context, and wakes it on reply", async (t) => {
    const { createMockResponse } = await import('./helpers/mock-membrane.js');
    const { framework, membrane, eventGate } = await frameworkWith(t, {
      config: JUDGED,
      judge: { timeoutMs: 4321, onError: 'skip' },
    });
    // The host's options reach the gate.
    const internals = eventGate as unknown as { judgeTimeoutMs: number; judgeOnError: string };
    assert.strictEqual(internals.judgeTimeoutMs, 4321);
    assert.strictEqual(internals.judgeOnError, 'skip');

    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'REPLY: asked directly' }]));
    membrane.pushResponse(createMockResponse([]));
    eventGate.evaluate(chat('is scout around?'));
    await until(() => membrane.calls.length >= 1, 'the judge called the membrane');
    const asked = membrane.calls[0]!;
    assert.strictEqual(asked.config.model, 'claude-haiku-5-5');
    assert.strictEqual(asked.assistantParticipant, 'reply-judge');
    assert.ok(asked.system!.includes('reply judge for an AI agent named scout'));
    const shown = asked.messages.map((m) => (m.content[0] as { text: string }).text).join('\n');
    assert.ok(shown.includes('You are scout.'), "the primary's previewed request is the document");
    assert.ok(shown.includes('is scout around?'));
    await until(() => eventGate.getStatus().policies[0]!.judgeState!.verdicts.reply === 1, 'the verdict was recorded');
    await framework.runUntilIdle();
    assert.ok(membrane.calls.length >= 2, 'the reply woke the agent for a turn');
  });

  it('J19: through the framework, the third failure stores the failing notice in the agent\'s window with no turn, and a verdict stores the answer', async (t) => {
    const { createMockResponse } = await import('./helpers/mock-membrane.js');
    const { framework, membrane, eventGate } = await frameworkWith(t, { config: JUDGED, judge: { onError: 'skip' } });
    const rows = () => framework.getAgent('scout')!.getContextManager().getAllMessages()
      .map((m) => ({ kind: (m.metadata as { kind?: unknown } | undefined)?.kind, audience: (m.metadata as { audience?: unknown } | undefined)?.audience, system: (m.metadata as { system?: unknown } | undefined)?.system }));
    const errors = () => eventGate.getStatus().policies[0]!.judgeState!.verdicts.error;
    const original = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 3; i++) {
        eventGate.evaluate(chat(`anyone ${i}?`));
        await until(() => errors() === i + 1, `failure ${i + 1} counted`);
      }
    } finally {
      console.error = original;
    }
    const pending = () => (framework as unknown as { pendingRequests: unknown[] }).pendingRequests.length;
    assert.strictEqual(pending(), 0, 'no inference request is queued');
    await framework.runUntilIdle();
    const failing = rows().filter((r) => r.kind === 'gate-judge-failing');
    assert.deepStrictEqual(failing, [{ kind: 'gate-judge-failing', audience: ['scout'], system: true }]);
    const failingId = framework.getAgent('scout')!.getContextManager().getAllMessages().find((m) => (m.metadata as { kind?: unknown } | undefined)?.kind === 'gate-judge-failing')!.id;
    assert.strictEqual(framework.getAgent('scout')!.getContextManager().windowStatusOf(failingId), 'in', 'the row is in the agent\'s window');
    assert.strictEqual(membrane.calls.length, 3, 'the three judge calls, and no turn');
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'WAIT: nothing to answer' }]));
    eventGate.evaluate(chat('and now?'));
    await until(() => eventGate.getStatus().policies[0]!.judgeState!.verdicts.wait === 1, 'the verdict counted');
    await framework.runUntilIdle();
    assert.deepStrictEqual(rows().filter((r) => r.kind === 'gate-judge-answers'), [{ kind: 'gate-judge-answers', audience: ['scout'], system: true }]);
    assert.strictEqual(membrane.calls.length, 4, 'the answer starts no turn');
  });

  it("J22: an agent's latest request holds a row it was built before, or held whole or cut; leaves one it held none of; and a removed row is gone", async (t) => {
    const { framework } = await frameworkWith(t, { config: JUDGED, judge: {} });
    const agent = framework.getAgent('scout')!;
    const cm = agent.getContextManager();
    const note = (agent as unknown as { noteRenderedInjections(result: unknown): void }).noteRenderedInjections.bind(agent);
    const body = (id: string, complete: boolean) => ({ messageId: id, sequence: cm.getMessage(id as never)!.sequence, complete });
    const compiled = (raw: Array<{ messageId: string; sequence: number; complete: boolean }>) => ({
      messages: [],
      provenance: { compileId: 'c', namespace: 'scout', branch: cm.currentBranchRef(), messages: [{ kind: 'raw', bodies: raw }], layout: null },
    });
    const first = cm.addMessage('user', [{ type: 'text', text: 'one' }]);
    assert.strictEqual(agent.rowInLatestRequest(first), 'held', 'no request since the start');
    const second = cm.addMessage('user', [{ type: 'text', text: 'two' }]);
    note(compiled([body(second, true)]));
    assert.strictEqual(agent.rowInLatestRequest(first), 'left', 'a request that held a newer row whole and none of it');
    note(compiled([body(first, false), body(second, true)]));
    assert.strictEqual(agent.rowInLatestRequest(first), 'held', 'a request that held it cut');
    assert.strictEqual(agent.rowInLatestRequest(second), 'held', 'a request that held it whole');
    const third = cm.addMessage('user', [{ type: 'text', text: 'three' }]);
    assert.strictEqual(agent.rowInLatestRequest(third), 'held', 'stored after the newest row the latest request held');
    cm.removeMessage(first);
    assert.strictEqual(agent.rowInLatestRequest(first), 'gone');
  });

  it("J22b: a row in an agent's window that the agent can't read, as in a slot it observes, counts as held", async () => {
    const { Agent } = await import('../src/index.js');
    const branch = { id: 'b', created: 0 };
    const reader = {
      contextManager: { windowStatusOf: () => 'in', getMessage: () => null, currentBranchRef: () => branch },
      latestRequestRows: { branch, rows: new Set<string>(), through: 99 },
    };
    assert.strictEqual(Agent.prototype.rowInLatestRequest.call(reader as never, 'observed' as never), 'held');
  });

  it("tells the judge the agent's pending skip_reply timer", async (t) => {
    const { createMockResponse } = await import('./helpers/mock-membrane.js');
    const { membrane, eventGate } = await frameworkWith(t, { config: JUDGED, judge: {} });
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'WAIT: it wakes itself soon' }]));
    eventGate.armSelfWake('scout', 600);
    eventGate.evaluate(chat('anyone?'));
    await until(() => membrane.calls.length >= 1, 'the judge called the membrane');
    const question = (membrane.calls[0]!.messages.at(-1)!.content[0] as { text: string }).text;
    assert.match(question, /<if_you_wait>\nIf you answer WAIT and nothing new arrives, scout is next woken by:\n- in 10 min: its own skip_reply timer\n<\/if_you_wait>/);
  });

  it("tells the judge the framework's own upcoming wakes, such as one already queued", async (t) => {
    const { createMockResponse } = await import('./helpers/mock-membrane.js');
    const { framework, membrane, eventGate } = await frameworkWith(t, { config: JUDGED, judge: {} });
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'WAIT: a wake is already queued' }]));
    (framework as unknown as { pendingRequests: Array<Record<string, unknown>> }).pendingRequests.push({ agentName: 'scout', reason: 'a queued test wake' });
    eventGate.evaluate(chat('anyone?'));
    await until(() => membrane.calls.length >= 1, 'the judge called the membrane');
    const question = (membrane.calls[0]!.messages.at(-1)!.content[0] as { text: string }).text;
    assert.match(question, /scout is next woken by:\n- [^\n]*: a wake already queued \(a queued test wake\)\n/);
  });

  it("lists a turn a provider wait holds only when the wait has an end", async (t) => {
    const { MembraneError } = await import('@animalabs/membrane');
    const { framework } = await frameworkWith(t, { config: JUDGED, judge: {} });
    const internal = framework as unknown as {
      recordProviderWait(agentName: string, model: string, error: Error): unknown;
      holdForProviderWait(agent: unknown, wait: unknown, requests: unknown[]): boolean;
      upcomingWakesFor(agentName: string): Array<{ at?: number; what: string }>;
      providerAccelerationCooldowns: Map<string, { until: number }>;
      getAgent(name: string): unknown;
    };
    const holdFor = (retryAfterMs: number) => {
      const wait = internal.recordProviderWait('scout', 'test-model', new MembraneError({
        type: 'rate_limit', retryable: true, retryAfterMs, message: 'slow down', rawError: { status: 429 },
      }));
      assert.ok(internal.holdForProviderWait(internal.getAgent('scout'), wait, [{ agentName: 'scout', reason: 'held', source: 'test', timestamp: Date.now() }]));
    };
    holdFor(60_000);
    const [held] = internal.upcomingWakesFor('scout');
    assert.ok(held?.what.includes('a turn held by a provider cooldown'), held?.what);
    assert.ok(Number.isFinite(held!.at));
    holdFor(Number.POSITIVE_INFINITY);
    assert.strictEqual(internal.providerAccelerationCooldowns.get('scout')!.until, Number.POSITIVE_INFINITY, 'premise: now held until released');
    assert.deepStrictEqual(internal.upcomingWakesFor('scout'), []);
  });

  it('enabled: false leaves the judge unwired, and judge rules run as debounces', async (t) => {
    const { membrane, eventGate } = await frameworkWith(t, { config: JUDGED, judge: { enabled: false } });
    assert.ok(eventGate.getStatus().errors.some((e) => e.includes('wires no reply judge')));
    assert.strictEqual(membrane.calls.length, 0);
  });

  it('a judge option of null wires the judge, as leaving it out does', async (t) => {
    const { eventGate } = await frameworkWith(t, { config: JUDGED, judge: null });
    assert.ok(!eventGate.getStatus().errors.some((e) => e.includes('wires no reply judge')));
  });
});

describe('a mention rule ahead of a judge rule, end to end over an MCPL server', () => {
  const FIXTURE = join(import.meta.dirname, 'fixtures/wake-locus-mcpl-server.mjs');
  const GENERAL = 'discord:g1:general';

  it("wakes the agent without the judge once its message is stored; its turn stops the judge deciding the judge rule's earlier batch, which is judged after the turn, and one turn runs", async (t) => {
    const { mkdtempSync, appendFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { AgentFramework } = await import('../src/index.js');
    const { MembraneError } = await import('@animalabs/membrane');
    const { MockMembrane, createMockResponse } = await import('./helpers/mock-membrane.js');
    const dir = mkdtempSync(join(tmpdir(), 'judge-mention-'));
    const commandPath = join(dir, 'commands.txt');
    writeFileSync(commandPath, '');
    const membrane = new MockMembrane();
    const judgeSignals: Array<AbortSignal | undefined> = [];
    (membrane as unknown as { complete: (r: unknown, o?: { signal?: AbortSignal }) => Promise<unknown> }).complete = (_request, options) => {
      judgeSignals.push(options?.signal);
      if (judgeSignals.length > 1) {
        return Promise.resolve({
          content: [{ type: 'text', text: 'WAIT: the turn answered it' }],
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
          details: { usage: { inputTokens: 10, outputTokens: 5 }, model: { actual: 'claude-haiku-5-5' } },
        });
      }
      return new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () =>
          reject(new MembraneError({ type: 'abort', retryable: false, message: 'Request was aborted', rawError: undefined })));
      });
    };
    const framework = await AgentFramework.create({
      storePath: join(dir, 'test.chronicle'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.' }],
      gate: {
        configPath: join(dir, 'gate.json'),
        config: {
          default: 'skip',
          policies: [
            // Rules are read in order: the mention rule, ahead, wakes without the judge.
            { name: 'mentions', match: { tagsAny: ['chat:addressed'] }, behavior: 'always' },
            { name: 'chat', match: { scope: ['mcpl:channel-incoming'] }, behavior: { judge: { debounceMs: 100 } } },
          ],
        },
        judge: {},
      },
      mcplServers: [{
        id: 'discord', command: process.execPath, args: [FIXTURE],
        env: { STATUS_PATH: join(dir, 'status.jsonl'), COMMAND_PATH: commandPath },
      }],
      modules: [],
    });
    t.after(async () => {
      await framework.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    await framework.start();
    const registry = (framework as unknown as { channelRegistry: { listChannelsRaw(): unknown[] } }).channelRegistry;
    await until(() => registry.listChannelsRaw().length >= 2, 'channel registration', 15_000);

    appendFileSync(commandPath, `incoming ${GENERAL} m-1 ambient just chatting\n`);
    await until(() => judgeSignals.length === 1, "the judge to decide the ambient message's batch", 15_000);
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'here' }]));
    appendFileSync(commandPath, `incoming ${GENERAL} m-2 addressed @scout are you around?\n`);
    await until(() => membrane.calls.length >= 1, 'the woken turn', 15_000);
    assert.ok(JSON.stringify(membrane.calls[0]!.messages).includes('are you around?'), 'the turn compiled with the mention in its context');
    assert.strictEqual(judgeSignals[0]!.aborted, true, "the turn stops the judge deciding the earlier batch");
    const gate = (framework as unknown as { eventGate: { getStatus(): { policies: Array<{ judgeState?: { verdicts: { wait: number } } }> } } }).eventGate;
    await until(() => gate.getStatus().policies[1]!.judgeState!.verdicts.wait === 1, 'the batch to be judged after the turn', 15_000);
    assert.strictEqual(judgeSignals.length, 2);
    await framework.runUntilIdle();
    assert.strictEqual(membrane.calls.length, 1, 'one turn');
    assert.strictEqual((framework as unknown as { providerAccelerationCooldowns: Map<string, unknown> }).providerAccelerationCooldowns.size, 0, 'the stopped call arms no hold');
  });
});

describe('a judge that keeps failing tells the agent one time', () => {
  const TWO_RULES: GateConfig = {
    policies: [
      { name: 'ambient', match: { scope: ['mcpl:push-event'], channel: 'c1' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for questions.' } } },
      { name: 'garden', match: { scope: ['mcpl:push-event'], channel: 'c2' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for news.' } } },
    ],
  };
  const kindOf = (row: { metadata?: unknown }): unknown => (row.metadata as { kind?: unknown } | undefined)?.kind;
  const ruleOf = (row: { metadata?: unknown }): unknown => (row.metadata as { policyName?: unknown } | undefined)?.policyName;
  const textOf = (row: { content: unknown }): string => (row.content as Array<{ text: string }>).map((block) => block.text).join('');
  const failingNotices = <T extends { metadata?: unknown }>(rows: T[]): T[] => rows.filter((row) => kindOf(row) === 'gate-judge-failing');
  const answeringNotices = <T extends { metadata?: unknown }>(rows: T[]): T[] => rows.filter((row) => kindOf(row) === 'gate-judge-answers');
  const verdictsOf = (gate: EventGate, rule: string) => gate.getStatus().policies.find((p) => p.name === rule)!.judgeState!.verdicts;
  const THREE_RULES: GateConfig = {
    policies: [
      { name: 'ambient', match: { scope: ['mcpl:push-event'], channel: 'c1' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for questions.' } } },
      { name: 'garden', match: { scope: ['mcpl:push-event'], channel: 'c2' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for news.' } } },
      { name: 'porch', match: { scope: ['mcpl:push-event'], channel: 'c3' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for visitors.' } } },
    ],
  };
  const CHANNEL_OF: Record<string, string> = { ambient: 'c1', garden: 'c2', porch: 'c3' };

  async function quietly<T>(run: () => Promise<T>): Promise<T> {
    const original = console.error;
    console.error = () => {};
    try {
      return await run();
    } finally {
      console.error = original;
    }
  }

  async function failFor(gate: EventGate, judge: ReturnType<typeof scriptedJudge>, rule: string, err: unknown = new Error('400 model not found'), info?: Partial<GateEventInfo>): Promise<void> {
    const before = verdictsOf(gate, rule).error;
    gate.evaluate(chat(`for ${rule}`, { channelId: CHANNEL_OF[rule] ?? 'c1', ...info }));
    await until(() => judge.waiting() === 1, `the judge is asked for ${rule}`);
    judge.fail(err);
    await until(() => verdictsOf(gate, rule).error === before + 1, `the failure of ${rule} counted`);
  }

  async function answerFor(gate: EventGate, judge: ReturnType<typeof scriptedJudge>, rule: string, info?: Partial<GateEventInfo>): Promise<void> {
    const before = verdictsOf(gate, rule).wait;
    gate.evaluate(chat(`for ${rule}`, { channelId: CHANNEL_OF[rule] ?? 'c1', ...info }));
    await until(() => judge.waiting() === 1, `the judge is asked for ${rule}`);
    judge.answer({ reply: false, reason: 'not now' });
    await until(() => verdictsOf(gate, rule).wait === before + 1, `the verdict for ${rule} counted`);
  }

  it('J1: under onError "wake", the third failure in a row writes one notice that names the rule, before that batch wakes the agent, and later failures write none', async () => {
    const judge = scriptedJudge();
    const { gate, messages, wakes, order } = makeGate(writeConfig('j1.json', JUDGED), { judge: judge.fn });
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      assert.strictEqual(failingNotices(messages).length, 0, 'two failures write no notice');
      await failFor(gate, judge, 'ambient');
      await until(() => wakes.length === 3, 'the third batch wakes the agent');
    });
    const notices = failingNotices(messages);
    assert.strictEqual(notices.length, 1);
    assert.strictEqual(ruleOf(notices[0]!), 'ambient');
    assert.strictEqual((notices[0]!.metadata as { system?: unknown }).system, true);
    const text = textOf(notices[0]!);
    assert.ok(text.startsWith('[Gate] '), text);
    assert.ok(text.includes('failed its last 3 requests for the wake rule "ambient"'), text);
    assert.ok(text.includes('wakes you with no judgement'), text);
    assert.ok(text.includes('one time'), text);
    assert.deepStrictEqual(order.slice(-2), ['notice', 'wake'], 'the notice is written before the third batch wakes the agent');
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
    });
    assert.strictEqual(failingNotices(messages).length, 1, 'a fourth and a fifth failure write no notice');
    gate.dispose();
  });

  it("J2: the notice gives the failure in gate_status's words, never the provider's, whatever failed third", async () => {
    const SENTINEL = 'zz-provider-words-9c1e';
    const failures: Array<[unknown, string]> = [
      [new Error(`400 ${SENTINEL}`), 'the call failed'],
      [new MembraneError({ type: 'server', retryable: true, httpStatus: 529, message: `Overloaded: ${SENTINEL}`, rawError: undefined }), 'the model call failed (server, HTTP 529)'],
      [new JudgeFailure("the judge's answer held no verdict", `text: ${SENTINEL}`), "the judge's answer held no verdict"],
    ];
    for (const [third, words] of failures) {
      const judge = scriptedJudge();
      const { gate, messages } = makeGate(writeConfig('j2.json', JUDGED), { judge: judge.fn });
      await quietly(async () => {
        await failFor(gate, judge, 'ambient', new Error(`400 ${SENTINEL}`));
        await failFor(gate, judge, 'ambient', new Error(`400 ${SENTINEL}`));
        await failFor(gate, judge, 'ambient', third);
      });
      const text = textOf(failingNotices(messages)[0]!);
      assert.ok(text.includes(`(the newest: ${words})`), text);
      assert.ok(text.includes(`(the newest: ${gate.getStatus().policies[0]!.judgeState!.last!.reason})`), 'the words that gate_status gives');
      assert.ok(!JSON.stringify(messages).includes(SENTINEL), JSON.stringify(messages));
      gate.dispose();
    }
  });

  it('J3: under onError "skip", the third failure writes one notice and wakes nobody', async () => {
    const judge = scriptedJudge();
    const { gate, messages, wakes } = makeGate(writeConfig('j3.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip' });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
    });
    await sleep(20);
    const notices = failingNotices(messages);
    assert.strictEqual(notices.length, 1);
    assert.ok(textOf(notices[0]!).includes("batches don't wake you"), textOf(notices[0]!));
    assert.strictEqual(wakes.length, 0);
    gate.dispose();
  });

  it('J4: a verdict for the named rule writes one notice that the judge answers again, with no wake, and three more failures write a new failing notice', async () => {
    const judge = scriptedJudge();
    const { gate, messages, wakes } = makeGate(writeConfig('j4.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip' });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      await answerFor(gate, judge, 'ambient');
    });
    await sleep(20);
    const answered = answeringNotices(messages);
    assert.strictEqual(answered.length, 1);
    assert.strictEqual(ruleOf(answered[0]!), 'ambient');
    assert.ok(textOf(answered[0]!).includes('answers again for the wake rule "ambient"'), textOf(answered[0]!));
    assert.strictEqual(wakes.length, 0, 'neither notice wakes the agent');
    await quietly(async () => {
      await answerFor(gate, judge, 'ambient');
    });
    assert.strictEqual(answeringNotices(messages).length, 1, 'a second verdict writes no second notice');
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
    });
    assert.strictEqual(failingNotices(messages).length, 2, 'a new streak writes a new failing notice');
    gate.dispose();
  });

  it("J5: a rule whose judge fails each time is named, though another rule's judge answers in between", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j5.json', TWO_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) {
        await failFor(gate, judge, 'ambient');
        await answerFor(gate, judge, 'garden');
      }
    });
    const notices = failingNotices(messages);
    assert.strictEqual(notices.length, 1);
    assert.strictEqual(ruleOf(notices[0]!), 'ambient');
    assert.strictEqual(answeringNotices(messages).length, 0, "the other rule's verdicts write no notice");
    const errors = gate.getStatus().errors.filter((e) => e.includes('reply judge has failed'));
    assert.strictEqual(errors.length, 1, JSON.stringify(errors));
    assert.ok(errors[0]!.includes('"ambient"'), errors[0]);
    gate.dispose();
  });

  it('J6: two rules that both fail write one failing notice, and one notice that the judge answers again', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j6.json', TWO_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(failingNotices(messages).map(textOf).map((t) => t.includes('for the wake rule "ambient"')), [true]);
    await quietly(async () => {
      await answerFor(gate, judge, 'ambient');
      await answerFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(answeringNotices(messages).map(textOf), ['[Gate] The reply judge answers again for the wake rule "ambient".']);
    assert.strictEqual(failingNotices(messages).length, 1);
    gate.dispose();
  });

  it("J6b: two rules that fail in turn write the gate's notice, which names both, and one verdict for either ends it", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j6b.json', TWO_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) {
        await failFor(gate, judge, 'ambient');
        await failFor(gate, judge, 'garden');
      }
    });
    assert.deepStrictEqual(failingNotices(messages).map(textOf).map((t) => t.includes('failed its last 3 requests, for the wake rules "ambient" and "garden"')), [true]);
    await quietly(async () => {
      await answerFor(gate, judge, 'garden');
      await answerFor(gate, judge, 'ambient');
    });
    assert.deepStrictEqual(answeringNotices(messages).map(textOf), ['[Gate] The reply judge answers again.']);
    gate.dispose();
  });

  it('J7: after the named rule answers, the next failure of another rule that has failed 3 times in a row names that rule', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j7.json', TWO_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
      await answerFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['ambient', 'garden']);
    assert.ok(textOf(failingNotices(messages)[0]!).includes('for the wake rule "ambient"'), textOf(failingNotices(messages)[0]!));
    assert.ok(textOf(failingNotices(messages)[1]!).includes('failed its last 4 requests for the wake rule "garden"'), textOf(failingNotices(messages)[1]!));
    gate.dispose();
  });

  it("J7b: a rule removed by a listener of its third failure's trace is not named", async () => {
    const judge = scriptedJudge();
    let failures = 0;
    let gateRef: EventGate | undefined;
    const { gate, messages } = makeGate(writeConfig('j7b.json', TWO_RULES), {
      judge: judge.fn,
      onTrace: (e) => {
        if (e.type === 'gate:judge-verdict' && e.policyName === 'ambient' && e.verdict === 'error' && ++failures === 3) gateRef!.removePolicy('ambient');
      },
    });
    gateRef = gate;
    await quietly(async () => {
      for (let i = 0; i < 3; i++) {
        gate.evaluate(chat(`a${i}`, { channelId: 'c1' }));
        await until(() => judge.waiting() === 1, 'the judge is asked');
        judge.fail(new Error('400 model not found'));
        await until(() => failures === i + 1, 'the failure traced');
      }
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['garden']);
    gate.dispose();
  });

  it('J7c: a rule removed by a listener of its failing notice\'s write leaves no notice open', async () => {
    const judge = scriptedJudge();
    let gateRef: EventGate | undefined;
    const { gate, messages } = makeGate(writeConfig('j7c.json', TWO_RULES), {
      judge: judge.fn,
      onWrite: (m) => {
        if ((m as { kind?: unknown; policyName?: unknown } | undefined)?.kind === 'gate-judge-failing' && (m as { policyName?: unknown }).policyName === 'ambient') gateRef!.removePolicy('ambient');
      },
    });
    gateRef = gate;
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      gate.evaluate(chat('third', { channelId: 'c1' }));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.fail(new Error('400 model not found'));
      await until(() => failingNotices(messages).length === 1, 'the notice is written');
      assert.ok(!gate.getStatus().policies.some((p) => p.name === 'ambient'), 'premise: the write removed the rule');
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['ambient', 'garden']);
    gate.dispose();
  });

  it('J1b: for an event that is not in context, the notice comes before the batch\'s row', async () => {
    const judge = scriptedJudge();
    const config: GateConfig = { policies: [{ name: 'ambient', match: { scope: ['test:quoted'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for questions.' } } }] };
    const { gate, order } = makeGate(writeConfig('j1b.json', config), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { eventType: 'test:quoted' });
    });
    assert.deepStrictEqual(order.slice(-3), ['notice', 'row', 'wake']);
    gate.dispose();
  });

  it('J15: two agents and two rules that both fail: each agent gets one notice that names its rule, and an answer goes to the agent told of that rule', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j15.json', TWO_RULES), { judge: judge.fn, agents: ['agent', 'scout'] });
    const forAgent = { recipients: ['agent'] };
    const forScout = { recipients: ['scout'] };
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, forAgent);
      await answerFor(gate, judge, 'garden', forScout);
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden', undefined, forScout);
      await failFor(gate, judge, 'garden', undefined, forAgent);
      await failFor(gate, judge, 'ambient', undefined, forScout);
    });
    assert.deepStrictEqual(failingNotices(messages).map((m) => [ruleOf(m), m.audience]), [['ambient', ['agent']], ['garden', ['scout']]]);
    await quietly(async () => {
      await answerFor(gate, judge, 'ambient', forAgent);
      await failFor(gate, judge, 'garden', undefined, forScout);
    });
    assert.deepStrictEqual(answeringNotices(messages).map((m) => [ruleOf(m), m.audience]), [['ambient', ['agent']]]);
    assert.strictEqual(failingNotices(messages).length, 2, "scout's notice stays open");
    await quietly(() => answerFor(gate, judge, 'garden', forScout));
    assert.deepStrictEqual(answeringNotices(messages).map((m) => [ruleOf(m), m.audience]), [['ambient', ['agent']], ['garden', ['scout']]]);
    gate.dispose();
  });

  it("J15d: a second agent that a rule's first failure reaches, in the gate's run of failures, gets the gate's notice, which a verdict for any rule ends", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j15d.json', TWO_RULES), { judge: judge.fn, agents: ['agent', 'scout'] });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { recipients: ['agent'] });
      await failFor(gate, judge, 'garden', undefined, { recipients: ['scout'] });
    });
    assert.deepStrictEqual(failingNotices(messages).map((m) => [ruleOf(m), m.audience]), [['ambient', ['agent']], ['garden', ['scout']]]);
    assert.ok(textOf(failingNotices(messages)[1]!).includes('failed its last 4 requests, for the wake rules "ambient" and "garden"'), textOf(failingNotices(messages)[1]!));
    await quietly(() => answerFor(gate, judge, 'ambient', { recipients: ['agent'] }));
    assert.deepStrictEqual(answeringNotices(messages).map((m) => [textOf(m), m.audience]), [
      ['[Gate] The reply judge answers again for the wake rule "ambient".', ['agent']],
      ['[Gate] The reply judge answers again.', ['scout']],
    ]);
    gate.dispose();
  });

  it('J15c: an agent that is gone is no longer told, so an agent of its name that comes later is told', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j15c.json', JUDGED), { judge: judge.fn, agents: ['agent', 'scout'] });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { recipients: ['scout'] });
      gate.agentGone('scout');
      await failFor(gate, judge, 'ambient', undefined, { recipients: ['scout'] });
    });
    assert.deepStrictEqual(failingNotices(messages).map((m) => m.audience), [['scout'], ['scout']]);
    gate.dispose();
  });

  it('J15b: a batch whose events name no agent tells only the agents that have no open notice', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j15b.json', TWO_RULES), { judge: judge.fn, agents: ['agent', 'scout'] });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { recipients: ['agent'] });
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(failingNotices(messages).map((m) => [ruleOf(m), m.audience]), [['ambient', ['agent']], ['garden', ['scout']]]);
    gate.dispose();
  });

  it("J16: three rules whose judge fails, with batches in turn: the third failure writes one notice that names the three, gate_status has one note, and a verdict for any of them ends it", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j16.json', THREE_RULES), { judge: judge.fn });
    const notes = () => gate.getStatus().errors.filter((e) => e.includes('reply judge has failed'));
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'garden');
      assert.strictEqual(failingNotices(messages).length, 0);
      await failFor(gate, judge, 'porch');
      for (let i = 0; i < 3; i++) for (const rule of ['ambient', 'garden', 'porch']) await failFor(gate, judge, rule);
    });
    assert.strictEqual(failingNotices(messages).length, 1);
    assert.ok(textOf(failingNotices(messages)[0]!).includes('failed its last 3 requests, for the wake rules "ambient", "garden" and "porch"'), textOf(failingNotices(messages)[0]!));
    assert.deepStrictEqual(notes().length, 1, notes().join('\n'));
    assert.ok(notes()[0]!.includes('failed its last 12 requests, for the rules "ambient", "garden" and "porch"'), notes()[0]);
    await quietly(() => answerFor(gate, judge, 'garden'));
    assert.deepStrictEqual(answeringNotices(messages).map(textOf), ['[Gate] The reply judge answers again.']);
    gate.dispose();
  });

  it("J17: one rule whose judge fails three times in a row, beside a rule whose judge answers, is named alone, and the other rule's verdict doesn't end its notice", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j17.json', TWO_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      await answerFor(gate, judge, 'garden');
    });
    assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['ambient']);
    assert.ok(textOf(failingNotices(messages)[0]!).includes('failed its last 3 requests for the wake rule "ambient"'));
    assert.strictEqual(answeringNotices(messages).length, 0);
    gate.dispose();
  });

  it("J18: after the gate's notice is over, a rule that has failed 3 times or more is named at its next failure", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j18.json', THREE_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (const rule of ['ambient', 'garden', 'ambient', 'garden', 'ambient']) await failFor(gate, judge, rule);
      await answerFor(gate, judge, 'porch');
      await failFor(gate, judge, 'ambient');
    });
    assert.deepStrictEqual(failingNotices(messages).map((m) => textOf(m).includes('for the wake rules') ? 'gate' : ruleOf(m)), ['gate', 'ambient']);
    assert.ok(textOf(failingNotices(messages)[1]!).includes('failed its last 4 requests for the wake rule "ambient"'), textOf(failingNotices(messages)[1]!));
    gate.dispose();
  });

  it("J20: a notice that compression took out of the agent's request, or that an undo removed, is written anew at the next failure, one time", async () => {
    for (const how of ['left', 'gone'] as const) {
      const judge = scriptedJudge();
      const fallen = new Set<string>();
      const { gate, messages } = makeGate(writeConfig(`j20-${how}.json`, JUDGED), { judge: judge.fn, rowStands: (_agent, id) => (fallen.has(id) ? how : 'held') });
      await quietly(async () => {
        for (let i = 0; i < 4; i++) await failFor(gate, judge, 'ambient');
        assert.strictEqual(failingNotices(messages).length, 1, 'held: told');
        fallen.add(failingNotices(messages)[0]!.id);
        for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      });
      assert.strictEqual(failingNotices(messages).length, 2, `${how}: one new notice, and none after it`);
      assert.ok(textOf(failingNotices(messages)[1]!).includes('failed its last 5 requests'), textOf(failingNotices(messages)[1]!));
      await quietly(() => answerFor(gate, judge, 'ambient'));
      assert.strictEqual(answeringNotices(messages).length, 1, `${how}: one answer`);
      gate.dispose();
    }
  });

  it('J20b: "answers again" reaches an agent whose notice compression took out, and not one whose notice was removed', async () => {
    for (const [how, answers] of [['left', 1], ['gone', 0]] as const) {
      const judge = scriptedJudge();
      let fallen: string | undefined;
      const { gate, messages } = makeGate(writeConfig(`j20b-${how}.json`, JUDGED), { judge: judge.fn, judgeOnError: 'skip', rowStands: (_agent, id) => (id === fallen ? how : 'held') });
      await quietly(async () => {
        for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
        fallen = failingNotices(messages)[0]!.id;
        await answerFor(gate, judge, 'ambient');
      });
      assert.strictEqual(answeringNotices(messages).length, answers, how);
      gate.dispose();
    }
  });

  it("J21: a failing batch for an agent that doesn't read the slot tells the agents that the host stamps the notice for, and their own failing batch writes no second notice", async () => {
    const judge = scriptedJudge();
    const readersOf = (audience: readonly string[] | undefined) => (audience && audience.some((name) => name !== 'fork') ? audience.filter((name) => name !== 'fork') : ['agent']);
    const { gate, messages } = makeGate(writeConfig('j21.json', JUDGED), { judge: judge.fn, agents: ['agent', 'fork'], readersOf });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { recipients: ['fork'] });
      await failFor(gate, judge, 'ambient', undefined, { recipients: ['agent'] });
    });
    assert.deepStrictEqual(failingNotices(messages).map((m) => m.audience), [['agent']]);
    gate.dispose();
  });

  it("J7d: a listener of a failure's trace that changes the rule doesn't make the failure end the gate's notice", async () => {
    const judge = scriptedJudge();
    let gateRef: EventGate | undefined;
    let change = false;
    const { gate, messages } = makeGate(writeConfig('j7d.json', TWO_RULES), {
      judge: judge.fn,
      onTrace: (e) => {
        if (change && e.type === 'gate:judge-verdict' && e.verdict === 'error') {
          change = false;
          gateRef!.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'], channel: 'c1' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
        }
      },
    });
    gateRef = gate;
    await quietly(async () => {
      for (const rule of ['ambient', 'garden', 'garden']) await failFor(gate, judge, rule);
      change = true;
      gate.evaluate(chat('changed under it', { channelId: 'c1' }));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      judge.fail(new Error('400 model not found'));
      await until(() => !change, 'the listener changed the rule');
      await sleep(20);
    });
    assert.strictEqual(answeringNotices(messages).length, 0);
    gate.dispose();
  });

  it("J12e: a host whose readersOf throws still gets the failing batch delivered", async () => {
    const judge = scriptedJudge();
    const { gate, wakes } = makeGate(writeConfig('j12e.json', JUDGED), { judge: judge.fn, readersOf: () => { throw new Error('no registry'); } });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      await until(() => wakes.length === 3, 'each failed batch wakes the agent');
    });
    gate.dispose();
  });

  it('J8: two failures, a verdict and two failures write no notice', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j8.json', JUDGED), { judge: judge.fn });
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      await answerFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
    });
    assert.strictEqual(failingNotices(messages).length + answeringNotices(messages).length, 0);
    assert.ok(!gate.getStatus().errors.some((e) => e.includes('reply judge has failed')));
    gate.dispose();
  });

  it('J9: a call that a provider hold kept from being made, and a judgement that a turn stopped, neither count nor end a streak', async () => {
    const refusal = Object.assign(new Error('provider calls are held'), { providerAdmission: 'deferred' as const });
    let hold = false;
    const judge = scriptedJudge();
    const held = makeGate(writeConfig('j9a.json', JUDGED), { judge: (request) => (hold ? Promise.reject(refusal) : judge.fn(request)) });
    await quietly(async () => {
      await failFor(held.gate, judge, 'ambient');
      await failFor(held.gate, judge, 'ambient');
      hold = true;
      held.gate.evaluate(chat('held'));
      await until(() => held.wakes.length === 3, 'the held call wakes the agent by onError');
      hold = false;
      assert.strictEqual(failingNotices(held.messages).length, 0, 'a call that was not made is no third failure');
      await failFor(held.gate, judge, 'ambient');
    });
    assert.ok(textOf(failingNotices(held.messages)[0]!).includes('failed its last 3 requests'), 'nor did it end the streak');
    held.gate.dispose();

    const judged = scriptedJudge();
    const stopped = makeGate(writeConfig('j9b.json', JUDGED), { judge: judged.fn, residents: ['agent'] });
    await quietly(async () => {
      await failFor(stopped.gate, judged, 'ambient');
      await failFor(stopped.gate, judged, 'ambient');
      stopped.gate.evaluate(chat('stopped'));
      await until(() => judged.waiting() === 1, 'the judge is asked');
      stopped.gate.onInferenceStarted('agent');
      judged.fail(new Error('aborted'));
      stopped.gate.onInferenceEnded('agent');
      await until(() => judged.waiting() === 1, 'the batch is judged again after the turn');
      assert.strictEqual(verdictsOf(stopped.gate, 'ambient').error, 2, 'the stopped judgement counted nothing');
      assert.strictEqual(failingNotices(stopped.messages).length, 0);
      judged.fail(new Error('400 model not found'));
      await until(() => verdictsOf(stopped.gate, 'ambient').error === 3, 'the third failure counted');
    });
    assert.ok(textOf(failingNotices(stopped.messages)[0]!).includes('failed its last 3 requests'), 'nor did it end the streak');
    stopped.gate.dispose();
  });

  it('J10c: a judge call that was out when its rule changed counts for nothing', async () => {
    const judge = scriptedJudge();
    const { gate, messages, traces } = makeGate(writeConfig('j10c.json', JUDGED), { judge: judge.fn });
    const settled = () => traces.filter((t) => t.type === 'gate:judge-verdict').length;
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      gate.evaluate(chat('in flight'));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
      const before = settled();
      judge.fail(new Error('400 model not found'));
      await until(() => settled() === before + 1, 'the old call settled');
      assert.deepStrictEqual(verdictsOf(gate, 'ambient'), { reply: 0, wait: 0, error: 2 }, 'the old call counted no verdict');
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      assert.strictEqual(failingNotices(messages).length, 0, 'two failures under the new behavior write no notice');
      await failFor(gate, judge, 'ambient');
    });
    assert.strictEqual(failingNotices(messages).length, 1);
    assert.ok(textOf(failingNotices(messages)[0]!).includes('failed its last 3 requests'), textOf(failingNotices(messages)[0]!));
    gate.dispose();
  });

  it('J10d: a call that was out when its rule was removed counts for nothing in a rule of that name added with another judge', async () => {
    const judge = scriptedJudge();
    const { gate, traces } = makeGate(writeConfig('j10d.json', JUDGED), { judge: judge.fn });
    const settled = () => traces.filter((t) => t.type === 'gate:judge-verdict').length;
    await quietly(async () => {
      gate.evaluate(chat('in flight'));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      gate.removePolicy('ambient');
      gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
      judge.fail(new Error('400 model not found'));
      await until(() => settled() === 1, 'the old call settled');
    });
    const status = gate.getStatus().policies.find((p) => p.name === 'ambient')!.judgeState!;
    assert.deepStrictEqual(status.verdicts, { reply: 0, wait: 0, error: 0 });
    assert.strictEqual(status.last, undefined);
    gate.dispose();
  });

  it('J10e: a batch that a change of its rule sends to the old judge counts for nothing', async () => {
    const judge = scriptedJudge();
    const { gate, messages, traces } = makeGate(writeConfig('j10e.json', JUDGED), { judge: judge.fn });
    const settled = () => traces.filter((t) => t.type === 'gate:judge-verdict').length;
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      gate.evaluate(chat('waiting out its quiet period'));
      gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
      await until(() => judge.waiting() === 1, 'the change sends the batch to the judge');
      assert.strictEqual(judge.requests[judge.requests.length - 1]!.instructions, 'Wake me for questions.', 'premise: the old judge');
      judge.fail(new Error('400 model not found'));
      await until(() => settled() === 3, 'the old judge failed');
      assert.strictEqual(verdictsOf(gate, 'ambient').error, 2);
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      assert.strictEqual(failingNotices(messages).length, 0, 'two failures under the new judge write no notice');
    });
    gate.dispose();
  });

  it('J10f: the judge of a second rule that shares a name counts, and its failures are told', async () => {
    const judge = scriptedJudge();
    const config: GateConfig = {
      policies: [
        { name: 'ambient', match: { scope: ['mcpl:push-event'], channel: 'c1' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for questions.' } } },
        { name: 'ambient', match: { scope: ['mcpl:push-event'], channel: 'c2' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for news.' } } },
      ],
    };
    const { gate, messages } = makeGate(writeConfig('j10f.json', config), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { channelId: 'c2' });
    });
    assert.strictEqual(judge.requests[0]!.instructions, 'Wake me for news.', 'premise: the second rule judged');
    assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['ambient']);
    gate.dispose();
  });

  it("J10g: the gate's notice ends with no second notice when each rule it names is removed, and a new run tells again", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j10g.json', THREE_RULES), { judge: judge.fn });
    await quietly(async () => {
      for (const rule of ['ambient', 'garden', 'ambient']) await failFor(gate, judge, rule);
      assert.strictEqual(failingNotices(messages).length, 1, "the gate's notice");
      gate.removePolicy('ambient');
      gate.removePolicy('garden');
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'porch');
    });
    assert.strictEqual(failingNotices(messages).length, 2);
    assert.ok(textOf(failingNotices(messages)[1]!).includes('failed its last 3 requests for the wake rule "porch"'), textOf(failingNotices(messages)[1]!));
    assert.strictEqual(answeringNotices(messages).length, 0);
    gate.dispose();
  });

  it('J10: when the named rule is removed, or its behavior changes, no notice says that the judge answers, and the next rule to fail 3 times in a row is named', async () => {
    for (const how of ['removed', 'changed'] as const) {
      const judge = scriptedJudge();
      const { gate, messages } = makeGate(writeConfig(`j10-${how}.json`, TWO_RULES), { judge: judge.fn });
      await quietly(async () => {
        for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      });
      assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['ambient'], how);
      if (how === 'removed') assert.strictEqual(gate.removePolicy('ambient'), true);
      else gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'], channel: 'c1' }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
      await quietly(async () => {
        for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
      });
      assert.strictEqual(answeringNotices(messages).length, 0, how);
      assert.deepStrictEqual(failingNotices(messages).map(ruleOf), ['ambient', 'garden'], how);
      gate.dispose();
    }
  });

  it('J10b: a rule whose behavior changed counts its failures in a row afresh', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j10b.json', JUDGED), { judge: judge.fn });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      gate.addPolicy({ name: 'ambient', match: { scope: ['mcpl:push-event'] }, behavior: { judge: { debounceMs: 100, instructions: 'Wake me for jokes.' } } });
      await failFor(gate, judge, 'ambient');
      assert.strictEqual(failingNotices(messages).length, 1, 'one failure after the change writes no notice');
      assert.ok(!gate.getStatus().errors.some((e) => e.includes('reply judge has failed')), 'and gate_status has no note');
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
    });
    assert.strictEqual(failingNotices(messages).length, 2, 'the third failure after the change writes a new notice');
    assert.ok(textOf(failingNotices(messages)[1]!).includes('failed its last 3 requests'), textOf(failingNotices(messages)[1]!));
    gate.dispose();
  });

  it("J11: gate_status's errors hold a note while the gate's run of failures is 3 or more, and a note for a rule with 3 failures of its own that the run's note doesn't name", async () => {
    const judge = scriptedJudge();
    const { gate } = makeGate(writeConfig('j11.json', TWO_RULES), { judge: judge.fn });
    const notes = () => gate.getStatus().errors.filter((e) => e.includes('reply judge has failed'));
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      assert.strictEqual(notes().length, 0, 'two failures: no note');
      await failFor(gate, judge, 'ambient');
      assert.strictEqual(notes().length, 1, 'three failures: a note');
      assert.ok(notes()[0]!.includes('failed its last 3 requests for the rule "ambient" (the newest: the call failed)'), notes()[0]);
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'garden');
      assert.deepStrictEqual(notes().length, 1, "one note for the gate's run");
      assert.ok(notes()[0]!.includes('failed its last 6 requests, for the rules "ambient" and "garden"'), notes()[0]);
      await answerFor(gate, judge, 'ambient');
      assert.strictEqual(notes().length, 1, "a verdict ends the run's note and its rule's");
      assert.ok(notes()[0]!.includes('failed its last 3 requests for the rule "garden"'), notes()[0]);
    });
    gate.dispose();
  });

  it("J12: the gate gives each notice the audience that the failing batch's events name", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j12.json', JUDGED), { judge: judge.fn, agents: ['agent', 'scout'], judgeOnError: 'skip' });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { recipients: ['scout'] });
      await answerFor(gate, judge, 'ambient');
    });
    assert.deepStrictEqual(failingNotices(messages)[0]!.audience, ['scout']);
    assert.deepStrictEqual(answeringNotices(messages)[0]!.audience, ['scout']);
    gate.dispose();
  });

  it("J12b: under onError \"skip\", a batch that queued behind the failing one adds nobody to the notice's audience", async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j12b.json', JUDGED), { judge: judge.fn, agents: ['agent', 'scout'], judgeOnError: 'skip' });
    await quietly(async () => {
      await failFor(gate, judge, 'ambient', undefined, { recipients: ['scout'] });
      await failFor(gate, judge, 'ambient', undefined, { recipients: ['scout'] });
      gate.evaluate(chat('third', { recipients: ['scout'] }));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      gate.evaluate(chat('queued', { recipients: ['agent'] }));
      await until(() => gate.getStatus().policies[0]!.judgeState!.pendingCount === 0, 'the queued batch waits behind the judge');
      judge.fail(new Error('400 model not found'));
      await until(() => verdictsOf(gate, 'ambient').error === 3, 'the third failure counted');
      await until(() => judge.waiting() === 1, 'the queued batch goes to the judge next');
      assert.ok(JSON.stringify(judge.requests[judge.requests.length - 1]!.events).includes('queued'), 'premise: the queued event was behind the failed batch');
    });
    assert.deepStrictEqual(failingNotices(messages)[0]!.audience, ['scout']);
    gate.dispose();
  });

  it("J12c: a recipient whose event's channel is held when the judge fails is left out of the notice's audience", async () => {
    const judge = scriptedJudge();
    let held = false;
    const { gate, messages } = makeGate(writeConfig('j12c.json', JUDGED), { judge: judge.fn, agents: ['agent', 'scout'], judgeOnError: 'skip', isHeld: (_server, channel) => held && channel === 'c9' });
    await quietly(async () => {
      await failFor(gate, judge, 'ambient', undefined, { recipients: ['agent'] });
      await failFor(gate, judge, 'ambient', undefined, { recipients: ['agent'] });
      gate.evaluate(chat('open', { recipients: ['agent'] }));
      gate.evaluate(chat('tuned out', { channelId: 'c9', recipients: ['scout'] }));
      await until(() => judge.waiting() === 1, 'the judge is asked for both');
      assert.ok(JSON.stringify(judge.requests[judge.requests.length - 1]!.events).includes('tuned out'), 'premise: the event of c9 is in the judged batch');
      held = true;
      judge.fail(new Error('400 model not found'));
      await until(() => verdictsOf(gate, 'ambient').error === 3, 'the third failure counted');
    });
    assert.deepStrictEqual(failingNotices(messages)[0]!.audience, ['agent']);
    gate.dispose();
  });

  it('J12d: a failing batch that reaches nobody writes no notice, and the next failure that reaches someone does', async () => {
    const judge = scriptedJudge();
    let held = true;
    const { gate, messages } = makeGate(writeConfig('j12d.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip', isHeld: (_server, channel) => held && channel === 'c9' });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient', undefined, { channelId: 'c9' });
      assert.strictEqual(failingNotices(messages).length, 0, 'a batch whose events are all held reaches nobody');
      await failFor(gate, judge, 'ambient', undefined, { channelId: 'c1', recipients: [] });
      assert.strictEqual(failingNotices(messages).length, 0, 'nor does a batch whose events name no recipient');
      held = false;
      await failFor(gate, judge, 'ambient', undefined, { channelId: 'c9' });
    });
    assert.strictEqual(failingNotices(messages).length, 1);
    assert.ok(textOf(failingNotices(messages)[0]!).includes('failed its last 5 requests'), textOf(failingNotices(messages)[0]!));
    gate.dispose();
  });

  it('J13: a notice that the store refuses is logged, and the next failure writes it', async () => {
    const judge = scriptedJudge();
    let refuse = true;
    const { gate, messages } = makeGate(writeConfig('j13.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip', refuseWrite: () => refuse });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      assert.strictEqual(messages.length, 0);
      assert.ok(logged.some((line) => line.includes('the store refused the write') && line.includes('notice')), JSON.stringify(logged));
      refuse = false;
      await failFor(gate, judge, 'ambient');
    } finally {
      console.error = original;
    }
    assert.strictEqual(failingNotices(messages).length, 1);
    assert.ok(textOf(failingNotices(messages)[0]!).includes('failed its last 4 requests'), textOf(failingNotices(messages)[0]!));
    gate.dispose();
  });

  it('J13b: an "answers again" notice that the store refuses is logged, and the judge\'s next answer for the rule writes it', async () => {
    const judge = scriptedJudge();
    let refuse = false;
    const { gate, messages } = makeGate(writeConfig('j13b.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip', refuseWrite: () => refuse });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      for (let i = 0; i < 3; i++) await failFor(gate, judge, 'ambient');
      refuse = true;
      await answerFor(gate, judge, 'ambient');
      assert.strictEqual(answeringNotices(messages).length, 0);
      refuse = false;
      await answerFor(gate, judge, 'ambient');
    } finally {
      console.error = original;
    }
    assert.strictEqual(logged.filter((line) => line.includes('the notice that its reply judge answers again may not have been written')).length, 1, logged.join('\n'));
    assert.strictEqual(answeringNotices(messages).length, 1);
    gate.dispose();
  });

  it('J14: a gate that is disposed writes no notice', async () => {
    const judge = scriptedJudge();
    const { gate, messages } = makeGate(writeConfig('j14.json', JUDGED), { judge: judge.fn, judgeOnError: 'skip' });
    await quietly(async () => {
      await failFor(gate, judge, 'ambient');
      await failFor(gate, judge, 'ambient');
      gate.evaluate(chat('last'));
      await until(() => judge.waiting() === 1, 'the judge is asked');
      gate.dispose();
      judge.fail(new Error('400 model not found'));
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    });
    assert.strictEqual(messages.length, 0);
  });
});
