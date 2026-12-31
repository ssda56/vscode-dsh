import type {
  CheckpointChangeView,
  CheckpointRecoveryState,
  CheckpointReviewView,
  CheckpointRestoreStatusView,
  TurnState,
  WebviewToExtMessage,
} from '../shared/messages';
import type { Labels } from './i18n';

export type PostCheckpoint = (message: WebviewToExtMessage) => void;

export type ConfirmTarget =
  | { kind: 'revertFile'; fileId: string }
  | { kind: 'revertTurn' }
  | { kind: 'clearTurn' };

export type RevertTurnBlocker =
  | 'notReconciled' | 'noReady' | 'unrecoverable' | 'unreviewed' | 'kept' | 'conflict';

export function createCheckpointOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'cp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** Pre-recovery snapshots omit recovery; only an explicit host marker creates a recovery UI. */
export function checkpointRecoveryState(cp: CheckpointReviewView): CheckpointRecoveryState {
  return cp.recovery === 'pending' || cp.recovery === 'generated' ? cp.recovery : 'none';
}

/**
 * A review whose previous local checkpoint I/O has not settled stays locked after busy is
 * released. Only read-only diff opening bypasses this; every state-changing action waits.
 */
export function isCheckpointSettling(cp: CheckpointReviewView): boolean {
  return cp.settling === true;
}

/** Pending recovery has no sealed manifest until the host explicitly generates one. */
export function canRecoverFromCurrentDisk(cp: CheckpointReviewView): boolean {
  return checkpointRecoveryState(cp) === 'pending' && !cp.reconciled;
}

/** Accept/Clear are unavailable while a pending restart review has no sealed reconcile. */
export function canEndReview(cp: CheckpointReviewView): boolean {
  return checkpointRecoveryState(cp) !== 'pending';
}

/** ChangeBar is exclusively P3: never rendered for P1/P2 idle/running/cancelling/interrupted. */
export function changeBarVisible(turnState: TurnState): boolean {
  return turnState === 'preparing' || turnState === 'settling' || turnState === 'review';
}

export interface FooterPolicy {
  p3Active: boolean;
  turnIdle: boolean;
  draftEditable: boolean;
  showCancel: boolean;
  cancelDisabled: boolean;
  showP3ScopeNotice: boolean;
}

/** Pure composer policy: review/preparing/settling can edit draft (or see scope) but never send. */
export function footerPolicy(turnState: TurnState): FooterPolicy {
  const p3Active = changeBarVisible(turnState);
  return {
    p3Active,
    turnIdle: turnState === 'idle',
    draftEditable: true,
    showCancel: turnState === 'preparing' || turnState === 'running' || turnState === 'cancelling',
    cancelDisabled: turnState === 'cancelling',
    showP3ScopeNotice: p3Active,
  };
}

// ---- Strict ID/revision intent builders (never carry path/uri/hash/force/confirm) ----

export function canOpenDiff(cp: CheckpointReviewView, fileId: string): boolean {
  return checkpointRecoveryState(cp) !== 'pending' && cp.changes.some(change => change.fileId === fileId);
}

export function diffOpenMessage(cp: CheckpointReviewView, fileId: string): WebviewToExtMessage | null {
  if (!canOpenDiff(cp, fileId)) return null;
  return { type: 'diff/open', turnId: cp.turnId, fileId, revision: cp.revision };
}

export function revertFileMessage(cp: CheckpointReviewView, fileId: string, operationId: string): WebviewToExtMessage {
  return { type: 'checkpoint/revertFile', turnId: cp.turnId, fileId, operationId, revision: cp.revision };
}

export function revertTurnMessage(cp: CheckpointReviewView, operationId: string): WebviewToExtMessage {
  return { type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId, revision: cp.revision };
}

export function acceptTurnMessage(cp: CheckpointReviewView, operationId: string): WebviewToExtMessage | null {
  if (!canEndReview(cp)) return null;
  return { type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId, revision: cp.revision };
}

export function reviewFileMessage(cp: CheckpointReviewView, fileId: string, operationId: string): WebviewToExtMessage {
  return { type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId, operationId, revision: cp.revision };
}

