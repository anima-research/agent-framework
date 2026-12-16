/**
 * A turn that stop() cuts off. The next start wakes its resident, in the
 * channel it was speaking in, and tells it when the host stopped; once more if
 * that turn is cut off too, and not a third time. A crash leaves no note, so
 * a turn that takes the process down isn't tried again.
 */
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MembraneError, type ContentBlock, type NormalizedResponse } from '@animalabs/membrane';
import type { FrameworkConfig, ProcessEvent, ToolCall, ToolDefinition, ToolResult } from '../src/index.js';
import { AgentFramework } from '../src/index.js';
import { createMockResponse, MockMembrane } from './helpers/mock-membrane.js';
import { GateModule, say, until, waitCall } from './helpers/dendrite.js';
import { jsonLines } from './helpers/json-lines.js';

const NOTE = 'before your last turn was finished, and has started again';
const ROOM = 'discord:g1:room';
const restartCall = (): NormalizedResponse =>
  createMockResponse([{ type: 'tool_use', id: 'call-restart', name: 'test--restart', input: {} }], 'tool_use');
const lookCall = (): NormalizedResponse =>
  createMockResponse([{ type: 'tool_use', id: 'call-look', name: 'test--look', input: {} }], 'tool_use');
const incoming = (text: string, channelId = 'chat:dm:u-1', tag = 'chat:addressed'): ProcessEvent => ({
  type: 'mcpl:channel-incoming', serverId: 'chat', channelId, messageId: text,
  author: { id: 'u-1', name: 'someone' }, content: [{ type: 'text', text }] as ContentBlock[],
  timestamp: new Date().toISOString(), tags: [tag], triggerInference: true,
} as unknown as ProcessEvent);
const offline = (): MembraneError => new MembraneError({
  type: 'network', retryable: true, message: 'Connection error', rawError: new Error('Connection error'),
});
/** No quick retries: a transient failure has the turn sent again a minute later. */
const SENT_AGAIN: Partial<FrameworkConfig> = {
  errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) }, exhaustedTurnRearmMs: [60_000],
};
const times = (text: string, part: string): number => text.split(part).length - 1;

/** `test--restart` stops the host it runs in, as an agent's shell command can. */
class Tools extends GateModule {
  restart = (): void => {};
  /** Set, a turn waits here while it is assembled. */
  assembling: Promise<void> | undefined;
  assembles = 0;
  async gatherContext(): Promise<never[]> {
    this.assembles++;
    await this.assembling;
    return [];
  }
  override getTools(): ToolDefinition[] {
    return [...super.getTools(), ...['look', 'restart'].map((name) => (
      { name, description: name, inputSchema: { type: 'object' as const, properties: {} } }))];
  }
  override async handleToolCall(call: ToolCall): Promise<ToolResult> {
    if (call.name.endsWith('look')) return { success: true, data: 'all quiet' };
    if (!call.name.endsWith('restart')) return super.handleToolCall(call);
    this.restart();
    return { success: true, data: 'restarting' };
  }
}

type Host = { framework: AgentFramework; provider: MockMembrane; tools: Tools; requests: (agent?: string) => string[] };

class World {
  private copies = 0;
  private readonly dir = mkdtempSync(join(tmpdir(), 'cut-by-stop-'));
  private readonly status = join(this.dir, 'status.jsonl');
  private readonly commands = join(this.dir, 'commands.txt');

