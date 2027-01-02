import type { CheckpointReviewView, CheckpointScopeView } from '../../shared/messages.js';
import type {
  CheckpointCoordinatorHostBase, CheckpointDiscoveryAttemptToken, CheckpointDiscoveryToken,
  CheckpointDiscoveryWaitToken, CheckpointFailureFlow, CheckpointOperationToken,
  RecoveryCoordinatorHost, ReviewCoordinatorHost,
} from '../checkpoint/coordinator/host.js';
import { RecoveryCoordinator } from '../checkpoint/coordinator/recoveryCoordinator.js';
import { ReviewCoordinator } from '../checkpoint/coordinator/reviewCoordinator.js';
import {
  checkpointRootKey,
  isCheckpointDiscoveryCurrent as isCheckpointDiscoveryCurrentProjection,
  isCheckpointOpCurrent as isCheckpointOpCurrentProjection,
  reviewQueueConsistentWithRoot as reviewQueueConsistentWithRootProjection,
  type QueuedReview,
} from '../checkpoint/coordinator/reviewQueueProjection.js';
import type { CheckpointTurnDriver } from '../checkpoint/service.js';
import type { DirtyDocumentAdapter, RestoreHostState } from '../checkpoint/restore.js';
import { redactedErrorSummary } from './errors.js';
import type { AcceptedClearObservation, SessionControllerOptions, SessionHost } from './sessionContracts.js';
import type { TurnCheckpointDriver } from './turnHost.js';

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

interface CheckpointCallbacks {
  createId(): string;
  isActiveOperation(id: string): boolean;
  beginCheckpointOperation(operationId: string): CheckpointOperationToken;
  releaseCheckpointOperation(token: CheckpointOperationToken): void;
  maybeAutoCreate(): void;
  getCheckpointRestoreState(): RestoreHostState;
  acceptedClearObservation(): AcceptedClearObservation | undefined;
}

/** One review queue and one I/O barrier shared by turn, recovery and review operations. */
export class SessionCheckpoints {
  readonly checkpointDriver?: CheckpointTurnDriver;
  private readonly dirtyDocumentAdapter?: DirtyDocumentAdapter;
  private readonly confirmCheckpointClear?: (turnId: string) => boolean | Promise<boolean>;
  private readonly confirmCheckpointRecovery?: (
    action: 'reconcile' | 'accept' | 'clear', turnId: string,
  ) => boolean | Promise<boolean>;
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
  reviewScope?: CheckpointScopeView;
  private discoveryOpInFlight = false;
  private discoveryToken = 0;
  /** Root of the discovery attempt currently awaiting I/O (guards same-root cache hits). */
  private discoveryOpRootKey?: string;
  /** Root whose persisted reviews currently own the queue (undefined before first discovery). */
  private discoveredRootKey?: string;
  readonly reviewCoordinator: ReviewCoordinator;
  readonly recoveryCoordinator: RecoveryCoordinator;

  constructor(
    private readonly host: SessionHost,
    private readonly reviewQueue: QueuedReview[],
    private readonly callbacks: CheckpointCallbacks,
    options: SessionControllerOptions,
  ) {
    this.checkpointDriver = options.checkpoint ?? options.checkpoints ?? options.checkpointDriver;
    if (options.dirtyDocumentAdapter) this.dirtyDocumentAdapter = options.dirtyDocumentAdapter;
    if (options.confirmCheckpointClear) this.confirmCheckpointClear = options.confirmCheckpointClear;
    if (options.confirmCheckpointRecovery) this.confirmCheckpointRecovery = options.confirmCheckpointRecovery;
    this.reviewCoordinator = new ReviewCoordinator(this.createReviewCoordinatorHost());
    this.recoveryCoordinator = new RecoveryCoordinator(this.createRecoveryCoordinatorHost());
  }

  get hasReviews(): boolean { return this.reviewQueue.length > 0; }
  get discovering(): boolean { return this.discoveryOpInFlight; }
  get waitingForDiscovery(): boolean { return this.discoveryWaiters > 0; }

  invalidateDiscovery(): void {
    this.discoveryToken += 1;
    this.discoveryOpInFlight = false;
    this.discoveryOpRootKey = undefined;
  }

