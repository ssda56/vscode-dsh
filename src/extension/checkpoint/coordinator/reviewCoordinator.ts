/**
 * Review coordinator (P3.5.4).
 *
 * Owns checkpoint review actions (accept, per-file keep/review, clear/cleanup and diff target
 * resolution) and the application of the review queue projections. It never imports the
 * controller, never writes SessionState and never broadcasts: every state commit, unchanged
 * receipt, operation token, local-I/O barrier ticket and queue replacement goes through the
 * narrow ReviewCoordinatorHost. There is no second lock, queue, counter or registry here.
 */
import { isCheckpointTurnId } from '../../../shared/messages.js';
import type { CheckpointReviewView, Locale } from '../../../shared/messages.js';
import { redactedErrorSummary } from '../../session/errors.js';
import type {
  CheckpointClearDriverView, CheckpointCommitMeta, CheckpointCoordinatorState,
  CheckpointOperationToken, ReviewCoordinatorHost,
} from './host.js';
import {
  advanceReviewQueue as advanceReviewQueueProjection,
  canActOnCheckpointReview,
  clearReviewSettling as clearReviewSettlingProjection,
  enqueueReview as enqueueReviewProjection,
  isCheckpointDiffTargetCurrent as isCheckpointDiffTargetCurrentProjection,
  projectReview as projectReviewProjection,
  releaseReviewBusy as releaseReviewBusyProjection,
  resolveCheckpointDiffTarget as resolveCheckpointDiffTargetProjection,
  restoreReviewProjection as restoreReviewProjectionPure,
  setLocaleReviewProjection,
  syncReviewQueue,
  type QueuedReview,
} from './reviewQueueProjection.js';

export interface CheckpointClearIntent {
  type?: string;
  turnId?: string;
  operationId?: string;
  revision?: number;
}

interface ClearOperation {
  readonly token: CheckpointOperationToken;
  readonly operationId: string;
  /** Only caller-supplied IDs are echoed on unchanged receipts. */
  readonly requestedOp: string | undefined;
  readonly driver: CheckpointClearDriverView;
  /** Absent only for global cleanup of accepted snapshots. */
  readonly target: { turnId: string; view: CheckpointReviewView } | undefined;
}

/**
 * Coordinates review actions over one narrow host. Every validation order, early receipt and
 * zero-side-effect path mirrors the controller's previous implementation; only the host may
 * mutate state, mint/release tokens, touch the shared barrier or replace the single queue.
 */
export class ReviewCoordinator {
  constructor(private readonly host: ReviewCoordinatorHost) {}

  // ---- Review actions ----

  /**
   * Accepts a review whose manifest the user could see. A pending restart review is rejected
   * before confirmation/token/queue work: only explicit recover + displayed reconcile can make it
   * acceptable. All rejected paths emit the unchanged receipt with the request operationId, if any.
   */
  async acceptCheckpointTurn(input: unknown): Promise<void> {
    const parsed = parseCheckpointIntent(
      input, ['type', 'turnId', 'operationId', 'revision'], false, true, 'checkpoint/acceptTurn',
    );
    const operationId = parsed?.operationId ??
      (isPlainRecord(input) && typeof input.operationId === 'string' ? input.operationId : undefined);
    if (!parsed || !operationId || this.host.hasSeenOperation(operationId) ||
        !this.canActOnCheckpointReview(parsed.turnId, parsed.revision)) {
      this.receipt(operationId); return;
    }
    const driver = this.host.getReviewDriver();
    if (!driver) { this.receipt(operationId); return; }
    const cp = this.host.readCoordinatorState().checkpoint!;
    // Pending has no sealed manifest to accept: zero confirmation, zero marker, zero queue advance.
    if (cp.recovery === 'pending') { this.receipt(operationId); return; }
    const token = this.host.beginCheckpointOperation(operationId);
    {
      const next = { ...cp, busy: true };
      this.syncReviewView(next);
      this.host.commit({ checkpoint: next }, { operationId });
    }
    // A broadcast subscriber may have reset/disposed/replaced the connection during the busy commit.
    if (!this.host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
      this.host.releaseCheckpointOperation(token); this.receipt(operationId); return;
    }
    try {
      if (!driver.markAccepted) throw new Error('checkpoint driver cannot persist review acceptance');
      await this.host.trackCheckpointLocalIo(() => driver.markAccepted!(cp.turnId));
      if (!this.host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
        this.host.releaseCheckpointOperation(token); this.receipt(operationId); return;
      }
      this.host.releaseCheckpointOperation(token);
      this.advanceReviewQueue({ operationId });
    } catch (error) {
      this.host.logCheckpointFailure('accept', error);
      this.host.releaseCheckpointOperation(token);
      // A stale generation/op token must never overwrite a newer review with this failure.
      if (this.host.canCommitCheckpointFailure(token, cp.turnId, false)) {
        const current = this.host.readCoordinatorState().checkpoint!;
        const next = { ...current, busy: false, revision: current.revision + 1, error: redactedErrorSummary(error) };
        this.syncReviewView(next);
        this.host.commit({ checkpoint: next }, { operationId });
      } else {
        this.receipt(operationId);
      }
    }
  }

