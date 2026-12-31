import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  CheckpointStore,
  createCheckpointStore,
} from '../src/extension/checkpoint/store.js';
import { CheckpointError } from '../src/extension/checkpoint/types.js';
import {
  cleanupCheckpointStoreFixtures,
  listFilesRecursive,
  makeFixture,
  sha,
} from './checkpointStoreFixtures.js';

afterEach(cleanupCheckpointStoreFixtures);

describe('CheckpointStore cleanup and write containment', () => {
  it('protects pending review from silent deletion, prunes only unreferenced CAS blobs and temp files', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'only-a.txt'), 'content only in A');
    await fs.writeFile(path.join(ws, 'shared.txt'), 'shared content A B');
    await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-A' });

    // Change A so turn-A has reviewable changes
    await fs.writeFile(path.join(ws, 'only-a.txt'), 'changed in turn A');
    await store.reconcile({ workspaceRoot: ws, turnId: 'turn-A' });

    // Turn B baseline references shared.txt (unchanged since baseline A? baseline B after change to shared? keep shared same)
    await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-B' });

    // Snapshot workspace before cleanup to verify no out-of-bounds writes.
    const beforeWs = new Map<string, string>();
    for (const f of await listFilesRecursive(ws)) beforeWs.set(f, (await fs.readFile(f)).toString('hex'));

    // Silent deletion of review-pending turn refused
    await expect(store.deleteTurn('turn-A')).rejects.toMatchObject({ code: 'TURN_REVIEW_PENDING' });
    await expect(store.deleteTurn('turn-A', { force: false })).rejects.toMatchObject({ code: 'TURN_REVIEW_PENDING' });
    expect(existsSync(path.join(storage, 'turns', 'turn-A', 'baseline.json'))).toBe(true);

    // Drop an orphan CAS blob via failed createBaseline (blob written, manifest commit interrupted)
    const orphanStore = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: () => { throw new Error('orphan blobs left behind'); } },
    });
    await fs.writeFile(path.join(ws, 'orphan.txt'), 'ORPHAN-CONTENT-NEVER-COMMITTED');
    await expect(orphanStore.createBaseline({ workspaceRoot: ws, turnId: 'turn-orphan' })).rejects.toBeInstanceOf(CheckpointError);
    await fs.rm(path.join(ws, 'orphan.txt'));
    const orphanSha = sha('ORPHAN-CONTENT-NEVER-COMMITTED');
    expect(existsSync(path.join(storage, 'objects', orphanSha.slice(0, 2), orphanSha))).toBe(true);

    // Leave a stale .tmp file inside turn-A directory
    const staleTmp = path.join(storage, 'turns', 'turn-A', '.baseline.json.fake.tmp');
    await fs.writeFile(staleTmp, 'partial tmp');

    const onlyABlob = (await store.loadBaseline('turn-A')).files.find(f => f.pathKey === 'only-a.txt')!.sha256;
    const afterChangeBlob = (await store.loadReconcile('turn-A')).changes.find(c => c.pathKey === 'only-a.txt')!.afterBlob!;
    expect(onlyABlob).not.toBe(afterChangeBlob);

    // Force delete turn-A with explicit acknowledgement; turn-B still references shared.txt.
    await store.deleteTurn('turn-A', { force: true });
    expect(existsSync(path.join(storage, 'turns', 'turn-A'))).toBe(false);
    await expect(store.deleteTurn('../outside', { force: true })).rejects.toMatchObject({ code: 'TURN_ID_INVALID' });

    // Accepted marker permits non-force cleanup of that exact turn afterwards.
    await store.markAccepted('turn-B');
    await store.deleteTurn('turn-B');
    expect(existsSync(path.join(storage, 'turns', 'turn-B'))).toBe(false);
    // Re-create a baseline on a different turn so turn-C references the surviving blobs.
    await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-C' });

    const pruned = await store.pruneUnreferencedBlobs({ olderThanMs: 0 });
    expect(pruned.removedBlobs).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(storage, 'objects', orphanSha.slice(0, 2), orphanSha))).toBe(false);
    expect(existsSync(path.join(storage, 'objects', onlyABlob.slice(0, 2), onlyABlob))).toBe(false);
    await expect(store.readBlob(onlyABlob)).rejects.toMatchObject({ code: 'BLOB_NOT_FOUND' });

    // turn-C references surviving blobs (including afterChangeBlob now in turn-C baseline).
    await store.verifyTurnBlobs('turn-C');
    expect((await store.readBlob(afterChangeBlob)).toString()).toBe('changed in turn A');
    expect(existsSync(staleTmp)).toBe(false); // turn-A dir removed along with stale tmp

    // Stale tmp inside surviving turn directory gets cleaned too
    const tmpB = path.join(storage, 'turns', 'turn-C', '.reconcile.json.stale.tmp');
    await fs.writeFile(tmpB, 'x');
    const pruned2 = await store.pruneUnreferencedBlobs({ olderThanMs: 0 });
    expect(pruned2.removedTempFiles).toBeGreaterThanOrEqual(1);
    expect(existsSync(tmpB)).toBe(false);

    // Workspace contents unchanged by store cleanup/prune
    const afterWs = new Map<string, string>();
    for (const f of await listFilesRecursive(ws)) afterWs.set(f, (await fs.readFile(f)).toString('hex'));
    expect(afterWs).toEqual(beforeWs);
  });

  it('fails the whole prune on corrupt or structurally invalid manifests and preserves every CAS object', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'live.txt'), 'baseline bytes\n');
    await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-prune-corrupt' });
    await fs.writeFile(path.join(ws, 'live.txt'), 'turn-end bytes\n');
    await store.reconcile({ workspaceRoot: ws, turnId: 'turn-prune-corrupt' });

    const orphanContent = 'ORPHAN-BLOB-USED-FOR-PRUNE-FAILCLOSED\n';
    const orphanSha = sha(orphanContent);
    const orphanStore = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: () => { throw new Error('stop before baseline publication'); } },
    });
    await fs.writeFile(path.join(ws, 'orphan.txt'), orphanContent);
    await expect(orphanStore.createBaseline({ workspaceRoot: ws, turnId: 'orphan-turn' })).rejects.toBeInstanceOf(CheckpointError);
    await fs.rm(path.join(ws, 'orphan.txt'));

    const turnDir = path.join(storage, 'turns', 'turn-prune-corrupt');
    const baselinePath = path.join(turnDir, 'baseline.json');
    const reconcilePath = path.join(turnDir, 'reconcile.json');
    const originalBaseline = await fs.readFile(baselinePath, 'utf8');
    const originalReconcile = await fs.readFile(reconcilePath, 'utf8');
    const objectsRoot = path.join(storage, 'objects');
    const snapshotObjects = async (): Promise<string[]> =>
      (await listFilesRecursive(objectsRoot)).filter(p => !p.endsWith('.tmp')).map(p => path.relative(objectsRoot, p)).sort();
    const before = await snapshotObjects();
    expect(before.length).toBeGreaterThanOrEqual(3); // baseline bytes + turn-end bytes + orphan
    expect(existsSync(path.join(objectsRoot, orphanSha.slice(0, 2), orphanSha))).toBe(true);

    const corruptions: { path: string; content: string }[] = [
      { path: baselinePath, content: '{"schemaVersion":' },
      { path: baselinePath, content: '{"kind":"baseline"}' },
      { path: reconcilePath, content: '{"changes":[' },
      { path: reconcilePath, content: '{"kind":"reconcile"}' },
    ];
    for (const corruption of corruptions) {
      await fs.writeFile(baselinePath, originalBaseline);
      await fs.writeFile(reconcilePath, originalReconcile);
      await fs.writeFile(corruption.path, corruption.content);
      await expect(store.pruneUnreferencedBlobs({ olderThanMs: 0 })).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
      // Fail-closed happens during reference collection: no CAS object (even the orphan) is deleted.
      expect(await snapshotObjects()).toEqual(before);
    }
  });

  it('fails the whole prune on manifest read failures and non-ENOENT turn readdir errors before deleting blobs', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'live.txt'), 'live bytes\n');
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-prune-read' });
    const liveSha = baseline.files[0]!.sha256;

    const orphanContent = 'ORPHAN-BLOB-SURVIVES-READ-FAILURES\n';
    const orphanSha = sha(orphanContent);
    const orphanStore = new CheckpointStore({
      rootDir: storage,
      storeHooks: { beforeManifestCommit: () => { throw new Error('stop before baseline publication'); } },
    });
    await fs.writeFile(path.join(ws, 'orphan.txt'), orphanContent);
    await expect(orphanStore.createBaseline({ workspaceRoot: ws, turnId: 'orphan-turn' })).rejects.toBeInstanceOf(CheckpointError);
    await fs.rm(path.join(ws, 'orphan.txt'));
    const liveObject = path.join(storage, 'objects', liveSha.slice(0, 2), liveSha);
    const orphanObject = path.join(storage, 'objects', orphanSha.slice(0, 2), orphanSha);
    expect(existsSync(liveObject)).toBe(true);
    expect(existsSync(orphanObject)).toBe(true);

    const turnsDir = path.join(storage, 'turns');
    const unreadableManifestTurn = path.join(turnsDir, 'turn-manifest-unreadable');
    await fs.mkdir(path.join(unreadableManifestTurn, 'baseline.json'), { recursive: true });
    await expect(store.pruneUnreferencedBlobs({ olderThanMs: 0 })).rejects.toMatchObject({
      code: 'STORAGE_READ_FAILED', detailCode: 'EISDIR',
    });
    expect(existsSync(liveObject)).toBe(true);
    expect(existsSync(orphanObject)).toBe(true);
    await fs.rm(unreadableManifestTurn, { recursive: true, force: true });

    const lockedTurn = path.join(turnsDir, 'turn-readdir-locked');
    await fs.mkdir(lockedTurn, { recursive: true });
    const originalReaddir = fs.readdir.bind(fs);
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'string' && path.resolve(args[0]) === path.resolve(lockedTurn)) {
        return Promise.reject(Object.assign(new Error('EACCES injected on turn readdir'), { code: 'EACCES' }));
      }
      return (originalReaddir as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as never);
    try {
      await expect(store.pruneUnreferencedBlobs({ olderThanMs: 0 })).rejects.toMatchObject({
        code: 'STORAGE_READ_FAILED', detailCode: 'EACCES',
      });
    } finally {
      spy.mockRestore();
    }
    expect(existsSync(liveObject)).toBe(true);
    expect(existsSync(orphanObject)).toBe(true);
  });

  it('keeps sealed turn-end bytes immutable against post-reconcile external modification and handles case-only rename', async () => {
    const { ws, store } = await makeFixture();
    await fs.writeFile(path.join(ws, 'CaseTarget.txt'), 'case content\n');
    await fs.writeFile(path.join(ws, 'history.txt'), 'turn-end snapshot bytes\n');
    await store.createBaseline({ workspaceRoot: ws, turnId: 't-hist' });

    // Case-only rename via intermediate name (forces NTFS directory entry casing change).
    await fs.rename(path.join(ws, 'CaseTarget.txt'), path.join(ws, 'tmp-case-name.txt'));
    await fs.rename(path.join(ws, 'tmp-case-name.txt'), path.join(ws, 'casetarget.txt'));
    await fs.writeFile(path.join(ws, 'history.txt'), 'modified during turn\n');

    const rec = await store.reconcile({ workspaceRoot: ws, turnId: 't-hist' });
    const caseChanges = rec.changes.filter(c => c.pathKey.toLowerCase() === 'casetarget.txt');
    expect(caseChanges.length).toBe(1);
    expect(caseChanges[0]).toMatchObject({ status: 'unrecoverable', recoverable: false, reason: 'case_only_path_change' });

    const histChange = rec.changes.find(c => c.pathKey === 'history.txt')!;
    // External process rewrites file AFTER reconcile sealed:
    await fs.writeFile(path.join(ws, 'history.txt'), 'LATER-EXTERNAL-EDIT-NOT-TURN-END');
    const reloaded = await store.loadReconcile('t-hist');
    const reloadedHist = reloaded.changes.find(c => c.pathKey === 'history.txt')!;
    expect(reloadedHist.afterSha256).toBe(histChange.afterSha256);
    expect((await store.readBlob(reloadedHist.afterBlob!)).toString()).toBe('modified during turn\n');
    expect(await fs.readFile(path.join(ws, 'history.txt'), 'utf8')).toBe('LATER-EXTERNAL-EDIT-NOT-TURN-END');
  });

  it('refuses to commit a baseline when store root equals workspace root', async () => {
    const { ws } = await makeFixture();
    const selfStore = createCheckpointStore({ rootDir: ws });
    await expect(selfStore.createBaseline({ workspaceRoot: ws, turnId: 'self' })).rejects.toMatchObject({ code: 'ROOT_INVALID' });
  });
});
