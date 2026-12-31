import { describe, expect, it, vi } from 'vitest';
import type {
  CheckpointChangeView, CheckpointReviewView, CheckpointScopeView, Locale, TurnState,
} from '../src/shared/messages.js';
import type {
  CheckpointClearDriverView,
  CheckpointCommitMeta,
  CheckpointCoordinatorState,
  CheckpointFailureFlow,
  CheckpointOperationToken,
  CheckpointReviewCommitPatch,
  CheckpointReviewDriverView,
  ReviewCoordinatorHost,
} from '../src/extension/checkpoint/coordinator/host.js';
import { ReviewCoordinator } from '../src/extension/checkpoint/coordinator/reviewCoordinator.js';
import { buildRecoveryReview, checkpointScopeNote } from '../src/extension/checkpoint/coordinator/reviewProjection.js';
import type { QueuedReview } from '../src/extension/checkpoint/coordinator/reviewQueueProjection.js';
import type { CheckpointRecoveryCandidate } from '../src/extension/checkpoint/service.js';
import type { BaselineManifest } from '../src/extension/checkpoint/types.js';
import { redactedErrorSummary } from '../src/extension/session/errors.js';

const ROOT = 'D:/workspace';
const OTHER_ROOT = 'D:/other-root';

function scope(overrides: Partial<CheckpointScopeView> = {}): CheckpointScopeView {
  return {
    protectedFileCount: 2,
    excludedCount: 1,
    excludedByReason: { sensitive: 1 },
    maxFileBytes: 4096,
    scopeNote: checkpointScopeNote('en'),
    ...overrides,
  };
}

function changeView(fileId: string, overrides: Partial<CheckpointChangeView> = {}): CheckpointChangeView {
  return {
    fileId,
    pathKey: 'src/' + fileId + '.ts',
    changeType: 'modified',
    status: 'ready',
    recoverable: true,
    reason: null,
    addedLines: 1,
    removedLines: 1,
    reviewState: 'unreviewed',
    ...overrides,
  };
}

function makeReview(turnId: string, overrides: Partial<CheckpointReviewView> = {}): CheckpointReviewView {
  return {
    turnId,
    revision: 1,
    status: 'review',
    outcome: 'completed',
    changes: [changeView('f-1'), changeView('f-2')],
    summary: { added: 0, modified: 2, deleted: 0, ready: 2, excluded: 0, unrecoverable: 0 },
    addedLines: 2,
    removedLines: 2,
    lineStatsPartial: false,
    reconciled: true,
    recovery: 'none',
    busy: false,
    scope: scope(),
    lastResult: null,
    error: null,
    ...overrides,
  };
}

function fakeBaseline(): BaselineManifest {
  return {
    files: [],
    excluded: [],
    scopePolicy: { maxFileBytes: 4096 },
  } as unknown as BaselineManifest;
}

function pendingReview(turnId: string): CheckpointReviewView {
  return buildRecoveryReview({
    turnId,
    baseline: fakeBaseline(),
    reconcile: null,
    captureSource: null,
  }, 'en', 1);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface MutableReviewHostState {
  disposed: boolean;
  shuttingDown: boolean;
  locale: Locale;
  turnState: TurnState;
  checkpoint: CheckpointReviewView | undefined;
  environmentRestricted: boolean;
  connectionRoot: string | undefined;
  checkpointOpInFlight: boolean;
  discoveryOpInFlight: boolean;
}

/**
 * Fake host that records every host call and models the controller-owned pieces: the single
 * review queue, operation token/registry, local-I/O barrier, commit/receipt path, driver views
 * and confirmation. Scenario methods below simulate reset/disconnect/root changes without
 * recording host calls, so assertions can distinguish coordinator calls from environment changes.
 */
class FakeReviewHost implements ReviewCoordinatorHost {
  calls: string[] = [];
  commits: Array<{ patch: CheckpointReviewCommitPatch; meta: CheckpointCommitMeta | undefined }> = [];
  receipts: Array<CheckpointCommitMeta | undefined> = [];
  failures: Array<{ flow: CheckpointFailureFlow; error: unknown }> = [];
  state: MutableReviewHostState = {
    disposed: false,
    shuttingDown: false,
    locale: 'en',
    turnState: 'idle',
    checkpoint: undefined,
    environmentRestricted: false,
    connectionRoot: ROOT,
    checkpointOpInFlight: false,
    discoveryOpInFlight: false,
  };
  /** The one queue. Its array identity never changes; only replaceReviewQueue rewrites contents. */
  readonly queue: QueuedReview[] = [];
  replacements: Array<readonly QueuedReview[]> = [];
  reviewScope: CheckpointScopeView | undefined;
  seenOperations = new Set<string>();
  checkpointGeneration = 0;
  checkpointOpToken = 0;
  busyOperationId: string | undefined;
  activeTurnOperationId: string | undefined;
  configPending = false;
  configOpId: string | undefined;
  localIo = 0;
  ioBegins = 0;
  ioReleases = 0;
  version = 0;
  autoCreateCalls = 0;
  createdOperationIds: string[] = [];
  private generated = 0;
  nextGeneratedId: string | undefined;
  private ioWaiters: Array<() => void> = [];
  reviewDriver: CheckpointReviewDriverView | undefined;
  clearDriver: CheckpointClearDriverView | undefined;
  confirmImpl: ((turnId: string) => boolean | Promise<boolean>) | undefined;
  confirmCalls: string[] = [];
  onCommit: ((host: FakeReviewHost) => void) | undefined;

  // ---- narrow state ----

  readCoordinatorState(): CheckpointCoordinatorState {
    this.calls.push('readCoordinatorState');
    return {
      disposed: this.state.disposed,
      shuttingDown: this.state.shuttingDown,
      locale: this.state.locale,
      turnState: this.state.turnState,
      checkpoint: this.state.checkpoint,
      environmentRestricted: this.state.environmentRestricted,
      connectionRoot: this.state.connectionRoot,
      checkpointOpInFlight: this.state.checkpointOpInFlight,
      discoveryOpInFlight: this.state.discoveryOpInFlight,
    };
  }

  hasSettlingCheckpointIo(): boolean {
    this.calls.push('hasSettlingCheckpointIo');
    return this.localIo > 0;
  }

  // ---- sole commit/receipt path ----

  commit(patch: CheckpointReviewCommitPatch, meta?: CheckpointCommitMeta): void {
    this.calls.push('commit');
    this.commits.push({ patch, meta });
    if ('checkpoint' in patch) this.state.checkpoint = patch.checkpoint;
    if (patch.turnState !== undefined) this.state.turnState = patch.turnState;
    this.version += 1;
    this.onCommit?.(this);
  }

  receipt(meta?: CheckpointCommitMeta): void {
    this.calls.push('receipt');
    this.receipts.push(meta);
  }

  // ---- one operation registry and one token gate ----

  hasSeenOperation(operationId: string): boolean {
    this.calls.push('hasSeenOperation');
    return this.seenOperations.has(operationId);
  }

  private activeId(id: string): boolean {
    return this.activeTurnOperationId === id ||
      (this.state.checkpointOpInFlight && this.busyOperationId === id) ||
      (this.configPending && this.configOpId === id);
  }

  isOperationActive(operationId: string): boolean {
    this.calls.push('isOperationActive');
    return this.activeId(operationId);
  }

  private rememberOperation(operationId: string): void {
    this.seenOperations.add(operationId);
    if (this.seenOperations.size > 1024) {
      const oldest = this.seenOperations.values().next().value;
      if (oldest !== undefined && !this.activeId(oldest)) this.seenOperations.delete(oldest);
    }
  }

  registerOperation(operationId: string): void {
    this.calls.push('registerOperation');
    this.rememberOperation(operationId);
  }

  beginCheckpointOperation(operationId: string): CheckpointOperationToken {
    this.calls.push('beginCheckpointOperation');
    this.rememberOperation(operationId);
    const generation = this.checkpointGeneration;
    const opToken = ++this.checkpointOpToken;
    this.state.checkpointOpInFlight = true;
    this.busyOperationId = operationId;
    return { operationId, generation, opToken };
  }

  isCheckpointOperationCurrent(
    token: CheckpointOperationToken, turnId: string, revision: number,
  ): boolean {
    this.calls.push('isCheckpointOperationCurrent');
    const cp = this.state.checkpoint;
    return !this.state.disposed && !this.state.shuttingDown &&
      token.generation === this.checkpointGeneration && token.opToken === this.checkpointOpToken &&
      this.state.checkpointOpInFlight && this.state.turnState === 'review' && !!cp &&
      cp.turnId === turnId && cp.revision === revision;
  }

  canCommitCheckpointFailure(
    token: CheckpointOperationToken, turnId: string, requireReviewTurnState: boolean,
  ): boolean {
    this.calls.push('canCommitCheckpointFailure');
    const cp = this.state.checkpoint;
    return !this.state.disposed && token.generation === this.checkpointGeneration &&
      token.opToken === this.checkpointOpToken && cp?.turnId === turnId &&
      (!requireReviewTurnState || this.state.turnState === 'review');
  }

  isCheckpointOperationTokenCurrent(token: CheckpointOperationToken): boolean {
    this.calls.push('isCheckpointOperationTokenCurrent');
    return !this.state.disposed && token.generation === this.checkpointGeneration &&
      token.opToken === this.checkpointOpToken;
  }

  releaseCheckpointOperation(token: CheckpointOperationToken): void {
    this.calls.push('releaseCheckpointOperation');
    if (this.checkpointOpToken === token.opToken) {
      this.state.checkpointOpInFlight = false;
      this.busyOperationId = undefined;
    }
  }

  // ---- one shared local-I/O barrier ----

  private wakeIoWaiters(): void {
    for (const wake of this.ioWaiters.splice(0)) wake();
  }

  beginCheckpointLocalIo(): () => void {
    this.calls.push('beginCheckpointLocalIo');
    this.localIo += 1;
    this.ioBegins += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.ioReleases += 1;
      this.localIo = Math.max(0, this.localIo - 1);
      if (this.localIo === 0) this.wakeIoWaiters();
    };
  }

  trackCheckpointLocalIo<T>(run: () => T | Promise<T>): Promise<T> {
    this.calls.push('trackCheckpointLocalIo');
    const release = this.beginCheckpointLocalIo();
    try {
      return Promise.resolve(run()).finally(release);
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  waitForCheckpointIoDrain(): Promise<void> {
    this.calls.push('waitForCheckpointIoDrain');
    if (this.localIo === 0 || this.state.disposed) return Promise.resolve();
    return new Promise<void>(resolve => { this.ioWaiters.push(resolve); });
  }

  clearCheckpointBusyState(turnId: string, revision: number, operationId: string): void {
    this.calls.push('clearCheckpointBusyState');
    const current = this.state.checkpoint;
    if (!this.state.disposed && current?.turnId === turnId && current.revision === revision && current.busy) {
      const next = { ...current, busy: false };
      this.syncView(next);
      this.commit({ checkpoint: next }, { operationId });
    } else {
      this.receipt({ operationId });
    }
  }

  // ---- one queue, scope memory and auto-new ----

  readReviewQueue(): readonly QueuedReview[] {
    this.calls.push('readReviewQueue');
    return this.queue;
  }

  replaceReviewQueue(queue: readonly QueuedReview[]): void {
    this.calls.push('replaceReviewQueue');
    this.replacements.push([...queue]);
    this.queue.splice(0, this.queue.length, ...queue.map(item => ({ ...item })));
  }

  setReviewScope(scope: CheckpointScopeView | undefined): void {
    this.calls.push('setReviewScope');
    this.reviewScope = scope;
  }

  maybeAutoCreate(): void {
    this.calls.push('maybeAutoCreate');
    this.autoCreateCalls += 1;
  }

  // ---- diagnostics ----

  logCheckpointFailure(flow: CheckpointFailureFlow, error: unknown): void {
    this.calls.push('logCheckpointFailure');
    this.failures.push({ flow, error });
  }

  // ---- review-only host methods ----

  getReviewDriver(): CheckpointReviewDriverView | undefined {
    this.calls.push('getReviewDriver');
    return this.reviewDriver;
  }

  getClearDriver(): CheckpointClearDriverView | undefined {
    this.calls.push('getClearDriver');
    return this.clearDriver;
  }

  createOperationId(): string {
    this.calls.push('createOperationId');
    const id = this.nextGeneratedId !== undefined ? this.nextGeneratedId : 'auto-op-' + (++this.generated);
    this.createdOperationIds.push(id);
    return id;
  }

  confirmClear(turnId: string): Promise<boolean> {
    this.calls.push('confirmClear');
    this.confirmCalls.push(turnId);
    return this.confirmImpl ? Promise.resolve(this.confirmImpl(turnId)) : Promise.resolve(false);
  }

  // ---- internal helpers and scenario controls (not host methods) ----

  private syncView(view: CheckpointReviewView): void {
    const index = this.queue.findIndex(item => item.turnId === view.turnId);
    if (index >= 0) {
      const current = this.queue[index]!;
      this.queue[index] = { ...current, view };
      return;
    }
    this.queue.push({ turnId: view.turnId, workspaceRoot: this.state.connectionRoot ?? '', view });
  }

  private normalized(view: CheckpointReviewView): CheckpointReviewView {
    let next = view;
    if (next.busy) next = { ...next, busy: false };
    if (this.localIo > 0) {
      if (next.settling !== true) next = { ...next, settling: true };
    } else if (next.settling !== undefined) {
      next = { ...next };
      delete next.settling;
    }
    return next;
  }

  private normalizeQueue(): void {
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i]!;
      const view = this.normalized(item.view);
      if (view !== item.view) this.queue[i] = { ...item, view };
    }
  }

  /** Mirrors invalidateInFlightOps: advance tokens and drop in-flight ownership. */
  invalidateOps(): void {
    this.checkpointGeneration += 1;
    this.checkpointOpToken += 1;
    this.state.checkpointOpInFlight = false;
    this.busyOperationId = undefined;
    this.state.discoveryOpInFlight = false;
  }

  /** Disconnect: tokens advance, visible projection/queue keep reviews but lose busy/settling. */
  disconnect(): void {
    this.invalidateOps();
    if (this.state.checkpoint) this.state.checkpoint = this.normalized(this.state.checkpoint);
    this.normalizeQueue();
    this.version += 1;
  }

  /** Same-root reset: tokens advance and the projection is hidden while reviews stay queued. */
  resetForBoot(): void {
    this.invalidateOps();
    if (this.state.checkpoint) this.syncView(this.normalized(this.state.checkpoint));
    this.state.checkpoint = undefined;
    this.state.turnState = 'idle';
    this.reviewScope = undefined;
    this.normalizeQueue();
    this.version += 1;
  }

  /** Root change: tokens advance and the old projection is hidden; reviews remain owned by the queue. */
  changeRoot(root: string): void {
    this.invalidateOps();
    this.state.connectionRoot = root;
    this.state.checkpoint = undefined;
    this.state.turnState = 'idle';
    this.reviewScope = undefined;
    this.normalizeQueue();
    this.version += 1;
  }
}

