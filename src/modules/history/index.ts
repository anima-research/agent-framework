/**
 * HistoryModule — read-only access to an agent's full uncompressed message
 * history, backed by context-manager's native chronicle secondary index
 * (`queryMessagesByTime` / `queryMessagesByChannel` /
 * `queryMessagesByTimeAndChannel` / `getChannelMessageCounts` /
 * `getChannelTokenStats`, @animalabs/context-manager >= 0.6.0). Those calls
 * are O(log n + k) against chronicle's `/timestamp` and
 * `/metadata/external/channelId` field indexes, not a full-store scan, so
 * this module can answer "what happened in #foo last Tuesday" against a
 * multi-million-message store without walking the whole log.
 *
 * Four tools:
 *  - `stats`    — per-channel message counts (all-time) + token totals
 *                 (range-scoped), for orienting before pulling raw content.
 *  - `extract`  — paginated raw messages for a time range and/or channel.
 *  - `search`   — substring/regex match over a narrowed candidate window,
 *                 with an explicit truncation signal when the caller's
 *                 filter was too broad for `maxScan`.
 *  - `overview` — a compression-summary table of contents (zero new LLM
 *                 calls) for a time range, gap-filled with raw message
 *                 counts wherever nothing has been summarized yet. See
 *                 `handleOverview` for the fold-reduction and gap-fill
 *                 algorithm.
 *
 * All four accept `channelId` as either a channel label (e.g. `#general`)
 * or a raw internal channel id — `resolveChannel()` resolves a label via
 * the bound `ChannelRegistry`'s durable label history before it reaches any
 * context-manager call. A host that hasn't wired up MCPL (no registry
 * bound) sees unchanged behavior: `channelId` is treated as already the raw
 * internal id.
 *
 * Kept deliberately read-only, same posture as HealthModule: no side
 * effects, no message mutation. `onProcess` is a no-op.
 *
 * The tools read the record, not an agent's window (#291): an agent's
 * window is the rows its requests were given, which once agents share a
 * slot is not the whole record. Where the framework offers the window
 * lookup (ModuleContext.windowStatusOf), each entry `extract`, `search` and
 * `semantic_search` return for a row the caller isn't shown says so
 * (`window: "not-shown" | "undone"`), relative to the agent whose call it
 * is, or to the delivery agent for a call no agent made. A row the caller
 * is shown is one its window holds and its view keeps
 * (ModuleContext.viewKeeps): a window written down from the shared record
 * can hold another agent's stored context injection or a held row, which
 * its requests never carry. For an agent's call, another agent's own rows
 * (its rounds, its notes, its stored injections) that it isn't shown are
 * left out unless it observes that agent (decision 1), counted as
 * `leftOut`; without an author or row-kind filter extract's `offset` counts them, so a
 * caller pages on by `returned + leftOut`, and with one it counts only the
 * rows the filter keeps, which a caller pages on by `resume`. A row stored before the audience stamp, whose owner
 * isn't recorded, is nobody's own and isn't left out: it carries `window`
 * where the caller isn't shown it. The summaries `overview` and `semantic_search` read fold the
 * bound context's agent's window (ModuleContext.agentNameOf says whose), so
 * for another agent's call that doesn't observe that agent they are left
 * out too: `overview` keeps each summarized span's time, level and counts
 * and leaves out its text (`content: null`, `contentLeftOut: true`,
 * counted as `summariesLeftOut`), and `semantic_search` leaves out summary
 * hits, counted in `index.leftOut`. That is for now; serving such a caller
 * its own context's summaries is later work. An operator's call stays
 * record-wide, and so does the bound agent's own. `stats` stays an
 * aggregate over the record, unmarked, as do overview's counts. Without
 * the lookup every tool and every answer is as it was before the index.
 *
 * Every query dispatch collapses onto `queryMessagesByTimeAndChannel` — its
 * own implementation already handles "only a time range", "only a channel",
 * or "neither" by delegating to the single-filter native queries (see
 * context-manager's `test/message-store-history-index.test.ts`), so this
 * module doesn't need to re-decide which of the three query methods to call.
 */

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { ContextManager, StoredMessage, ChannelCount, ChannelTokenStats, TimeRangeSummaryEntry, WindowStatus } from '@animalabs/context-manager';
import type { ContentBlock } from '@animalabs/membrane';
import type { Module, ModuleContext } from '../../types/module.js';
import type { ToolDefinition, ToolCall, ToolResult, ProcessEvent } from '../../types/events.js';
import type { EventResponse, ProcessState } from '../../types/module.js';
import type { SearchWorkerMessage, SearchWorkerMatch } from './search-regex-worker.js';
import type { ChannelRegistry } from '../../mcpl/channel-registry.js';
import { ERROR_MARK, EmbedServiceError, SemanticIndexClient, SemanticIndexer, messageIndexText, messageToItem, parseSummaryKey, summaryIndexText, type SearchResponse, type SemanticIndexConfig, type SyncReport, type PendingChanges, type SyncCursors } from './semantic.js';
import { unknownToolMessage } from '../unknown-tool.js';
import { speechOf } from '../../send-tools.js';
import { safeSlice } from '../../safe-slice.js';
import { audienceOf } from '../../dendrite/audience.js';
import { storedInjectionMarkOf } from '../../stored-injections.js';
import { projectRawMessages } from './extract-content.js';

// ============================================================================
// Tool input shapes
// ============================================================================

interface StatsInput {
  from?: string;
  to?: string;
  channelId?: string;
}

/** One author spec or several — see `matchesAuthorFilter`. */
type AuthorSpec = string | string[];

interface ExtractInput {
  from?: string;
  to?: string;
  channelId?: string;
  limit?: number;
  offset?: number;
  format?: 'text' | 'raw';
  author?: AuthorSpec;
  excludeAuthor?: AuthorSpec;
  /** Keep only rows whose `rowKind` is one of these / drop rows whose is — see `rowKindOf`. */
  rowKind?: string[];
  excludeRowKind?: string[];
  maxScan?: number;
  /** Resume point of a filtered scan (author or row kind; from a previous `resume`). */
  windowOffset?: number;
  /** Id of the message just before `windowOffset` (from a previous `resume`). */
  afterId?: string | null;
  /** Time-ordered (no channelId) resume only: the store's highest sequence when the previous call ran. */
  seqMark?: number;
  aroundId?: string;
  before?: number;
  after?: number;
  allChannels?: boolean;
}

interface SearchInput {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  from?: string;
  to?: string;
  channelId?: string;
  author?: AuthorSpec;
  excludeAuthor?: AuthorSpec;
  rowKind?: string[];
  excludeRowKind?: string[];
  order?: 'oldest' | 'newest';
  /** Continuation only (from a previous `resume`): messages at exactly the
   *  resume bound's millisecond whose sequence lies in [lo, hi] were already
   *  scanned. A range, not a count, so a message added or removed at that
   *  millisecond between calls can't shift what gets skipped. */
  skipSequences?: [number, number];
  limit?: number;
  maxScan?: number;
}

interface OverviewInput {
  from?: string;
  to?: string;
  channelId?: string;
  level?: number;
  limit?: number;
}

interface SemanticSearchInput {
  query: string;
  limit?: number;
  from?: string;
  to?: string;
  channelId?: string;
  kinds?: 'messages' | 'summaries' | 'both';
  level?: number;
  minScore?: number;
}

export interface HistoryModuleOptions {
  /** Enable `semantic_search` against a shared embed-service (see ./semantic.ts). Absent = tool not offered. */
  semantic?: SemanticIndexConfig;
}

// ============================================================================
// Limits
// ============================================================================

const EXTRACT_DEFAULT_LIMIT = 50;
const EXTRACT_MAX_LIMIT = 200;

/**
 * Real ceiling of the native chronicle pagination `offset` argument (a u32
 * at the N-API boundary). `Number.MAX_SAFE_INTEGER` is NOT a safe ceiling
 * for this field: a value between 0xFFFFFFFF and MAX_SAFE_INTEGER passes a
 * naive upper-bound check unchanged, then wraps/truncates when it crosses
 * into an unsigned 32-bit int on the native side — silently wrong
 * pagination (repro: offset:4294967296 against a real store "succeeded"
 * and returned page 0) instead of a clean failure. Clamping to this ceiling
 * (same clamp-not-reject behavior `limit` already has) means anything
 * beyond it lands on an offset no real store's message count will ever
 * reach, i.e. a correctly-empty page, rather than wrapping onto a wrong one.
 */
const NATIVE_OFFSET_MAX = 0xffffffff; // 4294967295

/**
 * `extract` with an author or row-kind filter can't lean on a native index (chronicle
 * indexes time and channel, not author or kind), so it pages through the time/channel
 * window and filters in-process. Bounded like `search`'s maxScan, with the
 * same explicit truncated/scannedThrough signal when the window is larger.
 */
const EXTRACT_FILTER_DEFAULT_MAX_SCAN = 10000;
const EXTRACT_FILTER_MAX_MAX_SCAN = 50000;
/** How far (in window positions) a filtered-extract resume looks for its
 *  `afterId` when the window moved since the previous call. */
const RELOCATE_RADIUS = 1000;
/** Most appends a no-channel resume walks back through to check for
 *  messages added behind its cursor; past it the check is reported as
 *  unverified rather than failing. */
const APPENDED_SCAN_CAP = 200_000;
/** Native page size for the in-process filtered scans above. */
const FILTER_SCAN_PAGE = 1000;

/** `extract({aroundId})` window sizes, per side. */
const AROUND_DEFAULT = 10;
const AROUND_MAX = 100;
/** Upper bound on messages sharing the anchor's millisecond that
 *  `extract({aroundId})` will fetch to order them by sequence — real stores
 *  see a handful; past this the call fails loudly rather than guessing. */
const AROUND_TIE_CAP = 5000;

function tieCapError(anchorId: string, ms: number, channelId: string | undefined): Error {
  const at = new Date(ms).toISOString();
  // The channel is the agent's to send back, so it's quoted whole: a cut one
  // couldn't be sent. It's one the store holds, with all those messages in it.
  const inChannel = channelId !== undefined ? ` and "channelId" set to ${JSON.stringify(channelId)}` : '';
  return new Error(
    `Nothing was read: more than ${AROUND_TIE_CAP} messages share the timestamp of message ${shown(anchorId)}, ${at}, too ` +
      `many for aroundId to put in order. To read them, call history--extract with "from" and "to" both set to ${at}` +
      `${inChannel}; it pages through them with "offset" and "limit".`,
  );
}

/** Largest valid Date value (ms) — an open newest edge. */
const MAX_DATE_MS = 8.64e15;

const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 100;
const SEARCH_DEFAULT_MAX_SCAN = 5000;
const SEARCH_MAX_MAX_SCAN = 50000;

/**
 * `overview` response entry cap — unlike `stats`/`extract`/`search`, which
 * all clamp their result sizes, `overview` had none: an unbounded call
 * against a long-lived resident with thousands of minted summaries would
 * return every overlapping summary's full `content` text inlined, with one
 * `getChannelTokenStats` native call per entry, synchronously, with no
 * limit — exactly the resource this tool exists to conserve. Default/max
 * roughly match `extract`'s own scale.
 */
const OVERVIEW_DEFAULT_LIMIT = 50;
const OVERVIEW_MAX_LIMIT = 200;

const SEMANTIC_DEFAULT_LIMIT = 10;
const SEMANTIC_MAX_LIMIT = 50;
/** Largest k sent to the embed-service when over-fetching past dropped hits (its own cap is 200). */
const SEMANTIC_MAX_FETCH = 200;
/**
 * Local snippet: the leading SEMANTIC_SNIPPET_CHARS of the current text, one
 * fewer where the last would split a surrogate pair, since the snippet reaches
 * the agent's context.
 */
function snippetOf(text: string): string {
  return text.length <= SEMANTIC_SNIPPET_CHARS ? text : `${safeSlice(text, 0, SEMANTIC_SNIPPET_CHARS)}…`;
}
const SEMANTIC_SNIPPET_CHARS = 400;

/**
 * A `<@id>`/`<@!id>` Discord-style mention — same shape `ChannelRegistry`
 * uses for its own DM mention-form matching. A string matching this can
 * never legitimately BE a raw internal channelId (unlike a bare word,
 * which an agent could plausibly be echoing back), so `resolveChannel`
 * treats an unresolved mention the same as an unresolved `#`/`@` label:
 * a clean error, not a silent empty-result passthrough.
 */
const DM_MENTION_RE = /^<@!?\d+>$/;

/** Characters of surrounding context kept on each side of a search snippet. */
const SNIPPET_CONTEXT_CHARS = 80;
/** Fallback snippet length when a match position isn't meaningful to center on. */
const SNIPPET_FALLBACK_CHARS = 160;

/**
 * Wall-clock deadline for a single regex-mode search call, enforced by
 * forcibly terminating the worker thread doing the matching (see
 * search-regex-worker.ts's header for why a worker — not a
 * Promise.race/setTimeout — is required to actually interrupt a stuck
 * synchronous RegExp.exec()). Generous enough for any legitimate pattern
 * against a few thousand short strings; short enough that a catastrophic
 * pattern doesn't tie up a worker (or an agent's turn) for long.
 */
const SEARCH_REGEX_TIMEOUT_MS = 2000;

/** Compiled sibling of search-regex-worker.ts — resolved at runtime the same
 *  way gate-script.ts locates gate-script-worker.js, so it tracks whatever
 *  directory this module's own compiled output lives in. */
const SEARCH_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), 'search-regex-worker.js');

// Declared as an array (tool-schema dialects vary on anyOf); a bare string is
// also accepted at runtime — see toAuthorSet.
const AUTHOR_SPEC_JSON_SCHEMA = { type: 'array', items: { type: 'string' } };
const AUTHOR_SCHEMA = {
  ...AUTHOR_SPEC_JSON_SCHEMA,
  description:
    'Only messages written by one of these authors (an array of names or ids). Matches, case-insensitively and exactly, ' +
    'the author\'s display name or user id (a leading "@" or a <@id> mention is accepted), or the ' +
    'stored participant for messages without author metadata — e.g. your own turns, under your name.',
};
const EXCLUDE_AUTHOR_SCHEMA = {
  ...AUTHOR_SPEC_JSON_SCHEMA,
  description: 'Drop messages written by any of these authors (an array of names or ids). Same matching as `author`.',
};

const ROW_KIND_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    'Keep only rows of these kinds (an array of 1 to 32, exact match). A row\'s kind is the `rowKind` it is returned ' +
    'with: "injection:<namespace>" for a stored context injection (such as "injection:notes"), otherwise its ' +
    'metadata.kind (such as "clock"). Plain conversation has no kind, so it never matches. Filtered in-process like ' +
    '`author`, so maxScan and `resume` apply.',
};
const EXCLUDE_ROW_KIND_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    'Drop rows of these kinds (an array of 1 to 32, exact match, as for `rowKind`). Rows without a kind, such as plain ' +
    'conversation, are kept.',
};

export class HistoryModule implements Module {
  readonly name = 'history';

