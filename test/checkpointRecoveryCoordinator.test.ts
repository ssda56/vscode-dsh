import { describe, expect, it, vi } from 'vitest';
import type {
  CheckpointReviewView, CheckpointScopeView, Locale, TurnState,
} from '../src/shared/messages.js';
import type {
  CheckpointCommitMeta,
  CheckpointCoordinatorState,
  CheckpointDiscoveryAttemptToken,
  CheckpointDiscoveryWaitToken,
  CheckpointOperationToken,
  CheckpointRecoveryDriverView,
  CheckpointRestoreHostContext,
  CheckpointReviewCommitPatch,
  CheckpointRestoreDriverView,
  CheckpointDiscoveryDriverView,
  RecoveryCoordinatorHost,
} from '../src/extension/checkpoint/coordinator/host.js';
import {
  CHECKPOINT_DISCOVERY_APPLIED,
  CHECKPOINT_DISCOVERY_SUPERSEDED,
  RecoveryCoordinator,
} from '../src/extension/checkpoint/coordinator/recoveryCoordinator.js';
import { buildRecoveryReview, localizeReviewScope } from '../src/extension/checkpoint/coordinator/reviewProjection.js';
import type { QueuedReview } from '../src/extension/checkpoint/coordinator/reviewQueueProjection.js';
import type {
  CheckpointRecoveryCandidate, CheckpointReconcileRequest, CheckpointRestoreRequest, CheckpointTurnDriver,
} from '../src/extension/checkpoint/service.js';
import type { BaselineManifest, ReconciledManifest, TurnChange } from '../src/extension/checkpoint/types.js';
import type {
  DirtyDocumentAdapter, RestoreItemResult, RestoreResult, RestoreSourceAck,
} from '../src/extension/checkpoint/restore.js';

const ROOT = 'D:/workspace';
const OTHER_ROOT = 'D:/other-root';

