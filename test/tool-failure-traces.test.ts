/**
 * A tool the model calls whose answer is a failure is traced as `tool:failed`
 * with its error, not as `tool:completed` (#388): a module's tool, whether it
 * marks the answer an error, only says it didn't succeed, or throws, and the
 * framework's own `sleep`. mcpl-iserror-failure.test.ts has the tools that
 * need an MCPL server.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentFramework } from '../src/index.js';
import type { Module, ToolResult } from '../src/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

type Trace = { type: string; [key: string]: unknown };

const ANSWERS: Record<string, () => unknown> = {
  marked: () => ({ success: false, isError: true, error: 'no such row' }),
  unmarked: () => ({ success: false, error: 'no such row' }),
  onlyMarked: () => ({ success: true, isError: true, error: 'half done' }),
  noWords: () => ({ success: false, isError: true }),
  throws: () => { throw new Error('the module broke'); },
  works: () => ({ success: true, data: 'a row' }),
  // The shape of an answer that says neither way: it was never a failure.
  unsaid: () => ({ data: 'a row' }),
};

const probe: Module = {
  name: 'probe',
  async start() {},
  async stop() {},
  getTools: () => [{ name: 'ask', description: 'Answer as asked.', inputSchema: { type: 'object', properties: { as: { type: 'string' } }, required: ['as'] } }],
  handleToolCall: async (call) => ANSWERS[(call.input as { as: string }).as]!() as ToolResult,
  onProcess: async () => ({}),
};

describe('the trace of a tool call whose answer is a failure', () => {
  let dir: string;
  let framework: AgentFramework;
  let traces: Trace[];
  /** The result the last call `ended` dispatched gave the agent. */
  let result: ToolResult;

  beforeEach(async () => {
    traces = [];
    dir = mkdtempSync(join(tmpdir(), 'tool-failure-traces-'));
    framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: new MockMembrane().asMembrane(),
      agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test' }],
      modules: [probe],
      gate: { config: { policies: [], default: 'always' }, configPath: join(dir, 'gate.json') },
    });
    framework.onTrace((event) => { traces.push(event as unknown as Trace); });
    await framework.start();
  });

  afterEach(async () => {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Dispatch `name` as the model's call is, wait for its result, and give
   *  the traces that say how the call ended. */
  async function ended(name: string, input: unknown) {
    const internals = framework as unknown as {
      pushEvent(event: unknown): void;
      dispatchToolCall(agent: string, call: unknown): void;
    };
    const original = internals.pushEvent;
    try {
      result = await new Promise<ToolResult>((resolve) => {
        internals.pushEvent = (event) => {
          const e = event as { type: string; callId?: string; result?: ToolResult };
          if (e.type === 'tool-result' && e.callId === 'call') resolve(e.result!);
          else original.call(internals, event);
        };
        internals.dispatchToolCall('agent', { id: 'call', name, input });
      });
    } finally {
      internals.pushEvent = original;
    }
    const ends = traces.filter((t) => t.callId === 'call' && (t.type === 'tool:completed' || t.type === 'tool:failed'));
    for (const end of ends) assert.equal(typeof end.durationMs, 'number', 'the trace says how long the call took');
    return ends.map(({ type, module, tool, error }) => ({ type, module, tool, ...(error !== undefined ? { error } : {}) }));
  }

  // Each with the trace's error, and the result the agent still gets.
  for (const [as, error, given] of [
    ['marked', 'no such row', { success: false, isError: true, error: 'no such row' }],
    ['unmarked', 'no such row', { success: false, error: 'no such row' }],
    ['onlyMarked', 'half done', { success: true, isError: true, error: 'half done' }],
    ['noWords', 'tool returned an error', { success: false, isError: true }],
    ['throws', 'the module broke', { success: false, isError: true, error: 'the module broke' }],
  ] as const) {
    it(`a module tool's failure (${as}) is traced as tool:failed`, async () => {
      assert.deepEqual(await ended('probe--ask', { as }), [{ type: 'tool:failed', module: 'probe', tool: 'probe--ask', error }]);
      assert.deepEqual(result, given);
    });
  }

  it('a call whose arguments don\'t fit, which the module never gets, is traced as tool:failed', async () => {
    const [end, ...more] = await ended('probe--ask', {});
    assert.deepEqual(more, []);
    assert.equal(end?.type, 'tool:failed');
    assert.match(String(end?.error), /^Nothing was done:/);
    assert.equal(result.error, end?.error);
  });

  for (const as of ['works', 'unsaid']) {
    it(`a module tool's other answer (${as}) is still traced as tool:completed`, async () => {
      assert.deepEqual(await ended('probe--ask', { as }), [{ type: 'tool:completed', module: 'probe', tool: 'probe--ask' }]);
    });
  }

  it('a sleep that is refused is traced as tool:failed', async () => {
    assert.deepEqual(await ended('sleep', { seconds: -1 }), [{
      type: 'tool:failed', module: 'gate', tool: 'sleep', error: 'sleep: `seconds` must be a positive number',
    }]);
  });

  it('a sleep and a wake that work are still traced as tool:completed', async () => {
    assert.deepEqual(await ended('sleep', { seconds: 60, announce: false }), [{ type: 'tool:completed', module: 'gate', tool: 'sleep' }]);
    traces.length = 0;
    assert.deepEqual(await ended('wake', {}), [{ type: 'tool:completed', module: 'gate', tool: 'wake' }]);
  });
});
