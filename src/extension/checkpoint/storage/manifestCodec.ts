/**
 * Pure checkpoint manifest codec (P3.5.2).
 *
 * Deterministic decode/validation/sealing rules for the sealed baseline.json and reconcile.json
 * manifests. File-system access, regular-file/link checks, read-error wrapping, manifest reads and
 * CAS blob verification stay in the storage layer; this module consumes only explicit text/bytes
 * and values. It has no module-level mutable state and imports no fs, vscode or SessionController.
 *
 * Characterized against CheckpointStore before extraction; validation order, error codes/messages,
 * digest coverage (including the legacy reconcile body without captureSource) and pathKey rules
 * are intentionally identical to the pre-extraction store implementation.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  CheckpointError,
  type BaselineManifest,
  type CaptureSource,
  type ChangeStatus,
  type ChangeSummary,
  type ChangeType,
  type ExcludedEntry,
  type ExcludedKind,
  type ExcludeReason,
  type ManifestFile,
  type ReconciledManifest,
  type ScopePolicy,
  type TurnChange,
  type TurnOutcome,
} from '../types.js';
import {
  assertValidTurnId,
  canonicalJson,
  isPathKeyExcludedByPolicy,
  isPlainObject,
  isSamePath,
  normalizeRelativePath,
  resolveScopePolicy,
} from '../scope.js';

export type ManifestKind = 'baseline' | 'reconcile';

/** Names used by the on-disk storage layout (and by the missing-manifest errors). */
export const BASELINE_MANIFEST_FILE = 'baseline.json';
export const RECONCILE_MANIFEST_FILE = 'reconcile.json';

/**
 * Explicit manifest input. `null`/`undefined` models a missing file (ENOENT); strings and bytes
 * model successfully read content. Decoding bytes mirrors fs.readFile(path, 'utf8') by using
 * Buffer's UTF-8 decoding (a BOM is preserved and therefore rejected by JSON.parse, as before).
 */
export type ManifestSource = string | Uint8Array | null | undefined;

const EXCLUDE_REASONS: ReadonlySet<ExcludeReason> = new Set<ExcludeReason>([
  'vcs', 'dependency', 'artifact', 'excluded_dir', 'sensitive', 'excluded_pattern',
  'extension_storage', 'link', 'too_large', 'binary', 'non_regular',
]);
const EXCLUDED_KINDS: ReadonlySet<ExcludedKind> = new Set<ExcludedKind>(['file', 'directory', 'link', 'other']);
const CHANGE_TYPES: ReadonlySet<ChangeType> = new Set<ChangeType>(['added', 'modified', 'deleted']);
const CHANGE_STATUSES: ReadonlySet<ChangeStatus> = new Set<ChangeStatus>(['ready', 'excluded', 'unrecoverable']);
const TURN_OUTCOMES: ReadonlySet<TurnOutcome> = new Set<TurnOutcome>(['completed', 'cancelled', 'interrupted', 'failed']);
const CAPTURE_SOURCES: ReadonlySet<CaptureSource> = new Set<CaptureSource>(['turn_end', 'restart_recovery']);

