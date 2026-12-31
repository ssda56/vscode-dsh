import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CheckpointService } from '../src/extension/checkpoint/service.js';
import { isWebviewMessage } from '../src/shared/messages.js';
import {
  ROOT, tick, setDraft, fakeChange, fakeReconcile, mockDriver, harness, readyP3,
  makeRealController, makeCheckpointWorkspace, recoveryCandidate, cleanupHardeningTempDirs,
} from './sessionCheckpointFixtures.js';

afterEach(cleanupHardeningTempDirs);

describe('P3 host hardening: revision, per-file authority and recovery views', () => {
  it('rejects missing revisions everywhere; async diff revalidation ignores metadata revision bumps', async () => {
    const mc = mockDriver();
    const turnId = 'turn-1';
    mc.reconcile.mockResolvedValue(fakeReconcile(turnId, [fakeChange(turnId, 'src/a.ts')]));
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-rev', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    let cp = h.controller.snapshot().state.checkpoint!;
    const fileId = cp.changes[0]!.fileId;

    const strict = [
      { type: 'diff/open', turnId, fileId },
      { type: 'checkpoint/revertFile', turnId, fileId, operationId: 'no-rev-1' },
      { type: 'checkpoint/revertTurn', turnId, operationId: 'no-rev-2' },
      { type: 'checkpoint/acceptTurn', turnId, operationId: 'no-rev-3' },
      { type: 'checkpoint/reviewFile', turnId, fileId, operationId: 'no-rev-4' },
      { type: 'checkpoint/keepFile', turnId, fileId, operationId: 'no-rev-5' },
      { type: 'checkpoint/recoverTurn', turnId, operationId: 'no-rev-6' },
      { type: 'checkpoint/clear', turnId, operationId: 'no-rev-7' },
    ];
    for (const msg of strict) expect(isWebviewMessage(msg)).toBe(false);
    expect(isWebviewMessage({ ...strict[0], revision: 1.5 })).toBe(false);
    expect(isWebviewMessage({ ...strict[0], revision: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);
    expect(isWebviewMessage({ type: 'checkpoint/recoverTurn', turnId, operationId: 'rv', revision: 1 })).toBe(true);
    expect(isWebviewMessage({ type: 'checkpoint/clear', operationId: 'cl', revision: cp.revision })).toBe(true);

    // Direct host callers face the same strict whitelist + current revision gate.
    h.controller.reviewCheckpointFile({ turnId, fileId, operationId: 'direct-review-no-rev' });
    expect(h.controller.snapshot().state.checkpoint?.changes[0]?.reviewState).toBe('unreviewed');
    h.controller.reviewCheckpointFile({ type: 'checkpoint/reviewFile', turnId, fileId, operationId: 'direct-review', revision: cp.revision });
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.changes[0]?.reviewState).toBe('acknowledged');
    h.controller.keepCheckpointFile({ turnId, fileId, operationId: 'direct-keep-no-rev' });
    expect(h.controller.snapshot().state.checkpoint?.changes[0]?.reviewState).toBe('acknowledged');
    await h.controller.restoreCheckpointFile({ turnId, fileId, operationId: 'direct-file-no-rev' });
    await h.controller.restoreCheckpointTurn({ turnId, operationId: 'direct-turn-no-rev' });
    await h.controller.acceptCheckpointTurn({ turnId, operationId: 'direct-accept-no-rev' });
    await h.controller.clearCheckpoint({ turnId, operationId: 'direct-clear-no-rev' });
    expect(mc.restoreFile).not.toHaveBeenCalled();
    expect(mc.restoreTurn).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    expect(mc.deleteTurn).not.toHaveBeenCalled();
    expect(h.controller.snapshot().state.turnState).toBe('review');

    // Opening a frozen diff is revision-bound, but async revalidation follows the review instance.
    expect(h.controller.resolveCheckpointDiffTarget({ type: 'diff/open', turnId, fileId: 'f-missing', revision: cp.revision })).toBeUndefined();
    expect(h.controller.resolveCheckpointDiffTarget({ type: 'diff/open', turnId, fileId, revision: cp.revision })).toEqual({ turnId, fileId });
    h.controller.reviewCheckpointFile({ type: 'checkpoint/reviewFile', turnId, fileId, operationId: 'bump-meta', revision: cp.revision });
    const bumped = h.controller.snapshot().state.checkpoint!;
    expect(bumped.revision).toBeGreaterThan(cp.revision);
    expect(h.controller.resolveCheckpointDiffTarget({ type: 'diff/open', turnId, fileId, revision: cp.revision })).toBeUndefined();
    expect(h.controller.isCheckpointDiffTargetCurrent(turnId, fileId)).toBe(true);
    expect(h.controller.isCheckpointDiffTargetCurrent(turnId, 'f-missing')).toBe(false);
    await h.controller.acceptCheckpointTurn({ type: 'checkpoint/acceptTurn', turnId, operationId: 'accept-current', revision: bumped.revision });
    expect(h.controller.isCheckpointDiffTargetCurrent(turnId, fileId)).toBe(false);
    expect(h.controller.snapshot().state.turnState).toBe('idle');
  });

  it('allows a safe reviewed file while another is kept/unreviewed, but rejects kept target and whole turn with zero writes', async () => {
    const { workspace, storeDir } = await makeCheckpointWorkspace({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const service = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const h = makeRealController(workspace, service, { idPrefix: 'auth' });
    await tick();
    setDraft(h.controller, 'edit once');
    const p = h.controller.prompt({ operationId: 'auth-p1', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    await fs.writeFile(path.join(workspace, 'a.txt'), 'a1\n');
    await fs.writeFile(path.join(workspace, 'b.txt'), 'b1\n');
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    let cp = h.controller.snapshot().state.checkpoint!;
    const a = cp.changes.find(change => change.pathKey === 'a.txt')!;
    const b = cp.changes.find(change => change.pathKey === 'b.txt')!;
    h.controller.reviewCheckpointFile({ type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId: a.fileId, operationId: 'auth-review-a', revision: cp.revision });
    cp = h.controller.snapshot().state.checkpoint!;
    h.controller.keepCheckpointFile({ type: 'checkpoint/keepFile', turnId: cp.turnId, fileId: b.fileId, operationId: 'auth-keep-b', revision: cp.revision });
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.changes.find(change => change.fileId === a.fileId)?.reviewState).toBe('acknowledged');
    expect(cp.changes.find(change => change.fileId === b.fileId)?.reviewState).toBe('kept');
    const turnSpy = vi.spyOn(service, 'restoreTurn');
    const fileSpy = vi.spyOn(service, 'restoreFile');

    await h.controller.restoreCheckpointTurn({ type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'auth-whole-blocked', revision: cp.revision });
    expect(turnSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(workspace, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(await fs.readFile(path.join(workspace, 'b.txt'), 'utf8')).toBe('b1\n');

    await h.controller.restoreCheckpointFile({ type: 'checkpoint/revertFile', turnId: cp.turnId, fileId: a.fileId, operationId: 'auth-file-a', revision: cp.revision });
    expect(fileSpy).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(workspace, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(await fs.readFile(path.join(workspace, 'b.txt'), 'utf8')).toBe('b1\n');
    cp = h.controller.snapshot().state.checkpoint!;
    await h.controller.acceptCheckpointTurn({ type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'auth-accept-1', revision: cp.revision });
    expect(h.controller.snapshot().state.turnState).toBe('idle');

    // Second turn: a is kept/unreviewed while b is safe. A single-file restore of a must do zero writes.
    setDraft(h.controller, 'edit twice');
    const p2 = h.controller.prompt({ operationId: 'auth-p2', draftEpoch: h.controller.snapshot().state.draftEpoch });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(2));
    await fs.writeFile(path.join(workspace, 'a.txt'), 'a2\n');
    await fs.writeFile(path.join(workspace, 'b.txt'), 'b2\n');
    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await p2;
    cp = h.controller.snapshot().state.checkpoint!;
    const a2 = cp.changes.find(change => change.pathKey === 'a.txt')!;
    const b2 = cp.changes.find(change => change.pathKey === 'b.txt')!;
    h.controller.keepCheckpointFile({ type: 'checkpoint/keepFile', turnId: cp.turnId, fileId: a2.fileId, operationId: 'auth-keep-a2', revision: cp.revision });
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.changes.find(change => change.fileId === a2.fileId)?.reviewState).toBe('kept');
    expect(cp.changes.find(change => change.fileId === b2.fileId)?.reviewState).toBe('unreviewed');
    fileSpy.mockClear();
    turnSpy.mockClear();
    await h.controller.restoreCheckpointFile({ type: 'checkpoint/revertFile', turnId: cp.turnId, fileId: a2.fileId, operationId: 'auth-file-a-kept', revision: cp.revision });
    await h.controller.restoreCheckpointTurn({ type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'auth-whole-kept', revision: cp.revision });
    expect(fileSpy).not.toHaveBeenCalled();
    expect(turnSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(workspace, 'a.txt'), 'utf8')).toBe('a2\n');
    expect(await fs.readFile(path.join(workspace, 'b.txt'), 'utf8')).toBe('b2\n');
  });

  it('persists a no-review terminal marker for zero-change turns and blocks on marker failure', async () => {
    const failed = mockDriver();
    failed.reconcile.mockResolvedValue(fakeReconcile('turn-1', []));
    failed.markAccepted.mockRejectedValueOnce(new Error('marker disk full'));
    const h = await readyP3({ driver: failed.driver });
    const p = h.controller.prompt({ operationId: 'zero-fail', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    let s = h.controller.snapshot().state;
    expect(s.turnState).toBe('review');
    expect(s.checkpoint?.reconciled).toBe(true);
    expect(s.checkpoint?.changes).toEqual([]);
    expect(s.checkpoint?.recovery).toBe('none');
    expect(s.checkpoint?.error).toBeTruthy();
    expect(failed.markAccepted).toHaveBeenCalledTimes(1);
    await h.controller.prompt({ operationId: 'zero-fail-next', draftEpoch: s.draftEpoch });
    expect(h.client.promptRequests).toHaveLength(1);
    await h.controller.acceptCheckpointTurn({ turnId: s.checkpoint!.turnId, operationId: 'zero-fail-accept', revision: s.checkpoint!.revision });
    expect(failed.markAccepted).toHaveBeenCalledTimes(2);
    expect(h.controller.snapshot().state.turnState).toBe('idle');

    const ok = mockDriver();
    ok.reconcile.mockResolvedValue(fakeReconcile('turn-1', []));
    const h2 = await readyP3({ driver: ok.driver });
    const p2 = h2.controller.prompt({ operationId: 'zero-ok', draftEpoch: 0 });
    await vi.waitFor(() => expect(h2.client.promptRequests).toHaveLength(1));
    h2.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p2;
    expect(ok.markAccepted).toHaveBeenCalledTimes(1);
    expect(ok.markAccepted).toHaveBeenCalledWith('turn-1');
    expect(h2.controller.snapshot().state.turnState).toBe('idle');
    expect(h2.controller.snapshot().state.checkpoint).toBeUndefined();
  });

  it('classifies recovered manifests by captureSource, sorts by createdAt, skips empty records and advances only after persisted success', async () => {
    const mc = mockDriver();
    const completed = recoveryCandidate('c-completed', '2026-01-01T00:00:01.000Z', fakeReconcile('c-completed', [fakeChange('c-completed', 'a.txt')], 'completed'));
    const pending = recoveryCandidate('c-pending', '2026-01-01T00:00:02.000Z', null);
    const interrupted = recoveryCandidate('c-interrupted', '2026-01-01T00:00:03.000Z', fakeReconcile('c-interrupted', [fakeChange('c-interrupted', 'b.txt')], 'interrupted'));
    const restartManifest = { ...fakeReconcile('c-restart', [fakeChange('c-restart', 'c.txt')], 'interrupted'), captureSource: 'restart_recovery' as const };
    const restarted = recoveryCandidate('c-restart', '2026-01-01T00:00:04.000Z', restartManifest);
    const empty = recoveryCandidate('c-empty', '2026-01-01T00:00:05.000Z', fakeReconcile('c-empty', []));
    const list = vi.fn(async () => [restarted, empty, pending, completed, interrupted]);
    mc.driver.listRecoveryCandidates = list;
    const confirmations: Array<[string, string]> = [];
    const confirmClear = vi.fn(() => true);
    const h = harness({
      driver: mc.driver,
      confirmRecovery: (action, turnId) => { confirmations.push([action, turnId]); return true; },
      confirmClear,
    });
    await h.ready;
    // Remove the auto session and make the connection fresh again so auto-new is gated by discovery.
    const discovered = await h.controller.discoverCheckpointReviews(ROOT);
    expect(discovered).toEqual({ applied: true, superseded: false });
    let cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('c-completed');
    expect(cp.recovery).toBe('none');
    expect(cp.reconciled).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    expect(mc.markAccepted).not.toHaveBeenCalled();
    expect(mc.deleteTurn).not.toHaveBeenCalled();
    const duplicate = await h.controller.discoverCheckpointReviews(ROOT);
    expect(duplicate).toEqual({ applied: true, superseded: false });
    expect(list).toHaveBeenCalledTimes(1);

    await h.controller.acceptCheckpointTurn({ turnId: cp.turnId, operationId: 'disc-accept-1', revision: cp.revision });
    expect(mc.markAccepted).toHaveBeenLastCalledWith('c-completed');
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('c-pending');
    expect(cp.recovery).toBe('pending');
    expect(cp.outcome).toBe('interrupted');
    expect(cp.reconciled).toBe(false);
    expect(cp.changes).toEqual([]);

    // Forged pending accept and clear are rejected before confirmation, marker writes, deletion
    // or GC: no sealed manifest exists for the user to have reviewed yet.
    await h.controller.acceptCheckpointTurn({ type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'disc-accept-pending', revision: cp.revision });
    await h.controller.clearCheckpoint({ type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'disc-clear-pending', revision: cp.revision });
    expect(confirmations).toEqual([]);
    expect(confirmClear).not.toHaveBeenCalled();
    expect(mc.markAccepted.mock.calls.map(call => call[0])).toEqual(['c-completed']);
    expect(mc.deleteTurn).not.toHaveBeenCalled();
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('c-pending');
    expect(cp.recovery).toBe('pending');
    expect(cp.busy).toBe(false);

    // Explicit recover seals (here an empty manifest) and persists its terminal marker.
    await h.controller.recoverCheckpointTurn({ type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'disc-recover-pending', revision: cp.revision });
    expect(confirmations).toEqual([['reconcile', 'c-pending']]);
    expect(mc.reconcile).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'c-pending', outcome: 'interrupted', captureSource: 'restart_recovery',
    }));
    expect(mc.markAccepted).toHaveBeenLastCalledWith('c-pending');
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('c-interrupted');
    expect(cp.recovery).toBe('none');
    await h.controller.acceptCheckpointTurn({ turnId: cp.turnId, operationId: 'disc-accept-3', revision: cp.revision });
    cp = h.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('c-restart');
    expect(cp.recovery).toBe('generated');
    await h.controller.acceptCheckpointTurn({ turnId: cp.turnId, operationId: 'disc-accept-4', revision: cp.revision });
    expect(h.controller.snapshot().state.checkpoint).toBeUndefined();
    expect(mc.markAccepted.mock.calls.map(call => call[0])).toEqual(['c-completed', 'c-pending', 'c-interrupted', 'c-restart']);
    expect(mc.markAccepted.mock.calls.some(call => call[0] === 'c-empty')).toBe(false);
  });
});
