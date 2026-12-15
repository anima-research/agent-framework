import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.js';
import type { AgentConfig } from '../src/types/agent.js';
import type { ContextManager } from '@animalabs/context-manager';
import type { Membrane } from '@animalabs/membrane';

type Injection = { position: string; content: Array<{ type: 'text'; text: string }> };

/** A manager whose compile renders the system injections it is given, and
 *  that records each prompt served to its compressor. */
function manager(withReplace = true) {
  const served: Array<string | undefined> = [];
  const cm = {
    compile: async (_budget: unknown, injections?: Injection[]) => ({
      messages: [],
      systemInjections: (injections ?? []).filter((i) => i.position === 'system').flatMap((i) => i.content),
    }),
    ...(withReplace ? { replaceSystemPrompt: (text: string | undefined) => { served.push(text); } } : {}),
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
    const request = await wren.buildActivationRequest([], [system('Today is Monday.') as never]);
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

  it('with a manager that has no replaceSystemPrompt, does nothing but warn', async (t) => {
    const warned: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => { warned.push(args.map(String).join(' ')); });
    const { cm } = manager(false);
    const wren = agent(cm, { compressionSystemPrompt: true });
    await wren.buildActivationRequest([], [system('Today is Monday.') as never]);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /wren: compressionSystemPrompt does nothing: its context manager has no replaceSystemPrompt/);
  });
});
