import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutobiographicalStrategy } from '@animalabs/context-manager';
import { MembraneError } from '@animalabs/membrane';
import type { ContentBlock, NormalizedRequest, StreamEvent, YieldingStream } from '@animalabs/membrane';
import type { EventResponse, InferenceRequest, Module, ModuleContext, ProcessEvent, ProcessState, ToolCall, ToolDefinition, ToolResult } from '../src/index.js';
import { AgentFramework } from '../src/index.js';
import { BATCH_ROWS } from '../src/framework.js';
import { HeldStream, MockMembrane, MockYieldingStream, createMockResponse } from './helpers/mock-membrane.js';
import { bindAsConversationFork } from './helpers/dendrite.js';

class InputModule implements Module {
  readonly name = 'input';
  private ctx: ModuleContext | null = null;
  async start(ctx: ModuleContext): Promise<void> { this.ctx = ctx; }
  async stop(): Promise<void> { this.ctx = null; }
  getTools(): ToolDefinition[] { return []; }
  async handleToolCall(_call: ToolCall): Promise<ToolResult> { return { success: false, isError: true, error: 'none' }; }
  async onProcess(event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    if (event.type !== 'external-message') return {};
    return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: String(event.content) }] }], requestInference: true };
  }
}

class ErrorStream implements YieldingStream {
  isWaitingForTools = false;
  pendingToolCallIds: string[] = [];
  toolDepth = 0;
  isCancelled = false;
  constructor(private readonly error: Error) {}
  provideToolResults(): void { throw new Error('not waiting'); }
  cancel(): void { this.isCancelled = true; }
  async *[Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
    yield { type: 'error', error: this.error } as StreamEvent;
  }
}

class AccelerationThenSuccessMembrane extends MockMembrane {
  private n = 0;
  override streamYielding(request: NormalizedRequest): YieldingStream {
    this.calls.push(request);
    this.n++;
    if (this.n === 1) {
      return new ErrorStream(new MembraneError({
        type: 'rate_limit', retryable: true, httpStatus: 429,
        message: "This request would exceed your organization's maximum usage increase rate for input tokens per minute",
        rawError: { status: 429 }, rawRequest: request,
      }));
    }
    return new MockYieldingStream([createMockResponse([{ type: 'text', text: 'recovered' }])]);
  }
}


class GenericRateLimitThenSuccessMembrane extends MockMembrane {
  private n = 0;
  constructor(private readonly statedWaitMs: number | null = 1) { super(); }
  override streamYielding(request: NormalizedRequest): YieldingStream {
    this.calls.push(request); this.n++;
    if (this.n === 1) return new ErrorStream(new MembraneError({
      type: 'rate_limit', retryable: true, httpStatus: 429,
      message: "This request would exceed your organization's rate limit for input tokens per minute"
        + (this.statedWaitMs === null ? '' : `; retry after ${this.statedWaitMs}`),
      ...(this.statedWaitMs === null ? {} : { retryAfterMs: this.statedWaitMs }),
      rawError: { status: 429 }, rawRequest: request,
    }));
    return new MockYieldingStream([createMockResponse([{ type: 'text', text: 'ordinary retry' }])]);
  }
}