export function keepFileMessage(cp: CheckpointReviewView, fileId: string, operationId: string): WebviewToExtMessage {
  return { type: 'checkpoint/keepFile', turnId: cp.turnId, fileId, operationId, revision: cp.revision };
}

export function clearTurnSnapshotsMessage(cp: CheckpointReviewView, operationId: string): WebviewToExtMessage | null {
  if (!canEndReview(cp)) return null;
  return { type: 'checkpoint/clear', turnId: cp.turnId, operationId, revision: cp.revision };
}

export function recoverTurnMessage(cp: CheckpointReviewView, operationId: string): WebviewToExtMessage {
  return { type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId, revision: cp.revision };
}

/** Explicit recovery is only valid for an unreconciled pending restart review. */
export function recoverTurnIntent(cp: CheckpointReviewView, operationId: string): WebviewToExtMessage | null {
  if (cp.busy || isCheckpointSettling(cp) || !canRecoverFromCurrentDisk(cp)) return null;
  return recoverTurnMessage(cp, operationId);
}

// ---- Eligibility & pure confirmation flow ----

function isReadyRecoverable(change: CheckpointChangeView): boolean {
  return change.status === 'ready' && change.recoverable;
}

/** A single file is restorable only after the host has a ready, recoverable, reviewed change. */
export function isFileRestorable(change: CheckpointChangeView): boolean {
  return isReadyRecoverable(change) && change.reviewState === 'acknowledged';
}

/** Mirrors the controller preflight that disables whole-turn restore after a failed attempt. */
export function hasRestoreConflict(cp: CheckpointReviewView): boolean {
  const result = cp.lastResult;
  return !!cp.error || (!!result && (result.buckets.failed.length > 0 ||
    result.status === 'failed' || result.status === 'partially_restored'));
}

export function canRevertFile(cp: CheckpointReviewView, change: CheckpointChangeView): boolean {
  return checkpointRecoveryState(cp) !== 'pending' && cp.reconciled && isFileRestorable(change);
}

/**
 * Positive whole-turn gate: non-empty, sealed, non-pending, every change ready +
 * reviewed, and no prior restore conflict. Kept/unreviewed/excluded changes fail it.
 */
export function canRevertTurn(cp: CheckpointReviewView): boolean {
  return checkpointRecoveryState(cp) !== 'pending' && cp.reconciled && cp.changes.length > 0 &&
    cp.changes.every(isFileRestorable) && !hasRestoreConflict(cp);
}

/**
 * Whole-turn revert is only offered when it cannot silently overwrite files the user
 * chose to keep or has not reviewed, nor include unrecoverable changes (which would
 * block the engine anyway). The host still runs authoritative preflight.
 */
export function revertTurnBlockers(cp: CheckpointReviewView): RevertTurnBlocker[] {
  const out: RevertTurnBlocker[] = [];
  if (!cp.reconciled || checkpointRecoveryState(cp) === 'pending') out.push('notReconciled');
  if (cp.changes.length === 0 || !cp.changes.some(isReadyRecoverable)) out.push('noReady');
  if (cp.changes.some(c => !isReadyRecoverable(c))) out.push('unrecoverable');
  if (cp.changes.some(c => isReadyRecoverable(c) && c.reviewState !== 'acknowledged' && c.reviewState !== 'kept')) {
    out.push('unreviewed');
  }
  if (cp.changes.some(c => c.reviewState === 'kept')) out.push('kept');
  if (hasRestoreConflict(cp)) out.push('conflict');
  // Never let an unknown runtime state pass merely because it matched no known blocker.
  if (!canRevertTurn(cp) && out.length === 0) out.push('noReady');
  return out;
}

export function confirmTargetValid(target: ConfirmTarget | null, cp: CheckpointReviewView): boolean {
  if (!target) return false;
  if (target.kind === 'revertFile') {
    const file = cp.changes.find(c => c.fileId === target.fileId);
    return !!file && canRevertFile(cp, file);
  }
  if (target.kind === 'revertTurn') return canRevertTurn(cp);
  return target.kind === 'clearTurn' && canEndReview(cp);
}

