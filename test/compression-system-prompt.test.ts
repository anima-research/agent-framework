import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent.js';
import type { AgentConfig } from '../src/types/agent.js';
import { AutobiographicalStrategy, ContextManager } from '@animalabs/context-manager';
import type { Membrane, NormalizedRequest } from '@animalabs/membrane';
import { createMockResponse } from './helpers/mock-membrane.js';

type Injection = { position: string; content: Array<{ type: 'text'; text: string }> };

/** A manager whose compile renders the system injections it is given, and
 *  that records each prompt served to its compressor. */
function manager() {
  const served: Array<string | undefined> = [];
  const cm = {
    compile: async (_budget: unknown, injections?: Injection[]) => ({
      messages: [],
      systemInjections: (injections ?? []).filter((i) => i.position === 'system').flatMap((i) => i.content),
    }),
    replaceSystemPrompt: (text: string | undefined) => { served.push(text); },
  };
  return { cm: cm as unknown as ContextManager, served };
}

function agent(cm: ContextManager, config: Partial<AgentConfig> = {}): Agent {
  return new Agent({ name: 'wren', model: 'test-model', systemPrompt: 'You are Wren.', ...config }, cm, {} as Membrane);
}

const system = (text: string): Injection => ({ position: 'system', content: [{ type: 'text', text }] });

describe('compressionSystemPrompt', () => {
  it('is off by default: the compressor is served nothing', async () => {
    const { cm, served } = manager();
    await agent(cm).buildActivationRequest([], [system('Today is Monday.') as never]);
    assert.deepEqual(served, []);
  });

  it('false clears the prompt a derived manager takes from its parent, and serves nothing after', async () => {
    const { cm, served } = manager();
    await agent(cm, { compressionSystemPrompt: false }).buildActivationRequest([], [system('Today is Monday.') as never]);
    assert.deepEqual(served, [undefined]);
  });

  it('serves the prompt at construction, and the prompt a request carries, injections included', async () => {
    const { cm, served } = manager();
    const wren = agent(cm, { compressionSystemPrompt: true });
    assert.deepEqual(served, ['You are Wren.']);
    const forTheWindow = { ...system('Seen in the window.'), position: 'beforeUser' };
    const request = await wren.buildActivationRequest([], [system('Today is Monday.') as never, forTheWindow as never]);
    assert.equal(served.at(-1), 'You are Wren.\nToday is Monday.');
    assert.equal(request.system, served.at(-1));
  });

  it('replaces an injection that is gone, and a preview serves nothing', async () => {
    const { cm, served } = manager();
    const wren = agent(cm, { compressionSystemPrompt: true });
    await wren.buildActivationRequest([], [system('Today is Monday.') as never]);
    const before = served.length;
    await wren.buildActivationRequest([], [system('A preview only.') as never], undefined, [], { dryRun: true });
    assert.equal(served.length, before);
    await wren.buildActivationRequest([], []);
    assert.equal(served.at(-1), 'You are Wren.');
  });

  it("the installed context-manager's compression carries the latest request's prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'compression-system-prompt-'));
    const sent: NormalizedRequest[] = [];
    const membrane = { complete: async (request: NormalizedRequest) => {
      sent.push(request);
      return createMockResponse([{ type: 'text', text: 'They talked.' }]);
    } } as unknown as Membrane;
    const cm = await ContextManager.open({
      path: join(dir, 'store.chronicle'), membrane,
      strategy: new AutobiographicalStrategy({ compressionModel: 'mock', targetChunkTokens: 80, headWindowTokens: 0, recentWindowTokens: 0 }),
    });
    try {
      await agent(cm, { compressionSystemPrompt: true }).buildActivationRequest([], [system('Today is Monday.') as never]);
      for (let i = 0; i < 12; i++) cm.addMessage(i % 2 ? 'wren' : 'user', [{ type: 'text', text: `Turn ${i} of a long talk. `.repeat(12) }]);
      await cm.compile();
      while (!cm.isReady()) await cm.tick();
      assert.ok(sent.length > 0, 'something was compressed');
      assert.deepEqual([...new Set(sent.map((request) => request.system))], ['You are Wren.\nToday is Monday.']);
    } finally {
      await cm.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
