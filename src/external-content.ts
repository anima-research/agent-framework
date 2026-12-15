/**
 * External content marking (FrameworkConfig.externalContent): bodies from the
 * host's named servers are stored in a nonce block with host-side attributes,
 * escaped so they can't close it or open like a host line. Marking, not a
 * sandbox.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { ContentBlock } from '@animalabs/membrane';
import { isVisiblyEmptyContent } from './mcpl/visible-content.js';
import { oneLine } from './supplied-text.js';
import type { ToolResult } from './types/index.js';

/** What the host knows about an inbound message, as `exempt` sees it. */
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
  /** Server ids whose tool results are external, errors included; `structuredContent` a script receives passes as it is. */
  toolServers?: string[];
  /** A line of a body that opens with a match (after whitespace and invisible characters) gets a `\` before it. */
  hostLinePattern?: RegExp;
  /** A message from a source this returns true for passes unmarked. */
  exempt?: (message: ExternalMessage) => boolean;
}

/** What may lead a host line that still reads as one. */
const LEAD = /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]*/u;
const isBlank = (body: string | ContentBlock[]) => (typeof body === 'string' ? body.trim() === '' : isVisiblyEmptyContent(body));
const attr = (s: string) => oneLine(s).replace(/["<>]/g, (c) => ({ '"': "'", '<': '‹', '>': '›' })[c]!).slice(0, 120);

/** A message's author, as servers report it: flat fields, or an `author` object. */
export function reportedAuthor(from: Record<string, unknown>): { authorId?: string; authorName?: string } {
  const author = (from.author ?? {}) as { id?: unknown; name?: unknown };
  const text = (v: unknown) => ((typeof v === 'string' || typeof v === 'number') && v !== '' ? String(v) : undefined);
  return { authorId: text(from.authorId) ?? text(author.id), authorName: text(from.authorName) ?? text(author.name) };
}

export class ExternalContent {
  constructor(private readonly config: ExternalContentConfig) {}

  /**
   * A body from a source in its block; another server's, or an exempt
   * message's, as it came. An injection is `repeated`: it is gathered again
   * for each inference and stored or cached by its content, so its nonce is
   * a hash of the body, the same each time. The markers are escaped in the
   * body, so knowing the nonce doesn't help close the block.
   */
  mark<T extends string | ContentBlock[]>(message: ExternalMessage, body: T, repeated = false): T {
    if (!this.config.sources.includes(message.serverId) || isBlank(body) || this.config.exempt?.(message)) return body;
    const { authorId, authorName } = message;
    return this.wrap(`${message.serverId}:${message.where}`, body, authorName ? `${authorName}(${authorId ?? ''})` : authorId, repeated);
  }

  /** A tool result as its reader gets it, marked when it came from a `toolServers` server. */
  toolResult(serverId: string, toolName: string, result: ToolResult): ToolResult {
    if (!this.config.toolServers?.includes(serverId)) return result;
    const src = `${serverId}:${toolName}`;
    const { data, error } = result;
    return {
      ...result,
      ...((typeof data === 'string' || Array.isArray(data)) && !isBlank(data) ? { data: this.wrap(src, data) } : {}),
      ...(error ? { error: this.wrap(src, error) } : {}),
    };
  }

  private wrap<T extends string | ContentBlock[]>(src: string, body: T, from?: string, repeated = false): T {
    const n = repeated
      ? createHash('sha256').update(JSON.stringify([src, body])).digest('hex').slice(0, 16)
      : randomBytes(4).toString('hex');
    const open = `<<external src="${attr(src)}"${from ? ` from="${attr(from)}"` : ''} n="${n}">>`;
    const close = `<</external n="${n}">>`;
    if (typeof body === 'string') return `${open}\n${this.escape(body)}\n${close}` as T;
    return [{ type: 'text', text: open }, ...body.map((b) => this.escapeBlock(b)), { type: 'text', text: close }] as T;
  }

  /** A block with its text escaped, an embedded resource's too, which is shown as text. */
  private escapeBlock(block: ContentBlock): ContentBlock {
    const b = block as { type?: unknown; text?: unknown; resource?: { text?: unknown } } | null;
    if (b?.type === 'text' && typeof b.text === 'string') return { ...b, text: this.escape(b.text) } as ContentBlock;
    if (b?.type === 'resource' && typeof b.resource?.text === 'string') {
      return { ...b, resource: { ...b.resource, text: this.escape(b.resource.text) } } as unknown as ContentBlock;
    }
    return block;
  }

  private escape(text: string): string {
    const unmarked = text.replace(/<<(\/?)external/gi, '‹‹$1external');
    const { hostLinePattern } = this.config;
    if (!hostLinePattern) return unmarked;
    return unmarked.replace(/[^\r\n\v\f\u0085\u2028\u2029]+/g, (line) => {
      const lead = LEAD.exec(line)![0];
      const rest = line.slice(lead.length);
      return rest.search(hostLinePattern) === 0 ? `${lead}\\${rest}` : line;
    });
  }
}
