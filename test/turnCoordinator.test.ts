import { describe, expect, it } from 'vitest';
import type { PromptBlock, PromptResult } from '../src/protocol/agentClient.js';
import type {
  ApprovalRequestState, CheckpointReviewView, CheckpointScopeView, ContextChip, Locale, SessionItem,
  SessionLifecycle, TurnState,
} from '../src/shared/messages.js';
import type {
  CheckpointBaselineRequest, CheckpointReconcileRequest,
} from '../src/extension/checkpoint/service.js';
import type { BaselineManifest, ReconciledManifest, TurnChange, TurnOutcome } from '../src/extension/checkpoint/types.js';
import type { QueuedReview } from '../src/extension/checkpoint/coordinator/reviewQueueProjection.js';
import { TurnCoordinator, type TurnView } from '../src/extension/session/turnCoordinator.js';
import type {
  TurnCheckpointDriver, TurnCommitMeta, TurnCommitPatch, TurnConnection, TurnCoordinatorHost,
  TurnHostState, TurnLogFlow,
} from '../src/extension/session/turnHost.js';

const ROOT = 'D:/workspace';
const LOCALE: Locale = 'en';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function throwAfterMicrotasks(n = 16): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

async function until(predicate: () => boolean, turns = 40): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  expect(predicate()).toBe(true);
}

function scope(): CheckpointScopeView {
  return {
    protectedFileCount: 2, excludedCount: 1, excludedByReason: { sensitive: 1 },
    maxFileBytes: 4096, scopeNote: 'scope',
  };
}

function fakeBaseline(): BaselineManifest {
  return {
    files: [], excluded: [], scopePolicy: { maxFileBytes: 4096 },
  } as unknown as BaselineManifest;
}

function fakeChange(turnId: string, pathKey = 'src/a.ts'): TurnChange {
  return {
    fileId: turnId + ':' + pathKey, pathKey, changeType: 'modified', status: 'ready',
    recoverable: true, reason: null, beforeSha256: null, beforeSize: null, beforeBlob: null,
    afterSha256: null, afterSize: null, afterBlob: null, beforeLines: 1, afterLines: 2,
    addedLines: 1, removedLines: 1,
  };
}

function fakeReconcile(
  turnId: string, changes: TurnChange[], outcome: TurnOutcome = 'completed',
): ReconciledManifest {
  return {
    turnId, outcome, changes, captureSource: 'turn_end',
    summary: {
      added: 0, modified: changes.length, deleted: 0, ready: changes.length,
      excluded: 0, unrecoverable: 0,
    },
  } as unknown as ReconciledManifest;
}

function userItem(
  turnId = 'turn-1', operationId = 'op-1', status: 'sending' | 'sent' | 'failed' = 'sending',
  text = 'make changes',
): SessionItem {
  return {
    id: 'user-' + turnId, type: 'user', text, chips: [], turnId, operationId, status,
  };
}

function approvalCard(turnId = 'turn-1'): ApprovalRequestState {
  return {
    requestId: 'approval-1', turnId, sessionId: 's1', toolCallId: 'tool-1', status: 'pending',
    options: ['allow_once', 'reject_once'],
    tool: { toolCallId: 'tool-1', title: 'Run command', command: 'echo ok', paths: [] },
  };
}

class FakeConnection implements TurnConnection {
  readonly client: TurnConnection['client'];
  readonly promptCalls: Array<{ sessionId: string; blocks: PromptBlock[] }> = [];
  readonly cancelCalls: string[] = [];
  promptImpl: (sessionId: string, blocks: PromptBlock[]) => Promise<PromptResult> =
    () => new Promise<PromptResult>(() => {});
  cancelImpl: (sessionId: string) => Promise<void> = async () => {};

  constructor(readonly connectionId: string, readonly root: string, private readonly host: FakeTurnHost) {
    this.client = {
      prompt: (sessionId, blocks) => {
        this.host.calls.push('connection.prompt');
        this.promptCalls.push({ sessionId, blocks: [...blocks] });
        return this.promptImpl(sessionId, blocks);
      },
      cancel: sessionId => {
        this.host.calls.push('connection.cancel');
        this.cancelCalls.push(sessionId);
        return this.cancelImpl(sessionId);
      },
    };
  }
}

/** Fake host: records every coordinator host call and models only host-owned mechanics. */
class FakeTurnHost implements TurnCoordinatorHost {
  readonly calls: string[] = [];
  readonly commits: Array<{ patch: TurnCommitPatch; meta: TurnCommitMeta | undefined }> = [];
  readonly receipts: Array<TurnCommitMeta | undefined> = [];
  readonly enqueued: QueuedReview[] = [];
  readonly projected: Array<{ view: CheckpointReviewView; meta: TurnCommitMeta | undefined }> = [];
  readonly approvalCancels: Array<{ turnId: string; reason: 'turn_settled' | 'cancelled' }> = [];
  readonly logs: Array<{ flow: TurnLogFlow; error: unknown }> = [];
  readonly registeredOperations: string[] = [];
  readonly seenOperations = new Set<string>();
  readonly ioDrainWaiters: Array<() => void> = [];

  disposed = false;
  shuttingDown = false;
  locale: Locale = LOCALE;
  environmentReady = true;
  sessionState: SessionLifecycle = 'ready';
  sessionId: string | undefined = 's1';
  sessionToken = 1;
  turnState: TurnState = 'idle';
  activeTurnId: string | undefined;
  checkpointGeneration = 0;
  configPending = false;
  checkpointOpInFlight = false;
  checkpointPresent = false;
  reviewQueueLength = 0;
  discoveryOpInFlight = false;
  draftEpoch = 0;
  draft: { text: string; chips: ContextChip[]; draftRevision: number } =
    { text: 'make changes', chips: [], draftRevision: 1 };
  items: SessionItem[] = [];
  approvals: ApprovalRequestState[] = [];
  connection: FakeConnection | undefined;
  sessionOpBusy: 'create' | 'resume' | null = null;
  version = 0;
  autoCreateCalls = 0;
  reviewScope: CheckpointScopeView | undefined = scope();
  localIo = 0;
  ioBegins = 0;
  ioReleases = 0;

  driverEnabled = true;
  hasMarker = true;
  hasMarkAccepted = true;
  baselineImpl: (input: CheckpointBaselineRequest) => Promise<BaselineManifest> =
    async () => fakeBaseline();
  reconcileImpl: (input: CheckpointReconcileRequest) => Promise<ReconciledManifest> =
    async input => fakeReconcile(input.turnId, []);
  markPromptSentImpl: (turnId: string) => void = () => {};
  markAcceptedImpl: (turnId: string) => Promise<void> = async () => {};
  onCommit: ((patch: TurnCommitPatch, meta?: TurnCommitMeta) => void) | undefined;

  private generated = 0;

