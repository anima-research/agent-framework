/**
 * Streamed tool input (MCPL RFC-017): one string argument of a tool call,
 * sent to the tool's own server while the model is still writing the call.
 *
 * A server asks for it twice over: the capability `toolInput.streaming`, and
 * on each tool that takes it `_meta["mcpl/streamInput"]`, naming one
 * top-level string argument. The host then sends `tools/input/chunk`
 * notifications with that argument's text as it arrives (the one that
 * completes the argument says `last`), and ends every stream it started
 * exactly once: with the call itself, a `tools/call` whose
 * `_meta["mcpl/toolCallId"]` is the chunks' `toolCallId`, or with
 * `tools/input/abort` when no such call is coming (the attempt was discarded
 * or refused, the response ended without it, the host didn't run it).
 *
 * Chunks are speculative: they go out before the call exists, so before
 * anything that judges a whole call can. What the host does know by then it
 * applies first (the tool is one this agent may call on a server that is
 * serving). The call's own arguments stay authoritative.
 */

export const TOOL_INPUT_STREAMING = 'toolInput.streaming';
/** On a tool definition: the top-level string argument the server takes as it streams. */
export const STREAM_INPUT_META_KEY = 'mcpl/streamInput';
/** On a `tools/call` request: the `toolCallId` of the chunks that preceded it. */
export const TOOL_CALL_ID_META_KEY = 'mcpl/toolCallId';

/** `tools/input/chunk` params (Host → Server, Notification). */
export interface ToolInputChunkParams {
  toolCallId: string;
  /** The server's own name for the tool. */
  name: string;
  /** 0-based, per call. */
  index: number;
  argument: string;
  /** The argument's next text, decoded. Deltas joined in `index` order are a prefix of its final value. */
  delta: string;
  /** The argument's value is complete with this chunk (whose `delta` may then be empty). The call is still to come. */
  last?: true;
  /** On index 0: the call's other top-level arguments that were complete before this one began. */
  arguments?: Record<string, unknown>;
}

/** `tools/input/abort` params (Host → Server, Notification). */
export interface ToolInputAbortParams {
  toolCallId: string;
  name: string;
}

