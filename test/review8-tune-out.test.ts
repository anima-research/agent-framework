/**
 * AF #844 bot review, round 8: the tune-out coordinator and its
 * subconscious-window anchor.
 *
 * 65: a cancel deferred while writes were held in memory, whose run at the
 *     release throws, stays waiting with its note and is tried again (at
 *     the next release, or by one retry timer), never dropped. Follow-up
 *     (Isaac-3593): it ends only the hold it was asked for, never a later
 *     one on the same channel, and the note it carries is delivered when
 *     another cancel ends that hold first. A note that is lost (that
 *     delivery fails, the cancel's own run fails to deliver it, or its hold
 *     ends without it) is told lost to its author, and why, in its own
 *     context, and the trace names the author. Round 3: a notice of the
 *     loss that can't be written is kept, traced at its first failure, and
 *     tried again at the next release and the retry; the cancel_tuneout
 *     that waits with a note says so. A reader fork that has ended is not
 *     written to: the loss is traced as reaching no one, and the fork's
 *     cancel_tuneout says so when it waits with a note.
 * 66: a kept start is recorded in force once it is set, not before, and
 *     one whose set fails is tried again at the next presentation.
 * 67: a kept start clamped to a shorter window is kept clamped.
 * 68: a restart with no start in force kept keeps the strategy's persisted
 *     anchor where it is earlier than the oldest active start.
 * 69: a window-starts record that can't be read is never written over.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { ContentBlock } from '@animalabs/membrane';
import { TuneOutCoordinator } from '../src/tune-out/coordinator.js';
import { SubconsciousWindowAnchor, type AnchoredStrategy } from '../src/tune-out/window-anchor.js';
import type { FrameworkConfig } from '../src/types/framework.js';
import { fixture } from './helpers/coalescing-fixture.js';
import { SUB, internals, registerOpen, enter, textOf as storedText, type Fixture, type Stored } from './helpers/admission.js';

interface Added { participant: string; content: ContentBlock[]; metadata?: Record<string, unknown>; forAgent?: string }
const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);
const textOf = (content: ContentBlock[]): string =>
  content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');

/** One tune-out (eA on disc:guild:a), with the framework's writesHeld and commitDeliveries hooks driven by the test. */
function deferredSetup() {
  const state = { held: true, durable: false, inForce: true };
  const added: Added[] = [];
  const params = { epochId: 'eA', cadenceSeconds: 300, backlogCap: 10, maxWakes: 3, startedAtSequence: 0 };
  const registry = {
    getTuneOutState: (_s: string, channelId: string) => (state.inForce && channelId === 'disc:guild:a' ? { params, wakeCount: 0 } : null),
    readCoordinatorState: () => null,
    nameShown: (channel: { channelId: string }) => channel.channelId,
    quotedShown: (channel: { channelId: string }) => JSON.stringify(channel.channelId),
    cancelTuneOut: () => { if (!state.inForce) return null; state.inForce = false; return { params, wakeCount: 0 }; },
    listChannelsRaw: () => [],
  };
  const hooks = {
    addMessage: (participant: string, content: ContentBlock[], metadata?: Record<string, unknown>, forAgent?: string) => {
      added.push({ participant, content, metadata, forAgent });
    },
    requestInference: () => {},
    subconsciousName: () => 'Subconscious',
    primaryName: () => 'scout',
    getStoredMessages: () => [{ participant: 'user', content: [text('A1')], metadata: { author: { name: 'Ann' }, tuneOut: { epochId: 'eA' } } }],
    getSurgeryHeldMessages: () => [],
    unseenBySubconscious: () => 0,
    emitTrace: () => {},
    writesHeld: () => state.held,
    commitDeliveries: () => state.durable,
  };
  const coordinator = new TuneOutCoordinator(registry as never, {} as never, hooks as never);
  const notes = () => added.filter((m) => m.metadata?.kind === 'subconscious-note').map((m) => textOf(m.content));
  return { coordinator, state, added, notes };
}

test('65: a deferred cancel whose release is not made durable at the release stays waiting with its note, and runs at the next release', () => {
  const { coordinator, state, notes } = deferredSetup();
  const errors = mock.method(console, 'error', () => {});
  try {
    assert.deepEqual(coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.'), { ok: true, deferred: true });
    state.held = false;
    coordinator.runDeferredCancels();
    assert.ok(state.inForce, 'the release could not be made durable: the tune-out stays in force');
    assert.deepEqual(notes(), [], 'and its note is not delivered yet');
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('stays waiting')), 'the failure is logged as waiting on');
    state.durable = true;
    coordinator.runDeferredCancels();
    assert.ok(!state.inForce, 'the next release ends it');
    assert.deepEqual(notes(), ['Someone asked for you.'], 'with the note asked for during the hold');
    coordinator.runDeferredCancels();
    assert.deepEqual(notes(), ['Someone asked for you.'], 'once');
  } finally {
    errors.mock.restore();
    coordinator.stop();
  }
});

test('65: with no later release, one retry timer runs the waiting cancel again; stop clears it', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  try {
    const { coordinator, state, notes } = deferredSetup();
    coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.');
    state.held = false;
    coordinator.runDeferredCancels();
    assert.ok(state.inForce);
    mock.timers.tick(60_000);
    assert.ok(state.inForce, 'still not durable at the retry: it waits on');
    state.durable = true;
    mock.timers.tick(60_000);
    assert.ok(!state.inForce, 'the retry armed again ends it');
    assert.deepEqual(notes(), ['Look here.']);

    // stop() clears an armed retry: the tune-out stays in force on disk.
    const second = deferredSetup();
    second.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed');
    second.state.held = false;
    const waits = () => errors.mock.calls.filter((c) => String(c.arguments[0]).includes('stays waiting')).length;
    const before = waits();
    second.coordinator.runDeferredCancels();
    assert.equal(waits(), before + 1, 'premise: its run failed and it stays waiting, a retry armed (review 2, #102)');
    second.coordinator.stop();
    second.state.durable = true;
    mock.timers.tick(120_000);
    assert.ok(second.state.inForce, 'no cancel runs after stop');
  } finally {
    errors.mock.restore();
    mock.timers.reset();
  }
});

test('65: a deferred cancel whose hold ended meanwhile ends nothing and is not tried again', () => {
  const { coordinator, state, added } = deferredSetup();
  try {
    coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed');
    state.inForce = false; // ended otherwise during the hold
    state.held = false;
    coordinator.runDeferredCancels();
    state.inForce = true;
    state.durable = true;
    coordinator.runDeferredCancels();
    assert.ok(state.inForce, 'the cancel that found no tune-out is not kept');
    assert.equal(added.length, 0);
  } finally {
    coordinator.stop();
  }
});

// ---------------------------------------------------------------------------
// 65, AF #844 review follow-up (Isaac-3593): a deferred cancel acts on the
// hold it was asked for, and its note reaches the resident when another
// cancel ends that hold.
//
// The coordinator over a registry that keeps what its own enter and
// enterAllExcept record, so each tune-out on disc:guild:a, and each
// all-except hold, is an epoch of its own; the framework's writesHeld and
// commitDeliveries driven by the test. Each epoch holds one stored row.
// ---------------------------------------------------------------------------

type Trace = Record<string, unknown> & { type: string };

/**
 * `forks`: reader forks read, with no persistent subconscious; a fork's note goes out as its mail (`mail`).
 * `stored`: the residents' store (`rows`) shows the coordinator's own writes there too, as a real store does.
 */
function epochSetup(options: { forks?: boolean; stored?: boolean } = {}) {
  const state = {
    held: false, durable: true, noteFails: false, noticeFails: false, wakeFails: false, subNameFailsAfterEnd: false,
    /** The store refuses a release's row (tune-out-cancel). */
    releaseFails: false,
    /** Agents that have ended: the framework drops a write for one, answering an empty id. */
    gone: [] as string[],
    /** The process dies just after a hold's end is recorded: the end lands, and the step throws. */
    crashAfterEnd: false,
    /**
     * A loss notice's write meets a hold that begins at it: kept in memory (`heldWrites`), an empty id, writes held
     * from then on, and stored at their release (storeHeld), as the framework keeps one.
     */
    noticeKept: false,
    /**
     * A write made while writes are held (`held`) is kept in memory, answering an empty id, as the framework keeps
     * one (`heldWrites`), and stored at their release (storeHeld).
     */
    keepWhenHeld: false,
    /** The sync after a note's row (the last one written a subconscious-note) fails, the release's before it landing. */
    noteSyncFails: false,
    /**
     * Agents whose context manager refuses its work: a write for one is kept in memory for its recovery,
     * answering an empty id (`keptFor`), and writesHeld(agent) says so, as the framework's tuneOutWritesHeld.
     */
    refusing: [] as string[],
    /**
     * The primary's (or the subconscious's) context manager refuses its work: writes are held as the release asks
     * (writesHeld()), while a write for another agent isn't (writesHeld(agent) answers for that agent alone, as the
     * framework's tuneOutWritesHeld does with `forAgent`).
     */
    primaryRefuses: false,
  };
  /** The writes kept in memory for an agent whose manager refuses its work (`refusing`), by agent. */
  const keptFor = new Map<string, Added[]>();
  /** The writes kept in memory while writes were held (`keepWhenHeld`), in order, for storeHeld. */
  const heldWrites: Added[] = [];
  /** How many of `added` the last sync that answered true made durable. */
  let durableCount = 0;
  /** The syncs that answered false with a note the last row written (`noteSyncFails`). */
  const syncs = { noteFailed: 0 };
  let onTrace: ((event: Trace) => void) | undefined;
  let onWrite: ((metadata: Record<string, unknown> | undefined) => void) | undefined;
  let channel: { params: { epochId: string }; wakeCount: number } | null = null;
  const states = new Map<string, unknown>();
  const rows: Array<{ id: string; participant: string; content: ContentBlock[]; metadata: Record<string, unknown>; sequence: number }> = [];
  const added: Added[] = [];
  const mail: Array<{ reader: string; text: string }> = [];
  const wakes: Array<[string, string]> = [];
  const traces: Trace[] = [];
  const registry = {
    getTuneOutState: (_s: string, channelId: string) => (channelId === 'disc:guild:a' ? channel : null),
    enterTuneOut: (_s: string, _c: string, params: { epochId: string }) => { channel = { params, wakeCount: 0 }; },
    cancelTuneOut: () => {
      const ended = channel;
      channel = null;
      if (state.crashAfterEnd) throw new Error('the process died just after the end was recorded (test)');
      return ended;
    },
    readCoordinatorState: (id: string) => states.get(id) ?? null,
    writeCoordinatorState: (id: string, value: unknown) => {
      if (value === null) states.delete(id); else states.set(id, structuredClone(value));
      if (value === null && state.crashAfterEnd && id.endsWith('/all-except')) throw new Error('the process died just after the end was recorded (test)');
    },
    nameShown: (c: { channelId: string }) => c.channelId,
    quotedShown: (c: { channelId: string }) => JSON.stringify(c.channelId),
    listChannelsRaw: () => [{ serverId: 'disc', descriptor: { id: 'disc:guild:a' } }],
  };
  const hooks = {
    addMessage: (participant: string, content: ContentBlock[], metadata?: Record<string, unknown>, forAgent?: string) => {
      onWrite?.(metadata);
      if (state.keepWhenHeld && state.held) {
        heldWrites.push({ participant, content, metadata, forAgent });
        return '';
      }
      if (forAgent !== undefined && state.gone.includes(forAgent)) return '';
      if (forAgent !== undefined && state.refusing.includes(forAgent)) {
        keptFor.set(forAgent, [...(keptFor.get(forAgent) ?? []), { participant, content, metadata, forAgent }]);
        return '';
      }
      if (state.noteFails && metadata?.kind === 'subconscious-note') throw new Error('the store refused the row (test)');
      if (state.noticeFails && metadata?.kind === 'tune-out-note-undelivered') throw new Error('the store refused the notice too (test)');
      if (state.releaseFails && metadata?.kind === 'tune-out-cancel') throw new Error('the store refused the release (test)');
      if (state.noticeKept && metadata?.kind === 'tune-out-note-undelivered') {
        state.held = true;
        heldWrites.push({ participant, content, metadata, forAgent });
        return '';
      }
      added.push({ participant, content, metadata, forAgent });
      if (options.stored && forAgent === undefined) rows.push({ id: `r${rows.length + 1}`, participant, content, metadata: metadata ?? {}, sequence: rows.length + 1 });
      return `m${added.length}`;
    },
    requestInference: (agentName: string, reason: string) => {
      if (state.wakeFails) throw new Error('the wake could not be queued (test)');
      wakes.push([agentName, reason]);
    },
    subconsciousName: () => {
      if (state.subNameFailsAfterEnd && channel === null) throw new Error('the subconscious could not be named (test)');
      return options.forks ? null : 'Subconscious';
    },
    ...(options.forks
      ? {
          invokeReader: () => {},
          deliverFromReader: (reader: string, content: ContentBlock[]) => {
            if (state.noteFails) throw new Error('the mail could not be held (test)');
            mail.push({ reader, text: textOf(content) });
          },
        }
      : {}),
    primaryName: () => 'scout',
    getStoredMessages: () => rows,
    getSurgeryHeldMessages: () => [],
    unseenBySubconscious: () => 0,
    emitTrace: (event: Trace) => { traces.push(event); onTrace?.(event); },
    writesHeld: (forAgent?: string) => state.held || (forAgent === undefined ? state.primaryRefuses : state.refusing.includes(forAgent)),
    commitDeliveries: () => {
      if (state.durable && state.noteSyncFails && added.at(-1)?.metadata?.kind === 'subconscious-note') {
        syncs.noteFailed++;
        return false;
      }
      if (!state.durable) return false;
      durableCount = added.length;
      return true;
    },
    isForkBound: () => false,
    currentSequence: () => rows.length,
    setSubconsciousAnchor: () => {},
  };
  const coordinator = new TuneOutCoordinator(registry as never, {} as never, hooks as never);
  const hold = (epochId: string, channelId: string): void => {
    rows.push({
      id: `r${rows.length + 1}`, participant: 'user', content: [text(`held in ${epochId}`)], sequence: rows.length + 1,
      metadata: { author: { name: 'Ann' }, tuneOut: { epochId }, channelId, serverId: 'disc' },
    });
  };
  const enter = (): string => {
    const r = coordinator.enter('disc', 'disc:guild:a', {}, 'agent-tool');
    assert.ok(r.ok, 'premise: entered');
    hold(r.params.epochId, 'disc:guild:a');
    return r.params.epochId;
  };
  const enterScope = (): string => {
    const r = coordinator.enterAllExcept({ serverId: 'disc', channelId: 'disc:guild:x' }, { durationSeconds: 3600 }, 'agent-tool');
    assert.ok(r.ok, 'premise: entered');
    hold(r.params.epochId, 'disc:guild:b');
    return r.params.epochId;
  };
  /** The epoch holding disc:guild:a now, or null. */
  const inForce = (): string | null => channel?.params.epochId ?? null;
  const scopeInForce = (): string | null => coordinator.getAllExcept()?.params.epochId ?? null;
  /** The epochs of the releases written, in order: a release that isn't made durable is written all the same. */
  const releases = () => added.filter((m) => m.metadata?.kind === 'tune-out-cancel').map((m) => m.metadata?.epochId);
  const releasesOf = (epochId: string) => releases().filter((e) => e === epochId).length;
  const notes = () => added.filter((m) => m.metadata?.kind === 'subconscious-note')
    .map((m) => ({ from: m.participant, text: textOf(m.content), epochId: m.metadata?.epochId }));
  /** The notes a sync made durable: those written before the last sync that answered true. */
  const durableNotes = () => added.slice(0, durableCount).filter((m) => m.metadata?.kind === 'subconscious-note').map((m) => textOf(m.content));
  const dropped = () => traces.filter((t) => t.type === 'tune-out:deferred-cancel-dropped');
  /** The notices that a queued note was not delivered, with whom each is for. */
  const lossNotices = () => added.filter((m) => m.metadata?.kind === 'tune-out-note-undelivered');
  /** The traces of a loss notice not written: its write failed, or its author was gone. */
  const untold = () => traces.filter((t) => t.type === 'tune-out:note-loss-untold');
  /** The registry ends A without this coordinator's cancel. */
  const endOtherwise = (): void => { channel = null; };
  /** A coordinator on the same store and framework, as the next boot builds it (resumeActiveEpochs not yet called). */
  const reboot = (): TuneOutCoordinator => new TuneOutCoordinator(registry as never, {} as never, hooks as never);
  /** The persistent subconscious's kept loss notices, as the store keeps them. */
  const lossRecord = () => (states.get(LOSS_RECORD_UNIT) as { v: number; pendingLossNotices: Array<Record<string, unknown>> } | undefined);
  /** A trace listener, as a host's: called with each trace as it is emitted. */
  const listen = (fn: (event: Trace) => void): void => { onTrace = fn; };
  /** A listener inside each write, as a host's synchronous trace listener of the store write runs: before the write lands. */
  const listenWrites = (fn: (metadata: Record<string, unknown> | undefined) => void): void => { onWrite = fn; };
  /**
   * The writes are stored again (`held` cleared), as the framework's release stores what it kept (`heldWrites`), in
   * order, telling the coordinator of each one stored (heldWriteStored), as the release does.
   */
  const storeHeld = (): void => {
    state.held = false;
    for (const write of heldWrites.splice(0)) {
      added.push(write);
      if (options.stored && write.forAgent === undefined) {
        rows.push({ id: `r${rows.length + 1}`, participant: write.participant, content: write.content, metadata: write.metadata ?? {}, sequence: rows.length + 1 });
      }
      coordinator.heldWriteStored(write.metadata);
    }
  };
  /**
   * `agent`'s context manager recovers (a branch move re-initializes it): what was kept for it (`keptFor`) is stored,
   * in order, the coordinator told of each one (heldWriteStored), as the framework's recoverHeldWrites replays them.
   */
  const recover = (agent: string): void => {
    state.refusing = state.refusing.filter((name) => name !== agent);
    for (const write of keptFor.get(agent)?.splice(0) ?? []) {
      added.push(write);
      coordinator.heldWriteStored(write.metadata);
    }
  };
  return { coordinator, state, states, rows, added, mail, wakes, traces, keptFor, heldWrites, storeHeld, recover, syncs, enter, enterScope, inForce, scopeInForce, releasesOf, notes, durableNotes, dropped, lossNotices, untold, endOtherwise, reboot, lossRecord, listen, listenWrites };
}

const LOSS_RECORD_UNIT = 'tune-out/scout/loss-notices';

/** What the coordinator still has queued (deferCancel), as stop and runDeferredCancels read it. */
const queuedOf = (h: ReturnType<typeof epochSetup>): number =>
  (h.coordinator as unknown as { deferredCancels: Map<string, unknown> }).deferredCancels.size;

