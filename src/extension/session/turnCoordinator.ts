/**
 * Turn coordinator (P3.5.5).
 *
 * Owns the active turn record (including its mutable flags and deferred) and orchestrates
 * prepare, send, cancel and settlement through the narrow TurnCoordinatorHost. It never
 * imports SessionController, never writes SessionState, never broadcasts, never keeps a second
 * operation registry/generation/local-I/O counter and never retains module-level mutable state.
 * The marker write and Prompt RPC stay in one synchronous segment: no await is introduced
 * between them. Every post-await/post-commit live check remains explicit below.
 */
import type { PromptBlock, PromptResult } from '../../protocol/agentClient.js';
import type { CheckpointReviewView, SessionError, SessionItem } from '../../shared/messages.js';
import type { ReconciledManifest, TurnChange, TurnOutcome } from '../checkpoint/types.js';
import { createReviewView, summarizeBaselineScope } from '../checkpoint/coordinator/reviewProjection.js';
import { hasExplicitCredentialEvidence, redactedErrorSummary } from './errors.js';
import { buildPromptBlocks } from './promptBlocks.js';
import type {
  TurnCheckpointDriver, TurnCommitPatch, TurnConnection, TurnCoordinatorHost,
  TurnHostState, TurnLogFlow,
} from './turnHost.js';