  reset(): void {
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
    if (this.host.state.checkpoint) this.syncReviewView(this.host.state.checkpoint);
    this.releaseReviewBusy(undefined);
  }

  onLocalIoDrained(callback: () => void): void {
    // Real barrier drain only: reset/dispose may flush this waiter without releasing I/O.
    if (this.localCheckpointIo > 0) this.checkpointIoDrainWaiters.push(callback);
    else callback();
  }

  turnDriver(): TurnCheckpointDriver | undefined {
    const driver = this.checkpointDriver;
    return driver ? bindDriverView(driver, [
      'createBaseline', 'reconcile', 'markPromptSent', 'markAccepted',
    ]) as TurnCheckpointDriver : undefined;
  }

  /** Narrow common host view; the controller remains the sole writer and broadcaster. */
  private createCheckpointCoordinatorBaseHost(): CheckpointCoordinatorHostBase {
    return {
      readCoordinatorState: () => ({
        disposed: this.host.disposed,
        shuttingDown: this.host.shuttingDown,
        locale: this.host.state.locale,
        turnState: this.host.state.turnState,
        checkpoint: this.host.state.checkpoint,
        environmentRestricted: this.host.state.env.state === 'restricted',
        connectionRoot: this.host.connection?.root,
        checkpointOpInFlight: this.host.operationGate.inFlight,
        discoveryOpInFlight: this.discoveryOpInFlight,
      }),
      hasSettlingCheckpointIo: () => this.hasSettlingCheckpointIo(),
      commit: (patch, meta) => this.host.commit({ ...patch }, meta),
      receipt: meta => this.host.receipt(undefined, meta?.operationId),
      hasSeenOperation: operationId => this.host.operationGate.hasSeen(operationId),
      isOperationActive: operationId => this.callbacks.isActiveOperation(operationId),
      registerOperation: operationId => this.host.operationGate.register(operationId),
      beginCheckpointOperation: this.callbacks.beginCheckpointOperation,
      isCheckpointOperationCurrent: (token, turnId, revision) =>
        isCheckpointOpCurrentProjection({
          disposed: this.host.disposed, shuttingDown: this.host.shuttingDown,
          generation: token.generation, opToken: token.opToken,
          currentGeneration: this.host.operationGate.generation, currentOpToken: this.host.operationGate.opToken,
          checkpointOpInFlight: this.host.operationGate.inFlight, turnState: this.host.state.turnState,
          checkpoint: this.host.state.checkpoint, turnId, revision,
        }),
      isCheckpointOperationTokenCurrent: token =>
        !this.host.disposed && this.host.operationGate.generation === token.generation &&
        this.host.operationGate.opToken === token.opToken,
      canCommitCheckpointFailure: (token, turnId, requireReviewTurnState) =>
        this.canCommitCheckpointFailure(token, turnId, requireReviewTurnState),
      releaseCheckpointOperation: this.callbacks.releaseCheckpointOperation,
      beginCheckpointLocalIo: () => this.beginCheckpointLocalIo(),
      trackCheckpointLocalIo: run => this.trackCheckpointLocalIo(run),
      waitForCheckpointIoDrain: () => this.waitForCheckpointIoDrain(),
      clearCheckpointBusyState: (turnId, revision, operationId) =>
        this.clearCheckpointBusyState(turnId, revision, operationId),
      readReviewQueue: () => this.reviewQueue.slice(),
      replaceReviewQueue: queue => this.replaceReviewQueue(queue),
      setReviewScope: scope => { this.reviewScope = scope; },
      maybeAutoCreate: () => this.callbacks.maybeAutoCreate(),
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
            const observation = this.callbacks.acceptedClearObservation();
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
      createOperationId: () => this.callbacks.createId(),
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
        hostState: { getState: () => this.callbacks.getCheckpointRestoreState() },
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

  /** Failure-commit guard preserving the old per-flow disposed/generation/turn checks. */
  private canCommitCheckpointFailure(
    token: CheckpointOperationToken,
    turnId: string,
    requireReviewTurnState: boolean,
  ): boolean {
    return !this.host.disposed && this.host.operationGate.generation === token.generation &&
      this.host.operationGate.opToken === token.opToken && this.host.state.checkpoint?.turnId === turnId &&
      (!requireReviewTurnState || this.host.state.turnState === 'review');
  }

  /** Clears an explicitly declined/cancelled review busy flag without bumping its revision. */
  private clearCheckpointBusyState(turnId: string, revision: number, operationId: string): void {
    const current = this.host.state.checkpoint;
    if (!this.host.disposed && current?.turnId === turnId && current.revision === revision && current.busy) {
      const next = { ...current, busy: false };
      this.syncReviewView(next);
      this.host.commit({ checkpoint: next }, { operationId });
    } else {
      this.host.receipt(undefined, operationId);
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
    return this.discoveryOpInFlight || this.host.operationGate.inFlight || this.host.hasActiveTurn() ||
      this.host.sessionBusy ||
      (this.host.state.turnState !== 'idle' && this.host.state.turnState !== 'review' && this.host.state.turnState !== 'interrupted');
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
      disposed: this.host.disposed, shuttingDown: this.host.shuttingDown,
    });
  }

  private finishCheckpointDiscovery(token: CheckpointDiscoveryAttemptToken): void {
    if (token.token === this.discoveryToken) {
      this.discoveryOpInFlight = false;
      this.discoveryOpRootKey = undefined;
    }
  }

  private logCheckpointFailure(flow: CheckpointFailureFlow, error: unknown): void {
    this.host.log(`[checkpoint] ${flow} failed: ${redactedErrorSummary(error)}`);
  }

  /** Keeps the internal queue's copy of the projected review identical to SessionState.checkpoint. */
  private syncReviewView(view: CheckpointReviewView): void {
    this.reviewCoordinator.syncReviewView(view);
  }

  /** Shows the saved head after restricted/disconnect only when it belongs to the current root. */
  private restoreReviewProjection(root: string): void {
    this.reviewCoordinator.restoreReviewProjection(root);
  }

  /** True while already-dispatched local checkpoint I/O has not actually settled. */
  hasSettlingCheckpointIo(): boolean {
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
      if (this.host.disposed) return;
      this.clearReviewSettling();
      if (this.discoveryWaiters === 0) this.callbacks.maybeAutoCreate();
    };
  }

