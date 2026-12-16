/**
 * Inbound messages and push events that arrive while the store's disk is full.
 * Their server is told they are accepted before they are stored, so it won't
 * send them again: they wait in memory until the disk has room.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/coalescing-fixture.js';
import { MENTION, dm, incoming, registerOpen, stored, textOf } from './helpers/admission.js';

/** A framework whose store refuses the agent's writes, as chronicle does on a full disk, while `disk.full`. */
async function onFullDisk(t: TestContext) {
  const f = await fixture();
  t.after(() => f.close());
  f.alwaysRespond();
  await registerOpen(f, 'work');
  const disk = { full: true };
  const manager = f.framework.getAgent('agent')!.getContextManager();
  const store = manager.addMessage.bind(manager);
  t.mock.method(manager, 'addMessage', (...write: Parameters<typeof store>) => {
    if (disk.full) throw new Error('IO error: No space left on device (os error 28)');
    return store(...write);
  });
  const alerts: string[] = [];
  f.framework.onTrace((event) => { if (event.type === 'ops:alert' && event.kind.startsWith('store-')) alerts.push(event.kind); });
  const answer = await incoming(f, 'work', 'm1', 'the first message', MENTION);
  assert.equal(answer.result.results[0].accepted, true);
  await dm(f, 'd1', 'the direct message');
  await f.framework.runUntilIdle();
  /** Sends one more message once the next look for disk room is due. */
  const sendAtNextLook = async (id: string, text: string) => {
    (f.framework as unknown as { diskCheckAt: number }).diskCheckAt = 0;
    await incoming(f, 'work', id, text, MENTION);
    await f.framework.runUntilIdle();
  };
  return { f, disk, alerts, sendAtNextLook };
}

test('messages and events that arrive on a full disk reach the agent, in order, once it has room', async (t) => {
  const { f, disk, alerts, sendAtNextLook } = await onFullDisk(t);
  await sendAtNextLook('m2', 'the second message'); // the retry is refused too
  assert.equal(f.membrane.calls.length, 0, 'no turn starts for a message that is not stored');
  assert.deepEqual(alerts, ['store-disk-full']);

  disk.full = false;
  await sendAtNextLook('m3', 'the last message');
  const arrived = stored(f).map(textOf).flatMap((text) => /the (first|direct|second|last) message/.exec(text)?.[1] ?? []);
  assert.deepEqual(arrived, ['first', 'direct', 'second', 'last']);
  assert.match(f.lastRequest(), /the last message/);
  assert.deepEqual(alerts, ['store-disk-full', 'store-disk-full-clear']);
});

test('a stop while the disk is still full says that it loses the messages that wait', async (t) => {
  const { f, alerts } = await onFullDisk(t);
  await f.framework.stop();
  assert.deepEqual(alerts, ['store-disk-full', 'store-held-lost']);
});
