/**
 * The store the framework opens at storePath is opened with the blobCacheSize
 * it is given (FrameworkConfig.blobCacheSize, else
 * AGENT_FRAMEWORK_BLOB_CACHE_SIZE), so an agent whose history holds large
 * media isn't held to chronicle's 1,000-blob default.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module } from '../src/index.js';
import { storeBlobCacheSize } from '../src/store-blob-cache.js';
import { MockMembrane } from './helpers/mock-membrane.js';

function tempDir(t: import('node:test').TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'blob-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseConfig(storePath: string) {
  return { storePath, membrane: new MockMembrane().asMembrane(), agents: [], modules: [] as Module[],
    syncIntervalMs: 0, maintenanceIntervalMs: 0 };
}

/** Every file under the store's blobs/ directory. */
function blobFiles(storePath: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(join(storePath, 'blobs'));
  return out;
}

/**
 * Stores two blobs through the framework's store, reads each once, removes
 * their files and reads the first again: a store that caches blobs answers
 * that read from memory, one opened with blobCacheSize 0 has to go to the
 * file. Chronicle keeps the blob it read last even at 0, so the read is of
 * the blob read before it.
 */
async function readsAfterTheFileIsGone(t: import('node:test').TestContext, config: Record<string, unknown>): Promise<boolean> {
  const storePath = join(tempDir(t), 'store');
  const framework = await AgentFramework.create({ ...baseConfig(storePath), ...config } as Parameters<typeof AgentFramework.create>[0]);
  try {
    const store = framework.getStore();
    const before = new Set(blobFiles(storePath));
    const first = store.storeBlob(Buffer.from('an image, as far as the cache knows'), 'image/png');
    const second = store.storeBlob(Buffer.from('another image, read after it'), 'image/png');
    assert.ok(store.getBlob(first), 'the first blob reads back while its file is there');
    assert.ok(store.getBlob(second), 'the second blob reads back while its file is there');
    const added = blobFiles(storePath).filter((file) => !before.has(file));
    assert.equal(added.length, 2, 'storing the blobs wrote two files');
    for (const file of added) rmSync(file);
    try {
      return store.getBlob(first) !== null;
    } catch {
      return false;
    }
  } finally {
    await framework.stop();
  }
}

test('blobCacheSize 0 opens the store with no blob cache', async (t) => {
  assert.equal(await readsAfterTheFileIsGone(t, { blobCacheSize: 0 }), false);
});

test('without blobCacheSize the store keeps chronicle\'s default cache', async (t) => {
  const saved = process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE;
  delete process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE;
    else process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE = saved;
  });
  assert.equal(await readsAfterTheFileIsGone(t, {}), true);
});

test('AGENT_FRAMEWORK_BLOB_CACHE_SIZE sets the cache when the config does not', async (t) => {
  const saved = process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE;
  process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE = '0';
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE;
    else process.env.AGENT_FRAMEWORK_BLOB_CACHE_SIZE = saved;
  });
  assert.equal(await readsAfterTheFileIsGone(t, {}), false);
});

test('a bad blobCacheSize is refused before the store is opened', async (t) => {
  const storePath = join(tempDir(t), 'store');
  await assert.rejects(
    AgentFramework.create({ ...baseConfig(storePath), blobCacheSize: -1 } as Parameters<typeof AgentFramework.create>[0]),
    /blobCacheSize must be a whole number of blobs, 0 or more/,
  );
  assert.throws(() => statSync(storePath), /ENOENT/, 'no store was created');
});

test('storeBlobCacheSize: config first, then the variable, else chronicle\'s default', () => {
  assert.equal(storeBlobCacheSize(64, { AGENT_FRAMEWORK_BLOB_CACHE_SIZE: '0' }), 64);
  assert.equal(storeBlobCacheSize(undefined, { AGENT_FRAMEWORK_BLOB_CACHE_SIZE: ' 32 ' }), 32);
  assert.equal(storeBlobCacheSize(undefined, { AGENT_FRAMEWORK_BLOB_CACHE_SIZE: '' }), undefined);
  assert.equal(storeBlobCacheSize(undefined, {}), undefined);
  for (const bad of ['-1', '1.5', '1e3', 'lots', '0x10']) {
    assert.throws(() => storeBlobCacheSize(undefined, { AGENT_FRAMEWORK_BLOB_CACHE_SIZE: bad }), /AGENT_FRAMEWORK_BLOB_CACHE_SIZE/, bad);
  }
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => storeBlobCacheSize(bad, {}), /blobCacheSize must be/, String(bad));
  }
});
