import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeFileId,
  reconcile,
} from '../src/extension/checkpoint/store.js';
import {
  cleanupCheckpointStoreFixtures,
  listFilesRecursive,
  makeFixture,
} from './checkpointStoreFixtures.js';

afterEach(cleanupCheckpointStoreFixtures);

describe('CheckpointStore reconcile diff, A/M/D, exclusion boundaries and line stats', () => {
  it('detects A/M/D and rename-as-delete+add by content hash, preserves end bytes and line counts', async () => {
    const { ws, store } = await makeFixture();
    await fs.writeFile(path.join(ws, 'mod.txt'), 'a\r\nb\r\nc\r\n');
    await fs.writeFile(path.join(ws, 'del.txt'), 'x\ny\n');
    await fs.writeFile(path.join(ws, 'same.txt'), 'rename me\n');
    await fs.writeFile(path.join(ws, 'touched-same.txt'), 'stable\n');
    await fs.writeFile(path.join(ws, 'crlf.txt'), 'a\nb\n');
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId: 'turn-diff' });
    const loadBaselineJson = await fs.readFile(path.join(store.rootDir, 'turns', 'turn-diff', 'baseline.json'), 'utf8');

    // Mutate workspace during simulated turn.
    await fs.writeFile(path.join(ws, 'mod.txt'), 'a\r\nB\r\nc\r\nd\r\n');
    await fs.rm(path.join(ws, 'del.txt'));
    await fs.rename(path.join(ws, 'same.txt'), path.join(ws, 'renamed.txt'));
    await fs.writeFile(path.join(ws, 'new.txt'), 'hello\nworld\n');
    await fs.writeFile(path.join(ws, 'crlf.txt'), 'a\r\nb\r\n'); // pure line-ending byte change
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(ws, 'touched-same.txt'), future, future); // mtime-only change must not be a diff

    const rec = await reconcile(store, { workspaceRoot: ws, turnId: 'turn-diff' });
    expect(rec.baselineDigest).toBe(baseline.digest);
    expect(rec.scopePolicyHash).toBe(baseline.scopePolicyHash);
    expect(rec.outcome).toBe('completed');
    // Full turn-end manifest is persisted separately from baseline; baseline bytes on disk untouched.
    expect(await fs.readFile(path.join(store.rootDir, 'turns', 'turn-diff', 'baseline.json'), 'utf8')).toBe(loadBaselineJson);
    expect(rec.files.some(f => f.pathKey === 'touched-same.txt')).toBe(true);

    const byPath = new Map(rec.changes.map(c => [c.pathKey, c]));
    expect(byPath.has('touched-same.txt')).toBe(false);
    expect(byPath.get('mod.txt')).toMatchObject({
      changeType: 'modified', status: 'ready', recoverable: true, addedLines: 2, removedLines: 1,
    });
    expect((await store.readBlob(byPath.get('mod.txt')!.afterBlob!)).toString()).toBe('a\r\nB\r\nc\r\nd\r\n');
    expect((await store.readBlob(byPath.get('mod.txt')!.beforeBlob!)).toString()).toBe('a\r\nb\r\nc\r\n');

    expect(byPath.get('del.txt')).toMatchObject({
      changeType: 'deleted', status: 'ready', recoverable: true, beforeSize: 4, afterSha256: null, afterBlob: null,
      addedLines: 0, removedLines: 2,
    });
    expect(byPath.get('renamed.txt')?.changeType).toBe('added');
    expect(byPath.get('same.txt')?.changeType).toBe('deleted');
    expect(byPath.get('new.txt')).toMatchObject({
      changeType: 'added', status: 'ready', beforeSha256: null, beforeBlob: null, addedLines: 2, removedLines: 0,
    });
    expect((await store.readBlob(byPath.get('new.txt')!.afterBlob!)).toString()).toBe('hello\nworld\n');

    const crlf = byPath.get('crlf.txt')!;
    expect(crlf.changeType).toBe('modified');
    expect(crlf.addedLines).toBe(0);
    expect(crlf.removedLines).toBe(0);
    expect((await store.readBlob(crlf.beforeBlob!)).toString()).toBe('a\nb\n');
    expect((await store.readBlob(crlf.afterBlob!)).toString()).toBe('a\r\nb\r\n');

    // Every change fileId is turn-bound.
    for (const c of rec.changes) expect(c.fileId).toBe(computeFileId('turn-diff', c.pathKey));
    // Sealed reconcile refuses re-sealing; baseline load cross-links.
    await expect(store.reconcile({ workspaceRoot: ws, turnId: 'turn-diff' })).rejects.toMatchObject({ code: 'RECONCILE_EXISTS' });
    const loaded = await store.loadTurn('turn-diff');
    expect(loaded.reconcile?.digest).toBe(rec.digest);
    expect(loaded.baseline.digest).toBe(baseline.digest);
  });

  it('marks exclusion-boundary crossings and excluded changes non-recoverable without storing secret bytes', async () => {
    const { ws, store, storage } = await makeFixture();
    const external = path.join(path.dirname(ws), 'external-dir');
    await fs.mkdir(external, { recursive: true });
    await fs.writeFile(path.join(external, 'secret.txt'), 'outside bytes');

    await fs.writeFile(path.join(ws, '.env'), 'BASELINE_SECRET=111');
    await fs.writeFile(path.join(ws, 'old.bin'), Buffer.from([0, 255, 0]));
    await fs.writeFile(path.join(ws, 'turn-binary.txt'), 'was text\n');
    await fs.writeFile(path.join(ws, 'turn-link.txt'), 'will become junction\n');
    await fs.writeFile(path.join(ws, 'turn-large.txt'), 'small text');
    await fs.writeFile(path.join(ws, 'ordinary.txt'), 'ordinary');
    const baseline = await store.createBaseline({
      workspaceRoot: ws,
      turnId: 'turn-excl',
      policy: { maxFileBytes: 64 },
    });
    expect(baseline.files.map(f => f.pathKey)).toContain('turn-large.txt');

    await fs.writeFile(path.join(ws, '.env'), 'NEW_SECRET=999999999');
    await fs.writeFile(path.join(ws, '.env.production'), 'PROD_SECRET=abcdef');
    await fs.rm(path.join(ws, 'old.bin'));
    await fs.writeFile(path.join(ws, 'turn-binary.txt'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await fs.rm(path.join(ws, 'turn-link.txt'));
    await fs.symlink(external, path.join(ws, 'turn-link.txt'), 'junction');
    await fs.writeFile(path.join(ws, 'turn-large.txt'), 'x'.repeat(100)); // now exceeds 64-byte policy cap

    const rec = await store.reconcile({ workspaceRoot: ws, turnId: 'turn-excl', outcome: 'cancelled' });
    expect(rec.outcome).toBe('cancelled');
    const byPath = new Map(rec.changes.map(c => [c.pathKey, c]));

    // Ordinary untouched file is not a change.
    expect(byPath.has('ordinary.txt')).toBe(false);

    // Excluded .env changed: status excluded, never recoverable, never hashed/stored.
    expect(byPath.get('.env')).toMatchObject({ changeType: 'modified', status: 'excluded', recoverable: false, beforeBlob: null, afterBlob: null });
    expect(byPath.get('.env.production')).toMatchObject({ changeType: 'added', status: 'excluded', recoverable: false });
    expect(byPath.get('old.bin')).toMatchObject({ changeType: 'deleted', status: 'excluded', recoverable: false });

    // Tracked files that became binary / link / oversize: unrecoverable (not clean delete/add!).
    for (const p of ['turn-binary.txt', 'turn-link.txt', 'turn-large.txt']) {
      const c = byPath.get(p)!;
      expect(c, p).toBeDefined();
      expect(c.status).toBe('unrecoverable');
      expect(c.recoverable).toBe(false);
      expect(c.beforeBlob).not.toBeNull();
      expect(c.afterBlob).toBeNull();
    }
    expect(byPath.get('turn-link.txt')?.changeType).toBe('modified');
    expect(byPath.get('turn-large.txt')?.reason).toBe('after_excluded:too_large');

    // Secret content must not appear in manifest JSON or in any persisted CAS object.
    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain('BASELINE_SECRET');
    expect(serialized).not.toContain('NEW_SECRET');
    expect(serialized).not.toContain('PROD_SECRET');
    const casFiles = (await listFilesRecursive(path.join(storage, 'objects'))).filter(p => !p.endsWith('.tmp'));
    for (const file of casFiles) {
      const bytes = await fs.readFile(file);
      expect(bytes.toString('utf8')).not.toContain('NEW_SECRET=999999999');
      expect(bytes.toString('utf8')).not.toContain('PROD_SECRET=abcdef');
    }
    expect(rec.summary.excluded + rec.summary.unrecoverable + rec.summary.ready).toBe(rec.changes.length);
  });

  it('marks file/directory type switches and descendants of excluded-file boundaries unrecoverable', async () => {
    const { ws, store } = await makeFixture();
    await fs.writeFile(path.join(ws, 'file-to-dir'), 'baseline regular file\n');
    await fs.writeFile(path.join(ws, 'empty-replacement'), 'becomes an empty directory\n');
    await fs.mkdir(path.join(ws, 'folder'), { recursive: true });
    await fs.writeFile(path.join(ws, 'folder', 'item.txt'), 'baseline child\n');
    await fs.writeFile(path.join(ws, '.env'), 'BASELINE_SECRET=do-not-capture\n');

    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId: 'type-switch' });
    expect(baseline.excluded.find(e => e.pathKey === '.env')).toMatchObject({ kind: 'file', reason: 'sensitive' });

    await fs.rm(path.join(ws, 'file-to-dir'));
    await fs.mkdir(path.join(ws, 'file-to-dir'));
    await fs.writeFile(path.join(ws, 'file-to-dir', 'child.txt'), 'new child\n');
    await fs.rm(path.join(ws, 'empty-replacement'));
    await fs.mkdir(path.join(ws, 'empty-replacement'));
    await fs.rm(path.join(ws, 'folder'), { recursive: true });
    await fs.writeFile(path.join(ws, 'folder'), 'directory became a file\n');
    await fs.rm(path.join(ws, '.env'));
    await fs.mkdir(path.join(ws, '.env'));
    await fs.writeFile(path.join(ws, '.env', 'nested.txt'), 'child under an excluded-file boundary\n');

    const rec = await store.reconcile({ workspaceRoot: ws, turnId: 'type-switch' });
    const byPath = new Map(rec.changes.map(c => [c.pathKey, c]));
    expect(byPath.get('file-to-dir')).toMatchObject({
      changeType: 'deleted', status: 'unrecoverable', recoverable: false, reason: 'path_type_changed:file_to_directory',
    });
    expect(byPath.get('file-to-dir/child.txt')).toMatchObject({
      changeType: 'added', status: 'unrecoverable', recoverable: false, reason: 'path_type_changed:file_to_directory',
    });
    expect(byPath.get('empty-replacement')).toMatchObject({
      changeType: 'deleted', status: 'unrecoverable', recoverable: false, reason: 'path_type_changed:file_to_directory',
    });
    expect(byPath.get('folder/item.txt')).toMatchObject({
      changeType: 'deleted', status: 'unrecoverable', recoverable: false, reason: 'path_type_changed:directory_to_file',
    });
    expect(byPath.get('folder')).toMatchObject({
      changeType: 'added', status: 'unrecoverable', recoverable: false, reason: 'path_type_changed:directory_to_file',
    });
    expect(byPath.get('.env')).toMatchObject({ changeType: 'deleted', status: 'excluded', recoverable: false });
    expect(byPath.get('.env/nested.txt')).toMatchObject({
      changeType: 'added', status: 'unrecoverable', recoverable: false, reason: 'baseline_parent_excluded:sensitive',
    });
    // No affected entry may be handed to restore as a ready change.
    expect(rec.changes.every(c => c.status !== 'ready')).toBe(true);
  });
});
