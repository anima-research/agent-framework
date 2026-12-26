import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HistoryModule } from '../src/modules/history/index.js';
import { messageToItem } from '../src/modules/history/semantic.js';
import type { ContextManager, StoredMessage, IndexedMessageQueryResult } from '@animalabs/context-manager';
import type { ToolCall } from '../src/types/events.js';

const mark = { agent: 'mira', namespace: 'notes', contentHash: 'h', part: 0, parts: 1 };

function row(n: number, participant: string, text: string, metadata?: Record<string, unknown>): StoredMessage {
  return {
    id: `m${n}`, sequence: n, participant, content: [{ type: 'text', text }], metadata, timestamp: new Date(n * 1000),
  } as StoredMessage;
}

const ROWS: StoredMessage[] = [
  row(1, 'User', 'plain note one'),
  row(2, 'system_context:notes', 'note from an injection', { kind: 'context-injection', contextInjection: mark }),
  row(3, 'Claude', 'note with a kind', { kind: 'clock' }),
  row(4, 'User', 'note tagged', { kind: 'event', tags: ['a', 'b'], author: { name: 'Zed' } }),
  row(5, 'Claude', 'note with junk', { kind: 7, tags: [1, 'x'] }),
  row(6, 'Claude', 'note kind clock again', { kind: 'clock', tags: [] }),
];

function stub(messages: StoredMessage[]): ContextManager {
  const q = (a: { fromMs?: number; toMs?: number; limit?: number; offset?: number; reverse?: boolean }): IndexedMessageQueryResult => {
    let f = messages.filter((m) => (a.fromMs === undefined || m.timestamp.getTime() >= a.fromMs) && (a.toMs === undefined || m.timestamp.getTime() <= a.toMs));
    if (a.reverse) f = [...f].reverse();
    const o = a.offset ?? 0;
    const page = f.slice(o, a.limit === undefined ? undefined : o + a.limit);
    return { messages: page, matchedCount: page.length };
  };
  return {
    getMessage: (id: string) => messages.find((m) => m.id === id) ?? null,
    getMessageCount: () => messages.length,
    getMessageWindow: (o: number, l: number) => ({ messages: messages.slice(o, o + l), startIndex: o, totalCount: messages.length }),
    queryMessagesByTimeAndChannel: q,
    queryMessagesByTime: q,
  } as unknown as ContextManager;
}

async function run(name: string, input: Record<string, unknown>) {
  const h = new HistoryModule();
  h.bind(stub(ROWS));
  return h.handleToolCall({ id: 'c', name, input } as unknown as ToolCall);
}

type Row = { id: string; rowKind?: string; tags?: string[] };
const ids = (r: Row[]) => r.map((m) => m.id);

