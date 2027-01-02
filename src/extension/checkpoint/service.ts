import fs from 'node:fs/promises';
import path from 'node:path';
import { CheckpointStore, findTurnChange } from './store.js';
import type { CheckpointStoreOptions, DeleteTurnOptions } from './store.js';
import {
  restoreFile as engineRestoreFile,
  restoreTurn as engineRestoreTurn,
} from './restore.js';
import type {
  DirtyDocumentAdapter,
  RestoreHostStateAdapter,
  RestoreHooks,
  RestoreResult,
  RestoreSourceAck,
} from './restore.js';
import {
  CheckpointError,
} from './types.js';
import type {
  BaselineManifest,
  CaptureSource,
  ExcludedEntry,
  LoadedTurn,
  PromptState,
  ReconciledManifest,
  ScopePolicy,
  ScopePolicyInput,
  TurnChange,
  TurnOutcome,
} from './types.js';
import { decodeUtf8, isContainedPath, isSamePath } from './scope.js';
import { parseAcceptedMarker } from './storage/reviewMarker.js';
import type {
  CheckpointChangeKind,
  CheckpointChangeStatus,
  CheckpointScopeView,
  Locale,
} from '../../shared/messages.js';

/**
 * Turn-scoped checkpoint seam consumed by SessionController.
 * Production wires CheckpointService; unit tests may supply a lightweight mock.
 */
export interface CheckpointTurnDriver {
  createBaseline(input: CheckpointBaselineRequest): Promise<BaselineManifest>;
  reconcile(input: CheckpointReconcileRequest): Promise<ReconciledManifest>;
  restoreFile?(input: CheckpointRestoreRequest & { fileId: string }): Promise<RestoreResult>;
  restoreTurn?(input: CheckpointRestoreRequest): Promise<RestoreResult>;
  restore?(input: CheckpointRestoreRequest & { fileId?: string }): Promise<RestoreResult>;
  /** Synchronous marker transition; callers invoke it immediately before the Prompt RPC and never after a throw. */
  markPromptSent?(turnId: string): void;
  markAccepted?(turnId: string): Promise<void>;
  deleteTurn?(turnId: string, options?: DeleteTurnOptions): Promise<void>;
  clearAcceptedTurns?(): Promise<{ deletedTurnIds: string[] }>;
  pruneUnreferencedBlobs?(options?: { olderThanMs?: number }): Promise<{ removedBlobs: number; removedTempFiles: number; keptBlobs: number }>;
  loadTurn?(turnId: string): Promise<LoadedTurn>;
  isAccepted?(turnId: string): Promise<boolean>;
  listRecoveryCandidates?(options?: CheckpointWorkspaceSelector): Promise<CheckpointRecoveryCandidate[]>;
  getRecoveryCandidate?(turnId: string, options?: CheckpointWorkspaceSelector): Promise<CheckpointRecoveryCandidate | null>;
  readBlob?(sha256: string): Promise<Buffer>;
  loadDiffPair?(turnId: string, fileId: string): Promise<CheckpointDiffPair>;
  readDiffContent?(turnId: string, fileId: string, side: CheckpointDiffSide): Promise<string>;
}

export interface CheckpointBaselineRequest {
  turnId: string;
  /** Defaults to service-bound workspaceRoot when omitted. */
  workspaceRoot?: string;
  policy?: ScopePolicyInput;
  excludeAbsolutePaths?: readonly string[];
  signal?: AbortSignal;
  minFreeBytes?: number;
  now?: () => number;
}

export interface CheckpointReconcileRequest {
  turnId: string;
  workspaceRoot?: string;
  outcome: TurnOutcome;
  /** Defaults to 'turn_end'; restart recovery must pass 'restart_recovery'. */
  captureSource?: CaptureSource;
  signal?: AbortSignal;
  minFreeBytes?: number;
  now?: () => number;
}

export interface CheckpointRestoreRequest {
  turnId: string;
  fileId?: string;
  /**
   * Host-built provenance acknowledgement from current reviewState. Webview never supplies it.
   * Omitting it throws CheckpointError with code SOURCE_ACK_REQUIRED (never auto-signed).
   */
  sourceAck?: RestoreSourceAck;
  dirtyDocumentAdapter?: DirtyDocumentAdapter;
  hostState?: RestoreHostStateAdapter;
  hooks?: RestoreHooks;
}

