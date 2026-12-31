import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  BASELINE_MANIFEST_FILE,
  RECONCILE_MANIFEST_FILE,
  assertReconcileBoundToBaseline,
  computeChangeSummary,
  computeFileId,
  computeManifestDigest,
  decodeBaselineManifest,
  decodeManifestJson,
  decodeReconciledManifest,
  hashScopePolicy,
  missingManifestError,
  sha256Hex,
  validateBaselineManifest,
  validateReconciledManifest,
} from '../src/extension/checkpoint/storage/manifestCodec.js';
import {
  CheckpointStore,
  computeFileId as storeComputeFileId,
  hashScopePolicy as storeHashScopePolicy,
  validateBaselineManifest as storeValidateBaselineManifest,
  validateReconciledManifest as storeValidateReconciledManifest,
} from '../src/extension/checkpoint/store.js';
import { canonicalJson, resolveScopePolicy } from '../src/extension/checkpoint/scope.js';
import {
  CheckpointError,
  type BaselineManifest,
  type ExcludedEntry,
  type ManifestFile,
  type ReconciledManifest,
  type ScopePolicy,
  type TurnChange,
} from '../src/extension/checkpoint/types.js';

const TURN = 'turn-codec';
const ROOT = path.resolve('codec-root');
const EXTRA_EXCLUDE = path.resolve('codec-private-storage');
const POLICY: ScopePolicy = resolveScopePolicy({
  maxFileBytes: 16,
  maxFiles: 8,
  maxTotalBytes: 64,
  maxScannedEntries: 32,
  maxDurationMs: 1000,
  excludeDirNames: ['private'],
});

const sha = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

interface CapturedError { name: string; code?: string; message: string; pathKey?: string }
type Capture<T> = { ok: true; value: T } | { ok: false; error: CapturedError };

function errorRecord(error: unknown): CapturedError {
  if (error instanceof CheckpointError) {
    return {
      name: error.name, code: error.code, message: error.message,
      ...(error.pathKey !== undefined ? { pathKey: error.pathKey } : {}),
    };
  }
  throw error;
}

function capture<T>(fn: () => T): Capture<T> {
  try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, error: errorRecord(error) }; }
}

async function captureAsync<T>(fn: () => Promise<T>): Promise<Capture<T>> {
  try { return { ok: true, value: await fn() }; } catch (error) { return { ok: false, error: errorRecord(error) }; }
}

function failure<T>(result: Capture<T>): CapturedError {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('expected a CheckpointError');
  return result.error;
}

function makeFile(pathKey: string, content: string, overrides: Partial<ManifestFile> = {}): ManifestFile {
  const bytes = Buffer.from(content, 'utf8');
  return {
    fileId: computeFileId(TURN, pathKey),
    pathKey,
    sha256: sha(bytes),
    size: bytes.length,
    lineCount: content.length === 0 ? 0 : content.split('\n').length,
    dev: '1',
    ino: '2',
    mtimeMs: 1_700_000_000_000,
    ...overrides,
  };
}

function excludedEntry(
  pathKey: string,
  kind: ExcludedEntry['kind'],
  reason: ExcludedEntry['reason'],
  size: number | null,
  mtimeMs: number | null,
): ExcludedEntry {
  return { pathKey, kind, reason, size, mtimeMs };
}

function sealed(value: Record<string, any>): Record<string, any> {
  const body = { ...value };
  delete body.digest;
  return { ...body, digest: sha(canonicalJson(body)) };
}

function makeBaseline(policy: ScopePolicy = POLICY): BaselineManifest {
  const manifest: BaselineManifest = {
    schemaVersion: 1, kind: 'baseline', state: 'COMMITTED', turnId: TURN,
    createdAt: '2026-01-02T03:04:05.000Z', rootPath: ROOT, rootIdentity: '1:2',
    scopePolicy: policy, scopePolicyHash: hashScopePolicy(policy),
    excludeAbsolutePaths: [EXTRA_EXCLUDE],
    files: [makeFile('a.txt', 'hello'), makeFile('src/a.txt', 'world')],
    excluded: [
      excludedEntry('.env', 'file', 'sensitive', 3, 100),
      excludedEntry('node_modules', 'directory', 'dependency', null, null),
    ],
    digest: '',
  };
  return sealed(manifest) as unknown as BaselineManifest;
}

function readyChange(
  pathKey: string,
  changeType: TurnChange['changeType'],
  before: ManifestFile | null,
  after: ManifestFile | null,
): TurnChange {
  return {
    fileId: computeFileId(TURN, pathKey),
    pathKey, changeType, status: 'ready', recoverable: true, reason: null,
    beforeSha256: before?.sha256 ?? null,
    beforeSize: before?.size ?? null,
    beforeBlob: before?.sha256 ?? null,
    afterSha256: after?.sha256 ?? null,
    afterSize: after?.size ?? null,
    afterBlob: after?.sha256 ?? null,
    beforeLines: before?.lineCount ?? null,
    afterLines: after?.lineCount ?? null,
    addedLines: changeType === 'added' ? (after?.lineCount ?? 0) : changeType === 'modified' ? 1 : 0,
    removedLines: changeType === 'deleted' ? (before?.lineCount ?? 0) : changeType === 'modified' ? 1 : 0,
  };
}

function makeReconcile(
  baseline: BaselineManifest = makeBaseline(),
  captureSource: 'turn_end' | 'restart_recovery' = 'turn_end',
): ReconciledManifest {
  const beforeA = makeFile('a.txt', 'hello');
  const afterA = makeFile('a.txt', 'hello world');
  const beforeSrc = makeFile('src/a.txt', 'world');
  const changes: TurnChange[] = [
    readyChange('a.txt', 'modified', beforeA, afterA),
    readyChange('src/a.txt', 'deleted', beforeSrc, null),
  ];
  const manifest: ReconciledManifest = {
    schemaVersion: 1, kind: 'reconcile', state: 'COMMITTED', turnId: TURN,
    createdAt: '2026-01-02T03:05:00.000Z', outcome: 'completed', captureSource,
    baselineDigest: baseline.digest, rootPath: baseline.rootPath, rootIdentity: baseline.rootIdentity,
    scopePolicy: baseline.scopePolicy, scopePolicyHash: baseline.scopePolicyHash,
    files: [afterA],
    excluded: [
      excludedEntry('.env', 'file', 'sensitive', 3, 100),
      excludedEntry('node_modules', 'directory', 'dependency', null, null),
    ],
    changes,
    summary: computeChangeSummary(changes),
    digest: '',
  };
  return sealed(manifest) as unknown as ReconciledManifest;
}

