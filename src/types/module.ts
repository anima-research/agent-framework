import type { ContentBlock } from '@animalabs/membrane';
import type {
  ContextManager,
  MessageId,
  MessageMetadata,
  StoredMessage,
  ContextInjection,
  WindowStatus,
} from '@animalabs/context-manager';
import type { ProcessEvent, ToolDefinition, ToolCall, ToolResult } from './events.js';
import type { TraceEventListener } from './trace.js';

/**
 * Filter criteria for querying messages.
 * All fields are optional; messages must match all specified criteria.
 */
export interface MessageQuery {
  /** Filter by external source (e.g., 'discord') */
  source?: string;
  /** Filter by external IDs: messages whose metadata.external.id is one of these. An empty list filters nothing. */
  externalIds?: string[];
  /** Filter by participant name */
  participant?: string;
  /** Filter by metadata fields: each key a path, dot-separated for a nested
   *  field (such as 'external.channelId'), its value compared by strict
   *  equality */
  metadata?: Record<string, unknown>;
  /** At most this many rows, cut after `reverse`; `totalCount` still counts
   *  every match. Absent: every match. */
  limit?: number;
  /** Newest first instead of store order (oldest first). */
  reverse?: boolean;
}

/**
 * A context injection a module gathers (Module.gatherContext).
 *
 * An `afterUser` one is stored in the agent's window, as the message
 * `compile()` would have placed after the last user message, where it then
 * stays: so the replies after it keep their thinking, and the cache keeps the
 * turns before it. The same source's unchanged content isn't stored again
 * while the copy the agent will read as current has it whole: the one its
 * last request held, or a newer one a start stored whose compile then
 * didn't record. Once a fold has summarized it or a strategy's window has
 * scrolled past it, it's stored again, as one more row. (See
 * stored-injections.ts.)
 *
 * `placedEachCompile: true` opts out: `compile()` places the injection after
 * the last user message at each start, near the end, as before it was
 * stored. That's for context meant to stay near the end, such as
 * instructions moved off `system`. Its cost: it moves, and on a model that
 * binds a reply's thinking to everything before it, every reply after its old
 * place loses its thinking. It has no effect on a `system` or `beforeUser`
 * injection, which `compile()` always places.
 */
export type ModuleContextInjection = ContextInjection & { placedEachCompile?: true };

/**
 * A message as a module context's reads answer it: a stored row, marked
 * `held` when it isn't in the window of the agent the read is for, and
 * `heldFromResidents` when a tune-out or a suppress rule holds it from the
 * residents.
 */
export type ModuleMessage = StoredMessage & {
  /**
   * True on a row stored and not in the window of the agent the read is for
   * (#291's presentation index): it arrived while that agent's turn was
   * alive, or while the host was quiesced, and enters the window at the
   * agent's next presentation point (a turn's start, a tool boundary that
   * can carry it, a turn's end, or at once while no turn of it is alive);
   * or it was taken out of the window as an undone turn's; or it is never
   * presented to that agent, as a held message is to a resident. Set only
   * once that agent's window is written down (presented mode); a held
   * message an earlier release stored is in a resident's window written
   * down from the record, so it reads without `held`, and
   * `heldFromResidents` is what marks it. Its `id`,
   * `sequence` and `timestamp` are the store's, as for any row: since #291
   * every write is stored at once, so no row is a handle and nothing
   * changes when it enters the window. Before #291 the same name marked a
   * write the framework still held, under a `held:` handle; see the
   * changelog. Absent on a row the window holds.
   */
  held?: true;
  /**
   * True on a message a tune-out holds from the residents: one that arrived
   * in a tuned-out channel, stamped `metadata.tuneOut` as it came in. The
   * store keeps it, but no resident is shown the row itself: no resident's
   * compiled view includes it, during the tune-out or after it. It is
   * stored as any write is, and a resident's tool boundary of a turn alive
   * when it arrived doesn't inject it into the live turn. The subconscious
   * reads it. Its
   * text can still reach a resident in rows of their own, which aren't
   * marked, such as the
   * cancel's `<tuned-out-backlog>` row, with the text of the tune-out's newest
   * messages, up to `backlogCap` of them and as many as fit in one of the
   * residents' messages; what the subconscious says of it, in its report or
   * its note; and the
   * result of a tool that reads history on request, such as a
   * channel's `fetch_history` or the history module's `extract`. A module
   * that builds on what the residents see, such as one choosing from the
   * recent conversation, leaves a marked row out, and one that matches
   * what's stored, such as a sync's dedupe, keeps it. A row a suppress rule
   * hid (`metadata.suppressed`) is marked too: no view shows it, the
   * subconscious's included, and no window presents it, so once the
   * agent's window is written down it reads `held` too. Absent on every
   * other row.
   */
  heldFromResidents?: true;
};

/**
 * Result of a message query.
 */
export interface MessageQueryResult {
  /** The matching stored rows, in store order (newest first in a reversed
   *  query), each marked as ModuleMessage says. */
  messages: ModuleMessage[];
  totalCount: number;
}

