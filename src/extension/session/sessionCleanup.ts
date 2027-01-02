import type { HistoryClearResult } from '../history/historyTypes.js';
import type { SessionCheckpoints } from './sessionCheckpoints.js';
import {
  isOperationId, isPlainRecord, type AcceptedClearObservation, type AcceptedSnapshotClearOutcome,
  type HistoryClearOutcome, type SessionControllerOptions, type SessionHost,
} from './sessionContracts.js';
import type { SessionHistory } from './sessionHistory.js';

function onlyAllowedKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.indexOf(key) !== -1);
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

/** Separate confirmation tokens: clearing local history never clears accepted snapshots. */
export class SessionCleanup {
  /** Independent clear-entry ownership; never uses the checkpoint operation gate. */
  private historyClearOpToken = 0;
  private historyClearPending?: string;
  /** Accepted-snapshot clear owner while its host modal is open (before the coordinator registers it). */
  private acceptedClearOpToken = 0;
  private acceptedClearPending?: string;
  private acceptedClearObservation?: AcceptedClearObservation;

  constructor(
    private readonly host: SessionHost,
    private readonly history: SessionHistory,
    private readonly checkpoints: SessionCheckpoints,
    private readonly confirmHistoryClear: SessionControllerOptions['confirmHistoryClear'],
    private readonly confirmClearAccepted: SessionControllerOptions['confirmClearAccepted'],
  ) {}

  private stopped(): boolean { return this.host.disposed || this.host.shuttingDown; }

  get observation(): AcceptedClearObservation | undefined { return this.acceptedClearObservation; }

  isPending(id: string): boolean {
    return this.historyClearPending === id || this.acceptedClearPending === id;
  }

  invalidate(): void {
    this.historyClearOpToken += 1;
    this.historyClearPending = undefined;
    this.acceptedClearOpToken += 1;
    this.acceptedClearPending = undefined;
    this.acceptedClearObservation = undefined;
  }

  /** True while a live turn may still write/hold the displayed conversation. */
  private hasActiveTurnForHistoryClear(): boolean {
    return this.host.hasActiveTurn() || this.host.state.activeTurnId !== undefined ||
      this.host.state.turnState === 'preparing' || this.host.state.turnState === 'running' ||
      this.host.state.turnState === 'cancelling' || this.host.state.turnState === 'settling';
  }

  /** Derived gate for the independent local-history clear entry (refused during a live turn). */
  canClearHistoryNow(): boolean {
    return !this.stopped() && this.history.enabled && !this.hasActiveTurnForHistoryClear();
  }

  /**
   * True when this host can ever clear accepted snapshots: a driver with both clear methods and
   * persistent checkpoint storage. Transient review/busy blockers deliberately stay host-gated.
   */
  canClearAcceptedSnapshotsNow(): boolean {
    if (this.stopped()) return false;
    return this.acceptedSnapshotClearAvailable();
  }

  /** Only a missing driver, missing clear methods, or a driver without persistent storage is unavailable. */
  private acceptedSnapshotClearAvailable(): boolean {
    const driver = this.checkpoints.checkpointDriver;
    if (!driver || typeof driver.deleteTurn !== 'function' ||
        typeof driver.clearAcceptedTurns !== 'function') {
      return false;
    }
    // Production CheckpointService exposes isStorageAvailable; lightweight test drivers may omit it.
    return (driver as { isStorageAvailable?: unknown }).isStorageAvailable !== false;
  }

  private clearOperation(input: unknown, type: 'history/clear' | 'checkpoint/clearAccepted'): string | undefined {
    const operationId = decodeSingleOperationIntent(input, type);
    if (!operationId) {
      const requested = requestedOperationId(input);
      if (requested) this.host.receipt(undefined, requested);
      return undefined;
    }
    if (this.host.operationGate.hasSeen(operationId)) {
      this.host.receipt(undefined, operationId);
      return undefined;
    }
    return operationId;
  }