function setup(): { host: FakeReviewHost; coordinator: ReviewCoordinator } {
  const host = new FakeReviewHost();
  return { host, coordinator: new ReviewCoordinator(host) };
}

function installReview(host: FakeReviewHost, view: CheckpointReviewView, root = ROOT): void {
  host.state.turnState = 'review';
  host.state.checkpoint = view;
  host.queue.splice(0, host.queue.length, { turnId: view.turnId, workspaceRoot: root, view });
  host.reviewScope = view.scope ?? undefined;
}

function appendReview(host: FakeReviewHost, view: CheckpointReviewView, root = ROOT): QueuedReview {
  const item: QueuedReview = { turnId: view.turnId, workspaceRoot: root, view };
  host.queue.push(item);
  return item;
}

function markAcceptedMock(host: FakeReviewHost, impl?: (turnId: string) => void | Promise<void>) {
  return vi.fn(async (turnId: string) => {
    host.calls.push('driver.markAccepted');
    if (impl) await impl(turnId);
  });
}

function deleteTurnMock(
  host: FakeReviewHost,
  impl?: (turnId: string, options: { force?: boolean } | undefined) => void | Promise<void>,
) {
  return vi.fn(async (turnId: string, options?: { force?: boolean }) => {
    host.calls.push('driver.deleteTurn');
    if (impl) await impl(turnId, options);
  });
}

function pruneMock(host: FakeReviewHost, impl?: () => void | Promise<void>) {
  return vi.fn(async () => {
    host.calls.push('driver.prune');
    if (impl) await impl();
    return { removedBlobs: 0, removedTempFiles: 0, keptBlobs: 0 };
  });
}

function clearAcceptedTurnsMock(host: FakeReviewHost, impl?: () => void | Promise<void>) {
  return vi.fn(async () => {
    host.calls.push('driver.clearAcceptedTurns');
    if (impl) await impl();
    return { deletedTurnIds: [] as string[] };
  });
}

function expectCheckpointOnlyPatch(patch: CheckpointReviewCommitPatch): void {
  expect(Object.keys(patch)).toEqual(['checkpoint']);
}

function expectReviewProjectionPatch(patch: CheckpointReviewCommitPatch): void {
  expect(Object.keys(patch).sort()).toEqual(['activeTurnId', 'checkpoint', 'turnState']);
}

const HOST_SIDE_EFFECTS = new Set([
  'commit', 'receipt', 'registerOperation', 'beginCheckpointOperation', 'releaseCheckpointOperation',
  'beginCheckpointLocalIo', 'trackCheckpointLocalIo', 'clearCheckpointBusyState', 'replaceReviewQueue',
  'setReviewScope', 'maybeAutoCreate', 'logCheckpointFailure', 'confirmClear', 'createOperationId',
]);

function hostSideEffects(host: FakeReviewHost): string[] {
  return host.calls.filter(call => HOST_SIDE_EFFECTS.has(call));
}

function positionsInOrder(host: FakeReviewHost, names: readonly string[]): void {
  const positions = names.map(name => host.calls.indexOf(name));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
}

describe('ReviewCoordinator pending guards', () => {
  it('rejects a pending accept before confirmation, marker, token, barrier or queue work', async () => {
    const h = setup();
    const pending = pendingReview('turn-pending');
    expect(pending.recovery).toBe('pending');
    expect(pending.reconciled).toBe(false);
    expect(pending.changes).toEqual([]);
    installReview(h.host, pending);
    const markAccepted = markAcceptedMock(h.host);
    h.host.reviewDriver = { markAccepted };
    const before = { version: h.host.version, state: { ...h.host.state }, queue: [...h.host.queue] };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-pending', operationId: 'accept-pending', revision: pending.revision,
    });
    expect(markAccepted).not.toHaveBeenCalled();
    expect(hostSideEffects(h.host)).toEqual(['receipt']);
    expect(h.host.receipts).toEqual([{ operationId: 'accept-pending' }]);
    expect(h.host.commits).toEqual([]);
    expect(h.host.replacements).toEqual([]);
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.failures).toEqual([]);
    expect(h.host.seenOperations.size).toBe(0);
    expect(h.host.version).toBe(before.version);
    expect(h.host.state).toEqual(before.state);
    expect(h.host.queue).toEqual(before.queue);
  });

  it('rejects a pending clear before confirmation, delete, prune or token work', async () => {
    const h = setup();
    const pending = pendingReview('turn-pending');
    installReview(h.host, pending);
    const deleteTurn = deleteTurnMock(h.host);
    const prune = pruneMock(h.host);
    const clearAccepted = clearAcceptedTurnsMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune, clearAcceptedTurns: clearAccepted };
    h.host.confirmImpl = () => true;
    const before = { version: h.host.version, state: { ...h.host.state }, queue: [...h.host.queue] };
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-pending', operationId: 'clear-pending', revision: pending.revision,
    });
    expect(h.host.confirmCalls).toEqual([]);
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(clearAccepted).not.toHaveBeenCalled();
    expect(hostSideEffects(h.host)).toEqual(['receipt']);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-pending' }]);
    expect(h.host.commits).toEqual([]);
    expect(h.host.replacements).toEqual([]);
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.failures).toEqual([]);
    expect(h.host.seenOperations.size).toBe(0);
    expect(h.host.createdOperationIds).toEqual([]);
    expect(h.host.version).toBe(before.version);
    expect(h.host.state).toEqual(before.state);
    expect(h.host.queue).toEqual(before.queue);
  });

  it('rejects pending diff targets through the empty-change invariant with no host effects', () => {
    const h = setup();
    const pending = pendingReview('turn-pending');
    expect(pending.recovery).toBe('pending');
    expect(pending.reconciled).toBe(false);
    expect(pending.changes).toEqual([]);
    installReview(h.host, pending);
    h.host.calls = [];
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-pending', 'f-1')).toBe(false);
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-pending', fileId: 'f-1', revision: pending.revision,
    })).toBeUndefined();
    expect(h.host.calls).toEqual(['readCoordinatorState', 'readCoordinatorState']);
    expect(hostSideEffects(h.host)).toEqual([]);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.replacements).toEqual([]);
    expect(h.host.state).toEqual({
      disposed: false, shuttingDown: false, locale: 'en', turnState: 'review', checkpoint: pending,
      environmentRestricted: false, connectionRoot: ROOT, checkpointOpInFlight: false, discoveryOpInFlight: false,
    });
  });
});

