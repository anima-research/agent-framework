/** A code_execution script's tool calls name the script that made them, and the call that started it. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '../src/framework.js';
import type { Module, ToolCall } from '../src/types/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'script-call-names-script-'));
  const seen: ToolCall[] = [];
  const module: Module = {
    name: 'probe',
    async start() {},
    async stop() {},
    getTools: () => [{ name: 'ping', description: 'Records the call', inputSchema: { type: 'object', properties: {} } }],
    async handleToolCall(call) { seen.push(call); return { success: true, data: 'pong' }; },
    async onProcess() { return {}; },
  };
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'assistant', model: 'test', systemPrompt: 'Test' }],
    modules: [module], syncIntervalMs: 0, codeExecution: { enabled: true },
  });
  return { framework, seen, close: async () => { await framework.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

async function run(framework: AgentFramework, id: string, code: string) {
  const pending = framework.executeToolCall({ id, name: 'code_execution', callerAgentName: 'assistant', input: { code } });
  // The script's child sends its calls after it starts; their answers come through the event loop.
  const processing = setInterval(() => { void framework.runUntilIdle(); }, 10);
  try { return await pending; } finally { clearInterval(processing); }
}

test("each call a script makes carries the script's id and the id of the code_execution call that started it", async () => {
  const h = await harness();
  try {
    const first = await run(h.framework, 'run-a', 'await tools["probe--ping"]({}); await tools["probe--ping"]({});');
    const second = await run(h.framework, 'run-b', 'await tools["probe--ping"]({});');
    assert.equal(first.success, true, first.error);
    assert.equal(second.success, true, second.error);
    const idOf = (r: typeof first) => /^Script (s\d+-[0-9a-z]{4}) /.exec((r.data as Array<{ text: string }>)[0]!.text)![1];
    assert.deepEqual(h.seen.map((c) => c.script), [
      { id: idOf(first), runCallId: 'run-a' },
      { id: idOf(first), runCallId: 'run-a' },
      { id: idOf(second), runCallId: 'run-b' },
    ]);
    assert.notEqual(idOf(first), idOf(second));
  } finally { await h.close(); }
});

test('a call made outside a script carries no script', async () => {
  const h = await harness();
  try {
    const result = await h.framework.executeToolCall({ id: 'direct', name: 'probe--ping', callerAgentName: 'assistant', input: {} });
    assert.equal(result.success, true, result.error);
    assert.equal(h.seen[0]!.script, undefined);
  } finally { await h.close(); }
});