function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function oneLine(value: string, max: number): string {
  const clean = Array.from(value, ch => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

/** Read-only snapshot of the turn currently owned by the coordinator. */
export interface TurnView {
  readonly turnId: string;
  readonly operationId: string;
  readonly connectionId: string;
  readonly sessionId: string;
  readonly draftEpoch: number;
  readonly draftRevision: number;
  readonly draftHandled: boolean;
  readonly cancelSent: boolean;
  readonly promptSent: boolean;
  readonly promptSettled: boolean;
  readonly useCheckpoint: boolean;
  readonly settled: boolean;
  readonly userItemId: string;
}

/** Information the host needs to project a host-owned detach/reset/shutdown transition. */
export interface TurnAbandonment {
  readonly turnId: string;
  readonly operationId: string;
  readonly connectionId: string;
  readonly sessionId: string;
  readonly userItemId: string;
  readonly promptSent: boolean;
  /** Whether the turn was already marked settled before this abandon call. */
  readonly wasSettled: boolean;
}

interface ActiveTurn {
  turnId: string;
  operationId: string;
  connectionId: string;
  sessionId: string;
  draftEpoch: number;
  draftRevision: number;
  draftHandled: boolean;
  cancelSent: boolean;
  promptSent: boolean;
  promptSettled: boolean;
  useCheckpoint: boolean;
  settled: boolean;
  userItemId: string;
  readonly workspaceRoot: string;
  readonly sessionToken: number;
  readonly baselineAbort: AbortController;
  settleAbort?: AbortController;
  readonly settledPromise: Promise<void>;
  readonly resolveSettled: () => void;
}

/**
 * One coordinator per controller. All live reads, writes, tokens, barrier tickets, approvals,
 * driver calls and review projections go through the sole host instance.
 */
export class TurnCoordinator {
  private activeTurn?: ActiveTurn;
  /**
   * Identity of the one zero-change turn currently waiting on markAccepted. This is not a
   * lock or owner of the local-I/O barrier; it only proves that a stale marker completion
   * would return its own empty turn, never a newer owner's state.
   */
  private pendingEmptySettlementTurnId?: string;

  constructor(private readonly host: TurnCoordinatorHost) {}

  // ---- Narrow read/lifecycle queries for the host controller (never mutable records) ----

  /** Returns a read-only snapshot of the current turn, if any. */
  currentTurn(): TurnView | undefined {
    return this.activeTurn ? this.snapshotTurn(this.activeTurn) : undefined;
  }

  /**
   * Same live turn predicate used by Prompt terminal callbacks and permission/event gates:
   * requires a sent, non-settled Prompt, bound connection id, session token/session id and
   * running/cancelling state. It deliberately does not compare connection identity or generation.
   */
  isCurrentTurn(turnId?: string): boolean {
    const turn = this.activeTurn;
    return !!turn && (turnId === undefined || turn.turnId === turnId) && this.isTurnCurrent(turn);
  }

  /**
   * Updates the reducer-owned draftHandled flag for the still-active turn. Returns false for
   * an unknown/settled turn so an event can never mutate a stale record.
   */
  setDraftHandled(turnId: string, handled: boolean): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.turnId !== turnId || turn.settled) return false;
    turn.draftHandled = handled;
    return true;
  }

  /** Returns the current Prompt settlement promise for shutdown's bounded wait, if any. */
  waitForActiveTurn(): Promise<void> | undefined {
    return this.activeTurn?.settledPromise;
  }

  /**
   * Idempotently abandons the current turn for controller-owned detach/reset/dispose/shutdown:
   * clears active ownership, marks settled/promptSettled, aborts both local ready stages and
   * resolves the Prompt promise immediately. It never writes state, cancels approvals, sends
   * RPCs or releases local I/O. The host projects the resulting interrupted/idle state itself.
   */
  abandonActiveTurn(): TurnAbandonment | undefined {
    const turn = this.activeTurn;
    if (!turn) return undefined;
    const wasSettled = turn.settled;
    this.activeTurn = undefined;
    turn.settled = true;
    turn.promptSettled = true;
    turn.baselineAbort.abort();
    turn.settleAbort?.abort();
    turn.resolveSettled();
    return {
      turnId: turn.turnId,
      operationId: turn.operationId,
      connectionId: turn.connectionId,
      sessionId: turn.sessionId,
      userItemId: turn.userItemId,
      promptSent: turn.promptSent,
      wasSettled,
    };
  }

  // ---- Public turn entry points (thin controller delegation candidates) ----

  /**
   * Validates and synchronously registers one turn, commits preparing/running, then dispatches
   * through the protected (baseline -> synchronous marker -> Prompt) or legacy plain path.
   * Early refusals and replays only emit the unchanged snapshot receipt.
   */
  prompt(input: { operationId: string; draftEpoch: number }): Promise<void> {
    const { operationId, draftEpoch } = input;
    if (!isOperationId(operationId) || !Number.isSafeInteger(draftEpoch) || draftEpoch < 0 ||
        this.host.hasSeenOperation(operationId)) {
      this.host.receipt(isOperationId(operationId) ? { operationId } : undefined);
      return Promise.resolve();
    }
    const state = this.host.readTurnState();
    const connection = this.host.getConnection();
    const readyConnection = !state.disposed && !state.shuttingDown && state.environmentReady
      ? connection : undefined;
    const draft = state.draft;
    if (!readyConnection || state.sessionState !== 'ready' || !state.sessionId ||
        state.turnState !== 'idle' || this.activeTurn || state.configPending ||
        state.checkpointOpInFlight || state.checkpointPresent || state.reviewQueueLength > 0 ||
        state.discoveryOpInFlight || this.host.hasSettlingCheckpointIo() ||
        draftEpoch !== state.draftEpoch ||
        (draft.text.trim().length === 0 && draft.chips.length === 0)) {
      this.host.receipt({ operationId });
      return Promise.resolve();
    }

    // Synchronously: register operationId, acquire turn ownership and capture authoritative inputs.
    this.host.registerOperation(operationId);
    const turnId = this.host.createTurnId();
    const blocks = buildPromptBlocks({ ...draft, ...(state.activeEditor ? { activeEditor: state.activeEditor } : {}) });
    const signal = deferred();
    const driver = this.host.getCheckpointDriver();
    const useCheckpoint = driver !== undefined;
    const turn: ActiveTurn = {
      turnId,
      operationId,
      connectionId: readyConnection.connectionId,
      workspaceRoot: readyConnection.root,
      sessionToken: state.sessionToken,
      sessionId: state.sessionId,
      draftEpoch: state.draftEpoch,
      draftRevision: draft.draftRevision,
      draftHandled: false,
      cancelSent: false,
      promptSent: false,
      promptSettled: false,
      useCheckpoint,
      baselineAbort: new AbortController(),
      settled: false,
      userItemId: 'user-' + turnId,
      settledPromise: signal.promise,
      resolveSettled: signal.resolve,
    };
    this.activeTurn = turn;
    const userItem: SessionItem = {
      id: turn.userItemId, type: 'user', text: draft.text,
      chips: draft.chips.map(chip => ({ ...chip })),
      turnId, operationId, status: 'sending',
    };
    const items = [...state.items, userItem];
    if (driver) {
      // Acquire preparing + turn ownership synchronously before any await or baseline I/O.
      const generation = this.host.advanceCheckpointGeneration();
      this.host.commit({
        turnState: 'preparing', activeTurnId: turnId, error: null, checkpoint: undefined,
        items, approvals: [],
      }, { operationId });
      // A broadcast subscriber may cancel, reset or dispose synchronously during this commit.
      if (turn.settled || this.activeTurn !== turn) return turn.settledPromise;
      void this.runProtectedPrompt(turn, generation, readyConnection, blocks, driver);
      return turn.settledPromise;
    }
    // Draft is cleared only on first output/reducer consumption or success settlement.
    this.host.commit({
      turnState: 'running', activeTurnId: turnId, error: null, items, approvals: [],
    }, { operationId });
    // A broadcast subscriber may have cancelled or reset synchronously during commit; never send then.
    if (turn.settled || this.activeTurn !== turn) return turn.settledPromise;
    turn.promptSent = true;
    this.dispatchPrompt(turn, readyConnection, blocks);
    this.notifyPromptDispatched(turn);
    return turn.settledPromise;
  }

  /**
   * Immediate, turn-bound cancel; never queued behind Prompt settlement and never unlocked by
   * notification acknowledgement. A sent turn cancels approvals, starts one best-effort remote
   * cancel and commits cancelling (meta only when the caller supplied operationId). An unsent
   * turn settles locally with zero Prompt/remote cancel; its Prompt promise still waits for the
   * real local-I/O drain through the host.
   */
  cancel(turnId?: string, operationId?: string): void {
    const turn = this.activeTurn;
    const state = this.host.readTurnState();
    const connection = this.host.getConnection();
    if (!turn || turn.settled || state.disposed || (turnId !== undefined && turnId !== turn.turnId) ||
        !connection || connection.connectionId !== turn.connectionId ||
        state.sessionId !== turn.sessionId) {
      if (operationId) this.host.receipt({ operationId });
      return;
    }
    if (!turn.promptSent) {
      // Covers the synchronous running-commit broadcast: Prompt has not been issued yet, so
      // cancel settles locally (zero Prompt/remote cancel, draft preserved) instead of cancelling.
      turn.cancelSent = true;
      this.finishUnsentPreparation(turn, operationId);
      return;
    }
    if (turn.promptSettled || state.turnState === 'settling') {
      if (operationId) this.host.receipt({ operationId });
      return;
    }
    if (turn.cancelSent) {
      if (operationId) this.host.receipt({ operationId });
      return;
    }
    turn.cancelSent = true;
    const approvals = this.host.cancelApprovalsForTurn(turn.turnId, 'cancelled');
    try {
      void Promise.resolve(connection.client.cancel(turn.sessionId)).catch(() => {});
    } catch { /* disconnect handler owns teardown */ }
    this.host.commit({ turnState: 'cancelling', approvals }, operationId ? { operationId } : {});
  }

  // ---- Protected preparation and synchronous Prompt dispatch ----

  private async runProtectedPrompt(
    turn: ActiveTurn,
    generation: number,
    connection: TurnConnection,
    blocks: PromptBlock[],
    driver: TurnCheckpointDriver,
  ): Promise<void> {
    try {
      const baseline = await this.host.trackLocalIo(() => driver.createBaseline({
        turnId: turn.turnId, workspaceRoot: turn.workspaceRoot, signal: turn.baselineAbort.signal,
      }));
      if (!this.isPreparingCurrent(turn, generation, connection) || turn.cancelSent) return;
      const scope = summarizeBaselineScope(baseline, this.host.readTurnState().locale);
      this.host.setReviewScope(scope);
      this.host.commit({ turnState: 'running', error: null });
      // A broadcast subscriber may cancel/reset synchronously during this commit. This check
      // precedes the marker: a cancelled turn never writes SENT, sends Prompt or cancels remotely.
      if (!this.isDispatchCurrent(turn, generation, connection) || turn.cancelSent) return;
      // Marker, promptSent and the Prompt RPC share one synchronous segment. The marker is
      // never awaited, and a synchronous throw leaves the turn unsent with zero Prompt sends.
      if (driver.markPromptSent) {
        try {
          driver.markPromptSent(turn.turnId);
        } catch (error) {
          if (!this.isDispatchCurrent(turn, generation, connection) || turn.cancelSent) return;
          this.host.logTurnFailure('prompt marker', error);
          this.finishUnsentPreparation(turn, undefined, error, 'marker');
          return;
        }
      }
      // A synchronous marker hook may itself have re-entered the controller.
      if (!this.isDispatchCurrent(turn, generation, connection) || turn.cancelSent) return;
      turn.promptSent = true;
    } catch (error) {
      if (!this.isPreparingCurrent(turn, generation, connection)) return;
      this.host.logTurnFailure('baseline', error);
      this.finishUnsentPreparation(turn, undefined, error);
      return;
    }
    // No await or microtask boundary exists between the marker write above and this call.
    this.dispatchPrompt(turn, connection, blocks);
    this.notifyPromptDispatched(turn);
  }

  /** Starts the Prompt RPC synchronously and attaches handlers without awaiting the RPC. */
  private dispatchPrompt(turn: ActiveTurn, connection: TurnConnection, blocks: PromptBlock[]): void {
    let rpc: Promise<PromptResult>;
    try {
      rpc = Promise.resolve(connection.client.prompt(turn.sessionId, blocks));
    } catch (error) {
      rpc = Promise.reject(error);
    }
    void rpc.then(
      result => this.finishPromptSuccess(turn, result),
      error => this.finishPromptError(turn, error),
    ).catch(error => this.host.logTurnFailure('prompt handler', error));
  }

  private isPreparingCurrent(
    turn: ActiveTurn, generation: number, connection: TurnConnection,
  ): boolean {
    const state = this.host.readTurnState();
    return !turn.settled && this.activeTurn === turn && !state.disposed &&
      state.checkpointGeneration === generation && this.host.getConnection() === connection &&
      state.sessionId === turn.sessionId && state.turnState === 'preparing';
  }

  /** Current protected turn after its running commit, before the Prompt RPC is dispatched. */
  private isDispatchCurrent(
    turn: ActiveTurn, generation: number, connection: TurnConnection,
  ): boolean {
    const state = this.host.readTurnState();
    return !turn.settled && this.activeTurn === turn && !state.disposed && !state.shuttingDown &&
      state.checkpointGeneration === generation && this.host.getConnection() === connection &&
      state.sessionId === turn.sessionId && state.turnState === 'running';
  }

  private isTurnCurrent(turn: ActiveTurn): boolean {
    const state = this.host.readTurnState();
    const connection = this.host.getConnection();
    return !turn.settled && turn.promptSent && !turn.promptSettled && !state.disposed &&
      this.activeTurn === turn && connection?.connectionId === turn.connectionId &&
      state.sessionToken === turn.sessionToken && state.sessionId === turn.sessionId &&
      (state.turnState === 'running' || state.turnState === 'cancelling');
  }

  // ---- Unsent preparation failure/cancel ----

  /** Returns to idle with zero Prompt sent; drops the unsent bubble and preserves the draft. */
  private finishUnsentPreparation(
    turn: ActiveTurn, operationId?: string, failure?: unknown, stage: 'baseline' | 'marker' = 'baseline',
  ): void {
    if (turn.settled || this.activeTurn !== turn) return;
    turn.settled = true;
    turn.promptSettled = true;
    turn.baselineAbort.abort();
    this.activeTurn = undefined;
    this.host.advanceCheckpointGeneration();
    this.host.setReviewScope(undefined);
    // State may be idle immediately, but the Prompt promise waits until locally dispatched I/O
    // actually settles. Reset/dispose may flush this waiter without releasing the barrier.
    this.host.onLocalIoDrained(() => turn.resolveSettled());
    const state = this.host.readTurnState();
    const items = state.items.filter(item => item.id !== turn.userItemId);
    let error: SessionError | null = null;
    if (failure !== undefined) {
      const zh = state.locale === 'zh-CN';
      const code = failure && typeof failure === 'object' && typeof (failure as { code?: unknown }).code === 'string'
        ? (failure as { code: string }).code : undefined;
      const prefix = stage === 'marker'
        ? (zh ? '尚未发送：Prompt 发送标记写入失败' : 'Not sent: prompt dispatch marker could not be written')
        : (zh ? '尚未发送：文件基线建立失败' : 'Not sent: file baseline could not be created');
      const detail = redactedErrorSummary(failure);
      error = {
        kind: 'generic',
        message: oneLine(`${prefix}${code ? ` (${code})` : ''}: ${detail}`, 240),
        operationId: turn.operationId, turnId: turn.turnId,
      };
    }
    this.host.commit({
      turnState: 'idle', activeTurnId: undefined, items, checkpoint: undefined, error,
    }, { operationId: operationId ?? turn.operationId });
  }

  // ---- Prompt terminal callbacks ----

  private consumeDraft(turn: ActiveTurn, state: TurnHostState): Pick<TurnCommitPatch, 'draft'> {
    if (turn.draftHandled) return {};
    turn.draftHandled = true;
    if (state.draftEpoch !== turn.draftEpoch || state.draft.draftRevision !== turn.draftRevision) return {};
    return { draft: { text: '', chips: [], draftRevision: state.draft.draftRevision + 1 } };
  }

  private updateUserStatus(
    items: readonly SessionItem[], turn: ActiveTurn, status: 'sent' | 'failed' | 'interrupted',
  ): SessionItem[] {
    return items.map(item => item.id === turn.userItemId && item.type === 'user'
      ? (item.status === 'sending' || status === 'sent' ? { ...item, status } : item)
      : item);
  }

  private finishPromptSuccess(turn: ActiveTurn, result: PromptResult): void {
    if (!this.isTurnCurrent(turn)) return;
    turn.promptSettled = true;
    const outcome = result.stopReason === 'cancelled' || turn.cancelSent ? 'cancelled' as const : 'completed' as const;
    if (turn.useCheckpoint) {
      const approvals = this.host.cancelApprovalsForTurn(turn.turnId, 'turn_settled');
      const state = this.host.readTurnState();
      this.beginCheckpointSettlement(turn, outcome, {
        ...this.consumeDraft(turn, state),
        items: this.updateUserStatus(state.items, turn, 'sent'),
        approvals,
        ...(result.stopReason !== 'cancelled' ? { auth: 'verified' as const } : {}),
        error: null,
      }, 'sent');
      return;
    }
    turn.settled = true;
    this.activeTurn = undefined;
    turn.resolveSettled();
    const approvals = this.host.cancelApprovalsForTurn(turn.turnId, 'turn_settled');
    const state = this.host.readTurnState();
    this.host.commit({
      ...this.consumeDraft(turn, state),
      items: this.updateUserStatus(state.items, turn, 'sent'),
      approvals,
      turnState: 'idle', activeTurnId: undefined,
      ...(result.stopReason !== 'cancelled' ? { auth: 'verified' as const } : {}),
      error: null,
    }, { operationId: turn.operationId });
    this.notifyTurnSettled(turn, outcome, 'sent');
  }

  private finishPromptError(turn: ActiveTurn, error: unknown): void {
    if (!this.isTurnCurrent(turn)) return;
    turn.promptSettled = true;
    const outcome = turn.cancelSent ? 'cancelled' as const : 'failed' as const;
    if (turn.useCheckpoint) {
      const approvals = this.host.cancelApprovalsForTurn(turn.turnId, 'turn_settled');
      const credential = hasExplicitCredentialEvidence(error);
      const summary = redactedErrorSummary(error);
      const flow: TurnLogFlow = credential ? 'prompt failed (credential)' : 'prompt failed (generic)';
      this.host.logTurnFailure(flow, error);
      const sessionError: SessionError = {
        kind: credential ? 'auth_missing' : 'generic', message: summary,
        operationId: turn.operationId, turnId: turn.turnId,
      };
      const state = this.host.readTurnState();
      this.beginCheckpointSettlement(turn, outcome, {
        items: this.updateUserStatus(state.items, turn, 'failed'),
        approvals,
        auth: credential ? 'auth_missing' : 'unknown',
        error: sessionError,
      }, 'failed');
      return;
    }
    turn.settled = true;
    this.activeTurn = undefined;
    turn.resolveSettled();
    const approvals = this.host.cancelApprovalsForTurn(turn.turnId, 'turn_settled');
    const credential = hasExplicitCredentialEvidence(error);
    const summary = redactedErrorSummary(error);
    const flow: TurnLogFlow = credential ? 'prompt failed (credential)' : 'prompt failed (generic)';
    this.host.logTurnFailure(flow, error);
    const sessionError: SessionError = {
      kind: credential ? 'auth_missing' : 'generic', message: summary,
      operationId: turn.operationId, turnId: turn.turnId,
    };
    const state = this.host.readTurnState();
    this.host.commit({
      items: this.updateUserStatus(state.items, turn, 'failed'),
      approvals,
      turnState: 'idle', activeTurnId: undefined,
      auth: credential ? 'auth_missing' : 'unknown',
      error: sessionError,
    }, { operationId: turn.operationId });
    this.notifyTurnSettled(turn, outcome, 'failed');
  }

  // ---- Protected settlement ----

  private isSettlingCurrent(turn: ActiveTurn, generation: number): boolean {
    const state = this.host.readTurnState();
    return !turn.settled && turn.promptSettled && this.activeTurn === turn && !state.disposed &&
      state.checkpointGeneration === generation && state.turnState === 'settling';
  }

  /** Prompt settled (ok/cancel/fail): enter settling and reconcile with the same scope policy. */
  private beginCheckpointSettlement(
    turn: ActiveTurn, outcome: 'completed' | 'cancelled' | 'failed', basePatch: TurnCommitPatch,
    delivery: 'sent' | 'failed',
  ): void {
    const driver = this.host.getCheckpointDriver();
    if (!driver) return;
    turn.settled = false;
    const settleAbort = new AbortController();
    turn.settleAbort = settleAbort;
    // Capture before the settling commit. A synchronous broadcast re-entry may invalidate the
    // generation (reset/disconnect) during that commit; a later read would adopt the new
    // generation and wrongly start the old turn's reconcile I/O.
    const generation = this.host.readTurnState().checkpointGeneration;
    this.host.commit({
      ...basePatch, turnState: 'settling', activeTurnId: undefined, checkpoint: undefined,
    });
    // Prompt outcome and delivery are final even while file reconciliation continues.
    this.notifyTurnSettled(turn, outcome, delivery);
    // Re-read after the synchronous settling commit before starting any real I/O.
    if (!this.isSettlingCurrent(turn, generation)) return;
    void (async () => {
      try {
        const manifest = await this.host.trackLocalIo(() => driver.reconcile({
          turnId: turn.turnId, workspaceRoot: turn.workspaceRoot, outcome, signal: settleAbort.signal,
        }));
        if (!this.isSettlingCurrent(turn, generation)) return;
        this.completeCheckpointSettlement(turn, manifest);
      } catch (error) {
        if (!this.isSettlingCurrent(turn, generation)) return;
        this.host.logTurnFailure('reconcile', error);
        turn.settled = true;
        this.activeTurn = undefined;
        const view = this.buildCheckpointReview(turn, null, outcome, error);
        this.host.enqueueReview({ turnId: turn.turnId, workspaceRoot: turn.workspaceRoot, view });
        this.host.projectReview(view, { operationId: turn.operationId });
        turn.resolveSettled();
      }
    })().catch(error => this.host.logTurnFailure('settlement handler', error));
  }

  private completeCheckpointSettlement(turn: ActiveTurn, manifest: ReconciledManifest): void {
    turn.settled = true;
    this.activeTurn = undefined;
    if (manifest.changes.length === 0) {
      // No review is shown, but the unaccepted baseline/reconcile must still be superseded.
      this.pendingEmptySettlementTurnId = turn.turnId;
      void this.persistEmptySettlement(turn, manifest);
      return;
    }
    const view = this.buildCheckpointReview(turn, manifest, manifest.outcome, undefined, manifest.changes);
    this.host.enqueueReview({ turnId: turn.turnId, workspaceRoot: turn.workspaceRoot, view });
    this.host.projectReview(view, { operationId: turn.operationId });
    turn.resolveSettled();
  }

  /** Persists the no-review terminal marker before unlocking; failure retains a blocking review. */
  private async persistEmptySettlement(turn: ActiveTurn, manifest: ReconciledManifest): Promise<void> {
    const driver = this.host.getCheckpointDriver();
    const generation = this.host.readTurnState().checkpointGeneration;
    try {
      if (!driver?.markAccepted) throw new Error('checkpoint driver cannot persist terminal review state');
      await this.host.trackLocalIo(() => driver.markAccepted!(turn.turnId));
      if (this.isDisposedOrNewGeneration(generation)) {
        const recovered = this.recoverStaleEmptySettlement(turn.turnId);
        turn.resolveSettled();
        if (recovered) this.host.maybeAutoCreate();
        return;
      }
      this.host.setReviewScope(undefined);
      this.host.commit({
        turnState: 'idle', activeTurnId: undefined, checkpoint: undefined,
      }, { operationId: turn.operationId });
      turn.resolveSettled();
      this.host.maybeAutoCreate();
    } catch (error) {
      if (this.isDisposedOrNewGeneration(generation)) {
        const recovered = this.recoverStaleEmptySettlement(turn.turnId);
        turn.resolveSettled();
        if (recovered) this.host.maybeAutoCreate();
        return;
      }
      this.host.logTurnFailure('terminal marker', error);
      const view = this.buildCheckpointReview(turn, manifest, manifest.outcome, error, manifest.changes);
      this.host.enqueueReview({ turnId: turn.turnId, workspaceRoot: turn.workspaceRoot, view });
      this.host.projectReview(view, { operationId: turn.operationId });
      turn.resolveSettled();
    } finally {
      if (this.pendingEmptySettlementTurnId === turn.turnId) this.pendingEmptySettlementTurnId = undefined;
    }
  }

  private isDisposedOrNewGeneration(generation: number): boolean {
    const state = this.host.readTurnState();
    return state.disposed || state.checkpointGeneration !== generation;
  }

  /**
   * After an invalidated zero-change marker actually settles, release only this coordinator's
   * own leftover empty turn and only when no newer owner exists: no active turn, no active turn
   * id, still settling, no checkpoint/review queue. Otherwise leave every field untouched.
   */
  private recoverStaleEmptySettlement(turnId: string): boolean {
    if (this.pendingEmptySettlementTurnId !== turnId) return false;
    const state = this.host.readTurnState();
    if (state.disposed || this.activeTurn || state.turnState !== 'settling' || state.activeTurnId ||
        state.checkpointPresent || state.reviewQueueLength > 0) return false;
    this.host.commit({ turnState: 'idle', activeTurnId: undefined });
    return true;
  }

  private buildCheckpointReview(
    turn: ActiveTurn,
    manifest: ReconciledManifest | null,
    outcome: TurnOutcome,
    failure?: unknown,
    sourceChanges?: readonly TurnChange[],
  ): CheckpointReviewView {
    const scope = this.host.readReviewScope();
    const state = this.host.readTurnState();
    return createReviewView({
      turnId: turn.turnId,
      manifest,
      outcome,
      recovery: 'none',
      failure,
      scope: scope ?? null,
      revision: 1,
      sourceChanges,
      locale: state.locale,
    });
  }

  /** History hooks are optional observers; a hook failure must never block dispatch or settlement. */
  private notifyPromptDispatched(turn: ActiveTurn): void {
    try { this.host.onPromptDispatched?.(turn.turnId, turn.sessionId, turn.userItemId); } catch { /* history must not block */ }
  }

  private notifyTurnSettled(
    turn: ActiveTurn, outcome: 'completed' | 'cancelled' | 'failed', delivery: 'sent' | 'failed',
  ): void {
    try { this.host.onTurnSettled?.(turn.turnId, turn.sessionId, outcome, delivery); } catch { /* history must not block */ }
  }

  private snapshotTurn(turn: ActiveTurn): TurnView {
    return {
      turnId: turn.turnId,
      operationId: turn.operationId,
      connectionId: turn.connectionId,
      sessionId: turn.sessionId,
      draftEpoch: turn.draftEpoch,
      draftRevision: turn.draftRevision,
      draftHandled: turn.draftHandled,
      cancelSent: turn.cancelSent,
      promptSent: turn.promptSent,
      promptSettled: turn.promptSettled,
      useCheckpoint: turn.useCheckpoint,
      settled: turn.settled,
      userItemId: turn.userItemId,
    };
  }
}