describe('ReviewCoordinator diff targets', () => {
  it('resolves only the current review instance, file and revision without host effects', () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    h.host.calls = [];
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', 'f-1')).toBe(true);
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: view.revision,
    })).toEqual({ turnId: 'turn-1', fileId: 'f-1' });

    const bumped = { ...view, revision: 2 };
    h.host.state.checkpoint = bumped;
    h.host.queue[0]!.view = bumped;
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', 'f-1')).toBe(true);
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: bumped.revision,
    })).toEqual({ turnId: 'turn-1', fileId: 'f-1' });
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: view.revision,
    })).toBeUndefined();
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-missing', revision: bumped.revision,
    })).toBeUndefined();
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-2', fileId: 'f-1', revision: bumped.revision,
    })).toBeUndefined();
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: bumped.revision, extra: true,
    })).toBeUndefined();
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', 'f-missing')).toBe(false);
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', '')).toBe(false);

    h.host.state.turnState = 'idle';
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', 'f-1')).toBe(false);
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: bumped.revision,
    })).toBeUndefined();
    h.host.state.turnState = 'review';
    h.host.state.shuttingDown = true;
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', 'f-1')).toBe(false);
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: bumped.revision,
    })).toBeUndefined();
    h.host.state.shuttingDown = false;
    h.host.state.disposed = true;
    expect(h.coordinator.isCheckpointDiffTargetCurrent('turn-1', 'f-1')).toBe(false);
    expect(h.coordinator.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: bumped.revision,
    })).toBeUndefined();

    expect(hostSideEffects(h.host)).toEqual([]);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.replacements).toEqual([]);
  });
});

describe('ReviewCoordinator early returns', () => {
  it('receipts every accept precheck failure without tokens, commits or markers', async () => {
    const op = 'accept-op';
    const longOp = 'x'.repeat(65);
    interface AcceptCase {
      name: string;
      input: unknown;
      expectedMeta: CheckpointCommitMeta | undefined;
      setup?: (host: FakeReviewHost) => void;
    }
    const cases: AcceptCase[] = [
      { name: 'non-object', input: undefined, expectedMeta: undefined },
      {
        name: 'unknown-key',
        input: { turnId: 'turn-1', operationId: op, revision: 1, extra: true },
        expectedMeta: { operationId: op },
      },
      {
        name: 'bad-type',
        input: { type: 'checkpoint/clear', turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
      },
      {
        name: 'bad-turn-id',
        input: { turnId: 'bad turn', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
      },
      {
        name: 'missing-revision',
        input: { turnId: 'turn-1', operationId: op },
        expectedMeta: { operationId: op },
      },
      { name: 'missing-operation', input: { turnId: 'turn-1', revision: 1 }, expectedMeta: undefined },
      {
        name: 'empty-operation',
        input: { turnId: 'turn-1', operationId: '', revision: 1 },
        expectedMeta: { operationId: '' },
      },
      {
        name: 'overlong-operation',
        input: { turnId: 'turn-1', operationId: longOp, revision: 1 },
        expectedMeta: { operationId: longOp },
      },
      {
        name: 'stale-revision',
        input: { turnId: 'turn-1', operationId: op, revision: 2 },
        expectedMeta: { operationId: op },
      },
      {
        name: 'seen-operation',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.seenOperations.add(op); },
      },
      {
        name: 'busy-review',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => {
          const busy = { ...host.state.checkpoint!, busy: true };
          host.state.checkpoint = busy;
          host.queue[0]!.view = busy;
        },
      },
      {
        name: 'settling-io',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.localIo = 1; },
      },
      {
        name: 'checkpoint-op-in-flight',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.state.checkpointOpInFlight = true; },
      },
      {
        name: 'disposed',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.state.disposed = true; },
      },
      {
        name: 'shutting-down',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.state.shuttingDown = true; },
      },
      {
        name: 'turn-state-idle',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.state.turnState = 'idle'; },
      },
      {
        name: 'turn-id-mismatch',
        input: { turnId: 'turn-2', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
      },
      {
        name: 'no-projection',
        input: { turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => { host.state.checkpoint = undefined; host.state.turnState = 'idle'; },
      },
    ];
    for (const c of cases) {
      const h = setup();
      installReview(h.host, makeReview('turn-1'));
      const markAccepted = markAcceptedMock(h.host);
      h.host.reviewDriver = { markAccepted };
      c.setup?.(h.host);
      const before = { version: h.host.version, state: { ...h.host.state }, queue: h.host.queue.map(item => item.view) };
      await h.coordinator.acceptCheckpointTurn(c.input);
      expect(h.host.receipts, c.name).toEqual([c.expectedMeta]);
      expect(h.host.commits, c.name).toEqual([]);
      expect(hostSideEffects(h.host), c.name).toEqual(['receipt']);
      expect(h.host.replacements, c.name).toEqual([]);
      expect(h.host.ioBegins, c.name).toBe(0);
      expect(markAccepted, c.name).not.toHaveBeenCalled();
      expect(h.host.version, c.name).toBe(before.version);
      expect(h.host.state, c.name).toEqual(before.state);
      expect(h.host.queue.map(item => item.view), c.name).toEqual(before.queue);
      expect(h.host.autoCreateCalls, c.name).toBe(0);
    }
  });

  it('receipts every review/keep precheck failure without registering, committing or touching a driver', () => {
    for (const method of ['reviewCheckpointFile', 'keepCheckpointFile'] as const) {
      const op = method === 'reviewCheckpointFile' ? 'review-op' : 'keep-op';
      const badType = method === 'reviewCheckpointFile' ? 'checkpoint/keepFile' : 'checkpoint/reviewFile';
      interface ReviewCase {
        name: string;
        input: unknown;
        expectedMeta: CheckpointCommitMeta | undefined;
        setup?: (host: FakeReviewHost) => void;
      }
      const cases: ReviewCase[] = [
        { name: 'non-object', input: undefined, expectedMeta: undefined },
        {
          name: 'unknown-key',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1, extra: true },
          expectedMeta: { operationId: op },
        },
        {
          name: 'bad-type',
          input: { type: badType, turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
        },
        {
          name: 'missing-file',
          input: { turnId: 'turn-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
        },
        {
          name: 'empty-file',
          input: { turnId: 'turn-1', fileId: '', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
        },
        {
          name: 'missing-operation',
          input: { turnId: 'turn-1', fileId: 'f-1', revision: 1 },
          expectedMeta: undefined,
        },
        {
          name: 'stale-revision',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 2 },
          expectedMeta: { operationId: op },
        },
        {
          name: 'seen-operation',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.seenOperations.add(op); },
        },
        {
          name: 'busy-review',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => {
            const busy = { ...host.state.checkpoint!, busy: true };
            host.state.checkpoint = busy;
            host.queue[0]!.view = busy;
          },
        },
        {
          name: 'settling-io',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.localIo = 1; },
        },
        {
          name: 'unknown-file',
          input: { turnId: 'turn-1', fileId: 'f-missing', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
        },
        {
          name: 'disposed',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.state.disposed = true; },
        },
        {
          name: 'checkpoint-op-in-flight',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.state.checkpointOpInFlight = true; },
        },
        {
          name: 'shutting-down',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.state.shuttingDown = true; },
        },
        {
          name: 'turn-state-idle',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.state.turnState = 'idle'; },
        },
        {
          name: 'turn-id-mismatch',
          input: { turnId: 'turn-2', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
        },
        {
          name: 'no-projection',
          input: { turnId: 'turn-1', fileId: 'f-1', operationId: op, revision: 1 },
          expectedMeta: { operationId: op },
          setup: host => { host.state.checkpoint = undefined; host.state.turnState = 'idle'; },
        },
      ];
      for (const c of cases) {
        const h = setup();
        installReview(h.host, makeReview('turn-1'));
        const markAccepted = markAcceptedMock(h.host);
        h.host.reviewDriver = { markAccepted };
        c.setup?.(h.host);
        const before = { version: h.host.version, state: { ...h.host.state }, queue: h.host.queue.map(item => item.view) };
        const label = method + ' ' + c.name;
        h.coordinator[method](c.input);
        expect(h.host.receipts, label).toEqual([c.expectedMeta]);
        expect(h.host.commits, label).toEqual([]);
        expect(hostSideEffects(h.host), label).toEqual(['receipt']);
        expect(h.host.calls.filter(call => call === 'registerOperation'), label).toEqual([]);
        expect(h.host.replacements, label).toEqual([]);
        expect(markAccepted, label).not.toHaveBeenCalled();
        expect(h.host.ioBegins, label).toBe(0);
        expect(h.host.version, label).toBe(before.version);
        expect(h.host.state, label).toEqual(before.state);
        expect(h.host.queue.map(item => item.view), label).toEqual(before.queue);
        expect(h.host.autoCreateCalls, label).toBe(0);
      }
    }
  });

  it('receipts every clear precheck with the legacy operationId echo and no token or driver work', async () => {
    const op = 'clear-op';
    interface ClearCase {
      name: string;
      input: unknown;
      expectedMeta: CheckpointCommitMeta | undefined;
      setup?: (host: FakeReviewHost) => void;
    }
    const gated = (setup: (host: FakeReviewHost) => void): ClearCase => ({
      name: '',
      input: { type: 'checkpoint/clear', turnId: 'turn-1', operationId: op, revision: 1 },
      expectedMeta: { operationId: op },
      setup,
    });
    const g = (name: string, setup: (host: FakeReviewHost) => void): ClearCase => ({ ...gated(setup), name });
    const cases: ClearCase[] = [
      { name: 'non-object', input: undefined, expectedMeta: undefined },
      {
        name: 'unknown-key',
        input: { turnId: 'turn-1', operationId: op, revision: 1, extra: true },
        expectedMeta: undefined,
      },
      {
        name: 'bad-type',
        input: { type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: op, revision: 1 },
        expectedMeta: undefined,
      },
      {
        name: 'bad-turn-id',
        input: { turnId: 'bad turn', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
      },
      {
        name: 'bad-turn-and-operation',
        input: { turnId: 'bad turn', operationId: '', revision: 1 },
        expectedMeta: undefined,
      },
      {
        name: 'empty-operation',
        input: { turnId: 'turn-1', operationId: '', revision: 1 },
        expectedMeta: undefined,
      },
      {
        name: 'missing-revision',
        input: { turnId: 'turn-1', operationId: op },
        expectedMeta: { operationId: op },
      },
      {
        name: 'negative-revision',
        input: { turnId: 'turn-1', operationId: op, revision: -1 },
        expectedMeta: { operationId: op },
      },
      g('disposed', host => { host.state.disposed = true; }),
      g('shutting-down', host => { host.state.shuttingDown = true; }),
      g('checkpoint-op-in-flight', host => { host.state.checkpointOpInFlight = true; }),
      g('settling-io', host => { host.localIo = 1; }),
      g('seen-operation', host => { host.seenOperations.add(op); }),
      g('no-driver', host => { host.clearDriver = undefined; }),
      g('no-delete-turn', host => { host.clearDriver = {}; }),
      {
        name: 'target-not-current',
        input: { turnId: 'turn-2', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
      },
      g('target-busy', host => {
        const busy = { ...host.state.checkpoint!, busy: true };
        host.state.checkpoint = busy;
        host.queue[0]!.view = busy;
      }),
      g('target-discovery-in-flight', host => { host.state.discoveryOpInFlight = true; }),
      {
        name: 'target-revision-mismatch',
        input: { turnId: 'turn-1', operationId: op, revision: 2 },
        expectedMeta: { operationId: op },
      },
      {
        name: 'target-missing-requested-operation',
        input: { type: 'checkpoint/clear', turnId: 'turn-1', revision: 1 },
        expectedMeta: undefined,
      },
      {
        name: 'global-nonzero-revision',
        input: { type: 'checkpoint/clear', operationId: op, revision: 1 },
        expectedMeta: { operationId: op },
        setup: host => {
          host.state.turnState = 'idle';
          host.state.checkpoint = undefined;
          host.queue.splice(0);
        },
      },
      {
        name: 'global-queued-review',
        input: { type: 'checkpoint/clear', operationId: op, revision: 0 },
        expectedMeta: { operationId: op },
        setup: host => {
          host.state.turnState = 'idle';
          host.state.checkpoint = undefined;
        },
      },
      {
        name: 'global-checkpoint-present',
        input: { type: 'checkpoint/clear', operationId: op, revision: 0 },
        expectedMeta: { operationId: op },
        setup: host => {
          host.state.turnState = 'idle';
          host.queue.splice(0);
        },
      },
      {
        name: 'global-discovery-in-flight',
        input: { type: 'checkpoint/clear', operationId: op, revision: 0 },
        expectedMeta: { operationId: op },
        setup: host => {
          host.state.turnState = 'idle';
          host.state.checkpoint = undefined;
          host.queue.splice(0);
          host.state.discoveryOpInFlight = true;
        },
      },
    ];
    for (const c of cases) {
      const h = setup();
      installReview(h.host, makeReview('turn-1'));
      const deleteTurn = deleteTurnMock(h.host);
      const prune = pruneMock(h.host);
      const clearAccepted = clearAcceptedTurnsMock(h.host);
      h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune, clearAcceptedTurns: clearAccepted };
      h.host.confirmImpl = () => true;
      c.setup?.(h.host);
      const before = { version: h.host.version, state: { ...h.host.state }, queue: h.host.queue.map(item => item.view) };
      await h.coordinator.clearCheckpoint(c.input as never);
      expect(h.host.receipts, c.name).toEqual([c.expectedMeta]);
      expect(h.host.commits, c.name).toEqual([]);
      expect(hostSideEffects(h.host), c.name).toEqual(
        c.name === 'target-missing-requested-operation' ? ['createOperationId', 'receipt'] : ['receipt'],
      );
      expect(deleteTurn, c.name).not.toHaveBeenCalled();
      expect(prune, c.name).not.toHaveBeenCalled();
      expect(clearAccepted, c.name).not.toHaveBeenCalled();
      expect(h.host.confirmCalls, c.name).toEqual([]);
      expect(h.host.calls.filter(call => call === 'beginCheckpointOperation'), c.name).toEqual([]);
      expect(h.host.ioBegins, c.name).toBe(0);
      expect(h.host.autoCreateCalls, c.name).toBe(0);
      expect(h.host.version, c.name).toBe(before.version);
      expect(h.host.state, c.name).toEqual(before.state);
      expect(h.host.queue.map(item => item.view), c.name).toEqual(before.queue);
    }
  });
});

