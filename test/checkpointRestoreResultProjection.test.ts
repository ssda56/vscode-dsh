import { describe, expect, it } from 'vitest';
import type { CheckpointRestoreResultView } from '../src/shared/messages.js';
import type {
  RestoreBucket, RestoreItemResult, RestoreResult,
} from '../src/extension/checkpoint/restore.js';
import { mapRestoreResult } from '../src/extension/checkpoint/coordinator/restoreResultProjection.js';

const BUCKETS = ['restored', 'failed', 'skipped', 'kept'] as const;

function item(
  bucket: RestoreBucket,
  index: number,
  overrides: Partial<RestoreItemResult> = {},
): RestoreItemResult {
  return {
    fileId: `${bucket}-${index}`,
    pathKey: `src/${bucket}-${index}.ts`,
    changeType: 'modified',
    status: 'ready',
    bucket,
    code: null,
    message: `${bucket} item ${index}`,
    ...overrides,
  };
}

function resultWith(overrides: Partial<RestoreResult> = {}): RestoreResult {
  return {
    ok: true,
    mode: 'file',
    status: 'nothing_to_restore',
    turnId: 'turn-1',
    baselineDigest: null,
    reconcileDigest: null,
    buckets: { restored: [], failed: [], skipped: [], kept: [] },
    issues: [],
    snapshotRetained: true,
    ...overrides,
  };
}

function mixedResult(): RestoreResult {
  return {
    ok: false,
    mode: 'turn',
    status: 'partially_restored',
    turnId: 'turn-mixed',
    baselineDigest: 'baseline-digest-must-not-leak',
    reconcileDigest: 'reconcile-digest-must-not-leak',
    buckets: {
      restored: [item('restored', 0, {
        fileId: 'file-restored', pathKey: 'src/restored.ts', message: 'Restored src/restored.ts',
      })],
      failed: [item('failed', 0, {
        fileId: 'file-failed', pathKey: 'src/failed.ts', changeType: 'added',
        code: 'EXECUTION_FAILED', message: 'Failed to replace target',
      })],
      skipped: [item('skipped', 0, {
        fileId: 'file-skipped', pathKey: 'src/skipped.ts', changeType: 'deleted',
        code: 'STOPPED_AFTER_FAILURE', message: 'Skipped after earlier failure',
      })],
      kept: [item('kept', 0, {
        fileId: 'file-kept', pathKey: 'src/kept.ts', changeType: 'added', status: 'excluded',
        code: 'NOT_SELECTED', message: 'Not selected for restore',
      })],
    },
    issues: [
      { code: 'EXECUTION_FAILED', message: 'Failed\n  to replace target', fileId: 'file-failed', pathKey: 'src/failed.ts' },
      { code: 'NOT_SELECTED', message: 'Not selected' },
      { code: 'EXCLUDED_NOT_RESTORABLE', message: 'Excluded\t file', pathKey: 'src/kept.ts' },
      { code: 'PREFLIGHT_BLOCKED', message: 'FileId only', fileId: 'file-only' },
    ],
    snapshotRetained: true,
  };
}

