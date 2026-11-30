/**
 * Reader forks and the messages a tune-out holds (#291).
 *
 * A held message is stored as it arrives, whatever the resident's turn
 * (unless a surgery's hold or a context manager refusing its work keeps it
 * in memory until that is over), so a reader fork is handed what arrived
 * while the resident was busy, when a reader is most useful: on a wake, on
 * a cadence look and on a cancel. Each held message goes to exactly one
 * reader, by the coordinator's cursor over the stored rows. A fork that
 * never read what it was handed gives it back
 * (`readerFailed`). A reader's own cancel is followed by one more fork only
 * for what arrived after the reader was handed its own, and a cadence period
 * with nothing new derives no fork. (Before #291 a message that arrived
 * during the resident's turn waited in the deferred queue, and readers were
 * handed it from there, as "queued".)
 *
 * The coordinator runs here against a fake registry and fake framework
 * hooks, so no Dendrite build of chronicle or context-manager is needed.
 * test/tune-out-reader-fork-handoff.test.ts has the framework's side.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ContentBlock } from '@animalabs/membrane';
import type { StoredMessage } from '@animalabs/context-manager';
import { TuneOutCoordinator, type ReaderInvocation, type TuneOutFrameworkHooks } from '../src/tune-out/coordinator.js';
import { defaultReaderFraming } from '../src/tune-out/tools.js';
import type { ChannelRegistry } from '../src/mcpl/channel-registry.js';
import type { McplServerRegistry } from '../src/mcpl/server-registry.js';

const SERVER = 'disc';
const NOISY = 'disc:guild:noisy';
const OTHER = 'disc:guild:other';
const EPOCH = 'e-noisy-0001';

interface Where { epochId?: string; channelId?: string; serverId?: string }

const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);
const textOf = (content: ContentBlock[]): string =>
  content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
const meta = (author: string, where: Where = {}) => ({
  author: { name: author },
  tuneOut: { epochId: where.epochId ?? EPOCH },
  channelId: where.channelId ?? NOISY,
  serverId: where.serverId ?? SERVER,
});

function world(opts: { subconscious?: boolean; branches?: boolean; forks?: boolean } = {}) {
  let branch = 'main';
  let subconscious = opts.subconscious === true;
  const origins = new Map<string, { parent: string; branchPoint: number }>();
  const stored: StoredMessage[] = [];
  /** The held messages a surgery's hold keeps in memory, not stored yet (getSurgeryHeldMessages). */
  const kept: Array<Pick<StoredMessage, 'participant' | 'content' | 'metadata'>> = [];
  /** What the persistent subconscious is given, with `subconscious: true`. */
  const looks: Array<{ text: string; kind: unknown }> = [];
  const invocations: ReaderInvocation[] = [];
  const coordinatorState = new Map<string, unknown>();
  /** Durable records whose read throws, by the last part of their id, such as `last-looks`. */
  const unreadable = new Set<string>();
  const active = new Map<string, { params: Record<string, unknown>; wakeCount: number }>();
  let nextSeq = 1;

  const registry = {
    nameShown: (ref: { channelId: string }) => ref.channelId,
    // main's #852: a channel named in a sentence is quoted as tune_out takes it back.
    quotedShown: (ref: { channelId: string }) => JSON.stringify(ref.channelId),
    listChannelsRaw: () => [NOISY, OTHER, 'disc:guild:work'].map((id) => ({ serverId: SERVER, descriptor: { id } })),
    getTuneOutState: (serverId: string, channelId: string) => active.get(`${serverId}\0${channelId}`) ?? null,
    tuneOutsOnRecord: () => [...active].map(([key, { params }]) => {
      const at = key.indexOf('\0');
      return { serverId: key.slice(0, at), channelId: key.slice(at + 1), params, source: 'agent-tool' };
    }),
    cancelTuneOut: (serverId: string, channelId: string) => {
      const key = `${serverId}\0${channelId}`;
      const ended = active.get(key) ?? null;
      active.delete(key);
      return ended;
    },
    readCoordinatorState: (id: string) => {
      if (unreadable.has(id.split('/').pop()!)) throw new Error(`the store couldn't read ${id}`);
      return coordinatorState.get(id) ?? null;
    },
    writeCoordinatorState: (id: string, value: unknown) => { coordinatorState.set(id, value); },
  } as unknown as ChannelRegistry;
  const servers = { getServer: () => undefined } as unknown as McplServerRegistry;
  const hooks = {
    addMessage: (_participant: string, content: ContentBlock[], metadata: Record<string, unknown> | undefined, agent?: string) => {
      if (agent === 'Subconscious') looks.push({ text: textOf(content), kind: metadata?.kind });
    },
    requestInference: () => {},
    subconsciousName: () => (subconscious ? 'Subconscious' : null),
    ...(opts.forks === false ? {} : { invokeReader: (invocation: ReaderInvocation) => { invocations.push(invocation); } }),
    deliverFromReader: () => {},
    primaryName: () => 'scout',
    getStoredMessages: () => stored,
    getSurgeryHeldMessages: () => kept,
    // The store's sequence: its newest row's, as chronicle's currentSequence.
    currentSequence: () => nextSeq - 1,
    setSubconsciousAnchor: () => {},
    isForkBound: () => false,
    isPrivilegedAuthor: () => false,
    allowChannelSpeech: () => false,
    emitTrace: () => {},
    ...(opts.branches ? { currentBranch: () => branch, branchOrigin: (name: string) => origins.get(name) } : {}),
  } as unknown as TuneOutFrameworkHooks;
  type Internals = {
    invokeSubconscious(serverId: string, channelId: string, trigger: 'cadence' | 'wake', count: number): void;
    startCadence(serverId: string, channelId: string, cadenceSeconds: number): void;
    divertedSinceInvocation: Map<string, number>;
    cadenceTimers: Map<string, unknown>;
  };
  let coordinator = new TuneOutCoordinator(registry, servers, hooks);
  let internals = coordinator as unknown as Internals;

  return {
    get coordinator() { return coordinator; },
    get internals() { return internals; },
    invocations,
    looks,
    unreadable,
    /** A durable record as the store holds it, by the last part of its id. */
    stored: (name: string): unknown => [...coordinatorState].find(([id]) => id.endsWith(`/${name}`))?.[1],
    /** A host restart: a new coordinator over the same store and durable state, its timers armed again. */
    restart(): void {
      coordinator.stop();
      coordinator = new TuneOutCoordinator(registry, servers, hooks);
      internals = coordinator as unknown as Internals;
      coordinator.resumeActiveEpochs();
    },
    /** Hold a channel under an epoch, as a per-channel tune-out does. */
    tuneOut(backlogCap = 200, where: Where = {}) {
      active.set(`${where.serverId ?? SERVER}\0${where.channelId ?? NOISY}`, {
        params: { epochId: where.epochId ?? EPOCH, cadenceSeconds: 30, backlogCap, maxWakes: 5, startedAtSequence: 0 },
        wakeCount: 0,
      });
    },
    /** A held message, stored as it arrives, the resident's turn alive or not. */
    store(author: string, body: string, where: Where = {}): StoredMessage {
      const message = {
        id: `m-${nextSeq}`,
        sequence: nextSeq++,
        participant: 'user',
        content: [text(body)],
        metadata: meta(author, where),
        timestamp: new Date(),
      } as unknown as StoredMessage;
      stored.push(message);
      return message;
    },
    /** A held message a surgery's hold keeps in memory, as framework.addMessage does during one. */
    keep(author: string, body: string, where: Where = {}): void {
      kept.push({ participant: 'user', content: [text(body)], metadata: meta(author, where) } as Pick<StoredMessage, 'participant' | 'content' | 'metadata'>);
    },
    dropStored(): void { stored.splice(0); },
    /** Rows a move back to their branch shows again, at their own sequences. */
    putBack(...rows: StoredMessage[]): void { stored.push(...rows); },
    /** The next stored row's sequence, as a branch's own sequences go on from its branch point. */
    sequenceFrom(next: number): void { nextSeq = next; },
    /** The hold's release: what it kept is stored, in arrival order. */
    releaseHold(): void {
      for (const write of kept.splice(0)) {
        stored.push({ id: `m-${nextSeq}`, sequence: nextSeq++, timestamp: new Date(), ...write } as unknown as StoredMessage);
      }
    },
    wake: (serverId = SERVER, channelId = NOISY) => internals.invokeSubconscious(serverId, channelId, 'wake', 1),
    moveTo(name: string, origin?: { parent: string; branchPoint: number }, unread = false, holdsThere?: () => void): void {
      const before = coordinator.heldEpochs();
      branch = name;
      if (origin) origins.set(name, origin);
      holdsThere?.();
      coordinator.branchMoved(false, unread ? undefined : before, unread);
    },
    /** The persistent subconscious ends, as the framework's end of its agent does it. */
    endReader(): void {
      subconscious = false;
      coordinator.stopReader();
      coordinator.releaseAll('reader-ended', 'its reader ended', { retry: true });
    },
    endHolds(): void { active.clear(); },
    followed: () => coordinator.branchFollowed(),
    startCadence: (seconds: number) => internals.startCadence(SERVER, NOISY, seconds),
  };
}