/**
 * A pluggable module that provides capabilities to the framework.
 */
export interface Module {
  /** Unique name, used for tool namespacing and state storage */
  readonly name: string;

  /**
   * Per-module budget (ms) for gatherContext() before the framework skips this
   * module's injection for the turn (fail-open). Defaults to the registry-wide
   * default (15s) when omitted. Declare a larger budget when gatherContext
   * does real work — e.g. sequential LLM calls with provider backoff — so the
   * injection isn't silently dropped every turn.
   */
  readonly contextTimeoutMs?: number;

  /**
   * Start the module.
   * Called when the module is added: create() adds the modules it is given,
   * so for those it runs before create() returns. Its own removal and the
   * framework's stop() wait for it to settle before the module's stop()
   * runs, so it mustn't await either.
   */
  start(ctx: ModuleContext): Promise<void>;

  /**
   * Stop the module.
   * Called when the framework stops or when the module is removed. Also called
   * when a create() that started the module fails (#389): create() stops the
   * framework before it rejects, so before the host has it and before anything
   * a host wires up after create() returns, such as a WorkspaceModule's
   * initStore(). A stop() that saves state can therefore run before that
   * wiring, and shouldn't then save over state it was handed and hasn't used.
   * It isn't called before the module's start() has settled, so it can end
   * what start() set up.
   */
  stop(): Promise<void>;

  /**
   * Get currently available tools.
   * Can change over time (e.g., based on connection state).
   */
  getTools(): ToolDefinition[];

  /**
   * Utilities: agent-invocable operations that deliberately do NOT get a
   * slot in the tool list. Every tool schema taxes every inference; a
   * capability used twice a month shouldn't. Utilities belong to the host's
   * built-in toolset ("settings"): an agent sees them with
   * `toolsets--look {toolset:"settings"}` and calls them with
   * `toolsets--act` once it has opened it. Same ToolDefinition shape, same
   * un-prefixed names, and dispatch arrives at the SAME handleToolCall as
   * getTools() output. Optional; omitting it means the module contributes no
   * utilities.
   */
  getUtilities?(): ToolDefinition[];

  /**
   * Where one of this module's tools (a getTools() name, unprefixed) is
   * presented: in the agent's tool list (`'header'`, the default), or in the
   * host's built-in toolset (`'builtin'`), out of the tool list, opened with
   * `toolsets--open {toolset:"settings"}` and called with `toolsets--act`.
   * For tools an agent uses rarely: settings, administration, status reads.
   * Optional; omitting it keeps every tool in the tool list.
   */
  toolPlacement?(toolName: string): 'header' | 'builtin' | undefined;

  /**
   * Handle a tool call.
   * Tool name is without module prefix.
   */
  handleToolCall(call: ToolCall): Promise<ToolResult>;

  /**
   * Handle a process event from the queue.
   * Return response indicating what actions to take.
   *
   * @param event - The event to process
   * @param state - Read-only state snapshot for accessing module state and lookups
   */
  onProcess(event: ProcessEvent, state: ProcessState): Promise<EventResponse>;

  /**
   * Handle agent speech (if registered as speech handler).
   * Called when an agent produces text output.
   */
  onAgentSpeech?(
    agentName: string,
    content: ContentBlock[],
    context: SpeechContext
  ): Promise<void>;

  /**
   * Gather context injections before agent inference.
   * Called before each inference to collect data (e.g., HUD overlays, game state)
   * that should be injected into the compiled context.
   * Complementary to MCPL push-based hooks — modules pull via gatherContext.
   * An `afterUser` injection is appended to the agent's window, where it
   * then stays, unless the copy the agent will read as current has the same
   * content, every part of it (the one its last request held, or a newer
   * one a start stored whose compile then didn't record), or it opts out
   * (ModuleContextInjection.placedEachCompile). At a
   * turn's start or a restart after tool results, that's where `compile()`
   * would have placed it.
   * Adapted from Anarchid/agent-framework@mcpl-module-proto.
   */
  gatherContext?(agentName: string): Promise<ModuleContextInjection[]>;

  /**
   * Called once an agent's tool batch has completed — when the round's last
   * pending result arrives, before it is provided to the agent and before
   * anything that continues the turn (re-inference, stream resume). The
   * framework awaits it, bounded at 30 s and fail-open, so a module can
   * bring its state up to date with what the batch's tools did (the
   * workspace's `watch: 'on-agent-action'` mounts scan disk here) before the
   * agent's next inference. It's awaited in the framework's event loop, so
   * a slow hook holds every agent's event processing, not only this one's.
   * A hook still running from an earlier batch is skipped, not called again.
   * Not called for script-inner tool calls, nor when the framework fills in
   * error results for a batch whose stream ended before its tools answered.
   */
  onToolBatchComplete?(agentName: string): Promise<void>;