/** The first release of a deferred cancel, after writes resume, fails: it stays queued for the retry. */
function failFirstRelease(h: ReturnType<typeof epochSetup>): void {
  const released = () => h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').length;
  const ended = () => h.traces.filter((t) => t.type === 'tune-out:cancelled').length;
  const [before, endedBefore] = [released(), ended()];
  h.state.held = false;
  h.state.durable = false;
  h.coordinator.runDeferredCancels();
  h.state.durable = true;
  assert.equal(released(), before + 1, 'premise: the waiting cancel ran and wrote its release (review 3, #82)');
  assert.equal(ended(), endedBefore, "premise: and, its release not made durable, ended nothing: the hold stays in force");
}

/**
 * The deferred cancel's own run, once writes resume, has its note's write
 * refused, ends its hold, and tells the loss by a notice of its own.
 * A cancel that ends the hold first tells the persistent subconscious of
 * its note's loss in its release instead (Ivy-3594, round 8).
 */
function ownRunLosesNote(h: ReturnType<typeof epochSetup>): void {
  h.state.noteFails = true;
  h.state.held = false;
  h.coordinator.runDeferredCancels();
}

test('65 follow-up: a cancel accepted for one tune-out, still queued after its first release failed, never ends a later tune-out on the same channel', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed'), { ok: true, deferred: true });
    failFirstRelease(h);
    assert.equal(h.inForce(), a, 'premise: its release failed, A stays in force');
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('stays waiting')), 'premise: and the cancel stays waiting for its retry (review 2, #101)');
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true }, 'a direct cancel ends A');
    const b = h.enter();
    assert.notEqual(b, a);
    mock.timers.tick(60_000);
    assert.equal(h.inForce(), b, "the retry of A's cancel leaves B in force");
    assert.equal(h.releasesOf(b), 0, 'and writes no release of B');
    assert.ok(!h.traces.some((t) => t.type === 'tune-out:cancelled' && t.epochId === b), 'nor records its end');
    mock.timers.tick(120_000);
    assert.equal(h.inForce(), b, 'nor at a later retry');

    // Control: B's own cancel ends B.
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.equal(h.inForce(), null);
    assert.equal(h.releasesOf(b), 1);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up: an all-except hold's cancel, still queued after its first release failed, never ends a later all-except hold", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enterScope();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancelAllExcept('subconscious', 'by Subconscious'), { ok: true, deferred: true });
    failFirstRelease(h);
    assert.equal(h.scopeInForce(), a, 'premise: its release failed, A stays in force');
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('stays waiting')), 'premise: and the cancel stays waiting for its retry (review 2, #101)');
    assert.deepEqual(h.coordinator.cancelAllExcept('agent-tool', 'agent request'), { ok: true });
    const b = h.enterScope();
    mock.timers.tick(60_000);
    assert.equal(h.scopeInForce(), b, "the retry of A's cancel leaves B in force");
    assert.equal(h.releasesOf(b), 0);
    assert.deepEqual(h.coordinator.cancelAllExcept('agent-tool', 'agent request'), { ok: true }, "control: B's own cancel ends B");
    assert.equal(h.scopeInForce(), null);
    assert.equal(h.releasesOf(b), 1);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test('65 follow-up: a queued cancel whose tune-out ended in the registry without it is dropped, told with the epoch it was for, and leaves the later tune-out in force', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.');
    failFirstRelease(h);
    h.endOtherwise();
    const b = h.enter();
    mock.timers.tick(60_000);
    assert.equal(h.inForce(), b, 'B stays in force');
    assert.equal(h.releasesOf(b), 0, 'no release of B is written');
    assert.deepEqual(h.notes(), [], "and A's note does not go out with any");
    assert.deepEqual(h.dropped(), [{
      type: 'tune-out:deferred-cancel-dropped', serverId: 'disc', channelId: 'disc:guild:a', epochId: a,
      reason: 'hold-ended', currentEpochId: b, noteLost: true, noteAuthor: 'Subconscious',
    }], 'the drop is traced, naming the epoch it was for, why, and the note it carried, with its author');
    const line = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('is dropped'));
    assert.ok(line?.includes(a) && line.includes(b) && /note/.test(line), `the log line names both epochs and the note: ${line}`);
    mock.timers.tick(120_000);
    assert.equal(h.dropped().length, 1, 'it is not tried again');
    assert.equal(h.inForce(), b);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test('65 follow-up: a deferred cancel whose run ends its tune-out and then fails is not kept, so no retry of it ends a later tune-out', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed');
    h.state.held = false;
    h.state.wakeFails = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'premise: its run ended A, and the wake after the end threw');
    h.state.wakeFails = false;
    const b = h.enter();
    mock.timers.tick(120_000);
    assert.equal(h.inForce(), b, 'B stays in force');
    assert.equal(h.releasesOf(b), 0);
    const line = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('a step after the end failed'));
    assert.ok(line?.includes(a), `the failure after the end is logged, naming the epoch: ${line}`);
    assert.deepEqual(h.dropped(), [], 'it ran, so it is not told as dropped');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up: a later tune-out's own cancel, asked for while a stale one waits, takes its place and runs at the release", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For A.');
    failFirstRelease(h);
    h.endOtherwise();
    const b = h.enter();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For B.'), { ok: true, deferred: true },
      "B's cancel waits with its own note, not dropped for A's");
    assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.currentEpochId]), [[a, 'hold-ended', b]]);
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, "B's cancel ends B");
    assert.equal(h.releasesOf(b), 1);
    assert.deepEqual(h.notes(), [{ from: 'Subconscious', text: 'For B.', epochId: b }]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up: a subconscious's note, queued with a cancel whose first release failed, is delivered once when the resident's cancel ends that hold", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const a = h.enter();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.'), { ok: true, deferred: true });
    failFirstRelease(h);
    assert.deepEqual(h.notes(), [], 'premise: not delivered yet');
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.deepEqual(h.notes(), [{ from: 'Subconscious', text: 'Someone asked for you.', epochId: a }], "under the subconscious's name, for A");
    const kinds = h.added.map((m) => m.metadata?.kind);
    assert.ok(kinds.indexOf('tune-out-cancel') < kinds.indexOf('subconscious-note'),
      "after the first attempt's release, the only one: the cancel that ends the hold writes none (a subconscious note goes "
      + 'out ahead of a release that cancel writes, queuedNoteFirst)');
    assert.equal(h.releasesOf(a), 1, 'the first release covers the backlog: the cancel that ends the hold writes no second one (review 3, #81)');
    mock.timers.tick(120_000);
    assert.equal(h.notes().length, 1, 'once: the retry has nothing left to run');
    assert.deepEqual(h.dropped(), []);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up: a subconscious's note queued with the all-except hold's cancel is delivered once when another cancel ends the hold", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const a = h.enterScope();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Look at #b.'), { ok: true, deferred: true });
    failFirstRelease(h);
    assert.deepEqual(h.coordinator.cancelAllExcept('channel-close', 'the excepted channel was closed'), { ok: true });
    assert.deepEqual(h.notes(), [{ from: 'Subconscious', text: 'Look at #b.', epochId: a }]);
    assert.equal(h.releasesOf(a), 1, 'the first release covers the backlog: no second one (review 3, #81)');
    mock.timers.tick(120_000);
    assert.equal(h.notes().length, 1);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up: a direct cancel with a note of its own, ending a hold whose queued cancel has one, delivers both, the queued one first", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'The first note.');
    failFirstRelease(h);
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'The second note.'), { ok: true });
    assert.deepEqual(h.notes().map((n) => [n.text, n.epochId]), [['The first note.', a], ['The second note.', a]]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up: a queued note that can't be delivered when another cancel ends its hold is told lost, with the reason, and the cancel still ends the hold", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.');
    failFirstRelease(h);
    h.state.noteFails = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.equal(h.inForce(), null, 'the hold ends');
    assert.deepEqual(h.dropped(), [{
      type: 'tune-out:deferred-cancel-dropped', serverId: 'disc', channelId: 'disc:guild:a', epochId: a,
      reason: 'note-undelivered', noteLost: true, noteAuthor: 'Subconscious', error: 'the store refused the row (test)',
    }]);
    const line = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('is lost'));
    assert.ok(line?.includes(a) && line.includes('Subconscious'), `the log line names the epoch and the author: ${line}`);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593; Ivy-3594, round 8): the subconscious whose queued note can't be delivered when another cancel ends its hold is told so in that cancel's release, naming the hold and why, with a turn to read it, and no notice of its own", () => {
  const errors = mock.method(console, 'error', () => {});
  // The store shows the coordinator's own rows, the failed first release among them (review 2, #100).
  const h = epochSetup({ stored: true });
  try {
    const a = h.enter();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious'),
      { ok: true, deferred: true }, 'premise: its cancel, with its note, was accepted as waiting');
    failFirstRelease(h);
    h.state.noteFails = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true }, 'the ending cancel still answers ok');
    assert.equal(h.inForce(), null, 'and ends the hold');
    assert.deepEqual(h.notes(), [], 'premise: the note was not delivered');
    const release = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').at(-1)!;
    assert.equal(release.participant, 'user', "framed by the framework, not in anyone's voice");
    assert.equal(release.forAgent, undefined, "in the residents' store, which the subconscious's window holds");
    assert.equal(release.metadata?.epochId, a);
    assert.equal(release.metadata?.lostNote, true, 'marked as telling the loss, for a boot to read (Weft, pin)');
    assert.deepEqual(release.metadata?.cancel, { source: 'agent-tool', reason: 'agent request' }, 'and whose cancel made it (Weft, pin)');
    assert.equal(release.metadata?.released, undefined, 'premise: the failed first release covered the rows, so this one carries the loss alone');
    assert.equal(textOf(release.content), '[Tune-out: disc:guild:a cancelled — agent request, 0 wakes]\n\n'
      + 'The note Subconscious left with an earlier cancel of disc:guild:a was not delivered to scout. This cancel ended '
      + 'that tune-out while that one waited, and delivering the note then failed: the store refused the row (test).',
      'the release names the author, the hold, the resident and the reason');
    assert.deepEqual(h.lossNotices(), [], 'no notice of its own: the release tells it, stored and made durable with it');
    assert.equal(h.lossRecord(), undefined, 'nor one kept in the store');
    assert.deepEqual(h.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
      [['Subconscious', 'tune-out note not delivered: disc:guild:a']], 'with a turn to read it');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteAuthor, t.error]),
      [['note-undelivered', 'Subconscious', 'the store refused the row (test)']], 'the trace names the author too');
    h.coordinator.runDeferredCancels();
    assert.deepEqual([h.lossNotices().length, h.dropped().length], [0, 1], 'told once');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593; Ivy-3594, round 8): a queued note of the all-except hold's cancel that can't be delivered is told lost in the release of the cancel that ended the hold, naming the hold", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const a = h.enterScope();
    h.state.held = true;
    h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Look at #b.', 'Subconscious');
    failFirstRelease(h);
    h.state.noteFails = true;
    assert.deepEqual(h.coordinator.cancelAllExcept('channel-close', 'the excepted channel was closed'), { ok: true });
    assert.equal(h.scopeInForce(), null);
    const release = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').at(-1)!;
    assert.equal(release.forAgent, undefined);
    assert.equal(release.metadata?.scope, 'all-except');
    assert.equal(release.metadata?.epochId, a);
    assert.equal(release.metadata?.lostNote, true, 'marked as telling the loss, for a boot to read (Weft, pin)');
    assert.deepEqual(release.metadata?.cancel, { source: 'channel-close', reason: 'the excepted channel was closed' }, 'and whose cancel made it (Weft, pin)');
    assert.equal(release.metadata?.released, undefined, 'premise: the failed first release covered the rows, so this one carries the loss alone');
    assert.equal(textOf(release.content), '[Tune-out: all channels except disc:guild:x released — the excepted channel was closed, 0 wakes]\n\n'
      + 'The note Subconscious left with an earlier cancel of the all-except hold (all channels except disc:guild:x) was not '
      + 'delivered to scout. This cancel ended that hold while that one waited, and delivering the note then failed: '
      + 'the store refused the row (test).');
    assert.deepEqual(h.lossNotices(), [], 'no notice of its own');
    assert.deepEqual(h.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
      [['Subconscious', 'tune-out note not delivered: all-except']]);
    assert.deepEqual(h.dropped().map((t) => [t.scope, t.noteAuthor]), [['all-except', 'Subconscious']]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593): a reader fork whose queued note can't be delivered as its mail is told so in its own context, and the trace names the fork", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ forks: true });
  try {
    const a = h.enter();
    h.state.held = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'Someone asked for you.', 'reader-1'),
      { ok: true, deferred: true });
    failFirstRelease(h);
    h.state.noteFails = true;
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.equal(h.inForce(), null);
    assert.deepEqual(h.mail, [], 'premise: the mail was not held');
    const told = h.lossNotices();
    assert.equal(told.length, 1);
    assert.equal(told[0]!.forAgent, 'reader-1', "in the fork's own context");
    assert.equal(told[0]!.participant, 'user');
    assert.equal(textOf(told[0]!.content),
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. Another cancel ended '
      + 'that tune-out while yours waited, and delivering the note then failed: the mail could not be held (test).]');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteAuthor, t.error]),
      [['note-undelivered', 'reader-1', 'the mail could not be held (test)']]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("AF #619: a kept loss notice is written at the next release even while a branch move's channel decisions are unread", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.noticeFails = true;
    ownRunLosesNote(h);
    assert.deepEqual(h.lossNotices(), [], 'premise: the note and the notice of its loss were both refused');
    (h.coordinator as unknown as { branchMoved(sameBranch: boolean, before: undefined, logsUnread: boolean): void }).branchMoved(false, undefined, true);
    h.state.noticeFails = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.lossNotices().length, 1, 'the kept notice is written');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593, round 3): a loss notice that can't be written is traced at its first failure, kept, and written at the next release; the cancel still ends the hold", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.noticeFails = true;
    ownRunLosesNote(h);
    assert.equal(h.inForce(), null);
    assert.deepEqual(h.lossNotices(), [], 'premise: the note and the notice of its loss were both refused');
    const line = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('could not be told'));
    assert.ok(line?.includes('Subconscious') && line.includes('the store refused the notice too (test)') && line.includes('disc:guild:a'),
      `the log line names the author, the hold and why: ${line}`);
    assert.deepEqual(h.dropped().map((t) => [t.epochId, t.noteAuthor]), [[a, 'Subconscious']], 'the trace still names the author');
    assert.deepEqual(h.untold(), [{
      type: 'tune-out:note-loss-untold', serverId: 'disc', channelId: 'disc:guild:a', epochId: a,
      noteAuthor: 'Subconscious', reason: 'write-failed', error: 'the store refused the notice too (test)',
    }], "the notice's first failure is traced, with its author and the error");
    assert.ok(h.traces.some((t) => t.type === 'tune-out:cancelled' && t.epochId === a), 'and the cancel goes on past the end');
    assert.ok(!h.wakes.some(([, why]) => why.startsWith('tune-out note not delivered')), 'no turn is asked for a notice not written');

    // The framework runs the waiting work at each release of held writes.
    h.state.noticeFails = false;
    h.coordinator.runDeferredCancels();
    const told = h.lossNotices();
    assert.equal(told.length, 1, 'the kept notice is written at the next release');
    assert.equal(told[0]!.forAgent, 'Subconscious');
    assert.deepEqual(told[0]!.metadata, { system: true, kind: 'tune-out-note-undelivered', channelId: 'disc:guild:a', epochId: a, lossNoticeId: told[0]!.metadata?.lossNoticeId });
    assert.equal(typeof told[0]!.metadata?.lossNoticeId, 'string', 'the row names the notice it is (review 3, #64)');
    assert.equal(textOf(told[0]!.content),
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. Your cancel ended '
      + 'that tune-out when it ran, and delivering the note then failed: the store refused the row (test).]');
    assert.deepEqual(h.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
      [['Subconscious', 'tune-out note not delivered: disc:guild:a']], 'with a turn to read it');
    h.coordinator.runDeferredCancels();
    assert.equal(h.lossNotices().length, 1, 'once');
    assert.equal(h.untold().length, 1, 'traced once');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593, round 3): a loss notice still refused at the 60 s retry is tried again at the next one, traced at its first failure only; a stop leaves it in the store, and the next boot writes it (Ivy-3594, round 6)", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  const g = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.noticeFails = true;
    ownRunLosesNote(h);
    const failures = () => errors.mock.calls.filter((c) => String(c.arguments[0]).includes('could not be told')).length;
    assert.equal(failures(), 1);
    mock.timers.tick(60_000);
    assert.deepEqual(h.lossNotices(), [], 'still refused at the retry');
    assert.equal(failures(), 2, 'which tried it again');
    assert.equal(h.untold().length, 1, 'the trace records the first failure only');
    h.state.noticeFails = false;
    mock.timers.tick(60_000);
    assert.deepEqual(h.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId]), [['Subconscious', a]], 'the next retry writes it');
    mock.timers.tick(120_000);
    h.coordinator.runDeferredCancels();
    assert.equal(h.lossNotices().length, 1, 'once');

    assert.deepEqual(h.lossRecord()?.pendingLossNotices, [], 'and the store no longer keeps it');

    // A stop clears a kept notice from memory, as it clears a waiting
    // cancel, but the persistent subconscious's stays in the store, and the
    // next boot writes it, with its turn.
    const ga = g.enter();
    g.state.held = true;
    g.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.', 'Subconscious');
    g.state.noticeFails = true;
    ownRunLosesNote(g);
    assert.equal(g.untold().length, 1, 'premise: kept');
    assert.equal(g.lossRecord()?.pendingLossNotices.length, 1, 'kept in the store as soon as its write failed');
    g.coordinator.stop();
    g.state.noticeFails = false;
    mock.timers.tick(120_000);
    g.coordinator.runDeferredCancels();
    assert.deepEqual(g.lossNotices(), [], 'nothing is written after the stop');
    const kept = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('stopping:'));
    assert.ok(kept?.includes('Subconscious') && kept.includes('kept in the store for the next boot'), `the stop logs the notice it leaves in the store: ${kept}`);
    assert.equal(g.lossRecord()?.pendingLossNotices.length, 1, 'which still keeps it');
    const next = g.reboot();
    try {
      next.resumeActiveEpochs();
      assert.deepEqual(g.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId, textOf(m.content)]), [['Subconscious', ga,
        '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. Your cancel ended '
        + 'that tune-out when it ran, and delivering the note then failed: the store refused the row (test).]']],
      'the next boot writes it, as it would have been written before the stop');
      assert.deepEqual(g.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
        [['Subconscious', 'tune-out note not delivered: disc:guild:a']], 'with a turn to read it');
      assert.equal(g.untold().length, 1, 'its failure, traced before the stop, is not traced again');
      assert.deepEqual(g.lossRecord()?.pendingLossNotices, [], 'and the store no longer keeps it');
    } finally {
      next.stop();
    }
  } finally {
    h.coordinator.stop();
    g.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Ivy-3594, round 6): a kept notice the next boot can't write either stays in the store, and is written at the retry, traced once", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const g = epochSetup();
  let next: TuneOutCoordinator | undefined;
  try {
    const a = g.enterScope();
    g.state.held = true;
    g.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Look at #b.', 'Subconscious');
    g.state.noticeFails = true;
    ownRunLosesNote(g);
    assert.equal(g.scopeInForce(), null, 'premise: its own run ended the hold');
    const [entry] = g.lossRecord()?.pendingLossNotices ?? [];
    assert.deepEqual({ ...entry, id: typeof entry?.id, keptAtMs: typeof entry?.keptAtMs }, {
      id: 'string', author: 'Subconscious', what: 'the all-except hold (by Subconscious)',
      for: { epochId: a, serverId: 'disc', channelId: 'disc:guild:x', scope: 'all-except' },
      drop: { reason: 'note-undelivered', by: 'itself', error: 'the store refused the row (test)' },
      keptAtMs: 'number', traced: true,
    }, 'the record names the author, the hold, why the note was lost, and when it was kept');
    g.coordinator.stop();
    next = g.reboot();
    next.resumeActiveEpochs();
    assert.deepEqual(g.lossNotices(), [], 'premise: the boot could not write it');
    assert.equal(g.lossRecord()?.pendingLossNotices.length, 1, 'it stays in the store');
    assert.equal(g.untold().length, 1, 'traced once, before the stop');
    g.state.noticeFails = false;
    mock.timers.tick(60_000);
    assert.deepEqual(g.lossNotices().map((m) => [m.forAgent, m.metadata?.scope, m.metadata?.epochId]), [['Subconscious', 'all-except', a]],
      'the retry the boot armed writes it');
    assert.deepEqual(g.lossRecord()?.pendingLossNotices, [], 'and the store no longer keeps it');
  } finally {
    g.coordinator.stop();
    next?.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Ivy-3594, round 6): a reader fork's kept notice is never kept in the store, and a stop drops it, saying so", () => {
  const errors = mock.method(console, 'error', () => {});
  const g = epochSetup({ forks: true });
  try {
    g.enter();
    g.state.held = true;
    g.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'Look here.', 'reader-1');
    failFirstRelease(g);
    g.state.noteFails = true;
    g.state.noticeFails = true;
    g.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
    assert.equal(g.untold().length, 1, 'premise: kept');
    assert.equal(g.lossRecord(), undefined, 'not kept in the store');
    g.coordinator.stop();
    const lost = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('stopping:'));
    assert.ok(lost?.includes('reader-1') && lost.includes("a reader fork's run doesn't outlast a stop"), `the stop logs the notice it drops: ${lost}`);
    g.reboot().resumeActiveEpochs();
    assert.deepEqual(g.lossNotices(), [], 'and no boot writes it');
  } finally {
    g.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Ivy-3594, round 6): a store that refuses the record's write leaves the notice kept in memory, written at the next release", () => {
  const errors = mock.method(console, 'error', () => {});
  const g = epochSetup();
  const states = g.states as Map<string, unknown> & { set: Map<string, unknown>['set'] };
  const set = states.set.bind(states);
  let refuse = true;
  states.set = (id: string, value: unknown) => {
    if (refuse && id === LOSS_RECORD_UNIT) throw new Error('the store refused the record (test)');
    return set(id, value);
  };
  try {
    g.enter();
    g.state.held = true;
    g.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.', 'Subconscious');
    g.state.noticeFails = true;
    ownRunLosesNote(g);
    const line = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes("couldn't be written to the store"));
    assert.ok(line?.includes('the store refused the record (test)') && line.includes('kept in memory only'), `the failure is logged: ${line}`);
    assert.equal(g.lossRecord(), undefined, 'premise: nothing kept in the store');
    refuse = false;
    g.state.noticeFails = false;
    g.coordinator.runDeferredCancels();
    assert.equal(g.lossNotices().length, 1, 'the notice kept in memory is written at the next release');
  } finally {
    g.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593, round 3): a kept notice of a cancel dropped for a later hold, written after that hold ended, says it was in force then and has ended since", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.', 'Subconscious');
    failFirstRelease(h);
    h.endOtherwise();
    h.enter();
    h.state.noticeFails = true;
    mock.timers.tick(60_000);
    assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason]), [[a, 'hold-ended']], 'premise: the retry drops it for B');
    assert.equal(h.untold().length, 1, 'premise: its notice was refused, and is kept');
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true }, "B's own cancel ends B");
    h.state.noticeFails = false;
    mock.timers.tick(60_000);
    assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. That tune-out ended '
      + 'without your cancel while it waited, so your cancel was dropped, and the note with it. Another tune-out of '
      + 'disc:guild:a, which your cancel was not for, was in force when your cancel was dropped, and has ended since.]',
    ], 'the later hold as it is when the notice is written');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Isaac-3593, round 3; Ivy-3594, rounds 6 and 8): the subconscious's cancel_tuneout that waits with its note says when the note is delivered, and that a loss, or a stop before the hold ends, is told now or after the restart", async () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    const waits = 'Not cancelled yet: an operator\'s change to the store is in progress, or a context the cancel writes to '
      + 'refuses writes until the host re-initializes it. The host runs the cancel when that ends and retries it if it '
      + 'fails; cancelling again won\'t make it sooner while that lasts. ';
    const holds = 'stays in force; when it ends, what it still holds is delivered, up to its backlog cap and what fits in one message. ';
    const stop = 'If the host stops first, the cancel is lost, and the restart doesn\'t run it.';
    const kept = (hold: string) => ` Unless the host stops first, your note goes to the resident when a cancel ends ${hold}, or tries to. `
      + 'If it can\'t be delivered, or the host stops first, you are told what is known of it once the host can write '
      + 'to you, or when it starts again with you as its reader.';
    assert.deepEqual(
      await h.coordinator.handleSubconsciousTool('cancel_tuneout', { channelId: 'disc:guild:a', serverId: 'disc', text: 'Look here.' }, [], 'Subconscious'),
      { success: true, data: { waiting: true, serverId: 'disc', note: `${waits}The tune-out ${holds}${stop}${kept('the tune-out')}` } });
    assert.deepEqual(
      await h.coordinator.handleSubconsciousTool('cancel_tuneout', { channelId: 'disc:guild:a', serverId: 'disc' }, [], 'Subconscious'),
      { success: true, data: { waiting: true, serverId: 'disc', note: `${waits}The tune-out ${holds}${stop}` } },
      'control: with no note of its own, nothing is said of one');
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    h.enterScope();
    h.state.held = true;
    assert.deepEqual(
      await h.coordinator.handleSubconsciousTool('cancel_tuneout', { channelId: 'all-except', scope: 'all-except', text: 'Look at #b.' }, [], 'Subconscious'),
      { success: true, data: { waiting: true, scope: 'all-except', note: `${waits}The all-except hold ${holds}${stop}${kept('the all-except hold')}` } });
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593): a queued cancel whose hold ended without it tells the note's author that the note was dropped with it, and gives it a turn", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.', 'Subconscious');
    failFirstRelease(h);
    h.endOtherwise();
    const b = h.enter();
    mock.timers.tick(60_000);
    assert.equal(h.inForce(), b, 'premise: the retry drops it, leaving B in force');
    const told = h.lossNotices();
    assert.equal(told.length, 1);
    assert.equal(told[0]!.forAgent, 'Subconscious');
    assert.deepEqual(told[0]!.metadata, { system: true, kind: 'tune-out-note-undelivered', channelId: 'disc:guild:a', epochId: a, lossNoticeId: told[0]!.metadata?.lossNoticeId });
    assert.equal(typeof told[0]!.metadata?.lossNoticeId, 'string', 'the row names the notice it is (review 3, #64)');
    assert.equal(textOf(told[0]!.content),
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. That tune-out ended '
      + 'without your cancel while it waited, so your cancel was dropped, and the note with it. Another tune-out of '
      + 'disc:guild:a is in force now, which your cancel was not for.]');
    assert.deepEqual(h.wakes, [['Subconscious', 'tune-out note not delivered: disc:guild:a']], 'a turn to read it, as nothing else gives one');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteAuthor]), [['hold-ended', 'Subconscious']]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Isaac-3593): a queued cancel of an ended tune-out, found by the next tune-out's cancel, tells the note's author it was dropped", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.', 'Subconscious');
    failFirstRelease(h);
    h.endOtherwise();
    h.enter();
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.equal(h.inForce(), null);
    assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. That tune-out ended '
      + 'without your cancel while it waited, so your cancel was dropped, and the note with it.]',
    ]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593): a queued cancel whose own run can't write its note ends its tune-out and tells its author, and the cancel goes on", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.held = false;
    h.state.noteFails = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'its run ends A');
    assert.deepEqual(h.notes(), [], 'premise: its note was not written');
    const told = h.lossNotices();
    assert.equal(told.length, 1);
    assert.equal(told[0]!.forAgent, 'Subconscious');
    assert.equal(textOf(told[0]!.content),
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. Your cancel ended '
      + 'that tune-out when it ran, and delivering the note then failed: the store refused the row (test).]');
    assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteAuthor, t.error]),
      [[a, 'note-undelivered', 'Subconscious', 'the store refused the row (test)']]);
    assert.ok(h.traces.some((t) => t.type === 'tune-out:cancelled' && t.epochId === a), 'the cancel goes on to record its end');
    assert.ok(h.wakes.some(([agent]) => agent === 'Subconscious'));
    assert.ok(!errors.mock.calls.some((c) => String(c.arguments[0]).includes('a step after the end failed')), 'its run did not fail');
    mock.timers.tick(120_000);
    assert.equal(h.lossNotices().length, 1, 'told once');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Isaac-3593): the all-except hold's queued cancel whose own run can't write its note tells its author", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enterScope();
    h.state.held = true;
    h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Look at #b.', 'Subconscious');
    h.state.held = false;
    h.state.noteFails = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.scopeInForce(), null);
    assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
      '[Tune-out: the note you left with your cancel of the all-except hold (all channels except disc:guild:x) was not '
      + 'delivered to scout. Your cancel ended that hold when it ran, and delivering the note then failed: the store '
      + 'refused the row (test).]',
    ]);
    assert.deepEqual(h.dropped().map((t) => [t.scope, t.reason, t.noteAuthor]), [['all-except', 'note-undelivered', 'Subconscious']]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593; review 2 #25): a queued cancel's run that ends its tune-out and fails after the end has written its note already", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.held = false;
    h.state.subNameFailsAfterEnd = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'premise: its run ended A');
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('a step after the end failed')), 'premise: and then failed');
    assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], 'its note went out before the end');
    assert.deepEqual([h.lossNotices(), h.dropped()], [[], []], 'so nothing is told lost');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Isaac-3593): a queued cancel's run whose note can't be delivered, and that fails after it ends its tune-out, tells the note's author, with the note's error", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.held = false;
    h.state.noteFails = true;
    h.state.subNameFailsAfterEnd = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'premise: its run ended A');
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('a step after the end failed')), 'premise: and then failed');
    assert.deepEqual(h.notes(), []);
    const told = h.lossNotices();
    assert.equal(told.length, 1);
    assert.equal(told[0]!.forAgent, 'Subconscious');
    assert.equal(textOf(told[0]!.content),
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. Your cancel ended '
      + 'that tune-out when it ran, and delivering the note then failed: the store refused the row (test).]');
    assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteAuthor, t.error]),
      [[a, 'note-undelivered', 'Subconscious', 'the store refused the row (test)']]);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test('65 follow-up, control: a deferred cancel whose release succeeds delivers its note once', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.');
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null);
    assert.deepEqual(h.notes(), [{ from: 'Subconscious', text: 'Someone asked for you.', epochId: a }]);
    mock.timers.tick(120_000);
    h.coordinator.runDeferredCancels();
    assert.equal(h.notes().length, 1);
  } finally {
    h.coordinator.stop();
    mock.timers.reset();
  }
});

