import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SessionController } from '../src/extension/session/sessionController.js';
import { CheckpointStore, PROMPT_STATE_FILE } from '../src/extension/checkpoint/store.js';
import { CheckpointService } from '../src/extension/checkpoint/service.js';
import type { RestoreSourceAck } from '../src/extension/checkpoint/restore.js';
import type { ReconciledManifest } from '../src/extension/checkpoint/types.js';
import { defaultCapabilities, MockAgentClient } from './mockAgentClient.js';

const cleanups: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    const dir = cleanups.pop() as string;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

const tick = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

async function seedWorkspace(prefix = 'dsh-svc-ws-'): Promise<{ ws: string; storeDir: string }> {
  const ws = await makeTempDir(prefix);
  const storeDir = path.join(await makeTempDir('dsh-svc-store-parent-'), 'checkpoints');
  await fs.writeFile(path.join(ws, 'a.txt'), 'baseline\n');
  await fs.writeFile(path.join(ws, 'b.txt'), 'b0\n');
  return { ws, storeDir };
}

function ackFor(reconcile: ReconciledManifest, onlyFileId?: string): RestoreSourceAck {
  const ready = reconcile.changes.filter(c => c.status === 'ready');
  return {
    reconcileDigest: reconcile.digest,
    fileIds: onlyFileId ? [onlyFileId] : ready.map(c => c.fileId),
  };
}

async function snapshotTreeBytes(rootDir: string): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(full);
      else {
        const bytes = await fs.readFile(full);
        out.push([path.relative(rootDir, full), createHash('sha256').update(bytes).digest('hex')]);
      }
    }
  }
  await walk(rootDir);
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

