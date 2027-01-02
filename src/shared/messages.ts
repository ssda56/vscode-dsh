export type { AgentContent, ConfigOption, PermissionToolSummary, PlanItem, ToolCall, UsageCost } from '../protocol/agentClient.js';
import type { AgentContent, ConfigOption, PermissionToolSummary, PlanItem, ToolCall, UsageCost } from '../protocol/agentClient.js';

export type Locale = 'en' | 'zh-CN';
export type Restriction = 'trust' | 'platform' | 'folder';
export type RuntimeError = 'path' | 'node' | 'patch' | 'launch' | 'handshake' | 'disconnect' | 'timeout';
export type EnvStatus =
  | { state: 'restricted'; reason: Restriction }
  | { state: 'checking' | 'dsh_missing' }
  | { state: 'process_error'; reason: RuntimeError }
  | { state: 'ready'; agentName: string; dshPath: string; cliVersion?: string;
      nodeVersion?: string; launchSource?: 'configured' | 'auto'; modelPatch?: boolean;
      capabilities: { list: boolean; resume: boolean; close: boolean; image: boolean } };

export interface ContextChip {
  id: string;
  /** Editor selection fields (present on selection chips; optional for terminal chips). */
  relativePath?: string;
  startLine?: number;
  endLine?: number;
  languageId?: string;
  content: string;
  /** Attachment origin. Omitted means legacy selection for backward compatibility. */
  kind?: 'selection' | 'terminal' | 'manual';
  source?: 'selection' | 'terminal' | 'manual';
  /** Terminal failure metadata (P2). Unknown exit codes must be omitted, never guessed. */
  command?: string;
  exitCode?: number;
  truncated?: boolean;
  cwd?: string;
}

export type ApprovalDecision = 'allow_once' | 'reject_once';
export interface ActiveEditorContext {
  /** Workspace-relative display path of the file the user is viewing. */
  relativePath: string;
  languageId?: string;
  dirty?: boolean;
}
/** Current lifecycle of an approval card; only 'pending' cards accept decisions. */
export type ApprovalStatus = 'pending' | ApprovalDecision | 'cancelled';

/**
 * Shared host + Webview gate for offering/executing approval Allow.
 * toolCallId must match and the summary must carry a non-blank command or at
 * least one non-blank path. title/name are display-only and never sufficient.
 */
export function hasReliableApprovalSummary(
  tool: PermissionToolSummary | null | undefined,
  toolCallId: string,
): boolean {
  if (!tool || typeof tool !== 'object') return false;
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return false;
  if (typeof tool.toolCallId !== 'string' || tool.toolCallId !== toolCallId) return false;
  const hasText = (value: unknown): boolean =>
    typeof value === 'string' &&
    value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().length > 0;
  if (hasText(tool.command)) return true;
  return Array.isArray(tool.paths) &&
    tool.paths.some(p => hasText(p));
}

export type ApprovalCancelReason =
  | 'cancelled' | 'turn_settled' | 'view_closed' | 'disconnected' | 'reset' | 'shutdown' | 'session_changed';

/**
 * Host-owned approval card state. requestId is issued by the host (never an ACP
 * optionId), and decisions only target status === 'pending' entries.
 */
export interface ApprovalRequestState {
  requestId: string;
  turnId: string;
  sessionId: string;
  toolCallId: string;
  status: ApprovalStatus;
  /** Offered one-shot options from the real permission request. */
  options: ApprovalDecision[];
  tool: PermissionToolSummary;
  reason?: ApprovalCancelReason;
  /** Host adoption/settlement times for the activity timeline. */
  requestedAt?: string;
  settledAt?: string;
}

export type AuthStatus = 'unknown' | 'verified' | 'auth_missing';
/** P1 session lifecycle only; no P3 checkpoint states. */
export type SessionLifecycle = 'none' | 'creating' | 'resuming' | 'ready' | 'resume_available';
/** P3 adds checkpoint-gated states; controllers without a checkpoint driver keep the P1/P2 subset. */
export type TurnState =
  | 'idle' | 'preparing' | 'running' | 'cancelling' | 'settling' | 'review' | 'interrupted';

