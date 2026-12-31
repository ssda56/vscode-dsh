/**
 * Pure Node protected checkpoint restore (P3).
 *
 * Host-only API. A restore request carries only host-issued turnId/fileId plus:
 * - sourceAck: proof that the user reviewed this exact reconcile digest and explicitly
 *   confirmed provenance for the listed fileIds. It NEVER substitutes for content hashes.
 * - dirtyDocumentAdapter / hostState: host-authoritative checks (no vscode import here).
 * There is deliberately no path, expected-hash, or force field; unknown request keys are
 * rejected, and every target path/hash is derived from the sealed manifests and CAS.
 *
 * Both single-file and whole-turn restore run a complete preflight (all selected items)
 * before any workspace write. Execution re-validates each item against fresh manifests,
 * review state, host state, dirty documents, root/parent identities, blobs and current
 * bytes immediately before committing. Whole-turn preflight failures produce zero writes.
 *
 * A failed item stops the batch immediately: completed items stay completed, the failed
 * item is reported, later candidates are skipped. Restore never auto-rolls back completed
 * items, never accepts/deletes the checkpoint snapshot, and never touches Git.
 *
 * Residual race: Node has no atomic compare-and-swap for rename/unlink/exclusive create.
 * Identity/content are re-checked as late as possible, but an adversarial replacement in
 * the final syscall window cannot be ruled out by path-based operations.
 */