  /**
   * Declare extra settings for the synthesized `agent_settings` tool.
   * Modules owning hot-tunable runtime state (e.g. a host settings module
   * managing extended-thinking toggles) expose it here instead of registering
   * their own tools — one settings surface for the agent instead of N.
   * The framework merges the declared fields into agent_settings' schema and
   * routes get/update/reset for the declared keys back to the extension.
   */
  getAgentSettingsExtension?(): AgentSettingsExtension;
}

/**
 * A module-owned extension of the `agent_settings` tool: extra hot-tunable
 * fields merged into the tool schema, with get/update/reset routed to the
 * declaring module. Keys must not collide with the core settings
 * (context_budget_tokens, tail_tokens, transition_pace_tokens) or with other
 * extensions — colliding extensions are skipped loudly.
 */
export interface AgentSettingsExtension {
  /** JSON-schema property definitions for the extension's fields, merged into
   *  the agent_settings input schema (e.g. { reasoning_enabled: { type: 'boolean', … } }). */
  properties: Record<string, unknown>;
  /** The setting keys this extension owns (must match `properties` keys). */
  keys: string[];
  /** Current values for the extension's keys. A refused agent_settings call
   *  names what changed by comparing every field this returns, before the
   *  call and at its refusal. */
  get(agentName: string): Record<string, unknown>;
  /** Apply a partial update (only this extension's keys present) and return
   *  the new values. Throw to surface a validation error to the agent. */
  update(agentName: string, patch: Record<string, unknown>): Record<string, unknown>;
  /** Restore the listed keys (or all when omitted) to defaults and return the
   *  new values. Optional: without it, a reset of every setting skips the
   *  extension, and a reset that names one of its keys is refused. */
  reset?(agentName: string, keys?: string[]): Record<string, unknown>;
}

/**
 * Context provided to modules for interacting with the framework.
 *
 * Once the module's `stop()` has completed, through `removeModule()` or the
 * framework's `stop()`, its context has no effect on the framework:
 * - each push is dropped with a log line, as a push after the framework's
 *   `stop()` is;
 * - `setState`, `registerLogState`, `appendToLog`, `editLogItem`,
 *   `editMessage`, `removeMessage`, `notifyOps`, `registerSpeechHandler` and
 *   `unregisterSpeechHandler` do nothing; `addMessage` returns `''` and adds
 *   nothing; `callTool` and `callToolAs` resolve with an error result and run
 *   nothing; `getModule` returns `null`; and `onTrace` subscribes nothing,
 *   while the subscriptions made through the context end. None of these
 *   throws, and the first such call of each method logs one line naming the
 *   module and the method;
 * - `findMessageByExternalId` answers without updating its mapping, and logs
 *   nothing.
 *
 * Its reads (`getState`, `getLog`, `getLogLength`, `getMessage`,
 * `queryMessages`, `getAgents`, `getActiveTools`, `findMessageByExternalId`,
 * and the window lookups `windowStatusOf`, `observes`, `viewKeeps` and
 * `agentNameOf` where the framework offers them) answer, and fail, as
 * before. The framework calls none of the
 * module's `onProcess`, `onAgentSpeech` and `onToolBatchComplete` again; it
 * drops whole a response of its that hadn't been applied by then, with a line
 * naming what the response asked for if it asked for anything; and it leaves
 * its `gatherContext` answer out of a turn whose answers it hadn't merged by
 * then, with a line if it held injections. After `removeModule()`, the result
 * its `handleToolCall` returns for a call it was running when its `stop()`
 * completed is still delivered while the framework runs. The framework's
 * `stop()` closes its event queue before it stops any module, so through the
 * framework's `stop()` that result is dropped, with the line any tool result
 * arriving after the framework's `stop()` gets. A result it pushes through
 * its context after its `stop()` completes is dropped, as its other pushes
 * are. A module whose `stop()` fails stays registered, and its context keeps
 * working.
 * References the module already holds, to other modules or to its own
 * timers, stay as they are.
 */
export interface ModuleContext {
  /**
   * Get persistent state for this module.
   * State is namespaced to the module.
   */
  getState<T>(): T | null;

  /**
   * Set persistent state for this module.
   *
   * This rewrites the module's full state object every call — appropriate for
   * small, bounded state only. For accumulating collections (registries,
   * corpora, histories) use a log state (`registerLogState`/`appendToLog`)
   * instead: a setState of an ever-growing object makes every persisted record
   * proportional to accumulated content, i.e. O(n²) aggregate disk.
   */
  setState<T>(state: T): void;

  /**
   * Register an auxiliary append-log state for this module, stored as
   * `modules/<module>/<name>`. Idempotent — safe to call on every start().
   * Items are appended with `appendToLog` (one O(item) record per append) and
   * point-edited with `editLogItem`; Chronicle's append_log snapshot cadence
   * handles consolidation. The cadence applies when the state is first
   * registered: a store that already holds the state keeps the cadence it was
   * registered with. `name` must not be 'state' (reserved for the main
   * snapshot state) and must not contain '/'. A registration that fails
   * throws, naming the state, and leaves the name unregistered.
   */
  registerLogState(
    name: string,
    opts?: { deltaSnapshotEvery?: number; fullSnapshotEvery?: number }
  ): void;

