/**
 * A start that finishes an interrupted removal joins neighbouring intervals when there are more than 50. An interval with
 * only one end left must stop it, as it does without the joining. On a small real store, with made-up messages.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, type MessageId } from '@animalabs/context-manager';
import { AgentFramework } from '../src/framework.js';
import { DiscordAwarenessOutbox, defaultDiscordAwarenessOutboxPath } from '../src/recovery/discord-awareness-outbox.js';

/** `pairs` intervals of two messages each and ten messages after them; `gone` are removed before the start. */
async function resume(pairs: number, gone: (ids: string[]) => string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'resume-one-end-')), store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const cm = await ContextManager.open({ store, namespace: 'agents/scout' });
  const ids = Array.from({ length: pairs * 2 + 10 }, (_, i) => String(cm.addMessage('user', [{ type: 'text', text: `message ${i}` }])));
  const outbox = new DiscordAwarenessOutbox(defaultDiscordAwarenessOutboxPath(join(dir, 'store')), { store });
  const batch = (await outbox.prepare({
    agentName: 'scout', sourceBranch: 'main', targetBranch: 'recovery/scout/suppressed', scope: 'all',
    refs: [{ serverId: 'discord', channelId: 'c1', messageId: 'm1' }],
    suppressionIntervals: Array.from({ length: pairs }, (_, k) => ({ fromId: ids[2 * k]!, toId: ids[2 * k + 1]! })),
  } as any))!;
  for (const id of gone(ids)) cm.removeMessage(id as MessageId);
  const before = cm.getMessageCount();
  const framework = Object.create(AgentFramework.prototype) as any;
  framework.registry = { homeChannel: () => undefined, list: () => [] };
  framework.discordAwarenessOutbox = outbox;
  framework.store = { currentBranch: () => ({ name: 'recovery/scout/suppressed' }) };
  framework.agents = new Map([['scout', { getContextManager: () => cm }]]);
  framework.opsAlert = () => {};
  const outcome = await framework.resumePreparedDiscordSuppressions().then(() => 'resumed', (error: Error) => error.message);
  const result = { outcome, removed: before - cm.getMessageCount(), left: cm.getMessageCount(), status: outbox.batches().find((one) => one.id === batch.id)?.status };
  await cm.close();
  if (!store.isClosed()) store.close();
  return result;
}

test('60 whole intervals: all are removed', async () => {
  assert.deepEqual(await resume(60, () => []), { outcome: 'resumed', removed: 120, left: 10, status: 'retired' });
});
test('60 intervals, three of them gone already: the rest is removed', async () => {
  assert.deepEqual(await resume(60, (ids) => ids.slice(20, 26)), { outcome: 'resumed', removed: 114, left: 10, status: 'retired' });
});
for (const pairs of [3, 60]) {
  test(`${pairs} intervals, the last with only one end left: the start stops and removes nothing`, async () => {
    const { outcome, ...rest } = await resume(pairs, (ids) => [ids[pairs * 2 - 1]!]);
    assert.match(outcome, /is only partially present/);
    assert.deepEqual(rest, { removed: 0, left: pairs * 2 + 9, status: 'prepared' });
  });
}