  private ctx: ModuleContext | null = null;
  private cm: ContextManager | null = null;
  private channelRegistry: ChannelRegistry | null = null;
  private readonly semanticCfg: SemanticIndexConfig | null;
  private semanticClient: SemanticIndexClient | null = null;
  private indexer: SemanticIndexer | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private firstSyncTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: HistoryModuleOptions = {}) {
    this.semanticCfg = options.semantic ?? null;
    if (this.semanticCfg) this.semanticClient = new SemanticIndexClient(this.semanticCfg);
  }

  /**
   * Wire the context-manager instance, and optionally the host's
   * ChannelRegistry. Host calls this after ContextManager.open() so the
   * module can issue the native index-backed queries — ModuleContext itself
   * exposes no store/context-manager reference, only the narrower message
   * CRUD surface (addMessage/getMessage/queryMessages), which can't do
   * range or channel queries.
   *
   * `channelRegistry` is optional: a host without MCPL wired up has no
   * registry to pass, and `resolveChannel()` falls back to treating
   * `channelId` as already the raw internal id — today's behavior,
   * unchanged.
   */
  bind(contextManager: ContextManager, channelRegistry?: ChannelRegistry): void {
    this.cm = contextManager;
    this.channelRegistry = channelRegistry ?? null;
    if (this.semanticCfg && this.semanticClient) {
      this.indexer?.dispose();
      this.indexer = new SemanticIndexer(contextManager, this.semanticClient, this.semanticCfg, (m) => console.warn(m));
      // start() may already have run (framework start before host bind):
      // wire persistence now, or pending changes are neither restored nor saved.
      if (this.ctx) this.wireIndexer(this.ctx);
      else this.indexer.attach();
      this.startSyncTimer();
    }
  }

  /**
   * Resolve an agent-supplied channel spec — a label like `#general` or an
   * already-raw internal channelId — to the internal id used by
   * context-manager's channel-indexed queries, via the bound
   * ChannelRegistry's durable label history (`resolveProseTargetDurable`,
   * which survives the bot disconnecting from or restarting on a channel —
   * exactly the case that matters for browsing OLD history).
   *
   * Falls through the input unchanged when no registry is bound (host
   * without MCPL — today's behavior). On a registry MISS, the response
   * depends on whether the spec actually looks like a label: `#general`,
   * `@name`, or a `<@id>`/`<@!id>` mention (the syntaxes `resolveProseTarget`
   * itself treats as unambiguously label-shaped — see its own leading
   * `#`/`@` and mention-regex handling) is very likely a typo or a
   * never-registered target, not a raw internal id, so a miss there throws
   * a clean tool error (with any `candidates` suggestions folded in)
   * instead of quietly treating it as an empty/nonexistent channel. A
   * mention in particular can never legitimately BE a raw internal
   * channelId, so the escape-hatch rationale below doesn't even apply to
   * it. Anything else is
   * passed through as an escape hatch — an agent can legitimately already
   * hold a raw channelId (e.g. echoed back by a prior
   * `stats`/`extract`/`search`/`overview` call), and erroring on that would
   * break working addressing to "fix" a spec that was never a label at all.
   *
   * The thrown message is deliberately NOT `resolved.error` verbatim:
   * `resolveProseTargetDurable`'s underlying live resolver
   * (`resolveProseTarget`) writes its error text for a SEND context (e.g.
   * a DM miss says '...use the send_dm tool') — sensible advice when
   * you're trying to deliver a message, nonsense advice from a read-only
   * history tool. This module always uses its own read-only-appropriate
   * wording instead, regardless of which branch of the live resolver
   * produced the miss. Its refusals open with "Nothing was read", which
   * holds because every tool that resolves a channel here only reads (see
   * the note above the helpers).
   */
  private resolveChannel(input: string | undefined): string | undefined {
    if (!input || !this.channelRegistry) return input;
    const resolved = this.channelRegistry.resolveProseTargetDurable(input);
    if (!('error' in resolved)) return resolved.channelId;
    if (input.startsWith('#') || input.startsWith('@') || DM_MENTION_RE.test(input)) {
      const suggestions = resolved.candidates?.length ? ` Did you mean ${quotedList(resolved.candidates, 'or')}?` : '';
      throw new Error(
        `Nothing was read: no channel history matches ${shown(input)}. This host may never have seen a channel by that ` +
          `name, or saw it before it kept channel names.${suggestions} Each message history--search returns carries ` +
          'its "channelId", so searching for something said in that channel shows its id; pass that id as "channelId".',
      );
    }
    return input;
  }

  /**
   * Earliest message timestamp anywhere in the store, constrained to
   * `toMs` when given (never look past the caller's own upper bound while
   * anchoring). Used by `handleOverview` to anchor its gap-walk cursor when
   * `from` is omitted — see the cursor-anchoring comment there for why
   * falling back to "now" instead is wrong. Cheap: a single native
   * time-indexed query for one message (oldest-first is
   * `queryMessagesByTime`'s default order). Returns undefined for a
   * genuinely empty store (or empty up to `toMs`).
   */
  private earliestMessageMs(toMs: number | undefined): number | undefined {
    const cm = this.cm as ContextManager;
    const probe = cm.queryMessagesByTime({ toMs, limit: 1 });
    return probe.messages[0]?.timestamp.getTime();
  }

  /**
   * Every raw message sharing exactly `ms` (a single-point, both-ends-
   * inclusive time query). Used by `handleOverview`'s boundary-tie
   * disambiguation to see past `getChannelTokenStats`'s aggregate-only,
   * sequence-blind view of a millisecond — see the correction pass there
   * for why. Cheap: at most a handful of messages share one millisecond in
   * practice.
   */
  private boundaryMessagesAt(ms: number): StoredMessage[] {
    const cm = this.cm as ContextManager;
    return cm.queryMessagesByTime({ fromMs: ms, toMs: ms }).messages;
  }

  /** Messages at exactly `ms` (in `channelId` when given). Bounded by
   *  AROUND_TIE_CAP: past it a same-millisecond group is too large to step
   *  through by sequence, and the caller should narrow instead. */
  private countAtMs(ms: number, channelId: string | undefined): number {
    const cm = this.cm as ContextManager;
    const n =
      channelId !== undefined
        ? cm.queryMessagesByTimeAndChannel({ fromMs: ms, toMs: ms, channelId, limit: 0 }).matchedCount
        : cm.queryMessagesByTime({ fromMs: ms, toMs: ms, limit: AROUND_TIE_CAP + 1 }).messages.length;
    if (n > AROUND_TIE_CAP) {
      // The count is by channel alone, so an author filter can't bring it down.
      const at = new Date(ms).toISOString();
      throw new Error(
        `Nothing was searched: more than ${AROUND_TIE_CAP} messages share the instant ${at}, too many for a ` +
          `continuation to step past. To read them, call history--extract with "from" and "to" both set to ${at}` +
          (channelId !== undefined
            ? ' and the same "channelId"; it pages through them with "offset" and "limit".'
            : '; it pages through them with "offset" and "limit". Searching one channel, with "channelId", may also ' +
              'bring them under the limit.'),
      );
    }
    return n;
  }

  /** Highest sequence in the store right now (the last append), or -1 when empty. */
  private storeSeqMark(): number {
    const cm = this.cm as ContextManager;
    const count = cm.getMessageCount();
    if (count === 0) return -1;
    return cm.getMessageWindow(count - 1, 1).messages[0]?.sequence ?? -1;
  }

  /**
   * Of the messages appended since `seqMark` (the store's append tail above
   * it, walked back in pages), the ones `relevant` keeps. Unrelated appends
   * cost a look but never count. `complete` is false when the walk stopped
   * at APPENDED_SCAN_CAP before reaching seqMark — the result is then a
   * lower bound, not a verification.
   */
  private appendedSince(
    seqMark: number,
    relevant: (m: StoredMessage) => boolean,
  ): { messages: StoredMessage[]; complete: boolean } {
    const cm = this.cm as ContextManager;
    const out: StoredMessage[] = [];
    let looked = 0;
    let end = cm.getMessageCount();
    while (end > 0) {
      const start = Math.max(0, end - 1000);
      const w = cm.getMessageWindow(start, end - start).messages;
      for (let i = w.length - 1; i >= 0; i--) {
        if (w[i]!.sequence <= seqMark) return { messages: out, complete: true };
        if (relevant(w[i]!)) out.push(w[i]!);
        if (++looked >= APPENDED_SCAN_CAP) return { messages: out, complete: false };
      }
      end = start;
    }
    return { messages: out, complete: true };
  }

  /**
   * Validate a filtered-extract resume position against the window as it is
   * NOW. `afterId` names the message the previous call saw at position
   * `windowOffset - 1`. If it is still there, resume as asked. If the window
   * moved (a removal or an insertion before that point since the previous
   * call), look for it within RELOCATE_RADIUS positions either side and
   * resume just past it, reporting the shift. If it can't be found — it was
   * itself removed, or the window moved further than that — fail loudly:
   * guessing is how a message gets silently skipped.
   */
  private relocateWindowOffset(
    windowOffset: number,
    afterId: string | null | undefined,
    q: { fromMs?: number; toMs?: number; channelId?: string },
  ): { windowOffset: number; shift: number } {
    if (windowOffset === 0) {
      if (afterId != null) {
        throw new Error(
          'Nothing was read: "afterId" goes with a "windowOffset" above 0, both copied from a truncated response\'s ' +
            '"resume". For a first page, leave afterId out; to continue, copy the fields of that "resume" into the call.',
        );
      }
      return { windowOffset, shift: 0 };
    }
    if (afterId == null) {
      throw new Error(
        'Nothing was read: "windowOffset" needs the "afterId" from the same "resume", or a message added or removed ' +
          'since the previous call would be skipped unseen. Copy the fields of the previous response\'s "resume" into ' +
          'the call.',
      );
    }
    const cm = this.cm as ContextManager;
    const at = cm.queryMessagesByTimeAndChannel({ ...q, limit: 1, offset: windowOffset - 1 }).messages[0];
    if (at && String(at.id) === afterId) return { windowOffset, shift: 0 };
    const lo = Math.max(0, windowOffset - 1 - RELOCATE_RADIUS);
    const around = cm.queryMessagesByTimeAndChannel({ ...q, limit: 2 * RELOCATE_RADIUS + 1, offset: lo }).messages;
    const i = around.findIndex((m) => String(m.id) === afterId);
    if (i === -1) {
      throw new Error(
        `Nothing was read: the window changed since the previous call. Message ${shown(afterId)}, where that scan stopped, ` +
          `is no longer within ${RELOCATE_RADIUS} positions of windowOffset ${windowOffset}; it may have been deleted. ` +
          'Restart the scan without "windowOffset" and "afterId", over the same range or one narrowed with "from" and "to".',
      );
    }
    const relocated = lo + i + 1;
    return { windowOffset: relocated, shift: relocated - windowOffset };
  }

  /**
   * The `n` messages of a time/channel range nearest one of its edges, in
   * TIMESTAMP order walking away from that edge (newest-first for
   * side:"newest", oldest-first for side:"oldest"), plus whether the range
   * holds more than `n`.
   *
   * Why not just `queryMessagesByTimeAndChannel` + offset: (a) a time-only
   * query's `matchedCount` is the returned PAGE size, not a total (see
   * context-manager MessageStore.queryByTime), so it can't locate a tail;
   * (b) channel-scoped results come back in APPEND (ordinal) order, and
   * Discord catch-up appends old-timestamped messages late — an ordinal
   * tail is not the timestamp tail.
   *
   * No channel: chronicle's timestamp index answers directly (`reverse`
   * for the newest edge). With a channel: channel queries report an exact
   * matchedCount, so grow a time window out from the edge (×4 per step)
   * until it holds ≥ n channel messages or covers the whole range. If that
   * window holds more than `fetchCap` (a density jump across one step, or a
   * burst), bisect its far bound between the last step that held < n and
   * this one — counts are exact, so it lands on a window of [n, fetchCap].
   * Only when a single millisecond holds the overflow does bisection bottom
   * out; then the window is everything strictly nearer the edge plus that
   * millisecond's nearest messages by sequence, which within one millisecond
   * IS the (timestamp, sequence) order — still exact. The newest side is
   * left open when `toMs` is (clock-skewed future stamps stay visible).
   */
  private edgeWindow(opts: {
    fromMs?: number;
    toMs?: number;
    channelId?: string;
    n: number;
    side: 'newest' | 'oldest';
  }): { messages: StoredMessage[]; more: boolean; total?: number } {
    const cm = this.cm as ContextManager;
    const { fromMs, toMs, channelId, n, side } = opts;
    const newest = side === 'newest';
    const cmp = (a: StoredMessage, b: StoredMessage) =>
      a.timestamp.getTime() - b.timestamp.getTime() || a.sequence - b.sequence;
    const dirSort = (ms: StoredMessage[]) => ms.sort(newest ? (a, b) => cmp(b, a) : cmp);

    if (channelId === undefined) {
      const r = cm.queryMessagesByTime({ fromMs, toMs, limit: n + 1, reverse: newest });
      return { messages: r.messages.slice(0, n), more: r.messages.length > n };
    }

    const count = (f?: number, t?: number) =>
      cm.queryMessagesByTimeAndChannel({ fromMs: f, toMs: t, channelId, limit: 0 }).matchedCount;
    const fetch = (f: number | undefined, t: number | undefined, limit: number, offset = 0) =>
      limit <= 0 ? [] : cm.queryMessagesByTimeAndChannel({ fromMs: f, toMs: t, channelId, limit, offset }).messages;
    const total = count(fromMs, toMs);
    if (n === 0) return { messages: [], more: total > 0, total };
    if (total <= n) return { messages: dirSort(fetch(fromMs, toMs, total)), more: false, total };

    // The window is parameterised by its FAR bound `e`: [e, toMs] for the
    // newest side, [fromMs, e] for the oldest; its count is monotone in e.
    const win = (e: number): [number | undefined, number | undefined] => (newest ? [e, toMs] : [fromMs, e]);
    const cnt = (e: number) => count(...win(e));
    const lo = fromMs ?? this.earliestMessageMs(toMs) ?? 0;
    const hi = toMs ?? Date.now(); // growth anchor only — never a bound
    // `outside`: a far bound whose window holds < n (initially empty).
    // `inside`: one whose window holds ≥ n (initially the whole range).
    let outside: number | null = null;
    let inside = newest ? lo : (toMs ?? MAX_DATE_MS);
    let inCount = total;
    for (let width = 10 * 60_000; ; width *= 4) {
      const e = newest ? hi - width : lo + width;
      if (newest ? e <= lo : e >= hi) break; // covered: keep the whole range
      const c = cnt(e);
      if (c >= n) {
        inside = e;
        inCount = c;
        break;
      }
      outside = e;
    }
    const fetchCap = Math.max(4 * n, n + 1000);
    if (inCount <= fetchCap) {
      return { messages: dirSort(fetch(...win(inside), inCount)).slice(0, n), more: true, total };
    }
    // Overshoot: bisect the far bound. The empty side starts one past the
    // range's near end (newest: past toMs / any date; oldest: before lo).
    const emptyOut = newest ? (toMs ?? MAX_DATE_MS) + 1 : lo - 1;
    let out = outside ?? emptyOut;
    while (Math.abs(inside - out) > 1) {
      const mid = Math.floor((inside + out) / 2);
      const c = cnt(mid);
      if (c < n) {
        out = mid;
      } else {
        inside = mid;
        inCount = c;
        if (c <= fetchCap) {
          return { messages: dirSort(fetch(...win(mid), c)).slice(0, n), more: true, total };
        }
      }
    }
    // Millisecond `inside` alone carries the overflow. Everything nearer the
    // edge (the `out` window, < n messages) plus the nearest-by-sequence
    // messages of that millisecond (channel pages are append = sequence
    // ordered, which is the tie order within one millisecond).
    const near = out === emptyOut ? [] : fetch(...win(out), cnt(out));
    const need = n - near.length;
    const ties = count(inside, inside);
    const edgeMs = fetch(inside, inside, need, newest ? Math.max(0, ties - need) : 0);
    return { messages: dirSort([...near, ...edgeMs]).slice(0, n), more: true, total };
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    this.wireIndexer(ctx);
    this.startSyncTimer();
  }

  /** Pending edits/removals survive a restart through module state. Called from whichever of start()/bind() runs second. */
  private wireIndexer(ctx: ModuleContext): void {
    if (!this.indexer) return;
    this.indexer.restorePending(ctx.getState<{ semanticPending?: PendingChanges }>()?.semanticPending);
    this.indexer.onPendingChange = (p) => {
      const prev = this.ctx?.getState<Record<string, unknown>>() ?? {};
      this.ctx?.setState({ ...prev, semanticPending: p });
    };
    // Module state follows the store's branches, so each branch keeps its
    // own sync cursors, and a branch made at an earlier point inherits them
    // as they were there.
    this.indexer.cursorStore = {
      read: () => this.ctx?.getState<{ semanticCursors?: SyncCursors }>()?.semanticCursors ?? null,
      write: (cursors) => {
        const prev = this.ctx?.getState<Record<string, unknown>>() ?? {};
        this.ctx?.setState({ ...prev, semanticCursors: cursors });
      },
    };
    this.indexer.attach();
  }

  async stop(): Promise<void> {
    this.ctx = null;
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    if (this.firstSyncTimer) { clearTimeout(this.firstSyncTimer); this.firstSyncTimer = null; }
    // Unwired from the state it can no longer reach, the indexer goes on
    // from the cursors it last wrote for each branch, kept in memory.
    if (this.indexer) { this.indexer.onPendingChange = null; this.indexer.cursorStore = null; }
    this.indexer?.dispose();
  }

  /**
   * Background sync into the semantic index: every `syncIntervalMs` (default
   * 60 s) write at most `maxSyncPerTick` items to the index, counted as its
   * doc says. Idempotent to call — starts
   * once we have both a context-manager (bind) and a config; `unref`'d so it
   * never keeps a shutting-down process alive. A first tick runs after 5 s so
   * a fresh store starts backfilling immediately rather than a minute later.
   */
  private startSyncTimer(): void {
    if (this.syncTimer || !this.indexer || !this.semanticCfg) return;
    const interval = this.semanticCfg.syncIntervalMs ?? 60_000;
    if (interval <= 0) return;
    const perTick = this.semanticCfg.maxSyncPerTick ?? 1024;
    const tick = (): void => { void this.indexer?.catchUp(perTick); };
    this.firstSyncTimer = setTimeout(() => { this.firstSyncTimer = null; tick(); }, 5_000);
    this.firstSyncTimer.unref?.();
    this.syncTimer = setInterval(tick, interval); this.syncTimer.unref?.();
  }

  /** Exposed for hosts/tests: one sync pass now. */
  syncSemanticIndex(maxItems = 1024): Promise<SyncReport> | null {
    return this.indexer ? this.indexer.catchUp(maxItems) : null;
  }

  getTools(): ToolDefinition[] {
    // With the framework's window lookup (#291), entries say which rows the
    // caller isn't being shown, and another agent's own rows are left out
    // for an agent that doesn't observe it: one sentence more in each
    // description that returns rows, and in overview's, whose summaries'
    // text is left out the same way. Without it, the tools are as they were.
    const windowed = !!this.ctx?.windowStatusOf;
    const windowNote = windowed ? WINDOW_NOTE : '';
    // extract's offset counts the rows left out for the caller, as the page's
    // place in the window does.
    const extractWindowNote = windowed ? WINDOW_NOTE + EXTRACT_OFFSET_NOTE : '';
    return [
      {
        name: 'stats',
        description:
          'Orient before pulling raw history: per-channel message counts and token totals. ' +
          'messageCountsAllTime is always all-time and all-channel-scope (the underlying index has no ' +
          'range dimension) — it is NOT limited by from/to, only optionally filtered to one channelId. ' +
          'tokenStatsForRange IS scoped to from/to when given. The two are reported separately, never ' +
          'merged, because their range semantics differ.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            from: { type: 'string', description: 'ISO 8601 inclusive lower bound for tokenStatsForRange. Omit for open-ended.' },
            to: { type: 'string', description: 'ISO 8601 inclusive upper bound for tokenStatsForRange. Omit for open-ended.' },
            channelId: { type: 'string', description: 'Restrict both parts of the response to one channel. Accepts a channel label (e.g. "#general") or the raw internal channel id.' },
          },
        },
      },
      {
        name: 'extract',
        description:
          'Fetch raw, uncompressed messages for a time range and/or channel, paginated oldest-first. ' +
          'Use after `stats` to pull the actual content. format:"text" flattens each message to a short ' +
          'readable string (a call of a tool the framework names for sending, editing or saying a message, such as ' +
          'send_message, as its name and its words when it carries words, such as "[telegram--send_message] …", its name ending ", error" when its result, stored after it, is flagged as an error; ' +
          'other tool calls, tool results, thinking and images as bracketed labels, a tool result flagged as an error ending ", error"). ' +
          'format:"raw" keeps structured content, including text, tool arguments and tool results, ' +
          'but leaves out private thinking blocks, including in recognized copies of older extracts. ' +
          'Each row carries `rowKind` when it has a kind ("injection:<namespace>" for a stored context injection, ' +
          'otherwise its metadata.kind) and `tags` (its metadata.tags, such as an MCPL event\'s) when it has those; ' +
          'plain conversation has neither. ' +
          'Two extra modes: (1) aroundId — pass a message id (e.g. from `search`) to get the conversation ' +
          'around it: `before` messages before it, the message itself (anchor:true), and `after` messages ' +
          'after it, in the anchor\'s own channel unless channelId/allChannels says otherwise; from/to/offset/limit ' +
          'do not apply in this mode (at most before+after+1 messages). (2) author/excludeAuthor — keep only (or drop) messages by these ' +
          'authors, and rowKind/excludeRowKind — keep only (or drop) rows of these kinds (exact match on `rowKind`); this is filtered in-process over at most maxScan messages of the window, so a response ' +
          'may report truncated:true with a `resume` object ({windowOffset, offset, afterId}) — repeat the call with ' +
          'those fields added to continue exactly where it stopped. If messages were added or removed in the window ' +
          'meanwhile, the resume re-anchors on afterId and says so (windowChanged), or fails loudly when it can\'t.' +
          extractWindowNote,
        inputSchema: {
          type: 'object' as const,
          properties: {
            from: { type: 'string', description: 'ISO 8601 inclusive lower bound. Omit for open-ended.' },
            to: { type: 'string', description: 'ISO 8601 inclusive upper bound. Omit for open-ended.' },
            channelId: { type: 'string', description: 'Restrict to one channel. Accepts a channel label (e.g. "#general") or the raw internal channel id.' },
            author: AUTHOR_SCHEMA,
            excludeAuthor: EXCLUDE_AUTHOR_SCHEMA,
            rowKind: ROW_KIND_SCHEMA,
            excludeRowKind: EXCLUDE_ROW_KIND_SCHEMA,
            aroundId: { type: 'string', description: 'Message id to center on (as returned by search/extract; a "msg:<id>" hit id works too). Returns the surrounding conversation instead of a range.' },
            before: { type: 'number', description: `With aroundId: messages to include before the anchor (default ${AROUND_DEFAULT}, cap ${AROUND_MAX}).` },
            after: { type: 'number', description: `With aroundId: messages to include after the anchor (default ${AROUND_DEFAULT}, cap ${AROUND_MAX}).` },
            allChannels: { type: 'boolean', description: 'With aroundId: interleave every channel around the anchor\'s time instead of staying in its channel (default false).' },
            limit: { type: 'number', description: `Max messages to return (default ${EXTRACT_DEFAULT_LIMIT}, hard cap ${EXTRACT_MAX_LIMIT}). Must be a non-negative integer.` },
            offset: { type: 'number', description: `Number of matching messages to skip (default 0, capped to ${NATIVE_OFFSET_MAX}). Must be a non-negative integer.` },
            maxScan: { type: 'number', description: `With author/excludeAuthor/rowKind/excludeRowKind: max window messages to examine (default ${EXTRACT_FILTER_DEFAULT_MAX_SCAN}, hard cap ${EXTRACT_FILTER_MAX_MAX_SCAN}).` },
            windowOffset: { type: 'number', description: 'With a scanned filter (author, rowKind…): resume a truncated scan at this position of the window — copy it from the previous response\'s `resume`.' },
            seqMark: { type: 'number', description: 'With windowOffset and no channelId: copy it from `resume`. Lets a resume find messages added behind it since the previous call.' },
            afterId: { type: 'string', description: 'With windowOffset: id of the last message the previous call scanned — copy it from `resume`. Lets a resume notice messages added or removed since, instead of silently skipping one.' },
            format: { type: 'string', enum: ['text', 'raw'], description: 'Content rendering (default "text").' },
          },
        },
      },
      {
        name: 'search',
        description:
          'Search message history for a substring (default) or regex match, within an optional time ' +
          'range/channel window. Narrows candidates via the same query as `extract` before matching, up ' +
          'to maxScan candidates — if the narrowed window is larger than maxScan, the response reports ' +
          'truncated:true up front rather than silently missing later matches; narrow the filter or raise ' +
          'maxScan and retry. When the scan stops early (truncated, or `limit` matches reached) the response ' +
          'carries a `resume` object ({from|to, skipSequences}): repeat the call with its fields to continue ' +
          '(scannedThrough is the same instant, for reading). ' +
          'order:"newest" scans the most recent maxScan messages of the window first — usually what you want ' +
          'for "when did this last come up". author/excludeAuthor narrow by who wrote the message, rowKind/excludeRowKind by the row\'s kind (a match carries `rowKind` when its row has a kind, and `tags`, its metadata.tags, when it has those); ' +
          'wholeWord:true stops "mission" from matching inside "uncommissioned". Each match carries an `id` ' +
          'you can hand to extract({aroundId}) to read the conversation around it. ' +
          'regex:true matching runs under a wall-clock deadline and is cleanly failed ' +
          `(not silently empty) if a pattern is too slow — avoid nested-quantifier patterns like (a+)+.` +
          windowNote,
        inputSchema: {
          type: 'object' as const,
          properties: {
            query: { type: 'string', description: 'Substring (or regex source, when regex:true) to search for.' },
            regex: { type: 'boolean', description: 'Treat query as a regular expression (default false).' },
            caseSensitive: { type: 'boolean', description: 'Case-sensitive match (default false).' },
            wholeWord: { type: 'boolean', description: 'Substring mode only: match whole words, not inside longer words (default false). In regex mode use \\b yourself.' },
            from: { type: 'string', description: 'ISO 8601 inclusive lower bound. Omit for open-ended.' },
            to: { type: 'string', description: 'ISO 8601 inclusive upper bound. Omit for open-ended.' },
            channelId: { type: 'string', description: 'Restrict to one channel. Accepts a channel label (e.g. "#general") or the raw internal channel id.' },
            author: AUTHOR_SCHEMA,
            excludeAuthor: EXCLUDE_AUTHOR_SCHEMA,
            rowKind: ROW_KIND_SCHEMA,
            excludeRowKind: EXCLUDE_ROW_KIND_SCHEMA,
            order: { type: 'string', enum: ['oldest', 'newest'], description: 'Scan and return oldest-first (default) or newest-first.' },
            limit: { type: 'number', description: `Max matches to return (default ${SEARCH_DEFAULT_LIMIT}, hard cap ${SEARCH_MAX_LIMIT}). Must be a non-negative integer.` },
            maxScan: { type: 'number', description: `Max candidate messages to scan (default ${SEARCH_DEFAULT_MAX_SCAN}, hard cap ${SEARCH_MAX_MAX_SCAN}). Must be a whole number, 1 or more.` },
            skipSequences: {
              type: 'array',
              items: { type: 'number' },
              description: 'Continuation only: copy it from the previous response\'s `resume` together with its from/to. Marks the messages at exactly that instant that were already scanned.',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'overview',
        description:
          'Browse a time range when you don\'t know exactly what you\'re looking for yet: returns existing ' +
          'compression summaries as a table of contents, at zero new LLM cost (purely a read over summaries ' +
          'already produced by compression). Spans not yet summarized fall back to raw message counts, ' +
          'marked summarized:false. Omit `level` to let each span show its own coarsest available summary ' +
          '(spans can end up at DIFFERENT levels — the response then reports maxLevelAvailable rather than ' +
          'a single `level`, since no one number would describe a mixed result); pass an exact `level` for ' +
          'flat, single-granularity results instead (finer detail = lower level), and the response then ' +
          'echoes that `level` back. `channelId` (a label like "#general" or the raw internal id) narrows ' +
          'WHICH spans are shown (only spans with at least one message from that channel) and scopes each ' +
          'entry\'s messageCount/tokensEstimate to that channel\'s own numbers (spanMessageCount/' +
          'spanTokensEstimate carry the whole-span totals alongside, for context) — but does NOT scope a ' +
          'kept entry\'s summary TEXT to that channel: compression doesn\'t chunk per-channel, so a ' +
          'summary may describe other channels\' traffic too. A wide or unbounded from/to can be expensive ' +
          'on a cold cache — same cost class as `stats`\'s tokenStatsForRange — since gap-filling still ' +
          'walks the underlying message range wherever nothing has been summarized yet. Response spans are ' +
          'capped at `limit`, keeping the MOST RECENT spans and reporting truncated:true + totalSpans when ' +
          'more exist — narrow the range or raise `limit` to see further back. `from` after `to` is rejected ' +
          'with a clear error rather than silently returning no spans. An entry marked boundaryUncertain:true ' +
          'had a millisecond-timestamp collision at its edge with another span (rare — two distinct messages ' +
          'landing in the same millisecond); its messageCount is still exact but tokensEstimate may be off by ' +
          'a small, bounded amount.' +
          (windowed ? WINDOW_NOTE_OVERVIEW : ''),
        inputSchema: {
          type: 'object' as const,
          properties: {
            from: { type: 'string', description: 'ISO 8601 inclusive lower bound. Omit for open-ended.' },
            to: { type: 'string', description: 'ISO 8601 inclusive upper bound. Omit for open-ended.' },
            channelId: { type: 'string', description: 'Only show spans with traffic from this channel. Accepts a channel label (e.g. "#general") or the raw internal channel id.' },
            level: {
              type: 'number',
              description:
                'Exact summary level to fetch, flat (no fold-reduction across levels). Omit to default to ' +
                'each span\'s own coarsest currently-available summary (a mix of levels across the response ' +
                'is expected and normal), reduced so a folded summary\'s now-superseded child does not also ' +
                'appear alongside a coarser entry that already covers its span.',
            },
            limit: {
              type: 'number',
              description: `Max spans to return, keeping the most recent (default ${OVERVIEW_DEFAULT_LIMIT}, hard cap ${OVERVIEW_MAX_LIMIT}). Must be a non-negative integer.`,
            },
          },
        },
      },
      ...(this.semanticCfg ? [this.semanticSearchTool()] : []),
    ];
  }

  private semanticSearchTool(): ToolDefinition {
    // An undo moves no branch since #291, so with the window lookup an
    // undone message is a hit, marked, rather than dropped off the branch.
    const windowed = !!this.ctx?.windowStatusOf;
    return {
      name: 'semantic_search',
      description:
        'Search your own history by MEANING, not exact words: an embedding index over your raw messages ' +
        '(text plus your own think/journal/skip_reply notes) and every compression summary. Use it when you ' +
        'remember roughly what something was about but not the words — "the night the fluid sim was read ' +
        'back to me as art" — then narrow with `from`/`to`/`channelId` and drill into the exact span with ' +
        '`extract` or `overview` (for a message hit, `extract({ aroundId: messageId })` opens the conversation ' +
        'around it — use the raw `messageId` field, not the `msg:` id). Results are ranked by cosine similarity (score ~0.6+ is a strong match, ' +
        '~0.3 is thematic, below ~0.2 is noise); each hit carries its id (`msg:<id>` or `sum:<id>`), ' +
        'timestamp, channel, kind/level and a snippet. The index catches up with recent messages before ' +
        'searching (bounded, so a huge backlog is reported as `index.behind` rather than blocking; if a ' +
        'background sync is already running, the search waits for that run to finish instead). ' +
        'Purely a read: nothing is written to your history. Hits are checked against your current branch ' +
        `before they come back: ${windowed ? 'a message or ' : 'a message you undid or '}a summary from a branch you left is dropped and ` +
        'counted in index.droppedOffBranch; a message with nothing searchable or whose current channel tag no longer ' +
        'matches the filter is dropped and counted in index.droppedStale. When that leaves fewer than `limit` hits and the index may hold more, it ' +
        'searches again, deeper, down to its first 200 hits; if a search after the first fails, the hits found so ' +
        'far come back, with why in index.searchAgainError. Message snippets ' +
        'always show the current text of the message.' +
        (windowed ? WINDOW_NOTE_SEMANTIC : ''),
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'What you are looking for, in natural language. A sentence works better than keywords.' },
          limit: { type: 'number', description: `Max hits (default ${SEMANTIC_DEFAULT_LIMIT}, cap ${SEMANTIC_MAX_LIMIT}).` },
          from: { type: 'string', description: 'ISO 8601 inclusive lower bound on the message timestamp / summary span start. Omit for open-ended.' },
          to: { type: 'string', description: 'ISO 8601 inclusive upper bound. Omit for open-ended.' },
          channelId: { type: 'string', description: 'Match raw messages by semantic channel tag (label like "#general" or raw id). The tag can be inferred from a send destination as written, not proof of delivery, and may not match history--search or history--extract channel filters, which use stored metadata. Summaries are excluded when this is set; combining it with kinds="summaries" or level is an error.' },
          kinds: { type: 'string', enum: ['messages', 'summaries', 'both'], description: 'What to search: raw messages, compression summaries, or both (default).' },
          level: { type: 'number', description: 'Only summaries of this exact level (implies kinds=summaries).' },
          minScore: { type: 'number', description: 'Drop hits below this cosine score (0..1). Default none.' },
        },
        required: ['query'],
      },
    };
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    try {
      if (!this.cm) {
        // The host's mistake, named for whoever runs it; the agent reads what
        // it can do about it, which is nothing.
        console.error('[history] a tool was called before the host bound the module: call bind(contextManager) before tool dispatch');
        throw new Error(
          "The history tools aren't available: this host hasn't finished setting up the history module, so nothing " +
            "was read. Calling them again won't change that; ask whoever runs this host.",
        );
      }
      switch (call.name) {
        case 'stats':
          return this.handleStats((call.input ?? {}) as StatsInput);
        case 'extract':
          return this.handleExtract((call.input ?? {}) as ExtractInput, this.viewFor(call));
        case 'search':
          return await this.handleSearch((call.input ?? {}) as SearchInput, this.viewFor(call));
        case 'overview':
          return this.handleOverview((call.input ?? {}) as OverviewInput, this.viewFor(call));
        case 'semantic_search':
          return await this.handleSemanticSearch((call.input ?? {}) as SemanticSearchInput, this.viewFor(call));
        default:
          return { success: false, isError: true, error: unknownToolMessage(this.name, call.name, this.getTools()) };
      }
    } catch (error) {
      // Catches our own validation errors (bad ISO date, invalid regex,
      // out-of-range limit/offset/maxScan, unbound module), a regex-search
      // worker timeout or worker-side error (see handleSearch/
      // searchWithRegexWorker — a ReDoS-shaped pattern surfaces here as a
      // clean timeout error, never a hang), and context-manager's
      // capability-absent error ("Chronicle history index unsupported...",
      // thrown by queryMessagesByTime/queryMessagesByChannel/
      // queryMessagesByTimeAndChannel/getChannelMessageCounts/
      // getChannelTokenStats/getSummariesInRange/getMaxSummaryLevel on a
      // chronicle/strategy build that predates the relevant capability) —
      // all surfaced as a normal tool error rather than crashing the module.
      return {
        success: false,
        isError: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async onProcess(_event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    return {};
  }

  /**
   * How one call's caller sees the record (#291), when the framework offers
   * the window lookup (ModuleContext.windowStatusOf); undefined otherwise,
   * and then every entry is as it was before the presentation index. The
   * caller is the agent whose call it is (callerAgentName), or, for a call
   * no agent made (an operator's, a host's), the delivery agent, for marks
   * only. A row the caller is shown is one its window holds and its view
   * keeps (ModuleContext.viewKeeps): a window written down from the record
   * the residents share can hold another agent's stored context injection,
   * or a row a tune-out holds from the residents, which the caller's
   * requests never carry. A row the caller isn't shown is marked
   * (`window`); for an agent's call, another agent's own row (its rounds,
   * its notes, its stored injections) that it isn't shown is left out,
   * unless it observes that agent: seeing another agent's thread is a
   * declared relationship (decision 1), an observe edge, such as a
   * resident's `AgentConfig.observes`. Each row's status is read once per
   * call.
   *
   * The bound context's summaries fold its agent's window, that agent's own
   * rounds and notes among it, so for another agent's call that doesn't
   * observe that agent they are left out too (`leavesSummaries`). That is
   * for now: serving such a caller summaries of its own context is later
   * work. An agent's call where the framework can't say whose context the
   * module is bound to (ModuleContext.agentNameOf missing, or answering
   * that it is no live agent's) leaves them out as well. A call no agent
   * made, and the bound agent's own, read them as before.
   */
  private viewFor(call: ToolCall): CallerView | undefined {
    const ctx = this.ctx;
    if (!ctx?.windowStatusOf) return undefined;
    const caller = call.callerAgentName;
    const forCaller = caller === undefined ? undefined : { forAgent: caller };
    const statuses = new Map<string, WindowStatus | null>();
    // Set once a lookup throws: an agent the framework no longer knows. Its
    // window is taken as holding nothing, so each row is marked not shown.
    let unknown = false;
    const statusOf = (msg: StoredMessage): WindowStatus | null => {
      if (unknown) return null;
      const id = String(msg.id);
      let status = statuses.get(id);
      if (status === undefined) {
        try {
          status = ctx.windowStatusOf!(msg.id, forCaller);
        } catch {
          unknown = true;
          return null;
        }
        statuses.set(id, status);
      }
      return status;
    };
    // Whether the caller's view keeps a row its window holds. Without the
    // lookup, every row its window holds is taken as shown, as before it.
    const kept = new Map<string, boolean>();
    const keeps = (msg: StoredMessage): boolean => {
      if (!ctx.viewKeeps) return true;
      const id = String(msg.id);
      let keep = kept.get(id);
      if (keep === undefined) {
        try {
          keep = ctx.viewKeeps(msg, forCaller);
        } catch {
          unknown = true;
          return false;
        }
        kept.set(id, keep);
      }
      return keep;
    };
    const shown = (msg: StoredMessage): boolean => statusOf(msg) === 'in' && keeps(msg);
    const observed = new Map<string, boolean>();
    const observes = (owner: string): boolean => {
      let sees = observed.get(owner);
      if (sees === undefined) {
        try {
          sees = ctx.observes?.(caller!, owner) ?? false;
        } catch {
          sees = false;
        }
        observed.set(owner, sees);
      }
      return sees;
    };
    let leavesSummaries = false;
    if (caller !== undefined) {
      let bound: string | undefined;
      try {
        bound = this.cm ? ctx.agentNameOf?.(this.cm) : undefined;
      } catch {
        bound = undefined;
      }
      leavesSummaries = bound === undefined || (bound !== caller && !observes(bound));
    }
    return {
      mark: (msg) => {
        const status = statusOf(msg);
        if (unknown) return 'not-shown';
        if (status === 'undone') return 'undone';
        if (status === 'out' || status === 'absent') return 'not-shown';
        return status === 'in' && !keeps(msg) ? 'not-shown' : undefined;
      },
      leaves: (msg) => {
        if (caller === undefined) return false;
        // A stored injection from before the audience stamp names its agent
        // in its own mark: it is that agent's context, as every view reads it.
        const owner = audienceOf(msg.metadata)?.ownRowOf ?? storedInjectionMarkOf(msg.metadata)?.agent;
        if (owner === undefined || owner === caller) return false;
        return !shown(msg) && !observes(owner);
      },
      leavesSummaries,
    };
  }

  // ==========================================================================
  // stats
  // ==========================================================================

  private handleStats(input: StatsInput): ToolResult {
    const channelId = this.resolveChannel(input.channelId);
    const fromMs = parseIsoDate(input.from, 'from');
    const toMs = parseIsoDate(input.to, 'to');
    const cm = this.cm as ContextManager;

    let messageCountsAllTime: ChannelCount[] = cm.getChannelMessageCounts();
    let tokenStatsForRange: ChannelTokenStats = cm.getChannelTokenStats({ fromMs, toMs });

    if (channelId) {
      messageCountsAllTime = messageCountsAllTime.filter((c) => c.channelId === channelId);
      tokenStatsForRange = {
        // Totals stay whole-range (they're documented as store-wide-for-the-range,
        // not per-channel); only the byChannel breakdown is narrowed. Labeling the
        // field `byChannel` (rather than folding a channel-filtered total into
        // totalMessages/totalTokensEstimate) keeps this from reading as a
        // misleadingly-merged single-channel total.
        totalMessages: tokenStatsForRange.totalMessages,
        totalTokensEstimate: tokenStatsForRange.totalTokensEstimate,
        byChannel: tokenStatsForRange.byChannel.filter((c) => c.channelId === channelId),
      };
    }

    return {
      success: true,
      data: {
        query: { from: input.from ?? null, to: input.to ?? null, channelId: input.channelId ?? null },
        messageCountsAllTime,
        tokenStatsForRange,
      },
    };
  }

  // ==========================================================================
  // extract
  // ==========================================================================

  private handleExtract(input: ExtractInput, view?: CallerView): ToolResult {
    if (input.aroundId !== undefined) return this.handleExtractAround(input, view);
    const aroundOnly = (['before', 'after', 'allChannels'] as const).filter((k) => input[k] !== undefined);
    if (aroundOnly.length > 0) {
      const one = aroundOnly.length === 1;
      throw new Error(
        `Nothing was read: ${quotedList(aroundOnly, 'and')} ${one ? 'goes' : 'go'} with "aroundId", which reads the ` +
          `conversation around one message. Pass aroundId too, or leave ${one ? 'it' : 'them'} out to read a range ` +
          'with "from", "to" and "channelId".',
      );
    }
    const channelId = this.resolveChannel(input.channelId);
    const fromMs = parseIsoDate(input.from, 'from');
    const toMs = parseIsoDate(input.to, 'to');
    const limit = clampCount(input.limit, EXTRACT_DEFAULT_LIMIT, EXTRACT_MAX_LIMIT, 'limit', 'read');
    const offset = clampCount(input.offset, 0, NATIVE_OFFSET_MAX, 'offset', 'read');
    const format = input.format ?? 'text';
    const authorFilter = buildScanFilter('read', input);

    const cm = this.cm as ContextManager;
    const resumeOnly = (['windowOffset', 'afterId', 'seqMark'] as const).filter((k) => input[k] !== undefined);
    if (!authorFilter && resumeOnly.length > 0) {
      const one = resumeOnly.length === 1;
      throw new Error(
        `Nothing was read: ${quotedList(resumeOnly, 'and')} ${one ? 'resumes' : 'resume'} a filtered extract ` +
          `(one with "author", "excludeAuthor", "rowKind" or "excludeRowKind"), so ${one ? 'it goes' : 'they go'} with ` +
          `the same arguments as the call that returned ${one ? 'it' : 'them'}: repeat that call with the fields of its ` +
          '"resume". To page through a range without such a filter, use "offset".',
      );
    }

    if (authorFilter) {
      // A row left out for the caller (viewFor) is one the filter doesn't
      // keep, counted in leftOut.
      let leftOut = 0;
      const keeps = (m: StoredMessage): boolean => {
        if (!authorFilter(m)) return false;
        if (!view?.leaves(m)) return true;
        leftOut++;
        return false;
      };
      // No native author index: page through the time/channel window and
      // filter here. offset/limit apply to the FILTERED sequence. Stop as
      // soon as the requested page is full; otherwise scan to maxScan. Only
      // an exhausted window yields an exact matchedCount — anything else is
      // reported as truncated with a resume point, never as a total.
      //
      // Resume is by WINDOW POSITION (`windowOffset`), never by timestamp: a
      // channel-scoped window pages in append order, and Discord catch-up
      // appends old-timestamped messages late, so "continue from the last
      // timestamp seen" would skip them.
      // A filtered extract has to examine at least 1 message.
      const maxScan = clampCount(
        input.maxScan, EXTRACT_FILTER_DEFAULT_MAX_SCAN, EXTRACT_FILTER_MAX_MAX_SCAN, 'maxScan', 'read', 1,
      );
      const requestedOffset = clampCount(input.windowOffset, 0, NATIVE_OFFSET_MAX, 'windowOffset', 'read');
      // A position is only meaningful against the window it was taken in:
      // a removal before it (every discord:delete, host hide) shifts
      // later positions left, and a message inserted before it (a
      // time-ordered window with backfill) shifts them right. Either would
      // silently skip or repeat a message. afterId pins the position to the
      // message that was there; relocate it if the window moved.
      const { windowOffset, shift } = this.relocateWindowOffset(
        requestedOffset,
        input.afterId,
        { fromMs, toMs, channelId },
      );
      // A time-ordered window (no channelId) can also take an older-stamped
      // insertion BEFORE the cursor; paired with a removal there, positions
      // balance out (shift 0) and afterId alone can't see it. Appends carry
      // the highest sequences, so everything appended since the previous
      // call is the store's append tail above its seqMark: check those
      // directly. (A channel window pages in append order, so an append
      // always lands after the cursor and is simply scanned.)
      const seqMarkNow = channelId === undefined ? this.storeSeqMark() : undefined;
      let missed: StoredMessage[] = [];
      let unverified = false;
      if (channelId === undefined && windowOffset > 0) {
        if (typeof input.seqMark !== 'number') {
          throw new Error(
            'Nothing was read: "windowOffset" without "channelId" needs the "seqMark" from the same "resume". Copy the ' +
              'fields of the previous response\'s "resume" into the call.',
          );
        }
        const cursor = cm.queryMessagesByTimeAndChannel({ fromMs, toMs, limit: 1, offset: windowOffset - 1 }).messages[0];
        if (cursor) {
          const ct = cursor.timestamp.getTime();
          const r = this.appendedSince(input.seqMark, (m) => {
            const ts = m.timestamp.getTime();
            if ((fromMs !== undefined && ts < fromMs) || (toMs !== undefined && ts > toMs)) return false;
            return ts < ct || (ts === ct && m.sequence < cursor.sequence);
          });
          missed = r.messages;
          unverified = !r.complete;
        }
      }
      const page: StoredMessage[] = [];
      let kept = 0;
      let scanned = 0;
      let lastScanned: StoredMessage | undefined;
      // Window position just past the last message put on the page, that
      // message, and the rows left out up to it: a page-full stop resumes
      // there, so the rows the lookahead passed after it are the next page's
      // to count.
      let afterPage = windowOffset;
      let lastOnPage: StoredMessage | undefined;
      let leftOutAtPage = 0;
      let exhausted = false;
      let pageFull = false;
      outer: for (;;) {
        const want = Math.min(FILTER_SCAN_PAGE, maxScan - scanned);
        if (want <= 0) break;
        const chunk = cm.queryMessagesByTimeAndChannel({
          fromMs,
          toMs,
          channelId,
          limit: want,
          offset: Math.min(windowOffset + scanned, NATIVE_OFFSET_MAX),
        }).messages;
        for (const m of chunk) {
          scanned++;
          lastScanned = m;
          if (!keeps(m)) continue;
          if (kept >= offset && page.length < limit) {
            page.push(m);
            afterPage = windowOffset + scanned;
            lastOnPage = m;
            leftOutAtPage = leftOut;
          }
          kept++;
          if (limit > 0 && page.length >= limit && kept > offset + limit) {
            // One filtered match beyond the page proves there is more;
            // no need to keep scanning.
            pageFull = true;
            break outer;
          }
        }
        if (chunk.length < want) {
          exhausted = true;
          break;
        }
      }
      if (!exhausted && !pageFull && scanned >= maxScan) {
        // Probe one past maxScan: a window of exactly maxScan is complete.
        const next = cm.queryMessagesByTimeAndChannel({
          fromMs,
          toMs,
          channelId,
          limit: 1,
          offset: Math.min(windowOffset + scanned, NATIVE_OFFSET_MAX),
        }).messages;
        if (next.length === 0) exhausted = true;
      }
      const counted = pageFull ? leftOutAtPage : leftOut;
      return {
        success: true,
        data: {
          // A resumed scan (windowOffset > 0) only saw the window from that
          // position on, so its count is named for that — never a total. A
          // page-full stop's lookahead match lies past the resume point and
          // is left out, so counts add up across a chain of resumes, and so
          // do the rows left out on the way to it, which the resume scans.
          ...(() => {
            const n = pageFull ? kept - 1 : kept;
            const base = windowOffset > 0 ? 'matchedSinceWindowOffset' : 'matchedCount';
            return { [exhausted ? base : `${base}AtLeast`]: n };
          })(),
          returned: page.length,
          ...(counted > 0 ? { leftOut: counted } : {}),
          scanned,
          truncated: !exhausted,
          ...(shift !== 0 || missed.length > 0 || unverified
            ? {
                windowChanged: {
                  shift,
                  ...(unverified
                    ? {
                        unverified: true,
                        unverifiedNote:
                          `More than ${APPENDED_SCAN_CAP} messages were appended since the previous call; only the newest ` +
                          'were checked, so messages may have been added behind the resume point unseen. Restart without ' +
                          'windowOffset, or narrow with from/to/channelId, if that matters.',
                      }
                    : {}),
                  ...(channelId === undefined
                    ? {
                        addedBefore: missed.length,
                        // the ones this filter would have kept — fetch them with extract({aroundId})
                        missedIds: missed.filter((m) => authorFilter(m) && !view?.leaves(m)).map((m) => String(m.id)),
                      }
                    : {}),
                  note:
                    missed.length > 0 || shift > 0
                      ? `${missed.length || shift} message(s) were added to the window before the resume point since the previous call; this scan chain did not see them` +
                        (channelId === undefined ? ' (matching ones listed in missedIds).' : '.')
                      : shift < 0
                        ? `${-shift} message(s) before the resume point were removed since the previous call; the resume was re-anchored, nothing skipped.`
                        : 'No change found behind the resume point, but the check was incomplete (see unverifiedNote).',
                },
              }
            : {}),
          ...(!exhausted
            ? (() => {
                // pageFull: resume just past the last returned message, no
                // skip. maxScan: resume past everything scanned, still owing
                // whatever part of `offset` was not yet consumed.
                // afterId = the message at position windowOffset-1 (see
                // relocateWindowOffset). When nothing was scanned (no
                // chunk came back), carry the incoming anchor forward.
                const mark = seqMarkNow !== undefined ? { seqMark: seqMarkNow } : {};
                const resume = pageFull
                  ? { windowOffset: afterPage, offset: 0, afterId: idOrNull(lastOnPage) ?? input.afterId ?? null, ...mark }
                  : {
                      windowOffset: windowOffset + scanned,
                      offset: Math.max(0, offset - kept),
                      afterId: idOrNull(lastScanned) ?? input.afterId ?? null,
                      ...mark,
                    };
                return {
                  resume,
                  hint:
                    (pageFull
                      ? 'More matching messages exist. '
                      : `Stopped after scanning ${scanned} messages of the window without reaching its end` +
                        (page.length === 0 ? ', so returning none is not a negative result for the window. ' : '. ')) +
                    `Continue by repeating this call with the same arguments plus ` +
                    `the fields of \`resume\` (windowOffset:${resume.windowOffset}, offset:${resume.offset}, afterId).`,
                };
              })()
            : {}),
          messages: this.projectExtractPage(page, format, view),
        },
      };
    }

    // One extra row answers "is there another page" in every case. The
    // native matchedCount is a true total only for channel-scoped queries;
    // for time-only/unfiltered ones it is just the page size (see
    // edgeWindow), so it is reported only where it means what it says.
    const result = cm.queryMessagesByTimeAndChannel({
      fromMs,
      toMs,
      channelId,
      limit: limit + 1,
      offset,
    });
    const fetched = result.messages.slice(0, limit);
    // Rows left out for the caller (viewFor) leave the page; the page's
    // place in the window, and so offset and hasMore, stay the window's.
    const page = view ? fetched.filter((msg) => !view.leaves(msg)) : fetched;
    const leftOut = fetched.length - page.length;

    return {
      success: true,
      data: {
        ...(channelId !== undefined ? { matchedCount: result.matchedCount } : {}),
        returned: page.length,
        ...(leftOut > 0 ? { leftOut } : {}),
        hasMore: result.messages.length > limit,
        messages: this.projectExtractPage(page, format, view),
      },
    };
  }

  /**
   * `extract({aroundId})` — the conversation around one message, like
   * Discord's fetch_around. Neighbours are by (timestamp, sequence): first
   * the anchor's own millisecond in sequence order, then, for whatever a
   * side still needs, the nearest messages strictly before/after it (both
   * via edgeWindow, which is exact by timestamp).
   */
  private handleExtractAround(input: ExtractInput, view?: CallerView): ToolResult {
    const windowFields = (['from', 'to', 'offset', 'windowOffset', 'limit'] as const).filter((k) => input[k] !== undefined);
    if (windowFields.length > 0) {
      throw new Error(
        `Nothing was read: "aroundId" picks its own window, so it doesn't take ${quotedList(windowFields, 'or')}. Size ` +
          'the window with "before" and "after", or leave out "aroundId" to read a range.',
      );
    }
    if (input.rowKind !== undefined || input.excludeRowKind !== undefined) {
      throw new Error(
        'Nothing was read: "aroundId" reads the whole conversation around one message, so row-kind filters don\'t apply ' +
          'to it. To find rows of a kind, use history--search or history--extract with "rowKind".',
      );
    }
    if (input.author !== undefined || input.excludeAuthor !== undefined) {
      throw new Error(
        'Nothing was read: "aroundId" reads the whole conversation around one message, so author filters don\'t ' +
          'apply to it. To find someone\'s messages, use history--search or history--extract with "author".',
      );
    }
    if (input.allChannels && input.channelId !== undefined) {
      throw new Error(
        'Nothing was read: "channelId" and "allChannels" can\'t go together. Leave out "channelId" to read around the ' +
          'message in every channel, or leave out both to read around it in its own channel.',
      );
    }
    const before = clampCount(input.before, AROUND_DEFAULT, AROUND_MAX, 'before', 'read');
    const after = clampCount(input.after, AROUND_DEFAULT, AROUND_MAX, 'after', 'read');
    const format = input.format ?? 'text';
    const cm = this.cm as ContextManager;

    // semantic_search (#173) hands out `msg:<id>` / `sum:<id>`; accept the
    // message form as-is, and say plainly what a summary id is.
    const rawId = String(input.aroundId);
    if (/^sum:/.test(rawId)) {
      throw new Error(
        `Nothing was read: ${shown(rawId)} is a compression summary, not a message. history--overview reads ` +
          'summaries; "aroundId" takes a message, such as ' +
          (this.semanticCfg
            ? 'the "messageId" of a history--semantic_search hit.'
            : 'the "id" of a history--search or history--extract result.'),
      );
    }
    const found = cm.getMessage(rawId.replace(/^msg:/, ''));
    // A row left out for the caller (viewFor) is answered as one not there.
    const anchor = found && !view?.leaves(found) ? found : null;
    if (!anchor) {
      throw new Error(
        `Nothing was read: no message in your history has the id ${shown(input.aroundId)}. Pass the "id" ` +
          'of a history--search or history--extract result' +
          (this.semanticCfg ? ', or the "messageId" of a history--semantic_search hit.' : '.'),
      );
    }
    const anchorId = String(anchor.id);
    const anchorChannel = getChannelId(anchor);
    const channelId = input.allChannels ? undefined : (this.resolveChannel(input.channelId) ?? anchorChannel);
    const t = anchor.timestamp.getTime();

    // The anchor's own millisecond first, whole and in sequence order —
    // that is the (timestamp, sequence) order the neighbours are defined
    // by, and it may hold many messages (a backfill burst). Then only if a
    // side still needs more, the nearest messages strictly before / after
    // that millisecond (edgeWindow is exact by timestamp).
    let ties: StoredMessage[];
    if (channelId !== undefined) {
      const n = cm.queryMessagesByTimeAndChannel({ fromMs: t, toMs: t, channelId, limit: 0 }).matchedCount;
      if (n > AROUND_TIE_CAP) throw tieCapError(anchorId, t, channelId);
      ties = cm.queryMessagesByTimeAndChannel({ fromMs: t, toMs: t, channelId, limit: n }).messages;
    } else {
      ties = cm.queryMessagesByTime({ fromMs: t, toMs: t, limit: AROUND_TIE_CAP + 1 }).messages;
      if (ties.length > AROUND_TIE_CAP) throw tieCapError(anchorId, t, undefined);
    }
    ties = [...ties].sort((x, y) => x.sequence - y.sequence);
    const idx = ties.findIndex((m) => String(m.id) === anchorId);
    if (idx === -1) {
      // The anchor is in the store and every message of its millisecond in
      // `channelId` was fetched, so only an explicit channelId excludes it.
      throw new Error(
        `Nothing was read: message ${shown(anchorId)} isn't in channel ${shown(input.channelId)}` +
          (anchorChannel ? ` (it's in ${shown(anchorChannel)}).` : '.') +
          ' Leave out "channelId" to read around it in its own channel.',
      );
    }
    const tiesBefore = ties.slice(Math.max(0, idx - before), idx);
    const tiesAfter = ties.slice(idx + 1, idx + 1 + after);
    const needBefore = before - tiesBefore.length;
    const needAfter = after - tiesAfter.length;
    const earlier =
      needBefore > 0 ? this.edgeWindow({ toMs: t - 1, channelId, n: needBefore, side: 'newest' }).messages.reverse() : [];
    const later = needAfter > 0 ? this.edgeWindow({ fromMs: t + 1, channelId, n: needAfter, side: 'oldest' }).messages : [];
    const around = [...earlier, ...tiesBefore, ties[idx]!, ...tiesAfter, ...later];
    const window = view ? around.filter((m) => !view.leaves(m)) : around;
    const leftOut = around.length - window.length;
    return {
      success: true,
      data: {
        anchorId,
        channelId: channelId ?? null,
        returned: window.length,
        ...(leftOut > 0 ? { leftOut } : {}),
        messages: this.projectExtractPage(window, format, view).map((m) => ({
          ...m,
          ...(m.id === anchorId ? { anchor: true } : {}),
        })),
      },
    };
  }

  private projectExtractPage(page: StoredMessage[], format: 'text' | 'raw', view?: CallerView) {
    const messages = page.map((msg) => ({
      id: String(msg.id),
      timestamp: msg.timestamp.toISOString(),
      participant: msg.participant,
      author: authorName(msg),
      channelId: getChannelId(msg) ?? null,
      ...rowClass(msg),
      ...windowField(view?.mark(msg)),
      content: format === 'raw' ? msg.content : flattenContent(msg.content, this.failedSpeech(msg)),
    }));
    return format === 'raw'
      ? projectRawMessages(messages, () => this.extractCallHistory(Math.max(...page.map((m) => m.sequence))))
      : messages;
  }

  private *extractCallHistory(sequence: number): Iterable<StoredMessage> {
    const cm = this.cm as ContextManager;
    const options = { resolveBlobs: false };
    // Filtered and timestamp-ordered pages don't have a store offset. Find
    // the newest returned row by append sequence, so we also cover calls
    // that fall between (but are filtered out of) the returned rows.
    let lo = 0;
    const count = cm.getMessageCount();
    let end = count;
    while (lo < end) {
      const mid = lo + Math.floor((end - lo) / 2);
      const row = cm.getMessageWindow(mid, 1, options).messages[0];
      if (row?.sequence === sequence) {
        end = mid + 1;
        break;
      }
      if (row && row.sequence < sequence) lo = mid + 1;
      else end = mid;
    }
    // Calls normally precede results. Read backwards in bounded batches
    // and let the lookup stop as soon as it has found its match.
    for (let stop = end; stop > 0;) {
      const start = Math.max(0, stop - 128);
      const rows = cm.getMessageWindow(start, stop - start, options).messages;
      for (let i = rows.length - 1; i >= 0; i--) yield rows[i]!;
      stop = start;
    }
    // A later call with the same ID can also identify a legacy result.
    for (let start = end; start < count; start += 128) {
      yield* cm.getMessageWindow(start, Math.min(128, count - start), options).messages;
    }
  }

  // ==========================================================================
  // search
  // ==========================================================================

  private async handleSearch(input: SearchInput, view?: CallerView): Promise<ToolResult> {
    // A finite number is searched as its text, as a regular expression made
    // from it reads it; any other value that isn't text is refused.
    const given: unknown = input.query;
    const query = typeof given === 'number' && Number.isFinite(given) ? String(given) : given;
    if (typeof query !== 'string' || query === '') {
      throw new Error(
        'Nothing was searched: "query" must be the text to look for; ' +
          `${given === undefined ? 'this call gave none' : `it's ${shown(given)}`}.`,
      );
    }
    const channelId = this.resolveChannel(input.channelId);
    const fromMs = parseIsoDate(input.from, 'from');
    const toMs = parseIsoDate(input.to, 'to');
    const limit = clampCount(input.limit, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT, 'limit', 'searched');
    // A search has to scan at least 1 message.
    const maxScan = clampCount(input.maxScan, SEARCH_DEFAULT_MAX_SCAN, SEARCH_MAX_MAX_SCAN, 'maxScan', 'searched', 1);
    const caseSensitive = input.caseSensitive ?? false;
    const flags = caseSensitive ? '' : 'i';
    const order = input.order ?? 'oldest';
    if (order !== 'oldest' && order !== 'newest') {
      throw new Error(
        `Nothing was searched: "order" must be "oldest" or "newest", or left out for "oldest"; it's ${shown(input.order)}.`,
      );
    }
    if (input.wholeWord && input.regex) {
      throw new Error(
        'Nothing was searched: "wholeWord" applies to a search for text, not a regular expression. In a regular ' +
          'expression, write \\b around the pattern instead, or set "regex" to false.',
      );
    }
    const authorFilter = buildScanFilter('searched', input);

    // Validate regex SYNTAX up front — an invalid pattern is a clean tool
    // error, not a crash mid-scan. This does NOT bound match TIME (a
    // syntactically valid pattern can still backtrack catastrophically),
    // which is why regex-mode matching itself runs on a worker below rather
    // than here.
    if (input.regex) {
      try {
        new RegExp(query, flags);
      } catch (error) {
        // V8's message restates the pattern; the reason alone follows it.
        const reason = (error instanceof Error ? error.message : String(error))
          .replace(/^Invalid regular expression: \/.*\/[a-z]*: /s, '');
        throw new Error(
          `Nothing was searched: "query" ${shown(query)} isn't a valid regular expression (${reason}). ` +
            'Fix the pattern, or set "regex" to false to search for the text as written.',
        );
      }
    }
    const needle = caseSensitive ? query : query.toLowerCase();

    const cm = this.cm as ContextManager;
    // The candidate window is the oldest (order:"oldest") or newest
    // (order:"newest", via edgeWindow — see there for why not an offset
    // tail) maxScan messages of the time/channel range. Oversize is
    // detected up front rather than
    // silently scanning maxScan candidates and returning as if that were the
    // whole window. See the tool description's `truncated` contract.
    //
    // Continuation: `skipSequences` names what the previous call already
    // scanned at exactly the resume bound's millisecond (the bound is
    // inclusive). Identified by sequence range rather than a count, so a
    // message removed at that millisecond, or appended there (a new
    // message always gets the highest sequence), between calls neither
    // shifts the skip onto an unscanned message nor hides the new one.
    const skipRange = parseSkipSequences(input.skipSequences);
    const edgeMs = order === 'oldest' ? fromMs : toMs;
    if (skipRange && edgeMs === undefined) {
      throw new Error(
        `Nothing was searched: "skipSequences" goes with the "${order === 'oldest' ? 'from' : 'to'}" from the same ` +
          '"resume". Copy the fields of the previous response\'s "resume" into the call, or leave "skipSequences" ' +
          'out for a new search.',
      );
    }
    const isSkipped = (m: StoredMessage) =>
      !!skipRange && m.timestamp.getTime() === edgeMs && m.sequence >= skipRange[0] && m.sequence <= skipRange[1];
    let windowMessages: StoredMessage[];
    let truncated: boolean;
    let unscanned: number | undefined;
    {
      // Over-fetch by the number of messages at the edge millisecond (the
      // only ones that can be skipped), then drop the skipped ones.
      const edgeTies = skipRange ? this.countAtMs(edgeMs!, channelId) : 0;
      const w = this.edgeWindow({ fromMs, toMs, channelId, n: maxScan + edgeTies, side: order });
      const pool = skipRange ? w.messages.filter((m) => !isSkipped(m)) : w.messages;
      truncated = w.more || pool.length > maxScan;
      windowMessages = pool.slice(0, maxScan);
      if (w.total !== undefined) unscanned = w.total - (w.messages.length - pool.length) - windowMessages.length;
    }
    const candidatePoolSize = windowMessages.length;
    const byAuthor = authorFilter ? windowMessages.filter(authorFilter) : windowMessages;
    // A row left out for the caller (viewFor) is no candidate. Beside each
    // candidate, how many were left out before it.
    const candidates: StoredMessage[] = [];
    const leftOutBefore: number[] = [];
    let leftOutOfPool = 0;
    for (const m of byAuthor) {
      if (view?.leaves(m)) { leftOutOfPool++; continue; }
      candidates.push(m);
      leftOutBefore.push(leftOutOfPool);
    }
    // A scan stopped at `limit` resumes after its last scanned candidate, so
    // the rows left out past it are the next call's to count, as extract's
    // page-full stop counts them (leftOutAtPage): counts add up across a
    // chain of resumes.
    const poolInfo = (scanned: number) => {
      const leftOut = scanned > 0 && scanned < candidates.length ? leftOutBefore[scanned - 1]! : leftOutOfPool;
      return {
        candidatePoolSize,
        // afterAuthorFilter: the count after the call's filters, author and
        // row kind alike; the name predates the row-kind filter.
        ...(authorFilter ? { afterAuthorFilter: byAuthor.length } : {}),
        ...(leftOut > 0 ? { leftOut } : {}),
        order,
      };
    };
    // Where the scan stopped, when it stopped before the end of the window
    // the caller asked about: either `limit` matches came first (the rest of
    // the pool was never looked at) or the pool itself was truncated. The
    // timestamp is the continuation point — from: (oldest) / to: (newest).
    // Boundary is inclusive, so a message at exactly that instant may repeat.
    const resumeInfo = (scanned: number, matched: number): Record<string, unknown> => {
      const stoppedEarly = scanned < candidates.length;
      if (!stoppedEarly && !truncated) return {};
      // Stopped at limit: the last candidate actually looked at. Scanned the
      // whole (truncated) pool: the pool's own far edge — which may lie past
      // the last filtered candidate.
      const last = stoppedEarly ? candidates[scanned - 1] : windowMessages[windowMessages.length - 1];
      if (!last) return {};
      const at = last.timestamp.toISOString();
      const bound = order === 'oldest' ? 'from' : 'to';
      // The continuation bound is inclusive, so the next window starts with
      // every message at exactly `at`. Hand back the sequence range already
      // scanned there: this call's messages at `at` up to the stop, plus —
      // when `at` is still the incoming bound — the range the previous
      // call had already covered. Within one millisecond the pool is in
      // sequence order, so every message at `at` whose sequence lies in the
      // union was scanned; anything appended later sorts outside it.
      const atMs = last.timestamp.getTime();
      const stop = windowMessages.indexOf(last);
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i <= stop; i++) {
        const m = windowMessages[i]!;
        if (m.timestamp.getTime() !== atMs) continue;
        lo = Math.min(lo, m.sequence);
        hi = Math.max(hi, m.sequence);
      }
      if (skipRange && atMs === edgeMs) {
        lo = Math.min(lo, skipRange[0]);
        hi = Math.max(hi, skipRange[1]);
      }
      const resume = { [bound]: at, skipSequences: [lo, hi] as [number, number] };
      return {
        scannedThrough: at,
        resume,
        hint:
          (stoppedEarly
            ? 'Stopped at limit; more candidates remain. '
            : matched === 0
              ? `No match among the ${order} ${candidatePoolSize} ${candidatePoolSize === 1 ? 'message' : 'messages'} ` +
                'scanned (maxScan); ' +
                (unscanned === undefined
                  ? 'the rest of this range was not searched'
                  : `${unscanned} more in this range ${unscanned === 1 ? 'was' : 'were'} not searched`) +
                ', so this is not a negative result for the range. '
              : `Only the ${order} ${candidatePoolSize} messages of this range were scanned (maxScan). `) +
          `Continue by repeating the call with the fields of \`resume\` (${bound}:"${at}" and skipSequences), ` +
          `or raise limit/maxScan, or narrow with ${[channelId === undefined ? 'channelId' : null, stoppedEarly && input.author === undefined ? 'author' : null, 'dates'].filter((w) => w !== null).join('/')}.`,
      };
    };

    if (input.regex) {
      // Regex matching against caller-supplied patterns is ReDoS-shaped: a
      // pathological pattern (e.g. `(a+)+$`) can take catastrophically long
      // against one candidate string, and a synchronous RegExp.exec() on
      // this thread would block the WHOLE framework's event loop — every
      // agent's turns, health checks, timers — for as long as it runs, with
      // no way to interrupt it from this same thread. Route matching
      // through a worker thread instead, which can be forcibly terminated
      // on a deadline. See search-regex-worker.ts's header for the full
      // rationale.
      const { matches, scanned } = await this.searchWithRegexWorker(candidates, query, flags, limit, view);
      return { success: true, data: { scanned, ...poolInfo(scanned), truncated, ...resumeInfo(scanned, matches.length), matches } };
    }

    // Plain substring search (String.prototype.indexOf) is inherently
    // linear in input length — no ReDoS-equivalent risk — so it stays
    // in-process. This is also the common case, so it pays no worker-spawn
    // overhead.
    const matches: SearchMatch[] = [];
    let scanned = 0;
    for (const msg of candidates) {
      // Check the limit BEFORE doing any work for this candidate — not
      // after pushing a match — so limit:0 (a valid clampCount value: it's
      // >= 0) correctly yields zero matches instead of one. Checking
      // post-push would always let through the match that first reaches
      // the limit. Same fix mirrored in search-regex-worker.ts's loop.
      if (matches.length >= limit) break;
      scanned++;
      const text = flattenContent(msg.content);
      const hit = matchSubstring(text, needle, caseSensitive, input.wholeWord ?? false);
      if (!hit) continue;
      matches.push({
        id: String(msg.id),
        timestamp: msg.timestamp.toISOString(),
        participant: msg.participant,
        author: authorName(msg),
        channelId: getChannelId(msg) ?? null,
        ...rowClass(msg),
        ...windowField(view?.mark(msg)),
        snippet: this.hitSnippet(msg, text, hit.index, hit.length),
      });
    }

    return {
      success: true,
      data: { scanned, ...poolInfo(scanned), truncated, ...resumeInfo(scanned, matches.length), matches },
    };
  }

  private failedSpeech(msg: StoredMessage): ReadonlySet<string> {
    const pending = new Set<string>();
    for (const block of msg.content as ContentBlock[]) if (block.type === 'tool_use' && speechOf(block.name, block.input)) pending.add(block.id);
    if (!pending.size) return NO_FAILURES;
    const cm = this.cm as ContextManager;
    const fromMs = msg.timestamp.getTime();
    const failed = new Set<string>();
    const answer = (blocks: ContentBlock[]) => {
      for (const block of blocks) {
        if (block.type === 'tool_result' && pending.delete(block.toolUseId) && block.isError) failed.add(block.toolUseId);
      }
    };
    answer(msg.content as ContentBlock[]);
    let past = false;
    let body = msg.bodyGroupId;
    for (let offset = 0; pending.size > 0; offset++) {
      const later = cm.queryMessagesByTime({ fromMs, limit: 1, offset }).messages[0];
      if (!later) break;
      if (!past) {
        if (later.timestamp.getTime() > fromMs) break;
        past = String(later.id) === String(msg.id);
        continue;
      }
      const blocks = later.content as ContentBlock[];
      if (later.bodyGroupId === undefined || later.bodyGroupId !== body) {
        if (blocks.some((block) => block.type === 'tool_use') || !blocks.some((block) => block.type === 'tool_result')) break;
        body = later.bodyGroupId;
      }
      answer(blocks);
    }
    return failed;
  }

  private hitSnippet(msg: StoredMessage, text: string, index: number, length: number): string {
    const content = msg.content as ContentBlock[];
    const failed = this.failedSpeech(msg);
    const spans = blockSpans(content);
    for (const { block, at, label } of spans) {
      if (block.type !== 'tool_use') continue;
      const said = speechOf(block.name, block.input);
      const wordsAt = at + label.length - (said?.words.length ?? 0);
      if (said && index >= wordsAt && index < at + label.length && index + length <= at + label.length) {
        return `[${block.name}${failed.has(block.id) ? ERROR_MARK : ''}] ${snippetAround(said.words, index - wordsAt, length)}`;
      }
    }
    if (!failed.size) return snippetAround(text, index, length);
    const marks = spans.flatMap(({ block, at }) => (block.type === 'tool_use' && failed.has(block.id) ? [at + 1 + block.name.length] : []));
    const moved = (i: number) => i + ERROR_MARK.length * marks.filter((mark) => mark <= i).length;
    return snippetAround(flattenContent(content, failed), moved(index), moved(index + length) - moved(index));
  }

  /**
   * Run regex matching for `search` on a worker thread with a hard
   * wall-clock deadline, so a catastrophically-backtracking pattern can be
   * forcibly killed instead of hanging the framework. One worker per call
   * (not per candidate — spawn overhead would dominate at scale; not a
   * persistent pool — a fresh worker per call means one bad pattern can
   * never contaminate a later search). Always terminated on the way out,
   * success or failure, so nothing lingers.
   *
   * On timeout or a worker-side error this THROWS (caught by
   * handleToolCall's try/catch, same as every other error path in this
   * module) rather than returning an empty match list — a timed-out search
   * must never be indistinguishable from a clean "no matches" result.
   */
  private async searchWithRegexWorker(
    candidates: StoredMessage[],
    pattern: string,
    flags: string,
    limit: number,
    view?: CallerView,
  ): Promise<{ matches: SearchMatch[]; scanned: number }> {
    const texts = candidates.map((msg) => flattenContent(msg.content));
    let worker: Worker | undefined;
    try {
      const { matches: rawMatches, scanned } = await new Promise<{ matches: SearchWorkerMatch[]; scanned: number }>(
        (resolve, reject) => {
          worker = new Worker(SEARCH_WORKER_PATH, { workerData: { texts, pattern, flags, limit } });
          const timer = setTimeout(() => {
            reject(
              new Error(
                `The search stopped, and returned nothing: matching the regular expression ${shown(pattern)} ` +
                  `against up to ${texts.length} ${texts.length === 1 ? 'message' : 'messages'} took longer than ` +
                  `${SEARCH_REGEX_TIMEOUT_MS} ms, as a ` +
                  'pattern that backtracks heavily can. Try a simpler pattern, set "regex" to false to search for the ' +
                  'text as written, or lower "maxScan".',
              ),
            );
          }, SEARCH_REGEX_TIMEOUT_MS);
          timer.unref?.();
          worker.once('message', (msg: SearchWorkerMessage) => {
            clearTimeout(timer);
            if (msg.type === 'error') {
              reject(new Error(
                `The search stopped, and returned nothing: matching the regular expression ${shown(pattern)} ` +
                  `failed (${msg.error}). Try a simpler pattern, or set "regex" to false to search for the text as written.`,
              ));
            } else {
              resolve({ matches: msg.matches, scanned: msg.scanned });
            }
          });
          worker.once('error', (err) => {
            clearTimeout(timer);
            reject(new Error(
              `The search stopped, and returned nothing: the worker matching the regular expression ${shown(pattern)} ` +
                `failed (${err.message}). Set "regex" to false to search for the text as written.`,
            ));
          });
        },
      );

      const matches: SearchMatch[] = rawMatches.map(({ candidateIndex, matchIndex, matchLength }) => {
        const msg = candidates[candidateIndex]!;
        const text = texts[candidateIndex]!;
        return {
          id: String(msg.id),
          timestamp: msg.timestamp.toISOString(),
          participant: msg.participant,
          author: authorName(msg),
          channelId: getChannelId(msg) ?? null,
          ...rowClass(msg),
          ...windowField(view?.mark(msg)),
          snippet: this.hitSnippet(msg, text, matchIndex, matchLength),
        };
      });
      return { matches, scanned };
    } finally {
      // Always kill the worker — whether it finished, errored, or is still
      // stuck mid-backtrack when the deadline hit. terminate() on an
      // already-exited worker is a harmless no-op.
      if (worker) void worker.terminate().catch(() => {});
    }
  }

  // ==========================================================================
  // overview
  // ==========================================================================

  private async handleSemanticSearch(input: SemanticSearchInput, view?: CallerView): Promise<ToolResult> {
    if (!this.semanticCfg || !this.semanticClient) {
      throw new Error(
        "Nothing was searched: this host has no semantic index set up, so history--semantic_search isn't available " +
          "here, and calling it again won't change that. history--search finds messages by their words.",
      );
    }
    if (typeof input.query !== 'string' || !input.query.trim()) {
      throw new Error(
        'Nothing was searched: "query" must be a sentence describing what you\'re looking for; ' +
          `${input.query === undefined ? 'this call gave none' : `it's ${shown(input.query)}`}.`,
      );
    }
    // A search has to return at least 1 hit.
    const limit = clampCount(input.limit, SEMANTIC_DEFAULT_LIMIT, SEMANTIC_MAX_LIMIT, 'limit', 'searched', 1);
    const fromMs = parseIsoDate(input.from, 'from');
    const toMs = parseIsoDate(input.to, 'to');
    assertOrderedRange(fromMs, toMs, input.from, input.to);
    const channelId = this.resolveChannel(input.channelId);
    // Summaries carry no channel, so a channel filter on a summaries-only
    // search can only ever match nothing. Say so instead of returning [].
    const wantsSummariesOnly = input.level !== undefined || input.kinds === 'summaries';
    if (channelId && wantsSummariesOnly) {
      const picks = [
        ...(input.kinds === 'summaries' ? ['"kinds": "summaries"'] : []),
        ...(input.level !== undefined ? ['"level"'] : []),
      ];
      const fields = [...(input.kinds === 'summaries' ? ['kinds'] : []), ...(input.level !== undefined ? ['level'] : [])];
      throw new Error(
        `Nothing was searched: summaries aren't kept by channel, so "channelId" can't go with ${picks.join(' or ')}. ` +
          `Leave out "channelId" to search summaries, or leave out ${quotedList(fields, 'and')} to search that ` +
          'channel\'s messages.',
      );
    }
    if (input.level !== undefined && input.kinds === 'messages') {
      throw new Error(
        'Nothing was searched: "level" picks summaries, and "kinds" is "messages", so the two can\'t go together. ' +
          'Leave out "kinds" to search summaries of that level, or leave out "level" to search messages.',
      );
    }
    let kinds: string[] | undefined;
    if (wantsSummariesOnly) kinds = ['summary'];
    else if (input.kinds === 'messages' || channelId) kinds = ['message'];
    if (input.level !== undefined && (!Number.isInteger(input.level) || input.level < 0)) {
      throw new Error(`Nothing was searched: "level" must be a whole number, 0 or more, such as 1; it's ${shown(input.level)}.`);
    }
    if (input.minScore !== undefined && (typeof input.minScore !== 'number' || input.minScore < -1 || input.minScore > 1)) {
      throw new Error(
        `Nothing was searched: "minScore" must be a number from -1 to 1, or left out; it's ${shown(input.minScore)}.`,
      );
    }

    // A catch-up bounded in what it writes, so the newest messages are
    // searchable without waiting on a backlog. It can re-send many items the
    // index holds unchanged, as on a branch's first pass (maxSyncPerTick's
    // doc), which costs a request per batch and no embedding.
    let sync: SyncReport | null = null;
    if (this.indexer) {
      try { sync = await this.indexer.catchUp(this.semanticCfg.maxSyncBeforeSearch ?? 256); } catch { /* reported via indexer.lastError */ }
    }

    // A message's or summary's snippet is built here, from the local text.
    // `snippet` still bounds what a service that keeps text sends with each
    // hit, since what it sends without one isn't specified here.
    const runSearch = (k: number) => this.semanticClient!.search({
      query: input.query, k,
      ts_from: fromMs === undefined ? undefined : fromMs / 1000,
      ts_to: toMs === undefined ? undefined : toMs / 1000,
      channel: channelId, kinds, level: input.level, min_score: input.minScore, snippet: SEMANTIC_SNIPPET_CHARS,
    });
    // The client says what went wrong with the service; what that means for
    // this call, and what the agent can do, is said here. The service's own
    // source isn't in this repository, so a 404's advice holds whether it
    // means this store's index doesn't exist yet or a route the service lacks.
    const failure = (e: unknown): { reason: string; advice: string; mayPass: boolean } => {
      const status = e instanceof EmbedServiceError ? e.status : null;
      const reason = e instanceof Error ? e.message : String(e);
      const later = {
        reason, mayPass: true,
        advice: 'You can try again later; if it keeps happening, ask whoever runs this host',
      };
      if (status === 404) {
        return {
          reason, mayPass: true,
          advice: "If this store's index doesn't exist yet, the first messages indexed create it, and a later call " +
            'can work; if it keeps happening, ask whoever runs this host',
        };
      }
      if (status === 408 || status === 429 || (status !== null && status >= 500)) return later;
      // An answer without what a search reads: a page shown while the service
      // restarts clears, and an address that points at something else doesn't.
      if (status !== null && status >= 200 && status < 300) {
        return {
          reason, mayPass: true,
          advice: 'If the service was restarting, a later call can work; if its address points at something else, ' +
            "none will until whoever runs this host fixes the semantic index's settings",
        };
      }
      if (status !== null) {
        return {
          reason, mayPass: false,
          advice: "Calling it again the same way won't change that; if it keeps happening, ask whoever runs this host",
        };
      }
      // No answer: the service down or slow, or the connection dropped, which
      // clears, or its address or certificate wrong, which doesn't.
      return {
        reason, mayPass: true,
        advice: 'If the service is down or slow, or the connection dropped, a later call can work; if its address ' +
          "or certificate is wrong, none will until whoever runs this host fixes the semantic index's settings",
      };
    };
    // The remote index is append-only and knows nothing about branches: a
    // message removed from the agent's reach by a rollback, /checkout,
    // /restore or /newtopic keeps its id (a new message gets a fresh one) and
    // stays indexed. Check every hit against the CURRENT branch before it goes
    // back to the model — getMessage/getSummary rebuild on branch switch, so a
    // message, or a summary, this branch doesn't hold answers null. An undo
    // works on the agent's window since #291 and moves no branch, so an
    // undone message stays on it and comes back, marked `window: "undone"`
    // for the caller when the framework offers the window lookup (viewFor),
    // as is one the caller wasn't shown; another agent's own row the caller
    // doesn't observe is left out (index.leftOut), and so is a summary hit
    // for another agent's call that doesn't observe the agent whose context
    // the summaries fold (viewFor's leavesSummaries).
    // A branch made from an earlier point, as a rollback makes one, can mint
    // a summary id another branch already used, so a summary's key carries
    // its creation time too, and a hit whose time isn't this branch's
    // summary's is another branch's. k is small, so this is at most `limit`
    // local lookups.
    // A message hit is stale if nothing remains searchable or its current
    // channel no longer matches the filter. Dropped hits are replaced by
    // over-fetching: when the top k held droppable entries, re-query with a
    // larger k (service cap 200) so lower-ranked matches still fill `limit`.
    const cm = this.cm as ContextManager;
    const includePrivate = this.semanticCfg.includePrivateTools ?? true;
    // A message hit's snippet and channel come from the CURRENT local item,
    // never the remote copy. The remote index can still rank by old text
    // or miss messages whose channel has changed since it indexed them.
    // A summary hit's snippet is rebuilt from the local summary too, so a
    // service that keeps only vectors and ids (no text) still yields one.
    const currentText = new Map<string, { text: string; shown: string; channel?: string | null }>();
    // Each message hit's mark for the caller (viewFor), by the hit's id.
    const marks = new Map<string, WindowMark>();
    const keep = (h: { id: string }): 'ok' | 'offBranch' | 'stale' | 'superseded' | 'leftOut' => {
      const msgId = /^msg:(.+)$/.exec(h.id)?.[1];
      const sum = parseSummaryKey(h.id);
      if (msgId !== undefined) {
        const m = cm.getMessage(msgId);
        if (!m) return 'offBranch';
        if (view?.leaves(m)) return 'leftOut';
        const mark = view?.mark(m);
        if (mark !== undefined) marks.set(h.id, mark);
        const item = messageToItem(m, this.semanticCfg!);
        if (!item?.text || (channelId && item.channel !== channelId)) return 'stale';
        const { text, channel } = item;
        const failed = this.failedSpeech(m);
        currentText.set(h.id, { text, channel, shown: failed.size ? safeSlice(messageIndexText(m, includePrivate, failed), 0, this.semanticCfg!.maxChars ?? 32_000) : text });
        return 'ok';
      }
      if (sum !== null) {
        // An item from before keys carried the creation time is never a hit.
        // One whose id names no summary on this branch is another branch's,
        // and is counted as such. One whose id this branch has can hold this
        // branch's summary or another's under the same id, and isn't counted.
        // Until this branch's passes send the summary under its own key, as
        // the search's catch-up does within its budget after any queued
        // edits, a search can miss it.
        const s = cm.getSummary(sum.id);
        if (!s) return 'offBranch';
        if (sum.createdMs === null) return 'superseded';
        if (s.created !== sum.createdMs) return 'offBranch';
        if (view?.leavesSummaries) return 'leftOut';
        const text = summaryIndexText(s, this.semanticCfg!);
        // An empty text here is mostly defensive: context-manager drops a
        // summary that's empty after trimming when it loads, and refuses to
        // store one. Short of that, only a maxChars that cuts the text to
        // nothing gives one. The hit is dropped rather than show the index's
        // text.
        if (!text) return 'stale';
        currentText.set(h.id, { text, shown: text });
        return 'ok';
      }
      return 'ok';
    };
    let k = limit;
    let res: SearchResponse;
    try {
      res = await runSearch(k);
    } catch (e) {
      const { reason, advice } = failure(e);
      throw new Error(`Nothing was searched: ${reason}. ${advice}. history--search finds messages by their words meanwhile.`);
    }
    let droppedOffBranch = 0;
    let droppedStale = 0;
    let leftOut = 0;
    // Why searching again for more hits failed, when it did. The search
    // before it answered, so its hits on this branch are returned.
    let searchAgainError: string | null = null;
    let onBranch: typeof res.hits = [];
    // The last answer's hits on this branch, checked as they are now.
    const check = (): void => {
      droppedOffBranch = 0; droppedStale = 0; leftOut = 0;
      onBranch = res.hits.filter((h) => {
        const v = keep(h);
        if (v === 'offBranch') droppedOffBranch++;
        else if (v === 'stale') droppedStale++;
        else if (v === 'leftOut') leftOut++;
        return v === 'ok';
      });
    };
    // A search of summaries alone, for a caller they're left out for, keeps
    // no hit however deep it goes, so it isn't searched again.
    const keepsNone = wantsSummariesOnly && view?.leavesSummaries === true;
    for (;;) {
      check();
      if (keepsNone || onBranch.length >= limit || res.hits.length < k || k >= SEMANTIC_MAX_FETCH) break;
      k = Math.min(SEMANTIC_MAX_FETCH, k * 4);
      try {
        res = await runSearch(k);
      } catch (e) {
        const { reason, mayPass } = failure(e);
        searchAgainError = `searching again for more hits failed: ${reason}. ` +
          (mayPass ? 'Calling again may bring more.' : "Calling again the same way won't change that.");
        // A message may have been edited, deleted or taken off this branch
        // while that search waited, so the hits are checked again.
        check();
        break;
      }
    }
    onBranch = onBranch.slice(0, limit);
    // A ts that makes no date reads as no timestamp, as a null one does, and a
    // meta that isn't an object as no participant or author. The hit is still
    // returned, but the index holds data written wrong, so the host is told.
    // The index writes ts as a number of seconds, and text holding one reads
    // as main read it; nothing else makes a date, and reading it can't throw.
    const unread: string[] = [];
    const hits = onBranch.map((h) => {
      const ts: unknown = h.ts;
      const seconds = typeof ts === 'number' ? ts : typeof ts === 'string' && ts.trim() !== '' ? Number(ts) : NaN;
      const at = new Date(seconds * 1000);
      const timestamp = Number.isNaN(at.getTime()) ? null : at.toISOString();
      const meta = typeof h.meta === 'object' && h.meta !== null && !Array.isArray(h.meta)
        ? h.meta as { participant?: unknown; author?: unknown }
        : null;
      // A summary is shown as `sum:<id>`, as it was before its key carried its creation time.
      const sum = parseSummaryKey(h.id);
      const id = sum ? `sum:${sum.id}` : h.id;
      const missing = [...(h.ts !== null && timestamp === null ? ['ts'] : []), ...(meta === null ? ['meta'] : [])];
      if (missing.length > 0) unread.push(`${shown(id)} (${missing.join(' and ')})`);
      const local = currentText.get(h.id);
      return {
        id,
        /** Raw message id for a `msg:` hit (null for summaries) — pass it to extract({ aroundId }). */
        messageId: h.id.startsWith('msg:') ? h.id.slice(4) : null,
        kind: h.kind,
        level: h.level,
        score: h.score,
        timestamp,
        channelId: local?.channel === undefined ? h.channel : local.channel,
        ...windowField(marks.get(h.id)),
        participant: meta?.participant ?? null,
        author: meta?.author ?? null,
        snippet: local ? snippetOf(local.shown) : (h.text ?? ''),
        chars: local ? local.text.length : h.chars,
      };
    });
    if (unread.length > 0) {
      this.indexer?.warn(`a search returned hits whose ts or meta couldn't be read, without them: ${unread.join(', ')}`);
    }
    return {
      success: true,
      data: {
        hits,
        index: {
          indexed: res.count_indexed,
          // The pass may have read another branch: one the search joined
          // that started before a switch, or one the search left while it
          // waited.
          behind: this.indexer === null ? null : sync && this.indexer.passedOn(sync) === this.indexer.branchId() ? sync.more : true,
          syncedThisCall: sync ? sync.pushed : 0,
          lastError: this.indexer?.lastError ?? null,
          /** Hits the index returned for messages/summaries not on the current branch (undone, checked out past). */
          droppedOffBranch,
          /** Hits for messages whose current text has nothing indexable (edited blank; the index keeps such a message until its delete goes through, and on a service without /delete it never does). */
          droppedStale,
          /** Hits left out for the caller (#291): another agent's own rows it isn't shown and doesn't observe, and, for another agent's call that doesn't observe the agent whose context the summaries fold, summary hits; only when there were any. */
          ...(leftOut > 0 ? { leftOut } : {}),
          /** When too few hits were on this branch and searching again for more failed: why, and whether calling again can help. */
          searchAgainError,
        },
        timingMs: res.timing_ms,
      },
    };
  }

  private handleOverview(input: OverviewInput, view?: CallerView): ToolResult {
    const channelId = this.resolveChannel(input.channelId);
    const fromMs = parseIsoDate(input.from, 'from');
    const toMs = parseIsoDate(input.to, 'to');
    assertOrderedRange(fromMs, toMs, input.from, input.to);
    const limit = clampCount(input.limit, OVERVIEW_DEFAULT_LIMIT, OVERVIEW_MAX_LIMIT, 'limit', 'read');
    const cm = this.cm as ContextManager;

    let entries: TimeRangeSummaryEntry[];
    if (input.level !== undefined) {
      // Caller asked for one exact level: flat, no fold-reduction — they
      // want that granularity, not the coarsest-available mix below.
      entries = cm.getSummariesInRange({ fromMs, toMs, level: input.level });
    } else {
      // No level given: fetch every level overlapping the range, then
      // reduce to only "current" (non-superseded) entries. getSummariesInRange
      // does NOT filter by fold status — a folded child and the coarser
      // parent it was folded into can BOTH independently overlap the query
      // range and BOTH come back in `all` (see TimeRangeSummaryEntry.parentId's
      // doc comment in context-manager).
      //
      // Two complementary checks, because an ancestor CHAIN can be broken:
      // `listSummariesInRange` silently skips an entry whose source range no
      // longer resolves (a pruned/redacted source message, or a viewFilter
      // exclusion — a real, named failure mode elsewhere in
      // autobiographical.ts's contiguousMergeCandidates). If that skipped
      // entry is an INTERMEDIATE level, its children's parentId points at an
      // id that never made it into `all`, so the immediate-parent check
      // alone can't see past the gap and a since-superseded child survives
      // alongside the coarser grandparent that already covers its span.
      //  1. Immediate-parent check (cheap, covers the intact-chain case).
      //  2. Containment sweep (backstop, robust to a broken chain): drop an
      //     entry if any OTHER fetched entry is STRICTLY coarser (higher
      //     level) and its span fully contains this one — that entry
      //     already covers the same messages regardless of whether the
      //     parentId pointer chain between them survived intact.
      //     EXCEPTION: a zero-width entry (e.startMs === e.endMs — a tiny
      //     chunk that landed entirely within one millisecond) that merely
      //     TOUCHES a coarser entry's boundary at exactly that one point
      //     trivially satisfies "f.startMs <= e.startMs && f.endMs >=
      //     e.endMs" without f actually being an ancestor — a genuinely
      //     unrelated, later-starting/earlier-ending coarser summary can
      //     coincidentally share one endpoint with it. A real (non-zero-
      //     width) entry can't trigger this false positive: satisfying
      //     containment on BOTH ends while only touching at one means f
      //     must still genuinely extend past the entry's other, non-touching
      //     side. A genuine same-point fold is still caught by the
      //     immediate-parentId check above when the chain is intact.
      // O(n^2) in the fetched set size, which is fine at summary-archive
      // scale (bounded by how much has been compressed into this range, not
      // by raw message count).
      const all = cm.getSummariesInRange({ fromMs, toMs });
      const idsInSet = new Set(all.map((e) => e.id));
      entries = all.filter((e) => {
        if (e.parentId && idsInSet.has(e.parentId)) return false;
        return !all.some((f) => {
          if (f.id === e.id || f.level <= e.level) return false;
          if (!(f.startMs <= e.startMs && f.endMs >= e.endMs)) return false;
          if (e.startMs === e.endMs && (e.startMs === f.startMs || e.endMs === f.endMs)) return false;
          return true;
        });
      });
    }
    entries.sort((a, b) => a.startMs - b.startMs);

    // Per-summary channel/token stats — same call `stats` uses, scoped to
    // just this entry's own source span.
    const summarized: Array<{
      startMs: number;
      endMs: number;
      summarized: true;
      content: string;
      level: number;
      stats: ChannelTokenStats;
      boundaryUncertain?: boolean;
    }> = entries.map((entry) => ({
      startMs: entry.startMs,
      endMs: entry.endMs,
      summarized: true as const,
      content: entry.content,
      level: entry.level,
      stats: cm.getChannelTokenStats({ fromMs: entry.startMs, toMs: entry.endMs }),
    }));

    // Gap-fill: walk the sorted summary spans and probe seams wide enough
    // to be worth a getChannelTokenStats call. A gap with real traffic
    // becomes a synthetic summarized:false entry; an empty gap (nothing
    // happened there) is skipped rather than cluttering the response.
    //
    // Cursor anchoring when `from` is omitted: NOT "now" — with zero
    // summaries minted yet (first-ever call, or a PassthroughStrategy host
    // where getSummariesInRange always returns []) that would make the
    // whole walk a zero-width no-op and silently report entries:[] even
    // though the store is full of messages. And even WITH summaries
    // present, starting at the first summary's startMs silently hides any
    // older unsummarized traffic that predates every summary (e.g. history
    // from before compression was enabled). Anchor instead at the earlier
    // of "the first summary's start" and "the earliest real message in the
    // store" — falling back to Date.now() only when NEITHER exists, i.e.
    // the store is genuinely empty, where entries:[] is the correct answer.
    const rangeEnd = toMs ?? Date.now();
    const firstEntryStartMs = entries[0]?.startMs;
    let cursor: number;
    if (fromMs !== undefined) {
      cursor = fromMs;
    } else {
      const earliestMessageMs = this.earliestMessageMs(toMs);
      cursor =
        earliestMessageMs !== undefined && firstEntryStartMs !== undefined
          ? Math.min(earliestMessageMs, firstEntryStartMs)
          : earliestMessageMs ?? firstEntryStartMs ?? Date.now();
    }
    // Effective query start — captured BEFORE the gap loop below mutates
    // `cursor` (it walks forward past each entry's endMs). Needed by the
    // boundary-tie correction pass further down to clamp its output to
    // what the caller actually asked for (see the comment there): when
    // `fromMs` is omitted this equals the resolved anchor above, not
    // `-Infinity` — an open-ended query still has a concrete effective
    // start, it's just not caller-supplied.
    const rangeStart = cursor;

    const gaps: Array<{ startMs: number; endMs: number; summarized: false; stats: ChannelTokenStats; boundaryUncertain?: boolean }> = [];
    // True once `cursor` has been advanced past at least one real summary
    // entry's endMs — only THEN is `cursor` itself a value that a summary
    // already claims (and so needs a +1 nudge below to probe half-open).
    // The very first gap (before any entry) sits against `fromMs` or an
    // earliest-message anchor, neither of which any summary has claimed,
    // so it must NOT be nudged — nudging it would skip a real message
    // sitting exactly at the anchor.
    let cursorIsEntryBoundary = false;
    for (const entry of entries) {
      // getChannelTokenStats's range is BOTH-ENDS INCLUSIVE (chronicle's
      // gte/lte), so probing the raw [cursor, entry.startMs] pair would
      // re-count the neighboring summaries' own boundary messages (ts ===
      // cursor from the entry before, ts === entry.startMs from this one)
      // as if they were unsummarized — fabricating a phantom gap between
      // EVERY pair of adjacent summaries, even when they cover 100% of
      // traffic with zero real gap between them. Narrow to a half-open
      // probe instead, and only skip the call when narrowing collapsed the
      // width to zero or negative (`probeTo < probeFrom` — an entry that
      // starts exactly where the previous one ended, or crosses it).
      //
      // Deliberately NO minimum-width threshold beyond that: an earlier
      // version skipped any seam narrower than a fixed few seconds as
      // "bookkeeping noise", but that check ran BEFORE the
      // stats.totalMessages > 0 check below that actually decides whether
      // real traffic exists — so a query window or a between-summaries
      // seam narrower than the threshold silently reported entries:[] even
      // when full of real messages (verified repro: 300 real messages,
      // zero summaries, a 4-second window). The totalMessages > 0 check
      // that follows is the one that's actually correct; nothing should
      // gate the probe ahead of it.
      const probeFrom = cursorIsEntryBoundary ? cursor + 1 : cursor;
      const probeTo = entry.startMs - 1;
      if (probeTo >= probeFrom) {
        const stats = cm.getChannelTokenStats({ fromMs: probeFrom, toMs: probeTo });
        if (stats.totalMessages > 0) gaps.push({ startMs: probeFrom, endMs: probeTo, summarized: false, stats });
      }
      cursor = Math.max(cursor, entry.endMs);
      cursorIsEntryBoundary = true;
    }
    {
      // Trailing gap: rangeEnd is either the caller's own inclusive `to`
      // bound or Date.now() — never a summary boundary — so only the LOWER
      // end gets the half-open nudge (same reasoning as inside the loop).
      // Same no-threshold reasoning as above.
      const probeFrom = cursorIsEntryBoundary ? cursor + 1 : cursor;
      const probeTo = rangeEnd;
      if (probeTo >= probeFrom) {
        const stats = cm.getChannelTokenStats({ fromMs: probeFrom, toMs: probeTo });
        if (stats.totalMessages > 0) gaps.push({ startMs: probeFrom, endMs: probeTo, summarized: false, stats });
      }
    }

    // Boundary-tie disambiguation: getChannelTokenStats operates on
    // wall-clock TIME ranges and has no visibility into chronicle's
    // sequence numbers, so whenever a message that's genuinely NOT part of
    // a summary's source span happens to share the EXACT millisecond with
    // that summary's own first/last covered message (rapid-fire appends —
    // wall-clock ms resolution isn't unique, sequence is), the per-span
    // aggregate calls above silently fold it into the summary's counts —
    // and the adjacent gap probe (which deliberately EXCLUDES that same ms
    // via the half-open nudge, on the assumption the boundary ms belongs
    // entirely to the neighboring summary) has no way to see it at all: it
    // doesn't just get miscounted, it vanishes from the response entirely.
    //
    // Resolved using TimeRangeSummaryEntry's firstSequence/lastSequence
    // (chronicle's per-record sequence number — strictly monotonic, never
    // ties, unlike wall-clock ms) against the ACTUAL messages at each
    // boundary ms (queried directly via boundaryMessagesAt — cheap, at
    // most a handful of messages share one millisecond in practice).
    //
    // A "foreign" message found this way either belongs to ANOTHER fetched
    // summary entry (its sequence falls in THAT entry's own range — its
    // own inclusive-range getChannelTokenStats call already counts it
    // correctly, so this entry just needs the erroneous count subtracted,
    // nothing added elsewhere) or is genuinely unsummarized (belongs to the
    // adjacent gap, extending it — or creating a new point-width gap
    // fragment if no gap was probed there at all, which is exactly the
    // "vanishes entirely" failure mode this fix exists for).
    //
    // MESSAGE COUNT/membership is corrected exactly — we know precisely
    // which raw messages are foreign and their channelId. TOKEN weight for
    // those specific messages is deliberately NOT recomputed:
    // getChannelTokenStats can only report tokens for a TIME range, never
    // for an arbitrary message subset, and reimplementing token estimation
    // locally would silently drift from context-manager's own (mutable,
    // calibration-adjusted) estimate — worse than admitting the gap. Any
    // entry this pass touches is marked `boundaryUncertain: true` so a
    // caller knows its tokensEstimate may be off by the small, bounded
    // weight of the message(s) that moved, even though messageCount there
    // is exact.
    // Messages already routed into a gap by an EARLIER entry's pass in this
    // same loop — without this, two entries that both touch the same
    // boundary millisecond (e.g. summary A ends and summary B starts at the
    // exact same ms, with one genuinely-unsummarized stray message also at
    // that ms) each independently decide "not mine, not any other fetched
    // SUMMARY's either" and BOTH call mergeForeignIntoGap for the same
    // stray — mergeForeignIntoGap's own gap-lookup only checks for a gap
    // immediately adjacent to ITS OWN entry's boundary, so it can't see the
    // point-width gap the other entry's pass just created one step away,
    // and the same message gets double-counted into two separate gap
    // entries. Tracking ids already merged (not just already-seen) across
    // the whole loop — not just within one entry's own pass — closes this.
    const alreadyMergedForeignIds = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const own = summarized[i]!;
      // Defensive: firstSequence/lastSequence are new fields on
      // TimeRangeSummaryEntry (added alongside this correction pass) — if
      // this module ever ends up running against an OLDER published
      // context-manager whose getSummariesInRange doesn't populate them
      // (undefined, not a type error at runtime), every comparison below
      // would silently evaluate false, foreignById would always be empty,
      // and this whole pass would silently no-op — resurrecting the exact
      // boundary-tie bug it exists to fix, with no error and no
      // boundaryUncertain signal. Skip explicitly instead of trusting the
      // type system alone.
      if (typeof entry.firstSequence !== 'number' || typeof entry.lastSequence !== 'number') continue;
      const boundaryMsList = entry.startMs === entry.endMs ? [entry.startMs] : [entry.startMs, entry.endMs];
      const foreignById = new Map<string, StoredMessage>();
      for (const ms of boundaryMsList) {
        for (const m of this.boundaryMessagesAt(ms)) {
          if (m.sequence < entry.firstSequence || m.sequence > entry.lastSequence) {
            foreignById.set(String(m.id), m);
          }
        }
      }
      if (foreignById.size === 0) continue;

      const genuinelyUnsummarized: StoredMessage[] = [];
      for (const m of foreignById.values()) {
        const owner = entries.find(
          (e) =>
            e.id !== entry.id &&
            typeof e.firstSequence === 'number' &&
            typeof e.lastSequence === 'number' &&
            m.sequence >= e.firstSequence &&
            m.sequence <= e.lastSequence,
        );
        if (!owner && !alreadyMergedForeignIds.has(String(m.id))) genuinelyUnsummarized.push(m);
      }

      own.stats = subtractMessagesFromStats(own.stats, [...foreignById.values()]);
      own.boundaryUncertain = true;

      // getSummariesInRange intentionally returns WHOLE summaries that
      // overlap the query — a summary's own startMs/endMs can legitimately
      // extend past the caller's requested [rangeStart, rangeEnd] (that's
      // correct: the summary itself, and its corrected messageCount above,
      // belong in the response either way). But a correction-pass GAP
      // anchored at entry.startMs/entry.endMs must NOT be added when that
      // boundary itself falls outside the query window — the ordinary gap
      // walk elsewhere in this function never synthesizes a gap outside
      // [rangeStart, rangeEnd], and this pass shouldn't either. Without
      // this check, a narrow-window query landing entirely inside an
      // already-summarized span could still surface phantom
      // summarized:false rows anchored at that summary's FAR boundaries,
      // outside anything the caller asked about.
      const before = genuinelyUnsummarized.filter((m) => m.sequence < entry.firstSequence);
      const after = genuinelyUnsummarized.filter((m) => m.sequence > entry.lastSequence);
      const startInRange = entry.startMs >= rangeStart && entry.startMs <= rangeEnd;
      const endInRange = entry.endMs >= rangeStart && entry.endMs <= rangeEnd;
      if (before.length > 0 && startInRange) {
        mergeForeignIntoGap(gaps, entry.startMs, 'before', before);
        for (const m of before) alreadyMergedForeignIds.add(String(m.id));
      }
      if (after.length > 0 && endInRange) {
        mergeForeignIntoGap(gaps, entry.endMs, 'after', after);
        for (const m of after) alreadyMergedForeignIds.add(String(m.id));
      }
    }

    // Merge summary-backed + gap-filled spans, apply the channel filter
    // (drop any span with zero messages from the requested channel — but
    // keep a kept summary's `content` unfiltered: compression doesn't chunk
    // per-channel, so the text may legitimately describe other channels
    // too), sort, and project to the response shape.
    const merged = [...summarized, ...gaps].sort((a, b) => a.startMs - b.startMs);
    const filtered = channelId
      ? merged.filter((e) => e.stats.byChannel.some((c) => c.channelId === channelId))
      : merged;

    // Cap the final entry list — mirrors search's truncated:true contract.
    // Keeps the MOST RECENT `limit` spans when the cap is hit (a browse
    // tool defaulting to "what's happened lately" should keep the tail, not
    // silently cut off at the oldest end) while the survivors stay in their
    // own chronological (oldest-first) order within the response, matching
    // extract's/search's own ordering convention.
    const totalSpans = filtered.length;
    const truncated = totalSpans > limit;
    // NOT `filtered.slice(-limit)`: `slice(-0)` is `slice(+0)` (negative
    // zero coerces away), so `limit: 0` — a value clampCount explicitly
    // accepts — would slice from index 0 and return the ENTIRE array while
    // still reporting truncated:true. Same bug class already fixed twice
    // elsewhere in this project (search's/extract's own limit:0 bugs);
    // `filtered.length - limit` has no such cliff, at limit:0 it's
    // `slice(filtered.length)` -> `[]`, the honest answer.
    const capped = truncated ? filtered.slice(filtered.length - limit) : filtered;
    // The summaries fold the bound context's agent's window, its own rounds
    // and notes among it (#291). For another agent's call that doesn't
    // observe that agent (viewFor's leavesSummaries) a summarized span keeps
    // its time, level and counts, which are the record's, and leaves out its
    // text: `content: null` and `contentLeftOut: true`, counted at the top as
    // `summariesLeftOut`.
    const leavesContent = view?.leavesSummaries === true;
    const summariesLeftOut = leavesContent ? capped.filter((e) => e.summarized).length : 0;

    return {
      success: true,
      data: {
        range: { from: input.from ?? null, to: input.to ?? null },
        // Only meaningful as a single number when `level` was pinned: the
        // default (fold-reduced) result mixes spans at whatever level each
        // one's own coarsest-available summary happens to be, so reporting
        // a single `level` there would be actively misleading (an agent
        // could see level:3 while looking at an L1 entry). Each summarized
        // entry already carries its own accurate `level`; the top-level
        // field instead reports the ceiling as `maxLevelAvailable` in that
        // case, distinctly named so it can't be mistaken for a uniform
        // per-entry level.
        ...(input.level !== undefined ? { level: input.level } : { maxLevelAvailable: cm.getMaxSummaryLevel() }),
        truncated,
        totalSpans,
        ...(summariesLeftOut > 0 ? { summariesLeftOut } : {}),
        entries: capped.map((e) => {
          // When channelId narrows the response, the numbers an agent will
          // actually reason over (messageCount/tokensEstimate) are scoped
          // to THAT channel — not the whole span, which can otherwise
          // include far more traffic from other channels sharing the same
          // summarized/gap span. This is a deliberate departure from
          // `stats`, which keeps its top-level totals whole-range and only
          // narrows the byChannel breakdown (documented in handleStats) —
          // here, an agent that asked to narrow by channel is reasoning
          // about that channel specifically, so the whole-span totals stay
          // available under distinctly-named spanMessageCount/
          // spanTokensEstimate instead of silently double-serving as both.
          const channelStats = channelId ? e.stats.byChannel.find((c) => c.channelId === channelId) : undefined;
          return {
            from: new Date(e.startMs).toISOString(),
            to: new Date(e.endMs).toISOString(),
            summarized: e.summarized,
            ...(e.summarized
              ? leavesContent
                ? { content: null, contentLeftOut: true, level: e.level }
                : { content: e.content, level: e.level }
              : {}),
            // Set only when this entry's boundary-tie disambiguation (see
            // the correction pass above) found and corrected a
            // millisecond-timestamp collision at its edge. messageCount is
            // still exact there; tokensEstimate may be off by the small,
            // bounded weight of the message(s) that moved.
            ...(e.boundaryUncertain ? { boundaryUncertain: true } : {}),
            messageCount: channelStats ? channelStats.messages : e.stats.totalMessages,
            tokensEstimate: channelStats ? channelStats.tokensEstimate : e.stats.totalTokensEstimate,
            ...(channelId ? { spanMessageCount: e.stats.totalMessages, spanTokensEstimate: e.stats.totalTokensEstimate } : {}),
            byChannel: e.stats.byChannel,
          };
        }),
      },
    };
  }
}

