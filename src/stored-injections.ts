/**
 * Context injections kept where they were placed (context-manager #155,
 * part 5).
 *
 * `compile()` places an `afterUser` injection after the last user message
 * each time it runs, and nothing stores it. So at the next start, a new turn
 * or a restart after a tool result, it's gone from where the agent's replies
 * saw it, and on a model that binds a reply's thinking to everything before
 * it, every reply after the old place loses its thinking. A moved injection
 * also rewrites the previous turn's cached prefix. So at each start that
 * sends, the framework appends each `afterUser` injection to the agent's own
 * window, as the message `compile()` would have placed, unless the copy the
 * agent will read as current (the one its last request held, or a newer one
 * a start stored whose compile then didn't record) has the same content,
 * every part of it, and the compile
 * then renders
 * it from the store like any message, where it stays. While the host is
 * quiesced, `compile()` places it instead. Being a
 * message, it's history to the strategy: capped by its per-message bound,
 * sharded, selected by the budget and folded like any other.
 *
 * A stored injection's row carries `system: true`, `kind:
 * 'context-injection'` and `contextInjection` in its metadata (the mark),
 * naming the agent whose context it is and its source's namespace, so a
 * reader can tell it from conversation, and so another agent reading the
 * same slot leaves it out (AgentFramework's view filters). All three are
 * keys only the host writes. Where the injection names the record it was
 * made from (`metadata.source`, InjectionSource), the mark keeps that too,
 * and the same-content skip compares it with the content.
 */

import type { ContextInjection } from '@animalabs/context-manager';
import { stableHash } from './stable-hash.js';
import { injectionsAsStored } from './text-as-stored.js';

/** The metadata key a stored injection's row is marked with. */
export const STORED_INJECTION_KEY = 'contextInjection';

/** The `kind` a stored injection's row carries beside `system: true`, as the
 *  framework's other rows of its own do (a clock row, a notice). */
export const STORED_INJECTION_KIND = 'context-injection';

/**
 * What a stored injection was made from, as its source named it: an id, and
 * optionally which revision of it. The source gives it in the injection's
 * `metadata.source` (ContextInjection.metadata), and the row keeps it in its
 * mark, so a reader can find the rows a given record was placed as without
 * matching their text. The framework reads nothing else from it.
 */
export interface InjectionSource {
  id: string;
  revision?: string;
}

/** The longest `source.id`, in UTF-16 code units, a mark keeps. */
export const INJECTION_SOURCE_ID_MAX = 256;
/** The longest `source.revision`, in UTF-16 code units, a mark keeps. */
export const INJECTION_SOURCE_REVISION_MAX = 128;

/**
 * The source reference an injection's metadata names, bounded as a mark
 * keeps it, or undefined for none. `metadata.source` counts only as an
 * object with a non-empty string `id` of at most INJECTION_SOURCE_ID_MAX
 * code units; anything else is no source. Its `revision` is kept only as a
 * non-empty string of at most INJECTION_SOURCE_REVISION_MAX; one that isn't
 * is left out and the id kept. Nothing is truncated: a cut id could name
 * another record, so an oversized value is dropped whole, without a log, as
 * the source's own data, which the framework doesn't police. Other keys of
 * `source`, and the rest of `metadata`, aren't kept.
 */
export function injectionSourceOf(metadata: unknown): InjectionSource | undefined {
  const source = (metadata as Record<string, unknown> | null | undefined)?.source;
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const { id, revision } = source as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0 || id.length > INJECTION_SOURCE_ID_MAX) return undefined;
  return typeof revision === 'string' && revision.length > 0 && revision.length <= INJECTION_SOURCE_REVISION_MAX
    ? { id, revision }
    : { id };
}

/**
 * The mark: whose context the row is, its source's namespace, a hash of the
 * content its source gave at that start (the unit), in its stored form,
 * with each part's source reference where any part has one (unitHash), and
 * which of the unit's `parts` injections the row holds (`part`, from 0).
 * Every row of one injection, a sharded one's too, carries the same `part`,
 * and the same `source`: the reference that injection's metadata gave
 * (injectionSourceOf), absent where it gave none.
 */
export interface StoredInjectionMark {
  agent: string;
  namespace: string;
  contentHash: string;
  part: number;
  parts: number;
  source?: InjectionSource;
}

/** The participant `compile()` gives an injection it places, which a stored
 *  one keeps, so it renders as the placed one did. */
export function injectionParticipant(namespace: string): string {
  return `system_context:${namespace}`;
}