  /**
   * Append one item to a log state registered via registerLogState.
   * Record size is O(item), independent of accumulated log length.
   */
  appendToLog<T>(name: string, item: T): void;

  /**
   * Overwrite the item at `index` in a log state. Indices are stable —
   * appends assign the next index and nothing is ever removed.
   */
  editLogItem<T>(name: string, index: number, item: T): void;

  /**
   * Read the full contents of a log state (empty array if never written).
   * Intended for one-shot reconstruction at start(); keep hot-path reads
   * against the in-memory copy.
   */
  getLog<T>(name: string): T[];

  /**
   * Number of items in a log state (0 if never written).
   */
  getLogLength(name: string): number;

  /**
   * Process queue for pushing events from external listeners. Once stop()
   * has begun, a push is dropped with a log line naming this module, as
   * pushEvent()'s is.
   * @deprecated Use pushEvent() instead — it also emits process:received traces.
   */
  readonly queue: ProcessQueue;

  /**
   * Push a process event to the queue and emit a process:received trace.
   * Preferred over direct queue.push() for proper observability. Once stop()
   * has begun, nothing will process the event: it's dropped with a log line
   * naming this module, untraced, rather than thrown into the listener or
   * stop() that pushed it.
   */
  pushEvent(event: ProcessEvent): void;

  /**
   * Get another module by name. Calling its `handleToolCall` directly skips
   * the framework's dispatch, and so every agent's `allowedTools` and
   * `denyToolsAtDispatch`: to run its tool for the agent that called yours,
   * use `callToolAs`.
   */
  getModule<T extends Module>(name: string): T | null;

  /**
   * Add a message to the conversation, and answer its stored id. The write
   * is stored at once, whatever the agent's turn (#291): it enters the
   * agent's window at the agent's next presentation point, or at once while
   * no turn of it is alive, and until then reads mark it `held`
   * (ModuleMessage.held). Only while the write is kept in memory is the id
   * '': while an operator's surgery holds the store, stored at the
   * surgery's end, and while the agent's context manager refuses its work
   * after a failed re-initialization, stored when a switchBranch()
   * re-initializes it (a restart loses it; if the agent ends first, it goes
   * to the primary when it is a write the primary takes in its place).
   * Until it lands, such a write can't be read, edited or removed through
   * this context: it has no id, getMessage, editMessage and removeMessage
   * take none for it, and queryMessages and findMessageByExternalId read
   * the store, which doesn't hold it yet. Its release stores it as it was
   * given here. A module that must change it keeps the change and applies
   * it to the row once the row is stored, which the release traces
   * synchronously as `message:added` with source `surgery-release` and the
   * stored id, as the Discord module does for an edit or a delete of a
   * message whose create was kept.
   * Writes a release before #291 held and kept across a restart are
   * stored once create() imports them, which is after every module's
   * start().
   * A write whose store throws after rows of it landed is answered by the
   * first of them, as stored (context-manager's WriteLandedError names
   * them). One whose store throws where the store can't be read to tell
   * what of it landed throws context-manager's WriteOutcomeUnknownError,
   * which names the rows it knows are stored (`landed`, presented as a
   * stored write's rows are) and counts those it can't (`unknown`,
   * `unnamed`): the write may be stored, in part or whole, or not at all,
   * and isn't answered as stored. A read of the store tells, once the store
   * reads: queryMessages, or findMessageByExternalId for a write that
   * carried `metadata.external`. Any other error means none of it is stored.
   *
   * With `opts.forAgent`, it's added to the named agent's window instead: a
   * conversation fork's or a running sub-agent's own store, or, for an
   * ordinary resident, the residents' shared slot. It enters that agent's
   * window at that agent's points, as a write for the primary does at the
   * primary's. A name that isn't a registered agent when the write is
   * made, or the empty name, throws, naming the registered ones, so a write
   * for a launcher that has gone is heard. For an ephemeral run (a
   * sub-agent's run) or a conversation fork, whose window nothing reads
   * after it's released, a write it never read goes to the primary at its
   * release, as the write itself, through the primary's own delivery. It's
   * read as the framework reads a notice: once it's below the target's
   * consumed watermark, which a compile built to send moves when it
   * commits (a row that compile's strategy left out counts as read too),
   * and a tool round moves when it injects messages into a stream that
   * declares it carries them. So one that waited for its target's end (a
   * run's end, or a fork's last turn), one stored while it was idle and
   * never sent, and one stored at a tool round that ended the turn go to
   * the primary. The framework's own
   * writes for a run or a fork are unchanged: they stay in its store,
   * unless they're notices the primary already takes in their place (a
   * failed reply, or a channel notice its reader could act on). getMessage,
   * editMessage and removeMessage read the delivery agent's window (the
   * primary's, or the first agent's when none is primary): they don't take
   * an id for a row in a fork's or a sub-agent's window, and don't
   * find it (read it with queryMessages and the same forAgent). The
   * residents' shared slot is the primary's window too, for a primary
   * that's an ordinary resident, so there they do.
   * `metadata.external` with a target throws: its id map is read in the
   * primary's window. The row is stamped (`metadata.audience`, #291) for
   * the agent named, or, with no agent named, for the agents that take
   * untargeted inbound in the slot it lands in: every resident on a
   * residents' host. A row a suppress rule took is stamped for nobody, and
   * one carrying a tune-out's hold for nobody but a named agent whose view
   * keeps held traffic (the persistent subconscious).
   */
  addMessage(
    participant: string,
    content: ContentBlock[],
    metadata?: MessageMetadata & { external?: ExternalIdRef },
    opts?: { forAgent?: string },
  ): MessageId;