  readTurnState(): TurnHostState {
    this.calls.push('readTurnState');
    return {
      disposed: this.disposed,
      shuttingDown: this.shuttingDown,
      locale: this.locale,
      environmentReady: this.environmentReady,
      sessionState: this.sessionState,
      sessionId: this.sessionId,
      sessionToken: this.sessionToken,
      turnState: this.turnState,
      activeTurnId: this.activeTurnId,
      checkpointGeneration: this.checkpointGeneration,
      configPending: this.configPending,
      checkpointOpInFlight: this.checkpointOpInFlight,
      checkpointPresent: this.checkpointPresent,
      reviewQueueLength: this.reviewQueueLength,
      discoveryOpInFlight: this.discoveryOpInFlight,
      draftEpoch: this.draftEpoch,
      draft: { ...this.draft, chips: this.draft.chips.map(chip => ({ ...chip })) },
      items: this.items.slice(),
    };
  }

  getConnection(): TurnConnection | undefined {
    this.calls.push('getConnection');
    return this.connection;
  }

  hasSettlingCheckpointIo(): boolean {
    this.calls.push('hasSettlingCheckpointIo');
    return this.localIo > 0;
  }

  commit(patch: TurnCommitPatch, meta?: TurnCommitMeta): void {
    this.calls.push('commit');
    this.commits.push({ patch, meta });
    if (patch.turnState !== undefined) this.turnState = patch.turnState;
    if ('activeTurnId' in patch) this.activeTurnId = patch.activeTurnId;
    if (patch.items) this.items = [...patch.items];
    if (patch.approvals) this.approvals = [...patch.approvals];
    if (patch.draft) {
      this.draft = {
        text: patch.draft.text, chips: patch.draft.chips.map(chip => ({ ...chip })),
        draftRevision: patch.draft.draftRevision,
      };
    }
    if ('checkpoint' in patch) this.checkpointPresent = patch.checkpoint !== undefined;
    this.version += 1;
    this.onCommit?.(patch, meta);
  }

  receipt(meta?: TurnCommitMeta): void {
    this.calls.push('receipt');
    this.receipts.push(meta);
  }

  hasSeenOperation(operationId: string): boolean {
    this.calls.push('hasSeenOperation');
    return this.seenOperations.has(operationId);
  }

  registerOperation(operationId: string): void {
    this.calls.push('registerOperation');
    this.registeredOperations.push(operationId);
    this.seenOperations.add(operationId);
  }

  advanceCheckpointGeneration(): number {
    this.calls.push('advanceCheckpointGeneration');
    this.checkpointGeneration += 1;
    return this.checkpointGeneration;
  }

