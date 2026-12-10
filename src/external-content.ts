/**
 * External content marking (FrameworkConfig.externalContent).
 *
 * A host names the MCPL servers whose inbound traffic is outside content:
 * text a third party wrote, which the agent should read as quoted material
 * rather than as its host or operator speaking. Each such channel message or
 * push body is wrapped in a block with a fresh random nonce per message:
 *
 *   <<external src="chat:#general" from="name(id)" signed="no" n="7f3a9c1e">>
 *   ...body...
 *   <</external n="7f3a9c1e">>
 *
 * The attributes come from host-side facts only (the server id, the channel,
 * the author the server reported), never from the body. Inside the body a
 * marker (`<<external`, `<</external`) loses its `<<`, and a line matching the
 * host's `hostLinePattern` gets a leading `\`, so a body can't close its own
 * block or open like one of the host's own lines. The framework's own notice
 * openings are already marked in supplied text (supplied-text.ts).
 *
 * Two optional limits ride the same door. `cap`: a body over `maxChars`
 * arrives as its first `previewChars` and the path of the full text, written
 * under `spillDir`. `flood`: past `maxMessages` messages or `maxChars`
 * characters from one sender within `windowMs`, a message is appended to a
 * file under `spillDir` and arrives as one short "held" line that doesn't
 * wake the agent. Flood counts are kept in memory: a restart starts them
 * over.
 *
 * This is marking, not a sandbox: it tells the model where outside text
 * starts and ends; it doesn't stop a model from following what's inside.
 */
import { randomBytes, createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';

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
  /** Server ids whose channel messages and pushes are external. */
  sources: string[];
  /** The name shown in `src` for a server id (default: the id itself). */
  labels?: Record<string, string>;
  /** Server ids whose `from` the server itself verifies: shown as `signed="yes"`. */
  signed?: string[];
  /** A line of a body matching this (after leading whitespace) gets a leading `\`. */
  hostLinePattern?: RegExp;
  /** A message this returns true for passes untouched: no marking, cap or flood hold. */
  exempt?: (message: ExternalMessage) => boolean;
  /** Bodies over `maxChars` (default 8000) become a `previewChars` (default 3000) preview and a path. Off unless set. */
  cap?: { maxChars?: number; previewChars?: number };
  /** Per-sender flood hold (defaults: 30 messages or 60,000 chars per 10 minutes). Off unless set. */
  flood?: { windowMs?: number; maxMessages?: number; maxChars?: number; exempt?: (message: ExternalMessage) => boolean };
  /** Results of tools on these server ids get the size cap too (the agent asked for them, so no flood hold). */
  capToolResults?: string[];
  /**
   * Results of tools on these server ids (a browser, a web fetch) are marked external too, as
   * `src="server:tool" signed="no"`, error results included: the agent asked for them, but a third party
   * wrote what they bring back. Only the result's content blocks are marked; `structuredContent` passes as it is.
   */
  toolServers?: string[];
  /** Directory for full texts and held messages. Required with `cap` or `flood`. */
  spillDir?: string;
}

export interface Admitted {
  content: ContentBlock[];
  /** The body went to disk and only a held line comes in: don't wake the agent for it. */
  held: boolean;
}

