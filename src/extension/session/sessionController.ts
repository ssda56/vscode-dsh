import { randomUUID } from 'node:crypto';
import type {
  AgentCapabilities, AgentClient, AgentEvent, AgentSession, AgentSessionInfo, ConfigOption, PermissionDecision, PermissionDecider,
  PermissionDeciderOutcome, PermissionRequest, UsageCost,
} from '../../protocol/agentClient.js';
import type {
  ActiveEditorContext, ApprovalCancelReason, ApprovalRequestState, ContextChip, EnvStatus, ExtToWebviewMessage, Locale,
  CheckpointReviewView, CheckpointScopeView,
  SessionError, SessionHistoryCoverage, SessionItem, SessionListEntry, SessionState, TurnState, WebviewToExtMessage,
} from '../../shared/messages.js';
import { hasReliableApprovalSummary } from '../../shared/messages.js';
import type {
  CheckpointCoordinatorHostBase, CheckpointDiscoveryAttemptToken, CheckpointDiscoveryToken,
  CheckpointDiscoveryWaitToken, CheckpointFailureFlow, CheckpointOperationToken,
  RecoveryCoordinatorHost, ReviewCoordinatorHost,
} from '../checkpoint/coordinator/host.js';
import { RecoveryCoordinator } from '../checkpoint/coordinator/recoveryCoordinator.js';
import { ReviewCoordinator } from '../checkpoint/coordinator/reviewCoordinator.js';
import { projectHistoryTurnsToDisplay, projectLiveTurn } from '../history/historyProjection.js';
import type {
  HistoryClearResult, HistoryErrorCode, HistoryLoadResult, HistoryTurnOutcome,
} from '../history/historyTypes.js';
import type { HistorySummary, SessionHistoryPort } from '../history/ports.js';
import {
  buildReviewQueueFromCandidates, checkpointRootKey,
  isCheckpointDiscoveryCurrent as isCheckpointDiscoveryCurrentProjection,
  isCheckpointOpCurrent as isCheckpointOpCurrentProjection,
  projectDiscoveredReviewQueue,
  reviewQueueConsistentWithRoot as reviewQueueConsistentWithRootProjection,
  type QueuedReview,
} from '../checkpoint/coordinator/reviewQueueProjection.js';
import type { CheckpointTurnDriver } from '../checkpoint/service.js';
import type {
  DirtyDocumentAdapter, RestoreHostState, RestoreSourceAck,
} from '../checkpoint/restore.js';
import { reduceAgentEvent } from './agentEventReducer.js';
import { ApprovalManager, MAX_STATE_APPROVALS, type PendingApproval } from './approvalManager.js';
import { MAX_DRAFT_CHIPS, normalizeContextChip, normalizeRelativePath, sameContextChip } from './contextChips.js';
import { redactedErrorSummary } from './errors.js';
import { OperationGate } from './operationGate.js';
import type { TurnCheckpointDriver, TurnCoordinatorHost, TurnLogFlow } from './turnHost.js';
import { TurnCoordinator, type TurnAbandonment } from './turnCoordinator.js';

export interface RuntimeConnection {
  client: AgentClient;
  connectionId: string;
  root: string;
  capabilities: AgentCapabilities;
}

export interface SessionControllerOptions {
  createId?: () => string;
  shutdownTimeoutMs?: number;
  log?: (message: string) => void;
  /** Defaults to 1 so direct host callers/tests have a presenting view; DshViewHost reports real counts. */
  initialViewCount?: number;
  /** P3 checkpoint driver; production composition root injects CheckpointService. */
  checkpoint?: CheckpointTurnDriver;
  /** Alias accepted for composition-root wiring. */
  checkpoints?: CheckpointTurnDriver;
  /** Alias accepted for composition-root wiring. */
  checkpointDriver?: CheckpointTurnDriver;
  /** Optional host dirty-document adapter passed to engine restore checks. */
  dirtyDocumentAdapter?: DirtyDocumentAdapter;
  /** Host modal confirmation required before discarding an unaccepted pending review snapshot. */
  confirmCheckpointClear?: (turnId: string) => boolean | Promise<boolean>;
  /**
   * Host modal confirmation for restart-recovery operations. 'reconcile' explicitly materializes
   * an unknown turn after the user has seen its pending review. 'accept'/'clear' are retained in
   * the signature for compatibility only: a pending review rejects both before confirmation,
   * because it has no sealed manifest the user could have reviewed. Never auto-confirmed.
   */
  confirmCheckpointRecovery?: (
    action: 'reconcile' | 'accept' | 'clear', turnId: string,
  ) => boolean | Promise<boolean>;
  /** Host modal confirmation for deleting this workspace's local chat history. Missing fails closed. */
  confirmHistoryClear?: () => boolean | Promise<boolean>;
  /** Host modal confirmation for deleting accepted checkpoint snapshots for this workspace. Missing fails closed. */
  confirmClearAccepted?: () => boolean | Promise<boolean>;
  /** P4 local chat-history port; production composition injects HistoryStore. No-op by default. */
  history?: SessionHistoryPort;
  /** Alias accepted for composition-root wiring. */
  historyStore?: SessionHistoryPort;
  /** Injectable wall clock (ms since epoch) for host-stamped local-history item times. */
  now?: () => number;
  /** Debounce for streaming agent-update history writes, in ms. Defaults to 250. */
  historyDebounceMs?: number;
}

export interface CheckpointTurnIntent {
  turnId: string;
  operationId: string;
  revision: number;
}

export interface CheckpointFileIntent extends CheckpointTurnIntent {
  fileId: string;
}

/**
 * Explicit result of host-awaited checkpoint discovery. Only `applied` may let the host cache
 * the root or start the runtime; `superseded` means reset/dispose/root change/broadcast re-entry
 * invalidated this attempt, and a later serial boot must perform a fresh read-only discovery.
 */
export interface CheckpointDiscoveryResult {
  applied: boolean;
  superseded: boolean;
}

const DISCOVERY_APPLIED: CheckpointDiscoveryResult = Object.freeze({ applied: true, superseded: false });
const DISCOVERY_SUPERSEDED: CheckpointDiscoveryResult = Object.freeze({ applied: false, superseded: true });

interface BoundConnection extends RuntimeConnection {
  unsubscribe: () => void;
  closedHandled: boolean;
}

function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function sameChips(a: readonly ContextChip[], b: readonly ContextChip[]): boolean {
  return a.length === b.length && a.every((chip, i) => sameContextChip(chip, b[i]!));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function onlyAllowedKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.indexOf(key) !== -1);
}

function isNonNegativeCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Strict closed-key intent parser for the two single-operation cleanup entries. */
function decodeSingleOperationIntent(input: unknown, expectedType: string): string | undefined {
  if (!isPlainRecord(input) || !onlyAllowedKeys(input, ['type', 'operationId'])) return undefined;
  if (input['type'] !== expectedType) return undefined;
  const operationId = input['operationId'];
  return isOperationId(operationId) ? operationId : undefined;
}

function requestedOperationId(input: unknown): string | undefined {
  if (!isPlainRecord(input)) return undefined;
  const operationId = input['operationId'];
  return isOperationId(operationId) ? operationId : undefined;
}

function bindDriverView<T extends object, K extends keyof T>(
  driver: T,
  keys: readonly K[],
): Partial<Pick<T, K>> {
  const view: Partial<Record<keyof T, unknown>> = {};
  for (const key of keys) {
    const value: unknown = driver[key];
    if (value === undefined) continue;
    view[key] = typeof value === 'function' ? value.bind(driver) : value;
  }
  return view as Partial<Pick<T, K>>;
}

function rootKey(root: string): string {
  return checkpointRootKey(root, process.platform === 'win32');
}

async function bounded(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const HISTORY_ERROR_CODES: readonly string[] = [
  'HISTORY_DISABLED', 'HISTORY_IO', 'HISTORY_CORRUPT', 'HISTORY_SCHEMA', 'HISTORY_CLEAR_FAILED',
];
const SESSION_LIST_PAGE_LIMIT = 200;
const SESSION_LIST_ENRICH_LIMIT = 50;
const MAX_SESSION_ID_CHARS = 128;
const MAX_SESSION_CWD_CHARS = 4096;
const MAX_SESSION_TITLE_CHARS = 1000;
const MAX_OPAQUE_CURSOR_CHARS = 512;
const DEFAULT_HISTORY_DEBOUNCE_MS = 250;

/** Result of the independent local-history clear entry. */
export type HistoryClearOutcome =
  | { status: 'cleared'; displayCleared: boolean; deletedSessions: number; deletedTurns: number }
  | { status: 'blocked'; reason: 'disabled' | 'turn-active' | 'busy' | 'confirmation-unavailable' }
  | { status: 'cancelled' }
  | { status: 'failed'; code: HistoryErrorCode }
  | { status: 'rejected' }
  | { status: 'stale' };

/** Result of the independent accepted-snapshot clear entry. */
export type AcceptedSnapshotClearOutcome =
  | { status: 'cleared'; deletedTurns: number }
  | { status: 'blocked'; reason: 'pending-review' | 'busy' | 'unavailable' | 'confirmation-unavailable' }
  | { status: 'cancelled' }
  | { status: 'failed' }
  | { status: 'rejected' }
  | { status: 'stale' };

interface AcceptedClearObservation {
  readonly operationId: string;
  started: boolean;
  succeeded: boolean;
  failed: boolean;
  deletedTurns: number;
}

/** Narrow no-op port: local history is optional and must never block a DSH session. */
const NOOP_SESSION_HISTORY: SessionHistoryPort = {
  enabled: false,
  openSession: async () => {},
  recordTurn: async () => {},
  load: async () => ({ status: 'none' }),
  describe: async () => [],
  clearWorkspace: async () => ({ status: 'failed', code: 'HISTORY_DISABLED' }),
  prune: async () => {},
};

interface DecodedSessionPage {
  sessions: AgentSessionInfo[];
  nextCursor?: string;
}

/** The one live prompt turn whose authenticated projection may be written locally. */
interface LiveHistoryTurn {
  readonly turnId: string;
  readonly sessionId: string;
  readonly userItemId: string;
  readonly startedAt: string;
  /** Adoption time (ISO-8601) stamped by the host for each display item id. */
  readonly itemTimes: Record<string, string>;
}

function isOpaqueHistoryCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_OPAQUE_CURSOR_CHARS;
}

/** Strict session/list page validation; any malformed field fails the whole page. */
function decodeSessionPage(value: unknown): DecodedSessionPage | undefined {
  if (!isPlainRecord(value)) return undefined;
  const rawSessions = value['sessions'];
  if (!Array.isArray(rawSessions) || rawSessions.length > SESSION_LIST_PAGE_LIMIT) return undefined;
  const sessions: AgentSessionInfo[] = [];
  for (const raw of rawSessions) {
    if (!isPlainRecord(raw)) return undefined;
    const sessionId = raw['sessionId'];
    if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > MAX_SESSION_ID_CHARS) {
      return undefined;
    }
    const cwd = raw['cwd'];
    if (typeof cwd !== 'string' || cwd.length < 1 || cwd.length > MAX_SESSION_CWD_CHARS) return undefined;
    const info: AgentSessionInfo = { sessionId, cwd };
    const title = raw['title'];
    if (title !== undefined) {
      if (typeof title !== 'string' || title.length > MAX_SESSION_TITLE_CHARS) return undefined;
      info.title = title;
    }
    const updatedAt = raw['updatedAt'];
    if (updatedAt !== undefined) {
      if (typeof updatedAt !== 'string' || updatedAt.length > 64 || !Number.isFinite(Date.parse(updatedAt))) {
        return undefined;
      }
      info.updatedAt = updatedAt;
    }
    sessions.push(info);
  }
  let nextCursor: string | undefined;
  const rawCursor = value['nextCursor'];
  if (rawCursor !== undefined) {
    if (typeof rawCursor !== 'string' || rawCursor.length < 1 || rawCursor.length > MAX_OPAQUE_CURSOR_CHARS) {
      return undefined;
    }
    nextCursor = rawCursor;
  }
  return nextCursor !== undefined ? { sessions, nextCursor } : { sessions };
}

/** Bounded local metadata validation; a malformed summary is ignored, never fatal to the list. */
function decodeHistorySummary(value: unknown, requested: ReadonlySet<string>): HistorySummary | undefined {
  if (!isPlainRecord(value)) return undefined;
  const sessionId = value['sessionId'];
  if (typeof sessionId !== 'string' || !requested.has(sessionId)) return undefined;
  const coverage = value['coverage'];
  if (coverage !== 'locally-contiguous' && coverage !== 'prefix-unavailable') return undefined;
  const summary: HistorySummary = { sessionId, coverage };
  const title = value['title'];
  if (title !== undefined) {
    if (typeof title !== 'string' || title.length > MAX_SESSION_TITLE_CHARS) return undefined;
    summary.title = title;
  }
  if (value['pinned'] !== undefined) {
    if (typeof value['pinned'] !== 'boolean') return undefined;
    if (value['pinned']) summary.pinned = true;
  }
  const updatedAt = value['updatedAt'];
  if (updatedAt !== undefined) {
    if (typeof updatedAt !== 'string' || updatedAt.length > 64 || !Number.isFinite(Date.parse(updatedAt))) {
      return undefined;
    }
    summary.updatedAt = updatedAt;
  }
  return summary;
}

function sessionListEntry(info: AgentSessionInfo): SessionListEntry {
  const entry: SessionListEntry = { sessionId: info.sessionId, cwd: info.cwd };
  if (info.title !== undefined) entry.title = info.title;
  if (info.updatedAt !== undefined) entry.updatedAt = info.updatedAt;
  return entry;
}

function withHistorySummary(entry: SessionListEntry, summary: HistorySummary | undefined): SessionListEntry {
  if (!summary) return entry;
  const next: SessionListEntry = { ...entry };
  if (summary.title !== undefined) next.title = summary.title;
  if (summary.updatedAt !== undefined) next.updatedAt = summary.updatedAt;
  if (summary.pinned === true) next.pinned = true;
  next.coverage = summary.coverage === 'prefix-unavailable' ? 'prefix-unavailable' : 'local';
  return next;
}