const bodies = (invocation: ReaderInvocation) => invocation.backlog.map((m) => textOf(m.content));
const UNREAD_CHECK = "No tune-out holds now: this host couldn't read its channel decisions after a branch move, so none holds until it reads them again.";
const UNREAD_CANCEL = "Nothing changed: this host couldn't read its channel decisions after a branch move, so no tune-out holds until it reads them again.";
const UNREAD = "Nothing was tuned out: this host couldn't read its channel decisions after a branch move, so no tune-out holds until it reads them again.";

describe('reader forks and the messages a tune-out holds', () => {
  it("after a branch move, a reader fork is handed only what no fork was handed there: a branch made past the hand-off keeps it, and one with no such origin is handed it all again (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['S-1', 'S-2'], 'premise: both handed');
    w.moveTo('fork', { parent: 'main', branchPoint: 2 });
    w.followed();
    w.store('cy', 'S-3');
    w.wake();
    assert.deepEqual(bodies(w.invocations[1]!), ['S-3'], 'S-1 and S-2 are not handed again on a branch made past them');
    w.moveTo('elsewhere');
    w.followed();
    w.wake();
    assert.deepEqual(bodies(w.invocations[2]!), ['S-1', 'S-2', 'S-3'], 'on a branch not made from that one, all are handed again');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("after a move to a branch made before a hold's held rows, its count is made again from the rows there, none (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const count = () => w.internals.divertedSinceInvocation.get(JSON.stringify([SERVER, NOISY]));
    assert.equal(count(), 2, 'premise: both counted at the start');
    w.moveTo('early', { parent: 'main', branchPoint: 0 });
    w.dropStored();
    w.followed();
    assert.equal(count(), 0);
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("after a move whose channel decisions couldn't be read, nothing holds and no hold's timer runs, until a switch reads them and the branch's holds come back (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.store('ann', 'S-1');
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const cadence = () => w.internals.cadenceTimers.has(JSON.stringify([SERVER, NOISY]));
    const count = () => w.internals.divertedSinceInvocation.get(JSON.stringify([SERVER, NOISY]));
    assert.ok(cadence(), 'premise: the hold has its cadence');
    assert.equal(count(), 1, 'premise: and its count');
    w.moveTo('clean', undefined, true);
    assert.equal(w.coordinator.holdFor(SERVER, NOISY), null, 'nothing holds');
    assert.equal(cadence(), false, "the branch left's hold's timer stops");
    assert.equal(count(), undefined, 'and its count goes');
    w.coordinator.branchMoved(true, w.coordinator.heldEpochs());
    w.followed();
    assert.equal(w.coordinator.holdFor(SERVER, NOISY)?.epochId, EPOCH, "the branch's hold comes back");
    assert.ok(cadence(), 'with its timer');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("while the channel decisions are unread after a move, a tune-out of a channel or of all but one is refused, since nothing would hold it (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.coordinator.resumeActiveEpochs();
    w.moveTo('clean', undefined, true);
    errors.mock.resetCalls();
    assert.deepEqual(w.coordinator.enter(SERVER, OTHER, { cadenceSeconds: 3600 }, 'agent-tool'), { ok: false, error: UNREAD });
    assert.deepEqual(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: OTHER }, { durationSeconds: 3600 }, 'agent-tool'), { ok: false, error: UNREAD });
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("while the channel decisions are unread after a move, no tune-out acts: a cancel of a channel or of all but one is refused, speech has no focus, and the check says nothing holds, until the next read brings them back (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600 }, 'agent-tool').ok, 'premise: the hold');
    assert.equal(w.coordinator.focusChannel()?.channelId, 'disc:guild:work', 'premise: its focus');
    w.moveTo('clean', undefined, true);
    errors.mock.resetCalls();
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'agent-tool', 'agent request'), { ok: false, error: UNREAD_CANCEL });
    assert.deepEqual(w.coordinator.cancelAllExcept('agent-tool', 'agent request'), { ok: false, error: UNREAD_CANCEL });
    assert.equal(w.coordinator.focusChannel(), null, 'no focus');
    assert.deepEqual(w.coordinator.check(), { allExcept: null, channels: [], unread: UNREAD_CHECK }, 'and the check says that nothing holds, and why');
    w.coordinator.branchMoved(true, w.coordinator.heldEpochs());
    w.followed();
    assert.equal(w.coordinator.focusChannel()?.channelId, 'disc:guild:work', 'the focus comes back with the read');
    assert.deepEqual(w.coordinator.check().channels.map((c) => c.channelId), [NOISY], 'and the check lists the hold again');
    assert.equal(w.coordinator.holdFor(SERVER, NOISY)?.epochId, EPOCH, 'and so does the hold');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("after the persistent reader ends, a move to a branch that holds a channel releases that hold, as the reader's end released the others (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ subconscious: true, branches: true, forks: false });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    w.endReader();
    errors.mock.resetCalls();
    assert.equal(w.coordinator.holdFor(SERVER, NOISY), null, "premise: the reader's end released the hold");
    w.moveTo('other', undefined, false, () => w.tuneOut(200, { epochId: 'epoch-B' }));
    w.followed();
    assert.equal(w.coordinator.holdFor(SERVER, NOISY), null, 'the branch moved to holds nothing');
    assert.deepEqual([w.internals.cadenceTimers.size], [0], 'and no timer is armed');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("while the channel decisions are unread after a move, the subconscious's window waits on no tune-out and fixes no start (AF #619 R2-1)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ subconscious: true, branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    const coordinator = w.coordinator as unknown as { activeEpochIds(): string[]; subconsciousWindowFixed(epochIds: readonly string[], ordinal: number, inForce?: boolean): boolean };
    assert.deepEqual(coordinator.activeEpochIds(), [EPOCH], 'premise: the tune-out is active');
    w.moveTo('clean', undefined, true);
    errors.mock.resetCalls();
    assert.deepEqual(coordinator.activeEpochIds(), [], 'no tune-out is active for the window');
    assert.equal(coordinator.subconsciousWindowFixed([EPOCH], 3), false, 'a start is not fixed: the anchor tries again after a read');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("a reader that ends while the channel decisions are unread releases nothing and arms no retry, and the next read releases the holds of the branch moved to (AF #619 R2-3)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ subconscious: true, branches: true, forks: false });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    w.moveTo('other', undefined, true);
    errors.mock.resetCalls();
    w.endReader();
    const lines = errors.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /the next read releases them/);
    assert.equal((w.coordinator as unknown as { releaseRetry: unknown }).releaseRetry, null, 'no retry is armed');
    errors.mock.resetCalls();
    w.moveTo('elsewhere', undefined, false, () => w.tuneOut(200, { epochId: 'epoch-B' }));
    w.followed();
    assert.equal(w.coordinator.holdFor(SERVER, NOISY), null, 'the read released the hold of the branch moved to');
    assert.deepEqual([w.internals.cadenceTimers.size], [0], 'and no timer is armed');
    w.coordinator.stop();
  });

  it("a move from a branch to itself, as a failed rollback's return to its source, keeps what reader forks were handed (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['S-1', 'S-2'], 'premise: both handed');
    w.moveTo('main');
    w.followed();
    w.store('cy', 'S-3');
    w.wake();
    assert.deepEqual(bodies(w.invocations[1]!), ['S-3'], 'S-1 and S-2 are not handed again');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("at a branch move, the count of a hold that the branch moved to doesn't hold goes at once, before the agents follow, since the all-except hold's cadence reads every count (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const count = () => w.internals.divertedSinceInvocation.get(JSON.stringify([SERVER, NOISY]));
    assert.equal(count(), 2, 'premise: both counted at the start');
    w.moveTo('elsewhere', undefined, false, () => w.endHolds());
    assert.equal(count(), undefined);
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("a move back to the branch whose holds stayed in memory through a move that couldn't read the channel decisions hands a reader fork that branch's rows, whatever a fork was handed meanwhile (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const first = w.store('ann', 'S-1');
    w.moveTo('other', { parent: 'main', branchPoint: 0 }, true);
    w.dropStored();
    w.store('bo', 'O-1');
    w.store('cy', 'O-2');
    w.wake();
    assert.equal(w.invocations.length, 0, 'premise: nothing holds on the other branch, so nothing is handed there');
    w.moveTo('main');
    w.dropStored();
    w.putBack(first);
    w.followed();
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['S-1'], "main's row is handed");
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("after a move whose channel decisions couldn't be read, a later move to a branch made from the holds' branch past its hand-offs hands that branch's rows, whatever a fork was handed meanwhile (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const rows = [w.store('ann', 'S-1'), w.store('bo', 'S-2'), w.store('cy', 'S-3')];
    w.moveTo('other', { parent: 'main', branchPoint: 0 }, true);
    w.dropStored();
    w.sequenceFrom(1);
    w.store('di', 'O-1');
    w.store('ed', 'O-2');
    w.wake();
    assert.equal(w.invocations.length, 0, 'premise: nothing holds on the other branch, so nothing is handed there');
    w.moveTo('child', { parent: 'main', branchPoint: 3 });
    w.dropStored();
    w.putBack(...rows);
    w.followed();
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['S-1', 'S-2', 'S-3'], "main's rows, which no fork was handed, are handed");
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("after a branch move, a hold whose held messages there are all kept in memory is counted from them, though none is stored and no count carried over (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const count = () => w.internals.divertedSinceInvocation.get(JSON.stringify([SERVER, NOISY]));
    w.moveTo('elsewhere', undefined, false, () => { w.endHolds(); w.tuneOut(200, { epochId: 'e-noisy-0002' }); });
    assert.equal(count(), undefined, "premise: the branch left's count went with its hold");
    w.keep('ann', 'K-1', { epochId: 'e-noisy-0002' });
    w.followed();
    assert.equal(count(), 1);
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("a hold whose record can't be read at a branch move is told, with what the move drops for it (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.coordinator.resumeActiveEpochs();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600 }, 'agent-tool').ok, 'premise: the hold');
    errors.mock.resetCalls();
    w.moveTo('elsewhere', undefined, false, () => w.unreadable.add('all-except'));
    const said = errors.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(said.some((s) => s.includes("whether the all-except hold still holds couldn't be read at the branch move")), 'told');
    w.unreadable.delete('all-except');
    w.coordinator.stop();
  });

  it("after a branch move, a hold on a channel no server has registered is counted from its held rows, as at a start (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    const gone = { channelId: 'disc:guild:gone' };
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    w.store('ann', 'G-1', gone);
    w.store('bo', 'G-2', gone);
    const count = () => w.internals.divertedSinceInvocation.get(JSON.stringify([SERVER, gone.channelId]));
    w.moveTo('elsewhere');
    w.tuneOut(200, gone);
    assert.equal(count(), undefined, 'premise: nothing counted for it yet');
    w.followed();
    assert.equal(count(), 2, 'counted from its held rows');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("after a branch move, a hold's count of what its reader hasn't been handed stands until the agents follow, then is made again from its held rows and those a surgery's hold keeps in memory (AF #619)", (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const w = world({ branches: true });
    w.tuneOut();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.coordinator.resumeActiveEpochs();
    errors.mock.resetCalls();
    const count = () => w.internals.divertedSinceInvocation.get(JSON.stringify([SERVER, NOISY]));
    assert.equal(count(), 2, 'premise: both counted at the start');
    w.moveTo('fork', { parent: 'main', branchPoint: 2 });
    assert.equal(count(), 2, 'a cadence period meanwhile still sees them');
    w.keep('cy', 'K-1 arrived during the move');
    w.followed();
    assert.equal(count(), 3, 'the two held rows, and the one kept in memory');
    assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])), [], 'nothing went wrong on the way');
    w.coordinator.stop();
  });

  it("a wake while the resident's turn runs hands the reader what was held, stored as it arrived, the one that woke it included", () => {
    const w = world();
    w.tuneOut();
    w.store('ann', 'AMB-1 chatter');
    w.store('bo', 'AMB-2 more chatter');
    w.store('cy', 'ADDR-3 hey scout, your build is stuck');
    w.wake();
    assert.equal(w.invocations.length, 1, 'one fork');
    assert.deepEqual(bodies(w.invocations[0]!), ['AMB-1 chatter', 'AMB-2 more chatter', 'ADDR-3 hey scout, your build is stuck'], 'all three, oldest first');
    assert.equal((w.invocations[0] as { queued?: unknown }).queued, undefined, 'nothing is queued');
    w.coordinator.stop();
  });

  it('a message handed to a reader is not handed again; what is new still is', () => {
    const w = world();
    w.tuneOut();
    w.store('ann', 'S-1 before the turn');
    w.store('bo', 'S-2 during the turn');
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['S-1 before the turn', 'S-2 during the turn']);
    w.store('cy', 'S-3 after the turn');
    w.wake();
    assert.equal(w.invocations.length, 2);
    assert.deepEqual(bodies(w.invocations[1]!), ['S-3 after the turn'], 'S-1 and S-2 are not handed again');
    w.wake();
    assert.deepEqual(bodies(w.invocations[2]!), [], 'and S-3 is not handed again');
    w.coordinator.stop();
  });

  it('a cadence period with nothing new derives no fork, and one with something new does', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    w.tuneOut();
    w.startCadence(30);
    const m1 = w.store('ann', 'AMB-1 once');
    w.coordinator.recordHeld(SERVER, NOISY, m1.id, [], 'ann', true);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 1, 'the first period reads AMB-1');
    t.mock.timers.tick(30_000);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 1, 'two quiet periods derive no fork');
    const m2 = w.store('bo', 'AMB-2 while the turn runs');
    w.coordinator.recordHeld(SERVER, NOISY, m2.id, [], 'bo', true);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 2, 'a period with a new message does');
    assert.deepEqual(bodies(w.invocations[1]!), ['AMB-2 while the turn runs']);
    w.coordinator.stop();
  });

  it("a failed fork's messages go to the next reader, with what is new", () => {
    const w = world();
    w.tuneOut();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.wake();
    const failed = w.invocations[0]!;
    assert.equal(w.coordinator.readerFailed(failed), 2, 'both go back');
    w.store('cy', 'S-3 new');
    w.wake();
    assert.deepEqual(bodies(w.invocations[1]!), ['S-1', 'S-2', 'S-3 new'], 'the returned two again, with the new one');
    w.wake();
    assert.deepEqual(bodies(w.invocations[2]!), [], 'and once handed again, not a third time');
    w.coordinator.stop();
  });

  it('a fork still running when its epoch ends, which then fails, has what it was handed go to one late fork', () => {
    const w = world();
    w.tuneOut();
    w.store('ann', 'S-1');
    w.store('bo', 'S-2');
    w.wake();
    const failed = w.invocations[0]!;
    assert.deepEqual(bodies(failed), ['S-1', 'S-2']);
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'agent-tool', 'resident cancelled'), { ok: true });
    const atCancel = w.invocations.length;
    assert.deepEqual(w.invocations.slice(1).map(bodies), [[]], "premise: the cancel's last fork is handed neither");
    assert.equal(w.coordinator.readerFailed(failed), 2, 'both go to a late fork');
    const late = w.invocations.slice(atCancel);
    assert.equal(late.length, 1, 'one late fork');
    assert.deepEqual(bodies(late[0]!), ['S-1', 'S-2'], 'handed both, oldest first');
    assert.equal(late[0]!.epochId, EPOCH);
    assert.ok(late[0]!.notice.includes('These 2 messages were handed to a reader that failed after the tune-out ended'), late[0]!.notice);
    w.coordinator.stop();
  });

  it("the cancel's fork is handed every held message no reader was handed", () => {
    const w = world();
    w.tuneOut(1);
    w.store('ann', 'HELD-1 first');
    w.store('bo', 'HELD-2 second');
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'agent-tool', 'resident cancelled'), { ok: true });
    assert.equal(w.invocations.length, 1, "the cancel's fork");
    const fork = w.invocations[0]!;
    assert.equal(fork.trigger, 'cancel');
    assert.deepEqual(bodies(fork), ['HELD-1 first', 'HELD-2 second'], 'both, though the dump shows only the newer');
    assert.ok(fork.notice.includes("1 of 2 diverted messages, the oldest, weren't delivered raw"), 'its notice counts what the dump left out');
    w.coordinator.stop();
  });

  it("a reader's own cancel derives no fork when the reader was handed everything", () => {
    const w = world();
    w.tuneOut(1);
    w.store('ann', 'AMB-1');
    w.store('bo', 'ADDR-2 hey scout');
    w.wake();
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'subconscious', 'subconscious judgment', undefined, 'reader/scout/x/1'), { ok: true });
    assert.equal(w.invocations.length, 1, 'only the reader that cancelled');
    w.coordinator.stop();
  });

  it("a reader's own cancel is followed by one fork for what arrived after the reader was handed its own", () => {
    const w = world();
    w.tuneOut(1);
    w.store('ann', 'ADDR-1 hey scout');
    w.wake();
    w.store('bo', 'AMB-2 arrived while the reader read');
    w.store('cy', 'AMB-3 arrived after that');
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'subconscious', 'subconscious judgment', undefined, 'reader/scout/x/1'), { ok: true });
    assert.equal(w.invocations.length, 2, 'one more fork');
    const late = w.invocations[1]!;
    assert.equal(late.trigger, 'cancel');
    assert.deepEqual(bodies(late), ['AMB-2 arrived while the reader read', 'AMB-3 arrived after that'],
      'handed only what the cancelling reader was not');
    assert.ok(late.notice.includes('These 2 messages arrived after the reader that cancelled was handed its own.'), late.notice);
    w.coordinator.stop();
  });

  it("a reader's own release of the all-except hold derives a fork for each channel with messages no reader was handed", () => {
    const w = world();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600 }, 'agent-tool').ok);
    const epochId = w.coordinator.getAllExcept()!.params.epochId;
    w.store('ann', 'N-1 in noisy', { epochId, channelId: NOISY });
    w.wake(); // the reader for noisy is handed N-1
    assert.deepEqual(bodies(w.invocations[0]!), ['N-1 in noisy']);
    w.store('bo', 'O-1 in other', { epochId, channelId: OTHER });
    assert.deepEqual(w.coordinator.cancelAllExcept('subconscious', 'subconscious judgment', undefined, 'reader/scout/x/1'), { ok: true });
    assert.equal(w.invocations.length, 2, 'one more fork: for other, whose message no reader had');
    assert.equal(w.invocations[1]!.channelId, OTHER);
    assert.deepEqual(bodies(w.invocations[1]!), ['O-1 in other']);
    w.coordinator.stop();
  });

  it("the resident's release of the all-except hold hands each channel's reader what it holds", () => {
    const w = world();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600 }, 'agent-tool').ok);
    const epochId = w.coordinator.getAllExcept()!.params.epochId;
    w.store('ann', 'N-1 in noisy', { epochId, channelId: NOISY });
    w.store('bo', 'N-2 in noisy, during a turn', { epochId, channelId: NOISY });
    w.store('cy', 'O-1 in other', { epochId, channelId: OTHER });
    assert.deepEqual(w.coordinator.cancelAllExcept('agent-tool', 'resident released'), { ok: true });
    const byChannel = Object.fromEntries(w.invocations.map((inv) => [inv.channelId, bodies(inv)]));
    assert.deepEqual(byChannel, {
      [NOISY]: ['N-1 in noisy', 'N-2 in noisy, during a turn'],
      [OTHER]: ['O-1 in other'],
    });
    w.coordinator.stop();
  });

  it('two servers sharing a channel id keep their readers apart, on a wake and on the release', () => {
    const w = world();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600 }, 'agent-tool').ok);
    const epochId = w.coordinator.getAllExcept()!.params.epochId;
    w.store('ann', 'A-1 on disc', { epochId, channelId: 'general', serverId: 'disc' });
    w.store('bo', 'B-1 on slack', { epochId, channelId: 'general', serverId: 'slack' });
    w.wake('disc', 'general');
    assert.deepEqual(bodies(w.invocations[0]!), ['A-1 on disc'], "disc's reader is handed disc's message only");
    assert.deepEqual(w.coordinator.cancelAllExcept('agent-tool', 'resident released'), { ok: true });
    assert.equal(w.invocations.length, 2, "one more fork: for slack's general, whose message no reader had");
    assert.equal(w.invocations[1]!.serverId, 'slack');
    assert.deepEqual(bodies(w.invocations[1]!), ['B-1 on slack']);
    w.coordinator.stop();
  });
});