/** P3 turn outcome recorded on the sealed reconcile manifest. */
export type CheckpointTurnOutcome = 'completed' | 'cancelled' | 'interrupted' | 'failed';

export type CheckpointChangeKind = 'added' | 'modified' | 'deleted';
export type CheckpointChangeStatus = 'ready' | 'excluded' | 'unrecoverable';

/** Per-file review disposition shown in ChangeBar (never sent from Webview). */
export type CheckpointFileReviewState = 'unreviewed' | 'acknowledged' | 'kept';

/**
 * How this review was produced. 'none' is a live turn-end review, 'pending' is a
 * restart-discovered turn whose outcome is still unknown and has no sealed reconcile,
 * and 'generated' is a review materialized from a persisted reconcile manifest
 * (explicit restart recovery or a review committed by another window).
 */
export type CheckpointRecoveryState = 'none' | 'pending' | 'generated';

export interface CheckpointChangeView {
  /** Host-issued opaque identifier; Webview sends this back, never a path. */
  fileId: string;
  /** Workspace-relative POSIX path for display only. */
  pathKey: string;
  changeType: CheckpointChangeKind;
  status: CheckpointChangeStatus;
  recoverable: boolean;
  reason: string | null;
  addedLines: number | null;
  removedLines: number | null;
  reviewState: CheckpointFileReviewState;
}

export interface CheckpointScopeView {
  /** Number of plain workspace text files captured by the sealed baseline. */
  protectedFileCount: number;
  excludedCount: number;
  /** Exclusion counts keyed by engine ExcludeReason so Webview can localize labels. */
  excludedByReason: Record<string, number>;
  maxFileBytes: number;
  /** Host-localized short scope/exclusion explanation. */
  scopeNote: string;
}

export interface CheckpointRestoreItemView {
  fileId: string;
  pathKey: string;
  changeType: CheckpointChangeKind;
  bucket: 'restored' | 'failed' | 'skipped' | 'kept';
  code: string | null;
  /** Bounded, single-line engine summary; never contains digests or URIs. */
  message: string;
}

export type CheckpointRestoreStatusView =
  | 'restored' | 'partially_restored' | 'blocked' | 'failed' | 'nothing_to_restore';

export interface CheckpointRestoreResultView {
  operationId: string;
  mode: 'file' | 'turn';
  status: CheckpointRestoreStatusView;
  ok: boolean;
  turnId: string;
  buckets: {
    restored: CheckpointRestoreItemView[];
    failed: CheckpointRestoreItemView[];
    skipped: CheckpointRestoreItemView[];
    kept: CheckpointRestoreItemView[];
  };
  counts: { restored: number; failed: number; skipped: number; kept: number };
  issues: Array<{ code: string; message: string; fileId?: string; pathKey?: string }>;
}

/**
 * Pending turn review view model. Present on SessionState.checkpoint iff turnState === "review".
 * Frozen before/after bytes stay in host CAS blobs (fetched via native diff by turnId + fileId).
 */
