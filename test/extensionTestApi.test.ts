import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { shouldExposeDshTestApi } from '../src/extension/testApi.js';
import { activate, deactivate } from '../src/extension/extension.js';
import { DshViewHost } from '../src/extension/views/webviewHost.js';

vi.mock('vscode', () => {
  const disposable = () => ({ dispose: () => {} });
  return {
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    Uri: {
      joinPath: (base: { fsPath?: string }, ...parts: string[]) => {
        const value = [(base?.fsPath ?? ''), ...parts].join('/');
        return { fsPath: value, toString: () => 'file:///' + value };
      },
    },
    ViewColumn: { Beside: 2 },
    workspace: {
      isTrusted: true,
      workspaceFolders: undefined,
      getConfiguration: () => ({
        get: (_key: string, fallback: unknown) => fallback,
        inspect: () => undefined,
      }),
      onDidChangeWorkspaceFolders: disposable,
      onDidGrantWorkspaceTrust: disposable,
      onDidChangeConfiguration: disposable,
    },
    env: { remoteName: undefined, language: 'en-US' },
    window: {
      createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
      registerWebviewViewProvider: disposable,
      showErrorMessage: () => undefined,
      showInformationMessage: () => Promise.resolve(undefined),
      onDidStartTerminalShellExecution: disposable,
      onDidEndTerminalShellExecution: disposable,
      onDidCloseTerminal: disposable,
      createWebviewPanel: (_type: string, _title: string, column: number) => {
        type Listener = { active: boolean; callback: (event: { webviewPanel: { visible: boolean } }) => void };
        let visible = true;
        const listeners = new Set<Listener>();
        const disposeListeners: Array<() => void> = [];
        const panel = {
          column,
          viewColumn: 3,
          get visible() { return visible; },
          webview: {
            options: {},
            html: '',
            cspSource: 'mock-csp',
            onDidReceiveMessage: () => disposable(),
            postMessage: async () => true,
            asWebviewUri: (uri: unknown) => uri,
          },
          reveal: vi.fn(),
          onDidChangeViewState: (callback: Listener['callback']) => {
            const entry: Listener = { active: true, callback };
            listeners.add(entry);
            return { dispose: () => { entry.active = false; } };
          },
          onDidDispose: (callback: () => void) => { disposeListeners.push(callback); return disposable(); },
          dispose: () => { for (const callback of [...disposeListeners]) callback(); },
          fireViewState(nextVisible: boolean) {
            visible = nextVisible;
            // Fire retained callbacks even after disposal to model a stale queued event.
            for (const entry of [...listeners]) entry.callback({ webviewPanel: { visible: nextVisible } });
          },
          liveViewStateListeners: () => [...listeners].filter(entry => entry.active).length,
        };
        const g = globalThis as unknown as { __dshHostTestPanels?: typeof panel[] };
        g.__dshHostTestPanels = g.__dshHostTestPanels ?? [];
        g.__dshHostTestPanels.push(panel);
        return panel;
      },
    },
    commands: {
      registerCommand: disposable,
      executeCommand: async () => undefined,
    },
  };
});

const RUNNER_MODULE = 'D:/repo/out/integration/extensionHost.suite.js';
// VS Code's stable ExtensionMode values; only Production must suppress the test handle.
const MODE_PRODUCTION = 1;
const MODE_DEVELOPMENT = 2;
const MODE_TEST = 3;

function fakeContext(extensionMode: number): vscode.ExtensionContext {
  return {
    subscriptions: [],
    extensionUri: { fsPath: 'D:/extension' },
    extensionMode,
  } as unknown as vscode.ExtensionContext;
}

