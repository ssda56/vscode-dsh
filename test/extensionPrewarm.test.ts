import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  clearLocateDshCache: vi.fn(),
  prewarmLocateDsh: vi.fn(),
  locateDsh: vi.fn(async () => null),
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  workspaceFolders: [] as Array<{ uri: { scheme: string; fsPath: string } }>,
  trusted: true,
  remoteName: undefined as string | undefined,
  onDidChangeConfig: undefined as ((e: { affectsConfiguration: (s: string) => boolean }) => void) | undefined,
}));

vi.mock('../src/extension/runtime/dshLocator.js', () => ({
  clearLocateDshCache: mocks.clearLocateDshCache,
  prewarmLocateDsh: mocks.prewarmLocateDsh,
  locateDsh: mocks.locateDsh,
  LocateError: class LocateError extends Error {
    constructor(readonly reason: 'path' | 'node' | 'patch') { super(reason); }
  },
}));

vi.mock('vscode', () => {
  const disposable = () => ({ dispose: () => {} });
  return {
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    Uri: {
      file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
      joinPath: (base: { fsPath: string }, ...parts: string[]) => ({
        fsPath: [base.fsPath, ...parts].join('/'),
        scheme: 'file',
        toString: () => 'file:///' + [base.fsPath, ...parts].join('/'),
      }),
    },
    ViewColumn: { Beside: 2, One: 1, Two: 2 },
    workspace: {
      get isTrusted() { return mocks.trusted; },
      get workspaceFolders() { return mocks.workspaceFolders; },
      textDocuments: [],
      getConfiguration: () => ({
        get: <T>(_key: string, fallback: T) => fallback,
        inspect: () => undefined,
      }),
      registerTextDocumentContentProvider: () => disposable(),
      onDidChangeWorkspaceFolders: () => disposable(),
      onDidGrantWorkspaceTrust: () => disposable(),
      onDidChangeConfiguration: (cb: (e: { affectsConfiguration: (s: string) => boolean }) => void) => {
        mocks.onDidChangeConfig = cb;
        return disposable();
      },
    },
    env: {
      get remoteName() { return mocks.remoteName; },
      language: 'en-US',
    },
    window: {
      createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
      onDidStartTerminalShellExecution: disposable,
      onDidEndTerminalShellExecution: disposable,
      onDidCloseTerminal: disposable,
      registerWebviewViewProvider: () => disposable(),
      createWebviewPanel: () => { throw new Error('unexpected panel'); },
      visibleTextEditors: [],
      showErrorMessage: () => undefined,
      showInformationMessage: () => Promise.resolve(undefined),
      showWarningMessage: () => Promise.resolve(undefined),
    },
    commands: {
      registerCommand: (id: string, cb: (...args: unknown[]) => unknown) => {
        mocks.commands.set(id, cb);
        return disposable();
      },
      executeCommand: async () => undefined,
    },
  };
});

import { activate, deactivate } from '../src/extension/extension.js';

describe('extension startup prewarm and restart cache invalidation', () => {
  let root: string;
  let workspaceRoot: string;
  let storageRoot: string;

  beforeEach(async () => {
    mocks.clearLocateDshCache.mockClear();
    mocks.prewarmLocateDsh.mockClear();
    mocks.locateDsh.mockClear();
    mocks.commands.clear();
    mocks.onDidChangeConfig = undefined;

    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-prewarm-')));
    workspaceRoot = path.join(root, 'workspace');
    storageRoot = path.join(root, 'storage');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(path.join(storageRoot, 'checkpoints', 'turns'), { recursive: true });
    mocks.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspaceRoot } }];
    mocks.trusted = true;
    mocks.remoteName = undefined;
  });

  afterEach(async () => {
    await deactivate();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => {});
  });

  it('prewarms once on activate and clears cache strictly before a single prewarm on restartRuntime', async () => {
    const context = {
      subscriptions: [],
      extensionUri: { fsPath: root, scheme: 'file', toString: () => 'file:///' + root },
      storageUri: { fsPath: storageRoot, scheme: 'file', toString: () => 'file:///' + storageRoot },
      extensionMode: 1,
    };

    activate(context as never);
    expect(mocks.prewarmLocateDsh).toHaveBeenCalledTimes(1);
    expect(mocks.clearLocateDshCache).toHaveBeenCalledTimes(0);

    mocks.prewarmLocateDsh.mockClear();
    mocks.clearLocateDshCache.mockClear();

    const restart = mocks.commands.get('vscode-dsh.restartRuntime');
    expect(restart).toBeTypeOf('function');
    await restart!();

    expect(mocks.clearLocateDshCache).toHaveBeenCalledTimes(1);
    expect(mocks.prewarmLocateDsh).toHaveBeenCalledTimes(1);
    expect(mocks.clearLocateDshCache.mock.invocationCallOrder[0]!)
      .toBeLessThan(mocks.prewarmLocateDsh.mock.invocationCallOrder[0]!);
  });
});
