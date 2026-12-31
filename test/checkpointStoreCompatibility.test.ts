import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../src/extension/checkpoint/scope.js';
import {
  cleanupCheckpointStoreFixtures,
  makeFixture,
  reseal,
  sha,
} from './checkpointStoreFixtures.js';

afterEach(cleanupCheckpointStoreFixtures);

describe('CheckpointStore reconcile captureSource persistence, digest coverage and legacy compatibility', () => {
  it('defaults to turn_end, persists restart_recovery, and covers captureSource in strict digest validation', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'v1');

    await store.createBaseline({ workspaceRoot: ws, turnId: 'cap-default' });
    await fs.writeFile(path.join(ws, 'a.txt'), 'v2');
    const normal = await store.reconcile({ workspaceRoot: ws, turnId: 'cap-default', outcome: 'completed' });
    expect(normal.captureSource).toBe('turn_end');
    expect(reseal(normal).digest).toBe(normal.digest);
    const normalRaw = JSON.parse(await fs.readFile(path.join(storage, 'turns', 'cap-default', 'reconcile.json'), 'utf8'));
    expect(normalRaw.captureSource).toBe('turn_end');

    await store.createBaseline({ workspaceRoot: ws, turnId: 'cap-restart' });
    const restarted = await store.reconcile({
      workspaceRoot: ws, turnId: 'cap-restart', outcome: 'interrupted', captureSource: 'restart_recovery',
    });
    expect(restarted.captureSource).toBe('restart_recovery');
    expect((await store.loadReconcile('cap-restart')).captureSource).toBe('restart_recovery');
    const restartFile = path.join(storage, 'turns', 'cap-restart', 'reconcile.json');

    // Relabelling restart_recovery -> turn_end without resealing fails digest check.
    const relabelled = JSON.parse(JSON.stringify(restarted));
    relabelled.captureSource = 'turn_end';
    await fs.writeFile(restartFile, JSON.stringify(relabelled));
    await expect(store.loadReconcile('cap-restart')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    // Even a legacy digest over a body omitting captureSource is NOT accepted when captureSource is present.
    const omitField = JSON.parse(JSON.stringify(restarted));
    delete omitField.captureSource;
    const legacyHashed = { ...omitField, captureSource: 'restart_recovery', digest: sha(canonicalJson(omitField)) };
    await fs.writeFile(restartFile, JSON.stringify(legacyHashed));
    await expect(store.loadReconcile('cap-restart')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    // Unknown captureSource rejected even with a recomputed digest.
    const unknown = reseal({ ...JSON.parse(JSON.stringify(restarted)), captureSource: 'after_restart' });
    await fs.writeFile(restartFile, JSON.stringify(unknown));
    await expect(store.loadReconcile('cap-restart')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    await fs.writeFile(restartFile, JSON.stringify(restarted, null, 2) + '\n');

    // Invalid input captureSource is rejected before sealing reconcile.json.
    await store.createBaseline({ workspaceRoot: ws, turnId: 'cap-invalid-in' });
    await expect(store.reconcile({
      workspaceRoot: ws, turnId: 'cap-invalid-in', captureSource: 'bogus' as never,
    })).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    expect(existsSync(path.join(storage, 'turns', 'cap-invalid-in', 'reconcile.json'))).toBe(false);
  });

  it('reads legacy manifests without captureSource as turn_end using their original legacy digest', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'v1');
    await store.createBaseline({ workspaceRoot: ws, turnId: 'cap-legacy' });
    await fs.writeFile(path.join(ws, 'a.txt'), 'v2');
    await store.reconcile({ workspaceRoot: ws, turnId: 'cap-legacy' });

    const recFile = path.join(storage, 'turns', 'cap-legacy', 'reconcile.json');
    const raw = JSON.parse(await fs.readFile(recFile, 'utf8')) as Record<string, unknown>;
    delete raw.captureSource;
    delete raw.digest;
    const legacyDigest = sha(canonicalJson(raw));
    const legacyOnDisk = { ...raw, digest: legacyDigest };
    await fs.writeFile(recFile, JSON.stringify(legacyOnDisk, null, 2) + '\n');

    const loaded = await store.loadReconcile('cap-legacy');
    expect(loaded.captureSource).toBe('turn_end');
    expect(loaded.digest).toBe(legacyDigest);
    expect((await store.loadTurn('cap-legacy')).reconcile?.captureSource).toBe('turn_end');

    // Legacy bytes still satisfy prune's strict manifest validation and retain referenced CAS blobs.
    const pruned = await store.pruneUnreferencedBlobs({ olderThanMs: 0 });
    expect(pruned.removedBlobs).toBe(0);
    expect((await store.loadReconcile('cap-legacy')).digest).toBe(legacyDigest);

    // Adding captureSource to legacy JSON invalidates the legacy hash.
    const tamperedLegacy = { ...legacyOnDisk, captureSource: 'restart_recovery' };
    await fs.writeFile(recFile, JSON.stringify(tamperedLegacy));
    await expect(store.loadReconcile('cap-legacy')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
  });
});