  /** Marks one change as reviewed or kept without any filesystem side effect. */
  reviewCheckpointFile(input: unknown): void { this.setCheckpointFileReview(input, 'acknowledged'); }

  keepCheckpointFile(input: unknown): void { this.setCheckpointFileReview(input, 'kept'); }

  private setCheckpointFileReview(input: unknown, nextState: 'acknowledged' | 'kept'): void {
    const parsed = parseCheckpointIntent(
      input, ['type', 'turnId', 'fileId', 'operationId', 'revision'], true, true,
      nextState === 'acknowledged' ? 'checkpoint/reviewFile' : 'checkpoint/keepFile',
    );
    const operationId = parsed?.operationId ??
      (isPlainRecord(input) && typeof input.operationId === 'string' ? input.operationId : undefined);
    if (!parsed || !operationId || this.host.hasSeenOperation(operationId) ||
        !this.canActOnCheckpointReview(parsed.turnId, parsed.revision)) {
      this.receipt(operationId); return;
    }
    const cp = this.host.readCoordinatorState().checkpoint!;
    if (!cp.changes.some(c => c.fileId === parsed.fileId)) {
      this.receipt(operationId); return;
    }
    this.host.registerOperation(operationId);
    const changes = cp.changes.map(c => c.fileId === parsed.fileId ? { ...c, reviewState: nextState } : c);
    const next = { ...cp, changes, revision: cp.revision + 1 };
    this.syncReviewView(next);
    this.host.commit({ checkpoint: next }, { operationId });
  }

  // ---- Diff target resolution ----

  /** Revalidates a native diff against the current review instance and file, not its revision. */
  isCheckpointDiffTargetCurrent(turnId: string, fileId: string): boolean {
    const state = this.host.readCoordinatorState();
    return isCheckpointDiffTargetCurrentProjection({
      disposed: state.disposed, shuttingDown: state.shuttingDown, turnState: state.turnState,
      checkpoint: state.checkpoint, turnId, fileId,
    });
  }

  /** Strictly validates and returns host-only coordinates for opening a native frozen diff. */
  resolveCheckpointDiffTarget(input: unknown): { turnId: string; fileId: string } | undefined {
    const state = this.host.readCoordinatorState();
    return resolveCheckpointDiffTargetProjection(input, {
      disposed: state.disposed, shuttingDown: state.shuttingDown, turnState: state.turnState,
      checkpoint: state.checkpoint,
    });
  }

  // ---- Clear / cleanup ----

  /**
   * Safe snapshot cleanup. A pending restart review is rejected before confirmation or delete,
   * explicit targets must be the current review, and the no-target accepted cleanup requires
   * revision 0 plus an empty queue/projection. The delete + prune/clear sequence holds one shared
   * local-I/O ticket for its whole duration.
   */
  async clearCheckpoint(input?: CheckpointClearIntent): Promise<void> {
    const record = this.parseClearIntent(input);
    if (!record) return;
    const operation = this.beginClear(record);
    if (!operation) return;
    const { target, token, operationId, requestedOp } = operation;

    if (target) {
      const next = { ...target.view, busy: true };
      this.syncReviewView(next);
      this.host.commit({ checkpoint: next });
      // A subscriber can invalidate the operation synchronously during the busy commit.
      if (this.releaseStaleClear(operation)) return;
    }

    try {
      let confirmedForce = false;
      if (target) {
        const confirmed = await this.host.confirmClear(target.turnId);
        if (this.releaseStaleClear(operation)) return;
        if (!confirmed) {
          this.host.releaseCheckpointOperation(token);
          this.host.clearCheckpointBusyState(target.turnId, target.view.revision, requestedOp ?? operationId);
          return;
        }
        confirmedForce = true;
      }
      await this.runClearIo(operation, confirmedForce);
      this.finishClear(operation);
    } catch (error) {
      this.failClear(operation, error);
    }
  }

