import { hostLabels } from '../locale.js';
import crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { ExtToWebviewMessage, Locale } from '../../shared/messages.js';

export type WebviewMessageHandler = (
  msg: unknown,
  post: (out: ExtToWebviewMessage) => void,
) => void | Promise<void>;

export interface DshViewHostOptions {
  /** Reports the number of live (non-disposed) sidebar/panel views. */
  onViewCountChange?: (count: number) => void;
  /** Called when the sidebar becomes visible while the default-right behavior is enabled. */
  onSidebarActivated?: () => void;
}

export function resolveLocale(): Locale {
  const configured = vscode.workspace.getConfiguration('dsh').get<string>('language', 'auto');
  if (configured === 'en' || configured === 'zh-CN') {
    return configured;
  }
  return vscode.env.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export function buildWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, surface: 'sidebar' | 'editor' = 'sidebar'): string {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'assets', 'index.js'),
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'assets', 'index.css'),
  );
  const nonce = crypto.randomBytes(16).toString('base64');

  return `<!DOCTYPE html>
<html lang="${resolveLocale()}">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${styleUri.toString()}" />
    <title>DSH for VS Code</title>
  </head>
  <body>
    <div id="root" data-surface="${surface}"></div>
    <script nonce="${nonce}" type="module" src="${scriptUri.toString()}"></script>
  </body>
</html>`;
}

const MAX_PENDING_RECEIPTS = 64;

interface HiddenViewBuffer {
  receipts: ExtToWebviewMessage[];
  latest?: ExtToWebviewMessage;
}

function createHiddenViewBuffer(): HiddenViewBuffer {
  return { receipts: [] };
}

function resetHiddenViewBuffer(buffer: HiddenViewBuffer): void {
  buffer.receipts = [];
  buffer.latest = undefined;
}

function hasReceipt(message: ExtToWebviewMessage): boolean {
  return message.type !== 'state/snapshot' || message.editId !== undefined || message.operationId !== undefined;
}

function sameReceiptKey(a: ExtToWebviewMessage, b: ExtToWebviewMessage): boolean {
  return a.type === 'state/snapshot' && b.type === 'state/snapshot' &&
    a.editId === b.editId && a.operationId === b.operationId;
}

function enqueueHiddenMessage(
  buffer: HiddenViewBuffer,
  message: ExtToWebviewMessage,
  postNow: (out: ExtToWebviewMessage) => void,
): void {
  if (hasReceipt(message)) {
    const existingIndex = buffer.receipts.findIndex(item => sameReceiptKey(item, message));
    if (existingIndex >= 0) buffer.receipts.splice(existingIndex, 1);
    while (buffer.receipts.length >= MAX_PENDING_RECEIPTS) {
      const oldest = buffer.receipts.shift()!;
      postNow(oldest);
    }
    buffer.receipts.push(message);
  }
  buffer.latest = message;
}

function flushHiddenMessages(buffer: HiddenViewBuffer, postNow: (out: ExtToWebviewMessage) => void): void {
  const { receipts, latest } = buffer;
  buffer.receipts = [];
  buffer.latest = undefined;
  let lastPosted: ExtToWebviewMessage | undefined;
  for (const message of receipts) {
    postNow(message);
    lastPosted = message;
  }
  if (latest !== undefined && latest !== lastPosted) {
    postNow(latest);
  }
}

/**
 * Manages both the Activity Bar Sidebar WebviewView and optional Editor Tab WebviewPanel,
 * broadcasting Extension -> Webview updates to all live views.
 */
export class DshViewHost implements vscode.WebviewViewProvider {
  public static readonly sidebarViewId = 'vscode-dsh.chatView';