describe("a channel held in turn by the all-except hold and by its own tune-out", () => {
  // A per-channel tune-out takes a channel the scope holds; its messages are
  // its own epoch's. What readers were handed is each epoch's, so neither
  // epoch's reading moves or clears the other's.
  const scoped = (w: ReturnType<typeof world>): string => {
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600 }, 'agent-tool').ok);
    return w.coordinator.getAllExcept()!.params.epochId;
  };

  it("the channel's own tune-out ending leaves what the scope's readers were handed as it was", () => {
    const w = world();
    const scope = scoped(w);
    w.store('ann', 'S-1 under the scope', { epochId: scope });
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['S-1 under the scope']);
    w.tuneOut();
    w.store('bo', 'P-2 under its own tune-out');
    w.wake();
    assert.deepEqual(bodies(w.invocations[1]!), ['P-2 under its own tune-out']);
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'agent-tool', 'resident cancelled'), { ok: true });
    w.store('cy', 'S-3 under the scope again', { epochId: scope });
    w.wake();
    const next = w.invocations.at(-1)!;
    assert.equal(next.epochId, scope, 'the scope holds the channel again');
    assert.deepEqual(bodies(next), ['S-3 under the scope again'], 'S-1 was read under the scope, so it is not handed again');
    w.coordinator.stop();
  });

  it("the scope's release hands its reader the scope's unread messages, whatever the channel's own tune-out's readers were handed", () => {
    const w = world();
    const scope = scoped(w);
    w.store('ann', 'S-1 under the scope, unread', { epochId: scope });
    w.tuneOut();
    w.store('bo', 'P-2 under its own tune-out');
    w.wake();
    assert.deepEqual(bodies(w.invocations[0]!), ['P-2 under its own tune-out']);
    assert.deepEqual(w.coordinator.cancelAllExcept('agent-tool', 'resident released'), { ok: true });
    const last = w.invocations.slice(1).filter((inv) => inv.epochId === scope);
    assert.deepEqual(last.map(bodies), [['S-1 under the scope, unread']], 'one last fork, handed S-1');
    w.store('cy', 'P-3 still under its own tune-out');
    w.wake();
    assert.deepEqual(bodies(w.invocations.at(-1)!), ['P-3 still under its own tune-out'],
      "and the channel's own tune-out's readers go on from where they were");
    w.coordinator.stop();
  });

  it("a scope's fork that fails once the channel's own tune-out holds the channel gives its messages back to the scope", () => {
    const w = world();
    const scope = scoped(w);
    w.store('ann', 'S-1 under the scope', { epochId: scope });
    w.wake(); // the scope's fork for noisy is handed S-1, and is still running...
    const running = w.invocations[0]!;
    assert.deepEqual(bodies(running), ['S-1 under the scope']);
    w.tuneOut(); // ...when the resident tunes noisy out on its own
    assert.equal(w.coordinator.readerFailed(running), 1, 'its one message goes back to the scope');
    assert.deepEqual(w.coordinator.cancelAllExcept('agent-tool', 'resident released'), { ok: true });
    const last = w.invocations.slice(1).filter((inv) => inv.epochId === scope);
    assert.deepEqual(last.map(bodies), [['S-1 under the scope']], "the scope's last fork is handed S-1");
    w.coordinator.stop();
  });

  it("a late fork's own failure derives no other", () => {
    const w = world();
    w.tuneOut();
    w.store('ann', 'P-1 under its own tune-out');
    w.wake();
    const running = w.invocations[0]!;
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'agent-tool', 'resident cancelled'), { ok: true });
    assert.equal(w.coordinator.readerFailed(running), 1, 'premise: a late fork is handed P-1');
    const late = w.invocations.at(-1)!;
    assert.deepEqual(bodies(late), ['P-1 under its own tune-out']);
    const forks = w.invocations.length;
    assert.equal(w.coordinator.readerFailed(late), 0, 'the late fork fails too: nothing more');
    assert.equal(w.invocations.length, forks, 'and no other fork is derived');
    w.coordinator.stop();
  });
});

