/**
 * Synchronous Prompt dispatch marker storage behind the CheckpointStore facade.
 *
 * Owns the strict prompt-state.json read and the exclusive-create/validated-replace publication
 * rules. The root path and StoreHooks are explicit instance dependencies; this module holds no
 * module-level mutable state and preserves the pre-extraction write order, hard-link semantics,
 * convergence bounds, error codes/messages and on-disk JSON layout exactly.
 *
 * Manifest validation remains in manifestCodec.ts; baseline existence and directory checks are
 * repeated here synchronously so markPromptSent stays in the same JS turn as Prompt dispatch.
 */
import fsSync from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  CheckpointError,
  type BaselineManifest,
  type PromptState,
  type StoreHooks,
} from '../types.js';
import {
  assertValidTurnId,
  isContainedPath,
  isPlainObject,
  isSamePath,
} from '../scope.js';
import { isHex64, validateBaselineManifest } from './manifestCodec.js';

/** Strict per-turn Prompt dispatch marker file; it is separate from the signed manifests. */
export const PROMPT_STATE_FILE = 'prompt-state.json';
/** Oversized markers fail closed instead of being parsed. */
export const PROMPT_STATE_MAX_BYTES = 64 * 1024;
type PersistedPromptState = Exclude<PromptState, 'LEGACY_UNKNOWN'>;
/** Finite convergence bound for racing create-if-absent marker publishers. */
const PROMPT_MARKER_CONVERGE_ATTEMPTS = 32;
/** Windows can transiently lock a marker while another window/AV inspects it (bounded ~2s). */
const PROMPT_MARKER_RETRY_ATTEMPTS = 200;
const PROMPT_MARKER_RETRY_DELAY_MS = 10;

export interface PromptMarkerStoreOptions {
  /** Extension-private root directory for this store (already resolved by the facade). */
  readonly rootDir: string;
  /** Storage hooks; only beforePromptMarkerPublish is consumed here. */
  readonly storeHooks: StoreHooks;
}

function errnoOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function wrapStorageError(
  error: unknown,
  fallbackCode: 'STORAGE_WRITE_FAILED' | 'STORAGE_READ_FAILED' | 'MANIFEST_INVALID',
  message: string,
): CheckpointError {
  if (error instanceof CheckpointError) return error;
  const detailCode = errnoOf(error);
  if (detailCode === 'ENOSPC') {
    return new CheckpointError('INSUFFICIENT_SPACE', message, { cause: error, detailCode });
  }
  return new CheckpointError(fallbackCode, message, { cause: error, ...(detailCode ? { detailCode } : {}) });
}

function invalidManifest(message: string): never {
  throw new CheckpointError('MANIFEST_INVALID', message);
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const expected = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) invalidManifest(`${label} has unexpected key ${key}`);
  }
  for (const key of keys) {
    if (!(key in value) || value[key] === undefined) invalidManifest(`${label} missing key ${key}`);
  }
}

export class PromptMarkerStore {
  private readonly rootDir: string;
  private readonly storeHooks: StoreHooks;

  constructor(options: PromptMarkerStoreOptions) {
    this.rootDir = options.rootDir;
    this.storeHooks = options.storeHooks;
  }

