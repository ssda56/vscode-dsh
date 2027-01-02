import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  isWebviewMessage, type ExtToWebviewMessage, type SessionState, type WebviewToExtMessage,
} from '../shared/messages.js';
import { CheckpointDiffProvider } from './checkpoint/diffProvider.js';
import type { CheckpointDiffPort } from './checkpoint/ports.js';
import { CheckpointService, type CheckpointDiffPair } from './checkpoint/service.js';
import type { DirtyDocumentAdapter } from './checkpoint/restore.js';
import { collectActiveEditorContext, collectEditorSelectionResult, resolveChatLocation, workspaceFileReference } from './context/ideContext.js';
import { createVscodeTerminalContextCollector } from './context/vscodeTerminalContext.js';
import { HistoryStore } from './history/historyStore.js';
import type { SessionHistoryPort } from './history/ports.js';
import { hostLabels } from './locale.js';
import { clearLocateDshCache, prewarmLocateDsh } from './runtime/dshLocator.js';
import { DshRuntime } from './runtime/dshRuntime.js';
import { checkWorkspace, type Workspace } from './runtime/workspace.js';
import {
  SessionController, type AcceptedSnapshotClearOutcome, type CheckpointDiscoveryResult, type HistoryClearOutcome,
} from './session/sessionController.js';
import { shouldExposeDshTestApi } from './testApi.js';
import { DshViewHost, resolveLocale, type WebviewMessageHandler } from './views/webviewHost.js';

let shutdown: (() => Promise<void>) | undefined;

/** Read-only, copy-out surface for Extension Host integration tests. No mutable host objects are exposed. */
export interface DshExtensionTestApi {
  /** Live webviews known to DshViewHost (sidebar + editor tab). */
  readonly viewCount: number;
  /** View count applied to SessionController; reaching zero cancels pending approvals. */
  readonly sessionViewCount: number;
  /** True only after the user opted into terminal capture in a valid workspace. */
  readonly terminalCaptureEnabled: boolean;
  /** True when the host terminal collector currently holds a latest failure record (metadata-free boolean). */
  readonly hasTerminalFailure: boolean;
  /**
   * Deep copy of the authoritative host snapshot. Mutating it never changes extension state.
   * Only exposed on DshExtensionTestApi, which is returned solely for non-production runs launched
   * by the integration test runner (DSH_INTEGRATION_TEST_MODULE set).
   */
  snapshot(): SessionState;
}

/** Routes validated Webview messages that map one-to-one onto SessionController actions. */
export function dispatchSessionMessage(msg: WebviewToExtMessage, session: SessionController): boolean {
  switch (msg.type) {
    case 'draft/update': case 'draft/removeChip': session.edit(msg); return true;
    case 'session/create': case 'session/new': void session.createSession(msg.operationId); return true;
    case 'session/resume': void session.resumeSession(msg.operationId, msg.sessionId); return true;
    case 'session/list': void session.listSessions(msg.operationId, msg.cursor); return true;
    case 'session/switch': void session.switchSession(msg.operationId, msg.sessionId); return true;
    case 'session/rename': case 'session/pin': void session.updateSessionMetadata(msg); return true;
    case 'session/setConfig': session.selectAdvertisedConfig(msg); return true;
    case 'session/prompt': void session.prompt({ operationId: msg.operationId, draftEpoch: msg.draftEpoch }); return true;
    case 'session/cancel': session.cancel(msg.turnId, msg.operationId); return true;
    case 'approval/decide': session.decideApproval(msg); return true;
    case 'checkpoint/acceptTurn': case 'checkpoint/revertTurn': case 'checkpoint/revertFile':
    case 'checkpoint/reviewFile': case 'checkpoint/keepFile': case 'checkpoint/recoverTurn': case 'checkpoint/clear':
      return session.handleCheckpointMessage(msg);
    case 'history/clear': void session.clearHistory(msg); return true;
    case 'checkpoint/clearAccepted': void session.clearAcceptedSnapshots(msg); return true;
    default: return false;
  }
}

/**
 * Persistent checkpoint root derived only from VS Code extension storage URIs. Never falls back to
 * os.tmpdir() or a PID directory; when both URIs are absent CheckpointService fails closed with
 * STORAGE_UNAVAILABLE.
 */
/** Extension-private storage base shared as a sibling for checkpoints/ and history/. */
function extensionStorageRoot(
  context: { storageUri?: vscode.Uri | undefined; globalStorageUri?: vscode.Uri | undefined },
): string | undefined {
  const uri = context.storageUri ?? context.globalStorageUri;
  if (!uri || typeof uri.fsPath !== 'string' || uri.fsPath.length === 0) return undefined;
  return uri.fsPath;
}

