/**
 * ModuleContext.queryMessages takes `limit` and `reverse`, as
 * context-manager's query did already: a module reading the record's tail (the host's dreamer, which
 * draws a dream from the newest events) reads the newest N rows, not the
 * whole record, each marked as ModuleMessage says.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import type { Module, ModuleContext } from '../src/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
  while (frameworks.length) { try { await frameworks.pop()!.stop(); } catch { /* stopped */ } }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ModuleContext.queryMessages: limit and reverse', () => {
  it('reads the newest rows, newest first, and the count is all that match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'module-query-tail-'));
    dirs.push(dir);
    let ctx: ModuleContext | null = null;
    const probe: Module = {
      name: 'probe',
      async start(c: ModuleContext) { ctx = c; },
      async stop() {},
      getTools: () => [],
      async handleToolCall() { return { success: false, isError: true, error: 'none' }; },
      async onProcess() { return {}; },
    } as unknown as Module;
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store.chronicle'),
      membrane: new MockMembrane().asMembrane(),
      agents: [{ name: 'mira', model: 'test-model', systemPrompt: 'You are mira.' }],
      modules: [probe],
      syncIntervalMs: 0,
      maintenanceIntervalMs: 0,
    } as never);
    frameworks.push(framework);
    const add = (framework as unknown as { addMessage(p: string, c: ContentBlock[]): string }).addMessage.bind(framework);
    for (let i = 1; i <= 5; i++) add('antra', [{ type: 'text', text: `row ${i}` } as ContentBlock]);
    const c = ctx as unknown as ModuleContext;
    const texts = (rows: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }>) =>
      rows.map((m) => m.content.map((b) => b.text ?? '').join(''));
    const tail = c.queryMessages({ limit: 2, reverse: true }, { forAgent: 'mira' });
    assert.deepEqual(texts(tail.messages), ['row 5', 'row 4']);
    assert.equal(tail.totalCount >= 5, true);
    assert.deepEqual(texts(c.queryMessages({ limit: 2 }).messages), ['row 1', 'row 2']);
  });

  it("applies the removals kept in memory before `limit` and the count", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'module-query-held-'));
    dirs.push(dir);
    let ctx: ModuleContext | null = null;
    const probe: Module = {
      name: 'probe',
      async start(c: ModuleContext) { ctx = c; },
      async stop() {},
      getTools: () => [],
      async handleToolCall() { return { success: false, isError: true, error: 'none' }; },
      async onProcess() { return {}; },
    } as unknown as Module;
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store.chronicle'),
      membrane: new MockMembrane().asMembrane(),
      agents: [{ name: 'mira', model: 'test-model', systemPrompt: 'You are mira.' }],
      modules: [probe],
      syncIntervalMs: 0,
      maintenanceIntervalMs: 0,
    } as never);
    frameworks.push(framework);
    const internal = framework as unknown as {
      addMessage(p: string, c: ContentBlock[], m?: Record<string, unknown>): string;
      surgeryHeldWrites?: unknown[];
    };
    const ids = [1, 2, 3].map((i) => internal.addMessage('antra', [{ type: 'text', text: `row ${i}` } as ContentBlock], { kind: 'tail' }));
    const agent = framework.getAgent('mira')!;
    const c = ctx as unknown as ModuleContext;
    const texts = (rows: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }>) =>
      rows.map((m) => m.content.map((b) => b.text ?? '').join(''));
    const hold = (id: string) => {
      internal.surgeryHeldWrites = [{ mutation: { kind: 'remove', id }, heldFor: agent, heldAt: Date.now(), heldOrder: 1 }];
    };
    // The newest match's removal is held: the newest remaining row is still returned.
    hold(ids[2]!);
    const newest = c.queryMessages({ metadata: { kind: 'tail' }, limit: 1, reverse: true }, { forAgent: 'mira' });
    assert.deepEqual(texts(newest.messages), ['row 2']);
    assert.equal(newest.totalCount, 2);
    // The oldest match's removal is held: the count leaves it out.
    hold(ids[0]!);
    const oldest = c.queryMessages({ metadata: { kind: 'tail' }, limit: 1 }, { forAgent: 'mira' });
    assert.deepEqual(texts(oldest.messages), ['row 2']);
    assert.equal(oldest.totalCount, 2);
    internal.surgeryHeldWrites = undefined;
  });
});
