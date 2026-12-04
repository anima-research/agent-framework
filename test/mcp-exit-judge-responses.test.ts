import { describe, test, expect, mock } from 'bun:test';
import { EventEmitter } from 'node:events';

// Minimal offline mocks for @animalabs/membrane so inference-bounds, ReplyJudge,
// and McplServerConnection can be unit-tested cleanly without npm install.
class MockMembraneError extends Error {
  readonly type: string;
  readonly retryable: boolean;
  constructor(opts: { type: string; retryable: boolean; message: string }) {
    super(opts.message);
    this.name = 'MembraneError';
    this.type = opts.type;
    this.retryable = opts.retryable;
  }
}

mock.module('@animalabs/membrane', () => ({
  MembraneError: MockMembraneError,
  Membrane: class {},
  NativeFormatter: class {},
}));

mock.module('@animalabs/membrane/progress-bounds', () => ({
  PROGRESS_BOUNDS: { beforeContentMs: 150_000, betweenEventsMs: 150_000, thinkTokensPerSecond: 87 },
  resolveProgressBounds: (v: unknown) =>
    v && typeof v === 'object'
      ? { beforeContentMs: 150_000, betweenEventsMs: 150_000, thinkTokensPerSecond: 87, ...(v as object) }
      : { beforeContentMs: 150_000, betweenEventsMs: 150_000, thinkTokensPerSecond: 87 },
}));

const { isSubstantiveStreamEvent, withSubstantiveProgressBound } = await import('../src/inference-bounds.js');
const { ReplyJudge } = await import('../src/gate/reply-judge.js');
const { McplServerConnection } = await import('../src/mcpl/server-connection.js');

describe('issue #1042: unexpected MCP child exit is logged even with no pending requests', () => {
  test('logs disconnect details when transport closes unexpectedly while idle', () => {
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };

    try {
      const conn = new (McplServerConnection as unknown as new (id: string, caps: null, t: null) => InstanceType<typeof McplServerConnection>)(
        'stdio-idle-srv',
        null,
        null,
      );
      const fakeTransport = Object.assign(new EventEmitter(), {
        kind: 'stdio' as const,
        send: () => {},
        close: async () => {},
      });

      // Attach listeners using the connection's internal wiring method and mark connected.
      (conn as unknown as { closed: boolean }).closed = false;
      (conn as unknown as { setupLifecycle: (t: unknown) => void }).setupLifecycle(fakeTransport);

      // Simulate unexpected child exit with 0 pending requests.
      fakeTransport.emit('close', { code: 137, signal: 'SIGKILL', reason: 'child exited' });

      expect(errors.some((line) => line.includes('MCPL server "stdio-idle-srv" disconnected unexpectedly'))).toBe(true);
      expect(errors.some((line) => line.includes('code=137') && line.includes('signal=SIGKILL'))).toBe(true);
    } finally {
      console.error = origError;
    }
  });

  test('does not log unexpected disconnect when closed deliberately by host while idle', () => {
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };

    try {
      const conn = new (McplServerConnection as unknown as new (id: string, caps: null, t: null) => InstanceType<typeof McplServerConnection>)(
        'stdio-deliberate-srv',
        null,
        null,
      );
      const fakeTransport = Object.assign(new EventEmitter(), {
        kind: 'stdio' as const,
        send: () => {},
        close: async () => {},
      });

      (conn as unknown as { closed: boolean }).closed = false;
      (conn as unknown as { setupLifecycle: (t: unknown) => void }).setupLifecycle(fakeTransport);
      (conn as unknown as { hostCloseRequested: boolean }).hostCloseRequested = true;
      fakeTransport.emit('close', { code: 0, signal: null, reason: 'closed by host' });

      expect(errors.some((line) => line.includes('disconnected unexpectedly'))).toBe(false);
    } finally {
      console.error = origError;
    }
  });
});