  /**
   * Edit a stored message, by its id. An edit of a row an agent's window
   * holds changes what that agent's next compile sends, as for any stored
   * row. For one release it also takes the `held:` handle a release before
   * #291 answered for a write it held, and edits the row that write landed
   * as.
   *
   * While an operator's move (switchBranch, rollbackToMessage or
   * suppressMessages) holds the store, an edit of a stored row waits in
   * memory with the writes, in the order they came. The move's release
   * applies it on the branch that the store is on then. An edit waits in
   * the same way while the delivery agent's context manager refuses its
   * work, and the recovery applies it. A malformed edit throws at once, and
   * so does an edit of a row that the store doesn't hold, or of a shard.
   * The release skips an edit of a row that the branch it lands on doesn't
   * hold, such as a row after a rollback's target. The branch that the move
   * left keeps that row as it was, as it does for an edit made after the
   * move. Where the move leaves the context manager refusing its work, the
   * release keeps the edit for the recovery instead. If the store throws
   * for another reason at the release, a `store-held-lost` alert tells the
   * operator.
   */
  editMessage(id: MessageId, content: ContentBlock[]): void;

  /**
   * Remove a stored message, by its id, with the rest of its body when it
   * is one shard of a body. For one release it also takes the `held:`
   * handle a release before #291 answered for a write it held, and removes
   * the row that write landed as.
   *
   * A removal waits as an edit does (editMessage), and throws at once for
   * a row that the store doesn't hold.
   */
  removeMessage(id: MessageId): void;

  /**
   * Find the message for an external ID this context added a message under:
   * the row it added, while the store holds it. For a write whose id this
   * context doesn't keep (one kept in memory, by an operator's surgery or
   * for its agent's recovery, one whose store threw where context-manager
   * couldn't tell whether it landed (WriteOutcomeUnknownError), or one a
   * release before #291 held, whose map it kept as ''), the first row the
   * store shows under that external ID. Null when this context added none under
   * it, when the row it added is gone, or when the store shows none for
   * such a write, as for one an earlier release left queued, looked up in
   * start() before create() imports it.
   */
  findMessageByExternalId(source: string, externalId: string): MessageId | null;

  /**
   * Get a stored message by its id, marked as ModuleMessage says: `held`
   * when it isn't in the delivery agent's window, `heldFromResidents` when a
   * tune-out or a suppress rule holds it from the residents. For one release
   * it also takes the `held:` handle a release before #291 answered, and
   * gives the row that write landed as.
   *
   * While edits and removals wait in memory (editMessage), it shows them.
   * A removed row reads as null, and so does each row of its body. An
   * edited row has its new content as given, also a `tool_use` input that
   * the store would mend when it applies the edit.
   */
  getMessage(id: MessageId): ModuleMessage | null;

  /**
   * Query messages by filter criteria.
   * Useful for finding messages from external sources, by participant, etc.
   * The rows come in store order, each marked as ModuleMessage says: `held`
   * when it isn't in the window of the agent the read is for (stored and not
   * yet presented to it, or undone), and `heldFromResidents` when a tune-out
   * or a suppress rule holds it from the residents. Writes a release before
   * #291 left queued show once create() has imported them, after every
   * module's start() (addMessage).
   *
   * It reads the primary's window (the first registered agent's when none
   * is primary), or with `opts.forAgent`, the named agent's: a conversation
   * fork's or a running sub-agent's own store, or, for an ordinary resident,
   * the residents' shared slot. For the subconscious, it's the
   * subconscious's own store, not the residents' slot its compile merges
   * in. A name that isn't a registered agent, or the empty name, throws,
   * naming the registered ones, so a typo is heard rather than read as an
   * empty window.
   *
   * While edits and removals wait in memory (editMessage), the rows show
   * them where they would reach the store that the query reads, as
   * getMessage does, with an edit's content as given. The count leaves out
   * the rows that a removal takes, and `reverse` and `limit` apply after
   * them, so a removed row never takes a place in the page.
   */
  queryMessages(filter: MessageQuery, opts?: { forAgent?: string }): MessageQueryResult;