describe('CheckpointService createBaseline dirty-document and storage gates', () => {
  it('awaits listDirtyPaths and rejects dirty documents before any store scan/write with zero Prompt and no auto-save', async () => {
    const { ws, storeDir } = await seedWorkspace();
    let dirtyReads = 0;
    const adapter = {
      listDirtyPaths: async () => {
        await Promise.resolve();
        dirtyReads += 1;
        return [path.join(ws, 'a.txt')];
      },
    };
    const service = new CheckpointService({ rootDir: storeDir, workspaceRoot: ws, minFreeBytes: 0, dirtyDocumentAdapter: adapter });
    const storeCreate = vi.spyOn(CheckpointStore.prototype, 'createBaseline');
    const storeReconcile = vi.spyOn(CheckpointStore.prototype, 'reconcile');
    const storeCanonical = vi.spyOn(CheckpointStore.prototype, 'getCanonicalRoot');

    await expect(service.createBaseline({ turnId: 'turn-dirty-svc' })).rejects.toMatchObject({
      code: 'DIRTY_DOCUMENTS',
      message: expect.stringMatching(/save or cancel/i),
    });
    expect(dirtyReads).toBe(1);
    expect(storeCreate).not.toHaveBeenCalled();
    expect(storeReconcile).not.toHaveBeenCalled();
    expect(storeCanonical).not.toHaveBeenCalled();
    expect(existsSync(storeDir)).toBe(false);

    // Full controller seam: preparing fails before baseline write and sends zero Prompt / cancel.
    const client = new MockAgentClient(defaultCapabilities());
    let seq = 0;
    const controller = new SessionController('zh-CN', () => {}, {
      createId: () => `dirty-turn-${++seq}`, checkpoint: service, shutdownTimeoutMs: 1000,
    });
    try {
      controller.setEnvironment(
        { state: 'ready', agentName: 'mock', dshPath: 'bin.js', capabilities: client.capabilities },
        { client, connectionId: 'conn-dirty', root: ws, capabilities: client.capabilities },
      );
      client.newRequests[0]!.d.resolve({ sessionId: 's-dirty', configOptions: [] });
      await tick(20);
      controller.edit({
        type: 'draft/update', draftEpoch: controller.snapshot().state.draftEpoch,
        clientId: 'test-view', sequence: 1, editId: 'edit-dirty-1', text: 'must not be sent',
      });
      await controller.prompt({ operationId: 'op-dirty-1', draftEpoch: controller.snapshot().state.draftEpoch });
      await tick(20);
      expect(client.promptRequests).toHaveLength(0);
      expect(client.cancelCalls).toHaveLength(0);
      expect(storeCreate).not.toHaveBeenCalled();
      expect(existsSync(storeDir)).toBe(false);
      const state = controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.error?.message).toContain('DIRTY_DOCUMENTS');
    } finally {
      controller.dispose();
    }
  });

  it('fails closed with DIRTY_STATE_UNAVAILABLE on adapter throw or malformed path lists with zero store calls', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const badResults: unknown[] = [undefined, null, 'a.txt', { paths: [] }, [123], [''], ['   '], ['bad\0path']];
    for (const value of badResults) {
      const service = new CheckpointService({
        rootDir: storeDir, workspaceRoot: ws, minFreeBytes: 0,
        dirtyDocumentAdapter: { listDirtyPaths: () => value as string[] },
      });
      await expect(service.createBaseline({ turnId: 'turn-malformed' })).rejects.toMatchObject({ code: 'DIRTY_STATE_UNAVAILABLE' });
    }
    for (const failing of [
      () => { throw new Error('sync vscode dirty failure'); },
      async () => { throw new Error('async vscode dirty failure'); },
    ]) {
      const service = new CheckpointService({
        rootDir: storeDir, workspaceRoot: ws, minFreeBytes: 0,
        dirtyDocumentAdapter: { listDirtyPaths: failing },
      });
      await expect(service.createBaseline({ turnId: 'turn-throw' })).rejects.toMatchObject({
        code: 'DIRTY_STATE_UNAVAILABLE', cause: expect.objectContaining({ message: expect.stringContaining('dirty failure') }),
      });
    }
    const noFn = new CheckpointService({
      rootDir: storeDir, workspaceRoot: ws, minFreeBytes: 0,
      dirtyDocumentAdapter: {} as never,
    });
    await expect(noFn.createBaseline({ turnId: 'turn-no-fn' })).rejects.toMatchObject({ code: 'DIRTY_STATE_UNAVAILABLE' });
    expect(existsSync(storeDir)).toBe(false);
  });

  it('represents missing/blank rootDir as STORAGE_UNAVAILABLE across every operation without temp fallback', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const tempPrefix = `vscode-dsh-checkpoints-${process.pid}`;
    const tempBefore = (await fs.readdir(os.tmpdir())).filter(n => n.startsWith(tempPrefix));
    const variants = [
      new CheckpointService({ workspaceRoot: ws }),
      new CheckpointService({ rootDir: '', workspaceRoot: ws }),
      new CheckpointService({ rootDir: '   ', workspaceRoot: ws }),
    ];
    const ack: RestoreSourceAck = { reconcileDigest: 'a'.repeat(64), fileIds: [] };
    for (const service of variants) {
      expect(service.isStorageAvailable).toBe(false);
      expect(() => service.store).toThrowError(expect.objectContaining({ code: 'STORAGE_UNAVAILABLE' }));
      await expect(service.createBaseline({ turnId: 't-unavail' })).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.reconcile({ turnId: 't-unavail', outcome: 'completed' })).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.restoreFile({ turnId: 't-unavail', fileId: 'b'.repeat(64), sourceAck: ack })).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.restoreTurn({ turnId: 't-unavail', sourceAck: ack })).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.restore({ turnId: 't-unavail', sourceAck: ack })).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.loadTurn('t-unavail')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.loadDiffPair('t-unavail', 'b'.repeat(64))).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.readBlob('a'.repeat(64))).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.markAccepted('t-unavail')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      expect(() => service.markPromptSent('t-unavail')).toThrowError(expect.objectContaining({ code: 'STORAGE_UNAVAILABLE' }));
      await expect(service.isAccepted('t-unavail')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.listRecoveryCandidates()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.getRecoveryCandidate('t-unavail')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.deleteTurn('t-unavail')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.clearTurn('t-unavail')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.clearAcceptedTurns()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      await expect(service.pruneUnreferencedBlobs()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      expect(existsSync(storeDir)).toBe(false);
    }
    const tempAfter = (await fs.readdir(os.tmpdir())).filter(n => n.startsWith(tempPrefix));
    expect(tempAfter).toEqual(tempBefore);
  });

  it('keeps constructor(store) and options.store compatibility', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const store = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const positional = new CheckpointService(store, { workspaceRoot: ws, minFreeBytes: 0 });
    const optioned = new CheckpointService({ store, workspaceRoot: ws, minFreeBytes: 0 });
    expect(positional.store).toBe(store);
    expect(optioned.store).toBe(store);
    expect(positional.isStorageAvailable).toBe(true);
    await positional.createBaseline({ turnId: 'turn-compat' });
    expect((await optioned.loadTurn('turn-compat')).baseline.turnId).toBe('turn-compat');
  });

  it('exposes synchronous markPromptSent and re-reads promptState across windows', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const storeA = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const storeB = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const winA = new CheckpointService({ store: storeA, workspaceRoot: ws });
    const winB = new CheckpointService({ store: storeB, workspaceRoot: ws });
    const markerPath = path.join(storeDir, 'turns', 't-sync-marker', PROMPT_STATE_FILE);

    await winA.createBaseline({ turnId: 't-sync-marker' });
    expect((await winB.getRecoveryCandidate('t-sync-marker'))?.promptState).toBe('UNSENT');
    expect(await winB.listRecoveryCandidates()).toEqual([]);
    expect(JSON.parse(await fs.readFile(markerPath, 'utf8'))).toMatchObject({ state: 'UNSENT' });

    expect(winB.markPromptSent('t-sync-marker')).toBeUndefined();
    expect((await winA.getRecoveryCandidate('t-sync-marker'))?.promptState).toBe('SENT');
    expect((await winA.listRecoveryCandidates()).map(candidate => candidate.turnId)).toEqual(['t-sync-marker']);
    expect(JSON.parse(await fs.readFile(markerPath, 'utf8'))).toMatchObject({ state: 'SENT' });
  });
});