function rootKey(root: string): string {
  return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeBaseline(createdAt = '2026-01-01T00:00:00.000Z'): BaselineManifest {
  return {
    createdAt,
    files: [{ pathKey: 'file-1.txt' }],
    excluded: [],
    scopePolicy: { maxFileBytes: 1024 },
  } as unknown as BaselineManifest;
}

function fakeChange(fileId = 'file-1', overrides: Partial<TurnChange> = {}): TurnChange {
  return {
    fileId, pathKey: `${fileId}.txt`, changeType: 'modified', status: 'ready', recoverable: true, reason: null,
    beforeSha256: null, beforeSize: null, beforeBlob: null, afterSha256: null, afterSize: null, afterBlob: null,
    beforeLines: 1, afterLines: 2, addedLines: 2, removedLines: 1,
    ...overrides,
  } as unknown as TurnChange;
}

function fakeReconcile(
  turnId: string,
  changes: TurnChange[],
  overrides: Partial<ReconciledManifest> = {},
): ReconciledManifest {
  return {
    turnId, outcome: 'completed', changes, digest: 'b'.repeat(64), captureSource: 'turn_end',
    files: [], excluded: [], scopePolicy: { maxFileBytes: 1024 },
    summary: {
      added: 0, modified: changes.length, deleted: 0, ready: changes.length, excluded: 0, unrecoverable: 0,
    },
    ...overrides,
  } as unknown as ReconciledManifest;
}

function makeCandidate(
  turnId: string,
  reconcile: ReconciledManifest | null,
  options: { accepted?: boolean; createdAt?: string; captureSource?: CheckpointRecoveryCandidate['captureSource'] } = {},
): CheckpointRecoveryCandidate {
  return {
    turnId,
    baseline: fakeBaseline(options.createdAt),
    reconcile,
    captureSource: options.captureSource ?? (reconcile ? reconcile.captureSource : null),
    accepted: options.accepted ?? false,
  };
}

function fakeRestoreResult(turnId: string, overrides: Partial<RestoreResult> = {}): RestoreResult {
  return {
    ok: true, mode: 'turn', status: 'restored', turnId,
    baselineDigest: 'a'.repeat(64), reconcileDigest: 'b'.repeat(64),
    buckets: { restored: [], failed: [], skipped: [], kept: [] },
    issues: [], snapshotRetained: true,
    ...overrides,
  } as unknown as RestoreResult;
}

function restoreItem(fileId: string, bucket: 'restored' | 'failed' | 'skipped' | 'kept'): RestoreItemResult {
  return {
    fileId, pathKey: `${fileId}.txt`, changeType: 'modified', status: 'ready', bucket,
    code: bucket === 'restored' ? null : 'TARGET_CHANGED', message: `item ${bucket}`,
  } as unknown as RestoreItemResult;
}

interface DriverMocks {
  driver: CheckpointTurnDriver;
  listRecoveryCandidates: ReturnType<typeof vi.fn>;
  getRecoveryCandidate: ReturnType<typeof vi.fn>;
  loadTurn: ReturnType<typeof vi.fn>;
  isAccepted: ReturnType<typeof vi.fn>;
  reconcile: ReturnType<typeof vi.fn>;
  markAccepted: ReturnType<typeof vi.fn>;
  restoreFile: ReturnType<typeof vi.fn>;
  restoreTurn: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
}

function makeDriver(): DriverMocks {
  const listRecoveryCandidates = vi.fn(async () => [] as CheckpointRecoveryCandidate[]);
  const getRecoveryCandidate = vi.fn(async () => null as CheckpointRecoveryCandidate | null);
  const loadTurn = vi.fn(async () => ({
    baseline: fakeBaseline(), reconcile: null as ReconciledManifest | null,
  }));
  const isAccepted = vi.fn(async () => false);
  const reconcile = vi.fn(async (input: CheckpointReconcileRequest) => fakeReconcile(input.turnId, []));
  const markAccepted = vi.fn(async (_turnId: string) => {});
  const restoreFile = vi.fn(async (input: CheckpointRestoreRequest & { fileId: string }) =>
    fakeRestoreResult(input.turnId, { mode: 'file' }));
  const restoreTurn = vi.fn(async (input: CheckpointRestoreRequest) => fakeRestoreResult(input.turnId));
  const restore = vi.fn(async (input: CheckpointRestoreRequest & { fileId?: string }) =>
    fakeRestoreResult(input.turnId, input.fileId ? { mode: 'file' } : {}));
  const driver = {
    createBaseline: vi.fn(async () => fakeBaseline()) as unknown as CheckpointTurnDriver['createBaseline'],
    reconcile: reconcile as unknown as CheckpointTurnDriver['reconcile'],
    restoreFile: restoreFile as unknown as CheckpointTurnDriver['restoreFile'],
    restoreTurn: restoreTurn as unknown as CheckpointTurnDriver['restoreTurn'],
    restore: restore as unknown as CheckpointTurnDriver['restore'],
    markAccepted: markAccepted as unknown as CheckpointTurnDriver['markAccepted'],
    loadTurn: loadTurn as unknown as CheckpointTurnDriver['loadTurn'],
    isAccepted: isAccepted as unknown as CheckpointTurnDriver['isAccepted'],
    listRecoveryCandidates: listRecoveryCandidates as unknown as CheckpointTurnDriver['listRecoveryCandidates'],
    getRecoveryCandidate: getRecoveryCandidate as unknown as CheckpointTurnDriver['getRecoveryCandidate'],
  } satisfies CheckpointTurnDriver;
  return { driver, listRecoveryCandidates, getRecoveryCandidate, loadTurn, isAccepted, reconcile, markAccepted, restoreFile, restoreTurn, restore };
}

interface MutableHostState {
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
 * review queue, operation token/registry, local-I/O barrier, discovery tokens/cache, commit/
 * receipt path and the startup runtime/process state used by the extension gate.
 */
class FakeRecoveryHost implements RecoveryCoordinatorHost {
  calls: string[] = [];
  commits: Array<{ patch: CheckpointReviewCommitPatch; meta: CheckpointCommitMeta | undefined }> = [];
  receipts: Array<CheckpointCommitMeta | undefined> = [];
  failures: Array<{ flow: string; error: unknown }> = [];
  state: MutableHostState = {
    disposed: false, shuttingDown: false, locale: 'en', turnState: 'idle', checkpoint: undefined,
    environmentRestricted: false, connectionRoot: ROOT, checkpointOpInFlight: false, discoveryOpInFlight: false,
  };
  queue: QueuedReview[] = [];
  reviewScope: CheckpointScopeView | undefined;
  seenOperations = new Set<string>();
  checkpointGeneration = 0;
  checkpointOpToken = 0;
  busyOperationId: string | undefined;
  localIo = 0;
  private ioWaiters: Array<() => void> = [];
  discoveredRootKey: string | undefined;
  discoveryOpRootKey: string | undefined;
  discoveryToken = 0;
  discoveryWaiters = 0;
  version = 0;
  autoCreateCalls = 0;
  activeTurn = false;
  sessionOpBusy = false;
  driver: CheckpointTurnDriver | undefined;
  confirmImpl: ((turnId: string) => Promise<boolean>) | undefined;
  confirmCalls: string[] = [];
  dirtyDocumentAdapter: DirtyDocumentAdapter | undefined;
  builtSourceAcks: RestoreSourceAck[] = [];
  onCommit: ((host: FakeRecoveryHost) => void) | undefined;
  runtimeRunning = false;
  envState: 'idle' | 'checking' | 'ready' | 'process_error' = 'idle';
  lastDiscoveredRoot: string | undefined;
  bootCancelled = false;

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

  // ---- one operation registry/token gate ----
  hasSeenOperation(operationId: string): boolean {
    this.calls.push('hasSeenOperation');
    return this.seenOperations.has(operationId);
  }

  isOperationActive(operationId: string): boolean {
    this.calls.push('isOperationActive');
    return this.busyOperationId === operationId;
  }

  registerOperation(operationId: string): void {
    this.calls.push('registerOperation');
    this.seenOperations.add(operationId);
  }

  beginCheckpointOperation(operationId: string): CheckpointOperationToken {
    this.calls.push('beginCheckpointOperation');
    this.seenOperations.add(operationId);
    this.checkpointOpToken += 1;
    this.state.checkpointOpInFlight = true;
    this.busyOperationId = operationId;
    return { operationId, generation: this.checkpointGeneration, opToken: this.checkpointOpToken };
  }

  isCheckpointOperationCurrent(token: CheckpointOperationToken, turnId: string, revision: number): boolean {
    this.calls.push('isCheckpointOperationCurrent');
    const cp = this.state.checkpoint;
    return !this.state.disposed && !this.state.shuttingDown &&
      token.generation === this.checkpointGeneration && token.opToken === this.checkpointOpToken &&
      this.state.checkpointOpInFlight && this.state.turnState === 'review' && !!cp &&
      cp.turnId === turnId && cp.revision === revision;
  }

  canCommitCheckpointFailure(token: CheckpointOperationToken, turnId: string, requireReviewTurnState: boolean): boolean {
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
  beginCheckpointLocalIo(): () => void {
    this.calls.push('beginCheckpointLocalIo');
    this.localIo += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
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

  private wakeIoWaiters(): void {
    for (const wake of this.ioWaiters.splice(0)) wake();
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
    this.queue = [...queue];
  }

  setReviewScope(scope: CheckpointScopeView | undefined): void {
    this.calls.push('setReviewScope');
    this.reviewScope = scope;
  }

  maybeAutoCreate(): void {
    this.calls.push('maybeAutoCreate');
    this.autoCreateCalls += 1;
  }

  logCheckpointFailure(flow: string, error: unknown): void {
    this.calls.push('logCheckpointFailure');
    this.failures.push({ flow, error });
  }

  private syncView(view: CheckpointReviewView): void {
    const index = this.queue.findIndex(item => item.turnId === view.turnId);
    if (index >= 0) {
      const current = this.queue[index]!;
      this.queue[index] = { ...current, view };
      return;
    }
    this.queue.push({ turnId: view.turnId, workspaceRoot: this.state.connectionRoot ?? '', view });
  }

  // ---- recovery driver/confirmation/context/view ----
  getRecoveryDriver(): CheckpointRecoveryDriverView | undefined {
    this.calls.push('getRecoveryDriver');
    return this.driver;
  }

  getRestoreDriver(): CheckpointRestoreDriverView | undefined {
    this.calls.push('getRestoreDriver');
    return this.driver;
  }

  getDiscoveryDriver(): CheckpointDiscoveryDriverView | undefined {
    this.calls.push('getDiscoveryDriver');
    return this.driver;
  }

  confirmRecovery(turnId: string): Promise<boolean> {
    this.calls.push('confirmRecovery');
    this.confirmCalls.push(turnId);
    return this.confirmImpl ? this.confirmImpl(turnId) : Promise.resolve(false);
  }

  buildRestoreContext(turnId: string, sourceAck: RestoreSourceAck): CheckpointRestoreHostContext {
    this.calls.push('buildRestoreContext');
    this.builtSourceAcks.push(sourceAck);
    return {
      turnId,
      hostState: {
        getState: () => ({
          activeTurnId: this.activeTurn ? 'active-turn' : null,
          pendingReviewTurnId: this.state.turnState === 'review' && this.state.checkpoint
            ? this.state.checkpoint.turnId : null,
        }),
      },
      sourceAck,
      ...(this.dirtyDocumentAdapter ? { dirtyDocumentAdapter: this.dirtyDocumentAdapter } : {}),
    };
  }

  // ---- discovery cache, wait/attempt tokens and projection ----
  consumeCheckpointDiscoveryCache(workspaceRoot: string): boolean {
    this.calls.push('consumeCheckpointDiscoveryCache');
    const key = rootKey(workspaceRoot);
    if (this.discoveredRootKey === key && this.queueConsistentWithRoot(key)) return true;
    if (this.discoveredRootKey === key) this.discoveredRootKey = undefined;
    return false;
  }

  private queueConsistentWithRoot(key: string): boolean {
    if (this.state.discoveryOpInFlight && this.discoveryOpRootKey !== key) return false;
    for (const item of this.queue) {
      if (!item.workspaceRoot || rootKey(item.workspaceRoot) !== key) return false;
    }
    const cp = this.state.checkpoint;
    if (cp) {
      const head = this.queue[0];
      if (!head || head.turnId !== cp.turnId || head.view !== cp || head.view.busy !== cp.busy) return false;
    } else if (this.queue.length > 0 && this.state.turnState === 'review') {
      return false;
    }
    return true;
  }

  cacheCheckpointDiscoveryRoot(workspaceRoot: string): void {
    this.calls.push('cacheCheckpointDiscoveryRoot');
    this.discoveredRootKey = rootKey(workspaceRoot);
  }

  clearCheckpointDiscoveryRoot(workspaceRoot: string): void {
    this.calls.push('clearCheckpointDiscoveryRoot');
    if (this.discoveredRootKey === rootKey(workspaceRoot)) this.discoveredRootKey = undefined;
  }

  isCheckpointDiscoveryBlocked(): boolean {
    this.calls.push('isCheckpointDiscoveryBlocked');
    return this.state.discoveryOpInFlight || this.state.checkpointOpInFlight || this.activeTurn ||
      this.sessionOpBusy ||
      (this.state.turnState !== 'idle' && this.state.turnState !== 'review' && this.state.turnState !== 'interrupted');
  }

  beginCheckpointDiscoveryWait(): CheckpointDiscoveryWaitToken {
    this.calls.push('beginCheckpointDiscoveryWait');
    this.discoveryToken += 1;
    this.discoveryWaiters += 1;
    return { phase: 'wait', token: this.discoveryToken };
  }

  endCheckpointDiscoveryWait(_token: CheckpointDiscoveryWaitToken): void {
    this.calls.push('endCheckpointDiscoveryWait');
    this.discoveryWaiters = Math.max(0, this.discoveryWaiters - 1);
  }

  beginCheckpointDiscovery(workspaceRoot: string): CheckpointDiscoveryAttemptToken {
    this.calls.push('beginCheckpointDiscovery');
    this.discoveryToken += 1;
    this.state.discoveryOpInFlight = true;
    this.discoveryOpRootKey = rootKey(workspaceRoot);
    return { phase: 'attempt', token: this.discoveryToken };
  }

  isCheckpointDiscoveryCurrent(token: { token: number }): boolean {
    this.calls.push('isCheckpointDiscoveryCurrent');
    return token.token === this.discoveryToken && !this.state.disposed && !this.state.shuttingDown;
  }

  finishCheckpointDiscovery(token: CheckpointDiscoveryAttemptToken): void {
    this.calls.push('finishCheckpointDiscovery');
    if (token.token === this.discoveryToken) {
      this.state.discoveryOpInFlight = false;
      this.discoveryOpRootKey = undefined;
    }
  }

  restoreReviewProjection(workspaceRoot: string): void {
    this.calls.push('restoreReviewProjection');
    if (this.state.checkpoint || this.queue.length === 0) return;
    const head = this.queue[0]!;
    if (!head.workspaceRoot || rootKey(head.workspaceRoot) !== rootKey(workspaceRoot)) return;
    const view = localizeReviewScope(head.view, this.state.locale);
    this.queue = [{ ...head, view }, ...this.queue.slice(1)];
    this.reviewScope = view.scope ?? undefined;
    this.commit({ turnState: 'review', activeTurnId: undefined, checkpoint: view });
  }

  // ---- scenario controls (not host methods) ----
  resetForBoot(): void {
    this.checkpointGeneration += 1;
    this.checkpointOpToken += 1;
    this.state.checkpointOpInFlight = false;
    this.busyOperationId = undefined;
    this.discoveryToken += 1;
    this.state.discoveryOpInFlight = false;
    this.discoveryOpRootKey = undefined;
    this.discoveredRootKey = undefined;
    this.reviewScope = undefined;
    this.state.checkpoint = undefined;
    this.state.turnState = 'idle';
    this.version += 1;
    this.normalizeQueueBusy();
    this.wakeIoWaiters();
  }

  disconnect(): void {
    this.checkpointGeneration += 1;
    this.checkpointOpToken += 1;
    this.state.checkpointOpInFlight = false;
    this.busyOperationId = undefined;
    this.discoveryToken += 1;
    this.state.discoveryOpInFlight = false;
    this.discoveryOpRootKey = undefined;
    const current = this.state.checkpoint;
    if (current?.busy) {
      const next = { ...current, busy: false };
      this.state.checkpoint = next;
      this.syncView(next);
    }
    this.normalizeQueueBusy();
    this.version += 1;
    this.wakeIoWaiters();
  }

  /** Shutdown start: sets shuttingDown without advancing the discovery token. */
  beginShutdown(): void {
    this.state.shuttingDown = true;
    this.version += 1;
  }

  replaceWithNewReview(candidate: CheckpointRecoveryCandidate, workspaceRoot = OTHER_ROOT): CheckpointReviewView {
    this.checkpointGeneration += 1;
    this.checkpointOpToken += 1;
    this.state.checkpointOpInFlight = false;
    this.busyOperationId = undefined;
    this.discoveryToken += 1;
    this.state.discoveryOpInFlight = false;
    this.discoveryOpRootKey = undefined;
    const view = buildRecoveryReview(candidate, this.state.locale, 1);
    this.queue = [{ turnId: candidate.turnId, workspaceRoot, view, candidate }];
    this.state.turnState = 'review';
    this.state.checkpoint = view;
    this.state.connectionRoot = workspaceRoot;
    this.reviewScope = view.scope ?? undefined;
    this.discoveredRootKey = rootKey(workspaceRoot);
    this.version += 1;
    return view;
  }

  private normalizeQueueBusy(): void {
    this.queue = this.queue.map(item => {
      const view = item.view;
      if (!view.busy && (view.settling === undefined || this.localIo > 0)) return item;
      const next = { ...view };
      if (next.busy) next.busy = false;
      if (next.settling !== undefined && this.localIo === 0) delete next.settling;
      return { ...item, view: next };
    });
  }
}

function seedReview(
  host: FakeRecoveryHost,
  candidate: CheckpointRecoveryCandidate,
  options: { workspaceRoot?: string; acknowledged?: boolean } = {},
): CheckpointReviewView {
  const base = buildRecoveryReview(candidate, host.state.locale, 1);
  const view: CheckpointReviewView = options.acknowledged
    ? { ...base, changes: base.changes.map(change => ({ ...change, reviewState: 'acknowledged' as const })) }
    : base;
  const item: QueuedReview = {
    turnId: candidate.turnId,
    workspaceRoot: options.workspaceRoot ?? ROOT,
    view,
    candidate,
  };
  host.queue = [item];
  host.state.turnState = 'review';
  host.state.checkpoint = view;
  host.reviewScope = view.scope ?? undefined;
  return view;
}

function setup(): FakeRecoveryHost & DriverMocks & { host: FakeRecoveryHost; coordinator: RecoveryCoordinator } {
  const host = new FakeRecoveryHost();
  const mocks = makeDriver();
  host.driver = mocks.driver;
  const coordinator = new RecoveryCoordinator(host);
  // Tests use `h` as the host (state/queue/calls/scenario controls) plus coordinator/mocks.
  return Object.assign(host, mocks, { host, coordinator });
}

/**
 * Mirrors the host-side startup gate around runStartupCheckpointDiscovery in extension.ts:
 * only { applied: true, superseded: false } lets the host cache the root and start the runtime;
 * an error stops the runtime and leaves process_error; superseded leaves both untouched.
 * It lives here because extension.ts is outside this task's write scope.
 */
async function runStartupGate(
  coordinator: RecoveryCoordinator, host: FakeRecoveryHost, root: string,
): Promise<{ canStart: boolean; failed: boolean; lastDiscoveredRoot: string | undefined }> {
  if (host.bootCancelled) {
    return { canStart: false, failed: false, lastDiscoveredRoot: host.lastDiscoveredRoot };
  }
  if (host.lastDiscoveredRoot !== root) {
    if (host.runtimeRunning || host.envState === 'ready') host.envState = 'checking';
    try {
      const result = await coordinator.discoverCheckpointReviews(root);
      if (host.bootCancelled || !result || result.applied !== true || result.superseded !== false) {
        return { canStart: false, failed: false, lastDiscoveredRoot: undefined };
      }
      host.lastDiscoveredRoot = root;
      host.runtimeRunning = true;
      host.envState = 'ready';
      return { canStart: true, failed: false, lastDiscoveredRoot: root };
    } catch {
      host.runtimeRunning = false;
      if (!host.bootCancelled) host.envState = 'process_error';
      return { canStart: false, failed: true, lastDiscoveredRoot: undefined };
    }
  }
  host.runtimeRunning = true;
  host.envState = 'ready';
  return { canStart: true, failed: false, lastDiscoveredRoot: host.lastDiscoveredRoot };
}

describe('RecoveryCoordinator discovery', () => {
  it('applies a current sorted read: queues, caches, projects the head and runs auto-new', async () => {
    const h = setup();
    const later = makeCandidate('later', null, { createdAt: '2026-01-01T00:00:02.000Z' });
    const earlier = makeCandidate('earlier', fakeReconcile('earlier', [fakeChange('file-1')]), {
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    const sealedEmpty = makeCandidate('empty', fakeReconcile('empty', []));
    const accepted = makeCandidate('accepted', null, { accepted: true });
    h.listRecoveryCandidates.mockResolvedValueOnce([later, sealedEmpty, accepted, earlier]);

    const result = await h.coordinator.discoverCheckpointReviews(ROOT);

    expect(result).toEqual(CHECKPOINT_DISCOVERY_APPLIED);
    expect(h.listRecoveryCandidates).toHaveBeenCalledWith({ workspaceRoot: ROOT });
    expect(h.queue.map(item => item.turnId)).toEqual(['earlier', 'later']);
    expect(h.state.turnState).toBe('review');
    expect(h.state.checkpoint).toBe(h.queue[0]!.view);
    expect(h.state.checkpoint?.turnId).toBe('earlier');
    expect(h.state.checkpoint?.recovery).toBe('none');
    expect(h.reviewScope).toBe(h.queue[0]!.view.scope ?? undefined);
    expect(h.discoveredRootKey).toBe(rootKey(ROOT));
    expect(h.autoCreateCalls).toBe(1);
    expect(h.failures).toEqual([]);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]!.patch).toEqual({
      turnState: 'review', activeTurnId: undefined, checkpoint: h.queue[0]!.view,
    });
    const order = [
      'replaceReviewQueue', 'cacheCheckpointDiscoveryRoot', 'setReviewScope', 'commit',
      'finishCheckpointDiscovery', 'maybeAutoCreate',
    ];
    const positions = order.map(name => h.calls.indexOf(name));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    // A cache hit for the same root does not read disk and still allows the host to start.
    const boot = await runStartupGate(h.coordinator, h, ROOT);
    expect(boot).toEqual({ canStart: true, failed: false, lastDiscoveredRoot: ROOT });
    expect(h.listRecoveryCandidates).toHaveBeenCalledTimes(1);
    expect(h.runtimeRunning).toBe(true);
    expect(h.envState).toBe('ready');
    expect(h.autoCreateCalls).toBe(2);
  });

  it('applies an empty read as idle, caches the queue root and lets the next boot use the cache', async () => {
    const h = setup();
    h.listRecoveryCandidates.mockResolvedValueOnce([]);
    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_APPLIED);
    expect(h.queue).toEqual([]);
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.reviewScope).toBeUndefined();
    expect(h.discoveredRootKey).toBe(rootKey(ROOT));
    expect(h.autoCreateCalls).toBe(1);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]!.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });

    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_APPLIED);
    expect(h.listRecoveryCandidates).toHaveBeenCalledTimes(1);
    expect(h.calls.filter(name => name === 'consumeCheckpointDiscoveryCache')).toHaveLength(2);
    expect(h.autoCreateCalls).toBe(2);
  });

  it('applies a restricted discovery by queueing/caching while keeping the projection hidden', async () => {
    const h = setup();
    h.state.environmentRestricted = true;
    const pending = makeCandidate('restricted-pending', null);
    h.listRecoveryCandidates.mockResolvedValueOnce([pending]);
    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_APPLIED);
    expect(h.queue.map(item => item.turnId)).toEqual(['restricted-pending']);
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.reviewScope).toBe(h.queue[0]!.view.scope ?? undefined);
    expect(h.discoveredRootKey).toBe(rootKey(ROOT));
    expect(h.autoCreateCalls).toBe(1);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]!.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
  });

  it('returns superseded for a same-root reset during the read with zero queue, cache, state or start effects', async () => {
    const h = setup();
    const scan = deferred<CheckpointRecoveryCandidate[]>();
    h.listRecoveryCandidates.mockImplementationOnce(() => scan.promise);
    const booting = runStartupGate(h.coordinator, h, ROOT);
    expect(h.listRecoveryCandidates).toHaveBeenCalledTimes(1);

    h.resetForBoot();
    const baseline = {
      version: h.version, commits: h.commits.length, receipts: h.receipts.length, auto: h.autoCreateCalls,
      queue: [...h.queue],
    };
    scan.resolve([makeCandidate('ghost', null)]);
    const boot = await booting;

    expect(boot).toEqual({ canStart: false, failed: false, lastDiscoveredRoot: undefined });
    expect(h.runtimeRunning).toBe(false);
    expect(h.envState).not.toBe('process_error');
    expect(h.lastDiscoveredRoot).toBeUndefined();
    expect(h.version).toBe(baseline.version);
    expect(h.commits).toHaveLength(baseline.commits);
    expect(h.receipts).toHaveLength(baseline.receipts);
    expect(h.queue).toEqual(baseline.queue);
    expect(h.queue).toEqual([]);
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.discoveredRootKey).toBeUndefined();
    expect(h.autoCreateCalls).toBe(baseline.auto);
    expect(h.failures).toEqual([]);

    // The next serial boot must re-read rather than use a cache hit.
    h.listRecoveryCandidates.mockResolvedValueOnce([]);
    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_APPLIED);
    expect(h.listRecoveryCandidates).toHaveBeenCalledTimes(2);
  });

  it('returns superseded, not a failure, when an invalidated read rejects late', async () => {
    const h = setup();
    const scan = deferred<CheckpointRecoveryCandidate[]>();
    h.listRecoveryCandidates.mockImplementationOnce(() => scan.promise);
    const booting = runStartupGate(h.coordinator, h, ROOT);
    h.resetForBoot();
    const version = h.version;
    const commits = h.commits.length;
    const receipts = h.receipts.length;
    scan.reject(new Error('late scan failure'));
    const boot = await booting;

    expect(boot).toEqual({ canStart: false, failed: false, lastDiscoveredRoot: undefined });
    expect(h.runtimeRunning).toBe(false);
    expect(h.envState).not.toBe('process_error');
    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.receipts).toHaveLength(receipts);
    expect(h.failures).toEqual([]);
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.discoveredRootKey).toBeUndefined();
    expect(h.autoCreateCalls).toBe(0);
  });

  it('waits behind the shared local-I/O barrier and supersedes the wait on reset without reading', async () => {
    const h = setup();
    const release = h.beginCheckpointLocalIo();
    const pending = h.coordinator.discoverCheckpointReviews(ROOT);
    expect(h.calls).toContain('waitForCheckpointIoDrain');
    expect(h.listRecoveryCandidates).not.toHaveBeenCalled();
    expect(h.discoveryWaiters).toBe(1);
    expect(h.discoveryToken).toBe(1);

    h.resetForBoot();
    const version = h.version;
    const commits = h.commits.length;
    await expect(pending).resolves.toEqual(CHECKPOINT_DISCOVERY_SUPERSEDED);
    expect(h.listRecoveryCandidates).not.toHaveBeenCalled();
    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.autoCreateCalls).toBe(0);
    expect(h.discoveryWaiters).toBe(0);
    // Reset must not release an already dispatched local write.
    expect(h.localIo).toBe(1);
    expect(h.discoveredRootKey).toBeUndefined();
    release();
    expect(h.localIo).toBe(0);
  });

  it('does not cache or auto-start when broadcast re-entry resets during the final discovery commit', async () => {
    const h = setup();
    h.listRecoveryCandidates.mockResolvedValueOnce([makeCandidate('ghost', null)]);
    let reentered = false;
    h.onCommit = host => {
      if (!reentered && host.state.checkpoint?.turnId === 'ghost') {
        reentered = true;
        host.resetForBoot();
      }
    };
    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_SUPERSEDED);
    expect(reentered).toBe(true);
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.discoveredRootKey).toBeUndefined();
    expect(h.autoCreateCalls).toBe(0);
    expect(h.queue.map(item => item.turnId)).toEqual(['ghost']);

    h.listRecoveryCandidates.mockResolvedValueOnce([]);
    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_APPLIED);
    expect(h.listRecoveryCandidates).toHaveBeenCalledTimes(2);
    expect(h.discoveredRootKey).toBe(rootKey(ROOT));
  });

  it('releases discovery ownership when shutdown re-enters the final discovery commit without bumping the token', async () => {
    const h = setup();
    h.listRecoveryCandidates.mockResolvedValueOnce([makeCandidate('ghost', null)]);
    let reentered = false;
    h.onCommit = host => {
      if (!reentered && host.state.checkpoint?.turnId === 'ghost') {
        reentered = true;
        host.beginShutdown();
      }
    };
    await expect(h.coordinator.discoverCheckpointReviews(ROOT)).resolves.toEqual(CHECKPOINT_DISCOVERY_SUPERSEDED);
    expect(reentered).toBe(true);
    expect(h.state.shuttingDown).toBe(true);
    expect(h.discoveryToken).toBe(1);
    expect(h.state.discoveryOpInFlight).toBe(false);
    expect(h.discoveryOpRootKey).toBeUndefined();
    expect(h.discoveredRootKey).toBeUndefined();
    expect(h.autoCreateCalls).toBe(0);
    expect(h.failures).toEqual([]);
    expect(h.commits).toHaveLength(1);
    expect(h.calls).toContain('finishCheckpointDiscovery');
  });

  it('fails a current discovery: clears the projection and the startup gate stops the runtime with process_error', async () => {
    const h = setup();
    seedReview(h, makeCandidate('stale-review', null));
    h.runtimeRunning = true;
    h.envState = 'checking';
    h.listRecoveryCandidates.mockRejectedValueOnce(new Error('corrupt recovery store'));

    const boot = await runStartupGate(h.coordinator, h, ROOT);

    expect(boot).toEqual({ canStart: false, failed: true, lastDiscoveredRoot: undefined });
    expect(h.runtimeRunning).toBe(false);
    expect(h.envState).toBe('process_error');
    expect(h.lastDiscoveredRoot).toBeUndefined();
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.discoveredRootKey).toBeUndefined();
    expect(h.queue.map(item => item.turnId)).toEqual(['stale-review']);
    expect(h.failures).toEqual([]);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]!.patch).toEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(h.state.discoveryOpInFlight).toBe(false);
  });
});

