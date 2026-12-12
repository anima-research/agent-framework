/**
 * Build every fixed bracket opening the framework writes into an agent's
 * context outside a tool result (a notice, a heartbeat or reminder text, a
 * placeholder in a message's content) from a tag here, as `[tag]`,
 * `[tag: …]` or `[tag …]`: text the framework didn't write is marked
 * wherever it would open with one of these (supplied-text.ts). A toolset's
 * `[server/toolset:instance]` label is built from its server's id and names
 * instead, and so is a line of another agent's round as an agent that watches
 * its slot is sent it (foreign-rounds.ts, #291): a bracket of the
 * framework's around the tool's name, which the other agent supplied, and
 * the call's input or the result's outcome. The line is marked as one text,
 * so an opening of one of these tags is marked wherever it forms across it,
 * the name included, while the framework's own words and placeholders in it
 * stay unmarked.
 */
export const NOTICE_TAG = {
  turnInterrupted: 'turn-interrupted',
  closedChannel: 'closed channel',
  tunedOut: 'tuned out',
  refusalRewind: 'turns-set-aside',
  drafts: 'drafts',
  delivered: 'delivered',
  routing: 'routing',
  channels: 'channels',
  continue: 'continue',
  proseRouting: 'prose-routing',
  toolBoundary: 'tool-boundary',
  outputLimit: 'output-limit',
  gate: 'Gate',
  selfWake: 'self-wake',
  discordSendFailed: 'discord-send-failed',
  sendUndeliverable: 'send-undeliverable',
  inferenceFailed: 'inference-failed',
  speechNotPosted: 'speech-not-posted',
  reasoning: 'reasoning',
  workspace: 'workspace',
  workspaceEvent: 'workspace event',
  conflictsWithDisk: 'conflicts with disk',
  tuneOut: 'Tune-out',
  tuneOutWake: 'Tune-out wake',
  tuneOutCadence: 'Tune-out cadence',
  tuneOutCancelled: 'Tune-out cancelled',
  focus: 'Focus',
  agentLifecycle: 'Agent lifecycle',
  standingDispositions: 'Standing dispositions',
  channelInvitation: 'Channel invitation',
  system: 'system',
  toolsets: 'toolsets',
  noGrant: 'no-grant',
  wakeOnboarding: 'wake onboarding',
  suppressionReview: 'suppression review',
  heartbeat: 'heartbeat',
  silentHeartbeat: 'silent heartbeat',
  heartbeatTick: 'heartbeat tick',
  heartbeatContinue: 'Continue',
  currentTime: 'current time',
  reminder: 'reminder',
  attachment: 'Attachment',
  emptyMessage: 'Empty message',
  imageNotShown: 'Image not shown',
  audioNotShown: 'Audio not shown',
  contentNotShown: 'Content not shown',
  resourceNotShown: 'Resource not shown',
  referenceNotShown: 'Reference not shown',
  textNotShown: 'Text not shown',
  reference: 'reference',
  referenceId: 'ref',
  resourceLink: 'resource link',
  withheld: 'withheld',
  unserializableConnectorValue: 'unserializable connector value',
  unprintableValue: 'a value that cannot be printed',
  undescribedFailure: 'failure could not be described',
  script: 'script',
  truncated: 'truncated',
  cutToFit: 'cut to fit',
  blockNotShown: 'block not shown',
  noText: 'no text',
} as const;

export const FORMER_NOTICE_TAGS = ['refusal-rewind'] as const;

/**
 * The bracket openings context-manager 0.29.0 and 0.30.0 write into an agent's
 * context outside a tool result or read back from it, the same as 0.23.1,
 * 0.25.0, 0.25.1, 0.27.0 and 0.28.0 write, marked as the framework's own are. Its
 * `[truncated — original was` isn't here: NOTICE_TAG.truncated marks it. Check
 * them against each context-manager release the framework takes.
 */
export const CONTEXT_MANAGER_TAGS = [
  'content omitted', 'image not shown', 'Operator note', 'Recall', 'tool call omitted', 'tool result moved', 'Topic Transition',
] as const;

/**
 * The bracket openings membrane 0.8.0, 0.9.0, 0.10.0 and 0.10.1 write into an
 * agent's request outside a tool result, marked as the framework's own are.
 * Check them against each membrane release the framework takes.
 */
export const MEMBRANE_TAGS = [
  'Audio', 'continuing', 'Document', 'duplicate tool_result for', 'Image', 'orphan tool_result for', 'Start', 'Tool Result', 'Video',
] as const;