describe('shouldExposeDshTestApi', () => {
  it('exposes only for a non-production host launched by the integration runner', () => {
    expect(shouldExposeDshTestApi({
      productionMode: false, nodeEnv: undefined, integrationTestModule: RUNNER_MODULE,
    })).toBe(true);
    expect(shouldExposeDshTestApi({
      productionMode: false, nodeEnv: 'development', integrationTestModule: RUNNER_MODULE,
    })).toBe(true);
    expect(shouldExposeDshTestApi({
      productionMode: false, nodeEnv: 'test', integrationTestModule: RUNNER_MODULE,
    })).toBe(true);
  });

  it('refuses ExtensionMode.Production even with a runner module', () => {
    expect(shouldExposeDshTestApi({
      productionMode: true, nodeEnv: 'development', integrationTestModule: RUNNER_MODULE,
    })).toBe(false);
  });

  it('refuses NODE_ENV=production even in a development Extension Host with a runner', () => {
    expect(shouldExposeDshTestApi({
      productionMode: false, nodeEnv: 'production', integrationTestModule: RUNNER_MODULE,
    })).toBe(false);
  });

  it.each([undefined, '', '   ', '\t\n'])('refuses a missing or blank runner module (%j)', integrationTestModule => {
    expect(shouldExposeDshTestApi({
      productionMode: false, nodeEnv: 'development', integrationTestModule,
    })).toBe(false);
  });
});

interface HostTestPanel {
  column: number;
  viewColumn: number;
  webview: { html: string };
  reveal: ReturnType<typeof vi.fn>;
  visible: boolean;
  fireViewState(visible: boolean): void;
  dispose(): void;
  liveViewStateListeners(): number;
}

function fakeSidebarView(visible: boolean) {
  const visibilityListeners = new Set<{ active: boolean; callback: () => void }>();
  const disposeListeners: Array<() => void> = [];
  let currentVisible = visible;
  const view = {
    get visible() { return currentVisible; },
    webview: {
      options: {},
      html: '',
      cspSource: 'mock-csp',
      onDidReceiveMessage: () => ({ dispose: () => {} }),
      postMessage: async () => true,
      asWebviewUri: (uri: unknown) => uri,
    },
    onDidChangeVisibility: (callback: () => void) => {
      const entry = { active: true, callback };
      visibilityListeners.add(entry);
      return { dispose: () => { entry.active = false; } };
    },
    onDidDispose: (callback: () => void) => { disposeListeners.push(callback); return { dispose: () => {} }; },
    fireVisibility(nextVisible: boolean) {
      currentVisible = nextVisible;
      for (const entry of [...visibilityListeners]) if (entry.active) entry.callback();
    },
    fireDispose: () => { for (const callback of [...disposeListeners]) callback(); },
    liveVisibilityListeners: () => [...visibilityListeners].filter(entry => entry.active).length,
  };
  return view;
}

