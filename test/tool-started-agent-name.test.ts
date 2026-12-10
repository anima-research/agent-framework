/**
 * `tool:started` names the agent whose call it is (TraceEvent agentName),
 * on the model's path and for a code_execution script's inner call, which
 * otherwise carries only a `pytc-` id and the module. Emitted before the
 * tool's handler runs, as before.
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

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'tool-started-agent-'));
  const membrane = new MockMembrane();
  const started: Array<Extract<TraceEvent, { type: 'tool:started' }>> = [];
  const handled: Array<{ call: ToolCall; startedBefore: boolean }> = [];
  const module: Module = {
    name: 'probe',
    async start() {},
    async stop() {},
    getTools: () => [{ name: 'ping', description: 'Inert', inputSchema: { type: 'object', properties: {} } }],
    async handleToolCall(call) {
      handled.push({ call, startedBefore: started.some((event) => event.callId === call.id) });
      return { success: true, data: 'pong' };
    },
    async onProcess(event) {
      return event.type === 'external-message'
        ? { addMessages: [{ participant: 'user', content: [{ type: 'text', text: 'Ping' }] }], requestInference: true }
        : {};
    },
  };
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'scout', model: 'test', systemPrompt: 'Test' }],
    modules: [module], syncIntervalMs: 0, codeExecution: { enabled: true },
  });
  framework.onTrace((event) => {
    if (event.type === 'tool:started') started.push(event as Extract<TraceEvent, { type: 'tool:started' }>);
  });
  return { framework, membrane, started, handled, async close() { await framework.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a model's tool call starts with the calling agent's name, before its handler runs", async () => {
  const h = await harness();
  try {
    h.membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'call-1', name: 'probe--ping', input: {} }], 'tool_use'));
    h.membrane.pushResponse(createMockResponse([{ type: 'text', text: 'Done' }]));
    h.framework.pushEvent({ type: 'external-message', source: 'probe', content: 'Ping', metadata: {} });
    await h.framework.runUntilIdle();
    assert.deepEqual(h.started.map((e) => [e.callId, e.agentName, e.module, e.tool]), [['call-1', 'scout', 'probe', 'probe--ping']]);
    assert.deepEqual(h.handled.map((x) => [x.call.id, x.startedBefore]), [['call-1', true]]);
  } finally { await h.close(); }
});

test("a code_execution script's inner tool call starts with the name of the agent that ran the script", async () => {
  const h = await harness();
  try {
    const pending = scriptCall(h.framework, 'scout', 'probe--ping', {});
    await h.framework.runUntilIdle();
    const answer = await pending;
    assert.equal(answer.refused, false);
    assert.equal(h.started.length, 1);
    const [event] = h.started;
    assert.match(event!.callId, /^pytc-/, "the script lane's call id");
    assert.equal(event!.agentName, 'scout');
    assert.equal(event!.tool, 'probe--ping');
    assert.deepEqual(h.handled.map((x) => [x.call.id, x.startedBefore]), [[event!.callId, true]]);
  } finally { await h.close(); }
});