export function confirmIntent(
  target: ConfirmTarget,
  cp: CheckpointReviewView,
  operationId: string,
): WebviewToExtMessage | null {
  if (cp.busy || isCheckpointSettling(cp)) return null;
  if (target.kind === 'revertFile') {
    const file = cp.changes.find(c => c.fileId === target.fileId);
    if (!file || !canRevertFile(cp, file)) return null;
    return revertFileMessage(cp, file.fileId, operationId);
  }
  if (target.kind === 'revertTurn') {
    if (!canRevertTurn(cp)) return null;
    return revertTurnMessage(cp, operationId);
  }
  return canEndReview(cp) ? clearTurnSnapshotsMessage(cp, operationId) : null;
}

/** Executes a confirmed action once: builds strict intent and posts it only when currently valid. */
export function executeConfirmedIntent(
  target: ConfirmTarget,
  cp: CheckpointReviewView,
  operationId: string,
  post: PostCheckpoint,
): boolean {
  const message = confirmIntent(target, cp, operationId);
  if (!message) return false;
  post(message);
  return true;
}

// ---- Local UI state reducer (pure, unit-tested without DOM) ----

export interface ChangeBarLocalState {
  confirmTarget: ConfirmTarget | null;
  confirmTurnId: string | null;
  confirmRevision: number | null;
  confirmRecovery: CheckpointRecoveryState | null;
  pendingOperationId: string | null;
}

export type ChangeBarLocalEvent =
  | { type: 'openConfirm'; target: ConfirmTarget }
  | { type: 'cancelConfirm' }
  | { type: 'posted'; operationId: string }
  | { type: 'snapshot'; turnId: string; revision: number; busy: boolean };

export function initialChangeBarLocalState(
  initial: ConfirmTarget | null = null,
  turnId?: string,
  revision?: number,
  recovery: CheckpointRecoveryState = 'none',
): ChangeBarLocalState {
  // Pending reviews cannot end, so never bind even a stale supplied confirmation to them.
  const bound = initial !== null && turnId !== undefined && revision !== undefined && recovery !== 'pending';
  return {
    confirmTarget: bound ? initial : null,
    confirmTurnId: bound ? turnId! : null,
    confirmRevision: bound ? revision! : null,
    confirmRecovery: bound ? recovery : null,
    pendingOperationId: null,
  };
}

export function changeBarLocalReducer(
  state: ChangeBarLocalState,
  event: ChangeBarLocalEvent,
  cp?: CheckpointReviewView,
): ChangeBarLocalState {
  switch (event.type) {
    case 'openConfirm':
      if (!cp || cp.busy || isCheckpointSettling(cp) || state.pendingOperationId || !confirmTargetValid(event.target, cp)) return state;
      return {
        ...state,
        confirmTarget: event.target,
        confirmTurnId: cp.turnId,
        confirmRevision: cp.revision,
        confirmRecovery: checkpointRecoveryState(cp),
      };
    case 'cancelConfirm':
      return state.confirmTarget === null ? state : { ...state, confirmTarget: null, confirmTurnId: null, confirmRevision: null, confirmRecovery: null };
    case 'posted':
      return {
        confirmTarget: null, confirmTurnId: null, confirmRevision: null, confirmRecovery: null,
        pendingOperationId: event.operationId,
      };
    case 'snapshot':
      // Any new host snapshot closes stale local confirmation and releases the local lock;
      // a fresh confirmation must be opened against the new turn/revision/recovery identity.
      return {
        confirmTarget: null,
        confirmTurnId: null,
        confirmRevision: null,
        confirmRecovery: null,
        pendingOperationId: null,
      };
  }
}

/** A confirmation is executable only against the exact review instance it was opened on. */
export function confirmTargetForReview(state: ChangeBarLocalState, cp: CheckpointReviewView): ConfirmTarget | null {
  if (state.confirmTarget === null || cp.busy || isCheckpointSettling(cp)) return null;
  if (state.confirmTurnId !== cp.turnId || state.confirmRevision !== cp.revision ||
      state.confirmRecovery !== checkpointRecoveryState(cp)) return null;
  return confirmTargetValid(state.confirmTarget, cp) ? state.confirmTarget : null;
}