describe('DshViewHost editor visibility lifecycle', () => {
  it('opens beside code once and targets the existing editor group again, including for attachments', () => {
    const host = new DshViewHost({ fsPath: 'D:/extension' } as unknown as vscode.Uri, () => {});
    const sidebar = fakeSidebarView(true);
    host.resolveWebviewView(sidebar as unknown as vscode.WebviewView);
    host.openEditorTab();
    const panels = (globalThis as unknown as { __dshHostTestPanels: HostTestPanel[] }).__dshHostTestPanels;
    const panel = panels.at(-1)!;
    expect(sidebar.webview.html).toContain('data-surface="sidebar"');
    expect(panel.webview.html).toContain('data-surface="editor"');
    expect(panel.column).toBe(2); // ViewColumn.Beside in this fixture
    host.openEditorTab();
    host.focusChat();
    expect(panels.at(-1)).toBe(panel);
    expect(panel.reveal.mock.calls).toEqual([[panel.viewColumn], [panel.viewColumn]]);
    host.dispose();
  });

  it('counts only visible sidebar/editor views and ignores stale editor view-state events', () => {
    const counts: number[] = [];
    const host = new DshViewHost({ fsPath: 'D:/extension' } as unknown as vscode.Uri, () => {}, {
      onViewCountChange: count => counts.push(count),
    });
    const sidebar = fakeSidebarView(true);
    host.resolveWebviewView(sidebar as unknown as vscode.WebviewView);
    expect(host.viewCount).toBe(1);

    host.openEditorTab();
    const panels = (globalThis as unknown as { __dshHostTestPanels: HostTestPanel[] }).__dshHostTestPanels;
    const first = panels.at(-1)!;
    expect(host.viewCount).toBe(2);

    first.fireViewState(false);
    expect(host.viewCount).toBe(1);
    sidebar.fireVisibility(false);
    expect(host.viewCount).toBe(0);
    first.fireViewState(true);
    expect(host.viewCount).toBe(1);
    sidebar.fireVisibility(true);
    expect(host.viewCount).toBe(2);

    first.dispose();
    expect(host.viewCount).toBe(1);
    expect(first.liveViewStateListeners()).toBe(0);
    host.openEditorTab();
    const second = panels.at(-1)!;
    expect(second).not.toBe(first);
    expect(host.viewCount).toBe(2);

    // A late event from the disposed panel must not override the new panel's visibility.
    first.fireViewState(false);
    expect(host.viewCount).toBe(2);
    second.fireViewState(false);
    expect(host.viewCount).toBe(1);
    second.fireViewState(true);
    expect(host.viewCount).toBe(2);

    host.dispose();
    expect(host.viewCount).toBe(0);
    expect(second.liveViewStateListeners()).toBe(0);
    expect(sidebar.liveVisibilityListeners()).toBe(0);
    expect(counts).toEqual([1, 2, 1, 0, 1, 2, 1, 2, 1, 2, 0]);
  });
});

describe('activate test API exposure', () => {
  let savedNodeEnv: string | undefined;
  let savedRunnerModule: string | undefined;

  beforeEach(() => {
    savedNodeEnv = process.env.NODE_ENV;
    savedRunnerModule = process.env.DSH_INTEGRATION_TEST_MODULE;
  });

  afterEach(async () => {
    await deactivate();
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedRunnerModule === undefined) delete process.env.DSH_INTEGRATION_TEST_MODULE;
    else process.env.DSH_INTEGRATION_TEST_MODULE = savedRunnerModule;
    vi.restoreAllMocks();
  });

  it('returns no handle from ExtensionMode.Production', () => {
    process.env.NODE_ENV = 'development';
    process.env.DSH_INTEGRATION_TEST_MODULE = RUNNER_MODULE;
    expect(activate(fakeContext(MODE_PRODUCTION))).toBeUndefined();
  });

  it('returns no handle when NODE_ENV=production', () => {
    process.env.NODE_ENV = 'production';
    process.env.DSH_INTEGRATION_TEST_MODULE = RUNNER_MODULE;
    expect(activate(fakeContext(MODE_DEVELOPMENT))).toBeUndefined();
  });

  it('returns no handle outside the integration runner', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.DSH_INTEGRATION_TEST_MODULE;
    expect(activate(fakeContext(MODE_DEVELOPMENT))).toBeUndefined();
    process.env.DSH_INTEGRATION_TEST_MODULE = '   ';
    expect(activate(fakeContext(MODE_DEVELOPMENT))).toBeUndefined();
  });

  it.each([MODE_DEVELOPMENT, MODE_TEST])('returns only the read-only handle when non-production + runner (mode %i)', mode => {
    process.env.NODE_ENV = 'test';
    process.env.DSH_INTEGRATION_TEST_MODULE = RUNNER_MODULE;
    const api = activate(fakeContext(mode));
    expect(api).toBeDefined();
    expect(Object.keys(api!).sort()).toEqual([
      'hasTerminalFailure', 'sessionViewCount', 'snapshot', 'terminalCaptureEnabled', 'viewCount',
    ]);
    for (const forbidden of ['session', 'permissionDecider', 'decideApproval', 'addChip', 'setViewCount']) {
      expect(api).not.toHaveProperty(forbidden);
    }
  });
});
