import { describe, expect, it } from 'vitest';
import { isWebviewMessage } from '../src/shared/messages.js';
import type {
  SessionHistoryState,
  SessionListState,
  SessionState,
  WebviewToExtMessage,
} from '../src/shared/messages.js';

const MAX_OPERATION_ID = 64;
const MAX_SESSION_ID = 128;
const MAX_CURSOR = 512;

/**
 * Keys a product intent must never acquire from a Webview. The allowlist decides;
 * each candidate is rejected for any intent that does not explicitly allow it.
 */
const EXTRA_KEYS: ReadonlyArray<readonly [string, unknown]> = [
  ['path', 'src/forged.ts'],
  ['cwd', 'D:/forged'],
  ['title', 'forged title'],
  ['updatedAt', '2026-01-01T00:00:00.000Z'],
  ['coverage', 'local'],
  ['canSwitch', true],
  ['canClearHistory', true],
  ['sessionId', 'forged-session'],
  ['cursor', 'forged-cursor'],
  ['checkpoint', { turnId: 'forged' }],
  ['turnId', 'forged-turn'],
  ['fileId', 'forged-file'],
  ['revision', 1],
  ['force', true],
  ['confirm', true],
  ['accepted', true],
  ['pathKey', 'forged.ts'],
  ['content', 'forged content'],
  ['prompt', 'forged prompt'],
  ['history', { coverage: 'local' }],
  ['state', {}],
  ['extra', 'x'],
  ['extra', undefined],
];

function expectExtraKeysRejected(base: Record<string, unknown>, allowed: readonly string[]): void {
  for (const [key, value] of EXTRA_KEYS) {
    if (allowed.indexOf(key) !== -1) continue;
    expect(isWebviewMessage({ ...base, [key]: value }), `extra key ${key} must be rejected`).toBe(false);
  }
}

function expectWrongOperationId(
  type: 'session/list' | 'session/switch' | 'history/clear' | 'checkpoint/clearAccepted',
  extra: Record<string, unknown> = {},
): void {
  const wrong: unknown[] = [
    undefined, null, 0, 1, true, false, {}, [], ['op'], { toString: () => 'op' },
    '', 'o'.repeat(MAX_OPERATION_ID + 1),
  ];
  for (const operationId of wrong) {
    expect(isWebviewMessage({ type, operationId, ...extra }), `operationId=${String(operationId)}`).toBe(false);
  }
  expect(isWebviewMessage({ type, ...extra }), 'missing operationId').toBe(false);
}