function expectBaselineParity(raw: unknown, expectedTurnId: string | undefined = TURN): Capture<BaselineManifest> {
  const actual = capture(() => validateBaselineManifest(raw, expectedTurnId));
  const oracle = capture(() => storeValidateBaselineManifest(raw, expectedTurnId));
  expect(actual).toEqual(oracle);
  return actual;
}

function expectReconcileParity(raw: unknown, expectedTurnId: string | undefined = TURN): Capture<ReconciledManifest> {
  const actual = capture(() => validateReconciledManifest(raw, expectedTurnId));
  const oracle = capture(() => storeValidateReconciledManifest(raw, expectedTurnId));
  expect(actual).toEqual(oracle);
  return actual;
}

function mutatedBaseline(mutator: (raw: Record<string, any>) => void, reseal = true): Record<string, any> {
  const raw = JSON.parse(JSON.stringify(makeBaseline())) as Record<string, any>;
  mutator(raw);
  return reseal ? sealed(raw) : raw;
}

function mutatedReconcile(mutator: (raw: Record<string, any>) => void, reseal = true): Record<string, any> {
  const raw = JSON.parse(JSON.stringify(makeReconcile())) as Record<string, any>;
  mutator(raw);
  return reseal ? sealed(raw) : raw;
}

function resealedReconcile(source: ReconciledManifest, mutator: (raw: Record<string, any>) => void): ReconciledManifest {
  const raw = JSON.parse(JSON.stringify(source)) as Record<string, any>;
  mutator(raw);
  return sealed(raw) as unknown as ReconciledManifest;
}

function expectBindingFailure(
  baseline: BaselineManifest,
  reconcile: ReconciledManifest,
  options?: { caseInsensitiveRootPaths?: boolean },
): CapturedError {
  expect(capture(() => validateBaselineManifest(baseline, TURN)).ok).toBe(true);
  expect(capture(() => validateReconciledManifest(reconcile, TURN)).ok).toBe(true);
  return failure(capture(() => assertReconcileBoundToBaseline(baseline, reconcile, options)));
}