// ============================================================================
// Helpers
// ============================================================================

// The checks here (and resolveChannel) are shared by several tools. Their
// refusals open with "Nothing was read", or for clampCount with the outcome
// its caller names, and "Nothing was read" holds because every history tool
// only reads. A tool that changes something should give its refusals an
// opener of its own rather than reach these.

/** Parse an ISO 8601 date string to Unix ms. Throws a clear error (not a
 *  crash) on an unparseable string; returns undefined for an omitted field
 *  (open-ended bound). */
function parseIsoDate(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(
      `Nothing was read: "${field}" is ${shown(value)}, which isn't an ISO 8601 date. Write it like 2026-03-01 or ` +
        '2026-03-01T09:00:00Z.',
    );
  }
  return ms;
}

/**
 * Reject an inverted range (`from` after `to`) with a clear error instead of
 * silently matching nothing. Used by `overview`, where "found nothing" is
 * reported as `entries: []` — the same shape a caller sees for a genuinely
 * quiet span — so a simple from/to mixup should never be allowed to look
 * like "you have no history here" instead of the input mistake it is.
 */
function assertOrderedRange(fromMs: number | undefined, toMs: number | undefined, fromRaw: string | undefined, toRaw: string | undefined): void {
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    throw new Error(
      `Nothing was read: "from" (${shown(fromRaw)}) is after "to" (${shown(toRaw)}), so the range holds nothing. Swap them, ` +
        'or correct the one that\'s wrong.',
    );
  }
}