  /** Validate before allocating an ID. Unknown keys or a wrong type suppress the ID echo. */
  private parseClearIntent(input: unknown): Record<string, unknown> | undefined {
    const record: Record<string, unknown> = isPlainRecord(input) ? input : {};
    if (!onlyAllowedKeys(record, ['type', 'turnId', 'operationId', 'revision'])) {
      this.host.receipt(); return undefined;
    }
    if (record.type !== undefined && record.type !== 'checkpoint/clear') { this.host.receipt(); return undefined; }
    if (record.turnId !== undefined && !isCheckpointTurnId(record.turnId)) {
      this.receipt(isOperationId(record.operationId) ? record.operationId : undefined); return undefined;
    }
    if (record.operationId !== undefined && !isOperationId(record.operationId)) {
      this.receipt(undefined); return undefined;
    }
    if (!('revision' in record) || !isNonNegativeCounter(record.revision)) {
      this.receipt(isOperationId(record.operationId) ? record.operationId : undefined); return undefined;
    }
    return record;
  }

  private availableClearDriver(operationId: string): CheckpointClearDriverView | undefined {
    const state = this.host.readCoordinatorState();
    if (state.disposed || state.shuttingDown || state.checkpointOpInFlight || this.host.hasSettlingCheckpointIo() ||
        !isOperationId(operationId) || this.host.hasSeenOperation(operationId)) {
      return undefined;
    }
    const driver = this.host.getClearDriver();
    return driver?.deleteTurn ? driver : undefined;
  }

  private canClearTarget(
    state: CheckpointCoordinatorState, record: Record<string, unknown>,
    targetTurnId: string | undefined, requestedOp: string | undefined,
  ): boolean {
    if (targetTurnId === undefined) {
      return record.revision === 0 && this.host.readReviewQueue().length === 0 &&
        !state.checkpoint && !state.discoveryOpInFlight;
    }
    // Pending recovery has no sealed manifest to delete. A review requires its own request ID.
    return state.turnState === 'review' && state.checkpoint?.turnId === targetTurnId &&
      state.checkpoint.recovery !== 'pending' && !state.checkpoint.busy && !state.discoveryOpInFlight &&
      record.revision === state.checkpoint.revision && !!requestedOp;
  }

  private beginClear(record: Record<string, unknown>): ClearOperation | undefined {
    const requestedOp = typeof record.operationId === 'string' ? record.operationId : undefined;
    const operationId = requestedOp ?? this.host.createOperationId();
    const driver = this.availableClearDriver(operationId);
    if (!driver) { this.receipt(requestedOp); return undefined; }

    const state = this.host.readCoordinatorState();
    const targetTurnId = (typeof record.turnId === 'string' ? record.turnId : undefined) ??
      (state.turnState === 'review' ? state.checkpoint?.turnId : undefined);
    if (!this.canClearTarget(state, record, targetTurnId, requestedOp)) {
      this.receipt(requestedOp); return undefined;
    }

    const token = this.host.beginCheckpointOperation(operationId);
    const target = targetTurnId === undefined ? undefined : { turnId: targetTurnId, view: state.checkpoint! };
    return { token, operationId, requestedOp, driver, target };
  }

  private releaseStaleClear({ target, token, requestedOp }: ClearOperation): boolean {
    if (!target || this.host.isCheckpointOperationCurrent(token, target.turnId, target.view.revision)) return false;
    this.host.releaseCheckpointOperation(token);
    this.receipt(requestedOp);
    return true;
  }