import fs from 'node:fs/promises';
import { constants as fsConstants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { findTurnChange, type CheckpointStore } from './store.js';
import {
  CheckpointError,
  type BaselineManifest,
  type ChangeStatus,
  type ChangeType,
  type ExcludedEntry,
  type ManifestFile,
  type ReconciledManifest,
  type TurnChange,
} from './types.js';
import {
  assertValidTurnId,
  isContainedPath,
  isPlainObject,
  isSamePath,
  resolvePathInsideRoot,
} from './scope.js';
import { parseAcceptedMarker } from './storage/reviewMarker.js';

export type RestoreMode = 'file' | 'turn';
export type RestoreStatus = 'restored' | 'partially_restored' | 'blocked' | 'failed' | 'nothing_to_restore';
export type RestoreBucket = 'restored' | 'failed' | 'skipped' | 'kept';

export type RestoreIssueCode =
  | 'SNAPSHOT_MISSING'
  | 'SNAPSHOT_INVALID'
  | 'TURN_NOT_SETTLED'
  | 'REVIEW_ACCEPTED'
  | 'REVIEW_STATE_INVALID'
  | 'HOST_STATE_UNAVAILABLE'
  | 'ACTIVE_TASK'
  | 'TURN_NOT_CURRENT_REVIEW'
  | 'FILE_ID_UNKNOWN'
  | 'CHANGE_NOT_RESTORABLE'
  | 'UNRECOVERABLE_CHANGE'
  | 'SOURCE_NOT_CONFIRMED'
  | 'DIRTY_DOCUMENTS'
  | 'DIRTY_STATE_UNAVAILABLE'
  | 'ROOT_MISMATCH'
  | 'PATH_UNSAFE'
  | 'MANIFEST_INCOHERENT'
  | 'BLOB_INVALID'
  | 'TARGET_MISSING'
  | 'TARGET_NOT_REGULAR'
  | 'TARGET_CHANGED'
  | 'TARGET_RECREATED'
  | 'TEMP_UNSAFE'
  | 'EXECUTION_FAILED'
  | 'POSTCHECK_FAILED'
  | 'CLEANUP_INCOMPLETE'
  | 'PREFLIGHT_BLOCKED'
  | 'STOPPED_AFTER_FAILURE'
  | 'NOT_SELECTED'
  | 'EXCLUDED_NOT_RESTORABLE';

export type RestoreOperation = 'replace-baseline' | 'delete-added' | 'recreate-deleted';

export interface RestoreSourceAck {
  /** Digest of the sealed reconcile manifest that was shown to the user. */
  reconcileDigest: string;
  /** Host-issued fileIds the user explicitly confirmed for this restore request. */
  fileIds: readonly string[];
}

export interface DirtyDocumentAdapter {
  /**
   * Host-authoritative list of currently dirty editor document paths.
   * Any non-empty list blocks restore (even for unrelated documents). The list must be
   * an array of non-empty strings; throw/return malformed data to fail closed.
   */
  listDirtyPaths(): Promise<readonly string[]> | readonly string[];
}

export interface RestoreHostState {
  /** Non-null when any turn/task is active in this workspace; restore must not run. */
  activeTurnId: string | null;
  /** The one turn currently awaiting review in this workspace; must equal the request turnId. */
  pendingReviewTurnId: string | null;
}

export interface RestoreHostStateAdapter {
  getState(): Promise<RestoreHostState> | RestoreHostState;
}

export interface RestoreHookItem {
  fileId: string;
  pathKey: string;
  changeType: ChangeType;
  operation: RestoreOperation;
}

/** Fault-injection seams for tests/host verification; never populated from the Webview. */
export interface RestoreHooks {
  /** Runs after whole-turn preflight, immediately before an item's first revalidation. */
  beforeItem?(item: RestoreHookItem): Promise<void> | void;
  /**
   * Runs after a replacement temp is synced (path supplied) or immediately before an
   * unlink / exclusive create (null). The engine revalidates after this hook returns.
   */
  beforeCommit?(item: RestoreHookItem, tempPath: string | null): Promise<void> | void;
}

export interface RestoreFileRequest {
  turnId: string;
  fileId: string;
  sourceAck: RestoreSourceAck;
  dirtyDocumentAdapter: DirtyDocumentAdapter;
  hostState: RestoreHostStateAdapter;
  hooks?: RestoreHooks;
}

export interface RestoreTurnRequest {
  turnId: string;
  sourceAck: RestoreSourceAck;
  dirtyDocumentAdapter: DirtyDocumentAdapter;
  hostState: RestoreHostStateAdapter;
  hooks?: RestoreHooks;
}

export interface RestoreItemResult {
  fileId: string;
  pathKey: string;
  changeType: ChangeType;
  status: ChangeStatus;
  bucket: RestoreBucket;
  code: RestoreIssueCode | null;
  message: string;
}

export interface RestoreIssue {
  code: RestoreIssueCode;
  message: string;
  fileId?: string;
  pathKey?: string;
}

export interface RestoreBuckets {
  restored: RestoreItemResult[];
  failed: RestoreItemResult[];
  skipped: RestoreItemResult[];
  kept: RestoreItemResult[];
}

export interface RestoreResult {
  ok: boolean;
  mode: RestoreMode;
  status: RestoreStatus;
  turnId: string;
  baselineDigest: string | null;
  reconcileDigest: string | null;
  buckets: RestoreBuckets;
  issues: RestoreIssue[];
  /** Restore never accepts or deletes turn manifests, review markers or CAS objects. */
  snapshotRetained: true;
}

class RestoreBlocked extends Error {
  readonly code: RestoreIssueCode;

  constructor(code: RestoreIssueCode, message: string) {
    super(message);
    this.name = 'RestoreBlocked';
    this.code = code;
  }
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

interface TargetIdentity extends FileIdentity {
  mode: number;
}

interface DirIdentity extends FileIdentity {
  absPath: string;
}

interface StableFileSnapshot extends FileIdentity {
  size: number;
  mode: number;
  nlink: bigint;
  sha256: string;
  bytes: Buffer;
}

interface PreparedCandidate {
  change: TurnChange;
  operation: RestoreOperation;
  absPath: string;
  parents: DirIdentity[];
  target: TargetIdentity | null;
  beforeSha256: string | null;
  beforeSize: number | null;
  beforeBlob: string | null;
  afterSha256: string | null;
  afterSize: number | null;
  afterBlob: string | null;
}

interface TempFile {
  tempPath: string;
  identity: FileIdentity;
  committed: boolean;
}

interface RestoreContext {
  store: CheckpointStore;
  turnId: string;
  baseline: BaselineManifest;
  reconcile: ReconciledManifest;
  rootReal: string;
  dirtyDocumentAdapter: DirtyDocumentAdapter;
  hostState: RestoreHostStateAdapter;
  hooks: RestoreHooks;
  cleanupIssues: RestoreIssue[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function issueFromError(
  error: unknown,
  fallbackCode: RestoreIssueCode,
  fallbackMessage: string,
  change?: TurnChange,
): RestoreIssue {
  const scope = change ? { fileId: change.fileId, pathKey: change.pathKey } : {};
  if (error instanceof RestoreBlocked) {
    return { code: error.code, message: error.message, ...scope };
  }
  return { code: fallbackCode, message: fallbackMessage + ': ' + errorText(error), ...scope };
}

function entryFor(
  change: TurnChange,
  bucket: RestoreBucket,
  code: RestoreIssueCode | null,
  message: string,
): RestoreItemResult {
  return {
    fileId: change.fileId,
    pathKey: change.pathKey,
    changeType: change.changeType,
    status: change.status,
    bucket,
    code,
    message,
  };
}

function keptEntryFor(change: TurnChange): RestoreItemResult {
  if (change.status === 'excluded') {
    return entryFor(change, 'kept', 'EXCLUDED_NOT_RESTORABLE', 'excluded entry is not restorable; current content kept');
  }
  if (change.status === 'unrecoverable') {
    return entryFor(change, 'kept', 'UNRECOVERABLE_CHANGE', 'change is unrecoverable and cannot be restored' + (change.reason ? ' (' + change.reason + ')' : ''));
  }
  return entryFor(change, 'kept', 'NOT_SELECTED', 'not selected by this restore request; current content kept');
}

function successMessage(operation: RestoreOperation): string {
  if (operation === 'replace-baseline') return 'restored baseline bytes';
  if (operation === 'delete-added') return 'removed file added during the turn';
  return 'recreated file deleted during the turn';
}

function hookItemFor(prepared: PreparedCandidate): RestoreHookItem {
  return {
    fileId: prepared.change.fileId,
    pathKey: prepared.change.pathKey,
    changeType: prepared.change.changeType,
    operation: prepared.operation,
  };
}

function validateRestoreInput(store: unknown, input: unknown, mode: RestoreMode): asserts input is RestoreFileRequest | RestoreTurnRequest {
  if (!store || typeof store !== 'object'
    || typeof (store as { loadTurn?: unknown }).loadTurn !== 'function'
    || typeof (store as { readBlob?: unknown }).readBlob !== 'function'
    || typeof (store as { getCanonicalRoot?: unknown }).getCanonicalRoot !== 'function') {
    throw new TypeError('restore requires a CheckpointStore');
  }
  if (!isPlainObject(input)) throw new TypeError('restore request must be an object');
  const allowed = mode === 'file'
    ? ['turnId', 'fileId', 'sourceAck', 'dirtyDocumentAdapter', 'hostState', 'hooks']
    : ['turnId', 'sourceAck', 'dirtyDocumentAdapter', 'hostState', 'hooks'];
  const extra = Object.keys(input).filter(key => allowed.indexOf(key) === -1);
  if (extra.length > 0) {
    throw new TypeError('restore request does not accept field(s): ' + extra.join(', '));
  }
  if (typeof input.turnId !== 'string') throw new TypeError('turnId must be a string');
  if (mode === 'file' && (typeof input.fileId !== 'string' || input.fileId.length === 0)) {
    throw new TypeError('fileId must be a non-empty host-issued string');
  }
  if (input.hooks !== undefined && !isPlainObject(input.hooks)) {
    throw new TypeError('hooks must be an object when supplied');
  }
}

/**
 * Restore one checkpoint item identified by a host-issued turnId + fileId.
 * Shape errors and invalid turnId reject before any filesystem/store access; valid-looking
 * but unknown/forged IDs return a blocked result with zero writes.
 */
export async function restoreFile(store: CheckpointStore, input: RestoreFileRequest): Promise<RestoreResult> {
  validateRestoreInput(store, input, 'file');
  assertValidTurnId(input.turnId);
  return restoreInternal(store, input, 'file', input.fileId);
}

/**
 * Restore every ready change of a turn after preflighting all of them.
 * Any unrecoverable change, missing acknowledgement, dirty document, active task, unsafe
 * path, changed bytes or invalid blob blocks the whole request before the first write.
 */
export async function restoreTurn(store: CheckpointStore, input: RestoreTurnRequest): Promise<RestoreResult> {
  validateRestoreInput(store, input, 'turn');
  assertValidTurnId(input.turnId);
  return restoreInternal(store, input, 'turn', null);
}

function parseSourceAck(value: unknown): { reconcileDigest: string; fileIds: Set<string> } | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.some(key => key !== 'reconcileDigest' && key !== 'fileIds')) return null;
  if (typeof value.reconcileDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.reconcileDigest)) return null;
  if (!Array.isArray(value.fileIds)) return null;
  const fileIds = new Set<string>();
  for (const fileId of value.fileIds) {
    if (typeof fileId !== 'string' || !/^[0-9a-f]{64}$/.test(fileId)) return null;
    fileIds.add(fileId);
  }
  return { reconcileDigest: value.reconcileDigest, fileIds };
}

async function checkHostState(adapter: RestoreHostStateAdapter | undefined, turnId: string): Promise<void> {
  if (!adapter || typeof adapter.getState !== 'function') {
    throw new RestoreBlocked('HOST_STATE_UNAVAILABLE', 'host state adapter is unavailable');
  }
  let state: unknown;
  try {
    state = await adapter.getState();
  } catch (error) {
    throw new RestoreBlocked('HOST_STATE_UNAVAILABLE', 'host state adapter failed: ' + errorText(error));
  }
  if (!isPlainObject(state)) throw new RestoreBlocked('HOST_STATE_UNAVAILABLE', 'host state adapter returned a malformed state');
  const active = state.activeTurnId;
  const pending = state.pendingReviewTurnId;
  const validIdOrNull = (value: unknown): value is string | null =>
    value === null || (typeof value === 'string' && value.length > 0 && value.length <= 256 && value.indexOf('\0') === -1);
  if (!validIdOrNull(active) || !validIdOrNull(pending)) {
    throw new RestoreBlocked('HOST_STATE_UNAVAILABLE', 'host state adapter returned malformed turn identifiers');
  }
  if (active !== null) throw new RestoreBlocked('ACTIVE_TASK', 'a turn or task is active in this workspace; restore is refused');
  if (pending !== turnId) throw new RestoreBlocked('TURN_NOT_CURRENT_REVIEW', 'the requested turn is not the current pending-review turn');
}

async function checkDirtyDocuments(adapter: DirtyDocumentAdapter | undefined): Promise<void> {
  if (!adapter || typeof adapter.listDirtyPaths !== 'function') {
    throw new RestoreBlocked('DIRTY_STATE_UNAVAILABLE', 'dirty document adapter is unavailable');
  }
  let paths: unknown;
  try {
    paths = await adapter.listDirtyPaths();
  } catch (error) {
    throw new RestoreBlocked('DIRTY_STATE_UNAVAILABLE', 'dirty document adapter failed: ' + errorText(error));
  }
  if (!Array.isArray(paths) || paths.some(item => typeof item !== 'string' || item.trim().length === 0)) {
    throw new RestoreBlocked('DIRTY_STATE_UNAVAILABLE', 'dirty document adapter returned a malformed path list');
  }
  if (paths.length > 0) {
    throw new RestoreBlocked('DIRTY_DOCUMENTS', 'dirty document(s) exist; save or close them before restore');
  }
}

async function lstatOrNull(absPath: string): Promise<BigIntStats | null> {
  try {
    return await fs.lstat(absPath, { bigint: true });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Re-hash the workspace root and verify it is still the exact canonical directory recorded
 * by the baseline. Returns the canonical real path used to resolve pathKeys.
 */
async function verifyRoot(baseline: BaselineManifest): Promise<string> {
  const root = baseline.rootPath;
  if (typeof root !== 'string' || root.length === 0 || !path.isAbsolute(root)) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'baseline root path is not absolute');
  }
  let st: BigIntStats;
  try {
    st = await fs.lstat(root, { bigint: true });
  } catch (error) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'workspace root is unavailable: ' + errorText(error));
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'workspace root is not a real directory');
  }
  let real: string;
  try {
    real = await fs.realpath(root);
  } catch (error) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'workspace root realpath failed: ' + errorText(error));
  }
  if (!isSamePath(real, root)) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'workspace root realpath differs from baseline root');
  }
  let canonical: BigIntStats;
  try {
    canonical = await fs.lstat(real, { bigint: true });
  } catch (error) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'canonical workspace root lstat failed: ' + errorText(error));
  }
  if (!canonical.isDirectory() || canonical.isSymbolicLink()) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'canonical workspace root is not a real directory');
  }
  if (String(canonical.dev) + ':' + String(canonical.ino) !== baseline.rootIdentity
    || canonical.dev !== st.dev || canonical.ino !== st.ino) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'workspace root identity differs from the baseline');
  }
  return real;
}

