/**
 * Types-only narrow host contract for checkpoint review/recovery coordinators (P3.5.4).
 *
 * This file deliberately contains no runtime code, module state, controller import, raw
 * broadcast callback or SessionState reference. The controller implements
 * `CheckpointCoordinatorHost` and passes only `ReviewCoordinatorHost` or
 * `RecoveryCoordinatorHost` to the corresponding coordinator. State writes, receipts,
 * broadcasts, operation tokens, the single local-I/O barrier, the single review queue and the
 * discovery cache therefore stay under controller ownership while coordinators retain only
 * narrow calls and pure projections.
 */
import type {
  CheckpointReviewView,
  CheckpointScopeView,
  Locale,
  TurnState,
} from '../../../shared/messages.js';
import type { CheckpointTurnDriver } from '../service.js';
import type {
  DirtyDocumentAdapter,
  RestoreHostStateAdapter,
  RestoreSourceAck,
} from '../restore.js';
import type { QueuedReview } from './reviewQueueProjection.js';

/**
 * Narrow live state snapshot. It is intentionally smaller than SessionState and must be treated
 * as read-only. In particular, it exposes no controller instance, no mutable SessionState, no
 * broadcast function, no operation counters and no local-I/O counter.
 */
export interface CheckpointCoordinatorState {
  readonly disposed: boolean;
  readonly shuttingDown: boolean;
  readonly locale: Locale;
  readonly turnState: TurnState;
  readonly checkpoint: CheckpointReviewView | undefined;
  readonly environmentRestricted: boolean;
  readonly connectionRoot: string | undefined;
  /** Live single-operation gate; must be paired with the host's settling read and local queue. */
  readonly checkpointOpInFlight: boolean;
  /** Read-only discovery operation gate used by clear's global/target guards. */
  readonly discoveryOpInFlight: boolean;
}

/**
 * The only SessionState fields a checkpoint coordinator may ask the host to commit. The host
 * remains the sole state writer: it applies these review fields, advances the snapshot version,
 * recomputes controller-owned derived fields and broadcasts once. Coordinators cannot write
 * arbitrary SessionState fields or broadcast directly.
 */
export interface CheckpointReviewCommitPatch {
  readonly checkpoint: CheckpointReviewView | undefined;
  readonly turnState?: 'review' | 'idle';
  readonly activeTurnId?: undefined;
}

/** Snapshot metadata shared by a state commit or an unchanged-state receipt. */
export interface CheckpointCommitMeta {
  readonly operationId?: string;
}

/**
 * Value of the one checkpoint operation token minted by the host. It represents the
 * controller's checkpoint generation and operation token; it is not a state revision and it
 * must only be checked/released through the host methods below.
 */
export interface CheckpointOperationToken {
  readonly operationId: string;
  readonly generation: number;
  readonly opToken: number;
}

/**
 * Error-log labels whose redaction/formatting remain host-owned. `'prune after clear'` is the
 * legacy non-fatal label for a prune failure after the turn manifest was already deleted; it must
 * stay distinct from a general `'clear'` failure. The host formats each label as
 * `[checkpoint] <label> failed: <redacted>`.
 */
export type CheckpointFailureFlow =
  | 'accept'
  | 'recovery'
  | 'restore'
  | 'clear'
  | 'prune after clear';

/**
 * The narrow driver views below expose only capabilities used by the migrated coordinator.
 * A host returns `undefined` only when no checkpoint driver is configured; when a driver exists
 * but an optional capability is absent, the returned view simply omits that property. This keeps
 * the current distinction between an early no-driver receipt and a later busy/error transition.
 */
export type CheckpointReviewDriverView = Partial<Pick<CheckpointTurnDriver, 'markAccepted'>>;

export type CheckpointRecoveryReadDriverView = Partial<Pick<CheckpointTurnDriver,
  'getRecoveryCandidate' | 'loadTurn' | 'isAccepted'
>>;

export type CheckpointRecoveryDriverView = CheckpointRecoveryReadDriverView & Partial<Pick<
  CheckpointTurnDriver, 'reconcile' | 'markAccepted'
>>;

export type CheckpointRestoreDriverView = CheckpointRecoveryReadDriverView & Partial<Pick<
  CheckpointTurnDriver, 'restoreFile' | 'restoreTurn' | 'restore'
