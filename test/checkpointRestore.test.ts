import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createCheckpointStore, type CheckpointStore } from '../src/extension/checkpoint/store.js';
import {
  restoreFile,
  restoreTurn,
  type DirtyDocumentAdapter,
  type RestoreFileRequest,
  type RestoreHostState,
  type RestoreHostStateAdapter,
  type RestoreHooks,
  type RestoreResult,
  type RestoreSourceAck,
} from '../src/extension/checkpoint/restore.js';
import type { ChangeType, ReconciledManifest, TurnChange } from '../src/extension/checkpoint/types.js';

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop() as string;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => undefined);
  }
});

interface Fixture {
  parent: string;
  ws: string;
  storage: string;
  store: CheckpointStore;
  turnId: string;
}

async function makeFixture(turnId = 'turn-1'): Promise<Fixture> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-restore-'));
  cleanups.push(parent);
  const ws = path.join(parent, 'ws');
  const storage = path.join(parent, 'private-storage');
  await fs.mkdir(ws, { recursive: true });
  const store = createCheckpointStore({ rootDir: storage });
  return { parent, ws, storage, store, turnId };
}

function makeHostState(turnId: string, initial?: Partial<RestoreHostState>): {
  state: { activeTurnId: string | null; pendingReviewTurnId: string | null };
  adapter: RestoreHostStateAdapter;
} {
  const state = {
    activeTurnId: initial?.activeTurnId ?? null,
    pendingReviewTurnId: initial?.pendingReviewTurnId === undefined ? turnId : initial.pendingReviewTurnId,
  };
  const adapter: RestoreHostStateAdapter = {
    getState: () => ({ activeTurnId: state.activeTurnId, pendingReviewTurnId: state.pendingReviewTurnId }),
  };
  return { state, adapter };
}

function makeDirty(initial: string[] = []): {
  state: { paths: string[] };
  adapter: DirtyDocumentAdapter;
} {
  const state = { paths: [...initial] };
  const adapter: DirtyDocumentAdapter = { listDirtyPaths: () => [...state.paths] };
  return { state, adapter };
}

function ackFor(reconcile: ReconciledManifest, changes?: readonly TurnChange[]): RestoreSourceAck {
  const list = changes ?? reconcile.changes.filter(change => change.status === 'ready');
  return { reconcileDigest: reconcile.digest, fileIds: list.map(change => change.fileId) };
}

function changeFor(reconcile: ReconciledManifest, pathKey: string): TurnChange {
  const found = reconcile.changes.find(change => change.pathKey === pathKey);
  if (!found) throw new Error('missing change fixture for ' + pathKey);
  return found;
}

function sha(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function listTempFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, rel: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relPath = rel ? rel + '/' + entry.name : entry.name;
      if (entry.name.startsWith('.dsh-restore-') && entry.name.endsWith('.tmp')) out.push(relPath);
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(full, relPath);
    }
  }
  await walk(dir, '');
  return out.sort();
}

async function treeFingerprint(dir: string): Promise<string> {
  const hash = createHash('sha256');
  async function walk(current: string, rel: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relPath = rel ? rel + '/' + entry.name : entry.name;
      const st = await fs.lstat(full, { bigint: true });
      if (st.isSymbolicLink()) {
        hash.update('L:' + relPath + '\0');
      } else if (st.isDirectory()) {
        hash.update('D:' + relPath + '\0');
        await walk(full, relPath);
      } else if (st.isFile()) {
        hash.update('F:' + relPath + '\0');
        hash.update(await fs.readFile(full));
      }
    }
  }
  await walk(dir, '');
  return hash.digest('hex');
}