export interface CheckpointReviewView {
  turnId: string;
  /** Monotonic review revision; stale Webview checkpoint messages carrying older revision are rejected. */
  revision: number;
  status: 'review';
  outcome: CheckpointTurnOutcome;
  changes: CheckpointChangeView[];
  summary: {
    added: number; modified: number; deleted: number;
    ready: number; excluded: number; unrecoverable: number;
  };
  addedLines: number | null;
  removedLines: number | null;
  /** True when at least one line delta is unknown, so totals are partial. */
  lineStatsPartial: boolean;
  /** True only after a reconcile manifest was sealed. */
  reconciled: boolean;
  /** Origin of this review; absent on pre-recovery fixtures is treated as 'none'. */
  recovery?: CheckpointRecoveryState;
  /** True while an async checkpoint operation (restore/accept/clear) is in flight. */
  busy: boolean;
  /**
   * True only after a connection/operation was invalidated while a local checkpoint I/O that
   * may still mutate the workspace or durable state had already been dispatched. busy is
   * released immediately on invalidation; this separate flag keeps every conflicting entry
   * closed (UI disables it and says so) until the host observes the old I/O settle. The
   * review revision is not bumped by settling and becomes usable again in place.
   */
  settling?: boolean;
  scope: CheckpointScopeView | null;
  lastResult: CheckpointRestoreResultView | null;
  /** Bounded host-side error summary (e.g. reconcile failure); review stays pending. */
  error: string | null;
}

export interface SessionError {
  kind: 'generic' | 'auth_missing';
  /** Redacted and length-bounded summary safe for Webview rendering. */
  message: string;
  operationId?: string;
  turnId?: string;
}

/** Ordered, self-contained chat stream entries for snapshot-only rendering. */
export type SessionItem =
  | { id: string; type: 'user'; text: string; chips: ContextChip[]; turnId: string; operationId: string;
      status: 'sending' | 'sent' | 'failed' | 'interrupted'; messageId?: string; at?: string }
  | { id: string; type: 'assistant'; text: string; blocks: AgentContent[]; turnId: string; messageId?: string; at?: string }
  | { id: string; type: 'thought'; text: string; blocks: AgentContent[]; turnId: string; messageId?: string; at?: string }
  | { id: string; type: 'tool'; toolCallId: string; turnId: string; tool: ToolCall; at?: string; updatedAt?: string };

/** P4 local chat-history availability projected to the Webview for the current session. */
export type SessionHistoryCoverage = 'none' | 'local' | 'prefix-unavailable' | 'unreadable';

/** P4 host-confirmed local-history state; never inferred from a DSH resume or the Webview. */
export interface SessionHistoryState {
  coverage: SessionHistoryCoverage;
}

/** One capability-gated session-list entry; title/time/coverage are optional local metadata. */
export interface SessionListEntry {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  coverage?: SessionHistoryCoverage;
  /** Local user pin metadata; absent when not pinned. */
  pinned?: boolean;
}

/** P4 session-list projection owned and committed only by the host. */
export interface SessionListState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  items: SessionListEntry[];
  nextCursor?: string;
  message?: string;
}

export interface SessionState {
  /** Global snapshot order; increments on every committed state change. */
  version: number;
  /** Environment-only revision so draft keystrokes never invalidate env intents. */
  envRevision: number;
  /** Advances on reset; draft messages from older epochs are never applied. */
  draftEpoch: number;
  locale: Locale;
  env: EnvStatus;
  auth: AuthStatus;
  /** draftRevision advances only when text or chips actually change. */
  draft: { text: string; chips: ContextChip[]; draftRevision: number };
  /** Host-observed active workspace file, included as reference context in prompts. */
  activeEditor?: ActiveEditorContext;
  /** Active ACP connection generation; callbacks from other connections are ignored. */
  connectionId: string | null;
  sessionState: SessionLifecycle;
  /** Current ready session id, or retained session id after disconnect for explicit resume/new. */
  sessionId?: string;
  /** Host-confirmed local title override/fallback for the current session. */
  sessionTitle?: string;
  /** Host-confirmed local pin flag for the current session. */
  sessionPinned?: boolean;
  /** True only when a new ready connection can explicitly resume the retained sessionId. */
  canResume: boolean;
  /** True after session/resume: DSH does not replay history and prior display records are unavailable. */
  historyUnavailable: boolean;
  /** P4 full session list for the current workspace; absent capability stays idle. */
  sessionList: SessionListState;
  /** P4 local chat-history availability for the displayed session (host-confirmed). */
  history: SessionHistoryState;
  /** True only while the host allows switching to another listed session. */
  canSwitch: boolean;
  /** True only while the host allows clearing this workspace's local chat history. */
  canClearHistory: boolean;
  /** True only while the host can clear accepted checkpoint snapshots at all (driver and storage available). */
  canClearAcceptedSnapshots: boolean;
  turnState: TurnState;
  activeTurnId?: string;
  /** Host-stamped timestamps for the active/last turn (ISO-8601). */
  turnStartedAt?: string;
  turnFinishedAt?: string;
  config: ConfigOption[];
  /** Host-issued catalogue generation. Unrelated draft edits do not invalidate choices. */
  configRevision?: number;
  configPending: boolean;
  plan?: PlanItem[];
  usage?: { used: number; size: number; cost?: UsageCost };
  items: SessionItem[];
  /** Pending and recently settled approval cards for the current session view. */
  approvals: ApprovalRequestState[];
  /** P3 pending checkpoint review model (never used for P2 approval cards). */
  checkpoint?: CheckpointReviewView;
  error: SessionError | null;
}

