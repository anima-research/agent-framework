/**
 * Tool traces name the agent whose call it is (TraceEvent agentName): on
 * the model's path, for a code_execution script and its inner calls, on the
 * routes the framework answers itself, and on a refusal. Two agents, and
 * every call made as the one that isn't first, so the name can't come from
 * the agent list. `tool:started` is still emitted before the handler runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '../src/framework.js';
import type { Module, ToolCall, TraceEvent } from '../src/types/index.js';
import { createMockResponse, MockMembrane } from './helpers/mock-membrane.js';
import { scriptCall } from './helpers/script-call.js';

type ToolTrace = Extract<TraceEvent, { type: 'tool:started' | 'tool:completed' | 'tool:failed' }>;

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'tool-started-agent-'));
  const membrane = new MockMembrane();
  const traces: ToolTrace[] = [];
  const handled: Array<{ call: ToolCall; startedBefore: boolean }> = [];
  const module: Module = {
    name: 'probe',
    async start() {},
    async stop() {},
    getTools: () => [{ name: 'ping', description: 'Inert', inputSchema: { type: 'object', properties: {} } }],
    async handleToolCall(call) {
      handled.push({ call, startedBefore: traces.some((e) => e.type === 'tool:started' && e.callId === call.id) });
      return { success: true, data: 'pong' };
    },
    async onProcess() { return {}; },
  };
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'scout', model: 'test', systemPrompt: 'Test' }, { name: 'beta', model: 'test', systemPrompt: 'Test' }],
    modules: [module], syncIntervalMs: 0, codeExecution: { enabled: true },
  });
  framework.onTrace((event) => {
    if (event.type === 'tool:started' || event.type === 'tool:completed' || event.type === 'tool:failed') traces.push(event as ToolTrace);
  });
  const of = (callId: string) => traces.filter((e) => e.callId === callId).map((e) => [e.type, e.agentName, e.tool]);
  return { framework, membrane, traces, handled, of, async close() { await framework.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a model's tool call starts and ends with the calling agent's name, the start before its handler runs", async () => {
  const h = await harness();
  try {
    h.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'call-1', name: 'probe--ping', input: {} }], 'tool_use'));
    h.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'Done' }]));
    h.framework.sendAgentMessage('scout', 'beta', [{ type: 'text', text: 'Ping' }]);
    await h.framework.runUntilIdle();
    assert.deepEqual(h.of('call-1'), [['tool:started', 'beta', 'probe--ping'], ['tool:completed', 'beta', 'probe--ping']]);
    assert.deepEqual(h.handled.map((x) => [x.call.id, x.startedBefore]), [['call-1', true]]);
  } finally { await h.close(); }
});

test('a code_execution script and its inner call both name the agent that ran the script', async () => {
  const h = await harness();
  try {
    h.membrane.pushResponse(createMockResponse([{
      type: 'tool_use', id: 'script-1', name: 'code_execution',
      input: { code: 'const r = await tools["probe--ping"]({});\ntext("got " + r.content[0].text);' },
    }], 'tool_use'));
    h.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'Done' }]));
    h.framework.sendAgentMessage('scout', 'beta', [{ type: 'text', text: 'Run it' }]);
    await h.framework.runUntilIdle();
    for (let i = 0; i < 200 && !h.traces.some((e) => e.callId === 'script-1' && e.type !== 'tool:started'); i++) {
      await new Promise((r) => setTimeout(r, 10));
      await h.framework.runUntilIdle();
    }
    assert.deepEqual(h.of('script-1'), [['tool:started', 'beta', 'code_execution'], ['tool:completed', 'beta', 'code_execution']]);
    const inner = h.handled.map((x) => x.call.id).filter((id) => id.startsWith('pytc-'));
    assert.equal(inner.length, 1, 'the script made one call');
    assert.deepEqual(h.of(inner[0]!), [['tool:started', 'beta', 'probe--ping'], ['tool:completed', 'beta', 'probe--ping']]);
  } finally { await h.close(); }
});

test("the framework's own routes start with the agent's name, and a refusal names it on its failure", async () => {
  const h = await harness();
  try {
    // A script's call is answered through the event loop.
    const call = async (tool: string) => {
      const pending = scriptCall(h.framework, 'beta', tool, {});
      await h.framework.runUntilIdle();
      return pending;
    };
    for (const tool of ['set_tool_visibility', 'prose_help']) {
      await call(tool);
      const [first] = h.traces.filter((e) => e.tool === tool);
      assert.deepEqual(first && [first.type, first.agentName], ['tool:started', 'beta'], tool);
    }
    await call('utils');
    assert.deepEqual(h.traces.filter((e) => e.tool === 'utils').map((e) => [e.type, e.agentName]), [['tool:failed', 'beta']]);
  } finally { await h.close(); }
});