  /**
   * Deletes only this workspace's extension-owned local chat history through the narrow history
   * port. It never invokes CheckpointService or DSH RPC. A live turn refuses the entry; if the
   * controller becomes busy while the host modal/port is in flight, deletion still completes but
   * the displayed conversation is kept and the returned result says so. Display clearing checks
   * idle, review queue, projected review and checkpoint/discovery operation gates again after I/O.
   */
  async clearHistory(input: unknown): Promise<HistoryClearOutcome> {
    const operationId = this.clearOperation(input, 'history/clear');
    if (!operationId) return { status: 'rejected' };
    if (this.historyClearPending !== undefined) {
      this.host.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'busy' };
    }
    if (this.stopped() || !this.history.enabled) {
      this.host.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'disabled' };
    }
    // Stated rule: refuse a clear submitted during a live turn; after confirmation a turn that
    // started meanwhile follows the preserve-display path without being interrupted.
    if (this.hasActiveTurnForHistoryClear()) {
      this.host.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'turn-active' };
    }
    const confirmer = this.confirmHistoryClear;
    if (!confirmer) {
      this.host.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'confirmation-unavailable' };
    }

    this.host.operationGate.register(operationId);
    const token = ++this.historyClearOpToken;
    this.historyClearPending = operationId;
    try {
      let confirmed = false;
      try {
        confirmed = (await confirmer()) === true;
      } catch {
        this.host.log('[history] HISTORY_CLEAR_FAILED');
        return { status: 'failed', code: 'HISTORY_CLEAR_FAILED' };
      }
      if (!this.isHistoryClearCurrent(token, operationId)) return { status: 'stale' };
      if (!confirmed) return { status: 'cancelled' };
      if (!this.history.enabled) {
        this.host.receipt(undefined, operationId);
        return { status: 'blocked', reason: 'disabled' };
      }

      const cleared = await this.history.runQueuedHistoryClear();
      if (!this.isHistoryClearCurrent(token, operationId)) return { status: 'stale' };
      return this.applyHistoryClear(operationId, cleared);
    } finally {
      if (this.historyClearOpToken === token && this.historyClearPending === operationId) {
        this.historyClearPending = undefined;
      }
    }
  }

  private applyHistoryClear(operationId: string, cleared: HistoryClearResult): HistoryClearOutcome {
    if (cleared.status !== 'cleared') {
      const code = this.history.historyErrorCode(cleared.code);
      this.host.log(`[history] ${code}`);
      this.host.receipt(undefined, operationId);
      return { status: 'failed', code };
    }
    // A load that was already in flight must not re-apply records deleted by this clear.
    this.history.invalidateLoads();
    const displayCleared = this.historyDisplayIsIdle();
    if (displayCleared) {
      this.history.discardTurn();
      this.host.commit({
        items: [],
        history: { coverage: 'none' },
        historyUnavailable: true,
      }, { operationId });
    } else {
      this.host.receipt(undefined, operationId);
    }
    return {
      status: 'cleared', displayCleared,
      deletedSessions: cleared.deletedSessions, deletedTurns: cleared.deletedTurns,
    };
  }

  private isHistoryClearCurrent(token: number, operationId: string): boolean {
    return !this.stopped() && this.historyClearOpToken === token &&
      this.historyClearPending === operationId;
  }

  private hasCheckpointWork(): boolean {
    return this.host.operationGate.inFlight || this.checkpoints.hasSettlingCheckpointIo() || this.checkpoints.discovering;
  }

  /** Idle enough to erase the displayed conversation without interrupting a DSH flow. */
  private historyDisplayIsIdle(): boolean {
    if (this.stopped()) return false;
    if (this.host.state.turnState !== 'idle' || this.host.state.activeTurnId !== undefined) return false;
    if (this.host.hasActiveTurn()) return false;
    if (this.host.state.checkpoint || this.checkpoints.hasReviews) return false;
    if (this.hasCheckpointWork()) return false;
    if (this.checkpoints.waitingForDiscovery) return false;
    if (this.host.sessionBusy || this.host.state.configPending) return false;
    if (this.host.state.sessionState === 'creating' || this.host.state.sessionState === 'resuming') return false;
    if (this.host.state.approvals.some(approval => approval.status === 'pending')) return false;
    return true;
  }

  /**
   * Independent accepted-snapshot cleanup. Its only delete path is the existing ReviewCoordinator
   * no-target global-cleanup form (revision 0, non-force). Pending reviews and an in-flight
   * checkpoint/discovery operation are rejected before any host modal; local history is untouched.
   */
  async clearAcceptedSnapshots(input: unknown): Promise<AcceptedSnapshotClearOutcome> {
    const operationId = this.clearOperation(input, 'checkpoint/clearAccepted');
    if (!operationId) return { status: 'rejected' };
    if (this.acceptedClearPending !== undefined) {
      this.host.receipt(undefined, operationId);
      return { status: 'blocked', reason: 'busy' };
    }
    const initialBlocker = this.acceptedSnapshotClearBlocker();
    if (initialBlocker) {
      this.host.receipt(undefined, operationId);
      return { status: 'blocked', reason: initialBlocker };
    }
    const confirmer = this.confirmClearAccepted;
    if (!confirmer) {
      this.host.receipt(undefined, operationId);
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
        this.host.log('[checkpoint] accepted snapshot clear confirmation failed');
        return { status: 'failed' };
      }
      if (!this.isAcceptedClearCurrent(token, operationId)) return { status: 'stale' };
      if (!confirmed) return { status: 'cancelled' };
      const blocker = this.acceptedSnapshotClearBlocker();
      if (blocker) {
        this.host.receipt(undefined, operationId);
        return { status: 'blocked', reason: blocker };
      }

      observation = {
        operationId, started: false, succeeded: false, failed: false, deletedTurns: 0,
      };
      this.acceptedClearObservation = observation;
      try {
        await this.checkpoints.reviewCoordinator.clearCheckpoint({
          type: 'checkpoint/clear', operationId, revision: 0,
        });
      } finally {
        if (this.acceptedClearObservation === observation) this.acceptedClearObservation = undefined;
      }
      if (!this.isAcceptedClearCurrent(token, operationId)) return { status: 'stale' };
      return this.acceptedClearResult(observation);
    } finally {
      if (this.acceptedClearOpToken === token && this.acceptedClearPending === operationId) {
        this.acceptedClearPending = undefined;
      }
    }
  }

  private acceptedClearResult(observation: AcceptedClearObservation): AcceptedSnapshotClearOutcome {
    if (observation.failed) return { status: 'failed' };
    if (observation.succeeded) {
      return { status: 'cleared', deletedTurns: observation.deletedTurns };
    }
    return { status: 'blocked', reason: this.acceptedSnapshotClearBlocker() ?? 'busy' };
  }

  private acceptedSnapshotClearBlocker():
    'pending-review' | 'busy' | 'unavailable' | undefined {
    if (this.stopped()) return 'busy';
    if (this.host.state.checkpoint || this.host.state.turnState === 'review' || this.checkpoints.hasReviews) {
      return 'pending-review';
    }
    if (this.hasCheckpointWork()) {
      return 'busy';
    }
    if (!this.acceptedSnapshotClearAvailable()) return 'unavailable';
    return undefined;
  }

  private isAcceptedClearCurrent(token: number, operationId: string): boolean {
    return !this.stopped() && this.acceptedClearOpToken === token &&
      this.acceptedClearPending === operationId;
  }
}