export function sha256Hex(data: Buffer | string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function computeFileId(turnId: string, pathKey: string): string {
  assertValidTurnId(turnId);
  const key = normalizeRelativePath(pathKey);
  return sha256Hex('vscode-dsh-checkpoint-file-v1\0' + turnId + '\0' + key);
}

export function hashScopePolicy(policy: ScopePolicy): string {
  return sha256Hex(canonicalJson(policy));
}

function invalidManifest(message: string): never {
  throw new CheckpointError('MANIFEST_INVALID', message);
}

/** Missing-manifest decision of the async store reader, expressible without file-system access. */
export function missingManifestError(kind: ManifestKind): CheckpointError {
  const file = kind === 'baseline' ? BASELINE_MANIFEST_FILE : RECONCILE_MANIFEST_FILE;
  const code: 'BASELINE_NOT_FOUND' | 'RECONCILE_NOT_FOUND' = kind === 'baseline' ? 'BASELINE_NOT_FOUND' : 'RECONCILE_NOT_FOUND';
  return new CheckpointError(code, `manifest not found: ${file}`);
}

/**
 * Decode manifest file content to an unvalidated JSON value.
 * - missing content -> BASELINE_NOT_FOUND / RECONCILE_NOT_FOUND (store readJsonFile mapping)
 * - malformed JSON -> MANIFEST_INVALID with the store's 'manifest is not valid JSON' message
 * No text-size limit is applied: matching readJsonFile, manifests are not subject to the
 * 64 KiB prompt-state / accepted-marker caps. Oversize *file entries* are rejected later by
 * validateManifestFile against policy.maxFileBytes.
 */
export function decodeManifestJson(kind: ManifestKind, source: ManifestSource): unknown {
  if (source === null || source === undefined) throw missingManifestError(kind);
  const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new CheckpointError('MANIFEST_INVALID', 'manifest is not valid JSON', { cause: error });
  }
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

function nonNegativeIntOrNull(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidManifest(`invalid ${label}`);
  return value;
}

function shaOrNull(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (!isHex64(value)) invalidManifest(`invalid ${label}`);
  return value;
}

function withoutDigest<T extends { digest: string }>(manifest: T): Omit<T, 'digest'> {
  const copy: Record<string, unknown> = { ...manifest };
  delete copy.digest;
  return copy as Omit<T, 'digest'>;
}

/**
 * Seal a newly constructed manifest: SHA-256 over canonical JSON of the body without digest.
 * This is the writer-side coverage used by createBaseline/reconcile (captureSource included when
 * present). Legacy reconcile bodies without captureSource are handled only by validation.
 */
export function computeManifestDigest(manifest: BaselineManifest | ReconciledManifest): string {
  return sha256Hex(canonicalJson(withoutDigest(manifest)));
}

export function computeChangeSummary(changes: readonly TurnChange[]): ChangeSummary {
  const summary: ChangeSummary = { added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0 };
  for (const c of changes) {
    summary[c.changeType]++;
    summary[c.status]++;
  }
  return summary;
}

function validateScopePolicyField(value: unknown): ScopePolicy {
  if (!isPlainObject(value)) invalidManifest('scopePolicy must be an object');
  let resolved: ScopePolicy;
  try {
    resolved = resolveScopePolicy(value as Partial<ScopePolicy>);
  } catch (error) {
    throw new CheckpointError('MANIFEST_INVALID', 'scopePolicy is invalid', { cause: error });
  }
  if (canonicalJson(resolved) !== canonicalJson(value)) {
    invalidManifest('scopePolicy is not in canonical normalized form');
  }
  return resolved;
}

function validateManifestFile(value: unknown, turnId: string, policy: ScopePolicy): ManifestFile {
  if (!isPlainObject(value)) invalidManifest('manifest file entry must be an object');
  assertExactKeys(value, ['fileId', 'pathKey', 'sha256', 'size', 'lineCount', 'dev', 'ino', 'mtimeMs'], 'ManifestFile');
  if (typeof value.pathKey !== 'string') invalidManifest('pathKey must be string');
  try { normalizeRelativePath(value.pathKey); } catch { invalidManifest(`invalid pathKey: ${value.pathKey}`); }
  if (isPathKeyExcludedByPolicy(value.pathKey, policy)) invalidManifest('manifest file matches excluded/sensitive policy');
  if (!isHex64(value.fileId) || value.fileId !== computeFileId(turnId, value.pathKey)) invalidManifest('fileId not bound to turnId/pathKey');
  if (!isHex64(value.sha256)) invalidManifest('invalid file sha256');
  if (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > policy.maxFileBytes) {
    invalidManifest('file size out of bounds');
  }
  if (typeof value.lineCount !== 'number' || !Number.isSafeInteger(value.lineCount) || value.lineCount < 0) {
    invalidManifest('invalid lineCount');
  }
  if (typeof value.dev !== 'string' || !/^\d+$/.test(value.dev) || typeof value.ino !== 'string' || !/^\d+$/.test(value.ino)) {
    invalidManifest('invalid dev/ino identity');
  }
  if (typeof value.mtimeMs !== 'number' || !Number.isFinite(value.mtimeMs)) invalidManifest('invalid mtimeMs');
  return {
    fileId: value.fileId, pathKey: value.pathKey, sha256: value.sha256, size: value.size,
    lineCount: value.lineCount, dev: value.dev, ino: value.ino, mtimeMs: value.mtimeMs,
  };
}

function validateExcludedEntry(value: unknown): ExcludedEntry {
  if (!isPlainObject(value)) invalidManifest('excluded entry must be an object');
  assertExactKeys(value, ['pathKey', 'kind', 'reason', 'size', 'mtimeMs'], 'ExcludedEntry');
  if (typeof value.pathKey !== 'string') invalidManifest('excluded pathKey must be string');
  try { normalizeRelativePath(value.pathKey); } catch { invalidManifest('invalid excluded pathKey'); }
  if (typeof value.kind !== 'string' || !EXCLUDED_KINDS.has(value.kind as ExcludedKind)) invalidManifest('invalid excluded kind');
  if (typeof value.reason !== 'string' || !EXCLUDE_REASONS.has(value.reason as ExcludeReason)) invalidManifest('invalid exclude reason');
  nonNegativeIntOrNull(value.size, 'excluded size');
  if (value.mtimeMs !== null && (typeof value.mtimeMs !== 'number' || !Number.isFinite(value.mtimeMs))) invalidManifest('invalid excluded mtimeMs');
  return {
    pathKey: value.pathKey, kind: value.kind as ExcludedKind, reason: value.reason as ExcludeReason,
    size: value.size as number | null, mtimeMs: value.mtimeMs as number | null,
  };
}

function validateTurnChange(value: unknown, turnId: string): TurnChange {
  if (!isPlainObject(value)) invalidManifest('change entry must be an object');
  assertExactKeys(value, [
    'fileId', 'pathKey', 'changeType', 'status', 'recoverable', 'reason',
    'beforeSha256', 'beforeSize', 'beforeBlob', 'afterSha256', 'afterSize', 'afterBlob',
    'beforeLines', 'afterLines', 'addedLines', 'removedLines',
  ], 'TurnChange');
  if (typeof value.pathKey !== 'string') invalidManifest('change pathKey must be string');
  try { normalizeRelativePath(value.pathKey); } catch { invalidManifest('invalid change pathKey'); }
  if (!isHex64(value.fileId) || value.fileId !== computeFileId(turnId, value.pathKey)) invalidManifest('change fileId mismatch');
  if (typeof value.changeType !== 'string' || !CHANGE_TYPES.has(value.changeType as ChangeType)) invalidManifest('invalid changeType');
  if (typeof value.status !== 'string' || !CHANGE_STATUSES.has(value.status as ChangeStatus)) invalidManifest('invalid change status');
  const status = value.status as ChangeStatus;
  if (typeof value.recoverable !== 'boolean' || value.recoverable !== (status === 'ready')) invalidManifest('recoverable flag inconsistent with status');
  if (value.reason !== null && (typeof value.reason !== 'string' || !value.reason)) invalidManifest('invalid change reason');
  if (status === 'ready' && value.reason !== null) invalidManifest('ready change must have null reason');
  if (status !== 'ready' && value.reason === null) invalidManifest('non-ready change must carry a reason');
  const beforeSha256 = shaOrNull(value.beforeSha256, 'beforeSha256');
  const beforeBlob = shaOrNull(value.beforeBlob, 'beforeBlob');
  const afterSha256 = shaOrNull(value.afterSha256, 'afterSha256');
  const afterBlob = shaOrNull(value.afterBlob, 'afterBlob');
  const beforeSize = nonNegativeIntOrNull(value.beforeSize, 'beforeSize');
  const afterSize = nonNegativeIntOrNull(value.afterSize, 'afterSize');
  if ((beforeSha256 === null) !== (beforeBlob === null) || (afterSha256 === null) !== (afterBlob === null)) {
    invalidManifest('sha256 and blob refs must be null together');
  }
  if (beforeBlob !== null && beforeSha256 !== beforeBlob) invalidManifest('beforeBlob must equal beforeSha256 (CAS address)');
  if (afterBlob !== null && afterSha256 !== afterBlob) invalidManifest('afterBlob must equal afterSha256 (CAS address)');
  if ((beforeSha256 === null) !== (beforeSize === null) || (afterSha256 === null) !== (afterSize === null)) {
    invalidManifest('size and sha256 presence must match');
  }
  const beforeLines = nonNegativeIntOrNull(value.beforeLines, 'beforeLines');
  const afterLines = nonNegativeIntOrNull(value.afterLines, 'afterLines');
  const addedLines = nonNegativeIntOrNull(value.addedLines, 'addedLines');
  const removedLines = nonNegativeIntOrNull(value.removedLines, 'removedLines');
  const changeType = value.changeType as ChangeType;
  if (status === 'ready') {
    if (changeType === 'added' && (beforeSha256 !== null || afterSha256 === null)) invalidManifest('added ready invariants broken');
    if (changeType === 'deleted' && (beforeSha256 === null || afterSha256 !== null)) invalidManifest('deleted ready invariants broken');
    if (changeType === 'modified' && (beforeSha256 === null || afterSha256 === null || beforeSha256 === afterSha256)) {
      invalidManifest('modified ready invariants broken');
    }
  }
  return {
    fileId: value.fileId, pathKey: value.pathKey, changeType, status,
    recoverable: value.recoverable, reason: value.reason as string | null,
    beforeSha256, beforeSize, beforeBlob, afterSha256, afterSize, afterBlob,
    beforeLines, afterLines, addedLines, removedLines,
  };
}

function assertUniquePaths(items: readonly { pathKey: string; fileId?: string }[], label: string): void {
  const exact = new Set<string>();
  const lower = new Set<string>();
  const ids = new Set<string>();
  for (const item of items) {
    if (exact.has(item.pathKey) || lower.has(item.pathKey.toLowerCase())) invalidManifest(`duplicate/case-colliding pathKey in ${label}`);
    exact.add(item.pathKey);
    lower.add(item.pathKey.toLowerCase());
    if (item.fileId !== undefined) {
      if (ids.has(item.fileId)) invalidManifest(`duplicate fileId in ${label}`);
      ids.add(item.fileId);
    }
  }
}

function assertSortedByPathKey(items: readonly { pathKey: string }[], label: string): void {
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1]?.pathKey ?? '';
    const cur = items[i]?.pathKey ?? '';
    if (prev >= cur) invalidManifest(`${label} must be strictly sorted by pathKey`);
  }
}

