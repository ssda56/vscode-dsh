import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointService } from '../src/extension/checkpoint/service.js';
import { createCheckpointStore, type CheckpointStore } from '../src/extension/checkpoint/store.js';
import { restoreFile, type RestoreHostStateAdapter } from '../src/extension/checkpoint/restore.js';
import { matchesAcceptedMarker, parseAcceptedMarker } from '../src/extension/checkpoint/storage/reviewMarker.js';
import type { BaselineManifest, ReconciledManifest, TurnChange } from '../src/extension/checkpoint/types.js';

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop() as string;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => undefined);
  }
});

interface MarkerFixture {
  parent: string;
  ws: string;
  storage: string;
  store: CheckpointStore;
  turnId: string;
  baseline: BaselineManifest;
  reconcile: ReconciledManifest;
  ready: TurnChange;
  marker: string;
}

async function makeFixture(turnId = 'turn-1'): Promise<MarkerFixture> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-accepted-marker-'));
  cleanups.push(parent);
  const ws = path.join(parent, 'ws');
  const storage = path.join(parent, 'private-storage');
  await fs.mkdir(ws, { recursive: true });
  const store = createCheckpointStore({ rootDir: storage });
  await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
  const baseline = await store.createBaseline({ workspaceRoot: ws, turnId });
  await fs.writeFile(path.join(ws, 'a.txt'), 'after\n');
  const reconcile = await store.reconcile({ workspaceRoot: ws, turnId });
  const ready = reconcile.changes.find(change => change.status === 'ready');
  if (!ready) throw new Error('fixture has no ready change');
  return { parent, ws, storage, store, turnId, baseline, reconcile, ready, marker: path.join(storage, 'turns', turnId, 'accepted.json') };
}

function markerJson(baseline: BaselineManifest, turnId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ turnId, baselineDigest: baseline.digest, acceptedAt: '2026-01-01T00:00:00.000Z', ...extra }, null, 2) + '\n';
}

async function removeMarker(fx: MarkerFixture): Promise<void> {
  const stat = await fs.lstat(fx.marker).catch(() => null);
  if (!stat) return;
  if (stat.isSymbolicLink()) await fs.unlink(fx.marker);
  else await fs.rm(fx.marker, { recursive: true, force: true });
}

async function writeMarker(fx: MarkerFixture, content: string | Buffer): Promise<void> {
  await removeMarker(fx);
  await fs.writeFile(fx.marker, content);
}

type CallFailure = { ok: false; code: string | undefined; message: string; causeKind: string };
type CallSuccess = { ok: true; value: boolean };

function describeFailure(error: unknown): CallFailure {
  const record = error && typeof error === 'object' ? error as { code?: unknown; cause?: unknown } : undefined;
  const cause = record?.cause;
  return {
    ok: false,
    code: typeof record?.code === 'string' ? record.code : undefined,
    message: error instanceof Error ? error.message : String(error),
    causeKind: cause instanceof SyntaxError ? 'SyntaxError' : cause === undefined ? 'none' : typeof cause,
  };
}

async function callService(fx: MarkerFixture): Promise<CallSuccess | CallFailure> {
  const service = new CheckpointService({ store: fx.store, workspaceRoot: fx.ws });
  const reader = service as unknown as {
    readAcceptedMarker(turnId: string, baseline: BaselineManifest): Promise<boolean>;
  };
  try {
    return { ok: true, value: await reader.readAcceptedMarker(fx.turnId, fx.baseline) };
  } catch (error) {
    return describeFailure(error);
  }
}

interface RestoreObservation {
  ok: boolean;
  status: string;
  issues: Array<{ code: string; message: string }>;
  restored: number;
}

async function callRestore(fx: MarkerFixture): Promise<RestoreObservation> {
  const hostState: RestoreHostStateAdapter = {
    getState: () => ({ activeTurnId: null, pendingReviewTurnId: fx.turnId }),
  };
  const result = await restoreFile(fx.store, {
    turnId: fx.turnId,
    fileId: fx.ready.fileId,
    sourceAck: { reconcileDigest: fx.reconcile.digest, fileIds: [fx.ready.fileId] },
    dirtyDocumentAdapter: { listDirtyPaths: () => [] },
    hostState,
  });
  return {
    ok: result.ok,
    status: result.status,
    issues: result.issues.map(issue => ({ code: issue.code, message: issue.message })),
    restored: result.buckets.restored.length,
  };
}

