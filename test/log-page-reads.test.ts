/**
 * The inference and process logs grow for a store's whole life, and a page of
 * their newest entries used to parse all of them (#293). An unfiltered page
 * now reads only as far back as it goes; what each query answers is the same.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '../src/index.js';
import type { InferenceLogEntry, ProcessLogEntry } from '../src/types/index.js';
import { MockMembrane } from './helpers/mock-membrane.js';

const INFERENCE_LOG = 'framework/inference-log';
const PROCESS_LOG = 'framework/process-log';
/** Past the logs' first full snapshot (2,000 appends), so a page ends on either side of it or crosses it. */
const ENTRIES = 2050;

async function withFramework(run: (framework: AgentFramework) => void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'log-page-reads-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'),
    membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'You are the resident.' }],
    modules: [],
    processLogging: { persist: true },
  });
  try {
    run(framework);
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const inferenceEntry = (i: number): InferenceLogEntry => ({
  timestamp: i,
  agentName: i % 3 === 0 ? 'other' : 'resident',
  requestId: `r${i}`,
  success: i % 7 !== 0,
  ...(i % 7 === 0 ? { error: `failure ${i}`, errorWords: `failure ${i}` } : {}),
  request: i % 2 === 0 ? { blobId: 'b'.repeat(64) } : { note: 'small' },
  durationMs: i,
});

const processEntry = (i: number): ProcessLogEntry => ({
  timestamp: i,
  processEvent: { type: i % 3 === 0 ? 'ping' : 'pong' },
  responses: i % 5 === 0 ? { blobId: 'b'.repeat(64) } : [{ moduleName: i % 2 === 0 ? 'even' : 'odd', response: { requestInference: i % 4 === 0 } }],
} as unknown as ProcessLogEntry);

/** The whole-state reads `run` makes of a log. */
function wholeReads(framework: AgentFramework, log: string, run: () => void): number {
  const store = framework.getStore();
  const read = store.getStateJson.bind(store);
  let reads = 0;
  Object.defineProperty(store, 'getStateJson', {
    configurable: true, writable: true,
    value: (id: string) => { if (id === log) reads++; return read(id); },
  });
  try { run(); } finally { delete (store as unknown as Record<string, unknown>).getStateJson; }
  return reads;
}

const PAGES = [{}, { limit: 1 }, { limit: 0 }, { limit: 30, offset: 90 }, { limit: 100 }, { limit: 1000 }, { limit: ENTRIES + 5 }, { limit: 10, offset: ENTRIES - 5 }, { limit: 10, offset: ENTRIES + 5 }];

describe('a page of a log', () => {
  it('holds the newest inferences, their places in the log and its length, without reading the rest', () => withFramework((framework) => {
    const store = framework.getStore();
    assert.deepEqual(framework.queryInferenceLogs(), { entries: [], total: 0, hasMore: false }, 'an empty log');
    assert.equal(framework.getInferenceLog(0), null);
    for (let i = 0; i < ENTRIES; i++) store.appendToStateJson(INFERENCE_LOG, inferenceEntry(i));
    const newestFirst = Array.from({ length: ENTRIES }, (_, i) => ENTRIES - 1 - i);

    assert.equal(wholeReads(framework, INFERENCE_LOG, () => {
      for (const page of PAGES) {
        const { offset = 0, limit = 50 } = page as { offset?: number; limit?: number };
        const got = framework.queryInferenceLogs(page);
        const expected = newestFirst.slice(offset, offset + limit);
        assert.deepEqual(got.entries.map((e) => e.sequence), expected, JSON.stringify(page));
        assert.deepEqual(got.entries.map((e) => e.entry), expected.map(inferenceEntry), JSON.stringify(page));
        assert.deepEqual([got.total, got.hasMore], [ENTRIES, offset + limit < ENTRIES], JSON.stringify(page));
      }
      for (const i of [0, 99, 100, 1999, 2000, ENTRIES - 1]) {
        assert.deepEqual(framework.getInferenceLog(i, false), { sequence: i, entry: inferenceEntry(i) });
      }
      assert.equal(framework.getInferenceLog(ENTRIES), null);
      assert.equal(framework.getInferenceLog(-1), null);
    }), 0, 'no unfiltered page or lookup reads the whole log');

    const { summary } = framework.queryInferenceLogs({ limit: 1, offset: 1 }).entries[0]!;
    assert.deepEqual([summary!.requestId, summary!.requestIsBlob, summary!.responseIsBlob], [`r${ENTRIES - 2}`, true, false]);
  }));

  it('counts every match when it is filtered', () => withFramework((framework) => {
    for (let i = 0; i < ENTRIES; i++) framework.getStore().appendToStateJson(INFERENCE_LOG, inferenceEntry(i));
    const all = Array.from({ length: ENTRIES }, (_, i) => inferenceEntry(ENTRIES - 1 - i));
    for (const [query, matches] of [
      [{ agentName: 'other' }, (e: InferenceLogEntry) => e.agentName === 'other'],
      [{ errorsOnly: true }, (e: InferenceLogEntry) => !e.success],
      [{ pattern: 'FAILURE 1' }, (e: InferenceLogEntry) => /failure 1/.test(e.error ?? '')],
      [{ agentName: 'other', errorsOnly: true }, (e: InferenceLogEntry) => e.agentName === 'other' && !e.success],
    ] as const) {
      const expected = all.filter(matches);
      const got = framework.queryInferenceLogs({ ...query, limit: 3, offset: 1 });
      assert.deepEqual(got.entries.map((e) => e.entry), expected.slice(1, 4), JSON.stringify(query));
      assert.deepEqual(got.entries.map((e) => e.sequence), expected.slice(1, 4).map((e) => e.timestamp), JSON.stringify(query));
      assert.deepEqual([got.total, got.hasMore], [expected.length, 4 < expected.length], JSON.stringify(query));
    }
  }));

  it('reads the process log the same way', () => withFramework((framework) => {
    for (let i = 0; i < ENTRIES; i++) framework.getStore().appendToStateJson(PROCESS_LOG, processEntry(i));
    assert.equal(wholeReads(framework, PROCESS_LOG, () => {
      const got = framework.queryProcessLogs({ limit: 3, offset: 1 });
      assert.deepEqual(got.entries.map((e) => e.sequence), [2048, 2047, 2046]);
      assert.deepEqual(got.entries.map((e) => e.summary), [
        { timestamp: 2048, eventType: 'pong', moduleCount: 1, modulesRequestingInference: ['even'], modulesAddingMessages: [], responsesIsBlob: false },
        { timestamp: 2047, eventType: 'pong', moduleCount: 1, modulesRequestingInference: [], modulesAddingMessages: [], responsesIsBlob: false },
        { timestamp: 2046, eventType: 'ping', moduleCount: 1, modulesRequestingInference: [], modulesAddingMessages: [], responsesIsBlob: false },
      ]);
      assert.deepEqual([got.total, got.hasMore], [ENTRIES, true]);
      assert.deepEqual(framework.getProcessLog(7, false), { sequence: 7, entry: processEntry(7) });
    }), 0);
    // Blobbed responses name no module, so a module's filter leaves them out.
    const even = framework.queryProcessLogs({ moduleName: 'even', eventType: 'ping', limit: 2 });
    assert.deepEqual(even.entries.map((e) => e.sequence), [2046, 2034]);
    assert.equal(even.total, Array.from({ length: ENTRIES }, (_, i) => i).filter((i) => i % 6 === 0 && i % 5 !== 0).length);
  }));
});
