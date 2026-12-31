/**
 * P3.5.0 production-assembly regression for vscode-dsh.
 *
 * This suite deliberately is NOT a full real-CLI + real product-Webview-click E2E.
 * It calls the production activate(context) and lets that one composition root build the real
 * CheckpointService, CheckpointDiffProvider, SessionController, DshRuntime and DshViewHost.
 * No controller, service, runtime or view host is constructed in an assertion.
 *
 * Remaining uncovered boundaries:
 * - a real dsh CLI process (the fake child only speaks real ACP JSON-RPC frames);
 * - a real VS Code Extension Host and its activation/teardown lifecycle;
 * - the built product Webview and its actual ChangeBar / chat click interactions;
 * - real modal dialogs (VS Code message boxes are captured, never clicked);
 * - real terminal shell integration, native diff editors and OS taskkill behavior.
 *
 * Doubles exist only at three boundaries:
 * - the VS Code module (window/workspace/commands/events only);
 * - node:child_process (spawn/execFile), with a fake child speaking ACP JSON-RPC;
 * - node:fs/promises, where only the discovery read of one checkpoint turns directory is gated.
 * Everything else uses real temp folders, real checkpoint storage and the real persistence format.
 */
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { PROMPT_STATE_FILE } from '../src/extension/checkpoint/store.js';
import { activate, deactivate } from '../src/extension/extension.js';
import type { ExtToWebviewMessage, SessionState, WebviewToExtMessage } from '../src/shared/messages.js';

type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const WAIT_MS = 4_000;
const PROMPT_TEXT = 'production assembly prompt';

function describeValue(value: unknown): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return (text ?? String(value)).slice(0, 240);
  } catch {
    return String(value);
  }
}

/** Ordered event log that resolves waiters on exact positive signals; the timeout is only a failure guard. */
class SignalLog<T> {
  readonly items: T[] = [];
  private readonly waiters: Array<{
    fromIndex: number;
    predicate: (item: T) => boolean;
    resolve: (item: T) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    label: string;
  }> = [];

  push(item: T): void {
    const index = this.items.push(item) - 1;
    for (const waiter of [...this.waiters]) {
      if (index < waiter.fromIndex) continue;
      let matched = false;
      try { matched = waiter.predicate(item); } catch { matched = false; }
      if (!matched) continue;
      clearTimeout(waiter.timer);
      const at = this.waiters.indexOf(waiter);
      if (at >= 0) this.waiters.splice(at, 1);
      waiter.resolve(item);
    }
  }