/** The server's declaration on a tool definition, or undefined when it makes none (or a malformed one). */
export function parseStreamInput(meta: unknown): string | undefined {
  const value = (meta as Record<string, unknown> | null | undefined)?.[STREAM_INPUT_META_KEY];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// ============================================================================
// The argument, out of the call's JSON as it arrives
// ============================================================================

const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/**
 * Reads a tool call's arguments, a JSON object arriving in arbitrary
 * fragments, and gives back the decoded text of one top-level string member
 * as it comes. Members that finished before that one began are kept in
 * `before`. JSON it can't follow ends it quietly: nothing more comes out, and
 * the call's parsed arguments say what the model meant.
 */
export class ArgumentTextStream {
  /** Top-level members complete before the argument's value began. */
  readonly before: Record<string, unknown> = {};
  /** The argument's string value has begun. */
  started = false;
  /** The argument's string value is complete. */
  ended = false;

  private state: 'open' | 'key' | 'colon' | 'value' | 'text' | 'raw' | 'comma' | 'done' = 'open';
  private key = '';
  private raw = '';
  private rawString = false;
  private rawDepth = 0;
  private escape = '';
  /** A high surrogate held until its pair arrives, so no delta ends inside a character. */
  private held = '';

  constructor(private readonly argument: string) {}

  /** The argument's text this fragment added ('' when none). */
  feed(fragment: string): string {
    let out = this.held;
    this.held = '';
    for (let i = 0; i < fragment.length && this.state !== 'done'; i++) {
      const ch = fragment[i]!;
      switch (this.state) {
        case 'open':
          if (ch === '{') this.state = 'comma';
          else if (!isSpace(ch)) this.state = 'done';
          break;
        case 'comma':
          // Between members: a key's opening quote, or the object's end.
          if (ch === '"') { this.state = 'key'; this.raw = '"'; this.escape = ''; }
          else if (ch === '}') this.state = 'done';
          else if (ch !== ',' && !isSpace(ch)) this.state = 'done';
          break;
        case 'key':
          this.raw += ch;
          if (this.escape) this.escape = '';
          else if (ch === '\\') this.escape = ch;
          else if (ch === '"') {
            const key = parse(this.raw);
            if (typeof key !== 'string') { this.state = 'done'; break; }
            this.key = key;
            this.state = 'colon';
          }
          break;
        case 'colon':
          if (ch === ':') this.state = 'value';
          else if (!isSpace(ch)) this.state = 'done';
          break;
        case 'value':
          if (isSpace(ch)) break;
          if (ch === '"' && this.key === this.argument && !this.started) {
            this.started = true;
            this.state = 'text';
            this.escape = '';
            break;
          }
          this.state = 'raw';
          this.raw = '';
          this.rawString = false;
          this.rawDepth = 0;
          this.escape = '';
          i--;
          break;
        case 'text':
          if (this.escape) {
            this.escape += ch;
            const decoded = decodeEscape(this.escape);
            if (decoded === null) { this.state = 'done'; break; }
            if (decoded !== undefined) { out += decoded; this.escape = ''; }
          } else if (ch === '\\') this.escape = ch;
          else if (ch === '"') { this.ended = true; this.state = 'comma'; }
          else out += ch;
          break;
        case 'raw': {
          // A value that isn't the argument: kept whole, to parse at its end.
          if (this.rawString) {
            this.raw += ch;
            if (this.escape) this.escape = '';
            else if (ch === '\\') this.escape = ch;
            else if (ch === '"') {
              this.rawString = false;
              if (this.rawDepth === 0) this.endRaw();
            }
            break;
          }
          if (ch === '"') { this.rawString = true; this.raw += ch; break; }
          if (ch === '{' || ch === '[') { this.rawDepth++; this.raw += ch; break; }
          if (ch === '}' || ch === ']') {
            if (this.rawDepth === 0) { this.endRaw(); i--; break; }
            this.raw += ch;
            if (--this.rawDepth === 0) this.endRaw();
            break;
          }
          if (this.rawDepth === 0 && (ch === ',' || isSpace(ch))) { this.endRaw(); i--; break; }
          this.raw += ch;
          break;
        }
      }
    }
    if (this.state === 'text' && out && isHighSurrogate(out.charCodeAt(out.length - 1))) {
      this.held = out.slice(-1);
      out = out.slice(0, -1);
    }
    return out;
  }

  private endRaw(): void {
    const value = parse(this.raw);
    if (value === undefined) { this.state = 'done'; return; }
    if (!this.started && this.key !== this.argument) this.before[this.key] = value;
    this.state = 'comma';
  }
}

const isSpace = (ch: string): boolean => ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The character an escape stands for; undefined while it is incomplete, null when it is none. */
function decodeEscape(escape: string): string | null | undefined {
  if (escape.length < 2) return undefined;
  if (escape[1] !== 'u') return ESCAPES[escape[1]!] ?? null;
  if (escape.length < 6) return undefined;
  const hex = escape.slice(2);
  return /^[0-9a-fA-F]{4}$/.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : null;
}

// ============================================================================
// The streams a host has open
// ============================================================================

/** The connection a call's input streams to: the tool's own server. */
export interface ToolInputTarget {
  /** Counts the connection's transport sessions: a reconnect starts
   *  another, which has seen nothing of a stream begun on the one before. */
  readonly transportEpoch: number;
  sendToolInputChunk(params: ToolInputChunkParams): void;
  sendToolInputAbort(params: ToolInputAbortParams): void;
}

/** Where one tool's input may stream. */
export interface ToolInputRoute {
  target: ToolInputTarget;
  /** The server's own name for the tool. */
  name: string;
  argument: string;
}

interface OpenStream {
  scope: string;
  /** null: this call's input doesn't stream. */
  route: ToolInputRoute | null;
  /** The target's transport session the stream began on. */
  epoch: number;
  text: ArgumentTextStream | null;
  sent: number;
  /** The chunk that completes the argument has gone. */
  complete: boolean;
}

/**
 * The calls being written whose input is streaming. Every stream that sent a
 * chunk ends once: `claim` when its `tools/call` is about to go to the same
 * connection, `abort` otherwise.
 */
export class ToolInputStreams {
  private readonly open = new Map<string, OpenStream>();

  /**
   * @param resolve where a tool's input may stream for this agent, by the
   *   name the model calls it by; null when it doesn't stream. Asked at
   *   each fragment until the argument is complete: what let a stream begin
   *   (the agent's permission, the server's grant, its session) can be
   *   withdrawn while the text is still being written.
   */
  constructor(private readonly resolve: (agentName: string, toolName: string) => ToolInputRoute | null) {}

  /**
   * A fragment of the arguments of a call the model is writing.
   * @param scope the inference the call belongs to, for `abortAll`
   * @param allowed false keeps this call's input from streaming at all (the
   *   round may yet be discarded unseen)
   */
  fragment(agentName: string, scope: string, callId: string, toolName: string, fragment: string, allowed = true): void {
    const key = keyOf(agentName, callId);
    let stream = this.open.get(key);
    if (!stream) {
      const route = allowed ? this.resolve(agentName, toolName) : null;
      stream = { scope, route, epoch: route?.target.transportEpoch ?? 0, text: route ? new ArgumentTextStream(route.argument) : null, sent: 0, complete: false };
      this.open.set(key, stream);
    } else if (stream.complete) {
      return; // the argument has all gone: there is nothing left to withdraw, and the call ends the stream
    } else if (stream.route) {
      const was = stream.route;
      const now = this.resolve(agentName, toolName);
      if (!now || now.target !== was.target || now.argument !== was.argument || !this.sameSession(stream)) {
        // Withdrawn while the call was being written: nothing more goes
        // out, the session that got the chunks is told, and the call, if it
        // is still sent, is an ordinary one.
        this.end(callId, stream);
        stream.route = null;
      }
    }
    if (!stream.route || !stream.text) return;
    const delta = stream.text.feed(fragment);
    // The argument's end is told on its own when its closing quote comes
    // after its last text, but only for a stream that has begun: an empty
    // argument begins none.
    const last = stream.text.ended && (delta !== '' || stream.sent > 0);
    if (!delta && !last) return;
    if (last) stream.complete = true;
    const first = stream.sent === 0;
    const chunk: ToolInputChunkParams = {
      toolCallId: callId,
      name: stream.route.name,
      index: stream.sent++,
      argument: stream.route.argument,
      delta,
      ...(last ? { last: true } : {}),
      ...(first ? { arguments: { ...stream.text.before } } : {}),
    };
    // Best-effort, as every notification to a server is: a write that fails
    // never disturbs the turn.
    try {
      stream.route.target.sendToolInputChunk(chunk);
    } catch { /* the connection is going; its close ends the stream there */ }
  }

  /** The connection is still in the transport session the stream began on. */
  private sameSession(stream: OpenStream): boolean {
    return stream.route !== null && stream.route.target.transportEpoch === stream.epoch;
  }

  /** Tell the session that got a stream's chunks that no call is coming.
   *  One a reconnect replaced never saw the stream, and is told nothing. */
  private end(callId: string, stream: OpenStream): void {
    if (!stream.route || stream.sent === 0 || !this.sameSession(stream)) return;
    try {
      stream.route.target.sendToolInputAbort({ toolCallId: callId, name: stream.route.name });
    } catch { /* as above */ }
  }

  /**
   * The call is about to be sent to `target` as a `tools/call`. True when
   * chunks of it went there: the request then carries the call's id, and is
   * the stream's end.
   */
  claim(agentName: string, callId: string, target: ToolInputTarget): boolean {
    const key = keyOf(agentName, callId);
    const stream = this.open.get(key);
    if (!stream?.route || stream.sent === 0) return false;
    if (stream.route.target !== target || !this.sameSession(stream)) return false;
    this.open.delete(key);
    return true;
  }

  /** No `tools/call` for this call is going to the connection its chunks went to. */
  abort(agentName: string, callId: string): void {
    const key = keyOf(agentName, callId);
    const stream = this.open.get(key);
    if (!stream) return;
    this.open.delete(key);
    this.end(callId, stream);
  }

  /** Every call of this agent's inference still being written: none of them is coming. */
  abortAll(agentName: string, scope: string): void {
    const prefix = keyOf(agentName, '');
    for (const [key, stream] of [...this.open]) {
      if (key.startsWith(prefix) && stream.scope === scope) this.abort(agentName, key.slice(prefix.length));
    }
  }
}

const keyOf = (agentName: string, callId: string): string => `${agentName}\u0000${callId}`;