describe('ReviewCoordinator accept', () => {
  it('accepts with exact busy/advance commits, meta and one barrier ticket around the marker', async () => {
    const h = setup();
    const queueRef = h.host.queue;
    const view = makeReview('turn-1');
    installReview(h.host, view);
    let ioAtMarker = -1;
    const markAccepted = vi.fn(async (turnId: string) => {
      h.host.calls.push('driver.markAccepted');
      ioAtMarker = h.host.localIo;
      expect(turnId).toBe('turn-1');
    });
    h.host.reviewDriver = { markAccepted };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-1', revision: view.revision,
    });
    expect(markAccepted).toHaveBeenCalledTimes(1);
    expect(markAccepted).toHaveBeenCalledWith('turn-1');
    expect(ioAtMarker).toBe(1);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.commits).toHaveLength(2);
    const busy = h.host.commits[0]!;
    expect(busy.meta).toEqual({ operationId: 'accept-1' });
    expectCheckpointOnlyPatch(busy.patch);
    expect(busy.patch.checkpoint).toEqual({ ...view, busy: true });
    expect(view.busy).toBe(false);
    expect(view.revision).toBe(1);
    const idle = h.host.commits[1]!;
    expect(idle.meta).toEqual({ operationId: 'accept-1' });
    expectReviewProjectionPatch(idle.patch);
    expect(idle.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(h.host.state.turnState).toBe('idle');
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.queue).toEqual([]);
    expect(h.host.reviewScope).toBeUndefined();
    expect(h.host.autoCreateCalls).toBe(1);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.failures).toEqual([]);
    expect(h.host.seenOperations.has('accept-1')).toBe(true);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.busyOperationId).toBeUndefined();
    expect(h.host.version).toBe(2);
    expect(h.host.queue).toBe(queueRef);
    positionsInOrder(h.host, [
      'beginCheckpointOperation', 'replaceReviewQueue', 'commit', 'isCheckpointOperationCurrent',
      'trackCheckpointLocalIo', 'driver.markAccepted', 'releaseCheckpointOperation', 'setReviewScope',
      'maybeAutoCreate',
    ]);
  });

  it('advances to the localized next review and does not auto-create while reviewed work remains', async () => {
    const h = setup();
    const first = makeReview('turn-1');
    installReview(h.host, first);
    h.host.state.locale = 'zh-CN';
    appendReview(h.host, makeReview('turn-2'));
    h.host.reviewDriver = { markAccepted: markAcceptedMock(h.host) };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-next', revision: first.revision,
    });
    expect(h.host.commits).toHaveLength(2);
    const advance = h.host.commits[1]!;
    expect(advance.meta).toEqual({ operationId: 'accept-next' });
    expectReviewProjectionPatch(advance.patch);
    expect(advance.patch.turnState).toBe('review');
    expect(advance.patch.checkpoint?.turnId).toBe('turn-2');
    expect(advance.patch.checkpoint?.scope?.scopeNote).toBe(checkpointScopeNote('zh-CN'));
    const head = h.host.queue[0]!;
    expect(h.host.queue).toHaveLength(1);
    expect(head.turnId).toBe('turn-2');
    expect(head.view).toBe(advance.patch.checkpoint);
    expect(h.host.state.checkpoint).toBe(advance.patch.checkpoint);
    expect(h.host.reviewScope).toBe(advance.patch.checkpoint?.scope ?? undefined);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.receipts).toEqual([]);
  });

  it('hides the next review but remembers its scope while the environment is restricted', async () => {
    const h = setup();
    const first = makeReview('turn-1');
    installReview(h.host, first);
    appendReview(h.host, makeReview('turn-2'));
    h.host.state.environmentRestricted = true;
    h.host.reviewDriver = { markAccepted: markAcceptedMock(h.host) };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-restricted', revision: first.revision,
    });
    expect(h.host.commits).toHaveLength(2);
    const advance = h.host.commits[1]!;
    expect(advance.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(advance.meta).toEqual({ operationId: 'accept-restricted' });
    expect(h.host.state.turnState).toBe('idle');
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.queue).toHaveLength(1);
    expect(h.host.reviewScope).toBe(h.host.queue[0]!.view.scope ?? undefined);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.receipts).toEqual([]);
  });

  it('commits the redacted failure with a bumped revision and the exact meta, without advancing', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const error = new Error('marker exploded');
    const markAccepted = vi.fn(async () => {
      h.host.calls.push('driver.markAccepted');
      throw error;
    });
    h.host.reviewDriver = { markAccepted };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-fail', revision: view.revision,
    });
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.failures).toEqual([{ flow: 'accept', error }]);
    expect(h.host.commits).toHaveLength(2);
    expect(h.host.commits[0]!.meta).toEqual({ operationId: 'accept-fail' });
    const failure = h.host.commits[1]!;
    expect(failure.meta).toEqual({ operationId: 'accept-fail' });
    expectCheckpointOnlyPatch(failure.patch);
    const next = failure.patch.checkpoint!;
    expect(next.busy).toBe(false);
    expect(next.revision).toBe(view.revision + 1);
    expect(next.error).toBe(redactedErrorSummary(error));
    expect(next.turnId).toBe('turn-1');
    expect(next.changes).toBe(view.changes);
    expect(h.host.state.turnState).toBe('review');
    expect(h.host.state.checkpoint).toBe(next);
    expect(h.host.queue[0]!.view).toBe(next);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.busyOperationId).toBeUndefined();
    expect(view.busy).toBe(false);
    expect(view.revision).toBe(1);
  });

  it('busy-commits then fails when a configured driver lacks markAccepted, without opening the barrier', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    h.host.reviewDriver = {};
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-no-marker', revision: view.revision,
    });
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.localIo).toBe(0);
    expect(h.host.failures).toHaveLength(1);
    expect(h.host.failures[0]!.flow).toBe('accept');
    expect(h.host.failures[0]!.error).toBeInstanceOf(Error);
    expect((h.host.failures[0]!.error as Error).message).toBe('checkpoint driver cannot persist review acceptance');
    expect(h.host.commits).toHaveLength(2);
    expect(h.host.commits[0]!.meta).toEqual({ operationId: 'accept-no-marker' });
    expect(h.host.commits[0]!.patch.checkpoint?.busy).toBe(true);
    const failure = h.host.commits[1]!;
    expect(failure.meta).toEqual({ operationId: 'accept-no-marker' });
    expect(failure.patch.checkpoint?.busy).toBe(false);
    expect(failure.patch.checkpoint?.revision).toBe(view.revision + 1);
    expect(failure.patch.checkpoint?.error).toBe('checkpoint driver cannot persist review acceptance');
    expect(h.host.state.checkpoint).toBe(failure.patch.checkpoint);
    expect(h.host.queue[0]!.view).toBe(failure.patch.checkpoint);
    expect(h.host.seenOperations.has('accept-no-marker')).toBe(true);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
  });

  it('receipts before token work when no review driver is configured', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    h.host.reviewDriver = undefined;
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-no-driver', revision: view.revision,
    });
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([{ operationId: 'accept-no-driver' }]);
    expect(hostSideEffects(h.host)).toEqual(['receipt']);
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.seenOperations.size).toBe(0);
    expect(h.host.state.checkpoint).toBe(view);
    expect(h.host.state.turnState).toBe('review');
    expect(h.host.autoCreateCalls).toBe(0);
  });

  it('does not call the marker when a busy-commit subscriber invalidates the token', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const markAccepted = markAcceptedMock(h.host);
    h.host.reviewDriver = { markAccepted };
    let reset = false;
    h.host.onCommit = host => {
      const latest = host.commits[host.commits.length - 1];
      if (!reset && latest?.patch.checkpoint?.busy === true) {
        reset = true;
        host.resetForBoot();
      }
    };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-reentrant', revision: view.revision,
    });
    expect(h.host.commits).toHaveLength(1);
    expect(markAccepted).not.toHaveBeenCalled();
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.receipts).toEqual([{ operationId: 'accept-reentrant' }]);
    expect(h.host.failures).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.seenOperations.has('accept-reentrant')).toBe(true);
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.state.turnState).toBe('idle');
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('rejects a re-entrant accept with the same seen operationId and a parallel id while the marker is pending', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const gate = deferred<void>();
    const started = deferred<void>();
    const markAccepted = vi.fn(async () => {
      h.host.calls.push('driver.markAccepted');
      started.resolve();
      await gate.promise;
    });
    h.host.reviewDriver = { markAccepted };
    const first = h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-1', revision: view.revision,
    });
    await started.promise;
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-1', revision: view.revision,
    });
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-2', revision: view.revision,
    });
    expect(h.host.calls.filter(call => call === 'beginCheckpointOperation')).toHaveLength(1);
    expect(markAccepted).toHaveBeenCalledTimes(1);
    expect(h.host.receipts).toEqual([
      { operationId: 'accept-1' },
      { operationId: 'accept-2' },
    ]);
    gate.resolve();
    await first;
    expect(h.host.commits).toHaveLength(2);
    expect(h.host.commits[1]!.meta).toEqual({ operationId: 'accept-1' });
    expect(h.host.commits[1]!.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.autoCreateCalls).toBe(1);
    expect(h.host.failures).toEqual([]);
  });
});