test("65 follow-up (Isaac-3593, round 3): a reader fork that has ended before its queued note is lost is written nothing; the loss is traced as reaching no one, and nothing is kept", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ forks: true });
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'Someone asked for you.', 'reader-1');
    failFirstRelease(h);
    h.state.noteFails = true;
    h.state.gone.push('reader-1');
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.equal(h.inForce(), null);
    assert.deepEqual(h.lossNotices(), [], 'nothing is written');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteAuthor]), [['note-undelivered', 'reader-1']]);
    assert.deepEqual(h.untold(), [{
      type: 'tune-out:note-loss-untold', serverId: 'disc', channelId: 'disc:guild:a', epochId: a,
      noteAuthor: 'reader-1', reason: 'author-gone',
    }], 'the loss is traced as reaching no one, naming the fork');
    const line = errors.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('reaches no one'));
    assert.ok(line?.includes('reader-1') && line.includes('disc:guild:a'), `logged, naming the fork and the hold: ${line}`);
    mock.timers.tick(120_000);
    h.coordinator.runDeferredCancels();
    assert.equal(h.untold().length, 1, 'not kept for a retry');
    assert.deepEqual(h.lossNotices(), []);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Isaac-3593, round 3): a kept notice to a reader fork that ends before the retry is traced at the retry as reaching no one, and dropped", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ forks: true });
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'Someone asked for you.', 'reader-1');
    failFirstRelease(h);
    h.state.noteFails = true;
    h.state.noticeFails = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
    assert.deepEqual(h.untold().map((t) => t.reason), ['write-failed'], 'premise: kept');
    h.state.gone.push('reader-1');
    h.state.noticeFails = false;
    mock.timers.tick(60_000);
    assert.deepEqual(h.untold().map((t) => [t.reason, t.noteAuthor]), [['write-failed', 'reader-1'], ['author-gone', 'reader-1']]);
    assert.deepEqual(h.lossNotices(), []);
    mock.timers.tick(120_000);
    assert.equal(h.untold().length, 2, 'dropped, not tried again');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Isaac-3593, round 3): a loss told while writes are held is written at their release, not into the hold, so an ended fork's is traced as reaching no one", () => {
  const errors = mock.method(console, 'error', () => {});
  for (const forks of [false, true]) {
    const author = forks ? 'reader-1' : 'Subconscious';
    const h = epochSetup({ forks });
    try {
      const a = h.enter();
      h.state.held = true;
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', `by ${author}`, 'For A.', author);
      failFirstRelease(h);
      h.endOtherwise();
      h.enter();
      h.state.held = true;
      if (forks) h.state.gone.push(author);
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For B.', forks ? 'reader-2' : 'Subconscious');
      assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteAuthor]), [[a, 'hold-ended', author]],
        "premise: B's cancel, waiting, dropped A's");
      assert.deepEqual(h.lossNotices(), [], `${author}: nothing is written while the writes are held`);
      assert.deepEqual(h.untold(), [], `${author}: nor traced as untold`);
      h.state.held = false;
      h.coordinator.runDeferredCancels();
      if (forks) {
        assert.deepEqual(h.lossNotices(), [], 'the ended fork is written nothing at the release');
        assert.deepEqual(h.untold().map((t) => [t.epochId, t.reason, t.noteAuthor]), [[a, 'author-gone', 'reader-1']]);
      } else {
        assert.deepEqual(h.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId]), [['Subconscious', a]], 'written at the release');
        assert.deepEqual(h.untold(), []);
      }
    } finally {
      h.coordinator.stop();
    }
  }
  errors.mock.restore();
});

test("65 follow-up (Isaac-3593, round 3): a reader fork's cancel_tuneout that waits with its note says the note goes out even after the fork ends, and that a loss reaches it only while it runs", async () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ forks: true });
  try {
    const a = h.enter();
    h.state.held = true;
    const answer = await h.coordinator.handleSubconsciousTool('cancel_tuneout',
      { channelId: 'disc:guild:a', serverId: 'disc', text: 'Someone asked for you.' }, [], 'reader-1', { epochId: a });
    assert.deepEqual(answer, { success: true, data: { waiting: true, serverId: 'disc', note:
      'Not cancelled yet: an operator\'s change to the store is in progress, or a context the cancel writes to '
      + 'refuses writes until the host re-initializes it. The host runs the cancel when that ends and retries it if it '
      + 'fails; cancelling again won\'t make it sooner while that lasts. The tune-out stays in force; when it ends, what it '
      + 'still holds is delivered, up to its backlog cap and what fits in one message. If the host stops first, the cancel is lost, '
      + 'and the restart doesn\'t run it. Your note goes to the resident as your mail when a cancel ends the tune-out, '
      + 'or tries to, even if your run has ended by then. If it can\'t be delivered, you are told so while your run '
      + 'lasts; after that, no one is. If the host stops before the tune-out ends, your note is lost with the cancel, '
      + 'unless it went out already, and you are not told.' } });
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Ivy-3594, round 8): a release that can't be written, after the queued note it would tell lost, leaves the hold in force and the note waiting, not lost; the cancel's own run delivers it later", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    failFirstRelease(h);
    h.state.noteFails = true;
    h.state.releaseFails = true;
    assert.throws(() => h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), /the store refused the release \(test\)/,
      "the ending cancel fails with its release");
    assert.equal(h.inForce(), a, 'the hold stays in force');
    assert.deepEqual(h.dropped(), [], 'the note is not told lost');
    assert.deepEqual(h.lossNotices(), []);
    h.state.noteFails = false;
    h.state.releaseFails = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, "the waiting cancel's own run ends the hold");
    assert.deepEqual(h.notes(), [{ from: 'Subconscious', text: 'Someone asked for you.', epochId: a }], 'and delivers the note, once');
    assert.deepEqual(h.dropped(), []);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

for (const ended of [false, true]) test(`65 follow-up (Ivy-3594, round 8): a stop while a cancel waits with the subconscious's note keeps the note's loss in the store, and the next boot tells it, ${ended ? 'saying the hold ended without the cancel' : 'the hold still in force and the cancel not run again'}`, () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const g = epochSetup();
  let next: TuneOutCoordinator | undefined;
  try {
    const a = g.enter();
    g.state.held = true;
    assert.deepEqual(g.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Look here.', 'Subconscious'),
      { ok: true, deferred: true }, 'premise: accepted as waiting, with its note');
    if (ended) g.endOtherwise();
    g.coordinator.stop();
    assert.deepEqual(g.dropped().map((t) => [t.epochId, t.reason, t.noteLost, t.noteAuthor]), [[a, ended ? 'hold-ended' : 'stopped', true, 'Subconscious']],
      'the stop traces the note it loses');
    assert.deepEqual(g.lossNotices(), [], 'and writes nothing');
    const [entry] = g.lossRecord()?.pendingLossNotices ?? [];
    assert.deepEqual({ ...entry, id: typeof entry?.id, keptAtMs: typeof entry?.keptAtMs }, {
      id: 'string', author: 'Subconscious', what: 'disc:guild:a (by Subconscious)',
      for: { epochId: a, serverId: 'disc', channelId: 'disc:guild:a' },
      drop: { reason: ended ? 'hold-ended' : 'stopped' }, keptAtMs: 'number',
      // The stamp's bound this stop wrote, which the notice's row carries (review 3, #65): no boot ran, so none.
      ...(ended ? {} : { stopBound: {} }),
    }, 'but keeps the loss in the store, naming the author, the hold and why');
    const kept = errors.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes('stopping:'));
    assert.ok(kept.some((l) => l.includes('Subconscious') && l.includes('kept in the store for the next boot')), kept.join('\n'));
    g.state.held = false;
    next = g.reboot();
    next.resumeActiveEpochs();
    assert.equal(g.inForce(), ended ? null : a, ended ? 'premise: no hold' : 'the hold is still in force: the boot does not run the cancel');
    assert.equal(g.releasesOf(a), 0, 'no release is written');
    assert.deepEqual(g.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId, textOf(m.content)]), [['Subconscious', a,
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. ' + (ended
        ? 'That tune-out ended without your cancel while it waited, so your cancel was dropped, and the note with it.]'
        : 'The host stopped while your cancel waited, so your cancel was lost, and the note with it. That tune-out is still in force.]')]],
    'the next boot tells the loss, and why');
    assert.deepEqual(g.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
      [['Subconscious', 'tune-out note not delivered: disc:guild:a']], 'with a turn to read it');
    assert.deepEqual(g.lossRecord()?.pendingLossNotices, [], 'and the store no longer keeps it');
    assert.deepEqual(g.notes(), [], 'the note itself is never delivered');
  } finally {
    g.coordinator.stop();
    next?.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("65 follow-up (Ivy-3594, round 8): a stop while a reader fork's cancel waits with its note traces the loss and drops it, saying so: no fork outlasts the stop", () => {
  const errors = mock.method(console, 'error', () => {});
  const g = epochSetup({ forks: true });
  try {
    const a = g.enter();
    g.state.held = true;
    g.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'Look here.', 'reader-1');
    g.coordinator.stop();
    assert.deepEqual(g.dropped().map((t) => [t.epochId, t.reason, t.noteAuthor]), [[a, 'stopped', 'reader-1']]);
    assert.equal(g.lossRecord(), undefined, 'not kept in the store');
    const lost = errors.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes('stopping:'));
    assert.ok(lost.some((l) => l.includes('reader-1') && l.includes("a reader fork's run doesn't outlast a stop")), lost.join('\n'));
    assert.deepEqual(g.lossNotices(), []);
  } finally {
    g.coordinator.stop();
    errors.mock.restore();
  }
});

