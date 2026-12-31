import { describe, expect, it } from 'vitest';
import {
  advanceReviewQueue,
  buildReviewQueueFromCandidates,
  canActOnCheckpointReview,
  checkpointRootKey,
  clearReviewSettling,
  enqueueReview,
  getCheckpointRestoreState,
  isCheckpointDiffTargetCurrent,
  isCheckpointDiscoveryCurrent,
  isCheckpointOpCurrent,
  projectDiscoveredReviewQueue,
  projectReview,
  recoverStaleEmptySettlement,
  releaseReviewBusy,
  relocalizeReviewQueue,
  resolveCheckpointDiffTarget,
  restoreReviewProjection,
  reviewQueueConsistentWithRoot,
  reviewRevisionMatches,
  reviewWorkspaceRoot,
  setLocaleReviewProjection,
  syncReviewQueue,
  type CheckpointOperationGateInput,
  type CheckpointReviewActionGateInput,
  type QueuedReview,
  type ReviewQueueConsistencyInput,
} from '../src/extension/checkpoint/coordinator/reviewQueueProjection.js';
import type { CheckpointRecoveryCandidate } from '../src/extension/checkpoint/service.js';
import type {
  BaselineManifest,
  CaptureSource,
  ChangeSummary,
  ExcludedEntry,
  ManifestFile,
  ReconciledManifest,
  ScopePolicy,
  TurnChange,
  TurnOutcome,
} from '../src/extension/checkpoint/types.js';
import type {
  CheckpointChangeView,
  CheckpointReviewView,
  CheckpointScopeView,
} from '../src/shared/messages.js';

const EN_SCOPE_NOTE = 'Protects only eligible workspace text files (on-disk baseline); does not undo command or external effects. Exclusions are not a sandbox.';
const ZH_SCOPE_NOTE = '仅保护符合条件的工作区文本文件（以磁盘基线为准），不撤销命令或外部操作；排除项不代表 Agent 无法写入。';

const POLICY: ScopePolicy = {
  maxFileBytes: 4096,
  maxFiles: 100,
  maxTotalBytes: 1_000_000,
  maxScannedEntries: 1000,
  maxDurationMs: 5000,
  vcsDirNames: ['.git'],
  dependencyDirNames: ['node_modules'],
  artifactDirNames: ['dist'],
  excludeDirNames: ['private'],
  sensitiveFilePatterns: ['.env*'],
  excludeFilePatterns: ['*.tmp'],
};

const EMPTY_SUMMARY: ChangeSummary = {
  added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0,
};

function manifestFile(pathKey: string): ManifestFile {
  return {
    fileId: `file:${pathKey}`, pathKey, sha256: '1'.repeat(64), size: 10, lineCount: 2,
    dev: '1', ino: '2', mtimeMs: 123,
  };
}

function baseline(
  files: readonly string[],
  excludedEntries: readonly ExcludedEntry[] = [],
  overrides: Partial<BaselineManifest> = {},
): BaselineManifest {
  return {
    schemaVersion: 1,
    kind: 'baseline',
    state: 'COMMITTED',
    turnId: 'turn-scope',
    createdAt: '2026-01-01T00:00:00.000Z',
    rootPath: '/workspace',
    rootIdentity: 'dev:1',
    scopePolicy: POLICY,
    scopePolicyHash: 'a'.repeat(64),
    excludeAbsolutePaths: [],
    files: files.map(manifestFile),
    excluded: [...excludedEntries],
    digest: 'b'.repeat(64),
    ...overrides,
  };
}

function change(overrides: Partial<TurnChange> & Pick<TurnChange, 'fileId' | 'pathKey'>): TurnChange {
  return {
    changeType: 'modified',
    status: 'ready',
    recoverable: true,
    reason: null,
    beforeSha256: 'before-sha',
    beforeSize: 11,
    beforeBlob: 'before-blob',
    afterSha256: 'after-sha',
    afterSize: 12,
    afterBlob: 'after-blob',
    beforeLines: 1,
    afterLines: 2,
    addedLines: 2,
    removedLines: 1,
    ...overrides,
  };
}

interface ReconcileOptions {
  files?: readonly string[];
  outcome?: TurnOutcome;
  captureSource?: CaptureSource;
  summary?: ChangeSummary;
}

function reconcile(
  turnId: string,
  changes: readonly TurnChange[],
  options: ReconcileOptions = {},
): ReconciledManifest {
  return {
    schemaVersion: 1,
    kind: 'reconcile',
    state: 'COMMITTED',
    turnId,
    createdAt: '2026-01-01T00:01:00.000Z',
    outcome: options.outcome ?? 'completed',
    captureSource: options.captureSource ?? 'turn_end',
    baselineDigest: 'a'.repeat(64),
    rootPath: '/workspace',
    rootIdentity: 'dev:1',
    scopePolicy: POLICY,
    scopePolicyHash: 'a'.repeat(64),
    files: (options.files ?? []).map(manifestFile),
    excluded: [],
    changes: [...changes],
    summary: options.summary ?? {
      added: changes.filter(c => c.changeType === 'added').length,
      modified: changes.filter(c => c.changeType === 'modified').length,
      deleted: changes.filter(c => c.changeType === 'deleted').length,
      ready: changes.filter(c => c.status === 'ready').length,
      excluded: changes.filter(c => c.status === 'excluded').length,
      unrecoverable: changes.filter(c => c.status === 'unrecoverable').length,
    },
    digest: 'b'.repeat(64),
  };
}

function candidate(
  turnId: string,
  createdAt: string,
  overrides: Partial<CheckpointRecoveryCandidate> = {},
): CheckpointRecoveryCandidate {
  return {
    turnId,
    baseline: baseline([], [], { turnId, createdAt }),
    reconcile: null,
    captureSource: null,
    accepted: false,
    ...overrides,
  };
}

function scope(overrides: Partial<CheckpointScopeView> = {}): CheckpointScopeView {
  return {
    protectedFileCount: 2,
    excludedCount: 1,
    excludedByReason: { sensitive: 1 },
    maxFileBytes: POLICY.maxFileBytes,
    scopeNote: EN_SCOPE_NOTE,
    ...overrides,
  };
}

function changeView(fileId: string, overrides: Partial<CheckpointChangeView> = {}): CheckpointChangeView {
  return {
    fileId,
    pathKey: `src/${fileId}.ts`,
    changeType: 'modified',
    status: 'ready',
    recoverable: true,
    reason: null,
    addedLines: 1,
    removedLines: 1,
    reviewState: 'unreviewed',
    ...overrides,
  };
}

