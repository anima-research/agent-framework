/**
 * Integration tests for the module-facing framework seams added for issue #5,
 * run through the REAL ModuleContextImpl (not hand-written mocks — a detached
 * or mis-bound method must fail here the way it would in production):
 *
 *  - ModuleContext.notifyOps reaches the framework ops channel (ops:alert
 *    trace) when invoked as a method on the context object;
 *  - ctx.callTool routes synthesized channel_* tools to the ChannelRegistry
 *    with trusted module origin (the route was missing entirely — module
 *    closes failed as "Invalid tool name format" since subscription-GC moved
 *    onto the generic channel_close);
 *  - the PUBLIC executeToolCall (the promise-based entry shared with
 *    ephemeral/model callers) stamps agent origin no matter what machine
 *    fields the input claims — module provenance is conferred by which
 *    internal path was used, never by which public method.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import type { Module, ModuleContext, ToolCall, ToolDefinition, ToolResult } from '../src/index.js';
import { AgentFramework } from '../src/index.js';
import { CapabilityGrant, ALL_CAPABILITY_PATHS } from '../src/mcpl/capability-grant.js';
import { ChannelRegistry } from '../src/mcpl/channel-registry.js';
import type { FeatureSetManager } from '../src/mcpl/feature-set-manager.js';
import type { McplServerRegistry } from '../src/mcpl/server-registry.js';

class CtxCaptureModule implements Module {
  readonly name = 'ctx-capture';
  ctx: ModuleContext | null = null;
  handled: ToolCall | null = null;
  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
  }
  async stop(): Promise<void> {
    this.ctx = null;
  }
  getTools(): ToolDefinition[] {
    return [];
  }
  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    this.handled = call;
    return { success: false, error: 'no tools', isError: true };
  }
  async onProcess(): Promise<Record<string, never>> {
    return {};
  }
}

function minimalMembrane() {
  return {
    complete: async (_req: NormalizedRequest): Promise<NormalizedResponse> => {
      throw new Error('not used');
    },
  } as unknown as import('@animalabs/membrane').Membrane;
}

async function makeFramework(module: Module) {
  const tempDir = mkdtempSync(join(tmpdir(), 'af-ctx-integration-'));
  const framework = await AgentFramework.create({
    storePath: join(tempDir, 'test.chronicle'),
    membrane: minimalMembrane(),
    agents: [{ name: 'assistant', model: 'test-model', systemPrompt: 'test' }],
    modules: [module],
  });
  return {
    framework,
    cleanup: async () => {
      await framework.stop();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('ctx.notifyOps reaches the ops channel through the real ModuleContextImpl', async () => {
  const mod = new CtxCaptureModule();
  const { framework, cleanup } = await makeFramework(mod);
  try {
    const alerts: Array<{ kind?: unknown; agentName?: unknown; message?: unknown }> = [];
    framework.onTrace((e) => {
      if (e.type === 'ops:alert') alerts.push(e as typeof alerts[number]);
    });

    assert.ok(mod.ctx, 'module received its context');
    // Called as a METHOD on the context — the shape hosts must use. A
    // detached `const f = ctx.notifyOps; f(...)` would lose `this` and is
    // exactly the bug class this test exists to catch on the provider side.
    mod.ctx!.notifyOps?.('test-kind', 'assistant', 'receipt message', { channelId: 'c1' });

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].kind, 'test-kind');
    assert.equal(alerts[0].agentName, 'assistant');
    assert.equal(alerts[0].message, 'receipt message');
  } finally {
    await cleanup();
  }
});

test("ctx.callTool routes channel_* to the ChannelRegistry with module origin, ctx.callToolAs with the agent's", async () => {
  const mod = new CtxCaptureModule();
  const { framework, cleanup } = await makeFramework(mod);
  try {
    // No MCPL servers in this harness, so no live ChannelRegistry — inject a
    // capture in the private slot (test-only cast, same pattern as the
    // registry tests' private access) to observe exactly what executeToolCall
    // forwards.
    const routed: Array<{ name: string; input: unknown; origin: unknown }> = [];
    (framework as unknown as { channelRegistry: unknown }).channelRegistry = {
      handleChannelToolCall: async (name: string, input: unknown, origin: unknown) => {
        routed.push({ name, input, origin });
        return { success: true, data: { channelId: 'c1', status: 'closed' } };
      },
      // framework.stop() walks the registry lifecycle.
      stopAll: () => {},
    };

    const result = await mod.ctx!.callTool({
      id: 'gc-test-1',
      name: 'channel_close',
      input: { channelId: 'c1', serverId: 'discord', source: 'subscription-gc' },
    });

    assert.equal(result.success, true);
    assert.equal(routed.length, 1);
    assert.equal(routed[0].name, 'channel_close');
    // Trusted dispatch context, not caller-asserted input.
    assert.deepEqual(routed[0].origin, { kind: 'module' });

    // For an agent, and still a module's: `via` says so, and the close is recorded as that (below).
    await framework.executeToolCall({ id: 'handled-1', name: 'ctx-capture--any', input: {}, callerAgentName: 'assistant' });
    await mod.ctx!.callToolAs!(mod.handled!, { id: 'as-agent-1', name: 'channel_close', input: { channelId: 'c1', serverId: 'discord' } });
    assert.equal(routed.length, 2);
    assert.deepEqual(routed[1].origin, { kind: 'agent', agentName: 'assistant', via: 'ctx-capture' });
  } finally {
    await cleanup();
  }
});

test("a channel_close through ctx.callToolAs is recorded as the module's, and the agent isn't told it closed the channel itself", async () => {
  const mod = new CtxCaptureModule();
  const { framework, cleanup } = await makeFramework(mod);
  try {
    const server = {
      id: 'discord', isConnected: true, grant: new CapabilityGrant(new Set(ALL_CAPABILITY_PATHS), []),
      sendChannelsOpen: async () => ({}), sendChannelsClose: async () => ({}),
    };
    const servers = { getServer: (id: string) => (id === 'discord' ? server : undefined), getAllServers: () => [server] };
    const registry = new ChannelRegistry(servers as unknown as McplServerRegistry, {} as FeatureSetManager, () => {}, () => {});
    const internals = framework as unknown as {
      channelRegistry: ChannelRegistry;
      closedChannelNoteFor(who: string, channel: { serverId: string; channelId: string }): string | undefined;
    };
    internals.channelRegistry = registry;
    const ids = ['by-module', 'for-agent', 'claims-a-source', 'by-agent'];
    await registry.handleChanged('discord', {
      added: ids.map((id) => ({ id, type: 'discord', label: `#${id}`, direction: 'bidirectional' })),
    } as never);
    await framework.executeToolCall({ id: 'handled-1', name: 'ctx-capture--any', input: {}, callerAgentName: 'assistant' });
    const close = (channelId: string, more: Record<string, unknown> = {}): ToolCall => (
      { id: `close-${channelId}`, name: 'channel_close', input: { channelId, serverId: 'discord', ...more } }
    );
    const records = registry as unknown as {
      desiredStates: Map<string, { state: string; source: string }>;
      lifecycleKey(serverId: string, channelId: string): string;
    };
    const closes: Record<string, () => Promise<ToolResult>> = {
      'by-module': () => mod.ctx!.callTool(close('by-module')),
      'for-agent': () => mod.ctx!.callToolAs!(mod.handled!, close('for-agent')),
      // Only a module's own call may name a machine source.
      'claims-a-source': () => mod.ctx!.callToolAs!(mod.handled!, close('claims-a-source', { source: 'subscription-gc' })),
      'by-agent': () => framework.executeToolCall({ ...close('by-agent'), callerAgentName: 'assistant' }),
    };
    for (const id of ids) {
      const ref = { serverId: 'discord', channelId: id };
      assert.equal((await framework.executeToolCall({ id: `open-${id}`, name: 'channel_open', input: ref, callerAgentName: 'assistant' })).success, true, id);
      const closed = await closes[id]!();
      assert.equal(closed.success, true, closed.error);
      assert.equal(registry.isChannelOpen(ref), false, id);
      assert.equal(registry.speechOpens(ref), false, `${id}: the agent's words leave it closed`);
      const { state, source } = records.desiredStates.get(records.lifecycleKey('discord', id))!;
      const note = internals.closedChannelNoteFor('assistant', ref);
      if (id === 'by-agent') {
        assert.deepEqual([state, source], ['closed', 'agent-tool']);
        assert.match(note!, /stays closed: you closed it.* channel_open with channelId "by-agent"/);
      } else {
        assert.deepEqual([state, source], ['closed', 'module-tool'], id);
        assert.equal(note, undefined, id);
      }
    }
  } finally {
    await cleanup();
  }
});

test('public executeToolCall stamps agent origin even when input forges machine fields', async () => {
  const mod = new CtxCaptureModule();
  const { framework, cleanup } = await makeFramework(mod);
  try {
    const routed: Array<{ name: string; input: unknown; origin: unknown }> = [];
    (framework as unknown as { channelRegistry: unknown }).channelRegistry = {
      handleChannelToolCall: async (name: string, input: unknown, origin: unknown) => {
        routed.push({ name, input, origin });
        return { success: true, data: { channelId: 'c1', status: 'closed' } };
      },
      stopAll: () => {},
    };

    // The exact spoof from review: an ephemeral/model caller entering
    // through the shared public method, claiming GC provenance in input.
    const result = await framework.executeToolCall({
      id: 'ephemeral-spoof-1',
      name: 'channel_close',
      callerAgentName: 'ephemeral-worker',
      input: {
        channelId: 'c1',
        serverId: 'discord',
        source: 'subscription-gc',
        overrideExplicitOpen: true,
      },
    });

    assert.equal(result.success, true);
    assert.equal(routed.length, 1);
    // Agent origin from dispatch context; the forged fields ride along in
    // input where handleToolClose ignores them for non-module origin and
    // records 'agent-tool'.
    assert.deepEqual(routed[0].origin, { kind: 'agent', agentName: 'ephemeral-worker' });
  } finally {
    await cleanup();
  }
});

test('public executeToolCall without callerAgentName fails safe to agent semantics', async () => {
  const mod = new CtxCaptureModule();
  const { framework, cleanup } = await makeFramework(mod);
  try {
    const routed: Array<{ origin: unknown }> = [];
    (framework as unknown as { channelRegistry: unknown }).channelRegistry = {
      handleChannelToolCall: async (_name: string, _input: unknown, origin: unknown) => {
        routed.push({ origin });
        return { success: true, data: { channelId: 'c1', status: 'closed' } };
      },
      stopAll: () => {},
    };

    await framework.executeToolCall({
      id: 'legacy-caller-1',
      name: 'channel_close',
      input: { channelId: 'c1', serverId: 'discord', source: 'housekeeping' },
    });

    assert.equal(routed.length, 1);
    // An unidentified legacy caller is still not a module.
    assert.deepEqual(routed[0].origin, { kind: 'agent', agentName: '__ephemeral__' });
  } finally {
    await cleanup();
  }
});
