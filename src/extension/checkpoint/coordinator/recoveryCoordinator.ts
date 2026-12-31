/**
 * Checkpoint recovery and startup discovery coordinator (P3.5.4).
 *
 * Owns three flows that were previously embedded in SessionController:
 *  - read-only startup discovery of persisted reviews (`discoverCheckpointReviews`),
 *  - the explicit recoverTurn flow for a restart-discovered pending review, and
 *  - the explicit turn/file restore flow.
 *
 * This module never imports the controller, never writes SessionState and never broadcasts.
 * Operation tokens, the single operation registry, the single local-I/O barrier, the single
 * review queue (and its scope memory), the discovery token/cache and the one commit/receipt
 * path are all obtained exclusively through the narrow RecoveryCoordinatorHost methods.
 * Every re-check before an await and immediately before a commit is preserved from the
 * controller implementation.
 */
import { isCheckpointTurnId } from '../../../shared/messages.js';
import type { CheckpointChangeView, CheckpointReviewView } from '../../../shared/messages.js';
import type { CheckpointRecoveryCandidate } from '../service.js';
import type { ReconciledManifest } from '../types.js';
import { redactedErrorSummary } from '../../session/errors.js';
import type {
  CheckpointCommitMeta,
  CheckpointCoordinatorState,
  CheckpointOperationToken,
  CheckpointRecoveryDriverView,
  CheckpointRecoveryReadDriverView,
  RecoveryCoordinatorHost,
} from './host.js';
import { buildRecoveryReview } from './reviewProjection.js';
import {
  advanceReviewQueue,
  buildReviewQueueFromCandidates,
  canActOnCheckpointReview,
  projectDiscoveredReviewQueue,
  projectReview,
  reviewWorkspaceRoot,
  syncReviewQueue,
} from './reviewQueueProjection.js';
import { mapRestoreResult } from './restoreResultProjection.js';

/** Explicit result of host-awaited checkpoint discovery; only applied may cache/start. */
export interface CheckpointDiscoveryResult {
  applied: boolean;
  superseded: boolean;
}

export const CHECKPOINT_DISCOVERY_APPLIED: CheckpointDiscoveryResult = Object.freeze({
  applied: true, superseded: false,
});

export const CHECKPOINT_DISCOVERY_SUPERSEDED: CheckpointDiscoveryResult = Object.freeze({
  applied: false, superseded: true,
});

interface ParsedCheckpointIntent {
  turnId: string;
  fileId?: string;
  operationId?: string;
  revision: number;
}

