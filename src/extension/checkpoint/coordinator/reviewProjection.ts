/**
 * Pure review presentation projections (P3.5.1).
 *
 * Everything here is a deterministic transform over explicit inputs. File I/O, RPC,
 * commits and broadcasts stay with the controller; this module only shapes review DTOs.
 */
import type {
  CheckpointChangeView,
  CheckpointRecoveryState,
  CheckpointReviewView,
  CheckpointScopeView,
  CheckpointTurnOutcome,
  Locale,
} from '../../../shared/messages.js';
import type {
  BaselineManifest,
  CaptureSource,
  ExcludedEntry,
  ReconciledManifest,
  ScopePolicy,
  TurnChange,
} from '../types.js';
import { redactedErrorSummary } from '../../session/errors.js';

export function checkpointScopeNote(locale: Locale): string {
  return locale === 'zh-CN'
    ? '仅保护符合条件的工作区文本文件（以磁盘基线为准），不撤销命令或外部操作；排除项不代表 Agent 无法写入。'
    : 'Protects only eligible workspace text files (on-disk baseline); does not undo command or external effects. Exclusions are not a sandbox.';
}

function scopeViewFrom(
  filesCount: number,
  excluded: readonly ExcludedEntry[],
  policy: ScopePolicy,
  locale: Locale,
): CheckpointScopeView {
  const excludedByReason: Record<string, number> = {};
  for (const entry of excluded) {
    excludedByReason[entry.reason] = (excludedByReason[entry.reason] ?? 0) + 1;
  }
  return {
    protectedFileCount: filesCount,
    excludedCount: excluded.length,
    excludedByReason,
    maxFileBytes: policy.maxFileBytes,
    scopeNote: checkpointScopeNote(locale),
  };
}

export function summarizeBaselineScope(baseline: BaselineManifest, locale: Locale = 'en'): CheckpointScopeView {
  return scopeViewFrom(baseline.files.length, baseline.excluded, baseline.scopePolicy, locale);
}

export function summarizeReconcileScope(reconcile: ReconciledManifest, locale: Locale = 'en'): CheckpointScopeView {
  return scopeViewFrom(reconcile.files.length, reconcile.excluded, reconcile.scopePolicy, locale);
}

export interface ReviewViewInput {
  turnId: string;
  manifest: ReconciledManifest | null;
  outcome: CheckpointTurnOutcome;
  recovery: CheckpointRecoveryState;
  failure?: unknown;
  scope: CheckpointScopeView | null;
  /** Required at the typed API boundary; the runtime default mirrors the old helper. */
  revision: number;
  sourceChanges?: readonly TurnChange[];
  locale: Locale;
}

export function createReviewView(input: ReviewViewInput): CheckpointReviewView {
  const {
    turnId, manifest, outcome, recovery, failure, scope, revision = 1, sourceChanges, locale,
  } = input;
  const changes = sourceChanges ?? [];
  const mapped: CheckpointChangeView[] = changes.map(c => ({
    fileId: c.fileId, pathKey: c.pathKey, changeType: c.changeType, status: c.status,
    recoverable: c.recoverable, reason: c.reason, addedLines: c.addedLines, removedLines: c.removedLines,
    reviewState: 'unreviewed',
  }));
  const summary = manifest?.summary ?? {
    added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0,
  };
  const knownAdded = changes.reduce((sum, c) => sum + (c.addedLines ?? 0), 0);
  const knownRemoved = changes.reduce((sum, c) => sum + (c.removedLines ?? 0), 0);
  const lineStatsPartial = changes.some(c => c.addedLines === null || c.removedLines === null);
  const allAddedNull = changes.length > 0 && changes.every(c => c.addedLines === null);
  const allRemovedNull = changes.length > 0 && changes.every(c => c.removedLines === null);
  return {
    turnId,
    revision,
    status: 'review',
    outcome,
    changes: mapped,
    summary: { ...summary },
    addedLines: allAddedNull ? null : knownAdded,
    removedLines: allRemovedNull ? null : knownRemoved,
    lineStatsPartial,
    reconciled: manifest !== null,
    recovery,
    busy: false,
    scope: scope ? { ...scope, scopeNote: checkpointScopeNote(locale) } : null,
    lastResult: null,
    error: failure !== undefined ? redactedErrorSummary(failure) : null,
  };
}

export interface RecoveryReviewCandidate {
  turnId: string;
  baseline: BaselineManifest;
  reconcile: ReconciledManifest | null;
  captureSource: CaptureSource | null;
}

export function buildRecoveryReview(
  candidate: RecoveryReviewCandidate,
  locale: Locale,
  revision = 1,
): CheckpointReviewView {
  if (!candidate.reconcile) {
    return createReviewView({
      turnId: candidate.turnId,
      manifest: null,
      outcome: 'interrupted',
      recovery: 'pending',
      scope: summarizeBaselineScope(candidate.baseline, locale),
      revision,
      sourceChanges: [],
      locale,
    });
  }
  return createReviewView({
    turnId: candidate.turnId,
    manifest: candidate.reconcile,
    outcome: candidate.reconcile.outcome,
    recovery: (candidate.captureSource ?? candidate.reconcile.captureSource) === 'restart_recovery'
      ? 'generated' : 'none',
    scope: summarizeReconcileScope(candidate.reconcile, locale),
    revision,
    sourceChanges: candidate.reconcile.changes,
    locale,
  });
}

/** Queue/projection localization: a scope-less view keeps its exact object identity. */
export function localizeReviewScope(view: CheckpointReviewView, locale: Locale): CheckpointReviewView {
  if (!view.scope) return view;
  return { ...view, scope: { ...view.scope, scopeNote: checkpointScopeNote(locale) } };
}

/** Locale-switch transform: every call returns a new view, with a localized scope or explicit null. */
export function relocalizeReviewView(view: CheckpointReviewView, locale: Locale): CheckpointReviewView {
  const scope: CheckpointScopeView | null = view.scope
    ? { ...view.scope, scopeNote: checkpointScopeNote(locale) }
    : null;
  return { ...view, scope };
}