  /**
   * Where a stored row stands with an agent's window (#291), the rows its
   * requests are given, before its view's filter (context-manager's
   * `windowStatusOf`): `'in'` when the window holds it, which is every row
   * its record holds while the window is still the record; `'undone'` when
   * it was taken out as an undone turn's, or shed after a refusal; `'out'`
   * when it is stored and not in the window (not presented to the agent
   * yet, or taken back to arrived); `'absent'` when the agent's record
   * doesn't hold it (removed, never stored on its branch, or in a slot it
   * doesn't read). For the delivery agent (the primary's, or the first
   * agent's when none is primary), or with `opts.forAgent`, the named
   * agent, which must be registered, as for queryMessages: a name that
   * isn't throws. A tool that reads the record for an agent, such as the
   * history module's, says with it, and with viewKeeps, which of the rows it
   * returns the agent isn't being shown.
   *
   * Optional: a framework from before the presentation index, or a host's
   * own context, doesn't offer it. Call as `ctx.windowStatusOf?.(...)`.
   */
  windowStatusOf?(id: MessageId, opts?: { forAgent?: string }): WindowStatus;

  /**
   * Whether `observer` reads `observed`'s own rows through an observe edge
   * (dendrite's relationships): one of its edges reads another slot
   * `observed` owns, or names `observed` and reads the observer's own slot
   * (a resident's `AgentConfig.observes`). Seeing another agent's rounds is
   * a declared relationship (#291, decision 1): an observe edge, which a
   * resident's configuration declares with `observes`, so a tool that reads
   * the record for an agent leaves out another agent's own rows it isn't
   * shown unless this is true.
   * False for a name the registry doesn't know. Optional, as
   * windowStatusOf is, and offered with it.
   */
  observes?(observer: string, observed: string): boolean;

  /**
   * Whether an agent's view keeps a stored row (#291): whether its requests
   * carry the row, as its strategy renders it (a row it has folded, as that
   * summary), while its window holds it. windowStatusOf answers before
   * the view's filter, and a window written down from the record the
   * residents share can hold rows the view never sends: another agent's
   * stored context injection, and, for an agent whose view leaves held
   * traffic out (a resident), a row a tune-out holds from the residents. A
   * row the agent is shown is one windowStatusOf reads `'in'` and this
   * keeps. It reads the view the agent's context was opened with
   * (context-options.ts), for the delivery agent, or with `opts.forAgent`
   * the named agent, which must be registered, as for windowStatusOf: a name
   * that isn't throws. Optional, as windowStatusOf is, and offered with it.
   */
  viewKeeps?(row: StoredMessage, opts?: { forAgent?: string }): boolean;

  /**
   * The live agent whose context `contextManager` is (the one its
   * `getContextManager()` returns), or undefined when it is no live
   * agent's (#291). A module a host binds to an agent's context, as it binds
   * the history module, reads that context's record and summaries; this
   * says whose they are, so another agent's call can be told from that
   * agent's own. Optional, as windowStatusOf is, and offered with it.
   */
  agentNameOf?(contextManager: ContextManager): string | undefined;

  /**
   * Get info about all agents.
   */
  getAgents(): AgentInfo[];

  /**
   * Get all currently available tools.
   */
  getActiveTools(): ToolDefinition[];

  /**
   * Whether this is a restart (state existed) vs fresh start.
   */
  readonly isRestart: boolean;

  /**
   * Register this module as a speech handler for agents.
   * @param agents - '*' for all agents, or array of agent names
   * @param options - Speech handler options
   */
  registerSpeechHandler(
    agents: '*' | string[],
    options?: SpeechHandlerOptions
  ): void;

  /**
   * Unregister this module as a speech handler.
   */
  unregisterSpeechHandler(): void;

  /**
   * Execute a tool call autonomously, without agent mediation.
   *
   * Routes through the framework's normal tool dispatch — MCPL-prefixed names
   * (e.g. `mcpl--discord--unsubscribe_channel`) hit the MCPL subsystem; module
   * names hit the owning module. Unlike pushing a `tool-call` event, this does
   * NOT record tool_use/tool_result into any agent's context — it's a pure
   * side-effecting call whose result is returned to the caller. Used by modules
   * that need to act on their own (e.g. subscription GC unsubscribing a noisy
   * channel) rather than asking the agent to call the tool.
   *
   * The call isn't checked against any agent's `allowedTools` or
   * `denyToolsAtDispatch`, whatever `callerAgentName` it carries, though a
   * tool may check its caller itself. A tool that runs other tools for the
   * agent that called it uses `callToolAs` instead.
   */
  callTool(call: ToolCall): Promise<ToolResult>;

