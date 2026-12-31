/**
 * Pure review read-side guards and review-queue projections (P3.5.4).
 *
 * Every transform takes its complete snapshot as explicit input and returns a decision or the
 * next queue/projection values. This module has no file-system, VS Code, controller, timer or
 * module-level mutable state, and it never mutates its inputs. Operation tokens, the shared
 * local-I/O barrier, SessionState writes and broadcasts stay with the controller/coordinator
 * callers: they pass token values and busy/settling flags in and apply the returned patches.
 */
import { isCheckpointTurnId } from '../../../shared/messages.js';
import type { CheckpointReviewView, CheckpointScopeView, Locale, TurnState } from '../../../shared/messages.js';
import type { CheckpointRecoveryCandidate } from '../service.js';
import { buildRecoveryReview, localizeReviewScope, relocalizeReviewView } from './reviewProjection.js';

/** One review owned by the controller. The head is projected into SessionState.checkpoint. */
export interface QueuedReview {
  turnId: string;
  workspaceRoot: string;
  view: CheckpointReviewView;
  /** Present for restart-discovered reviews; preserved by view-only queue updates. */
  candidate?: CheckpointRecoveryCandidate;
}

/** The SessionState fields a review projection asks the controller to commit. */
export interface ReviewStatePatch {
  turnState: 'review' | 'idle';
  activeTurnId: undefined;
  checkpoint: CheckpointReviewView | undefined;
}

export interface ReviewQueueProjection {
  queue: readonly QueuedReview[];
  /** Baseline scope memory the controller keeps for the next live review. */
  reviewScope: CheckpointScopeView | undefined;
  patch: ReviewStatePatch;
}

export interface ReviewAdvanceProjection extends ReviewQueueProjection {
  /** True only when the queue became empty and the caller should run maybeAutoCreate. */
  autoCreate: boolean;
}

export interface ReviewSettlingProjection {
  queue: readonly QueuedReview[];
  /** Present only when the projected checkpoint lost `settling` and must be committed. */
  checkpoint?: CheckpointReviewView;
}

export interface ReviewBusyProjection {
  checkpoint: CheckpointReviewView | undefined;
  queue: readonly QueuedReview[];
}

export interface ReviewLocaleProjection {
  queue: readonly QueuedReview[];
  /** Present only when a projected checkpoint existed and must be committed with the locale. */
  checkpoint?: CheckpointReviewView;
}

export interface RestoreReviewProjectionInput {
  queue: readonly QueuedReview[];
  checkpoint: CheckpointReviewView | undefined;
  locale: Locale;
  /** Raw current workspace root; both sides are folded through checkpointRootKey. */
  root: string;
  caseInsensitive: boolean;
}

export interface ClearReviewSettlingInput {
  queue: readonly QueuedReview[];
  checkpoint: CheckpointReviewView | undefined;
  hasSettlingCheckpointIo: boolean;
  /** Base used by syncReviewView when the projected checkpoint is not already queued. */
  fallbackRoot: string;
}

export interface ReleaseReviewBusyInput {
  checkpoint: CheckpointReviewView | undefined;
  queue: readonly QueuedReview[];
  hasSettlingCheckpointIo: boolean;
  /** Base used by syncReviewView when the supplied checkpoint is not already queued. */
  fallbackRoot: string;
}

export interface SetLocaleReviewProjectionInput {
  queue: readonly QueuedReview[];
  checkpoint: CheckpointReviewView | undefined;
  locale: Locale;
  /** Base used by syncReviewView when the checkpoint matches no queued review. */
  fallbackRoot: string;
}

export interface ReviewQueueConsistencyInput {
  queue: readonly QueuedReview[];
  checkpoint: CheckpointReviewView | undefined;
  turnState: TurnState;
  discoveryOpInFlight: boolean;
  discoveryOpRootKey: string | undefined;
  /** Current root already folded through checkpointRootKey. */
  rootKey: string;
  caseInsensitive: boolean;
}

export interface CheckpointDiscoveryCurrencyInput {
  /** Token captured by this discovery attempt (including a barrier-wait token). */
  token: number;
  /** Current live discoveryToken. */
  discoveryToken: number;
  disposed: boolean;
  shuttingDown: boolean;
}