export type ExtToWebviewMessage = {
  type: 'state/snapshot';
  state: SessionState;
  editId?: string;
  operationId?: string;
};

export type WebviewToExtMessage =
  | { type: 'webview/ready' | 'view/openInEditorTab' | 'env/openOutput' | 'env/settings' }
  | { type: 'env/resolveRestriction'; envRevision: number }
  | { type: 'env/refreshModels'; envRevision: number }
  | { type: 'env/installDsh' | 'env/recheck'; envRevision: number }
  | { type: 'draft/update'; draftEpoch: number; clientId: string; sequence: number; text: string; editId: string }
  | { type: 'draft/removeChip'; draftEpoch: number; id: string }
  | { type: 'session/create' | 'session/new'; operationId: string }
  | { type: 'session/resume'; operationId: string; sessionId?: string }
  | { type: 'session/setConfig'; operationId: string; sessionId: string; configRevision: number; configId: string; value: string | boolean }
  | { type: 'session/prompt'; operationId: string; draftEpoch: number }
  | { type: 'session/cancel'; turnId: string; operationId?: string }
  | { type: 'context/openLocation'; itemId: string; index: number; version: number }
  | { type: 'context/referenceFile' | 'context/addSelection'; draftEpoch: number; draftRevision: number }
  | { type: 'context/addTerminalFailure'; draftEpoch: number }
  | { type: 'approval/decide'; requestId: string; turnId: string; decision: ApprovalDecision }
  // P3 checkpoint intents: host-issued IDs + mandatory current review revision, never paths/URIs/hashes/force.
  | { type: 'diff/open'; turnId: string; fileId: string; revision: number }
  | { type: 'checkpoint/revertFile'; turnId: string; fileId: string; operationId: string; revision: number }
  | { type: 'checkpoint/revertTurn'; turnId: string; operationId: string; revision: number }
  | { type: 'checkpoint/acceptTurn'; turnId: string; operationId: string; revision: number }
  | { type: 'checkpoint/reviewFile'; turnId: string; fileId: string; operationId: string; revision: number }
  | { type: 'checkpoint/keepFile'; turnId: string; fileId: string; operationId: string; revision: number }
  | { type: 'checkpoint/recoverTurn'; turnId: string; operationId: string; revision: number }
  | { type: 'checkpoint/clear'; turnId?: string; operationId: string; revision: number }
  // P4 product intents: closed key sets; views supply only host-issued ids and an opaque cursor.
  | { type: 'session/list'; operationId: string; cursor?: string }
  | { type: 'session/switch'; operationId: string; sessionId: string }
  | { type: 'session/rename'; operationId: string; sessionId: string; title: string }
  | { type: 'session/pin'; operationId: string; sessionId: string; pinned: boolean }
  | { type: 'history/clear'; operationId: string }
  | { type: 'checkpoint/clearAccepted'; operationId: string };

