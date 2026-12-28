/**
 * A stored injection keeps its source reference (src/stored-injections.ts):
 * the `{ id, revision? }` an injection gives in `metadata.source` is copied
 * into its row's mark, on every row of it, shards included, bounded as
 * injectionSourceOf reads it, and the same-content skip compares it with the
 * content, so the same text from another source or revision is stored again.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutobiographicalStrategy, type ContextInjection } from '@animalabs/context-manager';
import type { ContentBlock } from '@animalabs/membrane';
import {
  AgentFramework, INJECTION_SOURCE_ID_MAX, INJECTION_SOURCE_REVISION_MAX, injectionSourceOf, storedInjectionMarkOf,
  type Agent, type Module, type ModuleContextInjection, type ProcessEvent,
} from '../src/index.js';
import { unitHash } from '../src/stored-injections.js';
import { stableHash } from '../src/stable-hash.js';
import { MockMembrane, createMockResponse } from './helpers/mock-membrane.js';

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
  while (frameworks.length) await frameworks.pop()!.stop();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);

type Internals = { storeInjections(agent: Agent, injections: ContextInjection[] | undefined): ContextInjection[] | undefined };
const internals = (f: AgentFramework) => f as unknown as Internals;

async function make(opts: { modules?: Module[]; strategy?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'af-injection-source-'));
  dirs.push(dir);
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: membrane.asMembrane(),
    agents: [{ name: 'prime', model: 'test-model', systemPrompt: 'You are prime.', ...(opts.strategy ? { strategy: opts.strategy as never } : {}) }],
    modules: opts.modules ?? [],
    syncIntervalMs: 0,
  });
  frameworks.push(framework);
  await framework.start();
  return { framework, membrane, agent: framework.getAgent('prime')! };
}

const injection = (t: string, source?: unknown, namespace = 'notes'): ContextInjection =>
  ({ namespace, position: 'afterUser', content: [text(t)], ...(source !== undefined ? { metadata: { source } } : {}) });

/** A compile the agent sends: what the next start's skip reads. */
const sent = (agent: Agent) => agent.buildActivationRequest([], undefined, undefined, [], {});

const storedRows = (agent: Agent) => agent.getContextManager().getAllMessages()
  .filter((m) => storedInjectionMarkOf(m.metadata) !== undefined);
const textOf = (m: { content: unknown }): string =>
  (m.content as Array<{ type: string; text?: string }>).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');

test('injectionSourceOf keeps an id and a revision within their bounds, and drops what is not one', () => {
  assert.deepEqual(injectionSourceOf({ source: { id: 'rec-1', revision: '3' } }), { id: 'rec-1', revision: '3' });
  assert.deepEqual(injectionSourceOf({ source: { id: 'rec-1' } }), { id: 'rec-1' });
  assert.deepEqual(injectionSourceOf({ source: { id: 'rec-1', revision: '3', extra: 'x'.repeat(10_000) } }), { id: 'rec-1', revision: '3' },
    'other keys are not kept');
  const longestId = 'i'.repeat(INJECTION_SOURCE_ID_MAX);
  assert.deepEqual(injectionSourceOf({ source: { id: longestId } }), { id: longestId }, 'an id at the cap is kept');
  assert.equal(injectionSourceOf({ source: { id: longestId + 'i', revision: '1' } }), undefined, 'an id over the cap drops the source, not cut');
  const longestRevision = 'r'.repeat(INJECTION_SOURCE_REVISION_MAX);
  assert.deepEqual(injectionSourceOf({ source: { id: 'a', revision: longestRevision } }), { id: 'a', revision: longestRevision });
  assert.deepEqual(injectionSourceOf({ source: { id: 'a', revision: longestRevision + 'r' } }), { id: 'a' },
    'a revision over the cap is dropped, the id kept');
  assert.deepEqual(injectionSourceOf({ source: { id: 'a', revision: 7 } }), { id: 'a' }, 'a revision that is not a string is dropped');
  assert.deepEqual(injectionSourceOf({ source: { id: 'a', revision: '' } }), { id: 'a' });
  for (const metadata of [undefined, null, {}, { source: null }, { source: 'rec-1' }, { source: ['rec-1'] }, { source: {} },
    { source: { id: '' } }, { source: { id: 42 } }]) {
    assert.equal(injectionSourceOf(metadata), undefined, `no source in ${JSON.stringify(metadata)}`);
  }
});

