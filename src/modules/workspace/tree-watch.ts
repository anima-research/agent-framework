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
 * or gone. It doesn't follow symlinks: a link is reported as a file is.
 */

import { EventEmitter } from 'node:events';
import { watch, type Dirent, type FSWatcher, type Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

interface KnownFile { size: number; mtimeMs: number; ino: number }
type Known = KnownFile | 'directory';

interface Settling { op: 'add' | 'change'; seen: KnownFile; since: number }

const factsOf = (s: Stats): KnownFile => ({ size: s.size, mtimeMs: s.mtimeMs, ino: s.ino });
const alike = (a: KnownFile, b: KnownFile): boolean => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
const folded = (name: string): string => name.normalize('NFC').toLowerCase();
const under = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`);

export interface TreeWatchOptions {
  /** Whether a path relative to the root is passed over, with all beneath it. */
  ignored(relativePath: string, isDirectory: boolean): boolean;
  /** A file is reported once its size and times have stood still this long. */
  stabilityThreshold: number;
  pollInterval: number;
}

export class TreeWatch extends EventEmitter {
  private watcher: FSWatcher | null = null;
  /** What each directory held when last read, by its path relative to the root. */
  private readonly dirs = new Map<string, Map<string, Known>>();
  /** Paths something happened at, to be looked at. */
  private readonly due = new Set<string>();
  private looking = false;
  private readonly settling = new Map<string, Settling>();
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly root: string, private readonly options: TreeWatchOptions) {
    super();
    void this.start();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.removeAllListeners();
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.settling.clear();
    this.watcher?.close();
    this.watcher = null;
  }

  private async start(): Promise<void> {
    // After the constructor, so that the listeners are there.
    await Promise.resolve();
    if (this.closed) return;
    this.looking = true;
    try {
      // Before the first read, so that nothing between the two is missed.
      this.watcher = watch(this.root, { recursive: true }, (event, name) => this.heard(event, name));
      this.watcher.on('error', (error) => this.fail(error));
      await this.read('', { report: false });
    } catch (error) {
      // A root that isn't there is the caller's to wait for.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.fail(error);
    }
    this.looking = false;
    this.emit('ready');
    void this.look();
  }

  private fail(error: unknown): void {
    if (!this.closed) this.emit('error', error);
  }

  private heard(event: string, name: string | null): void {
    if (this.closed || name === null) return;
    // The root's own events come under its name, as those of an entry named like it do.
    if (name === basename(this.root) && !this.dirs.get('')?.has(name)) this.emit('raw', event, name);
    this.due.add(name);
    void this.look();
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      while (this.due.size > 0 && !this.closed) {
        const byDir = new Map<string, Set<string>>();
        for (const path of this.due) {
          if (this.options.ignored(path, false)) continue;
          // A directory not known yet is found, and read whole, from the nearest one that is.
          const parts = path.split('/');
          let name = parts.pop()!;
          while (parts.length > 0 && !this.dirs.has(parts.join('/'))) name = parts.pop()!;
          const dir = parts.join('/');
          byDir.set(dir, (byDir.get(dir) ?? new Set()).add(name));
        }
        this.due.clear();
        for (const [dir, names] of byDir) await this.read(dir, { report: true, names });
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.looking = false;
    }
  }

  /**
   * Reads a directory and reports what is new, changed or gone in it. With
   * `names`, only those files and directories are looked into, besides new
   * ones; without, all of them.
   */
  private async read(dir: string, { report, names }: { report: boolean; names?: ReadonlySet<string> }): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(join(this.root, dir), { withFileTypes: true });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Gone since: its parent's event says so. One that can't be read holds nothing to report.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.fail(error);
      return;
    }
    const known = this.dirs.get(dir) ?? new Map<string, Known>();
    this.dirs.set(dir, known);
    const here = new Map(entries.map((e) => [e.name, e]));
    for (const [name, was] of [...known]) {
      const now = here.get(name);
      if (!now || now.isDirectory() !== (was === 'directory')) this.gone(dir, name);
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
      const path = under(dir, entry.name);
      if (names && known.has(entry.name) && !wanted.has(entry.name)) return;
      if (this.options.ignored(path, entry.isDirectory())) return;
      if (entry.isDirectory()) {
        known.set(entry.name, 'directory');
        // One moved here comes as a single event, as does one with more changes than the system kept.
        await this.read(path, { report });
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const stats = await lstat(join(this.root, path)).catch(() => null);
        if (!stats || this.closed) return;
        const now = factsOf(stats);
        // Asked only now: it can have settled meanwhile.
        const was = known.get(entry.name);
        if (!report) known.set(entry.name, now);
        else if (was === undefined || was === 'directory') this.settle(path, 'add', now);
        else if (!alike(was, now)) this.settle(path, 'change', now);
      }
    }));
  }

  private gone(dir: string, name: string): void {
    const path = under(dir, name);
    const was = this.dirs.get(dir)?.get(name);
    this.dirs.get(dir)?.delete(name);
    if (was === 'directory') {
      for (const child of [...(this.dirs.get(path)?.keys() ?? [])]) this.gone(path, child);
      for (const waiting of this.settling.keys()) if (waiting.startsWith(`${path}/`)) this.settling.delete(waiting);
      this.dirs.delete(path);
    } else {
      this.settling.delete(path);
      this.emit('unlink', join(this.root, path));
    }
  }

  /** Reports a file once it has stopped changing. */
  private settle(path: string, op: Settling['op'], seen: KnownFile): void {
    const had = this.settling.get(path);
    if (had && alike(had.seen, seen)) return;
    this.settling.set(path, { op, seen, since: Date.now() });
    this.settleTimer ??= setTimeout(() => void this.checkSettling(), this.options.pollInterval);
  }

  private async checkSettling(): Promise<void> {
    for (const [path, was] of [...this.settling]) {
      const stats = await lstat(join(this.root, path)).catch(() => null);
      if (this.closed) return;
      if (this.settling.get(path) !== was) continue;
      if (!stats || stats.isDirectory()) {
        this.settling.delete(path);
        continue;
      }
      const now = factsOf(stats);
      if (!alike(now, was.seen)) {
        this.settling.set(path, { op: was.op, seen: now, since: Date.now() });
      } else if (Date.now() - was.since >= this.options.stabilityThreshold) {
        this.settling.delete(path);
        const slash = path.lastIndexOf('/');
        this.dirs.get(path.slice(0, Math.max(slash, 0)))?.set(path.slice(slash + 1), now);
        this.emit(was.op, join(this.root, path));
      }
    }
    this.settleTimer = this.settling.size > 0 ? setTimeout(() => void this.checkSettling(), this.options.pollInterval) : null;
  }
}