  trackLocalIo<T>(run: () => T | Promise<T>): Promise<T> {
    this.calls.push('trackLocalIo');
    this.ioBegins += 1;
    this.localIo += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.ioReleases += 1;
      this.localIo = Math.max(0, this.localIo - 1);
      if (this.localIo === 0) this.flushDrainWaiters();
    };
    try {
      return Promise.resolve(run()).then(
        value => { release(); return value; },
        error => { release(); throw error; },
      );
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  onLocalIoDrained(callback: () => void): void {
    this.calls.push('onLocalIoDrained');
    if (this.localIo === 0) callback();
    else this.ioDrainWaiters.push(callback);
  }

  getCheckpointDriver(): TurnCheckpointDriver | undefined {
    this.calls.push('getCheckpointDriver');
    if (!this.driverEnabled) return undefined;
    return {
      createBaseline: input => {
        this.calls.push('driver.createBaseline');
        return this.baselineImpl(input);
      },
      reconcile: input => {
        this.calls.push('driver.reconcile');
        return this.reconcileImpl(input);
      },
      ...(this.hasMarker ? {
        markPromptSent: (turnId: string) => {
          this.calls.push('driver.markPromptSent');
          this.markPromptSentImpl(turnId);
        },
      } : {}),
      ...(this.hasMarkAccepted ? {
        markAccepted: (turnId: string) => {
          this.calls.push('driver.markAccepted');
          return this.markAcceptedImpl(turnId);
        },
      } : {}),
    };
  }

  cancelApprovalsForTurn(turnId: string, reason: 'turn_settled' | 'cancelled'): ApprovalRequestState[] {
    this.calls.push('cancelApprovalsForTurn');
    this.approvalCancels.push({ turnId, reason });
    return this.approvals.map(card => ({ ...card }));
  }

  setReviewScope(scopeValue: CheckpointScopeView | undefined): void {
    this.calls.push('setReviewScope');
    this.reviewScope = scopeValue;
  }

  readReviewScope(): CheckpointScopeView | undefined {
    this.calls.push('readReviewScope');
    return this.reviewScope;
  }

  enqueueReview(item: QueuedReview): void {
    this.calls.push('enqueueReview');
    this.enqueued.push(item);
  }

  projectReview(view: CheckpointReviewView, meta?: TurnCommitMeta): void {
    this.calls.push('projectReview');
    this.projected.push({ view, meta });
    this.checkpointPresent = true;
    this.turnState = 'review';
    this.activeTurnId = undefined;
  }

  maybeAutoCreate(): void {
    this.calls.push('maybeAutoCreate');
    this.autoCreateCalls += 1;
  }

  createTurnId(): string {
    this.calls.push('createTurnId');
    this.generated += 1;
    return 'turn-' + this.generated;
  }

  logTurnFailure(flow: TurnLogFlow, error: unknown): void {
    this.calls.push('logTurnFailure');
    this.logs.push({ flow, error });
  }

  /** Real release: wake existing waiter callbacks without running an auto-new hook. */
  flushDrainWaiters(): void {
    for (const drained of this.ioDrainWaiters.splice(0)) drained();
  }

  /** Reset/dispose-style early flush: resolves waiters without decrementing the barrier. */
  flushDrainWaitersWithoutRelease(): void {
    for (const drained of this.ioDrainWaiters.splice(0)) drained();
  }
}

function createHarness(configure?: (host: FakeTurnHost) => void) {
  const host = new FakeTurnHost();
  configure?.(host);
  const coordinator = new TurnCoordinator(host);
  const connection = new FakeConnection('conn-1', ROOT, host);
  host.connection = connection;
  return { host, coordinator, connection };
}

/**
 * Test-only simulation of the controller-retained session entry gates. Real create/switch
 * entry guards stay in SessionController; this helper records whether their shared live
 * predicates (especially the independent local-I/O barrier) would admit the action.
 */
function attemptSessionAction(
  host: FakeTurnHost, coordinator: TurnCoordinator, kind: 'create' | 'switch',
): boolean {
  const allowed = !host.disposed && !host.shuttingDown && host.environmentReady &&
    !coordinator.currentTurn() && host.turnState === 'idle' && !host.configPending &&
    !host.checkpointOpInFlight && !host.checkpointPresent && host.reviewQueueLength === 0 &&
    !host.discoveryOpInFlight && host.sessionOpBusy === null &&
    host.sessionState !== 'creating' && host.sessionState !== 'resuming' &&
    !host.hasSettlingCheckpointIo();
  if (allowed) host.calls.push(kind === 'create' ? 'session.create' : 'session.switch');
  return allowed;
}

describe('turn coordinator prepare and dispatch', () => {
  it('writes the marker and calls Prompt in one synchronous segment with no host await between them', async () => {
    const { host, coordinator, connection } = createHarness();
    const baselineGate = deferred<BaselineManifest>();
    const promptGate = deferred<PromptResult>();
    host.baselineImpl = () => baselineGate.promise;
    const probe = { marker: false, microtaskRan: false, promptSawMicrotask: false };
    host.markPromptSentImpl = () => {
      probe.marker = true;
      // Any await inserted before the Prompt RPC yields to this earlier microtask.
      Promise.resolve().then(() => { probe.microtaskRan = true; });
    };
    connection.promptImpl = () => {
      probe.promptSawMicrotask = probe.microtaskRan;
      return promptGate.promise;
    };

    const done = coordinator.prompt({ operationId: 'op-1', draftEpoch: 0 });
    expect(host.calls).toContain('driver.createBaseline');
    expect(host.localIo).toBe(1);
    expect(host.commits[0]).toEqual({
      patch: {
        turnState: 'preparing', activeTurnId: 'turn-1', error: null, checkpoint: undefined,
        items: [userItem()], approvals: [],
      },
      meta: { operationId: 'op-1' },
    });
    expect(connection.promptCalls).toHaveLength(0);

    baselineGate.resolve(fakeBaseline());
    await until(() => connection.promptCalls.length === 1);
    expect(probe.marker).toBe(true);
    expect(probe.promptSawMicrotask).toBe(false);
    expect(connection.promptCalls[0]).toEqual({ sessionId: 's1', blocks: [{ type: 'text', text: 'make changes' }] });
    expect(host.commits[1]).toEqual({ patch: { turnState: 'running', error: null }, meta: undefined });
    const markerIndex = host.calls.indexOf('driver.markPromptSent');
    const promptIndex = host.calls.indexOf('connection.prompt');
    expect(markerIndex).toBeGreaterThan(-1);
    expect(promptIndex).toBeGreaterThan(markerIndex);
    expect(host.calls.slice(markerIndex + 1, promptIndex)).toEqual(['readTurnState', 'getConnection']);
    expect(coordinator.currentTurn()).toMatchObject({
      promptSent: true, promptSettled: false, settled: false, cancelSent: false,
    });

    promptGate.resolve({ stopReason: 'end_turn' });
    await done;
    expect(host.calls.filter(call => call === 'driver.markPromptSent')).toHaveLength(1);
    expect(host.commits[2]).toEqual({
      patch: {
        draft: { text: '', chips: [], draftRevision: 2 },
        items: [userItem('turn-1', 'op-1', 'sent')],
        approvals: [], auth: 'verified', error: null,
        turnState: 'settling', activeTurnId: undefined, checkpoint: undefined,
      },
      meta: undefined,
    });
    expect(coordinator.currentTurn()).toBeUndefined();
    expect(host.logs).toEqual([]);
  });

  it('refuses invalid/replayed/unavailable entries with only the unchanged receipt', async () => {
    type Case = { name: string; mutate?: (host: FakeTurnHost) => void; input: { operationId: string; draftEpoch: number }; receipt: { operationId: string } | undefined };
    const cases: Case[] = [
      { name: 'invalid operation id', input: { operationId: '', draftEpoch: 0 }, receipt: undefined },
      { name: 'invalid draft epoch', input: { operationId: 'op-blocked', draftEpoch: -1 }, receipt: { operationId: 'op-blocked' } },
      { name: 'stale draft epoch', input: { operationId: 'op-blocked', draftEpoch: 1 }, receipt: { operationId: 'op-blocked' } },
      { name: 'empty draft', mutate: h => { h.draft.text = '   '; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'environment not ready', mutate: h => { h.environmentReady = false; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'session not ready', mutate: h => { h.sessionState = 'resume_available'; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'session missing', mutate: h => { h.sessionId = undefined; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'turn busy', mutate: h => { h.turnState = 'running'; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'config pending', mutate: h => { h.configPending = true; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'checkpoint operation', mutate: h => { h.checkpointOpInFlight = true; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'projected review', mutate: h => { h.checkpointPresent = true; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'review queue', mutate: h => { h.reviewQueueLength = 1; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'discovery operation', mutate: h => { h.discoveryOpInFlight = true; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'settling local I/O', mutate: h => { h.localIo = 1; }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
      { name: 'seen operation', mutate: h => { h.seenOperations.add('op-blocked'); }, input: { operationId: 'op-blocked', draftEpoch: 0 }, receipt: { operationId: 'op-blocked' } },
    ];
    for (const entry of cases) {
      const { host, coordinator } = createHarness(entry.mutate);
      await expect(coordinator.prompt(entry.input)).resolves.toBeUndefined();
      expect(host.receipts, entry.name).toEqual([entry.receipt]);
      expect(host.commits, entry.name).toEqual([]);
      expect(host.registeredOperations, entry.name).toEqual([]);
      expect(host.calls, entry.name).not.toContain('driver.createBaseline');
      expect(host.calls, entry.name).not.toContain('connection.prompt');
      expect(coordinator.currentTurn(), entry.name).toBeUndefined();
    }
  });

  it('rejects a replay after a live turn without consuming new state or sending again', async () => {
    const { host, coordinator, connection } = createHarness(h => { h.driverEnabled = false; });
    const promptGate = deferred<PromptResult>();
    connection.promptImpl = () => promptGate.promise;
    const first = coordinator.prompt({ operationId: 'op-live', draftEpoch: 0 });
    const commitsAfterFirst = host.commits.length;
    await coordinator.prompt({ operationId: 'op-live', draftEpoch: 0 });
    expect(host.receipts).toEqual([{ operationId: 'op-live' }]);
    expect(host.commits).toHaveLength(commitsAfterFirst);
    expect(host.registeredOperations).toEqual(['op-live']);
    expect(connection.promptCalls).toHaveLength(1);
    promptGate.resolve({ stopReason: 'end_turn' });
    await first;
  });

  it('sends nothing when the synchronous Prompt marker write fails and preserves the draft', async () => {
    const { host, coordinator, connection } = createHarness();
    host.markPromptSentImpl = () => { throw new Error('marker disk full'); };
    const done = coordinator.prompt({ operationId: 'op-marker', draftEpoch: 0 });
    await done;
    expect(connection.promptCalls).toHaveLength(0);
    expect(connection.cancelCalls).toHaveLength(0);
    expect(host.calls).not.toContain('driver.reconcile');
    expect(host.calls).not.toContain('driver.markAccepted');
    expect(host.logs.map(entry => entry.flow)).toEqual(['prompt marker']);
    expect(host.receipts).toEqual([]);
    expect(host.draft).toEqual({ text: 'make changes', chips: [], draftRevision: 1 });
    expect(host.localIo).toBe(0);
    expect(host.checkpointGeneration).toBe(2);
    expect(coordinator.currentTurn()).toBeUndefined();
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'idle']);
    expect(host.commits[2]).toEqual({
      patch: {
        turnState: 'idle', activeTurnId: undefined, items: [], checkpoint: undefined,
        error: {
          kind: 'generic',
          message: 'Not sent: prompt dispatch marker could not be written: marker disk full',
          operationId: 'op-marker', turnId: 'turn-1',
        },
      },
      meta: { operationId: 'op-marker' },
    });
    expect(host.calls.filter(call => call === 'driver.markPromptSent')).toHaveLength(1);
  });

  it('sends nothing when baseline creation rejects or throws synchronously', async () => {
    for (const mode of ['reject', 'throw'] as const) {
      const { host, coordinator, connection } = createHarness();
      host.baselineImpl = mode === 'reject'
        ? async () => { throw new Error('baseline failed'); }
        : () => { throw new Error('baseline failed'); };
      const done = coordinator.prompt({ operationId: 'op-baseline-' + mode, draftEpoch: 0 });
      await done;
      expect(connection.promptCalls, mode).toHaveLength(0);
      expect(host.calls, mode).not.toContain('driver.markPromptSent');
      expect(host.logs.map(entry => entry.flow), mode).toEqual(['baseline']);
      expect(host.localIo, mode).toBe(0);
      expect(host.draft.text, mode).toBe('make changes');
      expect(host.commits.map(entry => entry.patch.turnState), mode).toEqual(['preparing', 'idle']);
      expect(host.commits[1]?.patch.error, mode).toMatchObject({
        kind: 'generic', message: 'Not sent: file baseline could not be created: baseline failed',
      });
      expect(host.commits[1]?.meta, mode).toEqual({ operationId: 'op-baseline-' + mode });
    }
  });

  it('keeps the optional legacy driver path working without marker or checkpoint states', async () => {
    const { host, coordinator, connection } = createHarness(h => { h.hasMarker = false; });
    const promptGate = deferred<PromptResult>();
    connection.promptImpl = () => promptGate.promise;
    const done = coordinator.prompt({ operationId: 'op-legacy', draftEpoch: 0 });
    await until(() => connection.promptCalls.length === 1);
    expect(host.calls).not.toContain('driver.markPromptSent');
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running']);
    expect(host.commits[1]).toEqual({ patch: { turnState: 'running', error: null }, meta: undefined });
    promptGate.resolve({ stopReason: 'end_turn' });
    await done;
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'settling', 'idle']);
  });
});

describe('turn synchronization re-entry', () => {
  it('cancels during the preparing commit before any baseline I/O starts', async () => {
    const { host, coordinator, connection } = createHarness();
    let reentered = false;
    host.onCommit = patch => {
      if (patch.turnState !== 'preparing' || reentered) return;
      reentered = true;
      coordinator.cancel('turn-1', 'cancel-preparing');
    };
    const done = coordinator.prompt({ operationId: 'op-prepare-cancel', draftEpoch: 0 });
    await done;
    expect(reentered).toBe(true);
    expect(host.calls).not.toContain('driver.createBaseline');
    expect(host.calls).not.toContain('driver.markPromptSent');
    expect(connection.promptCalls).toHaveLength(0);
    expect(connection.cancelCalls).toHaveLength(0);
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'idle']);
    expect(host.commits[1]).toEqual({
      patch: {
        turnState: 'idle', activeTurnId: undefined, items: [], checkpoint: undefined, error: null,
      },
      meta: { operationId: 'cancel-preparing' },
    });
    expect(host.draft.text).toBe('make changes');
    expect(host.localIo).toBe(0);
  });

  it('cancels during the protected running commit with zero marker, zero Prompt and preserved draft', async () => {
    const { host, coordinator, connection } = createHarness();
    let reentered = false;
    host.onCommit = patch => {
      if (patch.turnState !== 'running' || reentered) return;
      reentered = true;
      coordinator.cancel('turn-1', 'cancel-running');
    };
    const done = coordinator.prompt({ operationId: 'op-running-cancel', draftEpoch: 0 });
    await done;
    expect(reentered).toBe(true);
    expect(host.calls).toContain('driver.createBaseline');
    expect(host.calls).not.toContain('driver.markPromptSent');
    expect(connection.promptCalls).toHaveLength(0);
    expect(connection.cancelCalls).toHaveLength(0);
    expect(host.calls).not.toContain('driver.reconcile');
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'idle']);
    expect(host.draft.text).toBe('make changes');
  });

  it('cancels synchronously inside the marker hook, keeps SENT, and never downgrades or sends', async () => {
    const { host, coordinator, connection } = createHarness();
    host.markPromptSentImpl = turnId => { coordinator.cancel(turnId, 'cancel-in-marker'); };
    const done = coordinator.prompt({ operationId: 'op-marker-reenter', draftEpoch: 0 });
    await done;
    expect(host.calls.filter(call => call === 'driver.markPromptSent')).toHaveLength(1);
    expect(host.calls.filter(call => call === 'driver.markAccepted')).toHaveLength(0);
    expect(connection.promptCalls).toHaveLength(0);
    expect(connection.cancelCalls).toHaveLength(0);
    expect(host.calls).not.toContain('driver.reconcile');
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'idle']);
    expect(host.commits[2]).toEqual({
      patch: {
        turnState: 'idle', activeTurnId: undefined, items: [], checkpoint: undefined, error: null,
      },
      meta: { operationId: 'cancel-in-marker' },
    });
    expect(host.draft.text).toBe('make changes');
    expect(coordinator.currentTurn()).toBeUndefined();
  });

  it('starts no reconcile I/O when a synchronous reset re-enters during the settling commit', async () => {
    const { host, coordinator, connection } = createHarness();
    const baselineGate = deferred<BaselineManifest>();
    const promptGate = deferred<PromptResult>();
    const reconcileGate = deferred<ReconciledManifest>();
    host.baselineImpl = () => baselineGate.promise;
    host.reconcileImpl = () => reconcileGate.promise;
    connection.promptImpl = () => promptGate.promise;
    const done = coordinator.prompt({ operationId: 'op-settle-reset', draftEpoch: 0 });
    baselineGate.resolve(fakeBaseline());
    await until(() => connection.promptCalls.length === 1);
    let reentered = false;
    host.onCommit = patch => {
      if (patch.turnState !== 'settling' || reentered) return;
      reentered = true;
      coordinator.abandonActiveTurn();
      host.checkpointGeneration += 1;
      host.sessionToken += 1;
      host.turnState = 'idle';
      host.activeTurnId = undefined;
      host.connection = undefined;
    };
    promptGate.resolve({ stopReason: 'end_turn' });
    await done;
    expect(reentered).toBe(true);
    expect(host.calls).not.toContain('driver.reconcile');
    expect(host.calls).not.toContain('enqueueReview');
    expect(host.calls).not.toContain('projectReview');
    expect(host.calls).not.toContain('logTurnFailure');
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'settling']);
    expect(host.commits[2]?.meta).toBeUndefined();
    expect(host.localIo).toBe(0);
    expect(coordinator.currentTurn()).toBeUndefined();
  });
});