describe('a cadence look for held messages no reader has looked at, though nothing new arrives', () => {
  const held = (w: ReturnType<typeof world>, author: string, body: string, where: Where = {}): void => {
    const m = w.store(author, body, where);
    w.coordinator.recordHeld(where.serverId ?? SERVER, where.channelId ?? NOISY, m.id, [], author, true);
  };

  it('after a restart, a channel held across it gets its cadence look', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    w.tuneOut();
    held(w, 'ann', 'H-1 held before the restart');
    held(w, 'bo', 'H-2 held before the restart');
    w.restart();
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 1, 'the first period after the restart reads them');
    assert.deepEqual(bodies(w.invocations[0]!), ['H-1 held before the restart', 'H-2 held before the restart']);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 1, 'and a quiet period after it derives none');
    w.coordinator.stop();
  });

  it('after a restart, each channel the all-except hold holds gets its cadence look', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600, cadenceSeconds: 30 }, 'agent-tool').ok);
    const epochId = w.coordinator.getAllExcept()!.params.epochId;
    held(w, 'ann', 'N-1 in noisy', { epochId, channelId: NOISY });
    held(w, 'bo', 'O-1 in other', { epochId, channelId: OTHER });
    w.restart();
    t.mock.timers.tick(30_000);
    const byChannel = Object.fromEntries(w.invocations.map((inv) => [inv.channelId, bodies(inv)]));
    assert.deepEqual(byChannel, {
      [NOISY]: ['N-1 in noisy'],
      [OTHER]: ['O-1 in other'],
    });
    w.coordinator.stop();
  });

  // AF-C-2: a cadence tick or a wake during a surgery's hold reset the tally
  // to 0, though the held message the hold kept in memory was handed to no
  // fork; after the release, no cadence look counted it.
  it("a held message a surgery's hold keeps in memory still counts after a look during the hold, and the first period after the release hands it", (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    w.tuneOut();
    w.startCadence(30);
    w.keep('ann', 'KEPT-1 during the hold');
    w.coordinator.recordHeld(SERVER, NOISY, 'x1', [], 'ann', true);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 0, 'a period during the hold has nothing stored to hand');
    w.wake();
    assert.equal(w.invocations.length, 1, 'a wake during the hold derives a fork');
    assert.deepEqual(bodies(w.invocations[0]!), [], 'handed nothing: the kept message is not stored');
    w.releaseHold();
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 2, 'the first period after the release reads it');
    assert.deepEqual(bodies(w.invocations[1]!), ['KEPT-1 during the hold']);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 2, 'and the next is quiet');
    w.coordinator.stop();
  });

  // AF #844 review 4, #8: the persistent subconscious's look reset the tally
  // to 0 as AF-C-2 found for forks, though a held message kept in memory
  // during the look wasn't in its window yet; after the release, no cadence
  // period looked again for it.
  it("a held message a surgery's hold keeps in memory still counts after the persistent subconscious's look during the hold, and the first period after the release looks again", (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ subconscious: true });
    w.tuneOut();
    w.startCadence(30);
    w.keep('ann', 'KEPT-1 during the hold');
    w.coordinator.recordHeld(SERVER, NOISY, 'x1', [], 'ann', true);
    w.wake();
    assert.equal(w.looks.length, 1, 'a wake during the hold asks the subconscious to look');
    w.releaseHold();
    t.mock.timers.tick(30_000);
    assert.equal(w.looks.length, 2, 'the first period after the release looks again, for the message stored then');
    assert.match(w.looks[1]!.text, /— 1 diverted message since your last look/);
    t.mock.timers.tick(30_000);
    assert.equal(w.looks.length, 2, 'and the next is quiet');
    w.coordinator.stop();
  });

  it("a failed fork's messages get the next cadence look", (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    w.tuneOut();
    w.startCadence(30);
    held(w, 'ann', 'F-1 read by a fork that failed');
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 1);
    assert.equal(w.coordinator.readerFailed(w.invocations[0]!), 1);
    t.mock.timers.tick(30_000);
    assert.equal(w.invocations.length, 2, 'the next period reads F-1 again');
    assert.deepEqual(bodies(w.invocations[1]!), ['F-1 read by a fork that failed']);
    w.coordinator.stop();
  });

  it("the channel's own tune-out ending gives the all-except hold's unread messages there their cadence look", (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    assert.ok(w.coordinator.enterAllExcept({ serverId: SERVER, channelId: 'disc:guild:work' }, { durationSeconds: 600, cadenceSeconds: 30 }, 'agent-tool').ok);
    const scope = w.coordinator.getAllExcept()!.params.epochId;
    held(w, 'ann', 'S-1 under the scope', { epochId: scope });
    w.tuneOut();
    assert.deepEqual(w.coordinator.cancel(SERVER, NOISY, 'agent-tool', 'resident cancelled'), { ok: true });
    const before = w.invocations.length;
    t.mock.timers.tick(30_000);
    const looks = w.invocations.slice(before);
    assert.deepEqual(looks.map((inv) => [inv.epochId, bodies(inv)]), [[scope, ['S-1 under the scope']]],
      "the scope's next period reads S-1");
    w.coordinator.stop();
  });

  it("after a restart, the persistent subconscious's cadence look counts only what was held since its last look", (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ subconscious: true });
    w.tuneOut();
    w.startCadence(30);
    held(w, 'ann', 'S-1');
    held(w, 'bo', 'S-2');
    t.mock.timers.tick(30_000);
    assert.equal(w.looks.length, 1);
    assert.match(w.looks[0]!.text, /— 2 diverted messages since your last look/);
    held(w, 'cy', 'S-3 after its look');
    w.restart();
    t.mock.timers.tick(30_000);
    assert.equal(w.looks.length, 2, 'the first period after the restart has a look');
    assert.match(w.looks[1]!.text, /— 1 diverted message since your last look/, 'counting S-3 alone');
    t.mock.timers.tick(30_000);
    assert.equal(w.looks.length, 2, 'and a quiet period after it has none');
    w.coordinator.stop();
  });

  // The house's two cases for a held message still queued behind the
  // resident's turn (across a restart; under the scope when the channel's own
  // tune-out ends) have no counterpart here: every held message is stored as
  // it arrives (#291), unless a surgery's hold or a refusing manager keeps it
  // in memory until that ends, and the stored cases above, and the kept ones,
  // are those.

  it("a look while the stored last looks can't be read leaves the other channels' stored looks as they were", (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ subconscious: true });
    w.tuneOut();
    w.tuneOut(200, { channelId: OTHER, epochId: 'e-other' });
    held(w, 'ann', 'N-1');
    w.internals.invokeSubconscious(SERVER, NOISY, 'cadence', 1);
    const before = structuredClone(w.stored('last-looks'));
    assert.deepEqual(Object.keys(before as object), [EPOCH], "premise: noisy's look is stored");
    w.unreadable.add('last-looks');
    w.restart();
    held(w, 'bo', 'O-1', { channelId: OTHER, epochId: 'e-other' });
    w.internals.invokeSubconscious(SERVER, OTHER, 'cadence', 1);
    assert.deepEqual(w.stored('last-looks'), before, "noisy's stored look is as it was");
    w.unreadable.delete('last-looks');
    w.internals.invokeSubconscious(SERVER, OTHER, 'cadence', 1);
    assert.deepEqual(Object.keys(w.stored('last-looks') as object).sort(), [EPOCH, 'e-other'].sort(),
      'once the record reads again, the next look is stored beside it');
    w.coordinator.stop();
  });
});

