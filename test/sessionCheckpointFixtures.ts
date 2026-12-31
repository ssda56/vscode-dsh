import { expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionController } from '../src/extension/session/sessionController.js';
import { CheckpointService } from '../src/extension/checkpoint/service.js';
import type { CheckpointRecoveryCandidate, CheckpointTurnDriver } from '../src/extension/checkpoint/service.js';
import { computeFileId } from '../src/extension/checkpoint/store.js';
import type { BaselineManifest, ReconciledManifest, TurnChange, TurnOutcome } from '../src/extension/checkpoint/types.js';
import type { RestoreResult } from '../src/extension/checkpoint/restore.js';
import type { EnvStatus, ExtToWebviewMessage } from '../src/shared/messages.js';
import { defaultCapabilities, MockAgentClient } from './mockAgentClient.js';

export const ROOT = 'D:/workspace';
export const tick = async (n = 8) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
let editSeq = 5000;
export function setDraft(controller: SessionController, text: string): void {
  controller.edit({
    type: 'draft/update', draftEpoch: controller.snapshot().state.draftEpoch,
    clientId: 'test-view', sequence: ++editSeq, editId: 'edit-' + editSeq, text,
  });
}

export function readyEnv(client: MockAgentClient): EnvStatus {
  return { state: 'ready', agentName: 'mock', dshPath: 'bin.js', capabilities: client.capabilities };
}

export function fakeBaseline(count = 2): BaselineManifest {
  return {
    files: Array.from({ length: count }, (_, i) => ({ pathKey: `file-${i}.txt` })),
    excluded: [{ pathKey: '.env', reason: 'sensitive' }],
    scopePolicy: { maxFileBytes: 5 * 1024 * 1024 },
  } as unknown as BaselineManifest;
}

export function fakeChange(turnId: string, pathKey: string, changeType: TurnChange['changeType'] = 'modified'): TurnChange {
  return {
    fileId: computeFileId(turnId, pathKey), pathKey, changeType, status: 'ready', recoverable: true, reason: null,
    beforeSha256: null, beforeSize: null, beforeBlob: null, afterSha256: null, afterSize: null, afterBlob: null,
    beforeLines: 1, afterLines: 2, addedLines: 2, removedLines: 1,
  };
}

export function fakeReconcile(turnId: string, changes: TurnChange[], outcome: TurnOutcome = 'completed'): ReconciledManifest {
  return {
    turnId, outcome, changes, digest: 'b'.repeat(64), captureSource: 'turn_end', files: [], excluded: [],
    scopePolicy: { maxFileBytes: 5 * 1024 * 1024 },
    summary: {
      added: changes.filter(c => c.changeType === 'added').length,
      modified: changes.filter(c => c.changeType === 'modified').length,
      deleted: changes.filter(c => c.changeType === 'deleted').length,
      ready: changes.length, excluded: 0, unrecoverable: 0,
    },
  } as unknown as ReconciledManifest;
}

export function fakeRestoreResult(turnId: string, partial: Partial<RestoreResult> = {}): RestoreResult {
  return {
    ok: true, mode: 'turn', status: 'restored', turnId,
    baselineDigest: 'a'.repeat(64), reconcileDigest: 'b'.repeat(64),
    buckets: { restored: [], failed: [], skipped: [], kept: [] },
    issues: [], snapshotRetained: true, ...partial,
  };
}

export function restoreItem(turnId: string, name: string, bucket: 'restored' | 'failed' | 'skipped' | 'kept') {
  return {
    fileId: computeFileId(turnId, name), pathKey: name, changeType: 'modified' as const, status: 'ready' as const,
    bucket, code: bucket === 'restored' ? null : 'TARGET_CHANGED' as const, message: 'item ' + bucket,
  };
}

export interface MockDriverControl {
  driver: CheckpointTurnDriver;
  baseline: ReturnType<typeof vi.fn>;
  reconcile: ReturnType<typeof vi.fn>;
  restoreFile: ReturnType<typeof vi.fn>;
  restoreTurn: ReturnType<typeof vi.fn>;
  markAccepted: ReturnType<typeof vi.fn>;
  deleteTurn: ReturnType<typeof vi.fn>;
  loadTurn: ReturnType<typeof vi.fn>;
}

export function mockDriver(overrides: Partial<MockDriverControl> = {}): MockDriverControl {
  const baseline = vi.fn(async (input: { turnId: string }) => fakeBaseline());
  const reconcile = vi.fn(async (input: { turnId: string }) => fakeReconcile(input.turnId, []));
  const restoreFile = vi.fn(async (input: { turnId: string }) => fakeRestoreResult(input.turnId, { mode: 'file' }));
  const restoreTurn = vi.fn(async (input: { turnId: string }) => fakeRestoreResult(input.turnId));
  const markAccepted = vi.fn(async () => {});
  const deleteTurn = vi.fn(async () => {});
  const loadTurn = vi.fn(async (turnId: string) => {
    let reconcile: ReconciledManifest | null = null;
    for (let i = reconcileMock.mock.calls.length - 1; i >= 0; i--) {
      if (reconcileMock.mock.calls[i]?.[0]?.turnId !== turnId) continue;
      const result = reconcileMock.mock.results[i];
      if (result?.type === 'return') {
        try { reconcile = await result.value as ReconciledManifest; } catch { reconcile = null; }
      }
      break;
    }
    return { baseline: fakeBaseline(), reconcile };
  });
  const reconcileMock = reconcile as unknown as { mock: { calls: Array<[{ turnId: string }?]>; results: Array<{ type: string; value?: unknown }> } };
  const parts = {
    baseline, reconcile, restoreFile, restoreTurn, markAccepted, deleteTurn, loadTurn, ...overrides,
  };
  type D = CheckpointTurnDriver;
  const driver: CheckpointTurnDriver = {
    createBaseline: parts.baseline as unknown as D['createBaseline'],
    reconcile: parts.reconcile as unknown as D['reconcile'],
    restoreFile: parts.restoreFile as unknown as D['restoreFile'],
    restoreTurn: parts.restoreTurn as unknown as D['restoreTurn'],
    markAccepted: parts.markAccepted as unknown as D['markAccepted'],
    deleteTurn: parts.deleteTurn as unknown as D['deleteTurn'],
    loadTurn: parts.loadTurn as unknown as D['loadTurn'],
  };
  return {
    driver, ...parts,
  };
}