  waitFor(predicate: (item: T) => boolean, label: string, fromIndex = 0, timeoutMs = WAIT_MS): Promise<T> {
    for (let index = fromIndex; index < this.items.length; index += 1) {
      const item = this.items[index];
      if (item !== undefined && predicate(item)) return Promise.resolve(item);
    }
    return new Promise<T>((resolve, reject) => {
      const waiter = {
        fromIndex,
        predicate,
        resolve,
        reject,
        label,
        timer: setTimeout(() => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          const observed = this.items.slice(-5).map(describeValue).join(' | ');
          reject(new Error(`Timed out waiting for ${label}. Observed: ${observed || '<nothing>'}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }
}

type SnapshotMessage = Extract<ExtToWebviewMessage, { type: 'state/snapshot' }>;

function isSnapshotMessage(message: ExtToWebviewMessage): message is SnapshotMessage {
  return message.type === 'state/snapshot';
}

interface JsonRpcFrame {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

const h = vi.hoisted(() => ({
  workspace: {
    trusted: true,
    remoteName: undefined as string | undefined,
    folders: [] as Array<{ uri: { scheme: string; fsPath: string } }>,
    textDocuments: [] as unknown[],
  },
  config: {
    language: 'en',
    executablePath: '',
    initTimeoutMs: 45_000,
    terminalContextEnabled: false,
    openInRightByDefault: false,
  },
  locale: 'en-US',
  listeners: {} as {
    workspaceFolders?: () => void;
    trust?: () => void;
    configuration?: (event: { affectsConfiguration(section: string): boolean }) => void;
  },
  commands: new Map<string, (...args: any[]) => unknown>(),
  executedCommands: [] as unknown[][],
  provider: null as null | { resolveWebviewView(view: any): void },
  providerId: '',
  providerOptions: undefined as unknown,
  createPanelImpl: null as null | ((...args: any[]) => any),
  spawnImpl: null as null | ((command: string, args: string[], options: unknown) => any),
  spawnCalls: [] as Array<{ command: string; args: string[]; options: unknown }>,
  onReaddir: null as null | ((filePath: string, args: readonly unknown[]) => Promise<void> | void),
  onReaddirComplete: null as null | ((filePath: string, args: readonly unknown[], entries: unknown) => void),
  editors: [] as unknown[],
  selectionPicker: vi.fn<(items: unknown[]) => Promise<unknown>>(),
  fileDialog: vi.fn<() => Promise<{ scheme: string; fsPath: string }[] | undefined>>(),
  confirm: vi.fn<() => Promise<string | undefined>>(),
  onShowError: null as null | ((args: unknown[]) => void),
}));

vi.mock('vscode', () => {
  const disposable = () => ({ dispose: () => {} });
  const configuration = () => ({
    get: <T>(key: string, fallback: T): T => {
      if (key === 'language') return h.config.language as T;
      if (key === 'terminalContext.enabled') return h.config.terminalContextEnabled as T;
      if (key === 'openInRightByDefault') return h.config.openInRightByDefault as T;
      if (key === 'initTimeoutMs') return h.config.initTimeoutMs as T;
      return fallback;
    },
    inspect: (key: string) => key === 'executablePath'
      ? { globalValue: h.config.executablePath } : undefined,
  });
  return {
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    Uri: {
      file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
      joinPath: (base: { fsPath?: string }, ...parts: string[]) => {
        const value = [base.fsPath ?? '', ...parts].join('/');
        return { fsPath: value, scheme: 'file', path: value, toString: () => 'file:///' + value };
      },
    },
    ViewColumn: { Beside: 2 },
    workspace: {
      get isTrusted() { return h.workspace.trusted; },
      get workspaceFolders() { return h.workspace.folders; },
      get textDocuments() { return h.workspace.textDocuments; },
      getConfiguration: (_section: string) => configuration(),
      registerTextDocumentContentProvider: (_scheme: string, _provider: unknown) => disposable(),
      onDidChangeWorkspaceFolders: (callback: () => void) => {
        h.listeners.workspaceFolders = callback; return disposable();
      },
      onDidGrantWorkspaceTrust: (callback: () => void) => {
        h.listeners.trust = callback; return disposable();
      },
      onDidChangeConfiguration: (callback: (event: { affectsConfiguration(section: string): boolean }) => void) => {
        h.listeners.configuration = callback; return disposable();
      },
    },
    env: {
      get remoteName() { return h.workspace.remoteName; },
      get language() { return h.locale; },
    },
    window: {
      createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
      onDidStartTerminalShellExecution: disposable,
      onDidEndTerminalShellExecution: disposable,
      onDidCloseTerminal: disposable,
      registerWebviewViewProvider: (
        id: string,
        provider: { resolveWebviewView(view: any): void },
        options: unknown,
      ) => {
        h.provider = provider;
        h.providerId = id;
        h.providerOptions = options;
        return disposable();
      },
      createWebviewPanel: (...args: unknown[]) => {
        if (!h.createPanelImpl) throw new Error('unexpected createWebviewPanel');
        return h.createPanelImpl(...args);
      },
      get visibleTextEditors() { return h.editors; },
      showQuickPick: h.selectionPicker,
      showOpenDialog: h.fileDialog,
      showWarningMessage: h.confirm,
      showErrorMessage: (...args: unknown[]) => { h.onShowError?.(args); return undefined; },
      showInformationMessage: (..._args: unknown[]) => Promise.resolve(undefined),
    },
    commands: {
      registerCommand: (id: string, callback: (...args: any[]) => unknown) => {
        h.commands.set(id, callback); return disposable();
      },
      executeCommand: async (...args: unknown[]) => { h.executedCommands.push(args); return undefined; },
    },
  };
});

vi.mock('node:child_process', () => ({
  spawn: (command: string, args: string[], options: unknown) => {
    h.spawnCalls.push({ command, args: [...args], options });
    if (!h.spawnImpl) throw new Error(`unexpected process launch: ${command}`);
    return h.spawnImpl(command, args, options);
  },
  execFile: () => { throw new Error('execFile was not expected in this regression'); },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const actualDefault = (actual as typeof actual & { default?: typeof actual }).default ?? actual;
  const readdirImpl = async (...args: unknown[]): Promise<unknown> => {
    const filePath = String(args[0]);
    if (h.onReaddir) await h.onReaddir(filePath, args);
    const entries = await (actualDefault.readdir as unknown as (...inner: unknown[]) => Promise<unknown>)(...args);
    h.onReaddirComplete?.(filePath, args, entries);
    return entries;
  };
  const readdir = readdirImpl as typeof actual.readdir;
  return { ...actual, readdir, default: { ...actualDefault, readdir } };
});

interface FakeWebviewController {
  readonly webview: {
    options: Record<string, unknown>;
    html: string;
    cspSource: string;
    onDidReceiveMessage: (listener: (message: unknown) => void) => { dispose(): void };
    postMessage: (message: unknown) => Promise<boolean>;
    asWebviewUri: (uri: unknown) => unknown;
  };
  readonly messages: SignalLog<ExtToWebviewMessage>;
  emit(message: WebviewToExtMessage): void;
  waitForSnapshot(
    predicate: (message: SnapshotMessage) => boolean,
    label: string,
    fromIndex?: number,
  ): Promise<SnapshotMessage>;
}

function createFakeWebview(onPost?: (message: ExtToWebviewMessage) => void): FakeWebviewController {
  const messages = new SignalLog<ExtToWebviewMessage>();
  let listener: ((message: unknown) => void) | undefined;
  const webview = {
    options: {} as Record<string, unknown>,
    html: '',
    cspSource: 'mock-csp',
    onDidReceiveMessage: (callback: (message: unknown) => void) => {
      listener = callback;
      return { dispose: () => { if (listener === callback) listener = undefined; } };
    },
    postMessage: async (message: unknown) => {
      // VS Code's postMessage serializes across the boundary. Clone here so each fake view owns
      // an independent copy even though DshViewHost.broadcast passes one object to both views.
      const copy = structuredClone(message) as ExtToWebviewMessage;
      onPost?.(copy);
      messages.push(copy);
      return true;
    },
    asWebviewUri: (uri: unknown) => uri,
  };
  return {
    webview,
    messages,
    emit(message) {
      if (!listener) throw new Error('the production view host did not register a message listener');
      listener(message);
    },
    async waitForSnapshot(predicate, label, fromIndex = 0) {
      const message = await messages.waitFor(
        item => item.type === 'state/snapshot' && predicate(item), label, fromIndex,
      );
      if (!isSnapshotMessage(message)) throw new Error('snapshot predicate accepted a non-snapshot message');
      return message;
    },
  };
}

function createFakeSidebar(controller = createFakeWebview()) {
  const view = {
    visible: true,
    webview: controller.webview,
    onDidChangeVisibility: (_callback: () => void) => ({ dispose: () => {} }),
    onDidDispose: (_callback: () => void) => ({ dispose: () => {} }),
  };
  return { view, controller };
}

function createFakePanel(controller = createFakeWebview()) {
  let visible = true;
  const disposeListeners: Array<{ active: boolean; callback: () => void }> = [];
  const panel = {
    get visible() { return visible; },
    set visible(value: boolean) { visible = value; },
    webview: controller.webview,
    reveal: () => {},
    onDidChangeViewState: (_callback: (event: { webviewPanel: { visible: boolean } }) => void) => ({ dispose: () => {} }),
    onDidDispose: (callback: () => void) => {
      const entry = { active: true, callback };
      disposeListeners.push(entry);
      return { dispose: () => { entry.active = false; } };
    },
    dispose: () => {
      for (const entry of [...disposeListeners]) {
        if (!entry.active) continue;
        entry.active = false;
        entry.callback();
      }
    },
  };
  return { panel, controller };
}

function installPanelCreator() {
  const panels: Array<ReturnType<typeof createFakePanel>> = [];
  const created = new SignalLog<number>();
  h.createPanelImpl = (..._args: unknown[]) => {
    const fake = createFakePanel();
    panels.push(fake);
    created.push(panels.length - 1);
    return fake.panel;
  };
  return { panels, created };
}

interface FakeProcessOptions {
  command: string;
  args: readonly string[];
  spawnOptions: unknown;
  initializeGate?: Promise<void>;
  onPrompt?: (frame: JsonRpcFrame) => void | Promise<void>;
  onFrame?: (frame: JsonRpcFrame) => void;
}

class FakeAgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly frames = new SignalLog<JsonRpcFrame>();
  readonly failures: Error[] = [];
  private readonly input = new PassThrough();
  private readonly output = new PassThrough();
  private readonly errors = new PassThrough();
  private readonly emitter = new EventEmitter();
  private buffer = '';
  private exited = false;

  constructor(private readonly options: FakeProcessOptions) {
    const self = this;
    this.child = Object.assign(this.emitter, {
      stdin: this.input,
      stdout: this.output,
      stderr: this.errors,
      pid: 4242,
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill: (signal?: string) => {
        self.finish(signal === 'SIGKILL' ? 'SIGKILL' : null, signal === undefined ? 1 : null);
        return true;
      },
    }) as unknown as ChildProcessWithoutNullStreams;
    this.input.on('data', (chunk: Buffer | string) => this.onData(chunk));
    this.input.on('finish', () => {
      this.output.end();
      this.errors.end();
      this.finish(null, 0);
    });
  }

  private finish(signal: NodeJS.Signals | null, code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    const process = this.child as unknown as { exitCode: number | null; signalCode: string | null };
    process.exitCode = code;
    process.signalCode = signal;
    this.child.emit('exit', code, signal);
    this.child.emit('close', code, signal);
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let frame: JsonRpcFrame;
      try { frame = JSON.parse(line) as JsonRpcFrame; }
      catch (error) { this.failures.push(error instanceof Error ? error : new Error(String(error))); continue; }
      this.frames.push(frame);
      this.options.onFrame?.(frame);
      void this.respond(frame).catch((error: unknown) => {
        this.failures.push(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }

  private async respond(frame: JsonRpcFrame): Promise<void> {
    if (typeof frame.method !== 'string' || frame.id === undefined) return;
    if (frame.method === 'initialize') {
      if (this.options.initializeGate) await this.options.initializeGate;
      this.writeResult(frame.id, {
        protocolVersion: 1,
        agentInfo: { name: 'assembly-fake-agent', version: '0.0.0-test' },
        agentCapabilities: {
          sessionCapabilities: { list: {}, resume: {} },
          promptCapabilities: { image: false },
        },
      });
      return;
    }
    if (frame.method === 'session/new') {
      this.writeResult(frame.id, { sessionId: 'assembly-session-1', configOptions: [] });
      return;
    }
    if (frame.method === 'session/prompt') {
      await this.options.onPrompt?.(frame);
      this.writeResult(frame.id, { stopReason: 'end_turn' });
      return;
    }
    this.writeError(frame.id, -32601, `unsupported fake ACP method: ${frame.method}`);
  }

  private writeResult(id: string | number, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  private writeError(id: string | number, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(frame: JsonRpcFrame): void {
    if (this.exited || this.output.writableEnded) return;
    this.output.write(JSON.stringify(frame) + '\n');
  }
}

function installFakeProcess(
  options: Partial<Pick<FakeProcessOptions, 'initializeGate' | 'onPrompt' | 'onFrame'>> & {
    onSpawn?: (command: string, args: string[], spawnOptions: unknown) => void;
  } = {},
) {
  const { onSpawn, ...processOptions } = options;
  const processes: FakeAgentProcess[] = [];
  h.spawnImpl = (command, args, spawnOptions) => {
    onSpawn?.(command, args, spawnOptions);
    const process = new FakeAgentProcess({
      command, args: [...args], spawnOptions, ...processOptions,
    });
    processes.push(process);
    return process.child;
  };
  return processes;
}

interface Layout {
  root: string;
  workspaceRoot: string;
  storageRoot: string;
  extensionRoot: string;
  executablePath: string;
  checkpointRoot: string;
  turnsRoot: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

async function makeLayout(): Promise<Layout> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-prod-assembly-')));
  cleanups.push(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
  });
  const workspaceRoot = path.join(root, 'workspace');
  const storageRoot = path.join(root, 'storage');
  const extensionRoot = path.join(root, 'extension');
  const executablePath = path.join(root, 'bin', 'dsh.exe');
  const checkpointRoot = path.join(storageRoot, 'checkpoints');
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(checkpointRoot, { recursive: true });
  // A real, empty turns directory lets the discovery readdir resolve (not reject with ENOENT),
  // so the after-read hook can prove completion before any launch is allowed.
  await fs.mkdir(path.join(checkpointRoot, 'turns'), { recursive: true });
  await fs.mkdir(extensionRoot, { recursive: true });
  await fs.mkdir(path.dirname(executablePath), { recursive: true });
  await fs.writeFile(path.join(workspaceRoot, 'note.txt'), 'baseline from disk\n', 'utf8');
  await fs.writeFile(executablePath, 'fake executable fixture; child_process.spawn is stubbed\n', 'utf8');
  return {
    root, workspaceRoot, storageRoot, extensionRoot, executablePath,
    checkpointRoot, turnsRoot: path.join(checkpointRoot, 'turns'),
  };
}

function configureNormalWorkspace(layout: Layout): void {
  h.workspace.trusted = true;
  h.workspace.remoteName = undefined;
  h.workspace.folders = [{ uri: { scheme: 'file', fsPath: layout.workspaceRoot } }];
  h.config.executablePath = layout.executablePath;
}

function fakeContext(layout: Layout): vscode.ExtensionContext {
  const uri = (fsPath: string) => ({
    fsPath, scheme: 'file', path: fsPath, toString: () => 'file:///' + fsPath.replace(/\\/g, '/'),
  });
  return {
    subscriptions: [],
    extensionUri: uri(layout.extensionRoot),
    storageUri: uri(layout.storageRoot),
    extensionMode: 1,
  } as unknown as vscode.ExtensionContext;
}

function activateProduction(layout: Layout) {
  const context = fakeContext(layout);
  const api = activate(context);
  if (!h.provider) throw new Error('production activate did not register the real webview provider');
  cleanups.push(async () => {
    await deactivate();
    for (const disposable of [...context.subscriptions].reverse()) {
      try { disposable.dispose(); } catch { /* best-effort cleanup */ }
    }
  });
  return { context, api, provider: h.provider };
}

function resolveSidebar(
  provider: { resolveWebviewView(view: any): void },
  onPost?: (message: ExtToWebviewMessage) => void,
) {
  const sidebar = createFakeSidebar(createFakeWebview(onPost));
  provider.resolveWebviewView(sidebar.view);
  return sidebar.controller;
}

function latestSnapshot(controller: FakeWebviewController): SnapshotMessage | undefined {
  for (let index = controller.messages.items.length - 1; index >= 0; index -= 1) {
    const message = controller.messages.items[index];
    if (message && isSnapshotMessage(message)) return message;
  }
  return undefined;
}

interface SidebarSnapshotRecord {
  /** Index in the shared event log of the matching `state:post` entry. */
  readonly eventIndex: number;
  readonly state: SessionState;
}

interface DiscoveryReadBaseline {
  readonly version: number;
  readonly envRevision: number;
  readonly env: SessionState['env'];
}

function captureDiscoveryReadBaseline(controller: FakeWebviewController): DiscoveryReadBaseline {
  const snapshot = latestSnapshot(controller);
  if (!snapshot) throw new Error('cannot capture the discovery read baseline: no snapshot was broadcast yet');
  return {
    version: snapshot.state.version,
    envRevision: snapshot.state.envRevision,
    env: structuredClone(snapshot.state.env),
  };
}

function requireDiscoveryReadBaseline(
  baseline: DiscoveryReadBaseline | undefined,
  at: string,
): DiscoveryReadBaseline {
  if (!baseline) throw new Error(`no snapshot baseline was captured when ${at}`);
  return baseline;
}

/**
 * Proves the discovery apply commit by content instead of treating any post-read snapshot as it.
 * The runtime's `checking` broadcast goes through setEnvironment(), which always bumps envRevision;
 * the discovery apply branch only commits turnState/activeTurnId/checkpoint and leaves env and
 * envRevision untouched. A version bump with an unchanged envRevision therefore cannot be the
 * runtime `checking` broadcast, even though both snapshots carry the same `checking` env.
 */
function expectDiscoveryApplyCommit(
  snapshots: readonly SidebarSnapshotRecord[],
  readCompleteAt: number,
  launchAt: number,
  baseline: DiscoveryReadBaseline,
): void {
  const betweenReadAndLaunch = snapshots.filter(snapshot =>
    snapshot.eventIndex > readCompleteAt && snapshot.eventIndex < launchAt);
  const discoveryApplies = betweenReadAndLaunch.filter(snapshot =>
    snapshot.state.version > baseline.version &&
    snapshot.state.envRevision === baseline.envRevision);
  expect(
    discoveryApplies,
    'a discovery apply commit (version bump with unchanged envRevision) must be broadcast after the discovery read completes and before the runtime broadcast / launch',
  ).not.toHaveLength(0);
  const discoveryApply = discoveryApplies[0]!;
  expect(discoveryApply.state.turnState, 'discovery apply commit turnState (empty queue)').toBe('idle');
  expect(discoveryApply.state.checkpoint, 'discovery apply commit checkpoint (empty queue)').toBeUndefined();
  expect(discoveryApply.state.activeTurnId, 'discovery apply commit activeTurnId (empty queue)').toBeUndefined();
  expect(
    discoveryApply.state.env,
    'discovery apply commit leaves env exactly as it was at read completion',
  ).toEqual(baseline.env);

  const firstRuntimeBroadcastIndex = betweenReadAndLaunch.findIndex(snapshot =>
    snapshot.state.envRevision > baseline.envRevision);
  expect(
    firstRuntimeBroadcastIndex,
    'the runtime checking broadcast (an envRevision bump) must be broadcast after read completion and before launch',
  ).toBeGreaterThanOrEqual(0);
  const runtimeBroadcast = betweenReadAndLaunch[firstRuntimeBroadcastIndex]!;
  expect(
    runtimeBroadcast.state.env.state,
    'the first envRevision-bumping snapshot after discovery must be the runtime checking broadcast',
  ).toBe('checking');
  expect(
    discoveryApply.eventIndex,
    'the discovery apply commit must precede the first snapshot that bumps envRevision (the runtime checking broadcast)',
  ).toBeLessThan(runtimeBroadcast.eventIndex);
  expect(
    discoveryApply.eventIndex,
    'the discovery apply commit must be broadcast before launch',
  ).toBeLessThan(launchAt);
}

function expectFieldByField(actual: ExtToWebviewMessage, expected: ExtToWebviewMessage): void {
  const actualRecord = actual as unknown as Record<string, unknown>;
  const expectedRecord = expected as unknown as Record<string, unknown>;
  expect(Object.keys(actualRecord).sort()).toEqual(Object.keys(expectedRecord).sort());
  for (const key of Object.keys(expectedRecord)) {
    expect(actualRecord[key], `snapshot field ${key}`).toEqual(expectedRecord[key]);
  }
}

/** Sets a non-empty draft through the real draft/update path and returns the resulting snapshot. */
async function setDraft(
  controller: FakeWebviewController,
  draft: { clientId: string; sequence: number; editId: string; text: string },
): Promise<SnapshotMessage> {
  const before = controller.messages.items.length;
  const epoch = latestSnapshot(controller)?.state.draftEpoch;
  if (epoch === undefined) throw new Error('no snapshot is available before the draft update');
  controller.emit({
    type: 'draft/update', draftEpoch: epoch,
    clientId: draft.clientId, sequence: draft.sequence, text: draft.text, editId: draft.editId,
  });
  const snapshot = await controller.waitForSnapshot(
    message => message.editId === draft.editId, `draft update ${draft.editId}`, before,
  );
  expect(snapshot.state.draft.text).toBe(draft.text);
  return snapshot;
}

function stateIsReadySession(state: SessionState): boolean {
  return state.env.state === 'ready' && state.sessionState === 'ready' && !!state.sessionId;
}

beforeEach(() => {
  h.editors = [];
  h.selectionPicker.mockReset();
  h.fileDialog.mockReset();
  h.confirm.mockReset();
  h.workspace.trusted = true;
  h.workspace.remoteName = undefined;
  h.workspace.folders = [];
  h.workspace.textDocuments = [];
  h.config.language = 'en';
  h.config.executablePath = '';
  h.config.initTimeoutMs = 45_000;
  h.config.terminalContextEnabled = false;
  h.config.openInRightByDefault = false;
  h.locale = 'en-US';
  h.listeners = {};
  h.commands = new Map();
  h.executedCommands = [];
  h.provider = null;
  h.providerId = '';
  h.providerOptions = undefined;
  h.createPanelImpl = null;
  h.spawnImpl = null;
  h.spawnCalls = [];
  h.onReaddir = null;
  h.onReaddirComplete = null;
  h.onShowError = null;
});

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    try { await cleanup?.(); } catch { /* cleanup must not hide the test result */ }
  }
  h.onReaddir = null;
  h.onReaddirComplete = null;
  h.onShowError = null;
  h.spawnImpl = null;
  h.createPanelImpl = null;
  vi.restoreAllMocks();
});

describe('P3.5.0 assembly condition 1: restricted workspace', () => {
  const cases = [
    {
      name: 'window with no folder',
      reason: 'folder' as const,
      apply: (_layout: Layout) => { h.workspace.folders = []; },
    },
    {
      name: 'untrusted workspace',
      reason: 'trust' as const,
      apply: (_layout: Layout) => { h.workspace.trusted = false; },
    },
    {
      name: 'remote workspace',
      reason: 'platform' as const,
      apply: (_layout: Layout) => { h.workspace.remoteName = 'ssh-remote+assembly-test'; },
    },
    {
      name: 'more than one workspace folder',
      reason: 'folder' as const,
      apply: (layout: Layout) => {
        h.workspace.folders = [
          { uri: { scheme: 'file', fsPath: layout.workspaceRoot } },
          { uri: { scheme: 'file', fsPath: path.join(layout.root, 'second-workspace') } },
        ];
      },
    },
  ];

  it.each(cases)('never launches or emits a Prompt in a $name', async ({ reason, apply }) => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    apply(layout);
    const wireFrames: JsonRpcFrame[] = [];
    const processes = installFakeProcess({ onFrame: frame => wireFrames.push(frame) });
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider);

    sidebar.emit({ type: 'webview/ready' });
    const restricted = await sidebar.waitForSnapshot(
      message => message.state.env.state === 'restricted' && message.state.env.reason === reason,
      `restricted state (${reason})`,
    );
    expect(restricted.state.env).toEqual({ state: 'restricted', reason });
    const intent = { type: 'env/resolveRestriction', envRevision: restricted.state.envRevision } as const;
    sidebar.emit({ ...intent, envRevision: intent.envRevision + 1 });
    expect(h.executedCommands).toEqual([]);
    sidebar.emit(intent);
    expect(h.executedCommands).toEqual(reason === 'platform' ? [] : [
      [reason === 'trust' ? 'workbench.trust.manage' : 'workbench.action.files.openFolder'],
    ]);
    expect(processes).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);
    expect(wireFrames).toEqual([]);

    // A view that reports ready and then tries to create/send must remain unable to reach a process.
    for (const attempt of [
      { type: 'session/new', operationId: 'restricted-create' } as const,
      { type: 'session/prompt', operationId: 'restricted-prompt', draftEpoch: 0 } as const,
    ]) {
      const beforeIndex = sidebar.messages.items.length;
      const beforeVersion = latestSnapshot(sidebar)?.state.version ?? -1;
      sidebar.emit(attempt);
      await sidebar.waitForSnapshot(
        message => message.state.version > beforeVersion,
        `restricted boot after ${attempt.type}`,
        beforeIndex,
      );
    }

    expect(latestSnapshot(sidebar)?.state.env).toEqual({ state: 'restricted', reason });
    expect(processes).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);
    expect(wireFrames).toEqual([]);
  }, 15_000);
});

describe('P3.5.0 assembly condition 2: discovery and handshake gates', () => {
  it('does not launch or Prompt before discovery, nor Prompt during initialize, then sends once ready', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const events: string[] = [];
    const discoveryReads = new SignalLog<number>();
    const snapshots: SidebarSnapshotRecord[] = [];
    let readBaseline: DiscoveryReadBaseline | undefined;
    const releaseDiscovery = deferred<void>();
    let readCount = 0;
    h.onReaddir = async (filePath) => {
      if (filePath !== layout.turnsRoot) return;
      const index = readCount;
      readCount += 1;
      discoveryReads.push(index);
      if (index === 0) {
        events.push('discovery:start');
        await releaseDiscovery.promise;
      }
    };
    // Logged only after the wrapped real readdir has resolved, so this proves completion.
    h.onReaddirComplete = (filePath) => {
      if (filePath !== layout.turnsRoot) return;
      events.push('discovery:read-complete');
      readBaseline = captureDiscoveryReadBaseline(sidebar);
    };

    const initializeGate = deferred<void>();
    const wireFrames = new SignalLog<JsonRpcFrame>();
    const launches = new SignalLog<number>();
    const processes = installFakeProcess({
      initializeGate: initializeGate.promise,
      onFrame: frame => wireFrames.push(frame),
      onSpawn: () => {
        events.push('launch');
        launches.push(launches.items.length);
      },
    });
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider, message => {
      if (!isSnapshotMessage(message)) return;
      events.push('state:post');
      snapshots.push({ eventIndex: events.length - 1, state: message.state });
    });

    sidebar.emit({ type: 'webview/ready' });
    await discoveryReads.waitFor(index => index === 0, 'first discovery read');
    expect(processes).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);
    expect(wireFrames.items).toEqual([]);

    // A real non-empty draft, so an empty-draft rejection cannot mask a missing readiness gate.
    const discoveryDraft = await setDraft(sidebar, {
      clientId: 'discovery-draft-input', sequence: 1, editId: 'send-during-discovery-draft', text: PROMPT_TEXT,
    });
    const beforeDiscoverySend = sidebar.messages.items.length;
    sidebar.emit({
      type: 'session/prompt', operationId: 'send-during-discovery', draftEpoch: discoveryDraft.state.draftEpoch,
    });
    const discoveryRejected = await sidebar.waitForSnapshot(
      message => message.operationId === 'send-during-discovery',
      'rejected send receipt while discovery is held',
      beforeDiscoverySend,
    );
    expect(latestSnapshot(sidebar)?.state.draft.text).toBe(PROMPT_TEXT);
    expect(discoveryRejected.state.draft.text).toBe(PROMPT_TEXT);
    expect(processes).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);
    expect(wireFrames.items).toEqual([]);
    expect(readCount).toBe(1);

    releaseDiscovery.resolve();
    await launches.waitFor(index => index === 0, 'runtime launch after discovery release');
    const process = processes[0]!;
    await process.frames.waitFor(frame => frame.method === 'initialize', 'initialize request');
    expect(processes).toHaveLength(1);
    const discoveryStartAt = events.indexOf('discovery:start');
    const discoveryReadCompleteAt = events.indexOf('discovery:read-complete');
    const launchAt = events.indexOf('launch');
    expect(discoveryStartAt).toBeGreaterThanOrEqual(0);
    expect(discoveryReadCompleteAt).toBeGreaterThan(discoveryStartAt);
    expect(launchAt).toBeGreaterThanOrEqual(0);
    // The first sidebar snapshot after read completion is the discovery apply commit; only
    // after that apply may the serial boot call runtime.ensureStarted.
    const applyPostAt = events.findIndex(
      (event, index) => index > discoveryReadCompleteAt && event === 'state:post',
    );
    expect(applyPostAt).toBeGreaterThan(discoveryReadCompleteAt);
    expect(launchAt).toBeGreaterThan(applyPostAt);
    // The first post-read snapshot is not enough: assert the discovery apply payload and its
    // ordering against the runtime broadcast, whose envRevision bump distinguishes it.
    const discoveryReadBaseline = requireDiscoveryReadBaseline(
      readBaseline, 'discovery:read-complete fired for the turns directory',
    );
    expectDiscoveryApplyCommit(snapshots, discoveryReadCompleteAt, launchAt, discoveryReadBaseline);

    const handshakeDraft = await setDraft(sidebar, {
      clientId: 'handshake-draft-input', sequence: 1, editId: 'send-during-handshake-draft', text: PROMPT_TEXT,
    });
    const beforeHandshakeSend = sidebar.messages.items.length;
    sidebar.emit({
      type: 'session/prompt', operationId: 'send-during-handshake', draftEpoch: handshakeDraft.state.draftEpoch,
    });
    const handshakeRejected = await sidebar.waitForSnapshot(
      message => message.operationId === 'send-during-handshake',
      'rejected send receipt while initialize is held',
      beforeHandshakeSend,
    );
    expect(latestSnapshot(sidebar)?.state.draft.text).toBe(PROMPT_TEXT);
    expect(handshakeRejected.state.draft.text).toBe(PROMPT_TEXT);
    expect(wireFrames.items.filter(frame => frame.method === 'initialize')).toHaveLength(1);
    expect(wireFrames.items.filter(frame => frame.method === 'session/prompt')).toHaveLength(0);
    expect(wireFrames.items.filter(frame => frame.method === 'session/new')).toHaveLength(0);
    expect(processes).toHaveLength(1);
    expect(h.spawnCalls).toHaveLength(1);

    const beforeReady = sidebar.messages.items.length;
    const beforeReadyFrame = process.frames.items.length;
    initializeGate.resolve();
    await process.frames.waitFor(
      frame => frame.method === 'session/new', 'session/new after initialize', beforeReadyFrame,
    );
    await sidebar.waitForSnapshot(
      message => stateIsReadySession(message.state), 'ready session', beforeReady,
    );
    expect(h.spawnCalls).toHaveLength(1);

    // Same non-empty text as both rejected attempts; only readiness differs for this send.
    const draft = await setDraft(sidebar, {
      clientId: 'assembly-input', sequence: 1, editId: 'assembly-draft-edit', text: PROMPT_TEXT,
    });
    expect(draft.state.draft.text).toBe(PROMPT_TEXT);

    const beforePromptFrame = process.frames.items.length;
    const beforePromptMessage = sidebar.messages.items.length;
    sidebar.emit({
      type: 'session/prompt',
      operationId: 'send-once-ready',
      draftEpoch: draft.state.draftEpoch,
    });
    const promptFrame = await process.frames.waitFor(
      frame => frame.method === 'session/prompt', 'session/prompt frame', beforePromptFrame,
    );
    expect(promptFrame.params).toMatchObject({
      sessionId: 'assembly-session-1',
      prompt: [{ type: 'text', text: PROMPT_TEXT }],
    });

    // The real CheckpointService writes the Prompt marker synchronously before the RPC is emitted.
    const turnEntries = fsSync.readdirSync(layout.turnsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory());
    expect(turnEntries).toHaveLength(1);
    const turnId = turnEntries[0]!.name;
    const turnDir = path.join(layout.turnsRoot, turnId);
    const baseline = JSON.parse(fsSync.readFileSync(path.join(turnDir, 'baseline.json'), 'utf8')) as {
      digest: string; turnId: string;
    };
    const marker = JSON.parse(fsSync.readFileSync(path.join(turnDir, PROMPT_STATE_FILE), 'utf8')) as {
      schemaVersion: number; turnId: string; baselineDigest: string; state: string;
    };
    expect(marker).toMatchObject({
      schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'SENT',
    });
    expect(baseline.turnId).toBe(turnId);

    // Let the real zero-change settlement finish so teardown never races an active turn.
    await sidebar.waitForSnapshot(
      message => message.state.turnState === 'idle' && message.state.auth === 'verified',
      'settled turn after real checkpoint storage',
      beforePromptMessage,
    );
    expect(process.frames.items.filter(frame => frame.method === 'session/prompt')).toHaveLength(1);
    expect(process.failures).toEqual([]);
    expect(h.spawnCalls).toHaveLength(1);
  }, 20_000);
});

describe('P3.5.0 assembly condition 3: superseded discovery', () => {
  it('does not launch the stale round and re-discovers before the single fresh launch', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const events: string[] = [];
    const reads = new SignalLog<number>();
    const snapshots: SidebarSnapshotRecord[] = [];
    const readBaselines = new Map<number, DiscoveryReadBaseline>();
    const gates = [deferred<void>(), deferred<void>()];
    let readCount = 0;
    const pendingReadIndices: number[] = [];
    h.onReaddir = async (filePath) => {
      if (filePath !== layout.turnsRoot) return;
      const index = readCount;
      readCount += 1;
      reads.push(index);
      events.push(`discovery:${index}:start`);
      if (index < 2) {
        await gates[index]!.promise;
      }
      pendingReadIndices.push(index);
    };
    // Logged only after the wrapped real readdir has resolved, so this proves completion.
    h.onReaddirComplete = (filePath) => {
      if (filePath !== layout.turnsRoot) return;
      const index = pendingReadIndices.shift();
      if (index === undefined) throw new Error('readdir completed without a pending discovery read');
      events.push(`discovery:${index}:read-complete`);
      readBaselines.set(index, captureDiscoveryReadBaseline(sidebar));
    };
    const launches = new SignalLog<number>();
    const processes = installFakeProcess({
      onSpawn: () => {
        events.push('launch');
        launches.push(launches.items.length);
      },
    });
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider, message => {
      if (!isSnapshotMessage(message)) return;
      events.push('state:post');
      snapshots.push({ eventIndex: events.length - 1, state: message.state });
    });

    sidebar.emit({ type: 'webview/ready' });
    await reads.waitFor(index => index === 0, 'initial discovery read');
    expect(processes).toHaveLength(0);

    const trustCallback = h.listeners.trust;
    expect(trustCallback).toBeTypeOf('function');
    const beforeReset = sidebar.messages.items.length;
    trustCallback?.();
    await sidebar.waitForSnapshot(
      message => message.state.env.state === 'checking',
      'trust-grant reset broadcast',
      beforeReset,
    );

    gates[0]!.resolve();
    await reads.waitFor(index => index === 1, 'fresh discovery read after supersession');
    // Reaching the fresh read proves the stale round returned; it must not have launched.
    expect(processes).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);
    expect(sidebar.messages.items.some(
      message => isSnapshotMessage(message) && message.state.env.state === 'process_error',
    )).toBe(false);
    const staleReadCompleteAt = events.indexOf('discovery:0:read-complete');
    const freshStartAt = events.indexOf('discovery:1:start');
    expect(staleReadCompleteAt).toBeGreaterThanOrEqual(0);
    expect(freshStartAt).toBeGreaterThan(staleReadCompleteAt);
    // The completed stale round must not launch before the fresh round has even started reading.
    expect(events.slice(staleReadCompleteAt + 1, freshStartAt)).not.toContain('launch');
    // The stale round must not commit anything either: its apply branch must never run.
    const staleBaseline = requireDiscoveryReadBaseline(
      readBaselines.get(0), 'discovery:0:read-complete fired for the turns directory',
    );
    const staleSnapshots = snapshots.filter(snapshot =>
      snapshot.eventIndex > staleReadCompleteAt && snapshot.eventIndex < freshStartAt);
    expect(
      staleSnapshots.filter(snapshot => snapshot.state.version > staleBaseline.version),
      'the superseded discovery round must broadcast no commit (no snapshot version increase) between its read completion and the fresh discovery read start',
    ).toEqual([]);

    gates[1]!.resolve();
    await launches.waitFor(index => index === 0, 'launch after fresh discovery');
    const process = processes[0]!;
    await process.frames.waitFor(frame => frame.method === 'session/new', 'single session/new');
    await sidebar.waitForSnapshot(message => stateIsReadySession(message.state), 'ready session after fresh discovery');
    expect(processes).toHaveLength(1);
    expect(h.spawnCalls).toHaveLength(1);
    expect(readCount).toBe(2);
    const freshReadCompleteAt = events.indexOf('discovery:1:read-complete');
    const launchAt = events.indexOf('launch');
    const freshApplyAt = events.findIndex(
      (event, index) => index > freshReadCompleteAt && event === 'state:post',
    );
    expect(freshStartAt).toBeGreaterThanOrEqual(0);
    expect(freshReadCompleteAt).toBeGreaterThan(freshStartAt);
    // The fresh round's apply commit is the first snapshot it broadcasts after read completion.
    expect(freshApplyAt).toBeGreaterThan(freshReadCompleteAt);
    expect(launchAt).toBeGreaterThan(freshApplyAt);
    // Verify the fresh apply by content and ordering, not merely by being the first snapshot.
    const freshBaseline = requireDiscoveryReadBaseline(
      readBaselines.get(1), 'discovery:1:read-complete fired for the turns directory',
    );
    expectDiscoveryApplyCommit(snapshots, freshReadCompleteAt, launchAt, freshBaseline);
    expect(events.filter(event => event === 'launch')).toHaveLength(1);
  }, 20_000);

  it('treats a discovery failure as process_error rather than supersession and allows explicit retry', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const reads = new SignalLog<number>();
    const retryGate = deferred<void>();
    let readCount = 0;
    h.onReaddir = async (filePath) => {
      if (filePath !== layout.turnsRoot) return;
      const index = readCount;
      readCount += 1;
      reads.push(index);
      if (index === 0) {
        throw Object.assign(new Error('simulated discovery read failure'), { code: 'EIO' });
      }
      if (index === 1) await retryGate.promise;
    };
    const errors = new SignalLog<unknown[]>();
    h.onShowError = args => errors.push(args);
    const launches = new SignalLog<number>();
    const processes = installFakeProcess({
      onSpawn: () => launches.push(launches.items.length),
    });
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider);

    sidebar.emit({ type: 'webview/ready' });
    const [failureState, errorArgs] = await Promise.all([
      sidebar.waitForSnapshot(
        message => message.state.env.state === 'process_error' && message.state.env.reason === 'launch',
        'process_error after failed discovery',
      ),
      errors.waitFor(
        args => typeof args[0] === 'string' && args[0].includes('Checkpoint review discovery failed'),
        'checkpoint discovery error message',
      ),
    ]);
    expect(errorArgs[0]).toContain('Checkpoint review discovery failed');
    expect(processes).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);

    const beforeRetry = sidebar.messages.items.length;
    sidebar.emit({ type: 'env/recheck', envRevision: failureState.state.envRevision });
    await reads.waitFor(index => index === 1, 'retry discovery read');
    expect(processes).toHaveLength(0);
    retryGate.resolve();
    await launches.waitFor(index => index === 0, 'launch after retry discovery');
    const process = processes[0]!;
    await process.frames.waitFor(frame => frame.method === 'session/new', 'session/new after retry');
    await sidebar.waitForSnapshot(
      message => stateIsReadySession(message.state), 'ready session after retry', beforeRetry,
    );
    expect(processes).toHaveLength(1);
    expect(h.spawnCalls).toHaveLength(1);
    expect(readCount).toBe(2);
  }, 20_000);
});

describe('P6.2 file picker assembly', () => {
  it('only reads the visible selection after native confirmation and version checks', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const processes = installFakeProcess({});
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider);
    sidebar.emit({ type: 'webview/ready' });
    const { state } = await sidebar.waitForSnapshot(msg => stateIsReadySession(msg.state), 'ready');
    const intent = { type: 'context/addSelection' as const, draftEpoch: state.draftEpoch, draftRevision: state.draft.draftRevision };
    const document = { version: 1, uri: { scheme: 'file', fsPath: path.join(layout.workspaceRoot, 'note.txt') },
      languageId: 'text', getText: vi.fn(() => 'selected excerpt') };
    h.editors = [{ document, selection: { start: { line: 0 }, end: { line: 1, character: 0 }, isEmpty: false, isEqual: () => true } }];
    h.selectionPicker.mockImplementationOnce(async items => { document.version++; return items[0]; });
    sidebar.emit(intent);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(document.getText).not.toHaveBeenCalled();
    h.selectionPicker.mockImplementationOnce(async items => items[0]);
    sidebar.emit(intent);
    const { state: picked } = await sidebar.waitForSnapshot(msg => msg.state.draft.chips.length === 1, 'selected chip');
    expect(picked.draft.chips[0]).toMatchObject({ relativePath: 'note.txt', startLine: 1, endLine: 1, content: 'selected excerpt' });
    expect(document.getText).toHaveBeenCalledOnce();
    expect(processes[0]!.frames.items.some(f => f.method === 'session/prompt')).toBe(false);
  });

  it('adds only the chosen path and ignores a stale native picker result', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const processes = installFakeProcess({});
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider);
    sidebar.emit({ type: 'webview/ready' });
    const { state } = await sidebar.waitForSnapshot(msg => stateIsReadySession(msg.state), 'ready');
    const intent = { type: 'context/referenceFile' as const, draftEpoch: state.draftEpoch, draftRevision: state.draft.draftRevision };
    const file = { scheme: 'file', fsPath: path.join(layout.workspaceRoot, 'note.txt') };
    h.fileDialog.mockResolvedValueOnce([file]);
    sidebar.emit(intent);
    const { state: picked } = await sidebar.waitForSnapshot(msg => msg.state.draft.text === '@"note.txt" ', 'file reference');
    expect(picked.draft.chips).toEqual([]);
    const delayed = deferred<typeof file[]>();
    h.fileDialog.mockReturnValueOnce(delayed.promise);
    sidebar.emit({ ...intent, draftRevision: picked.draft.draftRevision });
    sidebar.emit({ type: 'draft/update', draftEpoch: state.draftEpoch, sequence: 1, editId: 'edit', clientId: 'aside', text: 'new draft' });
    await sidebar.waitForSnapshot(msg => msg.editId === 'edit', 'concurrent edit');
    delayed.resolve([file]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(latestSnapshot(sidebar)!.state.draft.text).toBe('new draft');
    expect(h.fileDialog).toHaveBeenCalledTimes(2);
    expect(processes[0]!.frames.items.some(f => f.method === 'session/prompt')).toBe(false);
  });
});

describe('P6.4 default-right launcher', () => {
  it('opens the right editor group and reveals Explorer when the sidebar activates by default', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    installFakeProcess({});
    const panelCreator = installPanelCreator();
    h.config.openInRightByDefault = true;
    const { provider } = activateProduction(layout);
    resolveSidebar(provider);
    await panelCreator.created.waitFor(index => index === 0, 'default right editor tab creation');
    expect(h.executedCommands).toContainEqual(['workbench.view.explorer']);
  });
});

describe('P6 model refresh assembly', () => {
  it('deduplicates ready and confirms only current requests; never resumes or resends', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const processes = installFakeProcess({});
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider);
    sidebar.emit({ type: 'webview/ready' });
    sidebar.emit({ type: 'webview/ready' });
    const { state } = await sidebar.waitForSnapshot(msg => stateIsReadySession(msg.state), 'first catalog');
    const request = { type: 'env/refreshModels' as const, envRevision: state.envRevision };
    sidebar.emit({ ...request, envRevision: state.envRevision - 1 });
    sidebar.emit({ type: 'env/recheck', envRevision: state.envRevision });
    sidebar.emit({ type: 'session/setConfig', configId: 'model', sessionId: state.sessionId!,
      operationId: 'forged', configRevision: state.configRevision!, value: 'not-advertised' });
    await sidebar.waitForSnapshot(msg => msg.operationId === 'forged', 'unknown choice rejected');
    expect(h.confirm).not.toHaveBeenCalled();
    const cancel = deferred<string | undefined>();
    h.confirm.mockReturnValueOnce(cancel.promise);
    sidebar.emit(request);
    sidebar.emit(request);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    cancel.resolve(undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(processes).toHaveLength(1);
    h.confirm.mockResolvedValueOnce('Restart and refresh');
    sidebar.emit(request);
    const next = await sidebar.waitForSnapshot(msg => msg.state.env.state === 'ready' &&
      msg.state.envRevision > state.envRevision, 'refreshed connection');
    expect(next.state.sessionState).toBe('resume_available');
    expect(next.state.config).toEqual([]);
    expect(processes).toHaveLength(2);
    const calls = processes.flatMap(p => p.frames.items.map(f => f.method));
    expect(calls.filter(method => method === 'session/new')).toHaveLength(1);
    for (const method of ['session/resume', 'session/prompt', 'session/set_config_option']) expect(calls).not.toContain(method);
  });
});

describe('P3.5.0 assembly condition 4: dual views', () => {
  it('delivers the same non-initial review state and revision to sidebar and editor views', async () => {
    const layout = await makeLayout();
    configureNormalWorkspace(layout);
    const processes = installFakeProcess({
      onPrompt: async () => {
        await fs.writeFile(path.join(layout.workspaceRoot, 'note.txt'), 'changed by fake CLI during the turn\n', 'utf8');
      },
    });
    const panelCreator = installPanelCreator();
    const { provider } = activateProduction(layout);
    const sidebar = resolveSidebar(provider);

    sidebar.emit({ type: 'view/openInEditorTab' });
    await panelCreator.created.waitFor(index => index === 0, 'editor tab creation');
    expect(h.executedCommands).toContainEqual(['workbench.view.explorer']);
    const editor = panelCreator.panels[0]!.controller;

    const beforeReady = sidebar.messages.items.length;
    sidebar.emit({ type: 'webview/ready' });
    await sidebar.waitForSnapshot(message => stateIsReadySession(message.state), 'ready session', beforeReady);
    await editor.waitForSnapshot(message => stateIsReadySession(message.state), 'editor initial ready state');

    const beforeDraftSidebar = sidebar.messages.items.length;
    const beforeDraftEditor = editor.messages.items.length;
    sidebar.emit({
      type: 'draft/update', draftEpoch: latestSnapshot(sidebar)!.state.draftEpoch,
      clientId: 'dual-view-input', sequence: 1, text: 'show the same result in both views',
      editId: 'dual-draft-edit',
    });
    const [sidebarDraft, editorDraft] = await Promise.all([
      sidebar.waitForSnapshot(message => message.editId === 'dual-draft-edit', 'sidebar draft', beforeDraftSidebar),
      editor.waitForSnapshot(message => message.editId === 'dual-draft-edit', 'editor draft', beforeDraftEditor),
    ]);
    expectFieldByField(editorDraft, sidebarDraft);
    // Each fake webview clones on postMessage, so these are independent object graphs.
    expect(editorDraft).not.toBe(sidebarDraft);
    expect(editorDraft.state).not.toBe(sidebarDraft.state);
    expect(sidebarDraft.state.version).toBeGreaterThan(0);

    const beforeReviewSidebar = sidebar.messages.items.length;
    const beforeReviewEditor = editor.messages.items.length;
    sidebar.emit({
      type: 'session/prompt', operationId: 'dual-view-prompt', draftEpoch: sidebarDraft.state.draftEpoch,
    });
    const reviewPredicate = (message: SnapshotMessage) =>
      message.state.turnState === 'review' &&
      message.operationId === 'dual-view-prompt' &&
      message.state.checkpoint?.revision === 1;
    const [sidebarReview, editorReview] = await Promise.all([
      sidebar.waitForSnapshot(reviewPredicate, 'sidebar review snapshot', beforeReviewSidebar),
      editor.waitForSnapshot(reviewPredicate, 'editor review snapshot', beforeReviewEditor),
    ]);

    expectFieldByField(editorReview, sidebarReview);
    expect(editorReview).not.toBe(sidebarReview);
    expect(editorReview.state).not.toBe(sidebarReview.state);
    expect(sidebarReview.operationId).toBe('dual-view-prompt');
    const review = sidebarReview.state.checkpoint;
    expect(review).toBeDefined();
    expect(review!.status).toBe('review');
    expect(review!.revision).toBe(1);
    // The real reconcile sealed a manifest with no error and saw the fake CLI's write to note.txt.
    expect(review!.reconciled).toBe(true);
    expect(review!.error).toBeNull();
    expect(sidebarReview.state.error).toBeNull();
    expect(review!.changes).toHaveLength(1);
    expect(review!.changes[0]).toMatchObject({
      pathKey: 'note.txt',
      changeType: 'modified',
      status: 'ready',
      recoverable: true,
      reason: null,
      reviewState: 'unreviewed',
    });
    expect(review!.changes[0]!.fileId.length).toBeGreaterThan(0);
    expect(review!.summary).toMatchObject({
      added: 0, modified: 1, deleted: 0, ready: 1, excluded: 0, unrecoverable: 0,
    });
    expect(editorReview.state.checkpoint).toEqual(review);
    expect(editorReview.state.checkpoint!.revision).toBe(review!.revision);
    expect(sidebarReview.state.version).toBeGreaterThan(sidebarDraft.state.version);
    expect(editorReview.state.version).toBe(sidebarReview.state.version);
    expect(review!.turnId).toBe(editorReview.state.checkpoint!.turnId);
    expect(fsSync.readFileSync(path.join(layout.workspaceRoot, 'note.txt'), 'utf8'))
      .toBe('changed by fake CLI during the turn\n');
    expect(processes).toHaveLength(1);
    expect(processes[0]!.failures).toEqual([]);
  }, 20_000);
});