/**
 * A stored injection's mark, read from a row's metadata, so a host's reader
 * tells a stored injection from conversation by the rule the framework's own
 * views use. Undefined for a row with no mark, and for one whose mark isn't
 * whole (a string `agent`, `namespace` and `contentHash`, and integer
 * `part` and `parts` with 0 <= part < parts): no view of the framework's
 * treats such a row as a stored injection, so neither should a host's. Its
 * `source`, where the row has one, is read by injectionSourceOf's rule; one
 * that doesn't meet it is left out, and the mark is whole all the same.
 */
export function storedInjectionMarkOf(metadata: unknown): StoredInjectionMark | undefined {
  const mark = (metadata as Record<string, unknown> | undefined)?.[STORED_INJECTION_KEY];
  if (mark === null || typeof mark !== 'object') return undefined;
  const { agent, namespace, contentHash, part, parts } = mark as Record<string, unknown>;
  if (!(typeof agent === 'string' && typeof namespace === 'string' && typeof contentHash === 'string'
    && Number.isInteger(part) && Number.isInteger(parts) && (part as number) >= 0 && (part as number) < (parts as number))) return undefined;
  const source = injectionSourceOf(mark);
  return { agent, namespace, contentHash, part: part as number, parts: parts as number, ...(source ? { source } : {}) };
}

/** Whether a row is another agent's stored injection, which `agentName`'s
 *  view leaves out: it's that agent's context, not conversation. */
export function isAnotherAgentsInjection(metadata: unknown, agentName: string): boolean {
  const mark = storedInjectionMarkOf(metadata);
  return mark !== undefined && mark.agent !== agentName;
}

/** Whether a row is `agentName`'s own stored injection: its context, which
 *  its view keeps however the rest is read, as a shared fork's does, whose
 *  view is otherwise its source's (AgentFramework's deriveSharedContext). */
export function isOwnInjection(metadata: unknown, agentName: string): boolean {
  return storedInjectionMarkOf(metadata)?.agent === agentName;
}

/**
 * Whether an injection is stored, rather than placed by `compile()` each
 * time: an `afterUser` one, unless it opts out
 * (ModuleContextInjection.placedEachCompile). Only a module's can: an MCPL
 * server's is built from four fields alone (convertMcplInjection), so it
 * never carries the field.
 */
export function isStoredKind(injection: ContextInjection): boolean {
  return injection.position === 'afterUser'
    && (injection as { placedEachCompile?: unknown }).placedEachCompile !== true;
}

/**
 * Whether content leaves anything in a request: a block that isn't a text
 * block, or a text block with non-blank text, as the request's sanitizer
 * keeps (Agent's assembleActivationRequest drops blank text blocks, and a
 * message left with none). An injection with none isn't stored: its row
 * would vanish from every request, and the count of stored rows the
 * request ends on, which keeps [Continue] last, would then be wrong.
 * compile() places it, and the sanitizer drops it, as before.
 */
export function hasRenderedContent(content: ContextInjection['content']): boolean {
  return Array.isArray(content) && content.some((block) =>
    !((block as { type?: unknown }).type === 'text'
      && (typeof (block as { text?: unknown }).text !== 'string' || ((block as { text: string }).text).trim() === '')));
}

/** One injection as its row would store it: its namespace as text (as
 *  compile() writes it into the participant's name, so one that isn't a
 *  string, an MCPL server's number or none, is read so), that participant,
 *  its content in the stored form (injectionsAsStored), as the compile
 *  would have taken it, and the source reference its metadata names
 *  (injectionSourceOf), where it names one. The store's write would mend
 *  the content the same way; the namespace, which the mark carries too, it
 *  wouldn't. */
export function asStoredRow(injection: ContextInjection): {
  namespace: string; participant: string; content: ContextInjection['content']; source?: InjectionSource;
} {
  const [stored] = injectionsAsStored([injection])!;
  const namespace = `${stored!.namespace}`;
  const source = injectionSourceOf(injection.metadata);
  return { namespace, participant: injectionParticipant(namespace), content: stored!.content, ...(source ? { source } : {}) };
}

/** The hash of a unit in its stored form, which the same-content skip
 *  compares: the mark's, from the gather that stored the unit, with this
 *  gather's. Its content alone where no part names a source, as before
 *  sources were kept, so a unit stored then still matches; where any part
 *  names one, each part's content with its source (null for none), so the
 *  same text from another record or another revision is a change and is
 *  stored again. */
export function unitHash(rows: ReadonlyArray<{ content: ContextInjection['content']; source?: InjectionSource }>): string {
  return rows.some((r) => r.source)
    ? stableHash({ sourced: rows.map((r) => ({ content: r.content, source: r.source ?? null })) })
    : stableHash(rows.map((r) => r.content));
}