/**
 * Validate a pagination-ish numeric input (limit/offset/maxScan) and clamp
 * it to an upper bound. `Math.min(value, max)` alone is NOT sufficient here:
 * it only enforces an upper bound, so `Math.min(-1, 200)` is `-1`, not a
 * sane value — a negative limit/offset/maxScan would sail straight past the
 * "hard cap" and reach a native chronicle call expecting an unsigned
 * pagination argument (observed: `extract({limit:-1})` returning every
 * message in the store instead of being capped). Rejects (rather than
 * silently clamping) anything that isn't a whole number of at least `min`,
 * so a caller mistake is surfaced as a clean tool error instead of silently
 * doing something other than what was asked. The refusal opens with what
 * didn't happen for the calling tool (`outcome`), and gives the range and
 * the default.
 */
function clampCount(
  value: number | undefined, def: number, max: number, field: string, outcome: 'read' | 'searched', min = 0,
): number {
  if (value === undefined) return def;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(
      `Nothing was ${outcome}: "${field}" is ${shown(value)}, which isn't a whole number from ${min} to ${max}. `
        + `Pass one, or leave it out for ${def}.`,
    );
  }
  return Math.min(value, max);
}

/**
 * A value a message names, the call's or the store's, as the message quotes
 * it: its JSON, or what String() gives where JSON can't give the value itself,
 * cut to 80 UTF-16 units, or one fewer where the 80th would split a surrogate
 * pair: the message stays in the agent's context, and half a pair isn't
 * well-formed text. Inside a list or an object, JSON writes Infinity and NaN
 * as null, and so does the quote. A value the message gives the agent to send
 * is quoted whole instead, since a cut one couldn't be sent.
 */
