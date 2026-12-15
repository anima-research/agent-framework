import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import type { Module, ProcessEvent } from '../src/index.js';
import { AgentFramework } from '../src/index.js';
import { MockMembrane, createMockResponse } from './helpers/mock-membrane.js';
import { until } from './helpers/dendrite.js';

const chat = {
  name: 'chat',
  async start() {},
  async stop() {},
  getTools: () => [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }],
  handleToolCall: async () => ({ success: true, data: 'echoed' }),
  onProcess: async (event: ProcessEvent) => event.type === 'external-message'
    ? { addMessages: [{ participant: 'user', content: [{ type: 'text', text: String(event.content) }] }], requestInference: true }
    : {},
} as unknown as Module;

const say = (content: string) => ({ type: 'external-message', source: 'chat', content, metadata: {} }) as unknown as ProcessEvent;

for (const [what, type] of [['reply', 'tool_use'], ['results', 'tool_result']]) it(`an agent whose tool round's ${what} the store refused once learns its call may have run, and answers the next message`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lost-tool-results-'));
  const membrane = new MockMembrane();
  membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'call-1', name: 'chat--echo', input: {} }] as ContentBlock[], 'tool_use'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: membrane.asMembrane(),
    agents: [{ name: 'assistant', model: 'test-model', systemPrompt: 'You are a test agent.', proseRouting: 'disabled' }],
    modules: [chat],
  });
  const agent = framework.getAgent('assistant')!;
  const cm = agent.getContextManager();
  const addMessage = cm.addMessage.bind(cm);
  let refused = false;
  cm.addMessage = (...args) => {
    if (!refused && args[1].some((block) => block.type === type)) {
      refused = true;
      throw new Error('no space left on device');
    }
    return addMessage(...args);
  };
  // The disk is still full when the failed turn is logged.
  const internal = framework as unknown as { logInference: (entry: { success: boolean }) => void };
  const write = internal.logInference.bind(framework);
  internal.logInference = (entry) => {
    if (!entry.success) throw new Error('no space left on device');
    write(entry);
  };
  try {
    framework.start();
    framework.pushEvent(say('first'));
    await until(() => refused && agent.state.status === 'idle', 'the turn to end');

    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'here' }]));
    framework.pushEvent(say('second'));
    await until(() => membrane.calls.length === 2, 'a turn for the second message');
    const request = JSON.stringify(membrane.calls[1]!.messages);
    assert.match(request, /\[inference-failed\].*may have taken effect.*could not be saved.*second/);
    assert.doesNotMatch(request, /deliberate stop/);
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
