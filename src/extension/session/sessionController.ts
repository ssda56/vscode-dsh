import { randomUUID } from 'node:crypto';
import type {
  AgentEvent, AgentSession, ConfigOption, PermissionDecision, PermissionDecider, PermissionDeciderOutcome, PermissionRequest,
} from '../../protocol/agentClient.js';
import type {
  ActiveEditorContext, ApprovalCancelReason, ApprovalRequestState, ContextChip, EnvStatus, ExtToWebviewMessage, Locale,
  SessionError, SessionState, TurnState, WebviewToExtMessage,
} from '../../shared/messages.js';
import { hasReliableApprovalSummary } from '../../shared/messages.js';
import type { CheckpointOperationToken } from '../checkpoint/coordinator/host.js';
import type { QueuedReview } from '../checkpoint/coordinator/reviewQueueProjection.js';
import type { RestoreHostState } from '../checkpoint/restore.js';
import type { CheckpointTurnDriver } from '../checkpoint/service.js';
import { reduceAgentEvent } from './agentEventReducer.js';
import { ApprovalManager, MAX_STATE_APPROVALS, type PendingApproval } from './approvalManager.js';
import { MAX_DRAFT_CHIPS, normalizeContextChip, normalizeRelativePath, sameContextChip } from './contextChips.js';
import { redactedErrorSummary } from './errors.js';
import { OperationGate } from './operationGate.js';
import { MAX_SESSION_ID_CHARS, SessionCatalog } from './sessionCatalog.js';
import { SessionCheckpoints } from './sessionCheckpoints.js';
import { SessionCleanup } from './sessionCleanup.js';
import {
  isOperationId, type AcceptedSnapshotClearOutcome, type BoundConnection, type CheckpointDiscoveryResult,
  type HistoryClearOutcome, type RuntimeConnection, type SessionControllerOptions, type SessionHost,
} from './sessionContracts.js';
import { NOOP_SESSION_HISTORY, SessionHistory } from './sessionHistory.js';
import { TurnCoordinator } from './turnCoordinator.js';
import type { TurnCoordinatorHost, TurnLogFlow } from './turnHost.js';

export type {
  AcceptedSnapshotClearOutcome, CheckpointDiscoveryResult, CheckpointFileIntent, CheckpointTurnIntent,
  HistoryClearOutcome, RuntimeConnection, SessionControllerOptions,
} from './sessionContracts.js';