export function checkpointStorageRoot(
  context: { storageUri?: vscode.Uri | undefined; globalStorageUri?: vscode.Uri | undefined },
): string | undefined {
  const base = extensionStorageRoot(context);
  return base ? path.join(base, 'checkpoints') : undefined;
}

/**
 * Startup-only checkpoint review discovery gate. Runs on a new process entry or a workspace root
 * change and must succeed before the runtime may start. Same-root reconnects/rechecks skip discovery.
 * Only an explicitly `applied` read may cache the root or let the runtime start; an invalidated
 * (`superseded`) or host-cancelled read caches nothing and must be retried by a later serial boot.
 * A discovery failure stops any stale runtime and leaves SessionController in a non-ready
 * process_error state so no Prompt can be sent until an explicit retry succeeds.
 */
export async function runStartupCheckpointDiscovery(options: {
  session: Pick<SessionController, 'discoverCheckpointReviews' | 'setEnvironment' | 'snapshot'>;
  root: string;
  lastDiscoveredRoot: string | undefined;
  stopRuntime: () => Promise<void>;
  isCancelled?: () => boolean;
}): Promise<{ lastDiscoveredRoot: string | undefined; canStart: boolean; failed: boolean }> {
  const { session, root, stopRuntime } = options;
  const cancelled = () => options.isCancelled?.() === true;
  if (cancelled()) return { lastDiscoveredRoot: options.lastDiscoveredRoot, canStart: false, failed: false };
  if (options.lastDiscoveredRoot !== root) {
    const state = session.snapshot().state;
    if (state.connectionId !== null || state.env.state === 'ready') {
      session.setEnvironment({ state: 'checking' });
    }
    let discovery: CheckpointDiscoveryResult | undefined;
    try {
      discovery = await session.discoverCheckpointReviews(root);
    } catch {
      try { await stopRuntime(); } catch { /* stopping a stale runtime is best-effort */ }
      if (!cancelled()) session.setEnvironment({ state: 'process_error', reason: 'launch' });
      return { lastDiscoveredRoot: undefined, canStart: false, failed: !cancelled() };
    }
    // A reset/root change/broadcast re-entry makes the scan result void. It must not leave a root
    // cache behind (a same-root reset has to force a fresh discovery on the next serial boot), it
    // must not report process_error, and it must not let the stale runtime start.
    if (cancelled() || !discovery || discovery.applied !== true || discovery.superseded !== false) {
      return { lastDiscoveredRoot: undefined, canStart: false, failed: false };
    }
    return { lastDiscoveredRoot: root, canStart: true, failed: false };
  }
  if (cancelled()) return { lastDiscoveredRoot: root, canStart: false, failed: false };
  return { lastDiscoveredRoot: root, canStart: true, failed: false };
}

/**
 * Async-safe frozen diff resolution. Entry is strictly revision-gated via resolveCheckpointDiffTarget;
 * after loadDiffPair resolves it revalidates against the current review instance + fileId via
 * isCheckpointDiffTargetCurrent so unrelated review metadata revision bumps do not abort a valid diff.
 * Storage/CAS read failures reject unchanged.
 */
export async function resolveLoadedCheckpointDiff(
  session: Pick<SessionController, 'resolveCheckpointDiffTarget' | 'isCheckpointDiffTargetCurrent'>,
  checkpoints: Pick<CheckpointDiffPort, 'loadDiffPair'>,
  msg: Extract<WebviewToExtMessage, { type: 'diff/open' }>,
): Promise<CheckpointDiffPair | undefined> {
  const target = session.resolveCheckpointDiffTarget(msg);
  if (!target) return undefined;
  const pair = await checkpoints.loadDiffPair(target.turnId, target.fileId);
  if (pair.turnId !== target.turnId || pair.fileId !== target.fileId) return undefined;
  if (!session.isCheckpointDiffTargetCurrent(pair.turnId, pair.fileId)) return undefined;
  return pair;
}

function workspace(): Workspace {
  const folders = vscode.workspace.workspaceFolders?.map(f => f.uri) ?? [];
  const check = checkWorkspace(vscode.workspace.isTrusted, vscode.env.remoteName, folders);
  if ('reason' in check) return check;
  try {
    const fsPath = fs.realpathSync.native(check.root);
    return checkWorkspace(true, undefined, [{ scheme: 'file', fsPath }]);
  } catch { return { reason: 'folder' }; }
}