test("65 follow-up (Ivy-3594, round 8, the stop stamp): a boot that finds no stamp tells the subconscious, for a channel's hold and the all-except hold on record, that a cancel it asked for then, if any, was lost; a stop's stamp covers both, and the boot stamps its own run as covering none", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const g = epochSetup();
  const booted: TuneOutCoordinator[] = [];
  const boot = (): void => { const next = g.reboot(); booted.push(next); next.resumeActiveEpochs(); };
  try {
    // An earlier boot of this version stamped its run (covering no hold): a
    // crash after it leaves that stamp, which doesn't cover the holds.
    g.coordinator.resumeActiveEpochs();
    const a = g.enter();
    const b = g.enterScope();
    boot();
    const says = (hold: string, epochId: string, it: string) => `[Tune-out: the host stopped without recording the state of ${hold}${epochId}). `
      + `If you asked for a cancel of it before the stop, it had not run when the host stopped: it was lost, and any note you left with it. That ${it} is still in force.]`;
    assert.deepEqual(g.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId, m.metadata?.scope, textOf(m.content)]), [
      ['Subconscious', a, undefined, says('the tune-out of disc:guild:a (epoch ', a, 'tune-out')],
      ['Subconscious', b, 'all-except', says('the all-except hold (all channels except disc:guild:x; epoch ', b, 'hold')],
    ], 'no stop stamped them (a crash): each hold gets the row');
    assert.deepEqual(g.wakes.filter(([, why]) => why.startsWith('tune-out stop not recorded')),
      [['Subconscious', 'tune-out stop not recorded: disc:guild:a'], ['Subconscious', 'tune-out stop not recorded: all-except']], 'with a turn to read it');
    assert.deepEqual(g.traces.filter((t) => t.type === 'tune-out:stop-unrecorded').map((t) => [t.epochId, t.scope, t.noteAuthor, t.found]),
      [[a, undefined, 'Subconscious', 'unknown'], [b, 'all-except', 'Subconscious', 'unknown']], 'traced, nothing found of a note');
    const before = g.lossNotices().length;
    booted.at(-1)!.stop();
    assert.deepEqual(g.states.get('tune-out/scout/stop-stamp'), { v: 1, epochs: [a, b], runStartedAt: 2 }, "the stop stamps both, with its run's start");
    boot();
    assert.equal(g.lossNotices().length, before, 'the next boot, covered by the stamp, writes none');
    assert.deepEqual(g.states.get('tune-out/scout/stop-stamp'), { v: 1, epochs: [], runStartedAt: 2 }, 'and stamps its own run as covering none');
  } finally {
    g.coordinator.stop();
    for (const next of booted) next.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// 65, AF #844 review follow-up (Ivy-3594, round 6): a loss notice to the
// persistent subconscious that can't be written is kept in the store, so a
// stop doesn't lose it: the next boot writes it into the subconscious's
// window and asks for its turn. A real framework, stopped and created again
// on the same store.
// ---------------------------------------------------------------------------

type RestartFramework = {
  subconsciousAgentName: string | null;
  primaryAgentName: string;
  pendingRequests: Array<{ agentName: string; reason: string }>;
  reserveStoreForSurgery(verb: string, agentName: string): () => void;
  commitDeliveries(): boolean;
  addMessage(participant: string, content: unknown[], metadata?: Record<string, unknown>, opts?: { forAgent?: string }): string;
  channelRegistry: { readCoordinatorState(id: string): unknown };
};

/**
 * Ivy-3594's sequence up to the stop: with writes held, the subconscious's
 * cancel_tuneout with a note is accepted as waiting; its run at the release
 * has the note's write refused, ends the hold, and so is the first write of
 * the notice of its loss refused, unless `noticeWritten`. (Round 6 had the
 * resident's cancel end the hold first, after the first release failed its
 * durability check: since round 8 that cancel's release tells the loss,
 * and no notice is written, test/tune-out-deferred-cancel.test.ts.) A
 * primer row in the subconscious's context shows its window survives the
 * restart.
 */
async function lostNoteBeforeStop(noticeWritten: boolean) {
  const f = await fixture({ framework: { subconscious: SUB } as Partial<FrameworkConfig> });
  await registerOpen(f, 'work', 'noisy');
  enter(f, 'noisy', { backlogCap: 10 });
  const fw = f.framework as unknown as RestartFramework;
  const sub = fw.subconsciousAgentName!;
  assert.ok(sub, 'premise: a persistent subconscious');
  const coordinator = internals(f).tuneOutCoordinator!;
  const registry = internals(f).channelRegistry;
  const epochId = registry.getTuneOutState('editor', 'noisy')!.params.epochId;
  const traces: Trace[] = [];
  const off = f.framework.onTrace((t) => { traces.push(t as unknown as Trace); });
  fw.addMessage('user', [text('primer 6f1c: the subconscious read this before the stop')], { system: true }, { forAgent: sub });

  const release = fw.reserveStoreForSurgery('roll back', 'agent');
  const answer = await coordinator.handleSubconsciousTool('cancel_tuneout', { channelId: 'noisy', text: 'Someone asked for you.' }, [], sub);
  assert.equal(answer.success, true, answer.error);
  assert.equal((answer.data as { waiting?: unknown }).waiting, true, 'premise: accepted as waiting');
  const add = fw.addMessage.bind(fw);
  let noticeRefusals = noticeWritten ? 0 : 1;
  fw.addMessage = (participant, content, metadata, opts) => {
    if (metadata?.kind === 'subconscious-note') throw new Error('the store refused the note (test)');
    if (metadata?.kind === 'tune-out-note-undelivered' && noticeRefusals > 0) {
      noticeRefusals--;
      throw new Error('the store refused the notice (test)');
    }
    return add(participant, content, metadata, opts);
  };
  release();
  assert.equal(registry.getTuneOutState('editor', 'noisy'), null, 'its run at the release ends the hold');
  off();
  return { f, sub, epochId, traces };
}

const LOSS = '[Tune-out: the note you left with your cancel of noisy was not delivered to agent. Your cancel ended that '
  + 'tune-out when it ran, and delivering the note then failed: the store refused the note (test).]';
const LOSS_RECORD = 'tune-out/agent/loss-notices';
const presentedTo = (f: Fixture, agent: string): string[] =>
  (f.framework.getAgent(agent)!.getContextManager().getPresentedMessages() as unknown as Stored[]).map(storedText);

test("65 follow-up (Ivy-3594, round 6): a loss notice the persistent subconscious couldn't be written before a stop is kept in the store, and the next boot writes it into its window, with the reason, and asks for its turn", async () => {
  const errors = mock.method(console, 'error', () => {});
  const { f, sub, epochId, traces } = await lostNoteBeforeStop(false);
  try {
    assert.deepEqual(traces.filter((t) => t.type === 'tune-out:note-loss-untold').map(({ timestamp: _t, ...t }) => t), [{
      type: 'tune-out:note-loss-untold', serverId: 'editor', channelId: 'noisy', epochId,
      noteAuthor: sub, reason: 'write-failed', error: 'the store refused the notice (test)',
    }], "the notice's failure is traced");
    assert.ok(!presentedTo(f, sub).some((t) => t.includes('was not delivered')), 'premise: no loss notice reached the subconscious before the stop');
    const fw = f.framework as unknown as RestartFramework;
    const kept = fw.channelRegistry.readCoordinatorState(LOSS_RECORD) as { v: number; pendingLossNotices: Array<Record<string, unknown>> };
    assert.equal(kept?.v, 1, `the record is kept in the store: ${JSON.stringify(kept)}`);
    assert.equal(kept.pendingLossNotices.length, 1);
    const [entry] = kept.pendingLossNotices;
    assert.deepEqual({ ...entry, id: typeof entry!.id, keptAtMs: typeof entry!.keptAtMs }, {
      id: 'string', author: sub, what: 'noisy (by Subconscious)',
      for: { epochId, serverId: 'editor', channelId: 'noisy' },
      drop: { reason: 'note-undelivered', by: 'itself', error: 'the store refused the note (test)' },
      keptAtMs: 'number', traced: true,
    }, 'naming its author, the hold, why the note was lost, and when it was kept');

    await f.framework.stop();
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('kept in the store for the next boot')),
      'the stop says the notice stays in the store');
    await f.create();
    const window = presentedTo(f, sub);
    assert.ok(window.some((t) => t.includes('primer 6f1c')), 'premise: the subconscious kept its context across the restart');
    assert.deepEqual(window.filter((t) => t.includes('was not delivered')), [LOSS], "the next boot writes the notice into the subconscious's window, with the reason");
    assert.ok(internals(f).pendingRequests.some((r) => r.agentName === sub && r.reason === 'tune-out note not delivered: noisy'),
      'and asks for a turn to read it');
    const after = (f.framework as unknown as RestartFramework).channelRegistry.readCoordinatorState(LOSS_RECORD) as { pendingLossNotices: unknown[] };
    assert.deepEqual(after.pendingLossNotices, [], 'and the record no longer holds it');
  } finally {
    errors.mock.restore();
    await f.close();
  }
});

test("65 follow-up (Ivy-3594, round 6), control: a loss notice written before the stop is in the subconscious's window after the restart, once", async () => {
  const errors = mock.method(console, 'error', () => {});
  const { f, sub, traces } = await lostNoteBeforeStop(true);
  try {
    assert.deepEqual(traces.filter((t) => t.type === 'tune-out:note-loss-untold'), [], 'premise: the notice was written');
    assert.deepEqual(presentedTo(f, sub).filter((t) => t.includes('was not delivered')), [LOSS]);
    await f.framework.stop();
    await f.create();
    const window = presentedTo(f, sub);
    assert.ok(window.some((t) => t.includes('primer 6f1c')), 'premise: the subconscious kept its context across the restart');
    assert.deepEqual(window.filter((t) => t.includes('was not delivered')), [LOSS], 'the notice survives the restart, and is not written again');
  } finally {
    errors.mock.restore();
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// 66 / 67 / 68 / 69: the subconscious's window start, kept by ordinal.
//
// The coordinator and the anchor wired as the framework wires them, over a
// window of `length` rows and a store of coordinator states: the coordinator's
// setSubconsciousAnchor is the anchor's set, and the anchor's fixed is the
// coordinator's subconsciousWindowFixed.
// ---------------------------------------------------------------------------


const STARTS = 'subconscious/scout/window-starts';
type Starts = { v: 1; starts: Record<string, number>; inForce?: number };

function anchored(options: { active: Array<{ epochId: string; sequence: number }>; state?: Omit<Starts, 'v'>; length: number; persisted?: number; registered?: boolean }) {
  const states = new Map<string, unknown>();
  if (options.state) states.set(STARTS, { v: 1, ...options.state });
  const writes: unknown[] = [];
  const control = { readFails: 0, setFails: 0, length: options.length, persisted: options.persisted, persistedThrows: false, active: options.active };
  const channels = () => control.active.map((a) => ({ serverId: 'disc', descriptor: { id: `disc:guild:${a.epochId}` } }));
  const registry = {
    listChannelsRaw: () => (options.registered === false ? [] : channels()),
    tuneOutsOnRecord: () => control.active.map((a) => ({ serverId: 'disc', channelId: `disc:guild:${a.epochId}`, params: { epochId: a.epochId, startedAtSequence: a.sequence }, source: 'agent-tool' })),
    getTuneOutState: (_s: string, channelId: string) => {
      const a = control.active.find((e) => `disc:guild:${e.epochId}` === channelId);
      return a ? { params: { epochId: a.epochId, startedAtSequence: a.sequence, cadenceSeconds: 300, backlogCap: 10, maxWakes: 3 }, wakeCount: 0 } : null;
    },
    readCoordinatorState: (id: string) => {
      if (id === STARTS && control.readFails > 0) { control.readFails--; throw new Error('the store could not read it (test)'); }
      return states.get(id) ?? null;
    },
    writeCoordinatorState: (id: string, value: unknown) => { writes.push(value); states.set(id, structuredClone(value)); },
  };
  const calls: string[] = [];
  const traces: Array<{ how: string; ordinal: number; kept?: number; epochIds: string[] }> = [];
  const strategy: AnchoredStrategy = {
    setAnchor: (sequence) => { calls.push(`setAnchor(${sequence})`); },
    setAnchorOrdinal: (ordinal) => {
      calls.push(`setAnchorOrdinal(${ordinal})`);
      if (control.setFails > 0) { control.setFails--; throw new Error('the slot refused it (test)'); }
    },
    getAnchorOrdinal: () => {
      if (control.persistedThrows) throw new Error('the strategy could not read its anchor (test)');
      return control.persisted;
    },
  };
  let coordinator!: TuneOutCoordinator;
  const anchor = new SubconsciousWindowAnchor({
    agentName: 'Subconscious',
    cm: () => ({ indexLength: () => control.length, getPresentedMessages: () => [], ordinalOf: () => undefined }) as never,
    strategy: () => strategy,
    presents: () => true,
    owed: () => [],
    fixed: (epochIds, ordinal, inForce) => coordinator.subconsciousWindowFixed(epochIds, ordinal, inForce),
    emitTrace: (event) => { traces.push(event as never); },
  });
  const hooks = {
    subconsciousName: () => 'Subconscious',
    primaryName: () => 'scout',
    subconsciousWindowOrdinals: () => true,
    setSubconsciousAnchor: (start: never, others: never) => anchor.set(start, others),
    emitTrace: () => {},
  };
  coordinator = new TuneOutCoordinator(registry as never, {} as never, hooks as never);
  const internals = coordinator as unknown as {
    anchorSubconscious(occasion?: 'enter' | 'resume'): void;
    forgetWindowStart(epochId: string): void;
    pruneWindowStarts(): void;
  };
  const kept = () => states.get(STARTS) as Starts | undefined;
  return { coordinator, internals, anchor, control, calls, traces, writes, kept };
}

test('66: a kept start is recorded in force only once it is set, and one whose set fails is set and recorded at the next presentation', () => {
  // X (start 3) was cancelled with Y (start 7) active: the start in force stays X's.
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }, { epochId: 'Z', sequence: 90 }], state: { starts: { Y: 7 }, inForce: 3 }, length: 12 });
  h.control.setFails = 1;
  const errors = mock.method(console, 'error', () => {});
  try {
    h.internals.anchorSubconscious('enter');
  } finally { errors.mock.restore(); }
  assert.deepEqual(h.calls, ['setAnchorOrdinal(7)'], "an enter sets the oldest active tune-out's kept start");
  assert.equal(h.kept()?.inForce, 3, 'its set failed, so the record keeps the start the strategy still has');
  h.anchor.presented();
  assert.deepEqual(h.calls, ['setAnchorOrdinal(7)', 'setAnchorOrdinal(7)'], 'tried again at the next presentation');
  assert.equal(h.kept()?.inForce, 7, 'and recorded in force once set');
  assert.equal(h.kept()?.starts.Y, 7);
  assert.deepEqual(h.traces.filter((t) => t.epochIds.includes('Y')), [], 'a kept start set again is not traced as fixed');
  h.anchor.presented();
  assert.equal(h.calls.length, 2, 'and then no more');
});

test('67: a kept start clamped to a shorter window is kept at the clamped ordinal, so a restart on a longer window sets that', () => {
  const h = anchored({ active: [{ epochId: 'X', sequence: 30 }], state: { starts: { X: 10 }, inForce: 10 }, length: 5 });
  h.internals.anchorSubconscious('enter');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(5)']);
  assert.deepEqual(h.kept(), { v: 1, starts: { X: 5 }, inForce: 5 }, 'the clamped ordinal is kept as the start and in force');
  assert.deepEqual(h.traces.map((t) => [t.how, t.ordinal, t.kept]), [['clamped', 5, 10]]);
  h.control.length = 12; // more rows presented after the clamp
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(5)', 'setAnchorOrdinal(5)'], 'a restart sets 5, not 10, leaving rows 5-9 in the window');
});

test("68: a restart that finds no start in force kept keeps the strategy's persisted anchor where it is earlier than the oldest active start", () => {
  // X's start was set by sequence (converted, persisted at 2) and X was
  // cancelled before its start was kept; Y's start was kept (7) beside it.
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: { Y: 7 } }, length: 12, persisted: 2 });
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(2)'], "the window keeps the start it had, not Y's");
  assert.deepEqual(h.kept(), { v: 1, starts: { Y: 7 }, inForce: 2 }, "kept as the start in force, Y's own start untouched");
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(2)', 'setAnchorOrdinal(2)'], 'and the same at the next restart');

  // Later than the oldest active start (a re-anchor moved it on): the kept start, as before.
  const later = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: { Y: 7 } }, length: 12, persisted: 9 });
  later.internals.anchorSubconscious('resume');
  assert.deepEqual(later.calls, ['setAnchorOrdinal(7)']);
  // An enter sets the oldest active tune-out's start, as it always has.
  const enter = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: { Y: 7 } }, length: 12, persisted: 2 });
  enter.internals.anchorSubconscious('enter');
  assert.deepEqual(enter.calls, ['setAnchorOrdinal(7)']);
});

test("68: a restart that finds a cancelled tune-out's start in force sets it, without keeping it as the active one's", () => {
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: { Y: 7 }, inForce: 3 }, length: 12 });
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(3)']);
  assert.deepEqual(h.kept(), { v: 1, starts: { Y: 7 }, inForce: 3 }, "Y's own start stays 7, for the next enter");
});