describe('manifestCodec: decode, missing and oversize decisions', () => {
  it('maps missing manifest sources to the readJsonFile not-found codes and messages', () => {
    for (const source of [null, undefined]) {
      expect(capture(() => decodeBaselineManifest(source, TURN))).toEqual({
        ok: false, error: { name: 'CheckpointError', code: 'BASELINE_NOT_FOUND', message: 'manifest not found: baseline.json' },
      });
      expect(capture(() => decodeReconciledManifest(source, TURN))).toEqual({
        ok: false, error: { name: 'CheckpointError', code: 'RECONCILE_NOT_FOUND', message: 'manifest not found: reconcile.json' },
      });
      expect(failure(capture(() => decodeManifestJson('baseline', source))).code).toBe('BASELINE_NOT_FOUND');
    }
    expect(missingManifestError('baseline')).toMatchObject({
      code: 'BASELINE_NOT_FOUND', message: 'manifest not found: baseline.json',
    });
    expect(missingManifestError('reconcile')).toMatchObject({
      code: 'RECONCILE_NOT_FOUND', message: 'manifest not found: reconcile.json',
    });
  });

  it('rejects corrupt JSON for strings and raw bytes with MANIFEST_INVALID and rejects non-object JSON', () => {
    const baselineText = JSON.stringify(makeBaseline());
    for (const bad of ['', '{', '{"schemaVersion":1', 'not-json', '\uFEFF' + baselineText]) {
      const result = failure(capture(() => decodeBaselineManifest(bad, TURN)));
      expect(result.code, JSON.stringify(bad)).toBe('MANIFEST_INVALID');
      expect(result.message, JSON.stringify(bad)).toBe('manifest is not valid JSON');
    }
    const bytes = failure(capture(() => decodeBaselineManifest(Buffer.from('{broken', 'utf8'), TURN)));
    expect(bytes.message).toBe('manifest is not valid JSON');
    const bomBytes = failure(capture(() => decodeBaselineManifest(Buffer.from('\uFEFF' + baselineText, 'utf8'), TURN)));
    expect(bomBytes.message).toBe('manifest is not valid JSON');
    try {
      decodeManifestJson('baseline', '{broken');
      throw new Error('expected decodeManifestJson to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CheckpointError);
      expect((error as CheckpointError).code).toBe('MANIFEST_INVALID');
      expect((error as CheckpointError).cause).toBeInstanceOf(SyntaxError);
    }
    for (const json of ['null', '[]', '42', '"text"']) {
      const parsed: unknown = JSON.parse(json);
      expect(failure(expectBaselineParity(parsed)).message).toBe('baseline manifest must be an object');
      expect(failure(expectReconcileParity(parsed)).message).toBe('reconcile manifest must be an object');
    }
  });

  it('decodes UTF-8 text and bytes to the same digest-bound manifests', () => {
    const baseline = makeBaseline();
    const baselineText = JSON.stringify(baseline, null, 2);
    expect(decodeBaselineManifest(baselineText, TURN)).toEqual(baseline);
    expect(decodeBaselineManifest(Buffer.from(baselineText, 'utf8'), TURN)).toEqual(baseline);
    const reconcile = makeReconcile(baseline, 'restart_recovery');
    const reconcileText = JSON.stringify(reconcile, null, 2);
    expect(decodeReconciledManifest(reconcileText, TURN)).toEqual(reconcile);
    expect(decodeReconciledManifest(new Uint8Array(Buffer.from(reconcileText, 'utf8')), TURN)).toEqual(reconcile);
  });

  it('does not impose a 64 KiB manifest text cap (unlike prompt-state/accepted markers)', () => {
    const baseline = makeBaseline();
    const padded = JSON.stringify(baseline, null, 2) + ' '.repeat(70_000);
    expect(Buffer.byteLength(padded, 'utf8')).toBeGreaterThan(64 * 1024);
    expect(decodeBaselineManifest(padded, TURN)).toEqual(baseline);
    expect(decodeBaselineManifest(Buffer.from(padded, 'utf8'), TURN)).toEqual(baseline);
  });
});

describe('manifestCodec: baseline validation matches the pre-extraction store rules', () => {
  it('accepts a sealed baseline and returns the same normalized value as the store validator', () => {
    const baseline = makeBaseline();
    expect(expectBaselineParity(baseline)).toEqual({ ok: true, value: baseline });
  });

  it('rejects schema, key, identity, scope-policy, root, exclusion-list and digest defects identically', () => {
    const cases: Array<{ name: string; raw: unknown; code: string; message: string; expectedTurnId?: string }> = [
      { name: 'missing key', raw: mutatedBaseline(raw => { delete raw.createdAt; }), code: 'MANIFEST_INVALID', message: 'BaselineManifest missing key createdAt' },
      { name: 'unexpected key', raw: mutatedBaseline(raw => { raw.extra = 1; }), code: 'MANIFEST_INVALID', message: 'BaselineManifest has unexpected key extra' },
      { name: 'schemaVersion', raw: mutatedBaseline(raw => { raw.schemaVersion = 2; }), code: 'MANIFEST_INVALID', message: 'baseline schemaVersion/kind/state invalid (not a COMMITTED v1 baseline)' },
      { name: 'kind', raw: mutatedBaseline(raw => { raw.kind = 'reconcile'; }), code: 'MANIFEST_INVALID', message: 'baseline schemaVersion/kind/state invalid (not a COMMITTED v1 baseline)' },
      { name: 'state', raw: mutatedBaseline(raw => { raw.state = 'PENDING'; }), code: 'MANIFEST_INVALID', message: 'baseline schemaVersion/kind/state invalid (not a COMMITTED v1 baseline)' },
      { name: 'turnId format', raw: mutatedBaseline(raw => { raw.turnId = '../escape'; }), code: 'TURN_ID_INVALID', message: 'turnId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' },
      { name: 'storage-slot turnId', raw: makeBaseline(), expectedTurnId: 'turn-other', code: 'TURN_MISMATCH', message: 'baseline turnId does not match its storage slot' },
      { name: 'createdAt', raw: mutatedBaseline(raw => { raw.createdAt = 'not-a-date'; }), code: 'MANIFEST_INVALID', message: 'invalid createdAt' },
      { name: 'empty rootPath', raw: mutatedBaseline(raw => { raw.rootPath = ''; }), code: 'MANIFEST_INVALID', message: 'invalid rootPath' },
      { name: 'relative rootPath', raw: mutatedBaseline(raw => { raw.rootPath = 'relative/ws'; }), code: 'MANIFEST_INVALID', message: 'invalid rootPath' },
      { name: 'rootIdentity', raw: mutatedBaseline(raw => { raw.rootIdentity = 'abc'; }), code: 'MANIFEST_INVALID', message: 'invalid rootIdentity' },
      { name: 'scopePolicy non-object', raw: mutatedBaseline(raw => { raw.scopePolicy = null; }), code: 'MANIFEST_INVALID', message: 'scopePolicy must be an object' },
      { name: 'scopePolicy partial', raw: mutatedBaseline(raw => { raw.scopePolicy = {}; }), code: 'MANIFEST_INVALID', message: 'scopePolicy is not in canonical normalized form' },
      { name: 'scopePolicy unknown key', raw: mutatedBaseline(raw => { raw.scopePolicy = { ...POLICY, extra: true }; }), code: 'MANIFEST_INVALID', message: 'scopePolicy is invalid' },
      { name: 'scopePolicy invalid limit', raw: mutatedBaseline(raw => { raw.scopePolicy = { ...POLICY, maxFileBytes: 0 }; }), code: 'MANIFEST_INVALID', message: 'scopePolicy is invalid' },
      { name: 'scopePolicy non-canonical arrays', raw: mutatedBaseline(raw => {
        raw.scopePolicy = { ...POLICY, vcsDirNames: [...POLICY.vcsDirNames].reverse() };
        raw.scopePolicyHash = hashScopePolicy(raw.scopePolicy as ScopePolicy);
      }), code: 'MANIFEST_INVALID', message: 'scopePolicy is not in canonical normalized form' },
      { name: 'scopePolicyHash', raw: mutatedBaseline(raw => { raw.scopePolicyHash = 'f'.repeat(64); }), code: 'MANIFEST_INVALID', message: 'scopePolicyHash mismatch' },
      { name: 'excludeAbsolutePaths type', raw: mutatedBaseline(raw => { raw.excludeAbsolutePaths = 'not-an-array'; }), code: 'MANIFEST_INVALID', message: 'invalid excludeAbsolutePaths' },
      { name: 'excludeAbsolutePaths relative', raw: mutatedBaseline(raw => { raw.excludeAbsolutePaths = ['relative/storage']; }), code: 'MANIFEST_INVALID', message: 'invalid excludeAbsolutePaths' },
      { name: 'excludeAbsolutePaths empty', raw: mutatedBaseline(raw => { raw.excludeAbsolutePaths = ['']; }), code: 'MANIFEST_INVALID', message: 'invalid excludeAbsolutePaths' },
      { name: 'files type', raw: mutatedBaseline(raw => { raw.files = {}; }), code: 'MANIFEST_INVALID', message: 'files/excluded must be arrays' },
      { name: 'excluded type', raw: mutatedBaseline(raw => { raw.excluded = null; }), code: 'MANIFEST_INVALID', message: 'files/excluded must be arrays' },
      { name: 'digest format', raw: mutatedBaseline(raw => { raw.digest = 'not-hex'; }, false), code: 'MANIFEST_INVALID', message: 'baseline manifest digest mismatch (tampered or truncated)' },
      { name: 'digest tamper', raw: mutatedBaseline(raw => { raw.files[0].sha256 = '0'.repeat(64); }, false), code: 'MANIFEST_INVALID', message: 'baseline manifest digest mismatch (tampered or truncated)' },
    ];
    for (const c of cases) {
      const result = expectBaselineParity(c.raw, c.expectedTurnId ?? TURN);
      const error = failure(result);
      expect(error.code, c.name).toBe(c.code);
      expect(error.message, c.name).toBe(c.message);
    }
  });

  it('rejects file, excluded-entry, ordering, uniqueness and policy-exclusion defects identically', () => {
    const cases: Array<{ name: string; raw: unknown; message: string }> = [
      { name: 'file size above policy.maxFileBytes', raw: mutatedBaseline(raw => { raw.files[0].size = POLICY.maxFileBytes + 1; }), message: 'file size out of bounds' },
      { name: 'negative file size', raw: mutatedBaseline(raw => { raw.files[0].size = -1; }), message: 'file size out of bounds' },
      { name: 'fractional file size', raw: mutatedBaseline(raw => { raw.files[0].size = 1.5; }), message: 'file size out of bounds' },
      { name: 'string file size', raw: mutatedBaseline(raw => { raw.files[0].size = '5'; }), message: 'file size out of bounds' },
      { name: 'invalid lineCount', raw: mutatedBaseline(raw => { raw.files[0].lineCount = -1; }), message: 'invalid lineCount' },
      { name: 'string lineCount', raw: mutatedBaseline(raw => { raw.files[0].lineCount = '1'; }), message: 'invalid lineCount' },
      { name: 'invalid dev', raw: mutatedBaseline(raw => { raw.files[0].dev = 'x'; }), message: 'invalid dev/ino identity' },
      { name: 'empty ino', raw: mutatedBaseline(raw => { raw.files[0].ino = ''; }), message: 'invalid dev/ino identity' },
      { name: 'invalid mtimeMs', raw: mutatedBaseline(raw => { raw.files[0].mtimeMs = null; }), message: 'invalid mtimeMs' },
      { name: 'uppercase file sha256', raw: mutatedBaseline(raw => { raw.files[0].sha256 = 'A'.repeat(64); }), message: 'invalid file sha256' },
      { name: 'forged fileId', raw: mutatedBaseline(raw => { raw.files[0].fileId = 'b'.repeat(64); }), message: 'fileId not bound to turnId/pathKey' },
      { name: 'policy-excluded file path', raw: mutatedBaseline(raw => {
        raw.files[0].pathKey = '.env'; raw.files[0].fileId = computeFileId(TURN, '.env');
      }), message: 'manifest file matches excluded/sensitive policy' },
      { name: 'unsorted files', raw: mutatedBaseline(raw => { raw.files.reverse(); }), message: 'files must be strictly sorted by pathKey' },
      { name: 'case-colliding files', raw: mutatedBaseline(raw => {
        const clone = { ...raw.files[1], pathKey: 'SRC/A.TXT' };
        clone.fileId = computeFileId(TURN, clone.pathKey);
        raw.files.push(clone);
        raw.files.sort((a: { pathKey: string }, b: { pathKey: string }) => (a.pathKey < b.pathKey ? -1 : 1));
      }), message: 'duplicate/case-colliding pathKey in files' },
      { name: 'file/excluded exact overlap', raw: mutatedBaseline(raw => {
        raw.excluded.push(excludedEntry('a.txt', 'file', 'link', null, null));
        raw.excluded.sort((a: { pathKey: string }, b: { pathKey: string }) => (a.pathKey < b.pathKey ? -1 : 1));
      }), message: 'path present in both files and excluded' },
      { name: 'invalid excluded kind', raw: mutatedBaseline(raw => { raw.excluded[0].kind = 'weird'; }), message: 'invalid excluded kind' },
      { name: 'invalid exclude reason', raw: mutatedBaseline(raw => { raw.excluded[0].reason = 'weird'; }), message: 'invalid exclude reason' },
      { name: 'negative excluded size', raw: mutatedBaseline(raw => { raw.excluded[0].size = -1; }), message: 'invalid excluded size' },
      { name: 'invalid excluded mtimeMs', raw: mutatedBaseline(raw => { raw.excluded[0].mtimeMs = 'x'; }), message: 'invalid excluded mtimeMs' },
      { name: 'case-colliding excluded entries', raw: mutatedBaseline(raw => {
        raw.excluded.push(excludedEntry('.ENV', 'file', 'sensitive', 1, 2));
        raw.excluded.sort((a: { pathKey: string }, b: { pathKey: string }) => (a.pathKey < b.pathKey ? -1 : 1));
      }), message: 'duplicate/case-colliding pathKey in excluded' },
      { name: 'unsorted excluded entries', raw: mutatedBaseline(raw => { raw.excluded.reverse(); }), message: 'excluded must be strictly sorted by pathKey' },
    ];
    for (const c of cases) {
      const error = failure(expectBaselineParity(c.raw));
      expect(error.code, c.name).toBe('MANIFEST_INVALID');
      expect(error.message, c.name).toBe(c.message);
    }

    const atLimit = mutatedBaseline(raw => { raw.files[0].size = POLICY.maxFileBytes; });
    const accepted = expectBaselineParity(atLimit);
    expect(accepted.ok).toBe(true);
  });

  it('reads the file-size bound from the manifest policy and keeps the exact maxFileBytes boundary', () => {
    const smallPolicy = resolveScopePolicy({ maxFileBytes: 4 });
    const raw = JSON.parse(JSON.stringify(makeBaseline())) as Record<string, any>;
    raw.scopePolicy = smallPolicy;
    raw.scopePolicyHash = hashScopePolicy(smallPolicy);
    raw.files = [makeFile('a.txt', 'hello')];
    raw.excluded = [];
    const rejected = failure(expectBaselineParity(sealed(raw)));
    expect(rejected.message).toBe('file size out of bounds');
    raw.files[0].size = 4;
    const accepted = sealed(raw);
    expect(expectBaselineParity(accepted).ok).toBe(true);
  });

  it('rejects traversal, absolute, separator, drive/ADS, device, control and length path anomalies identically', () => {
    const badPaths = [
      '', '../escape.txt', 'a/../b.txt', './a.txt', 'a/./b.txt',
      '/abs.txt', 'C:/abs.txt', 'a\\b.txt', 'a//b.txt', 'a/',
      'a:b.txt', 'CON', 'con.txt', 'a.', 'a ', 'a<b.txt', 'a?b.txt', 'a*b.txt',
      'a\u0000b.txt', 'a\nb.txt', 'a\u202eb.txt',
      'x'.repeat(513), 'x'.repeat(256) + '/a',
    ];
    for (const bad of badPaths) {
      const fileRaw = JSON.parse(JSON.stringify(makeBaseline())) as Record<string, any>;
      fileRaw.files = [{
        fileId: 'a'.repeat(64), pathKey: bad, sha256: sha('hello'), size: 5, lineCount: 1, dev: '1', ino: '2', mtimeMs: 1000,
      }];
      fileRaw.excluded = [];
      const fileError = failure(expectBaselineParity(sealed(fileRaw)));
      expect(fileError.code, JSON.stringify(bad)).toBe('MANIFEST_INVALID');
      expect(fileError.message, JSON.stringify(bad)).toBe(`invalid pathKey: ${bad}`);

      const excludedRaw = JSON.parse(JSON.stringify(makeBaseline())) as Record<string, any>;
      excludedRaw.excluded[0].pathKey = bad;
      const excludedError = failure(expectBaselineParity(sealed(excludedRaw)));
      expect(excludedError.code, JSON.stringify(bad)).toBe('MANIFEST_INVALID');
      expect(excludedError.message, JSON.stringify(bad)).toBe('invalid excluded pathKey');

      const changeRaw = JSON.parse(JSON.stringify(makeReconcile())) as Record<string, any>;
      changeRaw.changes[0].pathKey = bad;
      changeRaw.changes[0].fileId = 'a'.repeat(64);
      const changeError = failure(expectReconcileParity(sealed(changeRaw)));
      expect(changeError.code, JSON.stringify(bad)).toBe('MANIFEST_INVALID');
      expect(changeError.message, JSON.stringify(bad)).toBe('invalid change pathKey');
    }
    const validRaw = JSON.parse(JSON.stringify(makeBaseline())) as Record<string, any>;
    const validKey = 'src/中文 文件.tsx';
    validRaw.files = [{
      fileId: computeFileId(TURN, validKey), pathKey: validKey, sha256: sha('hello'), size: 5, lineCount: 1, dev: '1', ino: '2', mtimeMs: 1000,
    }];
    validRaw.excluded = [];
    const valid = sealed(validRaw);
    expect(expectBaselineParity(valid)).toEqual({ ok: true, value: valid });
  });

  it('rejects case-colliding duplicates and exact overlap, while preserving exact-only file/excluded overlap', () => {
    const raw = JSON.parse(JSON.stringify(makeBaseline())) as Record<string, any>;
    raw.files = [{ ...makeFile('a.txt', 'hello'), pathKey: 'A.txt', fileId: computeFileId(TURN, 'A.txt') }];
    raw.excluded = [excludedEntry('a.txt', 'file', 'link', null, null)];
    expect(expectBaselineParity(sealed(raw)).ok).toBe(true);
    raw.excluded = [excludedEntry('A.txt', 'file', 'link', null, null)];
    expect(failure(expectBaselineParity(sealed(raw))).message).toBe('path present in both files and excluded');
  });
});

describe('manifestCodec: reconcile validation, legacy data and binding', () => {
  it('accepts sealed current reconcile manifests and matches the store validator', () => {
    const reconcile = makeReconcile(makeBaseline(), 'restart_recovery');
    expect(expectReconcileParity(reconcile)).toEqual({ ok: true, value: reconcile });
  });

  it('keeps legacy reconcile manifests without captureSource readable as turn_end with their legacy digest', () => {
    const baseline = makeBaseline();
    const reconcile = makeReconcile(baseline, 'turn_end');
    const legacyBody = JSON.parse(JSON.stringify(reconcile)) as Record<string, any>;
    delete legacyBody.captureSource;
    delete legacyBody.digest;
    const legacyDigest = sha(canonicalJson(legacyBody));
    const legacy = { ...legacyBody, digest: legacyDigest };

    const loaded = expectReconcileParity(legacy);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.captureSource).toBe('turn_end');
      expect(loaded.value.digest).toBe(legacyDigest);
      expect(storeValidateReconciledManifest(legacy, TURN)).toEqual(loaded.value);
    }

    const addedField = { ...legacy, captureSource: 'restart_recovery' };
    expect(failure(expectReconcileParity(addedField)).message).toBe('reconcile manifest digest mismatch');

    const legacyHashedWithField = { ...reconcile, digest: legacyDigest };
    expect(failure(expectReconcileParity(legacyHashedWithField)).message).toBe('reconcile manifest digest mismatch');

    const restarted = makeReconcile(baseline, 'restart_recovery');
    const relabelled = { ...restarted, captureSource: 'turn_end' };
    expect(failure(expectReconcileParity(relabelled)).message).toBe('reconcile manifest digest mismatch');
  });

  it('rejects reconcile structural, outcome, captureSource, summary and digest defects identically', () => {
    const cases: Array<{ name: string; raw: unknown; code: string; message: string; expectedTurnId?: string }> = [
      { name: 'missing key', raw: mutatedReconcile(raw => { delete raw.outcome; }), code: 'MANIFEST_INVALID', message: 'ReconciledManifest missing key outcome' },
      { name: 'unexpected key', raw: mutatedReconcile(raw => { raw.extra = 1; }), code: 'MANIFEST_INVALID', message: 'ReconciledManifest has unexpected key extra' },
      { name: 'schemaVersion', raw: mutatedReconcile(raw => { raw.schemaVersion = 2; }), code: 'MANIFEST_INVALID', message: 'reconcile schemaVersion/kind/state invalid' },
      { name: 'kind', raw: mutatedReconcile(raw => { raw.kind = 'baseline'; }), code: 'MANIFEST_INVALID', message: 'reconcile schemaVersion/kind/state invalid' },
      { name: 'state', raw: mutatedReconcile(raw => { raw.state = 'DRAFT'; }), code: 'MANIFEST_INVALID', message: 'reconcile schemaVersion/kind/state invalid' },
      { name: 'turnId format', raw: mutatedReconcile(raw => { raw.turnId = '../escape'; }), code: 'TURN_ID_INVALID', message: 'turnId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' },
      { name: 'storage-slot turnId', raw: makeReconcile(), expectedTurnId: 'turn-other', code: 'TURN_MISMATCH', message: 'reconcile turnId does not match its storage slot' },
      { name: 'createdAt', raw: mutatedReconcile(raw => { raw.createdAt = 'not-a-date'; }), code: 'MANIFEST_INVALID', message: 'invalid createdAt' },
      { name: 'outcome', raw: mutatedReconcile(raw => { raw.outcome = 'paused'; }), code: 'MANIFEST_INVALID', message: 'invalid outcome' },
      { name: 'captureSource value', raw: mutatedReconcile(raw => { raw.captureSource = 'after_restart'; }), code: 'MANIFEST_INVALID', message: 'invalid captureSource' },
      { name: 'captureSource type', raw: mutatedReconcile(raw => { raw.captureSource = null; }), code: 'MANIFEST_INVALID', message: 'invalid captureSource' },
      { name: 'baselineDigest', raw: mutatedReconcile(raw => { raw.baselineDigest = 'not-hex'; }), code: 'MANIFEST_INVALID', message: 'invalid baselineDigest' },
      { name: 'empty rootPath', raw: mutatedReconcile(raw => { raw.rootPath = ''; }), code: 'MANIFEST_INVALID', message: 'invalid rootPath' },
      { name: 'relative rootPath', raw: mutatedReconcile(raw => { raw.rootPath = 'relative/ws'; }), code: 'MANIFEST_INVALID', message: 'invalid rootPath' },
      { name: 'rootIdentity', raw: mutatedReconcile(raw => { raw.rootIdentity = 'abc'; }), code: 'MANIFEST_INVALID', message: 'invalid rootIdentity' },
      { name: 'scopePolicy non-object', raw: mutatedReconcile(raw => { raw.scopePolicy = null; }), code: 'MANIFEST_INVALID', message: 'scopePolicy must be an object' },
      { name: 'scopePolicy partial', raw: mutatedReconcile(raw => { raw.scopePolicy = {}; }), code: 'MANIFEST_INVALID', message: 'scopePolicy is not in canonical normalized form' },
      { name: 'scopePolicy unknown key', raw: mutatedReconcile(raw => { raw.scopePolicy = { ...POLICY, extra: true }; }), code: 'MANIFEST_INVALID', message: 'scopePolicy is invalid' },
      { name: 'scopePolicyHash', raw: mutatedReconcile(raw => { raw.scopePolicyHash = 'f'.repeat(64); }), code: 'MANIFEST_INVALID', message: 'scopePolicyHash mismatch' },
      { name: 'changes type', raw: mutatedReconcile(raw => { raw.changes = {}; }), code: 'MANIFEST_INVALID', message: 'reconcile files/excluded/changes must be arrays' },
      { name: 'summary mismatch', raw: mutatedReconcile(raw => { raw.summary.added = 1; }), code: 'MANIFEST_INVALID', message: 'reconcile summary mismatch' },
      { name: 'summary non-object', raw: mutatedReconcile(raw => { raw.summary = []; }), code: 'MANIFEST_INVALID', message: 'reconcile summary mismatch' },
      { name: 'summary extra key', raw: mutatedReconcile(raw => { raw.summary.extra = 0; }), code: 'MANIFEST_INVALID', message: 'reconcile summary mismatch' },
      { name: 'digest tamper', raw: mutatedReconcile(raw => { raw.files[0].sha256 = '0'.repeat(64); }, false), code: 'MANIFEST_INVALID', message: 'reconcile manifest digest mismatch' },
    ];
    for (const c of cases) {
      const error = failure(expectReconcileParity(c.raw, c.expectedTurnId ?? TURN));
      expect(error.code, c.name).toBe(c.code);
      expect(error.message, c.name).toBe(c.message);
    }
  });

  it('rejects reconcile change invariant, uniqueness and ordering defects identically', () => {
    const cases: Array<{ name: string; raw: unknown; message: string }> = [
      { name: 'recoverable flag inconsistent', raw: mutatedReconcile(raw => { raw.changes[0].recoverable = false; }), message: 'recoverable flag inconsistent with status' },
      { name: 'ready status with non-ready flag', raw: mutatedReconcile(raw => { raw.changes[0].status = 'excluded'; }), message: 'recoverable flag inconsistent with status' },
      { name: 'ready with reason', raw: mutatedReconcile(raw => { raw.changes[0].reason = 'why'; }), message: 'ready change must have null reason' },
      { name: 'non-ready without reason', raw: mutatedReconcile(raw => { raw.changes[0].status = 'excluded'; raw.changes[0].recoverable = false; raw.changes[0].reason = null; }), message: 'non-ready change must carry a reason' },
      { name: 'empty non-ready reason', raw: mutatedReconcile(raw => { raw.changes[0].reason = ''; }), message: 'invalid change reason' },
      { name: 'sha/blob pair before', raw: mutatedReconcile(raw => { raw.changes[0].beforeSha256 = null; }), message: 'sha256 and blob refs must be null together' },
      { name: 'sha/blob pair after', raw: mutatedReconcile(raw => { raw.changes[0].afterSha256 = null; }), message: 'sha256 and blob refs must be null together' },
      { name: 'beforeBlob address', raw: mutatedReconcile(raw => { raw.changes[0].beforeBlob = 'c'.repeat(64); }), message: 'beforeBlob must equal beforeSha256 (CAS address)' },
      { name: 'afterBlob address', raw: mutatedReconcile(raw => { raw.changes[0].afterBlob = 'c'.repeat(64); }), message: 'afterBlob must equal afterSha256 (CAS address)' },
      { name: 'before size/sha presence', raw: mutatedReconcile(raw => { raw.changes[0].beforeSize = null; }), message: 'size and sha256 presence must match' },
      { name: 'after size/sha presence', raw: mutatedReconcile(raw => { raw.changes[0].afterSize = null; }), message: 'size and sha256 presence must match' },
      { name: 'uppercase beforeSha256', raw: mutatedReconcile(raw => { raw.changes[0].beforeSha256 = 'A'.repeat(64); }), message: 'invalid beforeSha256' },
      { name: 'negative beforeSize', raw: mutatedReconcile(raw => { raw.changes[0].beforeSize = -1; }), message: 'invalid beforeSize' },
      { name: 'negative beforeLines', raw: mutatedReconcile(raw => { raw.changes[0].beforeLines = -1; }), message: 'invalid beforeLines' },
      { name: 'added ready invariants', raw: mutatedReconcile(raw => { raw.changes[0].changeType = 'added'; }), message: 'added ready invariants broken' },
      { name: 'deleted ready invariants', raw: mutatedReconcile(raw => { raw.changes[1].afterSha256 = 'd'.repeat(64); raw.changes[1].afterBlob = 'd'.repeat(64); raw.changes[1].afterSize = 1; }), message: 'deleted ready invariants broken' },
      { name: 'modified ready invariants', raw: mutatedReconcile(raw => { raw.changes[0].afterSha256 = raw.changes[0].beforeSha256; raw.changes[0].afterBlob = raw.changes[0].beforeSha256; raw.changes[0].afterSize = raw.changes[0].beforeSize; }), message: 'modified ready invariants broken' },
      { name: 'fileId mismatch', raw: mutatedReconcile(raw => { raw.changes[0].fileId = 'b'.repeat(64); }), message: 'change fileId mismatch' },
      { name: 'invalid changeType', raw: mutatedReconcile(raw => { raw.changes[0].changeType = 'renamed'; }), message: 'invalid changeType' },
      { name: 'invalid change status', raw: mutatedReconcile(raw => { raw.changes[0].status = 'pending'; }), message: 'invalid change status' },
      { name: 'case-colliding changes', raw: mutatedReconcile(raw => {
        const clone = { ...raw.changes[1], pathKey: 'SRC/A.TXT' };
        clone.fileId = computeFileId(TURN, clone.pathKey);
        raw.changes.push(clone);
        raw.changes.sort((a: { pathKey: string }, b: { pathKey: string }) => (a.pathKey < b.pathKey ? -1 : 1));
      }), message: 'duplicate/case-colliding pathKey in changes' },
      { name: 'unsorted changes', raw: mutatedReconcile(raw => { raw.changes.reverse(); }), message: 'changes must be strictly sorted by pathKey' },
    ];
    for (const c of cases) {
      const error = failure(expectReconcileParity(c.raw));
      expect(error.code, c.name).toBe('MANIFEST_INVALID');
      expect(error.message, c.name).toBe(c.message);
    }
  });

  it('binds reconcile to baseline: digest, root identity/case, policy, change hashes and ready additions', () => {
    const baseline = makeBaseline();
    const reconcile = makeReconcile(baseline, 'restart_recovery');
    expect(capture(() => validateReconciledManifest(reconcile, TURN)).ok).toBe(true);
    expect(() => assertReconcileBoundToBaseline(baseline, reconcile)).not.toThrow();

    const wrongDigest = resealedReconcile(reconcile, raw => { raw.baselineDigest = 'f'.repeat(64); });
    expect(expectBindingFailure(baseline, wrongDigest).message).toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');

    const childRoot = resealedReconcile(reconcile, raw => { raw.rootPath = path.join(raw.rootPath as string, 'child'); });
    expect(expectBindingFailure(baseline, childRoot).message).toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');

    const upperRoot = resealedReconcile(reconcile, raw => { raw.rootPath = (raw.rootPath as string).toUpperCase(); });
    expect(capture(() => assertReconcileBoundToBaseline(baseline, upperRoot, { caseInsensitiveRootPaths: true })).ok).toBe(true);
    expect(expectBindingFailure(baseline, upperRoot, { caseInsensitiveRootPaths: false }).message)
      .toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');
    const hostDefault = capture(() => assertReconcileBoundToBaseline(baseline, upperRoot));
    if (process.platform === 'win32') expect(hostDefault.ok).toBe(true);
    else expect(failure(hostDefault).message).toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');

    const otherIdentity = resealedReconcile(reconcile, raw => { raw.rootIdentity = '9:9'; });
    expect(expectBindingFailure(baseline, otherIdentity).message).toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');

    const policy2 = resolveScopePolicy({ ...POLICY, maxFileBytes: 32 });
    const baseline2 = makeBaseline(policy2);
    const reconcile2 = resealedReconcile(makeReconcile(baseline2), raw => {
      raw.scopePolicy = POLICY;
      raw.scopePolicyHash = hashScopePolicy(POLICY);
    });
    expect(expectBindingFailure(baseline2, reconcile2).message).toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');

    const beforeMismatch = resealedReconcile(reconcile, raw => {
      raw.changes[0].beforeSha256 = 'b'.repeat(64);
      raw.changes[0].beforeBlob = 'b'.repeat(64);
    });
    expect(expectBindingFailure(baseline, beforeMismatch).message).toBe('change beforeSha256 disagrees with baseline manifest');

    const afterMismatch = resealedReconcile(reconcile, raw => {
      raw.changes[0].afterSha256 = 'd'.repeat(64);
      raw.changes[0].afterBlob = 'd'.repeat(64);
    });
    expect(expectBindingFailure(baseline, afterMismatch).message).toBe('change afterSha256 disagrees with turn-end manifest');

    const missingAdded = resealedReconcile(reconcile, raw => {
      raw.changes.push({
        fileId: computeFileId(TURN, 'new.txt'), pathKey: 'new.txt', changeType: 'added', status: 'ready',
        recoverable: true, reason: null,
        beforeSha256: null, beforeSize: null, beforeBlob: null,
        afterSha256: 'e'.repeat(64), afterSize: 3, afterBlob: 'e'.repeat(64),
        beforeLines: null, afterLines: 1, addedLines: 1, removedLines: 0,
      });
      raw.changes.sort((a: { pathKey: string }, b: { pathKey: string }) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0));
      raw.summary = computeChangeSummary(raw.changes as TurnChange[]);
    });
    expect(expectBindingFailure(baseline, missingAdded).message).toBe('ready added change missing from end manifest');

    const absentClaim = resealedReconcile(reconcile, raw => {
      raw.changes.push({
        fileId: computeFileId(TURN, 'new.txt'), pathKey: 'new.txt', changeType: 'added', status: 'unrecoverable',
        recoverable: false, reason: 'not captured',
        beforeSha256: 'c'.repeat(64), beforeSize: 1, beforeBlob: 'c'.repeat(64),
        afterSha256: null, afterSize: null, afterBlob: null,
        beforeLines: 1, afterLines: null, addedLines: null, removedLines: null,
      });
      raw.changes.sort((a: { pathKey: string }, b: { pathKey: string }) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0));
      raw.summary = computeChangeSummary(raw.changes as TurnChange[]);
    });
    expect(expectBindingFailure(baseline, absentClaim).message).toBe('change claims baseline hash for path absent from baseline');
  });
});