function shown(value: unknown): string {
  let text: string | undefined;
  // A value JSON can't give, such as a cycle, or Infinity or NaN as the whole
  // value, which JSON.stringify gives as null, is shown as String() shows it.
  if (typeof value !== 'number' || Number.isFinite(value)) {
    try { text = JSON.stringify(value); } catch { /* String() below */ }
  }
  text ??= String(value);
  return text.length <= 80 ? text : `${safeSlice(text, 0, 80)}…`;
}

/**
 * Names in prose, each quoted whole: "a"; "a" and "b"; "a", "b" and "c" (or
 * "or"). They're the tools' own field names, or names the agent can send.
 */
function quotedList(names: readonly string[], joiner: 'and' | 'or'): string {
  const quoted = names.map((name) => JSON.stringify(name));
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} ${joiner} ${quoted[quoted.length - 1]}`;
}

/** channelId lives at metadata.external.channelId — same path context-manager's
 *  own native index reads from (message-store.ts's CHANNEL_FIELD). Metadata's
 *  index-signature type means this needs an explicit narrow, same as
 *  MessageStore.getChannelTokenStats does internally. */
/**
 * Two channel-id metadata shapes exist in the wild: `metadata.channelId`
 * (what agent-framework's real MCPL ingestion — `handleMcplChannelIncoming`
 * — actually writes) and `metadata.external.channelId` (an older
 * convention). context-manager 0.9.1+ indexes and queries BOTH (see
 * MessageStore.extractChannelId there), so a channel-filtered result can
 * come from either shape — check the same order here so a displayed
 * `channelId` never reads `null` on a message that was, in fact, matched by
 * channel.
 */
function getChannelId(msg: StoredMessage): string | undefined {
  const metadata = msg.metadata as { channelId?: unknown; external?: { channelId?: unknown } } | undefined;
  if (typeof metadata?.channelId === 'string') return metadata.channelId;
  return typeof metadata?.external?.channelId === 'string' ? metadata.external.channelId : undefined;
}

// ============================================================================
// overview: boundary-tie correction helpers (see handleOverview)
// ============================================================================

/**
 * Subtract the exact per-channel MESSAGE COUNT of `foreign` from `stats` —
 * used to correct a summary entry's own stats once boundary-tie
 * disambiguation finds messages counted in error (see handleOverview's
 * correction pass). Deliberately leaves totalTokensEstimate/
 * byChannel[].tokensEstimate untouched — see that pass's header comment
 * for why an exact token subtraction isn't achievable from the available
 * API.
 */
function subtractMessagesFromStats(stats: ChannelTokenStats, foreign: StoredMessage[]): ChannelTokenStats {
  if (foreign.length === 0) return stats;
  const countByChannel = new Map<string, number>();
  for (const m of foreign) {
    const ch = getChannelId(m);
    if (ch === undefined) continue; // unchanneled messages aren't tracked in byChannel at all
    countByChannel.set(ch, (countByChannel.get(ch) ?? 0) + 1);
  }
  const byChannel = stats.byChannel
    .map((c) => ({ ...c, messages: Math.max(0, c.messages - (countByChannel.get(c.channelId) ?? 0)) }))
    .filter((c) => c.messages > 0);
  return {
    totalMessages: Math.max(0, stats.totalMessages - foreign.length),
    totalTokensEstimate: stats.totalTokensEstimate,
    byChannel,
  };
}

/**
 * Exact per-channel MESSAGE COUNT for a small raw message list, with
 * tokensEstimate left at 0 (unknown — see handleOverview's boundary-tie
 * correction pass). Only ever used to build a BRAND NEW synthetic gap
 * fragment out of boundary-tie foreign messages — a real query result
 * always goes through the real getChannelTokenStats aggregate instead.
 */
function statsFromMessages(messages: StoredMessage[]): ChannelTokenStats {
  const byChannel = new Map<string, number>();
  for (const m of messages) {
    const ch = getChannelId(m);
    if (ch === undefined) continue;
    byChannel.set(ch, (byChannel.get(ch) ?? 0) + 1);
  }
  return {
    totalMessages: messages.length,
    totalTokensEstimate: 0,
    byChannel: [...byChannel.entries()].map(([channelId, count]) => ({ channelId, messages: count, tokensEstimate: 0 })),
  };
}

/** Add `b`'s counts into `a` — used to fold boundary-tie foreign messages
 *  into an already-probed gap's stats. */
function mergeStats(a: ChannelTokenStats, b: ChannelTokenStats): ChannelTokenStats {
  const byChannel = new Map<string, { messages: number; tokensEstimate: number }>();
  for (const c of a.byChannel) byChannel.set(c.channelId, { messages: c.messages, tokensEstimate: c.tokensEstimate });
  for (const c of b.byChannel) {
    const cur = byChannel.get(c.channelId) ?? { messages: 0, tokensEstimate: 0 };
    cur.messages += c.messages;
    cur.tokensEstimate += c.tokensEstimate;
    byChannel.set(c.channelId, cur);
  }
  return {
    totalMessages: a.totalMessages + b.totalMessages,
    totalTokensEstimate: a.totalTokensEstimate + b.totalTokensEstimate,
    byChannel: [...byChannel.entries()].map(([channelId, v]) => ({ channelId, ...v })),
  };
}

/**
 * Fold boundary-tie `foreign` messages into whichever gap sits immediately
 * `side` of `boundaryMs`, extending that gap's span to include the tied
 * millisecond — or, if no such gap currently exists (the common case when
 * the seam had zero OTHER real traffic and so was never probed into
 * existence), create a new point-width gap fragment exactly at
 * `boundaryMs` to hold them. Always marks the result `boundaryUncertain:
 * true` (see handleOverview's boundary-tie correction pass for what that
 * means).
 */
function mergeForeignIntoGap(
  gaps: Array<{ startMs: number; endMs: number; summarized: false; stats: ChannelTokenStats; boundaryUncertain?: boolean }>,
  boundaryMs: number,
  side: 'before' | 'after',
  foreign: StoredMessage[],
): void {
  const addend = statsFromMessages(foreign);
  const existing =
    side === 'before' ? gaps.find((g) => g.endMs === boundaryMs - 1) : gaps.find((g) => g.startMs === boundaryMs + 1);

  if (existing) {
    existing.stats = mergeStats(existing.stats, addend);
    if (side === 'before') existing.endMs = boundaryMs;
    else existing.startMs = boundaryMs;
    existing.boundaryUncertain = true;
  } else {
    gaps.push({ startMs: boundaryMs, endMs: boundaryMs, summarized: false, stats: addend, boundaryUncertain: true });
  }
}

/** The sentence extract's and search's descriptions gain with the window lookup (getTools). */
const WINDOW_NOTE =
  ' A message that isn\'t in your context carries `window`: "undone" for one an undo or a refusal rewind took ' +
  'out of it, "not-shown" for one not in your context now, never shown to you or returned by an undo or rollback ' +
  'to be shown again; another agent\'s own turns and notes that aren\'t in your context are left out unless you ' +
  'observe that agent, and how many were is `leftOut`.';

/** extract's addition to it: without an author or row-kind filter its offset counts the rows left out, as its page's place in the window does; with one, only the rows the filter keeps. */
const EXTRACT_OFFSET_NOTE = ' Without an author or row-kind filter, `offset` counts the messages left out too: to page on, advance it by returned + leftOut. ' +
  'With one, it counts only the messages the filter keeps: page on by `resume`.';

/** semantic_search's form of it. */
const WINDOW_NOTE_SEMANTIC =
  ' A message hit that isn\'t in your context carries `window` ("undone" for one an undo or a refusal rewind took ' +
  'out of it, "not-shown" for one not in your context now, never shown to you or returned by an undo or rollback ' +
  'to be shown again); another agent\'s own turns and notes that aren\'t in your ' +
  'context are left out unless you observe that agent, and so are summary hits when the summaries fold another ' +
  'agent\'s context (the one this history is bound to) and you don\'t observe that agent, all counted in ' +
  'index.leftOut.';

/** overview's form of it: its entries are spans, and only a summary's text is the bound agent's. */
const WINDOW_NOTE_OVERVIEW =
  ' The summaries fold one agent\'s context, the one this history is bound to: when that isn\'t yours and you don\'t ' +
  'observe that agent, a summarized span comes back with its time, level and counts but not its text ' +
  '(content:null, contentLeftOut:true), and summariesLeftOut says how many did.';

/**
 * Where a row an entry returns stands with the caller's window (#291), when
 * it isn't in it: `undone` for a row an undo or a refusal rewind took out
 * of it, `not-shown` for one it was never shown (stored and not presented
 * to it, taken back to arrived, or in a slot it doesn't read). An entry for
 * a row in the window carries none.
 */
type WindowMark = 'not-shown' | 'undone';

/** How one call's caller sees the record (HistoryModule.viewFor). */
interface CallerView {
  /** The row's mark for the caller, or undefined for a row it is shown (its window holds it and its view keeps it). */
  mark(msg: StoredMessage): WindowMark | undefined;
  /** Whether the row is left out for the caller: another agent's own row it isn't shown and whose agent it doesn't observe. */
  leaves(msg: StoredMessage): boolean;
  /** Whether the bound context's summaries are left out for the caller: another agent's call that doesn't observe the agent whose context it is. */
  readonly leavesSummaries: boolean;
}

/** `{ window }` for a defined mark, nothing otherwise, so an entry in the caller's window is as it always was. */
function windowField(mark: WindowMark | undefined): { window?: WindowMark } {
  return mark === undefined ? {} : { window: mark };
}

const NO_FAILURES: ReadonlySet<string> = new Set();

/** Flatten a message's content blocks to one short, readable string. Text
 *  blocks verbatim; a speech tool's call (send-tools.ts) as its name and
 *  words; everything else (tool_use/tool_result/thinking/media) as a short
 *  bracketed label — this is for agent readability and search matching, not
 *  byte-faithful reconstruction. */
function flattenContent(content: ContentBlock[], failed: ReadonlySet<string> = NO_FAILURES): string {
  return content.map((block) => blockLabel(block, failed)).join(' ').trim();
}

function blockSpans(content: ContentBlock[]): Array<{ block: ContentBlock; at: number; label: string }> {
  const labels = content.map((block) => blockLabel(block));
  const joined = labels.join(' ');
  let at = joined.trimStart().length - joined.length;
  return content.map((block, k) => {
    const span = { block, at, label: labels[k]! };
    at += span.label.length + 1;
    return span;
  });
}

function blockLabel(block: ContentBlock, failed: ReadonlySet<string> = NO_FAILURES): string {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'tool_use': {
      const said = speechOf(block.name, block.input);
      return said ? `[${block.name}${failed.has(block.id) ? ERROR_MARK : ''}] ${said.words}` : `[tool_use: ${block.name}]`;
    }
    case 'tool_result': {
      const mark = block.isError ? ERROR_MARK : '';
      return block.toolName ? `[tool_result: ${block.toolName}${mark}]` : `[tool_result${mark}]`;
    }
    case 'thinking':
    case 'redacted_thinking':
      return '[thinking]';
    case 'image':
      return '[image]';
    case 'generated_image':
      return '[image]';
    case 'document':
      return '[document]';
    case 'audio':
      return '[audio]';
    case 'video':
      return '[video]';
    default:
      // Exhaustiveness guard: a future ContentBlock variant falls back to a
      // generic label instead of a compile error at a call site far from here.
      return `[${(block as { type: string }).type}]`;
  }
}

interface MatchHit {
  index: number;
  length: number;
}

/** One `search` result entry — shared shape between the in-process substring
 *  path and the worker-backed regex path. */
interface SearchMatch {
  id: string;
  timestamp: string;
  participant: string;
  /** Display name from metadata.author (null when absent — e.g. the agent's own turns; see participant). */
  author: string | null;
  channelId: string | null;
  rowKind?: string;
  tags?: string[];
  /** Set only for a row the caller's window doesn't hold (#291; WindowMark). */
  window?: WindowMark;
  snippet: string;
}

/** Letters, combining marks (NFD accents, Indic vowel signs), digits, underscore. */
const WORD_CHAR_RE = /[\p{L}\p{M}\p{N}_]/u;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

/** The whole code point starting at `i` (astral letters are two UTF-16 units). */
function codePointAt(s: string, i: number): string | undefined {
  const cp = s.codePointAt(i);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

/** The whole code point ending just before `i`. */
function codePointBefore(s: string, i: number): string | undefined {
  if (i <= 0) return undefined;
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(i - 2, i);
  }
  return s[i - 1];
}

/**
 * First occurrence of `needle` in `text`, as the units of `text` it covers.
 * Without `caseSensitive`, `needle` is lower case already, and is found in
 * `text.toLowerCase()`. With `wholeWord`, an occurrence
 * only counts when it isn't glued to a letter/digit/underscore on either
 * side (Unicode-aware, so Cyrillic words work too) — "mission" no longer
 * hits inside "uncommissioned". Word-ness is checked only on the sides
 * where the needle itself starts/ends with a word character, so a needle
 * like "#general" or "v2." still matches the way a person would expect.
 */
function matchSubstring(text: string, needle: string, caseSensitive: boolean, wholeWord = false): MatchHit | null {
  const haystack = caseSensitive ? text : text.toLowerCase();
  const hit = firstOccurrence(haystack, needle, wholeWord);
  // Lowering can lengthen a character, as it does `İ` (one unit to two). Then
  // the lowered text's units aren't the text's, and the snippet cuts the text.
  return hit !== null && haystack.length !== text.length ? inTextUnits(text, hit) : hit;
}

function firstOccurrence(haystack: string, needle: string, wholeWord: boolean): MatchHit | null {
  if (!wholeWord) {
    const index = haystack.indexOf(needle);
    return index === -1 ? null : { index, length: needle.length };
  }
  const checkLeft = isWordChar(codePointAt(needle, 0));
  const checkRight = isWordChar(codePointBefore(needle, needle.length));
  for (let from = 0; ; ) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return null;
    const end = index + needle.length;
    if ((!checkLeft || !isWordChar(codePointBefore(haystack, index))) && (!checkRight || !isWordChar(codePointAt(haystack, end)))) {
      return { index, length: needle.length };
    }
    from = index + 1;
  }
}

/**
 * The units of `text` that a hit in `text.toLowerCase()` covers. Each code
 * point of `text` takes as many units there as its own lower case has, so a
 * hit that starts or ends inside a character's lower case takes in the whole
 * character.
 */
function inTextUnits(text: string, hit: MatchHit): MatchHit {
  const end = hit.index + hit.length;
  let start = -1;
  let lowered = 0;
  let at = 0;
  while (at < text.length && lowered < end) {
    const cp = text.codePointAt(at)!;
    lowered += String.fromCodePoint(cp).toLowerCase().length;
    if (start === -1 && lowered > hit.index) start = at;
    at += cp > 0xffff ? 2 : 1;
  }
  return { index: start, length: at - start };
}

// ============================================================================
// author filtering
// ============================================================================

/** metadata.author as MCPL channel ingestion and DiscordModule write it
 *  ({id, name}), and ApiModule ({name}, or the author object an api:message
 *  event carries). Their participant is "user", or the sender's name marked
 *  with its source unless it's the generic "user", so the plain author
 *  name is read here. */
function authorOf(msg: StoredMessage): { id?: string; name?: string } | undefined {
  const a = (msg.metadata as { author?: unknown } | undefined)?.author;
  if (!a || typeof a !== 'object') return undefined;
  const { id, name } = a as { id?: unknown; name?: unknown };
  return {
    ...(typeof id === 'string' || typeof id === 'number' ? { id: String(id) } : {}),
    ...(typeof name === 'string' ? { name } : {}),
  };
}

function parseSkipSequences(v: unknown): [number, number] | null {
  if (v === undefined || v === null) return null;
  if (
    !Array.isArray(v) ||
    v.length !== 2 ||
    !v.every((x) => typeof x === 'number' && Number.isInteger(x) && x >= 0) ||
    v[0] > v[1]
  ) {
    throw new Error(
      'Nothing was searched: "skipSequences" must be two whole numbers, 0 or more, the first no larger than the ' +
        `second, as a search's "resume" gives it; it's ${shown(v)}. Copy it from "resume" with its "from" or "to", ` +
        'or leave it out for a new search.',
    );
  }
  return [v[0], v[1]];
}

function idOrNull(msg: StoredMessage | undefined): string | null {
  return msg ? String(msg.id) : null;
}

function authorName(msg: StoredMessage): string | null {
  return authorOf(msg)?.name ?? null;
}

/** Normalize one author spec: trim, case-fold, strip a leading "@", unwrap a
 *  <@id>/<@!id> mention to its id. */
function normalizeAuthorSpec(spec: string): string {
  const s = spec.trim();
  const mention = /^<@!?([^\s<>@]+)>$/.exec(s);
  if (mention) return mention[1]!.toLowerCase();
  return s.replace(/^@/, '').toLowerCase();
}

function toAuthorSet(spec: AuthorSpec | undefined, field: string): Set<string> | null {
  if (spec === undefined) return null;
  const list = Array.isArray(spec) ? spec : [spec];
  const odd = list.findIndex((s) => typeof s !== 'string');
  if (odd !== -1) {
    throw new Error(
      `Nothing was read: "${field}" must list names or ids as text, such as ["alice", "1234"], and ` +
        `${shown(list[odd])} isn't text.`,
    );
  }
  const set = new Set(list.map(normalizeAuthorSpec).filter((s) => s.length > 0));
  if (set.size === 0) {
    throw new Error(
      `Nothing was read: "${field}" names no one: ${list.length > 0 ? 'its entries are blank' : 'the list is empty'}. ` +
        `List at least one name or id, such as ["alice"], or leave "${field}" out.`,
    );
  }
  return set;
}

