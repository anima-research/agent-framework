import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { TreeWatch } from '../src/modules/workspace/tree-watch.js';

describe('TreeWatch', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  let top = '', root = '', seen: string[] = [], open: TreeWatch[] = [];
  const at = (path: string) => join(root, path);
  const put = (path: string, text = 'x') => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), text); };
  const start = async (ignored: (path: string, isDirectory: boolean) => boolean = () => false) => {
    const watch = new TreeWatch(root, { ignored, stabilityThreshold: 100, pollInterval: 20 });
    open.push(watch);
    for (const op of ['add', 'change', 'unlink']) watch.on(op, (path: string) => seen.push(`${op} ${relative(root, path)}`));
    watch.on('error', (error: Error) => seen.push(`error ${error.message}`));
    await new Promise<void>((r) => watch.once('ready', r));
    // The system's stream starts a little after fs.watch returns.
    for (let i = 0; !seen.some((s) => s.includes('probe')) && i < 100; i++) { put(`probe${i}`); await sleep(100); }
    await quiet();
    seen = [];
    return watch;
  };
  const quiet = async () => { for (let n = -1; n !== seen.length;) { n = seen.length; await sleep(500); } };
  /** What is reported once `change` is done, sorted. */
  const after = async (change: () => void) => { change(); await quiet(); const was = seen; seen = []; return was.sort(); };

  beforeEach(() => { top = mkdtempSync(join(realpathSync(tmpdir()), 'tree-watch-')); root = join(top, 'root'); mkdirSync(root); seen = []; });
  afterEach(async () => { for (const w of open) await w.close(); open = []; rmSync(top, { recursive: true, force: true }); });

  it('reports what is made, changed and removed, at any depth, and nothing that was there', async () => {
    put('a'); put('sub/deep/b');
    await start();
    assert.deepEqual(await after(() => put('a', 'other')), ['change a']);
    assert.deepEqual(await after(() => put('new/dir/c')), ['add new/dir/c']);
    assert.deepEqual(await after(() => put('new/dir/c', 'other')), ['change new/dir/c']);
    assert.deepEqual(await after(() => rmSync(at('sub'), { recursive: true })), ['unlink sub/deep/b']);
    assert.deepEqual(await after(() => fs.chmodSync(at('a'), 0o600)), [], 'its mode is not its content');
    assert.deepEqual(await after(() => symlinkSync('/etc/hosts', at('link'))), ['add link']);
  });

  it('looks into a directory that is moved in, and knows what was in one moved out', async () => {
    mkdirSync(join(top, 'tree/x'), { recursive: true });
    writeFileSync(join(top, 'tree/x/f'), '1'); writeFileSync(join(top, 'tree/g'), '1');
    await start();
    assert.deepEqual(await after(() => renameSync(join(top, 'tree'), at('tree'))), ['add tree/g', 'add tree/x/f']);
    assert.deepEqual(await after(() => put('tree/x/f', '22')), ['change tree/x/f']);
    assert.deepEqual(await after(() => renameSync(at('tree'), at('tree2'))), ['add tree2/g', 'add tree2/x/f', 'unlink tree/g', 'unlink tree/x/f']);
    assert.deepEqual(await after(() => renameSync(at('tree2'), join(top, 'tree'))), ['unlink tree2/g', 'unlink tree2/x/f']);
  });

  it('reports a save by rename as a change, and a name whose case or accent changes under both', async () => {
    put('a'); put('case'); put('caf\u00e9');
    await start();
    assert.deepEqual(await after(() => { put('.a.tmp', 'saved'); renameSync(at('.a.tmp'), at('a')); }), ['change a']);
    assert.deepEqual(await after(() => renameSync(at('case'), at('CASE'))), ['add CASE', 'unlink case']);
    assert.deepEqual(await after(() => writeFileSync(at('cafe\u0301'), 'other')), ['change caf\u00e9'], 'as the directory spells it');
  });

  it('reports a file once it is written, and one that is gone by then not at all', async () => {
    await start();
    put('slow');
    for (let i = 0; i < 12; i++) { await sleep(40); appendFileSync(at('slow'), 'more'); assert.deepEqual(seen, []); }
    assert.deepEqual(await after(() => {}), ['add slow']);
    assert.deepEqual(await after(() => { put('brief'); rmSync(at('brief')); }), []);
  });

  it('passes over what it is told to, with all beneath it', async () => {
    put('skip/a'); put('keep/skip');
    await start((path, isDirectory) => path.split('/')[0] === 'skip' && (isDirectory || path.includes('/')));
    assert.deepEqual(await after(() => { put('skip/a', '2'); put('skip/new/b'); put('keep/skip', '2'); }), ['change keep/skip']);
  });

  it('looks only at what an event names', async () => {
    for (let i = 0; i < 50; i++) put(`d/${i}`);
    await start();
    const { lstat } = fs.promises; const looked: string[] = [];
    fs.promises.lstat = (async (path: string, ...rest: []) => { looked.push(relative(root, path)); return lstat(path, ...rest); }) as typeof lstat;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await after(() => { put('d/.7.tmp', 'saved'); renameSync(at('d/.7.tmp'), at('d/7')); }), ['change d/7']);
    } finally { fs.promises.lstat = lstat; syncBuiltinESMExports(); }
    assert.deepEqual([...new Set(looked)].filter((p) => p !== 'd/.7.tmp'), ['d/7']);
  });

  it('is one watch, however many files there are', async () => {
    for (let i = 0; i < 3000; i++) put(`d${i % 60}/f${i}`);
    const { watch } = fs; let watches = 0;
    fs.watch = ((...a: Parameters<typeof watch>) => { watches++; return watch(...a); }) as typeof watch;
    syncBuiltinESMExports();
    try { await start(); } finally { fs.watch = watch; syncBuiltinESMExports(); }
    assert.equal(watches, 1);
    assert.deepEqual(await after(() => put('d7/f7', 'other')), ['change d7/f7']);
    const many = await after(() => { for (let i = 0; i < 2000; i++) put(`many/m${i % 7}/${i}`); });
    assert.equal(new Set(many).size, 2000);
    assert.equal(many.length, 2000, 'each once');
  });

  it("reports nothing once it's closed", async () => {
    const watch = await start();
    put('late');
    await watch.close();
    await quiet();
    assert.deepEqual(seen, []);
  });

  it("is ready where there is no root, which is for the caller to wait for", async () => {
    const watch = new TreeWatch(join(top, 'none'), { ignored: () => false, stabilityThreshold: 100, pollInterval: 20 });
    open.push(watch);
    watch.on('error', (error) => assert.fail(error));
    await new Promise<void>((r) => watch.once('ready', r));
  });
});