function makeReview(turnId: string, overrides: Partial<CheckpointReviewView> = {}): CheckpointReviewView {
  return {
    turnId,
    revision: 1,
    status: 'review',
    outcome: 'completed',
    changes: [],
    summary: { ...EMPTY_SUMMARY },
    addedLines: 0,
    removedLines: 0,
    lineStatsPartial: false,
    reconciled: true,
    recovery: 'none',
    busy: false,
    scope: null,
    lastResult: null,
    error: null,
    ...overrides,
  };
}

function queued(
  turnId: string,
  workspaceRoot: string,
  overrides: Partial<QueuedReview> = {},
): QueuedReview {
  return { turnId, workspaceRoot, view: makeReview(turnId), ...overrides };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('checkpointRootKey', () => {
  it('normalizes separators and trailing slashes without case folding on case-sensitive platforms', () => {
    expect(checkpointRootKey(String.raw`C:\Repo\Project`, false)).toBe('C:/Repo/Project');
    expect(checkpointRootKey('C:/Repo/Project///', false)).toBe('C:/Repo/Project');
    expect(checkpointRootKey('/home/user/repo/', false)).toBe('/home/user/repo');
    expect(checkpointRootKey('', false)).toBe('');
    expect(checkpointRootKey('/', true)).toBe('');
  });

  it('folds case only when the explicit platform flag requests it', () => {
    expect(checkpointRootKey('C:/Repo/Project/', true)).toBe('c:/repo/project');
    expect(checkpointRootKey('C:/Repo/Project/', false)).toBe('C:/Repo/Project');
  });
});

describe('syncReviewQueue', () => {
  it('replaces the first matching turn in place and preserves root, candidate and other entries', () => {
    const candidateValue = candidate('turn-a', '2026-01-01T00:00:00.000Z');
    const first = queued('turn-a', '/ws', { candidate: candidateValue });
    const second = queued('turn-b', '/ws');
    const input = deepFreeze([first, second]);
    const view = makeReview('turn-b', { revision: 3, error: 'boom' });

    const result = syncReviewQueue(input, view, '/fallback');

    expect(result).not.toBe(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(first);
    expect(result[1]).not.toBe(second);
    expect(result[1]).toStrictEqual({ ...second, view });
    expect(result[1]!.workspaceRoot).toBe('/ws');
    expect(result[1]!.candidate).toBe(second.candidate);
    expect(result[1]!.view).toBe(view);
    expect(input[1]).toBe(second);
    expect(input[1]!.view).toBe(second.view);
  });

  it('updates only the first duplicate turnId', () => {
    const first = queued('turn-a', '/one');
    const second = queued('turn-a', '/two');
    const view = makeReview('turn-a', { revision: 9 });

    const result = syncReviewQueue([first, second], view, '/fallback');

    expect(result).toHaveLength(2);
    expect(result[0]!.workspaceRoot).toBe('/one');
    expect(result[0]!.view).toBe(view);
    expect(result[1]).toBe(second);
  });

  it('appends an unseen turn with the explicit fallback root and no candidate', () => {
    const existing = queued('turn-a', '/ws');
    const view = makeReview('turn-new', { revision: 2 });

    const result = syncReviewQueue([existing], view, '/connection-root');

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(existing);
    expect(result[1]).toStrictEqual({ turnId: 'turn-new', workspaceRoot: '/connection-root', view });
    expect('candidate' in result[1]!).toBe(false);
    expect(result[1]!.view).toBe(view);
  });
});

describe('enqueueReview', () => {
  it('appends unconditionally without de-duplicating and leaves the input queue unchanged', () => {
    const existing = queued('turn-a', '/ws');
    const duplicate = queued('turn-a', '/other');
    const input = deepFreeze([existing]);

    const result = enqueueReview(input, duplicate);

    expect(result).not.toBe(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(existing);
    expect(result[1]).toBe(duplicate);
    expect(input).toHaveLength(1);
    expect(input[0]).toBe(existing);
  });
});

describe('projectReview', () => {
  it('upserts the view, records its scope and returns the exact review patch', () => {
    const candidateValue = candidate('turn-a', '2026-01-01T00:00:00.000Z');
    const oldView = makeReview('turn-a', { revision: 1 });
    const updatedView = makeReview('turn-a', { revision: 4, scope: scope() });
    const head = queued('turn-a', '/ws', { view: oldView, candidate: candidateValue });
    const tail = queued('turn-b', '/ws');
    const input = deepFreeze([head, tail]);

    const result = projectReview(input, updatedView, '/fallback');

    expect(result.queue[0]).toStrictEqual({ ...head, view: updatedView });
    expect(result.queue[0]!.candidate).toBe(candidateValue);
    expect(result.queue[0]!.view).toBe(updatedView);
    expect(result.queue[1]).toBe(tail);
    expect(result.reviewScope).toBe(updatedView.scope);
    expect(result.patch).toStrictEqual({ turnState: 'review', activeTurnId: undefined, checkpoint: updatedView });
    expect(result.queue[0]!.view).toBe(result.patch.checkpoint);
    expect(Object.prototype.hasOwnProperty.call(result.patch, 'activeTurnId')).toBe(true);
    expect(input[0]).toBe(head);
    expect(head.view).toBe(oldView);
  });

  it('appends a new review and reports an undefined scope for a scope-less view', () => {
    const view = makeReview('turn-new', { scope: null });
    const result = projectReview([], view, '/connection-root');

    expect(result.queue).toStrictEqual([{ turnId: 'turn-new', workspaceRoot: '/connection-root', view }]);
    expect(result.reviewScope).toBeUndefined();
    expect(result.patch.checkpoint).toBe(view);
  });
});

describe('advanceReviewQueue', () => {
  it('drops the head, localizes the next review in place and projects it', () => {
    const head = queued('turn-a', '/ws', { view: makeReview('turn-a', { scope: scope() }) });
    const candidateValue = candidate('turn-b', '2026-01-01T00:00:00.000Z');
    const next = queued('turn-b', '/ws', { view: makeReview('turn-b', { scope: scope(), revision: 6 }), candidate: candidateValue });
    const tail = queued('turn-c', '/ws');
    const input = deepFreeze([head, next, tail]);

    const result = advanceReviewQueue(input, 'zh-CN', false);

    expect(result.queue).not.toBe(input);
    expect(result.queue).toHaveLength(2);
    expect(result.queue[0]).not.toBe(next);
    expect(result.queue[0]!.turnId).toBe('turn-b');
    expect(result.queue[0]!.candidate).toBe(candidateValue);
    expect(result.queue[0]!.workspaceRoot).toBe('/ws');
    expect(result.queue[0]!.view).toStrictEqual({
      ...next.view,
      scope: { ...next.view.scope!, scopeNote: ZH_SCOPE_NOTE },
    });
    expect(result.queue[0]!.view.revision).toBe(6);
    expect(result.queue[1]).toBe(tail);
    expect(result.queue[0]!.view).toBe(result.patch.checkpoint);
    expect(result.reviewScope).toBe(result.queue[0]!.view.scope);
    expect(result.patch).toStrictEqual({
      turnState: 'review', activeTurnId: undefined, checkpoint: result.queue[0]!.view,
    });
    expect(result.autoCreate).toBe(false);
    expect(next.view.scope!.scopeNote).toBe(EN_SCOPE_NOTE);
    expect(head.view).toBe(input[0]!.view);
  });

  it('keeps the queue and scope but hides the projection while restricted', () => {
    const head = queued('turn-a', '/ws');
    const next = queued('turn-b', '/ws', { view: makeReview('turn-b', { scope: scope() }) });

    const result = advanceReviewQueue([head, next], 'zh-CN', true);

    expect(result.queue).toHaveLength(1);
    expect(result.queue[0]!.turnId).toBe('turn-b');
    expect(result.queue[0]!.view.scope!.scopeNote).toBe(ZH_SCOPE_NOTE);
    expect(result.reviewScope).toBe(result.queue[0]!.view.scope);
    expect(result.patch).toStrictEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(result.autoCreate).toBe(false);
  });

  it('returns idle, clears scope and requests auto-create when the last review leaves', () => {
    const head = queued('turn-a', '/ws', { view: makeReview('turn-a', { scope: scope() }) });

    const result = advanceReviewQueue([head], 'en', false);

    expect(result.queue).toStrictEqual([]);
    expect(result.reviewScope).toBeUndefined();
    expect(result.patch).toStrictEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(result.autoCreate).toBe(true);
  });

  it('handles an already-empty queue with the same idle/auto-create output', () => {
    const result = advanceReviewQueue([], 'en', true);

    expect(result.queue).toStrictEqual([]);
    expect(result.reviewScope).toBeUndefined();
    expect(result.patch).toStrictEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
    expect(result.autoCreate).toBe(true);
  });

  it('keeps a scope-less view object identical while localizing the next head', () => {
    const head = queued('turn-a', '/ws');
    const next = queued('turn-b', '/ws', { view: makeReview('turn-b', { scope: null }) });

    const result = advanceReviewQueue([head, next], 'zh-CN', false);

    expect(result.queue[0]!.view).toBe(next.view);
    expect(result.patch.checkpoint).toBe(next.view);
    expect(result.reviewScope).toBeUndefined();
  });
});

describe('restoreReviewProjection', () => {
  const candidateValue = candidate('turn-a', '2026-01-01T00:00:00.000Z');
  const head = queued('turn-a', 'C:/Repo/Project/', { view: makeReview('turn-a', { scope: scope() }), candidate: candidateValue });
  const tail = queued('turn-b', 'C:/Repo/Project/');

  it('does nothing when a checkpoint is already projected or the queue is empty', () => {
    expect(restoreReviewProjection({
      queue: [head], checkpoint: makeReview('turn-a'), locale: 'zh-CN', root: 'C:/Repo/Project', caseInsensitive: true,
    })).toBeNull();
    expect(restoreReviewProjection({
      queue: [], checkpoint: undefined, locale: 'en', root: '/ws', caseInsensitive: false,
    })).toBeNull();
  });

  it('does nothing for an empty head workspaceRoot even when the current root is empty', () => {
    expect(restoreReviewProjection({
      queue: [queued('turn-a', '')], checkpoint: undefined, locale: 'en', root: '', caseInsensitive: true,
    })).toBeNull();
  });

  it('does nothing for another root and honors explicit case sensitivity', () => {
    expect(restoreReviewProjection({
      queue: [head], checkpoint: undefined, locale: 'en', root: '/other', caseInsensitive: false,
    })).toBeNull();
    expect(restoreReviewProjection({
      queue: [head], checkpoint: undefined, locale: 'en', root: 'c:/repo/project', caseInsensitive: false,
    })).toBeNull();
  });

  it('reveals and localizes the queued head for the matching root', () => {
    const input = deepFreeze([head, tail]);
    const result = restoreReviewProjection({
      queue: input, checkpoint: undefined, locale: 'zh-CN', root: 'c:/repo/project', caseInsensitive: true,
    });

    expect(result).not.toBeNull();
    expect(result!.queue).toHaveLength(2);
    expect(result!.queue[0]).not.toBe(head);
    expect(result!.queue[0]!.turnId).toBe('turn-a');
    expect(result!.queue[0]!.workspaceRoot).toBe(head.workspaceRoot);
    expect(result!.queue[0]!.candidate).toBe(candidateValue);
    expect(result!.queue[0]!.view).toStrictEqual({
      ...head.view,
      scope: { ...head.view.scope!, scopeNote: ZH_SCOPE_NOTE },
    });
    expect(result!.queue[1]).toBe(tail);
    expect(result!.reviewScope).toBe(result!.queue[0]!.view.scope);
    expect(result!.patch).toStrictEqual({
      turnState: 'review', activeTurnId: undefined, checkpoint: result!.queue[0]!.view,
    });
    expect(result!.patch.checkpoint).toBe(result!.queue[0]!.view);
    expect(head.view.scope!.scopeNote).toBe(EN_SCOPE_NOTE);
    expect(input[0]).toBe(head);
  });
});

describe('clearReviewSettling', () => {
  it('does nothing while local checkpoint I/O is still settling', () => {
    const view = makeReview('turn-a', { settling: true, busy: true });
    const queue = deepFreeze([queued('turn-a', '/ws', { view })]);

    const result = clearReviewSettling({
      queue, checkpoint: view, hasSettlingCheckpointIo: true, fallbackRoot: '/conn',
    });

    expect(result.queue).toBe(queue);
    expect('checkpoint' in result).toBe(false);
    expect(result.queue[0]!.view).toBe(view);
    expect(view.settling).toBe(true);
    expect(view.busy).toBe(true);
  });

  it('clears every queued settling flag and syncs the projected checkpoint without touching revisions', () => {
    const current = makeReview('turn-a', { revision: 5, busy: true, settling: true, scope: scope() });
    const staleHead = makeReview('turn-a', { revision: 4, busy: true, settling: true, scope: scope() });
    const candidateValue = candidate('turn-a', '2026-01-01T00:00:00.000Z');
    const head = queued('turn-a', '/ws', { view: staleHead, candidate: candidateValue });
    const middle = queued('turn-b', '/ws', { view: makeReview('turn-b', { settling: true, busy: true, error: 'keep' }) });
    const untouched = queued('turn-c', '/ws', { view: makeReview('turn-c', { settling: false }) });
    const queue = deepFreeze([head, middle, untouched]);

    const result = clearReviewSettling({
      queue, checkpoint: current, hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    const { settling: _currentSettling, ...currentWithoutSettling } = current;
    expect(result.checkpoint).toBeDefined();
    expect(result.checkpoint).not.toBe(current);
    expect(result.checkpoint).toStrictEqual(currentWithoutSettling);
    expect('settling' in result.checkpoint!).toBe(false);
    expect(result.checkpoint!.revision).toBe(5);
    expect(result.checkpoint!.busy).toBe(true);
    expect(result.queue[0]!.view).toBe(result.checkpoint);
    expect(result.queue[0]!.candidate).toBe(candidateValue);
    const { settling: _middleSettling, ...middleWithoutSettling } = middle.view;
    expect(result.queue[1]!.view).toStrictEqual(middleWithoutSettling);
    expect('settling' in result.queue[1]!.view).toBe(false);
    expect(result.queue[1]!.view.busy).toBe(true);
    expect(result.queue[1]!.view.error).toBe('keep');
    expect(result.queue[2]).toBe(untouched);
    expect(result.queue[2]!.view).toBe(untouched.view);
    expect(queue[0]).toBe(head);
    expect(head.view).toBe(staleHead);
  });

  it('appends the flag-less projected checkpoint when no queue entry matches it', () => {
    const current = makeReview('turn-x', { settling: true, revision: 2 });
    const result = clearReviewSettling({
      queue: [], checkpoint: current, hasSettlingCheckpointIo: false, fallbackRoot: '/fallback',
    });

    expect(result.checkpoint).toBeDefined();
    expect(result.checkpoint).not.toBe(current);
    expect('settling' in result.checkpoint!).toBe(false);
    expect(result.queue).toStrictEqual([{ turnId: 'turn-x', workspaceRoot: '/fallback', view: result.checkpoint }]);
    expect(result.queue[0]!.view).toBe(result.checkpoint);
    expect(current.settling).toBe(true);
  });

  it('aligns a same-turn queued head to the current checkpoint even when no settling flag exists', () => {
    const current = makeReview('turn-a', { revision: 7 });
    const head = queued('turn-a', '/ws', { view: makeReview('turn-a', { revision: 1 }) });
    const tail = queued('turn-b', '/ws', { view: makeReview('turn-b', { settling: true }) });

    const result = clearReviewSettling({
      queue: [head, tail], checkpoint: current, hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    expect(result.queue[0]!.view).toBe(current);
    expect('checkpoint' in result).toBe(false);
    expect(result.queue[1]!.view.settling).toBeUndefined();
    expect('settling' in result.queue[1]!.view).toBe(false);
  });

  it('returns the identical queue when nothing needs a view change', () => {
    const current = makeReview('turn-a');
    const queue = [queued('turn-a', '/ws', { view: current })];

    const result = clearReviewSettling({
      queue, checkpoint: current, hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    expect(result.queue).toBe(queue);
    expect('checkpoint' in result).toBe(false);
  });

  it('clears queued flags without a projected checkpoint', () => {
    const item = queued('turn-a', '/ws', { view: makeReview('turn-a', { settling: true }) });
    const result = clearReviewSettling({
      queue: [item], checkpoint: undefined, hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    expect('checkpoint' in result).toBe(false);
    expect(result.queue[0]!.view.settling).toBeUndefined();
    expect('settling' in result.queue[0]!.view).toBe(false);
    expect(result.queue[0]!.view).not.toBe(item.view);
  });
});

describe('releaseReviewBusy', () => {
  it('clears busy and removes settling from the projection and every queued view when I/O is idle', () => {
    const busyView = makeReview('turn-a', { busy: true, settling: true, revision: 3, scope: scope() });
    const candidateValue = candidate('turn-a', '2026-01-01T00:00:00.000Z');
    const head = queued('turn-a', '/ws', { view: busyView, candidate: candidateValue });
    const second = queued('turn-b', '/ws', { view: makeReview('turn-b', { busy: true, settling: false }) });
    const third = queued('turn-c', '/ws', { view: makeReview('turn-c', { busy: false }) });
    const queue = deepFreeze([head, second, third]);

    const result = releaseReviewBusy({
      checkpoint: busyView, queue, hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    const { settling: _busySettling, ...busyWithoutSettling } = busyView;
    expect(result.checkpoint).not.toBe(busyView);
    expect(result.checkpoint).toStrictEqual({ ...busyWithoutSettling, busy: false });
    expect('settling' in result.checkpoint!).toBe(false);
    expect(result.queue[0]!.view).toBe(result.checkpoint);
    expect(result.queue[0]!.candidate).toBe(candidateValue);
    const { settling: _secondSettling, ...secondWithoutSettling } = second.view;
    expect(result.queue[1]!.view).toStrictEqual({ ...secondWithoutSettling, busy: false });
    expect('settling' in result.queue[1]!.view).toBe(false);
    expect(result.queue[2]).toBe(third);
    expect(queue[0]).toBe(head);
    expect(busyView.busy).toBe(true);
    expect(busyView.settling).toBe(true);
  });

  it('converts busy to settling while dispatched local checkpoint I/O has not settled', () => {
    const view = makeReview('turn-a', { busy: true });
    const second = queued('turn-b', '/ws', { view: makeReview('turn-b', { busy: false, settling: false }) });

    const result = releaseReviewBusy({
      checkpoint: view, queue: [queued('turn-a', '/ws'), second], hasSettlingCheckpointIo: true, fallbackRoot: '/conn',
    });

    expect(result.checkpoint).toStrictEqual({ ...view, busy: false, settling: true });
    expect(result.queue[0]!.view).toBe(result.checkpoint);
    expect(result.queue[1]!.view).toStrictEqual({ ...second.view, settling: true });
  });

  it('keeps an already-normalized checkpoint object and syncs it into an empty queue', () => {
    const clean = makeReview('turn-a', { busy: false, settling: true, revision: 2 });
    const queue = deepFreeze([] as QueuedReview[]);

    const result = releaseReviewBusy({
      checkpoint: clean, queue, hasSettlingCheckpointIo: true, fallbackRoot: '/connection-root',
    });

    expect(result.checkpoint).toBe(clean);
    expect(result.queue).toStrictEqual([{ turnId: 'turn-a', workspaceRoot: '/connection-root', view: clean }]);
    expect(result.queue[0]!.view).toBe(clean);
  });

  it('normalizes queued views even when no checkpoint is supplied', () => {
    const item = queued('turn-a', '/ws', { view: makeReview('turn-a', { busy: true, settling: true }) });

    const result = releaseReviewBusy({
      checkpoint: undefined, queue: [item], hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    expect(result.checkpoint).toBeUndefined();
    const { settling: _itemSettling, ...itemWithoutSettling } = item.view;
    expect(result.queue[0]!.view).toStrictEqual({ ...itemWithoutSettling, busy: false });
    expect('settling' in result.queue[0]!.view).toBe(false);
    expect(item.view.busy).toBe(true);
  });

  it('syncs a supplied checkpoint into its matching queue entry rather than the head', () => {
    const head = queued('turn-a', '/ws');
    const view = makeReview('turn-b', { busy: true });
    const matching = queued('turn-b', '/other-root');
    const result = releaseReviewBusy({
      checkpoint: view, queue: [head, matching], hasSettlingCheckpointIo: false, fallbackRoot: '/conn',
    });

    expect(result.queue[0]).toBe(head);
    expect(result.queue[1]!.workspaceRoot).toBe('/other-root');
    expect(result.queue[1]!.view).toBe(result.checkpoint);
    expect(result.queue[1]!.view.busy).toBe(false);
  });
});

describe('relocalizeReviewQueue and setLocaleReviewProjection', () => {
  it('relocalizes every queued view freshly, including scope-less views', () => {
    const withScope = queued('turn-a', '/ws', { view: makeReview('turn-a', { revision: 5, scope: scope() }) });
    const withoutScope = queued('turn-b', '/ws', { view: makeReview('turn-b', { scope: null }) });
    const input = deepFreeze([withScope, withoutScope]);

    const result = relocalizeReviewQueue(input, 'zh-CN');

    expect(result).not.toBe(input);
    expect(result[0]).not.toBe(withScope);
    expect(result[0]!.view).not.toBe(withScope.view);
    expect(result[0]!.view.scope).toStrictEqual({ ...withScope.view.scope!, scopeNote: ZH_SCOPE_NOTE });
    expect(result[0]!.view.revision).toBe(5);
    expect(result[0]!.workspaceRoot).toBe('/ws');
    expect(result[1]!.view).not.toBe(withoutScope.view);
    expect(result[1]!.view.scope).toBeNull();
    expect(withScope.view.scope!.scopeNote).toBe(EN_SCOPE_NOTE);
  });

  it('relocalizes the queue without a checkpoint and returns no checkpoint patch', () => {
    const input = [queued('turn-a', '/ws', { view: makeReview('turn-a', { scope: scope() }) })];
    const result = setLocaleReviewProjection({ queue: input, checkpoint: undefined, locale: 'zh-CN', fallbackRoot: '/conn' });

    expect(result.queue).toStrictEqual(relocalizeReviewQueue(input, 'zh-CN'));
    expect('checkpoint' in result).toBe(false);
  });

  it('relocalizes and syncs a matching projected checkpoint with the queue', () => {
    const view = makeReview('turn-a', { revision: 5, scope: scope() });
    const candidateValue = candidate('turn-a', '2026-01-01T00:00:00.000Z');
    const matching = queued('turn-a', '/ws', { view: makeReview('turn-a'), candidate: candidateValue });
    const tail = queued('turn-b', '/ws', { view: makeReview('turn-b', { scope: scope() }) });

    const result = setLocaleReviewProjection({
      queue: [matching, tail], checkpoint: view, locale: 'zh-CN', fallbackRoot: '/conn',
    });

    expect(result.checkpoint).toStrictEqual({ ...view, scope: { ...view.scope!, scopeNote: ZH_SCOPE_NOTE } });
    expect(result.queue[0]!.view).toBe(result.checkpoint);
    expect(result.queue[0]!.candidate).toBe(candidateValue);
    expect(result.queue[0]!.workspaceRoot).toBe('/ws');
    expect(result.queue[1]!.view.scope!.scopeNote).toBe(ZH_SCOPE_NOTE);
    expect(result.queue[1]!.view).not.toBe(tail.view);
    expect(view.scope!.scopeNote).toBe(EN_SCOPE_NOTE);
  });

  it('appends a projected checkpoint that matches no queued review with the fallback root', () => {
    const view = makeReview('turn-a', { scope: scope() });
    const result = setLocaleReviewProjection({
      queue: [queued('turn-b', '/ws')], checkpoint: view, locale: 'zh-CN', fallbackRoot: '/conn',
    });

    expect(result.queue).toHaveLength(2);
    expect(result.queue[1]).toStrictEqual({ turnId: 'turn-a', workspaceRoot: '/conn', view: result.checkpoint });
    expect(result.queue[1]!.view).toBe(result.checkpoint);
    expect('candidate' in result.queue[1]!).toBe(false);
  });
});

describe('buildReviewQueueFromCandidates', () => {
  it('sorts by baseline.createdAt, filters accepted and zero-change records, and builds locale views', () => {
    const accepted = candidate('turn-a', '2026-01-01T00:00:00.000Z', { accepted: true });
    const pending = candidate('turn-b', '2026-01-02T00:00:00.000Z');
    const zeroChange = candidate('turn-c', '2026-01-03T00:00:00.000Z', {
      reconcile: reconcile('turn-c', []),
      captureSource: 'turn_end',
    });
    const generated = candidate('turn-d', '2026-01-04T00:00:00.000Z', {
      reconcile: reconcile('turn-d', [change({ fileId: 'file-d', pathKey: 'src/d.ts' })], { files: ['src/d.ts'] }),
      captureSource: 'turn_end',
    });
    const input = deepFreeze([generated, zeroChange, accepted, pending]);

    const result = buildReviewQueueFromCandidates(input, '/ws', 'zh-CN');

    expect(result.map(item => item.turnId)).toEqual(['turn-b', 'turn-d']);
    expect(result.map(item => item.workspaceRoot)).toEqual(['/ws', '/ws']);
    expect(result[0]!.candidate).toBe(pending);
    expect(result[0]!.view).toMatchObject({
      turnId: 'turn-b', revision: 1, outcome: 'interrupted', recovery: 'pending', reconciled: false, changes: [],
    });
    expect(result[0]!.view.scope?.scopeNote).toBe(ZH_SCOPE_NOTE);
    expect(result[1]!.candidate).toBe(generated);
    expect(result[1]!.view).toMatchObject({
      turnId: 'turn-d', revision: 1, outcome: 'completed', recovery: 'none', reconciled: true,
    });
    expect(result[1]!.view.changes).toHaveLength(1);
    expect(result[1]!.view.scope?.scopeNote).toBe(ZH_SCOPE_NOTE);
    expect(input.map(item => item.turnId)).toEqual(['turn-d', 'turn-c', 'turn-a', 'turn-b']);
  });

  it('keeps the original order for candidates with the same createdAt', () => {
    const first = candidate('turn-x', '2026-01-01T00:00:00.000Z');
    const second = candidate('turn-y', '2026-01-01T00:00:00.000Z');

    const result = buildReviewQueueFromCandidates([second, first], '/ws', 'en');

    expect(result.map(item => item.turnId)).toEqual(['turn-y', 'turn-x']);
  });

  it('rejects malformed candidates with the controller error message', () => {
    const invalid: unknown[] = [
      null,
      { turnId: 'turn-x', reconcile: null, captureSource: null, accepted: false },
      { turnId: 'turn-x', baseline: { createdAt: 7 }, reconcile: null, captureSource: null, accepted: false },
      {
        turnId: 'turn-x',
        baseline: { createdAt: '2026-01-01T00:00:00.000Z' },
        reconcile: { changes: null },
        captureSource: null,
        accepted: false,
      },
      {
        turnId: 'turn-x',
        baseline: { createdAt: '2026-01-01T00:00:00.000Z' },
        captureSource: null,
        accepted: false,
      },
    ];

    for (const raw of invalid) {
      expect(() => buildReviewQueueFromCandidates([raw as CheckpointRecoveryCandidate], '/ws', 'en'))
        .toThrow('recovery discovery returned an invalid candidate');
    }
  });

  it('validates an accepted candidate before skipping it', () => {
    const invalidAccepted = {
      turnId: 'turn-x', reconcile: null, captureSource: null, accepted: true,
    } as unknown as CheckpointRecoveryCandidate;

    expect(() => buildReviewQueueFromCandidates([invalidAccepted], '/ws', 'en'))
      .toThrow('recovery discovery returned an invalid candidate');
  });
});

describe('projectDiscoveredReviewQueue', () => {
  it('projects the head with its scope when ready and retains the queue', () => {
    const head = queued('turn-a', '/ws', { view: makeReview('turn-a', { scope: scope() }) });
    const tail = queued('turn-b', '/ws');
    const queue = deepFreeze([head, tail]);

    const result = projectDiscoveredReviewQueue(queue, false);

    expect(result.queue).toBe(queue);
    expect(result.reviewScope).toBe(head.view.scope);
    expect(result.patch).toStrictEqual({ turnState: 'review', activeTurnId: undefined, checkpoint: head.view });
    expect(result.patch.checkpoint).toBe(head.view);
  });

  it('keeps the queue and scope but hides the checkpoint while restricted', () => {
    const head = queued('turn-a', '/ws', { view: makeReview('turn-a', { scope: scope() }) });
    const queue = [head];
    const result = projectDiscoveredReviewQueue(queue, true);

    expect(result.queue).toBe(queue);
    expect(result.reviewScope).toBe(head.view.scope);
    expect(result.patch).toStrictEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
  });

  it('projects idle with no scope for an empty discovered queue', () => {
    const result = projectDiscoveredReviewQueue([], false);

    expect(result.queue).toStrictEqual([]);
    expect(result.reviewScope).toBeUndefined();
    expect(result.patch).toStrictEqual({ turnState: 'idle', activeTurnId: undefined, checkpoint: undefined });
  });
});

describe('isCheckpointDiscoveryCurrent', () => {
  it('accepts only the current, non-disposed, non-shutting-down discovery token', () => {
    expect(isCheckpointDiscoveryCurrent({ token: 3, discoveryToken: 3, disposed: false, shuttingDown: false })).toBe(true);
    expect(isCheckpointDiscoveryCurrent({ token: 2, discoveryToken: 3, disposed: false, shuttingDown: false })).toBe(false);
    expect(isCheckpointDiscoveryCurrent({ token: 3, discoveryToken: 4, disposed: false, shuttingDown: false })).toBe(false);
    expect(isCheckpointDiscoveryCurrent({ token: 3, discoveryToken: 3, disposed: true, shuttingDown: false })).toBe(false);
    expect(isCheckpointDiscoveryCurrent({ token: 3, discoveryToken: 3, disposed: false, shuttingDown: true })).toBe(false);
  });

  it('treats a barrier-wait token superseded by reset or invalidation as stale', () => {
    expect(isCheckpointDiscoveryCurrent({ token: 7, discoveryToken: 8, disposed: false, shuttingDown: false })).toBe(false);
    expect(isCheckpointDiscoveryCurrent({ token: 8, discoveryToken: 8, disposed: false, shuttingDown: false })).toBe(true);
  });
});

describe('reviewQueueConsistentWithRoot', () => {
  const headView = makeReview('turn-a', { busy: false });
  const head = queued('turn-a', 'C:/Repo/Project/', { view: headView });
  const tail = queued('turn-b', 'c:/repo/project');
  const base: ReviewQueueConsistencyInput = {
    queue: [head, tail],
    checkpoint: headView,
    turnState: 'review',
    discoveryOpInFlight: false,
    discoveryOpRootKey: undefined,
    rootKey: 'c:/repo/project',
    caseInsensitive: true,
  };

  it('accepts one folded root with the projection bound to the exact queue head', () => {
    expect(reviewQueueConsistentWithRoot(base)).toBe(true);
  });

  it('rejects a missing or foreign queued workspace root', () => {
    expect(reviewQueueConsistentWithRoot({ ...base, queue: [head, queued('turn-b', '')] })).toBe(false);
    expect(reviewQueueConsistentWithRoot({ ...base, queue: [head, queued('turn-b', '/elsewhere')] })).toBe(false);
  });

  it('honors explicit case sensitivity when comparing queued roots', () => {
    expect(reviewQueueConsistentWithRoot({ ...base, caseInsensitive: false })).toBe(false);
    expect(reviewQueueConsistentWithRoot({
      ...base,
      queue: [queued('turn-a', 'c:/repo/project', { view: headView })],
    })).toBe(true);
  });

  it('rejects an in-flight discovery of another root and accepts the same root', () => {
    expect(reviewQueueConsistentWithRoot({
      ...base, discoveryOpInFlight: true, discoveryOpRootKey: '/other',
    })).toBe(false);
    expect(reviewQueueConsistentWithRoot({
      ...base, discoveryOpInFlight: true, discoveryOpRootKey: undefined,
    })).toBe(false);
    expect(reviewQueueConsistentWithRoot({
      ...base, discoveryOpInFlight: true, discoveryOpRootKey: 'c:/repo/project',
    })).toBe(true);
  });

  it('rejects a missing head, a mismatched head turn or an equal-but-not-identical head view', () => {
    expect(reviewQueueConsistentWithRoot({ ...base, queue: [] })).toBe(false);
    const equalButNotIdentical = makeReview('turn-a', { busy: false });
    expect(reviewQueueConsistentWithRoot({ ...base, checkpoint: equalButNotIdentical })).toBe(false);
    const mismatchedHead = queued('turn-z', 'c:/repo/project', { view: headView });
    expect(reviewQueueConsistentWithRoot({ ...base, queue: [mismatchedHead] })).toBe(false);
  });

  it('rejects a review state with a non-empty queue but no projected checkpoint', () => {
    expect(reviewQueueConsistentWithRoot({
      ...base, queue: [head], checkpoint: undefined,
    })).toBe(false);
  });

  it('accepts a non-review state without a projection and the controller empty-queue edge', () => {
    expect(reviewQueueConsistentWithRoot({
      ...base, queue: [head], checkpoint: undefined, turnState: 'idle',
    })).toBe(true);
    expect(reviewQueueConsistentWithRoot({
      ...base, queue: [], checkpoint: undefined, turnState: 'review',
    })).toBe(true);
  });
});

describe('reviewRevisionMatches', () => {
  const checkpoint = makeReview('turn-a', { revision: 4 });

  it('accepts only a safe-integer revision equal to the current review revision', () => {
    expect(reviewRevisionMatches(4, checkpoint)).toBe(true);
    expect(reviewRevisionMatches(3, checkpoint)).toBe(false);
    expect(reviewRevisionMatches(4.5, checkpoint)).toBe(false);
    expect(reviewRevisionMatches(Number.NaN, checkpoint)).toBe(false);
    expect(reviewRevisionMatches(Number.POSITIVE_INFINITY, checkpoint)).toBe(false);
    expect(reviewRevisionMatches(4, undefined)).toBe(false);
  });
});

describe('canActOnCheckpointReview', () => {
  const checkpoint = makeReview('turn-a', { revision: 4, busy: false });
  const base: CheckpointReviewActionGateInput = {
    disposed: false,
    shuttingDown: false,
    turnState: 'review',
    checkpoint,
    checkpointOpInFlight: false,
    hasSettlingCheckpointIo: false,
    turnId: 'turn-a',
    revision: 4,
  };

  it('accepts a current, unlocked, idle-I/O review with the matching revision', () => {
    expect(canActOnCheckpointReview(base)).toBe(true);
  });

  it('rejects disposed/shutting-down controllers and non-review turn states', () => {
    expect(canActOnCheckpointReview({ ...base, disposed: true })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, shuttingDown: true })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, turnState: 'idle' })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, turnState: 'settling' })).toBe(false);
  });

  it('rejects a missing or different review instance', () => {
    expect(canActOnCheckpointReview({ ...base, checkpoint: undefined })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, turnId: 'turn-b' })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, revision: 3 })).toBe(false);
    const nextReview = makeReview('turn-a', { revision: 5 });
    expect(canActOnCheckpointReview({ ...base, checkpoint: nextReview })).toBe(false);
  });

  it('rejects busy, in-flight operation and still-settling local I/O states', () => {
    expect(canActOnCheckpointReview({ ...base, checkpoint: { ...checkpoint, busy: true } })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, checkpointOpInFlight: true })).toBe(false);
    expect(canActOnCheckpointReview({ ...base, hasSettlingCheckpointIo: true })).toBe(false);
  });
});

describe('isCheckpointDiffTargetCurrent', () => {
  const checkpoint = makeReview('turn-a', {
    revision: 9,
    changes: [changeView('file-1'), changeView('file-2')],
  });
  const base = {
    disposed: false,
    shuttingDown: false,
    turnState: 'review' as const,
    checkpoint,
    turnId: 'turn-a',
    fileId: 'file-1',
  };

  it('binds to the current review instance and file id, not to the review revision', () => {
    expect(isCheckpointDiffTargetCurrent(base)).toBe(true);
    expect(isCheckpointDiffTargetCurrent({ ...base, checkpoint: { ...checkpoint, revision: 100 } })).toBe(true);
    expect(isCheckpointDiffTargetCurrent({ ...base, fileId: 'file-2' })).toBe(true);
  });

  it('rejects invalid IDs, disposed/shutting-down controllers and non-review states', () => {
    expect(isCheckpointDiffTargetCurrent({ ...base, turnId: '' })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, turnId: 'turn/a' })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, turnId: 't'.repeat(129) })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, fileId: '' })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, fileId: 'f'.repeat(65) })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, disposed: true })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, shuttingDown: true })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, turnState: 'idle' })).toBe(false);
  });

  it('rejects another review, a missing review or a file absent from the review', () => {
    expect(isCheckpointDiffTargetCurrent({ ...base, turnId: 'turn-b' })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, checkpoint: undefined })).toBe(false);
    expect(isCheckpointDiffTargetCurrent({ ...base, fileId: 'file-3' })).toBe(false);
  });

  it('cannot diff a pending review because it carries no reviewable changes', () => {
    const pending = makeReview('turn-a', { recovery: 'pending', reconciled: false, changes: [] });
    expect(isCheckpointDiffTargetCurrent({ ...base, checkpoint: pending })).toBe(false);
  });
});

