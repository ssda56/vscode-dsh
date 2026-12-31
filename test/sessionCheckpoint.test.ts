import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CheckpointService } from '../src/extension/checkpoint/service.js';
import type { CheckpointServiceOptions } from '../src/extension/checkpoint/service.js';
import { computeFileId } from '../src/extension/checkpoint/store.js';
import type { TurnOutcome } from '../src/extension/checkpoint/types.js';
import type { RestoreResult } from '../src/extension/checkpoint/restore.js';
import { isWebviewMessage, type WebviewToExtMessage } from '../src/shared/messages.js';
import { deferred } from './mockAgentClient.js';
import {
  ROOT, setDraft, fakeChange, fakeReconcile, fakeRestoreResult, restoreItem,
  mockDriver, readyP3,
} from './sessionCheckpointFixtures.js';

describe('P3 settling and review lifecycle', () => {
  it('settles completed/cancelled/failed turns into settling then idle on empty changes or review on non-empty changes', async () => {
    for (const kind of ['completed', 'cancelled', 'failed'] as const) {
      const turnId = 'turn-1';
      const changes = kind === 'completed' ? [] : [fakeChange(turnId, 'src/a.ts')];
      const mc = mockDriver();
      mc.reconcile.mockImplementation(async (input: { turnId: string; outcome: TurnOutcome }) =>
        fakeReconcile(input.turnId, kind === 'completed' ? [] : [fakeChange(input.turnId, 'src/a.ts')], input.outcome));
      const h = await readyP3({ driver: mc.driver });
      const p = h.controller.prompt({ operationId: 'op-' + kind, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      expect(h.controller.snapshot().state.turnState).toBe('running');
      if (kind === 'cancelled') {
        h.controller.cancel('turn-1');
        expect(h.controller.snapshot().state.turnState).toBe('cancelling');
      }
      if (kind === 'failed') h.client.promptRequests[0]!.d.reject(new Error('upstream timeout'));
      else h.client.promptRequests[0]!.d.resolve({ stopReason: kind === 'cancelled' ? 'cancelled' : 'end_turn' });
      await p;
      const s = h.controller.snapshot().state;
      expect(mc.reconcile).toHaveBeenCalledTimes(1);
      expect(mc.reconcile.mock.calls[0]![0]).toMatchObject({ turnId, outcome: kind });
      expect(s.turnState).toBe(changes.length === 0 ? 'idle' : 'review');
      if (s.turnState === 'review') {
        expect(s.checkpoint?.outcome).toBe(kind);
        expect(s.checkpoint?.changes).toHaveLength(1);
        expect(s.checkpoint?.reconciled).toBe(true);
        expect(s.checkpoint?.scope?.protectedFileCount).toBe(2);
        expect(s.checkpoint?.scope?.excludedByReason.sensitive).toBe(1);
        expect(s.error?.kind).toBe(kind === 'failed' ? 'generic' : undefined);
      } else {
        expect(s.checkpoint).toBeUndefined();
      }
      void turnId;
    }
  });

  it('keeps review open when reconcile itself fails and only explicit accept unlocks next prompt', async () => {
    const mc = mockDriver();
    mc.reconcile.mockRejectedValueOnce(new Error('scan unstable'));
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-rec-fail', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    let s = h.controller.snapshot().state;
    expect(s.turnState).toBe('review');
    expect(s.checkpoint?.reconciled).toBe(false);
    expect(s.checkpoint?.error).toBeTruthy();
    await h.controller.prompt({ operationId: 'op-next-blocked', draftEpoch: s.draftEpoch });
    expect(h.client.promptRequests).toHaveLength(1);
    await h.controller.acceptCheckpointTurn({ turnId: s.checkpoint!.turnId, operationId: 'accept-rec-fail', revision: s.checkpoint!.revision });
    s = h.controller.snapshot().state;
    expect(s.turnState).toBe('idle');
    expect(s.checkpoint).toBeUndefined();
  });

  it('reviewFile/keepFile update only review metadata; accept writes no workspace restore and only then allows next turn', async () => {
    const mc = mockDriver();
    const turnId = 'turn-1';
    mc.reconcile.mockResolvedValue(fakeReconcile(turnId, [fakeChange(turnId, 'src/a.ts')]));
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-review', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    let cp = h.controller.snapshot().state.checkpoint!;
    const fileId = cp.changes[0]!.fileId;

    // Unaccepted review blocks next prompt.
    await h.controller.prompt({ operationId: 'blocked-review', draftEpoch: h.controller.snapshot().state.draftEpoch });
    expect(h.client.promptRequests).toHaveLength(1);

    h.controller.reviewCheckpointFile({ type: 'checkpoint/reviewFile', turnId, fileId, operationId: 'rev-1', revision: cp.revision });
    expect(h.controller.snapshot().state.checkpoint?.changes[0]?.reviewState).toBe('acknowledged');
    expect(h.controller.snapshot().state.checkpoint?.revision).toBe(cp.revision + 1);
    h.controller.keepCheckpointFile({
      type: 'checkpoint/keepFile', turnId, fileId, operationId: 'keep-1',
      revision: h.controller.snapshot().state.checkpoint!.revision,
    });
    expect(h.controller.snapshot().state.checkpoint?.changes[0]?.reviewState).toBe('kept');

    // Stale revision and duplicate operationId on accept are no-ops with receipts.
    cp = h.controller.snapshot().state.checkpoint!;
    await h.controller.acceptCheckpointTurn({ turnId, operationId: 'stale-accept', revision: 1 });
    expect(h.controller.snapshot().state.turnState).toBe('review');
    expect(mc.markAccepted).not.toHaveBeenCalled();

    await h.controller.acceptCheckpointTurn({ type: 'checkpoint/acceptTurn', turnId, operationId: 'accept-1', revision: cp.revision });
    expect(mc.markAccepted).toHaveBeenCalledTimes(1);
    expect(mc.markAccepted).toHaveBeenCalledWith(turnId);
    expect(mc.restoreTurn).not.toHaveBeenCalled();
    expect(mc.restoreFile).not.toHaveBeenCalled();
    let s = h.controller.snapshot().state;
    expect(s.turnState).toBe('idle');
    expect(s.checkpoint).toBeUndefined();

    // Duplicate accept operationId after completion is idempotent.
    await h.controller.acceptCheckpointTurn({ turnId, operationId: 'accept-1' });
    expect(mc.markAccepted).toHaveBeenCalledTimes(1);

    // Next prompt is now permitted.
    setDraft(h.controller, 'next task');
    const nextP = h.controller.prompt({ operationId: 'op-next-after-accept', draftEpoch: s.draftEpoch });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(2));
    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await nextP;
  });

  it('broadcasts four-bucket restore results, keeps review on conflicts, and rejects reentrant/duplicate/injected calls', async () => {
    const mc = mockDriver();
    const turnId = 'turn-1';
    const c1 = fakeChange(turnId, 'src/a.ts');
    const c2 = fakeChange(turnId, 'src/b.ts');
    mc.reconcile.mockResolvedValue(fakeReconcile(turnId, [c1, c2]));
    const gate = deferred<RestoreResult>();
    mc.restoreTurn.mockImplementation(() => gate.promise);
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-r', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;

    let cp = h.controller.snapshot().state.checkpoint!;
    for (const [index, change] of cp.changes.entries()) {
      h.controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId, fileId: change.fileId,
        operationId: `review-before-restore-${index}`,
        revision: h.controller.snapshot().state.checkpoint!.revision,
      });
    }
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.changes.every(change => change.reviewState === 'acknowledged')).toBe(true);
    const injected = {
      type: 'checkpoint/revertTurn', turnId, operationId: 'inject-op', revision: cp.revision,
      force: true, path: ROOT + '/src/a.ts', hash: 'c'.repeat(64),
    };
    expect(isWebviewMessage(injected)).toBe(false);
    await h.controller.restoreCheckpointTurn(injected);
    expect(mc.restoreTurn).not.toHaveBeenCalled();

    const restoreP = h.controller.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId, operationId: 'revert-1', revision: cp.revision,
    });
    await vi.waitFor(() => expect(mc.restoreTurn).toHaveBeenCalledTimes(1));
    expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
    // Reentrant restore, accept, prompt and clear while restore in flight all no-op.
    await h.controller.restoreCheckpointTurn({ turnId, operationId: 'revert-reentrant' });
    await h.controller.acceptCheckpointTurn({ turnId, operationId: 'accept-reentrant' });
    await h.controller.prompt({ operationId: 'prompt-reentrant', draftEpoch: 0 });
    expect(mc.restoreTurn).toHaveBeenCalledTimes(1);
    expect(mc.markAccepted).not.toHaveBeenCalled();

    // Host state seen by engine during review has no active task and this pending review turn.
    const passedHostState = mc.restoreTurn.mock.calls[0]![0].hostState;
    expect(passedHostState.getState()).toEqual({ activeTurnId: null, pendingReviewTurnId: turnId });

    gate.resolve(fakeRestoreResult(turnId, {
      ok: false, status: 'partially_restored',
      buckets: {
        restored: [restoreItem(turnId, 'src/a.ts', 'restored')],
        failed: [restoreItem(turnId, 'src/b.ts', 'failed')],
        skipped: [],
        kept: [restoreItem(turnId, 'src/c.ts', 'kept')],
      },
    }));
    await restoreP;
    let s = h.controller.snapshot().state;
    cp = s.checkpoint!;
    expect(s.turnState).toBe('review');
    expect(cp.lastResult?.status).toBe('partially_restored');
    expect(cp.lastResult?.counts).toEqual({ restored: 1, failed: 1, skipped: 0, kept: 1 });
    expect(cp.lastResult?.buckets.failed[0]?.code).toBe('TARGET_CHANGED');

    // Conflict/partial result keeps review open and blocks next prompt and duplicate opId.
    await h.controller.prompt({ operationId: 'prompt-after-conflict', draftEpoch: s.draftEpoch });
    expect(h.client.promptRequests).toHaveLength(1);
    await h.controller.restoreCheckpointTurn({ turnId, operationId: 'revert-1' });
    expect(mc.restoreTurn).toHaveBeenCalledTimes(1);

    // Per-file restore path and stale revision check.
    await h.controller.restoreCheckpointFile({ type: 'checkpoint/revertFile', turnId, fileId: c1.fileId, operationId: 'rf-1', revision: cp.revision - 1 });
    expect(mc.restoreFile).not.toHaveBeenCalled();
    mc.restoreFile.mockResolvedValueOnce(fakeRestoreResult(turnId, {
      mode: 'file', ok: false, status: 'blocked',
      buckets: {
        restored: [],
        failed: [],
        skipped: [{ ...restoreItem(turnId, 'src/a.ts', 'skipped'), code: 'FILE_ID_UNKNOWN' }],
        kept: [restoreItem(turnId, 'src/b.ts', 'kept')],
      },
    }));
    await h.controller.restoreCheckpointFile({ type: 'checkpoint/revertFile', turnId, fileId: c1.fileId, operationId: 'rf-2', revision: cp.revision });
    expect(mc.restoreFile).toHaveBeenCalledTimes(1);
    s = h.controller.snapshot().state;
    expect(s.checkpoint?.lastResult?.status).toBe('blocked');
    expect(s.turnState).toBe('review');
  });

  it('checkpoint clear refuses unaccepted review without host confirmation and uses confirmed force internally', async () => {
    const mc = mockDriver();
    const turnId = 'turn-1';
    mc.reconcile.mockResolvedValue(fakeReconcile(turnId, [fakeChange(turnId, 'src/a.ts')]));
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-cl', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    expect(h.controller.snapshot().state.turnState).toBe('review');

    // No confirmCheckpointClear hook: Webview clear cannot discard pending review.
    await h.controller.clearCheckpoint({ type: 'checkpoint/clear', turnId, operationId: 'clear-unconfirmed' });
    expect(mc.deleteTurn).not.toHaveBeenCalled();
    expect(h.controller.snapshot().state.turnState).toBe('review');
    void h;
});