/**
 * Predicate for `author`/`excludeAuthor`, or null when neither is given.
 * A message's identities are its metadata.author name and id when it has
 * one, and otherwise its stored participant, which is what identifies the
 * agent's own turns (and anything else ingested without author metadata). Exact match after
 * normalization, never substring: "ann" must not pull in "joanne".
 */
function buildAuthorFilter(include: AuthorSpec | undefined, exclude: AuthorSpec | undefined): ((m: StoredMessage) => boolean) | null {
  const inc = toAuthorSet(include, 'author');
  const exc = toAuthorSet(exclude, 'excludeAuthor');
  if (!inc && !exc) return null;
  return (m) => {
    const a = authorOf(m);
    // participant only for messages WITHOUT author metadata (the agent's own
    // turns): every MCPL-ingested message has participant "user", which
    // would otherwise make author:"user" match everyone.
    const keys = (a ? [a.name?.toLowerCase(), a.id?.toLowerCase()] : [m.participant?.toLowerCase()]).filter(
      (k): k is string => !!k,
    );
    if (inc && !keys.some((k) => inc.has(k))) return false;
    if (exc && keys.some((k) => exc.has(k))) return false;
    return true;
  };
}

// ============================================================================
// row classification
// ============================================================================

/** A row's kind: "injection:<namespace>" for a stored context injection, else
 *  metadata.kind when it is a string. Undefined for plain conversation. */