  /**
   * Synchronous canonical turn directory validation for Prompt markers.
   * The controller calls markPromptSent in the same JS turn as the RPC, so this path cannot await.
   * Never follows links, never creates the store, and never mutates the workspace.
   */
  private promptTurnDirSync(turnId: string): string {
    const validTurnId = assertValidTurnId(turnId);
    let root: string;
    try {
      const rootStat = fsSync.lstatSync(this.rootDir);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new CheckpointError('MANIFEST_INVALID', 'checkpoint storage root is not a real directory');
      }
      root = fsSync.realpathSync(this.rootDir);
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
      if (errnoOf(error) === 'ENOENT') {
        throw new CheckpointError('BASELINE_NOT_FOUND', `baseline not found for turn ${validTurnId}`, { cause: error });
      }
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'cannot canonicalize checkpoint storage root for prompt state');
    }
    const turnsRoot = path.resolve(root, 'turns');
    const dir = path.resolve(turnsRoot, validTurnId);
    if (!isContainedPath(root, turnsRoot) || !isContainedPath(turnsRoot, dir) ||
        !isSamePath(path.dirname(dir), turnsRoot)) {
      throw new CheckpointError('MANIFEST_INVALID', 'checkpoint turn directory is unsafe for prompt state');
    }
    let turnStat;
    try {
      turnStat = fsSync.lstatSync(dir);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') {
        throw new CheckpointError('BASELINE_NOT_FOUND', `baseline not found for turn ${validTurnId}`, { cause: error });
      }
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'prompt state turn directory lstat failed');
    }
    if (!turnStat.isDirectory() || turnStat.isSymbolicLink()) {
      throw new CheckpointError('MANIFEST_INVALID', 'checkpoint turn directory is not a real directory');
    }
    let realDir: string;
    try {
      realDir = fsSync.realpathSync(dir);
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'prompt state turn directory canonicalization failed');
    }
    if (!isSamePath(realDir, dir) || !isContainedPath(root, realDir) || isSamePath(root, realDir)) {
      throw new CheckpointError('MANIFEST_INVALID', 'checkpoint turn directory escaped the store');
    }
    return dir;
  }

  /** Re-reads and verifies the sealed baseline synchronously before touching its Prompt marker. */
  private loadBaselineForPromptSync(turnId: string, dir: string): BaselineManifest {
    const baselinePath = path.join(dir, 'baseline.json');
    let stat;
    try {
      stat = fsSync.lstatSync(baselinePath);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') {
        throw new CheckpointError('BASELINE_NOT_FOUND', `baseline not found for turn ${turnId}`, { cause: error });
      }
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'baseline lstat failed for prompt state');
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new CheckpointError('MANIFEST_INVALID', 'baseline manifest is not a safe regular file');
    }
    let data: Buffer;
    try {
      data = fsSync.readFileSync(baselinePath);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') {
        throw new CheckpointError('BASELINE_NOT_FOUND', `baseline not found for turn ${turnId}`, { cause: error });
      }
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'baseline read failed for prompt state');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data.toString('utf8')) as unknown;
    } catch (error) {
      throw new CheckpointError('MANIFEST_INVALID', 'baseline manifest is not valid JSON', { cause: error });
    }
    return validateBaselineManifest(raw, turnId);
  }

  /**
   * Strict marker read. Missing marker on a sealed baseline is LEGACY_UNKNOWN, never UNSENT/SENT.
   * Invalid JSON/schema/binding, symlinks, non-regular files and oversize files fail closed.
   */
  private readPromptStateFromDiskSync(turnId: string, dir: string, baselineDigest: string): PromptState {
    const markerPath = path.join(dir, PROMPT_STATE_FILE);
    let stat;
    try {
      stat = fsSync.lstatSync(markerPath);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return 'LEGACY_UNKNOWN';
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', `prompt state marker lstat failed for turn ${turnId}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CheckpointError('MANIFEST_INVALID', `prompt state marker for turn ${turnId} is not a safe regular file`);
    }
    if (stat.size > PROMPT_STATE_MAX_BYTES) {
      throw new CheckpointError('MANIFEST_INVALID', `prompt state marker for turn ${turnId} exceeds ${PROMPT_STATE_MAX_BYTES} bytes`);
    }
    let data: Buffer;
    try {
      data = fsSync.readFileSync(markerPath);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return 'LEGACY_UNKNOWN';
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', `prompt state marker read failed for turn ${turnId}`);
    }
    if (data.length > PROMPT_STATE_MAX_BYTES) {
      throw new CheckpointError('MANIFEST_INVALID', `prompt state marker for turn ${turnId} exceeds ${PROMPT_STATE_MAX_BYTES} bytes`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString('utf8')) as unknown;
    } catch (error) {
      throw new CheckpointError('MANIFEST_INVALID', `prompt state marker for turn ${turnId} is not valid JSON`, { cause: error });
    }
    if (!isPlainObject(parsed)) {
      throw new CheckpointError('MANIFEST_INVALID', `prompt state marker for turn ${turnId} must be an object`);
    }
    assertExactKeys(parsed, ['schemaVersion', 'turnId', 'baselineDigest', 'state'], 'prompt state marker');
    if (parsed.schemaVersion !== 1) invalidManifest('prompt state marker schemaVersion must be 1');
    if (parsed.turnId !== turnId) invalidManifest('prompt state marker turnId does not match its storage slot');
    if (!isHex64(parsed.baselineDigest) || parsed.baselineDigest !== baselineDigest) {
      invalidManifest('prompt state marker baselineDigest does not match the sealed baseline');
    }
    if (parsed.state !== 'UNSENT' && parsed.state !== 'SENT') {
      invalidManifest('prompt state marker state must be UNSENT or SENT');
    }
    return parsed.state;
  }

  /**
   * Read-only strict Prompt dispatch state for a turn with a sealed, valid baseline.
   * Missing baseline -> BASELINE_NOT_FOUND; missing marker -> LEGACY_UNKNOWN.
   */
  readPromptState(turnId: string): PromptState {
    const dir = this.promptTurnDirSync(turnId);
    const baseline = this.loadBaselineForPromptSync(turnId, dir);
    return this.readPromptStateFromDiskSync(turnId, dir, baseline.digest);
  }

  /**
   * Writes and fsyncs a complete private temp marker. The caller must atomically publish it and
   * remove the temp. A failure here never touches an existing target marker.
   */
  private preparePromptMarkerTempSync(
    turnId: string,
    dir: string,
    baselineDigest: string,
    state: PersistedPromptState,
  ): string {
    const payload = JSON.stringify({ schemaVersion: 1, turnId, baselineDigest, state }, null, 2) + '\n';
    const tmp = path.join(dir, `.${PROMPT_STATE_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
    let fd: number | undefined;
    let tempExists = false;
    try {
      fd = fsSync.openSync(tmp, 'wx', 0o600);
      tempExists = true;
      fsSync.writeFileSync(fd, payload, 'utf8');
      fsSync.fsyncSync(fd);
      fsSync.closeSync(fd);
      fd = undefined;
      return tmp;
    } catch (error) {
      if (fd !== undefined) {
        try { fsSync.closeSync(fd); } catch { /* best effort */ }
      }
      if (tempExists) {
        try { fsSync.unlinkSync(tmp); } catch { /* best effort; no marker was published */ }
      }
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `prompt state marker write failed for turn ${turnId}`);
    }
  }

  /** Temp cleanup is best effort: after an atomic publish the target is already authoritative. */
  private removePromptMarkerTempSync(tmp: string): void {
    try { fsSync.unlinkSync(tmp); } catch { /* already renamed/linked, or prunable leftover */ }
  }

  /**
   * Atomically creates a marker only when absent using a hard link from a fully fsynced temp.
   * Returns false on EEXIST; callers must strictly re-read and preserve SENT/UNSENT or fail closed.
   * This path never renames over an existing marker.
   */
  private createPromptMarkerExclusiveSync(
    turnId: string,
    dir: string,
    baselineDigest: string,
    state: PersistedPromptState,
  ): boolean {
    const target = path.join(dir, PROMPT_STATE_FILE);
    const tmp = this.preparePromptMarkerTempSync(turnId, dir, baselineDigest, state);
    try {
      // Deterministic seam: tests can interleave another writer after the strict read and temp
      // write, immediately before the exclusive link decides whether this writer won.
      this.storeHooks.beforePromptMarkerPublish?.(turnId, state);
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < PROMPT_MARKER_RETRY_ATTEMPTS; attempt++) {
        try {
          fsSync.linkSync(tmp, target);
          return true;
        } catch (error) {
          const code = errnoOf(error);
          if (code === 'EEXIST') return false;
          // Windows can return a transient EPERM/EBUSY while another window is using the marker.
          if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < PROMPT_MARKER_RETRY_ATTEMPTS - 1) {
            Atomics.wait(wait, 0, 0, PROMPT_MARKER_RETRY_DELAY_MS);
            continue;
          }
          throw error;
        }
      }
      throw new Error('prompt state marker link retries exhausted');
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `prompt state marker create failed for turn ${turnId}`);
    } finally {
      this.removePromptMarkerTempSync(tmp);
    }
  }

  /**
   * Replaces a strictly validated UNSENT marker with SENT using a durable temp and rename.
   * Initialization never uses this path. A final strict re-read immediately before replacement
   * rejects malformed markers and skips the write if another writer already published SENT.
   * Returns false only when the marker vanished and must be retried as an exclusive create.
   */
  private replacePromptMarkerSync(turnId: string, dir: string, baselineDigest: string): boolean {
    const target = path.join(dir, PROMPT_STATE_FILE);
    const tmp = this.preparePromptMarkerTempSync(turnId, dir, baselineDigest, 'SENT');
    let tempConsumed = false;
    try {
      this.storeHooks.beforePromptMarkerPublish?.(turnId, 'SENT');
      const current = this.readPromptStateFromDiskSync(turnId, dir, baselineDigest);
      if (current === 'SENT') return true;
      if (current === 'LEGACY_UNKNOWN') return false;
      // current === 'UNSENT'; malformed markers already threw MANIFEST_INVALID above.
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < PROMPT_MARKER_RETRY_ATTEMPTS; attempt++) {
        try {
          fsSync.renameSync(tmp, target);
          tempConsumed = true;
          return true;
        } catch (error) {
          const code = errnoOf(error);
          if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < PROMPT_MARKER_RETRY_ATTEMPTS - 1) {
            Atomics.wait(wait, 0, 0, PROMPT_MARKER_RETRY_DELAY_MS);
            continue;
          }
          throw error;
        }
      }
      throw new Error('prompt state marker rename retries exhausted');
    } catch (error) {
      // A concurrent writer may already have reached SENT; converge rather than false-fail.
      try {
        if (this.readPromptStateFromDiskSync(turnId, dir, baselineDigest) === 'SENT') return true;
      } catch { /* preserve the original write/validation failure */ }
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `prompt state marker write failed for turn ${turnId}`);
    } finally {
      if (!tempConsumed) this.removePromptMarkerTempSync(tmp);
    }
  }

  /**
   * Creates the initial UNSENT marker with create-if-absent. A pre-existing SENT or UNSENT marker
   * is retained; malformed markers fail closed. A concurrent SENT can therefore never be downgraded.
   */
  initializePromptMarkerSync(turnId: string, dir: string, baselineDigest: string): void {
    for (let attempt = 0; attempt < PROMPT_MARKER_CONVERGE_ATTEMPTS; attempt++) {
      const current = this.readPromptStateFromDiskSync(turnId, dir, baselineDigest);
      if (current !== 'LEGACY_UNKNOWN') return;
      if (this.createPromptMarkerExclusiveSync(turnId, dir, baselineDigest, 'UNSENT')) return;
      // EEXIST: another writer created the marker; the strict re-read above decides how to converge.
    }
    throw new CheckpointError('STORAGE_WRITE_FAILED', `prompt state marker initialization did not converge for turn ${turnId}`);
  }

  /**
   * Synchronous Prompt send-state transition. Validates the canonical turn directory and sealed
   * baseline first, then publishes SENT. SENT is idempotent. A missing legacy marker is created
   * exclusively (EEXIST loops into a strict re-read); UNSENT is only ever replaced with SENT after
   * initialization stopped overwriting markers. A malformed marker fails closed. On write failure
   * this throws and leaves the previous valid UNSENT/legacy marker (and never a partial SENT).
   */
  markPromptSent(turnId: string): void {
    const dir = this.promptTurnDirSync(turnId);
    const baseline = this.loadBaselineForPromptSync(turnId, dir);
    for (let attempt = 0; attempt < PROMPT_MARKER_CONVERGE_ATTEMPTS; attempt++) {
      const current = this.readPromptStateFromDiskSync(turnId, dir, baseline.digest);
      if (current === 'SENT') return;
      if (current === 'UNSENT') {
        if (this.replacePromptMarkerSync(turnId, dir, baseline.digest)) return;
        continue; // marker vanished before replacement; retry as an exclusive create
      }
      // LEGACY_UNKNOWN: atomically create SENT without overwriting an existing marker.
      if (this.createPromptMarkerExclusiveSync(turnId, dir, baseline.digest, 'SENT')) return;
      // EEXIST: the next iteration strictly re-reads and converges or fails closed.
    }
    throw new CheckpointError('STORAGE_WRITE_FAILED', `prompt state marker did not converge for turn ${turnId}`);
  }
}