>>;

export type CheckpointDiscoveryDriverView = Partial<Pick<
  CheckpointTurnDriver, 'listRecoveryCandidates'
>>;

export type CheckpointClearDriverView = Partial<Pick<CheckpointTurnDriver,
  'deleteTurn' | 'clearAcceptedTurns' | 'pruneUnreferencedBlobs'
>>;

/**
 * Host-built restore context: a live Gate-3 state adapter, the coordinator-validated source
 * acknowledgement and the optional host dirty-document adapter. No controller, raw path, digest
 * or force flag is added by the host.
 */
export interface CheckpointRestoreHostContext {
  readonly turnId: string;
  readonly hostState: RestoreHostStateAdapter;
  readonly sourceAck: RestoreSourceAck;
  readonly dirtyDocumentAdapter?: DirtyDocumentAdapter;
}

/** Token issued for one turn spent waiting behind the shared local checkpoint I/O barrier. */
export interface CheckpointDiscoveryWaitToken {
  readonly phase: 'wait';
  readonly token: number;
}

/** Token issued for one read-only discovery attempt after the barrier has drained. */
export interface CheckpointDiscoveryAttemptToken {
  readonly phase: 'attempt';
  readonly token: number;
}

/** Either discovery token form; only the host may interpret its sequence. */
export type CheckpointDiscoveryToken =
  | CheckpointDiscoveryWaitToken
  | CheckpointDiscoveryAttemptToken;

/** Calls common to both coordinators. Every method is implemented only by the controller host. */
export interface CheckpointCoordinatorHostBase {
  // ---- Narrow live state reads ----

  /**
   * Returns a narrow read-only view of the live review context. Callers must re-read after every
   * await and after every synchronous commit broadcast; the snapshot must never be used to write
   * SessionState or as authorization by itself.
   */
  readCoordinatorState(): CheckpointCoordinatorState;

  /**
   * Reports whether the one shared local-I/O barrier is still non-zero. This is the `settling`
   * source of truth for review gates and discovery waits; it is independent of operation tokens
   * and of the view's ephemeral `busy` flag.
   */
  hasSettlingCheckpointIo(): boolean;

  // ---- Sole commit/receipt path ----

  /**
   * Sole review-state write path for coordinators. The controller applies only the narrow review
   * patch, bumps the snapshot version, recomputes its own derived fields and broadcasts once. It
   * does not mutate the review queue or token flags: the coordinator must first install the
   * matching pure queue/scope projection through the host queue methods and must revalidate its
   * operation/discovery token after the synchronous broadcast re-entry this call may trigger.
   */
  commit(patch: CheckpointReviewCommitPatch, meta?: CheckpointCommitMeta): void;

  /**
   * Broadcasts the unchanged current snapshot through the controller, optionally with an
   * operationId. It must not mutate state, queue, tokens or the I/O barrier. All rejected and
   * zero-side-effect early-return paths call this to preserve existing observable receipts.
   */
  receipt(meta?: CheckpointCommitMeta): void;

  // ---- One operation registry and one token gate ----

  /**
   * Checks the one bounded operation registry shared by every session/checkpoint operation.
   * A true result is the replay guard; a state revision is never an operation-token substitute.
   */
  hasSeenOperation(operationId: string): boolean;

  /**
   * Reads the registry's active-ID guard across active turn, in-flight checkpoint operation and
   * pending config operation. Registration uses it before evicting the oldest dedup entry; this
   * is not a replacement for the seen-operation or token checks.
   */
  isOperationActive(operationId: string): boolean;

  /**
   * Registers a synchronous review-only operation (for example reviewFile/keepFile) in the one
   * bounded registry and prunes only inactive oldest entries. It does not mint a token, mark an
   * operation in flight, touch busy/settling or register a local-I/O write.
   */
  registerOperation(operationId: string): void;

  /**
   * Starts a tokenized checkpoint operation in one synchronous step: registers operationId in the
   * one registry, captures the current checkpoint generation, increments the single operation
   * token, marks a checkpoint operation in flight and records the operationId as its busy owner.
   * It does not write the view's `busy` flag, commit, broadcast or register local I/O; the
   * coordinator performs the busy projection and commit immediately after the prechecks.
   */
  beginCheckpointOperation(operationId: string): CheckpointOperationToken;

