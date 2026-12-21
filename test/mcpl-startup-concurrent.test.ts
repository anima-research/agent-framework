import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentFramework } from '../src/framework.js';
import type { Membrane } from '@animalabs/membrane';

const here = dirname(fileURLToPath(import.meta.url));
const LEGACY = join(here, 'fixtures', 'legacy-version-server.mjs');
const SLOW_MS = 1500;

const slow = (id: string) => ({ id, command: process.execPath, args: [LEGACY, 'slow'], env: { SLOW_INIT_MS: String(SLOW_MS) } });
const membrane = { complete: async () => { throw new Error('not used'); } } as unknown as Membrane;

test('startup connects its servers at once: three that each take 1.5 s to answer initialize cost one wait, not three (#1128)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'startup-concurrent-'));
  try {
    const started = performance.now();
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'), membrane, modules: [],
      agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test' }],
      mcplServers: [slow('a'), slow('b'), slow('c')],
    });
    const took = performance.now() - started;
    try {
      const rows = framework.listMcplServers();
      assert.deepEqual(rows.map((row) => row.id).sort(), ['a', 'b', 'c']);
      assert.ok(rows.every((row) => row.connected), `every server connected: ${JSON.stringify(rows.map((row) => [row.id, row.connected]))}`);
      // One handshake's wait plus the rest of the start; one after another would be at least 3 × 1.5 s.
      assert.ok(took < 2 * SLOW_MS, `create() took ${Math.round(took)} ms, which is more than one server's wait with room; connected one after another it would be ${3 * SLOW_MS} ms or more`);
      assert.ok(took >= SLOW_MS, `create() took ${Math.round(took)} ms: the slow servers didn't slow it at all, so the fixture didn't wait`);
    } finally {
      await framework.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server whose initialize fails doesn't hold the others back, and is still reported as not connected (fail-open kept)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'startup-concurrent-'));
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'), membrane, modules: [],
      agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test' }],
      mcplServers: [slow('a'), { id: 'broken', command: process.execPath, args: [LEGACY, 'error'] }, slow('c')],
    });
    try {
      const rows = Object.fromEntries(framework.listMcplServers().map((row) => [row.id, row.connected]));
      assert.equal(rows.a, true);
      assert.equal(rows.c, true);
      assert.notEqual(rows.broken, true);
      assert.ok(errors.some((line) => line.startsWith('Failed to connect MCPL server "broken":')), `the failure is logged: ${JSON.stringify(errors)}`);
    } finally {
      await framework.stop();
    }
  } finally {
    console.error = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