function rowKindOf(msg: StoredMessage): string | undefined {
  const mark = storedInjectionMarkOf(msg.metadata);
  if (mark) return `injection:${mark.namespace}`;
  const kind = (msg.metadata as { kind?: unknown } | undefined)?.kind;
  return typeof kind === 'string' && kind !== '' ? kind : undefined;
}

/** metadata.tags when a non-empty array of strings. */
function rowTagsOf(msg: StoredMessage): string[] | undefined {
  const tags = (msg.metadata as { tags?: unknown } | undefined)?.tags;
  return Array.isArray(tags) && tags.length > 0 && tags.every((t) => typeof t === 'string') ? (tags as string[]) : undefined;
}

/** The `rowKind` and `tags` fields of a returned row, each only where present. */
function rowClass(msg: StoredMessage): { rowKind?: string; tags?: string[] } {
  const rowKind = rowKindOf(msg);
  const tags = rowTagsOf(msg);
  return { ...(rowKind !== undefined ? { rowKind } : {}), ...(tags ? { tags } : {}) };
}

const ROW_KIND_MAX_ENTRIES = 32;

function toRowKindSet(v: unknown, name: string, verb: string): Set<string> | null {
  if (v === undefined) return null;
  if (!Array.isArray(v) || v.length === 0 || v.length > ROW_KIND_MAX_ENTRIES || v.some((k) => typeof k !== 'string' || k === '')) {
    throw new Error(
      `Nothing was ${verb}: "${name}" is an array of 1 to ${ROW_KIND_MAX_ENTRIES} non-empty strings, such as ` +
        `["injection:notes"] or ["clock"]; it's ${shown(v)}. Leave "${name}" out to filter nothing by kind.`,
    );
  }
  return new Set(v as string[]);
}