test("a restart before a tuned-out channel's server has connected keeps the window start", () => {
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: { Y: 7 }, inForce: 3 }, length: 12, registered: false });
  h.internals.pruneWindowStarts();
  h.internals.anchorSubconscious('resume');
  assert.deepEqual([h.calls, h.kept()], [['setAnchorOrdinal(3)'], { v: 1, starts: { Y: 7 }, inForce: 3 }]);
});

test('69: a window-starts record that cannot be read is never written over, and its fix is kept once it can be read', () => {
  const h = anchored({ active: [{ epochId: 'X', sequence: 30 }, { epochId: 'Y', sequence: 70 }], state: { starts: { X: 3 }, inForce: 3 }, length: 12 });
  const errors = mock.method(console, 'error', () => {});
  try {
    h.control.readFails = 1;
    assert.equal(h.coordinator.subconsciousWindowFixed(['Y'], 8, false), false, 'not kept');
    assert.deepEqual(h.writes, [], 'and nothing written over the record');
    assert.equal(h.coordinator.subconsciousWindowFixed(['Y'], 8, false), true);
    assert.deepEqual(h.kept(), { v: 1, starts: { X: 3, Y: 8 }, inForce: 3 }, "X's start is kept beside Y's");

    // An anchor whose read fails leaves the window where it was, nothing written.
    const writes = h.writes.length;
    h.control.readFails = 1;
    h.internals.anchorSubconscious('enter');
    assert.deepEqual(h.calls, [], 'the window start is not moved');
    h.control.readFails = 2;
    h.internals.forgetWindowStart('X');
    h.internals.pruneWindowStarts();
    assert.equal(h.writes.length, writes, 'nor is anything written by a forget or a prune');
    assert.deepEqual(h.kept(), { v: 1, starts: { X: 3, Y: 8 }, inForce: 3 });
  } finally { errors.mock.restore(); }
});

// ---------------------------------------------------------------------------
// AF #844 bot review 2 (at caf5a48f): the deferred cancel's queue.
// ---------------------------------------------------------------------------

test("review 2 #25: a queued cancel's own run makes its note durable before it records the hold's end, so a death just after the end finds the note stored", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    try {
      if (scope) h.enterScope(); else h.enter();
      h.state.held = true;
      const asked = scope
        ? h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious')
        : h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      assert.deepEqual(asked, { ok: true, deferred: true }, 'premise: accepted as waiting, with its note');
      h.state.crashAfterEnd = true;
      h.state.held = false;
      h.coordinator.runDeferredCancels();
      assert.ok(scope ? !h.states.has('tune-out/scout/all-except') : h.inForce() === null, "premise: the hold's end is recorded");
      assert.deepEqual(h.durableNotes(), ['Someone asked for you.'],
        `${scope ? 'all-except' : 'channel'}: the note was written and made durable before the end, so the store has it whatever comes after (review 3, #2)`);
      assert.deepEqual(h.lossNotices(), [], 'and nothing says it was lost');
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 3 #2: a queued cancel's own run whose note can't be made durable leaves the hold in force, the cancel waiting", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    try {
      const held = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      h.state.noteSyncFails = true;
      h.state.held = false;
      h.coordinator.runDeferredCancels();
      assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], 'premise: the note was written, after the release was made durable');
      assert.equal(h.syncs.noteFailed, 1, 'premise: the sync after the note ran, and failed (review 4 #42)');
      assert.equal(scope ? h.scopeInForce() : h.inForce(), held, `${scope ? 'all-except' : 'channel'}: its sync failed, so the hold stays in force`);
      assert.equal(queuedOf(h), 1, 'and the cancel waits on');
      assert.ok(!h.traces.some((t) => t.type === 'tune-out:cancelled'), 'no end is recorded');
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 2 #25, control: a queued cancel's own run whose release isn't made durable writes no note yet, and the next run delivers it once", () => {
  const errors = mock.method(console, 'error', () => {});
  // The residents' store shows the release the failed attempt wrote, as a real store does (review 4 #43).
  const h = epochSetup({ stored: true });
  try {
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    failFirstRelease(h);
    assert.deepEqual(h.notes(), [], 'its release failed: the note waits with it');
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null);
    assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], 'delivered once, at the run that ends the hold');
    assert.equal(h.releasesOf(a), 1, 'the first attempt\'s release covers the backlog: the run that ends the hold writes no second one (review 4 #43)');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 2 #55: a stop from a trace listener while the deferred cancels run leaves those not run yet to the stop: none runs after it, and the stop tells each", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    const scope = h.enterScope();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
    h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Look at #b.', 'Subconscious');
    h.listen((event) => { if (event.type === 'tune-out:cancelled' && event.scope === undefined) h.coordinator.stop(); });
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, "premise: the channel's cancel ran, and its trace stopped the host");
    assert.equal(h.scopeInForce(), scope, 'the all-except cancel did not run after the stop: the hold stays in force');
    assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteLost]), [[scope, 'stopped', true]], 'the stop told it, its note lost');
    assert.equal(h.lossRecord()?.pendingLossNotices.length, 1, "and kept its note's loss in the store for the next boot");
    mock.timers.tick(120_000);
    assert.equal(h.scopeInForce(), scope, 'no retry runs it after the stop');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("review 2 #68: a stop logs and traces every waiting cancel it drops, one with no note and one whose note went out already, telling no note lost", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed');
    h.coordinator.stop();
    const lines = errors.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes('stopping:'));
    assert.ok(lines.some((l) => l.includes('the cancel of disc:guild:a (duration elapsed)') && l.includes('ends nothing') && !l.includes('note')),
      `the stop names the cancel it drops, and no note: ${lines.join('\n')}`);
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], 'and traces it');

    // A note another cancel delivered ahead of its release, which then failed.
    const g = epochSetup();
    try {
      g.enter();
      g.state.held = true;
      g.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(g);
      g.state.durable = false;
      assert.throws(() => g.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), /could not be made durable/);
      assert.deepEqual(g.notes().map((n) => n.text), ['Someone asked for you.'], 'premise: its note went out ahead of that release');
      g.coordinator.stop();
      assert.deepEqual(g.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], 'the drop is traced, its note not lost');
      assert.deepEqual(g.lossRecord()?.pendingLossNotices ?? [], [], 'and no notice tells it lost');
    } finally { g.coordinator.stop(); }
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 2 #56: a note whose loss a release told, that release not made durable then, is traced as lost and its turn asked for once the hold ends", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    failFirstRelease(h);
    h.state.noteFails = true;
    h.state.durable = false;
    assert.throws(() => h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), /could not be made durable/);
    assert.equal(h.added.filter((m) => m.metadata?.lostNote === true).length, 1, "premise: that cancel's release told the note's loss, and wasn't made durable");
    assert.deepEqual(h.dropped(), [], 'premise: nothing traced yet, the hold in force');
    h.state.noteFails = false;
    h.state.durable = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'the waiting cancel ends the hold');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost, t.noteAuthor]), [['note-undelivered', true, 'Subconscious']],
      'the loss is traced as the release told it');
    assert.deepEqual(h.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
      [['Subconscious', 'tune-out note not delivered: disc:guild:a']], 'with a turn to read it');
    assert.deepEqual(h.lossNotices(), [], 'no notice of its own: the release tells it');
    assert.deepEqual(h.notes(), [], 'and the note is not delivered after its loss was told');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 2 #32: a loss notice whose write meets a hold beginning at it is kept, not counted as written, so a stop keeps it in the store", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.endOtherwise();
    h.state.held = false;
    h.state.noticeKept = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.state.held, true, "premise: the notice's write was kept in memory, writes held from it on");
    h.coordinator.stop();
    assert.equal(h.lossRecord()?.pendingLossNotices.length, 1, "the notice is kept in the store for the next boot: memory alone held its write");
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 2 #28: a restart that sets a cancelled tune-out's start in force fixes the oldest active one's own start too, without moving the window to it", () => {
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: {}, inForce: 3 }, length: 12 });
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(3)'], 'the window keeps the start in force');
  assert.equal(h.kept()?.inForce, 3);
  assert.notEqual(h.kept()?.starts.Y, undefined, "and Y's own start is fixed and kept, for the next anchor to set");
});

test("review 2 #35: a restart whose read of the strategy's persisted anchor throws leaves the window where it was, nothing set or kept in force", () => {
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: { Y: 7 } }, length: 12, persisted: 2 });
  h.control.persistedThrows = true;
  const errors = mock.method(console, 'error', () => {});
  try {
    h.internals.anchorSubconscious('resume');
  } finally { errors.mock.restore(); }
  assert.deepEqual(h.calls, [], "Y's later start isn't set over an earlier one the strategy may hold");
  assert.deepEqual(h.kept(), { v: 1, starts: { Y: 7 } }, 'and nothing is kept as the start in force');
  h.control.persistedThrows = false;
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(2)'], 'the next restart that can read it keeps the earlier one');
});

// ---------------------------------------------------------------------------
// AF #844 bot review 3 (at 22dc7d48): a stop, or a hold, that a trace
// listener begins while the deferred cancels run.
// ---------------------------------------------------------------------------

test("review 3 #27: a queued cancel whose release meets a hold begun with a listener's stop is told as the stop tells one, not put back on the stopped queue", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    try {
      const held = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      h.state.held = false;
      h.state.keepWhenHeld = true;
      h.listenWrites((metadata) => {
        if (metadata?.kind !== 'tune-out-cancel') return;
        h.coordinator.stop();
        h.state.held = true;
      });
      h.coordinator.runDeferredCancels();
      assert.equal(scope ? h.scopeInForce() : h.inForce(), held, 'premise: its release was kept in memory, the hold in force');
      assert.equal(queuedOf(h), 0, `${scope ? 'all-except' : 'channel'}: nothing is left queued on the stopped coordinator`);
      assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteLost]), [[held, 'stopped', true]], 'it is told as the stop tells a waiting cancel, its note lost');
      assert.equal(h.lossRecord()?.pendingLossNotices.length, 1, "and its note's loss is kept in the store, for the next boot to tell");
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 3 #28: a hold that a listener of the run's own lost-note drop begins keeps the timers it armed", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    try {
      if (scope) h.enterScope(); else h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      let next: string | undefined;
      h.listen((event) => {
        if (event.type !== 'tune-out:deferred-cancel-dropped' || event.reason !== 'note-undelivered' || next !== undefined) return;
        next = scope ? h.enterScope() : h.enter();
      });
      ownRunLosesNote(h);
      assert.ok(next, "premise: the drop's listener began a new hold");
      assert.equal(scope ? h.scopeInForce() : h.inForce(), next, 'premise: it is in force');
      const timers = h.coordinator as unknown as { cadenceTimers: Map<string, unknown>; expiryTimers: Map<string, unknown>; key(serverId: string, channelId: string): string };
      const key = scope ? (h.coordinator.constructor as unknown as { SCOPE_KEY: string }).SCOPE_KEY : timers.key('disc', 'disc:guild:a');
      assert.ok(timers.cadenceTimers.has(key), `${scope ? 'all-except' : 'channel'}: its cadence is not cleared by the release of the hold before it`);
      if (scope) assert.ok(timers.expiryTimers.has(key), 'nor its end time');
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 3 #43: a stop from the trace of a stale cancel's drop keeps that note's loss, and the cancel asked for then isn't queued on the stopped coordinator", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For A.', 'Subconscious');
    h.endOtherwise();
    const b = h.enter();
    h.listen((event) => { if (event.type === 'tune-out:deferred-cancel-dropped' && event.reason === 'hold-ended') h.coordinator.stop(); });
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For B.', 'Subconscious');
    assert.equal(h.inForce(), b, 'premise: B stays in force');
    assert.equal(queuedOf(h), 0, "B's cancel isn't queued on the stopped coordinator");
    const kept = (h.lossRecord()?.pendingLossNotices ?? []).map((n) => (n.drop as { reason: string }).reason);
    assert.deepEqual(kept, ['hold-ended', 'stopped'], "both notes' losses are kept in the store for the next boot: A's dropped, B's lost at the stop");
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 3 #68: a stop from a loss notice's write keeps the notices not written yet in the store, and none is written after it", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    // Two notes lost while writes are held, their notices kept: A's, then B's.
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For A.', 'Subconscious');
    h.endOtherwise();
    const b = h.enter();
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For B.', 'Subconscious');
    h.endOtherwise();
    h.enter();
    h.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed');
    assert.equal(h.lossNotices().length, 0, 'premise: both notices wait for the writes');
    let stopped = false;
    h.listenWrites((metadata) => {
      if (metadata?.kind !== 'tune-out-note-undelivered' || stopped) return;
      stopped = true;
      h.coordinator.stop();
    });
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.ok(stopped, 'premise: the first notice\'s write stopped the host');
    assert.equal(h.lossNotices().length, 1, "only the notice being written then is written: none after the stop");
    const kept = (h.lossRecord()?.pendingLossNotices ?? []) as Array<{ for: { epochId: string } }>;
    assert.ok(kept.some((n) => n.for.epochId === b), `B's notice, not written yet, is kept in the store by the stop: ${JSON.stringify(kept)}`);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

// ---------------------------------------------------------------------------
// AF #844 bot review 3 (at 22dc7d48): the queued cancel's note.
// ---------------------------------------------------------------------------

