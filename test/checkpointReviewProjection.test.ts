import { describe, expect, it } from 'vitest';
import {
  buildRecoveryReview,
  checkpointScopeNote,
  createReviewView,
  localizeReviewScope,
  relocalizeReviewView,
  summarizeBaselineScope,
  summarizeReconcileScope,
  type RecoveryReviewCandidate,
} from '../src/extension/checkpoint/coordinator/reviewProjection.js';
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
import type { CheckpointReviewView, CheckpointScopeView } from '../src/shared/messages.js';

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

function excluded(
  pathKey: string,
  reason: ExcludedEntry['reason'],
  kind: ExcludedEntry['kind'] = 'file',
): ExcludedEntry {
  return { pathKey, kind, reason, size: null, mtimeMs: null };
}

function baseline(files: readonly string[], excludedEntries: readonly ExcludedEntry[] = []): BaselineManifest {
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

function summarizeChanges(changes: readonly TurnChange[]): ChangeSummary {
  return {
    added: changes.filter(c => c.changeType === 'added').length,
    modified: changes.filter(c => c.changeType === 'modified').length,
    deleted: changes.filter(c => c.changeType === 'deleted').length,
    ready: changes.filter(c => c.status === 'ready').length,
    excluded: changes.filter(c => c.status === 'excluded').length,
    unrecoverable: changes.filter(c => c.status === 'unrecoverable').length,
  };
}

interface ReconcileOptions {
  files?: readonly string[];
  excludedEntries?: readonly ExcludedEntry[];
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
    excluded: [...(options.excludedEntries ?? [])],
    changes: [...changes],
    summary: options.summary ?? summarizeChanges(changes),
    digest: 'b'.repeat(64),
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

function reviewForLocalization(scopeValue: CheckpointScopeView | null): CheckpointReviewView {
  return {
    turnId: 'turn-localization',
    revision: 5,
    status: 'review',
    outcome: 'completed',
    changes: [],
    summary: { ...EMPTY_SUMMARY },
    addedLines: 0,
    removedLines: 0,
    lineStatsPartial: false,
    reconciled: false,
    recovery: 'none',
    busy: false,
    scope: scopeValue,
    lastResult: null,
    error: null,
  };
}

describe('checkpointScopeNote', () => {
  it('returns the exact English scope note for en', () => {
    expect(checkpointScopeNote('en')).toBe(EN_SCOPE_NOTE);
  });

  it('returns the exact Chinese scope note for zh-CN', () => {
    expect(checkpointScopeNote('zh-CN')).toBe(ZH_SCOPE_NOTE);
  });
});

describe('checkpoint scope summaries', () => {
  it('summarizes baseline scope in en by default and switches to zh-CN on request', () => {
    const input = baseline(
      ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      [
        excluded('.env', 'sensitive'),
        excluded('node_modules', 'dependency', 'directory'),
        excluded('private.pem', 'sensitive'),
      ],
    );
    const expected = {
      protectedFileCount: 3,
      excludedCount: 3,
      excludedByReason: { sensitive: 2, dependency: 1 },
      maxFileBytes: POLICY.maxFileBytes,
    };

    const english = summarizeBaselineScope(input);
    const chinese = summarizeBaselineScope(input, 'zh-CN');
    expect(english).toStrictEqual({ ...expected, scopeNote: EN_SCOPE_NOTE });
    expect(chinese).toStrictEqual({ ...expected, scopeNote: ZH_SCOPE_NOTE });
    expect(summarizeBaselineScope(input, 'en')).toStrictEqual(english);
  });

  it('summarizes reconcile scope with the requested locale', () => {
    const manifest = reconcile('turn-scope', [change({ fileId: 'file-a', pathKey: 'src/a.ts' })], {
      files: ['src/a.ts', 'src/b.ts'],
      excludedEntries: [
        excluded('dist', 'artifact', 'directory'),
        excluded('logo.png', 'binary'),
        excluded('other.png', 'binary'),
      ],
    });
    const expected = {
      protectedFileCount: 2,
      excludedCount: 3,
      excludedByReason: { artifact: 1, binary: 2 },
      maxFileBytes: POLICY.maxFileBytes,
    };

    expect(summarizeReconcileScope(manifest)).toStrictEqual({ ...expected, scopeNote: EN_SCOPE_NOTE });
    expect(summarizeReconcileScope(manifest, 'zh-CN')).toStrictEqual({ ...expected, scopeNote: ZH_SCOPE_NOTE });
  });
});

describe('createReviewView', () => {
  it('projects a normal multi-file review with exactly the review DTO fields', () => {
    const added = change({
      fileId: 'file-a',
      pathKey: 'src/a.ts',
      changeType: 'added',
      beforeSha256: '1'.repeat(64),
      beforeSize: 0,
      beforeBlob: null,
      afterSha256: '2'.repeat(64),
      afterSize: 120,
      afterBlob: '2'.repeat(64),
      beforeLines: 0,
      afterLines: 10,
      addedLines: 10,
      removedLines: 0,
    });
    const deleted = change({
      fileId: 'file-b',
      pathKey: 'src/b.ts',
      changeType: 'deleted',
      status: 'unrecoverable',
      recoverable: false,
      reason: 'binary',
      beforeSha256: '3'.repeat(64),
      beforeSize: 40,
      beforeBlob: '3'.repeat(64),
      afterSha256: null,
      afterSize: null,
      afterBlob: null,
      beforeLines: 4,
      afterLines: 0,
      addedLines: 0,
      removedLines: 4,
    });
    const manifest = reconcile('turn-normal', [added, deleted], {
      files: ['src/a.ts', 'src/b.ts'],
      excludedEntries: [excluded('.env', 'sensitive')],
      summary: { added: 1, modified: 0, deleted: 1, ready: 1, excluded: 0, unrecoverable: 1 },
    });
    const inputScope = scope({ scopeNote: 'stale note from another locale' });

    const view = createReviewView({
      turnId: 'turn-normal',
      manifest,
      outcome: 'completed',
      recovery: 'none',
      scope: inputScope,
      revision: 3,
      sourceChanges: [added, deleted],
      locale: 'en',
    });

    expect(view).toStrictEqual({
      turnId: 'turn-normal',
      revision: 3,
      status: 'review',
      outcome: 'completed',
      changes: [
        {
          fileId: 'file-a', pathKey: 'src/a.ts', changeType: 'added', status: 'ready', recoverable: true,
          reason: null, addedLines: 10, removedLines: 0, reviewState: 'unreviewed',
        },
        {
          fileId: 'file-b', pathKey: 'src/b.ts', changeType: 'deleted', status: 'unrecoverable', recoverable: false,
          reason: 'binary', addedLines: 0, removedLines: 4, reviewState: 'unreviewed',
        },
      ],
      summary: { added: 1, modified: 0, deleted: 1, ready: 1, excluded: 0, unrecoverable: 1 },
      addedLines: 10,
      removedLines: 4,
      lineStatsPartial: false,
      reconciled: true,
      recovery: 'none',
      busy: false,
      scope: {
        protectedFileCount: 2,
        excludedCount: 1,
        excludedByReason: { sensitive: 1 },
        maxFileBytes: POLICY.maxFileBytes,
        scopeNote: EN_SCOPE_NOTE,
      },
      lastResult: null,
      error: null,
    });
    expect(view.changes).not.toBe(manifest.changes);
    expect(view.changes[0]).not.toBe(added);
    expect(view.summary).not.toBe(manifest.summary);
    expect(view.scope).not.toBe(inputScope);
    expect(view.scope?.excludedByReason).toBe(inputScope.excludedByReason);
  });

  it('uses sourceChanges, not manifest.changes, when sourceChanges is omitted', () => {
    const source = change({ fileId: 'file-m', pathKey: 'src/m.ts', addedLines: 9, removedLines: 3 });
    const summary: ChangeSummary = {
      added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0,
    };
    const manifest = reconcile('turn-omitted', [source], { summary });

    const view = createReviewView({
      turnId: 'turn-omitted',
      manifest,
      outcome: 'completed',
      recovery: 'none',
      scope: null,
      revision: 1,
      locale: 'en',
    });

    expect(view).toStrictEqual({
      turnId: 'turn-omitted',
      revision: 1,
      status: 'review',
      outcome: 'completed',
      changes: [],
      summary: { added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0 },
      addedLines: 0,
      removedLines: 0,
      lineStatsPartial: false,
      reconciled: true,
      recovery: 'none',
      busy: false,
      scope: null,
      lastResult: null,
      error: null,
    });
    expect(view.summary).not.toBe(manifest.summary);
  });

  it('projects an empty unreconciled review with zero totals and null scope', () => {
    const view = createReviewView({
      turnId: 'turn-empty',
      manifest: null,
      outcome: 'completed',
      recovery: 'none',
      scope: null,
      revision: 1,
      locale: 'en',
    });

    expect(view).toStrictEqual({
      turnId: 'turn-empty',
      revision: 1,
      status: 'review',
      outcome: 'completed',
      changes: [],
      summary: { added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0 },
      addedLines: 0,
      removedLines: 0,
      lineStatsPartial: false,
      reconciled: false,
      recovery: 'none',
      busy: false,
      scope: null,
      lastResult: null,
      error: null,
    });
  });

  it('preserves a known zero added count while a single file has an unknown removed count', () => {
    const partial = change({
      fileId: 'file-p', pathKey: 'src/p.ts', addedLines: 0, removedLines: null,
    });
    const manifest = reconcile('turn-partial', [partial], {
      summary: { added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0 },
    });

    const view = createReviewView({
      turnId: 'turn-partial',
      manifest,
      outcome: 'completed',
      recovery: 'none',
      scope: null,
      revision: 1,
      sourceChanges: [partial],
      locale: 'en',
    });

    expect(view).toStrictEqual({
      turnId: 'turn-partial',
      revision: 1,
      status: 'review',
      outcome: 'completed',
      changes: [{
        fileId: 'file-p', pathKey: 'src/p.ts', changeType: 'modified', status: 'ready', recoverable: true,
        reason: null, addedLines: 0, removedLines: null, reviewState: 'unreviewed',
      }],
      summary: { added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0 },
      addedLines: 0,
      removedLines: null,
      lineStatsPartial: true,
      reconciled: true,
      recovery: 'none',
      busy: false,
      scope: null,
      lastResult: null,
      error: null,
    });
  });

  it('returns null for both totals when a single file has both line counts unknown', () => {
    const unknown = change({
      fileId: 'file-u', pathKey: 'src/u.ts', addedLines: null, removedLines: null,
    });
    const manifest = reconcile('turn-unknown', [unknown]);

    const view = createReviewView({
      turnId: 'turn-unknown',
      manifest,
      outcome: 'completed',
      recovery: 'none',
      scope: null,
      revision: 1,
      sourceChanges: [unknown],
      locale: 'en',
    });

    expect(view).toMatchObject({
      addedLines: null,
      removedLines: null,
      lineStatsPartial: true,
      reconciled: true,
    });
  });

  it('sums each side independently when multi-file deltas mix known and null values', () => {
    const first = change({
      fileId: 'file-1', pathKey: 'src/1.ts', addedLines: 10, removedLines: null,
    });
    const second = change({
      fileId: 'file-2', pathKey: 'src/2.ts', addedLines: null, removedLines: 6,
    });
    const manifest = reconcile('turn-mixed', [first, second]);

    const view = createReviewView({
      turnId: 'turn-mixed',
      manifest,
      outcome: 'completed',
      recovery: 'none',
      scope: null,
      revision: 1,
      sourceChanges: [first, second],
      locale: 'en',
    });

    expect(view).toMatchObject({
      addedLines: 10,
      removedLines: 6,
      lineStatsPartial: true,
      reconciled: true,
    });
  });

  it('redacts credential text into the bounded error string shape', () => {
    const failure = new Error('reconcile failed\nBearer abc.def-123  api_key=super-secret-value');
    const view = createReviewView({
      turnId: 'turn-error',
      manifest: null,
      outcome: 'failed',
      recovery: 'none',
      failure,
      scope: null,
      revision: 2,
      locale: 'en',
    });

    expect(view).toStrictEqual({
      turnId: 'turn-error',
      revision: 2,
      status: 'review',
      outcome: 'failed',
      changes: [],
      summary: { added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0 },
      addedLines: 0,
      removedLines: 0,
      lineStatsPartial: false,
      reconciled: false,
      recovery: 'none',
      busy: false,
      scope: null,
      lastResult: null,
      error: 'reconcile failed Bearer [redacted] api_key=[redacted]',
    });
  });

  it('distinguishes an omitted failure from an explicitly defined null failure', () => {
    const base = {
      turnId: 'turn-failure',
      manifest: null,
      outcome: 'failed' as const,
      recovery: 'none' as const,
      scope: null,
      revision: 1,
      locale: 'en' as const,
    };

    expect(createReviewView(base).error).toBeNull();
    expect(createReviewView({ ...base, failure: null }).error).toBe('Unknown error');
  });

  it('localizes the review scope from the explicit locale on every call', () => {
    const source = change({ fileId: 'file-l', pathKey: 'src/l.ts' });
    const manifest = reconcile('turn-locale', [source]);
    const inputScope = scope({ scopeNote: 'stale note from another locale' });
    const input = {
      turnId: 'turn-locale',
      manifest,
      outcome: 'completed' as const,
      recovery: 'none' as const,
      scope: inputScope,
      revision: 7,
      sourceChanges: [source],
    };

    const english = createReviewView({ ...input, locale: 'en' });
    const chinese = createReviewView({ ...input, locale: 'zh-CN' });
    const englishAgain = createReviewView({ ...input, locale: 'en' });

    expect(english.scope).toStrictEqual({ ...inputScope, scopeNote: EN_SCOPE_NOTE });
    expect(chinese.scope).toStrictEqual({ ...inputScope, scopeNote: ZH_SCOPE_NOTE });
    expect(englishAgain).toStrictEqual(english);
    expect(english.scope).not.toBe(inputScope);
    expect(english.revision).toBe(7);
    expect(inputScope.scopeNote).toBe('stale note from another locale');
  });

  it('passes revision through unchanged and retains the original runtime fallback', () => {
    const base = {
      turnId: 'turn-revision',
      manifest: null,
      outcome: 'completed' as const,
      recovery: 'none' as const,
      scope: null,
      locale: 'en' as const,
    };

    for (const revision of [1, 42, Number.MAX_SAFE_INTEGER]) {
      expect(createReviewView({ ...base, revision }).revision).toBe(revision);
    }
    expect(createReviewView({ ...base, revision: undefined as unknown as number }).revision).toBe(1);
  });
});

describe('buildRecoveryReview', () => {
  it('builds a pending baseline-only recovery review in the requested locale', () => {
    const candidate: RecoveryReviewCandidate = {
      turnId: 'turn-pending',
      baseline: baseline(
        ['src/a.ts', 'src/b.ts'],
        [
          excluded('.env', 'sensitive'),
          excluded('node_modules', 'dependency', 'directory'),
          excluded('private.pem', 'sensitive'),
        ],
      ),
      reconcile: null,
      captureSource: null,
    };

    const view = buildRecoveryReview(candidate, 'zh-CN', 4);

    expect(view).toStrictEqual({
      turnId: 'turn-pending',
      revision: 4,
      status: 'review',
      outcome: 'interrupted',
      changes: [],
      summary: { added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0 },
      addedLines: 0,
      removedLines: 0,
      lineStatsPartial: false,
      reconciled: false,
      recovery: 'pending',
      busy: false,
      scope: {
        protectedFileCount: 2,
        excludedCount: 3,
        excludedByReason: { sensitive: 2, dependency: 1 },
        maxFileBytes: POLICY.maxFileBytes,
        scopeNote: ZH_SCOPE_NOTE,
      },
      lastResult: null,
      error: null,
    });
  });

  it('builds a generated review from a restart capture and defaults revision to 1', () => {
    const source = change({
      fileId: 'file-r', pathKey: 'src/r.ts', changeType: 'modified', addedLines: 5, removedLines: 2,
    });
    const manifest = reconcile('turn-generated', [source], {
      files: ['src/r.ts'],
      excludedEntries: [excluded('dist', 'artifact', 'directory')],
      outcome: 'cancelled',
      captureSource: 'restart_recovery',
      summary: { added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0 },
    });
    const candidate: RecoveryReviewCandidate = {
      turnId: 'turn-generated',
      baseline: baseline([]),
      reconcile: manifest,
      captureSource: null,
    };

    const view = buildRecoveryReview(candidate, 'en');

    expect(view).toStrictEqual({
      turnId: 'turn-generated',
      revision: 1,
      status: 'review',
      outcome: 'cancelled',
      changes: [{
        fileId: 'file-r', pathKey: 'src/r.ts', changeType: 'modified', status: 'ready', recoverable: true,
        reason: null, addedLines: 5, removedLines: 2, reviewState: 'unreviewed',
      }],
      summary: { added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0 },
      addedLines: 5,
      removedLines: 2,
      lineStatsPartial: false,
      reconciled: true,
      recovery: 'generated',
      busy: false,
      scope: {
        protectedFileCount: 1,
        excludedCount: 1,
        excludedByReason: { artifact: 1 },
        maxFileBytes: POLICY.maxFileBytes,
        scopeNote: EN_SCOPE_NOTE,
      },
      lastResult: null,
      error: null,
    });
  });

  it('prefers an explicit candidate captureSource over the reconcile captureSource', () => {
    const manifest = reconcile(
      'turn-precedence',
      [change({ fileId: 'file-p', pathKey: 'src/p.ts' })],
      { captureSource: 'restart_recovery' },
    );
    const candidate: RecoveryReviewCandidate = {
      turnId: 'turn-precedence',
      baseline: baseline([]),
      reconcile: manifest,
      captureSource: 'turn_end',
    };

    const view = buildRecoveryReview(candidate, 'en');

    expect(view.recovery).toBe('none');
    expect(view.reconciled).toBe(true);
  });

  it('passes explicit recovery revisions through without incrementing or capping', () => {
    const candidate: RecoveryReviewCandidate = {
      turnId: 'turn-revision',
      baseline: baseline([]),
      reconcile: null,
      captureSource: null,
    };

    expect(buildRecoveryReview(candidate, 'en', 7).revision).toBe(7);
    expect(buildRecoveryReview(candidate, 'en', Number.MAX_SAFE_INTEGER).revision).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('review localization helpers', () => {
  it('keeps the identical scope-less view for queue-style scope localization', () => {
    const view = reviewForLocalization(null);

    expect(localizeReviewScope(view, 'zh-CN')).toBe(view);
  });

  it('copies the view and scope for queue-style localization when a scope exists', () => {
    const view = reviewForLocalization(scope({ scopeNote: EN_SCOPE_NOTE }));

    const chinese = localizeReviewScope(view, 'zh-CN');
    expect(chinese).toStrictEqual({
      ...view,
      scope: { ...view.scope!, scopeNote: ZH_SCOPE_NOTE },
    });
    expect(chinese).not.toBe(view);
    expect(chinese.scope).not.toBe(view.scope);
    expect(chinese.scope?.excludedByReason).toBe(view.scope?.excludedByReason);
    expect(view.scope?.scopeNote).toBe(EN_SCOPE_NOTE);

    const sameLocale = localizeReviewScope(view, 'en');
    expect(sameLocale).not.toBe(view);
    expect(sameLocale.scope).not.toBe(view.scope);
    expect(sameLocale.scope?.scopeNote).toBe(EN_SCOPE_NOTE);
  });

  it('always returns a fresh view for locale-switch relocalization, including scope-less views', () => {
    const scopeLess = reviewForLocalization(null);
    const scopeLessCopy = relocalizeReviewView(scopeLess, 'zh-CN');
    expect(scopeLessCopy).not.toBe(scopeLess);
    expect(scopeLessCopy).toStrictEqual(scopeLess);

    const view = reviewForLocalization(scope({ scopeNote: EN_SCOPE_NOTE }));
    const chinese = relocalizeReviewView(view, 'zh-CN');
    expect(chinese).toStrictEqual({
      ...view,
      scope: { ...view.scope!, scopeNote: ZH_SCOPE_NOTE },
    });
    expect(chinese).not.toBe(view);
    expect(chinese.scope).not.toBe(view.scope);
    expect(chinese.revision).toBe(5);

    const englishAgain = relocalizeReviewView(chinese, 'en');
    expect(englishAgain).not.toBe(chinese);
    expect(englishAgain.scope).not.toBe(chinese.scope);
    expect(englishAgain.scope?.scopeNote).toBe(EN_SCOPE_NOTE);
    expect(chinese.scope?.scopeNote).toBe(ZH_SCOPE_NOTE);
  });
});
