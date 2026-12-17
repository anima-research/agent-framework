/**
 * External content marking (FrameworkConfig.externalContent).
 *
 * A host names the MCPL servers whose inbound traffic is outside content:
 * text a third party wrote, which the agent should read as quoted material
 * rather than as its host or operator speaking. Each such channel message or
 * push body is stored wrapped in a block with a fresh random nonce per
 * message:
 *
 *   <<external src="chat:#general" from="name(id)" signed="no" n="7f3a9c1e">>
 *   ...body...
 *   <</external n="7f3a9c1e">>
 *
 * The attributes come from host-side facts only (the server id, the channel,
 * the author the server reported), never from the body. Inside the block a
 * marker (`<<external`, `<</external`) loses its `<<`, and a line matching the
 * host's `hostLinePattern` gets a leading `\`, so a body can't close its own
 * block or open like one of the host's own lines. The author line the
 * framework writes in front of a channel message is inside the block, so it
 * is escaped too. The framework's own notice openings are already marked in
 * supplied text (supplied-text.ts).
 *
 * Marking happens where a body is stored, after admission: the wake gate,
 * the coalescer and a body's digest read the body as the server sent it.
 *
 * Optional limits ride the same door. `cap`: a body over `maxChars` arrives
 * as its first `previewChars` and the path of the full text in the agent's
 * workspace. `flood`: past `maxMessages` messages or `maxChars` characters
 * from one sender within `windowMs`, a message is kept in a workspace file
 * instead; the first of a run is stored as one short line that doesn't wake
 * the agent, the rest store nothing, and the sender's next message that gets
 * through says how many were held. A message addressed to the agent (a
 * mention, a reply, a DM) is never held. Flood counts are kept in memory: a
 * restart starts them over.
 *
 * This is marking, not a sandbox: it tells the model where outside text
 * starts and ends; it doesn't stop a model from following what's inside.
 */
import { randomBytes, createHash } from 'node:crypto';
import type { ContentBlock } from '@animalabs/membrane';
import { oneLine } from './supplied-text.js';
import type { ToolResult } from './types/index.js';

/** What the host knows about an inbound message, as the exemption hooks see it. */
export interface ExternalMessage {
  serverId: string;
  /** The channel name or id, else the push's feature set. */
  where: string;
  authorId?: string;
  authorName?: string;
  tags?: string[];
}

export interface ExternalContentConfig {
  /** Server ids whose channel messages, pushes, `channel_open` backscroll and context injections are external.
   *  Their tool results are not, unless the server is in `toolServers` too. */
  sources: string[];
  /** The name shown in `src` for a server id (default: the id itself). */
  labels?: Record<string, string>;
  /** Server ids whose `from` the server itself verifies: shown as `signed="yes"`. */
  signed?: string[];
  /** A line of a body matching this (after leading whitespace and invisible characters) gets a leading `\`.
   *  Its own flags are kept; it is matched at each line start. */
  hostLinePattern?: RegExp;
  /** A message this returns true for passes untouched: no marking, cap or flood hold. */
  exempt?: (message: ExternalMessage) => boolean;
  /** Bodies over `maxChars` (default 8000) become a `previewChars` (default 3000) preview and a workspace path. Off unless set. */
  cap?: { maxChars?: number; previewChars?: number };
  /** Per-sender flood hold (defaults: 30 messages or 60,000 chars per 10 minutes). Off unless set. */
  flood?: { windowMs?: number; maxMessages?: number; maxChars?: number; exempt?: (message: ExternalMessage) => boolean };
  /** Results of model-issued tool calls on these server ids get the size cap (`cap`'s, or its defaults); a script's
   *  calls don't. The framework's own `toolResultInlineMaxChars` still applies after it. */
  capToolResults?: string[];
  /**
   * Results of tools on these server ids (a browser, a web fetch, a chat server's history tool) are marked
   * external too, as `src="server:tool" signed="no"`, error results included: the agent asked for them, but a
   * third party wrote what they bring back. The result is marked as the model reads it; `structuredContent` a
   * script receives passes as it is.
   */
  toolServers?: string[];
}