test("review 3 #10: a queued cancel's own note kept in memory as it is written leaves the hold in force, the cancel waiting for the writes", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const held = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      h.state.held = false;
      h.state.keepWhenHeld = true;
      let noteWritten = false;
      h.listenWrites((metadata) => {
        if (metadata?.kind !== 'subconscious-note') return;
        noteWritten = true;
        h.state.held = true;
      });
      h.coordinator.runDeferredCancels();
      assert.ok(noteWritten, 'premise: the run wrote its note, which began the hold (review 4 #41)');
      assert.equal(scope ? h.scopeInForce() : h.inForce(), held, `${scope ? 'all-except' : 'channel'}: the note was kept in memory, so the end isn't recorded`);
      assert.equal(queuedOf(h), 1, 'the cancel waits for the writes');
      assert.deepEqual(h.notes(), [], 'premise: the note is kept in memory, not stored');
      // The writes are stored (the kept note with them); the cancel's run then ends the hold.
      h.listenWrites(() => {});
      h.storeHeld();
      h.coordinator.runDeferredCancels();
      assert.equal(scope ? h.scopeInForce() : h.inForce(), null, 'its run once the writes are stored ends the hold');
      assert.deepEqual(h.lossNotices(), [], 'telling no note lost: it was settled');
      assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], 'the note stored once, the kept one: the run writes it no second time (review 4 #40)');
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 3 #10, as the stop's budget on #844 has it: a stop while the queued cancel's own note is kept in memory doesn't tell it lost, but leaves its hold out of the stamp, the note kept, for the next boot", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const held = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.held = false;
    h.state.keepWhenHeld = true;
    let noteWritten = false;
    h.listenWrites((metadata) => {
      if (metadata?.kind !== 'subconscious-note') return;
      noteWritten = true;
      h.state.held = true;
    });
    h.coordinator.runDeferredCancels();
    assert.ok(noteWritten, 'premise: the run wrote its note, which began the hold (review 4 #41)');
    assert.equal(h.inForce(), held, 'premise: the note was kept in memory, the hold in force');
    h.coordinator.stop();
    // A release after the stop may store the note yet (nissa's house, the stop's budget): the stop tells nothing of it.
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], 'the stop drops the cancel, telling no note lost');
    assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], 'and keeps no notice');
    const stamp = h.states.get(STAMP_UNIT) as { epochs: string[]; notesKept?: string[] };
    assert.ok(!stamp.epochs.includes(held), 'the stamp leaves the hold out, for the next boot to read what the store holds');
    assert.deepEqual(stamp.notesKept, [held], 'naming its note as kept in memory');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 3 #11: a cancel asked for with a note while an earlier one runs joins it when it is queued again: the earlier note stands, and the later one is told dropped", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'First.', 'Subconscious');
    h.state.held = false;
    // The release's write begins a hold, so the framework keeps it in memory, as it keeps any write made while writes
    // are held (review 5, #6).
    h.state.keepWhenHeld = true;
    let asked = false;
    h.listenWrites((metadata) => {
      if (metadata?.kind !== 'tune-out-cancel' || asked) return;
      asked = true;
      // The release's write begins a hold, and a listener's cancel of the same hold, with a note, waits.
      h.state.held = true;
      assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Second.', 'Subconscious'), { ok: true, deferred: true });
    });
    h.coordinator.runDeferredCancels();
    assert.ok(asked, 'premise: the second cancel was asked for during the run');
    assert.equal(queuedOf(h), 1, 'one cancel waits');
    assert.equal(h.heldWrites.filter((w) => w.metadata?.kind === 'tune-out-cancel').length, 1, 'premise: the release is kept in memory');
    h.listenWrites(() => {});
    h.storeHeld();
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'the hold ends');
    assert.deepEqual(h.notes().map((n) => n.text), ['First.'], 'with the note asked for first');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['superseded', true]], 'the later note is traced as dropped');
    assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
      '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. An earlier cancel of that tune-out was running '
      + "when you asked for yours, and yours joined it, with a note of its own that stands, so your note was dropped. That cancel's note is to go out "
      + "when it ends the tune-out; where it can't be delivered, its author is told, if it still runs.]",
    ], 'and its author is told so, without a promise that the earlier note is delivered (review 4, #24), or that its author is told where it has ended (review 5, #38)');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("pin (H3, Weft at 1f96d1f7): a cancel another caller asks for while an earlier one runs joins it when it is queued again: the release its next run writes credits both", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'First.', 'Subconscious');
    h.state.held = false;
    let asked = false;
    h.listenWrites((metadata) => {
      if (metadata?.kind !== 'tune-out-cancel' || asked) return;
      asked = true;
      // The release's write begins a hold, and a reader fork's cancel of the same hold waits.
      h.state.held = true;
      assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-fork-7', undefined, 'reader-fork-7'), { ok: true, deferred: true });
    });
    h.coordinator.runDeferredCancels();
    assert.ok(asked, 'premise: the second cancel was asked for during the run');
    assert.equal(queuedOf(h), 1, 'one cancel waits');
    h.listenWrites(() => {});
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'the hold ends');
    const release = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').at(-1)!;
    assert.deepEqual(release.metadata?.cancel, { source: 'subconscious', reason: 'by Subconscious', by: 'Subconscious', askers: ['Subconscious', 'reader-fork-7'] },
      "the run's release credits the caller that joined it");
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 3 #14, as the stop's budget on #844 has it: a stop while the release that told a queued note's loss is kept in memory doesn't tell it again, but leaves its hold out of the stamp, for the next boot", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      // Another cancel ends the hold first: the note can't be written, and its release, telling so, meets a hold as it is written.
      h.state.noteFails = true;
      h.state.keepWhenHeld = true;
      h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-cancel') h.state.held = true; });
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      assert.deepEqual(ending, { ok: true, deferred: true }, 'premise: that release was kept in memory, so the cancel waits');
      h.coordinator.stop();
      // A release after the stop may store that release yet (nissa's house, the stop's budget): the stop tells nothing of it.
      const where = scope ? 'all-except' : 'channel';
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop tells the loss no second time`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: and keeps no notice`);
      const stamp = h.states.get(STAMP_UNIT) as { epochs: string[]; notesKept?: string[] };
      assert.ok(!stamp.epochs.includes(epochId), `${where}: the stamp leaves the hold out, for the next boot to read what the store holds`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// AF #844 (nissa's house's fault arm): a queued cancel's note kept in memory
// as it was written (heldInMemory), whose store fails when the writes are
// stored. The framework tells the coordinator of the lost write
// (heldWriteLost); the note is told lost to its author, with the reason,
// once the hold ends, and not written again.
// ---------------------------------------------------------------------------

/** The note-undelivered notice for the queued note, as its author reads it. */
function lostAtRelease(scope: boolean, why: string): string {
  const hold = scope ? 'the all-except hold (all channels except disc:guild:x)' : 'disc:guild:a';
  return `[Tune-out: the note you left with your cancel of ${hold} was not delivered to scout. Your cancel ended that ${scope ? 'hold' : 'tune-out'} `
    + `when it ran, and delivering the note then failed: ${why}]`;
}

/** The framework's word that the kept note's write was lost when the writes were stored, as its replay gives it. */
function noteLostAtRelease(h: ReturnType<typeof epochSetup>, epochId: string, scope: boolean, error: unknown, mayBeStored = false): void {
  h.coordinator.heldWriteLost({ kind: 'subconscious-note', epochId, ...(scope ? {} : { channelId: 'disc:guild:a', serverId: 'disc' }), audience: ['agent'] }, error, mayBeStored);
}

/** The subconscious's cancel with a note, asked for while writes were held; its own run, once they are stored, writes the note into a new hold: kept in memory. Answers a count of the note's writes. */
function ownNoteKeptInMemory(h: ReturnType<typeof epochSetup>, scope: boolean): { epochId: string; noteWrites: () => number } {
  const epochId = scope ? h.enterScope() : h.enter();
  h.state.held = true;
  if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
  else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
  h.state.held = false;
  h.state.keepWhenHeld = true;
  let noteWrites = 0;
  h.listenWrites((metadata) => { if (metadata?.kind === 'subconscious-note') { noteWrites++; h.state.held = true; } });
  h.coordinator.runDeferredCancels();
  assert.equal(scope ? h.scopeInForce() : h.inForce(), epochId, 'premise: the note was kept in memory, so the hold stays in force');
  assert.equal(queuedOf(h), 1, 'premise: the cancel waits for the writes');
  assert.equal(noteWrites, 1, 'premise: the note was written once');
  h.listenWrites((metadata) => { if (metadata?.kind === 'subconscious-note') noteWrites++; });
  return { epochId, noteWrites: () => noteWrites };
}

test("nissa's house's fault arm on #844: a queued cancel's own note kept in memory, lost when the writes are stored, is told lost to its author once its run ends the hold, with the reason, and not written again", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const { epochId, noteWrites } = ownNoteKeptInMemory(h, scope);
      noteLostAtRelease(h, epochId, scope, new Error('EIO: the store refused the note (test)'));
      h.state.held = false;
      h.coordinator.runDeferredCancels();
      const where = scope ? 'all-except' : 'channel';
      assert.equal(scope ? h.scopeInForce() : h.inForce(), null, `${where}: its run ends the hold`);
      assert.equal(noteWrites(), 1, `${where}: the note is not written again`);
      assert.deepEqual(h.lossNotices().map((m) => [m.forAgent, textOf(m.content)]),
        [['Subconscious', lostAtRelease(scope, 'EIO: the store refused the note (test).')]], `${where}: its author is told, with the reason`);
      assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteLost, t.error]),
        [[epochId, 'note-undelivered', true, 'EIO: the store refused the note (test)']], `${where}: and the loss is traced`);
      assert.deepEqual(h.wakes.filter(([, why]) => why.startsWith('tune-out note not delivered')),
        [['Subconscious', `tune-out note not delivered: ${scope ? 'all-except' : 'disc:guild:a'}`]], `${where}: with a turn to read it`);
      h.coordinator.runDeferredCancels();
      assert.equal(h.lossNotices().length, 1, `${where}: told once`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("nissa's house's fault arm on #844: a queued note another cancel wrote ahead of its release, kept in memory, lost when the writes are stored, is told lost once the queued cancel's run ends the hold, not written again", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      // Another cancel ends the hold first: the queued note goes out ahead of its release, and begins a hold as it is written.
      h.state.keepWhenHeld = true;
      let noteWrites = 0;
      h.listenWrites((metadata) => { if (metadata?.kind === 'subconscious-note') { noteWrites++; h.state.held = true; } });
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      assert.deepEqual(ending, { ok: true, deferred: true }, 'premise: the note was kept in memory, so that cancel waits');
      assert.equal(noteWrites, 1, 'premise: the note was written once');
      h.listenWrites((metadata) => { if (metadata?.kind === 'subconscious-note') noteWrites++; });
      noteLostAtRelease(h, epochId, scope, new Error('EIO: the store refused the note (test)'));
      h.state.held = false;
      h.coordinator.runDeferredCancels();
      const where = scope ? 'all-except' : 'channel';
      assert.equal(scope ? h.scopeInForce() : h.inForce(), null, `${where}: the hold ends`);
      assert.equal(noteWrites, 1, `${where}: the note is not written again`);
      assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [lostAtRelease(scope, 'EIO: the store refused the note (test).')],
        `${where}: its author is told, with the reason`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("nissa's house's fault arm on #844: a kept note whose store can't tell whether it landed is told as one that may be lost, kept so in the store across a stop", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const { epochId } = ownNoteKeptInMemory(h, false);
    noteLostAtRelease(h, epochId, false, new Error("addMessage failed, and the manager can't tell whether the store holds message m9: the store read failed (test)"), true);
    h.state.held = false;
    h.state.noticeFails = true;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'its run ends the hold');
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['note-undelivered', true]], 'the loss is traced');
    const kept = h.lossRecord()?.pendingLossNotices ?? [];
    assert.equal(kept.length, 1, 'premise: the notice, refused, is kept in the store');
    assert.equal((kept[0]!.drop as { mayBeStored?: unknown }).mayBeStored, true, 'as one that may be stored');
    h.coordinator.stop();
    h.state.noticeFails = false;
    const next = h.reboot();
    try {
      next.resumeActiveEpochs();
      assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
        '[Tune-out: the note you left with your cancel of disc:guild:a may be lost. Your cancel ended that tune-out when it ran, '
        + "and whether the note was delivered to scout isn't known here, as what the store holds of it can't be read here: "
        + "addMessage failed, and the manager can't tell whether the store holds message m9: the store read failed (test).]",
      ], 'the next boot writes it as a note that may be lost, never as one known lost');
    } finally {
      next.stop();
    }
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("nissa's house's fault arm on #844: a stop after the kept note is told lost at the release, before its run, tells it once, as the stop's loss", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const { epochId } = ownNoteKeptInMemory(h, false);
    noteLostAtRelease(h, epochId, false, new Error('EIO: the store refused the note (test)'));
    h.coordinator.stop();
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', true]], 'the stop tells the note lost with the cancel');
    assert.deepEqual(h.lossRecord()?.pendingLossNotices.map((n) => (n.drop as { reason: string }).reason), ['stopped'], 'one notice, kept in the store');
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.deepEqual(h.lossNotices(), [], 'none is written after the stop');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("nissa's house's fault arm on #844, control: a lost write of another kind, of another epoch or with no metadata changes nothing: the kept note counts as delivered", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const { epochId, noteWrites } = ownNoteKeptInMemory(h, false);
    h.coordinator.heldWriteLost({ kind: 'tune-out-cancel', epochId }, new Error('another write (test)'));
    h.coordinator.heldWriteLost({ kind: 'subconscious-note', epochId: 'e-other' }, new Error('another note (test)'));
    h.coordinator.heldWriteLost(undefined, new Error('no metadata (test)'));
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'its run ends the hold');
    assert.equal(noteWrites(), 1, 'the note is not written again');
    assert.deepEqual(h.lossNotices(), [], 'and told lost to no one');
    assert.deepEqual(h.dropped(), [], 'nor traced as lost');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

// ---------------------------------------------------------------------------
// AF #844 (nissa's house, the third finding): a kept note whose store
// couldn't tell whether it landed (lostAtRelease, mayBeStored), its cancel
// dropped before its run tells it (a stop, or its hold ending without it):
// the drop says the note may be lost, with the error, never that it was
// not delivered.
// ---------------------------------------------------------------------------

const UNKNOWN_STORE = "addMessage failed, and the manager can't tell whether the store holds message m9: the store read failed (test)";

test("nissa's house on #844: a stop while the cancel of a kept note whose store couldn't tell whether it landed still waits tells the note as one that may be lost, kept so for the next boot; a definite loss stays told as lost", () => {
  for (const unknown of [true, false]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const { epochId } = ownNoteKeptInMemory(h, false);
      noteLostAtRelease(h, epochId, false, new Error(unknown ? UNKNOWN_STORE : 'EIO: the store refused the note (test)'), unknown);
      h.coordinator.stop();
      const what = unknown ? 'unknown' : 'definite';
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', true]], `${what}: the stop drops the cancel with its note`);
      const kept = h.lossRecord()?.pendingLossNotices ?? [];
      assert.deepEqual(kept.map((n) => n.drop), [unknown ? { reason: 'stopped', noteUnknown: UNKNOWN_STORE } : { reason: 'stopped' }],
        `${what}: one notice, kept in the store${unknown ? ' with what the store couldn\'t tell' : ''}`);
      h.state.held = false;
      const next = h.reboot();
      try {
        next.resumeActiveEpochs();
        assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [unknown
          ? '[Tune-out: the note you left with your cancel of disc:guild:a may be lost. The host stopped while your cancel waited, so your cancel was lost. '
            + `Whether the note was delivered to scout isn't known here, as what the store holds of it can't be read here: ${UNKNOWN_STORE}. That tune-out is still in force.]`
          : '[Tune-out: the note you left with your cancel of disc:guild:a was not delivered to scout. The host stopped while your cancel waited, so your cancel '
            + 'was lost, and the note with it. That tune-out is still in force.]'],
        `${what}: the next boot writes it ${unknown ? 'as a note that may be lost, never as one known lost' : 'as a lost note'}`);
      } finally {
        next.stop();
      }
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("nissa's house on #844: a kept note whose store couldn't tell whether it landed, its hold ending without its cancel, is told as one that may be lost", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const { epochId } = ownNoteKeptInMemory(h, false);
    noteLostAtRelease(h, epochId, false, new Error(UNKNOWN_STORE), true);
    h.endOtherwise();
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['hold-ended', true]], 'the cancel is dropped with its note');
    assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
      '[Tune-out: the note you left with your cancel of disc:guild:a may be lost. That tune-out ended without your cancel while it waited, so your cancel '
      + `was dropped. Whether the note was delivered to scout isn't known here, as what the store holds of it can't be read here: ${UNKNOWN_STORE}.]`,
    ], 'its author is told it may be lost, with the error');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

// ---------------------------------------------------------------------------
// AF #844 (nissa's house, the follow-up): a kept write stored when the
// writes are stored (heldWriteStored) is no longer kept in memory: a stop
// while its cancel still waits doesn't tell the note lost.
// ---------------------------------------------------------------------------

/** The queued cancel waits on after the kept writes are stored: writes are held again before it runs, or its run can't make its release durable. */
function stillWaits(h: ReturnType<typeof epochSetup>, how: 'held again' | 'sync fails', inForce: () => string | null, epochId: string): void {
  if (how === 'held again') {
    h.state.held = true;
  } else {
    h.state.durable = false;
  }
  h.coordinator.runDeferredCancels();
  assert.equal(inForce(), epochId, `premise (${how}): the hold stays in force`);
  assert.equal(queuedOf(h), 1, `premise (${how}): the cancel still waits`);
}

test("nissa's house on #844: a queued cancel's own note kept in memory and stored when the writes are stored counts as delivered: a stop while the cancel still waits tells no note lost", () => {
  for (const scope of [false, true]) for (const how of ['held again', 'sync fails'] as const) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const { epochId } = ownNoteKeptInMemory(h, scope);
      h.listenWrites(() => {});
      h.storeHeld();
      assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], 'premise: the kept note is stored');
      stillWaits(h, how, scope ? h.scopeInForce : h.inForce, epochId);
      h.coordinator.stop();
      const where = `${scope ? 'all-except' : 'channel'}, ${how}`;
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop drops the cancel, losing no note`);
      assert.deepEqual(h.lossNotices(), [], `${where}: nothing is told`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: nor kept in the store`);
      assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], `${where}: the note stored once`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("nissa's house on #844: a queued note another cancel wrote ahead of its release, kept in memory and stored when the writes are stored, counts as delivered at a stop", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      h.state.keepWhenHeld = true;
      h.listenWrites((metadata) => { if (metadata?.kind === 'subconscious-note') h.state.held = true; });
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      assert.deepEqual(ending, { ok: true, deferred: true }, 'premise: the note was kept in memory, so that cancel waits');
      h.listenWrites(() => {});
      h.storeHeld();
      stillWaits(h, 'held again', scope ? h.scopeInForce : h.inForce, epochId);
      h.coordinator.stop();
      const where = scope ? 'all-except' : 'channel';
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop loses no note`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: and keeps none in the store`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("nissa's house on #844: a release that told a queued note's loss, kept in memory and stored when the writes are stored, isn't told again by a stop", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      // Another cancel ends the hold first: the note can't be written, and its release, telling so, meets a hold as it is written.
      h.state.noteFails = true;
      h.state.keepWhenHeld = true;
      h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-cancel') h.state.held = true; });
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      assert.deepEqual(ending, { ok: true, deferred: true }, 'premise: that release was kept in memory, so the cancel waits');
      h.listenWrites(() => {});
      h.storeHeld();
      assert.equal(h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel' && m.metadata.lostNote === true).length, 1, 'premise: the release telling the loss is stored');
      stillWaits(h, 'held again', scope ? h.scopeInForce : h.inForce, epochId);
      h.coordinator.stop();
      const where = scope ? 'all-except' : 'channel';
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop tells the loss no second time`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: and keeps none in the store`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("nissa's house on #844, control: a stored write of another epoch, of another kind, or a release that told no loss leaves the kept note kept: a stop names it so in its stamp", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const { epochId } = ownNoteKeptInMemory(h, false);
    h.coordinator.heldWriteStored({ kind: 'subconscious-note', epochId: 'e-other' });
    h.coordinator.heldWriteStored({ kind: 'clock', epochId });
    h.coordinator.heldWriteStored({ kind: 'tune-out-cancel', epochId });
    h.coordinator.heldWriteStored(undefined);
    h.coordinator.stop();
    // Still kept in memory at the stop: the stamp names it so, for the next boot (the stop's budget, #844).
    const stamp = h.states.get(STAMP_UNIT) as { epochs: string[]; notesKept?: string[] };
    assert.deepEqual(stamp.notesKept, [epochId], 'the stop finds the note still kept in memory');
    assert.ok(!stamp.epochs.includes(epochId), 'and leaves its hold out of the stamp');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

// ---------------------------------------------------------------------------
// AF #844 (Weft, on the held-note route): a pin on queuedNoteFirst's guard,
// a loss notice whose own write begins a hold, and the framework's stop
// quieting the timers before it waits for an operator's operation.
// ---------------------------------------------------------------------------

test("Weft's pin on #844: a kept note lost when the writes are stored, its cancel's run failing before the end, isn't written again by another cancel that ends the hold: it is told lost", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const { epochId, noteWrites } = ownNoteKeptInMemory(h, scope);
      noteLostAtRelease(h, epochId, scope, new Error('EIO: the store refused the note (test)'));
      // The cancel's run, once the writes are stored, can't make its release durable: it waits on.
      h.state.held = false;
      h.state.durable = false;
      h.coordinator.runDeferredCancels();
      const where = scope ? 'all-except' : 'channel';
      assert.equal(scope ? h.scopeInForce() : h.inForce(), epochId, `premise (${where}): the hold stays in force`);
      assert.equal(queuedOf(h), 1, `premise (${where}): the cancel waits on`);
      assert.deepEqual(h.lossNotices(), [], `premise (${where}): the loss isn't told yet`);
      h.state.durable = true;
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      assert.equal(ending.ok, true, `${where}: another cancel ends the hold`);
      assert.equal(scope ? h.scopeInForce() : h.inForce(), null, `${where}: the hold ended`);
      assert.equal(noteWrites(), 1, `${where}: the lost note is not written again ahead of that release`);
      const hold = scope ? 'the all-except hold (all channels except disc:guild:x)' : 'disc:guild:a';
      assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
        `[Tune-out: the note you left with your cancel of ${hold} was not delivered to scout. Another cancel ended that ${scope ? 'hold' : 'tune-out'} `
        + 'while yours waited, and delivering the note then failed: EIO: the store refused the note (test).]',
      ], `${where}: its author is told it was lost, with the error`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("Weft's Q5 on #844: a loss notice whose own write begins a hold is stored by the hold's release, and not written again", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.held = false;
    h.state.noteFails = true;
    h.state.keepWhenHeld = true;
    h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-note-undelivered') h.state.held = true; });
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'premise: the run ended the hold, its note lost');
    assert.deepEqual(h.lossNotices(), [], 'premise: the notice, its write beginning a hold, is kept in memory');
    assert.equal(h.heldWrites.filter((w) => w.metadata?.kind === 'tune-out-note-undelivered').length, 1, 'premise: as the framework keeps a write');
    h.listenWrites(() => {});
    h.storeHeld();
    h.coordinator.runDeferredCancels();
    const ids = h.lossNotices().map((m) => m.metadata?.lossNoticeId);
    assert.equal(ids.length, 1, `the notice is written once, the kept write stored: ${JSON.stringify(ids)}`);
    assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], 'and the store keeps it no longer');
    h.coordinator.runDeferredCancels();
    assert.equal(h.lossNotices().length, 1, 'nor is it written at a later try');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("Weft's hold 2 on #844: the timers quieted at the stop's start, a waiting cancel still runs when the writes are stored, before the stop proper", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const r = h.coordinator.enterAllExcept({ serverId: 'disc', channelId: 'disc:guild:x' }, { durationSeconds: 60 }, 'agent-tool');
    assert.ok(r.ok, 'premise: entered');
    h.coordinator.stopTimers();
    mock.timers.tick(120_000);
    assert.ok(h.scopeInForce(), 'its end time, passed after the timers were quieted, ends nothing');
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'a waiting cancel runs once the writes are stored');
    assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], 'with its note');
    h.coordinator.stop();
    assert.deepEqual(h.lossNotices(), [], 'and the stop tells nothing of it');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// AF #844 (Weft's hold-2 sibling A): a write of the cancel's run that lands,
// writes held only after it returns (a listener's hold), isn't kept in
// memory: judged by what the write answered, not by whether writes are
// held after it, so a stop while the cancel waits tells nothing false.
// ---------------------------------------------------------------------------