  /** A host on `store`, whose provider answers with `responses`; with a connector when `connected`. */
  async boot(responses: NormalizedResponse[], { store = 'store', connected = false, provider = new MockMembrane(), config = {} as Partial<FrameworkConfig> } = {}): Promise<Host> {
    for (const response of responses) provider.pushResponse(response);
    const tools = new Tools();
    writeFileSync(this.commands, '');
    const framework = await AgentFramework.create({
      storePath: join(this.dir, store),
      membrane: provider.asMembrane(),
      agents: ['assistant', 'neighbour'].map((name) => ({ name, model: 'test-model', systemPrompt: `You are ${name}.` })),
      modules: [tools],
      syncIntervalMs: 0,
      ...config,
      ...(connected ? { mcplServers: [{
        id: 'chat', command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'wake-locus-mcpl-server.mjs')],
        env: { STATUS_PATH: this.status, COMMAND_PATH: this.commands },
      }] } : {}),
    });
    const registry = (framework as unknown as { channelRegistry: { listChannelsRaw(): unknown[] } | null }).channelRegistry;
    if (connected) await until(() => registry!.listChannelsRaw().length >= 2, 'the channels');
    const requests = (agent = ''): string[] => provider.calls
      .filter((call) => JSON.stringify(call.system).includes(`You are ${agent}`)).map((call) => JSON.stringify(call.messages));
    return { framework, provider, tools, requests };
  }

  /** A host whose agent is answering `event` when its tool hangs. */
  async busy(event: ProcessEvent): Promise<Host> {
    const host = await this.boot([waitCall('a')]);
    host.framework.start();
    host.framework.pushEvent(event);
    await until(() => host.tools.entered.has('a'), 'the tool to run');
    return host;
  }

  /** A start that is stopped while its first turn is assembled; returns the store as a crash there would leave it. */
  async stoppedInAssembly(event?: ProcessEvent): Promise<string> {
    const host = await this.boot([]);
    let go!: () => void;
    host.tools.assembling = new Promise((resolve) => { go = resolve; });
    if (event) host.framework.pushEvent(event);
    host.framework.start();
    await until(() => host.tools.assembles > 0, 'the assembly');
    const copy = this.killed(host);
    const stopped = host.framework.stop();
    await until(() => (host.framework as unknown as { providerAdmissionClosed: boolean }).providerAdmissionClosed, 'the stop');
    go();
    await stopped;
    assert.deepEqual(host.requests(), [], 'nothing was sent');
    return copy;
  }

  /** The requests a start makes of its own accord, for `agent` or for all. */
  async requestsOfStart(store = 'store', agent = ''): Promise<string[]> {
    const host = await this.boot([say('here')], { store });
    await host.framework.runUntilIdle();
    await host.framework.stop();
    return host.requests(agent);
  }

  /** A start that is stopped in its agent's first turn, while a tool runs. */
  async stoppedInTurn(store = 'store', event?: ProcessEvent): Promise<void> {
    const host = await this.boot([waitCall('again')], { store });
    if (event) host.framework.pushEvent(event);
    host.framework.start();
    await until(() => host.tools.entered.has('again'), 'the woken turn');
    await host.framework.stop();
  }

  /** A start whose provider fails the first call with `error`, stopped while the turn waits to be sent again. */
  async stoppedWhileHeld(error: Error, config: Partial<FrameworkConfig> = {}, event?: ProcessEvent): Promise<void> {
    const provider = new MockMembrane();
    provider.streamYielding = (request) => {
      provider.calls.push(request);
      throw error;
    };
    const host = await this.boot([], { provider, config });
    if (event) host.framework.pushEvent(event);
    host.framework.start();
    await until(() => this.held(host), 'the hold');
    await host.framework.stop();
  }

  held({ framework }: Host): boolean {
    const holds = (framework as unknown as { providerAccelerationCooldowns: Map<string, { heldRequests: unknown[] }> }).providerAccelerationCooldowns;
    return (holds.get('assistant')?.heldRequests.length ?? 0) > 0;
  }

  /** The store as a process that dies now would leave it. */
  killed(host: Host): string {
    const copy = `killed-${++this.copies}`;
    host.framework.getStore().sync();
    cpSync(join(this.dir, 'store'), join(this.dir, copy), { recursive: true });
    return copy;
  }

  send(text: string): void {
    appendFileSync(this.commands, `incoming ${ROOM} m-1 addressed ${text}\n`);
  }

  published(): string[] {
    return jsonLines<{ event: string; channelId: string }>(this.status).filter((s) => s.event === 'publish').map((s) => s.channelId);
  }

  end(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const inWorld = (name: string, body: (world: World) => Promise<void>): void => {
  it(name, async () => {
    const world = new World();
    try {
      await body(world);
    } finally {
      world.end();
    }
  });
};

describe('a turn that stop() cuts off', () => {
  inWorld('is taken up once after the start, with a line that the host stopped', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    const requests = await world.requestsOfStart();
    assert.equal(requests.length, 1, 'one request');
    assert.equal(times(requests[0]!, NOTE), 1, 'the agent is told once');
    assert.match(requests[0]!, /are you there\?/);
    assert.match(requests[0]!, /whether it took effect is unknown/);
    assert.deepEqual(await world.requestsOfStart(), [], 'the start after that asks for nothing');
  });

  inWorld('is answered in the channel it was speaking in, though others talk elsewhere', async (world) => {
    const first = await world.boot([waitCall('a')], { connected: true });
    first.framework.start();
    world.send('are_you_there');
    await until(() => first.tools.entered.has('a'), 'the tool to run');
    await first.framework.stop();
    assert.deepEqual(world.published(), []);
    const second = await world.boot([say('I am.')], { connected: true });
    second.framework.pushEvent(incoming('nice weather', 'discord:g1:general', 'chat:ambient'));
    await second.framework.runUntilIdle();
    await second.framework.stop();
    assert.deepEqual(world.published(), [ROOM]);
  });

  inWorld('is taken up when it was still being assembled', async (world) => {
    await world.stoppedInAssembly(incoming('are you there?'));
    assert.equal((await world.requestsOfStart()).length, 1);
  });

  inWorld('is taken up when it was held for a retry', async (world) => {
    await world.stoppedWhileHeld(new Error('quota spent'), { providerHold: () => ({ holdMs: 60_000, reason: 'spent' }) }, incoming('are you there?'));
    assert.equal((await world.requestsOfStart('store', 'assistant')).length, 1);
  });

  inWorld('is taken up when its retries had run out and it waited to be sent again', async (world) => {
    await world.stoppedWhileHeld(offline(), SENT_AGAIN, incoming('are you there?'));
    assert.equal((await world.requestsOfStart('store', 'assistant')).length, 1);
  });

  inWorld('waits after the start too when the provider has stated a wait', async (world) => {
    await world.stoppedWhileHeld(new MembraneError({
      type: 'rate_limit', retryable: true, httpStatus: 429, retryAfterMs: 3_600_000, message: 'slow down', rawError: { status: 429 },
    }), {}, incoming('are you there?'));
    const second = await world.boot([]);
    second.framework.start();
    await until(() => world.held(second), 'the wait');
    await second.framework.stop();
    assert.deepEqual(second.requests(), [], 'nothing is sent into the wait');
    const third = await world.boot([say('here')]);
    third.framework.releaseProviderWait('assistant');
    await third.framework.runUntilIdle();
    await third.framework.stop();
    assert.equal(third.requests().length, 1);
    assert.equal(times(third.requests()[0]!, NOTE), 1);
  });

  inWorld("stays a heartbeat's when it was one, so its plain words go to nobody", async (world) => {
    const host = await world.boot([waitCall('a')]);
    (host.framework as unknown as { pendingRequests: unknown[] }).pendingRequests.push(
      { agentName: 'assistant', reason: 'heartbeat', source: 'heartbeat', timestamp: Date.now() });
    host.framework.start();
    await until(() => host.tools.entered.has('a'), 'the tool to run');
    await host.framework.stop();
    const { framework } = await world.boot([]);
    const [wake] = (framework as unknown as { pendingRequests: Array<{ reason: string; heartbeatTurn?: boolean }> }).pendingRequests;
    assert.equal(wake?.reason, 'host-stopped');
    assert.equal(wake.heartbeatTurn, true);
    await framework.stop();
  });

  inWorld('is taken up twice at most when the agent stops its own host in it each time', async (world) => {
    const restartsItsHost = async (event?: ProcessEvent): Promise<string[]> => {
      const host = await world.boot([lookCall(), restartCall()]);
      let stopped: Promise<void> | undefined;
      host.tools.restart = () => { stopped = host.framework.stop(); };
      if (event) host.framework.pushEvent(event);
      host.framework.start();
      await until(() => stopped !== undefined, 'the restart');
      await stopped;
      return host.requests();
    };
    await restartsItsHost(incoming('please restart'));
    const [woken] = await restartsItsHost();
    assert.match(woken!, /stopped at 20\d\d-/, 'when the host stopped');
    assert.match(woken!, /test--restart/, 'the call is shown');
    assert.match(woken!, /whether it took effect is unknown/, 'and its outcome');
    await restartsItsHost();
    assert.deepEqual(await world.requestsOfStart(), []);
  });

  inWorld('is still taken up, and told once, if the host stops or dies again before that turn begins', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    const second = await world.boot([]);
    const copy = world.killed(second);
    await second.framework.stop();
    for (const store of ['store', copy]) {
      const requests = await world.requestsOfStart(store);
      assert.equal(requests.length, 1);
      assert.equal(times(requests[0]!, NOTE), 1);
    }
  });

  inWorld('counts from one again once the agent has completed a turn', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    const host = await world.boot([say('I am.')]);
    await host.framework.runUntilIdle();
    host.provider.pushResponse(waitCall('b'));
    host.framework.start();
    host.framework.pushEvent(incoming('and now?'));
    await until(() => host.tools.entered.has('b'), 'the next turn');
    await host.framework.stop();
    await world.stoppedInTurn();
    const [woken] = await world.requestsOfStart();
    assert.equal(times(woken!, NOTE), 3, 'one line for each turn cut off');
  });

  inWorld('wakes nobody after a crash, in that turn or in the turn it was taken up in', async (world) => {
    const first = await world.busy(incoming('are you there?'));
    assert.deepEqual(await world.requestsOfStart(world.killed(first)), [], 'after a crash');
    await first.framework.stop();
    const second = await world.boot([waitCall('b')]);
    second.framework.start();
    await until(() => second.tools.entered.has('b'), 'the woken turn');
    assert.deepEqual(await world.requestsOfStart(world.killed(second)), [], 'after a crash in the woken turn');
    await second.framework.stop();
  });

  inWorld('wakes nobody after a crash while the turn it was taken up in is assembled', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    assert.deepEqual(await world.requestsOfStart(await world.stoppedInAssembly()), []);
  });

  inWorld('is taken up once more, with no second line, if the next stop comes before the first answer', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    await world.stoppedInAssembly();
    const requests = await world.requestsOfStart();
    assert.equal(requests.length, 1);
    assert.equal(times(requests[0]!, NOTE), 1);
  });

  inWorld('is taken up once more, with a second line, if the next stop comes after the first answer', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    await world.stoppedInTurn();
    const requests = await world.requestsOfStart();
    assert.equal(requests.length, 1);
    assert.equal(times(requests[0]!, NOTE), 2);
  });

  inWorld('is not taken up a third time, and the log names the message left without an answer', async (world) => {
    await (await world.busy(incoming('m-17'))).framework.stop();
    await world.stoppedInAssembly();
    const log = mock.method(console, 'error', () => {});
    try {
      await world.stoppedInTurn();
      const lines = log.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('given up'));
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /assistant.*message m-17 in chat:dm:u-1$/);
    } finally {
      log.mock.restore();
    }
    assert.deepEqual(await world.requestsOfStart(), []);
  });

  inWorld('counts on over a crash in the turn it was taken up in', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    const second = await world.boot([waitCall('b')]);
    second.framework.start();
    await until(() => second.tools.entered.has('b'), 'the woken turn');
    const copy = world.killed(second);
    await second.framework.stop();
    await world.stoppedInTurn(copy, incoming('hello?'));
    await world.stoppedInTurn(copy);
    assert.deepEqual(await world.requestsOfStart(copy), []);
  });

  inWorld('counts on when the turn it was taken up in fails', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    const provider = new MockMembrane();
    provider.streamYielding = (request) => {
      provider.calls.push(request);
      throw new Error('no such model');
    };
    const { framework } = await world.boot([], { provider, config: SENT_AGAIN });
    await framework.runUntilIdle();
    assert.equal(provider.calls.length, 1, 'premise: the woken turn failed');
    await framework.stop();
    await world.stoppedInTurn('store', incoming('hello?'));
    await world.stoppedInTurn();
    assert.deepEqual(await world.requestsOfStart(), []);
  });

  inWorld('is not taken up a third time when the second waited to be sent again', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    await world.stoppedWhileHeld(offline(), SENT_AGAIN);
    await world.stoppedInTurn();
    assert.deepEqual(await world.requestsOfStart(), []);
  });

  inWorld('is over once its agent completes a turn, though a rollback had brought the note back', async (world) => {
    await (await world.busy(incoming('are you there?'))).framework.stop();
    const host = await world.boot([say('I am.')]);
    const store = host.framework.getStore();
    const state = (): Record<string, unknown> => store.getStateJson('framework/state') as Record<string, unknown>;
    const { stoppedTurns } = state();
    assert.ok(stoppedTurns, 'premise: the note is there');
    await host.framework.runUntilIdle();
    store.setStateJson('framework/state', { ...state(), stoppedTurns });
    host.provider.pushResponse(say('Bye.'));
    host.framework.pushEvent(incoming('good night'));
    await host.framework.runUntilIdle();
    await host.framework.stop();
    assert.deepEqual(await world.requestsOfStart(), []);
  });

  inWorld('shares one turn with mail that arrived during it', async (world) => {
    const first = await world.busy(incoming('are you there?'));
    first.framework.sendAgentMessage('neighbour', 'assistant', [{ type: 'text', text: 'lunch at noon' }]);
    await first.framework.stop();
    const requests = await world.requestsOfStart();
    assert.equal(requests.length, 1);
    assert.match(requests[0]!, /lunch at noon/);
    assert.equal(times(requests[0]!, NOTE), 1);
  });

  inWorld('waits for resume() on a quiesced host', async (world) => {
    const first = await world.busy(incoming('are you there?'));
    const paused = first.framework.quiesce({ reason: 'test' });
    await first.framework.stop();
    await paused;
    const second = await world.boot([say('here')]);
    await second.framework.runUntilIdle();
    assert.deepEqual(second.requests(), [], 'paused');
    await second.framework.resume();
    await second.framework.runUntilIdle();
    await second.framework.stop();
    assert.equal(second.requests().length, 1);
  });

  inWorld('is left alone if an operator had abandoned it', async (world) => {
    const { framework } = await world.busy(incoming('are you there?'));
    await framework.quiesce({ timeoutMs: 1_000, abandon: true });
    await framework.resume();
    await framework.stop();
    assert.deepEqual(await world.requestsOfStart(), []);
  });

  inWorld("wakes nobody when it is a subagent's", async (world) => {
    const host = await world.boot([waitCall('a')]);
    const { agent, contextManager } = await host.framework.createEphemeralAgent({ name: 'worker', model: 'test-model', systemPrompt: 'You are worker.' });
    contextManager.addMessage('user', [{ type: 'text', text: 'Look it up.' }]);
    const run = assert.rejects(host.framework.runEphemeralToCompletion(agent, contextManager));
    host.framework.start();
    await until(() => host.tools.entered.has('a'), 'the tool to run');
    await host.framework.stop();
    await run;
    const after = await world.boot([]);
    assert.equal((after.framework.getStore().getStateJson('framework/state') as { stoppedTurns?: object } | null)?.stoppedTurns, undefined, 'no note is left');
    await after.framework.runUntilIdle();
    await after.framework.stop();
    assert.deepEqual(after.requests(), []);
  });
});