/**
 * Review state comes from the host marker written by CheckpointStore.markAccepted:
 * absent marker -> pending; a valid marker bound to this turn and baseline digest ->
 * accepted; any other state fails closed.
 */
async function readReviewState(store: CheckpointStore, baseline: BaselineManifest): Promise<'pending' | 'accepted'> {
  try {
    const storeRoot = await store.getCanonicalRoot();
    const turnsRoot = path.resolve(storeRoot, 'turns');
    if (!isContainedPath(storeRoot, turnsRoot) || isSamePath(turnsRoot, storeRoot)) {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'checkpoint turns directory is unsafe');
    }
    const turnDir = path.resolve(turnsRoot, baseline.turnId);
    if (!isContainedPath(turnsRoot, turnDir) || isSamePath(turnDir, turnsRoot)
      || !isSamePath(path.dirname(turnDir), turnsRoot)) {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'checkpoint turn directory is unsafe');
    }
    const dirStat = await fs.lstat(turnDir, { bigint: true });
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'checkpoint turn directory is not a real directory');
    }
    const realTurnDir = await fs.realpath(turnDir);
    if (!isSamePath(realTurnDir, turnDir) || !isContainedPath(storeRoot, realTurnDir)
      || isSamePath(realTurnDir, storeRoot)) {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'checkpoint turn directory escaped the store');
    }

    const markerPath = path.join(turnDir, 'accepted.json');
    let markerStat: BigIntStats;
    try {
      markerStat = await fs.lstat(markerPath, { bigint: true });
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return 'pending';
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'cannot lstat review marker: ' + errorText(error));
    }
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'review marker is not a regular file');
    }
    if (markerStat.size > 64n * 1024n) {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'review marker is unexpectedly large');
    }
    let bytes: Buffer;
    const handle = await fs.open(markerPath, fsConstants.O_RDONLY);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== markerStat.dev || opened.ino !== markerStat.ino) {
        throw new RestoreBlocked('REVIEW_STATE_INVALID', 'review marker changed while opening');
      }
      bytes = await handle.readFile();
      if (bytes.length > 64 * 1024) throw new RestoreBlocked('REVIEW_STATE_INVALID', 'review marker is unexpectedly large');
    } finally {
      await handle.close().catch(() => undefined);
    }
    const parsed = parseAcceptedMarker(bytes, { turnId: baseline.turnId, baselineDigest: baseline.digest });
    if (parsed.ok) return 'accepted';
    if (parsed.kind === 'invalid-json') {
      throw new RestoreBlocked('REVIEW_STATE_INVALID', 'review marker is not valid JSON');
    }
    throw new RestoreBlocked('REVIEW_STATE_INVALID', 'review marker is not bound to this turn and baseline');
  } catch (error) {
    if (error instanceof RestoreBlocked) throw error;
    throw new RestoreBlocked('REVIEW_STATE_INVALID', 'cannot verify review state: ' + errorText(error));
  }
}

async function readBlobExact(store: CheckpointStore, sha256: string, size: number): Promise<Buffer> {
  let bytes: Buffer;
  try {
    bytes = await store.readBlob(sha256);
  } catch (error) {
    throw new RestoreBlocked('BLOB_INVALID', 'snapshot blob is unavailable or corrupt: ' + errorText(error));
  }
  if (bytes.length !== size) {
    throw new RestoreBlocked('BLOB_INVALID', 'snapshot blob size does not match the manifest');
  }
  return bytes;
}

/**
 * Read a regular, non-linked file while proving its identity/size/mtime did not drift and
 * its realpath is exactly the lexical workspace target. Hard-linked files are refused.
 */
