import { test } from 'node:test';
import assert from 'node:assert';
import { DiscordModule } from '../src/modules/discord/index.js';

test('the typing cap is a duration: a wall clock stepped forward does not stop a live typing loop', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let typed = 0;
  const client = { sendTyping: async () => { typed++; } } as unknown as ConstructorParameters<typeof DiscordModule>[0];
  const mod = new DiscordModule(client, { token: 'test-token' } as never);
  const m = mod as unknown as { replyContexts: Map<string, unknown>; typingLoops: Map<string, unknown>; startTypingLoop(a: string): void; stopTypingLoop(a: string): void };
  m.replyContexts.set('default', { channelId: 'c1' });
  const realNow = Date.now;
  try {
    m.startTypingLoop('agent');
    assert.strictEqual(typed, 1, 'the first typing goes at once');
    // An NTP step of an hour: on the wall clock the cap would have passed at the next refresh, and the loop stopped.
    Date.now = () => realNow() + 3_600_000;
    t.mock.timers.tick(60_000);
    assert.ok(m.typingLoops.has('agent'), 'the loop goes on');
    assert.ok(typed >= 2, `typing refreshed (${typed})`);
  } finally {
    Date.now = realNow;
    m.stopTypingLoop('agent');
    t.mock.timers.reset();
  }
});