describe('ReviewCoordinator per-file review', () => {
  it('updates only the target reviewState with a narrow patch, expected meta and one registration', () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    h.coordinator.reviewCheckpointFile({
      type: 'checkpoint/reviewFile', turnId: 'turn-1', fileId: 'f-1', operationId: 'review-1', revision: view.revision,
    });
    expect(h.host.commits).toHaveLength(1);
    const reviewCommit = h.host.commits[0]!;
    expectCheckpointOnlyPatch(reviewCommit.patch);
    expect(reviewCommit.meta).toEqual({ operationId: 'review-1' });
    const reviewed = reviewCommit.patch.checkpoint!;
    expect(reviewed).not.toBe(view);
    expect(reviewed.revision).toBe(view.revision + 1);
    expect(reviewed.turnId).toBe('turn-1');
    expect(reviewed.changes[0]!.reviewState).toBe('acknowledged');
    expect(reviewed.changes[0]).not.toBe(view.changes[0]);
    expect(reviewed.changes[1]).toBe(view.changes[1]);
    expect(view.changes[0]!.reviewState).toBe('unreviewed');
    expect(view.revision).toBe(1);
    expect(h.host.queue[0]!.view).toBe(reviewed);
    expect(h.host.state.checkpoint).toBe(reviewed);
    expect(h.host.seenOperations.has('review-1')).toBe(true);
    expect(h.host.calls.filter(call => call === 'registerOperation')).toEqual(['registerOperation']);
    expect(h.host.calls).not.toContain('beginCheckpointOperation');
    expect(h.host.calls).not.toContain('trackCheckpointLocalIo');
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);

    h.coordinator.keepCheckpointFile({
      type: 'checkpoint/keepFile', turnId: 'turn-1', fileId: 'f-1', operationId: 'keep-1',
      revision: reviewed.revision,
    });
    expect(h.host.commits).toHaveLength(2);
    const keepCommit = h.host.commits[1]!;
    expectCheckpointOnlyPatch(keepCommit.patch);
    expect(keepCommit.meta).toEqual({ operationId: 'keep-1' });
    const kept = keepCommit.patch.checkpoint!;
    expect(kept.revision).toBe(reviewed.revision + 1);
    expect(kept.changes[0]!.reviewState).toBe('kept');
    expect(kept.changes[1]).toBe(view.changes[1]);
    expect(kept.busy).toBe(false);
    expect(h.host.queue[0]!.view).toBe(kept);
    expect(h.host.state.checkpoint).toBe(kept);
    expect(h.host.seenOperations.has('keep-1')).toBe(true);
    expect(h.host.calls.filter(call => call === 'registerOperation')).toHaveLength(2);
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.receipts).toEqual([]);
  });
});