describe('resolveCheckpointDiffTarget', () => {
  const checkpoint = makeReview('turn-a', {
    revision: 9,
    changes: [changeView('file-1'), changeView('file-2')],
  });
  const snapshot = { disposed: false, shuttingDown: false, turnState: 'review' as const, checkpoint };

  it('accepts the minimal or explicitly typed diff/open intent and returns host coordinates', () => {
    expect(resolveCheckpointDiffTarget({ turnId: 'turn-a', fileId: 'file-1', revision: 9 }, snapshot))
      .toStrictEqual({ turnId: 'turn-a', fileId: 'file-1' });
    expect(resolveCheckpointDiffTarget({
      type: 'diff/open', turnId: 'turn-a', fileId: 'file-2', revision: 9,
    }, snapshot)).toStrictEqual({ turnId: 'turn-a', fileId: 'file-2' });
  });

  it('accepts revision zero when the current review revision is zero', () => {
    const zero = makeReview('turn-z', { revision: 0, changes: [changeView('file-z')] });
    expect(resolveCheckpointDiffTarget({ turnId: 'turn-z', fileId: 'file-z', revision: 0 }, {
      ...snapshot, checkpoint: zero,
    })).toStrictEqual({ turnId: 'turn-z', fileId: 'file-z' });
  });

  it('rejects malformed input, extra keys, wrong types and invalid IDs/revisions', () => {
    const valid = { turnId: 'turn-a', fileId: 'file-1', revision: 9 };
    expect(resolveCheckpointDiffTarget(null, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget([], snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget('diff/open', snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, extra: true }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, type: 'diff/close' }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, turnId: 'turn/a' }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, fileId: '' }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, fileId: 'f'.repeat(65) }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, revision: -1 }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, revision: 1.5 }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, revision: Number.NaN }, snapshot)).toBeUndefined();
    const { revision: _revision, ...withoutRevision } = valid;
    expect(resolveCheckpointDiffTarget(withoutRevision, snapshot)).toBeUndefined();
  });

  it('rejects disposed/shutting-down, non-review and stale-review coordinates', () => {
    const valid = { turnId: 'turn-a', fileId: 'file-1', revision: 9 };
    expect(resolveCheckpointDiffTarget(valid, { ...snapshot, disposed: true })).toBeUndefined();
    expect(resolveCheckpointDiffTarget(valid, { ...snapshot, shuttingDown: true })).toBeUndefined();
    expect(resolveCheckpointDiffTarget(valid, { ...snapshot, turnState: 'idle' })).toBeUndefined();
    expect(resolveCheckpointDiffTarget(valid, { ...snapshot, checkpoint: undefined })).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, turnId: 'turn-b' }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, fileId: 'file-3' }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget({ ...valid, revision: 8 }, snapshot)).toBeUndefined();
    expect(resolveCheckpointDiffTarget(valid, { ...snapshot, checkpoint: { ...checkpoint, revision: 10 } }))
      .toBeUndefined();
  });
});