  /** Awaits a local checkpoint I/O call without swallowing its result or error. */
  trackCheckpointLocalIo<T>(run: () => T | Promise<T>): Promise<T> {
    const release = this.beginCheckpointLocalIo();
    try {
      return Promise.resolve(run()).finally(release);
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  wakeCheckpointIoWaiters(): void {
    for (const wake of this.checkpointIoWaiters.splice(0)) wake();
  }

  flushCheckpointIoDrainWaiters(): void {
    for (const drained of this.checkpointIoDrainWaiters.splice(0)) drained();
  }

  /** Resolves when the last dispatched local checkpoint I/O settles, or on reset/dispose. */
  private waitForCheckpointIoDrain(): Promise<void> {
    if (this.localCheckpointIo === 0 || this.host.disposed) return Promise.resolve();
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
  releaseReviewBusy(checkpoint: CheckpointReviewView | undefined): CheckpointReviewView | undefined {
    return this.reviewCoordinator.releaseReviewBusy(checkpoint);
  }

  /** True when the queue still belongs to one root and the pooled projection matches its head. */
  private reviewQueueConsistentWithRoot(key: string): boolean {
    return reviewQueueConsistentWithRootProjection({
      queue: this.reviewQueue, checkpoint: this.host.state.checkpoint, turnState: this.host.state.turnState,
      discoveryOpInFlight: this.discoveryOpInFlight, discoveryOpRootKey: this.discoveryOpRootKey,
      rootKey: key, caseInsensitive: process.platform === 'win32',
    });
  }

  /** Host gate for explicit recovery; only 'reconcile' is requested. Never auto-confirmed. */
  private async confirmRecoveryAction(action: 'reconcile' | 'accept' | 'clear', turnId: string): Promise<boolean> {
    const confirmer = this.confirmCheckpointRecovery;
    if (!confirmer) return false;
    try {
      return (await confirmer(action, turnId)) === true;
    } catch (error) {
      this.host.log(`[checkpoint] recovery confirmation failed: ${redactedErrorSummary(error)}`);
      return false;
    }
  }
}