export function validateBaselineManifest(value: unknown, expectedTurnId?: string): BaselineManifest {
  if (!isPlainObject(value)) invalidManifest('baseline manifest must be an object');
  assertExactKeys(value, [
    'schemaVersion', 'kind', 'state', 'turnId', 'createdAt', 'rootPath', 'rootIdentity',
    'scopePolicy', 'scopePolicyHash', 'excludeAbsolutePaths', 'files', 'excluded', 'digest',
  ], 'BaselineManifest');
  if (value.schemaVersion !== 1 || value.kind !== 'baseline' || value.state !== 'COMMITTED') {
    invalidManifest('baseline schemaVersion/kind/state invalid (not a COMMITTED v1 baseline)');
  }
  const turnId = assertValidTurnId(value.turnId);
  if (expectedTurnId !== undefined && turnId !== expectedTurnId) {
    throw new CheckpointError('TURN_MISMATCH', 'baseline turnId does not match its storage slot');
  }
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) invalidManifest('invalid createdAt');
  if (typeof value.rootPath !== 'string' || !value.rootPath || !path.isAbsolute(value.rootPath)) invalidManifest('invalid rootPath');
  if (typeof value.rootIdentity !== 'string' || !/^\d+:\d+$/.test(value.rootIdentity)) invalidManifest('invalid rootIdentity');
  const scopePolicy = validateScopePolicyField(value.scopePolicy);
  if (!isHex64(value.scopePolicyHash) || value.scopePolicyHash !== hashScopePolicy(scopePolicy)) invalidManifest('scopePolicyHash mismatch');
  if (!Array.isArray(value.excludeAbsolutePaths) || value.excludeAbsolutePaths.some(p => typeof p !== 'string' || !p || !path.isAbsolute(p))) {
    invalidManifest('invalid excludeAbsolutePaths');
  }
  if (!Array.isArray(value.files) || !Array.isArray(value.excluded)) invalidManifest('files/excluded must be arrays');
  const files = value.files.map(f => validateManifestFile(f, turnId, scopePolicy));
  const excluded = value.excluded.map(validateExcludedEntry);
  assertUniquePaths(files, 'files');
  assertUniquePaths(excluded, 'excluded');
  const fileKeys = new Set(files.map(f => f.pathKey));
  for (const ex of excluded) {
    if (fileKeys.has(ex.pathKey)) invalidManifest('path present in both files and excluded');
  }
  assertSortedByPathKey(files, 'files');
  assertSortedByPathKey(excluded, 'excluded');
  const manifest: BaselineManifest = {
    schemaVersion: 1, kind: 'baseline', state: 'COMMITTED', turnId,
    createdAt: value.createdAt, rootPath: value.rootPath, rootIdentity: value.rootIdentity,
    scopePolicy, scopePolicyHash: value.scopePolicyHash, excludeAbsolutePaths: [...value.excludeAbsolutePaths as string[]],
    files, excluded, digest: typeof value.digest === 'string' ? value.digest : '',
  };
  if (!isHex64(manifest.digest) || computeManifestDigest(manifest) !== manifest.digest) {
    invalidManifest('baseline manifest digest mismatch (tampered or truncated)');
  }
  return manifest;
}