test("a mark whose source isn't within bounds reads whole, without the source", () => {
  const mark = { agent: 'prime', namespace: 'notes', contentHash: 'h', part: 0, parts: 1 };
  assert.deepEqual(storedInjectionMarkOf({ contextInjection: { ...mark, source: { id: 'x'.repeat(INJECTION_SOURCE_ID_MAX + 1) } } }), mark);
  assert.deepEqual(storedInjectionMarkOf({ contextInjection: { ...mark, source: { id: 'rec', revision: 'r'.repeat(INJECTION_SOURCE_REVISION_MAX + 1) } } }),
    { ...mark, source: { id: 'rec' } });
  assert.deepEqual(storedInjectionMarkOf({ contextInjection: { ...mark, source: { id: 'rec', revision: '2' } } }), { ...mark, source: { id: 'rec', revision: '2' } });
});

test('a unit with no source hashes as it did before sources were kept', () => {
  const content = [text('same')];
  assert.equal(unitHash([{ content }]), stableHash([content]));
  assert.notEqual(unitHash([{ content, source: { id: 'a' } }]), unitHash([{ content }]));
  assert.notEqual(unitHash([{ content, source: { id: 'a', revision: '1' } }]), unitHash([{ content, source: { id: 'a', revision: '2' } }]));
});

test("an injection's source is kept in its row's mark; one without a source has none", async () => {
  const { framework, agent } = await make();
  agent.getContextManager().addMessage('user', [text('hello')]);
  internals(framework).storeInjections(agent, [
    injection('WITH', { id: 'rec-1', revision: 'r1' }, 'with'),
    injection('WITHOUT', undefined, 'without'),
    { ...injection('OTHER', undefined, 'other'), metadata: { note: 'not a source' } },
  ]);
  const marks = storedRows(agent).map((m) => [textOf(m), storedInjectionMarkOf(m.metadata)] as const);
  assert.deepEqual(marks.map(([t, mark]) => [t, mark?.source]), [['WITH', { id: 'rec-1', revision: 'r1' }], ['WITHOUT', undefined], ['OTHER', undefined]]);
  for (const [, mark] of marks.slice(1)) assert.ok(!('source' in (mark ?? {})), 'no source key at all where none was given');
  const raw = storedRows(agent).map((m) => (m.metadata as { contextInjection: Record<string, unknown> }).contextInjection);
  assert.deepEqual(raw[0]!.source, { id: 'rec-1', revision: 'r1' }, 'persisted in the stored metadata, not only read back');
  assert.ok(!('source' in raw[1]!));
  assert.ok(!('note' in raw[2]!), "the rest of an injection's metadata isn't stored");
});

test("each part of a unit keeps its own injection's source", async () => {
  const { framework, agent } = await make();
  agent.getContextManager().addMessage('user', [text('hello')]);
  internals(framework).storeInjections(agent, [
    injection('A', { id: 'rec-a', revision: '1' }), injection('B'), injection('C', { id: 'rec-c' }),
  ]);
  assert.deepEqual(storedRows(agent).map((m) => {
    const mark = storedInjectionMarkOf(m.metadata)!;
    return [textOf(m), mark.part, mark.parts, mark.source];
  }), [['A', 0, 3, { id: 'rec-a', revision: '1' }], ['B', 1, 3, undefined], ['C', 2, 3, { id: 'rec-c' }]]);
});

test('every shard of a sharded injection carries its source', async () => {
  const { framework, agent } = await make({ strategy: new AutobiographicalStrategy({ adaptiveResolution: true, targetChunkTokens: 50 }) });
  agent.getContextManager().addMessage('user', [text('hello')]);
  const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
  internals(framework).storeInjections(agent, [injection(long, { id: 'rec-long', revision: '9' })]);
  const rows = storedRows(agent);
  assert.ok(rows.length > 1, `the premise: stored as ${rows.length} shards`);
  for (const row of rows) assert.deepEqual(storedInjectionMarkOf(row.metadata)?.source, { id: 'rec-long', revision: '9' });
  await sent(agent);
  internals(framework).storeInjections(agent, [injection(long, { id: 'rec-long', revision: '9' })]);
  assert.equal(storedRows(agent).length, rows.length, 'the same text and source, held whole: not stored again');
});