describe('CheckpointService sourceAck authority and protected restore', () => {
  it('throws SOURCE_ACK_REQUIRED without store calls for missing sourceAck and lets engine validate explicit sourceAck', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const store = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const service = new CheckpointService({ store, workspaceRoot: ws });
    await service.createBaseline({ turnId: 'turn-ack' });
    await fs.writeFile(path.join(ws, 'a.txt'), 'agent edit\n');
    const reconcile = await service.reconcile({ turnId: 'turn-ack', outcome: 'completed' });
    const aChange = reconcile.changes.find(c => c.pathKey === 'a.txt')!;

    const loadTurnSpy = vi.spyOn(store, 'loadTurn');
    const loadBaselineSpy = vi.spyOn(store, 'loadBaseline');
    const loadReconcileSpy = vi.spyOn(store, 'loadReconcile');
    await expect(service.restoreTurn({ turnId: 'turn-ack' })).rejects.toMatchObject({ code: 'SOURCE_ACK_REQUIRED' });
    await expect(service.restoreFile({ turnId: 'turn-ack', fileId: aChange.fileId })).rejects.toMatchObject({ code: 'SOURCE_ACK_REQUIRED' });
    await expect(service.restore({ turnId: 'turn-ack' })).rejects.toMatchObject({ code: 'SOURCE_ACK_REQUIRED' });
    await expect(service.restore({ turnId: 'turn-ack', fileId: aChange.fileId })).rejects.toMatchObject({ code: 'SOURCE_ACK_REQUIRED' });
    expect(loadTurnSpy).not.toHaveBeenCalled();
    expect(loadBaselineSpy).not.toHaveBeenCalled();
    expect(loadReconcileSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(ws, 'a.txt'), 'utf8')).toBe('agent edit\n');

    // Explicit wrong digest -> engine blocks with SOURCE_NOT_CONFIRMED and zero writes.
    const wrongDigest = await service.restoreTurn({
      turnId: 'turn-ack', sourceAck: { reconcileDigest: '0'.repeat(64), fileIds: [aChange.fileId] },
    });
    expect(wrongDigest.status).toBe('blocked');
    expect(wrongDigest.issues.some(i => i.code === 'SOURCE_NOT_CONFIRMED')).toBe(true);
    expect(await fs.readFile(path.join(ws, 'a.txt'), 'utf8')).toBe('agent edit\n');

    // Explicit partial fileIds for whole-turn restore -> engine blocks, no auto fill.
    const partial = await service.restoreTurn({
      turnId: 'turn-ack',
      sourceAck: { reconcileDigest: reconcile.digest, fileIds: [] },
    });
    expect(partial.status).toBe('blocked');
    expect(partial.issues.some(i => i.code === 'SOURCE_NOT_CONFIRMED')).toBe(true);

    // Explicit host ack for exact digest/fileIds restores via protected engine.
    const restored = await service.restoreTurn({ turnId: 'turn-ack', sourceAck: ackFor(reconcile) });
    expect(restored.status).toBe('restored');
    expect(await fs.readFile(path.join(ws, 'a.txt'), 'utf8')).toBe('baseline\n');
  });
});