export type CheckpointWorkspaceSelector = string | { workspaceRoot?: string };

export interface CheckpointRecoveryCandidate {
  turnId: string;
  baseline: BaselineManifest;
  reconcile: ReconciledManifest | null;
  /** Sealed reconcile captureSource, or null while reconcile has not been committed. */
  captureSource: CaptureSource | null;
  /** Whether a valid accepted marker bound to this baseline is on disk. */
  accepted: boolean;
  /**
   * Strict persisted Prompt dispatch state for this baseline. CheckpointService always returns it.
   * Optional in the interface only so older mock drivers that predate the marker still type-check.
   * LEGACY_UNKNOWN means a sealed baseline with no marker (old manifest); it is conservatively recoverable.
   */
  promptState?: PromptState;
}

export type CheckpointDiffSide = 'before' | 'after' | 'left' | 'right';

/** Frozen CAS-backed text for native diff; missing side is '' (empty document), never live disk. */
export interface CheckpointDiffPair {
  turnId: string;
  fileId: string;
  pathKey: string;
  changeType: CheckpointChangeKind;
  status: CheckpointChangeStatus;
  beforeExists: boolean;
  afterExists: boolean;
  beforeText: string;
  afterText: string;
}

export interface CheckpointServiceOptions {
  store?: CheckpointStore;
  /** Directory for checkpoint manifests/CAS (e.g. storageUri/checkpoints/<sessionKey>). Used when store is omitted. */
  rootDir?: string;
  minFreeBytes?: number;
  storeHooks?: CheckpointStoreOptions['storeHooks'];
  scanHooks?: CheckpointStoreOptions['scanHooks'];
  workspaceRoot?: string;
  policy?: ScopePolicyInput;
  excludeAbsolutePaths?: readonly string[];
  /** Production composition root should inject vscode dirty-document adapter; default reports none. */
  dirtyDocumentAdapter?: DirtyDocumentAdapter;
  /** Fallback host state adapter for direct service calls; SessionController passes its own per call. */
  hostState?: RestoreHostStateAdapter;
}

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