  private runClearIo({ driver, target }: ClearOperation, confirmedForce: boolean): Promise<void> {
    // availableClearDriver requires deleteTurn even for global cleanup.
    const deleteTurn = driver.deleteTurn!;
    // Delete + prune/clear is one mutating local sequence: one barrier ticket spans all calls.
    return this.host.trackCheckpointLocalIo(async () => {
      if (target) {
        await deleteTurn(target.turnId, { force: confirmedForce });
        try {
          await driver.pruneUnreferencedBlobs?.();
        } catch (pruneError) {
          // The manifest is already gone; never roll back or delete again after a prune failure.
          // Keep the legacy label distinct from a general clear failure.
          this.host.logCheckpointFailure('prune after clear', pruneError);
        }
      } else if (driver.clearAcceptedTurns) {
        await driver.clearAcceptedTurns();
      } else {
        await driver.pruneUnreferencedBlobs?.();
      }
    });
  }

  private finishClear({ token, requestedOp, operationId, target }: ClearOperation): void {
    this.host.releaseCheckpointOperation(token);
    // Legacy post-sequence guard: only disposed/generation/opToken. It deliberately does not
    // recheck shutdown, in-flight ownership, turn state, review instance or revision.
    if (!this.host.isCheckpointOperationTokenCurrent(token)) { this.receipt(requestedOp); return; }
    if (target) {
      this.advanceReviewQueue({ operationId });
    } else if (this.host.readCoordinatorState().checkpoint) {
      const current = this.host.readCoordinatorState().checkpoint!;
      const next = { ...current, busy: false };
      this.syncReviewView(next);
      this.host.commit({ checkpoint: next }, { operationId });
    } else {
      this.receipt(requestedOp);
      this.host.maybeAutoCreate();
    }
  }

  private failClear({ token, requestedOp, operationId, target }: ClearOperation, error: unknown): void {
    this.host.logCheckpointFailure('clear', error);
    this.host.releaseCheckpointOperation(token);
    const current = this.host.readCoordinatorState().checkpoint;
    if (this.host.canCommitCheckpointFailure(token, current?.turnId ?? target?.turnId ?? '', false)) {
      const live = this.host.readCoordinatorState().checkpoint!;
      const failedPendingTarget = target !== undefined && live.turnId === target.turnId;
      const next = {
        ...live, busy: false,
        revision: failedPendingTarget ? live.revision + 1 : live.revision,
        ...(failedPendingTarget ? { error: redactedErrorSummary(error) } : {}),
      };
      this.syncReviewView(next);
      this.host.commit({ checkpoint: next }, { operationId });
    } else {
      this.receipt(requestedOp);
    }
  }

  // ---- Review queue ownership (single host-owned queue, pure projections only) ----

  /** Keeps the internal queue's copy of the projected review identical to the state projection. */
  syncReviewView(view: CheckpointReviewView): void {
    const state = this.host.readCoordinatorState();
    const queue = this.host.readReviewQueue();
    this.host.replaceReviewQueue(syncReviewQueue(queue, view, state.connectionRoot ?? ''));
  }

  /** Appends one review without de-duplicating (mirrors the controller's enqueueReview). */
  enqueueReview(item: QueuedReview): void {
    this.host.replaceReviewQueue(enqueueReviewProjection(this.host.readReviewQueue(), item));
  }

  /** Upserts a view, records its scope and commits the review projection. */
  projectReview(view: CheckpointReviewView, meta?: CheckpointCommitMeta): void {
    const state = this.host.readCoordinatorState();
    const projection = projectReviewProjection(this.host.readReviewQueue(), view, state.connectionRoot ?? '');
    this.host.replaceReviewQueue(projection.queue);
    this.host.setReviewScope(projection.reviewScope);
    this.host.commit(projection.patch, meta);
  }

  /**
   * Removes the head after an authoritative marker/delete succeeded, projects the next review or
   * returns to idle, and runs auto-new only when the queue actually became empty.
   */
  advanceReviewQueue(meta?: CheckpointCommitMeta): void {
    const state = this.host.readCoordinatorState();
    const projection = advanceReviewQueueProjection(
      this.host.readReviewQueue(), state.locale, state.environmentRestricted,
    );
    this.host.replaceReviewQueue(projection.queue);
    this.host.setReviewScope(projection.reviewScope);
    this.host.commit(projection.patch, meta);
    if (projection.autoCreate) this.host.maybeAutoCreate();
  }