describe('turn cancellation and settlement ordering', () => {
  it('settles a successful protected turn: approvals, settling commit, reconcile, review projection', async () => {
    const { host, coordinator, connection } = createHarness();
    const promptGate = deferred<PromptResult>();
    const reconcileGate = deferred<ReconciledManifest>();
    connection.promptImpl = () => promptGate.promise;
    host.reconcileImpl = () => reconcileGate.promise;
    const done = coordinator.prompt({ operationId: 'op-settle', draftEpoch: 0 });
    await until(() => connection.promptCalls.length === 1);
    host.approvals = [approvalCard()];
    promptGate.resolve({ stopReason: 'end_turn' });
    await until(() => host.calls.includes('driver.reconcile'));

    expect(host.approvalCancels).toEqual([{ turnId: 'turn-1', reason: 'turn_settled' }]);
    expect(host.commits[2]).toEqual({
      patch: {
        draft: { text: '', chips: [], draftRevision: 2 },
        items: [userItem('turn-1', 'op-settle', 'sent')],
        approvals: [approvalCard()],
        auth: 'verified', error: null,
        turnState: 'settling', activeTurnId: undefined, checkpoint: undefined,
      },
      meta: undefined,
    });
    const cancelIndex = host.calls.indexOf('cancelApprovalsForTurn');
    const reconcileIndex = host.calls.indexOf('driver.reconcile');
    const settlingCommitIndex = host.calls.indexOf('commit', cancelIndex);
    expect(cancelIndex).toBeGreaterThan(-1);
    expect(settlingCommitIndex).toBeGreaterThan(cancelIndex);
    expect(reconcileIndex).toBeGreaterThan(settlingCommitIndex);
    expect(host.localIo).toBe(1);

    const commitsBeforeLateCancel = host.commits.length;
    coordinator.cancel('turn-1', 'late-cancel');
    expect(host.receipts).toEqual([{ operationId: 'late-cancel' }]);
    expect(host.commits).toHaveLength(commitsBeforeLateCancel);
    expect(connection.cancelCalls).toHaveLength(0);

    const manifest = fakeReconcile('turn-1', [fakeChange('turn-1')]);
    reconcileGate.resolve(manifest);
    await done;
    expect(host.enqueued).toHaveLength(1);
    expect(host.projected).toHaveLength(1);
    expect(host.enqueued[0]?.turnId).toBe('turn-1');
    expect(host.enqueued[0]?.workspaceRoot).toBe(ROOT);
    expect(host.projected[0]?.view).toMatchObject({
      turnId: 'turn-1', outcome: 'completed', recovery: 'none', reconciled: true,
      busy: false, error: null, lastResult: null, changes: [{ fileId: 'turn-1:src/a.ts', reviewState: 'unreviewed' }],
    });
    expect(host.projected[0]?.view.scope).not.toBeNull();
    expect(host.projected[0]?.meta).toEqual({ operationId: 'op-settle' });
    expect(host.calls.indexOf('enqueueReview')).toBeLessThan(host.calls.indexOf('projectReview'));
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'settling']);
    expect(coordinator.currentTurn()).toBeUndefined();
  });

  it('orders sent-cancel approvals, remote cancel and cancelling commit; duplicate/late cancels only receipt', async () => {
    const { host, coordinator, connection } = createHarness();
    const promptGate = deferred<PromptResult>();
    connection.promptImpl = () => promptGate.promise;
    let reconcileOutcome: TurnOutcome | undefined;
    host.reconcileImpl = async input => {
      reconcileOutcome = input.outcome;
      return fakeReconcile(input.turnId, []);
    };
    const done = coordinator.prompt({ operationId: 'op-cancel', draftEpoch: 0 });
    await until(() => connection.promptCalls.length === 1);
    host.approvals = [approvalCard()];
    coordinator.cancel('turn-1', 'cancel-sent');
    const cancelIndex = host.calls.lastIndexOf('cancelApprovalsForTurn');
    expect(cancelIndex).toBeGreaterThan(-1);
    expect(host.calls.slice(cancelIndex, cancelIndex + 3)).toEqual([
      'cancelApprovalsForTurn', 'connection.cancel', 'commit',
    ]);
    expect(host.approvalCancels).toEqual([{ turnId: 'turn-1', reason: 'cancelled' }]);
    expect(connection.cancelCalls).toEqual(['s1']);
    expect(host.commits.at(-1)).toEqual({
      patch: { turnState: 'cancelling', approvals: [approvalCard()] },
      meta: { operationId: 'cancel-sent' },
    });
    expect(coordinator.currentTurn()).toMatchObject({
      cancelSent: true, promptSent: true, promptSettled: false, settled: false,
    });
    expect(host.receipts).toEqual([]);

    coordinator.cancel('turn-1', 'cancel-duplicate');
    coordinator.cancel('other-turn', 'cancel-wrong-turn');
    expect(host.receipts).toEqual([
      { operationId: 'cancel-duplicate' }, { operationId: 'cancel-wrong-turn' },
    ]);
    expect(connection.cancelCalls).toEqual(['s1']);
    expect(host.commits).toHaveLength(3);

    promptGate.resolve({ stopReason: 'end_turn' });
    await done;
    expect(reconcileOutcome).toBe('cancelled');
    coordinator.cancel('turn-1', 'cancel-after-settle');
    expect(host.receipts.at(-1)).toEqual({ operationId: 'cancel-after-settle' });
    expect(connection.cancelCalls).toEqual(['s1']);
  });

  it('keeps empty meta for a sent cancel without operationId and never emits an extra receipt', async () => {
    const { host, coordinator, connection } = createHarness(h => { h.driverEnabled = false; });
    const promptGate = deferred<PromptResult>();
    connection.promptImpl = () => promptGate.promise;
    const done = coordinator.prompt({ operationId: 'op-cancel-empty-meta', draftEpoch: 0 });
    coordinator.cancel('turn-1');
    expect(host.commits[1]).toEqual({
      patch: { turnState: 'cancelling', approvals: [] }, meta: {},
    });
    expect(host.receipts).toEqual([]);
    promptGate.resolve({ stopReason: 'cancelled' });
    await done;
  });

  it('maps protected Prompt failures without consuming drafts and projects reconcile errors', async () => {
    for (const entry of [
      { error: new Error('authentication required'), kind: 'auth_missing', auth: 'auth_missing', log: 'prompt failed (credential)' },
      { error: new Error('network failed'), kind: 'generic', auth: 'unknown', log: 'prompt failed (generic)' },
    ] as const) {
      const { host, coordinator, connection } = createHarness();
      const promptGate = deferred<PromptResult>();
      connection.promptImpl = () => promptGate.promise;
      let reconcileOutcome: TurnOutcome | undefined;
      host.reconcileImpl = async input => {
        reconcileOutcome = input.outcome;
        throw new Error('reconcile failed');
      };
      const done = coordinator.prompt({ operationId: 'op-fail', draftEpoch: 0 });
      await until(() => connection.promptCalls.length === 1);
      host.approvals = [approvalCard()];
      promptGate.reject(entry.error);
      await done;
      expect(reconcileOutcome, entry.log).toBe('failed');
      expect(host.logs.map(log => log.flow), entry.log).toEqual([entry.log, 'reconcile']);
      expect(host.commits.map(commit => commit.patch.turnState), entry.log).toEqual(['preparing', 'running', 'settling']);
      const settling = host.commits[2]!.patch;
      expect(settling, entry.log).not.toHaveProperty('draft');
      expect(settling, entry.log).toMatchObject({
        items: [userItem('turn-1', 'op-fail', 'failed')],
        approvals: [approvalCard()],
        auth: entry.auth,
        error: { kind: entry.kind, message: entry.error.message, operationId: 'op-fail', turnId: 'turn-1' },
        turnState: 'settling', activeTurnId: undefined, checkpoint: undefined,
      });
      expect(host.commits[2]?.meta, entry.log).toBeUndefined();
      expect(host.draft.text, entry.log).toBe('make changes');
      expect(host.enqueued[0]?.view, entry.log).toMatchObject({
        turnId: 'turn-1', outcome: 'failed', recovery: 'none', reconciled: false,
        changes: [], error: 'reconcile failed',
      });
      expect(host.projected[0]?.meta, entry.log).toEqual({ operationId: 'op-fail' });
      expect(coordinator.currentTurn(), entry.log).toBeUndefined();
      expect(host.localIo, entry.log).toBe(0);
    }
  });

  it('settles plain turn success and failure with the original idle patches and metadata', async () => {
    const ok = createHarness(h => { h.driverEnabled = false; });
    const okGate = deferred<PromptResult>();
    ok.connection.promptImpl = () => okGate.promise;
    const okDone = ok.coordinator.prompt({ operationId: 'op-plain-ok', draftEpoch: 0 });
    expect(ok.host.commits[0]).toEqual({
      patch: {
        turnState: 'running', activeTurnId: 'turn-1', error: null,
        items: [userItem('turn-1', 'op-plain-ok')], approvals: [],
      },
      meta: { operationId: 'op-plain-ok' },
    });
    ok.host.approvals = [approvalCard()];
    okGate.resolve({ stopReason: 'end_turn' });
    await okDone;
    expect(ok.host.commits[1]).toEqual({
      patch: {
        draft: { text: '', chips: [], draftRevision: 2 },
        items: [userItem('turn-1', 'op-plain-ok', 'sent')],
        approvals: [approvalCard()],
        turnState: 'idle', activeTurnId: undefined, auth: 'verified', error: null,
      },
      meta: { operationId: 'op-plain-ok' },
    });
    expect(ok.coordinator.currentTurn()).toBeUndefined();

    const bad = createHarness(h => { h.driverEnabled = false; });
    const badGate = deferred<PromptResult>();
    bad.connection.promptImpl = () => badGate.promise;
    const badDone = bad.coordinator.prompt({ operationId: 'op-plain-bad', draftEpoch: 0 });
    bad.host.approvals = [approvalCard()];
    badGate.reject(new Error('authentication required'));
    await badDone;
    expect(bad.host.commits[1]).toEqual({
      patch: {
        items: [userItem('turn-1', 'op-plain-bad', 'failed')],
        approvals: [approvalCard()],
        turnState: 'idle', activeTurnId: undefined, auth: 'auth_missing',
        error: {
          kind: 'auth_missing', message: 'authentication required',
          operationId: 'op-plain-bad', turnId: 'turn-1',
        },
      },
      meta: { operationId: 'op-plain-bad' },
    });
    expect(bad.host.draft).toEqual({ text: 'make changes', chips: [], draftRevision: 1 });
    expect(bad.host.logs.map(log => log.flow)).toEqual(['prompt failed (credential)']);
  });
});