const MAX_IDENTIFIER_LENGTH = 64;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 512;

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SESSION_ID_LENGTH;
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Opaque pagination cursor: only the upper length bound is enforced; never parsed. */
function isOpaqueCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CURSOR_LENGTH;
}

function hasOptionalId(value: object, key: string): boolean {
  return !(key in value) || (value as Record<string, unknown>)[key] === undefined ||
    isIdentifier((value as Record<string, unknown>)[key]);
}

function hasOnlyKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.indexOf(key) !== -1);
}

/** Engine-compatible checkpoint turnId (up to 128 chars, no path separators). */
export function isCheckpointTurnId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function hasEnvRevision(value: object): boolean {
  return 'envRevision' in value && isCounter(value.envRevision);
}

function isEnvAction(value: object): boolean {
  return hasOnlyKeys(value, ['type', 'envRevision']) && hasEnvRevision(value);
}

function hasDraftEpoch(value: object): boolean {
  return 'draftEpoch' in value && isCounter(value.draftEpoch);
}

function hasOperationId(value: object): boolean {
  return 'operationId' in value && isIdentifier(value.operationId);
}

function isContextEdit(value: object): boolean {
  return hasOnlyKeys(value, ['type', 'draftEpoch', 'draftRevision']) &&
    hasDraftEpoch(value) && 'draftRevision' in value && isCounter(value.draftRevision);
}

function isCheckpointFileAction(value: object): boolean {
  return hasOnlyKeys(value, ['type', 'turnId', 'fileId', 'operationId', 'revision']) &&
    'turnId' in value && isCheckpointTurnId(value.turnId) &&
    'fileId' in value && isIdentifier(value.fileId) &&
    hasOperationId(value) && 'revision' in value && isCounter(value.revision);
}

function isCheckpointTurnAction(value: object): boolean {
  return hasOnlyKeys(value, ['type', 'turnId', 'operationId', 'revision']) &&
    'turnId' in value && isCheckpointTurnId(value.turnId) &&
    hasOperationId(value) && 'revision' in value && isCounter(value.revision);
}

function isClearAction(value: object): boolean {
  return hasOnlyKeys(value, ['type', 'operationId']) && hasOperationId(value);
}