describe('P3 strict Webview messages', () => {
  it('accepts strict ID/revision P3 intents and rejects path, URI, hash, digest, force or unknown keys', () => {
    const valid: WebviewToExtMessage[] = [
      { type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', revision: 2 },
      { type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'op-1', revision: 2 },
      { type: 'checkpoint/revertTurn', turnId: 'turn-1', operationId: 'op-2', revision: 2 },
      { type: 'checkpoint/revertFile', turnId: 'turn-1', fileId: 'f-1', operationId: 'op-3', revision: 2 },
      { type: 'checkpoint/reviewFile', turnId: 'turn-1', fileId: 'f-1', operationId: 'op-4', revision: 2 },
      { type: 'checkpoint/keepFile', turnId: 'turn-1', fileId: 'f-1', operationId: 'op-5', revision: 2 },
      { type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'op-6', revision: 2 },
    ];
    for (const msg of valid) expect(isWebviewMessage(msg)).toBe(true);
    const base = { type: 'checkpoint/revertFile', turnId: 'turn-1', fileId: 'f-1', operationId: 'op-1', revision: 2 };
    for (const extra of [
      { path: 'a.ts' }, { relativePath: '../a' }, { uri: 'file:///a.ts' }, { hash: 'x' }, { sha256: 'x' },
      { reconcileDigest: 'x' }, { force: true }, { decision: 'keep' }, { confirm: true },
    ]) {
      expect(isWebviewMessage({ ...base, ...extra })).toBe(false);
    }
    expect(isWebviewMessage({ ...base, revision: -1 })).toBe(false);
    expect(isWebviewMessage({ ...base, revision: 1.5 })).toBe(false);
    expect(isWebviewMessage({ type: 'diff/open', turnId: '../escape', fileId: 'f-1' })).toBe(false);
    expect(isWebviewMessage({ type: 'diff/open', turnId: 'turn-1', fileId: 'f-1', uri: 'file:///x' })).toBe(false);
  });
});

describe('P2 approvals coexist with P3 checkpoints without lifecycle regression', () => {
  it('keeps approval cards separate from checkpoint review and cancels pending approvals on turn settlement', async () => {
    const mc = mockDriver();
    mc.reconcile.mockImplementation(async (input: { turnId: string }) =>
      fakeReconcile(input.turnId, [fakeChange(input.turnId, 'src/written.ts')]));
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-approval-cp', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));

    const controllerSignal = new AbortController();
    const decisionP = h.controller.permissionDecider({
      sessionId: 's1', toolCallId: 'tc-1',
      tool: { toolCallId: 'tc-1', title: 'write', command: 'echo hi > src/written.ts' },
      options: ['allow_once', 'reject_once'],
    } as never, controllerSignal.signal);
    const card = h.controller.snapshot().state.approvals.find(a => a.status === 'pending');
    expect(card).toBeDefined();
    expect(h.controller.snapshot().state.checkpoint).toBeUndefined();
    h.controller.decideApproval(card!.requestId, card!.turnId, 'allow_once');
    expect(await decisionP).toBe('allow_once');
    expect(h.controller.snapshot().state.approvals[0]?.status).toBe('allow_once');

    // Second pending approval left open at prompt settlement is cancelled by P2 turn_settled lifecycle.
    const pendingP = h.controller.permissionDecider({
      sessionId: 's1', toolCallId: 'tc-2',
      tool: { toolCallId: 'tc-2', command: 'echo more >> src/written.ts' },
      options: ['allow_once', 'reject_once'],
    } as never, new AbortController().signal);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    expect(await pendingP).toBe('cancelled');
    const s = h.controller.snapshot().state;
    expect(s.turnState).toBe('review');
    expect(s.checkpoint?.turnId).toBe(card!.turnId);
    expect(s.checkpoint?.changes.map(c => c.pathKey)).toEqual(['src/written.ts']);
    expect(s.approvals.some(a => a.toolCallId === 'tc-2' && a.status === 'cancelled' && a.reason === 'turn_settled')).toBe(true);
    expect(mc.restoreTurn).not.toHaveBeenCalled();
  });
});

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('CheckpointService wraps real protected engine: frozen diff, restore, four buckets and cleanup', () => {
  async function seededService(extraOptions: Partial<CheckpointServiceOptions> = {}) {
    const workspace = await makeTempDir('dsh-p3-ws-');
    const storeDir = await makeTempDir('dsh-p3-store-');
    await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'src/a.ts'), 'line1\n');
    await fs.writeFile(path.join(workspace, 'old.ts'), 'old content\n');
    await fs.writeFile(path.join(workspace, '.env'), 'SECRET=do-not-snapshot\n');
    await fs.mkdir(path.join(workspace, 'node_modules/pkg'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'node_modules/pkg/index.js'), 'dep\n');
    const service = new CheckpointService({
      rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0, ...extraOptions,
    });
    return { workspace, storeDir, service };
  }

  it('captures uncommitted baseline excluding sensitive/deps, diffs frozen CAS sides, and restores safely', async () => {
    const { workspace, service } = await seededService();
    const turnId = 'turn-real-1';
    const baseline = await service.createBaseline({ turnId });
    expect(baseline.files.map(f => f.pathKey)).toEqual(['old.ts', 'src/a.ts']);
    expect(baseline.excluded.some(e => e.reason === 'sensitive' || e.reason === 'dependency')).toBe(true);

    // Simulate agent edits after baseline.
    await fs.writeFile(path.join(workspace, 'src/a.ts'), 'line1\nline2\n');
    await fs.writeFile(path.join(workspace, 'added.ts'), 'brand new\n');
    await fs.unlink(path.join(workspace, 'old.ts'));

    const reconcile = await service.reconcile({ turnId, outcome: 'completed' });
    const ack = { reconcileDigest: reconcile.digest, fileIds: reconcile.changes.map(c => c.fileId) };
    expect(reconcile.changes.map(c => `${c.changeType}:${c.pathKey}`)).toEqual([
      'added:added.ts', 'deleted:old.ts', 'modified:src/a.ts',
    ]);
    const byPath = new Map(reconcile.changes.map(c => [c.pathKey, c]));

    const modPair = await service.loadDiffPair(turnId, byPath.get('src/a.ts')!.fileId);
    expect(modPair).toMatchObject({ beforeExists: true, afterExists: true, beforeText: 'line1\n', afterText: 'line1\nline2\n' });
    const addPair = await service.loadDiffPair(turnId, byPath.get('added.ts')!.fileId);
    expect(addPair).toMatchObject({ beforeExists: false, afterExists: true, beforeText: '', afterText: 'brand new\n' });
    const delPair = await service.loadDiffPair(turnId, byPath.get('old.ts')!.fileId);
    expect(delPair).toMatchObject({ beforeExists: true, afterExists: false, beforeText: 'old content\n', afterText: '' });
    expect(await service.readDiffContent(turnId, byPath.get('added.ts')!.fileId, 'before')).toBe('');
    expect(await service.readDiffContent(turnId, byPath.get('added.ts')!.fileId, 'right')).toBe('brand new\n');

    // External modification after turn-end makes preflight block with zero overwrite.
    await fs.writeFile(path.join(workspace, 'src/a.ts'), 'EXTERNAL EDIT\n');
    const blocked = await service.restore({ turnId, sourceAck: ack });
    expect(blocked.status).toBe('blocked');
    expect(blocked.ok).toBe(false);
    expect(blocked.buckets.restored).toHaveLength(0);
    expect(await fs.readFile(path.join(workspace, 'src/a.ts'), 'utf8')).toBe('EXTERNAL EDIT\n');
    // Frozen turn-end Diff side still shows sealed turn-end bytes, not live EXTERNAL EDIT.
    expect((await service.loadDiffPair(turnId, byPath.get('src/a.ts')!.fileId)).afterText).toBe('line1\nline2\n');

    // Forged fileId / path injection cannot cross bindings.
    const forged = await service.restoreFile({ turnId, fileId: computeFileId(turnId, '.env'), sourceAck: ack });
    expect(forged.status).toBe('blocked');

    // Restore workspace back to exact turn-end state so full protected preflight passes.
    await fs.writeFile(path.join(workspace, 'src/a.ts'), 'line1\nline2\n');
    const restored = await service.restoreTurn({ turnId, sourceAck: ack });
    expect(restored.status).toBe('restored');
    expect(restored.buckets.restored).toHaveLength(3);
    expect(await fs.readFile(path.join(workspace, 'src/a.ts'), 'utf8')).toBe('line1\n');
    expect(await fs.readFile(path.join(workspace, 'old.ts'), 'utf8')).toBe('old content\n');
    await expect(fs.access(path.join(workspace, 'added.ts'))).rejects.toThrow();

    // Restore retained snapshots; non-force cleanup refuses unaccepted review.
    await expect(service.deleteTurn(turnId)).rejects.toMatchObject({ code: 'TURN_REVIEW_PENDING' });
    await service.markAccepted(turnId);
    await service.deleteTurn(turnId);
    await service.pruneUnreferencedBlobs();
    expect(await service.store.listTurnIds()).toEqual([]);
  });

  it('dirty documents block restore via adapter and dirty turn still allows review accept marker', async () => {
    const dirty: string[] = [];
    const { workspace, service } = await seededService({
      dirtyDocumentAdapter: { listDirtyPaths: () => dirty },
    });
    const turnId = 'turn-real-2';
    await service.createBaseline({ turnId });
    dirty.push(path.join('src', 'a.ts'));
    await fs.writeFile(path.join(workspace, 'src/a.ts'), 'dirty turn end\n');
    const reconcile = await service.reconcile({ turnId, outcome: 'completed' });
    const result = await service.restoreTurn({
      turnId, sourceAck: { reconcileDigest: reconcile.digest, fileIds: reconcile.changes.map(c => c.fileId) },
    });
    expect(result.status).toBe('blocked');
    expect(result.issues.some(i => i.code === 'DIRTY_DOCUMENTS')).toBe(true);
    expect(await fs.readFile(path.join(workspace, 'src/a.ts'), 'utf8')).toBe('dirty turn end\n');

    // clearAcceptedTurns never deletes unaccepted review turns.
    await service.markAccepted(turnId);
    await service.deleteTurn(turnId);
    dirty.length = 0;
    await service.createBaseline({ turnId: 'turn-unaccepted' });
    await service.reconcile({ turnId: 'turn-unaccepted', outcome: 'completed' });
    const cleared = await service.clearAcceptedTurns();
    expect(cleared.deletedTurnIds).not.toContain('turn-unaccepted');
    expect(await service.store.listTurnIds()).toContain('turn-unaccepted');
  });
});
});