export interface CheckpointReviewActionGateInput {
  disposed: boolean;
  shuttingDown: boolean;
  turnState: TurnState;
  checkpoint: CheckpointReviewView | undefined;
  checkpointOpInFlight: boolean;
  hasSettlingCheckpointIo: boolean;
  turnId: string;
  revision: number;
}

export interface CheckpointDiffSnapshot {
  disposed: boolean;
  shuttingDown: boolean;
  turnState: TurnState;
  checkpoint: CheckpointReviewView | undefined;
}

export interface CheckpointDiffTargetInput extends CheckpointDiffSnapshot {
  turnId: string;
  fileId: string;
}

export interface CheckpointOperationGateInput {
  disposed: boolean;
  shuttingDown: boolean;
  /** Snapshot captured when the operation started. */
  generation: number;
  opToken: number;
  /** Live controller values at the revalidation point. */
  currentGeneration: number;
  currentOpToken: number;
  checkpointOpInFlight: boolean;
  turnState: TurnState;
  checkpoint: CheckpointReviewView | undefined;
  turnId: string;
  revision: number;
}

export interface CheckpointRestoreReadInput {
  activeTurn: { turnId: string; settled: boolean } | undefined;
  turnState: TurnState;
  checkpoint: CheckpointReviewView | undefined;
}

export interface CheckpointRestoreReadState {
  activeTurnId: string | null;
  pendingReviewTurnId: string | null;
}

export interface StaleEmptySettlementInput {
  disposed: boolean;
  hasActiveTurn: boolean;
  turnState: TurnState;
  activeTurnId: string | undefined;
  checkpoint: CheckpointReviewView | undefined;
  queueLength: number;
}

export interface StaleEmptySettlementPatch {
  turnState: 'idle';
  activeTurnId: undefined;
}

