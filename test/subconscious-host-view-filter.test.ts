/**
 * A host's own filter on the persistent subconscious's view
 * (PersistentReaderConfig.viewFilter): set as its strategy's own viewFilter,
 * the seam a host's strategies for its residents take, so rows a host keeps
 * out of its residents' conversation (an agent's dreams, shown in a block of
 * their own) stay out of the reader's window too. Before it the framework
 * built the reader's strategy with no way for the host to say so.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as contextManager from '@animalabs/context-manager';
import type { ContextManager, StoredMessage } from '@animalabs/context-manager';
import type { ContentBlock } from '@animalabs/membrane';
import { AgentFramework, subconsciousContextOptions } from '../src/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

const text = (t: string) => ({ type: 'text', text: t }) as ContentBlock;
const textsOf = (messages: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }>) =>
  messages.map((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')).filter((t) => t !== '');
const notADream = (message: Pick<StoredMessage, 'metadata'>) => (message.metadata as Record<string, unknown> | undefined)?.kind !== 'dream';
/** Whether the installed context-manager ANDs a strategy's own viewFilter into its view. */
const seam = (contextManager as Record<string, unknown>).STRATEGY_VIEW_FILTER === true;

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
  while (frameworks.length) { try { await frameworks.pop()!.stop(); } catch { /* stopped */ } }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function boot(viewFilter?: (message: Pick<StoredMessage, 'metadata'>) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'subconscious-host-filter-'));
  dirs.push(dir);
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'mira', model: 'test-model', systemPrompt: 'You are mira.' }],
    subconscious: { enabled: true, reader: 'persistent', systemPrompt: 'Read for mira.', ...(viewFilter ? { viewFilter } : {}) },
    modules: [],
    syncIntervalMs: 0,
    maintenanceIntervalMs: 0,
  } as never);
  frameworks.push(framework);
  const write = (framework as unknown as { addMessage(p: string, c: ContentBlock[], m?: Record<string, unknown>): string }).addMessage
    .bind(framework);
  write('antra', [text('an event: the budget meeting moved to Friday')]);
  write('Dream', [text('<dream source="seed">\nI dreamt the office flooded\n</dream>')], { kind: 'dream', dream: { source: 'seed' } });
  write('antra', [text('another event')]);
  for (const name of ['mira', 'Subconscious']) {
    const cm = framework.getAgent(name)!.getContextManager();
    cm.presentRows(cm.getUnpresentedMessages().map((m) => m.id));
  }
  const compiled = async (cm: ContextManager) => textsOf((await cm.compile(undefined, undefined, { dryRun: true } as never)).messages);
  return { framework, live: (name: string) => compiled(framework.getAgent(name)!.getContextManager()) };
}

describe("a host's own filter on the subconscious's view (PersistentReaderConfig.viewFilter)", () => {
  it("subconsciousContextOptions sets it as the strategy's own viewFilter, and leaves the strategy without one when not given", () => {
    const withFilter = subconsciousContextOptions({ serves: 'mira', viewFilter: notADream });
    assert.equal((withFilter.strategy as { viewFilter?: unknown }).viewFilter, notADream);
    const without = subconsciousContextOptions({ serves: 'mira' });
    assert.equal((without.strategy as { viewFilter?: unknown }).viewFilter, undefined);
    // The framework's own view is unchanged by it.
    assert.equal(typeof withFilter.viewFilter, 'function');
    assert.equal(withFilter.viewFilter!({ metadata: { kind: 'dream' } } as never), true, "the manager's filter isn't the host's");
  });

  it('the live subconscious is opened with the strategy carrying the filter', async () => {
    const h = await boot(notADream);
    const strategy = h.framework.getAgent('Subconscious')!.getContextManager().getStrategy();
    assert.equal((strategy as { viewFilter?: unknown }).viewFilter, notADream);
  });

  it('with the filter, the subconscious compiles the events and not the dream', { skip: !seam && 'the installed context-manager predates a strategy\'s own viewFilter' }, async () => {
    const h = await boot(notADream);
    const sub = await h.live('Subconscious');
    assert.ok(sub.some((t) => t.includes('the budget meeting moved to Friday')), `the event: ${JSON.stringify(sub)}`);
    assert.ok(sub.some((t) => t.includes('another event')), `the other event: ${JSON.stringify(sub)}`);
    assert.ok(!sub.some((t) => t.includes('office flooded')), `no dream: ${JSON.stringify(sub)}`);
  });

  it('without it, the subconscious compiles the dream as before', async () => {
    const h = await boot();
    const sub = await h.live('Subconscious');
    assert.ok(sub.some((t) => t.includes('office flooded')), `the dream, as any row: ${JSON.stringify(sub)}`);
  });
});