function oneLine(value: string, max = 300): string {
  const clean = Array.from(value, ch => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function isStoreLike(value: unknown): value is CheckpointStore {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Record<'createBaseline' | 'reconcile' | 'loadTurn' | 'listTurnIds', unknown>>;
  return typeof candidate.createBaseline === 'function' && typeof candidate.reconcile === 'function' &&
    typeof candidate.loadTurn === 'function' && typeof candidate.listTurnIds === 'function';
}

/**
 * Pure-Node wrapper around the protected checkpoint engine (store + restore + frozen diff reads).
 * No vscode import so it runs identically in Extension Host and Vitest.
 */
export class CheckpointService implements CheckpointTurnDriver {
  private readonly storeInstance?: CheckpointStore;
  readonly workspaceRoot?: string;
  readonly policy?: ScopePolicyInput;
  readonly excludeAbsolutePaths?: string[];
  readonly minFreeBytes?: number;
  readonly dirtyDocumentAdapter: DirtyDocumentAdapter;
  readonly hostState?: RestoreHostStateAdapter;

  constructor(options?: CheckpointServiceOptions);
  constructor(store: CheckpointStore, options?: Omit<CheckpointServiceOptions, 'store'>);
  constructor(
    first: CheckpointServiceOptions | CheckpointStore = {},
    second: Omit<CheckpointServiceOptions, 'store'> = {},
  ) {
    const isStore = first instanceof CheckpointStore || isStoreLike(first);
    const options: CheckpointServiceOptions = isStore ? { ...second, store: first as CheckpointStore } : first as CheckpointServiceOptions;
    if (options.store) {
      this.storeInstance = options.store;
    } else if (typeof options.rootDir === 'string' && options.rootDir.trim().length > 0) {
      this.storeInstance = new CheckpointStore({
        rootDir: options.rootDir,
        ...(options.minFreeBytes !== undefined ? { minFreeBytes: options.minFreeBytes } : {}),
        ...(options.storeHooks ? { storeHooks: options.storeHooks } : {}),
        ...(options.scanHooks ? { scanHooks: options.scanHooks } : {}),
      });
    }
    if (options.workspaceRoot !== undefined) this.workspaceRoot = options.workspaceRoot;
    if (options.policy !== undefined) this.policy = options.policy;
    if (options.excludeAbsolutePaths !== undefined) this.excludeAbsolutePaths = [...options.excludeAbsolutePaths];
    if (options.minFreeBytes !== undefined) this.minFreeBytes = options.minFreeBytes;
    this.dirtyDocumentAdapter = options.dirtyDocumentAdapter ?? { listDirtyPaths: () => [] };
    if (options.hostState !== undefined) this.hostState = options.hostState;
  }

  /** Throws STORAGE_UNAVAILABLE when constructed without a valid store or rootDir. Never falls back to temp. */
  get store(): CheckpointStore {
    if (!this.storeInstance) {
      throw new CheckpointError(
        'STORAGE_UNAVAILABLE',
        'Checkpoint storage is unavailable (no persistent rootDir/store); temporary directory fallback is forbidden',
      );
    }
    return this.storeInstance;
  }

  get isStorageAvailable(): boolean {
    return this.storeInstance !== undefined;
  }

  private resolveWorkspaceRoot(explicit?: string): string {
    const root = explicit ?? this.workspaceRoot;
    if (typeof root !== 'string' || !root.trim()) {
      throw new CheckpointError('ROOT_INVALID', 'A workspaceRoot is required for checkpoint operations');
    }
    return root;
  }

  async createBaseline(input: CheckpointBaselineRequest): Promise<BaselineManifest> {
    const workspaceRoot = this.resolveWorkspaceRoot(input.workspaceRoot);
    await this.assertCleanBaselineDocuments();
    const store = this.store;
    return store.createBaseline({
      workspaceRoot,
      turnId: input.turnId,
      ...(input.policy !== undefined || this.policy !== undefined ? { policy: input.policy ?? this.policy! } : {}),
      ...((input.excludeAbsolutePaths ?? this.excludeAbsolutePaths)
        ? { excludeAbsolutePaths: [...(input.excludeAbsolutePaths ?? this.excludeAbsolutePaths)!] } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.minFreeBytes !== undefined || this.minFreeBytes !== undefined
        ? { minFreeBytes: input.minFreeBytes ?? this.minFreeBytes! } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }

  /**
   * Awaited before any store scan/write. Dirty documents block with DIRTY_DOCUMENTS and a clear
   * save/cancel message; adapter failures or malformed lists fail closed with DIRTY_STATE_UNAVAILABLE.
   */
  private async assertCleanBaselineDocuments(): Promise<void> {
    const adapter = this.dirtyDocumentAdapter;
    if (!adapter || typeof adapter.listDirtyPaths !== 'function') {
      throw new CheckpointError('DIRTY_STATE_UNAVAILABLE', 'Dirty document adapter is unavailable; cannot safely create baseline');
    }
    let paths: unknown;
    try {
      paths = await adapter.listDirtyPaths();
    } catch (cause) {
      throw new CheckpointError(
        'DIRTY_STATE_UNAVAILABLE',
        'Failed to read dirty document state before baseline; refusing to start turn without auto-saving',
        { cause },
      );
    }
    if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string' || p.trim().length === 0 || p.includes('\0'))) {
      throw new CheckpointError('DIRTY_STATE_UNAVAILABLE', 'Dirty document adapter returned an invalid path list; refusing baseline');
    }
    if (paths.length > 0) {
      throw new CheckpointError(
        'DIRTY_DOCUMENTS',
        `Unsaved changes exist in ${paths.length} open document(s); save or cancel those documents before starting a protected turn`,
      );
    }
  }

  async reconcile(input: CheckpointReconcileRequest): Promise<ReconciledManifest> {
    const store = this.store;
    const workspaceRoot = this.resolveWorkspaceRoot(input.workspaceRoot);
    return store.reconcile({
      workspaceRoot,
      turnId: input.turnId,
      outcome: input.outcome,
      captureSource: input.captureSource === undefined ? 'turn_end' : input.captureSource,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.minFreeBytes !== undefined || this.minFreeBytes !== undefined
        ? { minFreeBytes: input.minFreeBytes ?? this.minFreeBytes! } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }

  private fallbackHostState(turnId: string): RestoreHostStateAdapter {
    return { getState: () => ({ activeTurnId: null, pendingReviewTurnId: turnId }) };
  }

  async restoreFile(input: CheckpointRestoreRequest & { fileId: string }): Promise<RestoreResult> {
    const store = this.store;
    if (input.sourceAck == null) {
      throw new CheckpointError('SOURCE_ACK_REQUIRED', 'Explicit host sourceAck from current reviewState is required for restoreFile');
    }
    const request: Parameters<typeof engineRestoreFile>[1] = {
      turnId: input.turnId,
      fileId: input.fileId,
      sourceAck: input.sourceAck,
      dirtyDocumentAdapter: input.dirtyDocumentAdapter ?? this.dirtyDocumentAdapter,
      hostState: input.hostState ?? this.hostState ?? this.fallbackHostState(input.turnId),
    };
    if (input.hooks !== undefined) request.hooks = input.hooks;
    return engineRestoreFile(store, request);
  }

  async restoreTurn(input: CheckpointRestoreRequest): Promise<RestoreResult> {
    const store = this.store;
    if (input.sourceAck == null) {
      throw new CheckpointError('SOURCE_ACK_REQUIRED', 'Explicit host sourceAck from current reviewState is required for restoreTurn');
    }
    const request: Parameters<typeof engineRestoreTurn>[1] = {
      turnId: input.turnId,
      sourceAck: input.sourceAck,
      dirtyDocumentAdapter: input.dirtyDocumentAdapter ?? this.dirtyDocumentAdapter,
      hostState: input.hostState ?? this.hostState ?? this.fallbackHostState(input.turnId),
    };
    if (input.hooks !== undefined) request.hooks = input.hooks;
    return engineRestoreTurn(store, request);
  }

  /** Generic restore entry point: restores one file when fileId is given, otherwise the turn batch. */
  async restore(input: CheckpointRestoreRequest & { fileId?: string }): Promise<RestoreResult> {
    if (input.fileId !== undefined) return this.restoreFile({ ...input, fileId: input.fileId });
    return this.restoreTurn(input);
  }

  async loadTurn(turnId: string): Promise<LoadedTurn> {
    return this.store.loadTurn(turnId);
  }

  /** Synchronous atomic UNSENT/legacy -> SENT transition bound to this turn's sealed baseline. */
  markPromptSent(turnId: string): void {
    this.store.markPromptSent(turnId);
  }

  async readBlob(sha256: string): Promise<Buffer> {
    return this.store.readBlob(sha256);
  }

  async markAccepted(turnId: string): Promise<void> {
    return this.store.markAccepted(turnId);
  }

  /** Read-only review acceptance check against the marker bound to the current baseline digest. */
  async isAccepted(turnId: string): Promise<boolean> {
    const store = this.store;
    let baseline: BaselineManifest;
    try {
      baseline = await store.loadBaseline(turnId);
    } catch (error) {
      if (error instanceof CheckpointError && error.code === 'BASELINE_NOT_FOUND') return false;
      throw error;
    }
    return this.readAcceptedMarker(turnId, baseline);
  }

  /**
   * Read-only discovery of persisted unaccepted turns for this canonical workspace root.
   * Never writes accepted/reconcile manifests, scans the workspace, prunes, or runs GC.
   * With no reconcile: UNSENT is skipped (no Prompt was sent), SENT and LEGACY_UNKNOWN are returned.
   * With a reconcile, the marker never hides the turn; discovery keeps the existing accepted logic.
   * A sealed baseline with no marker is LEGACY_UNKNOWN because old manifests cannot prove the Prompt
   * was never sent; including it conservatively is safer than silently dropping a real interrupted turn.
   */
  async listRecoveryCandidates(options?: CheckpointWorkspaceSelector): Promise<CheckpointRecoveryCandidate[]> {
    const store = this.store;
    const workspaceRoot = await this.canonicalWorkspaceSelector(options);
    const ids = await store.listTurnIds();
    const out: CheckpointRecoveryCandidate[] = [];
    const concurrency = 8;
    for (let offset = 0; offset < ids.length; offset += concurrency) {
      const batch = ids.slice(offset, offset + concurrency);
      const results = await Promise.all(batch.map(async turnId => {
        let loaded: LoadedTurn;
        try {
          loaded = await store.loadTurn(turnId);
        } catch (error) {
          // Uncommitted orphan directory without a sealed baseline has no review state to recover.
          if (error instanceof CheckpointError && error.code === 'BASELINE_NOT_FOUND') return null;
          throw error;
        }
        if (!isSamePath(loaded.baseline.rootPath, workspaceRoot)) return null;
        // Strict read: malformed/unsafe markers fail closed, and legacy turns stay visible.
        const promptState = store.readPromptState(turnId);
        if (await this.readAcceptedMarker(turnId, loaded.baseline)) return null;
        if (loaded.reconcile === null && promptState === 'UNSENT') return null;
        return this.toRecoveryCandidate(turnId, loaded, false, promptState);
      }));
      for (const candidate of results) {
        if (candidate) out.push(candidate);
      }
    }
    return out;
  }

  /**
   * Read-only current re-read for one turn (e.g. after another window may have reconciled/accepted).
   * Returns null when no committed baseline exists or baseline.rootPath is outside the canonical workspace.
   * An accepted turn is returned with accepted=true so callers can refresh rather than overwrite it.
   */
  async getRecoveryCandidate(turnId: string, options?: CheckpointWorkspaceSelector): Promise<CheckpointRecoveryCandidate | null> {
    const store = this.store;
    const workspaceRoot = await this.canonicalWorkspaceSelector(options);
    let loaded: LoadedTurn;
    try {
      loaded = await store.loadTurn(turnId);
    } catch (error) {
      if (error instanceof CheckpointError && error.code === 'BASELINE_NOT_FOUND') return null;
      throw error;
    }
    if (!isSamePath(loaded.baseline.rootPath, workspaceRoot)) return null;
    const promptState = store.readPromptState(turnId);
    const accepted = await this.readAcceptedMarker(turnId, loaded.baseline);
    return this.toRecoveryCandidate(turnId, loaded, accepted, promptState);
  }

  private toRecoveryCandidate(
    turnId: string,
    loaded: LoadedTurn,
    accepted: boolean,
    promptState: PromptState,
  ): CheckpointRecoveryCandidate {
    return {
      turnId,
      baseline: loaded.baseline,
      reconcile: loaded.reconcile,
      captureSource: loaded.reconcile ? loaded.reconcile.captureSource : null,
      accepted,
      promptState,
    };
  }

  private async canonicalWorkspaceSelector(options?: CheckpointWorkspaceSelector): Promise<string> {
    const explicit = typeof options === 'string' ? options : options?.workspaceRoot;
    const root = this.resolveWorkspaceRoot(explicit);
    try {
      return await fs.realpath(path.resolve(root));
    } catch (cause) {
      throw new CheckpointError('ROOT_INVALID', `Cannot canonicalize workspaceRoot for recovery discovery: ${root}`, { cause });
    }
  }

  private async readAcceptedMarker(turnId: string, baseline: BaselineManifest): Promise<boolean> {
    try {
      const storeRoot = await this.store.getCanonicalRoot();
      const turnsRoot = path.resolve(storeRoot, 'turns');
      const turnDir = path.resolve(turnsRoot, turnId);
      if (!isContainedPath(storeRoot, turnsRoot) || isSamePath(turnsRoot, storeRoot) ||
          !isContainedPath(turnsRoot, turnDir) || isSamePath(turnDir, turnsRoot) ||
          !isSamePath(path.dirname(turnDir), turnsRoot)) {
        throw new CheckpointError('MANIFEST_INVALID', 'checkpoint turn directory is unsafe');
      }
      const dirStat = await fs.lstat(turnDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        throw new CheckpointError('MANIFEST_INVALID', 'checkpoint turn directory is not a real directory');
      }
      const realTurnDir = await fs.realpath(turnDir);
      if (!isSamePath(realTurnDir, turnDir) || !isContainedPath(storeRoot, realTurnDir) || isSamePath(realTurnDir, storeRoot)) {
        throw new CheckpointError('MANIFEST_INVALID', 'checkpoint turn directory escaped the store');
      }

      const markerPath = path.join(turnDir, 'accepted.json');
      let markerStat;
      try {
        markerStat = await fs.lstat(markerPath);
      } catch (error) {
        if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      if (!markerStat.isFile() || markerStat.isSymbolicLink() || markerStat.size > 64 * 1024) {
        throw new CheckpointError('MANIFEST_INVALID', 'review accepted marker is not a safe regular file');
      }
      const bytes = await fs.readFile(markerPath);
      const parsed = parseAcceptedMarker(bytes, { turnId, baselineDigest: baseline.digest });
      if (parsed.ok) return true;
      if (parsed.kind === 'invalid-json') {
        throw new CheckpointError('MANIFEST_INVALID', 'review accepted marker is not valid JSON', { cause: parsed.cause });
      }
      throw new CheckpointError('MANIFEST_INVALID', 'review accepted marker is not bound to this turn and baseline');
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
      throw new CheckpointError('STORAGE_READ_FAILED', `cannot verify accepted marker for turn ${turnId}`, { cause: error });
    }
  }

  async deleteTurn(turnId: string, options: DeleteTurnOptions = {}): Promise<void> {
    return this.store.deleteTurn(turnId, options);
  }

  /**
   * Deletes one turn snapshot manifest directory and prunes unreferenced CAS blobs.
   * force defaults to false: the store itself refuses unaccepted review turns without force=true.
   * Callers must obtain explicit host confirmation before passing force: true.
   */
  async clearTurn(turnId: string, options: { force?: boolean } = {}): Promise<void> {
    await this.store.deleteTurn(turnId, { force: options.force === true });
    await this.store.pruneUnreferencedBlobs();
  }

  /**
   * Deletes only already-accepted turns (plus uncommitted orphans) via non-force store checks,
   * then prunes unreferenced blobs. Unaccepted pending reviews are left untouched.
   */
  async clearAcceptedTurns(): Promise<{ deletedTurnIds: string[] }> {
    const ids = await this.store.listTurnIds();
    const deletedTurnIds: string[] = [];
    for (const id of ids) {
      try {
        await this.store.deleteTurn(id);
        deletedTurnIds.push(id);
      } catch (error) {
        if (error instanceof CheckpointError && error.code === 'TURN_REVIEW_PENDING') continue;
        throw error;
      }
    }
    await this.store.pruneUnreferencedBlobs();
    return { deletedTurnIds };
  }

  async pruneUnreferencedBlobs(options: { olderThanMs?: number } = {}): Promise<{ removedBlobs: number; removedTempFiles: number; keptBlobs: number }> {
    return this.store.pruneUnreferencedBlobs(options);
  }

  /**
   * Reads frozen before/after bytes from CAS for a host-issued (turnId, fileId) pair.
   * Never reads the live workspace file. Missing side returns empty string (correct empty doc for A/D).
   */
  async loadDiffPair(turnId: string, fileId: string): Promise<CheckpointDiffPair> {
    const turn = await this.store.loadTurn(turnId);
    const reconcile = turn.reconcile;
    if (!reconcile) {
      throw new CheckpointError('RECONCILE_NOT_FOUND', 'reconcile manifest is not committed for this turn');
    }
    const change: TurnChange | undefined = findTurnChange(reconcile, turnId, fileId);
    if (!change) {
      throw new CheckpointError('MANIFEST_INVALID', 'fileId was not issued for this turn snapshot');
    }
    const beforeBuf = change.beforeBlob ? await this.store.readBlob(change.beforeBlob) : null;
    const afterBuf = change.afterBlob ? await this.store.readBlob(change.afterBlob) : null;
    if (beforeBuf && change.beforeSize !== null && beforeBuf.length !== change.beforeSize) {
      throw new CheckpointError('BLOB_CORRUPT', 'before blob size disagrees with manifest');
    }
    if (afterBuf && change.afterSize !== null && afterBuf.length !== change.afterSize) {
      throw new CheckpointError('BLOB_CORRUPT', 'after blob size disagrees with manifest');
    }
    return {
      turnId,
      fileId,
      pathKey: change.pathKey,
      changeType: change.changeType,
      status: change.status,
      beforeExists: beforeBuf !== null,
      afterExists: afterBuf !== null,
      beforeText: beforeBuf ? decodeUtf8(beforeBuf) : '',
      afterText: afterBuf ? decodeUtf8(afterBuf) : '',
    };
  }

  /** TextDocumentContentProvider helper: left/before and right/after both map to frozen sides ('' when absent). */
  async readDiffContent(turnId: string, fileId: string, side: CheckpointDiffSide): Promise<string> {
    const pair = await this.loadDiffPair(turnId, fileId);
    return side === 'before' || side === 'left' ? pair.beforeText : pair.afterText;
  }
}

export function createCheckpointService(options: CheckpointServiceOptions): CheckpointService {
  return new CheckpointService(options);
}

export { oneLine as formatCheckpointSummaryLine };