async function readStableFile(absPath: string, rootReal: string, maxBytes: number): Promise<StableFileSnapshot> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RestoreBlocked('TARGET_CHANGED', 'invalid file read bound');
  }
  let lst: BigIntStats;
  try {
    lst = await fs.lstat(absPath, { bigint: true });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') throw new RestoreBlocked('TARGET_MISSING', 'target file is missing');
    throw new RestoreBlocked('TARGET_CHANGED', 'cannot lstat target: ' + errorText(error));
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw new RestoreBlocked('TARGET_NOT_REGULAR', 'target is not a regular non-link file');
  }
  if (lst.nlink !== 1n) throw new RestoreBlocked('PATH_UNSAFE', 'target has multiple hard links');
  if (lst.size > BigInt(maxBytes)) throw new RestoreBlocked('TARGET_CHANGED', 'target exceeds the permitted read bound');

  try {
    const real = await fs.realpath(absPath);
    if (!isSamePath(real, absPath) || !isContainedPath(rootReal, real)) {
      throw new RestoreBlocked('PATH_UNSAFE', 'target realpath differs from its lexical path or escapes the workspace');
    }
    const handle = await fs.open(absPath, fsConstants.O_RDONLY);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.dev !== lst.dev || before.ino !== lst.ino) {
        throw new RestoreBlocked('TARGET_CHANGED', 'target identity changed while opening');
      }
      if (before.nlink !== 1n) throw new RestoreBlocked('PATH_UNSAFE', 'target has multiple hard links');
      if (before.size > BigInt(maxBytes)) throw new RestoreBlocked('TARGET_CHANGED', 'target exceeds the permitted read bound');
      const hash = createHash('sha256');
      const chunks: Buffer[] = [];
      let total = 0;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const read = await handle.read(buffer, 0, buffer.length, null);
        if (read.bytesRead === 0) break;
        total += read.bytesRead;
        if (total > maxBytes) throw new RestoreBlocked('TARGET_CHANGED', 'target grew beyond the permitted read bound');
        const part = Buffer.from(buffer.subarray(0, read.bytesRead));
        chunks.push(part);
        hash.update(part);
      }
      const after = await handle.stat({ bigint: true });
      if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino
        || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.nlink !== before.nlink) {
        throw new RestoreBlocked('TARGET_CHANGED', 'target changed while being read');
      }
      if (Number(after.size) !== total) throw new RestoreBlocked('TARGET_CHANGED', 'target size changed while being read');
      const latest = await fs.lstat(absPath, { bigint: true });
      if (!latest.isFile() || latest.isSymbolicLink() || latest.dev !== after.dev || latest.ino !== after.ino
        || latest.size !== after.size || latest.mtimeNs !== after.mtimeNs) {
        throw new RestoreBlocked('TARGET_CHANGED', 'target changed after being read');
      }
      const realAfter = await fs.realpath(absPath);
      if (!isSamePath(realAfter, absPath) || !isContainedPath(rootReal, realAfter)) {
        throw new RestoreBlocked('PATH_UNSAFE', 'target realpath changed during the read');
      }
      return {
        dev: after.dev,
        ino: after.ino,
        nlink: after.nlink,
        size: total,
        mode: Number(after.mode),
        sha256: hash.digest('hex'),
        bytes: Buffer.concat(chunks, total),
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof RestoreBlocked) throw error;
    throw new RestoreBlocked('TARGET_CHANGED', 'cannot read target safely: ' + errorText(error));
  }
}

/**
 * Walk every ancestor below the root: must be a real directory (never a symlink or junction),
 * realpath must equal its lexical path, and its bigint dev/ino is captured for revalidation.
 */
async function captureParents(pathKey: string, rootReal: string): Promise<{ absPath: string; parents: DirIdentity[] }> {
  let absPath: string;
  try {
    absPath = resolvePathInsideRoot(rootReal, pathKey);
  } catch (error) {
    throw new RestoreBlocked('PATH_UNSAFE', 'pathKey does not resolve inside the workspace root: ' + errorText(error));
  }
  const segments = pathKey.split('/');
  if (segments.length === 0) throw new RestoreBlocked('PATH_UNSAFE', 'empty pathKey');
  let current = rootReal;
  const parents: DirIdentity[] = [];
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    if (segment === undefined) throw new RestoreBlocked('PATH_UNSAFE', 'invalid path segment');
    current = path.resolve(current, segment);
    let st: BigIntStats;
    try {
      st = await fs.lstat(current, { bigint: true });
    } catch (error) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent directory is unavailable: ' + errorText(error));
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent path is not a real directory');
    }
    let real: string;
    try {
      real = await fs.realpath(current);
    } catch (error) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent realpath failed: ' + errorText(error));
    }
    if (!isSamePath(real, current) || !isContainedPath(rootReal, real) || isSamePath(real, rootReal)) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent realpath differs from its lexical path or escapes the workspace');
    }
    parents.push({ absPath: current, dev: st.dev, ino: st.ino });
  }
  const expected = path.resolve(rootReal, ...segments);
  if (!isSamePath(expected, absPath)) throw new RestoreBlocked('PATH_UNSAFE', 'resolved target path mismatch');
  return { absPath, parents };
}

async function verifyParents(prepared: PreparedCandidate, rootReal: string): Promise<void> {
  const segments = prepared.change.pathKey.split('/');
  let current = rootReal;
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    const expected = prepared.parents[index];
    if (segment === undefined || !expected) throw new RestoreBlocked('PATH_UNSAFE', 'missing captured parent identity');
    current = path.resolve(current, segment);
    if (!isSamePath(current, expected.absPath)) throw new RestoreBlocked('PATH_UNSAFE', 'parent path changed');
    let st: BigIntStats;
    try {
      st = await fs.lstat(current, { bigint: true });
    } catch (error) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent directory is no longer available: ' + errorText(error));
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new RestoreBlocked('PATH_UNSAFE', 'parent path is no longer a real directory');
    if (st.dev !== expected.dev || st.ino !== expected.ino) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent directory identity changed');
    }
    let real: string;
    try {
      real = await fs.realpath(current);
    } catch (error) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent realpath failed: ' + errorText(error));
    }
    if (!isSamePath(real, current) || !isContainedPath(rootReal, real) || isSamePath(real, rootReal)) {
      throw new RestoreBlocked('PATH_UNSAFE', 'parent realpath differs from its lexical path or escapes the workspace');
    }
  }
}

function findExcludedCover(excluded: readonly ExcludedEntry[], pathKey: string): ExcludedEntry | undefined {
  const lower = pathKey.toLowerCase();
  for (const entry of excluded) {
    const ex = entry.pathKey.toLowerCase();
    if (lower === ex || lower.startsWith(ex + '/')) return entry;
  }
  return undefined;
}

