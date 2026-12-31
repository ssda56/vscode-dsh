/**
 * Types-only narrow host contract for the turn coordinator (P3.5.5).
 *
 * This file deliberately contains no runtime code, module state, controller import, raw
 * broadcast callback or mutable SessionState reference. SessionController implements this
 * host while remaining the sole writer of SessionState, the sole broadcaster, the sole owner
 * of operation/generation tokens, the single local-I/O barrier and the single review queue.
 * TurnCoordinator receives only narrow live reads, idempotent host actions and pure inputs.
 */
import type { AgentClient, PromptBlock, PromptResult } from '../../protocol/agentClient.js';
import type {
  ActiveEditorContext, ApprovalRequestState, AuthStatus, CheckpointReviewView, CheckpointScopeView, ContextChip, Locale,
  SessionError, SessionItem, SessionLifecycle, TurnState,
} from '../../shared/messages.js';
import type { CheckpointTurnDriver } from '../checkpoint/service.js';
import type { QueuedReview } from '../checkpoint/coordinator/reviewQueueProjection.js';

/** Narrow, read-only draft snapshot captured before a turn is registered. */
export interface TurnDraftSnapshot {
  readonly text: string;
  readonly chips: readonly ContextChip[];
  readonly draftRevision: number;
}

/**
 * Narrow live state snapshot. Every call returns current values; callers must re-read after
 * every await and every synchronous commit that may broadcast and re-enter the controller.
 * It exposes no mutable SessionState, controller, token counters or local-I/O counter.
 */
export interface TurnHostState {
  readonly disposed: boolean;
  readonly shuttingDown: boolean;
  readonly locale: Locale;
  /** True only while env.state === 'ready'; connection readiness also requires getConnection(). */
  readonly environmentReady: boolean;
  readonly sessionState: SessionLifecycle;
  readonly sessionId?: string;
  /** Current controller-owned session generation used by prompt terminal callbacks. */
  readonly sessionToken: number;
  readonly turnState: TurnState;
  readonly activeTurnId?: string;
  /** Live checkpoint generation; advance only through advanceCheckpointGeneration(). */
  readonly checkpointGeneration: number;
  readonly configPending: boolean;
  readonly checkpointOpInFlight: boolean;
  /** True when a review is currently projected in SessionState.checkpoint. */
  readonly checkpointPresent: boolean;
  readonly reviewQueueLength: number;
  readonly discoveryOpInFlight: boolean;
  readonly draftEpoch: number;
  readonly draft: TurnDraftSnapshot;
  /** Host-observed active workspace file; only a reference path, never file contents. */
  readonly activeEditor?: ActiveEditorContext;
  /** Read-only items snapshot; the coordinator copies arrays/items when forming next patches. */
  readonly items: readonly SessionItem[];
}

/**
 * Stable connection view bound for one runtime connection. The host must return the exact same
 * object while that connection remains bound: preparing/dispatch validity compares identity,
 * while terminal callbacks compare connectionId/sessionToken exactly as before. It intentionally
 * exposes only the connection identity, workspace root and the two RPCs the coordinator uses.
 */
export interface TurnConnection {
  readonly connectionId: string;
  readonly root: string;
  readonly client: Pick<AgentClient, 'prompt' | 'cancel'>;
}

/**
 * Narrow driver view. It is undefined only when no checkpoint driver is configured. When a
 * driver exists, createBaseline/reconcile are required (as on CheckpointTurnDriver) while the
 * legacy marker capabilities stay optional. The host adapter binds every method to the driver.
 */
export type TurnCheckpointDriver =
  Pick<CheckpointTurnDriver, 'createBaseline' | 'reconcile'> &
  Partial<Pick<CheckpointTurnDriver, 'markPromptSent' | 'markAccepted'>>;

/** Turn states the coordinator may request; review/interrupted remain host-owned transitions. */
export type TurnTransitionState = 'preparing' | 'running' | 'settling' | 'cancelling' | 'idle';

/**
 * Only SessionState fields a turn coordinator may ask the host to commit. The host remains the
 * sole writer: it applies the patch, advances the snapshot version, recomputes derived fields
 * and broadcasts once. Checkpoint reviews are never written directly; they go through the
 * review projection hooks below. `checkpoint?: undefined` only permits clearing the projection.
 */
export interface TurnCommitPatch {
  readonly turnState?: TurnTransitionState;
  readonly activeTurnId?: string | undefined;
  readonly items?: SessionItem[];
  readonly approvals?: ApprovalRequestState[];
  readonly auth?: AuthStatus;
  readonly draft?: { text: string; chips: ContextChip[]; draftRevision: number };
  readonly checkpoint?: undefined;
  readonly error?: SessionError | null;
}

/** Snapshot metadata shared by a commit or unchanged receipt. Turn commits never carry editId. */
export interface TurnCommitMeta {
  readonly operationId?: string;
}

/**
 * Diagnostics labels whose host-side formatting/redaction stays unchanged:
 * baseline/prompt marker/reconcile/terminal marker => `[checkpoint] <flow> failed: ...`;
 * settlement handler => `[checkpoint] settlement handler error: ...`;
 * prompt handler => `[session] prompt handler error: ...`;
 * prompt failed (credential|generic) => `[session] prompt failed (credential|generic): ...`.
 */