describe('issue #1012: ReplyJudge optional promptCaching config', () => {
  const makeDeps = (options?: { promptCaching?: boolean }) => ({
    membraneFor: () => ({ complete: async () => ({ content: [] }) }) as never,
    chooseAgent: () => 'agent-1',
    preview: async () => ({
      messages: [
        { participant: 'alice', content: [{ type: 'text', text: 'hello there '.repeat(400) }] },
        { participant: 'bob', content: [{ type: 'text', text: 'world '.repeat(400) }] },
      ],
    }) as never,
    recordUsage: () => {},
    upcomingWakes: () => [],
    failedLastTurn: () => null,
    options,
  });

  const makeRequest = () => ({
    agentNames: ['agent-1'],
    rule: { id: 'r1', description: 'test', judgePrompt: 'Should we reply?' },
    events: [
      { eventType: 'chat', channel: 'general', authorId: 'alice', addressed: false, content: 'hi', at: Date.now() },
    ],
    signal: new AbortController().signal,
  }) as never;

  test('defaults promptCaching to true for backward compatibility', async () => {
    const judge = new ReplyJudge(makeDeps());
    const built = await judge.buildRequest(makeRequest());
    expect(built.request.promptCaching).toBe(true);
    expect(built.request.cacheTtl).toBe('5m');
  });

  test('honors promptCaching: false and omits cache breakpoints and cacheTtl', async () => {
    const judge = new ReplyJudge(makeDeps({ promptCaching: false }));
    const built = await judge.buildRequest(makeRequest());
    expect(built.request.promptCaching).toBe(false);
    expect('cacheTtl' in built.request).toBe(false);
    const hasBreakpoint = built.request.messages.some(
      (m) => (m as { cacheBreakpoint?: boolean }).cacheBreakpoint === true,
    );
    expect(hasBreakpoint).toBe(false);
  });
});

describe('issue #980: OpenAI Responses contentless ping events do not reset idle progress deadline', () => {
  test('isSubstantiveStreamEvent distinguishes real deltas from empty pings/keepalives', () => {
    expect(isSubstantiveStreamEvent({ type: 'tokens', content: 'hello' })).toBe(true);
    expect(isSubstantiveStreamEvent({ type: 'tokens', content: '' })).toBe(false);
    expect(isSubstantiveStreamEvent({ type: 'ping' })).toBe(false);
    expect(isSubstantiveStreamEvent({ type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } })).toBe(false);
    expect(isSubstantiveStreamEvent({ type: 'block', event: { block: { type: 'text', text: '' } } })).toBe(false);
    expect(isSubstantiveStreamEvent({ type: 'block', event: { block: { type: 'text', text: 'hi' } } })).toBe(true);
    expect(isSubstantiveStreamEvent({ type: 'tool-calls', calls: [] })).toBe(true);
    expect(isSubstantiveStreamEvent({ type: 'complete' })).toBe(true);
  });

  test('infinite contentless pings expire the progress deadline and cancel the stream', async () => {
    let cancelled = false;
    async function* pingingStream() {
      while (!cancelled) {
        await new Promise((r) => setTimeout(r, 15));
        yield { type: 'tokens', content: '' };
        yield { type: 'ping' };
      }
    }

    const received: Array<{ type: string; reason?: string; message?: string }> = [];
    for await (const ev of withSubstantiveProgressBound(pingingStream(), 75, () => {
      cancelled = true;
    })) {
      received.push(ev as { type: string; reason?: string; message?: string });
    }

    expect(cancelled).toBe(true);
    const last = received[received.length - 1];
    expect(last?.type).toBe('aborted');
    expect(last?.reason).toBe('timeout');
    expect(last?.message).toContain('only contentless events received');
  });

  test('substantive deltas reset the progress deadline so active streams complete cleanly', async () => {
    let cancelled = false;
    async function* activeStream() {
      for (const word of ['one', 'two', 'three', 'four']) {
        await new Promise((r) => setTimeout(r, 35));
        yield { type: 'tokens', content: word };
      }
      yield { type: 'complete' };
    }

    const received: Array<{ type: string; content?: string }> = [];
    // Total runtime ~140ms > timeoutMs (80ms), but each substantive chunk arrives within 35ms < 80ms.
    for await (const ev of withSubstantiveProgressBound(activeStream(), 80, () => {
      cancelled = true;
    })) {
      received.push(ev as { type: string; content?: string });
    }

    expect(cancelled).toBe(false);
    expect(received.map((e) => e.type)).toEqual(['tokens', 'tokens', 'tokens', 'tokens', 'complete']);
  });
});