async function preflightCandidate(
  store: CheckpointStore,
  baseline: BaselineManifest,
  reconcile: ReconciledManifest,
  change: TurnChange,
  rootReal: string,
  baselineByPath: Map<string, ManifestFile>,
  endByPath: Map<string, ManifestFile>,
): Promise<PreparedCandidate> {
  try {
    if (change.status !== 'ready' || !change.recoverable) {
      throw new RestoreBlocked('CHANGE_NOT_RESTORABLE', 'only ready changes may be restored');
    }
    const policy = baseline.scopePolicy;
    const baselineEntry = baselineByPath.get(change.pathKey);
    const endEntry = endByPath.get(change.pathKey);
    let identityEntry: ManifestFile | null = null;

    if (change.changeType === 'added') {
      if (baselineEntry) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'added change also exists in the baseline manifest');
      const cover = findExcludedCover(baseline.excluded, change.pathKey);
      if (cover) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'added path was not covered by a complete baseline scan (' + cover.pathKey + ')');
      if (!endEntry || change.afterSha256 === null || change.afterBlob === null || change.afterSize === null) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'added change lacks captured turn-end content');
      }
      if (change.beforeSha256 !== null || change.beforeBlob !== null || change.beforeSize !== null) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'added change unexpectedly carries baseline content');
      }
      if (endEntry.fileId !== change.fileId || endEntry.sha256 !== change.afterSha256 || endEntry.size !== change.afterSize) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'added change disagrees with the turn-end manifest');
      }
      if (endEntry.size > policy.maxFileBytes) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'added change exceeds the scope size limit');
      identityEntry = endEntry;
    } else if (change.changeType === 'modified') {
      if (!baselineEntry || !endEntry) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'modified change is missing a baseline or turn-end entry');
      if (change.beforeSha256 === null || change.beforeBlob === null || change.beforeSize === null
        || change.afterSha256 === null || change.afterBlob === null || change.afterSize === null) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'modified change lacks both captured blobs');
      }
      if (baselineEntry.fileId !== change.fileId || baselineEntry.sha256 !== change.beforeSha256 || baselineEntry.size !== change.beforeSize) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'modified change disagrees with the baseline manifest');
      }
      if (endEntry.fileId !== change.fileId || endEntry.sha256 !== change.afterSha256 || endEntry.size !== change.afterSize) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'modified change disagrees with the turn-end manifest');
      }
      if (baselineEntry.size > policy.maxFileBytes || endEntry.size > policy.maxFileBytes) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'modified change exceeds the scope size limit');
      }
      identityEntry = endEntry;
    } else {
      if (!baselineEntry || endEntry) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'deleted change is inconsistent with baseline/turn-end manifests');
      if (change.afterSha256 !== null || change.afterBlob !== null || change.afterSize !== null) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'deleted change unexpectedly carries turn-end content');
      }
      if (change.beforeSha256 === null || change.beforeBlob === null || change.beforeSize === null) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'deleted change lacks its baseline blob');
      }
      if (baselineEntry.fileId !== change.fileId || baselineEntry.sha256 !== change.beforeSha256 || baselineEntry.size !== change.beforeSize) {
        throw new RestoreBlocked('MANIFEST_INCOHERENT', 'deleted change disagrees with the baseline manifest');
      }
      if (baselineEntry.size > policy.maxFileBytes) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'deleted change exceeds the scope size limit');
      const cover = findExcludedCover(reconcile.excluded, change.pathKey);
      if (cover) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'deleted path is covered by an excluded boundary at turn end (' + cover.pathKey + ')');
    }

    const captured = await captureParents(change.pathKey, rootReal);

    if (change.beforeBlob !== null && change.beforeSize !== null) {
      await readBlobExact(store, change.beforeBlob, change.beforeSize);
    }
    if (change.afterBlob !== null && change.afterSize !== null) {
      await readBlobExact(store, change.afterBlob, change.afterSize);
    }

    let operation: RestoreOperation;
    let target: TargetIdentity | null = null;
    if (change.changeType === 'deleted') {
      let existing: BigIntStats | null;
      try {
        existing = await lstatOrNull(captured.absPath);
      } catch (error) {
        throw new RestoreBlocked('PATH_UNSAFE', 'cannot inspect deleted target: ' + errorText(error));
      }
      if (existing !== null) {
        throw new RestoreBlocked('TARGET_RECREATED', 'a same-name entry already exists for a file deleted during the turn');
      }
      operation = 'recreate-deleted';
    } else {
      const snapshot = await readStableFile(captured.absPath, rootReal, policy.maxFileBytes);
      if (snapshot.sha256 !== change.afterSha256 || snapshot.size !== change.afterSize) {
        throw new RestoreBlocked('TARGET_CHANGED', 'current file bytes differ from the reviewed turn-end snapshot');
      }
      if (!identityEntry) throw new RestoreBlocked('MANIFEST_INCOHERENT', 'missing turn-end identity entry');
      if (String(snapshot.dev) !== identityEntry.dev || String(snapshot.ino) !== identityEntry.ino) {
        throw new RestoreBlocked('TARGET_RECREATED', 'current file identity differs from the turn-end manifest');
      }
      target = { dev: snapshot.dev, ino: snapshot.ino, mode: snapshot.mode };
      operation = change.changeType === 'modified' ? 'replace-baseline' : 'delete-added';
    }

    return {
      change,
      operation,
      absPath: captured.absPath,
      parents: captured.parents,
      target,
      beforeSha256: change.beforeSha256,
      beforeSize: change.beforeSize,
      beforeBlob: change.beforeBlob,
      afterSha256: change.afterSha256,
      afterSize: change.afterSize,
      afterBlob: change.afterBlob,
    };
  } catch (error) {
    if (error instanceof RestoreBlocked) throw error;
    throw new RestoreBlocked('SNAPSHOT_INVALID', 'candidate preflight failed: ' + errorText(error));
  }
}

/**
 * Execution-time revalidation against fresh sealed manifests and live filesystem state.
 * Returns the verified baseline bytes (null for an added file, which has no baseline side).
 */
async function recheckLiveState(ctx: RestoreContext, prepared: PreparedCandidate): Promise<Buffer | null> {
  let fresh: Awaited<ReturnType<CheckpointStore['loadTurn']>>;
  try {
    fresh = await ctx.store.loadTurn(ctx.turnId);
  } catch (error) {
    throw new RestoreBlocked('SNAPSHOT_INVALID', 'checkpoint snapshot became unavailable: ' + errorText(error));
  }
  if (!fresh.reconcile || fresh.baseline.digest !== ctx.baseline.digest || fresh.reconcile.digest !== ctx.reconcile.digest) {
    throw new RestoreBlocked('SNAPSHOT_INVALID', 'checkpoint snapshot changed or disappeared during restore');
  }
  const freshChange = findTurnChange(fresh.reconcile, ctx.turnId, prepared.change.fileId);
  if (!freshChange || freshChange.status !== 'ready' || freshChange.pathKey !== prepared.change.pathKey
    || freshChange.changeType !== prepared.change.changeType || freshChange.beforeSha256 !== prepared.beforeSha256
    || freshChange.afterSha256 !== prepared.afterSha256) {
    throw new RestoreBlocked('SNAPSHOT_INVALID', 'review item changed during restore');
  }

  if (await readReviewState(ctx.store, fresh.baseline) === 'accepted') {
    throw new RestoreBlocked('REVIEW_ACCEPTED', 'turn review was accepted during restore');
  }
  await checkHostState(ctx.hostState, ctx.turnId);
  const rootReal = await verifyRoot(fresh.baseline);
  if (!isSamePath(rootReal, ctx.rootReal)) {
    throw new RestoreBlocked('ROOT_MISMATCH', 'workspace root changed during restore');
  }
  await checkDirtyDocuments(ctx.dirtyDocumentAdapter);
  await verifyParents(prepared, rootReal);

  let beforeBytes: Buffer | null = null;
  if (prepared.beforeBlob !== null && prepared.beforeSize !== null) {
    beforeBytes = await readBlobExact(ctx.store, prepared.beforeBlob, prepared.beforeSize);
  }
  if (prepared.afterBlob !== null && prepared.afterSize !== null) {
    await readBlobExact(ctx.store, prepared.afterBlob, prepared.afterSize);
  }

  if (prepared.operation === 'recreate-deleted') {
    let existing: BigIntStats | null;
    try {
      existing = await lstatOrNull(prepared.absPath);
    } catch (error) {
      throw new RestoreBlocked('TARGET_CHANGED', 'cannot inspect deleted target: ' + errorText(error));
    }
    if (existing !== null) {
      throw new RestoreBlocked('TARGET_RECREATED', 'a same-name entry appeared before restore commit');
    }
  } else {
    const current = await readStableFile(prepared.absPath, rootReal, ctx.reconcile.scopePolicy.maxFileBytes);
    if (current.sha256 !== prepared.afterSha256 || current.size !== prepared.afterSize) {
      throw new RestoreBlocked('TARGET_CHANGED', 'current file bytes changed since the reviewed turn-end snapshot');
    }
    if (!prepared.target || current.dev !== prepared.target.dev || current.ino !== prepared.target.ino) {
      throw new RestoreBlocked('TARGET_RECREATED', 'current file identity changed since preflight (same-name rebuild)');
    }
  }
  return beforeBytes;
}