function sameChips(a: readonly ContextChip[], b: readonly ContextChip[]): boolean {
  return a.length === b.length && a.every((chip, i) => sameContextChip(chip, b[i]!));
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
  /** Reviews still awaiting explicit accept/clear. The head equals state.checkpoint when visible. */
  private readonly reviewQueue: QueuedReview[] = [];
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
  private readonly now: () => number;
  private readonly catalog: SessionCatalog;
  private readonly history: SessionHistory;
  private readonly checkpoints: SessionCheckpoints;
  private readonly cleanup: SessionCleanup;
  private shuttingDown?: Promise<void>;
  private disposed = false;
  private viewCount: number;
  private readonly approvalManager: ApprovalManager;

  /** Ready-to-inject PermissionDecider bound to this controller (safe to pass unbound). */
  readonly permissionDecider: PermissionDecider = (request, signal) =>
    this.handlePermissionRequest(request, signal);

  constructor(locale: Locale, private readonly broadcast: (message: ExtToWebviewMessage) => void,
    options: SessionControllerOptions = {}) {
    this.createId = options.createId ?? randomUUID;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 2000;
    this.log = options.log ?? (() => {});
    const host = this.createSessionHost();
    this.checkpoints = new SessionCheckpoints(host, this.reviewQueue, {
      createId: () => this.createId(),
      isActiveOperation: id => this.isActiveOperation(id),
      beginCheckpointOperation: operationId => this.beginCheckpointOperation(operationId),
      releaseCheckpointOperation: token => this.releaseCheckpointOperation(token),
      maybeAutoCreate: () => this.maybeAutoCreate(),
      getCheckpointRestoreState: () => this.getCheckpointRestoreState(),
      acceptedClearObservation: () => this.cleanup.observation,
    }, options);
    const confirmHistoryClear = options.confirmHistoryClear ? options.confirmHistoryClear : undefined;
    const confirmClearAccepted = options.confirmClearAccepted ? options.confirmClearAccepted : undefined;
    const history = options.history ?? options.historyStore ?? NOOP_SESSION_HISTORY;
    this.now = options.now ?? Date.now;
    this.catalog = new SessionCatalog(host, history, () => this.readyConnection());
    this.history = new SessionHistory(host, history, this.catalog, () => this.nowIso(), options.historyDebounceMs);
    this.cleanup = new SessionCleanup(host, this.history, this.checkpoints, confirmHistoryClear, confirmClearAccepted);
    this.viewCount = Number.isSafeInteger(options.initialViewCount) && (options.initialViewCount ?? 1) >= 0
      ? Math.floor(options.initialViewCount!) : 1;
    this.state = {
      version: 0, envRevision: 0, draftEpoch: 0, locale, env: { state: 'checking' }, auth: 'unknown',
      draft: { text: '', chips: [], draftRevision: 0 }, connectionId: null, sessionState: 'none',
      canResume: false, historyUnavailable: false, sessionList: { status: 'idle', items: [] },
      history: { coverage: 'none' }, canSwitch: false, canClearHistory: false,
      canClearAcceptedSnapshots: this.cleanup.canClearAcceptedSnapshotsNow(),
      turnState: 'idle', config: [], configRevision: 0, configPending: false, items: [], approvals: [], error: null,
    };
    this.approvalManager = new ApprovalManager({
      currentApprovals: () => this.state.approvals,
      onAbortSettled: change => { this.commit({ approvals: change.approvals }); },
    });
    this.turnCoordinator = new TurnCoordinator(this.createTurnCoordinatorHost());
    // Activation-time bounded pruning; queued behind nothing and allowed to fail quietly.
    this.history.prune();
  }

  private createSessionHost(): SessionHost {
    const controller = this;
    return {
      get state() { return controller.state; },
      get connection() { return controller.connection; },
      get disposed() { return controller.disposed; },
      get shuttingDown() { return controller.shuttingDown !== undefined; },
      get sessionToken() { return controller.sessionToken; },
      get sessionBusy() { return controller.sessionOpBusy !== null; },
      operationGate: this.operationGate,
      hasActiveTurn: () => !!this.turnCoordinator.currentTurn(),
      commit: (patch, meta) => this.commit(patch, meta),
      receipt: (editId, operationId) => this.receipt(editId, operationId),
      log: message => this.log(message),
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
        discoveryOpInFlight: this.checkpoints.discovering,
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
      hasSettlingCheckpointIo: () => this.checkpoints.hasSettlingCheckpointIo(),
      commit: (patch, meta) => this.commit({ ...patch }, meta),
      receipt: meta => this.receipt(undefined, meta?.operationId),
      hasSeenOperation: operationId => this.operationGate.hasSeen(operationId),
      registerOperation: operationId => this.registerOperation(operationId),
      advanceCheckpointGeneration: () => this.advanceCheckpointGeneration(),
      trackLocalIo: run => this.checkpoints.trackCheckpointLocalIo(run),
      onLocalIoDrained: callback => this.checkpoints.onLocalIoDrained(callback),
      getCheckpointDriver: () => this.checkpoints.turnDriver(),
      cancelApprovalsForTurn: (turnId, reason) =>
        this.cancelPendingWhere(entry => entry.turnId === turnId, reason),
      onPromptDispatched: (turnId, sessionId, userItemId) =>
        this.history.onPromptDispatched(turnId, sessionId, userItemId),
      onTurnSettled: (turnId, sessionId, outcome, delivery) =>
        this.history.onTurnSettled(turnId, sessionId, outcome, delivery),
      setReviewScope: scope => { this.checkpoints.reviewScope = scope; },
      readReviewScope: () => this.checkpoints.reviewScope,
      enqueueReview: item => this.checkpoints.reviewCoordinator.enqueueReview(item),
      projectReview: (view, meta) => this.checkpoints.reviewCoordinator.projectReview(view, meta),
      maybeAutoCreate: () => this.maybeAutoCreate(),
      createTurnId: () => this.createId(),
      logTurnFailure: (flow, error) => this.logTurnFailure(flow, error),
    };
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
    next.canClearHistory = this.cleanup.canClearHistoryNow();
    next.canClearAcceptedSnapshots = this.cleanup.canClearAcceptedSnapshotsNow();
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

  /**
   * Creates the first session for a fresh connection at most once. Reviews, the recovery
   * queue and any in-flight checkpoint/discovery operation suppress both the registration
   * and the create; a later successful accept/clear retries through this same method.
   */
  private maybeAutoCreate(): void {
    if (this.disposed || this.shuttingDown || !this.connection) return;
    if (this.state.env.state !== 'ready' || this.state.sessionState !== 'none' || this.state.sessionId) return;
    if (this.state.turnState !== 'idle' || this.state.checkpoint || this.turnCoordinator.currentTurn()) return;
    if (this.reviewQueue.length > 0 || this.checkpoints.discovering || this.checkpoints.waitingForDiscovery ||
        this.operationGate.inFlight || this.checkpoints.hasSettlingCheckpointIo() ||
        this.sessionOpBusy !== null || this.state.configPending) return;
    const connection = this.connection;
    if (this.autoNewConnections.has(connection.connectionId)) return;
    this.autoNewConnections.add(connection.connectionId);
    const id = ('auto-' + connection.connectionId.replace(/[^a-zA-Z0-9_-]/g, '')).slice(0, 64) || 'auto-session-new';
    void this.createSession(id);
  }

  /** Mints the single checkpoint operation token and registers its owner. */
  private beginCheckpointOperation(operationId: string): CheckpointOperationToken {
    return this.operationGate.begin(operationId);
  }

  /** Releases only the operation that still owns the single checkpoint token. */
  private releaseCheckpointOperation(token: CheckpointOperationToken): void {
    this.operationGate.release(token);
  }

  private registerOperation(operationId: string): void {
    this.operationGate.register(operationId);
  }

  private isActiveOperation(id: string): boolean {
    return this.turnCoordinator.currentTurn()?.operationId === id ||
      this.operationGate.isActive(id) ||
      this.cleanup.isPending(id) ||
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
    const checkpoint = this.checkpoints.reviewCoordinator.prepareLocale(locale);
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
      const checkpoint = this.checkpoints.releaseReviewBusy(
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
      this.checkpoints.reviewCoordinator.restoreReviewProjection(connection.root);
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
    const checkpoint = this.checkpoints.releaseReviewBusy(detached ? detached.checkpoint : this.state.checkpoint);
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
    if (connection) this.checkpoints.reviewCoordinator.restoreReviewProjection(connection.root);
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
    this.catalog.invalidate();
    // Workspace-scoped clear confirmations/results are stale after any session invalidation.
    this.cleanup.invalidate();
    // The gate advances the checkpoint generation and operation token together and clears the
    // in-flight owner; a leaving/replaced connection invalidates any in-flight review operation.
    this.operationGate.invalidate();
    // A leaving/replaced connection also invalidates any in-flight discovery scan. Its late
    // callbacks must be token-stale, never blocking a retry.
    this.checkpoints.invalidateDiscovery();
    this.sessionOpBusy = null;
    this.configOpId = undefined;
    // A boot discovery waiting behind the local-I/O barrier is superseded by this invalidation.
    this.checkpoints.wakeCheckpointIoWaiters();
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
    checkpoint = this.checkpoints.releaseReviewBusy(checkpoint);
    const approvals = this.cancelPendingWhere(() => true, 'disconnected');
    const hasSession = typeof this.state.sessionId === 'string' && this.state.sessionId.length > 0;
    const sessionState = hasSession && this.hadReadySession ? 'resume_available' as const :
      this.state.sessionState === 'ready' ? 'none' as const : this.state.sessionState;
    // A prompt that was actually dispatched and is still in flight ends as interrupted.
    this.history.finalizeAbandonedHistory(turn, items);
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
        this.history.finalizeAbandonedHistory(abandoned, items);
      }
      this.invalidateInFlightOps();
    }
    // The old session projection ends here: never let a late debounce write or bind survive.
    this.history.reset();
    this.operationGate.invalidate();
    this.checkpoints.reset();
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
      !this.checkpoints.hasSettlingCheckpointIo() &&
      this.sessionOpBusy === null && this.state.sessionState !== 'creating' && this.state.sessionState !== 'resuming' &&
      this.state.turnState !== 'review' && !this.state.checkpoint && this.reviewQueue.length === 0 &&
      !this.checkpoints.discovering && !this.state.configPending;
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

  private nowIso(): string {
    try {
      const now = this.now();
      return new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  /** Local-only rename/pin; accepted only for the current session or a listed session. */
  updateSessionMetadata(msg: Extract<WebviewToExtMessage, { type: 'session/rename' | 'session/pin' }>): Promise<void> {
    return this.catalog.updateSessionMetadata(msg);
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
      this.checkpoints.reviewScope = undefined;
      this.history.bindHistorySession(created.sessionId);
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
      this.checkpoints.reviewScope = undefined;
      const resumedId = resumed.sessionId || targetId;
      this.history.bindHistorySession(resumedId);
      this.commit({
        sessionState: 'ready', sessionId: resumedId, config: resumed.configOptions,
        // Resume never replays DSH history; the display comes only from the local record, if any.
        items: [], approvals: [], plan: undefined, usage: undefined, historyUnavailable: true,
        history: { coverage: 'none' }, turnState: 'idle', activeTurnId: undefined, checkpoint: undefined, auth: 'unknown', error: null,
      }, { operationId });
      try { await this.history.loadLocalHistoryFor(resumedId, sessionToken, conn); } catch { this.log('[history] HISTORY_IO'); }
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

  listSessions(operationId: string, cursor?: string): Promise<void> {
    return this.catalog.listSessions(operationId, cursor);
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
    this.checkpoints.reviewScope = undefined;
    this.history.bindHistorySession(sessionId);
    this.commit({
      sessionState: 'ready', sessionId, config: resumed.configOptions.slice(),
      items: [], approvals: [], plan: undefined, usage: undefined,
      historyUnavailable: true, history: { coverage: 'none' },
      turnState: 'idle', activeTurnId: undefined, checkpoint: undefined, auth: 'unknown', error: closeError,
    }, { operationId });
    try { await this.history.loadLocalHistoryFor(sessionId, sessionToken, conn); } catch { this.log('[history] HISTORY_IO'); }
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
      this.state.checkpoint || this.reviewQueue.length > 0 || this.checkpoints.discovering || this.operationGate.inFlight) {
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
  get checkpointTurnDriver(): CheckpointTurnDriver | undefined { return this.checkpoints.checkpointDriver; }

  /**
   * Host-awaited, read-only discovery of persisted unaccepted turns when a process enters a
   * workspace root. It never scans the workspace, writes terminal markers, reconciles, deletes
   * or prunes. Results are ordered stably by baseline.createdAt and remain queued until an
   * explicit accept/clear persists successfully. A repeated call for the same root is a cache
   * hit only while the internal queue still belongs to that root and matches the projection;
   * it returns applied or superseded explicitly and never claims an invalidated scan succeeded.
   */
  async discoverCheckpointReviews(workspaceRoot: string): Promise<CheckpointDiscoveryResult> {
    return this.checkpoints.recoveryCoordinator.discoverCheckpointReviews(workspaceRoot);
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
    return this.checkpoints.reviewCoordinator.isCheckpointDiffTargetCurrent(turnId, fileId);
  }

  /** Validates and returns host-only coordinates for opening a native frozen diff. */
  resolveCheckpointDiffTarget(input: unknown): { turnId: string; fileId: string } | undefined {
    return this.checkpoints.reviewCoordinator.resolveCheckpointDiffTarget(input);
  }

  /**
   * Accept ends a review whose manifest the user could see: records the engine review marker
   * (no workspace writes, no after-hash check). recovery === 'pending' is rejected before any
   * confirmation or write; recover must first seal and display a reconcile.
   */
  async acceptCheckpointTurn(input: unknown): Promise<void> {
    return this.checkpoints.reviewCoordinator.acceptCheckpointTurn(input);
  }

  acceptTurn(input: unknown): Promise<void> { return this.acceptCheckpointTurn(input); }
  acceptCheckpoint(input: unknown): Promise<void> { return this.acceptCheckpointTurn(input); }

  /**
   * Explicitly materializes a restart-discovered, unreconciled turn after host confirmation.
   * It only applies to recovery === 'pending', re-reads the store first and never repeats a
   * reconcile another window already committed. Resulting non-empty reviews are 'generated'.
   */
  async recoverCheckpointTurn(input: unknown): Promise<void> {
    return this.checkpoints.recoveryCoordinator.recoverCheckpointTurn(input);
  }

  recoverTurn(input: unknown): Promise<void> { return this.recoverCheckpointTurn(input); }
  checkpointRecoverTurn(input: unknown): Promise<void> { return this.recoverCheckpointTurn(input); }

  async restoreCheckpointTurn(input: unknown): Promise<void> {
    return this.checkpoints.recoveryCoordinator.restoreCheckpointTurn(input);
  }

  async restoreCheckpointFile(input: unknown): Promise<void> {
    return this.checkpoints.recoveryCoordinator.restoreCheckpointFile(input);
  }

  revertTurn(input: unknown): Promise<void> { return this.restoreCheckpointTurn(input); }
  revertFile(input: unknown): Promise<void> { return this.restoreCheckpointFile(input); }
  restoreTurn(input: unknown): Promise<void> { return this.restoreCheckpointTurn(input); }
  restoreFile(input: unknown): Promise<void> { return this.restoreCheckpointFile(input); }

  /** Marks a change's provenance as reviewed (no filesystem side effects). */
  reviewCheckpointFile(input: unknown): void {
    this.checkpoints.reviewCoordinator.reviewCheckpointFile(input);
  }

  /** Marks current content as kept for a change (no filesystem side effects, not restored). */
  keepCheckpointFile(input: unknown): void {
    this.checkpoints.reviewCoordinator.keepCheckpointFile(input);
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
    return this.checkpoints.reviewCoordinator.clearCheckpoint(input);
  }

  // ---- P4 independent local-data cleanup entries ----

  clearHistory(input: unknown): Promise<HistoryClearOutcome> {
    return this.cleanup.clearHistory(input);
  }

  clearAcceptedSnapshots(input: unknown): Promise<AcceptedSnapshotClearOutcome> {
    return this.cleanup.clearAcceptedSnapshots(input);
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
    this.history.stampHistoryItemTimes(nextItems, currentTurn.turnId);
    this.turnCoordinator.setDraftHandled(currentTurn.turnId, reduction.draftHandled);
    this.commit({ ...reduction.patch });
    this.history.onItemsCommitted(currentTurn.turnId, toolChanged, persistableChange);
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
            this.history.finalizeAbandonedHistory(abandoned, items);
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
      this.history.finalizeAbandonedHistory(abandoned, items);
    }
    this.history.discardTurn();
    this.operationGate.invalidate();
    const approvals = this.cancelPendingWhere(() => true, 'shutdown');
    this.state = { ...this.state, approvals };
    this.invalidateInFlightOps();
    this.checkpoints.wakeCheckpointIoWaiters();
    this.checkpoints.flushCheckpointIoDrainWaiters();
  }
}