describe('P4 strict Webview intents', () => {
  it('session/list accepts minimal and full forms; cursor and operationId are bounded', () => {
    const minimal: WebviewToExtMessage = { type: 'session/list', operationId: 'op-list-1' };
    const full: WebviewToExtMessage = {
      type: 'session/list', operationId: 'op-list-2', cursor: 'opaque.cursor/ABC-_123',
    };
    const boundary: WebviewToExtMessage = {
      type: 'session/list', operationId: 'o'.repeat(MAX_OPERATION_ID), cursor: 'c'.repeat(MAX_CURSOR),
    };
    // The cursor is opaque and only length-bounded: an empty string is still a string cursor.
    const emptyCursor: WebviewToExtMessage = { type: 'session/list', operationId: 'op-list-3', cursor: '' };
    for (const msg of [minimal, full, boundary, emptyCursor]) expect(isWebviewMessage(msg)).toBe(true);

    expectExtraKeysRejected({ type: 'session/list', operationId: 'op-list-1' }, ['type', 'operationId', 'cursor']);
    expectExtraKeysRejected(
      { type: 'session/list', operationId: 'op-list-2', cursor: 'next' },
      ['type', 'operationId', 'cursor'],
    );
    expectWrongOperationId('session/list');

    const base = { type: 'session/list', operationId: 'op-list-1' };
    for (const cursor of [
      undefined, null, 0, 1, true, false, {}, [], ['cursor'], 'c'.repeat(MAX_CURSOR + 1),
    ]) {
      expect(isWebviewMessage({ ...base, cursor }), `cursor=${String(cursor)}`).toBe(false);
    }
    expect(isWebviewMessage({ type: 'session/list' })).toBe(false);
    expect(isWebviewMessage({ type: 'session/list', operationId: '' })).toBe(false);
    expect(isWebviewMessage({
      type: 'session/list', operationId: 'o'.repeat(MAX_OPERATION_ID + 1), cursor: 'next',
    })).toBe(false);
  });

  it('session/switch accepts only the three-key shape and treats sessionId as opaque', () => {
    const valid: WebviewToExtMessage = {
      type: 'session/switch', operationId: 'op-switch-1', sessionId: 'sess-1',
    };
    const boundary: WebviewToExtMessage = {
      type: 'session/switch',
      operationId: 'o'.repeat(MAX_OPERATION_ID),
      sessionId: 's'.repeat(MAX_SESSION_ID),
    };
    const opaque: WebviewToExtMessage = {
      type: 'session/switch', operationId: 'op-switch-2', sessionId: 'opaque/session:id with spaces',
    };
    for (const msg of [valid, boundary, opaque]) expect(isWebviewMessage(msg)).toBe(true);

    expectExtraKeysRejected(
      { type: 'session/switch', operationId: 'op-switch-1', sessionId: 'sess-1' },
      ['type', 'operationId', 'sessionId'],
    );
    expectWrongOperationId('session/switch', { sessionId: 'sess-1' });

    const base = { type: 'session/switch', operationId: 'op-switch-1' };
    for (const sessionId of [
      undefined, null, 0, 1, true, false, {}, [], ['sess'], '', 's'.repeat(MAX_SESSION_ID + 1),
    ]) {
      expect(isWebviewMessage({ ...base, sessionId }), `sessionId=${String(sessionId)}`).toBe(false);
    }
    expect(isWebviewMessage({ type: 'session/switch', operationId: 'op-switch-1' })).toBe(false);
    expect(isWebviewMessage({ type: 'session/switch', sessionId: 'sess-1' })).toBe(false);
  });

  it('history/clear accepts only {type, operationId} with a bounded non-empty operationId', () => {
    const minimal: WebviewToExtMessage = { type: 'history/clear', operationId: 'op-clear-1' };
    const full: WebviewToExtMessage = {
      type: 'history/clear', operationId: 'o'.repeat(MAX_OPERATION_ID),
    };
    for (const msg of [minimal, full]) expect(isWebviewMessage(msg)).toBe(true);

    expectExtraKeysRejected({ type: 'history/clear', operationId: 'op-clear-1' }, ['type', 'operationId']);
    expectWrongOperationId('history/clear');
    expect(isWebviewMessage({ type: 'history/clear' })).toBe(false);
    expect(isWebviewMessage({ type: 'history/clear', operationId: '' })).toBe(false);
    expect(isWebviewMessage({ type: 'history/clear', operationId: 'o'.repeat(MAX_OPERATION_ID + 1) })).toBe(false);
  });

  it('checkpoint/clearAccepted accepts only {type, operationId} and never force or a revision', () => {
    const minimal: WebviewToExtMessage = { type: 'checkpoint/clearAccepted', operationId: 'op-accepted-1' };
    const full: WebviewToExtMessage = {
      type: 'checkpoint/clearAccepted', operationId: 'o'.repeat(MAX_OPERATION_ID),
    };
    for (const msg of [minimal, full]) expect(isWebviewMessage(msg)).toBe(true);

    expectExtraKeysRejected(
      { type: 'checkpoint/clearAccepted', operationId: 'op-accepted-1' },
      ['type', 'operationId'],
    );
    expectWrongOperationId('checkpoint/clearAccepted');
    expect(isWebviewMessage({ type: 'checkpoint/clearAccepted' })).toBe(false);
    expect(isWebviewMessage({ type: 'checkpoint/clearAccepted', operationId: '' })).toBe(false);
    expect(isWebviewMessage({
      type: 'checkpoint/clearAccepted', operationId: 'o'.repeat(MAX_OPERATION_ID + 1),
    })).toBe(false);
  });

  it('rejects unknown, obsolete and lookalike intent types', () => {
    const types = [
      '', 'unknown', 'session/load', 'session/delete', 'session/close', 'session/history',
      'session/listAll', 'session/Switch', 'history/clearAll', 'history/delete', 'history/clearAccepted',
      'checkpoint/clearAccepted/force', 'checkpoint/deleteAccepted', 'checkpoint/clear-all', 'session/list ',
    ];
    for (const type of types) {
      expect(isWebviewMessage({ type, operationId: 'op-1', sessionId: 'sess-1', cursor: 'next' })).toBe(false);
    }
    expect(isWebviewMessage({ type: 'history/clear', operationId: 'op-1' })).toBe(true);
    expect(isWebviewMessage({ type: 'checkpoint/clearAccepted', operationId: 'op-1' })).toBe(true);
  });

  it('continues to reject non-object payloads', () => {
    for (const value of [null, undefined, 'session/list', 42, true, [], () => undefined]) {
      expect(isWebviewMessage(value)).toBe(false);
    }
  });
});