async function callDelete(fx: MarkerFixture, options: { force?: boolean } = {}): Promise<{ ok: true } | CallFailure> {
  try {
    await fx.store.deleteTurn(fx.turnId, options);
    return { ok: true };
  } catch (error) {
    return describeFailure(error);
  }
}

function turnDir(fx: MarkerFixture): string {
  return path.join(fx.storage, 'turns', fx.turnId);
}

describe('accepted marker read paths: frozen production differences', () => {
  it('accepts a canonical marker on all three paths, deleting only on non-forced store cleanup', async () => {
    const fx = await makeFixture();
    await writeMarker(fx, markerJson(fx.baseline, fx.turnId));

    expect(await callService(fx)).toEqual({ ok: true, value: true });
    expect(await callRestore(fx)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_ACCEPTED', message: 'turn review was already accepted; restore is refused' }],
      restored: 0,
    });
    expect(await callDelete(fx)).toEqual({ ok: true });
    expect(existsSync(turnDir(fx))).toBe(false);
  });

  it('keeps old accepted-marker shapes readable: no acceptedAt, extra fields, and unknown schemaVersion', async () => {
    const variants: Array<{ name: string; body: (fx: MarkerFixture) => string }> = [
      { name: 'without acceptedAt', body: fx => JSON.stringify({ turnId: fx.turnId, baselineDigest: fx.baseline.digest }) },
      {
        name: 'with extra fields and schemaVersion',
        body: fx => markerJson(fx.baseline, fx.turnId, { extra: true, schemaVersion: 2, rootIdentity: 'ignored' }),
      },
    ];
    for (const variant of variants) {
      const fx = await makeFixture();
      await writeMarker(fx, variant.body(fx));
      expect(await callService(fx), variant.name).toEqual({ ok: true, value: true });
      expect(await callRestore(fx), variant.name).toMatchObject({ ok: false, status: 'blocked', issues: [{ code: 'REVIEW_ACCEPTED' }] });
      expect(await callDelete(fx), variant.name).toEqual({ ok: true });
    }
  });

  it('accepts a valid marker exactly at 65536 bytes; a larger valid marker exposes the store size gap', async () => {
    const exact = await makeFixture();
    const exactText = markerJson(exact.baseline, exact.turnId);
    const exactBytes = Buffer.from(exactText + ' '.repeat(64 * 1024 - Buffer.byteLength(exactText)));
    expect(exactBytes.length).toBe(64 * 1024);
    await writeMarker(exact, exactBytes);
    expect(await callService(exact)).toEqual({ ok: true, value: true });
    expect(await callRestore(exact)).toMatchObject({ ok: false, status: 'blocked', issues: [{ code: 'REVIEW_ACCEPTED' }] });
    expect(await callDelete(exact)).toEqual({ ok: true });

    const oversize = await makeFixture();
    const oversizeText = markerJson(oversize.baseline, oversize.turnId);
    const oversizeBytes = Buffer.from(oversizeText + ' '.repeat(64 * 1024 + 1 - Buffer.byteLength(oversizeText)));
    expect(oversizeBytes.length).toBe(64 * 1024 + 1);
    await writeMarker(oversize, oversizeBytes);
    expect(await callService(oversize)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'review accepted marker is not a safe regular file',
      causeKind: 'none',
    });
    expect(await callRestore(oversize)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_STATE_INVALID', message: 'review marker is unexpectedly large' }],
      restored: 0,
    });
    expect(await callDelete(oversize)).toEqual({ ok: true });
    expect(existsSync(turnDir(oversize))).toBe(false);
  });

  it('missing marker: service reports pending, restore may proceed, non-forced delete refuses', async () => {
    const fx = await makeFixture();
    expect(await callService(fx)).toEqual({ ok: true, value: false });
    expect(await callRestore(fx)).toEqual({ ok: true, status: 'restored', issues: [], restored: 1 });
    expect(await callDelete(fx)).toEqual({
      ok: false,
      code: 'TURN_REVIEW_PENDING',
      message: `turn ${fx.turnId} baseline is unaccepted; call markAccepted or pass force to confirm loss`,
      causeKind: 'none',
    });
    expect(existsSync(turnDir(fx))).toBe(true);
  });

  it('corrupt JSON: service and store preserve SyntaxError causes with different messages; restore remaps and drops the cause', async () => {
    const fx = await makeFixture();
    await writeMarker(fx, '{not-json');
    expect(await callService(fx)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'review accepted marker is not valid JSON',
      causeKind: 'SyntaxError',
    });
    expect(await callRestore(fx)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_STATE_INVALID', message: 'review marker is not valid JSON' }],
      restored: 0,
    });
    expect(await callDelete(fx)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'manifest is not valid JSON',
      causeKind: 'SyntaxError',
    });
    expect(existsSync(turnDir(fx))).toBe(true);
  });

  it('wrong shape, wrong turnId, and wrong baseline digest fail closed on service/restore but are merely pending on delete', async () => {
    const shapes: Array<{ name: string; body: (fx: MarkerFixture) => string }> = [
      { name: 'top-level array', body: () => '[]' },
      { name: 'missing fields', body: fx => JSON.stringify({ turnId: fx.turnId }) },
      { name: 'non-string turnId', body: fx => JSON.stringify({ turnId: 7, baselineDigest: fx.baseline.digest }) },
      { name: 'wrong turnId', body: fx => markerJson(fx.baseline, 'other-turn') },
      { name: 'wrong baseline digest', body: fx => markerJson(fx.baseline, fx.turnId, { baselineDigest: '0'.repeat(64) }) },
    ];
    for (const shape of shapes) {
      const fx = await makeFixture();
      await writeMarker(fx, shape.body(fx));
      expect(await callService(fx), shape.name).toEqual({
        ok: false,
        code: 'MANIFEST_INVALID',
        message: 'review accepted marker is not bound to this turn and baseline',
        causeKind: 'none',
      });
      expect(await callRestore(fx), shape.name).toEqual({
        ok: false,
        status: 'blocked',
        issues: [{ code: 'REVIEW_STATE_INVALID', message: 'review marker is not bound to this turn and baseline' }],
        restored: 0,
      });
      expect(await callDelete(fx), shape.name).toEqual({
        ok: false,
        code: 'TURN_REVIEW_PENDING',
        message: `turn ${fx.turnId} baseline is unaccepted; call markAccepted or pass force to confirm loss`,
        causeKind: 'none',
      });
      expect(existsSync(turnDir(fx)), shape.name).toBe(true);
    }
  });

  it('hard-linked marker to valid JSON is accepted by all paths without an nlink check', async () => {
    const fx = await makeFixture();
    const external = path.join(fx.parent, 'external-marker.json');
    await fs.writeFile(external, markerJson(fx.baseline, fx.turnId));
    await fs.link(external, fx.marker);
    expect((await fs.lstat(fx.marker)).nlink).toBeGreaterThanOrEqual(2);

    expect(await callService(fx)).toEqual({ ok: true, value: true });
    expect(await callRestore(fx)).toMatchObject({ ok: false, status: 'blocked', issues: [{ code: 'REVIEW_ACCEPTED' }] });
    expect(await callDelete(fx)).toEqual({ ok: true });
    expect(existsSync(fx.marker)).toBe(false);
    expect(existsSync(external)).toBe(true);
  });

  it('marker-path symbolic link: service/restore reject it; store follows a file-link target or wraps a directory-link read', async () => {
    const fx = await makeFixture();
    await removeMarker(fx);
    const text = markerJson(fx.baseline, fx.turnId);
    const fileTarget = path.join(fx.parent, 'marker-target.json');
    await fs.writeFile(fileTarget, text);
    let fileLink = false;
    try {
      await fs.symlink(fileTarget, fx.marker, 'file');
      fileLink = true;
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
    }
    if (!fileLink) {
      const dirTarget = path.join(fx.parent, 'marker-target-dir');
      await fs.mkdir(dirTarget);
      await fs.writeFile(path.join(dirTarget, 'accepted.json'), text);
      await fs.symlink(dirTarget, fx.marker, process.platform === 'win32' ? 'junction' : 'dir');
    }
    expect((await fs.lstat(fx.marker)).isSymbolicLink()).toBe(true);
    expect(await callService(fx)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'review accepted marker is not a safe regular file',
      causeKind: 'none',
    });
    expect(await callRestore(fx)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_STATE_INVALID', message: 'review marker is not a regular file' }],
      restored: 0,
    });
    if (fileLink) {
      expect(await callDelete(fx)).toEqual({ ok: true });
      expect(existsSync(fileTarget)).toBe(true);
    } else {
      expect(await callDelete(fx)).toMatchObject({ ok: false, code: 'STORAGE_READ_FAILED', message: 'manifest read failed' });
      expect(existsSync(turnDir(fx))).toBe(true);
    }
  });

  it('directory marker: service and restore reject it; store wraps the read failure', async () => {
    const fx = await makeFixture();
    await removeMarker(fx);
    await fs.mkdir(fx.marker);
    expect(await callService(fx)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'review accepted marker is not a safe regular file',
      causeKind: 'none',
    });
    expect(await callRestore(fx)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_STATE_INVALID', message: 'review marker is not a regular file' }],
      restored: 0,
    });
    expect(await callDelete(fx)).toMatchObject({ ok: false, code: 'STORAGE_READ_FAILED', message: 'manifest read failed' });
    expect(existsSync(turnDir(fx))).toBe(true);
  });

  it('turn directory link: service/restore reject the directory type and store refuses cleanup unsafely', async () => {
    const fx = await makeFixture();
    await writeMarker(fx, markerJson(fx.baseline, fx.turnId));
    const actual = path.join(fx.storage, 'actual-turn');
    await fs.rename(turnDir(fx), actual);
    await fs.symlink(actual, turnDir(fx), process.platform === 'win32' ? 'junction' : 'dir');

    expect((await fs.lstat(turnDir(fx))).isSymbolicLink()).toBe(true);
    expect(await callService(fx)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'checkpoint turn directory is not a real directory',
      causeKind: 'none',
    });
    expect(await callRestore(fx)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_STATE_INVALID', message: 'checkpoint turn directory is not a real directory' }],
      restored: 0,
    });
    expect(await callDelete(fx)).toEqual({
      ok: false,
      code: 'CLEANUP_UNSAFE',
      message: `refusing to delete non-directory or symlink turn path: ${turnDir(fx)}`,
      causeKind: 'none',
    });
    expect(existsSync(path.join(actual, 'accepted.json'))).toBe(true);
  });

  it('turns-root link inside the store: service/restore reject realpath drift while non-forced delete follows and removes the turn', async () => {
    const fx = await makeFixture();
    await writeMarker(fx, markerJson(fx.baseline, fx.turnId));
    const turns = path.join(fx.storage, 'turns');
    const actualTurns = path.join(fx.storage, 'actual-turns');
    await fs.rename(turns, actualTurns);
    await fs.symlink(actualTurns, turns, process.platform === 'win32' ? 'junction' : 'dir');

    expect((await fs.lstat(turns)).isSymbolicLink()).toBe(true);
    expect(await callService(fx)).toEqual({
      ok: false,
      code: 'MANIFEST_INVALID',
      message: 'checkpoint turn directory escaped the store',
      causeKind: 'none',
    });
    expect(await callRestore(fx)).toEqual({
      ok: false,
      status: 'blocked',
      issues: [{ code: 'REVIEW_STATE_INVALID', message: 'checkpoint turn directory escaped the store' }],
      restored: 0,
    });
    expect(await callDelete(fx)).toEqual({ ok: true });
    expect(existsSync(path.join(actualTurns, fx.turnId))).toBe(false);
    expect((await fs.lstat(turns)).isSymbolicLink()).toBe(true);
  });

  it('force delete skips marker validation entirely, including corrupt JSON', async () => {
    const fx = await makeFixture();
    await writeMarker(fx, '{not-json');
    expect(await callDelete(fx, { force: true })).toEqual({ ok: true });
    expect(existsSync(turnDir(fx))).toBe(false);
  });
});

