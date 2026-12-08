/**
 * HistoryModule.rowFilter: a subclass's own filter on the
 * rows extract and search read, applied before the page is cut, as the author
 * filter is. A host's history with dreams uses it for a `dreams`
 * argument: without it a host filters the page the module returned, so a
 * page of dreams came back short or empty with more events past it.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { MessageStore } from '@animalabs/context-manager';
import type { ContextManager, StoredMessage } from '@animalabs/context-manager';
import { HistoryModule } from '../src/modules/history/index.js';
import type { ToolCall } from '../src/types/events.js';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const isDream = (m: StoredMessage) => (m.metadata as Record<string, unknown> | undefined)?.kind === 'dream';

class DreamFiltered extends HistoryModule {
  protected override rowFilter(_tool: 'extract' | 'search', input: Readonly<Record<string, unknown>>) {
    if (input.dreams === 'exclude') return (m: StoredMessage) => !isDream(m);
    if (input.dreams === 'only') return isDream;
    return null;
  }
}

function build(module: HistoryModule) {
  const dir = mkdtempSync(join(tmpdir(), 'af-history-row-filter-'));
  dirs.push(dir);
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  try { MessageStore.register(store); } catch { /* registered */ }
  const ms = new MessageStore(store);
  // Three dreams, then three events, then a dream: the oldest page of two is all dreams.
  const rows: Array<[string, boolean]> = [['d1', true], ['d2', true], ['d3', true], ['e1', false], ['e2', false], ['e3', false], ['d4', true]];
  for (const [text, dream] of rows) ms.append('user', [{ type: 'text', text: `${text} marker` }], (dream ? { kind: 'dream' } : {}) as never);
  const cm = {
    queryMessagesByTime: (o: never) => ms.queryByTime(o),
    queryMessagesByTimeAndChannel: (o: never) => ms.queryByTimeAndChannel(o),
    getMessage: (id: string) => ms.get(id as never),
    getMessageCount: () => ms.length(),
    getMessageWindow: (offset: number, limit: number) => ms.getWindow(offset, limit),
  } as unknown as ContextManager;
  module.bind(cm);
  return module;
}

async function call(mod: HistoryModule, name: string, input: Record<string, unknown>): Promise<any> {
  const r = await mod.handleToolCall({ id: 't', name, input } as ToolCall);
  assert.equal(r.success, true, r.error);
  return r.data;
}
const textsOf = (rows: any[]) => rows.map((m) => String(m.text ?? m.content ?? m.snippet).match(/\b[de]\d\b/)?.[0]);

describe('HistoryModule.rowFilter', () => {
  it('extract pages through the filtered rows: a full page of events past the dreams, and resume goes on', async () => {
    const mod = build(new DreamFiltered());
    const first = await call(mod, 'extract', { limit: 2, dreams: 'exclude' });
    assert.deepEqual(textsOf(first.messages), ['e1', 'e2']);
    assert.equal(first.returned, 2);
    assert.ok(first.resume, 'more events remain');
    const next = await call(mod, 'extract', { limit: 2, dreams: 'exclude', ...first.resume });
    assert.deepEqual(textsOf(next.messages), ['e3']);
    const dreams = await call(mod, 'extract', { limit: 10, dreams: 'only' });
    assert.deepEqual(textsOf(dreams.messages), ['d1', 'd2', 'd3', 'd4']);
  });

  it('search counts its limit among the rows the filter keeps', async () => {
    const mod = build(new DreamFiltered());
    const found = await call(mod, 'search', { query: 'marker', limit: 2, dreams: 'exclude' });
    assert.deepEqual(textsOf(found.matches), ['e1', 'e2']);
  });

  it('without a filter (the base module), the page is the window as before', async () => {
    const mod = build(new HistoryModule());
    const first = await call(mod, 'extract', { limit: 2 });
    assert.deepEqual(textsOf(first.messages), ['d1', 'd2']);
  });
});