  /**
   * Execute a tool call for the agent whose call this module was handed,
   * held to that agent's `allowedTools` and `denyToolsAtDispatch`: for a
   * module's tool that runs other tools for the agent that called it. With
   * `callTool`, such a tool would let the agent reach tools it may not call.
   *
   * ```ts
   * async handleToolCall(call) {
   *   if (!ctx.callToolAs) return { success: false, isError: true, error: 'Nothing was done: …' };
   *   const step = await ctx.callToolAs(call, { id: `${call.id}-open`, name: 'channel_open', input });
   * ```
   *
   * `handled` is the call object the framework gave this module's
   * `handleToolCall`, itself and not a copy; the framework knows which agent
   * made it. Pass it along from there: kept in a field, one agent's call is
   * mixed up with another's that overlaps it. It works for this module alone,
   * and until that agent or the module stops, not only until `handleToolCall`
   * returns: a tool that answers first and works on afterwards is still held
   * to the agent's lists. `call` is the one to run.
   * Nothing runs, and the result is a failure that says why, when:
   * - `handled` isn't a call object the framework gave this module (one
   *   another module passed on included), or no running agent is behind it (a
   *   host's or a module's own call counts as the agent's its
   *   `callerAgentName` names, if it names a running one);
   * - that agent has been stopped since, even if another now has its name;
   * - its `allowedTools` leaves the tool out, or its `denyToolsAtDispatch`
   *   names it, also when it's reached through `toolsets--act`;
   * - the tool is one no module may use for an agent: `think`, `journal`,
   *   `skip_reply`, `drafts` and `prose_locus`.
   *
   * A `code_execution` script started this way is the agent's, as one started
   * through `callTool` in its name is. Its calls are held to the agent's
   * lists, but they can use `think`, `journal`, `skip_reply` and `drafts`,
   * and after a `skip_reply` the script's result ends the turn if your tool
   * returns it as its own.
   *
   * Check each result before the next step, since an earlier step isn't
   * undone.
   *
   * The tool sees the call as the agent's, and a `module:tool-call` trace
   * names the module. But a `channel_close` is recorded as the module's, as
   * through `callTool`, and a `source` on it is ignored. When the agent's
   * words go to that channel, no note says that it closed the channel itself
   * and how to open it, so your module should offer the way back. (Someone's
   * mention there still brings the usual invitation, which names
   * `channel_open`.) A `channel_decline` is recorded as the agent's own
   * through either method.
   *
   * The call is never one of the turn's own, and a `callerTurnId` on it is
   * dropped: a `channel_open` doesn't move where the agent's plain speech
   * goes, and a `channel_publish` takes no default from the turn. It may still
   * fall back to another channel, such as a fork's home or the latest inbound
   * one, so always name a channel by its id and server. As with `callTool`, no
   * tool_use/tool_result is recorded in the agent's context, though the tool
   * itself may write there. Give the call an id of its own.
   *
   * A conversation fork's own channel calls are held to its home channel;
   * this one isn't, as `executeToolCall`'s isn't.
   *
   * It covers only calls made through it. Another module's `handleToolCall`,
   * called directly (`getModule`), checks no agent's permissions.
   *
   * Optional: an earlier framework, or a host's own context, doesn't offer
   * it. Where it's missing, refuse; falling back to `callTool` skips the
   * agent's permissions.
   */
  callToolAs?(handled: ToolCall, call: ToolCall): Promise<ToolResult>;

  /**
   * Subscribe to the framework's trace event stream for observability.
   *
   * Modules use this to react to agent lifecycle without polling — e.g. an
   * adapter that wants to show a "typing" indicator can bracket it between
   * `inference:started` and the terminal events: `inference:completed` (the
   * model answered and the turn ended, with a final response or with a tool
   * result that ended it, which `inference:turn_ended` then follows),
   * `inference:aborted`, `inference:failed` and `inference:exhausted`, all of
   * which carry `agentName`. A turn's tool-call cycles stay inside its
   * stream, so one bracket spans them. A context-budget restart emits
   * `inference:started` again with no terminal event for the stream it
   * replaced, and a failing turn can emit `inference:failed` and then
   * `inference:exhausted`, so a bracket should allow a repeated start or end.
   *
   * Returns an unsubscribe function. Call it in the module's `stop()` to avoid
   * leaking listeners across teardown/recreate (e.g. session switch).
   */
  onTrace(listener: TraceEventListener): () => void;

  /**
   * Raise an operator-facing ops alert through the framework's ops channel
   * (failures.log + `ops:alert` trace + the ops webhook, when configured).
   * For module actions that change durable state the operator would otherwise
   * discover by surprise — e.g. subscription GC closing a channel. Keep the
   * message privacy-minimal: identifiers and thresholds, not content.
   *
   * Optional so modules built against this version degrade gracefully on an
   * older framework: call as `ctx.notifyOps?.(...)`.
   */
  notifyOps?(kind: string, agentName: string, message: string, data?: Record<string, unknown>): void;
}

/**
 * Read-only state snapshot provided to modules during event processing.
 * State writes happen via EventResponse, not through this interface.
 */
export interface ProcessState {
  /**
   * Get this module's state.
   */
  getState<T>(): T | null;

  /**
   * Get another module's state by name.
   */
  getModuleState<T>(name: string): T | null;

