import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  computeFileId,
  createBaseline,
} from '../src/extension/checkpoint/store.js';
import { CheckpointError } from '../src/extension/checkpoint/types.js';
import {
  cleanupCheckpointStoreFixtures,
  listFilesRecursive,
  makeFixture,
  sha,
} from './checkpointStoreFixtures.js';

afterEach(cleanupCheckpointStoreFixtures);

describe('CheckpointStore baseline capture and CAS integrity', () => {
  it('captures exact uncommitted/CRLF bytes in a real git repo (not HEAD), excludes .git/.env, dedups CAS', async () => {
    const { ws, store, storage } = await makeFixture();
    execFileSync('git', ['init', '--quiet'], { cwd: ws, stdio: 'pipe' });
    await fs.writeFile(path.join(ws, 'tracked.txt'), 'committed LF version\n');
    await fs.writeFile(path.join(ws, 'same-a.txt'), 'identical payload\n');
    await fs.writeFile(path.join(ws, 'same-b.txt'), 'identical payload\n');
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'add', '.'], { cwd: ws, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init'], { cwd: ws, stdio: 'pipe' });

    // Uncommitted modification with CRLF and UTF-8 Chinese bytes, plus .env and untracked file.
    const dirty = Buffer.from('未提交 CRLF 行\r\nsecond dirty line\r\n');
    await fs.writeFile(path.join(ws, 'tracked.txt'), dirty);
    await fs.writeFile(path.join(ws, '.env'), 'API_KEY=do-not-store');

    const baseline = await createBaseline(store, { workspaceRoot: ws, turnId: 'turn-1' });
    expect(baseline.state).toBe('COMMITTED');
    expect(baseline.turnId).toBe('turn-1');
    expect(baseline.scopePolicy.maxFileBytes).toBe(5 * 1024 * 1024);
    expect(baseline.digest).toMatch(/^[0-9a-f]{64}$/);

    const tracked = baseline.files.find(f => f.pathKey === 'tracked.txt');
    expect(tracked).toBeDefined();
    expect(tracked?.sha256).toBe(sha(dirty));
    expect(tracked?.fileId).toBe(computeFileId('turn-1', 'tracked.txt'));
    expect((await store.readBlob(tracked!.sha256)).equals(dirty)).toBe(true);
    expect(baseline.files.some(f => f.pathKey.startsWith('.git/') || f.pathKey === '.env')).toBe(false);
    expect(baseline.excluded.some(e => e.pathKey === '.env' && e.reason === 'sensitive')).toBe(true);
    expect(baseline.excluded.some(e => e.pathKey === '.git' && e.kind === 'directory')).toBe(true);

    // Separate files on disk; reconcile.json must not exist after baseline.
    const turnDir = path.join(storage, 'turns', 'turn-1');
    expect(existsSync(path.join(turnDir, 'baseline.json'))).toBe(true);
    expect(existsSync(path.join(turnDir, 'reconcile.json'))).toBe(false);

    // CAS dedup: identical content shares one object; manifest fileIds are distinct per path.
    const sameA = baseline.files.find(f => f.pathKey === 'same-a.txt')!;
    const sameB = baseline.files.find(f => f.pathKey === 'same-b.txt')!;
    expect(sameA.sha256).toBe(sameB.sha256);
    expect(sameA.fileId).not.toBe(sameB.fileId);
    const objectFiles = (await listFilesRecursive(path.join(storage, 'objects'))).filter(p => !p.endsWith('.tmp'));
    expect(objectFiles.length).toBe(baseline.files.length - 1);

    // Cannot overwrite an already committed baseline for the same turnId.
    await expect(store.createBaseline({ workspaceRoot: ws, turnId: 'turn-1' })).rejects.toMatchObject({ code: 'BASELINE_EXISTS' });
    await expect(store.createBaseline({ workspaceRoot: ws, turnId: '../escape' })).rejects.toMatchObject({ code: 'TURN_ID_INVALID' });
  });

  it('readBlob verifies CAS hash and rejects missing or malformed references fail-closed', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'hello world');
    const b = await store.createBaseline({ workspaceRoot: ws, turnId: 't1' });
    const h = b.files[0]!.sha256;
    const objPath = path.join(storage, 'objects', h.slice(0, 2), h);

    // Corrupt object bytes in place -> readBlob, verifyTurnBlobs and verifyBlobs all fail closed.
    await fs.writeFile(objPath, Buffer.from('CORRUPTED!!!'));
    await expect(store.readBlob(h)).rejects.toMatchObject({ code: 'BLOB_CORRUPT' });
    await expect(store.loadBaseline('t1', { verifyBlobs: true })).rejects.toMatchObject({ code: 'BLOB_CORRUPT' });
    await expect(store.verifyTurnBlobs('t1')).rejects.toMatchObject({ code: 'BLOB_CORRUPT' });
    await fs.writeFile(objPath, 'hello world');
    expect((await store.readBlob(h)).toString()).toBe('hello world');

    await fs.rm(objPath);
    await expect(store.readBlob(h)).rejects.toMatchObject({ code: 'BLOB_NOT_FOUND' });
    await expect(store.readBlob('../../etc/passwd')).rejects.toBeInstanceOf(CheckpointError);
    await expect(store.readBlob('ABCDEF')).rejects.toBeInstanceOf(CheckpointError);
  });

  it('excludes policy-named regular files and passes its own manifest validation', async () => {
    const { ws, store } = await makeFixture();
    const expectedReasons: Record<string, string> = { '.git': 'vcs', node_modules: 'dependency' };
    for (const name of ['dist', 'out', 'build', 'target', 'obj']) expectedReasons[name] = 'artifact';
    for (const name of Object.keys(expectedReasons)) {
      await fs.writeFile(path.join(ws, name), `text file named ${name}\n`);
    }
    await fs.mkdir(path.join(ws, 'src'), { recursive: true });
    await fs.writeFile(path.join(ws, 'src', 'build'), 'nested text file named build\n');
    await fs.writeFile(path.join(ws, 'src', 'keep.txt'), 'captured\n');

    // createBaseline seals through validateBaselineManifest before publishing; a scanner/manifest
    // exclusion mismatch fails this call instead of persisting an invalid COMMITTED baseline.
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId: 'policy-names' });
    expect(baseline.files.map(f => f.pathKey)).toEqual(['src/keep.txt']);
    for (const [name, reason] of Object.entries(expectedReasons)) {
      expect(baseline.excluded.find(e => e.pathKey === name), name).toMatchObject({ kind: 'file', reason });
    }
    expect(baseline.excluded.find(e => e.pathKey === 'src/build')).toMatchObject({ kind: 'file', reason: 'artifact' });
    await expect(store.loadBaseline('policy-names')).resolves.toMatchObject({ digest: baseline.digest });
  });
});