export function harness(options: {
  driver?: CheckpointTurnDriver;
  locale?: 'en' | 'zh-CN';
  dirtyPaths?: string[];
  confirmClear?: (turnId: string) => boolean | Promise<boolean>;
  confirmRecovery?: (action: 'reconcile' | 'accept' | 'clear', turnId: string) => boolean | Promise<boolean>;
  onBroadcast?: (controller: SessionController, msg: ExtToWebviewMessage) => void;
} = {}) {
  const published: ExtToWebviewMessage[] = [];
  const states: string[] = [];
  let seq = 0;
  let controller!: SessionController;
  controller = new SessionController(options.locale ?? 'en', msg => {
    published.push(msg);
    if (msg.type === 'state/snapshot') states.push(msg.state.turnState);
    options.onBroadcast?.(controller, msg);
  }, {
    createId: () => `turn-${++seq}`,
    shutdownTimeoutMs: 500,
    ...(options.driver ? { checkpoint: options.driver } : {}),
    ...(options.dirtyPaths ? { dirtyDocumentAdapter: { listDirtyPaths: () => options.dirtyPaths! } } : {}),
    ...(options.confirmClear ? { confirmCheckpointClear: options.confirmClear } : {}),
    ...(options.confirmRecovery ? { confirmCheckpointRecovery: options.confirmRecovery } : {}),
  });
  const client = new MockAgentClient(defaultCapabilities());
  controller.setEnvironment(readyEnv(client), { client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities });
  client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
  return { controller, client, published, states, ready: tick().then(() => {}) };
}

export async function readyP3(opts: Parameters<typeof harness>[0] = {}) {
  const h = harness(opts);
  await h.ready;
  expect(h.controller.snapshot().state.sessionState).toBe('ready');
  setDraft(h.controller, 'make changes');
  return h;
}

export function makeRealController(
  workspace: string,
  service: CheckpointService,
  options: {
    confirmRecovery?: (action: 'reconcile' | 'accept' | 'clear', turnId: string) => boolean | Promise<boolean>;
    confirmClear?: (turnId: string) => boolean | Promise<boolean>;
    ready?: boolean;
    connId?: string;
    idPrefix?: string;
    onBroadcast?: (controller: SessionController, msg: ExtToWebviewMessage) => void;
  } = {},
) {
  let seq = 0;
  const published: ExtToWebviewMessage[] = [];
  let controller!: SessionController;
  controller = new SessionController('en', msg => {
    published.push(msg);
    options.onBroadcast?.(controller, msg);
  }, {
    createId: () => `${options.idPrefix ?? 'real'}-turn-${++seq}`,
    checkpoint: service,
    confirmCheckpointClear: options.confirmClear ?? (() => true),
    ...(options.confirmRecovery ? { confirmCheckpointRecovery: options.confirmRecovery } : {}),
  });
  const client = new MockAgentClient(defaultCapabilities());
  const ready = options.ready !== false;
  if (ready) {
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: options.connId ?? `${options.idPrefix ?? 'real'}-conn`, root: workspace,
      capabilities: client.capabilities,
    });
    client.newRequests[0]!.d.resolve({ sessionId: `${options.idPrefix ?? 'real'}-session`, configOptions: [] });
  }
  return { controller, client, published };
}

const hardeningTempDirs: string[] = [];
async function makeHardeningTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  hardeningTempDirs.push(dir);
  return dir;
}
export async function cleanupHardeningTempDirs(): Promise<void> {
  while (hardeningTempDirs.length) {
    const dir = hardeningTempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function makeCheckpointWorkspace(files: Record<string, string>) {
  const workspace = await makeHardeningTempDir('dsh-p3-harden-ws-');
  const storeDir = await makeHardeningTempDir('dsh-p3-harden-store-');
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(workspace, name), text);
  return { workspace, storeDir };
}

export function recoveryCandidate(
  turnId: string, createdAt: string, reconcile: ReconciledManifest | null,
  captureSource: 'turn_end' | 'restart_recovery' | null = reconcile?.captureSource ?? null,
): CheckpointRecoveryCandidate {
  return {
    turnId,
    baseline: { ...fakeBaseline(), createdAt, rootPath: '/' } as unknown as BaselineManifest,
    reconcile, captureSource, accepted: false,
  };
}