// Keep each intent's key policy explicit: not all messages reject extra fields.
const webviewValidators: Record<WebviewToExtMessage['type'], (value: object) => boolean> = {
  'webview/ready': () => true,
  'view/openInEditorTab': () => true,
  'env/openOutput': () => true,
  'env/settings': () => true,
  'env/resolveRestriction': isEnvAction,
  'env/refreshModels': isEnvAction,
  'env/installDsh': hasEnvRevision,
  'env/recheck': hasEnvRevision,

  'draft/update': value =>
    'text' in value && typeof value.text === 'string' && value.text.length <= 65536 &&
    'editId' in value && isIdentifier(value.editId) &&
    'clientId' in value && isIdentifier(value.clientId) &&
    hasDraftEpoch(value) && 'sequence' in value && isCounter(value.sequence),
  'draft/removeChip': value => 'id' in value && isIdentifier(value.id) && hasDraftEpoch(value),

  'session/create': hasOperationId,
  'session/new': hasOperationId,
  'session/resume': value => hasOperationId(value) &&
    (!('sessionId' in value) || value.sessionId === undefined || isSessionId(value.sessionId)),
  'session/setConfig': value =>
    hasOnlyKeys(value, ['type', 'operationId', 'sessionId', 'configRevision', 'configId', 'value']) &&
    'sessionId' in value && isSessionId(value.sessionId) &&
    'configRevision' in value && isCounter(value.configRevision) &&
    hasOperationId(value) && 'configId' in value && isIdentifier(value.configId) &&
    'value' in value && (typeof value.value === 'boolean' ||
      (typeof value.value === 'string' && value.value.length <= 4096)),
  // Webview never supplies prompt text: the host reads its authoritative draft.
  'session/prompt': value => hasOperationId(value) && hasDraftEpoch(value) &&
    !('text' in value) && !('prompt' in value),
  'session/cancel': value =>
    'turnId' in value && isIdentifier(value.turnId) && hasOptionalId(value, 'operationId'),

  'context/openLocation': value =>
    hasOnlyKeys(value, ['type', 'itemId', 'index', 'version']) && 'itemId' in value && isIdentifier(value.itemId) &&
    'version' in value && isCounter(value.version) && 'index' in value && isCounter(value.index),
  'context/referenceFile': isContextEdit,
  'context/addSelection': isContextEdit,
  'context/addTerminalFailure': value => {
    // Strict 2-key intent: host resolves its own latest terminal failure; views inject nothing.
    const keys = Object.keys(value);
    return keys.length === 2 && keys.every(key => key === 'type' || key === 'draftEpoch') && hasDraftEpoch(value);
  },
  'approval/decide': value => {
    // Strict allowlist of keys: never accept path, command, optionId or toolCallId from views.
    const keys = Object.keys(value);
    return keys.length === 4 &&
      keys.every(key => key === 'type' || key === 'requestId' || key === 'turnId' || key === 'decision') &&
      'requestId' in value && isIdentifier(value.requestId) &&
      'turnId' in value && isIdentifier(value.turnId) &&
      'decision' in value && (value.decision === 'allow_once' || value.decision === 'reject_once');
  },

  'diff/open': value => hasOnlyKeys(value, ['type', 'turnId', 'fileId', 'revision']) &&
    'turnId' in value && isCheckpointTurnId(value.turnId) &&
    'fileId' in value && isIdentifier(value.fileId) &&
    'revision' in value && isCounter(value.revision),
  'checkpoint/revertFile': isCheckpointFileAction,
  'checkpoint/reviewFile': isCheckpointFileAction,
  'checkpoint/keepFile': isCheckpointFileAction,
  'checkpoint/revertTurn': isCheckpointTurnAction,
  'checkpoint/acceptTurn': isCheckpointTurnAction,
  'checkpoint/recoverTurn': isCheckpointTurnAction,
  'checkpoint/clear': value => hasOnlyKeys(value, ['type', 'turnId', 'operationId', 'revision']) &&
    hasOperationId(value) && (!('turnId' in value) || value.turnId === undefined || isCheckpointTurnId(value.turnId)) &&
    'revision' in value && isCounter(value.revision),

  'session/list': value => hasOnlyKeys(value, ['type', 'operationId', 'cursor']) &&
    hasOperationId(value) && (!('cursor' in value) || isOpaqueCursor(value.cursor)),
  'session/switch': value => hasOnlyKeys(value, ['type', 'operationId', 'sessionId']) &&
    hasOperationId(value) && 'sessionId' in value && isSessionId(value.sessionId),
  'session/rename': value => hasOnlyKeys(value, ['type', 'operationId', 'sessionId', 'title']) &&
    hasOperationId(value) && 'sessionId' in value && isSessionId(value.sessionId) &&
    'title' in value && typeof value.title === 'string' && value.title.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value.title),
  'session/pin': value => hasOnlyKeys(value, ['type', 'operationId', 'sessionId', 'pinned']) &&
    hasOperationId(value) && 'sessionId' in value && isSessionId(value.sessionId) &&
    'pinned' in value && typeof value.pinned === 'boolean',
  'history/clear': isClearAction,
  'checkpoint/clearAccepted': isClearAction,
};

function isWebviewMessageType(type: unknown): type is WebviewToExtMessage['type'] {
  return typeof type === 'string' && Object.hasOwn(webviewValidators, type);
}

export function isWebviewMessage(value: unknown): value is WebviewToExtMessage {
  if (!value || typeof value !== 'object' || !('type' in value)) return false;
  const type = value.type;
  return isWebviewMessageType(type) && webviewValidators[type](value);
}