export type TurnLogFlow =
  | 'baseline'
  | 'prompt marker'
  | 'prompt handler'
  | 'prompt failed (credential)'
  | 'prompt failed (generic)'
  | 'reconcile'
  | 'settlement handler'
  | 'terminal marker';

/** Full host implemented by SessionController; coordinators receive only this narrow surface. */
export interface TurnCoordinatorHost {
  // ---- Live reads ----

  readTurnState(): TurnHostState;

  /**
   * Returns the currently bound connection object (stable identity), or undefined when no
   * connection is bound. It does not itself filter disposed/shuttingDown/environment readiness;
   * the coordinator checks those live fields exactly where the controller previously did.
   */
  getConnection(): TurnConnection | undefined;

  /**
   * Reports whether the one shared local-I/O barrier is still non-zero. This is independent
   * of operation tokens, the ephemeral busy flag and reset/disconnect waiters.
   */
  hasSettlingCheckpointIo(): boolean;

  // ---- Sole commit/receipt path ----

  /**
   * Applies a narrow turn patch, advances state version/derived fields and broadcasts once.
   * It may synchronously re-enter the controller through broadcast subscribers; callers must
   * re-read live state before acting on the result. The host never mutates turn bookkeeping,
   * operation registries, generation, or the local-I/O barrier on the coordinator's behalf.
   */
  commit(patch: TurnCommitPatch, meta?: TurnCommitMeta): void;

  /**
   * Broadcasts the unchanged current snapshot, optionally with operationId. Must not mutate
   * state/tokens/barrier and preserves every rejected/zero-side-effect early-return receipt.
   */
  receipt(meta?: TurnCommitMeta): void;

  // ---- One shared operation registry and generation owner ----

  /** Checks the single shared operation registry; a state revision is never a substitute. */
  hasSeenOperation(operationId: string): boolean;

  /**
   * Registers a turn's operationId synchronously in the single shared registry before the
   * turn lock is installed. The host prunes only inactive oldest entries; it does not mint
   * an extra token, write state or broadcast.
   */
  registerOperation(operationId: string): void;

  /**
   * Advances the controller-owned checkpoint generation and returns the new value. Called
   * synchronously for protected preparation and for an unsent turn's invalidation. It does not
   * touch operation tokens/busy flags, commit/broadcast, or release local I/O.
   */
  advanceCheckpointGeneration(): number;

  // ---- One shared local checkpoint I/O barrier ----

  /**
   * Registers one already-decided local checkpoint I/O synchronously before invoking `run`,
   * releases exactly once after its result resolves/rejects or after a synchronous throw, and
   * preserves value/rejection. Reset/disconnect/timeout must not release it.
   */
  trackLocalIo<T>(run: () => T | Promise<T>): Promise<T>;

  /**
   * When the barrier is zero, invokes callback synchronously; otherwise enqueues it on the
   * controller's existing real-drain waiter list. That list is flushed when the barrier reaches
   * zero and also by reset/dispose (without decrementing/zeroing the barrier). Used only to
   * settle a cancelled unsent Prompt promise after dispatched local I/O; it grants no authority.
   */
  onLocalIoDrained(callback: () => void): void;

  // ---- Narrow driver and host actions ----

  /** Returns the bound narrow driver view, or undefined only when no checkpoint driver exists. */
  getCheckpointDriver(): TurnCheckpointDriver | undefined;

  /**
   * Cancels matching pending approvals, resolves their promises and returns the next card list
   * without committing. The coordinator includes the returned list in its own next commit.
   */
  cancelApprovalsForTurn(
    turnId: string,
    reason: 'turn_settled' | 'cancelled',
  ): ApprovalRequestState[];

  /**
   * Called synchronously once a prompt has actually been dispatched to the client (never for an
   * unsent preparation). Optional so focused coordinator hosts keep working; failures are
   * swallowed by the coordinator and must never block dispatch.
   */
  onPromptDispatched?(turnId: string, sessionId: string, userItemId: string): void;

  /**
   * Called after the state commit that records a prompt's final outcome (completed, cancelled
   * or failed) and the user item's actual sent/failed delivery. Never called for unsent turns.
   */
  onTurnSettled?(
    turnId: string,
    sessionId: string,
    outcome: 'completed' | 'cancelled' | 'failed',
    delivery: 'sent' | 'failed',
  ): void;

  /**
   * Replaces only the controller's remembered review-scope memory; no commit or broadcast.
   * Used after a baseline is accepted and cleared when an unsent turn/empty settlement ends.
   */
  setReviewScope(scope: CheckpointScopeView | undefined): void;

  /** Returns the controller-owned review-scope memory used when building a review view. */
  readReviewScope(): CheckpointScopeView | undefined;

  /**
   * Appends one review to the single controller-owned queue via the existing review coordinator
   * path. It does not commit a projection or broadcast by itself.
   */
  enqueueReview(item: QueuedReview): void;

  /**
   * Projects/upserts a review through the existing review coordinator, updating the one queue,
   * scope memory, SessionState projection and broadcast exactly once with the supplied meta.
   */
  projectReview(view: CheckpointReviewView, meta?: TurnCommitMeta): void;

  /** Runs the controller's existing auto-new gate; it must perform its own live checks. */
  maybeAutoCreate(): void;

  /** Allocates one host turn id through the controller's existing id dependency. */
  createTurnId(): string;

  /** Redacts and logs one coordinator failure with the exact controller format for `flow`. */
  logTurnFailure(flow: TurnLogFlow, error: unknown): void;
}