describe('accepted marker read-only core', () => {
  const binding = { turnId: 'turn-1', baselineDigest: 'a'.repeat(64) };

  function bytesOf(value: unknown): Buffer {
    return Buffer.from(JSON.stringify(value), 'utf8');
  }

  it('parses explicit UTF-8 bytes and returns only the matched binding', () => {
    const bytes = bytesOf({
      ...binding,
      acceptedAt: '2026-01-01T00:00:00.000Z',
      state: 'UNSENT',
      schemaVersion: 99,
      extra: { nested: true },
    });
    expect(parseAcceptedMarker(bytes, binding)).toEqual({ ok: true, marker: binding });
  });

  it('returns a typed invalid-json error while preserving the SyntaxError cause', () => {
    const result = parseAcceptedMarker(Buffer.from('{not-json', 'utf8'), binding);
    expect(result).toMatchObject({ ok: false, kind: 'invalid-json' });
    if (!result.ok && result.kind === 'invalid-json') {
      expect(result.cause).toBeInstanceOf(SyntaxError);
    } else {
      throw new Error('expected invalid-json');
    }
  });

  it('keeps the existing UTF-8 byte semantics: BOM and invalid bytes do not parse', () => {
    const json = Buffer.from(JSON.stringify(binding), 'utf8');
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json]);
    expect(parseAcceptedMarker(withBom, binding)).toMatchObject({ ok: false, kind: 'invalid-json' });
    expect(parseAcceptedMarker(Buffer.from([0xff]), binding)).toMatchObject({ ok: false, kind: 'invalid-json' });
    const invalidUtf8 = Buffer.concat([Buffer.from('{"turnId":"'), Buffer.from([0xff]), Buffer.from('","baselineDigest":"' + binding.baselineDigest + '"}')]);
    // U+FFFD inside a JSON string is valid JSON; it can only fail the exact binding check.
    expect(parseAcceptedMarker(invalidUtf8, binding)).toEqual({ ok: false, kind: 'not-bound' });
  });

  it('returns not-bound for non-objects, missing/wrong-typed fields, and identity or digest mismatches', () => {
    const cases: unknown[] = [
      null,
      [],
      'turn-1',
      42,
      {},
      { turnId: binding.turnId },
      { baselineDigest: binding.baselineDigest },
      { turnId: 7, baselineDigest: binding.baselineDigest },
      { turnId: binding.turnId, baselineDigest: 42 },
      { turnId: 'other-turn', baselineDigest: binding.baselineDigest },
      { turnId: binding.turnId, baselineDigest: 'b'.repeat(64) },
    ];
    for (const value of cases) {
      expect(parseAcceptedMarker(bytesOf(value), binding), JSON.stringify(value)).toEqual({ ok: false, kind: 'not-bound' });
    }
  });

  it('matches only the common plain-object binding rule and ignores additional fields', () => {
    expect(matchesAcceptedMarker({ ...binding, acceptedAt: 'ignored', extra: true }, binding)).toBe(true);
    for (const value of [null, [], {}, { turnId: binding.turnId }, { turnId: 'other', baselineDigest: binding.baselineDigest }, { turnId: binding.turnId, baselineDigest: 'b'.repeat(64) }]) {
      expect(matchesAcceptedMarker(value, binding)).toBe(false);
    }
  });

  it('imposes no byte limit, schema version, or acceptedAt rule of its own', () => {
    const minimal = Buffer.from(JSON.stringify(binding), 'utf8');
    const padded = Buffer.concat([minimal, Buffer.alloc(64 * 1024 + 1 - minimal.length, 0x20)]);
    expect(padded.length).toBe(64 * 1024 + 1);
    expect(parseAcceptedMarker(padded, binding)).toEqual({ ok: true, marker: binding });
    expect(parseAcceptedMarker(bytesOf({ ...binding, schemaVersion: -1, acceptedAt: 0 }), binding)).toEqual({ ok: true, marker: binding });
  });
});