  /**
   * Full currency check for a tokenized operation: not disposed/shutting down, same generation and
   * operation token, still in flight, turnState is review, and the projected review still has the
   * expected turnId and revision. It must be rechecked after every await and synchronous broadcast
   * re-entry before publishing a result or advancing the queue.
   */
  isCheckpointOperationCurrent(
    token: CheckpointOperationToken,
    turnId: string,
    revision: number,
  ): boolean;

  /**
   * Post-sequence ownership guard for clear, mirroring the pre-migration controller: true only
   * when not disposed and the token still matches the current checkpoint generation and operation
   * token. Unlike isCheckpointOperationCurrent it intentionally ignores shutdown, in-flight
   * ownership, turnState, review instance and revision; clear calls it after releasing its token
   * and must not strengthen it in this phase.
   */
  isCheckpointOperationTokenCurrent(token: CheckpointOperationToken): boolean;

  /**
   * Failure-commit guard used after release in a catch path. Like the current controller, it
   * requires not disposed plus matching generation/operation token and projected turnId, but it
   * intentionally does not require in-flight or an unchanged revision. When
   * `requireReviewTurnState` is true it also requires turnState === 'review' (restore's stricter
   * guard). It must never be used to publish a late success, error or lastResult to a newer review.
   */
  canCommitCheckpointFailure(
    token: CheckpointOperationToken,
    turnId: string,
    requireReviewTurnState: boolean,
  ): boolean;

  /**
   * Releases this token's in-flight ownership and busy operationId only when it still owns the
   * single operation token; a newer operation or invalidation is never cleared. Idempotent. It
   * does not unregister the operationId, bump generation, or release the local-I/O barrier. The
   * coordinator calls it before committing a failure and before queue advancement where required.
   */
  releaseCheckpointOperation(token: CheckpointOperationToken): void;

  // ---- One shared local checkpoint I/O barrier ----

  /**
   * Registers one already-decided local checkpoint I/O synchronously before its driver call and
   * returns an idempotent release callback. The callback must run only after the underlying work
   * actually settles (resolve, reject or synchronous throw); reset, disconnect, timeout or abort
   * must not release it. The host wakes waiters and clears settling when the shared counter reaches
   * zero. No controller or raw counter is exposed.
   */
  beginCheckpointLocalIo(): () => void;

  /**
   * Registers the shared barrier synchronously before invoking `run`, releases exactly once after
   * its returned promise/thenable settles, and preserves both the resolved value and any rejection
   * or synchronous throw. Used around driver markAccepted/reconcile/restore calls; it never opens a
   * second write counter or swallows errors.
   */
  trackCheckpointLocalIo<T>(run: () => T | Promise<T>): Promise<T>;

  /**
   * Resolves when the one shared local-I/O barrier actually drains, or early when reset/dispose
   * wakes waiters. A caller waiting at a discovery boundary must still recheck its discovery token
   * and disposed/shutting-down state before reading or applying anything.
   */
  waitForCheckpointIoDrain(): Promise<void>;

  // ---- Busy and settling ----

  /**
   * Clears busy after an explicitly declined/cancelled async review operation while the same
   * review instance is still current, without bumping its revision. The controller commits the
   * normalized view (or emits an unchanged receipt with `operationId`) and keeps queue and
   * projection on the same object; it does not touch driver, barrier or token state.
   */
  clearCheckpointBusyState(turnId: string, revision: number, operationId: string): void;

  // ---- One review queue and its scope memory ----

  /**
   * Returns a read-only snapshot of the single review queue. Callers must not mutate the returned
   * array/items or assume it stays live; pure projections replace the whole contents via
   * `replaceReviewQueue` rather than creating a second queue.
   */
  readReviewQueue(): readonly QueuedReview[];

  /**
   * Replaces the contents of the single controller-owned review queue with copies of the supplied
   * entries/order while preserving the caller's view/candidate object references. It does not
   * commit or broadcast. Coordinators apply only a pure queue projection here, then commit the
   * matching narrow state patch; queue head and projected checkpoint must remain the same object.
   */
  replaceReviewQueue(queue: readonly QueuedReview[]): void;