describe('zero-change settlement and stale completion fences', () => {
  it('keeps a zero-change turn settling on one local-I/O ticket until markAccepted completes', async () => {
    const { host, coordinator, connection } = createHarness();
    const promptGate = deferred<PromptResult>();
    const markerGate = deferred<void>();
    connection.promptImpl = () => promptGate.promise;
    host.reconcileImpl = async input => fakeReconcile(input.turnId, []);
    host.markAcceptedImpl = () => markerGate.promise;
    const done = coordinator.prompt({ operationId: 'op-zero', draftEpoch: 0 });
    await until(() => connection.promptCalls.length === 1);
    let resolved = false;
    void done.then(() => { resolved = true; });
    promptGate.resolve({ stopReason: 'end_turn' });
    await until(() => host.calls.includes('driver.markAccepted'));
    expect(host.localIo).toBe(1);
    expect(host.turnState).toBe('settling');
    expect(host.activeTurnId).toBeUndefined();
    expect(coordinator.currentTurn()).toBeUndefined();
    await throwAfterMicrotasks();
    expect(resolved).toBe(false);
    const commitsBefore = host.commits.length;
    const baselineCalls = host.calls.filter(call => call === 'driver.createBaseline').length;

    await coordinator.prompt({ operationId: 'blocked-zero-prompt', draftEpoch: 0 });
    expect(host.receipts.at(-1)).toEqual({ operationId: 'blocked-zero-prompt' });
    coordinator.cancel(undefined, 'blocked-zero-cancel');
    expect(host.receipts.at(-1)).toEqual({ operationId: 'blocked-zero-cancel' });
    expect(attemptSessionAction(host, coordinator, 'create')).toBe(false);
    expect(attemptSessionAction(host, coordinator, 'switch')).toBe(false);
    expect(host.commits).toHaveLength(commitsBefore);
    expect(host.registeredOperations).toEqual(['op-zero']);
    expect(host.calls.filter(call => call === 'driver.createBaseline')).toHaveLength(baselineCalls);
    expect(connection.promptCalls).toHaveLength(1);
    expect(connection.cancelCalls).toHaveLength(0);
    expect(host.localIo).toBe(1);

    markerGate.resolve();
    await done;
    expect(resolved).toBe(true);
    expect(host.localIo).toBe(0);
    expect(host.commits.at(-1)).toEqual({
      patch: { turnState: 'idle', activeTurnId: undefined, checkpoint: undefined },
      meta: { operationId: 'op-zero' },
    });
    expect(host.reviewScope).toBeUndefined();
    expect(host.autoCreateCalls).toBe(1);
    expect(host.enqueued).toHaveLength(0);
    expect(host.projected).toHaveLength(0);
    expect(host.calls.indexOf('driver.markAccepted')).toBeLessThan(host.calls.indexOf('maybeAutoCreate'));
    expect(coordinator.currentTurn()).toBeUndefined();
  });

  it('projects a blocking error review when the current terminal marker fails', async () => {
    const { host, coordinator, connection } = createHarness();
    const promptGate = deferred<PromptResult>();
    connection.promptImpl = () => promptGate.promise;
    host.reconcileImpl = async input => fakeReconcile(input.turnId, []);
    host.markAcceptedImpl = async () => { throw new Error('terminal disk full'); };
    const done = coordinator.prompt({ operationId: 'op-zero-fail', draftEpoch: 0 });
    await until(() => connection.promptCalls.length === 1);
    promptGate.resolve({ stopReason: 'end_turn' });
    await done;
    expect(host.logs.map(log => log.flow)).toEqual(['terminal marker']);
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'settling']);
    expect(host.enqueued[0]?.view).toMatchObject({
      turnId: 'turn-1', outcome: 'completed', recovery: 'none', reconciled: true,
      changes: [], error: 'terminal disk full',
    });
    expect(host.projected[0]?.meta).toEqual({ operationId: 'op-zero-fail' });
    expect(host.localIo).toBe(0);
    expect(host.autoCreateCalls).toBe(0);
    expect(coordinator.currentTurn()).toBeUndefined();
  });

  it('recovers only its own empty turn after a stale marker settles on a direct ready reconnect', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const { host, coordinator, connection } = createHarness();
      const promptGate = deferred<PromptResult>();
      const markerGate = deferred<void>();
      connection.promptImpl = () => promptGate.promise;
      host.reconcileImpl = async input => fakeReconcile(input.turnId, []);
      host.markAcceptedImpl = () => markerGate.promise;
      const done = coordinator.prompt({ operationId: 'op-zero-' + outcome, draftEpoch: 0 });
      await until(() => connection.promptCalls.length === 1);
      let resolved = false;
      void done.then(() => { resolved = true; });
      promptGate.resolve({ stopReason: 'end_turn' });
      await until(() => host.calls.includes('driver.markAccepted'));
      expect(host.localIo, outcome).toBe(1);
      expect(host.turnState, outcome).toBe('settling');
      expect(host.activeTurnId, outcome).toBeUndefined();

      // Direct ready reconnect with no old connection: invalidate generations while the
      // already-dispatched marker remains unsettled. State must stay fail-closed.
      host.connection = undefined;
      host.checkpointGeneration += 1;
      host.sessionToken += 1;
      host.sessionState = 'resume_available';
      host.environmentReady = true;
      const reconnect = new FakeConnection('conn-reconnected', ROOT, host);
      host.connection = reconnect;
      expect(host.turnState, outcome).toBe('settling');
      expect(host.localIo, outcome).toBe(1);
      await coordinator.prompt({ operationId: 'blocked-reconnect-' + outcome, draftEpoch: 0 });
      expect(host.receipts.at(-1), outcome).toEqual({ operationId: 'blocked-reconnect-' + outcome });
      coordinator.cancel(undefined, 'blocked-reconnect-cancel-' + outcome);
      expect(host.receipts.at(-1), outcome).toEqual({ operationId: 'blocked-reconnect-cancel-' + outcome });
      expect(attemptSessionAction(host, coordinator, 'create'), outcome).toBe(false);
      expect(attemptSessionAction(host, coordinator, 'switch'), outcome).toBe(false);
      expect(host.commits.map(entry => entry.patch.turnState), outcome).toEqual(['preparing', 'running', 'settling']);
      expect(connection.promptCalls, outcome).toHaveLength(1);
      expect(reconnect.cancelCalls, outcome).toHaveLength(0);
      await throwAfterMicrotasks();
      expect(resolved, outcome).toBe(false);

      if (outcome === 'resolve') markerGate.resolve();
      else markerGate.reject(new Error('old marker failed'));
      await done;
      expect(resolved, outcome).toBe(true);
      expect(host.localIo, outcome).toBe(0);
      expect(host.logs, outcome).toEqual([]);
      expect(host.enqueued, outcome).toEqual([]);
      expect(host.projected, outcome).toEqual([]);
      expect(host.commits.at(-1), outcome).toEqual({
        patch: { turnState: 'idle', activeTurnId: undefined }, meta: undefined,
      });
      expect(host.turnState, outcome).toBe('idle');
      expect(host.activeTurnId, outcome).toBeUndefined();
      expect(host.checkpointPresent, outcome).toBe(false);
      expect(host.connection, outcome).toBe(reconnect);
      expect(host.autoCreateCalls, outcome).toBe(1);
      expect(coordinator.currentTurn(), outcome).toBeUndefined();
    }
  });

  it('a stale zero-change marker never backfills newer state and only resolves its own prompt', async () => {
    const guards = [
      { name: 'reset', mutate: (host: FakeTurnHost) => { host.turnState = 'idle'; } },
      { name: 'disposed', mutate: (host: FakeTurnHost) => { host.disposed = true; } },
      { name: 'newer projected review', mutate: (host: FakeTurnHost) => { host.checkpointPresent = true; } },
      { name: 'newer review queue', mutate: (host: FakeTurnHost) => { host.reviewQueueLength = 1; } },
      { name: 'newer active turn id', mutate: (host: FakeTurnHost) => { host.activeTurnId = 'newer-turn'; } },
    ];
    for (const guard of guards) {
      for (const outcome of ['resolve', 'reject'] as const) {
        const { host, coordinator, connection } = createHarness();
        const promptGate = deferred<PromptResult>();
        const markerGate = deferred<void>();
        connection.promptImpl = () => promptGate.promise;
        host.reconcileImpl = async input => fakeReconcile(input.turnId, []);
        host.markAcceptedImpl = () => markerGate.promise;
        const done = coordinator.prompt({ operationId: 'op-guard', draftEpoch: 0 });
        await until(() => connection.promptCalls.length === 1);
        let resolved = false;
        void done.then(() => { resolved = true; });
        promptGate.resolve({ stopReason: 'end_turn' });
        await until(() => host.calls.includes('driver.markAccepted'));
        const commitsBefore = host.commits.length;
        host.checkpointGeneration += 1;
        guard.mutate(host);
        if (outcome === 'resolve') markerGate.resolve();
        else markerGate.reject(new Error('stale marker failure'));
        await done;
        const label = guard.name + '/' + outcome;
        expect(resolved, label).toBe(true);
        expect(host.localIo, label).toBe(0);
        expect(host.commits, label).toHaveLength(commitsBefore);
        expect(host.enqueued, label).toEqual([]);
        expect(host.projected, label).toEqual([]);
        expect(host.logs, label).toEqual([]);
        expect(host.autoCreateCalls, label).toBe(0);
        expect(coordinator.currentTurn(), label).toBeUndefined();
      }
    }
  });

  it('invalidated reconcile resolve/reject release the barrier with zero stale side effects', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const { host, coordinator, connection } = createHarness();
      const promptGate = deferred<PromptResult>();
      const reconcileGate = deferred<ReconciledManifest>();
      connection.promptImpl = () => promptGate.promise;
      host.reconcileImpl = () => reconcileGate.promise;
      const done = coordinator.prompt({ operationId: 'op-stale-reconcile-' + outcome, draftEpoch: 0 });
      await until(() => connection.promptCalls.length === 1);
      promptGate.resolve({ stopReason: 'end_turn' });
      await until(() => host.calls.includes('driver.reconcile'));
      expect(host.localIo, outcome).toBe(1);
      const commitsBefore = host.commits.length;
      coordinator.abandonActiveTurn();
      host.checkpointGeneration += 1;
      host.sessionToken += 1;
      host.turnState = 'interrupted';
      host.connection = undefined;
      if (outcome === 'resolve') reconcileGate.resolve(fakeReconcile('turn-1', [fakeChange('turn-1')]));
      else reconcileGate.reject(new Error('stale reconcile failed'));
      await throwAfterMicrotasks();
      expect(host.localIo, outcome).toBe(0);
      expect(host.commits, outcome).toHaveLength(commitsBefore);
      expect(host.enqueued, outcome).toEqual([]);
      expect(host.projected, outcome).toEqual([]);
      expect(host.logs, outcome).toEqual([]);
      expect(host.autoCreateCalls, outcome).toBe(0);
      expect(coordinator.currentTurn(), outcome).toBeUndefined();
      await done;
    }
  });

  it('Prompt resolve/reject after connection replacement produces zero side effects', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const { host, coordinator, connection } = createHarness();
      const promptGate = deferred<PromptResult>();
      connection.promptImpl = () => promptGate.promise;
      let resolved = false;
      const done = coordinator.prompt({ operationId: 'op-stale-rpc-' + outcome, draftEpoch: 0 });
      void done.then(() => { resolved = true; });
      await until(() => connection.promptCalls.length === 1);
      const commitsBefore = host.commits.length;
      host.connection = new FakeConnection('conn-2', ROOT, host);
      host.sessionToken += 1;
      host.checkpointGeneration += 1;
      if (outcome === 'resolve') promptGate.resolve({ stopReason: 'end_turn' });
      else promptGate.reject(new Error('stale prompt failed'));
      await throwAfterMicrotasks();
      expect(resolved, outcome).toBe(false);
      expect(host.commits, outcome).toHaveLength(commitsBefore);
      expect(host.approvalCancels, outcome).toEqual([]);
      expect(host.calls, outcome).not.toContain('driver.reconcile');
      expect(host.calls, outcome).not.toContain('enqueueReview');
      expect(host.calls, outcome).not.toContain('projectReview');
      expect(host.logs, outcome).toEqual([]);
      expect(connection.cancelCalls, outcome).toEqual([]);
    }
  });
});

