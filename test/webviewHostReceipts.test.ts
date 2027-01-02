import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtToWebviewMessage, SessionState } from '../src/shared/messages.js';

const mockState = vi.hoisted(() => ({
  panels: [] as Array<{
    visible: boolean;
    postMessage: ReturnType<typeof vi.fn>;
    setVisible: (visible: boolean) => void;
    dispose: () => void;
  }>,
}));

vi.mock('vscode', () => {
  const disposable = () => ({ dispose: () => {} });
  return {
    ViewColumn: { Two: 2, Beside: 2 },
    Uri: {
      joinPath: (base: { fsPath: string }, ...parts: string[]) => {
        const fsPath = [base.fsPath, ...parts].join('/');
        return { fsPath, scheme: 'file', path: fsPath, toString: () => 'file:///' + fsPath };
      },
    },
    workspace: {
      getConfiguration: () => ({ get: <T>(_key: string, fallback: T) => fallback }),
    },
    env: { language: 'en-US' },
    window: {
      tabGroups: { all: [] },
      createWebviewPanel: () => {
        let visible = true;
        let onViewState: ((event: { webviewPanel: { visible: boolean } }) => void) | undefined;
        let onDispose: (() => void) | undefined;
        const postMessage = vi.fn(async (_msg: ExtToWebviewMessage) => true);
        const panel = {
          get visible() { return visible; },
          reveal: () => {},
          webview: {
            cspSource: 'mock-csp',
            html: '',
            options: {},
            asWebviewUri: (uri: unknown) => uri,
            onDidReceiveMessage: () => disposable(),
            postMessage,
          },
          onDidChangeViewState: (cb: (event: { webviewPanel: { visible: boolean } }) => void) => {
            onViewState = cb;
            return disposable();
          },
          onDidDispose: (cb: () => void) => {
            onDispose = cb;
            return disposable();
          },
          dispose: () => { onDispose?.(); },
        };
        mockState.panels.push({
          get visible() { return visible; },
          postMessage,
          setVisible: (next: boolean) => {
            visible = next;
            onViewState?.({ webviewPanel: { visible: next } });
          },
          dispose: () => panel.dispose(),
        });
        return panel;
      },
    },
    commands: {
      executeCommand: async () => undefined,
    },
  };
});

import { DshViewHost } from '../src/extension/views/webviewHost.js';

function makeSnapshot(version: number, extra: { editId?: string; operationId?: string; text?: string } = {}): ExtToWebviewMessage {
  const state: SessionState = {
    version,
    envRevision: 0,
    draftEpoch: 0,
    locale: 'en',
    env: { state: 'checking' },
    auth: 'unknown',
    draft: { text: extra.text ?? '', chips: [], draftRevision: version },
    connectionId: null,
    sessionState: 'none',
    canResume: false,
    historyUnavailable: false,
    sessionList: { status: 'idle', items: [] },
    history: { coverage: 'none' },
    canSwitch: false,
    canClearHistory: false,
    canClearAcceptedSnapshots: false,
    turnState: 'idle',
    config: [],
    configPending: false,
    items: [],
    approvals: [],
    error: null,
  };
  return {
    type: 'state/snapshot',
    state,
    ...(extra.editId !== undefined ? { editId: extra.editId } : {}),
    ...(extra.operationId !== undefined ? { operationId: extra.operationId } : {}),
  };
}

function makeSidebar() {
  let visible = true;
  let onVis: (() => void) | undefined;
  let onDispose: (() => void) | undefined;
  const postMessage = vi.fn(async (_msg: ExtToWebviewMessage) => true);
  const view = {
    get visible() { return visible; },
    webview: {
      cspSource: 'mock-csp',
      html: '',
      options: {},
      asWebviewUri: (uri: unknown) => uri,
      onDidReceiveMessage: () => ({ dispose: () => {} }),
      postMessage,
    },
    onDidChangeVisibility: (cb: () => void) => {
      onVis = cb;
      return { dispose: () => {} };
    },
    onDidDispose: (cb: () => void) => {
      onDispose = cb;
      return { dispose: () => {} };
    },
    show: () => {},
  };
  return {
    view,
    postMessage,
    setVisible(next: boolean) {
      visible = next;
      onVis?.();
    },
    dispose() { onDispose?.(); },
  };
}