class AlwaysSuccessMembrane extends MockMembrane {
  override streamYielding(request: NormalizedRequest): YieldingStream {
    this.calls.push(request);
    return new MockYieldingStream([createMockResponse([{ type: 'text', text: 'ok' }])]);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const LONGER_THAN_ANY_START_MS = 60_000;

async function waitFor(framework: AgentFramework, done: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + LONGER_THAN_ANY_START_MS;
  while (!done()) {
    if (performance.now() > deadline) throw new Error(`${what} did not happen within ${LONGER_THAN_ANY_START_MS} ms`);
    await framework.runUntilIdle();
    await sleep(10);
  }
}

function textOf(request: NormalizedRequest): string {
  return request.messages.flatMap((m) => m.content)
    .filter((b): b is ContentBlock & { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text).join('\n');
}

test('organization acceleration 429 defers one fresh compile, includes arrivals, and avoids failure breaker', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-cooldown-'));
  const membrane = new AccelerationThenSuccessMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    providerAccelerationDefaultCooldownMs: number;
    providerAccelerationJitterMs: number;
    consecutiveInferenceFailures: Map<string, number>;
    providerAccelerationCooldowns: Map<string, { heldRequests: unknown[] }>;
    providerAccelerationLastRecovery: Map<string, {
      waitedMs: number; cooldownMs: number; heldRequests: number; messageCount: number; stopReason: string;
    }>;
  };
  internal.providerAccelerationDefaultCooldownMs = 1_000;
  internal.providerAccelerationJitterMs = 0;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'first', metadata: {} });
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 1, 'no immediate same-window retry');
    assert.equal(internal.consecutiveInferenceFailures.get('resident') ?? 0, 0, 'capacity does not enter hard-down streak');
    assert.equal(internal.providerAccelerationCooldowns.size, 1);

    t.mock.timers.tick(1);
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'arrived during cooldown', metadata: {} });
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 1, 'new arrival is held, not separately inferred');
    assert.equal(internal.providerAccelerationCooldowns.get('resident')?.heldRequests.length, 2);

    t.mock.timers.tick(999);
    await waitFor(framework, () => membrane.calls.length >= 2, 'the deferred attempt once the cooldown had passed');
    assert.equal(membrane.calls.length, 2, 'one deferred primary attempt');
    assert.match(textOf(membrane.calls[1]!), /first/);
    assert.match(textOf(membrane.calls[1]!), /arrived during cooldown/);

    const messages = framework.getAgent('resident')!.getContextManager().queryMessages({}).messages;
    const failed = messages.filter((m) => (m.metadata as { kind?: string } | undefined)?.kind === 'inference-failed');
    const authoredReceipt = messages.filter((m) => (m.metadata as { kind?: string } | undefined)?.kind === 'provider-acceleration-recovered');
    assert.equal(failed.length, 0, 'no poisoned-history/failure marker');
    assert.equal(authoredReceipt.length, 0, 'provider admission never authors resident memory');
    const recovery = internal.providerAccelerationLastRecovery.get('resident');
    assert.ok(recovery, 'operational recovery receipt is exposed outside Chronicle');
    assert.equal(recovery.cooldownMs, 1_000);
    assert.ok(recovery.waitedMs >= recovery.cooldownMs);
    assert.equal(recovery.heldRequests, 2);
    assert.ok(recovery.messageCount > 0);
    assert.equal(recovery.stopReason, 'end_turn');
  } finally {
    t.mock.timers.reset();
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

class ThrowingQuotaMembrane extends MockMembrane {
  override streamYielding(request: NormalizedRequest): YieldingStream {
    this.calls.push(request);
    const error = new MembraneError({
      type: 'rate_limit', retryable: false, httpStatus: 429,
      message: 'zz weekly quota spent: zz-provider-words-7f3a', rawError: { status: 429 }, rawRequest: request,
    });
    const stream = new ErrorStream(error);
    Object.defineProperty(stream, Symbol.asyncIterator, { value: async function* () { throw error; } });
    return stream;
  }
}

test("a failure thrown from the stream that the host holds is logged in the framework's words beside the provider's", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-host-hold-'));
  const membrane = new ThrowingQuotaMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
    providerHold: () => ({ holdMs: 60_000, reason: 'weekly quota spent' }),
  });
  const internal = framework as unknown as { providerAccelerationCooldowns: Map<string, unknown> };
  try {
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'first', metadata: {} });
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 1);
    assert.equal(internal.providerAccelerationCooldowns.size, 1, 'the turn is held');
    const failed = framework.queryInferenceLogs({ limit: 10 }).entries.map((e) => e.summary ?? e.entry).filter((e) => !e.success);
    assert.equal(failed.length, 1, JSON.stringify(failed));
    assert.equal(failed[0]!.error, 'Provider acceleration cooldown: zz weekly quota spent: zz-provider-words-7f3a');
    assert.equal(failed[0]!.errorWords, 'Provider acceleration cooldown: the model call failed (rate_limit, HTTP 429)');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dynamic conversation forks are excluded from provider cooldown ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-conversation-'));
  const membrane = new AccelerationThenSuccessMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    providerAccelerationCooldowns: Map<string, unknown>;
    providerGates: Map<string, unknown>;
    holdProviderAcceleration(agent: unknown, error: Error, trigger?: unknown): boolean;
  };
  bindAsConversationFork(framework, 'resident', { serverId: 'stub', channelId: 'world:test' });
  try {
    const error = new MembraneError({
      type: 'rate_limit', retryable: true, httpStatus: 429,
      message: "This request would exceed your organization's maximum usage increase rate for input tokens per minute",
      rawError: { status: 429 },
    });
    const held = internal.holdProviderAcceleration(framework.getAgent('resident')!, error, {
      agentName: 'resident', reason: 'conversation', source: 'test', timestamp: Date.now(),
    });
    assert.equal(held, false, 'conversation fork retains its existing provider policy');
    assert.equal(internal.providerAccelerationCooldowns.size, 0);
    assert.equal(internal.providerGates.size, 0, 'generation-unique conversation name allocates no provider gate');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a turn starts beside an auxiliary call in flight when the agent leaves primaryWaitsForAuxiliary out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-beside-auxiliary-'));
  const membrane = new AlwaysSuccessMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
    startAgentStream(agent: unknown): Promise<void>;
  };
  let finish!: () => void;
  const auxiliary = internal.withAuxiliaryAdmission('resident', () => new Promise<void>((resolve) => {
    finish = resolve;
  }));
  // The turn's call is answered, not only its stream made: a start held after
  // its compile makes a stream too, and cancels it unsent.
  let completed = 0;
  framework.onTrace((event) => {
    if (event.type === 'inference:completed' && (event as { agentName?: string }).agentName === 'resident') completed++;
  });
  try {
    await internal.startAgentStream(framework.getAgent('resident')!);
    const deadline = performance.now() + LONGER_THAN_ANY_START_MS;
    while (completed === 0) {
      assert.ok(performance.now() < deadline, 'the turn completes while the auxiliary call is still in flight');
      await sleep(10);
    }
    assert.equal(membrane.calls.length, 1, 'one call, made beside the auxiliary call');
  } finally {
    finish();
    await auxiliary;
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a history that needs summarizing is summarized while a long turn runs, not only after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-compress-beside-turn-'));
  let turnStarted!: () => void;
  const started = new Promise<void>((resolve) => { turnStarted = resolve; });
  let endTurn!: () => void;
  const ended = new Promise<void>((resolve) => { endTurn = resolve; });
  let summaries = 0;
  class LongTurnMembrane extends MockMembrane {
    // No summary comes back before the turn starts, so each one counted came during it.
    override async complete() {
      await started;
      summaries++;
      return createMockResponse([{ type: 'text', text: 'What was said, in short.' }]);
    }
    override streamYielding(): YieldingStream {
      turnStarted();
      return new HeldStream(ended, [createMockResponse([{ type: 'text', text: 'done at last' }])]);
    }
  }
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: new LongTurnMembrane().asMembrane(),
    agents: [{
      name: 'resident', model: 'test-model', systemPrompt: 'system',
      strategy: new AutobiographicalStrategy({ compressionModel: 'test-model', targetChunkTokens: 200, recentWindowTokens: 300, headWindowTokens: 0 }),
    }],
    modules: [], syncIntervalMs: 0, maintenanceIntervalMs: 20,
  });
  const internal = framework as unknown as {
    startAgentStream(agent: unknown): Promise<void>;
    presentAtEndOf(agent: unknown): void;
  };
  let turnOver = false;
  framework.onTrace((event) => { if (event.type === 'inference:completed') turnOver = true; });
  try {
    const agent = framework.getAgent('resident')!;
    for (let i = 0; i < 40; i++) {
      agent.getContextManager().addMessage(i % 2 ? 'resident' : 'User', [{ type: 'text', text: `${i} ${'word '.repeat(60)}` }]);
    }
    internal.presentAtEndOf(agent);
    framework.start();
    await internal.startAgentStream(agent);
    const deadline = performance.now() + LONGER_THAN_ANY_START_MS;
    while (summaries < 4) {
      assert.ok(performance.now() < deadline, `the backlog shrinks during the turn, and ${summaries} summaries came`);
      await sleep(10);
    }
    assert.equal(turnOver, false, 'the turn is still running');
  } finally {
    endTurn();
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compression parked by a cooldown starts beside the turn the cooldown releases, not after it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'af-parked-beside-turn-'));
  let endTurn!: () => void;
  const ended = new Promise<void>((resolve) => { endTurn = resolve; });
  class AccelerationThenLongTurnMembrane extends AccelerationThenSuccessMembrane {
    override streamYielding(request: NormalizedRequest): YieldingStream {
      const stream = super.streamYielding(request);
      return this.calls.length === 1 ? stream : new HeldStream(ended, [createMockResponse([{ type: 'text', text: 'recovered' }])]);
    }
  }
  const membrane = new AccelerationThenLongTurnMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    providerAccelerationDefaultCooldownMs: number;
    providerAccelerationJitterMs: number;
    providerAccelerationCooldowns: Map<string, unknown>;
    withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
  };
  internal.providerAccelerationDefaultCooldownMs = 1_000;
  internal.providerAccelerationJitterMs = 0;
  let turnOver = false;
  framework.onTrace((event) => { if (event.type === 'inference:completed') turnOver = true; });
  // Not waitFor: it waits for the framework to go idle, and the turn stays open.
  const until = async (done: () => boolean, what: string) => {
    const deadline = performance.now() + LONGER_THAN_ANY_START_MS;
    while (!done()) {
      assert.ok(performance.now() < deadline, what);
      await sleep(10);
    }
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let compression: Promise<void> | undefined;
  try {
    framework.start();
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'first', metadata: {} });
    await until(() => internal.providerAccelerationCooldowns.size === 1, 'setup: the refusal starts a cooldown');
    let compressed = false;
    compression = internal.withAuxiliaryAdmission('resident', async () => { compressed = true; });
    await sleep(10);
    assert.equal(compressed, false, 'setup: the cooldown parks the compression call');
    t.mock.timers.tick(1_000);
    await until(() => membrane.calls.length === 2, 'the released turn starts');
    await until(() => compressed, 'the parked compression call starts while that turn runs');
    assert.equal(turnOver, false, 'the turn is still running');
  } finally {
    endTurn();
    t.mock.timers.reset();
    await compression;
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a resident waiting behind auxiliary work does not block another resident', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-cross-agent-'));
  const membrane = new AlwaysSuccessMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [
      { name: 'resident', model: 'test-model', systemPrompt: 'system', primaryWaitsForAuxiliary: true },
      { name: 'other', model: 'test-model', systemPrompt: 'system' },
    ],
    modules: [], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
    startAgentStream(agent: unknown): Promise<void>;
  };
  let finish!: () => void;
  const auxiliary = internal.withAuxiliaryAdmission('resident', () => new Promise<void>((resolve) => {
    finish = resolve;
  }));
  try {
    await internal.startAgentStream(framework.getAgent('resident')!);
    await internal.startAgentStream(framework.getAgent('other')!);
    await sleep(20);
    assert.equal(membrane.calls.length, 1, 'the other resident reaches the provider while the first waits');
    finish();
    await auxiliary;
    await sleep(20);
    assert.equal(membrane.calls.length, 2, 'the waiting resident resumes after auxiliary settlement');
  } finally {
    finish();
    await auxiliary;
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shutdown aborts a primary waiting behind in-flight auxiliary work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-stop-aux-'));
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system', primaryWaitsForAuxiliary: true }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
  };
  let finish!: () => void;
  const auxiliary = internal.withAuxiliaryAdmission('resident', () => new Promise<void>((resolve) => {
    finish = resolve;
  }));
  let stopped = false;
  try {
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'first', metadata: {} });
    const draining = framework.runUntilIdle();
    await sleep(20);
    assert.equal(membrane.calls.length, 0, 'primary waits behind the admitted auxiliary');
    await Promise.race([
      framework.stop().then(() => { stopped = true; }),
      sleep(250).then(() => { throw new Error('shutdown left the primary waiting behind auxiliary work'); }),
    ]);
    await draining;
    assert.equal(membrane.calls.length, 0, 'shutdown does not start a late primary against the closed store');
  } finally {
    finish();
    await auxiliary;
    if (!stopped) await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// An ordinary 429 is not organization acceleration. Its stated retry-after
// (1 ms here) is a provider wait (provider-waits.test.ts): honoured, then one
// fresh attempt; nothing is left parked.
test('ordinary 429 does not enter acceleration cooldown: its stated wait passes, then one retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-generic-'));
  const membrane = new GenericRateLimitThenSuccessMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as { providerAccelerationCooldowns: Map<string, unknown> };
  try {
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'ordinary', metadata: {} });
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 1, 'the retry waits for the stated wait');
    const waits = framework.providerWaitSnapshot('resident');
    assert.deepEqual(waits.map((wait) => wait.model), ['test-model'], 'the stated wait binds while the retry waits');
    const health = framework.healthSnapshot() as { agents: Array<{ name: string; providerAdmission: { cooldownUntil: number | null } }> };
    assert.equal(health.agents.find((agent) => agent.name === 'resident')?.providerAdmission.cooldownUntil, Date.parse(waits[0]!.until!),
      'held until the stated wait ends, not for an acceleration cooldown');
    t.mock.timers.tick(2);
    await waitFor(framework, () => membrane.calls.length >= 2, 'the retry after the wait');
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 2);
    assert.equal(internal.providerAccelerationCooldowns.size, 0);
    assert.deepEqual(framework.providerWaitSnapshot('resident'), [], 'the 1 ms wait has passed');
  } finally { await framework.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('local provider gate settles in-flight auxiliary work and parks later auxiliary admission', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-gate-'));
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system', primaryWaitsForAuxiliary: true }], modules: [],
    syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    acquirePrimaryProviderGate(name: string): void;
    releasePrimaryProviderGate(name: string): void;
    waitForAuxiliaryIdle(name: string): Promise<void>;
    withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
    providerGates: Map<string, { deferredAuxiliary: number }>;
  };
  try {
    let finish!: () => void;
    const inFlight = internal.withAuxiliaryAdmission('resident', () => new Promise<number>((resolve) => {
      finish = () => resolve(3);
    }));
    internal.acquirePrimaryProviderGate('resident');
    let primaryReady = false;
    const wait = internal.waitForAuxiliaryIdle('resident').then(() => { primaryReady = true; });
    let laterRan = false;
    const later = internal.withAuxiliaryAdmission('resident', async () => { laterRan = true; return 7; });
    await sleep(10);
    assert.equal(primaryReady, false, 'primary observes the already in-flight auxiliary');
    assert.equal(laterRan, false, 'new auxiliary is parked');
    finish();
    assert.equal(await inFlight, 3);
    await wait;
    assert.equal(primaryReady, true);
    assert.equal(laterRan, false, 'parked auxiliary still waits for primary settlement');
    internal.releasePrimaryProviderGate('resident');
    assert.equal(await later, 7);
    assert.equal(internal.providerGates.get('resident')?.deferredAuxiliary, 0, 'completed wait no longer reports backlog');

    // The real Context Manager door is the wrapped auxiliary Membrane, not
    // merely the helper tested above.
    internal.acquirePrimaryProviderGate('resident');
    const cm = framework.getAgent('resident')!.getContextManager() as unknown as {
      membrane: { complete(request: NormalizedRequest): Promise<unknown> };
    };
    const request = {
      messages: [], tools: [], config: { model: 'test-model', maxTokens: 16 },
    } as unknown as NormalizedRequest;
    const before = membrane.calls.length;
    const throughCm = cm.membrane.complete(request);
    await sleep(10);
    assert.equal(membrane.calls.length, before, 'Context Manager provider call is parked');
    internal.releasePrimaryProviderGate('resident');
    await throughCm;
    assert.equal(membrane.calls.length, before + 1, 'Context Manager call resumes once');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

class SpentQuotaThenSuccessMembrane extends MockMembrane {
  failing = true;
  override streamYielding(request: NormalizedRequest): YieldingStream {
    this.calls.push(request);
    if (this.failing) return new ErrorStream(new MembraneError({
      type: 'rate_limit', retryable: true, httpStatus: 429,
      message: "This request would exceed your account's rate limit. Please try again later.",
      rawError: { status: 429 }, rawRequest: request,
    }));
    return new MockYieldingStream([createMockResponse([{ type: 'text', text: 'window reset' }])]);
  }
}

test('providerHold parks a spent-quota 429, re-consults the host per slice without inferring, and records no failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-host-hold-'));
  const membrane = new SpentQuotaThenSuccessMembrane();
  let spent = true;
  const consulted: string[] = [];
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
    providerHold: (error, agentName) => {
      consulted.push(`${agentName}:${(error as MembraneError).type}`);
      return spent ? { holdMs: 1_000, reason: 'weekly quota spent' } : undefined;
    },
  });
  const internal = framework as unknown as {
    consecutiveInferenceFailures: Map<string, number>;
    providerAccelerationCooldowns: Map<string, { heldRequests: unknown[]; reason: string }>;
  };
  try {
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'first', metadata: {} });
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 1, 'no retry into a spent quota');
    assert.deepEqual(consulted, ['resident:rate_limit']);
    assert.equal(internal.providerAccelerationCooldowns.get('resident')?.reason, 'weekly quota spent');
    assert.equal(internal.consecutiveInferenceFailures.get('resident') ?? 0, 0, 'a spent quota is not a hard-down streak');

    // Slice expires while the window is still spent: the host is asked again
    // and the hold extends — no inference is burned finding out.
    await sleep(1_200);
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 1, 'slice expiry does not infer while the host still holds');
    assert.ok(consulted.length >= 2, 'host re-consulted at slice expiry');
    assert.equal(internal.providerAccelerationCooldowns.size, 1);

    spent = false; membrane.failing = false;
    await sleep(1_200);
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 2, 'released once the host stops holding');
    assert.match(textOf(membrane.calls[1]!), /first/);
    assert.equal(internal.providerAccelerationCooldowns.size, 0);

    const messages = framework.getAgent('resident')!.getContextManager().queryMessages({}).messages;
    const failed = messages.filter((m) => (m.metadata as { kind?: string } | undefined)?.kind === 'inference-failed');
    assert.equal(failed.length, 0, 'no [inference-failed] marker accumulates while parked');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('providerHold returning nothing, or throwing, leaves the ordinary retry path untouched', async () => {
  const hooks = [
    ['returning nothing', () => undefined],
    ['throwing', () => { throw new Error('meter exploded'); }],
  ] as const;
  for (const [how, hook] of hooks) {
    let asked = 0;
    const dir = mkdtempSync(join(tmpdir(), 'af-provider-host-nohold-'));
    const membrane = new GenericRateLimitThenSuccessMembrane(null);
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
      agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
      modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
      providerHold: () => { asked++; return hook(); },
    });
    try {
      framework.pushEvent({ type: 'external-message', source: 'test', content: 'first', metadata: {} });
      await framework.runUntilIdle();
      assert.equal(asked, 1, `the hook was asked about the failure, ${how}`);
      assert.equal(membrane.calls.length, 2, `ordinary policy retry happened, with the hook ${how}`);
      const admission = (framework.healthSnapshot() as { agents: Array<{ name: string; providerAdmission: { cooldownReason: string | null } }> })
        .agents.find((agent) => agent.name === 'resident')!.providerAdmission;
      assert.equal(admission.cooldownReason, null, `nothing held, with the hook ${how}`);
    } finally {
      await framework.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('providerHold: a spent-quota failure in an auxiliary call arms the hold and releases without inferring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-aux-hold-'));
  const membrane = new MockMembrane();
  let spent = true;
  const seen: Array<string | undefined> = [];
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }], modules: [],
    syncIntervalMs: 0, maintenanceIntervalMs: 0,
    providerHold: (_error, _agentName, context) => {
      seen.push(context.model);
      // A non-string reason must fall back to the error text, not throw in a log line.
      return spent ? { holdMs: 1_000, reason: Symbol('quota') as unknown as string } : undefined;
    },
  });
  const internal = framework as unknown as {
    withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
    providerAccelerationCooldowns: Map<string, { reason: string }>;
  };
  const quota = new MembraneError({
    type: 'rate_limit', retryable: true, httpStatus: 429,
    message: "This request would exceed your account's rate limit.", rawError: { status: 429 },
  });
  try {
    await assert.rejects(internal.withAuxiliaryAdmission('resident', async () => { throw quota; }), /rate limit/);
    assert.deepEqual(seen, ['test-model'], 'hook receives the failing agent\'s model');
    assert.equal(internal.providerAccelerationCooldowns.get('resident')?.reason, quota.message);

    let ran = false;
    const later = internal.withAuxiliaryAdmission('resident', async () => { ran = true; return 1; });
    await sleep(20);
    assert.equal(ran, false, 'the next compression waits at the gate instead of retrying into the quota');

    spent = false;
    await sleep(1_200); // the cooldown timer is unref'd; keep the loop alive across the slice
    assert.equal(await later, 1, 'released when the host stops holding');
    assert.equal(internal.providerAccelerationCooldowns.size, 0);
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 0, 'an auxiliary-origin hold never synthesises an inference');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('providerHold is consulted before the built-in acceleration classification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-hold-first-'));
  const membrane = new MockMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }], modules: [],
    syncIntervalMs: 0, maintenanceIntervalMs: 0,
    providerHold: () => ({ holdMs: 5_000, reason: 'weekly quota spent' }),
  });
  const internal = framework as unknown as {
    holdProviderAcceleration(agent: unknown, error: Error): boolean;
    healthSnapshot(): { agents: Array<{ providerAdmission: { cooldownReason: string | null; hostHold: boolean } }> };
  };
  try {
    const acceleration = new MembraneError({
      type: 'rate_limit', retryable: true, httpStatus: 429,
      message: "This request would exceed your organization's maximum usage increase rate.", rawError: { status: 429 },
    });
    assert.equal(internal.holdProviderAcceleration(framework.getAgent('resident'), acceleration), true);
    const admission = internal.healthSnapshot().agents[0]!.providerAdmission;
    assert.equal(admission.cooldownReason, 'weekly quota spent');
    assert.equal(admission.hostHold, true);
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// About twice the most a spread can pass as call arguments on Node 24.22.2
// (between 124,887 and 125,498 elements).
const HELD_PAST_A_SPREAD = 250_000;

test("a provider hold releases a held list of batched wakes longer than a spread can pass: one turn starts, with a line naming every batch's message, the newest's included, and none is left waiting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'af-provider-cooldown-'));
  const membrane = new AccelerationThenSuccessMembrane();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store.chronicle'), membrane: membrane.asMembrane(),
    agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'system' }],
    modules: [new InputModule()], syncIntervalMs: 0, maintenanceIntervalMs: 0,
  });
  const internal = framework as unknown as {
    providerAccelerationDefaultCooldownMs: number;
    providerAccelerationJitterMs: number;
    providerAccelerationCooldowns: Map<string, { heldRequests: InferenceRequest[] }>;
    pendingRequests: InferenceRequest[];
    addMessage(participant: string, content: ContentBlock[], metadata?: Record<string, unknown>): string;
  };
  internal.providerAccelerationDefaultCooldownMs = 1_000;
  internal.providerAccelerationJitterMs = 0;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const batchRow = (channel: string): string => internal.addMessage('antra', [{ type: 'text', text: `a message in ${channel}` }],
    { serverId: 'discord', channelId: `discord:g1:${channel}`, messageId: `m-${channel}` });
  try {
    internal.pendingRequests.push({ agentName: 'resident', reason: 'gate:debounce', source: 'gate', timestamp: Date.now(), [BATCH_ROWS]: [batchRow('first')] } as InferenceRequest);
    await framework.runUntilIdle();
    const held = internal.providerAccelerationCooldowns.get('resident')?.heldRequests;
    assert.ok(held && held.length === 1, 'premise: the hold holds the turn the provider refused');
    const since = held[0]!.timestamp;
    const bulk = [batchRow('bulk')];
    const newest = [batchRow('newest')];
    internal.addMessage('someone', [{ type: 'text', text: 'chatter after them' }], { serverId: 'discord', channelId: 'discord:g1:general', messageId: 'm-chatter' });
    for (let i = 1; i <= HELD_PAST_A_SPREAD; i++) {
      held.push({ agentName: 'resident', reason: 'gate:debounce', source: 'gate', timestamp: since + i, [BATCH_ROWS]: i === HELD_PAST_A_SPREAD ? newest : bulk } as InferenceRequest);
    }
    assert.equal(framework.getHostModeStatus().gatedRequests, HELD_PAST_A_SPREAD, 'premise: every held wake waits');

    t.mock.timers.tick(1_000);
    await waitFor(framework, () => membrane.calls.length >= 2, 'the turn the release starts');
    await framework.runUntilIdle();
    assert.equal(membrane.calls.length, 2, 'the release starts one turn');
    const request = JSON.stringify(membrane.calls[1]);
    assert.ok(!JSON.stringify(membrane.calls[0]).includes('[Gate:'), "premise: the refused start's batch message was the newest entry, so it wrote no line");
    for (const channel of ['first', 'bulk', 'newest']) {
      assert.ok(request.includes(`- 1 message in discord:g1:${channel} `), `the turn's line names ${channel}'s message: ${request.slice(request.indexOf('[Gate:'), request.indexOf('[Gate:') + 400)}`);
    }
    assert.equal(framework.getHostModeStatus().gatedRequests, 0, 'no held wake is left waiting');
  } finally {
    t.mock.timers.reset();
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