/**
 * Delete a file only if it is still our own temp/created file and its bytes are a prefix
 * (or the complete expected bytes) of what this operation wrote. Anything externally
 * rewritten/replaced is left in place and reported as CLEANUP_INCOMPLETE.
 */
async function cleanupOwnedPrefixFile(
  rootReal: string,
  absPath: string,
  identity: FileIdentity,
  expectedBytes: Buffer,
): Promise<boolean> {
  try {
    const st = await fs.lstat(absPath, { bigint: true });
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.dev !== identity.dev || st.ino !== identity.ino) return false;
    if (st.size > BigInt(expectedBytes.length)) return false;
    const snapshot = await readStableFile(absPath, rootReal, expectedBytes.length);
    if (snapshot.dev !== identity.dev || snapshot.ino !== identity.ino) return false;
    if (!snapshot.bytes.equals(expectedBytes.subarray(0, snapshot.bytes.length))) return false;
    const again = await fs.lstat(absPath, { bigint: true });
    if (!again.isFile() || again.isSymbolicLink() || again.nlink !== 1n || again.dev !== identity.dev || again.ino !== identity.ino) return false;
    await fs.unlink(absPath);
    return true;
  } catch {
    return false;
  }
}

function noteCleanupIncomplete(ctx: RestoreContext, prepared: PreparedCandidate, name: string): void {
  ctx.cleanupIssues.push({
    code: 'CLEANUP_INCOMPLETE',
    message: 'own temporary/partial file could not be safely removed and was retained: ' + name,
    fileId: prepared.change.fileId,
    pathKey: prepared.change.pathKey,
  });
}

async function prepareReplacementTemp(ctx: RestoreContext, prepared: PreparedCandidate, before: Buffer): Promise<TempFile> {
  const parentDir = path.dirname(prepared.absPath);
  const tempPath = path.join(parentDir, '.dsh-restore-' + String(process.pid) + '-' + randomBytes(8).toString('hex') + '.tmp');
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let identity: FileIdentity | null = null;
  try {
    handle = await fs.open(tempPath, 'wx', 0o600);
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.nlink !== 1n) throw new RestoreBlocked('TEMP_UNSAFE', 'replacement temp is not a private regular file');
    identity = { dev: st.dev, ino: st.ino };
    await handle.writeFile(before);
    await handle.sync();
    await handle.close();
    handle = null;
    const mode = prepared.target ? (prepared.target.mode & 0o7777) : 0o600;
    await fs.chmod(tempPath, mode);
    return { tempPath, identity, committed: false };
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    if (identity) {
      const cleaned = await cleanupOwnedPrefixFile(ctx.rootReal, tempPath, identity, before);
      if (!cleaned) noteCleanupIncomplete(ctx, prepared, path.basename(tempPath));
    }
    if (error instanceof RestoreBlocked) throw error;
    throw new RestoreBlocked('EXECUTION_FAILED', 'could not prepare replacement temp file: ' + errorText(error));
  }
}

async function verifyPreparedTemp(
  ctx: RestoreContext,
  prepared: PreparedCandidate,
  temp: TempFile,
  before: Buffer,
): Promise<void> {
  let snapshot: StableFileSnapshot;
  try {
    snapshot = await readStableFile(temp.tempPath, ctx.rootReal, before.length);
  } catch (error) {
    throw new RestoreBlocked('TEMP_UNSAFE', 'temporary file changed before commit: ' + errorText(error));
  }
  if (snapshot.dev !== temp.identity.dev || snapshot.ino !== temp.identity.ino
    || snapshot.sha256 !== prepared.beforeSha256 || snapshot.size !== before.length || !snapshot.bytes.equals(before)) {
    throw new RestoreBlocked('TEMP_UNSAFE', 'temporary file was modified or replaced before commit');
  }
}

async function postcheckReplacement(ctx: RestoreContext, prepared: PreparedCandidate, identity: FileIdentity): Promise<void> {
  await verifyParents(prepared, ctx.rootReal);
  const snapshot = await readStableFile(prepared.absPath, ctx.rootReal, ctx.reconcile.scopePolicy.maxFileBytes);
  if (snapshot.sha256 !== prepared.beforeSha256 || snapshot.size !== prepared.beforeSize
    || snapshot.dev !== identity.dev || snapshot.ino !== identity.ino) {
    throw new RestoreBlocked('POSTCHECK_FAILED', 'replaced file does not match baseline bytes/identity');
  }
}

async function postcheckDeleted(ctx: RestoreContext, prepared: PreparedCandidate): Promise<void> {
  await verifyParents(prepared, ctx.rootReal);
  let existing: BigIntStats | null;
  try {
    existing = await lstatOrNull(prepared.absPath);
  } catch (error) {
    throw new RestoreBlocked('POSTCHECK_FAILED', 'cannot verify deleted target: ' + errorText(error));
  }
  if (existing !== null) throw new RestoreBlocked('POSTCHECK_FAILED', 'deleted file still exists after unlink');
}

async function postcheckCreated(ctx: RestoreContext, prepared: PreparedCandidate, identity: FileIdentity): Promise<void> {
  await verifyParents(prepared, ctx.rootReal);
  const snapshot = await readStableFile(prepared.absPath, ctx.rootReal, ctx.reconcile.scopePolicy.maxFileBytes);
  if (snapshot.sha256 !== prepared.beforeSha256 || snapshot.size !== prepared.beforeSize
    || snapshot.dev !== identity.dev || snapshot.ino !== identity.ino) {
    throw new RestoreBlocked('POSTCHECK_FAILED', 'recreated file does not match baseline bytes/identity');
  }
}

