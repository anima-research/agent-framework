/**
 * One rule everywhere (#853) with a strategy's own view (context-manager's
 * ContextStrategy.viewFilter): a row the strategy
 * keeps out of the agent's compile (a host's dreams, shown in a block of
 * their own) is one the framework's other checks of what the agent sees
 * leave out too: agentSees (arrivals, unread readers, passedOver),
 * batchIsNewest and windowHolds. Before, they read only the view the
 * manager was opened with, so a dream written mid-turn counted as the
 * agent's newest row though no request carried it.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as contextManagerModule from '@animalabs/context-manager';
import { PassthroughStrategy } from '@animalabs/context-manager';
import type { StoredMessage } from '@animalabs/context-manager';
import type { ContentBlock } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

const text = (t: string) => ({ type: 'text', text: t }) as ContentBlock;
const notADream = (message: StoredMessage) => (message.metadata as Record<string, unknown> | undefined)?.kind !== 'dream';

/** Whether the installed context-manager ANDs a strategy's own viewFilter into its compile. */
const seam = (contextManagerModule as Record<string, unknown>).STRATEGY_VIEW_FILTER === true;
const needsSeam = seam ? {} : { skip: 'context-manager has no STRATEGY_VIEW_FILTER seam' };

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
  while (frameworks.length) { try { await frameworks.pop()!.stop(); } catch { /* stopped */ } }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Private = {
  addMessage(p: string, c: ContentBlock[], m?: Record<string, unknown>): string;
  agentSees(agent: unknown, metadata: unknown): boolean;
  batchIsNewest(agent: unknown, rows: readonly string[]): boolean;
  windowHolds(agent: unknown, id: string): boolean;
};

async function boot(filter?: (message: StoredMessage) => boolean, throwing = false) {
  const dir = mkdtempSync(join(tmpdir(), 'strategy-view-sees-'));
  dirs.push(dir);
  const strategy = new PassthroughStrategy();
  if (filter) (strategy as { viewFilter?: unknown }).viewFilter = throwing ? () => { throw new Error('reads content'); } : filter;
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'mira', model: 'test-model', systemPrompt: 'You are mira.', strategy }],
    modules: [],
    syncIntervalMs: 0,
    maintenanceIntervalMs: 0,
  } as never);
  frameworks.push(framework);
  const p = framework as unknown as Private;
  const agent = framework.getAgent('mira')!;
  const event = p.addMessage('antra', [text('an event')]);
  const dream = p.addMessage('Dream', [text('<dream source="simulation">\nI dreamt\n</dream>')], { kind: 'dream', dream: { source: 'simulation' } });
  return { p, agent, event, dream, cm: agent.getContextManager() };
}

describe("agentSees and the checks on it read the strategy's own view", () => {
  it('a dream the strategy leaves out is not seen; an event is', needsSeam, async () => {
    const h = await boot(notADream);
    assert.equal(h.p.agentSees(h.agent, { kind: 'dream', dream: { source: 'simulation' } }), false);
    assert.equal(h.p.agentSees(h.agent, {}), true);
  });

  it('without the seam in context-manager, a strategy view is ignored: the compile sends the dream, so it is seen', { skip: seam ? 'context-manager has the seam' : false }, async () => {
    const h = await boot(notADream);
    assert.equal(h.p.agentSees(h.agent, { kind: 'dream' }), true);
    h.cm.presentRows(h.cm.getUnpresentedMessages().map((m) => m.id));
    assert.equal(h.p.batchIsNewest(h.agent, [h.event]), false);
    assert.equal(h.p.windowHolds(h.agent, h.dream), true);
  });

  it('without a strategy view, the dream is seen as before', async () => {
    const h = await boot();
    assert.equal(h.p.agentSees(h.agent, { kind: 'dream' }), true);
  });

  it('a strategy view that throws on metadata alone keeps the row', needsSeam, async () => {
    const h = await boot(notADream, true);
    assert.equal(h.p.agentSees(h.agent, { kind: 'dream' }), true);
  });

  it('a dream written after the event does not make the event "not the newest", and is not in the request', needsSeam, async () => {
    const h = await boot(notADream);
    h.cm.presentRows(h.cm.getUnpresentedMessages().map((m) => m.id));
    assert.equal(h.cm.windowMode(), 'presented');
    assert.equal(h.p.batchIsNewest(h.agent, [h.event]), true);
    assert.equal(h.p.windowHolds(h.agent, h.dream), false);
    assert.equal(h.p.windowHolds(h.agent, h.event), true);
  });

  it('without the strategy view, the dream is the newest, as before', async () => {
    const h = await boot();
    h.cm.presentRows(h.cm.getUnpresentedMessages().map((m) => m.id));
    assert.equal(h.p.batchIsNewest(h.agent, [h.event]), false);
  });

  it("inspectAgentContext's snapshot compiles as the live agent does, without the dream", needsSeam, async () => {
    const h = await boot(notADream);
    const framework = frameworks[frameworks.length - 1]!;
    const texts = async (cm: typeof h.cm) =>
      (await cm.compile(undefined, undefined, { dryRun: true } as never)).messages
        .map((m) => m.content.map((b) => (b as { text?: string }).text ?? '').join(''));
    const live = await texts(h.cm);
    const snapshot = await framework.inspectAgentContext('mira');
    const inspected = await texts(snapshot);
    assert.equal(live.some((t) => t.includes('I dreamt')), false);
    assert.deepEqual(inspected, live);
  });
});