describe('mapRestoreResult', () => {
  it.each([
    { bucket: 'restored', ok: true, status: 'restored', code: null },
    { bucket: 'failed', ok: false, status: 'failed', code: 'EXECUTION_FAILED' },
    { bucket: 'skipped', ok: false, status: 'blocked', code: 'PREFLIGHT_BLOCKED' },
    { bucket: 'kept', ok: true, status: 'nothing_to_restore', code: 'NOT_SELECTED' },
  ] as const)('projects a single $bucket item without moving it or changing counts', ({ bucket, ok, status, code }) => {
    const entry = item(bucket, 0, { code });
    const result = resultWith({
      ok, status, turnId: `turn-${bucket}`,
      buckets: {
        restored: bucket === 'restored' ? [entry] : [],
        failed: bucket === 'failed' ? [entry] : [],
        skipped: bucket === 'skipped' ? [entry] : [],
        kept: bucket === 'kept' ? [entry] : [],
      },
    });
    const view = mapRestoreResult(result, `op-${bucket}`);
    const projected = {
      fileId: `${bucket}-0`, pathKey: `src/${bucket}-0.ts`, changeType: 'modified' as const,
      bucket, code, message: `${bucket} item 0`,
    };
    const expected = {
      operationId: `op-${bucket}`,
      mode: 'file',
      status,
      ok,
      turnId: `turn-${bucket}`,
      buckets: {
        restored: bucket === 'restored' ? [projected] : [],
        failed: bucket === 'failed' ? [projected] : [],
        skipped: bucket === 'skipped' ? [projected] : [],
        kept: bucket === 'kept' ? [projected] : [],
      },
      counts: {
        restored: bucket === 'restored' ? 1 : 0,
        failed: bucket === 'failed' ? 1 : 0,
        skipped: bucket === 'skipped' ? 1 : 0,
        kept: bucket === 'kept' ? 1 : 0,
      },
      issues: [],
    } satisfies CheckpointRestoreResultView;
    expect(view).toStrictEqual(expected);
  });

  it('maps a mixed result with four buckets and exact DTO shape while dropping internal fields', () => {
    const view = mapRestoreResult(mixedResult(), 'op-mixed');
    const expected: CheckpointRestoreResultView = {
      operationId: 'op-mixed',
      mode: 'turn',
      status: 'partially_restored',
      ok: false,
      turnId: 'turn-mixed',
      buckets: {
        restored: [{
          fileId: 'file-restored', pathKey: 'src/restored.ts', changeType: 'modified',
          bucket: 'restored', code: null, message: 'Restored src/restored.ts',
        }],
        failed: [{
          fileId: 'file-failed', pathKey: 'src/failed.ts', changeType: 'added',
          bucket: 'failed', code: 'EXECUTION_FAILED', message: 'Failed to replace target',
        }],
        skipped: [{
          fileId: 'file-skipped', pathKey: 'src/skipped.ts', changeType: 'deleted',
          bucket: 'skipped', code: 'STOPPED_AFTER_FAILURE', message: 'Skipped after earlier failure',
        }],
        kept: [{
          fileId: 'file-kept', pathKey: 'src/kept.ts', changeType: 'added',
          bucket: 'kept', code: 'NOT_SELECTED', message: 'Not selected for restore',
        }],
      },
      counts: { restored: 1, failed: 1, skipped: 1, kept: 1 },
      issues: [
        { code: 'EXECUTION_FAILED', message: 'Failed to replace target', fileId: 'file-failed', pathKey: 'src/failed.ts' },
        { code: 'NOT_SELECTED', message: 'Not selected' },
        { code: 'EXCLUDED_NOT_RESTORABLE', message: 'Excluded file', pathKey: 'src/kept.ts' },
        { code: 'PREFLIGHT_BLOCKED', message: 'FileId only', fileId: 'file-only' },
      ],
    };
    expect(view).toStrictEqual(expected);
    expect(Object.keys(view)).toEqual(['operationId', 'mode', 'status', 'ok', 'turnId', 'buckets', 'counts', 'issues']);
    expect(Object.keys(view.buckets)).toEqual(['restored', 'failed', 'skipped', 'kept']);
    expect(Object.keys(view.counts)).toEqual(['restored', 'failed', 'skipped', 'kept']);
    for (const bucket of BUCKETS) {
      expect(Object.keys(view.buckets[bucket][0]!)).toEqual(['fileId', 'pathKey', 'changeType', 'bucket', 'code', 'message']);
      expect(view.buckets[bucket][0]).not.toHaveProperty('status');
    }
    expect(Object.keys(view.issues[0]!)).toEqual(['code', 'message', 'fileId', 'pathKey']);
    expect(Object.keys(view.issues[1]!)).toEqual(['code', 'message']);
    expect(Object.keys(view.issues[2]!)).toEqual(['code', 'message', 'pathKey']);
    expect(Object.keys(view.issues[3]!)).toEqual(['code', 'message', 'fileId']);
    for (const key of ['baselineDigest', 'reconcileDigest', 'snapshotRetained']) expect(view).not.toHaveProperty(key);
    expect(JSON.stringify(view)).not.toContain('baseline-digest-must-not-leak');
    expect(JSON.stringify(view)).not.toContain('reconcile-digest-must-not-leak');
  });

  it('caps each bucket at 1024 entries while counts keep the full input lengths', () => {
    const result = resultWith({
      ok: false,
      status: 'partially_restored',
      buckets: {
        restored: Array.from({ length: 1025 }, (_, i) => item('restored', i)),
        failed: Array.from({ length: 1025 }, (_, i) => item('failed', i)),
        skipped: Array.from({ length: 1025 }, (_, i) => item('skipped', i)),
        kept: Array.from({ length: 1025 }, (_, i) => item('kept', i)),
      },
    });
    const view = mapRestoreResult(result, 'op-bucket-cap');
    for (const bucket of BUCKETS) {
      expect(view.buckets[bucket]).toHaveLength(1024);
      expect(view.counts[bucket]).toBe(1025);
      expect(view.buckets[bucket][0]!.fileId).toBe(`${bucket}-0`);
      expect(view.buckets[bucket][1023]!.fileId).toBe(`${bucket}-1023`);
      expect(view.buckets[bucket][1023]!.message).toBe(`${bucket} item 1023`);
      expect(view.buckets[bucket].map(entry => entry.fileId)).toEqual(
        result.buckets[bucket].slice(0, 1024).map(entry => entry.fileId),
      );
      expect(view.buckets[bucket].map(entry => entry.fileId)).not.toContain(`${bucket}-1024`);
    }
  });

  it('caps issues at 64 entries and preserves their order', () => {
    const result = resultWith({
      issues: Array.from({ length: 65 }, (_, i) => ({
        code: 'NOT_SELECTED' as const, message: `issue ${i}`, fileId: `issue-file-${i}`,
      })),
    });
    const view = mapRestoreResult(result, 'op-issue-cap');
    expect(view.issues).toHaveLength(64);
    expect(view.issues[0]).toStrictEqual({ code: 'NOT_SELECTED', message: 'issue 0', fileId: 'issue-file-0' });
    expect(view.issues[63]).toStrictEqual({ code: 'NOT_SELECTED', message: 'issue 63', fileId: 'issue-file-63' });
    expect(view.issues[64]).toBeUndefined();
  });

  it('maps empty results for nothing_to_restore and blocked without inventing items or rewriting status', () => {
    for (const fixture of [
      { status: 'nothing_to_restore' as const, mode: 'file' as const, ok: true, turnId: 'turn-nothing' },
      { status: 'blocked' as const, mode: 'turn' as const, ok: false, turnId: 'turn-blocked' },
    ]) {
      const view = mapRestoreResult(resultWith(fixture), 'op-empty');
      expect(view).toStrictEqual({
        operationId: 'op-empty',
        mode: fixture.mode,
        status: fixture.status,
        ok: fixture.ok,
        turnId: fixture.turnId,
        buckets: { restored: [], failed: [], skipped: [], kept: [] },
        counts: { restored: 0, failed: 0, skipped: 0, kept: 0 },
        issues: [],
      });
    }
  });

  it('echoes operationId verbatim, passes top-level fields through, and ignores extra revision fields', () => {
    const result = resultWith({
      ok: true, mode: 'file', status: 'failed', turnId: 'turn-pass-through',
      buckets: { restored: [], failed: [item('failed', 0, { code: 'EXECUTION_FAILED' })], skipped: [], kept: [] },
    });
    const withExtraRevision = { ...result, revision: 17 } as RestoreResult & { revision: number };
    const first = mapRestoreResult(withExtraRevision, '  op/恢复-42  ');
    const second = mapRestoreResult(withExtraRevision, 'op-other');
    expect(first.operationId).toBe('  op/恢复-42  ');
    expect(first.mode).toBe('file');
    expect(first.status).toBe('failed');
    expect(first.ok).toBe(true);
    expect(first.turnId).toBe('turn-pass-through');
    expect(Object.keys(first)).not.toContain('revision');
    expect(first).not.toHaveProperty('revision');
    expect(second).toStrictEqual({ ...first, operationId: 'op-other' });
  });

  it('normalizes and truncates failed and issue messages without adding credential redaction', () => {
    const exactly300 = 'a'.repeat(300);
    const over300 = 'b'.repeat(301);
    const over300Projected = 'b'.repeat(299) + '…';
    const noisy = '  Failed\u0000\u001f\t\n  step\u007f\u009f one  ';
    const credentialLike = '  Failed: Bearer sk-live-abcdef123456 api_key=super-secret  ';
    const blank = ' \u0000\n\t ';
    const result = resultWith({
      ok: false, mode: 'turn', status: 'failed', turnId: 'turn-errors',
      buckets: {
        restored: [item('restored', 0, { message: exactly300 })],
        failed: [item('failed', 0, { code: 'EXECUTION_FAILED', message: over300 })],
        skipped: [item('skipped', 0, { code: 'STOPPED_AFTER_FAILURE', message: noisy })],
        kept: [item('kept', 0, { status: 'excluded', code: 'NOT_SELECTED', message: credentialLike })],
      },
      issues: [
        { code: 'EXECUTION_FAILED', message: over300 },
        { code: 'PREFLIGHT_BLOCKED', message: noisy },
        { code: 'NOT_SELECTED', message: blank },
      ],
    });
    const view = mapRestoreResult(result, 'op-errors');
    expect(view.buckets.restored[0]!.message).toBe(exactly300);
    expect(view.buckets.restored[0]!.message).toHaveLength(300);
    expect(view.buckets.failed[0]!.message).toBe(over300Projected);
    expect(view.buckets.failed[0]!.message).toHaveLength(300);
    expect(view.buckets.skipped[0]!.message).toBe('Failed step one');
    expect(view.buckets.kept[0]!.message).toBe('Failed: Bearer sk-live-abcdef123456 api_key=super-secret');
    expect(view.issues[0]!.message).toBe(over300Projected);
    expect(view.issues[1]!.message).toBe('Failed step one');
    expect(view.issues[2]!.message).toBe('');
  });

  it('counts the message bound in UTF-16 code units', () => {
    const exactly300Units = '\u{1F600}'.repeat(150);
    const over300Units = '\u{1F600}'.repeat(151);
    const result = resultWith({
      buckets: {
        restored: [],
        failed: [
          item('failed', 0, { code: 'EXECUTION_FAILED', message: exactly300Units }),
          item('failed', 1, { code: 'EXECUTION_FAILED', message: over300Units }),
        ],
        skipped: [], kept: [],
      },
    });
    const view = mapRestoreResult(result, 'op-utf16');
    expect(view.buckets.failed[0]!.message).toBe(exactly300Units);
    expect(view.buckets.failed[1]!.message).toBe('\u{1F600}'.repeat(149) + '\uD83D…');
    expect(view.buckets.failed[1]!.message).toHaveLength(300);
  });

  it('returns fresh DTO arrays and objects without mutating a deeply frozen input', () => {
    const result = mixedResult();
    const before = JSON.parse(JSON.stringify(result)) as RestoreResult;
    for (const bucket of BUCKETS) {
      for (const entry of result.buckets[bucket]) Object.freeze(entry);
      Object.freeze(result.buckets[bucket]);
    }
    for (const issue of result.issues) Object.freeze(issue);
    Object.freeze(result.issues);
    Object.freeze(result.buckets);
    Object.freeze(result);

    const view = mapRestoreResult(result, 'op-fresh');
    expect(result).toStrictEqual(before);
    expect(view).not.toBe(result);
    expect(view.buckets).not.toBe(result.buckets);
    for (const bucket of BUCKETS) {
      expect(view.buckets[bucket]).not.toBe(result.buckets[bucket]);
      for (let i = 0; i < view.buckets[bucket].length; i++) {
        expect(view.buckets[bucket][i]).not.toBe(result.buckets[bucket][i]);
      }
    }
    expect(view.issues).not.toBe(result.issues);
    for (let i = 0; i < view.issues.length; i++) expect(view.issues[i]).not.toBe(result.issues[i]);
  });
});
