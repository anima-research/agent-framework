import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const WATCHDOG = pathToFileURL(join(import.meta.dirname, '../src/runtime/liveness-watchdog.js')).href;
const LONGER_THAN_ANY_START_MS = 60_000;
const NEVER_FIRES_IN_A_TEST_MS = 2 * LONGER_THAN_ANY_START_MS;

/** On Linux desktops the kernel pipes every SIGABRT of a packaged binary to a
 *  crash handler (apport), so the 'abort' case below produces a crash report
 *  and a desktop popup per run. RLIMIT_CORE == 1 is a kernel sentinel that
 *  disables piped core handling for the process, so wrap the child in
 *  `prlimit --core=1:1` when that tool is available. The child still dies by
 *  SIGABRT, which is all the test asserts. */
const PRLIMIT_PREFIX: string[] = (() => {
  if (process.platform !== 'linux') return [];
  const r = spawnSync('prlimit', ['--version'], { stdio: 'ignore' });
  return r.error ? [] : ['prlimit', '--core=1:1', '--'];
})();

function spawnChild(script: string) {
  const argv = [...PRLIMIT_PREFIX, process.execPath, script];
  return spawn(argv[0], argv.slice(1), { stdio: 'ignore' });
}

function runWedgedChild(action: 'exit' | 'abort', reportPath: string | null): Promise<{ code: number | null; signal: string | null; gaveUp: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), 'wd-'));
  const script = join(dir, 'child.mjs');
  writeFileSync(
    script,
    `
    import { LivenessWatchdog } from ${JSON.stringify(WATCHDOG)};
    const w = new LivenessWatchdog({
      enabled: true, thresholdMs: 400, heartbeatMs: 100,
      action: ${JSON.stringify(action)},
      reportPath: ${reportPath ? JSON.stringify(reportPath) : 'undefined'},
    });
    w.start();
    w.setPhase('test-wedge');
    setTimeout(() => { const end = Date.now() + ${NEVER_FIRES_IN_A_TEST_MS}; while (Date.now() < end) {} }, 300);
    `,
  );
  return new Promise((resolve) => {
    const child = spawnChild(script);
    let gaveUp = false;
    const giveUp = setTimeout(() => { gaveUp = true; child.kill('SIGKILL'); }, LONGER_THAN_ANY_START_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(giveUp);
      rmSync(dir, { recursive: true, force: true });
      resolve({ code, signal, gaveUp });
    });
  });
}

const gaveUpMessage = `the wedged child hadn't ended by ${LONGER_THAN_ANY_START_MS} ms, so the test ended it`;

test("watchdog kills a wedged process (action: 'exit' → SIGKILL)", async () => {
  const { signal, gaveUp } = await runWedgedChild('exit', null);
  assert.ok(!gaveUp, gaveUpMessage);
  assert.strictEqual(signal, 'SIGKILL', `expected SIGKILL, got code/signal ${signal}`);
});