describe('history rowKind / tags', () => {
  it('extract shows rowKind and tags where a row has them, and omits them on plain rows', async () => {
    const res = await run('extract', {});
    assert.equal(res.success, true, res.error);
    const m = (res.data as { messages: Row[] }).messages;
    assert.equal('rowKind' in m[0]!, false);
    assert.equal('tags' in m[0]!, false);
    assert.equal(m[1]!.rowKind, 'injection:notes');
    assert.equal(m[2]!.rowKind, 'clock');
    assert.deepEqual([m[3]!.rowKind, m[3]!.tags], ['event', ['a', 'b']]);
    assert.equal('rowKind' in m[4]!, false, 'a non-string kind is no kind');
    assert.equal('tags' in m[4]!, false, 'mixed tags are not passed');
    assert.equal('tags' in m[5]!, false, 'empty tags are omitted');
  });

  it('extract rowKind keeps only matching rows; excludeRowKind keeps rows without a kind', async () => {
    const inc = await run('extract', { rowKind: ['clock', 'injection:notes'] });
    assert.deepEqual(ids((inc.data as { messages: Row[] }).messages), ['m2', 'm3', 'm6']);
    const exc = await run('extract', { excludeRowKind: ['clock', 'injection:notes'] });
    assert.deepEqual(ids((exc.data as { messages: Row[] }).messages), ['m1', 'm4', 'm5']);
    const none = await run('extract', { rowKind: ['context-injection'] });
    assert.deepEqual(ids((none.data as { messages: Row[] }).messages), [], 'a stored injection is injection:<ns>, not its metadata.kind');
  });

  it('composes with author filters', async () => {
    const res = await run('extract', { rowKind: ['clock', 'event'], excludeAuthor: ['Claude'] });
    assert.deepEqual(ids((res.data as { messages: Row[] }).messages), ['m4']);
    const both = await run('extract', { rowKind: ['clock'], author: ['Claude'] });
    assert.deepEqual(ids((both.data as { messages: Row[] }).messages), ['m3', 'm6']);
  });

  it('truncates at maxScan and resumes with the same arguments', async () => {
    const first = await run('extract', { rowKind: ['clock'], maxScan: 3 });
    const d = first.data as { truncated: boolean; messages: Row[]; resume: Record<string, unknown> };
    assert.equal(d.truncated, true);
    assert.deepEqual(ids(d.messages), ['m3']);
    const next = await run('extract', { rowKind: ['clock'], maxScan: 3, ...d.resume });
    const n = next.data as { truncated: boolean; messages: Row[] };
    assert.deepEqual(ids(n.messages), ['m6']);
    assert.equal(n.truncated, false);
  });

  it("extract's resume hint asks for the same arguments, and a resume without the filter names the row-kind filters", async () => {
    const first = await run('extract', { excludeRowKind: ['clock'], limit: 1 });
    const d = first.data as { hint: string; resume: Record<string, unknown>; messages: Row[] };
    assert.deepEqual(ids(d.messages), ['m1']);
    assert.match(d.hint, /with the same arguments plus/);
    assert.doesNotMatch(d.hint, /author/);
    const next = await run('extract', { excludeRowKind: ['clock'], limit: 1, ...d.resume });
    assert.deepEqual(ids((next.data as { messages: Row[] }).messages), ['m2']);
    const bare = await run('extract', { limit: 1, ...d.resume });
    assert.equal(bare.success, false);
    assert.match(bare.error ?? '', /"rowKind" or "excludeRowKind"/);
    assert.match(bare.error ?? '', /the same arguments/);
  });

  it('search truncates at maxScan and resumes with rowKind', async () => {
    const first = await run('search', { query: 'note', rowKind: ['clock'], maxScan: 3 });
    const d = first.data as { truncated: boolean; matches: Row[]; resume: Record<string, unknown>; afterAuthorFilter: number };
    assert.equal(d.truncated, true);
    assert.deepEqual(ids(d.matches), ['m3']);
    assert.equal(d.afterAuthorFilter, 1, 'the count after the call\'s filters');
    const next = await run('search', { query: 'note', rowKind: ['clock'], maxScan: 3, ...d.resume });
    assert.deepEqual(ids((next.data as { matches: Row[] }).matches), ['m6']);
  });

  it('search returns rowKind and tags and filters by them', async () => {
    const res = await run('search', { query: 'note' });
    const m = (res.data as { matches: Row[] }).matches;
    assert.equal('rowKind' in m[0]!, false);
    assert.equal(m[1]!.rowKind, 'injection:notes');
    assert.deepEqual(m[3]!.tags, ['a', 'b']);
    const inc = await run('search', { query: 'note', rowKind: ['clock'] });
    assert.deepEqual(ids((inc.data as { matches: Row[] }).matches), ['m3', 'm6']);
    const exc = await run('search', { query: 'note', excludeRowKind: ['clock', 'injection:notes'], regex: true });
    assert.deepEqual(ids((exc.data as { matches: Row[] }).matches), ['m1', 'm4', 'm5']);
  });

  it('refuses malformed arguments and aroundId combinations', async () => {
    for (const bad of ['clock', [], [''], [1], Array.from({ length: 33 }, (_, i) => `k${i}`)]) {
      const res = await run('extract', { rowKind: bad });
      assert.equal(res.success, false);
      assert.match(res.error ?? '', /Nothing was read: "rowKind"/);
    }
    const s = await run('search', { query: 'x', excludeRowKind: 'a' });
    assert.match(s.error ?? '', /Nothing was searched: "excludeRowKind"/);
    const a = await run('extract', { aroundId: 'm3', rowKind: ['clock'] });
    assert.match(a.error ?? '', /row-kind filters/);
  });

  it('semantic search still skips stored injections', () => {
    assert.equal(messageToItem(ROWS[1]!, {}), null);
    assert.notEqual(messageToItem(ROWS[2]!, {}), null);
  });
});