/** Writes held from just after the coordinator's next write of `kind` returns, as a listener's hold begun then. */
function holdAfterWrite(h: ReturnType<typeof epochSetup>, kind: string, lostNote = false): void {
  const hooks = (h.coordinator as unknown as { hooks: { addMessage: (...args: unknown[]) => string } }).hooks;
  const add = hooks.addMessage;
  let done = false;
  hooks.addMessage = (...args: unknown[]) => {
    const id = add(...args);
    const metadata = args[2] as Record<string, unknown> | undefined;
    if (!done && metadata?.kind === kind && (!lostNote || metadata.lostNote === true)) {
      done = true;
      h.state.held = true;
    }
    return id;
  };
}

test("Weft's sibling A on #844: a queued cancel's own note that lands, writes held only after it, isn't kept in memory: the cancel waits, and a stop tells no note lost", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      h.state.held = false;
      holdAfterWrite(h, 'subconscious-note');
      h.coordinator.runDeferredCancels();
      const where = scope ? 'all-except' : 'channel';
      assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], `premise (${where}): the note landed`);
      assert.equal(scope ? h.scopeInForce() : h.inForce(), epochId, `${where}: writes held since, the cancel waits, the hold in force`);
      assert.equal(queuedOf(h), 1, `${where}: the cancel waits`);
      h.coordinator.stop();
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop loses no note`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: and keeps none in the store`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("Weft's sibling A on #844: a queued note another cancel writes ahead of its release, which lands, writes held only after it, isn't kept in memory: a stop tells no note lost", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      holdAfterWrite(h, 'subconscious-note');
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      const where = scope ? 'all-except' : 'channel';
      assert.deepEqual(ending, { ok: true, deferred: true }, `premise (${where}): writes held since the note, the cancel waits`);
      assert.deepEqual(h.notes().map((n) => n.text), ['Someone asked for you.'], `premise (${where}): the note landed`);
      assert.equal(scope ? h.scopeInForce() : h.inForce(), epochId, `premise (${where}): the hold is in force`);
      h.coordinator.stop();
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop loses no note`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: and keeps none in the store`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("Weft's sibling A on #844: a release telling a queued note's loss that lands, writes held only after it, isn't kept in memory: a stop doesn't tell the loss again", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      h.state.noteFails = true;
      holdAfterWrite(h, 'tune-out-cancel', true);
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      const where = scope ? 'all-except' : 'channel';
      assert.deepEqual(ending, { ok: true, deferred: true }, `premise (${where}): writes held since the release, the cancel waits`);
      assert.equal(h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel' && m.metadata.lostNote === true).length, 1, `premise (${where}): the release telling the loss landed`);
      assert.equal(scope ? h.scopeInForce() : h.inForce(), epochId, `premise (${where}): the hold is in force`);
      h.coordinator.stop();
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${where}: the stop tells the loss no second time`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${where}: and keeps none in the store`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// AF #844, the stop's budget (nissa's house, 2026-11-07): a stop that finds
// a waiting cancel whose note, or the release telling its loss, is still
// kept in memory (the stop's wait for an operator's operation ran out, or a
// manager refusing its work keeps it) doesn't tell it lost: a release after
// the stop, in the same process, may store it. The stamp leaves the hold
// out, naming its note as kept (`notesKept`), and the next boot tells the
// subconscious what that run's rows show then.
// ---------------------------------------------------------------------------

const STAMP_UNIT = 'tune-out/scout/stop-stamp';

test("the stop's budget on #844: a stop while the queued cancel's note is still kept in memory tells no loss; the stamp leaves its hold out, the note kept; the next boot says what the rows show", () => {
  for (const stored of [true, false]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const { epochId } = ownNoteKeptInMemory(h, false);
      h.coordinator.stop();
      const what = stored ? 'stored after the stop' : 'never stored';
      assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], `${what}: the stop drops the cancel, telling no note lost`);
      assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], `${what}: and keeps no notice`);
      const stamp = h.states.get(STAMP_UNIT) as { epochs: string[]; notesKept?: string[] };
      assert.ok(!stamp.epochs.includes(epochId), `${what}: the stamp leaves the hold out`);
      assert.deepEqual(stamp.notesKept, [epochId], `${what}: naming its note as kept in memory`);
      // The hold's release after the stop, in the same process, stores the note (or nothing does).
      if (stored) h.storeHeld();
      h.state.held = false;
      const next = h.reboot();
      try {
        next.resumeActiveEpochs();
        assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [
          `[Tune-out: the host stopped without recording the state of the tune-out of disc:guild:a (epoch ${epochId}). Your cancel of it ran: `
          + `its release reached scout${stored ? ', with the note you left with it' : ''}. Its end was not recorded, so that tune-out is still in force.`
          + (stored ? ']' : " The note you left with your cancel of it was kept in memory when the host stopped, to be stored when an operator's "
            + "change to the store ended, and the store didn't hold it when this was written: it may be lost.]"),
        ], `${what}: the next boot says ${stored ? 'it went out with the release' : 'that it may be lost'}`);
      } finally {
        next.stop();
      }
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("the stop's budget on #844: a stop while the release telling a queued note's loss is still kept in memory doesn't tell the loss again; once that release is stored, the next boot needs nothing more", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const epochId = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
    failFirstRelease(h);
    h.state.noteFails = true;
    h.state.keepWhenHeld = true;
    h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-cancel') h.state.held = true; });
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true, deferred: true },
      'premise: the release telling the loss was kept in memory, so the cancel waits');
    h.listenWrites(() => {});
    h.coordinator.stop();
    assert.deepEqual(h.dropped().map((t) => [t.reason, t.noteLost]), [['stopped', false]], 'the stop tells the loss no second time');
    assert.deepEqual(h.lossRecord()?.pendingLossNotices ?? [], [], 'and keeps no notice');
    const stamp = h.states.get(STAMP_UNIT) as { epochs: string[]; notesKept?: string[] };
    assert.ok(!stamp.epochs.includes(epochId), 'the stamp leaves the hold out');
    h.storeHeld();
    h.state.noteFails = false;
    const next = h.reboot();
    try {
      next.resumeActiveEpochs();
      assert.deepEqual(h.lossNotices(), [], 'the stored release told the loss: the next boot writes nothing more');
    } finally {
      next.stop();
    }
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

// ---------------------------------------------------------------------------
// AF #844 (Oscar, nissa's house): a hold whose release was stored, its end
// not recorded (a throw between the two, or a stop whose wait ran out),
// stays in force. A check counts only what its next release delivers, and
// the next boot tells the resident, once, that the tune-out still stands.
// ---------------------------------------------------------------------------

/** The registry refuses to record the next end, as a store fault between a release and its end would. */
function endRefused(h: ReturnType<typeof epochSetup>, scope = false): () => void {
  const registry = (h.coordinator as unknown as { channelRegistry: { cancelTuneOut: (...a: unknown[]) => unknown; writeCoordinatorState: (id: string, v: unknown) => void } }).channelRegistry;
  const cancel = registry.cancelTuneOut;
  const write = registry.writeCoordinatorState;
  if (scope) {
    registry.writeCoordinatorState = (id: string, value: unknown) => {
      if (value === null && id.endsWith('/all-except')) throw new Error('the store refused the end (test)');
      write(id, value);
    };
  } else {
    registry.cancelTuneOut = () => { throw new Error('the store refused the end (test)'); };
  }
  return () => { registry.cancelTuneOut = cancel; registry.writeCoordinatorState = write; };
}

const unended = (h: ReturnType<typeof epochSetup>) => h.added.filter((m) => m.metadata?.kind === 'tune-out-end-unrecorded');

test("Oscar on #844: a hold whose release was stored, its end not recorded, is checked as holding only what came since: what the release delivered is counted and peeked no more", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const epochId = h.enter();
    const restore = endRefused(h);
    assert.throws(() => h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), /refused the end/, 'premise: the release is stored, the end refused');
    restore();
    assert.equal(h.inForce(), epochId, 'premise: the hold is still in force');
    h.rows.push({ id: `r${h.rows.length + 1}`, participant: 'user', content: [text('held since')], sequence: h.rows.length + 1,
      metadata: { author: { name: 'Ann' }, tuneOut: { epochId }, channelId: 'disc:guild:a', serverId: 'disc' } });
    const check = h.coordinator.check({ peek: { serverId: 'disc', channelId: 'disc:guild:a' } });
    assert.equal(check.channels.find((c) => c.channelId === 'disc:guild:a')?.held, 1, 'only what came since the release is held');
    assert.deepEqual(check.peek, ['Ann: held since'], 'and peeked');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("Oscar on #844: the boot tells the resident, once, of a hold in force whose release reached it with its end not recorded; again after a later such release; not for a hold that ended", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    const boots: TuneOutCoordinator[] = [];
    const boot = (): void => { const next = h.reboot(); boots.push(next); next.resumeActiveEpochs(); };
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      const fail = (): void => {
        const restore = endRefused(h, scope);
        assert.throws(() => (scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request')),
          /refused the end/, 'premise: the release is stored, the end refused');
        restore();
      };
      fail();
      const where = scope ? 'all-except' : 'channel';
      boot();
      assert.equal(unended(h).length, 1, `${where}: the boot tells the resident`);
      const told = unended(h)[0]!;
      assert.equal(told.forAgent, undefined, `${where}: in the residents' slot`);
      assert.deepEqual([told.metadata?.epochId, told.metadata?.scope], [epochId, scope ? 'all-except' : undefined]);
      assert.match(textOf(told.content), scope
        ? /^\[Tune-out: the all-except hold \(all channels except disc:guild:x\) is still in force\. Its release above reached you, but its end wasn't recorded before the host stopped, so the hold is still in force: what arrives in those channels is held, and comes with its next release\. It ends when it is cancelled \(tune_out mode "cancel" with scope "all-except"\), or at its end time, \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\.\]$/
        : /^\[Tune-out: disc:guild:a is still tuned out\. Its release above reached you, but its end wasn't recorded before the host stopped, so the tune-out is still in force: what arrives there is held, and comes with its next release\. It ends when it is cancelled \(tune_out mode "cancel"\)(, at its end time, [^,\]]+)?, or by itself at the first wake past its wake budget \(maxWakes \d+\)\.\]$/,
      `${where}: saying the release reached it, the end not recorded, the tune-out still in force`);
      boot();
      assert.equal(unended(h).length, 1, `${where}: a later boot tells it no second time`);
      // Held since, so the next cancel writes a release of its own, and fails at its end too.
      h.rows.push({ id: `r${h.rows.length + 1}`, participant: 'user', content: [text('held since')], sequence: h.rows.length + 1,
        metadata: { author: { name: 'Ann' }, tuneOut: { epochId }, channelId: scope ? 'disc:guild:b' : 'disc:guild:a', serverId: 'disc' } });
      fail();
      boot();
      assert.equal(unended(h).length, 2, `${where}: a later release whose end failed too is told again`);
      // The hold ends otherwise (its record gone): a later boot tells nothing of it.
      if (scope) {
        for (const id of [...h.states.keys()]) if (id.endsWith('/all-except')) h.states.delete(id);
      } else {
        h.endOtherwise();
      }
      boot();
      assert.equal(unended(h).length, 2, `${where}: a hold that has ended is told nothing`);
    } finally {
      for (const c of boots) c.stop();
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// AF #844 (Oscar, at a1195f24): a cancel that ends a hold the boot told the
// resident still stands writes one short release row, no backlog again;
// and Weft's two pins on the boot's telling, seconded by Oscar.
// ---------------------------------------------------------------------------

/** A hold whose release was stored, its end refused, then a boot that tells the resident it still stands. */
function toldStillStands(h: ReturnType<typeof epochSetup>, scope: boolean): { epochId: string; next: TuneOutCoordinator } {
  const epochId = scope ? h.enterScope() : h.enter();
  const restore = endRefused(h, scope);
  assert.throws(() => (scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request')),
    /refused the end/, 'premise: the release is stored, the end refused');
  restore();
  h.coordinator.stop();
  const next = h.reboot();
  next.resumeActiveEpochs();
  assert.equal(unended(h).length, 1, 'premise: the boot told the resident the hold still stands');
  return { epochId, next };
}

test("Oscar on #844: a cancel that ends a hold the boot told the resident still stands, nothing held since, writes one short release row, no backlog again", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    let next: TuneOutCoordinator | undefined;
    try {
      ({ next } = toldStillStands(h, scope));
      const before = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').length;
      const answer = scope ? next.cancelAllExcept('subconscious', 'by Subconscious') : next.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious');
      assert.equal(answer.ok, true);
      const where = scope ? 'all-except' : 'channel';
      assert.equal(scope ? next.getAllExcept() : h.inForce(), null, `${where}: the hold ended`);
      const rows = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').slice(before);
      assert.equal(rows.length, 1, `${where}: one release row`);
      assert.equal(rows[0]!.metadata?.released, undefined, `${where}: covering nothing again`);
      assert.equal(textOf(rows[0]!.content), scope
        ? '[Tune-out: all channels except disc:guild:x released — by Subconscious, 0 wakes]\n\nIts earlier release reached you before its end was recorded, '
          + 'and nothing has been held since; this release records the end, so the hold has ended.'
        : '[Tune-out: disc:guild:a cancelled — by Subconscious, 0 wakes]\n\nIts earlier release reached you before its end was recorded, '
          + 'and nothing has been held since; this release records the end, so the tune-out has ended.',
      `${where}: saying the earlier release reached it, and the end is recorded now`);
    } finally {
      next?.stop();
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("Oscar on #844: where the cancel can't read the resident's rows to tell whether the boot's \"still stands\" row is its last word, it writes the short release all the same, and says so once", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    let next: TuneOutCoordinator | undefined;
    try {
      ({ next } = toldStillStands(h, scope));
      // The cancel's own read of the backlog lands; the read that tells whether the boot's row is the last word throws.
      const hooks = (next as unknown as { hooks: { getStoredMessages: () => unknown } }).hooks;
      const read = hooks.getStoredMessages;
      let calls = 0;
      hooks.getStoredMessages = () => {
        if (++calls === 2) throw new Error("the resident's rows can't be read (test)");
        return read();
      };
      const before = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').length;
      errors.mock.resetCalls();
      const answer = scope ? next.cancelAllExcept('subconscious', 'by Subconscious') : next.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious');
      hooks.getStoredMessages = read;
      const where = scope ? 'all-except' : 'channel';
      assert.equal(answer.ok, true, `${where}: the cancel ends the hold`);
      const rows = h.added.filter((m) => m.metadata?.kind === 'tune-out-cancel').slice(before);
      assert.equal(rows.length, 1, `${where}: the short release is written, one redundant line being the cheaper error against a false "still stands"`);
      assert.match(textOf(rows[0]!.content), /this release records the end/, `${where}: as the short release`);
      const said = errors.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("rows can't be read to tell whether"));
      assert.equal(said.length, 1, `${where}: said once: ${JSON.stringify(errors.mock.calls.map((c) => String(c.arguments[0])))}`);
    } finally {
      next?.stop();
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("Oscar on #844, control: a cancel whose earlier release the resident wasn't told still stands (a run's retry) writes no second row; one with no earlier release writes its release as before", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  try {
    const epochId = h.enter();
    const restore = endRefused(h);
    assert.throws(() => h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), /refused the end/);
    restore();
    assert.equal(h.releasesOf(epochId), 1, 'premise: the first release');
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true }, 'a later cancel ends the hold');
    assert.equal(h.releasesOf(epochId), 1, 'and writes no second row: the resident was told nothing in between');
    const e2 = h.enter();
    assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), { ok: true });
    assert.equal(h.releasesOf(e2), 1, 'a cancel with no earlier release writes its release');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("Weft's pin on #844 (seconded by Oscar): the boot doesn't tell the resident a hold still stands where its channel holds another epoch now", () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  const boots: TuneOutCoordinator[] = [];
  try {
    const r = h.coordinator.enter('disc', 'disc:guild:a', { durationSeconds: 60 }, 'agent-tool');
    assert.ok(r.ok);
    const e1 = r.params.epochId;
    const restore = endRefused(h);
    assert.throws(() => h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request'), /refused the end/, 'premise: e1 released, its end refused');
    restore();
    h.coordinator.stop();
    mock.timers.tick(120_000);
    // The boot's own cancel ends e1, its end time passed; a listener of that end tunes the channel out again.
    let e2: string | undefined;
    const next = h.reboot();
    boots.push(next);
    h.listen((event) => {
      if (event.type === 'tune-out:cancelled' && event.epochId === e1 && !e2) {
        const again = next.enter('disc', 'disc:guild:a', {}, 'agent-tool');
        if (again.ok) e2 = again.params.epochId;
      }
    });
    next.resumeActiveEpochs();
    h.listen(() => {});
    assert.ok(e2 && h.inForce() === e2, 'premise: the channel holds a later epoch now');
    assert.deepEqual(unended(h), [], 'the boot tells nothing of e1, which ended');
  } finally {
    for (const c of boots) c.stop();
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("Weft's pin on #844 (seconded by Oscar): the boot reads only the rows stored before it began: its own release whose end fails isn't told as the last run's", () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ stored: true });
  const boots: TuneOutCoordinator[] = [];
  try {
    const r = h.coordinator.enter('disc', 'disc:guild:a', { durationSeconds: 60 }, 'agent-tool');
    assert.ok(r.ok);
    h.coordinator.stop();
    mock.timers.tick(120_000);
    // At the boot its end time has passed: its cancel writes its release, and the end is refused.
    const restore = endRefused(h);
    const next = h.reboot();
    boots.push(next);
    next.resumeActiveEpochs();
    restore();
    assert.equal(h.releasesOf(r.params.epochId), 1, "premise: the boot's own release is written");
    assert.equal(h.inForce(), r.params.epochId, 'premise: the end refused, the hold is still in force');
    assert.deepEqual(unended(h), [], "the boot doesn't tell its own release as one that reached the resident before the stop");
  } finally {
    for (const c of boots) c.stop();
    h.coordinator.stop();
    errors.mock.restore();
    mock.timers.reset();
  }
});

test("review 3 #45: a window-starts record whose start or start in force is ill-formed logs each one it drops, naming the epoch", () => {
  const h = anchored({ active: [{ epochId: 'X', sequence: 30 }], state: { starts: { X: 3, Y: 'seven', Z: -1 } as never, inForce: 2.5 as never }, length: 12 });
  const errors = mock.method(console, 'error', () => {});
  try {
    h.internals.anchorSubconscious('enter');
    const lines = errors.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(lines.some((l) => l.includes('Y') && l.includes('"seven"')), `the start of epoch Y is logged as dropped: ${lines.join('\n')}`);
    assert.ok(lines.some((l) => l.includes('Z') && l.includes('-1')), 'and of Z');
    assert.ok(lines.some((l) => l.includes('in force') && l.includes('2.5')), 'and the start in force');
  } finally { errors.mock.restore(); }
  assert.deepEqual(h.calls, ['setAnchorOrdinal(3)'], "X's well-formed start is read and set, as before");
});

// ---------------------------------------------------------------------------
// AF #844 bot review 4 (at 0f7e2711).
// ---------------------------------------------------------------------------

test("review 4 #29: a loss notice whose write fails keeps the author's later notices behind it, so they are written in the order the losses came", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup();
  try {
    // Two notes lost while writes are held, their notices kept: A's, then B's.
    const a = h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For A.', 'Subconscious');
    h.endOtherwise();
    const b = h.enter();
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'For B.', 'Subconscious');
    h.endOtherwise();
    h.enter();
    h.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed');
    assert.equal(h.lossNotices().length, 0, 'premise: both notices wait for the writes');
    // The first notice's write fails once; the store takes the rest.
    let failed = 0;
    h.listenWrites((metadata) => {
      if (metadata?.kind === 'tune-out-note-undelivered' && failed === 0) {
        failed++;
        throw new Error('the store refused the notice once (test)');
      }
    });
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(failed, 1, "premise: A's notice's write failed");
    assert.deepEqual(h.lossNotices(), [], "B's notice isn't written ahead of A's");
    h.coordinator.runDeferredCancels();
    assert.deepEqual(h.lossNotices().map((m) => m.metadata?.epochId), [a, b], 'the retry writes both, A first');
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 4 #106: a loss notice for a reader fork whose context manager refuses its work is kept for it, not traced as reaching no one", () => {
  for (const when of ['before the write', 'from the write on'] as const) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ forks: true });
    try {
      const a = h.enter();
      h.state.held = true;
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'For A.', 'reader-1');
      failFirstRelease(h);
      h.endOtherwise();
      h.enter();
      h.state.held = true;
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-2', 'For B.', 'reader-2');
      assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteAuthor]), [[a, 'hold-ended', 'reader-1']],
        "premise: B's cancel, waiting, dropped A's, whose note was reader-1's");
      // reader-1, still registered, has a context manager that refuses its work: before the notice's write, or from it on.
      if (when === 'before the write') h.state.refusing.push('reader-1');
      else h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-note-undelivered') h.state.refusing.push('reader-1'); });
      h.state.held = false;
      h.coordinator.runDeferredCancels();
      assert.deepEqual(h.untold().filter((t) => t.reason === 'author-gone'), [], `${when}: not traced as an author gone`);
      const kept = (h.coordinator as unknown as { lossNotices: Map<string, unknown[]> }).lossNotices.get('reader-1') ?? [];
      assert.equal(kept.length, 1, `${when}: the notice stays kept, to be written again`);
      assert.equal((h.keptFor.get('reader-1') ?? []).length, when === 'before the write' ? 0 : 1,
        `${when}: ${when === 'before the write' ? 'nothing is written into its recovery wait' : 'the one write kept for its recovery'}`);
      h.coordinator.runDeferredCancels();
      assert.equal((h.keptFor.get('reader-1') ?? []).length, when === 'before the write' ? 0 : 1, 'a retry while it refuses writes no copy');
      // Its manager recovers: what was kept for it is stored, and the next retry writes the notice only where it wasn't.
      h.listenWrites(() => {});
      h.recover('reader-1');
      h.coordinator.runDeferredCancels();
      assert.deepEqual(h.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId]), [['reader-1', a]], `${when}: written once it recovers, once`);
      h.coordinator.runDeferredCancels();
      assert.equal(h.lossNotices().length, 1, `${when}: and not at a later try`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// AF #844 bot review 5 (at 1f96d1f7).
// ---------------------------------------------------------------------------

test("review 5 #10: the trace of a dropped cancel whose note may be stored after all says so, with the error; a definite loss's doesn't", () => {
  const cases = [
    { how: 'a stop', unknown: true }, { how: 'a stop', unknown: false },
    { how: 'its hold ended without it', unknown: true },
    { how: 'its own run', unknown: true }, { how: 'its own run', unknown: false },
  ] as const;
  for (const { how, unknown } of cases) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ stored: true });
    try {
      const { epochId } = ownNoteKeptInMemory(h, false);
      const error = unknown ? UNKNOWN_STORE : 'EIO: the store refused the note (test)';
      noteLostAtRelease(h, epochId, false, new Error(error), unknown);
      if (how === 'a stop') {
        h.coordinator.stop();
      } else {
        if (how === 'its hold ended without it') h.endOtherwise();
        // The release replayed the other writes; the note's replay is the one that threw.
        h.heldWrites.splice(0);
        h.state.held = false;
        h.coordinator.runDeferredCancels();
      }
      const reason = how === 'a stop' ? 'stopped' : how === 'its own run' ? 'note-undelivered' : 'hold-ended';
      const [trace, ...more] = h.dropped();
      assert.deepEqual(more, [], `${how}: one drop traced`);
      assert.equal(trace?.reason, reason, `premise (${how}): dropped as ${reason}`);
      assert.equal(trace?.noteLost, true, `${how}: with its note`);
      if (unknown) {
        assert.equal(trace?.noteMayBeStored, true, `${how}: the trace says the note may be stored after all`);
        assert.equal(trace?.error, error, `${how}: with what the store couldn't tell`);
      } else {
        assert.equal(trace?.noteMayBeStored, undefined, `${how}, control: a definite loss isn't marked as one that may be stored`);
        assert.equal(trace?.error, reason === 'note-undelivered' ? error : undefined, `${how}, control: the error where it is the loss's`);
      }
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 5 #18: a release that told a queued note's loss, kept in memory and lost when the writes are stored, leaves the loss untold: its author is told by a notice once the hold ends", () => {
  for (const scope of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      h.state.held = true;
      if (scope) h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      else h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', 'Someone asked for you.', 'Subconscious');
      failFirstRelease(h);
      // Another cancel ends the hold first: the note can't be written, and its release, telling so, meets a hold as it is written.
      h.state.noteFails = true;
      h.state.keepWhenHeld = true;
      h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-cancel') h.state.held = true; });
      const ending = scope ? h.coordinator.cancelAllExcept('agent-tool', 'agent request') : h.coordinator.cancel('disc', 'disc:guild:a', 'agent-tool', 'agent request');
      assert.deepEqual(ending, { ok: true, deferred: true }, 'premise: that release was kept in memory, so the cancel waits');
      h.listenWrites(() => {});
      // The release replays what the hold kept, and the replay of that release throws: the framework says so.
      const kept = h.heldWrites.splice(0);
      const release = kept.find((w) => w.metadata?.kind === 'tune-out-cancel' && w.metadata?.lostNote === true);
      assert.ok(release, 'premise: the release kept in memory tells the loss');
      h.coordinator.heldWriteLost(release.metadata, new Error('EIO: the store refused the release (test)'));
      h.state.held = false;
      h.state.noteFails = false;
      h.coordinator.runDeferredCancels();
      assert.equal(scope ? h.scopeInForce() : h.inForce(), null, `${scope ? 'all-except' : 'channel'}: the hold ends`);
      assert.deepEqual(h.notes(), [], 'the note is not written again');
      assert.deepEqual(h.lossNotices().map((m) => textOf(m.content)), [lostAtRelease(scope, 'the store refused the row (test).')],
        'its author is told, by a notice, that the note was not delivered, and why, once');
      assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteLost]), [[epochId, 'note-undelivered', true]], 'and the loss is traced once');
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 5 #22: a queued cancel whose run delivered its note and then failed takes a later cancel's note, joining it during the run or after: nothing is dropped, and both notes go out", () => {
  for (const scope of [false, true]) for (const joins of ['during the run', 'after it'] as const) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    const where = `${scope ? 'all-except' : 'channel'}, ${joins}`;
    try {
      const epochId = scope ? h.enterScope() : h.enter();
      const inForce = () => (scope ? h.scopeInForce() : h.inForce());
      const cancel = (note: string) => (scope
        ? h.coordinator.cancelAllExcept('subconscious', 'by Subconscious', note, 'Subconscious')
        : h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by Subconscious', note, 'Subconscious'));
      h.state.held = true;
      cancel('First.');
      h.state.held = false;
      // The run delivers its note, and the sync after it fails: the run throws before the end, and the cancel waits on.
      h.state.noteSyncFails = true;
      let asked: unknown;
      if (joins === 'during the run') {
        h.listenWrites((metadata) => {
          if (metadata?.kind !== 'subconscious-note' || asked !== undefined) return;
          h.state.held = true;
          asked = cancel('Second.');
          h.state.held = false;
        });
      }
      h.coordinator.runDeferredCancels();
      h.listenWrites(() => {});
      assert.equal(inForce(), epochId, `premise (${where}): its note's sync failed, so the hold stays in force`);
      assert.deepEqual(h.notes().map((n) => n.text), ['First.'], `premise (${where}): the first note was delivered`);
      if (joins === 'after it') {
        h.state.held = true;
        asked = cancel('Second.');
        h.state.held = false;
      }
      assert.deepEqual(asked, { ok: true, deferred: true }, `${where}: the later cancel waits with its note, not told it is dropped`);
      assert.equal(queuedOf(h), 1, `premise (${where}): one cancel waits`);
      h.state.noteSyncFails = false;
      h.coordinator.runDeferredCancels();
      assert.equal(inForce(), null, `${where}: the hold ends`);
      assert.deepEqual(h.notes().map((n) => n.text), ['First.', 'Second.'], `${where}: the later note goes out too, once`);
      assert.deepEqual(h.dropped(), [], `${where}: nothing is dropped`);
      assert.deepEqual(h.lossNotices(), [], `${where}: and no author is told of a loss`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 5 #38 (regression of 21eb8f86): the notice of a note dropped beside an earlier cancel's promises that note's author is told of its loss only while it runs, as an ended reader fork is told nothing", () => {
  const errors = mock.method(console, 'error', () => {});
  const h = epochSetup({ forks: true });
  try {
    h.enter();
    h.state.held = true;
    h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'First.', 'reader-1');
    h.state.held = false;
    let asked = false;
    h.listenWrites((metadata) => {
      if (metadata?.kind !== 'tune-out-cancel' || asked) return;
      asked = true;
      // The release's write begins a hold, and another fork's cancel of the same hold, with a note, waits.
      h.state.held = true;
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-2', 'Second.', 'reader-2');
    });
    h.coordinator.runDeferredCancels();
    h.listenWrites(() => {});
    assert.ok(asked, 'premise: the second cancel was asked for during the run');
    // reader-1's run ends before its note goes out, and the note can't be delivered then.
    h.state.gone.push('reader-1');
    h.state.noteFails = true;
    h.state.held = false;
    h.coordinator.runDeferredCancels();
    assert.equal(h.inForce(), null, 'premise: the hold ends');
    assert.deepEqual(h.untold().map((t) => [t.noteAuthor, t.reason]), [['reader-1', 'author-gone']],
      "premise: the earlier note's author, ended, is told nothing of its loss");
    const told = h.lossNotices().filter((m) => m.forAgent === 'reader-2').map((m) => textOf(m.content));
    assert.equal(told.length, 1, 'premise: the later note\'s author is told its note was dropped');
    assert.ok(!/its author is told/.test(told[0]!) || /its author is told, if it still runs/.test(told[0]!),
      `the notice promises the earlier note's author is told only while it runs: ${told[0]}`);
  } finally {
    h.coordinator.stop();
    errors.mock.restore();
  }
});