describe('manifestCodec: digest, fileId and summary rules stay identical', () => {
  it('uses the existing SHA-256, fileId, scopePolicy hash, canonical digest and summary algorithms', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const pathKey of ['a.txt', 'src/a.txt', 'src/中文 文件.tsx', '.gitignore']) {
      expect(computeFileId(TURN, pathKey)).toBe(storeComputeFileId(TURN, pathKey));
    }
    expect(computeFileId(TURN, 'src/a.txt')).toBe(sha256Hex('vscode-dsh-checkpoint-file-v1\0' + TURN + '\0src/a.txt'));
    expect(capture(() => computeFileId('bad turn', 'a.txt'))).toEqual(capture(() => storeComputeFileId('bad turn', 'a.txt')));
    expect(capture(() => computeFileId(TURN, '../escape'))).toEqual(capture(() => storeComputeFileId(TURN, '../escape')));
    expect(hashScopePolicy(POLICY)).toBe(storeHashScopePolicy(POLICY));
    const baseline = makeBaseline();
    expect(computeManifestDigest(baseline)).toBe(baseline.digest);
    const reconcile = makeReconcile(baseline, 'restart_recovery');
    expect(computeManifestDigest(reconcile)).toBe(reconcile.digest);
    expect(computeChangeSummary(reconcile.changes)).toEqual(reconcile.summary);
  });
});

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop() as string;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {});
  }
});

