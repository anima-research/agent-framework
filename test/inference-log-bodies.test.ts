import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedResponse } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import { createMockResponse, MockMembrane } from './helpers/mock-membrane.js';

/** How many blob files of the store hold `text`. */
function blobsHolding(storePath: string, text: string): number {
  return (readdirSync(join(storePath, 'blobs'), { recursive: true }) as string[])
    .map((name) => join(storePath, 'blobs', name))
    .filter((path) => statSync(path).isFile() && readFileSync(path).includes(text)).length;
}

it("a finished turn's log entry stores the context once: the last request sent, and the reply without it", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-inference-log-bodies-'));
  const storePath = join(dir, 'store.chronicle');
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath, membrane: membrane.asMembrane(), agents: [], modules: [], syncIntervalMs: 0,
  });
  try {
    const context = 'the-context '.repeat(2_000);
    // What membrane returns beside a reply: the last request it sent, which
    // holds the compiled context and the rounds after it.
    const sent = { model: 'test-model', messages: [{ role: 'user', content: context }, { role: 'user', content: 'a later round' }] };
    const reply = { id: 'msg-1', stop_reason: 'end_turn' };
    membrane.pushResponse(Object.assign(createMockResponse([{ type: 'text', text: 'Done.' }]), {
      raw: { request: sent, response: reply },
    }) as NormalizedResponse);

    framework.start();
    const { agent, contextManager } = await framework.createEphemeralAgent({
      name: 'worker', model: 'test-model', systemPrompt: 'Do the task.', allowedTools: 'all', proseRouting: 'disabled',
    });
    contextManager.addMessage('user', [{ type: 'text', text: context }]);
    await framework.runEphemeralToCompletion(agent, contextManager);

    const { entries, total } = framework.queryInferenceLogs({ agentName: 'worker' });
    assert.equal(total, 1);
    const logged = framework.getInferenceLog(entries[0].sequence)!.entry;
    assert.deepEqual(logged.request, sent, 'the request the provider was last sent, every round in it');
    assert.deepEqual(logged.response, { response: reply }, "the provider's reply, without the request again");
    assert.equal(blobsHolding(storePath, context), 1, 'one blob holds the context');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