/** Saves a text the agent may open later; returns the path the agent reads it at, or null. */
export type ExternalContentSaver = (name: string, text: string) => string | null;

/** What to store for an inbound body: its content and whether it may wake the agent; null stores nothing. */
export type ExternalAdmission = { content: ContentBlock[]; wake: boolean } | null;

const DEFAULT_CAP = { maxChars: 8000, previewChars: 3000 };
/** At most this many held messages a run keeps, each at most the cap's size. */
const HELD_KEPT = 500;
/** Invisible characters a host line may be led by and still read as one. */
const LEAD = '[\\s\\p{Cf}\\p{Default_Ignorable_Code_Point}]*';
const LEAD_NO_UNICODE = '[\\s\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0]*';

const attr = (s: string) => oneLine(s).replace(/["<>]/g, (c) => ({ '"': "'", '<': '‹', '>': '›' })[c]!).slice(0, 120);
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'x';
const textOf = (blocks: readonly { type?: string; text?: string }[]) => blocks.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
const textChars = (blocks: readonly { type?: string; text?: string }[]) => blocks.reduce((n, b) => n + (b?.type === 'text' ? (b.text ?? '').length : 0), 0);
const isBlocks = (data: unknown): data is ContentBlock[] =>
  Array.isArray(data) && data.length > 0 && data.every((b) => typeof (b as { type?: unknown } | null)?.type === 'string');
const isAddressed = (tags?: readonly string[]) => !!tags?.some((t) => t === 'chat:addressed' || t === 'chat:mention' || t === 'chat:reply' || t === 'chat:dm');

interface Sender {
  /** Times and sizes of the messages let through in the window (never more than maxMessages). */
  times: number[];
  sizes: number[];
  chars: number;
  last: number;
  /** The current run of held messages, while it lasts. */
  run?: { held: number; path: string | null; name: string; records: string[] };
}

export class ExternalContent {
  private readonly sources: Set<string>;
  private readonly signed: Set<string>;
  private readonly capTools: Set<string>;
  private readonly markTools: Set<string>;
  private readonly hostLine?: RegExp;
  private readonly cap?: { maxChars: number; previewChars: number };
  private readonly toolCap: { maxChars: number; previewChars: number };
  private readonly flood?: { windowMs: number; maxMessages: number; maxChars: number };
  private readonly senders = new Map<string, Sender>();
  private lastSweep = 0;

  constructor(
    private readonly config: ExternalContentConfig,
    private readonly save: ExternalContentSaver = () => null,
    private readonly now: () => number = Date.now,
  ) {
    this.sources = new Set(config.sources);
    this.signed = new Set(config.signed ?? []);
    this.capTools = new Set(config.capToolResults ?? []);
    this.markTools = new Set(config.toolServers ?? []);
    if (config.hostLinePattern) {
      const p = config.hostLinePattern;
      const own = p.flags.replace(/[gy]/g, '');
      // The host's pattern sits in a lookahead, so its groups capture nothing that's replaced.
      const at = (lead: string, flags: string) => new RegExp(`^(${lead})(?=(?:${p.source}))`, [...new Set(`${flags}gm`)].join(''));
      try {
        this.hostLine = at(LEAD, /[uv]/.test(own) ? own : `${own}u`);
      } catch {
        // A pattern that isn't valid in Unicode mode is matched without it, past the common invisible characters.
        this.hostLine = at(LEAD_NO_UNICODE, own);
      }
    }
    if (config.cap) this.cap = { maxChars: config.cap.maxChars ?? DEFAULT_CAP.maxChars, previewChars: config.cap.previewChars ?? DEFAULT_CAP.previewChars };
    this.toolCap = this.cap ?? DEFAULT_CAP;
    if (config.flood) {
      const f = config.flood;
      this.flood = { windowMs: f.windowMs ?? 600_000, maxMessages: f.maxMessages ?? 30, maxChars: f.maxChars ?? 60_000 };
    }
  }

  /** Whether `serverId` is a source. */
  isSource(serverId: string): boolean {
    return this.sources.has(serverId);
  }

  /** Escape a body's markers and host-looking lines. */
  escape(text: string): string {
    const t = text.replace(/<<(\/?)external/gi, '‹‹$1external');
    return this.hostLine ? t.replace(this.hostLine, '$1\\') : t;
  }

  /**
   * What to store for an inbound body from `message.serverId`: marked and
   * capped, or, in a flood, held. `countFlood: false` marks and caps only
   * (a coalesced subject, which the coalescer already folds into one row).
   */
  admit(message: ExternalMessage, content: ContentBlock[], countFlood = true): ExternalAdmission {
    if (!this.sources.has(message.serverId) || this.config.exempt?.(message)) return { content, wake: true };
    const src = this.srcOf(message);
    const from = this.fromOf(message);
    let before: ContentBlock[] = [];
    if (countFlood && this.flood && !isAddressed(message.tags) && !this.config.flood?.exempt?.(message)) {
      const key = `${message.serverId}|${message.authorId || message.authorName || message.where}`;
      // A long body counts at its capped size: one long body is the cap's business, not a flood.
      const chars = Math.min(textChars(content), (this.cap ?? DEFAULT_CAP).maxChars);
      const sender = this.sender(key);
      if (this.overFlood(sender, chars)) return this.hold(sender, key, src, from, message.serverId, content);
      this.count(sender, chars);
      if (sender.run) {
        const { held, path } = sender.run;
        sender.run = undefined;
        before = [{ type: 'text', text: `[${held} message${held === 1 ? '' : 's'} from ${from ?? 'this sender'} before this one ` +
          `${held === 1 ? 'was' : 'were'} held, without waking you, because they came too fast${path ? `; they are at ${path}` : ''}.]` }];
      }
    }
    return { content: [...before, ...this.wrap(src, from, message.serverId, this.capBlocks(content, src, this.cap))], wake: true };
  }

  /** A body from a source marked and capped, with no flood accounting: a channel's backscroll or a context injection. */
  mark(message: ExternalMessage, content: ContentBlock[]): ContentBlock[] {
    if (!this.sources.has(message.serverId) || this.config.exempt?.(message)) return content;
    const src = this.srcOf(message);
    return this.wrap(src, this.fromOf(message), message.serverId, this.capBlocks(content, src, this.cap));
  }

  /**
   * A tool result as the model reads it: from a `capToolResults` server its
   * text capped (unless `capped` is false, as for a script's call; an error
   * isn't capped), from a `toolServers` server marked external; anything
   * else as it came.
   */
  toolResult(serverId: string, callName: string, result: ToolResult, capped = true): ToolResult {
    const cap = capped && this.capTools.has(serverId) && !result.isError;
    const mark = this.markTools.has(serverId);
    if (!cap && !mark) return result;
    const src = `${serverId}:${callName}`;
    const out: ToolResult = { ...result };
    if (typeof out.data === 'string' && out.data !== '') {
      let text = out.data;
      if (cap) text = textOf(this.capBlocks([{ type: 'text', text }], `${serverId}-${callName}`, this.toolCap));
      if (mark) text = this.wrapText(src, undefined, serverId, text);
      out.data = text;
    } else if (isBlocks(out.data)) {
      let blocks = out.data;
      if (cap) blocks = this.capBlocks(blocks, `${serverId}-${callName}`, this.toolCap);
      if (mark) blocks = this.wrap(src, undefined, serverId, blocks);
      out.data = blocks;
    }
    if (mark && typeof out.error === 'string' && out.error !== '') out.error = this.wrapText(src, undefined, serverId, out.error);
    return out;
  }

  private srcOf(message: ExternalMessage): string {
    return `${this.config.labels?.[message.serverId] ?? message.serverId}:${message.where}`;
  }

  private fromOf(message: ExternalMessage): string | undefined {
    return message.authorName ? `${message.authorName}(${message.authorId ?? ''})` : message.authorId;
  }

  private opening(src: string, from: string | undefined, serverId: string): { open: string; close: string } {
    const n = randomBytes(4).toString('hex');
    return {
      open: `<<external src="${attr(src)}"${from ? ` from="${attr(from)}"` : ''} signed="${this.signed.has(serverId) ? 'yes' : 'no'}" n="${n}">>`,
      close: `<</external n="${n}">>`,
    };
  }

  private wrap(src: string, from: string | undefined, serverId: string, content: ContentBlock[]): ContentBlock[] {
    const { open, close } = this.opening(src, from, serverId);
    const body = content.map((b) => {
      if (b.type === 'text') return { ...b, text: this.escape(b.text) };
      // An embedded resource's text is shown as text.
      const embedded = b as unknown as { type: string; resource?: Record<string, unknown> };
      if (embedded.type === 'resource' && typeof embedded.resource?.text === 'string') {
        return { ...embedded, resource: { ...embedded.resource, text: this.escape(embedded.resource.text) } } as unknown as ContentBlock;
      }
      return b;
    });
    return [{ type: 'text', text: open }, ...body, { type: 'text', text: close }] as ContentBlock[];
  }

  private wrapText(src: string, from: string | undefined, serverId: string, text: string): string {
    const { open, close } = this.opening(src, from, serverId);
    return `${open}\n${this.escape(text)}\n${close}`;
  }

  /** Over the cap, the text blocks become one preview block (non-text blocks kept after it). */
  private capBlocks<B extends { type?: string; text?: string }>(blocks: B[], src: string, cap?: { maxChars: number; previewChars: number }): B[] {
    if (!cap || textChars(blocks) <= cap.maxChars) return blocks;
    const text = textOf(blocks);
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 10);
    const path = this.save(`full/${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${safe(src)}-${hash}.txt`, text);
    const preview = `${text.slice(0, cap.previewChars)}\n[… ${text.length} chars in all; only the first ${cap.previewChars} shown here. ` +
      (path ? `The full text is at ${path}.]` : 'The rest could not be saved: there is no workspace to keep it in.]');
    return [{ type: 'text', text: preview } as B, ...blocks.filter((b) => b?.type !== 'text')];
  }

  private sender(key: string): Sender {
    const now = this.now(), windowMs = this.flood!.windowMs;
    // Senders quiet for a whole window are forgotten, at most once a window;
    // one with a held run, so its next message can still report it, only
    // after ten.
    if (now - this.lastSweep >= windowMs) {
      this.lastSweep = now;
      for (const [k, s] of this.senders) if (now - s.last >= (s.run ? 10 * windowMs : windowMs)) this.senders.delete(k);
    }
    let sender = this.senders.get(key);
    if (!sender) this.senders.set(key, sender = { times: [], sizes: [], chars: 0, last: now });
    sender.last = now;
    while (sender.times.length > 0 && now - sender.times[0]! >= windowMs) {
      sender.times.shift();
      sender.chars -= sender.sizes.shift()!;
    }
    return sender;
  }

  private overFlood(sender: Sender, chars: number): boolean {
    const f = this.flood!;
    return sender.times.length >= f.maxMessages || sender.chars + chars > f.maxChars;
  }

  /** Only messages let through count, so the hold caps a sender's rate rather than latching while it keeps talking. */
  private count(sender: Sender, chars: number): void {
    sender.times.push(this.now());
    sender.sizes.push(chars);
    sender.chars += chars;
  }

  private hold(sender: Sender, key: string, src: string, from: string | undefined, serverId: string, content: ContentBlock[]): ExternalAdmission {
    const first = !sender.run;
    const run = sender.run ??= { held: 0, path: null, name: `held/${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${safe(key)}.jsonl`, records: [] };
    run.held++;
    if (run.records.length < HELD_KEPT) {
      const text = textOf(content).slice(0, (this.cap ?? DEFAULT_CAP).maxChars);
      run.records.push(JSON.stringify({ at: new Date(this.now()).toISOString(), src, from, text }));
      run.path = this.save(run.name, run.records.join('\n') + '\n');
    }
    if (!first) return null;
    const f = this.flood!;
    const line = `Messages from this sender are coming faster than ${f.maxMessages} or ${f.maxChars} chars in ` +
      `${Math.round(f.windowMs / 60_000)} min: this one and the next are held, without waking you, ` +
      `${run.path ? `at ${run.path}` : 'and could not be saved'}. Its next message that gets through says how many.`;
    return { content: this.wrap(src, from, serverId, [{ type: 'text', text: line }]), wake: false };
  }
}