async function createExclusiveFile(ctx: RestoreContext, prepared: PreparedCandidate, before: Buffer): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let created: FileIdentity | null = null;
  let completed = false;
  try {
    try {
      handle = await fs.open(prepared.absPath, 'wx');
    } catch (error) {
      if (errnoOf(error) === 'EEXIST') {
        throw new RestoreBlocked('TARGET_RECREATED', 'a same-name entry appeared before exclusive create');
      }
      throw error;
    }
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.nlink !== 1n) throw new RestoreBlocked('TEMP_UNSAFE', 'exclusive-created file is not a private regular file');
    created = { dev: st.dev, ino: st.ino };
    await handle.writeFile(before);
    await handle.sync();
    await handle.close();
    handle = null;
    completed = true;
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    if (created && !completed) {
      const cleaned = await cleanupOwnedPrefixFile(ctx.rootReal, prepared.absPath, created, before);
      if (!cleaned) noteCleanupIncomplete(ctx, prepared, path.basename(prepared.absPath));
    }
    if (error instanceof RestoreBlocked) throw error;
    throw new RestoreBlocked('EXECUTION_FAILED', 'could not exclusively create deleted file: ' + errorText(error));
  }
  if (!created) throw new RestoreBlocked('EXECUTION_FAILED', 'exclusive-create file identity is unavailable');
  try {
    await postcheckCreated(ctx, prepared, created);
  } catch (error) {
    throw new RestoreBlocked('POSTCHECK_FAILED', 'recreate postcheck failed: ' + errorText(error));
  }
}

async function executePrepared(ctx: RestoreContext, prepared: PreparedCandidate): Promise<void> {
  const item = hookItemFor(prepared);
  if (ctx.hooks.beforeItem) await ctx.hooks.beforeItem(item);

  if (prepared.operation === 'replace-baseline') {
    const before = await recheckLiveState(ctx, prepared);
    if (!before || before.length !== prepared.beforeSize) {
      throw new RestoreBlocked('SNAPSHOT_INVALID', 'verified baseline bytes are unavailable');
    }
    let temp: TempFile | null = null;
    try {
      temp = await prepareReplacementTemp(ctx, prepared, before);
      if (ctx.hooks.beforeCommit) await ctx.hooks.beforeCommit(item, temp.tempPath);
      await recheckLiveState(ctx, prepared);
      await verifyPreparedTemp(ctx, prepared, temp, before);
      await fs.rename(temp.tempPath, prepared.absPath);
      temp.committed = true;
      try {
        await postcheckReplacement(ctx, prepared, temp.identity);
      } catch (error) {
        throw new RestoreBlocked('POSTCHECK_FAILED', 'replacement postcheck failed: ' + errorText(error));
      }
    } catch (error) {
      if (temp && !temp.committed) {
        const cleaned = await cleanupOwnedPrefixFile(ctx.rootReal, temp.tempPath, temp.identity, before);
        if (!cleaned) noteCleanupIncomplete(ctx, prepared, path.basename(temp.tempPath));
      }
      throw error;
    }
    return;
  }

  if (prepared.operation === 'delete-added') {
    await recheckLiveState(ctx, prepared);
    if (ctx.hooks.beforeCommit) await ctx.hooks.beforeCommit(item, null);
    await recheckLiveState(ctx, prepared);
    try {
      await fs.unlink(prepared.absPath);
    } catch (error) {
      throw new RestoreBlocked('EXECUTION_FAILED', 'could not delete added file: ' + errorText(error));
    }
    try {
      await postcheckDeleted(ctx, prepared);
    } catch (error) {
      throw new RestoreBlocked('POSTCHECK_FAILED', 'delete postcheck failed: ' + errorText(error));
    }
    return;
  }

  await recheckLiveState(ctx, prepared);
  if (ctx.hooks.beforeCommit) await ctx.hooks.beforeCommit(item, null);
  const before = await recheckLiveState(ctx, prepared);
  if (!before || before.length !== prepared.beforeSize) {
    throw new RestoreBlocked('SNAPSHOT_INVALID', 'verified baseline bytes are unavailable');
  }
  await createExclusiveFile(ctx, prepared, before);
}