  private sidebarView: vscode.WebviewView | null = null;
  private sidebarVisible = false;
  private sidebarVisibilityDisposable?: vscode.Disposable;
  private readonly sidebarHidden = createHiddenViewBuffer();
  private editorPanel: vscode.WebviewPanel | null = null;
  private opening?: Promise<void>;
  private editorVisible = false;
  private editorViewStateDisposable?: vscode.Disposable;
  private readonly editorHidden = createHiddenViewBuffer();
  private viewCountListener?: (count: number) => void;
  private sidebarActivatedListener?: () => void;
  private lastReportedCount = 0;
  private disposed = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: WebviewMessageHandler,
    options: DshViewHostOptions = {},
  ) {
    this.viewCountListener = options.onViewCountChange;
    this.sidebarActivatedListener = options.onSidebarActivated;
  }

  /** Number of currently presentable views: a hidden sidebar with no editor panel counts as zero. */
  get viewCount(): number {
    return (this.sidebarView && this.sidebarVisible ? 1 : 0) +
      (this.editorPanel && this.editorVisible ? 1 : 0);
  }

  get hasLiveViews(): boolean { return this.viewCount > 0; }

  /** Registers (or replaces) the live view-count listener and syncs the current count immediately. */
  setViewCountListener(listener?: (count: number) => void): void {
    this.viewCountListener = listener;
    this.lastReportedCount = this.viewCount;
    listener?.(this.lastReportedCount);
  }

  private notifyViewCount(): void {
    const count = this.viewCount;
    if (count === this.lastReportedCount) return;
    this.lastReportedCount = count;
    try { this.viewCountListener?.(count); } catch { /* listener must not break view teardown */ }
  }

  private notifySidebarActivated(): void {
    try { this.sidebarActivatedListener?.(); } catch { /* a launcher hook must not break the view */ }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    if (this.disposed) return;
    this.sidebarView = webviewView;
    this.sidebarVisible = webviewView.visible !== false;
    resetHiddenViewBuffer(this.sidebarHidden);
    this.notifyViewCount();
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
    };
    webviewView.webview.onDidReceiveMessage((msg: unknown) => {
      void this.onMessage(msg, (out) => void webviewView.webview.postMessage(out));
    });

    webviewView.webview.html = buildWebviewHtml(webviewView.webview, this.extensionUri);
    try { this.sidebarVisibilityDisposable?.dispose(); } catch { /* already disposed */ }
    const visibilityDisposable = typeof webviewView.onDidChangeVisibility === 'function'
      ? webviewView.onDidChangeVisibility(() => {
          if (this.disposed || this.sidebarView !== webviewView) return;
          const visible = webviewView.visible !== false;
          if (visible === this.sidebarVisible) return;
          this.sidebarVisible = visible;
          this.notifyViewCount();
          if (visible) {
            flushHiddenMessages(this.sidebarHidden, out => void webviewView.webview.postMessage(out));
            this.notifySidebarActivated();
          }
        })
      : undefined;
    this.sidebarVisibilityDisposable = visibilityDisposable;
    if (this.sidebarVisible) this.notifySidebarActivated();

    webviewView.onDidDispose(() => {
      try { visibilityDisposable?.dispose(); } catch { /* already disposed */ }
      if (this.sidebarView === webviewView) {
        if (this.sidebarVisibilityDisposable === visibilityDisposable) {
          this.sidebarVisibilityDisposable = undefined;
        }
        this.sidebarView = null;
        this.sidebarVisible = false;
        resetHiddenViewBuffer(this.sidebarHidden);
        this.notifyViewCount();
      }
    });
  }

  /** Keep attachments in the existing chat without replacing Explorer with a second chat. */
  async focusChat(): Promise<void> {
    if (this.disposed) return;
    if (this.sidebarVisible && !this.editorVisible) this.sidebarView?.show(false);
    else await this.openEditorTab();
  }

  async openEditorTab(): Promise<void> {
    if (this.disposed) return;
    if (this.opening) return this.opening;
    if (this.editorPanel) {
      this.editorPanel.reveal(this.editorPanel.viewColumn);
      return;
    }

    // Beside obeys the user’s split-down preference. Explicitly split right without changing it.
    const groups = vscode.window.tabGroups?.all;
    if (groups?.length === 1) {
      this.opening = Promise.resolve(vscode.commands.executeCommand('workbench.action.newGroupRight')).then(() => {
        if (!this.disposed) this.createEditorPanel(vscode.ViewColumn.Two);
      });
      try { await this.opening; } finally { this.opening = undefined; }
      return;
    }
    // Reuse a pre-existing second column, even when the command originates there.
    this.createEditorPanel(groups?.find(group => group.viewColumn === vscode.ViewColumn.Two)?.viewColumn ?? vscode.ViewColumn.Beside);
  }

  private createEditorPanel(column: vscode.ViewColumn): void {
    const panel = vscode.window.createWebviewPanel(
      'vscode-dsh.editorTab',
      hostLabels[resolveLocale()].title,
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
      },
    );
    this.editorPanel = panel;
    this.editorVisible = panel.visible !== false;
    resetHiddenViewBuffer(this.editorHidden);
    this.notifyViewCount();
    panel.webview.onDidReceiveMessage((msg: unknown) => {
      void this.onMessage(msg, (out) => void panel.webview.postMessage(out));
    });
    panel.webview.html = buildWebviewHtml(panel.webview, this.extensionUri, 'editor');
    const viewStateDisposable = typeof panel.onDidChangeViewState === 'function'
      ? panel.onDidChangeViewState(event => {
          if (this.disposed || this.editorPanel !== panel) return;
          const visible = event.webviewPanel.visible !== false;
          if (visible === this.editorVisible) return;
          this.editorVisible = visible;
          this.notifyViewCount();
          if (visible) {
            flushHiddenMessages(this.editorHidden, out => void panel.webview.postMessage(out));
          }
        })
      : undefined;
    this.editorViewStateDisposable = viewStateDisposable;
    panel.onDidDispose(() => {
      try {
        if (this.editorViewStateDisposable === viewStateDisposable) {
          viewStateDisposable?.dispose();
          this.editorViewStateDisposable = undefined;
        }
      } catch { /* already disposed */ }
      if (this.editorPanel === panel) {
        this.editorPanel = null;
        this.editorVisible = false;
        resetHiddenViewBuffer(this.editorHidden);
        this.notifyViewCount();
      }
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { this.sidebarVisibilityDisposable?.dispose(); } catch { /* already disposed */ }
    this.sidebarVisibilityDisposable = undefined;
    try { this.editorViewStateDisposable?.dispose(); } catch { /* already disposed */ }
    this.editorViewStateDisposable = undefined;
    const panel = this.editorPanel;
    this.editorPanel = null;
    this.editorVisible = false;
    this.sidebarView = null;
    this.sidebarVisible = false;
    resetHiddenViewBuffer(this.sidebarHidden);
    resetHiddenViewBuffer(this.editorHidden);
    try { panel?.dispose(); } catch { /* already disposed */ }
    this.notifyViewCount();
  }

  broadcast(message: ExtToWebviewMessage): void {
    const sidebar = this.sidebarView;
    if (sidebar) {
      if (this.sidebarVisible) void sidebar.webview.postMessage(message);
      else enqueueHiddenMessage(this.sidebarHidden, message, out => void sidebar.webview.postMessage(out));
    }
    const editor = this.editorPanel;
    if (editor) {
      if (this.editorVisible) void editor.webview.postMessage(message);
      else enqueueHiddenMessage(this.editorHidden, message, out => void editor.webview.postMessage(out));
    }
  }
}