describe('ReviewCoordinator clear', () => {
  it('clears a confirmed review with one barrier ticket over delete and prune then advances with the operationId', async () => {
    const h = setup();
    const queueRef = h.host.queue;
    const first = makeReview('turn-1');
    installReview(h.host, first);
    appendReview(h.host, makeReview('turn-2'));
    let ioAtDelete = -1;
    let ioAtPrune = -1;
    const deleteTurn = vi.fn(async (turnId: string, options?: { force?: boolean }) => {
      h.host.calls.push('driver.deleteTurn');
      ioAtDelete = h.host.localIo;
      expect(turnId).toBe('turn-1');
      expect(options).toEqual({ force: true });
    });
    const prune = vi.fn(async () => {
      h.host.calls.push('driver.prune');
      ioAtPrune = h.host.localIo;
      return { removedBlobs: 0, removedTempFiles: 0, keptBlobs: 0 };
    });
    const clearAccepted = clearAcceptedTurnsMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune, clearAcceptedTurns: clearAccepted };
    h.host.confirmImpl = () => true;
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-1', revision: first.revision,
    });
    expect(h.host.confirmCalls).toEqual(['turn-1']);
    expect(deleteTurn).toHaveBeenCalledTimes(1);
    expect(deleteTurn).toHaveBeenCalledWith('turn-1', { force: true });
    expect(prune).toHaveBeenCalledTimes(1);
    expect(clearAccepted).not.toHaveBeenCalled();
    expect(ioAtDelete).toBe(1);
    expect(ioAtPrune).toBe(1);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.commits).toHaveLength(2);
    const busy = h.host.commits[0]!;
    expect(busy.meta).toBeUndefined();
    expectCheckpointOnlyPatch(busy.patch);
    expect(busy.patch.checkpoint).toEqual({ ...first, busy: true });
    const advance = h.host.commits[1]!;
    expect(advance.meta).toEqual({ operationId: 'clear-1' });
    expectReviewProjectionPatch(advance.patch);
    expect(advance.patch.turnState).toBe('review');
    expect(advance.patch.checkpoint?.turnId).toBe('turn-2');
    expect(h.host.queue).toHaveLength(1);
    expect(h.host.queue[0]!.turnId).toBe('turn-2');
    expect(h.host.queue[0]!.view).toBe(advance.patch.checkpoint);
    expect(h.host.state.checkpoint).toBe(advance.patch.checkpoint);
    expect(h.host.reviewScope).toBe(advance.patch.checkpoint?.scope ?? undefined);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.failures).toEqual([]);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.busyOperationId).toBeUndefined();
    expect(h.host.seenOperations.has('clear-1')).toBe(true);
    expect(h.host.calls).not.toContain('clearCheckpointBusyState');
    expect(h.host.queue).toBe(queueRef);
    positionsInOrder(h.host, [
      'beginCheckpointOperation', 'commit', 'confirmClear', 'trackCheckpointLocalIo', 'beginCheckpointLocalIo',
      'driver.deleteTurn', 'driver.prune', 'releaseCheckpointOperation', 'setReviewScope',
    ]);
  });

  it('on decline releases the token and restores busy through the host without delete or prune', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const deleteTurn = deleteTurnMock(h.host);
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    h.host.confirmImpl = () => false;
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-decline', revision: view.revision,
    });
    expect(h.host.confirmCalls).toEqual(['turn-1']);
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.commits).toHaveLength(2);
    expect(h.host.commits[0]!.meta).toBeUndefined();
    expectCheckpointOnlyPatch(h.host.commits[0]!.patch);
    const restored = h.host.commits[1]!;
    expect(restored.meta).toEqual({ operationId: 'clear-decline' });
    expectCheckpointOnlyPatch(restored.patch);
    expect(restored.patch.checkpoint).toEqual({ ...view, busy: false });
    expect(restored.patch.checkpoint?.revision).toBe(view.revision);
    expect(restored.patch.checkpoint?.error).toBeNull();
    expect(h.host.calls).toContain('clearCheckpointBusyState');
    expect(h.host.queue[0]!.view).toBe(restored.patch.checkpoint);
    expect(h.host.state.checkpoint).toBe(restored.patch.checkpoint);
    expect(h.host.state.turnState).toBe('review');
    expect(h.host.receipts).toEqual([]);
    expect(h.host.failures).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.busyOperationId).toBeUndefined();
  });

  it('turns a confirmation throw into a logged redacted failure commit without deleting', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const deleteTurn = deleteTurnMock(h.host);
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    const error = new Error('confirmation exploded');
    h.host.confirmImpl = () => { throw error; };
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-confirm-error', revision: view.revision,
    });
    expect(h.host.confirmCalls).toEqual(['turn-1']);
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.failures).toEqual([{ flow: 'clear', error }]);
    expect(h.host.commits).toHaveLength(2);
    const failure = h.host.commits[1]!;
    expect(failure.meta).toEqual({ operationId: 'clear-confirm-error' });
    expectCheckpointOnlyPatch(failure.patch);
    expect(failure.patch.checkpoint?.busy).toBe(false);
    expect(failure.patch.checkpoint?.revision).toBe(view.revision + 1);
    expect(failure.patch.checkpoint?.error).toBe(redactedErrorSummary(error));
    expect(h.host.state.checkpoint).toBe(failure.patch.checkpoint);
    expect(h.host.queue[0]!.view).toBe(failure.patch.checkpoint);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('receipts without delete when the token is invalidated while confirmation is pending', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const deleteTurn = deleteTurnMock(h.host);
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    const gate = deferred<boolean>();
    h.host.confirmImpl = () => gate.promise;
    const pending = h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-stale-confirm', revision: view.revision,
    });
    expect(h.host.confirmCalls).toEqual(['turn-1']);
    h.host.resetForBoot();
    gate.resolve(true);
    await pending;
    expect(h.host.commits).toHaveLength(1);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-stale-confirm' }]);
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(h.host.ioBegins).toBe(0);
    expect(h.host.failures).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('commits a bumped failure review when delete rejects and never prunes or advances', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    appendReview(h.host, makeReview('turn-2'));
    const error = new Error('delete exploded');
    const deleteTurn = vi.fn(async () => {
      h.host.calls.push('driver.deleteTurn');
      throw error;
    });
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    h.host.confirmImpl = () => true;
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-delete-fail', revision: view.revision,
    });
    expect(deleteTurn).toHaveBeenCalledTimes(1);
    expect(prune).not.toHaveBeenCalled();
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.failures).toEqual([{ flow: 'clear', error }]);
    expect(h.host.commits).toHaveLength(2);
    const failure = h.host.commits[1]!;
    expect(failure.meta).toEqual({ operationId: 'clear-delete-fail' });
    expectCheckpointOnlyPatch(failure.patch);
    expect(failure.patch.checkpoint?.busy).toBe(false);
    expect(failure.patch.checkpoint?.revision).toBe(view.revision + 1);
    expect(failure.patch.checkpoint?.error).toBe(redactedErrorSummary(error));
    expect(h.host.queue).toHaveLength(2);
    expect(h.host.queue[0]!.turnId).toBe('turn-1');
    expect(h.host.queue[0]!.view).toBe(failure.patch.checkpoint);
    expect(h.host.state.checkpoint).toBe(failure.patch.checkpoint);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('treats prune failure as non-fatal, logs it and still advances after the manifest was deleted', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    appendReview(h.host, makeReview('turn-2'));
    const deleteTurn = deleteTurnMock(h.host);
    const pruneError = new Error('prune exploded');
    const prune = vi.fn(async () => {
      h.host.calls.push('driver.prune');
      throw pruneError;
    });
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    h.host.confirmImpl = () => true;
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-prune', revision: view.revision,
    });
    expect(deleteTurn).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(1);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    // The legacy controller logged this non-fatal prune failure with its own label, distinct from
    // a general clear failure; the host formats '[checkpoint] prune after clear failed: ...'.
    expect(h.host.failures).toEqual([{ flow: 'prune after clear', error: pruneError }]);
    expect(h.host.commits).toHaveLength(2);
    const advance = h.host.commits[1]!;
    expect(advance.meta).toEqual({ operationId: 'clear-prune' });
    expectReviewProjectionPatch(advance.patch);
    expect(advance.patch.turnState).toBe('review');
    expect(advance.patch.checkpoint?.turnId).toBe('turn-2');
    expect(advance.patch.checkpoint?.error).toBeNull();
    expect(h.host.queue).toHaveLength(1);
    expect(h.host.queue[0]!.turnId).toBe('turn-2');
    expect(h.host.queue[0]!.view).toBe(advance.patch.checkpoint);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
  });

  it('runs no-target clearAcceptedTurns cleanup under one barrier ticket, receipts and then auto-creates', async () => {
    const h = setup();
    let ioAtCleanup = -1;
    const clearAccepted = vi.fn(async () => {
      h.host.calls.push('driver.clearAcceptedTurns');
      ioAtCleanup = h.host.localIo;
      return { deletedTurnIds: [] as string[] };
    });
    const prune = pruneMock(h.host);
    const deleteTurn = deleteTurnMock(h.host);
    h.host.clearDriver = { deleteTurn, clearAcceptedTurns: clearAccepted, pruneUnreferencedBlobs: prune };
    await h.coordinator.clearCheckpoint({ type: 'checkpoint/clear', operationId: 'clear-global', revision: 0 });
    expect(h.host.confirmCalls).toEqual([]);
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(clearAccepted).toHaveBeenCalledTimes(1);
    expect(prune).not.toHaveBeenCalled();
    expect(ioAtCleanup).toBe(1);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-global' }]);
    expect(h.host.autoCreateCalls).toBe(1);
    expect(h.host.failures).toEqual([]);
    expect(h.host.seenOperations.has('clear-global')).toBe(true);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.busyOperationId).toBeUndefined();
    positionsInOrder(h.host, [
      'beginCheckpointOperation', 'trackCheckpointLocalIo', 'beginCheckpointLocalIo',
      'driver.clearAcceptedTurns', 'releaseCheckpointOperation', 'receipt', 'maybeAutoCreate',
    ]);
  });

  it('falls back to prune alone and receipts without meta for a generated operationId', async () => {
    const h = setup();
    let ioAtPrune = -1;
    const prune = vi.fn(async () => {
      h.host.calls.push('driver.prune');
      ioAtPrune = h.host.localIo;
      return { removedBlobs: 0, removedTempFiles: 0, keptBlobs: 0 };
    });
    const deleteTurn = deleteTurnMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    await h.coordinator.clearCheckpoint({ type: 'checkpoint/clear', revision: 0 });
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(h.host.createdOperationIds).toEqual(['auto-op-1']);
    expect(h.host.seenOperations.has('auto-op-1')).toBe(true);
    expect(prune).toHaveBeenCalledTimes(1);
    expect(ioAtPrune).toBe(1);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([undefined]);
    expect(h.host.autoCreateCalls).toBe(1);
    expect(h.host.failures).toEqual([]);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('receipts a clear intent before token work when no driver or no deleteTurn exists', async () => {
    const cases: Array<{ label: string; driver: (host: FakeReviewHost) => CheckpointClearDriverView | undefined }> = [
      { label: 'no-driver', driver: () => undefined },
      {
        label: 'no-deleteTurn',
        driver: host => ({
          pruneUnreferencedBlobs: pruneMock(host),
          clearAcceptedTurns: clearAcceptedTurnsMock(host),
        }),
      },
    ];
    for (const c of cases) {
      const h = setup();
      const view = makeReview('turn-1');
      installReview(h.host, view);
      h.host.clearDriver = c.driver(h.host);
      await h.coordinator.clearCheckpoint({
        type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-no-driver', revision: view.revision,
      });
      expect(h.host.receipts, c.label).toEqual([{ operationId: 'clear-no-driver' }]);
      expect(h.host.commits, c.label).toEqual([]);
      expect(hostSideEffects(h.host), c.label).toEqual(['receipt']);
      expect(h.host.ioBegins, c.label).toBe(0);
      expect(h.host.calls.filter(call => call === 'beginCheckpointOperation'), c.label).toEqual([]);
      expect(h.host.confirmCalls, c.label).toEqual([]);
      expect(h.host.autoCreateCalls, c.label).toBe(0);
      expect(h.host.state.checkpoint, c.label).toBe(view);
    }
  });

  it('uses the visible review turnId when turnId is omitted and keeps prune/clear capabilities optional', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const deleteTurn = deleteTurnMock(h.host);
    h.host.clearDriver = { deleteTurn };
    h.host.confirmImpl = () => true;
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', operationId: 'clear-implicit', revision: view.revision,
    });
    expect(h.host.confirmCalls).toEqual(['turn-1']);
    expect(deleteTurn).toHaveBeenCalledWith('turn-1', { force: true });
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.commits).toHaveLength(2);
    expect(h.host.commits[0]!.meta).toBeUndefined();
    const idle = h.host.commits[1]!;
    expect(idle.meta).toEqual({ operationId: 'clear-implicit' });
    expect(idle.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(h.host.queue).toEqual([]);
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.autoCreateCalls).toBe(1);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.failures).toEqual([]);
  });

  it('advances through the legacy token-only guard when a still-valid clear sees a changed review revision', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    appendReview(h.host, makeReview('turn-2'));
    const gate = deferred<void>();
    const started = deferred<void>();
    const deleteTurn = vi.fn(async () => {
      h.host.calls.push('driver.deleteTurn');
      started.resolve();
      await gate.promise;
    });
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    h.host.confirmImpl = () => true;
    const pending = h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-race', revision: view.revision,
    });
    await started.promise;
    const changed = { ...view, revision: view.revision + 1 };
    h.host.state.checkpoint = changed;
    h.host.queue[0]!.view = changed;
    gate.resolve();
    await pending;
    expect(h.host.commits).toHaveLength(2);
    const advance = h.host.commits[1]!;
    expect(advance.meta).toEqual({ operationId: 'clear-race' });
    expectReviewProjectionPatch(advance.patch);
    expect(advance.patch.turnState).toBe('review');
    expect(advance.patch.checkpoint?.turnId).toBe('turn-2');
    expect(h.host.queue).toHaveLength(1);
    expect(h.host.queue[0]!.turnId).toBe('turn-2');
    expect(h.host.queue[0]!.view).toBe(advance.patch.checkpoint);
    expect(h.host.state.checkpoint).toBe(advance.patch.checkpoint);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.failures).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.calls).toContain('isCheckpointOperationTokenCurrent');
    expect(deleteTurn).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(1);
  });

  it('receipts without a failure commit when no-target cleanup rejects and there is no checkpoint', async () => {
    const h = setup();
    const error = new Error('global cleanup failed');
    const clearAccepted = vi.fn(async () => {
      h.host.calls.push('driver.clearAcceptedTurns');
      throw error;
    });
    const deleteTurn = deleteTurnMock(h.host);
    h.host.clearDriver = { deleteTurn, clearAcceptedTurns: clearAccepted };
    await h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', operationId: 'clear-global-fail', revision: 0,
    });
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(clearAccepted).toHaveBeenCalledTimes(1);
    expect(h.host.failures).toEqual([{ flow: 'clear', error }]);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-global-fail' }]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
    expect(h.host.calls).toContain('canCommitCheckpointFailure');
  });

  it('receipts and starts nothing when the host-generated clear operationId is invalid', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    h.host.nextGeneratedId = '';
    const deleteTurn = deleteTurnMock(h.host);
    h.host.clearDriver = { deleteTurn };
    await h.coordinator.clearCheckpoint({ type: 'checkpoint/clear', revision: view.revision });
    expect(h.host.createdOperationIds).toEqual(['']);
    expect(h.host.receipts).toEqual([undefined]);
    expect(h.host.commits).toEqual([]);
    expect(h.host.calls.filter(call => call === 'beginCheckpointOperation')).toEqual([]);
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(hostSideEffects(h.host)).toEqual(['createOperationId', 'receipt']);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.state.checkpoint).toBe(view);
  });
});

