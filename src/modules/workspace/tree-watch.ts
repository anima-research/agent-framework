/**
 * One recursive watch over a whole directory, for macOS, with the events of
 * chokidar's that MountWatcher uses.
 *
 * chokidar 4 watches every file and directory by itself. On macOS each of
 * those watches makes the process's one FSEventStream again, with the paths of
 * all of them, while the main thread waits (Bun does so for every path, Node
 * for every directory), and so does each close. 3,000 files took 29 s to
 * watch and 20 s to let go of, and the time grows faster than their number.
 *
 * `fs.watch` says only that something happened at a path, so this keeps what
 * is in each directory and tells from the disk whether a file is new, changed
 * or gone. Where it can't be sure it says "changed": the module reads each path
 * it is told of, and one that is as it was makes no event. It doesn't follow
 * symlinks: a link is reported as a file is.
 */

import { EventEmitter } from 'node:events';
import { watch, type Dirent, type FSWatcher, type Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

interface KnownFile {
  size: number; mtimeMs: number; ctimeMs: number; ino: number;
  /** Taken in by the first reading, and not reported since. */
  silent?: true;
}
type Known = KnownFile | 'directory';

interface Settling { op: 'add' | 'change'; seen: KnownFile; since: number }

const factsOf = ({ size, mtimeMs, ctimeMs, ino }: Stats): KnownFile => ({ size, mtimeMs, ctimeMs, ino });
const alike = (a: KnownFile, b: KnownFile): boolean => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
const isFile = (entry: Stats | Dirent): boolean => entry.isFile() || entry.isSymbolicLink();
const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
const folded = (name: string): string => name.normalize('NFC').toLowerCase();
const under = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`);
const partsOf = (path: string): [dir: string, name: string] => {
  const slash = path.lastIndexOf('/');
  return [path.slice(0, Math.max(slash, 0)), path.slice(slash + 1)];
};

/** How long after the last watch was made or closed the system's stream is surely the new one. */
const STREAM_MADE_MS = 1000;

export interface TreeWatchOptions {
  /** Whether a path relative to the root is passed over, with all beneath it. */
  ignored(relativePath: string, isDirectory: boolean): boolean;
  /** A file is reported once its size and times have stood still this long. */
  stabilityThreshold: number;
  pollInterval: number;
  /** How long after the start the event of a path that was gone before it was ever read can come. */
  startingMs: number;
}

export class TreeWatch extends EventEmitter {
  private static readonly open = new Set<TreeWatch>();
  private static streamTimer: ReturnType<typeof setTimeout> | null = null;
  private watcher: FSWatcher | null = null;
  /** What each directory held when last read, by its path relative to the root. */
  private readonly dirs = new Map<string, Map<string, Known>>();
  /** Paths something happened at, to be looked at; '' for the whole tree. */
  private readonly due = new Set<string>();
  private looking = true;
  private readonly settling = new Map<string, Settling>();
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly startedAt = Date.now();

  constructor(private readonly root: string, private readonly options: TreeWatchOptions) {
    super();
    let failed: unknown;
    try {
      // Before the first read, so that nothing between the two is missed.
      this.watcher = watch(root, { recursive: true }, (_event, name) => this.heard(name));
      this.watcher.on('error', (error) => this.ended(error));
    } catch (error) {
      failed = error;
    }
    if (this.watcher) TreeWatch.streamMadeAgain();
    TreeWatch.open.add(this);
    // Later, when the listeners are there.
    setImmediate(() => void this.start(failed));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.removeAllListeners();
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.settling.clear();
    TreeWatch.open.delete(this);
    if (this.watcher) TreeWatch.streamMadeAgain();
    this.watcher?.close();
    this.watcher = null;
  }

  /** The process has one stream for all its watches. It is made again with each, and what happens meanwhile is lost to the others. */
  private static streamMadeAgain(): void {
    if (TreeWatch.streamTimer) clearTimeout(TreeWatch.streamTimer);
    if (TreeWatch.open.size === 0) return;
    TreeWatch.streamTimer = setTimeout(() => {
      for (const watch of TreeWatch.open) {
        watch.due.add('');
        void watch.look();
      }
    }, STREAM_MADE_MS);
    TreeWatch.streamTimer.unref();
  }

  private async start(failed: unknown): Promise<void> {
    if (this.closed) return;
    if (failed !== undefined) {
      // A root that isn't there has nothing to read.
      if (isMissing(failed)) this.emit('ready');
      return this.ended(isMissing(failed) ? undefined : failed);
    }
    await this.read('', { report: false });
    if (this.closed) return;
    this.emit('ready');
    // What changed during that reading may be in it already, and its events come before or after: compare() tells.
    await this.read('', { report: true, starting: true });
    this.looking = false;
    void this.look();
  }

  private *filesIn(dir: string): Generator<[path: string, facts: KnownFile]> {
    for (const [name, kind] of this.dirs.get(dir) ?? []) {
      if (kind === 'directory') yield* this.filesIn(under(dir, name));
      else yield [under(dir, name), kind];
    }
  }

  private fail(error: unknown): void {
    if (!this.closed) this.emit('error', error);
  }

  /** There is no stream (any more). As when the root is gone, the caller's next check of it attaches again. */
  private ended(error: unknown): void {
    if (error !== undefined) this.fail(error);
    if (!this.closed) this.emit('unlinkDir', this.root);
  }

  private heard(name: string | null): void {
    if (this.closed) return;
    if (name !== null) this.due.add(name);
    // The root's own events come under its name. One also stands for more changes than the system kept.
    if (name === null || name === basename(this.root)) this.due.add('');
    void this.look();
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      while (this.due.size > 0 && !this.closed) {
        const byDir = new Map<string, Set<string>>();
        // Taken out before anything is waited for: what comes meanwhile is for the next round.
        const due = [...this.due];
        this.due.clear();
        if (Date.now() - this.startedAt < this.options.startingMs) await this.reportNeverSeen(due);
        for (const path of due) {
          if (path === '' || this.options.ignored(path, false)) continue;
          // A directory not known yet is found, and read whole, from the nearest one that is.
          let [dir, name] = partsOf(path);
          while (dir !== '' && !this.dirs.has(dir)) [dir, name] = partsOf(dir);
          byDir.set(dir, (byDir.get(dir) ?? new Set()).add(name));
        }
        if (due.includes('')) await this.read('', { report: true });
        // Parents first: what is found there can say that a directory is no longer the one that was known.
        for (const dir of [...byDir.keys()].sort((a, b) => a.length - b.length)) {
          if (this.closed) return;
          const names = byDir.get(dir)!;
          if (dir !== '' && !this.dirs.has(dir)) for (const name of names) this.due.add(under(dir, name));
          else if (!await this.onlyChanged(dir, names)) await this.read(dir, { report: true, names });
        }
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.looking = false;
    }
  }

  /** Reports as gone what an event names, isn't there, and wasn't when it was first looked for: the module may know it from before the start. */
  private async reportNeverSeen(paths: readonly string[]): Promise<void> {
    await Promise.all(paths.map(async (path) => {
      const [dir, name] = partsOf(path);
      // The root's own events come under its name, and say nothing of a file.
      if (path === '' || path === basename(this.root) || this.dirs.get(dir)?.has(name)) return;
      // Nothing tells whether it was a file or a directory.
      if (this.options.ignored(path, false) || this.options.ignored(path, true)) return;
      if (!await this.statsOf(path) && !this.closed) this.emit('unlink', join(this.root, path));
    }));
  }

  /** Whether all of these are files that were known and are still there, which takes no reading of their directory. */
  private async onlyChanged(dir: string, names: ReadonlySet<string>): Promise<boolean> {
    const known = this.dirs.get(dir);
    for (const name of names) if (known?.has(name) ? known.get(name) === 'directory' : !this.settling.has(under(dir, name))) return false;
    for (const name of names) {
      const was = known?.get(name);
      const stats = await this.statsOf(under(dir, name));
      if (this.closed) return true;
      if (!stats || !isFile(stats)) return false;
      this.compare(dir, name, was, factsOf(stats));
    }
    return true;
  }

  /** Whether a directory the first reading took in was moved here since the start: that changes its ctime alone. */
  private async movedIn(path: string): Promise<boolean> {
    const stats = await this.statsOf(path);
    return stats !== null && stats.ctimeMs >= this.startedAt && stats.mtimeMs < this.startedAt;
  }

  private async statsOf(path: string): Promise<Stats | null> {
    try {
      return await lstat(join(this.root, path));
    } catch (error) {
      if (!isMissing(error)) this.fail(error);
      return null;
    }
  }

  /**
   * Has a file reported if it isn't what it `was` before its stats were asked for, or if the first reading took it
   * in and it had changed since the start by then.
   */
  private compare(dir: string, name: string, was: Known | undefined, now: KnownFile): void {
    // Reported meanwhile, so these may be older than that.
    if (this.dirs.get(dir)?.get(name) !== was) this.due.add(under(dir, name));
    else if (was === undefined || was === 'directory') this.settle(under(dir, name), 'add', now);
    else if (!alike(was, now) || was.silent && now.ctimeMs >= this.startedAt) this.settle(under(dir, name), 'change', now);
  }

  /**
   * Reads a directory and reports what is new, changed or gone in it. With
   * `names`, only those files and directories are looked into, besides new
   * ones; without, all of them. `listed` says that its parent was just read,
   * and `starting` that this is the comparison after the first reading.
   */
  private async read(dir: string, { report, names, listed, starting }: { report: boolean; names?: ReadonlySet<string>; listed?: boolean; starting?: boolean }): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(join(this.root, dir), { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) this.fail(error);
      // Gone since, which its parent shows. The event that says so can be lost.
      else if (dir !== '' && !listed) this.due.add(dir);
      return;
    }
    if (this.closed) return;
    const known = this.dirs.get(dir) ?? new Map<string, Known>();
    this.dirs.set(dir, known);
    const here = new Map(entries.map((e) => [e.name, e]));
    for (const [name, was] of [...known]) {
      const now = here.get(name);
      if (!now || (was === 'directory' ? !now.isDirectory() : !isFile(now))) this.gone(under(dir, name));
    }
    const wanted = new Set<string>();
    const otherwise = new Set<string>();
    for (const name of names ?? []) {
      if (here.has(name)) wanted.add(name);
      else {
        // A new file that was settling isn't known yet.
        this.settling.delete(under(dir, name));
        otherwise.add(folded(name));
      }
    }
    // An event can spell a name otherwise than the directory does: its case, or how an accent is written.
    if (otherwise.size > 0) for (const name of here.keys()) if (otherwise.has(folded(name))) wanted.add(name);
    await Promise.all(entries.map(async (entry) => {
      const { name } = entry;
      const path = under(dir, name);
      const was = known.get(name);
      if (names && was !== undefined && !wanted.has(name)) return;
      if (this.options.ignored(path, entry.isDirectory())) return;
      if (entry.isDirectory()) {
        known.set(name, 'directory');
        // One moved here comes as a single event, as does one with more changes than the system kept.
        await this.read(path, { report, listed: true, starting });
        if (starting && was === 'directory' && await this.movedIn(path)) {
          for (const [file, facts] of this.filesIn(path)) if (facts.silent) this.settle(file, 'change', facts);
        }
      } else if (isFile(entry)) {
        const stats = await this.statsOf(path);
        if (!stats || this.closed) return;
        if (!report) known.set(name, { ...factsOf(stats), silent: true });
        else this.compare(dir, name, was, factsOf(stats));
      }
    }));
  }

  /** Forgets a path and reports the files that were there. */
  private gone(path: string): void {
    const [dir, name] = partsOf(path);
    const was = this.dirs.get(dir)?.get(name);
    this.dirs.get(dir)?.delete(name);
    if (was !== 'directory') {
      this.settling.delete(path);
      this.emit('unlink', join(this.root, path));
      return;
    }
    const files = [...this.filesIn(path)];
    const forget = (at: string): void => {
      for (const [child, kind] of this.dirs.get(at) ?? []) if (kind === 'directory') forget(under(at, child));
      this.dirs.delete(at);
    };
    forget(path);
    for (const [file] of files) this.emit('unlink', join(this.root, file));
  }

  /** Reports a file once it has stopped changing. */
  private settle(path: string, op: Settling['op'], seen: KnownFile): void {
    const had = this.settling.get(path);
    if (this.closed || had && alike(had.seen, seen)) return;
    this.settling.set(path, { op, seen, since: Date.now() });
    this.settleTimer ??= setTimeout(() => void this.checkSettling(), this.options.pollInterval);
  }

  private async checkSettling(): Promise<void> {
    await Promise.all([...this.settling].map(async ([path, was]) => {
      const stats = await this.statsOf(path);
      if (this.closed || this.settling.get(path) !== was) return;
      const [dir, name] = partsOf(path);
      // A directory that is gone under this name can still be found by it, in another case.
      const known = this.dirs.get(dir);
      if (!stats || !isFile(stats) || !known) {
        this.settling.delete(path);
        return;
      }
      const now = factsOf(stats);
      if (!alike(now, was.seen)) {
        this.settling.set(path, { op: was.op, seen: now, since: Date.now() });
      } else if (Date.now() - was.since >= this.options.stabilityThreshold) {
        this.settling.delete(path);
        known.set(name, now);
        this.emit(was.op, join(this.root, path));
      }
    }));
    if (this.closed) return;
    this.settleTimer = this.settling.size > 0 ? setTimeout(() => void this.checkSettling(), this.options.pollInterval) : null;
  }
}