  /**
   * Find a message by external ID.
   */
  findMessageByExternalId(source: string, externalId: string): MessageId | null;

  /**
   * Get info about all agents.
   */
  getAgents(): AgentInfo[];

  /**
   * Get all currently available tools.
   */
  getActiveTools(): ToolDefinition[];

  /**
   * Queue for emitting follow-up events. Once stop() has begun, a push is
   * dropped with a log line naming the module, as pushEvent()'s is.
   * @deprecated Use pushEvent() instead — it also emits process:received traces.
   */
  readonly queue: ProcessQueue;

  /**
   * Push a process event to the queue and emit a process:received trace.
   * Preferred over direct queue.push() for proper observability. Once stop()
   * has begun, the event is dropped with a log line naming the module,
   * untraced.
   */
  pushEvent(event: ProcessEvent): void;
}

/**
 * Reference to an external system's ID.
 */
export interface ExternalIdRef {
  source: string;
  id: string;
}

/**
 * Process queue interface for modules.
 */
export interface ProcessQueue {
  /**
   * Push a process event to the queue.
   */
  push(event: ProcessEvent): void;
}

/**
 * Basic info about an agent.
 */
export interface AgentInfo {
  name: string;
  model: string;
  status: AgentStatus;
}

/**
 * Agent execution status.
 */
export type AgentStatus = 'idle' | 'inferring' | 'streaming' | 'waiting_for_tools' | 'ready';

/**
 * Response from a module's event handler. The framework applies it in this
 * order: its messages added, edited and removed, then its stateUpdate, then
 * its inference request. When one of these throws, such as an edit of a
 * message the store doesn't hold, what came before it stays applied, the
 * operation that threw may have taken effect in part or whole (a store can
 * throw after it wrote), the rest of the response isn't, and a line names
 * the module and where it threw; the event's other responses, a tool call's dispatch and its trace
 * go on. Content the framework finds malformed refuses the whole response
 * before any of it applies.
 */
export interface EventResponse {
  /**
   * Messages to add to the conversation. Each row says who it is for in
   * `metadata.audience` (#291): the agents a `requestInference` list names
   * that are registered and read the slot the row lands in (the agent the
   * row is delivered to, when none of them is registered); for `true`, no
   * request, or a list whose registered agents don't read that slot (an
   * isolated job, a conversation fork), as for any write that names no
   * agent, the agents that take untargeted inbound in the slot it lands in
   * (every resident on a residents' host). A message that carries a
   * tune-out's hold is for nobody.
   */
  addMessages?: NewMessage[];

  /**
   * Messages to edit, each by its stored id (ModuleContext.editMessage).
   */
  editMessages?: MessageEdit[];

  /**
   * Messages to remove, each by its stored id (ModuleContext.removeMessage).
   */
  removeMessages?: MessageId[];

  /**
   * Request inference.
   * - true: request for all agents
   * - string[]: request for specific agents
   * - false/undefined: no request
   */
  requestInference?: boolean | string[];

  /**
   * Signal that this module's tools have changed.
   */
  toolsChanged?: boolean;

  /**
   * Module state update. The framework calls setState() with this value
   * after it applies the response's message changes. While the store is
   * held, it calls it after it keeps them in memory
   * (ModuleContext.editMessage). It doesn't call it when one of the changes
   * threw.
   */
  stateUpdate?: unknown;
}

/**
 * A new message to add.
 */
export interface NewMessage {
  participant: string;
  content: ContentBlock[];
  metadata?: MessageMetadata & { external?: ExternalIdRef };
}

/**
 * An edit to an existing message.
 */
export interface MessageEdit {
  messageId: MessageId;
  content: ContentBlock[];
}

// ============================================================================
// Speech Handler Types
// ============================================================================

/**
 * Context provided to speech handlers.
 */
export interface SpeechContext {
  /**
   * Whether this is a complete turn or tool calls are pending.
   * If false, more output may follow after tool results.
   */
  turnComplete: boolean;

  /**
   * The inference request that triggered this speech.
   */
  trigger: {
    reason: string;
    source: string;
    timestamp: number;
  };

  /**
   * Pre-tool preamble text blocks that preceded tool calls.
   * Modules can display these as "thoughts" (e.g. Discord spoiler tags).
   * Empty when no tool calls were made.
   */
  thoughts?: ContentBlock[];

  /**
   * The turn this speech ends: the same id as `ToolCall.callerTurnId` on the
   * calls made in it (its model's calls, and a script's calls that reach the
   * host while a code_execution call of the turn watches the script), kept across the
   * turn's streams (a context-budget restart or a
   * retry), and larger for the agent's next turn. Unique only within one run
   * of the process.
   */
  turnId?: number;
}

/**
 * Options for speech handler registration.
 */
export interface SpeechHandlerOptions {
  /**
   * If true, add to existing handlers rather than replacing.
   * Multiple handlers will all receive speech.
   */
  additive?: boolean;

  /**
   * Priority for handler ordering (higher = called first).
   * Default: 0
   */
  priority?: number;
}