export function validateReconciledManifest(value: unknown, expectedTurnId?: string): ReconciledManifest {
  if (!isPlainObject(value)) invalidManifest('reconcile manifest must be an object');
  const hasCaptureSource = 'captureSource' in value;
  assertExactKeys(value, [
    'schemaVersion', 'kind', 'state', 'turnId', 'createdAt', 'outcome', 'baselineDigest',
    'rootPath', 'rootIdentity', 'scopePolicy', 'scopePolicyHash', 'files', 'excluded', 'changes', 'summary', 'digest',
    ...(hasCaptureSource ? ['captureSource'] : []),
  ], 'ReconciledManifest');
  if (value.schemaVersion !== 1 || value.kind !== 'reconcile' || value.state !== 'COMMITTED') {
    invalidManifest('reconcile schemaVersion/kind/state invalid');
  }
  const turnId = assertValidTurnId(value.turnId);
  if (expectedTurnId !== undefined && turnId !== expectedTurnId) {
    throw new CheckpointError('TURN_MISMATCH', 'reconcile turnId does not match its storage slot');
  }
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) invalidManifest('invalid createdAt');
  if (typeof value.outcome !== 'string' || !TURN_OUTCOMES.has(value.outcome as TurnOutcome)) invalidManifest('invalid outcome');
  if (hasCaptureSource && (typeof value.captureSource !== 'string' || !CAPTURE_SOURCES.has(value.captureSource as CaptureSource))) {
    invalidManifest('invalid captureSource');
  }
  const captureSource: CaptureSource = hasCaptureSource ? value.captureSource as CaptureSource : 'turn_end';
  if (!isHex64(value.baselineDigest)) invalidManifest('invalid baselineDigest');
  if (typeof value.rootPath !== 'string' || !value.rootPath || !path.isAbsolute(value.rootPath)) invalidManifest('invalid rootPath');
  if (typeof value.rootIdentity !== 'string' || !/^\d+:\d+$/.test(value.rootIdentity)) invalidManifest('invalid rootIdentity');
  const scopePolicy = validateScopePolicyField(value.scopePolicy);
  if (!isHex64(value.scopePolicyHash) || value.scopePolicyHash !== hashScopePolicy(scopePolicy)) invalidManifest('scopePolicyHash mismatch');
  if (!Array.isArray(value.files) || !Array.isArray(value.excluded) || !Array.isArray(value.changes)) {
    invalidManifest('reconcile files/excluded/changes must be arrays');
  }
  const files = value.files.map(f => validateManifestFile(f, turnId, scopePolicy));
  const excluded = value.excluded.map(validateExcludedEntry);
  const changes = value.changes.map(c => validateTurnChange(c, turnId));
  assertUniquePaths(files, 'files');
  assertUniquePaths(excluded, 'excluded');
  assertUniquePaths(changes, 'changes');
  assertSortedByPathKey(files, 'files');
  assertSortedByPathKey(excluded, 'excluded');
  assertSortedByPathKey(changes, 'changes');
  const fileKeys = new Set(files.map(f => f.pathKey));
  for (const ex of excluded) {
    if (fileKeys.has(ex.pathKey)) invalidManifest('reconcile path present in both files and excluded');
  }
  const summary = computeChangeSummary(changes);
  if (!isPlainObject(value.summary) || canonicalJson(computeChangeSummary(changes)) !== canonicalJson(value.summary)) {
    invalidManifest('reconcile summary mismatch');
  }
  const manifest: ReconciledManifest = {
    schemaVersion: 1, kind: 'reconcile', state: 'COMMITTED', turnId,
    createdAt: value.createdAt, outcome: value.outcome as TurnOutcome, captureSource, baselineDigest: value.baselineDigest,
    rootPath: value.rootPath, rootIdentity: value.rootIdentity,
    scopePolicy, scopePolicyHash: value.scopePolicyHash,
    files, excluded, changes, summary, digest: typeof value.digest === 'string' ? value.digest : '',
  };
  // Legacy v1 manifests (written before captureSource existed) hash the legacy body and read as turn_end.
  // Manifests carrying captureSource must always hash the field itself so restart_recovery cannot be relabelled.
  const body: Record<string, unknown> = { ...withoutDigest(manifest) };
  if (!hasCaptureSource) delete body.captureSource;
  const expectedDigest = sha256Hex(canonicalJson(body));
  if (!isHex64(manifest.digest) || expectedDigest !== manifest.digest) {
    invalidManifest('reconcile manifest digest mismatch');
  }
  return manifest;
}