export function activate(context: vscode.ExtensionContext): DshExtensionTestApi | undefined {
  const output = vscode.window.createOutputChannel('DSH Runtime');
  const terminals = createVscodeTerminalContextCollector();
  /** Real editor dirty buffers taken from VS Code's authoritative TextDocument set at restore time. */
  const dirtyDocuments: DirtyDocumentAdapter = {
    listDirtyPaths: () => vscode.workspace.textDocuments
      .filter(document => document.isDirty)
      .map(document => document.uri.scheme === 'file' ? document.uri.fsPath : document.uri.toString()),
  };
  // Production store lives only in extension workspace/global storage; without a URI CheckpointService
  // has no store and throws STORAGE_UNAVAILABLE on discovery/preparing (fail-closed, never temp).
  const storageRoot = checkpointStorageRoot(context);
  const checkpoints = new CheckpointService({
    ...(storageRoot ? { rootDir: storageRoot } : {}),
    dirtyDocumentAdapter: dirtyDocuments,
  });
  // P4 local chat history lives under the extension-private sibling history/ tree, never in DSH data.
  const historyStorageBase = extensionStorageRoot(context);
  let historyWorkspaceRoot: string | undefined;
  let historyStore: HistoryStore | undefined;
  const getHistoryStore = (): HistoryStore | undefined => {
    if (!historyStorageBase) return undefined;
    const folders = vscode.workspace.workspaceFolders?.map(folder => folder.uri) ?? [];
    const check = checkWorkspace(vscode.workspace.isTrusted, vscode.env.remoteName, folders);
    if ('reason' in check) return undefined;
    if (historyStore && historyWorkspaceRoot === check.root) return historyStore;
    historyWorkspaceRoot = check.root;
    historyStore = new HistoryStore({
      storageRoot: historyStorageBase,
      workspaceRoot: check.root,
      logger: code => output.appendLine(`[history] ${code}`),
    });
    return historyStore;
  };
  const historyPort: SessionHistoryPort = {
    get enabled() { return getHistoryStore() !== undefined; },
    openSession: sessionId => getHistoryStore()?.openSession(sessionId) ?? Promise.resolve(),
    recordTurn: turn => getHistoryStore()?.recordTurn(turn) ?? Promise.resolve(),
    load: sessionId => getHistoryStore()?.load(sessionId) ?? Promise.resolve({ status: 'none' }),
    describe: sessionIds => getHistoryStore()?.describe(sessionIds) ?? Promise.resolve([]),
    setMetadata: (sessionId, patch) => getHistoryStore()?.setMetadata?.(sessionId, patch) ?? Promise.resolve(false),
    clearWorkspace: async () => getHistoryStore()?.clearWorkspace() ?? { status: 'failed', code: 'HISTORY_DISABLED' },
    prune: () => getHistoryStore()?.prune() ?? Promise.resolve(),
  };
  const checkpointDiff = new CheckpointDiffProvider(checkpoints, {
    onError: () => output.appendLine('[checkpoint] frozen diff content could not be read.'),
  });
  let reviewDiffTurn: string | undefined;
  const broadcast = (msg: ExtToWebviewMessage) => {
    if (msg.type === 'state/snapshot') {
      const reviewTurn = msg.state.turnState === 'review' && msg.state.checkpoint
        ? msg.state.checkpoint.turnId : undefined;
      if (reviewTurn !== reviewDiffTurn) {
        reviewDiffTurn = reviewTurn;
        // Diffs belong to exactly one live review generation; leaving/starting a review revokes old tokens.
        checkpointDiff.invalidate();
      }
    }
    views.broadcast(msg);
  };
  const session = new SessionController(resolveLocale(), broadcast, {
    log: line => output.appendLine(line),
    // DshViewHost reports the real live count; a fresh Extension Host starts with no views.
    initialViewCount: 0,
    checkpoint: checkpoints,
    dirtyDocumentAdapter: dirtyDocuments,
    history: historyPort,
    confirmCheckpointClear: async () => {
      if (stopping) return false;
      const text = hostLabels[resolveLocale()];
      const choice = await vscode.window.showWarningMessage(
        text.checkpointClearConfirm, { modal: true, detail: text.checkpointClearDetail }, text.checkpointClearAction,
      );
      return choice === text.checkpointClearAction && !stopping;
    },
    confirmCheckpointRecovery: async (action, _turnId) => {
      if (stopping) return false;
      const text = hostLabels[resolveLocale()];
      const copy = action === 'reconcile'
        ? {
            title: text.checkpointRecoveryReconcileConfirm,
            detail: text.checkpointRecoveryReconcileDetail,
            action: text.checkpointRecoveryReconcileAction,
          }
        : action === 'accept'
          ? {
              title: text.checkpointRecoveryAcceptConfirm,
              detail: text.checkpointRecoveryAcceptDetail,
              action: text.checkpointRecoveryAcceptAction,
            }
          : {
              title: text.checkpointRecoveryClearConfirm,
              detail: text.checkpointRecoveryClearDetail,
              action: text.checkpointRecoveryClearAction,
            };
      const choice = await vscode.window.showWarningMessage(
        copy.title, { modal: true, detail: copy.detail }, copy.action,
      );
      return choice === copy.action && !stopping;
    },
    confirmHistoryClear: async () => {
      if (stopping) return false;
      const text = hostLabels[resolveLocale()];
      const choice = await vscode.window.showWarningMessage(
        text.historyClearConfirm, { modal: true, detail: text.historyClearDetail }, text.historyClearAction,
      );
      return choice === text.historyClearAction && !stopping;
    },
    confirmClearAccepted: async () => {
      if (stopping) return false;
      const text = hostLabels[resolveLocale()];
      const choice = await vscode.window.showWarningMessage(
        text.checkpointClearAcceptedConfirm, { modal: true, detail: text.checkpointClearAcceptedDetail },
        text.checkpointClearAcceptedAction,
      );
      return choice === text.checkpointClearAcceptedAction && !stopping;
    },
  });
  const runtime = new DshRuntime(status => {
    session.setEnvironment(status, status.state === 'ready' ? runtime.getConnection() : undefined);
  }, line => output.appendLine(line), undefined, { permissionDecider: session.permissionDecider });
  let installing = false;
  let refreshingModels = false;
  let opened = false;
  let stopping: Promise<void> | undefined;
  let checkpointDiffRegistration: vscode.Disposable | undefined;
  shutdown = () => stopping ??= (async () => {
    try { terminals.dispose(); } catch { /* collector cleanup must not block shutdown */ }
    try { await session.shutdown(); }
    finally {
      try { await runtime.stop(); }
      finally {
        session.dispose();
        try { checkpointDiffRegistration?.dispose(); } catch { /* provider registration cleanup */ }
        checkpointDiffRegistration = undefined;
        checkpointDiff.dispose();
      }
    }
  })();

  /** Registers the native content provider on first use so activation never requires unused VS Code APIs. */
  function ensureCheckpointDiffProvider(): void {
    if (checkpointDiffRegistration || stopping) return;
    checkpointDiffRegistration = vscode.workspace.registerTextDocumentContentProvider(
      CheckpointDiffProvider.scheme, checkpointDiff,
    );
    context.subscriptions.push(checkpointDiffRegistration);
  }

  /** Host-only diff open: only IDs accepted by the current review, only frozen CAS bytes via the provider. */
  async function openCheckpointDiff(msg: Extract<WebviewToExtMessage, { type: 'diff/open' }>): Promise<void> {
    if (stopping) return;
    let pair: CheckpointDiffPair | undefined;
    try {
      pair = await resolveLoadedCheckpointDiff(session, checkpoints, msg);
    } catch {
      output.appendLine('[checkpoint] frozen diff pair could not be loaded.');
      if (!stopping) void vscode.window.showErrorMessage(hostLabels[resolveLocale()].checkpointDiffError);
      return;
    }
    if (stopping || !pair) return;
    ensureCheckpointDiffProvider();
    if (!checkpointDiffRegistration) return;
    const uris = checkpointDiff.issueDiffUris(pair.turnId, pair.fileId);
    await vscode.commands.executeCommand('vscode.diff', uris.before, uris.after,
      hostLabels[resolveLocale()].checkpointDiffTitle(pair.pathKey), { preview: true });
  }

  /** Terminal capture is opt-in, valid-workspace-only and never reads the clipboard. */
  function applyTerminalCapture(clear = false): void {
    if (stopping) return;
    if (clear) terminals.reset();
    const scope = workspace();
    const optedIn = vscode.workspace.getConfiguration('dsh')
      .get<boolean>('terminalContext.enabled', false) === true;
    if (!optedIn || !('root' in scope)) {
      if (terminals.enabled) terminals.setEnabled(false);
      return;
    }
    if (!terminals.enabled) {
      try { terminals.setEnabled(true); }
      catch { output.appendLine('Terminal context capture could not be enabled.'); }
    }
  }

  let lastDiscoveredRoot: string | undefined;
  let bootTail: Promise<void> = Promise.resolve();

  async function runBoot(restart: boolean, guard?: () => boolean): Promise<void> {
    if (stopping || (guard && !guard())) return;
    applyTerminalCapture();
    const scope = workspace();
    if ('reason' in scope) {
      session.reset({ state: 'restricted', reason: scope.reason });
      await runtime.stop();
      return;
    }
    syncActiveEditorContext();
    const config = vscode.workspace.getConfiguration('dsh');
    const configuredPath = config.inspect<string>('executablePath')?.globalValue ?? '';
    const nodePath = config.inspect<string>('nodePath')?.globalValue ?? '';
    const patchPath = config.inspect<string>('acpPatchPath')?.globalValue ?? '';
    const timeout = config.get<number>('initTimeoutMs', 45_000);
    if (restart) clearLocateDshCache();
    // Overlap read-only CLI/Node path probing with checkpoint discovery; runtime still starts only after discovery passes.
    prewarmLocateDsh(scope.root, configuredPath, { nodePath, patchPath });
    const discovery = await runStartupCheckpointDiscovery({
      session,
      root: scope.root,
      lastDiscoveredRoot,
      stopRuntime: () => runtime.stop(),
      isCancelled: () => {
        if (stopping) return true;
        const current = workspace();
        return 'reason' in current || current.root !== scope.root;
      },
    });
    lastDiscoveredRoot = discovery.lastDiscoveredRoot;
    if (!discovery.canStart || stopping) {
      if (discovery.failed && !stopping) {
        void vscode.window.showErrorMessage(hostLabels[resolveLocale()].checkpointDiscoveryError);
      }
      return;
    }
    const current = workspace();
    if ('reason' in current || current.root !== scope.root || (guard && !guard())) return;
    await runtime.ensureStarted({ root: scope.root, configuredPath, nodePath, patchPath, timeout }, restart);
  }

  /** Serializes boot requests so discovery never races another boot; failures never wedge the tail. */
  function boot(restart = false, guard?: () => boolean): Promise<void> {
    opened = true;
    const next = bootTail.catch(() => {}).then(() => runBoot(restart, guard));
    bootTail = next.catch(() => {});
    return next;
  }

  async function install(root: string) {
    if (installing || session.snapshot().state.env.state !== 'dsh_missing') return;
    installing = true;
    try {
      const text = hostLabels[resolveLocale()];
      const command = 'npm i -g @deepseek-ai/dsh@0.1.5-rc.3';
      const choice = await vscode.window.showWarningMessage(text.confirm, { modal: true, detail: command }, text.install);
      const current = workspace();
      if (choice !== text.install || stopping || !('root' in current) || current.root !== root ||
          session.snapshot().state.env.state !== 'dsh_missing') return;
      const terminal = vscode.window.createTerminal({ name: 'DSH CLI', cwd: os.homedir() });
      terminal.show();
      terminal.sendText(command);
    } finally { installing = false; }
  }

  /**
   * Shared host-authoritative terminal attach for both the palette command and Webview intent.
   * The host reads terminals.latestFailure() itself; view-supplied text/command/exitCode is never used.
   */
  async function addTerminalFailure(): Promise<boolean> {
    if (stopping) return false;
    const scope = workspace();
    if ('reason' in scope) { await boot(); return false; }
    const chip = terminals.latestFailure();
    if (!chip) {
      const text = hostLabels[resolveLocale()];
      void vscode.window.showInformationMessage(terminals.enabled ? text.terminalNoFailure : text.terminalCaptureOff);
      return false;
    }
    session.addChip(chip);
    return true;
  }

  /** Separate completion/blocked feedback for the local-history cleanup entry. */
  function reportHistoryClear(result: HistoryClearOutcome): void {
    if (stopping) return;
    const text = hostLabels[resolveLocale()];
    if (result.status === 'cleared') {
      if (result.displayCleared) void vscode.window.showInformationMessage(text.historyClearDone);
      else void vscode.window.showWarningMessage(text.historyClearDoneDisplayKept);
      return;
    }
    if (result.status === 'blocked') {
      if (result.reason === 'turn-active') void vscode.window.showWarningMessage(text.historyClearBlockedTurn);
      else if (result.reason !== 'confirmation-unavailable') {
        void vscode.window.showWarningMessage(text.historyClearBlocked);
      }
      return;
    }
    if (result.status === 'failed') void vscode.window.showErrorMessage(text.historyClearFailed);
  }

  /** Separate completion/blocked feedback for the accepted-snapshot cleanup entry. */
  function reportAcceptedSnapshotClear(result: AcceptedSnapshotClearOutcome): void {
    if (stopping) return;
    const text = hostLabels[resolveLocale()];
    if (result.status === 'cleared') {
      void vscode.window.showInformationMessage(text.checkpointClearAcceptedDone);
      return;
    }
    if (result.status === 'blocked') {
      if (result.reason === 'confirmation-unavailable') return;
      if (result.reason === 'pending-review') void vscode.window.showWarningMessage(text.checkpointClearAcceptedBlocked);
      else if (result.reason === 'unavailable') void vscode.window.showWarningMessage(text.checkpointClearAcceptedUnavailable);
      else void vscode.window.showWarningMessage(text.checkpointClearAcceptedBusy);
      return;
    }
    if (result.status === 'failed') void vscode.window.showErrorMessage(text.checkpointClearAcceptedFailed);
  }

  async function moveChatRight() {
    await views.openEditorTab();
    if (!stopping) await vscode.commands.executeCommand('workbench.view.explorer');
  }

  function addSelection(root: string, editor?: vscode.TextEditor): boolean {
    const text = hostLabels[resolveLocale()];
    const result = collectEditorSelectionResult(root, editor);
    if (!result.ok) {
      if (result.reason === 'content-too-large') {
        void vscode.window.showInformationMessage(text.selectionTooLarge(result.limit ?? 0, result.actual ?? 0));
      } else if (result.reason === 'path-too-long') {
        void vscode.window.showInformationMessage(text.selectionPathTooLong(result.limit ?? 0, result.actual ?? 0));
      } else {
        void vscode.window.showInformationMessage(text.selection);
      }
      return false;
    }
    session.addChip(result.chip);
    return true;
  }

  let pickingContext = false;
  async function pickContext(msg: Extract<WebviewToExtMessage, { type: 'context/referenceFile' | 'context/addSelection' }>) {
    const scope = workspace();
    if (pickingContext || 'reason' in scope) return;
    const { root } = scope;
    const { sessionId } = session.snapshot().state;
    const current = () => {
      const now = workspace();
      const state = session.snapshot().state;
      return !stopping && 'root' in now && now.root === root && sessionId === state.sessionId &&
        state.draftEpoch === msg.draftEpoch && state.draft.draftRevision === msg.draftRevision;
    };
    if (!current()) return;
    const text = hostLabels[resolveLocale()];
    pickingContext = true;
    try {
      if (msg.type === 'context/referenceFile') {
        const files = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(root),
          canSelectFiles: true, canSelectFolders: false, canSelectMany: false, openLabel: text.referenceFile });
        if (!files?.[0] || !current()) return;
        const relative = workspaceFileReference(root, files[0]);
        if (!relative || !session.appendFileReference(relative, msg.draftEpoch, msg.draftRevision)) {
          void vscode.window.showInformationMessage(text.referenceFailed);
        }
        return;
      }
      // The Webview owns focus. Choose the visible selection in native UI before reading it.
      const choices = vscode.window.visibleTextEditors.flatMap(editor => {
        const selection = editor.selection;
        if (selection.isEmpty) return [];
        const file = workspaceFileReference(root, editor.document.uri);
        const end = selection.end.line + (selection.end.character === 0 ? 0 : 1);
        return file ? [{ label: file, description: `${selection.start.line + 1}–${end}`,
          editor, selection, version: editor.document.version }] : [];
      });
      if (!choices.length) { void vscode.window.showInformationMessage(text.selection); return; }
      const chosen = await vscode.window.showQuickPick(choices, { placeHolder: text.selection });
      if (chosen && current() && vscode.window.visibleTextEditors.includes(chosen.editor) &&
          chosen.editor.document.version === chosen.version && chosen.selection.isEqual(chosen.editor.selection)) {
        addSelection(root, chosen.editor);
      }
    } finally { pickingContext = false; }
  }

  const handle: WebviewMessageHandler = async (msg, post) => {
    if (stopping || !isWebviewMessage(msg)) return;
    switch (msg.type) {
      case 'webview/ready':
        post(session.snapshot());
        if (!opened) await boot();
        return;
      case 'env/openOutput': return output.show(true);
      case 'view/openInEditorTab': return moveChatRight();
      case 'context/openLocation': {
        const scope = workspace();
        const { state } = session.snapshot();
        if ('reason' in scope || state.version !== msg.version) return post(session.snapshot());
        const location = resolveChatLocation(scope.root, state, msg);
        if (!location) {
          void vscode.window.showInformationMessage(hostLabels[resolveLocale()].locationUnavailable);
          return;
        }
        const line = location.line - 1;
        await vscode.window.showTextDocument(vscode.Uri.file(location.file), {
          viewColumn: vscode.ViewColumn.One, preview: true, selection: new vscode.Range(line, 0, line, 0),
        });
        return;
      }
      case 'context/referenceFile': case 'context/addSelection':
        await pickContext(msg);
        return post(session.snapshot());
      case 'env/resolveRestriction': {
        const { env, envRevision } = session.snapshot().state;
        const scope = workspace();
        if (msg.envRevision !== envRevision || env.state !== 'restricted' ||
            !('reason' in scope) || scope.reason !== env.reason) return post(session.snapshot());
        if (scope.reason === 'folder') await vscode.commands.executeCommand('workbench.action.files.openFolder');
        if (scope.reason === 'trust') await vscode.commands.executeCommand('workbench.trust.manage');
        return;
      }
      case 'env/refreshModels': {
        const scope = workspace();
        if (refreshingModels || 'reason' in scope || !session.canRefreshModels(msg.envRevision)) return post(session.snapshot());
        const { configRevision } = session.snapshot().state;
        const stillCurrent = () => {
          const now = workspace();
          return 'root' in now && now.root === scope.root && session.canRefreshModels(msg.envRevision) &&
            session.snapshot().state.configRevision === configRevision;
        };
        refreshingModels = true;
        try {
          const text = hostLabels[resolveLocale()];
          const choice = await vscode.window.showWarningMessage(text.refreshConfirm,
            { modal: true, detail: text.refreshDetail }, text.refreshAction);
          if (choice === text.refreshAction && !stopping && stillCurrent()) await boot(true, stillCurrent);
        } finally { refreshingModels = false; }
        return;
      }
      case 'env/settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'dsh.');
        return;
      case 'context/addTerminalFailure':
        if (msg.draftEpoch !== session.snapshot().state.draftEpoch) {
          post(session.snapshot());
          return;
        }
        await addTerminalFailure();
        post(session.snapshot());
        return;
      case 'env/installDsh': case 'env/recheck':
      case 'draft/update': case 'draft/removeChip':
      case 'session/create': case 'session/new':
      case 'session/resume': case 'session/list': case 'session/switch':
      case 'session/rename': case 'session/pin':
      case 'session/setConfig': case 'session/prompt':
      case 'session/cancel': case 'approval/decide': {
        const scope = workspace();
        if ('reason' in scope) return boot();
        if ((msg.type === 'env/installDsh' || msg.type === 'env/recheck') &&
            msg.envRevision !== session.snapshot().state.envRevision) return post(session.snapshot());
        if (msg.type === 'env/recheck') {
          const { env } = session.snapshot().state;
          return env.state === 'process_error' || env.state === 'dsh_missing' ? boot(true) : post(session.snapshot());
        }
        if (msg.type === 'env/installDsh') return install(scope.root);
        // Prompt consumes host state synchronously: refresh the active file before it reads the draft.
        if (msg.type === 'session/prompt') syncActiveEditorContext();
        dispatchSessionMessage(msg, session);
        return;
      }
      case 'checkpoint/acceptTurn': case 'checkpoint/revertTurn': case 'checkpoint/revertFile':
      case 'checkpoint/reviewFile': case 'checkpoint/keepFile': case 'checkpoint/recoverTurn': case 'checkpoint/clear':
        dispatchSessionMessage(msg, session);
        return;
      case 'history/clear': {
        reportHistoryClear(await session.clearHistory(msg));
        return;
      }
      case 'checkpoint/clearAccepted': {
        reportAcceptedSnapshotClear(await session.clearAcceptedSnapshots(msg));
        return;
      }
      case 'diff/open':
        return openCheckpointDiff(msg);
      default: {
        // Compile-time exhaustiveness: a new Webview message must be handled explicitly.
        const unhandled: never = msg;
        return unhandled;
      }
    }
  };
  let redirectingSidebar = false;
  async function redirectSidebarToRight(): Promise<void> {
    if (stopping || redirectingSidebar) return;
    const config = vscode.workspace.getConfiguration('dsh');
    if (config.get<boolean>('openInRightByDefault', true) !== true) return;
    if ('reason' in workspace()) return;
    redirectingSidebar = true;
    try {
      await views.openEditorTab();
      if (!stopping) await vscode.commands.executeCommand('workbench.view.explorer');
    } catch { /* The user can still focus Explorer manually. */ }
    finally { redirectingSidebar = false; }
  }
  const views = new DshViewHost(context.extensionUri, async (message, post) => {
    try { await handle(message, post); } catch {
      void vscode.window.showErrorMessage(hostLabels[resolveLocale()].error);
    }
  }, {
    onViewCountChange: count => session.setViewCount(count),
    onSidebarActivated: () => { void redirectSidebarToRight(); },
  });
  const reset = () => {
    if (stopping) return;
    // Reset is a boot boundary even for the same root: force the next serial boot to rediscover
    // persisted reviews instead of reusing a cache entry whose session state was invalidated.
    lastDiscoveredRoot = undefined;
    checkpointDiff.invalidate();
    session.reset({ state: 'checking' });
    applyTerminalCapture(true);
    if (opened) void boot(true);
  };

  /** Keep a reference-only current-workspace-file context synchronized with the editor UI. */
  function syncActiveEditorContext(): void {
    if (stopping) return;
    const scope = workspace();
    if ('reason' in scope) {
      session.setActiveEditorContext(undefined);
      return;
    }
    session.setActiveEditorContext(collectActiveEditorContext(scope.root));
  }

  const syncFromEditor = (): void => syncActiveEditorContext();
  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(syncFromEditor));
  }
  const tabGroups = vscode.window.tabGroups;
  if (typeof tabGroups?.onDidChangeTabs === 'function') {
    context.subscriptions.push(tabGroups.onDidChangeTabs(syncFromEditor));
  }
  if (typeof tabGroups?.onDidChangeTabGroups === 'function') {
    context.subscriptions.push(tabGroups.onDidChangeTabGroups(syncFromEditor));
  }
  if (typeof vscode.workspace.onDidChangeTextDocument === 'function') {
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
      // Dirty state changes matter to the model; ordinary keystrokes with unchanged state do not.
      const wasDirty = session.snapshot().state.activeEditor?.dirty === true;
      if (event.document.isDirty === wasDirty) return;
      syncActiveEditorContext();
    }));
  }
  context.subscriptions.push(
    output, views, terminals, checkpointDiff, { dispose: () => { void shutdown?.(); } },
    vscode.workspace.onDidChangeWorkspaceFolders(reset),
    vscode.workspace.onDidGrantWorkspaceTrust(reset),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('dsh.language')) session.setLocale(resolveLocale());
      if (event.affectsConfiguration('dsh.executablePath') || event.affectsConfiguration('dsh.nodePath') ||
          event.affectsConfiguration('dsh.acpPatchPath')) clearLocateDshCache();
      if (opened && event.affectsConfiguration('dsh.executablePath')) void boot(true);
      if (event.affectsConfiguration('dsh.terminalContext.enabled')) applyTerminalCapture(true);
    }),
    vscode.window.registerWebviewViewProvider(DshViewHost.sidebarViewId, views, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('vscode-dsh.openInEditorTab', () => views.openEditorTab()),
    vscode.commands.registerCommand('vscode-dsh.restartRuntime', () => boot(true)),
    vscode.commands.registerCommand('vscode-dsh.moveChatRight', moveChatRight),
    vscode.commands.registerCommand('vscode-dsh.addSelectionToChat', async () => {
      const scope = workspace();
      if ('reason' in scope) return boot();
      if (addSelection(scope.root)) await views.focusChat();
    }),
    vscode.commands.registerCommand('vscode-dsh.addTerminalFailureToChat', async () => {
      if (await addTerminalFailure()) await views.focusChat();
    }),
  );
  applyTerminalCapture();
  // Kick off read-only CLI/Node path lookup during activation so locateDsh is warm before webview/ready arrives.
  const initialScope = workspace();
  if ('root' in initialScope) {
    const initialConfig = vscode.workspace.getConfiguration('dsh');
    prewarmLocateDsh(initialScope.root, initialConfig.inspect<string>('executablePath')?.globalValue ?? '', {
      nodePath: initialConfig.inspect<string>('nodePath')?.globalValue ?? '',
      patchPath: initialConfig.inspect<string>('acpPatchPath')?.globalValue ?? '',
    });
  }
  // Never expose host snapshots or any test handle in production or outside the integration runner.
  if (!shouldExposeDshTestApi({
    productionMode: context.extensionMode === vscode.ExtensionMode.Production,
    nodeEnv: process.env.NODE_ENV,
    integrationTestModule: process.env.DSH_INTEGRATION_TEST_MODULE,
  })) return undefined;
  return {
    get viewCount() { return views.viewCount; },
    get sessionViewCount() { return session.activeViewCount; },
    get terminalCaptureEnabled() { return terminals.enabled; },
    get hasTerminalFailure() { return terminals.latestFailure() !== null; },
    snapshot() { return structuredClone(session.snapshot().state); },
  };
}

export async function deactivate(): Promise<void> { await shutdown?.(); }
