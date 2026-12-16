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
  // The framework's own timers are real ones, so it's closed with the clock put back.
  t.after(() => { t.mock.timers.reset(); return f.close(); });
  f.alwaysRespond();
  await registerOpen(f, 'work');
  const disk = { full: true };
  const manager = f.framework.getAgent('agent')!.getContextManager();
  const store = manager.addMessage.bind(manager);
  t.mock.method(manager, 'addMessage', (...write: Parameters<typeof store>) => {
    if (disk.full) throw new Error('IO error: No space left on device (os error 28)');
    return store(...write);
  });
  const logged: string[] = [];
  t.mock.method(console, 'error', (...line: unknown[]) => { logged.push(line.join(' ')); });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const send = async () => {
    const answer = await incoming(f, 'work', 'm1', 'the first message', MENTION);
    assert.equal(answer.result.results[0].accepted, true);
    await dm(f, 'd1', 'the direct message');
    await incoming(f, 'work', 'm2', 'the last message', MENTION);
    await f.framework.runUntilIdle();
  };
  return { f, disk, logged, send };
}

test('messages and events that arrive on a full disk reach the agent, in order, once it has room', async (t) => {
  const { f, disk, send } = await onFullDisk(t);
  await send();
  t.mock.timers.tick(5_000); // a retry while the disk is still full keeps them waiting
  await f.framework.runUntilIdle();
  assert.equal(f.membrane.calls.length, 0, 'no turn starts for a message that is not stored');

  disk.full = false;
  t.mock.timers.tick(5_000);
  await f.framework.runUntilIdle();
  const arrived = stored(f).map(textOf).flatMap((text) => /the (first|direct|last) message/.exec(text)?.[1] ?? []);
  assert.deepEqual(arrived, ['first', 'direct', 'last']);
  assert.match(f.lastRequest(), /the last message/);
});

test('a stop while the disk is still full says how many messages it loses', async (t) => {
  const { f, logged, send } = await onFullDisk(t);
  await send();
  t.mock.timers.reset();
  await f.framework.stop();
  assert.ok(logged.some((line) => line.includes('this stop loses the 3 inbound message(s)')), logged.join('\n'));
});