  /**
   * Replaces the controller's single remembered review scope. It performs no commit or broadcast;
   * it exists only to keep scope memory aligned with the pure queue projection.
   */
  setReviewScope(scope: CheckpointScopeView | undefined): void;

  /**
   * Runs the controller's existing auto-new gating after an authoritative queue transition or an
   * explicitly applied discovery. Superseded/zero-effect paths must not call it. The host keeps
   * the sole check of reviews, operations, settling, discovery waiters and session readiness.
   */
  maybeAutoCreate(): void;

  // ---- Diagnostics ----

  /**
   * Redacts and logs a coordinator flow failure using the controller's existing `[checkpoint] ...
   * failed:` format. It writes no SessionState and performs no broadcast; confirmation-specific
   * logging remains inside the host confirmation method.
   */
  logCheckpointFailure(flow: CheckpointFailureFlow, error: unknown): void;
}

/** Host view consumed only by the review coordinator (accept and per-file review actions). */
export interface ReviewCoordinatorHost extends CheckpointCoordinatorHostBase {
  /**
   * Returns the narrow review-action driver view, or undefined only when no checkpoint driver is
   * configured. The view may omit `markAccepted`; accept must then follow the existing
   * busy-commit-then-fail path rather than treating absence as a no-op receipt. It never exposes
   * the controller or unrelated driver capabilities.
   */
  getReviewDriver(): CheckpointReviewDriverView | undefined;

  /**
   * Returns the narrow clear/maintenance driver view, or undefined only when no driver exists.
   * Optional delete/prune/clear capabilities stay optional so clear retains its existing
   * no-driver receipt and one-barrier cleanup-sequence ordering.
   */
  getClearDriver(): CheckpointClearDriverView | undefined;

  /**
   * Allocates one host operationId only when a direct clear intent omitted an operationId, as
   * the current controller does through its injected createId dependency. The result still goes
   * through seen-operation validation and the single operation registry; this method grants no
   * execution, token or queue authority.
   */
  createOperationId(): string;

  /**
   * Requests explicit host confirmation before deleting the current non-pending review. The host
   * never confirms automatically and returns false when no confirmer is configured. Unlike
   * recovery confirmation, a confirmer throw must propagate to the caller's clear catch path so
   * the existing failure commit/log semantics are preserved.
   */
  confirmClear(turnId: string): Promise<boolean>;
}

/** Host view consumed only by the recovery coordinator (discovery, recoverTurn and restore). */
export interface RecoveryCoordinatorHost extends CheckpointCoordinatorHostBase {
  /**
   * Returns the narrow explicit-recovery driver view, or undefined only when no driver exists.
   * Optional `reconcile`/`markAccepted` capabilities stay optional so the coordinator preserves the
   * existing precheck versus in-try failure ordering.
   */
  getRecoveryDriver(): CheckpointRecoveryDriverView | undefined;

  /**
   * Returns the narrow restore/read driver view, or undefined only when no driver exists. The
   * coordinator performs its existing callable-capability check before acquiring a token and
   * still preserves the legacy `restore` fallback routing.
   */
  getRestoreDriver(): CheckpointRestoreDriverView | undefined;

  /**
   * Returns the narrow read-only discovery driver view, or undefined only when no driver exists.
   * A configured driver without `listRecoveryCandidates` is represented as an empty view so
   * discovery applies the existing empty result instead of taking the no-driver bypass.
   */
  getDiscoveryDriver(): CheckpointDiscoveryDriverView | undefined;

  /**
   * Requests the host's explicit `reconcile` confirmation for recoverTurn. The host invokes only
   * the `'reconcile'` confirmation action, never auto-confirms, and maps a missing/throw/error
   * confirmer to false while keeping the existing host log. The coordinator must recheck its
   * operation token after this await and must clear busy without a revision bump on decline.
   */
  confirmRecovery(turnId: string): Promise<boolean>;

  /**
   * Builds the host-owned part of a restore request from the coordinator-validated sourceAck:
   * the live Gate-3 host-state adapter, the turnId and the optional dirty-document adapter. It
   * adds no path/digest/force override and performs no I/O or token/barrier mutation. The adapter
   * must remain live so the engine reads current host state at execution time.
   */
  buildRestoreContext(turnId: string, sourceAck: RestoreSourceAck): CheckpointRestoreHostContext;