describe('pre-P4 Webview intents remain valid', () => {
  it('accepts every existing intent shape and keeps its strictness', () => {
    const valid: WebviewToExtMessage[] = [
      { type: 'webview/ready' },
      { type: 'view/openInEditorTab' },
      { type: 'env/openOutput' },
      { type: 'env/settings' },
      { type: 'env/installDsh', envRevision: 0 },
      { type: 'env/recheck', envRevision: 7 },
      { type: 'draft/update', draftEpoch: 0, clientId: 'c-1', sequence: 1, text: 'hello', editId: 'e-1' },
      { type: 'draft/removeChip', draftEpoch: 2, id: 'chip-1' },
      { type: 'session/create', operationId: 'op-1' },
      { type: 'session/new', operationId: 'op-2' },
      { type: 'session/resume', operationId: 'op-3' },
      { type: 'session/resume', operationId: 'op-4', sessionId: 'sess-1' },
      { type: 'session/setConfig', sessionId: 's', configRevision: 1, operationId: 'op-5', configId: 'model', value: 'fast' },
      { type: 'session/setConfig', sessionId: 's', configRevision: 1, operationId: 'op-6', configId: 'flag', value: true },
      { type: 'session/prompt', operationId: 'op-7', draftEpoch: 3 },
      { type: 'session/cancel', turnId: 'turn-1' },
      { type: 'session/cancel', turnId: 'turn-1', operationId: 'op-8' },
      { type: 'context/addTerminalFailure', draftEpoch: 4 },
      { type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'allow_once' },
      { type: 'approval/decide', requestId: 'req-2', turnId: 'turn-1', decision: 'reject_once' },
      { type: 'diff/open', turnId: 'turn-1', fileId: 'file-1', revision: 1 },
      { type: 'checkpoint/revertFile', turnId: 'turn-1', fileId: 'file-1', operationId: 'op-9', revision: 1 },
      { type: 'checkpoint/revertTurn', turnId: 'turn-1', operationId: 'op-10', revision: 1 },
      { type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'op-11', revision: 1 },
      { type: 'checkpoint/reviewFile', turnId: 'turn-1', fileId: 'file-1', operationId: 'op-12', revision: 1 },
      { type: 'checkpoint/keepFile', turnId: 'turn-1', fileId: 'file-1', operationId: 'op-13', revision: 1 },
      { type: 'checkpoint/recoverTurn', turnId: 'turn-1', operationId: 'op-14', revision: 1 },
      { type: 'checkpoint/clear', turnId: 'turn-1', operationId: 'op-15', revision: 1 },
      { type: 'checkpoint/clear', operationId: 'op-16', revision: 1 },
    ];
    for (const msg of valid) expect(isWebviewMessage(msg)).toBe(true);

    const invalid: unknown[] = [
      { type: 'world/ready' },
      { type: 'session/create' },
      { type: 'session/resume', operationId: 'op-1', sessionId: '' },
      { type: 'session/resume', operationId: 'op-1', sessionId: 42 },
      { type: 'session/prompt', operationId: 'op-1', draftEpoch: 0, text: 'forged' },
      { type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'allow_once', draftEpoch: 0 },
      { type: 'context/addTerminalFailure', draftEpoch: 0, command: 'rm -rf' },
      { type: 'context/addTerminalFailure', draftEpoch: 0, extra: undefined },
      { type: 'checkpoint/clear', operationId: 'op-1', revision: 1, force: true },
      { type: 'checkpoint/acceptTurn', turnId: 'turn-1', operationId: 'op-1' },
      { type: 'checkpoint/recoverTurn', turnId: 'turn-1', operationId: 'op-1', revision: 1, force: true },
      { type: 'checkpoint/revertTurn', turnId: 'turn-1', operationId: '', revision: 1 },
      { type: 'diff/open', turnId: '../escape', fileId: 'file-1', revision: 1 },
    ];
    for (const msg of invalid) expect(isWebviewMessage(msg)).toBe(false);
  });
});

describe('P4 SessionState fields', () => {
  it('adds host-confirmed list/history fields and keeps historyUnavailable compatible', () => {
    const sessionList: SessionListState = {
      status: 'ready',
      items: [
        { sessionId: 'sess-1', cwd: 'D:/workspace' },
        {
          sessionId: 'sess-2',
          cwd: 'D:/workspace',
          title: 'Local title',
          updatedAt: '2026-01-01T00:00:00.000Z',
          coverage: 'prefix-unavailable',
        },
      ],
      nextCursor: 'opaque-next',
    };
    const history: SessionHistoryState = { coverage: 'unreadable' };
    const state: Pick<
      SessionState,
      'sessionList' | 'history' | 'canSwitch' | 'canClearHistory' | 'canClearAcceptedSnapshots' | 'historyUnavailable'
    > = {
      sessionList, history, canSwitch: true, canClearHistory: false,
      canClearAcceptedSnapshots: true, historyUnavailable: true,
    };
    expect(state.sessionList.status).toBe('ready');
    expect(state.sessionList.items).toHaveLength(2);
    expect(state.sessionList.items[1]?.coverage).toBe('prefix-unavailable');
    expect(state.sessionList.nextCursor).toBe('opaque-next');
    expect(state.history.coverage).toBe('unreadable');
    expect(state.canSwitch).toBe(true);
    expect(state.canClearHistory).toBe(false);
    expect(state.canClearAcceptedSnapshots).toBe(true);
    expect(state.historyUnavailable).toBe(true);

    const statuses: SessionListState['status'][] = ['idle', 'loading', 'ready', 'error'];
    const coverages: SessionHistoryState['coverage'][] = [
      'none', 'local', 'prefix-unavailable', 'unreadable',
    ];
    expect(statuses).toHaveLength(4);
    expect(coverages).toHaveLength(4);
  });
});