for (const [after, how] of [
  ['the last request held it', (agent: Agent) => sent(agent)],
  ['a start stored it and its compile never recorded', async () => {}],
] as const) {
  test(`the same text with the same source isn't stored again, and a new revision or id is, where ${after}`, async () => {
    const { framework, agent } = await make();
    agent.getContextManager().addMessage('user', [text('hello')]);
    const store = async (source?: unknown) => {
      internals(framework).storeInjections(agent, [injection('SAME', source)]);
      await how(agent);
    };
    await store({ id: 'rec-1', revision: '1' });
    await store({ id: 'rec-1', revision: '1' });
    assert.equal(storedRows(agent).length, 1, 'same text, same source: skipped');
    await store({ id: 'rec-1', revision: '2' });
    assert.equal(storedRows(agent).length, 2, 'same text, new revision: stored again');
    await store({ id: 'rec-1', revision: '2', ignored: true });
    assert.equal(storedRows(agent).length, 2, 'keys other than id and revision change nothing');
    await store({ id: 'rec-2', revision: '2' });
    assert.equal(storedRows(agent).length, 3, 'same text, another id: stored again');
    await store(undefined);
    assert.equal(storedRows(agent).length, 4, 'the source gone: stored again');
    await store(undefined);
    assert.equal(storedRows(agent).length, 4, 'no source either time: skipped, as before');
    await store({ id: 'rec-2', revision: 'r'.repeat(INJECTION_SOURCE_REVISION_MAX + 1) });
    await store({ id: 'rec-2' });
    assert.equal(storedRows(agent).length, 5, 'an oversized revision reads as none, so it matches the same id without one');
    assert.deepEqual(storedRows(agent).map((m) => storedInjectionMarkOf(m.metadata)?.source),
      [{ id: 'rec-1', revision: '1' }, { id: 'rec-1', revision: '2' }, { id: 'rec-2', revision: '2' }, undefined, { id: 'rec-2' }]);
  });
}

test('a row stored before sources were kept still matches the same unsourced text', async () => {
  const { framework, agent } = await make();
  agent.getContextManager().addMessage('user', [text('hello')]);
  const content = [text('OLD ROW')];
  // As a version without sources wrote it: the content-only hash, no source.
  agent.getContextManager().addMessage('system_context:notes', content, {
    system: true, kind: 'context-injection',
    contextInjection: { agent: 'prime', namespace: 'notes', contentHash: stableHash([content]), part: 0, parts: 1 },
  } as never);
  // A row written past the framework enters the window at the agent's next point (#291).
  const internal = framework as unknown as { presentAtEndOf(agent: Agent): void };
  internal.presentAtEndOf(agent);
  await sent(agent);
  internals(framework).storeInjections(agent, [injection('OLD ROW')]);
  assert.equal(storedRows(agent).length, 1, 'skipped: the hash is the same');
  internals(framework).storeInjections(agent, [injection('OLD ROW', { id: 'rec-1' })]);
  assert.equal(storedRows(agent).length, 2, 'the same text, now sourced, is stored again');
});

test("a module's injection keeps the source it gives, through a turn", async () => {
  class Notes implements Module {
    readonly name = 'notes';
    revision = '1';
    async start() {}
    async stop() {}
    getTools() { return []; }
    async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; }
    async onProcess(event: ProcessEvent) {
      return event.type === 'external-message'
        ? { addMessages: [{ participant: 'user', content: [text(String((event as { content?: unknown }).content))] }], requestInference: true }
        : {};
    }
    async gatherContext(): Promise<ModuleContextInjection[]> {
      return [{ namespace: 'notes', position: 'afterUser', content: [text('NOTE')], metadata: { source: { id: 'note-7', revision: this.revision } } }];
    }
  }
  const notes = new Notes();
  const x = await make({ modules: [notes] });
  const turn = async (content: string) => {
    x.membrane.pushResponse(createMockResponse([text(`reply to ${content}`)]));
    x.framework.pushEvent({ type: 'external-message', source: 'test', content, metadata: {} } as unknown as ProcessEvent);
    await x.framework.runUntilIdle();
  };
  await turn('one');
  await turn('two');
  assert.deepEqual(storedRows(x.agent).map((m) => storedInjectionMarkOf(m.metadata)?.source), [{ id: 'note-7', revision: '1' }]);
  notes.revision = '2';
  await turn('three');
  assert.deepEqual(storedRows(x.agent).map((m) => storedInjectionMarkOf(m.metadata)?.source),
    [{ id: 'note-7', revision: '1' }, { id: 'note-7', revision: '2' }], 'the same text at a new revision is stored again');
});