describe('getCheckpointRestoreState', () => {
  const checkpoint = makeReview('turn-a');

  it('reports the unsettled active turn and the pending review turn', () => {
    expect(getCheckpointRestoreState({
      activeTurn: { turnId: 'turn-live', settled: false },
      turnState: 'review',
      checkpoint,
    })).toStrictEqual({ activeTurnId: 'turn-live', pendingReviewTurnId: 'turn-a' });
  });

  it('omits a settled active turn and any pending review outside review state', () => {
    expect(getCheckpointRestoreState({
      activeTurn: { turnId: 'turn-live', settled: true },
      turnState: 'review',
      checkpoint,
    })).toStrictEqual({ activeTurnId: null, pendingReviewTurnId: 'turn-a' });
    expect(getCheckpointRestoreState({
      activeTurn: undefined,
      turnState: 'idle',
      checkpoint,
    })).toStrictEqual({ activeTurnId: null, pendingReviewTurnId: null });
    expect(getCheckpointRestoreState({
      activeTurn: { turnId: 'turn-live', settled: false },
      turnState: 'review',
      checkpoint: undefined,
    })).toStrictEqual({ activeTurnId: 'turn-live', pendingReviewTurnId: null });
  });
});

describe('reviewWorkspaceRoot', () => {
  it('uses the first queue match, then the connection root, then the empty string', () => {
    const queue = [queued('turn-a', '/first'), queued('turn-a', '/second'), queued('turn-b', '/third')];
    expect(reviewWorkspaceRoot(queue, 'turn-a', '/conn')).toBe('/first');
    expect(reviewWorkspaceRoot(queue, 'turn-b', '/conn')).toBe('/third');
    expect(reviewWorkspaceRoot(queue, 'turn-missing', '/conn')).toBe('/conn');
    expect(reviewWorkspaceRoot(queue, 'turn-missing', undefined)).toBe('');
  });

  it('keeps a matched empty workspaceRoot instead of falling back to the connection root', () => {
    expect(reviewWorkspaceRoot([queued('turn-empty', '')], 'turn-empty', '/conn')).toBe('');
  });
});