describe('the default reader framing', () => {
  const ctx = {
    resident: 'scout',
    fork: 'reader/scout/x/1',
    voice: 'Read for scout.',
    channelId: NOISY,
    epochId: EPOCH,
    trigger: 'wake' as const,
    notice: '[Tune-out wake: disc:guild:noisy — 1 addressed message]',
    dispositions: null,
  };
  const row = (id: string, sequence: number, author: string, body: string) =>
    ({ id, sequence, participant: 'user', content: [text(body)], metadata: meta(author), timestamp: new Date() }) as unknown as StoredMessage;
  const first = row('m-1', 1, 'ann', 'first line');
  const second = row('m-2', 2, 'bo', 'second line');

  it('shows the held messages oldest first, counted', () => {
    const out = textOf(defaultReaderFraming({ ...ctx, backlog: [first, second] }));
    assert.ok(out.includes('since your last look: 2 messages'), out);
    const at = (s: string) => out.indexOf(s);
    assert.ok(at('first line') >= 0 && at('second line') > at('first line'), out);
  });

  it('ignores a queuedCount, which nothing sets since #291, and notes nothing as still queued', () => {
    const out = textOf(defaultReaderFraming({ ...ctx, backlog: [first, second], queuedCount: 1 }));
    assert.ok(!out.includes('still queued'), out);
    assert.ok(out.includes('since your last look: 2 messages'), out);
  });
});