test("watchdog aborts a wedged process (action: 'abort' → SIGABRT) and writes a report", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-rep-'));
  const reportPath = join(dir, 'wedge.jsonl');
  try {
    const { signal, gaveUp } = await runWedgedChild('abort', reportPath);
    assert.ok(!gaveUp, gaveUpMessage);
    assert.strictEqual(signal, 'SIGABRT', `expected SIGABRT, got ${signal}`);
    assert.ok(existsSync(reportPath), 'wedge report file should exist');
    const rep = JSON.parse(readFileSync(reportPath, 'utf8').trim().split('\n')[0]);
    assert.strictEqual(rep.event, 'main-thread-wedged');
    assert.strictEqual(rep.phase, 'test-wedge');
    assert.ok(rep.ageMs >= 400);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const HEALTHY_WINDOW_MS = 1_500;

test('watchdog does NOT kill a healthy (heartbeating) process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-ok-'));
  const script = join(dir, 'ok.mjs');
  const checksPath = join(dir, 'checks.json');
  writeFileSync(
    script,
    `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { writeFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    import { LivenessWatchdog } from ${JSON.stringify(WATCHDOG)};
    const workerThreads = createRequire(import.meta.url)('node:worker_threads');
    const seen = { caught: false, checks: 0, lastCheckMs: null, exited: false };
    const report = () => writeFileSync(${JSON.stringify(checksPath)}, JSON.stringify(seen));
    let watchdog;
    let firstAt;
    let done;
    const ended = new Promise((resolve) => { done = resolve; });
    workerThreads.Worker = class extends workerThreads.Worker {
      constructor(filename, options) {
        if (!String(filename).includes('liveness-watchdog-worker')) { super(filename, options); return; }
        const href = pathToFileURL(String(filename)).href;
        super([
          "const { parentPort } = require('node:worker_threads');",
          'const realSetTimeout = globalThis.setTimeout;',
          'globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(() => { const at = Date.now(); fn(...args); parentPort.postMessage(at); }, ms);',
          'import(' + JSON.stringify(href) + ');',
        ].join('\\n'), { ...options, eval: true });
        watchdog = this;
        seen.caught = true;
        this.on('message', (at) => {
          seen.checks++;
          firstAt ??= at;
          seen.lastCheckMs = at - firstAt;
          if (at - firstAt >= ${HEALTHY_WINDOW_MS}) done();
        });
        this.once('exit', () => { seen.exited = true; done(); });
      }
    };
    syncBuiltinESMExports();
    const w = new LivenessWatchdog({ enabled: true, thresholdMs: 400, heartbeatMs: 100, action: 'exit' });
    w.start();
    if (!watchdog) { report(); process.exit(1); }
    watchdog.ref();
    await ended;
    report();
    process.exit(0);
    `,
  );
  try {
    const { code, signal, gaveUp } = await new Promise<{ code: number | null; signal: string | null; gaveUp: boolean }>((resolve) => {
      const child = spawn(process.execPath, [script], { stdio: 'ignore' });
      let gaveUp = false;
      const giveUp = setTimeout(() => { gaveUp = true; child.kill('SIGKILL'); }, LONGER_THAN_ANY_START_MS);
      child.on('exit', (code, signal) => { clearTimeout(giveUp); resolve({ code, signal, gaveUp }); });
    });
    assert.ok(!gaveUp, `the healthy child hadn't ended by ${LONGER_THAN_ANY_START_MS} ms, so the test ended it`);
    assert.strictEqual(signal, null, `healthy process should not be signalled; it got ${signal}`);
    assert.ok(existsSync(checksPath), `the healthy child ended with code ${code} before it recorded what it saw`);
    const seen: { caught: boolean; checks: number; lastCheckMs: number | null; exited: boolean } =
      JSON.parse(readFileSync(checksPath, 'utf8'));
    assert.ok(seen.caught, "the child saw the watchdog's worker start: it watches for a worker whose file names liveness-watchdog-worker");
    assert.ok(!seen.exited, `the watchdog's worker exited after ${seen.checks} checks` +
      (seen.lastCheckMs === null ? '' : `, the last ${seen.lastCheckMs} ms after its first`));
    assert.strictEqual(code, 0, `healthy process should exit cleanly; it exited ${code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A preload the worker inherits through execArgv: a moment after the worker
 *  starts, it steps the worker's own Date.now by WD_STEP_MS on every call (a
 *  single step is absorbed when a check sees a new count), and leaves the main
 *  thread's clock alone. What a wall-clock step between the two threads looks
 *  like to the watchdog (#1090). It writes WD_STEP_MARK once the step is in,
 *  so a test can tell a preload that broke from one that ran. */
function workerClockStep(dir: string): string {
  const preload = join(dir, 'worker-clock-step.cjs');
  writeFileSync(
    preload,
    `
    const { isMainThread } = require('node:worker_threads');
    const { writeFileSync } = require('node:fs');
    const step = Number(process.env.WD_STEP_MS);
    if (!isMainThread) setTimeout(() => {
      const real = Date.now; let n = 0; Date.now = () => real() + step * ++n;
      writeFileSync(process.env.WD_STEP_MARK, '');
    }, 150);
    `,
  );
  return preload;
}
const stepMark = (dir: string) => join(dir, 'step-applied');

function runWithWorkerClockStep(dir: string, stepMs: number, script: string): Promise<{ code: number | null; signal: string | null; gaveUp: boolean; elapsedMs: number }> {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(process.execPath, ['--require', workerClockStep(dir), script], { stdio: 'ignore', env: { ...process.env, WD_STEP_MS: String(stepMs), WD_STEP_MARK: stepMark(dir) } });
    let gaveUp = false;
    const giveUp = setTimeout(() => { gaveUp = true; child.kill('SIGKILL'); }, LONGER_THAN_ANY_START_MS);
    child.on('exit', (code, signal) => { clearTimeout(giveUp); resolve({ code, signal, gaveUp, elapsedMs: performance.now() - started }); });
  });
}

test("a step of the worker's wall clock forward past the threshold doesn't kill a healthy process (#1090)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-step-fwd-'));
  const script = join(dir, 'healthy.mjs');
  writeFileSync(
    script,
    `
    import { LivenessWatchdog } from ${JSON.stringify(WATCHDOG)};
    new LivenessWatchdog({ enabled: true, thresholdMs: 400, heartbeatMs: 100, action: 'exit' }).start();
    setTimeout(() => process.exit(0), ${HEALTHY_WINDOW_MS});
    `,
  );
  try {
    const { code, signal, gaveUp } = await runWithWorkerClockStep(dir, 60_000, script);
    assert.ok(!gaveUp, `the healthy child hadn't ended by ${LONGER_THAN_ANY_START_MS} ms, so the test ended it`);
    assert.ok(existsSync(stepMark(dir)), 'the preload never stepped the worker\'s clock, so the run proved nothing');
    assert.strictEqual(signal, null, `a healthy process whose watchdog worker saw its clock jump forward a minute was signalled: ${signal}`);
    assert.strictEqual(code, 0, `healthy process should exit cleanly; it exited ${code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a step of the worker's wall clock back past the threshold doesn't hide a wedge (#1090)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-step-back-'));
  const script = join(dir, 'wedged.mjs');
  writeFileSync(
    script,
    `
    import { LivenessWatchdog } from ${JSON.stringify(WATCHDOG)};
    new LivenessWatchdog({ enabled: true, thresholdMs: 400, heartbeatMs: 100, action: 'exit' }).start();
    setTimeout(() => { const end = performance.now() + ${NEVER_FIRES_IN_A_TEST_MS}; while (performance.now() < end) {} }, 300);
    `,
  );
  try {
    // Stepped back by far more than the give-up, so a watchdog that reads the step as silence undone runs into
    // the give-up first, whatever the host's load; the detection time itself isn't asserted (R1-3).
    const { signal, gaveUp } = await runWithWorkerClockStep(dir, -600_000, script);
    assert.ok(!gaveUp, gaveUpMessage);
    assert.ok(existsSync(stepMark(dir)), 'the preload never stepped the worker\'s clock, so the run proved nothing');
    assert.strictEqual(signal, 'SIGKILL', `expected SIGKILL, got ${signal}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A healthy process stopped for longer than the threshold and then resumed:
 *  what a paused container, a debugger, or a sleeping Mac does. On resume
 *  both threads are overdue; whichever runs first decides, so one run can go
 *  either way (the review saw 12 to 17 kills in 20 on the old rule). Several
 *  runs catch a watchdog that counts the pause as silence; with silence
 *  counted only while the worker was awake, none is killed (#1097 R1-1). */
test('a healthy process paused past the threshold and resumed is not killed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-paused-'));
  const script = join(dir, 'healthy.mjs');
  writeFileSync(
    script,
    `
    import { LivenessWatchdog } from ${JSON.stringify(WATCHDOG)};
    new LivenessWatchdog({ enabled: true, thresholdMs: 1000, heartbeatMs: 100, action: 'exit' }).start();
    setTimeout(() => process.exit(0), 7000);
    `,
  );
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    for (let run = 1; run <= 4; run++) {
      const child = spawn(process.execPath, [script], { stdio: 'ignore' });
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
      await sleep(800);
      child.kill('SIGSTOP');
      await sleep(2500);
      child.kill('SIGCONT');
      const { code, signal } = await exited;
      assert.strictEqual(signal, null, `run ${run}: a healthy process paused 2.5 s against a 1 s threshold was signalled on resume: ${signal}`);
      assert.strictEqual(code, 0, `run ${run}: healthy process should exit cleanly; it exited ${code}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