describe('RecoveryCoordinator explicit recovery', () => {
  it('requires explicit confirmation: declining clears busy without a revision bump and never re-reads or writes', async () => {
    const h = setup();
    const pending = makeCandidate('pending-decline', null);
    seedReview(h, pending);
    h.confirmImpl = async turnId => { expect(turnId).toBe('pending-decline'); return false; };

    await h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-decline', operationId: 'op-decline', revision: 1,
    });

    expect(h.confirmCalls).toEqual(['pending-decline']);
    expect(h.getRecoveryCandidate).not.toHaveBeenCalled();
    expect(h.loadTurn).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.markAccepted).not.toHaveBeenCalled();
    expect(h.autoCreateCalls).toBe(0);
    expect(h.failures).toEqual([]);
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.state.checkpoint?.recovery).toBe('pending');
    expect(h.state.checkpoint?.reconciled).toBe(false);
    expect(h.state.checkpoint?.revision).toBe(1);
    expect(h.state.turnState).toBe('review');
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.queue[0]!.view).toBe(h.state.checkpoint);
    expect(h.commits).toHaveLength(2);
    expect(h.commits[0]!.patch.checkpoint?.busy).toBe(true);
    expect(h.commits[1]!.patch.checkpoint?.busy).toBe(false);
    expect(h.commits[1]!.patch.checkpoint?.revision).toBe(1);
    expect(h.calls.indexOf('confirmRecovery')).toBeGreaterThan(h.calls.indexOf('commit'));
  });

  it('confirms before re-reading and projects an already committed sealed manifest without reconciling or accepting', async () => {
    const h = setup();
    const pending = makeCandidate('pending-reread', null);
    seedReview(h, pending);
    h.confirmImpl = async () => true;
    const sealed = makeCandidate('pending-reread', fakeReconcile('pending-reread', [fakeChange('file-1')]));
    h.getRecoveryCandidate.mockImplementationOnce(async () => {
      h.calls.push('driver:getRecoveryCandidate');
      return sealed;
    });

    await h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-reread', operationId: 'op-reread', revision: 1,
    });

    expect(h.confirmCalls).toEqual(['pending-reread']);
    expect(h.getRecoveryCandidate).toHaveBeenCalledWith('pending-reread', { workspaceRoot: ROOT });
    expect(h.calls.indexOf('confirmRecovery')).toBeLessThan(h.calls.indexOf('driver:getRecoveryCandidate'));
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.markAccepted).not.toHaveBeenCalled();
    expect(h.state.checkpoint?.recovery).toBe('none');
    expect(h.state.checkpoint?.reconciled).toBe(true);
    expect(h.state.checkpoint?.changes).toHaveLength(1);
    expect(h.state.checkpoint?.revision).toBe(2);
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.queue[0]!.view).toBe(h.state.checkpoint);
    expect(h.queue[0]!.candidate).toBe(sealed);
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.autoCreateCalls).toBe(0);
  });

  it('confirms, re-reads a still-pending turn, reconciles once under the barrier and projects a generated review', async () => {
    const h = setup();
    const pending = makeCandidate('pending-seal', null);
    seedReview(h, pending);
    h.confirmImpl = async () => true;
    h.getRecoveryCandidate.mockResolvedValueOnce(pending);
    const manifest = fakeReconcile('pending-seal', [fakeChange('file-1')], { captureSource: 'restart_recovery' });
    let observedLocalIo = -1;
    h.reconcile.mockImplementationOnce(async (input: CheckpointReconcileRequest) => {
      observedLocalIo = h.localIo;
      expect(input).toEqual({
        turnId: 'pending-seal', workspaceRoot: ROOT, outcome: 'interrupted', captureSource: 'restart_recovery',
      });
      return manifest;
    });

    await h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-seal', operationId: 'op-seal', revision: 1,
    });

    expect(h.confirmCalls).toEqual(['pending-seal']);
    expect(h.getRecoveryCandidate).toHaveBeenCalledTimes(1);
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect(observedLocalIo).toBe(1);
    expect(h.markAccepted).not.toHaveBeenCalled();
    expect(h.state.checkpoint?.recovery).toBe('generated');
    expect(h.state.checkpoint?.reconciled).toBe(true);
    expect(h.state.checkpoint?.revision).toBe(2);
    expect(h.state.checkpoint?.changes).toHaveLength(1);
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.queue[0]!.candidate?.captureSource).toBe('restart_recovery');
    expect(h.localIo).toBe(0);
    expect(h.state.checkpointOpInFlight).toBe(false);
  });

  it('settles a zero-change reconcile by writing the terminal marker under the barrier and advancing the queue', async () => {
    const h = setup();
    const pending = makeCandidate('pending-empty', null);
    seedReview(h, pending);
    h.confirmImpl = async () => true;
    h.getRecoveryCandidate.mockResolvedValueOnce(pending);
    h.reconcile.mockResolvedValueOnce(fakeReconcile('pending-empty', [], { captureSource: 'restart_recovery' }));
    let observedLocalIo = -1;
    h.markAccepted.mockImplementationOnce(async (turnId: string) => {
      observedLocalIo = h.localIo;
      expect(turnId).toBe('pending-empty');
    });

    await h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-empty', operationId: 'op-empty', revision: 1,
    });

    expect(h.markAccepted).toHaveBeenCalledWith('pending-empty');
    expect(observedLocalIo).toBe(1);
    expect(h.queue).toEqual([]);
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.localIo).toBe(0);
    expect(h.autoCreateCalls).toBe(1);
    expect(h.failures).toEqual([]);
  });

  it('ignores a late confirmation after a root replacement and leaves the newer review untouched', async () => {
    const h = setup();
    const pending = makeCandidate('old-pending', null);
    seedReview(h, pending);
    const confirmation = deferred<boolean>();
    h.confirmImpl = () => confirmation.promise;
    const recovering = h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'old-pending', operationId: 'op-old', revision: 1,
    });
    expect(h.confirmCalls).toEqual(['old-pending']);

    const newer = h.replaceWithNewReview(makeCandidate('new-pending', null));
    const version = h.version;
    const commits = h.commits.length;
    const receipts = h.receipts.length;
    confirmation.resolve(true);
    await recovering;

    expect(h.state.checkpoint).toBe(newer);
    expect(h.state.checkpoint?.turnId).toBe('new-pending');
    expect(h.state.checkpoint?.recovery).toBe('pending');
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.receipts).toHaveLength(receipts + 1);
    expect(h.receipts[h.receipts.length - 1]).toEqual({ operationId: 'op-old' });
    expect(h.getRecoveryCandidate).not.toHaveBeenCalled();
    expect(h.loadTurn).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.markAccepted).not.toHaveBeenCalled();
    expect(h.failures).toEqual([]);
    expect(h.state.checkpointOpInFlight).toBe(false);
  });

  it('rejects a late confirmation after disconnect and permits an explicit retry', async () => {
    const h = setup();
    const pending = makeCandidate('pending-drop', null);
    seedReview(h, pending);
    const confirmation = deferred<boolean>();
    let confirmCount = 0;
    h.confirmImpl = () => {
      confirmCount += 1;
      return confirmCount === 1 ? confirmation.promise : Promise.resolve(true);
    };
    const recovering = h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-drop', operationId: 'op-drop', revision: 1,
    });
    expect(h.confirmCalls).toHaveLength(1);
    h.disconnect();
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.state.checkpoint?.recovery).toBe('pending');
    const version = h.version;
    const commits = h.commits.length;
    const receipts = h.receipts.length;
    confirmation.resolve(true);
    await recovering;

    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.receipts).toHaveLength(receipts + 1);
    expect(h.receipts[h.receipts.length - 1]).toEqual({ operationId: 'op-drop' });
    expect(h.state.checkpoint?.turnId).toBe('pending-drop');
    expect(h.state.checkpoint?.recovery).toBe('pending');
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.getRecoveryCandidate).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.markAccepted).not.toHaveBeenCalled();
    expect(h.failures).toEqual([]);

    h.getRecoveryCandidate.mockResolvedValueOnce(pending);
    h.reconcile.mockResolvedValueOnce(fakeReconcile('pending-drop', [fakeChange('file-1')], {
      captureSource: 'restart_recovery',
    }));
    await h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-drop', operationId: 'op-drop-retry', revision: 1,
    });
    expect(h.confirmCalls).toHaveLength(2);
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect(h.state.checkpoint?.turnId).toBe('pending-drop');
    expect(h.state.checkpoint?.recovery).toBe('generated');
    expect(h.state.checkpoint?.busy).toBe(false);
  });

  it('does not confirm, read or write when reset re-enters the recovery busy broadcast', async () => {
    const h = setup();
    const pending = makeCandidate('pending-reenter', null);
    seedReview(h, pending);
    let reentered = false;
    h.onCommit = host => {
      if (!reentered && host.state.checkpoint?.busy) {
        reentered = true;
        host.resetForBoot();
      }
    };

    await h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-reenter', operationId: 'op-reenter', revision: 1,
    });

    expect(reentered).toBe(true);
    expect(h.confirmCalls).toEqual([]);
    expect(h.getRecoveryCandidate).not.toHaveBeenCalled();
    expect(h.loadTurn).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.markAccepted).not.toHaveBeenCalled();
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.failures).toEqual([]);
    expect(h.receipts).toEqual([{ operationId: 'op-reenter' }]);
  });

  it('does not overwrite a newer review with a late reconcile failure', async () => {
    const h = setup();
    const pending = makeCandidate('pending-late-error', null);
    seedReview(h, pending);
    h.confirmImpl = async () => true;
    h.getRecoveryCandidate.mockResolvedValueOnce(pending);
    const entered = deferred<void>();
    const write = deferred<ReconciledManifest>();
    h.reconcile.mockImplementationOnce(() => {
      entered.resolve();
      return write.promise;
    });
    const recovering = h.coordinator.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: 'pending-late-error', operationId: 'op-late-error', revision: 1,
    });
    await entered.promise;
    expect(h.localIo).toBe(1);

    const newer = h.replaceWithNewReview(makeCandidate('newer-after-error', null));
    const version = h.version;
    const commits = h.commits.length;
    const receipts = h.receipts.length;
    write.reject(new Error('reconcile failed late'));
    await recovering;

    expect(h.state.checkpoint).toBe(newer);
    expect(h.state.checkpoint?.turnId).toBe('newer-after-error');
    expect(h.state.checkpoint?.error ?? null).toBeNull();
    expect(h.state.checkpoint?.revision).toBe(1);
    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.receipts).toHaveLength(receipts + 1);
    expect(h.receipts[h.receipts.length - 1]).toEqual({ operationId: 'op-late-error' });
    expect(h.failures).toEqual([]);
    expect(h.localIo).toBe(0);
    expect(h.state.checkpointOpInFlight).toBe(false);
  });
});