describe('local checkpoint I/O barrier during turn entry', () => {
  it('blocks send/cancel/new-session/switch while cancelled baseline I/O is unresolved, for resolve and reject', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const { host, coordinator, connection } = createHarness();
      const baselineGate = deferred<BaselineManifest>();
      host.baselineImpl = () => baselineGate.promise;
      let oldResolved = false;
      const oldDone = coordinator.prompt({ operationId: 'op-old-' + outcome, draftEpoch: 0 });
      void oldDone.then(() => { oldResolved = true; });
      expect(host.calls, outcome).toContain('driver.createBaseline');
      coordinator.cancel('turn-1', 'cancel-unsent-' + outcome);
      expect(host.localIo, outcome).toBe(1);
      expect(host.turnState, outcome).toBe('idle');
      expect(host.activeTurnId, outcome).toBeUndefined();
      expect(coordinator.currentTurn(), outcome).toBeUndefined();
      expect(host.commits.map(entry => entry.patch.turnState), outcome).toEqual(['preparing', 'idle']);
      expect(host.commits[1]?.meta, outcome).toEqual({ operationId: 'cancel-unsent-' + outcome });
      expect(host.draft.text, outcome).toBe('make changes');
      await throwAfterMicrotasks();
      expect(oldResolved, outcome).toBe(false);

      const commitsBefore = host.commits.length;
      const baselineCallsBefore = host.calls.filter(call => call === 'driver.createBaseline').length;
      await coordinator.prompt({ operationId: 'blocked-send-' + outcome, draftEpoch: 0 });
      expect(host.receipts.at(-1), outcome).toEqual({ operationId: 'blocked-send-' + outcome });
      coordinator.cancel(undefined, 'blocked-cancel-' + outcome);
      expect(host.receipts.at(-1), outcome).toEqual({ operationId: 'blocked-cancel-' + outcome });
      expect(attemptSessionAction(host, coordinator, 'create'), outcome).toBe(false);
      expect(attemptSessionAction(host, coordinator, 'switch'), outcome).toBe(false);
      expect(host.commits, outcome).toHaveLength(commitsBefore);
      expect(host.registeredOperations, outcome).toEqual(['op-old-' + outcome]);
      expect(host.calls.filter(call => call === 'driver.createBaseline'), outcome).toHaveLength(baselineCallsBefore);
      expect(connection.promptCalls, outcome).toHaveLength(0);
      expect(connection.cancelCalls, outcome).toHaveLength(0);
      expect(host.localIo, outcome).toBe(1);

      if (outcome === 'resolve') baselineGate.resolve(fakeBaseline());
      else baselineGate.reject(new Error('old baseline failed'));
      await oldDone;
      expect(oldResolved, outcome).toBe(true);
      expect(host.localIo, outcome).toBe(0);
      expect(host.turnState, outcome).toBe('idle');
      expect(host.logs, outcome).toEqual([]);
      expect(host.draft.text, outcome).toBe('make changes');
      expect(attemptSessionAction(host, coordinator, 'create'), outcome).toBe(true);
      expect(attemptSessionAction(host, coordinator, 'switch'), outcome).toBe(true);

      host.baselineImpl = async () => fakeBaseline();
      const nextPromptGate = deferred<PromptResult>();
      connection.promptImpl = () => nextPromptGate.promise;
      const next = coordinator.prompt({ operationId: 'next-' + outcome, draftEpoch: 0 });
      await until(() => connection.promptCalls.length === 1);
      expect(host.commits.at(-1)?.patch.turnState, outcome).toBe('running');
      nextPromptGate.resolve({ stopReason: 'end_turn' });
      await next;
      expect(host.turnState, outcome).toBe('idle');
      expect(host.localIo, outcome).toBe(0);
      expect(host.registeredOperations, outcome).toEqual(['op-old-' + outcome, 'next-' + outcome]);
    }
  });

  it('registers the barrier before a synchronous local-I/O throw and blocks re-entrant turn/session actions', async () => {
    const { host, coordinator, connection } = createHarness();
    const promptGate = deferred<PromptResult>();
    connection.promptImpl = () => promptGate.promise;
    host.reconcileImpl = async input => fakeReconcile(input.turnId, []);
    const observed = { localIo: 0, newSession: true, switched: true, promptCalls: 0 };
    host.markAcceptedImpl = () => {
      observed.localIo = host.localIo;
      observed.promptCalls = connection.promptCalls.length;
      void coordinator.prompt({ operationId: 'blocked-sync-send', draftEpoch: host.draftEpoch });
      coordinator.cancel(undefined, 'blocked-sync-cancel');
      observed.newSession = attemptSessionAction(host, coordinator, 'create');
      observed.switched = attemptSessionAction(host, coordinator, 'switch');
      throw new Error('sync terminal marker throw');
    };
    const done = coordinator.prompt({ operationId: 'op-sync-throw', draftEpoch: 0 });
    await until(() => connection.promptCalls.length === 1);
    promptGate.resolve({ stopReason: 'end_turn' });
    await done;
    expect(observed).toEqual({ localIo: 1, newSession: false, switched: false, promptCalls: 1 });
    expect(host.receipts).toEqual([
      { operationId: 'blocked-sync-send' }, { operationId: 'blocked-sync-cancel' },
    ]);
    expect(host.registeredOperations).toEqual(['op-sync-throw']);
    expect(connection.promptCalls).toHaveLength(1);
    expect(connection.cancelCalls).toHaveLength(0);
    expect(host.calls).not.toContain('session.create');
    expect(host.calls).not.toContain('session.switch');
    expect(host.localIo).toBe(0);
    expect(host.logs.map(entry => entry.flow)).toEqual(['terminal marker']);
    expect(host.commits.map(entry => entry.patch.turnState)).toEqual(['preparing', 'running', 'settling']);
    expect(host.enqueued[0]?.view).toMatchObject({
      turnId: 'turn-1', outcome: 'completed', reconciled: true, changes: [], error: 'sync terminal marker throw',
    });
    expect(host.projected[0]?.meta).toEqual({ operationId: 'op-sync-throw' });
    expect(host.autoCreateCalls).toBe(0);
    expect(coordinator.currentTurn()).toBeUndefined();
  });
});