describe('ReviewCoordinator token and barrier races', () => {
  it('releases the shared barrier exactly once and commits failure when the marker throws synchronously', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const error = new Error('sync marker failure');
    let ioAtMarker = -1;
    const markAccepted = vi.fn((_turnId: string): Promise<void> => {
      h.host.calls.push('driver.markAccepted');
      ioAtMarker = h.host.localIo;
      throw error;
    });
    h.host.reviewDriver = { markAccepted };
    await h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-sync-throw', revision: view.revision,
    });
    expect(ioAtMarker).toBe(1);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.failures).toEqual([{ flow: 'accept', error }]);
    expect(h.host.commits).toHaveLength(2);
    expect(h.host.commits[1]!.meta).toEqual({ operationId: 'accept-sync-throw' });
    expect(h.host.commits[1]!.patch.checkpoint?.error).toBe(redactedErrorSummary(error));
    expect(h.host.commits[1]!.patch.checkpoint?.revision).toBe(view.revision + 1);
    expect(h.host.receipts).toEqual([]);
  });

  it('drops a late accepted-marker resolve after disconnect without advancing or committing', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const gate = deferred<void>();
    const started = deferred<void>();
    const markAccepted = vi.fn(async () => {
      h.host.calls.push('driver.markAccepted');
      started.resolve();
      await gate.promise;
    });
    h.host.reviewDriver = { markAccepted };
    const pending = h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-late', revision: view.revision,
    });
    await started.promise;
    h.host.disconnect();
    gate.resolve();
    await pending;
    expect(h.host.commits).toHaveLength(1);
    expect(h.host.receipts).toEqual([{ operationId: 'accept-late' }]);
    expect(h.host.failures).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.queue).toHaveLength(1);
    expect(h.host.state.checkpoint?.turnId).toBe('turn-1');
    expect(h.host.state.checkpoint?.busy).toBe(false);
    expect(h.host.state.checkpoint?.settling).toBe(true);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('logs but never commits a late accepted-marker rejection after a same-root reset', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const gate = deferred<void>();
    const started = deferred<void>();
    const error = new Error('late marker failure');
    const markAccepted = vi.fn(async () => {
      h.host.calls.push('driver.markAccepted');
      started.resolve();
      await gate.promise;
    });
    h.host.reviewDriver = { markAccepted };
    const pending = h.coordinator.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'accept-late-fail', revision: view.revision,
    });
    await started.promise;
    h.host.resetForBoot();
    gate.reject(error);
    await pending;
    expect(h.host.commits).toHaveLength(1);
    expect(h.host.failures).toEqual([{ flow: 'accept', error }]);
    expect(h.host.receipts).toEqual([{ operationId: 'accept-late-fail' }]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.state.turnState).toBe('idle');
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('drops a late clear delete resolve after disconnect without advancing or committing', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    appendReview(h.host, makeReview('turn-2'));
    const gate = deferred<void>();
    const started = deferred<void>();
    const deleteTurn = vi.fn(async () => {
      h.host.calls.push('driver.deleteTurn');
      started.resolve();
      await gate.promise;
    });
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    h.host.confirmImpl = () => true;
    const pending = h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-late', revision: view.revision,
    });
    await started.promise;
    h.host.disconnect();
    gate.resolve();
    await pending;
    expect(deleteTurn).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(1);
    expect(h.host.commits).toHaveLength(1);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-late' }]);
    expect(h.host.failures).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.queue).toHaveLength(2);
    expect(h.host.queue[0]!.turnId).toBe('turn-1');
    expect(h.host.state.checkpoint?.turnId).toBe('turn-1');
    expect(h.host.state.checkpoint?.busy).toBe(false);
    expect(h.host.state.checkpoint?.settling).toBe(true);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('logs but never commits a late clear delete rejection after a same-root reset', async () => {
    const h = setup();
    const view = makeReview('turn-1');
    installReview(h.host, view);
    const gate = deferred<void>();
    const started = deferred<void>();
    const error = new Error('late delete failure');
    const deleteTurn = vi.fn(async () => {
      h.host.calls.push('driver.deleteTurn');
      started.resolve();
      await gate.promise;
    });
    const prune = pruneMock(h.host);
    h.host.clearDriver = { deleteTurn, pruneUnreferencedBlobs: prune };
    h.host.confirmImpl = () => true;
    const pending = h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'clear-late-fail', revision: view.revision,
    });
    await started.promise;
    h.host.resetForBoot();
    gate.reject(error);
    await pending;
    expect(h.host.commits).toHaveLength(1);
    expect(h.host.failures).toEqual([{ flow: 'clear', error }]);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-late-fail' }]);
    expect(prune).not.toHaveBeenCalled();
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.localIo).toBe(0);
    expect(h.host.state.checkpoint).toBeUndefined();
    expect(h.host.state.turnState).toBe('idle');
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });

  it('receipts a late no-target cleanup after a root change without committing or auto-creating', async () => {
    const h = setup();
    const gate = deferred<void>();
    const started = deferred<void>();
    const clearAccepted = vi.fn(async () => {
      h.host.calls.push('driver.clearAcceptedTurns');
      started.resolve();
      await gate.promise;
      return { deletedTurnIds: [] as string[] };
    });
    const deleteTurn = deleteTurnMock(h.host);
    h.host.clearDriver = { deleteTurn, clearAcceptedTurns: clearAccepted };
    const pending = h.coordinator.clearCheckpoint({
      type: 'checkpoint/clear', operationId: 'clear-root', revision: 0,
    });
    await started.promise;
    h.host.changeRoot(OTHER_ROOT);
    gate.resolve();
    await pending;
    expect(deleteTurn).not.toHaveBeenCalled();
    expect(h.host.state.connectionRoot).toBe(OTHER_ROOT);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([{ operationId: 'clear-root' }]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.failures).toEqual([]);
    expect(h.host.ioBegins).toBe(1);
    expect(h.host.ioReleases).toBe(1);
    expect(h.host.state.checkpointOpInFlight).toBe(false);
  });
});