  // ---- Discovery root cache, wait and attempt tokens ----

  /**
   * Checks the single discovered-root cache against the single review queue. Returns true only
   * when the normalized root matches and the queue/projection still belongs to it. If the root
   * matches but the queue is inconsistent, the stale cache entry is dropped and false is
   * returned. It does not restore a projection, start auto-new, commit or read disk; cache hits
   * still need a separate applied projection/auto-new path.
   */
  consumeCheckpointDiscoveryCache(workspaceRoot: string): boolean;

  /**
   * Records `workspaceRoot` as the root whose persisted reviews currently own the single queue.
   * Call only for the current discovery attempt, after installing its queue and immediately before
   * committing the projection. It neither commits nor broadcasts; a post-commit broadcast re-entry
   * must clear this entry if the attempt became stale.
   */
  cacheCheckpointDiscoveryRoot(workspaceRoot: string): void;

  /**
   * Clears the cached discovered root only when its normalized key still equals `workspaceRoot`,
   * so a late/superseded attempt cannot erase a newer root's cache. No queue/state commit happens.
   */
  clearCheckpointDiscoveryRoot(workspaceRoot: string): void;

  /**
   * Reports whether a read-only discovery attempt is blocked by the controller's live guards: an
   * in-flight discovery/checkpoint operation, an active turn, a pending session operation, or a
   * turnState outside idle/review/interrupted. Disposed/shutting-down and settling I/O are
   * intentionally separate checks handled by the coordinator through the snapshot/barrier.
   */
  isCheckpointDiscoveryBlocked(): boolean;

  /**
   * Invalidates the previous discovery token and registers one waiter behind the shared local-I/O
   * barrier. It does not set discoveryOpInFlight, install a queue, cache a root or commit. The
   * coordinator must pair it with `endCheckpointDiscoveryWait` in a finally block, await
   * `waitForCheckpointIoDrain`, then recheck the returned token and live state.
   */
  beginCheckpointDiscoveryWait(): CheckpointDiscoveryWaitToken;

  /**
   * Removes exactly one discovery waiter and performs no other state change. Calling it does not
   * imply that the wait was drained or the token is still current; those checks stay explicit.
   */
  endCheckpointDiscoveryWait(token: CheckpointDiscoveryWaitToken): void;

  /**
   * Starts one read-only discovery attempt: advances the single discovery token, marks discovery
   * in flight and records the attempt's normalized root. It does not read candidates, replace the
   * queue, cache a root, restore a projection, commit or start auto-new. Call only after the
   * barrier has drained and `isCheckpointDiscoveryBlocked` is false.
   */
  beginCheckpointDiscovery(workspaceRoot: string): CheckpointDiscoveryAttemptToken;

  /**
   * Reports whether the supplied wait/attempt token is still the one current discovery token and
   * the controller is neither disposed nor shutting down. Only a current attempt may install a
   * queue/cache, commit a projection, start auto-new or report applied; a superseded attempt must
   * not start, cache, commit or report failure.
   */
  isCheckpointDiscoveryCurrent(token: CheckpointDiscoveryToken): boolean;

  /**
   * Clears discovery in-flight ownership and its recorded root only when `token` still owns the
   * single discovery token; a newer attempt's flags are never overwritten. It does not clear the
   * discovered-root cache, commit or start auto-new, so success/failure cleanup stays explicit.
   */
  finishCheckpointDiscovery(token: CheckpointDiscoveryAttemptToken): void;

  /**
   * Re-projects a queued review head for the current root when no checkpoint is currently shown
   * (the cache-hit/reconnect path). The host localizes the head, updates its scope memory and
   * commits only when the root and projection invariants allow it. Superseded attempts must not
   * call this; it is not a disk read or a queue replacement.
   */
  restoreReviewProjection(workspaceRoot: string): void;
}

/** Full host implemented by the controller; never pass it wholesale to either coordinator. */
export interface CheckpointCoordinatorHost extends ReviewCoordinatorHost, RecoveryCoordinatorHost {}