describe('isCheckpointOpCurrent', () => {
  const checkpoint = makeReview('turn-a', { revision: 4 });
  const base: CheckpointOperationGateInput = {
    disposed: false,
    shuttingDown: false,
    generation: 2,
    opToken: 7,
    currentGeneration: 2,
    currentOpToken: 7,
    checkpointOpInFlight: true,
    turnState: 'review',
    checkpoint,
    turnId: 'turn-a',
    revision: 4,
  };

  it('accepts only the captured generation and opToken on the still-current review', () => {
    expect(isCheckpointOpCurrent(base)).toBe(true);
  });

  it('rejects late results after reset, reconnect or a newer operation', () => {
    expect(isCheckpointOpCurrent({ ...base, currentGeneration: 3 })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, currentOpToken: 8 })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, currentGeneration: 3, currentOpToken: 8 })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, checkpointOpInFlight: false })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, disposed: true })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, shuttingDown: true })).toBe(false);
  });

  it('rejects a changed turn state, review instance, turnId or revision', () => {
    expect(isCheckpointOpCurrent({ ...base, turnState: 'settling' })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, checkpoint: undefined })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, turnId: 'turn-b' })).toBe(false);
    expect(isCheckpointOpCurrent({ ...base, revision: 5 })).toBe(false);
    const nextReview = makeReview('turn-a', { revision: 5 });
    expect(isCheckpointOpCurrent({ ...base, checkpoint: nextReview })).toBe(false);
  });
});