const attr = (s: string) => s.replace(/["<>\n\r]/g, (c) => ({ '"': "'", '<': '‹', '>': '›', '\n': ' ', '\r': ' ' })[c]!).slice(0, 120);
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'x';
const textOf = (blocks: readonly { type?: string; text?: string }[]) => blocks.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
const textChars = (blocks: readonly { type?: string; text?: string }[]) => blocks.reduce((n, b) => n + (b?.type === 'text' ? (b.text ?? '').length : 0), 0);

export class ExternalContent {
  private readonly sources: Set<string>;
  private readonly signed: Set<string>;
  private readonly capTools: Set<string>;
  private readonly markTools: Set<string>;
  private readonly hostLine?: RegExp;
  private readonly cap?: { maxChars: number; previewChars: number };
  private readonly flood?: { windowMs: number; maxMessages: number; maxChars: number };
  /** Sender key -> recent (time, chars); and how many are held in the sender's current flood. */
  private readonly recent = new Map<string, { t: number; n: number }[]>();
  private readonly heldCount = new Map<string, number>();

  constructor(private readonly config: ExternalContentConfig, private readonly now: () => number = Date.now) {
    if ((config.cap || config.flood || config.capToolResults?.length) && !config.spillDir) {
      throw new Error('externalContent: cap, flood and capToolResults need a spillDir to keep what they take out of context');
    }
    this.sources = new Set(config.sources);
    this.signed = new Set(config.signed ?? []);
    this.capTools = new Set(config.capToolResults ?? []);
    this.markTools = new Set(config.toolServers ?? []);
    if (config.hostLinePattern) this.hostLine = new RegExp(`^(\\s*)(?=${config.hostLinePattern.source})`, 'gim');
    if (config.cap) this.cap = { maxChars: config.cap.maxChars ?? 8000, previewChars: config.cap.previewChars ?? 3000 };
    if (config.flood) {
      const f = config.flood;
      this.flood = { windowMs: f.windowMs ?? 600_000, maxMessages: f.maxMessages ?? 30, maxChars: f.maxChars ?? 60_000 };
    }
  }

  /** Escape a body's markers and host-looking lines. */
  escape(text: string): string {
    const t = text.replace(/<<(\/?)external/gi, '‹‹$1external');
    return this.hostLine ? t.replace(this.hostLine, '$1\\') : t;
  }

  /**
   * The door for an inbound body: mark it, cap it, and hold it in a flood.
   * `countFlood: false` marks and caps only, for a re-rendering of a body that
   * was already counted (a coalesced subject's materialization).
   */
  admit(message: ExternalMessage, content: ContentBlock[], countFlood = true): Admitted {
    if (!this.sources.has(message.serverId) || this.config.exempt?.(message)) return { content, held: false };
    const src = `${this.config.labels?.[message.serverId] ?? message.serverId}:${message.where}`;
    const from = message.authorName ? `${message.authorName}(${message.authorId ?? ''})` : message.authorId;
    const sender = message.authorId || message.authorName || message.where;
    if (countFlood && this.flood && !this.config.flood?.exempt?.(message)) {
      // A long body counts at its capped size: one long body is the cap's business, not a flood.
      const count = this.floodCount(`${message.serverId}|${sender}`, Math.min(textChars(content), this.cap?.maxChars ?? Infinity));
      if (count > 0) {
        const path = this.spill('held', `${safe(message.serverId)}-${safe(sender)}.jsonl`,
          JSON.stringify({ at: new Date(this.now()).toISOString(), src, from, text: textOf(content) }) + '\n', true);
        const f = this.flood;
        const line = `${count} more message${count === 1 ? '' : 's'} from this sender held (over ${f.maxMessages} messages or ` +
          `${f.maxChars} chars in ${Math.round(f.windowMs / 60_000)} min)${path ? `; they are at ${path}` : ''}`;
        return { content: this.wrap(src, from, message.serverId, [{ type: 'text', text: line }]), held: true };
      }
    }
    const capped = this.capBlocks(content, src) as ContentBlock[];
    return { content: this.wrap(src, from, message.serverId, capped), held: false };
  }

  /**
   * A tool result: from a `capToolResults` server its text capped (an error result isn't), from a
   * `toolServers` server marked external; anything else as it came.
   */
  toolResult<T extends { content?: unknown; isError?: boolean }>(serverId: string, callName: string, result: T): T {
    if (!Array.isArray(result.content)) return result;
    let content = result.content as ContentBlock[];
    if (this.capTools.has(serverId) && !result.isError) content = this.capBlocks(content, `${serverId}-${callName}`);
    if (this.markTools.has(serverId)) content = this.wrap(`${serverId}:${callName}`, undefined, serverId, content);
    return content === result.content ? result : { ...result, content };
  }

  private wrap(src: string, from: string | undefined, serverId: string, content: ContentBlock[]): ContentBlock[] {
    const n = randomBytes(4).toString('hex');
    const open = `<<external src="${attr(src)}"${from ? ` from="${attr(from)}"` : ''} signed="${this.signed.has(serverId) ? 'yes' : 'no'}" n="${n}">>`;
    const body = content.map((b) => (b.type === 'text' ? { ...b, text: this.escape(b.text) } : b));
    return [{ type: 'text', text: open }, ...body, { type: 'text', text: `<</external n="${n}">>` }] as ContentBlock[];
  }

  /** Over the cap, the text blocks become one preview block (non-text blocks kept after it). */
  private capBlocks<B extends { type?: string; text?: string }>(blocks: B[], src: string): B[] {
    if (!this.cap || textChars(blocks) <= this.cap.maxChars) return blocks;
    const text = textOf(blocks);
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 10);
    const path = this.spill('full', `${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${safe(src)}-${hash}.txt`, text);
    const preview = `${text.slice(0, this.cap.previewChars)}\n[… ${text.length} chars in all; only the first ${this.cap.previewChars} shown here. ` +
      (path ? `The full text is at ${path}.]` : 'The rest could not be saved.]');
    return [{ type: 'text', text: preview } as B, ...blocks.filter((b) => b?.type !== 'text')];
  }

  /** 0 if this message is within the flood line, else how many are held in this flood so far (it counts toward the window either way). */
  private floodCount(key: string, chars: number): number {
    const now = this.now(), f = this.flood!;
    // Senders who went quiet are forgotten, so the map doesn't grow with every sender ever seen.
    if (this.recent.size > 1000) for (const [k, v] of this.recent) if (now - v[v.length - 1]!.t >= f.windowMs) { this.recent.delete(k); this.heldCount.delete(k); }
    const xs = (this.recent.get(key) ?? []).filter((x) => now - x.t < f.windowMs);
    const held = xs.length >= f.maxMessages || xs.reduce((a, x) => a + x.n, 0) + chars > f.maxChars;
    xs.push({ t: now, n: chars });
    this.recent.set(key, xs);
    if (!held) { this.heldCount.delete(key); return 0; }
    const count = (this.heldCount.get(key) ?? 0) + 1;
    this.heldCount.set(key, count);
    return count;
  }

  /** Write (or append) under spillDir/kind; the path, or null with the reason on the host's log. */
  private spill(kind: string, name: string, text: string, append = false): string | null {
    try {
      const dir = join(this.config.spillDir!, kind);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      (append ? appendFileSync : writeFileSync)(path, text, { mode: 0o600 });
      return path;
    } catch (error) {
      console.error(`[external] could not save under ${this.config.spillDir}:`, (error as Error).message);
      return null;
    }
  }
}