/** Mirrors the controller's rootKey, with the Windows case-folding decision made explicit. */
export function checkpointRootKey(root: string, caseInsensitive: boolean): string {
  const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/** Mirrors syncReviewView: the first matching turn keeps its root/candidate and order. */
export function syncReviewQueue(
  queue: readonly QueuedReview[],
  view: CheckpointReviewView,
  fallbackRoot: string,
): QueuedReview[] {
  const index = queue.findIndex(item => item.turnId === view.turnId);
  if (index >= 0) {
    const current = queue[index]!;
    return [...queue.slice(0, index), { ...current, view }, ...queue.slice(index + 1)];
  }
  return [...queue, { turnId: view.turnId, workspaceRoot: fallbackRoot, view }];
}

/** Mirrors enqueueReview: unconditional append, without de-duplicating by turnId. */
export function enqueueReview(queue: readonly QueuedReview[], item: QueuedReview): QueuedReview[] {
  return [...queue, item];
}

/** Mirrors projectReview: upsert the view, record its scope, and describe the state patch. */
export function projectReview(
  queue: readonly QueuedReview[],
  view: CheckpointReviewView,
  fallbackRoot: string,
): ReviewQueueProjection {
  return {
    queue: syncReviewQueue(queue, view, fallbackRoot),
    reviewScope: view.scope ?? undefined,
    patch: { turnState: 'review', activeTurnId: undefined, checkpoint: view },
  };
}

/**
 * Mirrors advanceReviewQueue after the authoritative marker/delete succeeded: drop the head,
 * localize and project the next one, or clear the projection and request auto-create.
 */
export function advanceReviewQueue(
  queue: readonly QueuedReview[],
  locale: Locale,
  restricted: boolean,
): ReviewAdvanceProjection {
  const remaining = queue.slice(1);
  const head = remaining[0];
  if (!head) {
    return {
      queue: remaining,
      reviewScope: undefined,
      patch: { turnState: 'idle', activeTurnId: undefined, checkpoint: undefined },
      autoCreate: true,
    };
  }
  const view = localizeReviewScope(head.view, locale);
  const nextQueue = [{ ...head, view }, ...remaining.slice(1)];
  if (restricted) {
    return {
      queue: nextQueue,
      reviewScope: view.scope ?? undefined,
      patch: { turnState: 'idle', activeTurnId: undefined, checkpoint: undefined },
      autoCreate: false,
    };
  }
  return {
    queue: nextQueue,
    reviewScope: view.scope ?? undefined,
    patch: { turnState: 'review', activeTurnId: undefined, checkpoint: view },
    autoCreate: false,
  };
}

/**
 * Mirrors restoreReviewProjection for a duplicate ready/restricted-return path. It only reveals a
 * queued head when nothing is projected yet, the queue is non-empty, and the head belongs to the
 * current root. Returns null for every no-op (including empty head root and root mismatch).
 */
export function restoreReviewProjection(input: RestoreReviewProjectionInput): ReviewQueueProjection | null {
  const { queue, checkpoint, locale, root, caseInsensitive } = input;
  if (checkpoint || queue.length === 0) return null;
  const head = queue[0]!;
  if (!head.workspaceRoot ||
      checkpointRootKey(head.workspaceRoot, caseInsensitive) !== checkpointRootKey(root, caseInsensitive)) {
    return null;
  }
  const view = localizeReviewScope(head.view, locale);
  return {
    queue: [{ ...head, view }, ...queue.slice(1)],
    reviewScope: view.scope ?? undefined,
    patch: { turnState: 'review', activeTurnId: undefined, checkpoint: view },
  };
}

/**
 * Mirrors clearReviewSettling after the shared local-I/O counter reaches zero: remove only the
 * `settling` flag from queued views and, when the projected checkpoint carried it, publish the
 * flag-less projection. The review revision and every other field stay untouched.
 */
export function clearReviewSettling(input: ClearReviewSettlingInput): ReviewSettlingProjection {
  if (input.hasSettlingCheckpointIo) return { queue: input.queue };
  const current = input.checkpoint;
  const withoutFlag = (view: CheckpointReviewView): CheckpointReviewView => {
    if (view.settling !== true) return view;
    const next = { ...view };
    delete next.settling;
    return next;
  };
  let changed = false;
  const mapped = input.queue.map((item, index) => {
    const base = index === 0 && current && current.turnId === item.turnId ? current : item.view;
    const view = withoutFlag(base);
    if (view === item.view) return item;
    changed = true;
    return { ...item, view };
  });
  let queue: readonly QueuedReview[] = changed ? mapped : input.queue;
  if (current && current.settling === true) {
    const view = withoutFlag(current);
    queue = syncReviewQueue(queue, view, input.fallbackRoot);
    return { queue, checkpoint: view };
  }
  return { queue };
}

/**
 * Mirrors releaseReviewBusy: normalize the supplied checkpoint and every queued view. Busy is
 * cleared immediately; when dispatched local I/O is still settling, views get `settling: true`
 * instead. The returned checkpoint is the exact object synced into the queue.
 */
export function releaseReviewBusy(input: ReleaseReviewBusyInput): ReviewBusyProjection {
  const settling = input.hasSettlingCheckpointIo;
  const normalize = (view: CheckpointReviewView): CheckpointReviewView => {
    let next = view;
    if (next.busy) next = { ...next, busy: false };
    if (settling) {
      if (next.settling !== true) next = { ...next, settling: true };
    } else if (next.settling !== undefined) {
      next = { ...next };
      delete next.settling;
    }
    return next;
  };
  let checkpoint = input.checkpoint ? normalize(input.checkpoint) : input.checkpoint;
  let queue: readonly QueuedReview[] = input.queue;
  if (checkpoint) queue = syncReviewQueue(queue, checkpoint, input.fallbackRoot);
  let changed = false;
  const mapped = queue.map(item => {
    const view = normalize(item.view);
    if (view === item.view) return item;
    changed = true;
    return { ...item, view };
  });
  if (changed) queue = mapped;
  return { checkpoint, queue };
}

/** Mirrors the queue loop of setLocale: every view is freshly relocalized. */
export function relocalizeReviewQueue(queue: readonly QueuedReview[], locale: Locale): QueuedReview[] {
  return queue.map(item => ({ ...item, view: relocalizeReviewView(item.view, locale) }));
}

/**
 * Mirrors setLocale: relocalize the whole queue and, when a checkpoint is projected, relocalize
 * it, sync it into the queue and return it for commit together with the locale.
 */
export function setLocaleReviewProjection(input: SetLocaleReviewProjectionInput): ReviewLocaleProjection {
  const queue = relocalizeReviewQueue(input.queue, input.locale);
  if (!input.checkpoint) return { queue };
  const checkpoint = relocalizeReviewView(input.checkpoint, input.locale);
  return {
    queue: syncReviewQueue(queue, checkpoint, input.fallbackRoot),
    checkpoint,
  };
}

/**
 * Mirrors the read-only discovery assembly: sort a copy by baseline.createdAt, validate each
 * candidate, skip accepted and sealed zero-change records, and build locale-specific views with
 * revision 1. The input order and candidate objects are never mutated. Invalid input throws the
 * same error as the controller.
 */
export function buildReviewQueueFromCandidates(
  candidates: readonly (CheckpointRecoveryCandidate | null | undefined)[],
  workspaceRoot: string,
  locale: Locale,
): QueuedReview[] {
  const sorted = [...candidates].sort((a, b) => {
    const ac = a?.baseline?.createdAt ?? '';
    const bc = b?.baseline?.createdAt ?? '';
    return ac < bc ? -1 : ac > bc ? 1 : 0;
  });
  const queued: QueuedReview[] = [];
  for (const candidate of sorted) {
    if (!candidate || typeof candidate.turnId !== 'string' ||
        !candidate.baseline || typeof candidate.baseline.createdAt !== 'string' ||
        (candidate.reconcile !== null &&
          (typeof candidate.reconcile !== 'object' || !Array.isArray(candidate.reconcile.changes)))) {
      throw new Error('recovery discovery returned an invalid candidate');
    }
    if (candidate.accepted) continue;
    // A sealed zero-change record has no review to show; never revive it into a fake review.
    if (candidate.reconcile && candidate.reconcile.changes.length === 0) continue;
    const view = buildRecoveryReview(candidate, locale, 1);
    queued.push({ turnId: candidate.turnId, workspaceRoot, view, candidate });
  }
  return queued;
}

/**
 * Mirrors the pure half of discovery publication: the queue was already replaced with the
 * locale-specific candidates, and the head (if any) becomes the projection. Restricted keeps
 * the queue/scope but hides the projected checkpoint. Root caching and token checks stay with
 * the coordinator; a superseded discovery must not call this.
 */
export function projectDiscoveredReviewQueue(
  queue: readonly QueuedReview[],
  restricted: boolean,
): ReviewQueueProjection {
  const head = queue[0];
  if (!head) {
    return {
      queue,
      reviewScope: undefined,
      patch: { turnState: 'idle', activeTurnId: undefined, checkpoint: undefined },
    };
  }
  const reviewScope = head.view.scope ?? undefined;
  if (restricted) {
    return {
      queue,
      reviewScope,
      patch: { turnState: 'idle', activeTurnId: undefined, checkpoint: undefined },
    };
  }
  return {
    queue,
    reviewScope,
    patch: { turnState: 'review', activeTurnId: undefined, checkpoint: head.view },
  };
}

/** Inverted `stale()` test: only the current attempt may cache a root, publish or start. */
export function isCheckpointDiscoveryCurrent(input: CheckpointDiscoveryCurrencyInput): boolean {
  return input.token === input.discoveryToken && !input.disposed && !input.shuttingDown;
}

/** Mirrors reviewQueueConsistentWithRoot: one root, and the projection is the queue head. */
export function reviewQueueConsistentWithRoot(input: ReviewQueueConsistencyInput): boolean {
  if (input.discoveryOpInFlight && input.discoveryOpRootKey !== input.rootKey) return false;
  for (const item of input.queue) {
    if (!item.workspaceRoot ||
        checkpointRootKey(item.workspaceRoot, input.caseInsensitive) !== input.rootKey) return false;
  }
  const checkpoint = input.checkpoint;
  if (checkpoint) {
    const head = input.queue[0];
    if (!head || head.turnId !== checkpoint.turnId || head.view !== checkpoint ||
        head.view.busy !== checkpoint.busy) return false;
  } else if (input.queue.length > 0 && input.turnState === 'review') {
    return false;
  }
  return true;
}

/** Mirrors reviewRevisionMatches: a safe integer matching the currently projected review. */
export function reviewRevisionMatches(revision: number, checkpoint: CheckpointReviewView | undefined): boolean {
  return Number.isSafeInteger(revision) && !!checkpoint && revision === checkpoint.revision;
}

/** Mirrors canActOnCheckpointReview, with every live flag supplied explicitly. */
export function canActOnCheckpointReview(input: CheckpointReviewActionGateInput): boolean {
  const cp = input.checkpoint;
  return !input.disposed && !input.shuttingDown && input.turnState === 'review' &&
    !!cp && cp.turnId === input.turnId && !cp.busy && !input.checkpointOpInFlight &&
    !input.hasSettlingCheckpointIo &&
    reviewRevisionMatches(input.revision, cp);
}

/**
 * Mirrors isCheckpointDiffTargetCurrent: binds to review instance + file, not to the mutable
 * per-file review revision. Pending reviews have no changes, so no diff target can match.
 */
export function isCheckpointDiffTargetCurrent(input: CheckpointDiffTargetInput): boolean {
  if (!isCheckpointTurnId(input.turnId) || !isOperationId(input.fileId) ||
      input.disposed || input.shuttingDown) return false;
  const cp = input.checkpoint;
  return input.turnState === 'review' && !!cp && cp.turnId === input.turnId &&
    cp.changes.some(change => change.fileId === input.fileId);
}

/** Mirrors the pure validation in resolveCheckpointDiffTarget (including strict key allow-list). */
export function resolveCheckpointDiffTarget(
  input: unknown,
  snapshot: CheckpointDiffSnapshot,
): { turnId: string; fileId: string } | undefined {
  if (!isPlainRecord(input) || !onlyAllowedKeys(input, ['type', 'turnId', 'fileId', 'revision'])) return undefined;
  if (input.type !== undefined && input.type !== 'diff/open') return undefined;
  const turnId = input.turnId;
  const fileId = input.fileId;
  const revision = input.revision;
  if (!isCheckpointTurnId(turnId) || !isOperationId(fileId)) return undefined;
  if (!isNonNegativeCounter(revision)) return undefined;
  if (snapshot.disposed || snapshot.shuttingDown) return undefined;
  const cp = snapshot.checkpoint;
  if (snapshot.turnState !== 'review' || !cp || cp.turnId !== turnId ||
      !reviewRevisionMatches(revision, cp)) return undefined;
  if (!isCheckpointDiffTargetCurrent({ ...snapshot, turnId, fileId })) return undefined;
  return { turnId, fileId };
}

/** Mirrors getCheckpointRestoreState for restore Gate 3. */
export function getCheckpointRestoreState(input: CheckpointRestoreReadInput): CheckpointRestoreReadState {
  return {
    activeTurnId: input.activeTurn && !input.activeTurn.settled ? input.activeTurn.turnId : null,
    pendingReviewTurnId: input.turnState === 'review' && input.checkpoint
      ? input.checkpoint.turnId : null,
  };
}

/** Mirrors reviewWorkspaceRoot: first queue match, then connection root, then empty string. */
export function reviewWorkspaceRoot(
  queue: readonly QueuedReview[],
  turnId: string,
  connectionRoot: string | undefined,
): string {
  return queue.find(item => item.turnId === turnId)?.workspaceRoot ?? connectionRoot ?? '';
}

/** Mirrors isCheckpointOpCurrent for revalidating after awaits and synchronous re-entry. */
export function isCheckpointOpCurrent(input: CheckpointOperationGateInput): boolean {
  const cp = input.checkpoint;
  return !input.disposed && !input.shuttingDown &&
    input.currentGeneration === input.generation && input.currentOpToken === input.opToken &&
    input.checkpointOpInFlight && input.turnState === 'review' && !!cp &&
    cp.turnId === input.turnId && cp.revision === input.revision;
}

/**
 * Mirrors recoverStaleEmptySettlement's guard and commit patch. A late zero-change marker
 * settlement may return to idle only when nothing newer owns the controller; otherwise null.
 */
export function recoverStaleEmptySettlement(
  input: StaleEmptySettlementInput,
): StaleEmptySettlementPatch | null {
  if (input.disposed || input.hasActiveTurn || input.turnState !== 'settling' ||
      input.activeTurnId || input.checkpoint || input.queueLength > 0) return null;
  return { turnState: 'idle', activeTurnId: undefined };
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