  /** Shows the saved head after restricted/disconnect only when it belongs to the current root. */
  restoreReviewProjection(root: string): void {
    const state = this.host.readCoordinatorState();
    const projection = restoreReviewProjectionPure({
      queue: this.host.readReviewQueue(), checkpoint: state.checkpoint, locale: state.locale, root,
      caseInsensitive: process.platform === 'win32',
    });
    if (!projection) return;
    this.host.replaceReviewQueue(projection.queue);
    this.host.setReviewScope(projection.reviewScope);
    this.host.commit(projection.patch);
  }

  /** Removes the settling flag once the shared local checkpoint I/O barrier is empty. */
  clearReviewSettling(): void {
    const state = this.host.readCoordinatorState();
    const queue = this.host.readReviewQueue();
    const projection = clearReviewSettlingProjection({
      queue, checkpoint: state.checkpoint,
      hasSettlingCheckpointIo: this.host.hasSettlingCheckpointIo(),
      fallbackRoot: state.connectionRoot ?? '',
    });
    if (projection.queue !== queue) this.host.replaceReviewQueue(projection.queue);
    if (projection.checkpoint) this.host.commit({ checkpoint: projection.checkpoint });
  }

  /**
   * Releases the ephemeral busy flag on the supplied projection and every queued review, marking
   * settling while the shared barrier is still non-zero. Returns the normalized checkpoint so
   * the controller can include it in its own broader transition; this method never commits.
   */
  releaseReviewBusy(checkpoint: CheckpointReviewView | undefined): CheckpointReviewView | undefined {
    const state = this.host.readCoordinatorState();
    const queue = this.host.readReviewQueue();
    const projection = releaseReviewBusyProjection({
      checkpoint, queue, hasSettlingCheckpointIo: this.host.hasSettlingCheckpointIo(),
      fallbackRoot: state.connectionRoot ?? '',
    });
    if (projection.queue !== queue) this.host.replaceReviewQueue(projection.queue);
    return projection.checkpoint;
  }

  /**
   * Relocalizes every queued review and the projected review for a controller-level locale switch.
   * Returns the relocalized checkpoint (if any) for the controller to commit together with its
   * locale field; the queue is updated in place via the host and no state is written here.
   */
  prepareLocale(locale: Locale): CheckpointReviewView | undefined {
    const state = this.host.readCoordinatorState();
    const projection = setLocaleReviewProjection({
      queue: this.host.readReviewQueue(), checkpoint: state.checkpoint, locale,
      fallbackRoot: state.connectionRoot ?? '',
    });
    this.host.replaceReviewQueue(projection.queue);
    return projection.checkpoint;
  }

  // ---- Narrow helpers ----

  private receipt(operationId?: string): void {
    this.host.receipt(operationId !== undefined ? { operationId } : undefined);
  }

  private canActOnCheckpointReview(turnId: string, revision: number): boolean {
    const state = this.host.readCoordinatorState();
    return canActOnCheckpointReview({
      disposed: state.disposed, shuttingDown: state.shuttingDown, turnState: state.turnState,
      checkpoint: state.checkpoint, checkpointOpInFlight: state.checkpointOpInFlight,
      hasSettlingCheckpointIo: this.host.hasSettlingCheckpointIo(), turnId, revision,
    });
  }
}

function parseCheckpointIntent(
  input: unknown,
  allowedKeys: readonly string[],
  requireFile: boolean,
  requireOperation: boolean,
  expectedType?: string,
): { turnId: string; fileId?: string; operationId?: string; revision: number } | null {
  if (!isPlainRecord(input) || !onlyAllowedKeys(input, allowedKeys)) return null;
  if (expectedType !== undefined && input.type !== undefined && input.type !== expectedType) return null;
  if (!isCheckpointTurnId(input.turnId)) return null;
  if (requireFile && !isOperationId(input.fileId)) return null;
  if (requireOperation && !isOperationId(input.operationId)) return null;
  if (input.operationId !== undefined && !isOperationId(input.operationId)) return null;
  if (!('revision' in input) || !isNonNegativeCounter(input.revision)) return null;
  return {
    turnId: input.turnId,
    ...(requireFile || input.fileId !== undefined ? { fileId: input.fileId as string } : {}),
    ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
    revision: input.revision,
  };
}

function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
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