describe('DshViewHost hidden view receipt buffering', () => {
  beforeEach(() => {
    mockState.panels = [];
  });

  it('preserves editId and operationId receipts while hidden and coalesces streaming snapshots', () => {
    const host = new DshViewHost({ fsPath: 'D:/ext' } as never, () => {});
    const sidebar = makeSidebar();
    host.resolveWebviewView(sidebar.view as never);

    sidebar.setVisible(false);
    const editMsg = makeSnapshot(10, { editId: 'edit-1', text: 'hello' });
    const opMsg = makeSnapshot(11, { operationId: 'op-1', text: 'hello' });
    const stream1 = makeSnapshot(12, { text: 'hello' });
    const stream2 = makeSnapshot(13, { text: 'hello' });

    host.broadcast(editMsg);
    host.broadcast(opMsg);
    host.broadcast(stream1);
    host.broadcast(stream2);

    expect(sidebar.postMessage).not.toHaveBeenCalled();

    sidebar.setVisible(true);
    const posted = sidebar.postMessage.mock.calls.map(call => call[0] as ExtToWebviewMessage);
    expect(posted.map(m => [m.state.version, m.editId, m.operationId])).toEqual([
      [10, 'edit-1', undefined],
      [11, undefined, 'op-1'],
      [13, undefined, undefined],
    ]);
    host.dispose();
  });

  it('does not duplicate the latest message when it is already a receipt snapshot', () => {
    const host = new DshViewHost({ fsPath: 'D:/ext' } as never, () => {});
    const sidebar = makeSidebar();
    host.resolveWebviewView(sidebar.view as never);

    sidebar.setVisible(false);
    host.broadcast(makeSnapshot(10));
    host.broadcast(makeSnapshot(11, { editId: 'edit-final', text: 'draft' }));
    expect(sidebar.postMessage).not.toHaveBeenCalled();

    sidebar.setVisible(true);
    expect(sidebar.postMessage).toHaveBeenCalledTimes(1);
    expect(sidebar.postMessage.mock.calls[0]![0]).toMatchObject({
      editId: 'edit-final',
      state: { version: 11 },
    });
    host.dispose();
  });

  it('buffers independently for a hidden editor panel while a visible sidebar receives broadcasts immediately', async () => {
    const host = new DshViewHost({ fsPath: 'D:/ext' } as never, () => {});
    const sidebar = makeSidebar();
    host.resolveWebviewView(sidebar.view as never);
    await host.openEditorTab();
    const panel = mockState.panels[0]!;

    panel.setVisible(false);
    host.broadcast(makeSnapshot(2, { editId: 'e-2', text: 'hi' }));
    host.broadcast(makeSnapshot(3, { text: 'hi' }));
    host.broadcast(makeSnapshot(4, { operationId: 'op-4', text: 'hi' }));

    expect(sidebar.postMessage).toHaveBeenCalledTimes(3);
    expect(panel.postMessage).not.toHaveBeenCalled();

    panel.setVisible(true);
    const posted = panel.postMessage.mock.calls.map(call => call[0] as ExtToWebviewMessage);
    expect(posted.map(m => [m.state.version, m.editId, m.operationId])).toEqual([
      [2, 'e-2', undefined],
      [4, undefined, 'op-4'],
    ]);
    host.dispose();
  });

  it('coalesces repeated identical receipt keys and flushes oldest receipt on overflow instead of dropping it', () => {
    const host = new DshViewHost({ fsPath: 'D:/ext' } as never, () => {});
    const sidebar = makeSidebar();
    host.resolveWebviewView(sidebar.view as never);

    sidebar.setVisible(false);
    // Repeated same editId updates in place.
    host.broadcast(makeSnapshot(1, { editId: 'dup' }));
    host.broadcast(makeSnapshot(2, { editId: 'dup' }));
    sidebar.setVisible(true);
    expect(sidebar.postMessage.mock.calls.map(c => (c[0] as ExtToWebviewMessage).state.version)).toEqual([2]);

    sidebar.postMessage.mockClear();
    sidebar.setVisible(false);
    for (let i = 1; i <= 70; i++) {
      host.broadcast(makeSnapshot(100 + i, { editId: `e-${i}` }));
    }
    // Overflow must have flushed the oldest 6 receipts immediately so zero receipts are dropped.
    expect(sidebar.postMessage).toHaveBeenCalledTimes(6);
    sidebar.setVisible(true);
    const allEditIds = sidebar.postMessage.mock.calls.map(c => (c[0] as ExtToWebviewMessage).editId);
    expect(allEditIds).toHaveLength(70);
    expect(allEditIds[0]).toBe('e-1');
    expect(allEditIds[69]).toBe('e-70');
    host.dispose();
  });

  it('clears buffered receipts when a view is replaced or disposed', () => {
    const host = new DshViewHost({ fsPath: 'D:/ext' } as never, () => {});
    const first = makeSidebar();
    host.resolveWebviewView(first.view as never);
    first.setVisible(false);
    host.broadcast(makeSnapshot(5, { editId: 'stale-edit' }));
    first.dispose();

    const second = makeSidebar();
    host.resolveWebviewView(second.view as never);
    second.setVisible(false);
    second.setVisible(true);
    expect(second.postMessage).not.toHaveBeenCalled();
    host.dispose();
  });
});