async function restoreInternal(
  store: CheckpointStore,
  input: RestoreFileRequest | RestoreTurnRequest,
  mode: RestoreMode,
  fileId: string | null,
): Promise<RestoreResult> {
  const turnId = assertValidTurnId(input.turnId);
  const issues: RestoreIssue[] = [];
  const kept: RestoreItemResult[] = [];
  const selected: TurnChange[] = [];
  const selectedIds = new Set<string>();
  const candidateIssues = new Map<string, RestoreIssue>();
  let fallbackCode: RestoreIssueCode = 'PREFLIGHT_BLOCKED';
  let fallbackMessage = 'preflight blocked; no workspace writes were made';
  const setFallback = (code: RestoreIssueCode, message: string): void => {
    if (fallbackCode === 'PREFLIGHT_BLOCKED') {
      fallbackCode = code;
      fallbackMessage = message;
    }
  };
  const snapshotBase = { mode, turnId, snapshotRetained: true as const };

  let baseline: BaselineManifest;
  let reconcile: ReconciledManifest | null;
  try {
    const turn = await store.loadTurn(turnId);
    baseline = turn.baseline;
    reconcile = turn.reconcile;
  } catch (error) {
    const code: RestoreIssueCode = error instanceof CheckpointError && error.code === 'BASELINE_NOT_FOUND'
      ? 'SNAPSHOT_MISSING' : 'SNAPSHOT_INVALID';
    issues.push({ code, message: 'checkpoint snapshot cannot be loaded: ' + errorText(error) });
    return {
      ...snapshotBase,
      ok: false,
      status: 'blocked',
      baselineDigest: null,
      reconcileDigest: null,
      buckets: { restored: [], failed: [], skipped: [], kept },
      issues,
    };
  }
  if (!reconcile) {
    issues.push({ code: 'TURN_NOT_SETTLED', message: 'turn has a baseline but no sealed end-of-turn reconcile manifest' });
    return {
      ...snapshotBase,
      ok: false,
      status: 'blocked',
      baselineDigest: baseline.digest,
      reconcileDigest: null,
      buckets: { restored: [], failed: [], skipped: [], kept },
      issues,
    };
  }

  const blocked = (): RestoreResult => {
    const skipped = selected.map(change => {
      const specific = candidateIssues.get(change.fileId);
      const code = specific ? specific.code : fallbackCode;
      const message = specific ? specific.message : fallbackMessage;
      return entryFor(change, 'skipped', code, message);
    });
    return {
      ...snapshotBase,
      ok: false,
      status: 'blocked',
      baselineDigest: baseline.digest,
      reconcileDigest: reconcile!.digest,
      buckets: { restored: [], failed: [], skipped, kept },
      issues,
    };
  };

  if (mode === 'file') {
    const target = findTurnChange(reconcile, turnId, fileId ?? '');
    if (!target) {
      issues.push({ code: 'FILE_ID_UNKNOWN', message: 'fileId was not issued for this turn snapshot' });
      for (const change of reconcile.changes) kept.push(keptEntryFor(change));
      return {
        ...snapshotBase,
        ok: false,
        status: 'blocked',
        baselineDigest: baseline.digest,
        reconcileDigest: reconcile.digest,
        buckets: { restored: [], failed: [], skipped: [], kept },
        issues,
      };
    }
    selectedIds.add(target.fileId);
    if (target.status !== 'ready' || !target.recoverable) {
      const code: RestoreIssueCode = target.status === 'unrecoverable' ? 'UNRECOVERABLE_CHANGE' : 'CHANGE_NOT_RESTORABLE';
      const message = 'change is ' + target.status + ' and cannot be restored' + (target.reason ? ' (' + target.reason + ')' : '');
      issues.push({ code, message, fileId: target.fileId, pathKey: target.pathKey });
      for (const change of reconcile.changes) {
        if (change.fileId !== target.fileId) kept.push(keptEntryFor(change));
      }
      return {
        ...snapshotBase,
        ok: false,
        status: 'blocked',
        baselineDigest: baseline.digest,
        reconcileDigest: reconcile.digest,
        buckets: {
          restored: [],
          failed: [],
          skipped: [entryFor(target, 'skipped', code, message)],
          kept,
        },
        issues,
      };
    }
    selected.push(target);
    for (const change of reconcile.changes) {
      if (change.fileId !== target.fileId) kept.push(keptEntryFor(change));
    }
  } else {
    for (const change of reconcile.changes) {
      if (change.status === 'ready') {
        selected.push(change);
        selectedIds.add(change.fileId);
      } else if (change.status === 'unrecoverable') {
        const message = 'unrecoverable change exists; the whole turn cannot be restored' + (change.reason ? ' (' + change.reason + ')' : '');
        issues.push({ code: 'UNRECOVERABLE_CHANGE', message, fileId: change.fileId, pathKey: change.pathKey });
        kept.push(entryFor(change, 'kept', 'UNRECOVERABLE_CHANGE', message));
      } else {
        kept.push(keptEntryFor(change));
      }
    }
    if (selected.length === 0) {
      return {
        ...snapshotBase,
        ok: issues.length === 0,
        status: issues.length === 0 ? 'nothing_to_restore' : 'blocked',
        baselineDigest: baseline.digest,
        reconcileDigest: reconcile.digest,
        buckets: { restored: [], failed: [], skipped: [], kept },
        issues,
      };
    }
  }

  // Gate 1: review marker written by markAccepted must be absent (review still pending).
  try {
    if (await readReviewState(store, baseline) === 'accepted') {
      throw new RestoreBlocked('REVIEW_ACCEPTED', 'turn review was already accepted; restore is refused');
    }
  } catch (error) {
    issues.push(issueFromError(error, 'REVIEW_STATE_INVALID', 'cannot verify review state'));
    return blocked();
  }

  // Gate 2: canonical root path + bigint identity must still match the baseline.
  let rootReal: string;
  try {
    rootReal = await verifyRoot(baseline);
  } catch (error) {
    issues.push(issueFromError(error, 'ROOT_MISMATCH', 'workspace root verification failed'));
    return blocked();
  }

  // Gate 3: host-authoritative "no active task / this is the current pending-review turn".
  try {
    await checkHostState(input.hostState, turnId);
  } catch (error) {
    const issue = issueFromError(error, 'HOST_STATE_UNAVAILABLE', 'host state check failed');
    issues.push(issue);
    setFallback(issue.code, issue.message);
  }

  // Gate 4: no dirty documents (any reported dirty document blocks).
  try {
    await checkDirtyDocuments(input.dirtyDocumentAdapter);
  } catch (error) {
    const issue = issueFromError(error, 'DIRTY_STATE_UNAVAILABLE', 'dirty document check failed');
    issues.push(issue);
    setFallback(issue.code, issue.message);
  }

  // Gate 5: explicit source/provenance acknowledgement bound to this reconcile digest.
  const ack = parseSourceAck(input.sourceAck);
  if (!ack) {
    const message = 'source acknowledgement is missing or malformed';
    issues.push({ code: 'SOURCE_NOT_CONFIRMED', message });
    setFallback('SOURCE_NOT_CONFIRMED', message);
  } else if (ack.reconcileDigest !== reconcile.digest) {
    const message = 'source acknowledgement is for a different reconcile snapshot';
    issues.push({ code: 'SOURCE_NOT_CONFIRMED', message });
    setFallback('SOURCE_NOT_CONFIRMED', message);
  } else {
    for (const change of selected) {
      if (!ack.fileIds.has(change.fileId)) {
        const issue: RestoreIssue = {
          code: 'SOURCE_NOT_CONFIRMED',
          message: 'source/provenance was not acknowledged for this item',
          fileId: change.fileId,
          pathKey: change.pathKey,
        };
        issues.push(issue);
        candidateIssues.set(change.fileId, issue);
      }
    }
  }

  // Gate 6: full candidate preflight (read-only). Every selected item is checked.
  const preparedList: PreparedCandidate[] = [];
  const baselineByPath = new Map(baseline.files.map(file => [file.pathKey, file]));
  const endByPath = new Map(reconcile.files.map(file => [file.pathKey, file]));
  for (const change of selected) {
    try {
      const prepared = await preflightCandidate(store, baseline, reconcile, change, rootReal, baselineByPath, endByPath);
      preparedList.push(prepared);
    } catch (error) {
      const issue = issueFromError(error, 'MANIFEST_INCOHERENT', 'candidate preflight failed', change);
      issues.push(issue);
      if (!candidateIssues.has(change.fileId)) candidateIssues.set(change.fileId, issue);
    }
  }

  if (issues.length > 0) return blocked();

  const ctx: RestoreContext = {
    store,
    turnId,
    baseline,
    reconcile,
    rootReal,
    dirtyDocumentAdapter: input.dirtyDocumentAdapter,
    hostState: input.hostState,
    hooks: input.hooks ?? {},
    cleanupIssues: [],
  };
  const buckets: RestoreBuckets = { restored: [], failed: [], skipped: [], kept };
  for (let index = 0; index < preparedList.length; index++) {
    const prepared = preparedList[index];
    if (!prepared) continue;
    try {
      await executePrepared(ctx, prepared);
      buckets.restored.push(entryFor(prepared.change, 'restored', null, successMessage(prepared.operation)));
    } catch (error) {
      const issue = issueFromError(error, 'EXECUTION_FAILED', 'restore execution failed', prepared.change);
      issues.push(issue);
      buckets.failed.push(entryFor(prepared.change, 'failed', issue.code, issue.message));
      for (let rest = index + 1; rest < preparedList.length; rest++) {
        const pending = preparedList[rest];
        if (!pending) continue;
        buckets.skipped.push(entryFor(
          pending.change,
          'skipped',
          'STOPPED_AFTER_FAILURE',
          'not attempted after an earlier failure; completed items were not rolled back',
        ));
      }
      break;
    }
  }
  for (const cleanupIssue of ctx.cleanupIssues) issues.push(cleanupIssue);

  const failed = buckets.failed.length > 0;
  return {
    ...snapshotBase,
    ok: !failed,
    status: !failed ? 'restored' : (buckets.restored.length > 0 ? 'partially_restored' : 'failed'),
    baselineDigest: baseline.digest,
    reconcileDigest: reconcile.digest,
    buckets,
    issues,
  };
}