/** Append unseen entries, keeping the first entry for a session id (stable list order). */
function mergeSessionList(
  base: readonly SessionListEntry[], incoming: readonly SessionListEntry[],
): SessionListEntry[] {
  const merged = [...base];
  const seen = new Set(merged.map(entry => entry.sessionId));
  for (const entry of incoming) {
    if (seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    merged.push(entry);
  }
  return merged;
}

/** Single authoritative state owner for one workspace in one Extension Host. */
export class SessionController {
  private state: SessionState;
  private readonly lastSequences = new Map<string, number>();
  /** The single owner of operation replay memory, checkpoint generation and the operation token. */
  private readonly operationGate = new OperationGate({
    isExternallyActive: operationId => this.isActiveOperation(operationId),
  });
  private readonly autoNewConnections = new Set<string>();
  private readonly createId: () => string;
  private readonly shutdownTimeoutMs: number;
  private readonly log: (message: string) => void;
  private readonly checkpointDriver?: CheckpointTurnDriver;
  private readonly dirtyDocumentAdapter?: DirtyDocumentAdapter;
  private readonly confirmCheckpointClear?: (turnId: string) => boolean | Promise<boolean>;
  private readonly confirmCheckpointRecovery?: (
    action: 'reconcile' | 'accept' | 'clear', turnId: string,
  ) => boolean | Promise<boolean>;
  private readonly confirmHistoryClear?: () => boolean | Promise<boolean>;
  private readonly confirmClearAccepted?: () => boolean | Promise<boolean>;
  /**
   * Single barrier for local checkpoint I/O that was already dispatched and may still mutate
   * the workspace or durable checkpoint state (baseline, reconcile, accept marker, restore,
   * delete/prune/clear). Invalidation clears busy immediately but must never let a competing
   * entry write alongside surviving I/O: every such entry consults this one counter.
   */
  private localCheckpointIo = 0;
  /** Resolvers awaiting the barrier to drain (boot discovery); reset/dispose wake them early. */
  private readonly checkpointIoWaiters: Array<() => void> = [];
  /** Callbacks that require a real drain (for example a cancelled baseline's prompt settlement). */
  private readonly checkpointIoDrainWaiters: Array<() => void> = [];
  /** Boot discoveries currently waiting on the barrier; used to defer auto-new until they apply. */
  private discoveryWaiters = 0;
  private reviewScope?: CheckpointScopeView;
  /** Reviews still awaiting explicit accept/clear. The head equals state.checkpoint when visible. */
  private readonly reviewQueue: QueuedReview[] = [];
  private discoveryOpInFlight = false;
  private discoveryToken = 0;
  /** Root of the discovery attempt currently awaiting I/O (guards same-root cache hits). */
  private discoveryOpRootKey?: string;
  /** Root whose persisted reviews currently own the queue (undefined before first discovery). */
  private discoveredRootKey?: string;

  private connection?: BoundConnection;
  /** Owns the active turn record and its prepare/send/cancel/settle lifecycle. */
  private readonly turnCoordinator: TurnCoordinator;
  private sessionToken = 0;
  private sessionOpToken = 0;
  private sessionOpBusy: 'create' | 'resume' | 'switch' | null = null;
  private configOpToken = 0;
  private configOpId?: string;
  private modelChangedDuringTurn = false;
  private hadReadySession = false;
  /** Monotonic token rejecting late session/list pages and enrichment. */
  private listOpToken = 0;
  private readonly history: SessionHistoryPort;
  private readonly now: () => number;
  private readonly historyDebounceMs: number;
  /** Serializes local-history open/record/prune so a late write never overwrites a newer one. */
  private historyTail: Promise<void> = Promise.resolve();
  /** Session whose local record is currently bound by openSession; stable across disconnects. */
  private historyTargetSessionId?: string;
  private historyTurn?: LiveHistoryTurn;
  private historyTimer?: ReturnType<typeof setTimeout>;
  /** Invalidates an in-flight local-history load when a clear succeeds or a newer load starts. */
  private historyLoadToken = 0;
  /** Independent clear-entry ownership; never uses the checkpoint operation gate. */
  private historyClearOpToken = 0;
  private historyClearPending?: string;
  /** Accepted-snapshot clear owner while its host modal is open (before the coordinator registers it). */
  private acceptedClearOpToken = 0;
  private acceptedClearPending?: string;
  private acceptedClearObservation?: AcceptedClearObservation;
  private shuttingDown?: Promise<void>;
  private disposed = false;
  private viewCount: number;
  private readonly approvalManager: ApprovalManager;
  private readonly reviewCoordinator: ReviewCoordinator;
  private readonly recoveryCoordinator: RecoveryCoordinator;

  /** Ready-to-inject PermissionDecider bound to this controller (safe to pass unbound). */
  readonly permissionDecider: PermissionDecider = (request, signal) =>
    this.handlePermissionRequest(request, signal);

  constructor(locale: Locale, private readonly broadcast: (message: ExtToWebviewMessage) => void,
    options: SessionControllerOptions = {}) {
    this.createId = options.createId ?? randomUUID;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 2000;
    this.log = options.log ?? (() => {});
    this.checkpointDriver = options.checkpoint ?? options.checkpoints ?? options.checkpointDriver;
    if (options.dirtyDocumentAdapter) this.dirtyDocumentAdapter = options.dirtyDocumentAdapter;
    if (options.confirmCheckpointClear) this.confirmCheckpointClear = options.confirmCheckpointClear;
    if (options.confirmCheckpointRecovery) this.confirmCheckpointRecovery = options.confirmCheckpointRecovery;
    if (options.confirmHistoryClear) this.confirmHistoryClear = options.confirmHistoryClear;
    if (options.confirmClearAccepted) this.confirmClearAccepted = options.confirmClearAccepted;
    this.history = options.history ?? options.historyStore ?? NOOP_SESSION_HISTORY;
    this.now = options.now ?? Date.now;
    const debounce = options.historyDebounceMs;
    this.historyDebounceMs = typeof debounce === 'number' && Number.isFinite(debounce)
      ? Math.max(0, Math.floor(debounce)) : DEFAULT_HISTORY_DEBOUNCE_MS;
    this.viewCount = Number.isSafeInteger(options.initialViewCount) && (options.initialViewCount ?? 1) >= 0
      ? Math.floor(options.initialViewCount!) : 1;
    this.state = {
      version: 0, envRevision: 0, draftEpoch: 0, locale, env: { state: 'checking' }, auth: 'unknown',
      draft: { text: '', chips: [], draftRevision: 0 }, connectionId: null, sessionState: 'none',
      canResume: false, historyUnavailable: false, sessionList: { status: 'idle', items: [] },
      history: { coverage: 'none' }, canSwitch: false, canClearHistory: false,
      canClearAcceptedSnapshots: this.canClearAcceptedSnapshotsNow(),
      turnState: 'idle', config: [], configRevision: 0, configPending: false, items: [], approvals: [], error: null,
    };
    this.approvalManager = new ApprovalManager({
      currentApprovals: () => this.state.approvals,
      onAbortSettled: change => { this.commit({ approvals: change.approvals }); },
    });
    this.reviewCoordinator = new ReviewCoordinator(this.createReviewCoordinatorHost());
    this.recoveryCoordinator = new RecoveryCoordinator(this.createRecoveryCoordinatorHost());
    this.turnCoordinator = new TurnCoordinator(this.createTurnCoordinatorHost());
    // Activation-time bounded pruning; queued behind nothing and allowed to fail quietly.
    this.enqueueHistory(() => this.history.prune());
  }

  /** Narrow common host view; the controller remains the sole writer and broadcaster. */
  private createCheckpointCoordinatorBaseHost(): CheckpointCoordinatorHostBase {
    return {
      readCoordinatorState: () => ({
        disposed: this.disposed,
        shuttingDown: this.shuttingDown !== undefined,
        locale: this.state.locale,
        turnState: this.state.turnState,
        checkpoint: this.state.checkpoint,
        environmentRestricted: this.state.env.state === 'restricted',
        connectionRoot: this.connection?.root,
        checkpointOpInFlight: this.operationGate.inFlight,
        discoveryOpInFlight: this.discoveryOpInFlight,
      }),
      hasSettlingCheckpointIo: () => this.hasSettlingCheckpointIo(),
      commit: (patch, meta) => this.commit({ ...patch }, meta),
      receipt: meta => this.receipt(undefined, meta?.operationId),
      hasSeenOperation: operationId => this.operationGate.hasSeen(operationId),
      isOperationActive: operationId => this.isActiveOperation(operationId),
      registerOperation: operationId => this.registerOperation(operationId),
      beginCheckpointOperation: operationId => this.beginCheckpointOperation(operationId),
      isCheckpointOperationCurrent: (token, turnId, revision) =>
        isCheckpointOpCurrentProjection({
          disposed: this.disposed, shuttingDown: this.shuttingDown !== undefined,
          generation: token.generation, opToken: token.opToken,
          currentGeneration: this.operationGate.generation, currentOpToken: this.operationGate.opToken,
          checkpointOpInFlight: this.operationGate.inFlight, turnState: this.state.turnState,
          checkpoint: this.state.checkpoint, turnId, revision,
        }),
      isCheckpointOperationTokenCurrent: token =>
        !this.disposed && this.operationGate.generation === token.generation &&
        this.operationGate.opToken === token.opToken,
      canCommitCheckpointFailure: (token, turnId, requireReviewTurnState) =>
        this.canCommitCheckpointFailure(token, turnId, requireReviewTurnState),
      releaseCheckpointOperation: token => this.releaseCheckpointOperation(token),
      beginCheckpointLocalIo: () => this.beginCheckpointLocalIo(),
      trackCheckpointLocalIo: run => this.trackCheckpointLocalIo(run),
      waitForCheckpointIoDrain: () => this.waitForCheckpointIoDrain(),
      clearCheckpointBusyState: (turnId, revision, operationId) =>
        this.clearCheckpointBusyState(turnId, revision, operationId),
      readReviewQueue: () => this.reviewQueue.slice(),
      replaceReviewQueue: queue => this.replaceReviewQueue(queue),
      setReviewScope: scope => { this.reviewScope = scope; },
      maybeAutoCreate: () => this.maybeAutoCreate(),
      logCheckpointFailure: (flow, error) => this.logCheckpointFailure(flow, error),
    };
  }

  /** Review coordinator sees only the narrow review host, never the full controller host. */
  private createReviewCoordinatorHost(): ReviewCoordinatorHost {
    return {
      ...this.createCheckpointCoordinatorBaseHost(),
      getReviewDriver: () => {
        const driver = this.checkpointDriver;
        return driver ? bindDriverView(driver, ['markAccepted']) : undefined;
      },
      getClearDriver: () => {
        const driver = this.checkpointDriver;
        if (!driver) return undefined;
        const view = bindDriverView(driver, [
          'deleteTurn', 'clearAcceptedTurns', 'pruneUnreferencedBlobs',
        ]);
        const clearAccepted = view.clearAcceptedTurns;
        if (clearAccepted) {
          view.clearAcceptedTurns = async () => {
            const observation = this.acceptedClearObservation;
            if (observation) observation.started = true;
            try {
              const result = await clearAccepted();
              if (observation) {
                observation.succeeded = true;
                observation.deletedTurns = Array.isArray(result?.deletedTurnIds) ? result.deletedTurnIds.length : 0;
              }
              return result;
            } catch (error) {
              if (observation) observation.failed = true;
              throw error;
            }
          };
        }
        return view;
      },
      createOperationId: () => this.createId(),
      confirmClear: async turnId => {
        const confirmer = this.confirmCheckpointClear;
        return confirmer ? await confirmer(turnId) : false;
      },
    };
  }

  /** Recovery coordinator sees only the narrow recovery host, never the full controller host. */
  private createRecoveryCoordinatorHost(): RecoveryCoordinatorHost {
    return {
      ...this.createCheckpointCoordinatorBaseHost(),
      getRecoveryDriver: () => {
        const driver = this.checkpointDriver;
        return driver ? bindDriverView(driver, [
          'getRecoveryCandidate', 'loadTurn', 'isAccepted', 'reconcile', 'markAccepted',
        ]) : undefined;
      },
      getRestoreDriver: () => {
        const driver = this.checkpointDriver;
        return driver ? bindDriverView(driver, [
          'getRecoveryCandidate', 'loadTurn', 'isAccepted', 'restoreFile', 'restoreTurn', 'restore',
        ]) : undefined;
      },
      getDiscoveryDriver: () => {
        const driver = this.checkpointDriver;
        return driver ? bindDriverView(driver, ['listRecoveryCandidates']) : undefined;
      },
      confirmRecovery: turnId => this.confirmRecoveryAction('reconcile', turnId),
      buildRestoreContext: (turnId, sourceAck) => ({
        turnId,
        hostState: { getState: () => this.getCheckpointRestoreState() },
        sourceAck,
        ...(this.dirtyDocumentAdapter ? { dirtyDocumentAdapter: this.dirtyDocumentAdapter } : {}),
      }),
      consumeCheckpointDiscoveryCache: workspaceRoot => this.consumeCheckpointDiscoveryCache(workspaceRoot),
      cacheCheckpointDiscoveryRoot: workspaceRoot => this.cacheCheckpointDiscoveryRoot(workspaceRoot),
      clearCheckpointDiscoveryRoot: workspaceRoot => this.clearCheckpointDiscoveryRoot(workspaceRoot),
      isCheckpointDiscoveryBlocked: () => this.isCheckpointDiscoveryBlocked(),
      beginCheckpointDiscoveryWait: () => this.beginCheckpointDiscoveryWait(),
      endCheckpointDiscoveryWait: token => this.endCheckpointDiscoveryWait(token),
      beginCheckpointDiscovery: workspaceRoot => this.beginCheckpointDiscovery(workspaceRoot),
      isCheckpointDiscoveryCurrent: token => this.isCheckpointDiscoveryCurrent(token),
      finishCheckpointDiscovery: token => this.finishCheckpointDiscovery(token),
      restoreReviewProjection: workspaceRoot => this.restoreReviewProjection(workspaceRoot),
    };
  }

  /**
   * Narrow turn-coordinator host. Every live validity read observes current controller state;
   * every write, receipt, operation registration, generation advance, barrier ticket and review
   * projection remains controller-owned. The coordinator never receives SessionState or a counter.
   */
  private createTurnCoordinatorHost(): TurnCoordinatorHost {
    return {
      readTurnState: () => ({
        disposed: this.disposed,
        shuttingDown: this.shuttingDown !== undefined,
        locale: this.state.locale,
        environmentReady: this.state.env.state === 'ready',
        sessionState: this.state.sessionState,
        sessionId: this.state.sessionId,
        sessionToken: this.sessionToken,
        turnState: this.state.turnState,
        activeTurnId: this.state.activeTurnId,
        checkpointGeneration: this.operationGate.generation,
        configPending: this.state.configPending,
        checkpointOpInFlight: this.operationGate.inFlight,
        checkpointPresent: this.state.checkpoint !== undefined,
        reviewQueueLength: this.reviewQueue.length,
        discoveryOpInFlight: this.discoveryOpInFlight,
        draftEpoch: this.state.draftEpoch,
        draft: {
          text: this.state.draft.text,
          chips: this.state.draft.chips,
          draftRevision: this.state.draft.draftRevision,
        },
        activeEditor: this.state.activeEditor,
        items: this.state.items,
      }),
      getConnection: () => this.connection,
      hasSettlingCheckpointIo: () => this.hasSettlingCheckpointIo(),
      commit: (patch, meta) => this.commit({ ...patch }, meta),
      receipt: meta => this.receipt(undefined, meta?.operationId),
      hasSeenOperation: operationId => this.operationGate.hasSeen(operationId),
      registerOperation: operationId => this.registerOperation(operationId),
      advanceCheckpointGeneration: () => this.advanceCheckpointGeneration(),
      trackLocalIo: run => this.trackCheckpointLocalIo(run),
      onLocalIoDrained: callback => {
        // Real barrier drain only: reset/dispose may flush this waiter without releasing I/O.
        if (this.localCheckpointIo > 0) this.checkpointIoDrainWaiters.push(callback);
        else callback();
      },
      getCheckpointDriver: () => {
        const driver = this.checkpointDriver;
        return driver ? bindDriverView(driver, [
          'createBaseline', 'reconcile', 'markPromptSent', 'markAccepted',
        ]) as TurnCheckpointDriver : undefined;
      },
      cancelApprovalsForTurn: (turnId, reason) =>
        this.cancelPendingWhere(entry => entry.turnId === turnId, reason),
      onPromptDispatched: (turnId, sessionId, userItemId) =>
        this.onPromptDispatched(turnId, sessionId, userItemId),
      onTurnSettled: (turnId, sessionId, outcome, delivery) =>
        this.onTurnSettled(turnId, sessionId, outcome, delivery),
      setReviewScope: scope => { this.reviewScope = scope; },
      readReviewScope: () => this.reviewScope,
      enqueueReview: item => this.enqueueReview(item),
      projectReview: (view, meta) => this.projectReview(view, meta),
      maybeAutoCreate: () => this.maybeAutoCreate(),
      createTurnId: () => this.createId(),
      logTurnFailure: (flow, error) => this.logTurnFailure(flow, error),
    };
  }

  /** Mints the single checkpoint operation token and registers its owner. */
  private beginCheckpointOperation(operationId: string): CheckpointOperationToken {
    return this.operationGate.begin(operationId);
  }

  /** Releases only the operation that still owns the single checkpoint token. */
  private releaseCheckpointOperation(token: CheckpointOperationToken): void {
    this.operationGate.release(token);
  }

  /** Failure-commit guard preserving the old per-flow disposed/generation/turn checks. */
  private canCommitCheckpointFailure(
    token: CheckpointOperationToken,
    turnId: string,
    requireReviewTurnState: boolean,
  ): boolean {
    return !this.disposed && this.operationGate.generation === token.generation &&
      this.operationGate.opToken === token.opToken && this.state.checkpoint?.turnId === turnId &&
      (!requireReviewTurnState || this.state.turnState === 'review');
  }

  /** Live currency gate for controller-retained operations (same logic as the shared projection). */
  private isCheckpointOpCurrent(generation: number, opToken: number, turnId: string, revision: number): boolean {
    return isCheckpointOpCurrentProjection({
      disposed: this.disposed, shuttingDown: this.shuttingDown !== undefined,
      generation, opToken, currentGeneration: this.operationGate.generation, currentOpToken: this.operationGate.opToken,
      checkpointOpInFlight: this.operationGate.inFlight, turnState: this.state.turnState,
      checkpoint: this.state.checkpoint, turnId, revision,
    });
  }

  /** Clears an explicitly declined/cancelled review busy flag without bumping its revision. */
  private clearCheckpointBusyState(turnId: string, revision: number, operationId: string): void {
    const current = this.state.checkpoint;
    if (!this.disposed && current?.turnId === turnId && current.revision === revision && current.busy) {
      const next = { ...current, busy: false };
      this.syncReviewView(next);
      this.commit({ checkpoint: next }, { operationId });
    } else {
      this.receipt(undefined, operationId);
    }
  }

  /** Replaces only the contents of the single queue while preserving view/candidate references. */
  private replaceReviewQueue(queue: readonly QueuedReview[]): void {
    const next = queue.map(item => ({ ...item }));
    this.reviewQueue.splice(0, this.reviewQueue.length, ...next);
  }

  private consumeCheckpointDiscoveryCache(workspaceRoot: string): boolean {
    const key = checkpointRootKey(workspaceRoot, process.platform === 'win32');
    if (this.discoveredRootKey === key && this.reviewQueueConsistentWithRoot(key)) return true;
    if (this.discoveredRootKey === key) this.discoveredRootKey = undefined;
    return false;
  }

  private cacheCheckpointDiscoveryRoot(workspaceRoot: string): void {
    this.discoveredRootKey = checkpointRootKey(workspaceRoot, process.platform === 'win32');
  }

  private clearCheckpointDiscoveryRoot(workspaceRoot: string): void {
    if (this.discoveredRootKey === checkpointRootKey(workspaceRoot, process.platform === 'win32')) {
      this.discoveredRootKey = undefined;
    }
  }

  private isCheckpointDiscoveryBlocked(): boolean {
    return this.discoveryOpInFlight || this.operationGate.inFlight || !!this.turnCoordinator.currentTurn() ||
      this.sessionOpBusy !== null ||
      (this.state.turnState !== 'idle' && this.state.turnState !== 'review' && this.state.turnState !== 'interrupted');
  }

  private beginCheckpointDiscoveryWait(): CheckpointDiscoveryWaitToken {
    const token = ++this.discoveryToken;
    this.discoveryWaiters += 1;
    return { phase: 'wait', token };
  }

  private endCheckpointDiscoveryWait(_token: CheckpointDiscoveryWaitToken): void {
    this.discoveryWaiters -= 1;
  }

  private beginCheckpointDiscovery(workspaceRoot: string): CheckpointDiscoveryAttemptToken {
    const token = ++this.discoveryToken;
    this.discoveryOpInFlight = true;
    this.discoveryOpRootKey = checkpointRootKey(workspaceRoot, process.platform === 'win32');
    return { phase: 'attempt', token };
  }

  private isCheckpointDiscoveryCurrent(token: CheckpointDiscoveryToken): boolean {
    return isCheckpointDiscoveryCurrentProjection({
      token: token.token, discoveryToken: this.discoveryToken,
      disposed: this.disposed, shuttingDown: this.shuttingDown !== undefined,
    });
  }

  private finishCheckpointDiscovery(token: CheckpointDiscoveryAttemptToken): void {
    if (token.token === this.discoveryToken) {
      this.discoveryOpInFlight = false;
      this.discoveryOpRootKey = undefined;
    }
  }

  private logCheckpointFailure(flow: CheckpointFailureFlow, error: unknown): void {
    this.log(`[checkpoint] ${flow} failed: ${redactedErrorSummary(error)}`);
  }

  /** Redacts and logs one turn-coordinator failure with the pre-migration message format. */
  private logTurnFailure(flow: TurnLogFlow, error: unknown): void {
    const summary = redactedErrorSummary(error);
    switch (flow) {
      case 'baseline': this.log(`[checkpoint] baseline failed: ${summary}`); return;
      case 'prompt marker': this.log(`[checkpoint] prompt marker failed: ${summary}`); return;
      case 'prompt handler': this.log('[session] prompt handler error: ' + summary); return;
      case 'prompt failed (credential)': this.log('[session] prompt failed (credential): ' + summary); return;
      case 'prompt failed (generic)': this.log('[session] prompt failed (generic): ' + summary); return;
      case 'reconcile': this.log(`[checkpoint] reconcile failed: ${summary}`); return;
      case 'settlement handler': this.log('[checkpoint] settlement handler error: ' + summary); return;
      case 'terminal marker': this.log(`[checkpoint] terminal marker failed: ${summary}`); return;
    }
  }

  snapshot(): ExtToWebviewMessage { return { type: 'state/snapshot', state: this.state }; }

  private commit(patch: Partial<SessionState>, meta: { editId?: string; operationId?: string } = {}): void {
    const next: SessionState = { ...this.state, ...patch, version: this.state.version + 1 };
    const now = this.nowIso();
    // Host-stamped display timestamps are live-only and never fabricated for historical projection.
    if (patch.items && (next.activeTurnId !== undefined || this.state.activeTurnId !== undefined)) {
      const previousItems = new Map(this.state.items.map(item => [item.id, item]));
      let stamped = false;
      const items = patch.items.map(item => {
        const previous = previousItems.get(item.id);
        if (!previous) {
          stamped = true;
          return { ...item, at: item.at ?? now, ...(item.type === 'tool' ? { updatedAt: item.updatedAt ?? now } : {}) };
        }
        if (item.type === 'tool' && previous.type === 'tool' && item.tool !== previous.tool &&
            (item.tool.status !== previous.tool.status || item.tool.content !== previous.tool.content ||
             item.tool.locations !== previous.tool.locations || item.tool.rawOutput !== previous.tool.rawOutput)) {
          stamped = true;
          return { ...item, updatedAt: now };
        }
        return item;
      });
      if (stamped) next.items = items;
    }
    if (patch.approvals) {
      const previousApprovals = new Map(this.state.approvals.map(item => [item.requestId, item]));
      next.approvals = patch.approvals.map(item => {
        const previous = previousApprovals.get(item.requestId);
        if (!previous) return { ...item, requestedAt: item.requestedAt ?? now };
        if (previous.status === 'pending' && item.status !== 'pending') return { ...item, settledAt: item.settledAt ?? now };
        return item;
      });
    }
    if ('activeTurnId' in patch) {
      if (patch.activeTurnId && !this.state.activeTurnId) {
        next.turnStartedAt = patch.turnStartedAt ?? now;
        next.turnFinishedAt = undefined;
      } else if (!patch.activeTurnId && this.state.activeTurnId) {
        next.turnFinishedAt = patch.turnFinishedAt ?? now;
      }
    }
    if (next.sessionId !== this.state.sessionId) {
      next.sessionTitle = patch.sessionTitle;
      next.sessionPinned = patch.sessionPinned;
      next.turnStartedAt = patch.turnStartedAt;
      next.turnFinishedAt = patch.turnFinishedAt;
    }
    if (patch.config || next.connectionId !== this.state.connectionId || next.sessionId !== this.state.sessionId) {
      next.configRevision = (this.state.configRevision ?? 0) + 1;
      if (this.modelValue(next.config) !== this.modelValue(this.state.config)) {
        next.auth = 'unknown';
        if (this.state.activeTurnId) this.modelChangedDuringTurn = true;
      }
    }
    // An ACP update may change the route while the previous model is still answering.
    if (this.modelChangedDuringTurn && patch.auth) next.auth = 'unknown';
    if (!next.activeTurnId) this.modelChangedDuringTurn = false;
    next.canResume = !!this.connection && next.env.state === 'ready' && next.env.capabilities.resume &&
      next.sessionState === 'resume_available' && typeof next.sessionId === 'string' && next.sessionId.length > 0;
    this.state = next;
    next.canSwitch = this.canSwitchToAnotherSession();
    next.canClearHistory = this.canClearHistoryNow();
    next.canClearAcceptedSnapshots = this.canClearAcceptedSnapshotsNow();
    this.broadcast({
      type: 'state/snapshot',
      state: this.state,
      ...(meta.editId !== undefined ? { editId: meta.editId } : {}),
      ...(meta.operationId !== undefined ? { operationId: meta.operationId } : {}),
    });
  }

  private receipt(editId?: string, operationId?: string): void {
    this.broadcast({
      type: 'state/snapshot',
      state: this.state,
      ...(editId !== undefined ? { editId } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
    });
  }

  /** Keeps the internal queue's copy of the projected review identical to SessionState.checkpoint. */
  private syncReviewView(view: CheckpointReviewView): void {
    this.reviewCoordinator.syncReviewView(view);
  }

  private enqueueReview(item: QueuedReview): void {
    this.reviewCoordinator.enqueueReview(item);
  }

  /** Shows a review of the queue head (or an explicit new head) and records its scope. */
  private projectReview(view: CheckpointReviewView, meta: { operationId?: string } = {}): void {
    this.reviewCoordinator.projectReview(view, meta);
  }

  /** Advances the single queue through the review coordinator after an authoritative write. */
  private advanceReviewQueue(meta: { operationId?: string } = {}): void {
    this.reviewCoordinator.advanceReviewQueue(meta);
  }

  /** Shows the saved head after restricted/disconnect only when it belongs to the current root. */
  private restoreReviewProjection(root: string): void {
    this.reviewCoordinator.restoreReviewProjection(root);
  }

  /** True while already-dispatched local checkpoint I/O has not actually settled. */
  private hasSettlingCheckpointIo(): boolean {
    return this.localCheckpointIo > 0;
  }

  /**
   * Registers one dispatched local checkpoint I/O that may mutate the workspace or durable
   * state. Increment happens synchronously before the driver call, and the returned release
   * must run only after the underlying promise settles (resolve OR reject). The release is
   * idempotent so a throwing thenable can never decrement twice.
   */
  private beginCheckpointLocalIo(): () => void {
    this.localCheckpointIo += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.localCheckpointIo = Math.max(0, this.localCheckpointIo - 1);
      if (this.localCheckpointIo !== 0) return;
      this.wakeCheckpointIoWaiters();
      this.flushCheckpointIoDrainWaiters();
      if (this.disposed) return;
      this.clearReviewSettling();
      if (this.discoveryWaiters === 0) this.maybeAutoCreate();
    };
  }

  /** Awaits a local checkpoint I/O call without swallowing its result or error. */
  private trackCheckpointLocalIo<T>(run: () => T | Promise<T>): Promise<T> {
    const release = this.beginCheckpointLocalIo();
    try {
      return Promise.resolve(run()).finally(release);
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  private wakeCheckpointIoWaiters(): void {
    for (const wake of this.checkpointIoWaiters.splice(0)) wake();
  }

  private flushCheckpointIoDrainWaiters(): void {
    for (const drained of this.checkpointIoDrainWaiters.splice(0)) drained();
  }

  /** Resolves when the last dispatched local checkpoint I/O settles, or on reset/dispose. */
  private waitForCheckpointIoDrain(): Promise<void> {
    if (this.localCheckpointIo === 0 || this.disposed) return Promise.resolve();
    return new Promise<void>(resolve => { this.checkpointIoWaiters.push(resolve); });
  }

  /**
   * Removes the settling flag once every invalidated local checkpoint I/O has settled. The
   * review revision is untouched: the current review becomes usable again in place. Queue and
   * projection keep sharing one object, so callers can retry the current revision directly.
   */
  private clearReviewSettling(): void {
    this.reviewCoordinator.clearReviewSettling();
  }

  /**
   * Releases the ephemeral busy flag left behind by an invalidated review operation. The returned
   * object is synced into the queue head (or inserted) so SessionState.checkpoint and the queue
   * share the exact same updated object; callers include it in the state transition that
   * invalidated the operation. Every other queued review is cleared as well so no queued entry
   * can present a permanently busy review after reconnect. When an old local checkpoint I/O has
   * not actually settled, the same transition marks the review settling, not busy: mutating
   * entries stay closed through the shared barrier instead of pretending the disk is idle.
   */
  private releaseReviewBusy(checkpoint: CheckpointReviewView | undefined): CheckpointReviewView | undefined {
    return this.reviewCoordinator.releaseReviewBusy(checkpoint);
  }

  /**
   * Creates the first session for a fresh connection at most once. Reviews, the recovery
   * queue and any in-flight checkpoint/discovery operation suppress both the registration
   * and the create; a later successful accept/clear retries through this same method.
   */
  private maybeAutoCreate(): void {
    if (this.disposed || this.shuttingDown || !this.connection) return;
    if (this.state.env.state !== 'ready' || this.state.sessionState !== 'none' || this.state.sessionId) return;
    if (this.state.turnState !== 'idle' || this.state.checkpoint || this.turnCoordinator.currentTurn()) return;
    if (this.reviewQueue.length > 0 || this.discoveryOpInFlight || this.discoveryWaiters > 0 ||
        this.operationGate.inFlight || this.hasSettlingCheckpointIo() ||
        this.sessionOpBusy !== null || this.state.configPending) return;
    const connection = this.connection;
    if (this.autoNewConnections.has(connection.connectionId)) return;
    this.autoNewConnections.add(connection.connectionId);
    const id = ('auto-' + connection.connectionId.replace(/[^a-zA-Z0-9_-]/g, '')).slice(0, 64) || 'auto-session-new';
    void this.createSession(id);
  }

  private registerOperation(operationId: string): void {
    this.operationGate.register(operationId);
  }

  private isActiveOperation(id: string): boolean {
    return this.turnCoordinator.currentTurn()?.operationId === id ||
      this.operationGate.isActive(id) ||
      this.historyClearPending === id ||
      this.acceptedClearPending === id ||
      (this.state.configPending && this.configOpId === id);
  }

  /**
   * Advances the checkpoint generation at a turn boundary. The gate advances the generation and
   * operation token together, invalidating any stale checkpoint operation callback as well.
   */
  private advanceCheckpointGeneration(): number {
    this.operationGate.invalidate();
    return this.operationGate.generation;
  }

  setLocale(locale: Locale): void {
    const checkpoint = this.reviewCoordinator.prepareLocale(locale);
    if (!checkpoint) { this.commit({ locale }); return; }
    this.commit({ locale, checkpoint });
  }

  setEnvironment(env: EnvStatus, connection?: RuntimeConnection): void {
    if (this.disposed) return;
    if (env.state !== 'ready') {
      // Any non-ready environment (checking, restricted, dsh_missing, process_error, ...)
      // invalidates in-flight checkpoint callbacks and releases the ephemeral busy flag on both
      // the internal queue and its projection. Detach first so the patch below reflects any
      // active-turn interruption; the same updated object is then written to queue and state.
      const patch = this.connection ? this.detachConnection(true) : undefined;
      const approvals = patch?.approvals ?? this.cancelPendingWhere(() => true, 'disconnected');
      if (!patch) this.invalidateInFlightOps();
      let sessionState = patch?.sessionState ?? this.state.sessionState;
      if (sessionState === 'creating' || sessionState === 'resuming' || sessionState === 'ready') {
        sessionState = this.state.sessionId && this.hadReadySession ? 'resume_available' : 'none';
      }
      if (env.state === 'restricted') sessionState = 'none';
      const turnState: TurnState = env.state === 'restricted' ? 'idle' : (patch?.turnState ?? this.state.turnState);
      const checkpoint = this.releaseReviewBusy(
        env.state === 'restricted' ? undefined : (patch ? patch.checkpoint : this.state.checkpoint),
      );
      this.commit({
        env, auth: 'unknown', envRevision: this.state.envRevision + 1, connectionId: null, sessionState,
        turnState, canResume: false, config: [], configPending: false, activeTurnId: undefined,
        checkpoint,
        items: patch?.items ?? this.state.items,
        approvals: env.state === 'restricted' ? [] : approvals,
        sessionList: { status: 'idle', items: [] },
        ...(env.state === 'restricted' ? { sessionId: undefined, items: [] } : {}),
      });
      return;
    }

    if (this.connection && connection && this.connection.connectionId === connection.connectionId) {
      // Duplicate ready notification (for example from the second view): no new session RPC.
      this.commit({ env, envRevision: this.state.envRevision + 1 });
      this.restoreReviewProjection(connection.root);
      this.maybeAutoCreate();
      return;
    }

    // A new ready connection replaces the old one, or arrives with no connection bound at all
    // (for example after an offline process_error). Detach without broadcasting first so the
    // invalidation, cleared review busy flags and the new environment land in one transition.
    const detached = this.connection ? this.detachConnection(true) : undefined;
    this.invalidateInFlightOps();
    const retainedId = this.state.sessionId;
    const resumeAvailable = !!(retainedId && this.hadReadySession);
    // A stale busy flag must not survive the token invalidation above: an operation started
    // while offline can no longer complete, so the projection and every queued review are
    // released in the same commit as the new ready environment. The queue head and the
    // projected checkpoint receive the same updated object.
    const checkpoint = this.releaseReviewBusy(detached ? detached.checkpoint : this.state.checkpoint);
    const base: Partial<SessionState> = {
      ...detached,
      env, envRevision: this.state.envRevision + 1, auth: 'unknown',
      connectionId: connection?.connectionId ?? null,
      sessionState: resumeAvailable ? 'resume_available' : 'none',
      config: [], configPending: false,
      checkpoint,
      sessionList: { status: 'idle', items: [] },
    };
    if (connection) {
      const bound: BoundConnection = {
        ...connection, closedHandled: false,
        unsubscribe: connection.client.onUpdate(event => this.onAgentEvent(connection.connectionId, event)),
      };
      this.connection = bound;
      void connection.client.closed.then(
        () => this.onClientClosed(bound),
        () => this.onClientClosed(bound),
      );
    } else {
      this.connection = undefined;
      base.connectionId = null;
    }
    this.commit(base);
    if (connection) this.restoreReviewProjection(connection.root);
    // Auto-create exactly one initial session per fresh connection, but only once reviews,
    // the recovery queue and checkpoint/discovery operations no longer block it.
    this.maybeAutoCreate();
  }

  private onClientClosed(bound: BoundConnection): void {
    if (bound.closedHandled) return;
    bound.closedHandled = true;
    if (this.disposed || this.connection !== bound) return;
    const patch = this.detachConnection(false);
    this.commit({ ...patch, auth: 'unknown' });
  }

  private invalidateInFlightOps(): void {
    this.sessionOpToken += 1;
    this.configOpToken += 1;
    this.sessionToken += 1;
    // A leaving/replaced connection also makes any in-flight session list page stale.
    this.listOpToken += 1;
    // Workspace-scoped clear confirmations/results are stale after any session invalidation.
    this.historyClearOpToken += 1;
    this.historyClearPending = undefined;
    this.acceptedClearOpToken += 1;
    this.acceptedClearPending = undefined;
    this.acceptedClearObservation = undefined;
    // The gate advances the checkpoint generation and operation token together and clears the
    // in-flight owner; a leaving/replaced connection invalidates any in-flight review operation.
    this.operationGate.invalidate();
    // A leaving/replaced connection also invalidates any in-flight discovery scan. Its late
    // callbacks must be token-stale, never blocking a retry.
    this.discoveryToken += 1;
    this.discoveryOpInFlight = false;
    this.discoveryOpRootKey = undefined;
    this.sessionOpBusy = null;
    this.configOpId = undefined;
    // A boot discovery waiting behind the local-I/O barrier is superseded by this invalidation.
    this.wakeCheckpointIoWaiters();
  }

  /** Detaches local callbacks and marks an unfinished turn interrupted without clearing draft. */
  private detachConnection(cancelRemoteBestEffort: boolean): Partial<SessionState> {
    const bound = this.connection;
    this.connection = undefined;
    if (bound) {
      bound.unsubscribe();
      bound.closedHandled = true;
    }
    this.invalidateInFlightOps();
    const turn = this.turnCoordinator.abandonActiveTurn();
    let items = this.state.items;
    let turnState: TurnState = this.state.turnState;
    let checkpoint = this.state.checkpoint;
    if (turn) {
      if (!turn.promptSent) {
        // An unsent turn never dispatched a prompt: abort preparation, drop the bubble, zero session/cancel.
        items = items.filter(item => item.id !== turn.userItemId);
        turnState = 'idle';
        checkpoint = undefined;
      } else {
        items = items.map(item => item.id === turn.userItemId && item.type === 'user' && item.status === 'sending'
          ? { ...item, status: 'interrupted' as const } : item);
        turnState = 'interrupted';
        checkpoint = undefined;
        if (cancelRemoteBestEffort && bound) {
          try { void Promise.resolve(bound.client.cancel(turn.sessionId)).catch(() => {}); } catch { /* best effort */ }
        }
      }
    }
    // Detaching (disconnect, non-ready env or runtime replacement) aborts any in-flight review
    // operation above. Clear its ephemeral busy flag on the projection and every queued review
    // so a reconnect can retry from durable state instead of being stranded busy forever.
    checkpoint = this.releaseReviewBusy(checkpoint);
    const approvals = this.cancelPendingWhere(() => true, 'disconnected');
    const hasSession = typeof this.state.sessionId === 'string' && this.state.sessionId.length > 0;
    const sessionState = hasSession && this.hadReadySession ? 'resume_available' as const :
      this.state.sessionState === 'ready' ? 'none' as const : this.state.sessionState;
    // A prompt that was actually dispatched and is still in flight ends as interrupted.
    this.finalizeAbandonedHistory(turn, items);
    return {
      connectionId: null,
      sessionState,
      turnState,
      checkpoint,
      activeTurnId: undefined,
      config: [],
      configPending: false,
      items,
      approvals,
      sessionList: { status: 'idle', items: [] },
    };
  }

  reset(env: EnvStatus): void {
    if (this.connection) this.detachConnection(true);
    else {
      const abandoned = this.turnCoordinator.abandonActiveTurn();
      if (abandoned?.promptSent) {
        const items = this.state.items.map(item => item.id === abandoned.userItemId && item.type === 'user' &&
          item.status === 'sending' ? { ...item, status: 'interrupted' as const } : item);
        this.finalizeAbandonedHistory(abandoned, items);
      }
      this.invalidateInFlightOps();
    }
    // The old session projection ends here: never let a late debounce write or bind survive.
    this.clearHistoryTimer();
    this.historyTurn = undefined;
    this.historyTargetSessionId = undefined;
    this.operationGate.invalidate();
    this.discoveryToken += 1;
    this.wakeCheckpointIoWaiters();
    this.flushCheckpointIoDrainWaiters();
    this.discoveryOpInFlight = false;
    this.discoveryOpRootKey = undefined;
    this.reviewScope = undefined;
    // Reset is a boot boundary: even for the same root, the next discovery must re-read disk
    // instead of reusing an earlier cache entry while a review operation may have been aborted.
    this.discoveredRootKey = undefined;
    // Reviews remain owned by the queue until a persisted accept/clear; reset only hides the
    // projection. A different workspace root is replaced by the host's fresh discovery.
    if (this.state.checkpoint) this.syncReviewView(this.state.checkpoint);
    this.releaseReviewBusy(undefined);
    this.lastSequences.clear();
    this.hadReadySession = false;
    this.cancelPendingWhere(() => true, 'reset');
    const draftChanged = this.state.draft.text !== '' || this.state.draft.chips.length !== 0;
    this.commit({
      env, auth: 'unknown', envRevision: this.state.envRevision + 1,
      draftEpoch: this.state.draftEpoch + 1,
      draft: { text: '', chips: [], draftRevision: this.state.draft.draftRevision + (draftChanged ? 1 : 0) },
      connectionId: null, sessionState: 'none', sessionId: undefined, canResume: false,
      historyUnavailable: false, history: { coverage: 'none' }, sessionList: { status: 'idle', items: [] },
      turnState: 'idle', activeTurnId: undefined, checkpoint: undefined, config: [], configPending: false,
      items: [], approvals: [], plan: undefined, usage: undefined, error: null, activeEditor: undefined,
    });
  }

  setActiveEditorContext(context: ActiveEditorContext | undefined): void {
    // undefined is a valid clear: a closed, untitled or outside-workspace editor must not retain stale context.
    const next = context && normalizeRelativePath(context.relativePath) ? {
      relativePath: normalizeRelativePath(context.relativePath)!,
      ...(typeof context.languageId === 'string' ? { languageId: context.languageId.slice(0, 64) } : {}),
      ...(context.dirty === true ? { dirty: true } : {}),
    } : undefined;
    const current = this.state.activeEditor;
    if (current?.relativePath === next?.relativePath && current?.languageId === next?.languageId &&
        current?.dirty === next?.dirty) return;
    this.commit({ activeEditor: next });
  }

  appendFileReference(relativePath: string, draftEpoch: number, revision: number): boolean {
    const { draft } = this.state;
    if (this.disposed || this.shuttingDown || draftEpoch !== this.state.draftEpoch || revision !== draft.draftRevision ||
        normalizeRelativePath(relativePath) !== relativePath) return false;
    const prefix = draft.text.replace(/(^|\s)@$/, '$1');
    const text = `${prefix}${prefix && !/\s$/.test(prefix) ? ' ' : ''}@${JSON.stringify(relativePath)} `;
    if (text.length > 65536) return false;
    this.commit({ draft: { ...draft, text, draftRevision: revision + 1 } });
    return true;
  }

  addChip(chip: ContextChip): void {
    const normalized = normalizeContextChip(chip);
    if (!normalized) return;
    const { draft } = this.state;
    const index = draft.chips.findIndex(c => c.id === normalized.id);
    if (index < 0 && draft.chips.length >= MAX_DRAFT_CHIPS) return;
    const chips = index >= 0 ? draft.chips.map((c, i) => (i === index ? normalized : c)) : [...draft.chips, normalized];
    if (sameChips(draft.chips, chips)) return;
    this.commit({ draft: { text: draft.text, chips, draftRevision: draft.draftRevision + 1 } });
  }

  edit(message: Extract<WebviewToExtMessage, { type: 'draft/update' | 'draft/removeChip' }>): void {
    const { draft } = this.state;
    if (message.type === 'draft/update') {
      if (message.draftEpoch !== this.state.draftEpoch) { this.receipt(message.editId); return; }
      const lastSequence = this.lastSequences.get(message.clientId);
      if (lastSequence !== undefined && message.sequence <= lastSequence) { this.receipt(message.editId); return; }
      this.lastSequences.set(message.clientId, message.sequence);
      if (draft.text === message.text) { this.receipt(message.editId); return; }
      this.commit({
        draft: { text: message.text, chips: draft.chips, draftRevision: draft.draftRevision + 1 },
      }, { editId: message.editId });
      return;
    }
    if (message.draftEpoch !== this.state.draftEpoch) { this.receipt(); return; }
    const chips = draft.chips.filter(chip => chip.id !== message.id);
    if (chips.length === draft.chips.length) { this.receipt(); return; }
    this.commit({ draft: { text: draft.text, chips, draftRevision: draft.draftRevision + 1 } });
  }

  private readyConnection(): BoundConnection | undefined {
    if (this.disposed || this.shuttingDown || !this.connection || this.state.env.state !== 'ready') return undefined;
    return this.connection;
  }

  private canSwitchSession(): boolean {
    return !this.turnCoordinator.currentTurn() && this.state.turnState !== 'preparing' && this.state.turnState !== 'settling' &&
      this.state.turnState !== 'running' && this.state.turnState !== 'cancelling' && !this.operationGate.inFlight &&
      !this.hasSettlingCheckpointIo() &&
      this.sessionOpBusy === null && this.state.sessionState !== 'creating' && this.state.sessionState !== 'resuming' &&
      this.state.turnState !== 'review' && !this.state.checkpoint && this.reviewQueue.length === 0 &&
      !this.discoveryOpInFlight && !this.state.configPending;
  }

  /** Derived gate: the host currently allows switching to another listed session. */
  private canSwitchToAnotherSession(): boolean {
    const conn = this.connection;
    if (!conn || this.disposed || this.shuttingDown || this.state.env.state !== 'ready') return false;
    const envCaps = this.state.env.capabilities;
    if (!envCaps.list || !envCaps.resume || !envCaps.close) return false;
    if (!conn.capabilities.list || !conn.capabilities.resume || !conn.capabilities.close) return false;
    if (this.state.sessionState !== 'ready') return false;
    if (typeof this.state.sessionId !== 'string' || this.state.sessionId.length === 0) return false;
    if (this.state.configPending) return false;
    return this.canSwitchSession();
  }

  /** True while a live turn may still write/hold the displayed conversation. */
  private hasActiveTurnForHistoryClear(): boolean {
    return !!this.turnCoordinator.currentTurn() || this.state.activeTurnId !== undefined ||
      this.state.turnState === 'preparing' || this.state.turnState === 'running' ||
      this.state.turnState === 'cancelling' || this.state.turnState === 'settling';
  }

  /** Derived gate for the independent local-history clear entry (refused during a live turn). */
  private canClearHistoryNow(): boolean {
    return !this.disposed && !this.shuttingDown && this.history.enabled && !this.hasActiveTurnForHistoryClear();
  }

  /**
   * True when this host can ever clear accepted snapshots: a driver with both clear methods and
   * persistent checkpoint storage. Transient review/busy blockers deliberately stay host-gated.
   */
  private canClearAcceptedSnapshotsNow(): boolean {
    if (this.disposed || this.shuttingDown) return false;
    return this.acceptedSnapshotClearAvailable();
  }

  /** Only a missing driver, missing clear methods, or a driver without persistent storage is unavailable. */
  private acceptedSnapshotClearAvailable(): boolean {
    const driver = this.checkpointDriver;
    if (!driver || typeof driver.deleteTurn !== 'function' ||
        typeof driver.clearAcceptedTurns !== 'function') {
      return false;
    }
    // Production CheckpointService exposes isStorageAvailable; lightweight test drivers may omit it.
    return (driver as { isStorageAvailable?: unknown }).isStorageAvailable !== false;
  }

  // ---- P4 local chat-history recording and loading (narrow port, never blocks DSH) ----

  private nowIso(): string {
    try {
      const now = this.now();
      return new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  private historyErrorCode(code: unknown): HistoryErrorCode {
    return typeof code === 'string' && HISTORY_ERROR_CODES.indexOf(code) !== -1
      ? code as HistoryErrorCode : 'HISTORY_IO';
  }

  /** Serializes open/record/prune on one tail; a rejection is logged as a fixed code only. */
  private enqueueHistory(run: () => Promise<void>): void {
    const guarded = async (): Promise<void> => {
      try { await run(); } catch { this.log('[history] HISTORY_IO'); }
    };
    this.historyTail = this.historyTail.then(guarded, guarded);
  }

  /** Binds the local record for a newly created or successfully resumed DSH session. */
  private bindHistorySession(sessionId: string): void {
    this.clearHistoryTimer();
    this.historyTurn = undefined;
    this.historyTargetSessionId = sessionId;
    if (!this.history.enabled) return;
    this.enqueueHistory(() => this.history.openSession(sessionId));
    void this.refreshSessionMetadata(sessionId, this.sessionToken);
  }

  /** Refresh the authoritative current-session local title/pin after a session switch. */
  private async refreshSessionMetadata(sessionId: string, sessionToken: number): Promise<void> {
    if (!this.history.enabled) return;
    try {
      const summaries = await this.history.describe([sessionId]);
      if (this.disposed || this.shuttingDown || this.sessionToken !== sessionToken || this.state.sessionId !== sessionId) return;
      const summary = decodeHistorySummary(summaries[0], new Set([sessionId]));
      if (!summary) return;
      this.commit({ sessionTitle: summary.title, sessionPinned: summary.pinned === true });
    } catch { this.log('[history] HISTORY_IO'); }
  }

  /** Local-only rename/pin; accepted only for the current session or a listed session. */
  async updateSessionMetadata(msg: Extract<WebviewToExtMessage, { type: 'session/rename' | 'session/pin' }>): Promise<void> {
    const { operationId } = msg;
    if (!isOperationId(operationId) || this.operationGate.hasSeen(operationId) || !this.history.enabled ||
        typeof this.history.setMetadata !== 'function') {
      this.receipt(undefined, operationId); return;
    }
    const listed = this.state.sessionList.items.some(entry => entry.sessionId === msg.sessionId);
    if (msg.sessionId !== this.state.sessionId && !listed) { this.receipt(undefined, operationId); return; }
    const patch = msg.type === 'session/pin'
      ? { pinned: msg.pinned }
      : { title: msg.title.trim().length === 0 ? null : msg.title.trim() };
    this.registerOperation(operationId);
    try {
      const ok = await this.history.setMetadata(msg.sessionId, patch);
      if (this.disposed || this.shuttingDown) return;
      let summary: HistorySummary | undefined;
      if (ok) {
        const summaries = await this.history.describe([msg.sessionId]);
        summary = decodeHistorySummary(summaries[0], new Set([msg.sessionId]));
      }
      if (this.disposed || this.shuttingDown) return;
      if (!ok || !summary) {
        this.log('[history] HISTORY_IO');
        this.commit({ error: { kind: 'generic', operationId, message: this.state.locale === 'zh-CN'
          ? '无法保存会话信息。' : 'Could not save session details.' } }, { operationId });
        return;
      }
      const nextPatch: Partial<SessionState> = {};
      if (listed) {
        let changed = false;
        const items = this.state.sessionList.items.map(entry => {
          if (entry.sessionId !== msg.sessionId) return entry;
          const next = { ...entry };
          if (summary.title !== undefined) next.title = summary.title; else delete next.title;
          if (summary.pinned === true) next.pinned = true; else delete next.pinned;
          if (next.title !== entry.title || next.pinned !== entry.pinned) changed = true;
          return next;
        });
        if (changed) nextPatch.sessionList = { ...this.state.sessionList, items };
      }
      if (this.state.sessionId === msg.sessionId) {
        nextPatch.sessionTitle = summary.title;
        nextPatch.sessionPinned = summary.pinned === true;
      }
      if (nextPatch.sessionList || 'sessionTitle' in nextPatch) this.commit(nextPatch, { operationId });
      else this.receipt(undefined, operationId);
    } catch {
      if (this.disposed || this.shuttingDown) return;
      this.log('[history] HISTORY_IO');
      this.commit({ error: { kind: 'generic', operationId, message: this.state.locale === 'zh-CN'
        ? '无法保存会话信息。' : 'Could not save session details.' } }, { operationId });
    }
  }

  private clearHistoryTimer(): void {
    if (this.historyTimer === undefined) return;
    clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
  }

  /** Stamps each adopted display item once; persisted `at` is the host adoption time. */
  private stampHistoryItemTimes(items: readonly SessionItem[], turnId: string): void {
    const turn = this.historyTurn;
    if (!turn || turn.turnId !== turnId) return;
    let at: string | undefined;
    for (const item of items) {
      if (item.turnId !== turnId || turn.itemTimes[item.id] !== undefined) continue;
      if (at === undefined) at = this.nowIso();
      turn.itemTimes[item.id] = at;
    }
  }

  private scheduleHistoryFlush(): void {
    if (!this.historyTurn) return;
    this.clearHistoryTimer();
    const timer = setTimeout(() => {
      this.historyTimer = undefined;
      this.flushHistoryTurn('open');
    }, this.historyDebounceMs);
    const unref = (timer as { unref?: () => void }).unref;
    if (typeof unref === 'function') unref.call(timer);
    this.historyTimer = timer;
  }

  /**
   * Writes the current live turn projection. 'open' is a debounced/forced snapshot; any other
   * outcome is final, clears the turn and queues bounded pruning after the write.
   */
  private flushHistoryTurn(outcome: HistoryTurnOutcome, itemsOverride?: readonly SessionItem[]): void {
    this.clearHistoryTimer();
    const turn = this.historyTurn;
    if (!turn) return;
    const final = outcome !== 'open';
    const canWrite = this.history.enabled && turn.sessionId === this.historyTargetSessionId &&
      this.state.sessionId === turn.sessionId;
    const items = itemsOverride ?? this.state.items;
    if (canWrite && items.some(item => item.turnId === turn.turnId)) {
      try {
        const projected = projectLiveTurn({
          turnId: turn.turnId, startedAt: turn.startedAt, updatedAt: this.nowIso(), outcome,
          items, itemTimes: turn.itemTimes,
        });
        this.enqueueHistory(() => this.history.recordTurn(projected));
        if (final) this.enqueueHistory(() => this.history.prune());
      } catch {
        // A local projection failure degrades history only; it never blocks the DSH flow.
        this.log('[history] HISTORY_IO');
      }
    }
    if (final) this.historyTurn = undefined;
  }

  /** Authenticated dispatch point: only a prompt actually handed to the client is recorded. */
  private onPromptDispatched(turnId: string, sessionId: string, userItemId: string): void {
    if (this.disposed || this.shuttingDown) return;
    if (this.state.sessionId !== sessionId || this.state.sessionState !== 'ready' ||
      this.historyTargetSessionId !== sessionId) return;
    const startedAt = this.nowIso();
    this.clearHistoryTimer();
    this.historyTurn = {
      turnId, sessionId, userItemId, startedAt, itemTimes: { [userItemId]: startedAt },
    };
    this.flushHistoryTurn('open');
  }

  /** Authenticated prompt settlement: records the final outcome and actual delivery state. */
  private onTurnSettled(
    turnId: string, sessionId: string, outcome: HistoryTurnOutcome, _delivery: 'sent' | 'failed',
  ): void {
    const turn = this.historyTurn;
    if (!turn || turn.turnId !== turnId || turn.sessionId !== sessionId) return;
    this.flushHistoryTurn(outcome);
  }

  /** A dispatched turn abandoned by disconnect/reset/dispose ends as interrupted, once. */
  private finalizeAbandonedHistory(turn: TurnAbandonment | undefined, items: readonly SessionItem[]): void {
    if (!turn || !turn.promptSent) return;
    const active = this.historyTurn;
    if (!active || active.turnId !== turn.turnId) return;
    this.flushHistoryTurn('interrupted', items);
  }

  private localHistoryCurrent(sessionId: string, sessionToken: number, connection: BoundConnection): boolean {
    return !this.disposed && !this.shuttingDown && this.connection === connection &&
      this.sessionToken === sessionToken && this.state.sessionId === sessionId &&
      this.state.sessionState === 'ready';
  }

  private localHistoryLoadCurrent(
    sessionId: string, sessionToken: number, connection: BoundConnection, loadToken: number,
  ): boolean {
    return this.historyLoadToken === loadToken && this.localHistoryCurrent(sessionId, sessionToken, connection);
  }

  /** The loaded record replaces display only when the target view has not advanced meanwhile. */
  private canApplyLoadedHistory(sessionId: string): boolean {
    return this.state.sessionId === sessionId && this.state.sessionState === 'ready' &&
      this.state.turnState === 'idle' && this.state.items.length === 0 &&
      this.state.activeTurnId === undefined && !this.turnCoordinator.currentTurn();
  }

  /**
   * Loads local history only after a DSH resume/switch succeeded. The target session is already
   * ready before the read starts, so a pending/failed history read never blocks DSH. Results are
   * token-guarded, and display items are never applied over a turn the user already started.
   */
  private async loadLocalHistoryFor(
    sessionId: string, sessionToken: number, connection: BoundConnection,
  ): Promise<void> {
    let result: HistoryLoadResult | undefined;
    const loadToken = ++this.historyLoadToken;
    try {
      // Pending writes for this session land before the read, so the display never lags a flush.
      await this.historyTail;
      if (!this.localHistoryLoadCurrent(sessionId, sessionToken, connection, loadToken)) return;
      result = await this.history.load(sessionId);
    } catch {
      if (!this.localHistoryLoadCurrent(sessionId, sessionToken, connection, loadToken)) return;
      this.log('[history] HISTORY_IO');
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    if (!this.localHistoryLoadCurrent(sessionId, sessionToken, connection, loadToken)) return;
    if (!result || typeof result !== 'object' ||
      (result.status !== 'none' && result.status !== 'local' && result.status !== 'unreadable')) {
      this.log('[history] HISTORY_SCHEMA');
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    if (result.status === 'unreadable') {
      this.log(`[history] ${this.historyErrorCode((result as { code?: unknown }).code)}`);
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    if (result.status === 'none') {
      this.commitHistoryLoad(sessionId, 'none', []);
      return;
    }
    const coverage: SessionHistoryCoverage = result.coverage === 'prefix-unavailable' ? 'prefix-unavailable' : 'local';
    let items: SessionItem[];
    try {
      if (!Array.isArray(result.turns)) throw new Error('invalid turns');
      items = projectHistoryTurnsToDisplay(result.turns).items;
    } catch {
      this.log('[history] HISTORY_SCHEMA');
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    this.commitHistoryLoad(sessionId, coverage, items);
  }

  private commitHistoryLoad(
    sessionId: string, coverage: SessionHistoryCoverage, displayItems: readonly SessionItem[],
  ): void {
    const patch: Partial<SessionState> = {
      history: { coverage },
      // Kept for existing views: only a complete local record supersedes the resume notice.
      historyUnavailable: coverage !== 'local',
    };
    if (this.canApplyLoadedHistory(sessionId)) patch.items = displayItems.slice();
    this.commit(patch);
  }

  async createSession(operationId: string): Promise<void> {
    if (!isOperationId(operationId) || this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId); return;
    }
    const conn = this.readyConnection();
    if (!conn || !this.canSwitchSession()) { this.receipt(undefined, operationId); return; }

    this.registerOperation(operationId);
    const token = ++this.sessionOpToken;
    this.sessionToken += 1;
    const sessionToken = this.sessionToken;
    this.sessionOpBusy = 'create';
    this.commit({
      sessionState: 'creating', error: null, configPending: false,
      turnState: this.state.turnState === 'interrupted' ? 'idle' : this.state.turnState, activeTurnId: undefined,
    }, { operationId });

    try {
      const created = await conn.client.newSession(conn.root);
      if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;
      this.sessionOpBusy = null;
      this.hadReadySession = true;
      this.reviewScope = undefined;
      this.bindHistorySession(created.sessionId);
      this.commit({
        sessionState: 'ready', sessionId: created.sessionId, config: created.configOptions,
        items: [], approvals: [], plan: undefined, usage: undefined, historyUnavailable: false,
        history: { coverage: 'none' }, turnState: 'idle', activeTurnId: undefined, checkpoint: undefined, auth: 'unknown', error: null,
      }, { operationId });
    } catch (error) {
      if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;
      this.sessionOpBusy = null;
      this.log(`[session] session/new failed: ${redactedErrorSummary(error)}`);
      this.commit({
        sessionState: this.state.sessionId && this.hadReadySession ? 'resume_available' : 'none',
        error: { kind: 'generic', message: redactedErrorSummary(error), operationId },
      }, { operationId });
    }
  }

  async resumeSession(operationId: string, requestedSessionId?: string): Promise<void> {
    if (!isOperationId(operationId) || this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId); return;
    }
    const conn = this.readyConnection();
    const targetId = requestedSessionId ?? this.state.sessionId;
    const canResume = !!conn && (conn.capabilities.resume || (this.state.env.state === 'ready' && this.state.env.capabilities.resume)) &&
      typeof targetId === 'string' && targetId.length > 0 && targetId.length <= 128;
    if (!conn || !canResume || !this.canSwitchSession()) { this.receipt(undefined, operationId); return; }

    this.registerOperation(operationId);
    const token = ++this.sessionOpToken;
    const sessionToken = ++this.sessionToken;
    this.sessionOpBusy = 'resume';
    this.commit({
      sessionState: 'resuming', error: null,
      turnState: this.state.turnState === 'interrupted' ? 'idle' : this.state.turnState, activeTurnId: undefined,
    }, { operationId });

    try {
      const resumed = await conn.client.resumeSession(targetId, conn.root);
      if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;
      this.sessionOpBusy = null;
      this.hadReadySession = true;
      this.reviewScope = undefined;
      const resumedId = resumed.sessionId || targetId;
      this.bindHistorySession(resumedId);
      this.commit({
        sessionState: 'ready', sessionId: resumedId, config: resumed.configOptions,
        // Resume never replays DSH history; the display comes only from the local record, if any.
        items: [], approvals: [], plan: undefined, usage: undefined, historyUnavailable: true,
        history: { coverage: 'none' }, turnState: 'idle', activeTurnId: undefined, checkpoint: undefined, auth: 'unknown', error: null,
      }, { operationId });
      try { await this.loadLocalHistoryFor(resumedId, sessionToken, conn); } catch { this.log('[history] HISTORY_IO'); }
    } catch (error) {
      if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;
      this.sessionOpBusy = null;
      this.log(`[session] session/resume failed: ${redactedErrorSummary(error)}`);
      this.commit({
        sessionState: 'resume_available', sessionId: this.state.sessionId ?? targetId,
        error: { kind: 'generic', message: redactedErrorSummary(error), operationId },
      }, { operationId });
    }
  }

  /**
   * Capability-gated full session list for the current workspace root. Only sessionList changes
   * (plus the snapshot version); a failure is a generic error state and never alters any other
   * session field. Late pages are rejected by token; local enrichment is bounded to 50 entries.
   */
  async listSessions(operationId: string, cursor?: string): Promise<void> {
    if (!isOperationId(operationId) || this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId); return;
    }
    const conn = this.readyConnection();
    const envCaps = this.state.env.state === 'ready' ? this.state.env.capabilities : undefined;
    const pageCursor = cursor !== undefined && isOpaqueHistoryCursor(cursor) ? cursor : undefined;
    if (!conn || !envCaps?.list || !conn.capabilities.list ||
      (cursor !== undefined && pageCursor === undefined)) {
      this.receipt(undefined, operationId); return;
    }

    this.registerOperation(operationId);
    const token = ++this.listOpToken;
    const base = this.state.sessionList;
    this.commit({
      sessionList: {
        status: 'loading', items: base.items,
        ...(base.nextCursor !== undefined ? { nextCursor: base.nextCursor } : {}),
      },
    }, { operationId });

    const fail = (logLine: string): void => {
      if (this.disposed || this.connection !== conn || this.listOpToken !== token) return;
      this.log(logLine);
      this.commit({
        sessionList: {
          status: 'error', items: base.items,
          ...(base.nextCursor !== undefined ? { nextCursor: base.nextCursor } : {}),
          message: this.state.locale === 'zh-CN' ? '无法加载会话列表。' : 'The session list could not be loaded.',
        },
      }, { operationId });
    };

    let page: DecodedSessionPage | undefined;
    try {
      page = decodeSessionPage(await conn.client.listSessions(conn.root, pageCursor));
    } catch (error) {
      fail(`[session] session/list failed: ${redactedErrorSummary(error)}`);
      return;
    }
    if (this.disposed || this.connection !== conn || this.listOpToken !== token) return;
    if (!page) { fail('[session] session/list failed: invalid response'); return; }

    let entries: SessionListEntry[] = page.sessions.map(sessionListEntry);
    if (this.history.enabled && entries.length > 0) {
      const requested = new Set(entries.slice(0, SESSION_LIST_ENRICH_LIMIT).map(entry => entry.sessionId));
      try {
        const summaries = await this.history.describe([...requested]);
        if (this.disposed || this.connection !== conn || this.listOpToken !== token) return;
        const byId = new Map<string, HistorySummary>();
        if (Array.isArray(summaries)) {
          for (const raw of summaries.slice(0, SESSION_LIST_ENRICH_LIMIT)) {
            const summary = decodeHistorySummary(raw, requested);
            if (summary && !byId.has(summary.sessionId)) byId.set(summary.sessionId, summary);
          }
        }
        entries = entries.map(entry => withHistorySummary(entry, byId.get(entry.sessionId)));
      } catch {
        // Local enrichment failures never fail the DSH list or invent local metadata.
        this.log('[history] HISTORY_IO');
      }
    }
    if (this.disposed || this.connection !== conn || this.listOpToken !== token) return;
    const items = pageCursor === undefined
      ? mergeSessionList([], entries)
      : mergeSessionList(base.items, entries);
    this.commit({
      sessionList: {
        status: 'ready', items,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      },
    }, { operationId });
  }

  /**
   * Switches to another session on the same connection: resume the target first, then close the
   * old session and observe the real RPC outcome. Any failure before the target resume succeeds
   * leaves the old projection and session id intact. This never uses the disconnect-resume
   * fallback and never calls invalidateInFlightOps (connection, draft, review queue, discovery
   * cache and the operation seen set stay; only session projection/scoped callbacks change).
   */
  async switchSession(operationId: string, sessionId: string): Promise<void> {
    if (!isOperationId(operationId) || this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId); return;
    }
    const conn = this.readyConnection();
    const env = this.state.env;
    const currentId = this.state.sessionId;
    if (!conn || env.state !== 'ready' ||
      !env.capabilities.resume || !env.capabilities.close ||
      !conn.capabilities.resume || !conn.capabilities.close ||
      typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > MAX_SESSION_ID_CHARS ||
      typeof currentId !== 'string' || currentId.length < 1 || sessionId === currentId ||
      this.state.sessionState !== 'ready' || this.state.configPending ||
      !this.canSwitchSession()) {
      this.receipt(undefined, operationId); return;
    }

    this.registerOperation(operationId);
    const token = ++this.sessionOpToken;
    const sessionToken = ++this.sessionToken;
    this.sessionOpBusy = 'switch';
    const previousSessionState = this.state.sessionState;
    // Busy transition only: the old session projection/id stay intact until resume succeeds.
    this.commit({ sessionState: 'resuming', error: null }, { operationId });

    let resumed: AgentSession;
    try {
      resumed = await conn.client.resumeSession(sessionId, conn.root);
    } catch (error) {
      if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;
      this.sessionOpBusy = null;
      this.log(`[session] session/switch failed: ${redactedErrorSummary(error)}`);
      this.commit({
        sessionState: previousSessionState,
        error: { kind: 'generic', message: redactedErrorSummary(error), operationId },
      }, { operationId });
      return;
    }
    if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;
    if (!resumed || typeof resumed !== 'object' || !Array.isArray(resumed.configOptions)) {
      this.sessionOpBusy = null;
      this.log('[session] session/switch failed: invalid response');
      this.commit({
        sessionState: previousSessionState,
        error: { kind: 'generic', message: this.state.locale === 'zh-CN'
          ? '切换会话失败：响应无效。' : 'Could not switch sessions: invalid response.', operationId },
      }, { operationId });
      return;
    }

    // Target context is resumed on this connection. Close the old session; its real result is
    // observed. A failed close is logged and shown on the new projection, never assumed or rolled back.
    let closeError: SessionError | null = null;
    try {
      await conn.client.closeSession(currentId);
    } catch (error) {
      const summary = redactedErrorSummary(error);
      this.log(`[session] session/close failed: ${summary}`);
      closeError = { kind: 'generic', message: summary, operationId };
    }
    if (this.disposed || this.connection !== conn || this.sessionOpToken !== token || this.sessionToken !== sessionToken) return;

    // Old-session pending approvals end at this boundary; the new projection starts with none.
    this.cancelPendingWhere(() => true, 'session_changed');
    this.sessionOpBusy = null;
    this.hadReadySession = true;
    this.reviewScope = undefined;
    this.bindHistorySession(sessionId);
    this.commit({
      sessionState: 'ready', sessionId, config: resumed.configOptions.slice(),
      items: [], approvals: [], plan: undefined, usage: undefined,
      historyUnavailable: true, history: { coverage: 'none' },
      turnState: 'idle', activeTurnId: undefined, checkpoint: undefined, auth: 'unknown', error: closeError,
    }, { operationId });
    try { await this.loadLocalHistoryFor(sessionId, sessionToken, conn); } catch { this.log('[history] HISTORY_IO'); }
  }

  canRefreshModels(envRevision: number): boolean {
    return !!this.readyConnection() && this.state.envRevision === envRevision &&
      this.state.turnState === 'idle' && this.canSwitchSession() && !this.shuttingDown && !this.disposed;
  }

  /** A Webview cannot select arbitrary routes, inject private options or replay stale choices. */
  selectAdvertisedConfig(msg: Extract<WebviewToExtMessage, { type: 'session/setConfig' }>): void {
    const { configId, value, operationId } = msg;
    const matches = this.state.config.filter(entry => entry.id === configId);
    const option = matches.length === 1 ? matches[0] : undefined;
    if (msg.sessionId !== this.state.sessionId || msg.configRevision !== this.state.configRevision ||
        !option || option.type !== 'select' || typeof value !== 'string' ||
        !(option.category === 'model' || option.category === 'thought_level' ||
          option.id === 'model' || option.id === 'reasoning_effort') ||
        option.choices.filter(choice => choice.value === value).length !== 1 || option.currentValue === value) {
      this.receipt(undefined, operationId);
      return;
    }
    void this.setConfig(operationId, configId, value);
  }

  async setConfig(operationId: string, configId: string, value: string | boolean): Promise<void> {
    if (!isOperationId(operationId) || this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId); return;
    }
    const conn = this.readyConnection();
    if (!conn || this.state.sessionState !== 'ready' || !this.state.sessionId || this.state.turnState !== 'idle' ||
      this.turnCoordinator.currentTurn() || this.state.configPending || !this.state.config.some(option => option.id === configId) ||
      this.state.checkpoint || this.reviewQueue.length > 0 || this.discoveryOpInFlight || this.operationGate.inFlight) {
      this.receipt(undefined, operationId); return;
    }

    this.registerOperation(operationId);
    this.configOpId = operationId;
    const opToken = ++this.configOpToken;
    const sessionToken = this.sessionToken;
    const sessionId = this.state.sessionId;
    this.commit({ configPending: true, error: null }, { operationId });

    try {
      const config = await conn.client.setConfigOption(sessionId, configId, value);
      if (this.disposed || this.connection !== conn || this.configOpToken !== opToken ||
        this.sessionToken !== sessionToken || this.state.sessionId !== sessionId) return;
      this.configOpId = undefined;
      const returned = config.filter(option => option.id === configId);
      const confirmed = returned.length === 1 && returned[0]!.currentValue === value;
      this.commit({ config, configPending: false, error: confirmed ? null : this.configError(operationId) }, { operationId });
    } catch (error) {
      if (this.disposed || this.connection !== conn || this.configOpToken !== opToken ||
        this.sessionToken !== sessionToken || this.state.sessionId !== sessionId) return;
      this.configOpId = undefined;
      this.log(`[session] set_config_option failed: ${redactedErrorSummary(error)}`);
      // Never fabricate options or change auth on a config failure.
      this.commit({ configPending: false, error: this.configError(operationId) }, { operationId });
    }
  }

  private configError(operationId: string): SessionError {
    return { kind: 'generic', operationId, message: this.state.locale === 'zh-CN'
      ? 'ACP 未确认配置更改。请核对当前模型和思考深度，再重试或刷新模型。'
      : 'ACP did not confirm the change. Check the current model and reasoning level, then retry or refresh models.' };
  }

  private modelValue(config: readonly ConfigOption[]): string | boolean | undefined {
    return config.find(option => option.id === 'model' || option.category === 'model')?.currentValue;
  }

  /**
   * Delegates turn preparation, sending, cancellation and settlement to the TurnCoordinator.
   * The controller remains the only SessionState writer/broadcaster and keeps every operation
   * token, registration and local-I/O barrier ticket through the narrow host below.
   */
  async prompt(input: { operationId: string; draftEpoch: number }): Promise<void> {
    return this.turnCoordinator.prompt(input);
  }

  /** Immediate, turn-bound cancel; never queued behind prompt settlement or unlocked on ack. */
  cancel(turnId?: string, operationId?: string): void {
    this.turnCoordinator.cancel(turnId, operationId);
  }

  // ---- P3 checkpoint review, restore and snapshot lifecycle ----

  /** Live host state for engine restore Gate 3 (no active task + current pending review turn). */
  getCheckpointRestoreState(): RestoreHostState {
    const turn = this.turnCoordinator.currentTurn();
    return {
      activeTurnId: turn && !turn.settled ? turn.turnId : null,
      pendingReviewTurnId: this.state.turnState === 'review' && this.state.checkpoint
        ? this.state.checkpoint.turnId : null,
    };
  }

  /** Alias for hostState adapter wiring. */
  checkpointHostState(): RestoreHostState { return this.getCheckpointRestoreState(); }

  /** Injected checkpoint driver/service (if configured), for host composition/diff wiring. */
  get checkpointTurnDriver(): CheckpointTurnDriver | undefined { return this.checkpointDriver; }

  /**
   * Host-awaited, read-only discovery of persisted unaccepted turns when a process enters a
   * workspace root. It never scans the workspace, writes terminal markers, reconciles, deletes
   * or prunes. Results are ordered stably by baseline.createdAt and remain queued until an
   * explicit accept/clear persists successfully. A repeated call for the same root is a cache
   * hit only while the internal queue still belongs to that root and matches the projection;
   * it returns applied or superseded explicitly and never claims an invalidated scan succeeded.
   */
  async discoverCheckpointReviews(workspaceRoot: string): Promise<CheckpointDiscoveryResult> {
    return this.recoveryCoordinator.discoverCheckpointReviews(workspaceRoot);
  }

  /** True when the queue still belongs to one root and the pooled projection matches its head. */
  private reviewQueueConsistentWithRoot(key: string): boolean {
    return reviewQueueConsistentWithRootProjection({
      queue: this.reviewQueue, checkpoint: this.state.checkpoint, turnState: this.state.turnState,
      discoveryOpInFlight: this.discoveryOpInFlight, discoveryOpRootKey: this.discoveryOpRootKey,
      rootKey: key, caseInsensitive: process.platform === 'win32',
    });
  }

  /**
   * Handles checkpoint Webview intents from a validated message union. Returns true when handled here;
   * diff/open returns false so the host's native diff provider opens frozen before/after content.
   */
  handleCheckpointMessage(msg: WebviewToExtMessage): boolean {
    switch (msg.type) {
      case 'checkpoint/acceptTurn': void this.acceptCheckpointTurn(msg); return true;
      case 'checkpoint/revertTurn': void this.restoreCheckpointTurn(msg); return true;
      case 'checkpoint/revertFile': void this.restoreCheckpointFile(msg); return true;
      case 'checkpoint/reviewFile': this.reviewCheckpointFile(msg); return true;
      case 'checkpoint/keepFile': this.keepCheckpointFile(msg); return true;
      case 'checkpoint/recoverTurn': void this.recoverCheckpointTurn(msg); return true;
      case 'checkpoint/clear': void this.clearCheckpoint(msg); return true;
      case 'checkpoint/clearAccepted': void this.clearAcceptedSnapshots(msg); return true;
      default: return false;
    }
  }

  /**
   * Async revalidation for a native diff that was opened for an earlier snapshot. It binds to
   * the current review instance + fileId, not to the mutable per-file review revision.
   */
  isCheckpointDiffTargetCurrent(turnId: string, fileId: string): boolean {
    return this.reviewCoordinator.isCheckpointDiffTargetCurrent(turnId, fileId);
  }

  /** Validates and returns host-only coordinates for opening a native frozen diff. */
  resolveCheckpointDiffTarget(input: unknown): { turnId: string; fileId: string } | undefined {
    return this.reviewCoordinator.resolveCheckpointDiffTarget(input);
  }

  /** Host gate for explicit recovery; only 'reconcile' is requested. Never auto-confirmed. */
  private async confirmRecoveryAction(action: 'reconcile' | 'accept' | 'clear', turnId: string): Promise<boolean> {
    const confirmer = this.confirmCheckpointRecovery;
    if (!confirmer) return false;
    try {
      return (await confirmer(action, turnId)) === true;
    } catch (error) {
      this.log(`[checkpoint] recovery confirmation failed: ${redactedErrorSummary(error)}`);
      return false;
    }
  }

  /**
   * Accept ends a review whose manifest the user could see: records the engine review marker
   * (no workspace writes, no after-hash check). recovery === 'pending' is rejected before any
   * confirmation or write; recover must first seal and display a reconcile.
   */
  async acceptCheckpointTurn(input: unknown): Promise<void> {
    return this.reviewCoordinator.acceptCheckpointTurn(input);
  }

  acceptTurn(input: unknown): Promise<void> { return this.acceptCheckpointTurn(input); }
  acceptCheckpoint(input: unknown): Promise<void> { return this.acceptCheckpointTurn(input); }

  /**
   * Explicitly materializes a restart-discovered, unreconciled turn after host confirmation.
   * It only applies to recovery === 'pending', re-reads the store first and never repeats a
   * reconcile another window already committed. Resulting non-empty reviews are 'generated'.
   */
  async recoverCheckpointTurn(input: unknown): Promise<void> {
    return this.recoveryCoordinator.recoverCheckpointTurn(input);
  }

  recoverTurn(input: unknown): Promise<void> { return this.recoverCheckpointTurn(input); }
  checkpointRecoverTurn(input: unknown): Promise<void> { return this.recoverCheckpointTurn(input); }

  async restoreCheckpointTurn(input: unknown): Promise<void> {
    return this.recoveryCoordinator.restoreCheckpointTurn(input);
  }

  async restoreCheckpointFile(input: unknown): Promise<void> {
    return this.recoveryCoordinator.restoreCheckpointFile(input);
  }

  revertTurn(input: unknown): Promise<void> { return this.restoreCheckpointTurn(input); }
  revertFile(input: unknown): Promise<void> { return this.restoreCheckpointFile(input); }
  restoreTurn(input: unknown): Promise<void> { return this.restoreCheckpointTurn(input); }
  restoreFile(input: unknown): Promise<void> { return this.restoreCheckpointFile(input); }

  /** Marks a change's provenance as reviewed (no filesystem side effects). */
  reviewCheckpointFile(input: unknown): void {
    this.reviewCoordinator.reviewCheckpointFile(input);
  }

  /** Marks current content as kept for a change (no filesystem side effects, not restored). */
  keepCheckpointFile(input: unknown): void {
    this.reviewCoordinator.keepCheckpointFile(input);
  }

  reviewFile(input: unknown): void { this.reviewCheckpointFile(input); }
  keepFile(input: unknown): void { this.keepCheckpointFile(input); }

  /**
   * Safe snapshot cleanup. A recovery === 'pending' restart review cannot be cleared at all:
   * without a displayed sealed reconcile the host cannot prove which material is being deleted.
   * It must first go through explicit recover + reconcile display. Any other current review
   * requires host confirmation (confirmCheckpointClear); force is NEVER accepted from Webview.
   * Accepted/global cleanup uses non-force engine delete + CAS prune, which never evicts
   * unaccepted review snapshots.
   */
  async clearCheckpoint(input?: { type?: string; turnId?: string; operationId?: string; revision?: number }): Promise<void> {
    return this.reviewCoordinator.clearCheckpoint(input);
  }

  // ---- P4 independent local-data cleanup entries ----

  /**
   * Deletes only this workspace's extension-owned local chat history through the narrow history
   * port. It never invokes CheckpointService or DSH RPC. A live turn refuses the entry; if the
   * controller becomes busy while the host modal/port is in flight, deletion still completes but
   * the displayed conversation is kept and the returned result says so. Display clearing checks
   * idle, review queue, projected review and checkpoint/discovery operation gates again after I/O.
   */
  async clearHistory(input: unknown): Promise<HistoryClearOutcome> {
    const operationId = decodeSingleOperationIntent(input, 'history/clear');
    if (!operationId) {
      const requested = requestedOperationId(input);
      if (requested) this.receipt(undefined, requested);
      return { status: 'rejected' };
    }
    if (this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId);
      return { status: 'rejected' };
    }
    if (this.historyClearPending !== undefined) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'busy' };
    }
    if (this.disposed || this.shuttingDown || !this.history.enabled) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'disabled' };
    }
    // Stated rule: refuse a clear submitted during a live turn; after confirmation a turn that
    // started meanwhile follows the preserve-display path without being interrupted.
    if (this.hasActiveTurnForHistoryClear()) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'turn-active' };
    }
    const confirmer = this.confirmHistoryClear;
    if (!confirmer) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'confirmation-unavailable' };
    }

    this.registerOperation(operationId);
    const token = ++this.historyClearOpToken;
    this.historyClearPending = operationId;
    try {
      let confirmed = false;
      try {
        confirmed = (await confirmer()) === true;
      } catch {
        this.log('[history] HISTORY_CLEAR_FAILED');
        return { status: 'failed', code: 'HISTORY_CLEAR_FAILED' };
      }
      if (!this.isHistoryClearCurrent(token, operationId)) return { status: 'stale' };
      if (!confirmed) return { status: 'cancelled' };
      if (!this.history.enabled) {
        this.receipt(undefined, operationId);
        return { status: 'blocked', reason: 'disabled' };
      }

      const cleared = await this.runQueuedHistoryClear();
      if (!this.isHistoryClearCurrent(token, operationId)) return { status: 'stale' };
      if (cleared.status !== 'cleared') {
        const code = this.historyErrorCode(cleared.code);
        this.log(`[history] ${code}`);
        this.receipt(undefined, operationId);
        return { status: 'failed', code };
      }
      // A load that was already in flight must not re-apply records deleted by this clear.
      this.historyLoadToken += 1;
      const displayCleared = this.historyDisplayIsIdle();
      if (displayCleared) {
        this.clearHistoryTimer();
        this.historyTurn = undefined;
        this.commit({
          items: [],
          history: { coverage: 'none' },
          historyUnavailable: true,
        }, { operationId });
      } else {
        this.receipt(undefined, operationId);
      }
      return {
        status: 'cleared', displayCleared,
        deletedSessions: cleared.deletedSessions, deletedTurns: cleared.deletedTurns,
      };
    } finally {
      if (this.historyClearOpToken === token && this.historyClearPending === operationId) {
        this.historyClearPending = undefined;
      }
    }
  }

  /** Queues the clear behind any earlier history I/O so a late debounce cannot resurrect records. */
  private runQueuedHistoryClear(): Promise<HistoryClearResult> {
    const previous = this.historyTail;
    const run = previous.catch(() => {}).then(async (): Promise<HistoryClearResult> => {
      try {
        const result = await this.history.clearWorkspace();
        if (result?.status === 'cleared' && isNonNegativeCounter(result.deletedSessions) &&
            isNonNegativeCounter(result.deletedTurns)) {
          return { status: 'cleared', deletedSessions: result.deletedSessions, deletedTurns: result.deletedTurns };
        }
        if (result?.status === 'failed') {
          return { status: 'failed', code: this.historyErrorCode(result.code) };
        }
        return { status: 'failed', code: 'HISTORY_SCHEMA' };
      } catch {
        return { status: 'failed', code: 'HISTORY_IO' };
      }
    });
    this.historyTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private isHistoryClearCurrent(token: number, operationId: string): boolean {
    return !this.disposed && !this.shuttingDown && this.historyClearOpToken === token &&
      this.historyClearPending === operationId;
  }

  /** Idle enough to erase the displayed conversation without interrupting a DSH flow. */
  private historyDisplayIsIdle(): boolean {
    if (this.disposed || this.shuttingDown) return false;
    if (this.state.turnState !== 'idle' || this.state.activeTurnId !== undefined) return false;
    if (this.turnCoordinator.currentTurn()) return false;
    if (this.state.checkpoint || this.reviewQueue.length > 0) return false;
    if (this.operationGate.inFlight || this.hasSettlingCheckpointIo() || this.discoveryOpInFlight) return false;
    if (this.discoveryWaiters > 0) return false;
    if (this.sessionOpBusy !== null || this.state.configPending) return false;
    if (this.state.sessionState === 'creating' || this.state.sessionState === 'resuming') return false;
    if (this.state.approvals.some(approval => approval.status === 'pending')) return false;
    return true;
  }

  /**
   * Independent accepted-snapshot cleanup. Its only delete path is the existing ReviewCoordinator
   * no-target global-cleanup form (revision 0, non-force). Pending reviews and an in-flight
   * checkpoint/discovery operation are rejected before any host modal; local history is untouched.
   */
  async clearAcceptedSnapshots(input: unknown): Promise<AcceptedSnapshotClearOutcome> {
    const operationId = decodeSingleOperationIntent(input, 'checkpoint/clearAccepted');
    if (!operationId) {
      const requested = requestedOperationId(input);
      if (requested) this.receipt(undefined, requested);
      return { status: 'rejected' };
    }
    if (this.operationGate.hasSeen(operationId)) {
      this.receipt(undefined, operationId);
      return { status: 'rejected' };
    }
    if (this.acceptedClearPending !== undefined) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'busy' };
    }
    const initialBlocker = this.acceptedSnapshotClearBlocker();
    if (initialBlocker) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: initialBlocker };
    }
    const confirmer = this.confirmClearAccepted;
    if (!confirmer) {
      this.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'confirmation-unavailable' };
    }

    const token = ++this.acceptedClearOpToken;
    this.acceptedClearPending = operationId;
    let observation: AcceptedClearObservation | undefined;
    try {
      let confirmed = false;
      try {
        confirmed = (await confirmer()) === true;
      } catch {
        this.log('[checkpoint] accepted snapshot clear confirmation failed');
        return { status: 'failed' };
      }
      if (!this.isAcceptedClearCurrent(token, operationId)) return { status: 'stale' };
      if (!confirmed) return { status: 'cancelled' };
      const blocker = this.acceptedSnapshotClearBlocker();
      if (blocker) {
        this.receipt(undefined, operationId);
        return { status: 'blocked', reason: blocker };
      }

      observation = {
        operationId, started: false, succeeded: false, failed: false, deletedTurns: 0,
      };
      this.acceptedClearObservation = observation;
      try {
        await this.reviewCoordinator.clearCheckpoint({
          type: 'checkpoint/clear', operationId, revision: 0,
        });
      } finally {
        if (this.acceptedClearObservation === observation) this.acceptedClearObservation = undefined;
      }
      if (!this.isAcceptedClearCurrent(token, operationId)) return { status: 'stale' };
      if (observation.failed) return { status: 'failed' };
      if (observation.succeeded) {
        return { status: 'cleared', deletedTurns: observation.deletedTurns };
      }
      return { status: 'blocked', reason: this.acceptedSnapshotClearBlocker() ?? 'busy' };
    } finally {
      if (this.acceptedClearOpToken === token && this.acceptedClearPending === operationId) {
        this.acceptedClearPending = undefined;
      }
    }
  }

  private acceptedSnapshotClearBlocker():
    'pending-review' | 'busy' | 'unavailable' | undefined {
    if (this.disposed || this.shuttingDown) return 'busy';
    if (this.state.checkpoint || this.state.turnState === 'review' || this.reviewQueue.length > 0) {
      return 'pending-review';
    }
    if (this.operationGate.inFlight || this.hasSettlingCheckpointIo() || this.discoveryOpInFlight) {
      return 'busy';
    }
    if (!this.acceptedSnapshotClearAvailable()) return 'unavailable';
    return undefined;
  }

  private isAcceptedClearCurrent(token: number, operationId: string): boolean {
    return !this.disposed && !this.shuttingDown && this.acceptedClearOpToken === token &&
      this.acceptedClearPending === operationId;
  }

  // ---- P2 approval bridge (host-authoritative, fail-closed) ----

  get activeViewCount(): number { return this.viewCount; }

  /** Updates live presenting-view count; dropping to zero cancels and syncs all pending approvals. */
  setViewCount(count: number): void {
    if (typeof count !== 'number' || !Number.isFinite(count)) return;
    const next = Math.max(0, Math.floor(count));
    if (next === this.viewCount) return;
    const hadViews = this.viewCount > 0;
    this.viewCount = next;
    if (hadViews && next === 0 && this.approvalManager.size > 0) {
      const approvals = this.cancelPendingWhere(() => true, 'view_closed');
      this.commit({ approvals });
    }
  }

  viewOpened(): void { this.setViewCount(this.viewCount + 1); }

  viewClosed(): void { this.setViewCount(this.viewCount - 1); }

  /** Registers a live view and returns an idempotent disposer. */
  attachView(): () => void {
    this.viewOpened();
    let closed = false;
    return () => { if (!closed) { closed = true; this.viewClosed(); } };
  }

  /**
   * PermissionDecider callback invoked only by real session/request_permission via AcpClient.
   * Fails closed ('cancelled') when no view, no active running turn, no reliable tool summary,
   * mismatched session or no usable options. Never auto-allows.
   */
  handlePermissionRequest(request: PermissionRequest, signal: AbortSignal): Promise<PermissionDeciderOutcome> {
    if (!request || typeof request !== 'object' || !signal || signal.aborted ||
      this.disposed || this.shuttingDown || this.viewCount <= 0) {
      return Promise.resolve('cancelled');
    }
    const conn = this.connection;
    const turn = this.turnCoordinator.currentTurn();
    if (!conn || this.state.env.state !== 'ready' || this.state.sessionState !== 'ready') {
      return Promise.resolve('cancelled');
    }
    if (!turn || turn.settled || !this.turnCoordinator.isCurrentTurn(turn.turnId) || this.state.turnState !== 'running') {
      return Promise.resolve('cancelled');
    }
    if (typeof request.sessionId !== 'string' || request.sessionId !== turn.sessionId ||
      this.state.sessionId !== turn.sessionId) {
      return Promise.resolve('cancelled');
    }
    if (typeof request.toolCallId !== 'string' || request.toolCallId.length === 0 || request.toolCallId.length > 256) {
      return Promise.resolve('cancelled');
    }
    if (!hasReliableApprovalSummary(request.tool, request.toolCallId)) return Promise.resolve('cancelled');
    const options = (['allow_once', 'reject_once'] as const)
      .filter(kind => Array.isArray(request.options) && request.options.includes(kind));
    if (options.length === 0 || this.approvalManager.size >= MAX_STATE_APPROVALS) {
      return Promise.resolve('cancelled');
    }

    const opened = this.approvalManager.open({
      request, turnId: turn.turnId, sessionId: turn.sessionId,
      connectionId: conn.connectionId, signal,
    });
    if (opened.kind === 'cancelled') return Promise.resolve('cancelled');
    if (opened.kind === 'settled') return opened.outcome;
    this.commit({ approvals: opened.approvals });
    return opened.outcome;
  }

  decideApproval(input: Extract<WebviewToExtMessage, { type: 'approval/decide' }>): void;
  decideApproval(requestId: string, turnId: string, decision: PermissionDecision): void;
  decideApproval(
    first: string | Extract<WebviewToExtMessage, { type: 'approval/decide' }>,
    second?: string,
    third?: PermissionDecision,
  ): void {
    const requestId = typeof first === 'string' ? first : first?.requestId;
    const turnId = typeof first === 'string' ? second : first?.turnId;
    const decision = typeof first === 'string' ? third : first?.decision;
    if (this.disposed || this.shuttingDown || this.viewCount <= 0) return;
    if (!isOperationId(requestId) || !isOperationId(turnId) ||
      (decision !== 'allow_once' && decision !== 'reject_once')) return;
    const entry = this.approvalManager.get(requestId);
    // Unknown, already-settled or forged turnId decisions have zero side effects.
    if (!entry || entry.turnId !== turnId || !entry.options.includes(decision)) return;

    const turn = this.turnCoordinator.currentTurn();
    if (!turn || turn.settled || turn.turnId !== entry.turnId || this.state.activeTurnId !== entry.turnId ||
      !this.turnCoordinator.isCurrentTurn(turn.turnId) || turn.connectionId !== entry.connectionId ||
      turn.sessionId !== entry.sessionId || this.connection?.connectionId !== entry.connectionId ||
      this.state.sessionId !== entry.sessionId) {
      this.finishSingleApproval(entry, 'cancelled', 'turn_settled');
      return;
    }
    if (decision === 'allow_once') {
      const card = this.state.approvals.find(item => item.requestId === entry.requestId);
      if (!card || !hasReliableApprovalSummary(card.tool, entry.toolCallId)) {
        this.finishSingleApproval(entry, 'cancelled', 'cancelled');
        return;
      }
    }
    // First valid decision wins synchronously; removes entry so duplicate clicks can never fire again.
    this.finishSingleApproval(entry, decision);
  }

  private finishSingleApproval(
    entry: PendingApproval,
    outcome: PermissionDeciderOutcome,
    reason?: ApprovalCancelReason,
  ): boolean {
    const change = this.approvalManager.finish(entry, outcome, reason);
    if (!change) return false;
    this.commit({ approvals: change.approvals });
    change.afterCommit();
    return true;
  }

  /** Cancels matching pending entries, resolves their promises and returns the next approvals list (no commit). */
  private cancelPendingWhere(
    predicate: (entry: PendingApproval) => boolean,
    reason: ApprovalCancelReason,
  ): ApprovalRequestState[] {
    return this.approvalManager.cancelWhere(predicate, reason);
  }

  private onAgentEvent(connectionId: string, event: AgentEvent): void {
    if (this.disposed || !this.connection || this.connection.connectionId !== connectionId ||
      this.state.sessionState !== 'ready' || !this.state.sessionId || event.sessionId !== this.state.sessionId) return;

    // Target DSH awaits its outputTail before settling Prompt; non-active-turn events are ignored.
    const turn = this.turnCoordinator.currentTurn();
    const currentTurn = turn && this.turnCoordinator.isCurrentTurn(turn.turnId) ? turn : undefined;
    const reduction = reduceAgentEvent(
      {
        items: this.state.items,
        plan: this.state.plan,
        draft: this.state.draft,
        draftEpoch: this.state.draftEpoch,
      },
      event,
      {
        turn: currentTurn ? {
          turnId: currentTurn.turnId,
          userItemId: currentTurn.userItemId,
          draftEpoch: currentTurn.draftEpoch,
          draftRevision: currentTurn.draftRevision,
          draftHandled: currentTurn.draftHandled,
        } : null,
      },
    );
    if (reduction.kind === 'ignored') return;
    if (reduction.kind === 'config') {
      this.commit({ config: reduction.patch.config });
      return;
    }
    // The reducer returns this only when an authorized turn owned the event; record the
    // bookkeeping before commit so synchronous broadcast listeners see the same transition.
    if (!currentTurn) return;
    // Detect adopted display changes for local history before the commit replaces the items.
    const previousItems = this.state.items;
    const nextItems = reduction.patch.items;
    let persistableChange = false;
    let toolChanged = false;
    const common = Math.min(nextItems.length, previousItems.length);
    for (let index = 0; index < common; index += 1) {
      const nextItem = nextItems[index]!;
      if (nextItem === previousItems[index]) continue;
      if (nextItem.type !== 'thought') persistableChange = true;
      if (nextItem.type === 'tool') {
        const previous = previousItems[index];
        if (!previous || previous.type !== 'tool' || previous.toolCallId !== nextItem.toolCallId ||
          previous.tool.status !== nextItem.tool.status) toolChanged = true;
      }
    }
    for (let index = common; index < nextItems.length; index += 1) {
      const nextItem = nextItems[index]!;
      if (nextItem.type !== 'thought') persistableChange = true;
      if (nextItem.type === 'tool') toolChanged = true;
    }
    for (let index = common; index < previousItems.length; index += 1) {
      if (previousItems[index]!.type !== 'thought') persistableChange = true;
    }
    this.stampHistoryItemTimes(nextItems, currentTurn.turnId);
    this.turnCoordinator.setDraftHandled(currentTurn.turnId, reduction.draftHandled);
    this.commit({ ...reduction.patch });
    const historyTurn = this.historyTurn;
    if (historyTurn && historyTurn.turnId === currentTurn.turnId && historyTurn.sessionId === this.state.sessionId) {
      if (toolChanged) this.flushHistoryTurn('open');
      else if (persistableChange) this.scheduleHistoryFlush();
    }
  }

  /** Cancels active work, waits a bounded time for prompt settlement, then detaches callbacks. */
  shutdown(timeoutMs = this.shutdownTimeoutMs): Promise<void> {
    if (this.shuttingDown) return this.shuttingDown;
    this.shuttingDown = (async () => {
      const turn = this.turnCoordinator.currentTurn();
      if (turn && !turn.settled) {
        const settled = this.turnCoordinator.waitForActiveTurn();
        this.cancel(turn.turnId);
        await bounded(settled ?? Promise.resolve(), timeoutMs);
        const remaining = this.turnCoordinator.currentTurn();
        if (remaining && !remaining.settled) {
          const abandoned = this.turnCoordinator.abandonActiveTurn();
          if (abandoned && !this.disposed) {
            const approvals = this.cancelPendingWhere(entry => entry.turnId === abandoned.turnId, 'turn_settled');
            const items = this.state.items.map(item => item.id === abandoned.userItemId && item.type === 'user' &&
              item.status === 'sending' ? { ...item, status: 'interrupted' as const } : item);
            this.finalizeAbandonedHistory(abandoned, items);
            this.commit({
              items,
              turnState: 'interrupted', activeTurnId: undefined, checkpoint: undefined, approvals,
            });
          }
        }
      }
      this.dispose();
    })();
    return this.shuttingDown;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.connection) {
      this.connection.unsubscribe();
      this.connection.closedHandled = true;
      this.connection = undefined;
    }
    const abandoned = this.turnCoordinator.abandonActiveTurn();
    if (abandoned?.promptSent) {
      const items = this.state.items.map(item => item.id === abandoned.userItemId && item.type === 'user' &&
        item.status === 'sending' ? { ...item, status: 'interrupted' as const } : item);
      this.finalizeAbandonedHistory(abandoned, items);
    }
    this.clearHistoryTimer();
    this.historyTurn = undefined;
    this.operationGate.invalidate();
    const approvals = this.cancelPendingWhere(() => true, 'shutdown');
    this.state = { ...this.state, approvals };
    this.invalidateInFlightOps();
    this.wakeCheckpointIoWaiters();
    this.flushCheckpointIoDrainWaiters();
  }
}
