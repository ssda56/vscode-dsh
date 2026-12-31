import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  CheckpointStore,
  PROMPT_STATE_FILE,
  computeFileId,
  createCheckpointStore,
  findTurnChange,
} from '../src/extension/checkpoint/store.js';
import {
  CheckpointError,
  type BaselineManifest,
  type StoreHooks,
} from '../src/extension/checkpoint/types.js';
import {
  cleanupCheckpointStoreFixtures,
  makeFixture,
  makeRaceGate,
  reseal,
} from './checkpointStoreFixtures.js';

afterEach(cleanupCheckpointStoreFixtures);

describe('CheckpointStore COMMITTED interruption, storage/space failures and tamper rejection', () => {
  it('interruption before atomic rename leaves NO COMMITTED baseline and can be cleanly retried', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'important bytes');
    const hooks: StoreHooks = {
      beforeManifestCommit: (kind) => {
        if (kind === 'baseline') throw new Error('simulated power loss right before COMMITTED rename');
      },
    };
    const failing = new CheckpointStore({ rootDir: storage, storeHooks: hooks });
    await expect(failing.createBaseline({ workspaceRoot: ws, turnId: 't-crash' })).rejects.toBeInstanceOf(CheckpointError);

    // Fresh store instance (process restart): no committed baseline visible despite CAS blobs written.
    const restarted = createCheckpointStore({ rootDir: storage });
    await expect(restarted.loadBaseline('t-crash')).rejects.toMatchObject({ code: 'BASELINE_NOT_FOUND' });
    const turnDir = path.join(storage, 'turns', 't-crash');
    expect(existsSync(path.join(turnDir, 'baseline.json'))).toBe(false);
    if (existsSync(turnDir)) expect(await fs.readdir(turnDir)).toEqual([]); // no orphan .tmp

    // Retry succeeds cleanly.
    const ok = await restarted.createBaseline({ workspaceRoot: ws, turnId: 't-crash' });
    expect(ok.state).toBe('COMMITTED');
  });

  it('interrupted reconcile commit never corrupts baseline; post-COMMITTED interruption reconciles as interrupted', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'f.txt'), 'before');
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId: 't-int' });

    // Simulate process crash after baseline COMMITTED before reconcile: new instance sees valid baseline, no reconcile.
    const afterRestart = createCheckpointStore({ rootDir: storage });
    const loadedTurn = await afterRestart.loadTurn('t-int');
    expect(loadedTurn.baseline.digest).toBe(baseline.digest);
    expect(loadedTurn.reconcile).toBeNull();
    await fs.writeFile(path.join(ws, 'f.txt'), 'after-crash-write');

    const failingReconcile = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: kind => { if (kind === 'reconcile') throw new Error('crash before reconcile rename'); } },
    });
    await expect(failingReconcile.reconcile({ workspaceRoot: ws, turnId: 't-int', outcome: 'interrupted' })).rejects.toBeInstanceOf(CheckpointError);
    await expect(afterRestart.loadReconcile('t-int')).rejects.toMatchObject({ code: 'RECONCILE_NOT_FOUND' });
    expect((await afterRestart.loadBaseline('t-int')).digest).toBe(baseline.digest);

    const sealed = await afterRestart.reconcile({ workspaceRoot: ws, turnId: 't-int', outcome: 'interrupted' });
    expect(sealed.outcome).toBe('interrupted');
    expect(sealed.changes.find(c => c.pathKey === 'f.txt')?.changeType).toBe('modified');
    await afterRestart.verifyTurnBlobs('t-int');
  });

  it('publishes baseline and reconcile exclusively: concurrent stores have one winner and one *_EXISTS', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'race.txt'), 'version one\n');
    const turnId = 'race-turn';
    const turnDir = path.join(storage, 'turns', turnId);

    const baselineGate = makeRaceGate(2);
    const baselineStoreA = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: kind => kind === 'baseline' ? baselineGate.wait() : undefined },
    });
    const baselineStoreB = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: kind => kind === 'baseline' ? baselineGate.wait() : undefined },
    });
    const baselineResults = await Promise.allSettled([
      baselineStoreA.createBaseline({ workspaceRoot: ws, turnId, now: () => 1_700_000_000_000 }),
      baselineStoreB.createBaseline({ workspaceRoot: ws, turnId, now: () => 1_700_000_000_001 }),
    ]);
    const baselineWinners = baselineResults.filter((r): r is PromiseFulfilledResult<BaselineManifest> => r.status === 'fulfilled');
    const baselineLosers = baselineResults.filter(r => r.status === 'rejected');
    expect(baselineWinners).toHaveLength(1);
    expect(baselineLosers).toHaveLength(1);
    expect(baselineLosers[0]!.reason).toMatchObject({ code: 'BASELINE_EXISTS' });
    // The winner's sealed bytes are the ones left on disk; the loser never rename-overwrote them.
    const sealedBaseline = await store.loadBaseline(turnId);
    expect(sealedBaseline.digest).toBe(baselineWinners[0]!.value.digest);
    expect(sealedBaseline.createdAt).toBe(baselineWinners[0]!.value.createdAt);
    expect((await fs.readdir(turnDir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);

    await fs.writeFile(path.join(ws, 'race.txt'), 'version two\n');
    const reconcileGate = makeRaceGate(2);
    const reconcileStoreA = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: kind => kind === 'reconcile' ? reconcileGate.wait() : undefined },
    });
    const reconcileStoreB = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: kind => kind === 'reconcile' ? reconcileGate.wait() : undefined },
    });
    const reconcileResults = await Promise.allSettled([
      reconcileStoreA.reconcile({ workspaceRoot: ws, turnId, now: () => 1_700_000_000_002 }),
      reconcileStoreB.reconcile({ workspaceRoot: ws, turnId, now: () => 1_700_000_000_003 }),
    ]);
    const reconcileWinners = reconcileResults.filter(r => r.status === 'fulfilled');
    const reconcileLosers = reconcileResults.filter(r => r.status === 'rejected');
    expect(reconcileWinners).toHaveLength(1);
    expect(reconcileLosers).toHaveLength(1);
    expect(reconcileLosers[0]!.reason).toMatchObject({ code: 'RECONCILE_EXISTS' });
    const winnerResult = reconcileResults.find(r => r.status === 'fulfilled');
    if (!winnerResult || winnerResult.status !== 'fulfilled') throw new Error('missing reconcile winner');
    const sealedReconcile = await store.loadReconcile(turnId);
    expect(sealedReconcile.digest).toBe(winnerResult.value.digest);
    expect(sealedReconcile.createdAt).toBe(winnerResult.value.createdAt);
    expect((await fs.readdir(turnDir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE, 'reconcile.json']);
    await store.verifyTurnBlobs(turnId);
  });

  it('reports afterManifestCommit failures as committed post-commit errors, never as uncommitted manifests', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'f.txt'), 'before\n');
    const turnId = 'post-commit-hook';
    const turnDir = path.join(storage, 'turns', turnId);
    const failing = new CheckpointStore({
      rootDir: storage,
      storeHooks: {
        afterManifestCommit: kind => { throw new Error(`after-${kind}-failed`); },
      },
    });

    const baselineError = await failing.createBaseline({ workspaceRoot: ws, turnId }).catch(error => error);
    expect(baselineError).toMatchObject({ code: 'POST_COMMIT_HOOK_FAILED', committed: true });
    expect(baselineError.message).toContain('COMMITTED');
    expect(baselineError.message).toContain('after-baseline-failed');
    expect(existsSync(path.join(turnDir, 'baseline.json'))).toBe(true);
    const restarted = createCheckpointStore({ rootDir: storage });
    const baseline = await restarted.loadBaseline(turnId);
    expect(baseline.state).toBe('COMMITTED');
    await expect(restarted.createBaseline({ workspaceRoot: ws, turnId })).rejects.toMatchObject({ code: 'BASELINE_EXISTS' });

    await fs.writeFile(path.join(ws, 'f.txt'), 'after\n');
    const reconcileError = await failing.reconcile({ workspaceRoot: ws, turnId }).catch(error => error);
    expect(reconcileError).toMatchObject({ code: 'POST_COMMIT_HOOK_FAILED', committed: true });
    expect(reconcileError.message).toContain('COMMITTED');
    expect(reconcileError.message).toContain('after-reconcile-failed');
    const rec = await restarted.loadReconcile(turnId);
    expect(rec.changes.find(c => c.pathKey === 'f.txt')).toMatchObject({ changeType: 'modified', status: 'ready' });
    await expect(restarted.reconcile({ workspaceRoot: ws, turnId })).rejects.toMatchObject({ code: 'RECONCILE_EXISTS' });
  });

  it('fails closed on ENOSPC/space budget, EACCES write errors and scan budget exhaustion', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'twenty bytes payload!!');

    // Simulated statfs disk full
    const noSpaceStatfs = new CheckpointStore({
      rootDir: storage,
      storeHooks: { statfs: async () => ({ bavail: 1, bsize: 4096 }) },
    });
    await expect(noSpaceStatfs.createBaseline({ workspaceRoot: ws, turnId: 't-full-1' })).rejects.toMatchObject({ code: 'INSUFFICIENT_SPACE' });

    // Real ENOSPC errno from write path hook
    const enospcWrite = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeBlobWrite: () => { throw Object.assign(new Error('ENOSPC write'), { code: 'ENOSPC' }); } },
    });
    await expect(enospcWrite.createBaseline({ workspaceRoot: ws, turnId: 't-full-2' })).rejects.toMatchObject({ code: 'INSUFFICIENT_SPACE', detailCode: 'ENOSPC' });

    // EACCES storage failure
    const deniedWrite = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeBlobWrite: () => { throw Object.assign(new Error('EACCES write'), { code: 'EACCES' }); } },
    });
    await expect(deniedWrite.createBaseline({ workspaceRoot: ws, turnId: 't-denied' })).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED', detailCode: 'EACCES' });

    // Byte budget failure
    await expect(store.createBaseline({ workspaceRoot: ws, turnId: 't-budget', policy: { maxTotalBytes: 5 } })).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    for (const id of ['t-full-1', 't-full-2', 't-denied', 't-budget']) {
      await expect(store.loadBaseline(id)).rejects.toMatchObject({ code: 'BASELINE_NOT_FOUND' });
    }
  });

  it('rejects tampered manifests, forged fileIds, cross-turn copies, case collisions and bad pairings', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.mkdir(path.join(ws, 'src'), { recursive: true });
    await fs.writeFile(path.join(ws, 'src', 'a.txt'), 'one');
    await fs.writeFile(path.join(ws, 'b.txt'), 'two');
    await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-A' });
    await fs.writeFile(path.join(ws, 'src', 'a.txt'), 'one-modified');
    await store.reconcile({ workspaceRoot: ws, turnId: 'turn-A' });

    const baselineFile = path.join(storage, 'turns', 'turn-A', 'baseline.json');
    const reconcileFile = path.join(storage, 'turns', 'turn-A', 'reconcile.json');
    const origBaselineText = await fs.readFile(baselineFile, 'utf8');
    const origReconcileText = await fs.readFile(reconcileFile, 'utf8');

    // 1. Raw byte edit without resealing digest
    const rawTamper = JSON.parse(origBaselineText) as BaselineManifest;
    rawTamper.files[0]!.sha256 = '0'.repeat(64);
    await fs.writeFile(baselineFile, JSON.stringify(rawTamper));
    await expect(store.loadBaseline('turn-A')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    // Reconcile also fails closed while baseline is tampered (cannot trust baseline):
    await expect(store.reconcile({ workspaceRoot: ws, turnId: 'turn-A' })).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    // 2. Forged fileId even with recomputed valid manifest digest -> rejected by fileId derivation check
    const forged = JSON.parse(origBaselineText) as BaselineManifest;
    forged.files[0]!.fileId = 'a'.repeat(64);
    await fs.writeFile(baselineFile, JSON.stringify(reseal(forged), null, 2));
    await expect(store.loadBaseline('turn-A')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    // 3. Case-colliding duplicate pathKeys (rehashed & properly fileId-bound) -> still rejected
    const collision = JSON.parse(origBaselineText) as BaselineManifest;
    const clone = { ...collision.files[0]!, pathKey: collision.files[0]!.pathKey.toUpperCase() };
    clone.fileId = computeFileId('turn-A', clone.pathKey);
    collision.files.push(clone);
    collision.files.sort((a, b) => (a.pathKey < b.pathKey ? -1 : 1));
    await fs.writeFile(baselineFile, JSON.stringify(reseal(collision), null, 2));
    await expect(store.loadBaseline('turn-A')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    // 4. Cross-turn baseline copy into another turn directory -> TURN_MISMATCH
    await fs.writeFile(baselineFile, origBaselineText);
    const otherDir = path.join(storage, 'turns', 'turn-B');
    await fs.mkdir(otherDir, { recursive: true });
    await fs.writeFile(path.join(otherDir, 'baseline.json'), origBaselineText);
    await expect(store.loadBaseline('turn-B')).rejects.toMatchObject({ code: 'TURN_MISMATCH' });

    // 5. Reconcile manifest inconsistent with baseline afterSha256 (recomputed digest) -> rejected
    const badRec = JSON.parse(origReconcileText);
    const mod = badRec.changes.find((c: { pathKey: string }) => c.pathKey === 'src/a.txt');
    mod.afterSha256 = 'f'.repeat(64);
    mod.afterBlob = 'f'.repeat(64);
    await fs.writeFile(reconcileFile, JSON.stringify(reseal(badRec), null, 2));
    await expect(store.loadReconcile('turn-A')).rejects.toMatchObject({ code: 'TURN_MISMATCH' });

    // 6. Reconcile baselineDigest swap -> rejected
    const badLink = JSON.parse(origReconcileText);
    badLink.baselineDigest = 'e'.repeat(64);
    await fs.writeFile(reconcileFile, JSON.stringify(reseal(badLink), null, 2));
    await expect(store.loadReconcile('turn-A')).rejects.toMatchObject({ code: 'TURN_MISMATCH' });
    await fs.writeFile(reconcileFile, origReconcileText);

    // 7. findTurnChange only resolves authentic host-bound (turnId, fileId)
    const rec = await store.loadReconcile('turn-A');
    const realChange = rec.changes[0]!;
    expect(findTurnChange(rec, 'turn-A', realChange.fileId)?.pathKey).toBe(realChange.pathKey);
    expect(findTurnChange(rec, 'turn-B', realChange.fileId)).toBeUndefined();
    expect(findTurnChange(rec, 'turn-A', 'c'.repeat(64))).toBeUndefined();
  });
});