describe('ReviewCoordinator queue ownership and projections', () => {
  it('projectReview installs the queue and scope before one exact review projection commit', () => {
    const h = setup();
    const existing = makeReview('turn-old');
    installReview(h.host, existing);
    const view = makeReview('turn-new', { revision: 3 });
    h.host.calls = [];
    h.coordinator.projectReview(view, { operationId: 'proj-1' });
    expect(h.host.commits).toHaveLength(1);
    const commit = h.host.commits[0]!;
    expectReviewProjectionPatch(commit.patch);
    expect(commit.patch).toEqual({ turnState: 'review', activeTurnId: undefined, checkpoint: view });
    expect(commit.meta).toEqual({ operationId: 'proj-1' });
    expect(h.host.queue.map(item => item.turnId)).toEqual(['turn-old', 'turn-new']);
    expect(h.host.queue[1]!.view).toBe(view);
    expect(h.host.queue[0]!.view).toBe(existing);
    expect(h.host.reviewScope).toBe(view.scope ?? undefined);
    expect(h.host.state.turnState).toBe('review');
    expect(h.host.state.checkpoint).toBe(view);
    positionsInOrder(h.host, ['replaceReviewQueue', 'setReviewScope', 'commit']);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
    expect(h.host.calls).not.toContain('beginCheckpointOperation');
  });

  it('replaces only the host-owned queue through the host, preserving identity, order, roots and candidate references', () => {
    const h = setup();
    const queueRef = h.host.queue;
    const base = pendingReview('turn-a');
    const candidate: CheckpointRecoveryCandidate = {
      turnId: 'turn-a', baseline: fakeBaseline(), reconcile: null, captureSource: null, accepted: false,
    };
    h.host.queue.push({ turnId: 'turn-a', workspaceRoot: ROOT, view: base, candidate });
    h.host.state.turnState = 'review';
    h.host.state.checkpoint = base;
    h.host.state.connectionRoot = ROOT;
    const second = makeReview('turn-b');

    h.coordinator.enqueueReview({ turnId: 'turn-b', workspaceRoot: ROOT, view: second });
    expect(h.host.queue).toBe(queueRef);
    expect(h.host.queue.map(item => item.turnId)).toEqual(['turn-a', 'turn-b']);
    expect(h.host.queue[0]!.candidate).toBe(candidate);
    expect(h.host.queue[0]!.view).toBe(base);
    expect(h.host.queue[1]!.view).toBe(second);
    expect(h.host.replacements).toHaveLength(1);

    // enqueueReview is an unconditional append, not a de-duplicating upsert.
    h.coordinator.enqueueReview({ turnId: 'turn-b', workspaceRoot: OTHER_ROOT, view: second });
    expect(h.host.queue.map(item => item.turnId)).toEqual(['turn-a', 'turn-b', 'turn-b']);
    expect(h.host.queue[2]!.workspaceRoot).toBe(OTHER_ROOT);

    // syncReviewView replaces the first matching item and keeps its root/candidate metadata.
    const updated = { ...base, revision: 2 };
    h.coordinator.syncReviewView(updated);
    expect(h.host.queue).toBe(queueRef);
    expect(h.host.queue[0]!.view).toBe(updated);
    expect(h.host.queue[0]!.workspaceRoot).toBe(ROOT);
    expect(h.host.queue[0]!.candidate).toBe(candidate);
    expect(h.host.queue[1]!.view).toBe(second);

    // projectReview upserts only the first matching turn and leaves an unrelated duplicate intact.
    h.coordinator.projectReview(second);
    expect(h.host.queue).toBe(queueRef);
    expect(h.host.queue.map(item => item.turnId)).toEqual(['turn-a', 'turn-b', 'turn-b']);
    expect(h.host.queue[1]!.view).toBe(second);
    expect(h.host.queue[0]!.candidate).toBe(candidate);
    expect(h.host.replacements).toHaveLength(4);
    expect(h.host.commits).toHaveLength(1);
    expect(h.host.state.turnState).toBe('review');
    expect(h.host.state.checkpoint).toBe(second);

    // A view appended for a missing turn uses the live connection root as its fallback.
    const orphan = setup();
    orphan.host.state.connectionRoot = undefined;
    const fresh = makeReview('turn-new');
    orphan.coordinator.syncReviewView(fresh);
    expect(orphan.host.queue).toEqual([{ turnId: 'turn-new', workspaceRoot: '', view: fresh }]);
    expect(orphan.host.commits).toEqual([]);
    expect(orphan.host.replacements).toHaveLength(1);
  });

  it('advanceReviewQueue localizes and projects the next review, hides it when restricted and auto-creates only when empty', () => {
    {
      const h = setup();
      const first = makeReview('turn-1');
      installReview(h.host, first);
      appendReview(h.host, makeReview('turn-2', { revision: 2 }));
      h.host.state.locale = 'zh-CN';
      h.host.calls = [];
      h.coordinator.advanceReviewQueue({ operationId: 'adv-1' });
      expect(h.host.commits).toHaveLength(1);
      const commit = h.host.commits[0]!;
      expectReviewProjectionPatch(commit.patch);
      expect(commit.meta).toEqual({ operationId: 'adv-1' });
      const next = h.host.queue[0]!.view;
      expect(next.turnId).toBe('turn-2');
      expect(next.scope?.scopeNote).toBe(checkpointScopeNote('zh-CN'));
      expect(commit.patch.checkpoint).toBe(next);
      expect(h.host.state.checkpoint).toBe(next);
      expect(h.host.reviewScope).toBe(next.scope ?? undefined);
      expect(h.host.autoCreateCalls).toBe(0);
      positionsInOrder(h.host, ['replaceReviewQueue', 'setReviewScope', 'commit']);
      expect(h.host.receipts).toEqual([]);
    }
    {
      const h = setup();
      const first = makeReview('turn-1');
      installReview(h.host, first);
      appendReview(h.host, makeReview('turn-2'));
      h.host.state.environmentRestricted = true;
      h.coordinator.advanceReviewQueue();
      expect(h.host.commits).toHaveLength(1);
      expect(h.host.commits[0]!.patch).toEqual({
        turnState: 'idle', activeTurnId: undefined, checkpoint: undefined,
      });
      expect(h.host.state.turnState).toBe('idle');
      expect(h.host.state.checkpoint).toBeUndefined();
      expect(h.host.queue).toHaveLength(1);
      expect(h.host.queue[0]!.turnId).toBe('turn-2');
      expect(h.host.reviewScope).toBe(h.host.queue[0]!.view.scope ?? undefined);
      expect(h.host.autoCreateCalls).toBe(0);
    }
    {
      const h = setup();
      const only = makeReview('turn-1');
      installReview(h.host, only);
      h.coordinator.advanceReviewQueue({ operationId: 'adv-empty' });
      expect(h.host.commits).toHaveLength(1);
      expect(h.host.commits[0]!.patch).toEqual({
        turnState: 'idle', activeTurnId: undefined, checkpoint: undefined,
      });
      expect(h.host.commits[0]!.meta).toEqual({ operationId: 'adv-empty' });
      expect(h.host.queue).toEqual([]);
      expect(h.host.reviewScope).toBeUndefined();
      expect(h.host.autoCreateCalls).toBe(1);
      expect(h.host.receipts).toEqual([]);
    }
  });

  it('restoreReviewProjection reveals only a matching-root queued head and no-ops otherwise', () => {
    const h = setup();
    const view = makeReview('turn-1');
    h.host.queue.push({ turnId: 'turn-1', workspaceRoot: ROOT, view });
    h.host.state.turnState = 'idle';
    h.host.state.checkpoint = undefined;
    h.host.state.locale = 'en';
    h.host.calls = [];
    h.coordinator.restoreReviewProjection(OTHER_ROOT);
    expect(h.host.commits).toEqual([]);
    expect(h.host.replacements).toEqual([]);
    expect(h.host.reviewScope).toBeUndefined();
    expect(h.host.state.checkpoint).toBeUndefined();

    h.coordinator.restoreReviewProjection(ROOT);
    expect(h.host.commits).toHaveLength(1);
    const commit = h.host.commits[0]!;
    expectReviewProjectionPatch(commit.patch);
    expect(commit.meta).toBeUndefined();
    expect(commit.patch.turnState).toBe('review');
    expect(h.host.queue[0]!.view).toBe(commit.patch.checkpoint);
    expect(h.host.state.checkpoint).toBe(commit.patch.checkpoint);
    expect(h.host.state.turnState).toBe('review');
    expect(h.host.reviewScope).toBe(commit.patch.checkpoint?.scope ?? undefined);

    const commits = h.host.commits.length;
    h.coordinator.restoreReviewProjection(ROOT);
    expect(h.host.commits).toHaveLength(commits);

    const empty = setup();
    empty.coordinator.restoreReviewProjection(ROOT);
    expect(empty.host.commits).toEqual([]);
    expect(empty.host.replacements).toEqual([]);

    const blank = setup();
    blank.host.queue.push({ turnId: 'turn-1', workspaceRoot: '', view: makeReview('turn-1') });
    blank.coordinator.restoreReviewProjection(ROOT);
    expect(blank.host.commits).toEqual([]);
    expect(blank.host.replacements).toEqual([]);
  });

  it('clearReviewSettling removes settling only after the shared barrier drains, without meta or a revision bump', () => {
    const h = setup();
    const settling = { ...makeReview('turn-1'), settling: true };
    installReview(h.host, settling);
    h.host.localIo = 1;
    h.host.calls = [];
    h.coordinator.clearReviewSettling();
    expect(h.host.commits).toEqual([]);
    expect(h.host.replacements).toEqual([]);
    expect(h.host.state.checkpoint).toBe(settling);
    expect(h.host.queue[0]!.view).toBe(settling);

    h.host.localIo = 0;
    h.coordinator.clearReviewSettling();
    expect(h.host.commits).toHaveLength(1);
    const commit = h.host.commits[0]!;
    expectCheckpointOnlyPatch(commit.patch);
    expect(commit.meta).toBeUndefined();
    const next = commit.patch.checkpoint!;
    expect(next.busy).toBe(false);
    expect(next.settling).toBeUndefined();
    expect(next.revision).toBe(settling.revision);
    expect(h.host.queue[0]!.view).toBe(next);
    expect(h.host.state.checkpoint).toBe(next);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.autoCreateCalls).toBe(0);
  });

  it('releaseReviewBusy normalizes the supplied view and every queued view without committing', () => {
    const h = setup();
    const busy = { ...makeReview('turn-1'), busy: true };
    installReview(h.host, busy);
    const second = { ...makeReview('turn-2'), busy: true };
    appendReview(h.host, second);
    h.host.localIo = 1;
    h.host.calls = [];
    const released = h.coordinator.releaseReviewBusy(busy);
    expect(released).toBeDefined();
    expect(released!.busy).toBe(false);
    expect(released!.settling).toBe(true);
    expect(h.host.queue[0]!.view).toBe(released);
    expect(h.host.queue[1]!.view.busy).toBe(false);
    expect(h.host.queue[1]!.view.settling).toBe(true);
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.replacements.length).toBeGreaterThan(0);
    expect(h.host.state.checkpoint).toBe(busy);

    h.host.localIo = 0;
    const cleared = h.coordinator.releaseReviewBusy(released);
    expect(cleared).toBeDefined();
    expect(cleared!.busy).toBe(false);
    expect(cleared!.settling).toBeUndefined();
    expect(h.host.queue[0]!.view).toBe(cleared);
    expect(h.host.queue[1]!.view.settling).toBeUndefined();
    expect(h.host.commits).toEqual([]);
    expect(h.host.state.checkpoint).toBe(busy);
  });

  it('prepareLocale relocalizes the queue and returns the checkpoint without committing or changing state', () => {
    const h = setup();
    const first = makeReview('turn-1');
    installReview(h.host, first);
    appendReview(h.host, makeReview('turn-2', { scope: scope({ excludedByReason: { binary: 2 } }) }));
    h.host.state.locale = 'en';
    h.host.calls = [];
    const next = h.coordinator.prepareLocale('zh-CN');
    expect(next).toBeDefined();
    expect(next!.turnId).toBe('turn-1');
    expect(next!.revision).toBe(first.revision);
    expect(next!.scope?.scopeNote).toBe(checkpointScopeNote('zh-CN'));
    expect(h.host.queue).toHaveLength(2);
    expect(h.host.queue[0]!.view.scope?.scopeNote).toBe(checkpointScopeNote('zh-CN'));
    expect(h.host.queue[1]!.view.scope?.scopeNote).toBe(checkpointScopeNote('zh-CN'));
    expect(h.host.commits).toEqual([]);
    expect(h.host.receipts).toEqual([]);
    expect(h.host.state.checkpoint).toBe(first);
    expect(h.host.state.locale).toBe('en');
    expect(h.host.replacements).toHaveLength(1);

    const h2 = setup();
    const only = makeReview('turn-1');
    h2.host.queue.push({ turnId: 'turn-1', workspaceRoot: ROOT, view: only });
    h2.host.state.turnState = 'idle';
    h2.host.state.checkpoint = undefined;
    const none = h2.coordinator.prepareLocale('zh-CN');
    expect(none).toBeUndefined();
    expect(h2.host.queue[0]!.view.scope?.scopeNote).toBe(checkpointScopeNote('zh-CN'));
    expect(h2.host.commits).toEqual([]);
  });
});