// ---- Pure display formatting & localization helpers ----

export function formatSignedLines(value: number | null | undefined, sign: '+' | '−'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return (sign === '+' ? '+' : '−') + value;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

export function changeTypeBadge(changeType: CheckpointChangeView['changeType']): string {
  return changeType === 'added' ? 'A' : changeType === 'deleted' ? 'D' : 'M';
}

export function changeTypeLabel(changeType: CheckpointChangeView['changeType'], t: Labels): string {
  return changeType === 'added' ? t.cpKindAdded : changeType === 'deleted' ? t.cpKindDeleted : t.cpKindModified;
}

export function changeStatusLabel(status: CheckpointChangeView['status'], t: Labels): string {
  return status === 'ready' ? t.cpStatusReady : status === 'excluded' ? t.cpStatusExcluded : t.cpStatusUnrecoverable;
}

export function reviewStateLabel(state: CheckpointChangeView['reviewState'], t: Labels): string {
  return state === 'acknowledged' ? t.cpReviewAcknowledged : state === 'kept' ? t.cpReviewKept : t.cpReviewUnreviewed;
}

export function outcomeLabel(outcome: CheckpointReviewView['outcome'], t: Labels): string {
  switch (outcome) {
    case 'completed': return t.cpOutcomeCompleted;
    case 'cancelled': return t.cpOutcomeCancelled;
    case 'interrupted': return t.cpOutcomeInterrupted;
    case 'failed': return t.cpOutcomeFailed;
  }
}

const EXCLUDE_LABEL_KEYS: Record<string, keyof Labels> = {
  vcs: 'cpExVcs',
  dependency: 'cpExDependency',
  artifact: 'cpExArtifact',
  excluded_dir: 'cpExExcludedDir',
  sensitive: 'cpExSensitive',
  excluded_pattern: 'cpExExcludedPattern',
  extension_storage: 'cpExExtensionStorage',
  link: 'cpExLink',
  too_large: 'cpExTooLarge',
  binary: 'cpExBinary',
  non_regular: 'cpExNonRegular',
};

export function excludeReasonText(reason: string, t: Labels): string {
  const key = EXCLUDE_LABEL_KEYS[reason];
  return key ? t[key] : reason;
}

export function changeReasonText(reason: string | null, t: Labels): string | null {
  if (!reason) return null;
  if (reason === 'case_only_path_change') return t.cpReasonCaseOnly;
  if (reason.startsWith('path_type_changed:')) return t.cpReasonPathType;
  for (const prefix of ['after_excluded:', 'previously_excluded:', 'parent_coverage_incomplete:', 'baseline_parent_excluded:']) {
    if (reason.startsWith(prefix)) {
      const suffix = reason.slice(prefix.length);
      return `${t.cpReasonExcludedBoundary}（${excludeReasonText(suffix, t)}）`;
    }
  }
  return reason;
}

export function restoreEffectText(changeType: CheckpointChangeView['changeType'], t: Labels): string {
  return changeType === 'added' ? t.cpEffectDelete : changeType === 'deleted' ? t.cpEffectRecreate : t.cpEffectOverwrite;
}

export function restoreStatusText(status: CheckpointRestoreStatusView, t: Labels): string {
  switch (status) {
    case 'restored': return t.cpResultRestored;
    case 'partially_restored': return t.cpResultPartial;
    case 'blocked': return t.cpResultBlocked;
    case 'failed': return t.cpResultFailed;
    case 'nothing_to_restore': return t.cpResultNothing;
  }
}

export function revertTurnBlockerText(blocker: RevertTurnBlocker, t: Labels): string {
  switch (blocker) {
    case 'notReconciled': return t.cpBatchNotReconciled;
    case 'noReady': return t.cpBatchNoReady;
    case 'unrecoverable': return t.cpBatchUnrecoverable;
    case 'unreviewed': return t.cpBatchUnreviewed;
    case 'kept': return t.cpBatchKept;
    case 'conflict': return t.cpBatchConflict;
  }
}