/** The author filter and the row-kind filters as one predicate, or null when
 *  the call has none — so extract and search scan, resume and truncate alike. */
function buildScanFilter(verb: 'read' | 'searched', input: {
  author?: AuthorSpec; excludeAuthor?: AuthorSpec; rowKind?: unknown; excludeRowKind?: unknown;
}): ((m: StoredMessage) => boolean) | null {
  const byAuthor = buildAuthorFilter(input.author, input.excludeAuthor);
  const inc = toRowKindSet(input.rowKind, 'rowKind', verb);
  const exc = toRowKindSet(input.excludeRowKind, 'excludeRowKind', verb);
  if (!byAuthor && !inc && !exc) return null;
  return (m) => {
    if (byAuthor && !byAuthor(m)) return false;
    if (!inc && !exc) return true;
    const kind = rowKindOf(m);
    if (inc && (kind === undefined || !inc.has(kind))) return false;
    return !(exc && kind !== undefined && exc.has(kind));
  };
}

/** ~SNIPPET_CONTEXT_CHARS of surrounding context on each side of a match, or
 *  the first ~SNIPPET_FALLBACK_CHARS of content when no meaningful match
 *  position is given (kept simple on purpose — this is a readability aid,
 *  not a highlighting engine). Neither end splits a surrogate pair. */
function snippetAround(text: string, index: number, length: number): string {
  if (index < 0) return safeSlice(text, 0, SNIPPET_FALLBACK_CHARS);
  const start = Math.max(0, index - SNIPPET_CONTEXT_CHARS);
  const end = Math.min(text.length, index + length + SNIPPET_CONTEXT_CHARS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return prefix + safeSlice(text, start, end) + suffix;
}