describe('recoverStaleEmptySettlement', () => {
  const base = {
    disposed: false,
    hasActiveTurn: false,
    turnState: 'settling' as const,
    activeTurnId: undefined,
    checkpoint: undefined,
    queueLength: 0,
  };

  it('returns the idle patch only when nothing newer owns the controller', () => {
    const patch = recoverStaleEmptySettlement(base);
    expect(patch).toStrictEqual({ turnState: 'idle', activeTurnId: undefined });
    expect('checkpoint' in patch!).toBe(false);
  });

  it('returns null when disposed, busy with a turn, or not settling', () => {
    expect(recoverStaleEmptySettlement({ ...base, disposed: true })).toBeNull();
    expect(recoverStaleEmptySettlement({ ...base, hasActiveTurn: true })).toBeNull();
    expect(recoverStaleEmptySettlement({ ...base, turnState: 'idle' })).toBeNull();
    expect(recoverStaleEmptySettlement({ ...base, turnState: 'review' })).toBeNull();
    expect(recoverStaleEmptySettlement({ ...base, turnState: 'interrupted' })).toBeNull();
  });

  it('returns null when a newer active turn id, checkpoint or queued review exists', () => {
    expect(recoverStaleEmptySettlement({ ...base, activeTurnId: 'turn-new' })).toBeNull();
    expect(recoverStaleEmptySettlement({ ...base, checkpoint: makeReview('turn-new') })).toBeNull();
    expect(recoverStaleEmptySettlement({ ...base, queueLength: 1 })).toBeNull();
  });
});