async function makeStoreFixture(): Promise<{ ws: string; storage: string; store: CheckpointStore }> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-manifest-codec-'));
  cleanups.push(parent);
  const ws = path.join(parent, 'ws');
  const storage = path.join(parent, 'private-storage');
  await fs.mkdir(ws, { recursive: true });
  const store = new CheckpointStore({ rootDir: storage });
  return { ws, storage, store };
}

async function writeTurnFixture(
  store: CheckpointStore,
  ws: string,
  turnId: string,
  captureSource: 'turn_end' | 'restart_recovery' = 'restart_recovery',
): Promise<void> {
  await fs.mkdir(path.join(ws, 'src'), { recursive: true });
  await fs.writeFile(path.join(ws, 'a.txt'), 'hello');
  await fs.writeFile(path.join(ws, 'src', 'a.txt'), 'world');
  await store.createBaseline({ workspaceRoot: ws, turnId });
  await fs.writeFile(path.join(ws, 'a.txt'), 'hello world');
  await store.reconcile({ workspaceRoot: ws, turnId, outcome: 'completed', captureSource });
}

describe('manifestCodec characterization against CheckpointStore on disk', () => {
  it('matches real store reads for modern and legacy reconcile manifests', async () => {
    const { ws, storage, store } = await makeStoreFixture();
    const turnId = 'turn-disk-valid';
    await writeTurnFixture(store, ws, turnId);
    const turnDir = path.join(storage, 'turns', turnId);
    const baselinePath = path.join(turnDir, BASELINE_MANIFEST_FILE);
    const reconcilePath = path.join(turnDir, RECONCILE_MANIFEST_FILE);
    const baselineText = await fs.readFile(baselinePath, 'utf8');
    const reconcileText = await fs.readFile(reconcilePath, 'utf8');

    const baseline = await store.loadBaseline(turnId);
    expect(decodeBaselineManifest(baselineText, turnId)).toEqual(baseline);
    expect(decodeBaselineManifest(Buffer.from(baselineText, 'utf8'), turnId)).toEqual(baseline);
    const reconcile = await store.loadReconcile(turnId);
    expect(reconcile.captureSource).toBe('restart_recovery');
    expect(decodeReconciledManifest(reconcileText, turnId)).toEqual(reconcile);

    const legacyBody = JSON.parse(reconcileText) as Record<string, any>;
    delete legacyBody.captureSource;
    delete legacyBody.digest;
    const legacyDigest = sha(canonicalJson(legacyBody));
    const legacyOnDisk = { ...legacyBody, digest: legacyDigest };
    await fs.writeFile(reconcilePath, JSON.stringify(legacyOnDisk, null, 2) + '\n');
    const legacyStore = await store.loadReconcile(turnId);
    const legacyCodec = decodeReconciledManifest(await fs.readFile(reconcilePath, 'utf8'), turnId);
    expect(legacyStore.captureSource).toBe('turn_end');
    expect(legacyStore.digest).toBe(legacyDigest);
    expect(legacyCodec).toEqual(legacyStore);

    const relabelled = { ...legacyOnDisk, captureSource: 'restart_recovery' };
    await fs.writeFile(reconcilePath, JSON.stringify(relabelled));
    const storeError = await captureAsync(() => store.loadReconcile(turnId));
    const codecError = capture(() => decodeReconciledManifest(JSON.stringify(relabelled), turnId));
    expect(codecError).toEqual(storeError);
    expect(failure(codecError).code).toBe('MANIFEST_INVALID');
    expect(failure(codecError).message).toBe('reconcile manifest digest mismatch');
  });

  it('matches real store read decisions for missing, corrupt and >64 KiB manifests', async () => {
    const { ws, storage, store } = await makeStoreFixture();
    const turnId = 'turn-disk-read';
    await writeTurnFixture(store, ws, turnId, 'turn_end');
    const turnDir = path.join(storage, 'turns', turnId);
    const baselinePath = path.join(turnDir, BASELINE_MANIFEST_FILE);
    const reconcilePath = path.join(turnDir, RECONCILE_MANIFEST_FILE);
    const baselineText = await fs.readFile(baselinePath, 'utf8');
    const reconcileText = await fs.readFile(reconcilePath, 'utf8');

    const missingBaselineStore = await captureAsync(() => store.loadBaseline('turn-disk-absent'));
    const missingBaselineCodec = capture(() => decodeBaselineManifest(null, 'turn-disk-absent'));
    expect(missingBaselineCodec).toEqual(missingBaselineStore);
    expect(failure(missingBaselineCodec).code).toBe('BASELINE_NOT_FOUND');

    const corrupt = '{broken';
    await fs.writeFile(baselinePath, corrupt);
    const corruptBaselineStore = await captureAsync(() => store.loadBaseline(turnId));
    const corruptBaselineCodec = capture(() => decodeBaselineManifest(corrupt, turnId));
    expect(corruptBaselineCodec).toEqual(corruptBaselineStore);
    expect(failure(corruptBaselineCodec).message).toBe('manifest is not valid JSON');
    await fs.writeFile(baselinePath, baselineText);

    await fs.writeFile(reconcilePath, corrupt);
    const corruptReconcileStore = await captureAsync(() => store.loadReconcile(turnId));
    const corruptReconcileCodec = capture(() => decodeReconciledManifest(corrupt, turnId));
    expect(corruptReconcileCodec).toEqual(corruptReconcileStore);
    expect(failure(corruptReconcileCodec).message).toBe('manifest is not valid JSON');

    await fs.rm(reconcilePath);
    const missingReconcileStore = await captureAsync(() => store.loadReconcile(turnId));
    const missingReconcileCodec = capture(() => decodeReconciledManifest(null, turnId));
    expect(missingReconcileCodec).toEqual(missingReconcileStore);
    expect(failure(missingReconcileCodec).code).toBe('RECONCILE_NOT_FOUND');

    const paddedBaseline = baselineText + ' '.repeat(70_000);
    expect(Buffer.byteLength(paddedBaseline, 'utf8')).toBeGreaterThan(64 * 1024);
    await fs.writeFile(baselinePath, paddedBaseline);
    const paddedBaselineStore = await store.loadBaseline(turnId);
    expect(decodeBaselineManifest(paddedBaseline, turnId)).toEqual(paddedBaselineStore);

    const paddedReconcile = reconcileText + ' '.repeat(70_000);
    await fs.writeFile(reconcilePath, paddedReconcile);
    const paddedReconcileStore = await store.loadReconcile(turnId);
    expect(decodeReconciledManifest(paddedReconcile, turnId)).toEqual(paddedReconcileStore);
  });

  it('matches real store TURN_MISMATCH decisions for resealed reconcile tampering', async () => {
    const { ws, storage, store } = await makeStoreFixture();
    const turnId = 'turn-disk-bind';
    await writeTurnFixture(store, ws, turnId, 'turn_end');
    const reconcilePath = path.join(storage, 'turns', turnId, RECONCILE_MANIFEST_FILE);
    const reconcileText = await fs.readFile(reconcilePath, 'utf8');
    const baseline = await store.loadBaseline(turnId);
    const raw = JSON.parse(reconcileText) as Record<string, any>;

    const swap = sealed({ ...raw, baselineDigest: 'f'.repeat(64) });
    await fs.writeFile(reconcilePath, JSON.stringify(swap));
    const swapStore = await captureAsync(() => store.loadReconcile(turnId));
    const swapDecoded = decodeReconciledManifest(JSON.stringify(swap), turnId);
    const swapCodec = capture(() => assertReconcileBoundToBaseline(baseline, swapDecoded));
    expect(swapCodec).toEqual(swapStore);
    expect(failure(swapCodec).code).toBe('TURN_MISMATCH');
    expect(failure(swapCodec).message).toBe('reconcile manifest is not bound to this baseline/root/scopePolicy');

    const changedRaw = JSON.parse(reconcileText) as Record<string, any>;
    const modified = changedRaw.changes.find((c: { pathKey: string }) => c.pathKey === 'a.txt');
    modified.afterSha256 = 'd'.repeat(64);
    modified.afterBlob = 'd'.repeat(64);
    const changed = sealed(changedRaw);
    await fs.writeFile(reconcilePath, JSON.stringify(changed));
    const changedStore = await captureAsync(() => store.loadReconcile(turnId));
    const changedDecoded = decodeReconciledManifest(JSON.stringify(changed), turnId);
    const changedCodec = capture(() => assertReconcileBoundToBaseline(baseline, changedDecoded));
    expect(changedCodec).toEqual(changedStore);
    expect(failure(changedCodec).code).toBe('TURN_MISMATCH');
    expect(failure(changedCodec).message).toBe('change afterSha256 disagrees with turn-end manifest');
  });
});