/** Strict validation of one checkpoint intent; mirrors the controller's allow-list parser. */
function parseCheckpointIntent(
  input: unknown,
  allowedKeys: readonly string[],
  requireFile: boolean,
  requireOperation: boolean,
  expectedType?: string,
): ParsedCheckpointIntent | null {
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

function rawOperationId(input: unknown): string | undefined {
  return isPlainRecord(input) && typeof input.operationId === 'string' ? input.operationId : undefined;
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

function isMissingCheckpointError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'BASELINE_NOT_FOUND';
}

/**
 * Recovery/discovery coordinator. Construction takes the narrow recovery host only, so this
 * module cannot reach SessionState, the broadcast function or any controller-private state.
 */
export class RecoveryCoordinator {
  constructor(private readonly host: RecoveryCoordinatorHost) {}

  /**
   * Host-awaited, read-only discovery of persisted unaccepted turns when a process enters a
   * workspace root. It never scans the workspace, writes markers, reconciles, deletes or prunes.
   * Only an explicitly applied attempt caches the root, commits a projection and runs auto-new;
   * superseded attempts return `{ applied: false, superseded: true }` with no state/cache/start
   * effect and never report failure (including a late scan rejection).
   */
  async discoverCheckpointReviews(workspaceRoot: string): Promise<CheckpointDiscoveryResult> {
    const host = this.host;
    const driver = host.getDiscoveryDriver();
    if (!driver) return CHECKPOINT_DISCOVERY_APPLIED;
    if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
      throw new Error('checkpoint discovery requires a workspace root');
    }
    let state = host.readCoordinatorState();
    if (state.disposed || state.shuttingDown) throw new Error('session controller is disposed');
    if (host.consumeCheckpointDiscoveryCache(workspaceRoot)) {
      state = host.readCoordinatorState();
      if (!state.environmentRestricted) host.restoreReviewProjection(workspaceRoot);
      host.maybeAutoCreate();
      return CHECKPOINT_DISCOVERY_APPLIED;
    }
    if (host.isCheckpointDiscoveryBlocked()) {
      throw new Error('checkpoint discovery cannot run while a turn or checkpoint operation is active');
    }
    // An invalidated old local checkpoint I/O may still mutate the workspace or durable state.
    // Discovery would replace the review queue/projection, so wait behind the same shared barrier.
    while (host.hasSettlingCheckpointIo()) {
      const waitToken = host.beginCheckpointDiscoveryWait();
      try {
        await host.waitForCheckpointIoDrain();
      } finally {
        host.endCheckpointDiscoveryWait(waitToken);
      }
      // Invalidation/reset/dispose supersedes an awaiting boot scan exactly like a mid-scan one.
      if (!host.isCheckpointDiscoveryCurrent(waitToken)) return CHECKPOINT_DISCOVERY_SUPERSEDED;
      if (host.isCheckpointDiscoveryBlocked()) {
        throw new Error('checkpoint discovery cannot run while a turn or checkpoint operation is active');
      }
    }

    const token = host.beginCheckpointDiscovery(workspaceRoot);
    const stale = (): boolean => !host.isCheckpointDiscoveryCurrent(token);
    const superseded = (): CheckpointDiscoveryResult => {
      // Only the attempt that still owns the flags may clear them; a reset/root change already
      // started a newer scan and must not be released or overwritten by this late result.
      host.finishCheckpointDiscovery(token);
      return CHECKPOINT_DISCOVERY_SUPERSEDED;
    };
    try {
      const raw = driver.listRecoveryCandidates
        ? await driver.listRecoveryCandidates({ workspaceRoot })
        : [];
      if (!Array.isArray(raw)) throw new Error('recovery discovery returned an invalid result');
      if (stale()) return superseded();
      const locale = host.readCoordinatorState().locale;
      const queued = buildReviewQueueFromCandidates(raw, workspaceRoot, locale);

      // Re-check immediately before touching internal state; validation/build must not have
      // invalidated this attempt (broadcast callbacks can only run on the commit below).
      if (stale()) return superseded();
      host.replaceReviewQueue(queued);
      host.cacheCheckpointDiscoveryRoot(workspaceRoot);
      const restricted = host.readCoordinatorState().environmentRestricted;
      const projection = projectDiscoveredReviewQueue(queued, restricted);
      host.setReviewScope(projection.reviewScope);
      host.commit(projection.patch);
      // The synchronous commit broadcast may have re-entered reset/dispose/root change. In that
      // case this result is void: do not start auto-new and do not leave a cache hit behind. Use
      // the same superseded handling as the pre-commit branches so a shutdown re-entry (which
      // does not advance the discovery token) still releases this attempt's discovery ownership.
      if (stale()) {
        host.clearCheckpointDiscoveryRoot(workspaceRoot);
        return superseded();
      }
      host.finishCheckpointDiscovery(token);
      host.maybeAutoCreate();
      return CHECKPOINT_DISCOVERY_APPLIED;
    } catch (error) {
      // A superseded attempt must not report failure, commit idle or erase a newer cache entry.
      if (!host.isCheckpointDiscoveryCurrent(token)) {
        host.finishCheckpointDiscovery(token);
        return CHECKPOINT_DISCOVERY_SUPERSEDED;
      }
      host.finishCheckpointDiscovery(token);
      host.clearCheckpointDiscoveryRoot(workspaceRoot);
      host.commit({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
      throw error;
    }
  }

  /** Explicitly materializes a restart-discovered pending turn after confirmation and a re-read. */
  async recoverCheckpointTurn(input: unknown): Promise<void> {
    const host = this.host;
    const parsed = parseCheckpointIntent(
      input, ['type', 'turnId', 'operationId', 'revision'], false, true, 'checkpoint/recoverTurn',
    );
    const operationId = parsed?.operationId ?? rawOperationId(input);
    const state = host.readCoordinatorState();
    if (!parsed || !operationId || host.hasSeenOperation(operationId) ||
        !this.canAct(state, parsed.turnId, parsed.revision)) {
      this.receipt(operationId); return;
    }
    const cp = state.checkpoint!;
    // Only a pending, unreconciled review may be recovered; it is never auto-confirmed.
    if (cp.recovery !== 'pending' || cp.reconciled) { this.receipt(operationId); return; }
    const driver = host.getRecoveryDriver();
    if (!driver || !driver.reconcile) { this.receipt(operationId); return; }
    const workspaceRoot = reviewWorkspaceRoot(host.readReviewQueue(), cp.turnId, state.connectionRoot);
    const token = host.beginCheckpointOperation(operationId);
    this.commitReviewView({ ...cp, busy: true }, operationId);
    if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
      host.releaseCheckpointOperation(token); this.receipt(operationId); return;
    }
    try {
      const confirmed = await host.confirmRecovery(cp.turnId);
      if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
        host.releaseCheckpointOperation(token); this.receipt(operationId); return;
      }
      if (!confirmed) {
        host.releaseCheckpointOperation(token);
        host.clearCheckpointBusyState(cp.turnId, cp.revision, operationId);
        return;
      }

      // Re-read authoritative sealed state after confirmation. Never reuse the pending view's
      // empty manifest: another window may already have committed a review.
      let candidate = await this.readRecoveryCandidate(driver, cp.turnId, workspaceRoot);
      if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
        host.releaseCheckpointOperation(token); this.receipt(operationId); return;
      }
      if (!candidate || candidate.accepted) {
        host.releaseCheckpointOperation(token);
        this.advanceReview(operationId);
        return;
      }
      if (candidate.reconcile && candidate.reconcile.changes.length === 0) {
        await this.settleGeneratedEmptyReview(driver, candidate, token, cp.revision, operationId);
        return;
      }
      if (candidate.reconcile) {
        host.releaseCheckpointOperation(token);
        this.projectGeneratedRecovery(candidate, cp.revision, operationId);
        return;
      }

      let manifest: ReconciledManifest;
      try {
        manifest = await host.trackCheckpointLocalIo(() => driver.reconcile!({
          turnId: cp.turnId, workspaceRoot, outcome: 'interrupted', captureSource: 'restart_recovery',
        }));
      } catch (error) {
        // A concurrent window may have won the exclusive reconcile commit. Re-read once so
        // its sealed manifest is shown instead of a misleading local failure.
        if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
          host.releaseCheckpointOperation(token); this.receipt(operationId); return;
        }
        let after: CheckpointRecoveryCandidate | null | undefined;
        try {
          after = await this.readRecoveryCandidate(driver, cp.turnId, workspaceRoot);
        } catch { after = undefined; }
        if (after === undefined || !host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
          if (after !== undefined) {
            host.releaseCheckpointOperation(token); this.receipt(operationId); return;
          }
          throw error;
        }
        if (!after || after.accepted) {
          host.releaseCheckpointOperation(token);
          this.advanceReview(operationId);
          return;
        }
        if (after.reconcile && after.reconcile.changes.length === 0) {
          await this.settleGeneratedEmptyReview(driver, after, token, cp.revision, operationId);
          return;
        }
        if (after.reconcile) {
          host.releaseCheckpointOperation(token);
          this.projectGeneratedRecovery(after, cp.revision, operationId);
          return;
        }
        throw error;
      }
      if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
        host.releaseCheckpointOperation(token); this.receipt(operationId); return;
      }
      candidate = {
        ...candidate, reconcile: manifest, captureSource: manifest.captureSource ?? 'restart_recovery', accepted: false,
      };
      if (manifest.changes.length === 0) {
        await this.settleGeneratedEmptyReview(driver, candidate, token, cp.revision, operationId);
        return;
      }
      host.releaseCheckpointOperation(token);
      this.projectGeneratedRecovery(candidate, cp.revision, operationId);
    } catch (error) {
      host.logCheckpointFailure('recovery', error);
      host.releaseCheckpointOperation(token);
      // A stale generation/op token (disconnect, reset, or a newer operation on a refreshed
      // review) must never overwrite the current review with this operation's failure.
      if (host.canCommitCheckpointFailure(token, cp.turnId, false)) {
        const current = host.readCoordinatorState().checkpoint;
        if (current && current.turnId === cp.turnId) {
          this.commitReviewView({
            ...current, busy: false, revision: current.revision + 1, error: redactedErrorSummary(error),
          }, operationId);
        } else {
          this.receipt(operationId);
        }
      } else {
        this.receipt(operationId);
      }
    }
  }

  async restoreCheckpointTurn(input: unknown): Promise<void> {
    return this.runCheckpointRestore('turn', input);
  }

  async restoreCheckpointFile(input: unknown): Promise<void> {
    return this.runCheckpointRestore('file', input);
  }

  /**
   * Validates the visible review, re-reads sealed state from disk, re-checks every authorization
   * field and only then calls the restore engine under the shared local-I/O barrier. A pending
   * (`reconciled === false`) review is rejected before any confirmation, token or driver call.
   */
  private async runCheckpointRestore(mode: 'file' | 'turn', input: unknown): Promise<void> {
    const host = this.host;
    const allowed = mode === 'file'
      ? ['type', 'turnId', 'fileId', 'operationId', 'revision']
      : ['type', 'turnId', 'operationId', 'revision'];
    const parsed = parseCheckpointIntent(
      input, allowed, mode === 'file', true, mode === 'file' ? 'checkpoint/revertFile' : 'checkpoint/revertTurn',
    );
    const operationId = parsed?.operationId ?? rawOperationId(input);
    const state = host.readCoordinatorState();
    if (!parsed || !operationId || host.hasSeenOperation(operationId) ||
        !this.canAct(state, parsed.turnId, parsed.revision)) {
      this.receipt(operationId); return;
    }
    const cp = state.checkpoint!;
    if (!cp.reconciled) { this.receipt(operationId); return; }
    const restorable = (change: CheckpointChangeView): boolean =>
      change.status === 'ready' && change.recoverable && change.reviewState === 'acknowledged';
    const conflict = (() => {
      const result = cp.lastResult;
      return !!cp.error || (!!result && (result.buckets.failed.length > 0 || result.status === 'failed' ||
        result.status === 'partially_restored'));
    })();
    if (mode === 'file') {
      const target = cp.changes.find(change => change.fileId === parsed.fileId);
      if (!target || !restorable(target)) { this.receipt(operationId); return; }
    } else {
      // Whole-turn restore is authorized only when every change is ready + explicitly reviewed;
      // kept/unreviewed/excluded/unrecoverable or a prior conflict means zero engine calls/writes.
      if (conflict || cp.changes.length === 0 || !cp.changes.every(restorable)) {
        this.receipt(operationId); return;
      }
    }
    const driver = host.getRestoreDriver();
    if (!driver) { this.receipt(operationId); return; }
    const canCall = mode === 'file'
      ? !!(driver.restoreFile || driver.restore)
      : !!(driver.restoreTurn || driver.restore);
    if (!canCall) { this.receipt(operationId); return; }

    const token = host.beginCheckpointOperation(operationId);
    this.commitReviewView({ ...cp, busy: true }, operationId);
    if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
      host.releaseCheckpointOperation(token); this.receipt(operationId); return;
    }
    try {
      // Read the host's sealed reconcile digest from disk and re-check every authorization
      // field after the await; the host never signs provenance on the coordinator's behalf.
      const workspaceRoot = reviewWorkspaceRoot(host.readReviewQueue(), cp.turnId, host.readCoordinatorState().connectionRoot);
      const loaded = await this.readRecoveryCandidate(driver, cp.turnId, workspaceRoot);
      if (!host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision)) {
        host.releaseCheckpointOperation(token); this.receipt(operationId); return;
      }
      if (!loaded || loaded.accepted) throw new Error('checkpoint review is no longer current');
      const manifest = loaded.reconcile;
      if (!manifest || manifest.turnId !== cp.turnId) throw new Error('checkpoint reconcile manifest is missing');
      if (!/^[0-9a-f]{64}$/.test(manifest.digest)) throw new Error('checkpoint reconcile digest is malformed');
      const current = host.readCoordinatorState().checkpoint;
      if (!current) throw new Error('checkpoint review is no longer current');
      const manifestIds = new Set(manifest.changes.map(change => change.fileId));
      const viewIds = new Set(current.changes.map(change => change.fileId));
      if (manifestIds.size !== manifest.changes.length || viewIds.size !== current.changes.length ||
          manifestIds.size !== viewIds.size || [...viewIds].some(id => !manifestIds.has(id))) {
        throw new Error('checkpoint review does not match the sealed manifest');
      }
      // Map every visible change to its sealed record for integrity, but only the explicitly
      // authorized target(s) must be ready + reviewed. A single safe file stays restorable while
      // unrelated files are kept/unreviewed; a whole-turn request authorizes every change.
      const authorizedIds = mode === 'file'
        ? new Set<string>([parsed.fileId!])
        : new Set<string>(current.changes.map(change => change.fileId));
      for (const change of current.changes) {
        const sealed = manifest.changes.find(entry => entry.fileId === change.fileId);
        if (!sealed || sealed.pathKey !== change.pathKey || sealed.status !== change.status ||
            sealed.recoverable !== change.recoverable || sealed.changeType !== change.changeType) {
          throw new Error('checkpoint review changed while preparing restore');
        }
        if (authorizedIds.has(change.fileId) && !restorable(change)) {
          throw new Error('checkpoint change is not authorized for restore');
        }
      }
      const authorized = current.changes.filter(change => authorizedIds.has(change.fileId));
      if (authorized.length === 0 || (mode === 'turn' && authorized.length !== current.changes.length)) {
        throw new Error('checkpoint restore authorization set is incomplete');
      }
      const context = host.buildRestoreContext(cp.turnId, {
        reconcileDigest: manifest.digest,
        fileIds: authorized.map(change => change.fileId),
      });
      const baseReq = {
        turnId: context.turnId, hostState: context.hostState, sourceAck: context.sourceAck,
        ...(context.dirtyDocumentAdapter ? { dirtyDocumentAdapter: context.dirtyDocumentAdapter } : {}),
      };
      const result = await host.trackCheckpointLocalIo(() => (mode === 'file'
        ? (driver.restoreFile
          ? driver.restoreFile({ ...baseReq, fileId: parsed.fileId! })
          : driver.restore!({ ...baseReq, fileId: parsed.fileId! }))
        : (driver.restoreTurn ? driver.restoreTurn(baseReq) : driver.restore!(baseReq))));
      const stillCurrent = host.isCheckpointOperationCurrent(token, cp.turnId, cp.revision);
      host.releaseCheckpointOperation(token);
      if (stillCurrent) {
        const updated = host.readCoordinatorState().checkpoint;
        if (updated) {
          this.commitReviewView({
            ...updated, busy: false, revision: updated.revision + 1,
            lastResult: mapRestoreResult(result, operationId), error: null,
          }, operationId, { turnState: 'review' });
        } else {
          this.receipt(operationId);
        }
      } else {
        this.receipt(operationId);
      }
    } catch (error) {
      host.logCheckpointFailure('restore', error);
      host.releaseCheckpointOperation(token);
      if (host.canCommitCheckpointFailure(token, cp.turnId, true)) {
        const current = host.readCoordinatorState().checkpoint;
        if (current && current.turnId === cp.turnId) {
          this.commitReviewView({
            ...current, busy: false, revision: current.revision + 1, error: redactedErrorSummary(error),
          }, operationId);
        } else {
          this.receipt(operationId);
        }
      } else {
        this.receipt(operationId);
      }
    }
  }

  /** Local alias for the strict live gate; keeps the single host read of settling state. */
  private canAct(state: CheckpointCoordinatorState, turnId: string, revision: number): boolean {
    return canActOnCheckpointReview({
      disposed: state.disposed, shuttingDown: state.shuttingDown, turnState: state.turnState,
      checkpoint: state.checkpoint, checkpointOpInFlight: state.checkpointOpInFlight,
      hasSettlingCheckpointIo: this.host.hasSettlingCheckpointIo(),
      turnId, revision,
    });
  }

  private meta(operationId: string | undefined): CheckpointCommitMeta | undefined {
    return operationId === undefined ? undefined : { operationId };
  }

  private receipt(operationId: string | undefined): void {
    this.host.receipt(this.meta(operationId));
  }

  /** Mirrors syncReviewView through the single controller-owned queue. */
  private syncReviewView(view: CheckpointReviewView): void {
    const host = this.host;
    const state = host.readCoordinatorState();
    host.replaceReviewQueue(syncReviewQueue(host.readReviewQueue(), view, state.connectionRoot ?? ''));
  }

  /** Mirrors a view-only checkpoint commit (busy/result/error) with its queue copy in sync. */
  private commitReviewView(
    view: CheckpointReviewView,
    operationId: string | undefined,
    options: { turnState?: 'review' } = {},
  ): void {
    this.syncReviewView(view);
    this.host.commit({
      checkpoint: view,
      ...(options.turnState === undefined ? {} : { turnState: options.turnState }),
    }, this.meta(operationId));
  }

  /** Mirrors projectReview through the single queue and scope memory. */
  private projectReviewView(view: CheckpointReviewView, operationId: string | undefined): void {
    const host = this.host;
    const state = host.readCoordinatorState();
    const projection = projectReview(host.readReviewQueue(), view, state.connectionRoot ?? '');
    host.replaceReviewQueue(projection.queue);
    host.setReviewScope(projection.reviewScope);
    host.commit(projection.patch, this.meta(operationId));
  }

  /** Mirrors advanceReviewQueue: drop the head only after the authoritative write succeeded. */
  private advanceReview(operationId: string): void {
    const host = this.host;
    const state = host.readCoordinatorState();
    const projection = advanceReviewQueue(host.readReviewQueue(), state.locale, state.environmentRestricted);
    host.replaceReviewQueue(projection.queue);
    host.setReviewScope(projection.reviewScope);
    host.commit(projection.patch, { operationId });
    if (projection.autoCreate) host.maybeAutoCreate();
  }

  /** Mirrors projectGeneratedRecovery: update the matching head/candidate and bump revision. */
  private projectGeneratedRecovery(
    candidate: CheckpointRecoveryCandidate, previousRevision: number, operationId: string,
  ): void {
    const host = this.host;
    const locale = host.readCoordinatorState().locale;
    const revision = Math.min(Number.MAX_SAFE_INTEGER, previousRevision + 1);
    const view = buildRecoveryReview(candidate, locale, revision);
    const queue = host.readReviewQueue();
    const head = queue[0];
    if (head && head.turnId === candidate.turnId) {
      host.replaceReviewQueue([{ ...head, candidate, view }, ...queue.slice(1)]);
    }
    this.projectReviewView(view, operationId);
  }

  /** Empty recovery: persist the no-review terminal marker before removing the queue item. */
  private async settleGeneratedEmptyReview(
    driver: CheckpointRecoveryDriverView,
    candidate: CheckpointRecoveryCandidate,
    token: CheckpointOperationToken,
    previousRevision: number,
    operationId: string,
  ): Promise<void> {
    const host = this.host;
    const revision = Math.min(Number.MAX_SAFE_INTEGER, previousRevision + 1);
    const locale = host.readCoordinatorState().locale;
    const view = { ...buildRecoveryReview(candidate, locale, revision), busy: true };
    const queue = host.readReviewQueue();
    const head = queue[0];
    if (head && head.turnId === candidate.turnId) {
      host.replaceReviewQueue([{ ...head, candidate, view }, ...queue.slice(1)]);
    }
    this.projectReviewView(view, operationId);
    if (!host.isCheckpointOperationCurrent(token, candidate.turnId, revision)) {
      host.releaseCheckpointOperation(token); this.receipt(operationId); return;
    }
    if (!driver.markAccepted) throw new Error('checkpoint driver cannot persist terminal review state');
    await host.trackCheckpointLocalIo(() => driver.markAccepted!(candidate.turnId));
    if (!host.isCheckpointOperationCurrent(token, candidate.turnId, revision)) {
      host.releaseCheckpointOperation(token); this.receipt(operationId); return;
    }
    host.releaseCheckpointOperation(token);
    this.advanceReview(operationId);
  }

  /** Reads authoritative sealed state from disk; never writes, reconciles, accepts or prunes. */
  private async readRecoveryCandidate(
    driver: CheckpointRecoveryReadDriverView, turnId: string, workspaceRoot: string,
  ): Promise<CheckpointRecoveryCandidate | null> {
    let candidate: CheckpointRecoveryCandidate | null;
    if (driver.getRecoveryCandidate) {
      candidate = await driver.getRecoveryCandidate(turnId, { workspaceRoot });
    } else if (driver.loadTurn) {
      try {
        const loaded = await driver.loadTurn(turnId);
        const accepted = driver.isAccepted ? await driver.isAccepted(turnId) : false;
        candidate = {
          turnId,
          baseline: loaded.baseline,
          reconcile: loaded.reconcile,
          captureSource: loaded.reconcile ? loaded.reconcile.captureSource : null,
          accepted,
        };
      } catch (error) {
        if (isMissingCheckpointError(error)) return null;
        throw error;
      }
    } else {
      throw new Error('checkpoint driver cannot re-read persisted review state');
    }
    if (!candidate) return null;
    if (candidate.turnId !== turnId || !candidate.baseline ||
        (candidate.reconcile !== null && candidate.reconcile.turnId !== turnId)) {
      throw new Error('checkpoint recovery state does not match the requested turn');
    }
    return candidate;
  }
}