test("review 5 #24: a loss for an author told from a listener of that author's notice write is written after it, whether that write fails or lands", () => {
  for (const write of ['fails', 'lands'] as const) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ forks: true });
    try {
      const a = h.enter();
      const s = h.enterScope();
      h.state.held = true;
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'For A.', 'reader-1');
      h.coordinator.cancelAllExcept('subconscious', 'by reader-1', 'For the hold.', 'reader-1');
      // A's hold ends without its cancel: the drop tells reader-1 its note was lost with it.
      h.endOtherwise();
      h.state.held = false;
      if (write === 'fails') h.state.noticeFails = true;
      let nested = false;
      const loseAnother = (): void => {
        if (nested) return;
        nested = true;
        h.state.noticeFails = false;
        // From the listener, a cancel ends the all-except hold, and reader-1's note waiting with that hold's cancel can't be delivered.
        h.state.noteFails = true;
        h.coordinator.cancelAllExcept('agent-tool', 'agent request');
        h.state.noteFails = false;
      };
      if (write === 'fails') h.listen((event) => { if (event.type === 'tune-out:note-loss-untold' && event.reason === 'write-failed') loseAnother(); });
      else h.listenWrites((metadata) => { if (metadata?.kind === 'tune-out-note-undelivered') loseAnother(); });
      h.coordinator.runDeferredCancels();
      h.listen(() => {});
      h.listenWrites(() => {});
      assert.ok(nested, `premise (${write}): the second loss was told from the listener`);
      assert.equal(h.scopeInForce(), null, `premise (${write}): the all-except hold ended`);
      if (write === 'fails') h.coordinator.runDeferredCancels();
      assert.deepEqual(h.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId]), [['reader-1', a], ['reader-1', s]],
        `${write}: reader-1 is told in the order the losses came, A's first`);
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 5 #47: a restart that finds no start kept for the oldest active tune-out, nor one in force, keeps the anchor the strategy persisted rather than converting the start again, and fixes that tune-out's own start without moving the window to it", () => {
  // Y's start was fixed and set (persisted at 5), and the write keeping it failed.
  const h = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: {} }, length: 12, persisted: 5 });
  h.internals.anchorSubconscious('resume');
  assert.deepEqual(h.calls, ['setAnchorOrdinal(5)'], "the window keeps the start it had, not Y's sequence converted again");
  assert.equal(h.kept()?.inForce, 5, 'kept as the start in force');
  assert.notEqual(h.kept()?.starts.Y, undefined, "and Y's own start is fixed and kept, for the next enter, the window not moved to it");

  // The persisted anchor can't be read: the window stays where it was, nothing kept in force; Y's own start is fixed.
  const unread = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: {} }, length: 12, persisted: 5 });
  unread.control.persistedThrows = true;
  const errors = mock.method(console, 'error', () => {});
  try {
    unread.internals.anchorSubconscious('resume');
  } finally { errors.mock.restore(); }
  assert.deepEqual(unread.calls, [], 'the window start is not moved');
  assert.equal(unread.kept()?.inForce, undefined, 'nothing is kept as the start in force');
  assert.notEqual(unread.kept()?.starts.Y, undefined, "Y's own start is fixed");

  // Controls: none persisted, by sequence, as before; an enter sets the oldest active start, as it always has.
  const none = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: {} }, length: 12 });
  none.internals.anchorSubconscious('resume');
  assert.equal(none.calls[0], 'setAnchor(70)');
  const enter = anchored({ active: [{ epochId: 'Y', sequence: 70 }], state: { starts: {} }, length: 12, persisted: 5 });
  enter.internals.anchorSubconscious('enter');
  assert.equal(enter.calls[0], 'setAnchor(70)');
});

test("Weft's not-run on 341f99f0: the release turns a cancel asks for inside the stop's wait, the resident's and the subconscious's report, are asked again once by the next boot; none after a plain stop, and no second one where the boot releases a hold itself", () => {
  for (const arm of ['inside the stop', 'control: before the stop', 'the boot releases a hold itself'] as const) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup();
    const made: TuneOutCoordinator[] = [];
    try {
      h.enter();
      h.state.held = true;
      assert.deepEqual(h.coordinator.cancel('disc', 'disc:guild:a', 'duration', 'duration elapsed'), { ok: true, deferred: true });
      // The host's stop begins (its timers quieted), and its wait lets the hold release: the cancel runs then.
      if (arm !== 'control: before the stop') h.coordinator.stopTimers();
      h.storeHeld();
      h.coordinator.runDeferredCancels();
      assert.equal(h.inForce(), null, `premise (${arm}): the cancel ran, and the hold ended`);
      assert.deepEqual(h.wakes, [['scout', 'tune-out cancelled (duration elapsed)'], ['Subconscious', 'tune-out cancelled: disc:guild:a']],
        `premise (${arm}): the release asked the resident's turn and the subconscious's report turn`);
      if (arm === 'the boot releases a hold itself') {
        // A hold entered then, whose end time passes while the host is down: the next boot releases it.
        const entered = h.coordinator.enter('disc', 'disc:guild:a', { durationSeconds: 60 }, 'agent-tool');
        assert.ok(entered.ok, 'premise: entered');
        (entered.params as { expiresAtMs?: number }).expiresAtMs = Date.now() - 1;
      }
      h.coordinator.stop();
      h.wakes.length = 0;
      const next = h.reboot();
      made.push(next);
      next.resumeActiveEpochs();
      const expected = arm === 'inside the stop'
        ? [['scout', 'tune-out released (restored)'], ['Subconscious', 'tune-out (restored)']]
        : arm === 'control: before the stop' ? []
        : [['scout', 'tune-out cancelled (duration elapsed)'], ['Subconscious', 'tune-out cancelled: disc:guild:a']];
      assert.deepEqual(h.wakes, expected, `${arm}: ${arm === 'inside the stop' ? 'the next boot asks both turns again' : arm.startsWith('control') ? 'nothing is asked again' : "the boot's own release asks its turns, and the dropped ones aren't asked a second time"}`);
      next.stop();
      h.wakes.length = 0;
      const third = h.reboot();
      made.push(third);
      third.resumeActiveEpochs();
      assert.deepEqual(h.wakes, [], `${arm}: a later boot asks nothing again`);
    } finally {
      for (const c of made) c.stop();
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});

test("review 5 #53: a reader fork's kept loss notice is written while the primary's context manager refuses its work, which holds the cancels' writes but not the fork's; an ended fork's is traced as reaching no one", () => {
  for (const ended of [false, true]) {
    const errors = mock.method(console, 'error', () => {});
    const h = epochSetup({ forks: true });
    try {
      const a = h.enter();
      h.state.held = true;
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-1', 'For A.', 'reader-1');
      failFirstRelease(h);
      h.endOtherwise();
      const b = h.enter();
      h.state.held = true;
      // B's cancel, waiting, drops A's: reader-1's notice is kept while writes are held.
      h.coordinator.cancel('disc', 'disc:guild:a', 'subconscious', 'by reader-2', undefined, 'reader-2');
      assert.deepEqual(h.dropped().map((t) => [t.epochId, t.reason, t.noteAuthor]), [[a, 'hold-ended', 'reader-1']], 'premise: A\'s cancel was dropped with its note');
      assert.deepEqual(h.lossNotices(), [], 'premise: its notice is kept, not written into the hold');
      // The surgery's hold ends, and the primary's context manager refuses its work from then on.
      if (ended) h.state.gone.push('reader-1');
      h.state.held = false;
      h.state.primaryRefuses = true;
      h.coordinator.runDeferredCancels();
      assert.equal(h.inForce(), b, 'the cancel still waits while the primary refuses its work');
      assert.equal(queuedOf(h), 1);
      if (ended) {
        assert.deepEqual(h.lossNotices(), [], 'an ended fork is written nothing');
        assert.deepEqual(h.untold().map((t) => [t.noteAuthor, t.reason]), [['reader-1', 'author-gone']], 'and its loss is traced as reaching no one');
      } else {
        assert.deepEqual(h.lossNotices().map((m) => [m.forAgent, m.metadata?.epochId]), [['reader-1', a]], 'the fork is told, its own writes not held');
      }
    } finally {
      h.coordinator.stop();
      errors.mock.restore();
    }
  }
});
