import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { TreeWatch } from '../src/modules/workspace/tree-watch.js';
import { MountWatcher } from '../src/modules/workspace/watcher.js';

describe('TreeWatch', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  let top = '', root = '', seen: string[] = [], open: Array<{ close(): Promise<void> }> = [], controls = 0;
  const at = (path: string) => join(root, path);
  const put = (path: string, text = 'x') => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), text); };
  const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 20_000; !done(); await sleep(20)) assert.ok(Date.now() < end, `${what}; seen: ${seen.slice(0, 20).join(', ')}`);
  };
  const options = { ignored: () => false, stabilityThreshold: 100, pollInterval: 20, startingMs: 0 };
  const listen = (watch: TreeWatch) => {
    open.push(watch);
    for (const op of ['add', 'change', 'unlink']) watch.on(op, (path: string) => seen.push(`${op} ${relative(root, path)}`));
    watch.on('error', (error: Error) => seen.push(`error ${error.message}`));
    return new Promise<void>((r) => watch.once('ready', r));
  };
  /** The system's stream starts a little after fs.watch returns: waits until a probe comes through. */
  const flows = async () => {
    for (let i = 0; !seen.some((s) => s.startsWith('add control')) && i < 50; i++) { put(`control${controls++}`); await sleep(200); }
    await until('a probe is reported', () => seen.some((s) => s.startsWith('add control')));
    await expect(() => {}, []);
  };
  const start = async (ignored: (path: string, isDirectory: boolean) => boolean = () => false) => {
    // Events of what was made just before can still come.
    await sleep(1000);
    const watch = new TreeWatch(root, { ...options, ignored });
    await listen(watch);
    await flows();
    return watch;
  };
  /** Asserts that `change` has just these reported: all of them, then a file made after it, then nothing more. */
  const expect = async (change: () => void, expected: string[], why?: string) => {
    change();
    await until(`all of ${expected.slice(0, 9).join(', ')}`, () => expected.every((e) => seen.includes(e)));
    const control = `control${controls++}`;
    put(control);
    // A busy system can lose the event of one write.
    let tries = 0;
    await until('what is made after it', () => { if (++tries % 50 === 0) put(control, `${tries}`); return seen.includes(`add ${control}`); });
    await sleep(300);
    const was = seen.filter((s) => !/^(add|change) control/.test(s));
    seen = [];
    assert.deepEqual(was.sort(), [...expected].sort(), why);
  };
  /** Puts `with` in the place of a function of node:fs/promises or node:fs for as long as `run` takes. */
  const instead = async (of: object, name: string, by: unknown, run: () => Promise<unknown>) => {
    const real = (of as Record<string, unknown>)[name];
    (of as Record<string, unknown>)[name] = by; syncBuiltinESMExports();
    try { await run(); } finally { (of as Record<string, unknown>)[name] = real; syncBuiltinESMExports(); }
  };

  beforeEach(() => { top = mkdtempSync(join(realpathSync(tmpdir()), 'tree-watch-')); root = join(top, 'root'); mkdirSync(root); seen = []; });
  afterEach(async () => { for (const w of open) await w.close(); open = []; rmSync(top, { recursive: true, force: true }); });

  it('reports what is made, changed and removed, at any depth, and nothing that was there', async () => {
    put('a'); put('sub/deep/b');
    await start();
    await expect(() => put('a', 'other'), ['change a']);
    await expect(() => put('new/dir/c'), ['add new/dir/c']);
    await expect(() => put('new/dir/c', 'other'), ['change new/dir/c']);
    await expect(() => rmSync(at('sub'), { recursive: true }), ['unlink sub/deep/b']);
    await expect(() => fs.chmodSync(at('a'), 0o600), ['change a'], 'the module keeps its mode');
    await expect(() => utimesSync(at('a'), 1e9, 1e9), ['change a']);
    const before = statSync(at('a'));
    await expect(() => { writeFileSync(at('a'), 'OTHER'); utimesSync(at('a'), 1e9, 1e9); }, ['change a'], 'of the same size and time');
    assert.deepEqual([statSync(at('a')).mtimeMs, statSync(at('a')).size], [before.mtimeMs, before.size], 'premise');
    await expect(() => symlinkSync('/etc/hosts', at('link')), ['add link']);
  });

  it('looks into a directory that is moved in, and knows what was in one moved out', async () => {
    mkdirSync(join(top, 'tree/x'), { recursive: true });
    writeFileSync(join(top, 'tree/x/f'), '1'); writeFileSync(join(top, 'tree/g'), '1');
    await start();
    await expect(() => renameSync(join(top, 'tree'), at('tree')), ['add tree/g', 'add tree/x/f']);
    await expect(() => put('tree/x/f', '22'), ['change tree/x/f']);
    await expect(() => renameSync(at('tree'), at('tree2')), ['add tree2/g', 'add tree2/x/f', 'unlink tree/g', 'unlink tree/x/f']);
    await expect(() => renameSync(at('tree2'), join(top, 'tree')), ['unlink tree2/g', 'unlink tree2/x/f']);
  });

  it('reports a save by rename as a change, and a name whose case or accent changes under both', async () => {
    put('a'); put('case'); put('caf\u00e9');
    await start();
    await expect(() => { put('.a.tmp', 'saved'); renameSync(at('.a.tmp'), at('a')); }, ['change a']);
    await expect(() => renameSync(at('case'), at('CASE')), ['add CASE', 'unlink case']);
    await expect(() => writeFileSync(at('cafe\u0301'), 'other'), ['change caf\u00e9'], 'as the directory spells it');
  });

  it('reports a file once it is written, and one that is gone by then not at all', async () => {
    await start();
    put('slow');
    for (let i = 0; i < 12; i++) { await sleep(40); appendFileSync(at('slow'), 'more'); assert.deepEqual(seen, []); }
    await expect(() => {}, ['add slow']);
    await expect(() => { put('brief'); rmSync(at('brief')); }, []);
  });

  it('passes over what it is told to, with all beneath it', async () => {
    put('skip/a'); put('keep/skip');
    await start((path, isDirectory) => path.split('/')[0] === 'skip' && (isDirectory || path.includes('/')));
    await expect(() => { put('skip/a', '2'); put('skip/new/b'); put('keep/skip', '2'); }, ['change keep/skip']);
  });

  it('looks only at the file an event names, without reading its directory', async () => {
    for (let i = 0; i < 50; i++) put(`d/${i}`);
    await start();
    const { lstat, readdir } = fs.promises; const looked = new Set<string>(); const read: string[] = [];
    await instead(fs.promises, 'lstat', (path: string, ...rest: []) => { looked.add(relative(root, path)); return lstat(path, ...rest); }, () =>
      instead(fs.promises, 'readdir', (path: string, ...rest: []) => { read.push(relative(root, path)); return readdir(path, ...rest); }, () =>
        expect(() => put('d/7', 'other'), ['change d/7'])));
    assert.deepEqual([[...looked].filter((p) => !p.startsWith('control')), read.filter((p) => p !== '')], [['d/7'], []]);
  });

  it('is one watch, however many files there are', async () => {
    for (let i = 0; i < 3000; i++) put(`d${i % 60}/f${i}`);
    const { watch } = fs; let watches = 0;
    await instead(fs, 'watch', (...a: Parameters<typeof watch>) => { watches++; return watch(...a); }, () => start());
    assert.equal(watches, 1);
    await expect(() => put('d7/f7', 'other'), ['change d7/f7']);
    const made = Array.from({ length: 2000 }, (_, i) => `many/m${i % 7}/${i}`);
    await expect(() => made.forEach((path) => put(path)), made.map((path) => `add ${path}`));
    await expect(() => rmSync(at('many'), { recursive: true }), made.map((path) => `unlink ${path}`));
  });

  it('reports what happens while it first reads', async () => {
    put('a'); put('z/was'); mkdirSync(join(top, 'tree/x'), { recursive: true }); writeFileSync(join(top, 'tree/x/f'), '1');
    const { readdir } = fs.promises; let held = false, release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    await instead(fs.promises, 'readdir', async (path: string, ...rest: []) => { if (path === at('z')) { held = true; await gate; } return readdir(path, ...rest); }, async () => {
      const ready = listen(new TreeWatch(root, options));
      await until('the reading is held', () => held);
      renameSync(join(top, 'tree'), at('z/tree'));
      for (let i = 0; i < 20; i++) { put('z/was', `${i}`); put('z/late', `${i}`); await sleep(50); }
      release();
      await ready;
      await until('all are told of', () => seen.includes('change z/was') && seen.some((s) => s.endsWith(' z/late')) && seen.some((s) => s.endsWith(' z/tree/x/f')));
    });
  });

  it('reports what changed during its first reading whenever the event comes, and nothing from before', async () => {
    put('a'); put('told'); put('b/c'); put('moved/x/f'); put('moved/g'); put('still/h');
    for (const path of ['a', 'told', 'b/c', 'moved/x/f', 'moved/g', 'still/h']) utimesSync(at(path), 1e9, 1e9);
    await sleep(1500);
    // The system's own events are left out, to send them late and alone.
    const { watch } = fs; let heard = (_event: string, _name: string | null): void => {};
    await instead(fs, 'watch', (path: string, _options: object, listener: typeof heard) => { heard = listener; return watch(path, () => {}); }, async () => {
      const { readdir } = fs.promises;
      await instead(fs.promises, 'readdir', async (path: string, ...rest: []) => { if (path === at('b')) writeFileSync(at('b/c'), 'other'); if (path === root) { renameSync(at('moved'), at('moved2')); renameSync(at('moved2'), at('moved')); } return readdir(path, ...rest); }, () => listen(new TreeWatch(root, options)));
      await until('their times tell', () => seen.length >= 3);
      for (const name of ['a', 'still']) heard('rename', name);
      await sleep(600);
      assert.deepEqual([...seen].sort(), ['change b/c', 'change moved/g', 'change moved/x/f']);
      seen = [];
      for (const name of ['a', 'moved', 'b/c']) heard('rename', name);
      await sleep(600);
      assert.deepEqual(seen, [], 'once');
    });
  });

  it('misses nothing while another mount is attached and let go of', async () => {
    const files = Array.from({ length: 200 }, (_, i) => `d/${i}`);
    for (const path of files) put(path);
    const first = await start();
    const other = join(top, 'other');
    mkdirSync(other);
    let second: TreeWatch | undefined;
    for (const [i, path] of files.entries()) {
      if (i % 4 === 0) { await second?.close(); open.push(second = new TreeWatch(other, options)); }
      put(path, 'other');
      await sleep(25);
    }
    await until('all are told of', () => files.every((path) => seen.includes(`change ${path}`)));
    await first.close();
  });

  it('reports as gone what an event names and was gone before it was first read', async () => {
    put('d/kept'); put('d/skip/x'); utimesSync(at('d/kept'), 1e9, 1e9);
    await sleep(1500);
    // The system's own events are left out.
    const { watch } = fs; let heard = (_event: string, _name: string | null): void => {};
    await instead(fs, 'watch', (path: string, _options: object, listener: typeof heard) => { heard = listener; return watch(path, () => {}); }, async () => {
      const ready = listen(new TreeWatch(root, { ...options, startingMs: 5000, ignored: (path, isDirectory) => isDirectory && path === 'd/skip' }));
      for (const name of ['d/old', 'd/sub/x', 'd/skip', 'd/kept', 'root']) heard('rename', name);
      await ready;
      heard('rename', 'd/late');
      await until('all are told of', () => seen.length >= 3);
      fs.chmodSync(at('d'), 0o700);
      heard('rename', 'd');
      await sleep(600);
      assert.deepEqual([...seen].sort(), ['unlink d/late', 'unlink d/old', 'unlink d/sub/x'], 'not the root, nor what is there or passed over, nor what is in a directory whose mode changed');
    });
  });

  it('asks a parent once about a directory it lists and that is not to be found', async () => {
    put('d/gone/f'); put('a');
    const watch = await start();
    const { readdir } = fs.promises; let asked = 0;
    await instead(fs.promises, 'readdir', async (path: string, ...rest: []) => { if (path === at('d/gone')) { asked++; throw Object.assign(new Error('stale'), { code: 'ENOENT' }); } return readdir(path, ...rest); }, async () => {
      (watch as unknown as { heard(name: string): void }).heard('d/gone/new');
      await expect(() => put('a', 'other'), ['change a']);
    });
    assert.ok(asked <= 3, `asked ${asked} times`);
  });

  it('is not led astray by a directory renamed, or replaced by a link, in the same burst', async () => {
    put('busy/a'); put('src/leaf'); put('elsewhere/real');
    await start();
    for (const [from, to] of [['src', 'SRC'], ['SRC', 'src']] as const) {
      await expect(() => { put('busy/a', from); put(`${from}/leaf`, from); renameSync(at(from), at(to)); }, ['change busy/a', `unlink ${from}/leaf`, `add ${to}/leaf`]);
    }
    await expect(() => { put('src/leaf', 'again'); renameSync(at('src'), at('moved')); symlinkSync(at('elsewhere'), at('src')); }, ['unlink src/leaf', 'add moved/leaf', 'add src']);
  });

  it('reports no pipe, nor a file that became one', async () => {
    await start();
    await expect(() => { execFileSync('mkfifo', [at('pipe')]); }, []);
    await expect(() => { put('brief'); renameSync(at('pipe'), at('brief')); }, []);
  });

  it('is attached again by its MountWatcher where the system refused it, or ended it', async () => {
    const { watch } = fs; let refuse = true, last: ReturnType<typeof watch> | undefined; const errors: string[] = []; let ready = 0;
    await instead(fs, 'watch', (...a: Parameters<typeof watch>) => { if (refuse) { refuse = false; throw Object.assign(new Error('too many'), { code: 'EMFILE' }); } return last = watch(...a); }, async () => {
      const mount = new MountWatcher({ name: 'm', path: root, mode: 'read-write', watch: 'always', watchDebounceMs: 20, watchRootPollMs: 50 },
        (changes) => { for (const { op, path } of changes) seen.push(`${op} ${path}`); }, { onError: (error) => errors.push(error.message), onReady: () => ready++ });
      open.push({ close: () => mount.stop() });
      mount.start();
      for (const expected of [['too many'], ['too many', 'gone']]) {
        await until('it is ready', () => ready === expected.length);
        seen = [];
        for (let i = 0; seen.length === 0 && i < 50; i++) { put(`control${controls++}`); await sleep(200); }
        await until('it reports', () => seen.some((s) => s.startsWith('created control')));
        assert.deepEqual(errors, expected);
        last!.emit('error', new Error('gone'));
      }
    });
  });

  it('reports a file named like the root as any other, with no new watch', async () => {
    let attached = 0, ready = () => {};
    const isReady = new Promise<void>((r) => { ready = r; });
    const mount = new MountWatcher({ name: 'm', path: root, mode: 'read-write', watch: 'always', watchDebounceMs: 20, watchRootPollMs: 50 },
      (changes) => { for (const { op, path } of changes) seen.push(`${{ created: 'add', modified: 'change', deleted: 'unlink' }[op]} ${path}`); }, { onReady: ready, onReattach: () => attached++ });
    open.push({ close: () => mount.stop() });
    mount.start();
    await isReady;
    await flows();
    await expect(() => put('root'), ['add root']);
    await expect(() => put('root', 'other'), ['change root']);
    await expect(() => rmSync(at('root')), ['unlink root']);
    const made = Array.from({ length: 3000 }, (_, i) => `many/m${i % 7}/${i}`);
    await expect(() => made.forEach((path) => put(path)), made.map((path) => `add ${path}`), 'nor for more than the system keeps');
    assert.equal(attached, 0);
  });

  it("reports nothing once it's closed", async () => {
    const watch = await start();
    put('late');
    await watch.close();
    await sleep(600);
    assert.deepEqual(seen, []);
  });

  it("is ready where there is no root, which is for the caller to wait for", async () => {
    const watch = new TreeWatch(join(top, 'none'), options);
    open.push(watch);
    watch.on('error', (error) => assert.fail(error));
    await new Promise<void>((r) => watch.once('ready', r));
  });
});