export interface ReconcileBindingOptions {
  /**
   * Compare root paths case-insensitively. Defaults to host path semantics (the same default as
   * isSamePath, case-insensitive on win32), preserving CheckpointStore.loadReconcile behavior.
   */
  readonly caseInsensitiveRootPaths?: boolean;
}

/**
 * Read-side reconcile-to-baseline binding currently performed by CheckpointStore.loadReconcile.
 * Both manifests must already pass validate*Manifest. Order and messages match the store exactly.
 * This is deliberately NOT the weaker writer-side before-hash cross-check in reconcile(), which
 * still reports MANIFEST_INVALID and remains in the store.
 */
export function assertReconcileBoundToBaseline(
  baseline: BaselineManifest,
  reconcile: ReconciledManifest,
  options: ReconcileBindingOptions = {},
): void {
  if (reconcile.baselineDigest !== baseline.digest
    || !isSamePath(reconcile.rootPath, baseline.rootPath, options.caseInsensitiveRootPaths)
    || reconcile.rootIdentity !== baseline.rootIdentity
    || reconcile.scopePolicyHash !== baseline.scopePolicyHash) {
    throw new CheckpointError('TURN_MISMATCH', 'reconcile manifest is not bound to this baseline/root/scopePolicy');
  }
  const baselineByPath = new Map(baseline.files.map(f => [f.pathKey, f]));
  const endByPath = new Map(reconcile.files.map(f => [f.pathKey, f]));
  for (const change of reconcile.changes) {
    const bEntry = baselineByPath.get(change.pathKey);
    if (bEntry && change.beforeSha256 !== null && change.beforeSha256 !== bEntry.sha256) {
      throw new CheckpointError('TURN_MISMATCH', 'change beforeSha256 disagrees with baseline manifest');
    }
    if (!bEntry && change.beforeSha256 !== null) {
      throw new CheckpointError('TURN_MISMATCH', 'change claims baseline hash for path absent from baseline');
    }
    const eEntry = endByPath.get(change.pathKey);
    if (eEntry && change.status === 'ready' && change.afterSha256 !== null && change.afterSha256 !== eEntry.sha256) {
      throw new CheckpointError('TURN_MISMATCH', 'change afterSha256 disagrees with turn-end manifest');
    }
    if (change.status === 'ready' && change.changeType === 'added' && !eEntry) {
      throw new CheckpointError('TURN_MISMATCH', 'ready added change missing from end manifest');
    }
  }
}

/** Decode (missing/corrupt JSON decisions) and validate a baseline manifest. */
export function decodeBaselineManifest(source: ManifestSource, expectedTurnId?: string): BaselineManifest {
  return validateBaselineManifest(decodeManifestJson('baseline', source), expectedTurnId);
}

/** Decode (missing/corrupt JSON decisions) and validate a reconcile manifest. */
export function decodeReconciledManifest(source: ManifestSource, expectedTurnId?: string): ReconciledManifest {
  return validateReconciledManifest(decodeManifestJson('reconcile', source), expectedTurnId);
}