describe('RecoveryCoordinator explicit restore', () => {
  it('rejects a pending review for both restore modes before confirmation, token or driver call', async () => {
    for (const mode of ['turn', 'file'] as const) {
      const h = setup();
      const reconciledCandidate = makeCandidate('pending-forged', fakeReconcile('pending-forged', [fakeChange('file-1')]));
      const base = buildRecoveryReview(reconciledCandidate, 'en', 1);
      // Forge restorable-looking changes on an unreconciled view: the !reconciled guard must reject it.
      const forged: CheckpointReviewView = {
        ...base,
        reconciled: false,
        recovery: 'pending',
        changes: base.changes.map(change => ({ ...change, reviewState: 'acknowledged' as const })),
      };
      h.queue = [{ turnId: 'pending-forged', workspaceRoot: ROOT, view: forged, candidate: reconciledCandidate }];
      h.state.turnState = 'review';
      h.state.checkpoint = forged;
      h.reviewScope = forged.scope ?? undefined;
      const operationId = `op-pending-${mode}`;
      const input = mode === 'file'
        ? { type: 'checkpoint/revertFile', turnId: 'pending-forged', fileId: 'file-1', operationId, revision: 1 }
        : { type: 'checkpoint/revertTurn', turnId: 'pending-forged', operationId, revision: 1 };

      if (mode === 'file') await h.coordinator.restoreCheckpointFile(input);
      else await h.coordinator.restoreCheckpointTurn(input);

      expect(h.calls).not.toContain('beginCheckpointOperation');
      expect(h.calls).not.toContain('confirmRecovery');
      expect(h.calls).not.toContain('buildRestoreContext');
      expect(h.calls).not.toContain('trackCheckpointLocalIo');
      expect(h.getRecoveryCandidate).not.toHaveBeenCalled();
      expect(h.loadTurn).not.toHaveBeenCalled();
      expect(h.restoreFile).not.toHaveBeenCalled();
      expect(h.restoreTurn).not.toHaveBeenCalled();
      expect(h.restore).not.toHaveBeenCalled();
      expect(h.commits).toHaveLength(0);
      expect(h.receipts).toEqual([{ operationId }]);
      expect(h.state.checkpoint).toBe(forged);
      expect(h.state.checkpoint?.revision).toBe(1);
      expect(h.state.checkpoint?.busy).toBe(false);
    }
  });

  it('re-reads the sealed manifest, builds sourceAck through the host and maps a successful result', async () => {
    const h = setup();
    const manifest = fakeReconcile('restore-ok', [fakeChange('file-1')]);
    const candidate = makeCandidate('restore-ok', manifest);
    seedReview(h, candidate, { acknowledged: true });
    h.getRecoveryCandidate.mockResolvedValueOnce(candidate);
    const dirty: DirtyDocumentAdapter = { listDirtyPaths: () => [] };
    h.dirtyDocumentAdapter = dirty;
    const result = fakeRestoreResult('restore-ok', {
      buckets: { restored: [restoreItem('file-1', 'restored')], failed: [], skipped: [], kept: [] },
    });
    let observedLocalIo = -1;
    h.restoreTurn.mockImplementationOnce(async (input: CheckpointRestoreRequest) => {
      observedLocalIo = h.localIo;
      expect(input.turnId).toBe('restore-ok');
      expect(input.sourceAck).toEqual({ reconcileDigest: manifest.digest, fileIds: ['file-1'] });
      expect(input.dirtyDocumentAdapter).toBe(dirty);
      expect(await input.hostState!.getState()).toEqual({
        activeTurnId: null, pendingReviewTurnId: 'restore-ok',
      });
      return result;
    });

    await h.coordinator.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId: 'restore-ok', operationId: 'op-restore', revision: 1,
    });

    expect(h.getRecoveryCandidate).toHaveBeenCalledWith('restore-ok', { workspaceRoot: ROOT });
    expect(h.builtSourceAcks).toEqual([{ reconcileDigest: manifest.digest, fileIds: ['file-1'] }]);
    expect(h.calls.filter(name => name === 'buildRestoreContext')).toHaveLength(1);
    expect(h.restoreTurn).toHaveBeenCalledTimes(1);
    expect(h.restoreFile).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
    expect(observedLocalIo).toBe(1);
    expect(h.state.turnState).toBe('review');
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.state.checkpoint?.revision).toBe(2);
    expect(h.state.checkpoint?.error).toBeNull();
    expect(h.state.checkpoint?.lastResult?.operationId).toBe('op-restore');
    expect(h.state.checkpoint?.lastResult?.status).toBe('restored');
    expect(h.state.checkpoint?.lastResult?.counts.restored).toBe(1);
    expect(h.state.checkpoint?.lastResult?.buckets.restored[0]?.fileId).toBe('file-1');
    expect(h.queue[0]!.view).toBe(h.state.checkpoint);
    expect(h.commits[h.commits.length - 1]!.patch.turnState).toBe('review');
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.localIo).toBe(0);
    expect(h.failures).toEqual([]);
    expect(h.autoCreateCalls).toBe(0);
  });

  it('fails closed when the fresh sealed read no longer matches the review, without calling the engine', async () => {
    const h = setup();
    const manifest = fakeReconcile('restore-tampered', [fakeChange('file-1')]);
    const candidate = makeCandidate('restore-tampered', manifest);
    seedReview(h, candidate, { acknowledged: true });
    const tampered = fakeReconcile('restore-tampered', [fakeChange('file-1', { pathKey: 'other.txt' })]);
    h.getRecoveryCandidate.mockResolvedValueOnce({ ...candidate, reconcile: tampered });

    await h.coordinator.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId: 'restore-tampered', operationId: 'op-tampered', revision: 1,
    });

    expect(h.restoreTurn).not.toHaveBeenCalled();
    expect(h.restoreFile).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('buildRestoreContext');
    expect(h.builtSourceAcks).toEqual([]);
    expect(h.localIo).toBe(0);
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.state.checkpoint?.busy).toBe(false);
    expect(h.state.checkpoint?.revision).toBe(2);
    expect(h.state.checkpoint?.error).toContain('checkpoint review changed while preparing restore');
    expect(h.state.checkpoint?.lastResult ?? null).toBeNull();
    expect(h.failures).toHaveLength(1);
    expect(h.failures[0]!.flow).toBe('restore');
  });

  it('does not read or call the engine when reset re-enters the restore busy broadcast', async () => {
    const h = setup();
    const candidate = makeCandidate('restore-reenter', fakeReconcile('restore-reenter', [fakeChange('file-1')]));
    seedReview(h, candidate, { acknowledged: true });
    let reentered = false;
    h.onCommit = host => {
      if (!reentered && host.state.checkpoint?.busy) {
        reentered = true;
        host.resetForBoot();
      }
    };

    await h.coordinator.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId: 'restore-reenter', operationId: 'op-reenter', revision: 1,
    });

    expect(reentered).toBe(true);
    expect(h.getRecoveryCandidate).not.toHaveBeenCalled();
    expect(h.restoreTurn).not.toHaveBeenCalled();
    expect(h.restoreFile).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.state.turnState).toBe('idle');
    expect(h.state.checkpoint).toBeUndefined();
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.failures).toEqual([]);
    expect(h.receipts).toEqual([{ operationId: 'op-reenter' }]);
  });

  it('ignores a late restore result after a newer review replaced the projection', async () => {
    const h = setup();
    const candidate = makeCandidate('restore-late', fakeReconcile('restore-late', [fakeChange('file-1')]));
    seedReview(h, candidate, { acknowledged: true });
    h.getRecoveryCandidate.mockResolvedValueOnce(candidate);
    const entered = deferred<void>();
    const finish = deferred<RestoreResult>();
    h.restoreTurn.mockImplementationOnce(() => {
      entered.resolve();
      return finish.promise;
    });
    const restoring = h.coordinator.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId: 'restore-late', operationId: 'op-restore-late', revision: 1,
    });
    await entered.promise;
    expect(h.localIo).toBe(1);

    const newer = h.replaceWithNewReview(makeCandidate('newer-review', null));
    const version = h.version;
    const commits = h.commits.length;
    const receipts = h.receipts.length;
    finish.resolve(fakeRestoreResult('restore-late', {
      buckets: { restored: [restoreItem('file-1', 'restored')], failed: [], skipped: [], kept: [] },
    }));
    await restoring;

    expect(h.state.checkpoint).toBe(newer);
    expect(h.state.checkpoint?.turnId).toBe('newer-review');
    expect(h.state.checkpoint?.lastResult ?? null).toBeNull();
    expect(h.state.checkpoint?.error ?? null).toBeNull();
    expect(h.state.checkpoint?.revision).toBe(1);
    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.receipts).toHaveLength(receipts + 1);
    expect(h.receipts[h.receipts.length - 1]).toEqual({ operationId: 'op-restore-late' });
    expect(h.localIo).toBe(0);
    expect(h.state.checkpointOpInFlight).toBe(false);
    expect(h.failures).toEqual([]);
  });

  it('rejects a late restore failure without writing an error to the newer review', async () => {
    const h = setup();
    const candidate = makeCandidate('restore-late-fail', fakeReconcile('restore-late-fail', [fakeChange('file-1')]));
    seedReview(h, candidate, { acknowledged: true });
    h.getRecoveryCandidate.mockResolvedValueOnce(candidate);
    const entered = deferred<void>();
    const finish = deferred<RestoreResult>();
    h.restoreTurn.mockImplementationOnce(() => {
      entered.resolve();
      return finish.promise;
    });
    const restoring = h.coordinator.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId: 'restore-late-fail', operationId: 'op-restore-late-fail', revision: 1,
    });
    await entered.promise;
    const newer = h.replaceWithNewReview(makeCandidate('newer-after-failure', null));
    const version = h.version;
    const commits = h.commits.length;
    const receipts = h.receipts.length;
    finish.reject(new Error('restore failed late'));
    await restoring;

    expect(h.state.checkpoint).toBe(newer);
    expect(h.state.checkpoint?.turnId).toBe('newer-after-failure');
    expect(h.state.checkpoint?.error ?? null).toBeNull();
    expect(h.state.checkpoint?.lastResult ?? null).toBeNull();
    expect(h.state.checkpoint?.revision).toBe(1);
    expect(h.version).toBe(version);
    expect(h.commits).toHaveLength(commits);
    expect(h.receipts).toHaveLength(receipts + 1);
    expect(h.receipts[h.receipts.length - 1]).toEqual({ operationId: 'op-restore-late-fail' });
    expect(h.failures).toHaveLength(1);
    expect(h.failures[0]!.flow).toBe('restore');
    expect(h.localIo).toBe(0);
    expect(h.state.checkpointOpInFlight).toBe(false);
  });
});