describe('protected checkpoint restore', () => {
  it('restores one modified file with exact uncommitted CRLF/UTF-8 bytes, keeps other changes and Git untouched', async () => {
    const fx = await makeFixture();
    execFileSync('git', ['init', '--quiet'], { cwd: fx.ws, stdio: 'pipe' });
    const beforeBytes = Buffer.from('旧的一行\r\nsecond line\r\n');
    await fs.writeFile(path.join(fx.ws, 'notes.txt'), beforeBytes);
    await fs.writeFile(path.join(fx.ws, 'other.txt'), 'other-before\n');
    const baseline = await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    expect(baseline.files.some(file => file.pathKey === 'notes.txt')).toBe(true);

    await fs.writeFile(path.join(fx.ws, 'notes.txt'), Buffer.from('新的未提交内容\r\nsecond line\r\n'));
    await fs.writeFile(path.join(fx.ws, 'other.txt'), 'other-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const notes = changeFor(reconcile, 'notes.txt');
    expect(notes.status).toBe('ready');
    expect(notes.beforeSha256).toBe(sha(beforeBytes));
    const gitBefore = await treeFingerprint(path.join(fx.ws, '.git'));
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    const result = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: notes.fileId,
      sourceAck: ackFor(reconcile, [notes]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('restored');
    expect(result.buckets.restored.map(item => item.pathKey)).toEqual(['notes.txt']);
    expect(result.buckets.failed).toEqual([]);
    expect(result.buckets.skipped).toEqual([]);
    expect(result.buckets.kept.map(item => item.pathKey)).toEqual(['other.txt']);
    expect(result.buckets.kept[0]?.code).toBe('NOT_SELECTED');
    expect(await fs.readFile(path.join(fx.ws, 'notes.txt'))).toEqual(beforeBytes);
    expect(await fs.readFile(path.join(fx.ws, 'other.txt'), 'utf8')).toBe('other-after\n');
    expect(await treeFingerprint(path.join(fx.ws, '.git'))).toBe(gitBefore);
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(result.snapshotRetained).toBe(true);
    expect(result.baselineDigest).toBe(baseline.digest);
    expect(result.reconcileDigest).toBe(reconcile.digest);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'baseline.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'reconcile.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
    expect((await fx.store.readBlob(notes.beforeSha256 as string)).equals(beforeBytes)).toBe(true);
  });

  it('deletes only the selected added file when baseline absence and turn-end bytes are proven', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'keep.txt'), 'keep-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'new.txt'), 'added by the turn\n');
    await fs.writeFile(path.join(fx.ws, 'other-new.txt'), 'also added\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const added = changeFor(reconcile, 'new.txt');
    expect(added.changeType).toBe('added');
    expect(added.status).toBe('ready');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    const result = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: added.fileId,
      sourceAck: ackFor(reconcile, [added]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('restored');
    expect(result.buckets.restored.map(item => item.pathKey)).toEqual(['new.txt']);
    expect(result.buckets.kept.map(item => item.pathKey)).toEqual(['other-new.txt']);
    await expect(fs.lstat(path.join(fx.ws, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(fx.ws, 'other-new.txt'), 'utf8')).toBe('also added\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'baseline.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'reconcile.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
  });

  it('recreates a deleted file from baseline bytes and leaves snapshots pending', async () => {
    const fx = await makeFixture();
    const beforeBytes = Buffer.from('被删除的文件\r\nline-two\r\n');
    await fs.writeFile(path.join(fx.ws, 'gone.txt'), beforeBytes);
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.rm(path.join(fx.ws, 'gone.txt'));
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const deleted = changeFor(reconcile, 'gone.txt');
    expect(deleted.changeType).toBe('deleted');
    expect(deleted.status).toBe('ready');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    const result = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: deleted.fileId,
      sourceAck: ackFor(reconcile, [deleted]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('restored');
    expect(result.buckets.restored.map(item => item.pathKey)).toEqual(['gone.txt']);
    expect(await fs.readFile(path.join(fx.ws, 'gone.txt'))).toEqual(beforeBytes);
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'baseline.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'reconcile.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
  });

  it('restores a whole turn (added, modified, deleted) and keeps excluded metadata untouched', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'mod.txt'), 'mod-before\n');
    await fs.writeFile(path.join(fx.ws, 'del.txt'), 'del-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'mod.txt'), 'mod-after\n');
    await fs.writeFile(path.join(fx.ws, 'new.txt'), 'new-after\n');
    await fs.rm(path.join(fx.ws, 'del.txt'));
    await fs.writeFile(path.join(fx.ws, '.env'), 'SECRET=after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    expect(reconcile.changes.filter(change => change.status === 'ready').map(change => change.pathKey)).toEqual(['del.txt', 'mod.txt', 'new.txt']);
    const envChange = changeFor(reconcile, '.env');
    expect(envChange.status).toBe('excluded');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    const result = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('restored');
    expect(result.buckets.restored.map(item => item.pathKey)).toEqual(['del.txt', 'mod.txt', 'new.txt']);
    expect(result.buckets.failed).toEqual([]);
    expect(result.buckets.skipped).toEqual([]);
    expect(result.buckets.kept.map(item => item.pathKey)).toEqual(['.env']);
    expect(result.buckets.kept[0]?.code).toBe('EXCLUDED_NOT_RESTORABLE');
    expect(await fs.readFile(path.join(fx.ws, 'mod.txt'), 'utf8')).toBe('mod-before\n');
    expect(await fs.readFile(path.join(fx.ws, 'del.txt'), 'utf8')).toBe('del-before\n');
    await expect(fs.lstat(path.join(fx.ws, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(fx.ws, '.env'), 'utf8')).toBe('SECRET=after\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
  });

  it('performs zero writes when the LAST whole-turn item conflicts and reports every candidate', async () => {
    const fx = await makeFixture();
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(fx.ws, name), name + '-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(fx.ws, name), name + '-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    expect(reconcile.changes.map(change => change.pathKey)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    await fs.writeFile(path.join(fx.ws, 'c.txt'), 'external-c\n');
    const beforeC = await fs.readFile(path.join(fx.ws, 'c.txt'));
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    const result = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.buckets.restored).toEqual([]);
    expect(result.buckets.failed).toEqual([]);
    expect(result.buckets.skipped.map(item => item.pathKey)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(result.buckets.skipped.find(item => item.pathKey === 'c.txt')?.code).toBe('TARGET_CHANGED');
    expect(result.buckets.skipped.filter(item => item.pathKey !== 'c.txt').every(item => item.code === 'PREFLIGHT_BLOCKED')).toBe(true);
    expect(result.issues.map(issue => issue.code)).toContain('TARGET_CHANGED');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a.txt-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'b.txt'), 'utf8')).toBe('b.txt-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'c.txt'))).toEqual(beforeC);
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'reconcile.json'))).toBe(true);
  });

  it('blocks the whole turn with zero writes when any change is unrecoverable', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fs.writeFile(path.join(fx.ws, 'b.txt'), 'b-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    await fs.writeFile(path.join(fx.ws, 'b.txt'), Buffer.from([0, 1, 2, 3]));
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const b = changeFor(reconcile, 'b.txt');
    expect(a.status).toBe('ready');
    expect(b.status).toBe('unrecoverable');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    const result = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.buckets.restored).toEqual([]);
    expect(result.buckets.failed).toEqual([]);
    expect(result.buckets.skipped.map(item => item.pathKey)).toEqual(['a.txt']);
    expect(result.buckets.skipped[0]?.code).toBe('PREFLIGHT_BLOCKED');
    expect(result.buckets.kept.map(item => item.pathKey)).toEqual(['b.txt']);
    expect(result.buckets.kept[0]?.code).toBe('UNRECOVERABLE_CHANGE');
    expect(result.issues.map(issue => issue.code)).toContain('UNRECOVERABLE_CHANGE');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect((await fs.readFile(path.join(fx.ws, 'b.txt'))).equals(Buffer.from([0, 1, 2, 3]))).toBe(true);
  });

  it('requires digest-bound source acknowledgement for every selected item and never bypasses hashes', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fs.writeFile(path.join(fx.ws, 'b.txt'), 'b-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    await fs.writeFile(path.join(fx.ws, 'b.txt'), 'b-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const b = changeFor(reconcile, 'b.txt');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const common = {
      turnId: fx.turnId,
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    };

    const noAck = await restoreFile(fx.store, { ...common, fileId: a.fileId, sourceAck: ackFor(reconcile, []) });
    expect(noAck.ok).toBe(false);
    expect(noAck.status).toBe('blocked');
    expect(noAck.issues.map(issue => issue.code)).toContain('SOURCE_NOT_CONFIRMED');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');

    const stale = await restoreFile(fx.store, {
      ...common,
      fileId: a.fileId,
      sourceAck: { reconcileDigest: '0'.repeat(64), fileIds: [a.fileId] },
    });
    expect(stale.ok).toBe(false);
    expect(stale.issues.map(issue => issue.code)).toContain('SOURCE_NOT_CONFIRMED');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');

    const partialAck = await restoreTurn(fx.store, { ...common, sourceAck: ackFor(reconcile, [a]) });
    expect(partialAck.ok).toBe(false);
    expect(partialAck.status).toBe('blocked');
    expect(partialAck.buckets.restored).toEqual([]);
    expect(partialAck.buckets.skipped.map(item => item.pathKey)).toEqual(['a.txt', 'b.txt']);
    expect(partialAck.buckets.skipped.find(item => item.pathKey === 'b.txt')?.code).toBe('SOURCE_NOT_CONFIRMED');
    expect(partialAck.issues.some(issue => issue.code === 'SOURCE_NOT_CONFIRMED' && issue.pathKey === 'b.txt')).toBe(true);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'b.txt'), 'utf8')).toBe('b-after\n');

    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'external-a\n');
    const acknowledgedButChanged = await restoreFile(fx.store, {
      ...common,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
    });
    expect(acknowledgedButChanged.ok).toBe(false);
    expect(acknowledgedButChanged.status).toBe('blocked');
    expect(acknowledgedButChanged.buckets.skipped[0]?.code).toBe('TARGET_CHANGED');
    expect(acknowledgedButChanged.issues.map(issue => issue.code)).toContain('TARGET_CHANGED');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('external-a\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
  });

  it('rejects forged IDs and forbidden path/hash/force request fields with zero writes', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const common = {
      turnId: fx.turnId,
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    };

    // Another turn's well-formed fileId must not resolve in this turn.
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: 'turn-2' });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'turn-2-after\n');
    const reconcile2 = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: 'turn-2' });
    const other = changeFor(reconcile2, 'a.txt');
    const crossTurn = await restoreFile(fx.store, { ...common, fileId: other.fileId, sourceAck: ackFor(reconcile, [a]) });
    expect(crossTurn.ok).toBe(false);
    expect(crossTurn.issues.map(issue => issue.code)).toContain('FILE_ID_UNKNOWN');
    expect(crossTurn.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('turn-2-after\n');

    const unknown = await restoreFile(fx.store, { ...common, fileId: 'f'.repeat(64), sourceAck: ackFor(reconcile, [a]) });
    expect(unknown.ok).toBe(false);
    expect(unknown.issues.map(issue => issue.code)).toContain('FILE_ID_UNKNOWN');
    const pathLike = await restoreFile(fx.store, { ...common, fileId: '../a.txt', sourceAck: ackFor(reconcile, [a]) });
    expect(pathLike.ok).toBe(false);
    expect(pathLike.issues.map(issue => issue.code)).toContain('FILE_ID_UNKNOWN');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('turn-2-after\n');

    const withForbiddenFields = {
      ...common,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      force: true,
      path: 'a.txt',
      hash: '0'.repeat(64),
    } as unknown as RestoreFileRequest;
    await expect(restoreFile(fx.store, withForbiddenFields)).rejects.toThrow(/does not accept field/);
    const withBadTurn = { ...common, turnId: '../escape', fileId: a.fileId, sourceAck: ackFor(reconcile, [a]) };
    await expect(restoreFile(fx.store, withBadTurn)).rejects.toMatchObject({ code: 'TURN_ID_INVALID' });
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('turn-2-after\n');
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
  });

  it('blocks on any dirty document, fails closed when the adapter fails, and stops if dirtiness appears after preflight', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fs.writeFile(path.join(fx.ws, 'b.txt'), 'b-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    await fs.writeFile(path.join(fx.ws, 'b.txt'), 'b-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const host = makeHostState(fx.turnId);
    const targetDirty = makeDirty([path.join(fx.ws, 'a.txt')]);

    const blockedTarget = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: targetDirty.adapter,
      hostState: host.adapter,
    });
    expect(blockedTarget.ok).toBe(false);
    expect(blockedTarget.issues.map(issue => issue.code)).toContain('DIRTY_DOCUMENTS');
    expect(blockedTarget.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');

    const unrelatedDirty = makeDirty([path.join(fx.parent, 'unrelated.txt')]);
    const blockedWhole = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: unrelatedDirty.adapter,
      hostState: host.adapter,
    });
    expect(blockedWhole.ok).toBe(false);
    expect(blockedWhole.issues.map(issue => issue.code)).toContain('DIRTY_DOCUMENTS');
    expect(blockedWhole.buckets.skipped.map(item => item.pathKey)).toEqual(['a.txt', 'b.txt']);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'b.txt'), 'utf8')).toBe('b-after\n');

    const brokenAdapter: DirtyDocumentAdapter = { listDirtyPaths: () => { throw new Error('editor inventory failed'); } };
    const unavailable = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: brokenAdapter,
      hostState: host.adapter,
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.issues.map(issue => issue.code)).toContain('DIRTY_STATE_UNAVAILABLE');
    expect(unavailable.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');

    const lateDirty = makeDirty();
    const hooks: RestoreHooks = {
      beforeCommit: item => {
        if (item.pathKey === 'a.txt') lateDirty.state.paths.push(path.join(fx.parent, 'new-dirty.txt'));
      },
    };
    const result = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: lateDirty.adapter,
      hostState: host.adapter,
      hooks,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.buckets.restored).toEqual([]);
    expect(result.buckets.failed.map(item => item.pathKey)).toEqual(['a.txt']);
    expect(result.buckets.failed[0]?.code).toBe('DIRTY_DOCUMENTS');
    expect(result.buckets.skipped.map(item => item.pathKey)).toEqual(['b.txt']);
    expect(result.buckets.skipped[0]?.code).toBe('STOPPED_AFTER_FAILURE');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'b.txt'), 'utf8')).toBe('b-after\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
  });

  it('stops mid-turn on an injected commit failure, keeps completed items, skips the rest and cleans its temp', async () => {
    const fx = await makeFixture();
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(fx.ws, name), name + '-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(fx.ws, name), name + '-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const seen: string[] = [];
    const hooks: RestoreHooks = {
      beforeCommit: item => {
        if (item.pathKey === 'b.txt') throw new Error('injected disk failure');
      },
      beforeItem: item => {
        seen.push(item.pathKey);
      },
    };

    const result = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
      hooks,
    });

    expect(seen).toEqual(['a.txt', 'b.txt']);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('partially_restored');
    expect(result.buckets.restored.map(item => item.pathKey)).toEqual(['a.txt']);
    expect(result.buckets.failed.map(item => item.pathKey)).toEqual(['b.txt']);
    expect(result.buckets.failed[0]?.code).toBe('EXECUTION_FAILED');
    expect(result.buckets.skipped.map(item => item.pathKey)).toEqual(['c.txt']);
    expect(result.buckets.skipped[0]?.code).toBe('STOPPED_AFTER_FAILURE');
    expect(result.issues.map(issue => issue.code)).toContain('EXECUTION_FAILED');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a.txt-before\n');
    expect(await fs.readFile(path.join(fx.ws, 'b.txt'), 'utf8')).toBe('b.txt-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'c.txt'), 'utf8')).toBe('c.txt-after\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(result.snapshotRetained).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'baseline.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'reconcile.json'))).toBe(true);
    expect((await fx.store.readBlob(changeFor(reconcile, 'a.txt').beforeSha256 as string)).length).toBeGreaterThan(0);
  });

  it('revalidates review and host state before commit and stops without writing when either changes', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const common = {
      turnId: fx.turnId,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: dirty.adapter,
    };

    const activeStart = makeHostState(fx.turnId, { activeTurnId: 'running-turn' });
    const activeResult = await restoreFile(fx.store, { ...common, hostState: activeStart.adapter });
    expect(activeResult.ok).toBe(false);
    expect(activeResult.issues.map(issue => issue.code)).toContain('ACTIVE_TASK');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');

    const wrongTurn = makeHostState(fx.turnId, { pendingReviewTurnId: 'some-other-turn' });
    const wrongResult = await restoreFile(fx.store, { ...common, hostState: wrongTurn.adapter });
    expect(wrongResult.ok).toBe(false);
    expect(wrongResult.issues.map(issue => issue.code)).toContain('TURN_NOT_CURRENT_REVIEW');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');

    const missingAdapter = await restoreFile(fx.store, {
      ...common,
      hostState: undefined as unknown as RestoreHostStateAdapter,
    });
    expect(missingAdapter.ok).toBe(false);
    expect(missingAdapter.issues.map(issue => issue.code)).toContain('HOST_STATE_UNAVAILABLE');
    expect(missingAdapter.buckets.restored).toEqual([]);

    const hostChangeHooks: RestoreHooks = {
      beforeCommit: item => {
        if (item.pathKey === 'a.txt') host.state.activeTurnId = 'started-during-commit';
      },
    };
    const hostChangeResult = await restoreFile(fx.store, { ...common, hostState: host.adapter, hooks: hostChangeHooks });
    expect(hostChangeResult.ok).toBe(false);
    expect(hostChangeResult.status).toBe('failed');
    expect(hostChangeResult.buckets.failed[0]?.code).toBe('ACTIVE_TASK');
    expect(hostChangeResult.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
    host.state.activeTurnId = null;

    const acceptedHooks: RestoreHooks = {
      beforeCommit: async () => {
        await fx.store.markAccepted(fx.turnId);
      },
    };
    const acceptedResult = await restoreFile(fx.store, { ...common, hostState: host.adapter, hooks: acceptedHooks });
    expect(acceptedResult.ok).toBe(false);
    expect(acceptedResult.status).toBe('failed');
    expect(acceptedResult.buckets.failed[0]?.code).toBe('REVIEW_ACCEPTED');
    expect(acceptedResult.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(true);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'reconcile.json'))).toBe(true);

    const afterAccept = await restoreFile(fx.store, { ...common, hostState: host.adapter });
    expect(afterAccept.ok).toBe(false);
    expect(afterAccept.status).toBe('blocked');
    expect(afterAccept.issues.map(issue => issue.code)).toContain('REVIEW_ACCEPTED');
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
  });

  it('rejects a directory junction in the parent chain and never writes through it', async () => {
    const fx = await makeFixture();
    const insideDir = path.join(fx.ws, 'dir');
    await fs.mkdir(insideDir);
    await fs.writeFile(path.join(insideDir, 'a.txt'), 'a-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(insideDir, 'a.txt'), 'a-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'dir/a.txt');
    const outside = path.join(fx.parent, 'outside-dir');
    await fs.rename(insideDir, outside);
    const linkPath = path.join(fx.ws, 'dir');
    await fs.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();

    try {
      expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
      const result = await restoreFile(fx.store, {
        turnId: fx.turnId,
        fileId: a.fileId,
        sourceAck: ackFor(reconcile, [a]),
        dirtyDocumentAdapter: dirty.adapter,
        hostState: host.adapter,
      });
      expect(result.ok).toBe(false);
      expect(result.status).toBe('blocked');
      expect(result.buckets.restored).toEqual([]);
      expect(result.buckets.skipped[0]?.code).toBe('PATH_UNSAFE');
      expect(result.issues.map(issue => issue.code)).toContain('PATH_UNSAFE');
      expect(await fs.readFile(path.join(outside, 'a.txt'), 'utf8')).toBe('a-after\n');
      expect(await fs.readFile(path.join(linkPath, 'a.txt'), 'utf8')).toBe('a-after\n');
      expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
      expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
    } finally {
      const linkStat = await fs.lstat(linkPath).catch(() => null);
      if (linkStat?.isSymbolicLink()) await fs.rm(linkPath, { recursive: false, force: true }).catch(() => undefined);
    }
  });

  it('rejects a target replaced by a non-regular entry, a recreated deleted file and an unavailable blob', async () => {
    // (1) target replaced by a directory
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'x.txt'), 'x-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'x.txt'), 'x-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const x = changeFor(reconcile, 'x.txt');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    await fs.rm(path.join(fx.ws, 'x.txt'));
    await fs.mkdir(path.join(fx.ws, 'x.txt'));
    const nonRegular = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: x.fileId,
      sourceAck: ackFor(reconcile, [x]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });
    expect(nonRegular.ok).toBe(false);
    expect(nonRegular.buckets.skipped[0]?.code).toBe('TARGET_NOT_REGULAR');
    expect(nonRegular.issues.map(issue => issue.code)).toContain('TARGET_NOT_REGULAR');
    expect((await fs.lstat(path.join(fx.ws, 'x.txt'))).isDirectory()).toBe(true);

    // (2) a same-name file recreated for a deleted change
    const fx2 = await makeFixture('turn-deleted');
    await fs.writeFile(path.join(fx2.ws, 'gone.txt'), 'gone-before\n');
    await fx2.store.createBaseline({ workspaceRoot: fx2.ws, turnId: fx2.turnId });
    await fs.rm(path.join(fx2.ws, 'gone.txt'));
    const rec2 = await fx2.store.reconcile({ workspaceRoot: fx2.ws, turnId: fx2.turnId });
    const gone = changeFor(rec2, 'gone.txt');
    expect(gone.changeType).toBe('deleted');
    await fs.writeFile(path.join(fx2.ws, 'gone.txt'), 'external-recreated\n');
    const host2 = makeHostState(fx2.turnId);
    const dirty2 = makeDirty();
    const recreated = await restoreFile(fx2.store, {
      turnId: fx2.turnId,
      fileId: gone.fileId,
      sourceAck: ackFor(rec2, [gone]),
      dirtyDocumentAdapter: dirty2.adapter,
      hostState: host2.adapter,
    });
    expect(recreated.ok).toBe(false);
    expect(recreated.status).toBe('blocked');
    expect(recreated.buckets.skipped[0]?.code).toBe('TARGET_RECREATED');
    expect(await fs.readFile(path.join(fx2.ws, 'gone.txt'), 'utf8')).toBe('external-recreated\n');

    // (3) corrupt baseline blob in CAS
    const fx3 = await makeFixture('turn-corrupt');
    await fs.writeFile(path.join(fx3.ws, 'blob.txt'), 'blob-before\n');
    await fx3.store.createBaseline({ workspaceRoot: fx3.ws, turnId: fx3.turnId });
    await fs.writeFile(path.join(fx3.ws, 'blob.txt'), 'blob-after\n');
    const rec3 = await fx3.store.reconcile({ workspaceRoot: fx3.ws, turnId: fx3.turnId });
    const blobChange = changeFor(rec3, 'blob.txt');
    const blobHash = blobChange.beforeSha256 as string;
    const blobPath = path.join(fx3.storage, 'objects', blobHash.slice(0, 2), blobHash);
    await fs.writeFile(blobPath, Buffer.from('corrupted object bytes'));
    const host3 = makeHostState(fx3.turnId);
    const dirty3 = makeDirty();
    const corrupt = await restoreFile(fx3.store, {
      turnId: fx3.turnId,
      fileId: blobChange.fileId,
      sourceAck: ackFor(rec3, [blobChange]),
      dirtyDocumentAdapter: dirty3.adapter,
      hostState: host3.adapter,
    });
    expect(corrupt.ok).toBe(false);
    expect(corrupt.buckets.skipped[0]?.code).toBe('BLOB_INVALID');
    expect(corrupt.issues.map(issue => issue.code)).toContain('BLOB_INVALID');
    expect(await fs.readFile(path.join(fx3.ws, 'blob.txt'), 'utf8')).toBe('blob-after\n');
    expect(await listTempFiles(fx3.ws)).toEqual([]);
  });

  it('rejects an unstable/moved workspace root and turns that are missing or not settled', async () => {
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const moved = path.join(fx.parent, 'ws-moved');
    await fs.rename(fx.ws, moved);
    await fs.mkdir(fx.ws);
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    const rootResult = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });
    expect(rootResult.ok).toBe(false);
    expect(rootResult.status).toBe('blocked');
    expect(rootResult.issues.map(issue => issue.code)).toContain('ROOT_MISMATCH');
    expect(rootResult.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await fs.readFile(path.join(moved, 'a.txt'), 'utf8')).toBe('a-after\n');

    const missing = await restoreFile(fx.store, {
      turnId: 'no-such-turn',
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: makeHostState('no-such-turn').adapter,
    });
    expect(missing.ok).toBe(false);
    expect(missing.issues.map(issue => issue.code)).toContain('SNAPSHOT_MISSING');

    const fx2 = await makeFixture('turn-unsettled');
    await fs.writeFile(path.join(fx2.ws, 'pending.txt'), 'pending\n');
    await fx2.store.createBaseline({ workspaceRoot: fx2.ws, turnId: fx2.turnId });
    const unsettled = await restoreTurn(fx2.store, {
      turnId: fx2.turnId,
      sourceAck: { reconcileDigest: '0'.repeat(64), fileIds: [] },
      dirtyDocumentAdapter: makeDirty().adapter,
      hostState: makeHostState(fx2.turnId).adapter,
    });
    expect(unsettled.ok).toBe(false);
    expect(unsettled.issues.map(issue => issue.code)).toContain('TURN_NOT_SETTLED');
    expect(await fs.readFile(path.join(fx2.ws, 'pending.txt'), 'utf8')).toBe('pending\n');
  });

  it('rechecks target identity/hash before commit, refuses same-byte same-name rebuild and cleans unmodified temp', async () => {
    // same-name rebuild with identical bytes between preflight and commit
    const fx = await makeFixture();
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'a.txt'), 'a-after\n');
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'a.txt');
    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const rebuiltHooks: RestoreHooks = {
      beforeCommit: async () => {
        const target = path.join(fx.ws, 'a.txt');
        await fs.rename(target, path.join(fx.ws, 'a.txt.old'));
        await fs.writeFile(target, 'a-after\n');
      },
    };
    const rebuilt = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: a.fileId,
      sourceAck: ackFor(reconcile, [a]),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
      hooks: rebuiltHooks,
    });
    expect(rebuilt.ok).toBe(false);
    expect(rebuilt.status).toBe('failed');
    expect(rebuilt.buckets.failed[0]?.code).toBe('TARGET_RECREATED');
    expect(rebuilt.buckets.restored).toEqual([]);
    expect(await fs.readFile(path.join(fx.ws, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);

    // tampered temp before commit: never renamed, target untouched, externally modified temp retained
    const fx2 = await makeFixture('turn-tamper');
    await fs.writeFile(path.join(fx2.ws, 'a.txt'), 'baseline-content\n');
    await fx2.store.createBaseline({ workspaceRoot: fx2.ws, turnId: fx2.turnId });
    await fs.writeFile(path.join(fx2.ws, 'a.txt'), 'turn-end-content\n');
    const rec2 = await fx2.store.reconcile({ workspaceRoot: fx2.ws, turnId: fx2.turnId });
    const a2 = changeFor(rec2, 'a.txt');
    const tamperHooks: RestoreHooks = {
      beforeCommit: async (_item, tempPath) => {
        if (tempPath) await fs.writeFile(tempPath, 'malicious replacement\n');
      },
    };
    const tampered = await restoreFile(fx2.store, {
      turnId: fx2.turnId,
      fileId: a2.fileId,
      sourceAck: ackFor(rec2, [a2]),
      dirtyDocumentAdapter: makeDirty().adapter,
      hostState: makeHostState(fx2.turnId).adapter,
      hooks: tamperHooks,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.status).toBe('failed');
    expect(tampered.buckets.failed[0]?.code).toBe('TEMP_UNSAFE');
    expect(tampered.buckets.restored).toEqual([]);
    expect(tampered.issues.map(issue => issue.code)).toContain('TEMP_UNSAFE');
    expect(tampered.issues.map(issue => issue.code)).toContain('CLEANUP_INCOMPLETE');
    expect(await fs.readFile(path.join(fx2.ws, 'a.txt'), 'utf8')).toBe('turn-end-content\n');
    expect((await listTempFiles(fx2.ws)).length).toBe(1);

    // modified file deleted by external process before commit is not recreated/swallowed
    const fx3 = await makeFixture('turn-missing');
    await fs.writeFile(path.join(fx3.ws, 'a.txt'), 'a-before\n');
    await fx3.store.createBaseline({ workspaceRoot: fx3.ws, turnId: fx3.turnId });
    await fs.writeFile(path.join(fx3.ws, 'a.txt'), 'a-after\n');
    const rec3 = await fx3.store.reconcile({ workspaceRoot: fx3.ws, turnId: fx3.turnId });
    const a3 = changeFor(rec3, 'a.txt');
    const vanishHooks: RestoreHooks = {
      beforeCommit: async () => {
        await fs.rm(path.join(fx3.ws, 'a.txt'));
      },
    };
    const vanished = await restoreFile(fx3.store, {
      turnId: fx3.turnId,
      fileId: a3.fileId,
      sourceAck: ackFor(rec3, [a3]),
      dirtyDocumentAdapter: makeDirty().adapter,
      hostState: makeHostState(fx3.turnId).adapter,
      hooks: vanishHooks,
    });
    expect(vanished.ok).toBe(false);
    expect(vanished.status).toBe('failed');
    expect(vanished.buckets.failed[0]?.code).toBe('TARGET_MISSING');
    await expect(fs.lstat(path.join(fx3.ws, 'a.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listTempFiles(fx3.ws)).toEqual([]);
  });

  it('fails closed when the parent directory of a deleted file is gone instead of creating directories', async () => {
    const fx = await makeFixture();
    await fs.mkdir(path.join(fx.ws, 'docs'));
    await fs.writeFile(path.join(fx.ws, 'docs', 'gone.txt'), 'gone-before\n');
    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.rm(path.join(fx.ws, 'docs'), { recursive: true });
    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const gone = changeFor(reconcile, 'docs/gone.txt');
    const result = await restoreFile(fx.store, {
      turnId: fx.turnId,
      fileId: gone.fileId,
      sourceAck: ackFor(reconcile, [gone]),
      dirtyDocumentAdapter: makeDirty().adapter,
      hostState: makeHostState(fx.turnId).adapter,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.buckets.skipped[0]?.code).toBe('PATH_UNSAFE');
    await expect(fs.lstat(path.join(fx.ws, 'docs'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('marks real file/directory type switches unrecoverable in reconcile and blocks single/turn restore with zero writes', async () => {
    const fx = await makeFixture('turn-type-switch');
    await fs.writeFile(path.join(fx.ws, 'file-to-dir'), 'baseline file to dir\n');
    await fs.writeFile(path.join(fx.ws, 'file-to-empty-dir'), 'baseline file to empty dir\n');
    await fs.mkdir(path.join(fx.ws, 'dir-to-file'));
    await fs.writeFile(path.join(fx.ws, 'dir-to-file', 'item.txt'), 'baseline child to remove\n');
    await fs.writeFile(path.join(fx.ws, '.env'), 'BASELINE_SECRET=1\n');
    await fs.writeFile(path.join(fx.ws, 'normal.txt'), 'normal-before\n');

    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });

    await fs.rm(path.join(fx.ws, 'file-to-dir'));
    await fs.mkdir(path.join(fx.ws, 'file-to-dir'));
    await fs.writeFile(path.join(fx.ws, 'file-to-dir', 'child.txt'), 'child under former file\n');
    await fs.rm(path.join(fx.ws, 'file-to-empty-dir'));
    await fs.mkdir(path.join(fx.ws, 'file-to-empty-dir'));
    await fs.rm(path.join(fx.ws, 'dir-to-file'), { recursive: true });
    await fs.writeFile(path.join(fx.ws, 'dir-to-file'), 'directory replaced by file\n');
    await fs.rm(path.join(fx.ws, '.env'));
    await fs.mkdir(path.join(fx.ws, '.env'));
    await fs.writeFile(path.join(fx.ws, '.env', 'nested.txt'), 'nested under excluded boundary\n');
    await fs.writeFile(path.join(fx.ws, 'normal.txt'), 'normal-after\n');

    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const expectedUnrecoverable: Array<[string, ChangeType]> = [
      ['file-to-dir', 'deleted'],
      ['file-to-dir/child.txt', 'added'],
      ['file-to-empty-dir', 'deleted'],
      ['dir-to-file/item.txt', 'deleted'],
      ['dir-to-file', 'added'],
      ['.env/nested.txt', 'added'],
    ];
    for (const [pathKey, changeType] of expectedUnrecoverable) {
      const entry = changeFor(reconcile, pathKey);
      expect(entry).toMatchObject({ changeType, status: 'unrecoverable', recoverable: false });
      expect(entry.reason).toBeTruthy();
    }
    // The normal modification stays ready; reconcile never labels a type switch ready.
    const normal = changeFor(reconcile, 'normal.txt');
    expect(normal.status).toBe('ready');
    expect(reconcile.changes.some(c => c.status === 'ready' && expectedUnrecoverable.some(([p]) => p === c.pathKey))).toBe(false);

    const host = makeHostState(fx.turnId);
    const dirty = makeDirty();
    const beforeFingerprint = await treeFingerprint(fx.ws);

    // Single-file restore of every unrecoverable type-switch entry refuses cleanly without touching disk.
    for (const [pathKey] of expectedUnrecoverable) {
      const target = changeFor(reconcile, pathKey);
      const single = await restoreFile(fx.store, {
        turnId: fx.turnId,
        fileId: target.fileId,
        sourceAck: ackFor(reconcile, [target]),
        dirtyDocumentAdapter: dirty.adapter,
        hostState: host.adapter,
      });
      expect(single.ok).toBe(false);
      expect(single.status).toBe('blocked');
      expect(single.buckets.restored).toEqual([]);
      expect(single.buckets.failed).toEqual([]);
      expect(single.buckets.skipped.map(item => item.code)).toEqual(['UNRECOVERABLE_CHANGE']);
      expect(single.issues.map(issue => issue.code)).toContain('UNRECOVERABLE_CHANGE');
      expect(single.snapshotRetained).toBe(true);
    }
    expect(await treeFingerprint(fx.ws)).toBe(beforeFingerprint);

    // Whole-turn restore must not silently drop type-switch blockers and restore normal.txt.
    const whole = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: dirty.adapter,
      hostState: host.adapter,
    });
    expect(whole.ok).toBe(false);
    expect(whole.status).toBe('blocked');
    expect(whole.buckets.restored).toEqual([]);
    expect(whole.buckets.failed).toEqual([]);
    expect(whole.buckets.skipped.map(item => item.pathKey)).toEqual(['normal.txt']);
    const keptPaths = whole.buckets.kept.filter(item => item.code === 'UNRECOVERABLE_CHANGE').map(item => item.pathKey);
    for (const [pathKey] of expectedUnrecoverable) expect(keptPaths).toContain(pathKey);
    expect(whole.issues.filter(issue => issue.code === 'UNRECOVERABLE_CHANGE').length).toBe(expectedUnrecoverable.length);
    expect(await treeFingerprint(fx.ws)).toBe(beforeFingerprint);
    expect(await fs.readFile(path.join(fx.ws, 'normal.txt'), 'utf8')).toBe('normal-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'file-to-dir', 'child.txt'), 'utf8')).toBe('child under former file\n');
    expect((await fs.lstat(path.join(fx.ws, 'file-to-empty-dir'))).isDirectory()).toBe(true);
    expect(await listTempFiles(fx.ws)).toEqual([]);
    expect(existsSync(path.join(fx.storage, 'turns', fx.turnId, 'accepted.json'))).toBe(false);
    const stillStored = await fx.store.loadTurn(fx.turnId);
    expect(stillStored.reconcile?.digest).toBe(reconcile.digest);
  });

  it('restores ready files alongside changed policy-excluded files/directories without false cover conflicts', async () => {
    const fx = await makeFixture('turn-excluded-cover');
    await fs.mkdir(path.join(fx.ws, 'keep'));
    await fs.mkdir(path.join(fx.ws, 'gone'));
    await fs.mkdir(path.join(fx.ws, 'node_modules'));
    await fs.writeFile(path.join(fx.ws, 'keep', 'a.txt'), 'a-before\n');
    await fs.writeFile(path.join(fx.ws, 'gone', 'b.txt'), 'b-before\n');
    await fs.writeFile(path.join(fx.ws, '.env'), 'SECRET=before\n');
    await fs.writeFile(path.join(fx.ws, 'node_modules', 'pkg.js'), 'module-before\n');

    await fx.store.createBaseline({ workspaceRoot: fx.ws, turnId: fx.turnId });
    await fs.writeFile(path.join(fx.ws, 'keep', 'a.txt'), 'a-after\n');
    await fs.rm(path.join(fx.ws, 'gone', 'b.txt'));
    await fs.writeFile(path.join(fx.ws, '.env'), 'SECRET=after\n');
    await fs.writeFile(path.join(fx.ws, 'node_modules', 'pkg.js'), 'module-after\n');
    await fs.writeFile(path.join(fx.ws, 'node_modules', 'new-dep.js'), 'new-dep\n');

    const reconcile = await fx.store.reconcile({ workspaceRoot: fx.ws, turnId: fx.turnId });
    const a = changeFor(reconcile, 'keep/a.txt');
    const b = changeFor(reconcile, 'gone/b.txt');
    expect(a).toMatchObject({ changeType: 'modified', status: 'ready' });
    expect(b).toMatchObject({ changeType: 'deleted', status: 'ready' });
    expect(reconcile.changes.filter(c => c.status === 'ready').map(c => c.pathKey)).toEqual(['gone/b.txt', 'keep/a.txt']);
    // Excluded boundaries stay non-restorable metadata entries, never blocking covered peers.
    expect(changeFor(reconcile, '.env').status).toBe('excluded');
    expect(reconcile.excluded.some(e => e.pathKey === 'node_modules' || e.pathKey.startsWith('node_modules'))).toBe(true);

    const result = await restoreTurn(fx.store, {
      turnId: fx.turnId,
      sourceAck: ackFor(reconcile),
      dirtyDocumentAdapter: makeDirty().adapter,
      hostState: makeHostState(fx.turnId).adapter,
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe('restored');
    expect(result.buckets.failed).toEqual([]);
    expect(result.buckets.restored.map(item => item.pathKey).sort()).toEqual(['gone/b.txt', 'keep/a.txt']);
    expect(await fs.readFile(path.join(fx.ws, 'keep', 'a.txt'), 'utf8')).toBe('a-before\n');
    expect(await fs.readFile(path.join(fx.ws, 'gone', 'b.txt'), 'utf8')).toBe('b-before\n');
    expect(await fs.readFile(path.join(fx.ws, '.env'), 'utf8')).toBe('SECRET=after\n');
    expect(await fs.readFile(path.join(fx.ws, 'node_modules', 'pkg.js'), 'utf8')).toBe('module-after\n');
    expect(await fs.readFile(path.join(fx.ws, 'node_modules', 'new-dep.js'), 'utf8')).toBe('new-dep\n');
    expect(await listTempFiles(fx.ws)).toEqual([]);
  });
});