describe('CheckpointService read-only recovery discovery and current re-read', () => {
  it('discovers only unaccepted turns for canonical workspace root and re-reads cross-window commits without side effects', async () => {
    const parent = await makeTempDir('dsh-svc-disc-');
    const wsA = path.join(parent, 'ws-a');
    const wsB = path.join(parent, 'ws-b');
    const storeDir = path.join(parent, 'private-store');
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    await fs.writeFile(path.join(wsA, 'a.txt'), 'a0\n');
    await fs.writeFile(path.join(wsB, 'a.txt'), 'b0\n');

    let scanCalls = 0;
    const storeA = new CheckpointStore({
      rootDir: storeDir, minFreeBytes: 0,
      scanHooks: { beforeScanFinish: () => { scanCalls += 1; } },
    });
    const storeB = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const winA = new CheckpointService({ store: storeA, workspaceRoot: wsA });
    const winB = new CheckpointService({ store: storeB, workspaceRoot: wsA });

    // Unreconciled (persisted baseline, no reconcile) turn in wsA.
    await winA.createBaseline({ turnId: 't-unrec' });
    // Explicitly sent before any RPC in production; this unreconciled turn is recoverable.
    expect(winA.markPromptSent('t-unrec')).toBeUndefined();
    // Sealed old baseline with no marker: must remain visible as legacy/unknown.
    await winA.createBaseline({ turnId: 't-legacy' });
    await fs.rm(path.join(storeDir, 'turns', 't-legacy', PROMPT_STATE_FILE));
    // Never-sent unreconciled baseline: discovery must not manufacture a pending review.
    await winA.createBaseline({ turnId: 't-unsent' });
    // Normal turn-end pending review.
    await winA.createBaseline({ turnId: 't-pending' });
    await fs.writeFile(path.join(wsA, 'a.txt'), 'a1\n');
    await winA.reconcile({ turnId: 't-pending', outcome: 'completed' });
    // Already accepted turn (must not appear in recovery candidates).
    await winA.createBaseline({ turnId: 't-accepted' });
    await winA.reconcile({ turnId: 't-accepted', outcome: 'completed' });
    await winA.markAccepted('t-accepted');
    // Another workspace's unaccepted turn must be filtered out by canonical baseline.rootPath.
    await winB.createBaseline({ turnId: 't-other-ws', workspaceRoot: wsB });
    // Orphan turn directory without committed baseline must be skipped harmlessly.
    await fs.mkdir(path.join(storeDir, 'turns', 'orphan-no-baseline'), { recursive: true });

    const writeSpies = [
      vi.spyOn(CheckpointStore.prototype, 'markAccepted'),
      vi.spyOn(CheckpointStore.prototype, 'markPromptSent'),
      vi.spyOn(CheckpointStore.prototype, 'reconcile'),
      vi.spyOn(CheckpointStore.prototype, 'createBaseline'),
      vi.spyOn(CheckpointStore.prototype, 'deleteTurn'),
      vi.spyOn(CheckpointStore.prototype, 'pruneUnreferencedBlobs'),
    ];
    const storeBytesBefore = await snapshotTreeBytes(storeDir);
    const wsBytesBefore = await snapshotTreeBytes(wsA);
    const scansBefore = scanCalls;

    const found = await winA.listRecoveryCandidates();
    expect(found.map(c => ({ turnId: c.turnId, captureSource: c.captureSource, promptState: c.promptState }))).toEqual([
      { turnId: 't-legacy', captureSource: null, promptState: 'LEGACY_UNKNOWN' },
      // A reconciled turn is always returned; an UNSENT marker never hides it.
      { turnId: 't-pending', captureSource: 'turn_end', promptState: 'UNSENT' },
      { turnId: 't-unrec', captureSource: null, promptState: 'SENT' },
    ]);
    expect(found.every(c => c.accepted === false)).toBe(true);
    expect(await winA.isAccepted('t-accepted')).toBe(true);
    expect(await winA.isAccepted('t-pending')).toBe(false);

    const unrec = await winA.getRecoveryCandidate('t-unrec');
    expect(unrec).toMatchObject({
      turnId: 't-unrec', reconcile: null, captureSource: null, accepted: false, promptState: 'SENT',
    });
    const unsent = await winA.getRecoveryCandidate('t-unsent');
    expect(unsent).toMatchObject({
      turnId: 't-unsent', reconcile: null, captureSource: null, accepted: false, promptState: 'UNSENT',
    });
    const legacy = await winA.getRecoveryCandidate('t-legacy');
    expect(legacy).toMatchObject({
      turnId: 't-legacy', reconcile: null, captureSource: null, accepted: false, promptState: 'LEGACY_UNKNOWN',
    });
    expect(await winA.getRecoveryCandidate('t-other-ws')).toBeNull();
    expect(await winA.getRecoveryCandidate('missing-turn')).toBeNull();

    // Non-force delete protection and no hidden cleanup by discovery.
    await expect(winA.deleteTurn('t-pending')).rejects.toMatchObject({ code: 'TURN_REVIEW_PENDING' });

    // Another window commits restart_recovery reconcile and then accepts: re-read refreshes rather than overwriting.
    const bWriteResult = await storeB.reconcile({ workspaceRoot: wsA, turnId: 't-unrec', outcome: 'interrupted', captureSource: 'restart_recovery' });
    expect(bWriteResult.captureSource).toBe('restart_recovery');
    const refreshed = await winA.getRecoveryCandidate('t-unrec', { workspaceRoot: wsA });
    expect(refreshed?.reconcile?.digest).toBe(bWriteResult.digest);
    expect(refreshed?.captureSource).toBe('restart_recovery');
    expect(refreshed?.promptState).toBe('SENT');
    await storeB.markAccepted('t-unrec');
    const afterOtherAccept = await winA.getRecoveryCandidate('t-unrec');
    expect(afterOtherAccept?.accepted).toBe(true);
    expect(afterOtherAccept?.promptState).toBe('SENT');
    expect((await winA.listRecoveryCandidates(wsA)).map(c => c.turnId)).toEqual(['t-legacy', 't-pending']);

    // Re-check pure reads on a clean spy set (exclude explicit writes above).
    for (const spy of writeSpies) spy.mockClear();
    const beforePureReads = await snapshotTreeBytes(storeDir);
    await winA.listRecoveryCandidates();
    await winA.getRecoveryCandidate('t-pending');
    await winA.isAccepted('t-accepted');
    const afterPureReads = await snapshotTreeBytes(storeDir);
    expect(afterPureReads).toEqual(beforePureReads);
    expect(await snapshotTreeBytes(wsA)).toEqual(wsBytesBefore);
    expect(scanCalls).toBe(scansBefore);
    expect(storeBytesBefore.length).toBeGreaterThan(0);
    for (const spy of writeSpies) expect(spy).not.toHaveBeenCalled();
  });

  it('fails closed on corrupt accepted marker or corrupt reconcile instead of skipping review turns', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const store = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const service = new CheckpointService({ store, workspaceRoot: ws });
    await service.createBaseline({ turnId: 't-corrupt-marker' });
    await service.reconcile({ turnId: 't-corrupt-marker', outcome: 'completed' });
    const markerPath = path.join(storeDir, 'turns', 't-corrupt-marker', 'accepted.json');
    await fs.writeFile(markerPath, '{not-json');
    await expect(service.isAccepted('t-corrupt-marker')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    await expect(service.listRecoveryCandidates()).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    await fs.rm(markerPath);
    await expect(service.isAccepted('t-corrupt-marker')).resolves.toBe(false);
    const recPath = path.join(storeDir, 'turns', 't-corrupt-marker', 'reconcile.json');
    const rec = JSON.parse(await fs.readFile(recPath, 'utf8')) as Record<string, unknown>;
    rec.outcome = 'failed';
    await fs.writeFile(recPath, JSON.stringify(rec));
    await expect(service.listRecoveryCandidates()).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
  });

  it('fails closed on corrupt prompt markers while legacy missing markers stay visible and UNSENT unreconciled turns are skipped', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const store = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const service = new CheckpointService({ store, workspaceRoot: ws });
    await service.createBaseline({ turnId: 't-prompt-bad' });
    await service.reconcile({ turnId: 't-prompt-bad', outcome: 'completed' });
    const markerPath = path.join(storeDir, 'turns', 't-prompt-bad', PROMPT_STATE_FILE);

    await fs.writeFile(markerPath, '{not-json');
    await expect(service.listRecoveryCandidates()).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    await expect(service.getRecoveryCandidate('t-prompt-bad')).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });

    // A sealed old manifest with no marker stays visible as legacy even though it has a reconcile.
    await fs.rm(markerPath);
    const legacy = await service.getRecoveryCandidate('t-prompt-bad');
    expect(legacy).toMatchObject({ promptState: 'LEGACY_UNKNOWN', accepted: false });
    expect(legacy?.reconcile?.outcome).toBe('completed');
    expect((await service.listRecoveryCandidates()).map(candidate => candidate.turnId)).toEqual(['t-prompt-bad']);

    // A new baseline starts UNSENT and is skipped until the explicit synchronous mark.
    await service.createBaseline({ turnId: 't-prompt-unsent' });
    expect(await service.getRecoveryCandidate('t-prompt-unsent')).toMatchObject({ promptState: 'UNSENT', reconcile: null });
    expect((await service.listRecoveryCandidates()).map(candidate => candidate.turnId)).toEqual(['t-prompt-bad']);
    service.markPromptSent('t-prompt-unsent');
    expect((await service.listRecoveryCandidates()).map(candidate => candidate.turnId)).toEqual([
      't-prompt-bad', 't-prompt-unsent',
    ]);
  });

  it('concurrent A/B service reads and one synchronous mark converge on a single SENT state', async () => {
    const { ws, storeDir } = await seedWorkspace();
    const storeA = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const storeB = new CheckpointStore({ rootDir: storeDir, minFreeBytes: 0 });
    const winA = new CheckpointService({ store: storeA, workspaceRoot: ws });
    const winB = new CheckpointService({ store: storeB, workspaceRoot: ws });
    await winA.createBaseline({ turnId: 't-prompt-race' });
    const dir = path.join(storeDir, 'turns', 't-prompt-race');
    const markerPath = path.join(dir, PROMPT_STATE_FILE);
    const observed: Array<string | undefined> = [];

    const reads: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      reads.push(winA.getRecoveryCandidate('t-prompt-race').then(candidate => {
        observed.push(candidate?.promptState);
      }));
      reads.push(winB.getRecoveryCandidate('t-prompt-race').then(candidate => {
        observed.push(candidate?.promptState);
      }));
      if (i === 3) reads.push(Promise.resolve().then(() => winB.markPromptSent('t-prompt-race')));
      if (i === 6) reads.push(winA.listRecoveryCandidates().then(candidates => {
        observed.push(...candidates.map(candidate => candidate.promptState));
      }));
    }
    await Promise.all(reads);

    expect(observed.length).toBeGreaterThan(24);
    expect(observed.every(state => state === 'UNSENT' || state === 'SENT')).toBe(true);
    expect(storeA.readPromptState('t-prompt-race')).toBe('SENT');
    expect(storeB.readPromptState('t-prompt-race')).toBe('SENT');
    expect(JSON.parse(await fs.readFile(markerPath, 'utf8'))).toMatchObject({ state: 'SENT' });
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });
});
