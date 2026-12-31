import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  checkpointStorageRoot, dispatchSessionMessage, resolveLoadedCheckpointDiff, runStartupCheckpointDiscovery,
  type DshExtensionTestApi,
} from '../../src/extension/extension.js';
import { hostLabels } from '../../src/extension/locale.js';
import { CheckpointDiffProvider } from '../../src/extension/checkpoint/diffProvider.js';
import { CheckpointService } from '../../src/extension/checkpoint/service.js';
import { SessionController } from '../../src/extension/session/sessionController.js';
import { DshViewHost } from '../../src/extension/views/webviewHost.js';
import type { AgentClient, PermissionDeciderOutcome } from '../../src/protocol/agentClient.js';
import { isWebviewMessage, type ExtToWebviewMessage, type SessionState } from '../../src/shared/messages.js';
import { HistoryStore } from '../../src/extension/history/historyStore.js';
import { DshRuntime } from '../../src/extension/runtime/dshRuntime.js';
import { defaultCapabilities, MockAgentClient } from '../mockAgentClient.js';

function sessionFiles(root: string): string[] {
  const sessions = path.join(root, 'sessions');
  if (!fs.existsSync(sessions)) return [];
  const result: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) result.push(target);
    }
  };
  visit(sessions);
  return result;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Windows VS Code file watchers can briefly hold handles right after editor close; retry async EBUSY/EPERM. */
async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error;
      await sleep(300);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Compare draft text strictly without ever echoing user-entered content into test output. */
function assertDraftTextUnchanged(actual: string, expected: string, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message} (draft text length ${expected.length} -> ${actual.length})`);
  }
}

async function waitFor(check: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await sleep(100);
  }
  throw new Error(message);
}

async function waitForValue<T>(check: () => T | undefined, timeoutMs: number, message: string): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value !== undefined) return value;
    await sleep(100);
  }
  throw new Error(message);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isDshEditorTab(tab: vscode.Tab): boolean {
  return tab.input instanceof vscode.TabInputWebview &&
    (tab.input.viewType === 'vscode-dsh.editorTab' || tab.input.viewType.endsWith('-vscode-dsh.editorTab'));
}

function editorTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(isDshEditorTab);
}

function dshEditorTabGroup(): vscode.TabGroup | undefined {
  return vscode.window.tabGroups.all.find(group => group.tabs.some(isDshEditorTab));
}

async function openCodeTabInDshEditorGroup(name: string): Promise<void> {
  const group = dshEditorTabGroup();
  assert.ok(group, 'The DSH editor tab must belong to a tab group');
  const root = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const filePath = path.join(root, name);
  fs.writeFileSync(filePath, 'export const backgroundTab = true;\n', 'utf8');
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  await vscode.window.showTextDocument(document, { viewColumn: group.viewColumn, preview: false });
}

const FIXTURE_ROOT = 'D:/dsh-fixture-workspace';
let fixtureSeq = 0;

interface Fixture {
  client: MockAgentClient;
  controller: SessionController;
  published: ExtToWebviewMessage[];
}

async function readyFixture(initialViewCount: number): Promise<Fixture> {
  const client = new MockAgentClient(defaultCapabilities());
  const published: ExtToWebviewMessage[] = [];
  const controller = new SessionController('en', message => published.push(message), {
    createId: () => 'turn-' + (++fixtureSeq),
    shutdownTimeoutMs: 100,
    initialViewCount,
  });
  const capabilities = client.capabilities;
  controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities },
    { client, connectionId: 'fixture-conn', root: FIXTURE_ROOT, capabilities });
  const newRequest = client.newRequests[0];
  assert.ok(newRequest, 'fixture client must request a new session');
  newRequest.d.resolve({ sessionId: 's1', configOptions: [] });
  await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000,
    'fixture session did not become ready');
  return { client, controller, published };
}

async function startFixtureTurn(fixture: Fixture): Promise<{ prompt: Promise<void>; turnId: string }> {
  const state = fixture.controller.snapshot().state;
  fixture.controller.edit({
    type: 'draft/update', draftEpoch: state.draftEpoch, clientId: 'fixture-view',
    sequence: ++fixtureSeq, editId: 'fixture-edit-' + fixtureSeq, text: 'fixture prompt',
  });
  const prompt = fixture.controller.prompt({
    operationId: 'fixture-op-' + (++fixtureSeq),
    draftEpoch: fixture.controller.snapshot().state.draftEpoch,
  });
  const turnId = fixture.controller.snapshot().state.activeTurnId;
  assert.ok(turnId, 'fixture turn should be running');
  assert.ok(fixture.client.promptRequests.length > 0, 'fixture prompt should reach the mock client');
  return { prompt, turnId };
}

function fixturePermission(
  controller: SessionController, toolCallId: string, signal: AbortSignal,
): Promise<PermissionDeciderOutcome> {
  return Promise.resolve(controller.permissionDecider({
    requestId: 'fixture-acp-' + toolCallId,
    sessionId: 's1',
    toolCallId,
    options: ['allow_once', 'reject_once'],
    tool: { toolCallId, title: 'write', kind: 'edit', paths: ['src/fixture.txt'] },
  }, signal));
}

function approvalWebviewHtml(requestId: string, turnId: string): string {
  const ids = JSON.stringify({ requestId, turnId }).replace(/</g, '\\u003c');
  return [
    '<!DOCTYPE html>',
    '<html><body><script>',
    'const vscode = acquireVsCodeApi();',
    'const ids = ' + ids + ';',
    'const forged = { type: "approval/decide", requestId: ids.requestId, turnId: ids.turnId, decision: "allow_once", optionId: "forged-option" };',
    'const allowed = { type: "approval/decide", requestId: ids.requestId, turnId: ids.turnId, decision: "allow_once" };',
    'const duplicate = { type: "approval/decide", requestId: ids.requestId, turnId: ids.turnId, decision: "reject_once" };',
    'window.addEventListener("message", event => {',
    '  const message = event.data;',
    '  if (message && message.type === "fixture/valid") vscode.postMessage(allowed);',
    '  if (message && message.type === "fixture/duplicate") vscode.postMessage(duplicate);',
    '});',
    'vscode.postMessage(forged);',
    '</script></body></html>',
  ].join('\n');
}

function draftWebviewHtml(message: unknown): string {
  const payload = JSON.stringify(message).replace(/</g, '\\u003c');
  return [
    '<!DOCTYPE html>',
    '<html><body><script>',
    'const vscode = acquireVsCodeApi();',
    'const draftMessage = ' + payload + ';',
    'window.addEventListener("message", event => {',
    '  if (event.data && event.data.type === "fixture/draft") vscode.postMessage(draftMessage);',
    '});',
    'vscode.postMessage({ type: "fixture/ready" });',
    '</script></body></html>',
  ].join('\n');
}

/** Real WebviewPanel -> host validation/dispatch -> SessionController -> decider, with forged and duplicate messages. */
async function approvalMessageFixture(): Promise<void> {
  const fixture = await readyFixture(1);
  let prompt: Promise<void> | undefined;
  let panel: vscode.WebviewPanel | undefined;
  try {
    prompt = (await startFixtureTurn(fixture)).prompt;
    const decision = fixturePermission(fixture.controller, 'fixture-message-tool', new AbortController().signal);
    const card = await waitForValue(
      () => fixture.controller.snapshot().state.approvals.find(a => a.status === 'pending'),
      3000, 'fixture approval card did not appear');
    const received: unknown[] = [];
    panel = vscode.window.createWebviewPanel(
      'dsh.fixture.approvalMessage', 'DSH approval message fixture', vscode.ViewColumn.Beside, { enableScripts: true });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      received.push(raw);
      if (isWebviewMessage(raw)) dispatchSessionMessage(raw, fixture.controller);
    });
    panel.webview.html = approvalWebviewHtml(card.requestId, card.turnId);
    await waitFor(() => received.length >= 1, 10000, 'the real webview did not deliver its message');
    assert.equal(isWebviewMessage(received[0]), false, 'approval decisions with extra keys must be rejected');
    await sleep(150);
    assert.equal(
      fixture.controller.snapshot().state.approvals.find(a => a.requestId === card.requestId)?.status,
      'pending', 'a forged decision must have no effect');
    const versionBefore = fixture.controller.snapshot().state.version;
    await panel.webview.postMessage({ type: 'fixture/valid' });
    assert.equal(await withTimeout(decision, 8000, 'a valid webview decision did not resolve the decider'), 'allow_once');
    assert.equal(
      fixture.controller.snapshot().state.approvals.find(a => a.requestId === card.requestId)?.status, 'allow_once');
    await panel.webview.postMessage({ type: 'fixture/duplicate' });
    await waitFor(() => received.length >= 3, 10000, 'the duplicate decision was not delivered from the real webview');
    await sleep(150);
    const after = fixture.controller.snapshot().state;
    assert.equal(after.approvals.find(a => a.requestId === card.requestId)?.status, 'allow_once',
      'a late duplicate decision must not replace the first decision');
    assert.equal(after.version, versionBefore + 1, 'a duplicate decision must not emit another snapshot');
  } finally {
    panel?.dispose();
    if (prompt) {
      fixture.client.promptRequests[0]?.d.resolve({ stopReason: 'end_turn' });
      await prompt.catch(() => undefined);
    }
    fixture.controller.dispose();
  }
}

/** A real WebviewPanel must deliver a legal non-empty draft update before addChip preserves it and submits nothing. */
async function draftMessageFixture(): Promise<void> {
  const fixture = await readyFixture(1);
  let panel: vscode.WebviewPanel | undefined;
  try {
    const draftText = 'fixture draft text that must survive addChip ' + randomUUID();
    const message = {
      type: 'draft/update' as const,
      draftEpoch: fixture.controller.snapshot().state.draftEpoch,
      clientId: 'fixture-draft-view',
      sequence: 1,
      text: draftText,
      editId: 'fixture-draft-edit',
    };
    assert.equal(isWebviewMessage(message), true, 'fixture draft/update must pass the shared validation gate');
    const received: unknown[] = [];
    panel = vscode.window.createWebviewPanel(
      'dsh.fixture.draftMessage', 'DSH draft message fixture', vscode.ViewColumn.Beside, { enableScripts: true });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      received.push(raw);
      if (isWebviewMessage(raw)) dispatchSessionMessage(raw, fixture.controller);
    });
    panel.webview.html = draftWebviewHtml(message);
    await waitFor(() => received.some(raw =>
      !!raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'fixture/ready'),
      10000, 'the real draft fixture webview did not start');
    await panel.webview.postMessage({ type: 'fixture/draft' });
    await waitFor(() => received.some(raw => isWebviewMessage(raw) && raw.type === 'draft/update'),
      10000, 'the real WebviewPanel did not deliver a legal draft/update');
    await waitFor(() => fixture.controller.snapshot().state.draft.text === draftText, 5000,
      'the real webview draft/update did not reach the fixture SessionController');
    const beforeChip = fixture.controller.snapshot().state;
    assert.ok(beforeChip.draft.text.length > 0, 'the draft text must be non-empty before attaching a chip');
    assert.equal(beforeChip.draft.chips.length, 0, 'the draft update must not add chips');
    assert.equal(beforeChip.turnState, 'idle', 'a draft update must not start a turn');
    assert.equal(beforeChip.items.filter(item => item.type === 'user').length, 0,
      'a draft update must not add a user item');
    assert.equal(fixture.client.promptRequests.length, 0, 'a draft update must not submit a prompt');
    fixture.controller.addChip({
      id: 'fixture-draft-chip',
      relativePath: 'src/fixture-draft.ts',
      startLine: 1,
      endLine: 1,
      languageId: 'typescript',
      content: 'export const fixtureDraftChip = true;\n',
    });
    const afterChip = fixture.controller.snapshot().state;
    assertDraftTextUnchanged(afterChip.draft.text, beforeChip.draft.text,
      'Adding a chip after a real Webview draft/update must not alter non-empty draft text');
    assert.equal(afterChip.draft.chips.length, 1, 'the chip must be added to the non-empty draft');
    assert.equal(afterChip.draft.chips[0]?.id, 'fixture-draft-chip');
    assert.equal(afterChip.draft.chips[0]?.content, 'export const fixtureDraftChip = true;\n');
    assert.equal(afterChip.draft.draftRevision, beforeChip.draft.draftRevision + 1,
      'adding a chip must advance the draft revision once');
    assert.equal(afterChip.turnState, 'idle', 'adding a chip must not submit a prompt');
    assert.equal(afterChip.items.filter(item => item.type === 'user').length, 0,
      'adding a chip must not add a user item');
    assert.equal(fixture.client.promptRequests.length, 0,
      'neither the draft update nor addChip may reach the agent prompt method');
  } finally {
    panel?.dispose();
    fixture.controller.dispose();
  }
}

/** Closing the last real DshViewHost WebviewPanel must cancel a pending approval, never auto-allow it. */
async function viewLossFixture(extensionUri: vscode.Uri): Promise<void> {
  const fixture = await readyFixture(0);
  const host = new DshViewHost(extensionUri, () => {}, {
    onViewCountChange: count => fixture.controller.setViewCount(count),
  });
  let prompt: Promise<void> | undefined;
  let decision: Promise<PermissionDeciderOutcome> | undefined;
  try {
    host.openEditorTab();
    await waitFor(() => fixture.controller.activeViewCount === 1, 5000,
      'the real editor WebviewPanel was not reported to the session');
    prompt = (await startFixtureTurn(fixture)).prompt;
    decision = fixturePermission(fixture.controller, 'fixture-view-loss-tool', new AbortController().signal);
    const card = await waitForValue(
      () => fixture.controller.snapshot().state.approvals.find(a => a.status === 'pending'),
      3000, 'fixture approval card did not appear');
    const tabs = await waitForValue(() => {
      const current = editorTabs();
      return current.length > 0 ? current : undefined;
    }, 5000, 'the DshViewHost editor WebviewPanel must be open');
    const closed = await vscode.window.tabGroups.close(tabs[tabs.length - 1]!);
    assert.equal(closed, true, 'the fixture editor tab should close');
    await waitFor(() => fixture.controller.activeViewCount === 0, 5000,
      'closing the last real webview did not report zero views');
    assert.equal(await withTimeout(decision, 5000, 'closing the last view did not cancel the pending decider'),
      'cancelled');
    const after = fixture.controller.snapshot().state;
    const settled = after.approvals.find(a => a.requestId === card.requestId);
    assert.equal(settled?.status, 'cancelled');
    assert.equal(settled?.reason, 'view_closed');
    assert.equal(after.turnState, 'running', 'closing a view cancels approvals but must not settle the turn');
    assert.deepEqual(fixture.client.cancelCalls, [], 'view loss must not auto-allow or send session/cancel');
  } finally {
    if (prompt) {
      fixture.client.promptRequests[0]?.d.resolve({ stopReason: 'cancelled' });
      await prompt.catch(() => undefined);
    }
    if (decision) await decision.catch(() => undefined);
    host.dispose();
    fixture.controller.dispose();
  }
}

function resolvePwshExecutable(): string {
  const configured = process.env.DSH_PWSH_EXE;
  if (configured) {
    assert.ok(fs.existsSync(configured), 'DSH_PWSH_EXE must point to an installed pwsh.exe');
    return configured;
  }
  const located = spawnSync('where.exe', ['pwsh.exe'], { encoding: 'utf8', windowsHide: true });
  const candidate = (located.stdout ?? '').split(/\r?\n/).map(line => line.trim())
    .find(line => line.length > 0 && fs.existsSync(line));
  assert.ok(candidate, 'pwsh.exe was not found on PATH; the real Shell Integration test cannot run');
  return candidate;
}

/**
 * Real user opt-in -> real pwsh.exe Shell Integration failure -> host-owned attach -> terminal close cleanup.
 * All waits throw on timeout; a missing shell integration or failure record is never skipped.
 */
async function terminalFailureFixture(api: DshExtensionTestApi): Promise<void> {
  const dshConfig = vscode.workspace.getConfiguration('dsh');
  assert.equal(dshConfig.get('terminalContext.enabled'), false, 'Terminal capture must be off before opt-in');
  let terminal: vscode.Terminal | undefined;
  let failure: unknown;
  try {
    await dshConfig.update('terminalContext.enabled', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => api.terminalCaptureEnabled === true, 10000,
      'Enabling dsh.terminalContext.enabled did not enable capture');
    await vscode.commands.executeCommand('vscode-dsh.addTerminalFailureToChat');
    await sleep(150);
    assert.equal(api.snapshot().draft.chips.length, 1, 'Enabled capture without a failure record attaches nothing');
    assert.equal(api.hasTerminalFailure, false, 'No captured terminal failure may exist before a real failing command');

    const created = vscode.window.createTerminal({
      name: 'DSH real Shell Integration fixture',
      shellPath: resolvePwshExecutable(),
      cwd: vscode.workspace.workspaceFolders![0]!.uri,
      isTransient: true,
    });
    terminal = created;
    created.show(true);
    const shellIntegration = await waitForValue(() => terminal?.shellIntegration, 30000,
      'pwsh.exe did not activate real VS Code Shell Integration');
    const marker = 'DSH_TERMINAL_FAILURE_' + randomUUID().replace(/-/g, '');
    const command = `Write-Output '${marker}'; cmd.exe /d /c 'exit 7'`;
    shellIntegration.executeCommand(command);
    await waitFor(() => api.hasTerminalFailure === true, 30000,
      'The real Shell Integration failure stream did not settle in the host collector');
    const beforeAttach = api.snapshot();
    const userItemsBeforeAttach = beforeAttach.items.filter(item => item.type === 'user').length;
    await vscode.commands.executeCommand('vscode-dsh.addTerminalFailureToChat');
    await waitFor(() => api.snapshot().draft.chips.some(chip => chip.kind === 'terminal'), 5000,
      'The host command did not attach the real terminal failure');
    const afterAttach = api.snapshot();
    const terminalChips = afterAttach.draft.chips.filter(chip => chip.kind === 'terminal');
    assert.equal(terminalChips.length, 1, 'Exactly one real terminal failure chip must be attached');
    const terminalChip = terminalChips[0]!;
    assert.ok(terminalChip.content.includes(marker),
      'The terminal chip must include the unique non-sensitive output marker');
    // VS Code's bundled PowerShell Shell Integration reports only 0/1 via `$?` (D;FakeCode),
    // even when the last command exits 7. Assert the real non-zero code exactly; arbitrary
    // exit-code pass-through is covered by the collector unit tests.
    assert.equal(terminalChip.exitCode, 1, 'PowerShell Shell Integration must report the command failure as exit code 1');
    assert.ok(terminalChip.id.startsWith('terminal-'), 'The terminal chip must come from the host collector');
    assert.equal(afterAttach.draft.chips.length, beforeAttach.draft.chips.length + 1,
      'Attaching the real terminal failure must add exactly one chip');
    assert.equal(afterAttach.turnState, 'idle', 'Attaching a terminal failure must not submit a prompt');
    assert.equal(afterAttach.items.filter(item => item.type === 'user').length, userItemsBeforeAttach,
      'Attaching a terminal failure must not add a user item');
    assertDraftTextUnchanged(afterAttach.draft.text, beforeAttach.draft.text,
      'Attaching a terminal failure must not change draft text');

    created.dispose();
    terminal = undefined;
    await waitFor(() => api.hasTerminalFailure === false, 5000,
      'Closing the real terminal must clear the retained terminal failure');
    const beforeRepeat = api.snapshot();
    await vscode.commands.executeCommand('vscode-dsh.addTerminalFailureToChat');
    await sleep(150);
    const afterRepeat = api.snapshot();
    assert.deepEqual(afterRepeat.draft.chips.map(chip => chip.id), beforeRepeat.draft.chips.map(chip => chip.id),
      'Attaching again after terminal close must not duplicate a chip');
    assert.equal(afterRepeat.turnState, 'idle', 'A no-op terminal attach must not submit a prompt');
    assert.equal(afterRepeat.items.filter(item => item.type === 'user').length, userItemsBeforeAttach,
      'A no-op terminal attach must not add a user item');
    assertDraftTextUnchanged(afterRepeat.draft.text, beforeRepeat.draft.text,
      'A no-op terminal attach must not change draft text');
  } catch (error) {
    failure = error;
  } finally {
    try { terminal?.dispose(); } catch { /* best-effort terminal cleanup */ }
    try {
      await dshConfig.update('terminalContext.enabled', false, vscode.ConfigurationTarget.Global);
      await waitFor(() => api.terminalCaptureEnabled === false, 10000,
        'Disabling dsh.terminalContext.enabled did not disable capture');
    } catch (cleanupError) {
      if (!failure) failure = cleanupError;
    }
  }
  if (failure) throw failure;
}

/** Hiding the real editor WebviewPanel (without disposing it) must cancel a pending approval as view_closed. */
async function viewVisibilityFixture(extensionUri: vscode.Uri): Promise<void> {
  const fixture = await readyFixture(0);
  const host = new DshViewHost(extensionUri, () => {}, {
    onViewCountChange: count => fixture.controller.setViewCount(count),
  });
  let prompt: Promise<void> | undefined;
  let decision: Promise<PermissionDeciderOutcome> | undefined;
  try {
    host.openEditorTab();
    await waitFor(() => fixture.controller.activeViewCount === 1, 5000,
      'the real editor WebviewPanel was not reported to the session');
    prompt = (await startFixtureTurn(fixture)).prompt;
    decision = fixturePermission(fixture.controller, 'fixture-view-hidden-tool', new AbortController().signal);
    const card = await waitForValue(
      () => fixture.controller.snapshot().state.approvals.find(a => a.status === 'pending'),
      3000, 'fixture approval card did not appear');
    await waitForValue(() => {
      const current = editorTabs();
      return current.length > 0 ? current : undefined;
    }, 5000, 'the DshViewHost editor WebviewPanel must be open');
    await openCodeTabInDshEditorGroup('fixture-hidden-editor.ts');
    await waitFor(() => host.viewCount === 0, 5000,
      'the background editor WebviewPanel must not count as a live view');
    await waitFor(() => fixture.controller.activeViewCount === 0, 5000,
      'hiding the last editor WebviewPanel did not report zero views');
    assert.equal(await withTimeout(decision, 5000, 'hiding the last view did not cancel the pending decider'),
      'cancelled');
    const after = fixture.controller.snapshot().state;
    const settled = after.approvals.find(a => a.requestId === card.requestId);
    assert.equal(settled?.status, 'cancelled');
    assert.equal(settled?.reason, 'view_closed');
    assert.equal(after.turnState, 'running',
      'hiding a view cancels approvals but must not settle the turn');
    assert.deepEqual(fixture.client.cancelCalls, [],
      'view visibility loss must not auto-allow or send session/cancel');
    host.openEditorTab();
    await waitFor(() => host.viewCount === 1 && fixture.controller.activeViewCount === 1, 5000,
      'revealing the background editor WebviewPanel did not restore its live view');
  } finally {
    if (prompt) {
      fixture.client.promptRequests[0]?.d.resolve({ stopReason: 'cancelled' });
      await prompt.catch(() => undefined);
    }
    if (decision) await decision.catch(() => undefined);
    host.dispose();
    fixture.controller.dispose();
  }
}

interface PackageContribution {
  commands?: Array<{ command?: string }>;
  configuration?: { properties?: Record<string, { default?: unknown; scope?: string }> };
}

interface P3HostFixture {
  client: MockAgentClient;
  controller: SessionController;
  service: CheckpointService;
  provider: CheckpointDiffProvider;
  providerRegistration: vscode.Disposable;
  root: string;
  storeRoot: string;
  confirmCalls: string[];
  confirmDecision: { value: boolean };
  recoveryConfirmCalls: Array<{ action: string; turnId: string }>;
  recoveryDecision: { value: boolean };
  setRecoveryHook: (fn?: (action: 'reconcile' | 'accept' | 'clear', turnId: string) => Promise<void>) => void;
}

/** Real VS Code dirty buffers, exactly as the production composition root supplies them. */
function p3DirtyDocuments(): { listDirtyPaths(): string[] } {
  return {
    listDirtyPaths: () => vscode.workspace.textDocuments
      .filter(document => document.isDirty)
      .map(document => document.uri.scheme === 'file' ? document.uri.fsPath : document.uri.toString()),
  };
}

async function readyP3HostFixture(): Promise<P3HostFixture> {
  const workspaceRoot = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const root = path.join(workspaceRoot, 'p3-host-fixture-' + randomUUID().slice(0, 8));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'line1\n', 'utf8');
  fs.writeFileSync(path.join(root, 'old.ts'), 'old content\n', 'utf8');
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p3-host-store-'));
  const dirtyDocuments = p3DirtyDocuments();
  const service = new CheckpointService({
    rootDir: storeRoot, workspaceRoot: root, minFreeBytes: 0, dirtyDocumentAdapter: dirtyDocuments,
  });
  const provider = new CheckpointDiffProvider(service);
  const providerRegistration = vscode.workspace.registerTextDocumentContentProvider(
    CheckpointDiffProvider.scheme, provider);
  const client = new MockAgentClient(defaultCapabilities());
  const confirmCalls: string[] = [];
  const confirmDecision = { value: false };
  const recoveryConfirmCalls: Array<{ action: string; turnId: string }> = [];
  const recoveryDecision = { value: false };
  const recoveryHookHolder: {
    fn?: (action: 'reconcile' | 'accept' | 'clear', turnId: string) => Promise<void>;
  } = {};
  const controller = new SessionController('en', () => {}, {
    createId: () => 'p3-turn-' + (++fixtureSeq),
    shutdownTimeoutMs: 500,
    initialViewCount: 1,
    checkpoint: service,
    dirtyDocumentAdapter: dirtyDocuments,
    confirmCheckpointClear: (turnId: string) => {
      confirmCalls.push(turnId);
      return confirmDecision.value;
    },
    confirmCheckpointRecovery: async (action, turnId) => {
      recoveryConfirmCalls.push({ action, turnId });
      await recoveryHookHolder.fn?.(action, turnId);
      return recoveryDecision.value;
    },
  });
  const capabilities = client.capabilities;
  controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities },
    { client, connectionId: 'p3-fixture-conn', root, capabilities });
  const newRequest = client.newRequests[0];
  assert.ok(newRequest, 'P3 fixture client must request a new session');
  newRequest.d.resolve({ sessionId: 'p3-session', configOptions: [] });
  await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000,
    'P3 fixture session did not become ready');
  return {
    client, controller, service, provider, providerRegistration, root, storeRoot,
    confirmCalls, confirmDecision, recoveryConfirmCalls, recoveryDecision,
    setRecoveryHook: fn => { recoveryHookHolder.fn = fn; },
  };
}

async function closeFixtureEditors(root: string): Promise<void> {
  const tabs: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input instanceof vscode.TabInputText && input.uri.scheme === 'file' &&
          (input.uri.fsPath === root || input.uri.fsPath.startsWith(root + path.sep))) {
        tabs.push(tab);
      } else if (input instanceof vscode.TabInputTextDiff &&
          (input.original.scheme === CheckpointDiffProvider.scheme ||
            input.modified.scheme === CheckpointDiffProvider.scheme)) {
        tabs.push(tab);
      }
    }
  }
  if (tabs.length > 0) await vscode.window.tabGroups.close(tabs);
}

/**
 * Real P3 host fixture: real CheckpointService manifests/CAS, real native content provider and
 * TextDocumentContentProvider reads, real VS Code dirty TextDocuments, real vscode.diff command,
 * and the real review/restore/accept/clear lifecycle. Only the agent RPC peer is mocked.
 */
async function p3CheckpointHostFixture(): Promise<void> {
  const fixture = await readyP3HostFixture();
  const { client, controller, service, provider, root } = fixture;
  let prompt: Promise<void> | undefined;
  try {
    // ---- Turn 1: preparing lock -> sealed real baseline -> real reconcile review ----
    const firstDraft = 'P3 real engine lifecycle ' + randomUUID().slice(0, 8);
    let state = controller.snapshot().state;
    controller.edit({
      type: 'draft/update', draftEpoch: state.draftEpoch, clientId: 'p3-host-view',
      sequence: ++fixtureSeq, editId: 'p3-edit-' + fixtureSeq, text: firstDraft,
    });
    state = controller.snapshot().state;
    assert.equal(state.draft.text, firstDraft);
    const firstPrompt = controller.prompt({
      operationId: 'p3-op-' + randomUUID().slice(0, 8), draftEpoch: state.draftEpoch,
    });
    prompt = firstPrompt;
    assert.equal(controller.snapshot().state.turnState, 'preparing',
      'A protected prompt must enter preparing synchronously before baseline I/O');
    const turnId = controller.snapshot().state.activeTurnId;
    assert.ok(turnId, 'The preparing turn must expose its host-issued turnId');
    assert.equal(client.promptRequests.length, 0, 'Prompt RPC must not be sent before the baseline is sealed');
    await waitFor(() => client.promptRequests.length === 1, 15000, 'Real baseline did not complete');
    assert.equal(controller.snapshot().state.turnState, 'running');
    assert.ok((await service.store.listTurnIds()).includes(turnId),
      'The real baseline manifest must exist before the Prompt RPC');
    const promptRequest = client.promptRequests[0]!;

    // Simulate the agent editing the real workspace while the turn runs.
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'line1\nline2\n', 'utf8');
    fs.writeFileSync(path.join(root, 'added.ts'), 'brand new\n', 'utf8');
    fs.unlinkSync(path.join(root, 'old.ts'));
    promptRequest.d.resolve({ stopReason: 'end_turn' });
    await firstPrompt;
    prompt = undefined;
    await waitFor(() => controller.snapshot().state.turnState === 'review', 15000,
      'The real reconcile did not enter review');
    assert.equal(controller.snapshot().state.checkpoint?.reconciled, true);
    let cp = controller.snapshot().state.checkpoint!;
    assert.equal(cp.turnId, turnId);
    const byPath = new Map(cp.changes.map(change => [change.pathKey, change] as const));
    assert.deepEqual([...byPath.keys()].sort(), ['added.ts', 'old.ts', 'src/a.ts']);
    assert.equal(byPath.get('added.ts')?.changeType, 'added');
    assert.equal(byPath.get('old.ts')?.changeType, 'deleted');
    assert.equal(byPath.get('src/a.ts')?.changeType, 'modified');
    const modified = byPath.get('src/a.ts')!;
    const added = byPath.get('added.ts')!;
    const deleted = byPath.get('old.ts')!;

    // Only the live review turn + its host-issued fileId may request a native frozen diff.
    assert.deepEqual(controller.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId, fileId: modified.fileId, revision: cp.revision,
    }), { turnId, fileId: modified.fileId });
    assert.equal(controller.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId, fileId: modified.fileId, revision: cp.revision + 1,
    }), undefined, 'A stale review revision must not open a diff');
    assert.equal(controller.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId, fileId: 'f'.repeat(64), revision: cp.revision,
    }), undefined, 'An unknown fileId in the live review must not open a diff');
    assert.equal(controller.resolveCheckpointDiffTarget({
      type: 'diff/open', turnId, fileId: modified.fileId, revision: cp.revision, uri: 'file:///workspace/src/a.ts',
    }), undefined, 'Extra URI/path/hash fields must be rejected');

    // ---- Frozen diff: live disk diverges before the provider is consulted ----
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'EXTERNAL EDIT\n', 'utf8');
    const modifiedUris = provider.issueDiffUris(turnId, modified.fileId);
    assert.equal(modifiedUris.before.scheme, CheckpointDiffProvider.scheme);
    assert.equal(modifiedUris.before.path.includes(turnId), false, 'The URI must not embed turnId');
    assert.equal(modifiedUris.before.path.includes(modified.fileId), false, 'The URI must not embed fileId');
    assert.equal(modifiedUris.before.path.includes('src/a.ts'), false, 'The URI must not embed a path');
    const beforeDoc = await vscode.workspace.openTextDocument(modifiedUris.before);
    const afterDoc = await vscode.workspace.openTextDocument(modifiedUris.after);
    assert.equal(beforeDoc.getText(), 'line1\n');
    assert.equal(afterDoc.getText(), 'line1\nline2\n',
      'Native diff content must come from sealed CAS bytes, not the live EXTERNAL EDIT');

    // Empty sides for added/deleted files are real empty documents through the content provider.
    const addedUris = provider.issueDiffUris(turnId, added.fileId);
    assert.equal((await vscode.workspace.openTextDocument(addedUris.before)).getText(), '',
      'An added file has an empty before side');
    assert.equal((await vscode.workspace.openTextDocument(addedUris.after)).getText(), 'brand new\n');
    const deletedUris = provider.issueDiffUris(turnId, deleted.fileId);
    assert.equal((await vscode.workspace.openTextDocument(deletedUris.before)).getText(), 'old content\n');
    assert.equal((await vscode.workspace.openTextDocument(deletedUris.after)).getText(), '',
      'A deleted file has an empty after side');

    // An unknown opaque token never reads a workspace file; the real VS Code provider returns ''.
    const forgedDoc = await vscode.workspace.openTextDocument(vscode.Uri.from({
      scheme: CheckpointDiffProvider.scheme, path: '/forged-' + randomUUID().replace(/-/g, ''),
    }));
    assert.equal(forgedDoc.getText(), '', 'A forged checkpoint URI must resolve to an empty document');

    // Real native diff command opens a TabInputTextDiff over the frozen provider URIs.
    await vscode.commands.executeCommand('vscode.diff', modifiedUris.before, modifiedUris.after,
      'DSH checkpoint frozen diff ' + turnId);
    const diffTab = await waitForValue(() => {
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          if (tab.input instanceof vscode.TabInputTextDiff &&
              tab.input.original.toString() === modifiedUris.before.toString() &&
              tab.input.modified.toString() === modifiedUris.after.toString()) return tab;
        }
      }
      return undefined;
    }, 10000, 'vscode.diff did not open a native text diff tab for the frozen checkpoint pair');
    await vscode.window.tabGroups.close(diffTab);

    // ---- Restore preflight with a real dirty TextDocument, then a real restore ----
    // Restore the workspace to the exact sealed turn-end state: src/a.ts modified, added.ts present,
    // and old.ts still deleted (resurrecting it would legitimately block restore as TARGET_RECREATED).
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'line1\nline2\n', 'utf8');
    fs.writeFileSync(path.join(root, 'added.ts'), 'brand new\n', 'utf8');
    const notePath = path.join(root, 'dirty-note.txt');
    fs.writeFileSync(notePath, 'clean on disk\n', 'utf8');
    const noteDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(notePath));
    const noteEditor = await vscode.window.showTextDocument(noteDoc, {
      preview: false, viewColumn: vscode.ViewColumn.One,
    });
    const edited = await noteEditor.edit(builder => {
      builder.replace(new vscode.Range(0, 0, 0, noteDoc.lineAt(0).text.length), 'unsaved dirty buffer');
    });
    assert.equal(edited, true, 'The fixture editor must accept an unsaved edit');
    await waitFor(() => noteDoc.isDirty, 5000, 'The real editor buffer did not become dirty');
    // Whole-turn restore requires every change to be explicitly reviewed (acknowledged) first.
    for (const change of cp.changes) {
      const current = controller.snapshot().state.checkpoint!;
      controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId, fileId: change.fileId,
        operationId: 'p3-review-' + randomUUID().slice(0, 8), revision: current.revision,
      });
    }
    cp = controller.snapshot().state.checkpoint!;
    assert.ok(cp.changes.every(change => change.reviewState === 'acknowledged'));

    // Unreviewed/kept items cannot bypass host review gates: verify a kept file blocks whole-turn restore.
    controller.keepCheckpointFile({
      type: 'checkpoint/keepFile', turnId, fileId: added.fileId,
      operationId: 'p3-keep-' + randomUUID().slice(0, 8), revision: cp.revision,
    });
    cp = controller.snapshot().state.checkpoint!;
    await controller.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId, operationId: 'p3-restore-unreviewed-' + randomUUID().slice(0, 8),
      revision: cp.revision,
    });
    cp = controller.snapshot().state.checkpoint!;
    assert.equal(cp.lastResult, null, 'A whole-turn restore with a kept item must not reach the engine');
    // Single-file kept restore is likewise rejected with zero writes.
    await controller.restoreCheckpointFile({
      type: 'checkpoint/revertFile', turnId, fileId: added.fileId,
      operationId: 'p3-file-kept-' + randomUUID().slice(0, 8), revision: cp.revision,
    });
    assert.equal(controller.snapshot().state.checkpoint?.lastResult, null,
      'A kept file must not be restorable individually');
    controller.reviewCheckpointFile({
      type: 'checkpoint/reviewFile', turnId, fileId: added.fileId,
      operationId: 'p3-rereview-' + randomUUID().slice(0, 8), revision: cp.revision,
    });
    cp = controller.snapshot().state.checkpoint!;
    await controller.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId, operationId: 'p3-restore-dirty-' + randomUUID().slice(0, 8),
      revision: cp.revision,
    });
    cp = controller.snapshot().state.checkpoint!;
    assert.equal(controller.snapshot().state.turnState, 'review', 'A blocked restore must keep the review open');
    assert.equal(cp.lastResult?.status, 'blocked', 'Real dirty TextDocuments must block restore preflight');
    assert.ok(cp.lastResult?.issues.some(issue => issue.code === 'DIRTY_DOCUMENTS'));
    assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), 'line1\nline2\n',
      'A blocked restore must not write any target');
    await noteDoc.save();
    await waitFor(() => !noteDoc.isDirty, 5000, 'Saving the fixture editor did not clear its dirty state');

    cp = controller.snapshot().state.checkpoint!;
    await controller.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId, operationId: 'p3-restore-' + randomUUID().slice(0, 8),
      revision: cp.revision,
    });
    state = controller.snapshot().state;
    assert.equal(state.turnState, 'review', 'Restore must not accept or close the review');
    const restoreResult = state.checkpoint?.lastResult;
    assert.equal(restoreResult?.status, 'restored',
      'Real restore was not restored: ' + JSON.stringify({
        status: restoreResult?.status,
        issues: restoreResult?.issues.map(issue => issue.code),
        counts: restoreResult?.counts,
        dirtySchemes: vscode.workspace.textDocuments.filter(document => document.isDirty)
          .map(document => document.uri.scheme),
      }));
    assert.deepEqual(state.checkpoint?.lastResult?.counts, { restored: 3, failed: 0, skipped: 0, kept: 0 });
    assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), 'line1\n');
    assert.equal(fs.readFileSync(path.join(root, 'old.ts'), 'utf8'), 'old content\n');
    assert.equal(fs.existsSync(path.join(root, 'added.ts')), false);

    // The frozen turn-end side stays frozen even after the workspace was restored to baseline.
    const afterRestoreUris = provider.issueDiffUris(turnId, modified.fileId);
    assert.equal(await provider.provideTextDocumentContent(afterRestoreUris.after), 'line1\nline2\n',
      'Frozen diff content must not follow the restored workspace file');

    // ---- Accept through the real extension dispatch entry point; no workspace writes ----
    cp = controller.snapshot().state.checkpoint!;
    const acceptMessage = { type: 'checkpoint/acceptTurn' as const, turnId, operationId: 'p3-accept-' + randomUUID().slice(0, 8), revision: cp.revision };
    assert.equal(isWebviewMessage(acceptMessage), true);
    assert.equal(dispatchSessionMessage(acceptMessage, controller), true);
    await waitFor(() => controller.snapshot().state.turnState === 'idle', 5000,
      'Accept via dispatchSessionMessage did not close the review');
    assert.equal(controller.snapshot().state.checkpoint, undefined);
    assert.equal(controller.resolveCheckpointDiffTarget({ type: 'diff/open', turnId, fileId: modified.fileId }), undefined,
      'Only the live review turn may resolve diff targets');

    // ---- Turn 2: real review + host-confirmed clear vs. non-force cleanup ----
    state = controller.snapshot().state;
    controller.edit({
      type: 'draft/update', draftEpoch: state.draftEpoch, clientId: 'p3-host-view',
      sequence: ++fixtureSeq, editId: 'p3-edit-' + fixtureSeq, text: 'P3 second protected turn ' + randomUUID().slice(0, 6),
    });
    state = controller.snapshot().state;
    const secondPrompt = controller.prompt({
      operationId: 'p3-op-' + randomUUID().slice(0, 8), draftEpoch: state.draftEpoch,
    });
    prompt = secondPrompt;
    await waitFor(() => client.promptRequests.length === 2, 15000, 'Second real baseline did not complete');
    const turnId2 = controller.snapshot().state.activeTurnId;
    assert.ok(turnId2, 'The second protected turn must expose its host-issued turnId');
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'line1\nsecond turn\n', 'utf8');
    client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await secondPrompt;
    prompt = undefined;
    await waitFor(() => controller.snapshot().state.turnState === 'review' &&
      controller.snapshot().state.checkpoint?.turnId === turnId2, 15000,
      'Second real reconcile did not enter review');
    let cp2 = controller.snapshot().state.checkpoint!;
    assert.deepEqual(cp2.changes.map(change => change.pathKey), ['src/a.ts']);

    // Declining the host confirmation must not delete the unaccepted snapshot or close review.
    fixture.confirmDecision.value = false;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: turnId2, operationId: 'p3-clear-denied-' + randomUUID().slice(0, 8),
      revision: cp2.revision,
    });
    assert.deepEqual(fixture.confirmCalls, [turnId2]);
    assert.equal(controller.snapshot().state.turnState, 'review');
    assert.equal(controller.snapshot().state.checkpoint?.busy, false);
    assert.ok((await service.store.listTurnIds()).includes(turnId2),
      'An unconfirmed clear must retain the pending checkpoint snapshot');

    // Confirming lets the controller force-delete internally; Webview never supplies force.
    fixture.confirmDecision.value = true;
    cp2 = controller.snapshot().state.checkpoint!;
    const secondFileId = cp2.changes[0]!.fileId;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: turnId2, operationId: 'p3-clear-confirmed-' + randomUUID().slice(0, 8),
      revision: cp2.revision,
    });
    assert.deepEqual(fixture.confirmCalls, [turnId2, turnId2]);
    assert.equal(controller.snapshot().state.turnState, 'idle');
    assert.equal(controller.snapshot().state.checkpoint, undefined);
    assert.equal((await service.store.listTurnIds()).includes(turnId2), false,
      'A host-confirmed clear must remove the pending turn snapshot');
    assert.ok((await service.store.listTurnIds()).includes(turnId),
      'The accepted turn snapshot is retained until explicit cleanup');

    // A real issued mapping whose snapshot/CAS content is gone must reject as a read error,
    // never masquerade as the legitimate empty side of an added/deleted file.
    const missingUris = provider.issueDiffUris(turnId2, secondFileId);
    await assert.rejects(provider.provideTextDocumentContent(missingUris.after),
      'Missing real CAS content for an issued mapping must surface as a provider read error');

    // ---- Real provider revocation/dispose, then non-force accepted-turn cleanup ----
    const staleUris = provider.issueDiffUris(turnId, modified.fileId);
    assert.equal(await provider.provideTextDocumentContent(staleUris.after), 'line1\nline2\n');
    provider.invalidate();
    assert.equal(await provider.provideTextDocumentContent(staleUris.after), '',
      'Invalidating the provider generation must revoke old tokens');
    const freshUris = provider.issueDiffUris(turnId, modified.fileId);
    assert.equal(await provider.provideTextDocumentContent(freshUris.after), 'line1\nline2\n');
    provider.dispose();
    assert.equal(await provider.provideTextDocumentContent(freshUris.after), '',
      'A disposed provider must return no content');
    assert.equal(provider.liveMappingCount, 0);

    await controller.clearCheckpoint({ type: 'checkpoint/clear', operationId: 'p3-clear-accepted-' + randomUUID().slice(0, 8), revision: 0 });
    assert.equal(fixture.confirmCalls.length, 2,
      'Global accepted-turn cleanup must not invoke the destructive confirmation');
    assert.deepEqual(await service.store.listTurnIds(), [],
      'Accepted turns must be cleaned without force while unaccepted reviews were already handled explicitly');
  } finally {
    if (prompt) {
      const pendingRequest = client.promptRequests[client.promptRequests.length - 1];
      pendingRequest?.d.resolve({ stopReason: 'cancelled' });
      await prompt.catch(() => undefined);
    }
    try { await closeFixtureEditors(root); } catch { /* best-effort editor cleanup */ }
    fixture.providerRegistration.dispose();
    fixture.provider.dispose();
    controller.dispose();
    await removeDirWithRetry(root);
    await removeDirWithRetry(fixture.storeRoot);
  }
}

function setFixtureDraft(controller: SessionController, text: string): void {
  controller.edit({
    type: 'draft/update', draftEpoch: controller.snapshot().state.draftEpoch,
    clientId: 'p3-new-fixture', sequence: ++fixtureSeq, editId: 'p3-fixture-edit-' + fixtureSeq, text,
  });
}

function reviewAllChanges(controller: SessionController, turnId: string): void {
  for (const change of controller.snapshot().state.checkpoint?.changes ?? []) {
    const current = controller.snapshot().state.checkpoint!;
    controller.reviewCheckpointFile({
      type: 'checkpoint/reviewFile', turnId, fileId: change.fileId,
      operationId: 'p3-ack-' + randomUUID().slice(0, 8), revision: current.revision,
    });
  }
}

/** Real separate OS process running CheckpointService against the same store and workspace. */
async function preparePeerRunner(extensionPath: string): Promise<{
  run(mode: 'reconcile' | 'accept', turnId: string, storeRoot: string, workspaceRoot: string): Promise<{ pid: number; digest?: string }>;
  dispose(): void;
}> {
  const dir = path.join(extensionPath, 'out', 'integration', 'peer-' + randomUUID().slice(0, 8));
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, 'entry.ts');
  const bundle = path.join(dir, 'peer.cjs');
  fs.writeFileSync(entry, [
    "import { CheckpointService } from '../../../src/extension/checkpoint/service';",
    "const service = new CheckpointService({",
    "  rootDir: process.env.PEER_STORE_ROOT!,",
    "  workspaceRoot: process.env.PEER_WORKSPACE_ROOT!,",
    "  minFreeBytes: 0,",
    "  dirtyDocumentAdapter: { listDirtyPaths: () => [] },",
    "});",
    "async function main(): Promise<void> {",
    "  const mode = process.argv[2];",
    "  const turnId = process.argv[3]!;",
    "  const workspaceRoot = process.env.PEER_WORKSPACE_ROOT!;",
    "  if (mode === 'reconcile') {",
    "    const manifest = await service.reconcile({ turnId, workspaceRoot, outcome: 'completed', captureSource: 'turn_end' });",
    "    process.stdout.write(JSON.stringify({ pid: process.pid, digest: manifest.digest }));",
    "    return;",
    "  }",
    "  if (mode === 'accept') {",
    "    await service.markAccepted(turnId);",
    "    process.stdout.write(JSON.stringify({ pid: process.pid }));",
    "    return;",
    "  }",
    "  throw new Error('unknown peer mode: ' + String(mode));",
    "}",
    "main().catch(error => { process.stderr.write(String(error && error.stack ? error.stack : error)); process.exit(1); });",
  ].join('\n'), 'utf8');
  const req = createRequire(path.join(extensionPath, 'package.json'));
  const esbuild = req('esbuild') as { buildSync(options: Record<string, unknown>): void };
  esbuild.buildSync({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', target: 'node20',
    outfile: bundle, logLevel: 'silent',
  });
  return {
    run(mode, turnId, storeRoot, workspaceRoot) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [bundle, mode, turnId], {
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            PEER_STORE_ROOT: storeRoot,
            PEER_WORKSPACE_ROOT: workspaceRoot,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('peer process timed out for ' + mode));
        }, 30_000);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => {
          clearTimeout(timer);
          if (code !== 0) { reject(new Error('peer process exited ' + code + ': ' + stderr)); return; }
          try {
            const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
            resolve(JSON.parse(line) as { pid: number; digest?: string });
          } catch (error) { reject(error); }
        });
      });
    },
    dispose() { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); },
  };
}

/** P3-B1: dirty baseline sends zero Prompt and writes zero baseline; saving allows it; no-store fails closed. */
async function p3DirtyBaselineAndStorageFixture(): Promise<void> {
  const fixture = await readyP3HostFixture();
  const { client, controller, service, root } = fixture;
  let noStoreSession: SessionController | undefined;
  try {
    const dirtyPath = path.join(root, 'dirty-baseline.ts');
    fs.writeFileSync(dirtyPath, 'export const value = 1;\n', 'utf8');
    const dirtyDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(dirtyPath));
    const editor = await vscode.window.showTextDocument(dirtyDoc, { preview: false, viewColumn: vscode.ViewColumn.One });
    assert.equal(await editor.edit(builder => {
      builder.replace(new vscode.Range(0, 0, 0, dirtyDoc.lineAt(0).text.length), 'export const value = 99;');
    }), true);
    await waitFor(() => dirtyDoc.isDirty, 5000, 'Real dirty baseline buffer did not become dirty');
    const draftText = 'P3 dirty baseline prompt ' + randomUUID().slice(0, 8);
    setFixtureDraft(controller, draftText);
    const idsBefore = await service.store.listTurnIds();
    const first = controller.prompt({
      operationId: 'p3-dirty-op-' + randomUUID().slice(0, 8), draftEpoch: controller.snapshot().state.draftEpoch,
    });
    assert.equal(controller.snapshot().state.turnState, 'preparing', 'Dirty prompt must synchronously enter preparing');
    assert.equal(client.promptRequests.length, 0);
    await withTimeout(first, 20_000, 'Dirty baseline rejection did not settle');
    assert.equal(controller.snapshot().state.turnState, 'idle');
    assert.equal(client.promptRequests.length, 0, 'Dirty baseline must produce zero Prompt RPCs');
    assert.deepEqual(await service.store.listTurnIds(), idsBefore, 'Dirty baseline must commit zero baseline manifests');
    assert.equal(controller.snapshot().state.draft.text, draftText, 'Draft must survive dirty baseline rejection');
    const dirtyError = controller.snapshot().state.error;
    assert.ok(dirtyError && dirtyError.message.includes('DIRTY_DOCUMENTS'), 'Expected DIRTY_DOCUMENTS error: ' + dirtyError?.message);
    assert.ok(/save/i.test(dirtyError.message), 'Dirty baseline error must tell the user to save: ' + dirtyError.message);

    assert.equal(await dirtyDoc.save(), true);
    await waitFor(() => !dirtyDoc.isDirty, 5000, 'Saving dirty baseline document did not clear dirty flag');
    const second = controller.prompt({
      operationId: 'p3-clean-op-' + randomUUID().slice(0, 8), draftEpoch: controller.snapshot().state.draftEpoch,
    });
    assert.equal(controller.snapshot().state.turnState, 'preparing');
    await waitFor(() => client.promptRequests.length === 1, 15_000, 'Clean baseline after save did not reach Prompt RPC');
    const cleanTurnId = controller.snapshot().state.activeTurnId!;
    assert.ok((await service.store.listTurnIds()).includes(cleanTurnId), 'Clean baseline manifest must be persisted');
    client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await withTimeout(second, 20_000, 'Clean protected prompt did not settle');
    await waitFor(() => controller.snapshot().state.turnState === 'idle', 15_000, 'Zero-change clean turn should return to idle');
    assert.equal(controller.snapshot().state.error, null);

    // No storage URI: checkpointStorageRoot never falls back to os.tmpdir()/process.pid.
    assert.equal(checkpointStorageRoot({ storageUri: undefined, globalStorageUri: undefined }), undefined);
    const wsStorage = path.join(root, 'storage-uri-only');
    assert.equal(checkpointStorageRoot({
      storageUri: vscode.Uri.file(wsStorage), globalStorageUri: undefined,
    }), path.join(wsStorage, 'checkpoints'));
    const noStore = new CheckpointService({
      dirtyDocumentAdapter: { listDirtyPaths: () => [] }, minFreeBytes: 0,
    });
    assert.equal(noStore.isStorageAvailable, false);
    const isStorageUnavailable = (err: unknown) => (err as { code?: string })?.code === 'STORAGE_UNAVAILABLE';
    await assert.rejects(noStore.listRecoveryCandidates({ workspaceRoot: root }), isStorageUnavailable);
    await assert.rejects(noStore.createBaseline({ turnId: 'p3-no-storage-baseline', workspaceRoot: root }), isStorageUnavailable);

    const noStoreClient = new MockAgentClient(defaultCapabilities());
    noStoreSession = new SessionController('en', () => {}, {
      checkpoint: noStore, dirtyDocumentAdapter: { listDirtyPaths: () => [] }, shutdownTimeoutMs: 500, initialViewCount: 1,
    });
    let stopCalls = 0;
    const gated = await runStartupCheckpointDiscovery({
      session: noStoreSession, root, lastDiscoveredRoot: undefined,
      stopRuntime: async () => { stopCalls += 1; },
    });
    assert.deepEqual(gated, { lastDiscoveredRoot: undefined, canStart: false, failed: true });
    assert.equal(stopCalls, 1, 'Storage-unavailable discovery must stop runtime before failing closed');
    assert.equal(noStoreSession.snapshot().state.env.state, 'process_error');

    // Even if an already-connected session attempts a protected prompt with no store, Prompt is never sent.
    const caps = noStoreClient.capabilities;
    noStoreSession.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities: caps },
      { client: noStoreClient, connectionId: 'nostore-conn', root, capabilities: caps });
    noStoreClient.newRequests[0]!.d.resolve({ sessionId: 'nostore-session', configOptions: [] });
    await waitFor(() => noStoreSession!.snapshot().state.sessionState === 'ready', 5000, 'No-store session did not become ready');
    setFixtureDraft(noStoreSession, 'no storage must never send prompt');
    await noStoreSession.prompt({
      operationId: 'nostore-prompt-' + randomUUID().slice(0, 8), draftEpoch: noStoreSession.snapshot().state.draftEpoch,
    });
    assert.equal(noStoreClient.promptRequests.length, 0, 'STORAGE_UNAVAILABLE in preparing must send zero Prompt');
    assert.equal(noStoreSession.snapshot().state.turnState, 'idle');
    assert.ok(noStoreSession.snapshot().state.error?.message.includes('STORAGE_UNAVAILABLE'));
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'vscode-dsh-checkpoints-' + process.pid)), false);
  } finally {
    noStoreSession?.dispose();
    try { await closeFixtureEditors(root); } catch { /* best-effort */ }
    fixture.controller.dispose();
    fixture.providerRegistration.dispose();
    fixture.provider.dispose();
    await removeDirWithRetry(root);
    await removeDirWithRetry(fixture.storeRoot);
  }
}

/** Startup gate: discovery completes before start, stale roots do not start, failure blocks and explicit retry recovers. */
async function p3StartupBootDiscoveryFixture(): Promise<void> {
  const workspaceRoot = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(workspaceRoot, 'p3-boot-fixture-')));
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p3-boot-store-'));
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n', 'utf8');
  const service = new CheckpointService({
    rootDir: storeRoot, workspaceRoot: root, minFreeBytes: 0, dirtyDocumentAdapter: { listDirtyPaths: () => [] },
  });
  const session = new SessionController('en', () => {}, { checkpoint: service, shutdownTimeoutMs: 500, initialViewCount: 1 });
  let failSession: SessionController | undefined;
  let resetSession: SessionController | undefined;
  const originalList = service.listRecoveryCandidates.bind(service);
  let listCalls = 0;
  let gate: Promise<void> | undefined;
  let failNext = false;
  service.listRecoveryCandidates = async options => {
    listCalls += 1;
    if (gate) { const current = gate; gate = undefined; await current; }
    if (failNext) { failNext = false; throw new Error('injected discovery failure'); }
    return originalList(options);
  };
  try {
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    let cancelled = false;
    let settled = false;
    let stopCalls = 0;
    const first = runStartupCheckpointDiscovery({
      session, root, lastDiscoveredRoot: undefined,
      stopRuntime: async () => { stopCalls += 1; }, isCancelled: () => cancelled,
    });
    void first.then(() => { settled = true; });
    await sleep(150);
    assert.equal(listCalls, 1);
    assert.equal(settled, false, 'Startup gate must remain pending until read-only discovery finishes');
    cancelled = true;
    release();
    const stale = await first;
    assert.equal(stale.canStart, false, 'A workspace change while discovering must not start the stale runtime');
    assert.equal(stale.failed, false);
    assert.equal(stale.lastDiscoveredRoot, undefined, 'An invalidated scan must not be cached as a discovered root');
    assert.equal(stopCalls, 0);
    assert.equal(session.snapshot().state.env.state, 'checking');
    assert.equal(session.snapshot().state.checkpoint, undefined);

    // Same-root reset while discovering: the invalidated result is superseded, not applied. It
    // caches no root, raises no process_error, starts nothing, and the serial next boot re-reads
    // persisted reviews so the pending turn becomes visible before any Prompt can be sent.
    const pendingTurn = 'p3-boot-pending-' + randomUUID().slice(0, 6);
    await service.createBaseline({ turnId: pendingTurn, workspaceRoot: root });
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\nboot-pending-change\n', 'utf8');
    service.markPromptSent(pendingTurn);
    resetSession = new SessionController('en', () => {}, {
      checkpoint: service, shutdownTimeoutMs: 500, initialViewCount: 1,
    });
    let releaseReset!: () => void;
    gate = new Promise<void>(resolve => { releaseReset = resolve; });
    let resetStopCalls = 0;
    const beforeResetList = listCalls;
    const superseded = runStartupCheckpointDiscovery({
      session: resetSession, root, lastDiscoveredRoot: undefined,
      stopRuntime: async () => { resetStopCalls += 1; },
    });
    await sleep(150);
    assert.equal(listCalls, beforeResetList + 1);
    resetSession.reset({ state: 'checking' });
    releaseReset();
    const supersededResult = await superseded;
    assert.deepEqual(supersededResult, { lastDiscoveredRoot: undefined, canStart: false, failed: false },
      'A same-root reset during discovery must be superseded without caching or starting');
    assert.equal(resetStopCalls, 0, 'A superseded scan must not stop or start a runtime');
    assert.equal(resetSession.snapshot().state.env.state, 'checking', 'Superseded discovery must not raise process_error');
    assert.equal(resetSession.snapshot().state.checkpoint, undefined, 'A stale scan must not project its review');
    setFixtureDraft(resetSession, 'must not send before the pending review is rediscovered');
    await resetSession.prompt({
      operationId: 'p3-superseded-prompt-' + randomUUID().slice(0, 6),
      draftEpoch: resetSession.snapshot().state.draftEpoch,
    });
    assert.equal(resetSession.snapshot().state.activeTurnId, undefined,
      'No Prompt may be dispatched while the superseded scan still blocks startup');

    // The host must not have cached a root: a fresh serial boot rediscovers and shows the review.
    let lastDiscoveredRoot = supersededResult.lastDiscoveredRoot;
    const reboot = await runStartupCheckpointDiscovery({
      session: resetSession, root, lastDiscoveredRoot,
      stopRuntime: async () => { resetStopCalls += 1; },
    });
    assert.deepEqual(reboot, { lastDiscoveredRoot: root, canStart: true, failed: false });
    assert.equal(listCalls, beforeResetList + 2, 'The next serial boot must re-run read-only discovery');
    let resetState = resetSession.snapshot().state;
    assert.equal(resetState.turnState, 'review');
    assert.equal(resetState.checkpoint?.turnId, pendingTurn);
    assert.equal(resetState.checkpoint?.recovery, 'pending');
    assert.equal(resetState.checkpoint?.reconciled, false);
    assert.equal((await service.loadTurn(pendingTurn)).reconcile, null, 'Rediscovery must stay read-only');

    // A same-root host reset after an applied boot is also a discovery boundary: the cached root
    // is cleared and the next boot rediscovers instead of trusting the previous applied result.
    resetSession.reset({ state: 'checking' });
    lastDiscoveredRoot = undefined;
    const afterReset = await runStartupCheckpointDiscovery({
      session: resetSession, root, lastDiscoveredRoot,
      stopRuntime: async () => { resetStopCalls += 1; },
    });
    assert.deepEqual(afterReset, { lastDiscoveredRoot: root, canStart: true, failed: false });
    assert.equal(listCalls, beforeResetList + 3, 'A same-root reset must force a fresh discovery');
    resetState = resetSession.snapshot().state;
    assert.equal(resetState.checkpoint?.turnId, pendingTurn);
    assert.equal(resetState.checkpoint?.recovery, 'pending');

    // Same-root reconnect after applied discovery skips the scan (existing fast path preserved).
    const cacheHit = await runStartupCheckpointDiscovery({
      session: resetSession, root, lastDiscoveredRoot: afterReset.lastDiscoveredRoot,
      stopRuntime: async () => { resetStopCalls += 1; },
    });
    assert.equal(cacheHit.canStart, true);
    assert.equal(listCalls, beforeResetList + 3, 'Same-root reconnect must reuse an applied discovery');

    // Fresh-process failure path: stop runtime, keep session non-ready so Prompt cannot be sent, allow explicit retry.
    failSession = new SessionController('en', () => {}, { checkpoint: service, shutdownTimeoutMs: 500, initialViewCount: 1 });
    failNext = true;
    const failed = await runStartupCheckpointDiscovery({
      session: failSession, root, lastDiscoveredRoot: undefined,
      stopRuntime: async () => { stopCalls += 1; },
    });
    assert.deepEqual(failed, { lastDiscoveredRoot: undefined, canStart: false, failed: true });
    assert.equal(stopCalls, 1);
    assert.equal(failSession.snapshot().state.env.state, 'process_error');
    setFixtureDraft(failSession, 'must not send while discovery failed');
    await failSession.prompt({ operationId: 'p3-discovery-fail-prompt', draftEpoch: failSession.snapshot().state.draftEpoch });
    assert.equal(failSession.snapshot().state.activeTurnId, undefined);
    assert.equal(failSession.snapshot().state.turnState, 'idle');

    const retried = await runStartupCheckpointDiscovery({
      session: failSession, root, lastDiscoveredRoot: failed.lastDiscoveredRoot,
      stopRuntime: async () => { stopCalls += 1; },
    });
    assert.deepEqual(retried, { lastDiscoveredRoot: root, canStart: true, failed: false });
    const callsAfterRetry = listCalls;
    // Same-root env/recheck/reconnect skips discovery again.
    const reconnect = await runStartupCheckpointDiscovery({
      session: failSession, root, lastDiscoveredRoot: retried.lastDiscoveredRoot,
      stopRuntime: async () => { stopCalls += 1; },
    });
    assert.equal(reconnect.canStart, true);
    assert.equal(listCalls, callsAfterRetry, 'Same-root reconnect/recheck must not re-run discovery');
  } finally {
    session.dispose();
    resetSession?.dispose();
    failSession?.dispose();
    await removeDirWithRetry(root);
    await removeDirWithRetry(storeRoot);
  }
}

/** Restart discovery, real Webview recoverTurn routing, cross-process settle refresh and restart_recovery source. */
async function p3RestartRecoveryWebviewAndCrossProcessFixture(extensionPath: string): Promise<void> {
  const workspaceRoot = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(workspaceRoot, 'p3-restart-fixture-')));
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p3-restart-store-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'a1\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src/b.ts'), 'b1\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src/c.ts'), 'c1\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src/d.ts'), 'd1\n', 'utf8');
  const dirtyDocuments = p3DirtyDocuments();
  const service = new CheckpointService({
    rootDir: storeRoot, workspaceRoot: root, minFreeBytes: 0, dirtyDocumentAdapter: dirtyDocuments,
  });
  const turnA = 'p3-orphan-a-' + randomUUID().slice(0, 6);
  const turnB = 'p3-orphan-b-' + randomUUID().slice(0, 6);
  const turnC = 'p3-orphan-c-' + randomUUID().slice(0, 6);
  const turnD = 'p3-orphan-d-' + randomUUID().slice(0, 6);
  const baseNow = Date.now() - 600_000;
  const orphanSpecs = [
    { turnId: turnA, file: 'src/a.ts', after: 'a1\na-after-baseline\n', now: baseNow },
    { turnId: turnB, file: 'src/b.ts', after: 'b1\nb-after-baseline\n', now: baseNow + 10_000 },
    { turnId: turnC, file: 'src/c.ts', after: 'c1\nc-after-baseline\n', now: baseNow + 20_000 },
    { turnId: turnD, file: 'src/d.ts', after: 'd1\nd-after-baseline\n', now: baseNow + 30_000 },
  ];
  for (const spec of orphanSpecs) {
    await service.createBaseline({ turnId: spec.turnId, workspaceRoot: root, now: () => spec.now });
    // These fixtures represent turns whose Prompt really was dispatched; only such baselines may
    // become recovery reviews. A sealed baseline without a valid SENT marker is a zero-Prompt ghost.
    service.markPromptSent(spec.turnId);
    fs.writeFileSync(path.join(root, spec.file), spec.after, 'utf8');
  }
  const turnGhost = 'p3-orphan-unsent-' + randomUUID().slice(0, 6);
  await service.createBaseline({ turnId: turnGhost, workspaceRoot: root, now: () => baseNow - 10_000 });
  // Deliberately never mark the ghost sent: discovery must skip it and never create a review.

  const origList = service.listRecoveryCandidates.bind(service);
  const origReconcile = service.reconcile.bind(service);
  const origMarkAccepted = service.markAccepted.bind(service);
  const origDeleteTurn = service.deleteTurn.bind(service);
  let listCalls = 0;
  let localReconcileCalls = 0;
  let localMarkAcceptedCalls = 0;
  let localDeleteTurnCalls = 0;
  let onMarkAccepted: ((turnId: string) => Promise<void>) | undefined;
  service.listRecoveryCandidates = async options => { listCalls += 1; return origList(options); };
  service.reconcile = async input => { localReconcileCalls += 1; return origReconcile(input); };
  service.markAccepted = async id => {
    localMarkAcceptedCalls += 1;
    await onMarkAccepted?.(id);
    return origMarkAccepted(id);
  };
  service.deleteTurn = async (id, options) => { localDeleteTurnCalls += 1; return origDeleteTurn(id, options); };

  const recoveryConfirmCalls: Array<{ action: string; turnId: string }> = [];
  const clearConfirmCalls: string[] = [];
  const recoveryDecision = { value: false };
  const clearDecision = { value: false };
  let onConfirm: ((action: 'reconcile' | 'accept' | 'clear', turnId: string) => Promise<void>) | undefined;
  const controller = new SessionController('en', () => {}, {
    checkpoint: service, dirtyDocumentAdapter: dirtyDocuments, shutdownTimeoutMs: 500, initialViewCount: 1,
    confirmCheckpointClear: (turnId: string) => { clearConfirmCalls.push(turnId); return clearDecision.value; },
    confirmCheckpointRecovery: async (action, id) => {
      recoveryConfirmCalls.push({ action, turnId: id });
      await onConfirm?.(action, id);
      return recoveryDecision.value;
    },
  });
  const client = new MockAgentClient(defaultCapabilities());
  const peer = await preparePeerRunner(extensionPath);
  let panel: vscode.WebviewPanel | undefined;
  try {
    await controller.discoverCheckpointReviews(root);
    assert.equal(listCalls, 1);
    let state = controller.snapshot().state;
    assert.equal(state.turnState, 'review');
    assert.equal(state.checkpoint?.turnId, turnA);
    assert.equal(state.checkpoint?.recovery, 'pending');
    assert.equal(state.checkpoint?.reconciled, false);
    assert.equal(state.checkpoint?.outcome, 'interrupted');
    for (const id of [turnA, turnB, turnC, turnD]) {
      assert.equal((await service.loadTurn(id)).reconcile, null, 'Discovery must never auto-reconcile ' + id);
    }
    assert.ok((await service.store.listTurnIds()).includes(turnGhost), 'The UNSENT ghost baseline must stay on disk');
    assert.equal(service.store.readPromptState(turnGhost), 'UNSENT');
    assert.equal(localReconcileCalls, 0);
    assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), 'a1\na-after-baseline\n');

    const caps = client.capabilities;
    controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities: caps },
      { client, connectionId: 'restart-conn', root, capabilities: caps });
    assert.equal(client.newRequests.length, 0, 'Recovery queue must suppress auto-new session creation');
    controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities: caps },
      { client, connectionId: 'restart-conn', root, capabilities: caps });
    await controller.discoverCheckpointReviews(root);
    assert.equal(listCalls, 1, 'Repeated same-root discovery/ready must not re-scan disk');
    assert.equal(client.newRequests.length, 0);
    assert.equal(controller.snapshot().state.checkpoint?.turnId, turnA);

    assert.equal(isWebviewMessage({
      type: 'checkpoint/recoverTurn', turnId: turnA, operationId: 'forged-1', revision: 1, path: 'src/a.ts',
    }), false);
    assert.equal(isWebviewMessage({ type: 'checkpoint/recoverTurn', turnId: turnA, operationId: 'forged-2' }), false);
    assert.equal(dispatchSessionMessage({ type: 'checkpoint/recoverTurn', turnId: turnA, operationId: 'forged-3' } as never, controller), true);
    await controller.restoreCheckpointTurn({
      type: 'checkpoint/revertTurn', turnId: turnA, operationId: 'forged-restore-turn', revision: 1, force: true,
    } as never);
    await controller.restoreCheckpointFile({
      type: 'checkpoint/revertFile', turnId: turnA, fileId: 'a'.repeat(64), operationId: 'forged-restore-file', revision: 1,
    });
    await sleep(120);
    assert.equal(recoveryConfirmCalls.length, 0, 'Forged intents must be rejected before confirmation');
    assert.equal(controller.snapshot().state.checkpoint?.recovery, 'pending');
    assert.equal((await service.loadTurn(turnA)).reconcile, null);

    // Even well-formed pending accept/clear messages must do nothing: zero confirmation, zero
    // terminal marker, zero delete/GC and zero queue movement. Only explicit recover may unseal it.
    const pendingCp = controller.snapshot().state.checkpoint!;
    assert.equal(pendingCp.recovery, 'pending');
    const pendingAccept = {
      type: 'checkpoint/acceptTurn' as const, turnId: turnA,
      operationId: 'pending-accept-' + randomUUID().slice(0, 6), revision: pendingCp.revision,
    };
    assert.equal(isWebviewMessage(pendingAccept), true);
    assert.equal(dispatchSessionMessage(pendingAccept, controller), true);
    const pendingClear = {
      type: 'checkpoint/clear' as const, turnId: turnA,
      operationId: 'pending-clear-' + randomUUID().slice(0, 6), revision: pendingCp.revision,
    };
    assert.equal(isWebviewMessage(pendingClear), true);
    await controller.clearCheckpoint(pendingClear);
    await sleep(120);
    assert.equal(recoveryConfirmCalls.length, 0, 'Pending accept/clear must never open a recovery confirmation');
    assert.equal(clearConfirmCalls.length, 0, 'Pending clear must never open the normal clear confirmation');
    assert.equal(localMarkAcceptedCalls, 0, 'Pending accept must write zero terminal markers');
    assert.equal(localDeleteTurnCalls, 0, 'Pending clear must delete zero turns');
    assert.equal(localReconcileCalls, 0, 'Pending accept/clear must never reconcile');
    assert.equal(await service.isAccepted(turnA), false);
    assert.ok((await service.store.listTurnIds()).includes(turnA), 'Pending clear must retain the snapshot');
    assert.equal((await service.loadTurn(turnA)).reconcile, null);
    assert.equal(controller.snapshot().state.checkpoint?.turnId, turnA);
    assert.equal(controller.snapshot().state.checkpoint?.recovery, 'pending');
    assert.equal(controller.snapshot().state.checkpoint?.busy, false);

    const received: unknown[] = [];
    panel = vscode.window.createWebviewPanel(
      'dsh.fixture.recoverTurn', 'DSH recoverTurn fixture', vscode.ViewColumn.Beside, { enableScripts: true });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      received.push(raw);
      if (isWebviewMessage(raw)) dispatchSessionMessage(raw, controller);
    });
    panel.webview.html = [
      '<!DOCTYPE html><html><body><script>',
      'const vscode = acquireVsCodeApi();',
      'vscode.postMessage({ type: "checkpoint/recoverTurn", turnId: "bad", operationId: "bad" });',
      'window.addEventListener("message", event => {',
      '  if (event.data && event.data.type === "fixture/send-recover") vscode.postMessage(event.data.msg);',
      '});',
      '</script></body></html>',
    ].join('');
    await waitFor(() => received.length >= 1, 10000, 'Recover Webview did not start');

    recoveryDecision.value = false;
    let rev = controller.snapshot().state.checkpoint!.revision;
    await panel.webview.postMessage({
      type: 'fixture/send-recover',
      msg: { type: 'checkpoint/recoverTurn', turnId: turnA, operationId: 'recover-decline-' + randomUUID().slice(0, 6), revision: rev },
    });
    await waitFor(() => recoveryConfirmCalls.length === 1 && controller.snapshot().state.checkpoint?.busy === false, 10000, 'Declined reconcile confirmation did not finish');
    assert.deepEqual(recoveryConfirmCalls[0], { action: 'reconcile', turnId: turnA });
    assert.equal(localReconcileCalls, 0);
    assert.equal((await service.loadTurn(turnA)).reconcile, null);
    assert.equal(controller.snapshot().state.checkpoint?.recovery, 'pending');

    let peerPid = 0;
    let peerDigest = '';
    recoveryDecision.value = true;
    onConfirm = async (action, id) => {
      if (action === 'reconcile' && id === turnA) {
        const result = await peer.run('reconcile', turnA, storeRoot, root);
        peerPid = result.pid;
        peerDigest = result.digest!;
      }
    };
    rev = controller.snapshot().state.checkpoint!.revision;
    await panel.webview.postMessage({
      type: 'fixture/send-recover',
      msg: { type: 'checkpoint/recoverTurn', turnId: turnA, operationId: 'recover-peer-' + randomUUID().slice(0, 6), revision: rev },
    });
    await waitFor(() => controller.snapshot().state.checkpoint?.reconciled === true &&
      controller.snapshot().state.checkpoint?.busy === false, 25_000, 'Cross-process reconcile refresh did not complete');
    assert.notEqual(peerPid, 0);
    assert.notEqual(peerPid, process.pid, 'Peer settlement must come from a separate OS process');
    assert.equal(localReconcileCalls, 0, 'Must not re-reconcile after another process sealed the manifest');
    assert.equal(localMarkAcceptedCalls, 0);
    assert.equal(localDeleteTurnCalls, 0);
    assert.equal(listCalls, 1, 'Must refresh from getRecoveryCandidate rather than re-running discovery scan');
    assert.equal((await service.loadTurn(turnA)).reconcile?.digest, peerDigest, 'Peer manifest must not be overwritten');
    const refreshed = controller.snapshot().state.checkpoint!;
    assert.equal(refreshed.turnId, turnA);
    assert.equal(refreshed.reconciled, true);
    assert.equal(refreshed.recovery, 'none', 'Peer turn_end manifest is not a restart_recovery generated review');
    assert.equal(refreshed.outcome, 'completed');
    assert.ok(refreshed.changes.length >= 1 && refreshed.changes.some(change => change.pathKey === 'src/a.ts'),
      'Refreshed manifest must include the changed files against turnA baseline');
    assert.equal(refreshed.changes[0]!.reviewState, 'unreviewed', 'Refreshed material must not be auto-accepted/reviewed');
    onConfirm = undefined;
    panel.dispose();
    panel = undefined;

    rev = controller.snapshot().state.checkpoint!.revision;
    const acceptA = { type: 'checkpoint/acceptTurn' as const, turnId: turnA, operationId: 'accept-a-' + randomUUID().slice(0, 6), revision: rev };
    assert.equal(dispatchSessionMessage(acceptA, controller), true);
    await waitFor(() => controller.snapshot().state.checkpoint?.turnId === turnB, 10000, 'Queue did not advance to turnB');
    assert.equal(await service.isAccepted(turnA), true);
    assert.equal(client.newRequests.length, 0);

    assert.equal(isWebviewMessage({
      type: 'checkpoint/clear', turnId: turnB, operationId: 'clear-forge', revision: 1, force: true,
    }), false);
    // turnB is still pending: clearing it is forbidden until an explicit recover displays a
    // sealed reconcile. Neither confirmation callback may even be entered.
    recoveryDecision.value = false;
    clearDecision.value = false;
    let cpNow = controller.snapshot().state.checkpoint!;
    assert.equal(cpNow.turnId, turnB);
    assert.equal(cpNow.recovery, 'pending');
    const recoveryConfirmsBeforeB = recoveryConfirmCalls.length;
    const clearConfirmsBeforeB = clearConfirmCalls.length;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: turnB, operationId: 'clear-b-pending-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.equal(recoveryConfirmCalls.length, recoveryConfirmsBeforeB, 'Pending clear must not ask for recovery confirmation');
    assert.equal(clearConfirmCalls.length, clearConfirmsBeforeB, 'Pending clear must not ask for clear confirmation');
    assert.equal(localDeleteTurnCalls, 0);
    assert.ok((await service.store.listTurnIds()).includes(turnB), 'Pending clear must retain the snapshot');

    // Explicit recover (declined first, then confirmed) is the only way to unseal turnB.
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: turnB,
      operationId: 'recover-b-decline-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.deepEqual(recoveryConfirmCalls.at(-1), { action: 'reconcile', turnId: turnB });
    assert.equal(localReconcileCalls, 0);
    assert.equal((await service.loadTurn(turnB)).reconcile, null);
    assert.equal(controller.snapshot().state.checkpoint?.recovery, 'pending');
    recoveryDecision.value = true;
    cpNow = controller.snapshot().state.checkpoint!;
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: turnB,
      operationId: 'recover-b-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.equal(localReconcileCalls, 1, 'Confirmed reconcile for still-pending turnB must run exactly once');
    cpNow = controller.snapshot().state.checkpoint!;
    assert.equal(cpNow.turnId, turnB);
    assert.equal(cpNow.recovery, 'generated');
    assert.equal(cpNow.reconciled, true);
    assert.equal(cpNow.busy, false);
    assert.equal((await service.loadTurn(turnB)).reconcile?.captureSource, 'restart_recovery');

    // A sealed, displayed recovery review now uses the normal clear confirmation (declined then confirmed).
    clearDecision.value = false;
    const clearCallsBeforeB = clearConfirmCalls.length;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: turnB,
      operationId: 'clear-b-decline-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.equal(clearConfirmCalls.length, clearCallsBeforeB + 1, 'Clear must ask the normal clear confirmation');
    assert.equal(clearConfirmCalls.at(-1), turnB);
    assert.equal(localDeleteTurnCalls, 0);
    assert.ok((await service.store.listTurnIds()).includes(turnB), 'Declined clear must retain the sealed snapshot');
    clearDecision.value = true;
    cpNow = controller.snapshot().state.checkpoint!;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: turnB, operationId: 'clear-b-ok-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.equal(localDeleteTurnCalls, 1);
    assert.equal((await service.store.listTurnIds()).includes(turnB), false, 'Confirmed sealed clear must delete snapshot');
    assert.equal(controller.snapshot().state.checkpoint?.turnId, turnC);
    assert.equal(client.newRequests.length, 0);

    // turnC is still pending: accept is rejected outright. Explicit recover must seal and display
    // its reconcile first; only then is accept allowed as a normal review.
    cpNow = controller.snapshot().state.checkpoint!;
    assert.equal(cpNow.turnId, turnC);
    assert.equal(cpNow.recovery, 'pending');
    const confirmsBeforePendingC = recoveryConfirmCalls.length;
    const marksBeforePendingC = localMarkAcceptedCalls;
    await controller.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: turnC,
      operationId: 'accept-c-pending-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.equal(recoveryConfirmCalls.length, confirmsBeforePendingC, 'Pending accept must not ask any confirmation');
    assert.equal(localMarkAcceptedCalls, marksBeforePendingC, 'Pending accept must not write a terminal marker');
    assert.equal(await service.isAccepted(turnC), false);
    assert.equal(controller.snapshot().state.checkpoint?.turnId, turnC);
    assert.equal(controller.snapshot().state.checkpoint?.recovery, 'pending');

    recoveryDecision.value = true;
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: turnC,
      operationId: 'recover-c-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    assert.equal(localReconcileCalls, 2, 'Confirmed reconcile for still-pending turnC must run exactly once');
    cpNow = controller.snapshot().state.checkpoint!;
    assert.equal(cpNow.turnId, turnC);
    assert.equal(cpNow.recovery, 'generated');
    assert.equal(cpNow.reconciled, true);
    assert.equal(cpNow.busy, false);
    assert.equal((await service.loadTurn(turnC)).reconcile?.captureSource, 'restart_recovery');

    // A peer may accept this sealed review while the local accept is writing its marker. Both
    // bind to the same digest-sealed turn; local state must still advance exactly once.
    let peerAcceptPid = 0;
    onMarkAccepted = async id => {
      if (id === turnC) {
        const result = await peer.run('accept', turnC, storeRoot, root);
        peerAcceptPid = result.pid;
      }
    };
    const marksBeforeAcceptC = localMarkAcceptedCalls;
    await controller.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: turnC,
      operationId: 'accept-c-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    onMarkAccepted = undefined;
    assert.notEqual(peerAcceptPid, 0);
    assert.notEqual(peerAcceptPid, process.pid, 'Peer acceptance must come from a separate OS process');
    assert.equal(localMarkAcceptedCalls, marksBeforeAcceptC + 1, 'Sealed recovery accept must write exactly one terminal marker');
    assert.equal(await service.isAccepted(turnC), true);
    assert.equal(controller.snapshot().state.checkpoint?.turnId, turnD);
    assert.equal(client.newRequests.length, 0);

    recoveryDecision.value = true;
    cpNow = controller.snapshot().state.checkpoint!;
    assert.equal(cpNow.recovery, 'pending');
    const reconcileCallsBeforeD = localReconcileCalls;
    const recoverD = { type: 'checkpoint/recoverTurn' as const, turnId: turnD, operationId: 'recover-d-' + randomUUID().slice(0, 6), revision: cpNow.revision };
    assert.equal(isWebviewMessage(recoverD), true);
    assert.equal(dispatchSessionMessage(recoverD, controller), true);
    await waitFor(() => controller.snapshot().state.checkpoint?.reconciled === true &&
      controller.snapshot().state.checkpoint?.turnId === turnD, 20_000, 'turnD restart reconcile review was not generated');
    assert.equal(localReconcileCalls, reconcileCallsBeforeD + 1, 'Confirmed reconcile for still-pending turnD must run exactly once');
    cpNow = controller.snapshot().state.checkpoint!;
    assert.equal(cpNow.recovery, 'generated');
    assert.equal(cpNow.outcome, 'interrupted');
    assert.equal(cpNow.changes.length, 1);
    const manifestD = (await service.loadTurn(turnD)).reconcile;
    assert.equal(manifestD?.captureSource, 'restart_recovery');
    assert.equal(manifestD?.outcome, 'interrupted');
    reviewAllChanges(controller, turnD);
    cpNow = controller.snapshot().state.checkpoint!;
    await controller.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: turnD, operationId: 'accept-d-' + randomUUID().slice(0, 6), revision: cpNow.revision,
    });
    state = controller.snapshot().state;
    assert.equal(state.turnState, 'idle');
    assert.equal(state.checkpoint, undefined);
    assert.ok((await service.store.listTurnIds()).includes(turnGhost),
      'A zero-Prompt ghost baseline must never be accepted, cleared or discovered');
    assert.equal(service.store.readPromptState(turnGhost), 'UNSENT');
    assert.equal((await service.loadTurn(turnGhost)).reconcile, null);
    assert.equal(client.newRequests.length, 1, 'Draining the entire recovery queue must trigger auto-new exactly once');
    client.newRequests[0]!.d.resolve({ sessionId: 'post-recovery-session', configOptions: [] });
    await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000, 'Auto-new session did not reach ready');
    controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities: caps },
      { client, connectionId: 'restart-conn', root, capabilities: caps });
    assert.equal(client.newRequests.length, 1, 'Duplicate ready must not trigger another auto-new');
  } finally {
    panel?.dispose();
    onMarkAccepted = undefined;
    peer.dispose();
    controller.dispose();
    await removeDirWithRetry(root);
    await removeDirWithRetry(storeRoot);
  }
}

/** Multi-item queue, restricted->ready preservation, auto-new once and async diff instance revalidation. */
async function p3QueueRestrictedReadyAndAsyncDiffFixture(): Promise<void> {
  const workspaceRoot = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(workspaceRoot, 'p3-queue-fixture-')));
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p3-queue-store-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'before\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src/q.ts'), 'q0\n', 'utf8');
  const dirtyDocuments = p3DirtyDocuments();
  const service = new CheckpointService({
    rootDir: storeRoot, workspaceRoot: root, minFreeBytes: 0, dirtyDocumentAdapter: dirtyDocuments,
  });
  const q1 = 'p3-queue-q1-' + randomUUID().slice(0, 6);
  const q2 = 'p3-queue-q2-' + randomUUID().slice(0, 6);
  const baseNow = Date.now() - 300_000;
  await service.createBaseline({ turnId: q1, workspaceRoot: root, now: () => baseNow });
  service.markPromptSent(q1);
  fs.writeFileSync(path.join(root, 'src/q.ts'), 'q1\n', 'utf8');
  await service.createBaseline({ turnId: q2, workspaceRoot: root, now: () => baseNow + 10_000 });
  service.markPromptSent(q2);
  fs.writeFileSync(path.join(root, 'src/q.ts'), 'q2\n', 'utf8');

  const decisions = { value: false };
  const clearDecisions = { value: false };
  const confirmActions: string[] = [];
  const clearConfirmTurns: string[] = [];
  const controller = new SessionController('en', () => {}, {
    checkpoint: service, dirtyDocumentAdapter: dirtyDocuments, shutdownTimeoutMs: 500, initialViewCount: 1,
    confirmCheckpointClear: (turnId: string) => { clearConfirmTurns.push(turnId); return clearDecisions.value; },
    confirmCheckpointRecovery: action => { confirmActions.push(action); return decisions.value; },
  });
  const client = new MockAgentClient(defaultCapabilities());
  try {
    await controller.discoverCheckpointReviews(root);
    const caps = client.capabilities;
    const readyEnv = { state: 'ready' as const, agentName: 'mock', dshPath: 'fixture', capabilities: caps };
    const conn = { client, connectionId: 'queue-conn', root, capabilities: caps };
    controller.setEnvironment(readyEnv, conn);
    assert.equal(controller.snapshot().state.checkpoint?.turnId, q1);
    assert.equal(client.newRequests.length, 0, 'Pending queue must block auto-new before ready');
    controller.setEnvironment(readyEnv, conn);
    setFixtureDraft(controller, 'prompt while review active');
    await controller.prompt({ operationId: 'queue-prompt-block', draftEpoch: controller.snapshot().state.draftEpoch });
    await controller.createSession('queue-new-block');
    assert.equal(client.promptRequests.length, 0);
    assert.equal(client.newRequests.length, 0);
    assert.equal(controller.snapshot().state.turnState, 'review');

    controller.setEnvironment({ state: 'restricted', reason: 'trust' });
    assert.equal(controller.snapshot().state.turnState, 'idle');
    assert.equal(controller.snapshot().state.checkpoint, undefined);
    const idsBeforeClear = (await service.store.listTurnIds()).sort();
    await controller.clearCheckpoint({ type: 'checkpoint/clear', operationId: 'global-clear-blocked', revision: 0 });
    assert.deepEqual((await service.store.listTurnIds()).sort(), idsBeforeClear, 'Global clear must not wipe a non-empty review queue');
    controller.setEnvironment(readyEnv, conn);
    let cp = controller.snapshot().state.checkpoint;
    assert.equal(controller.snapshot().state.turnState, 'review');
    assert.equal(cp?.turnId, q1, 'restricted->ready must restore the queued review head');
    assert.equal(cp?.revision, 1);
    assert.equal(client.newRequests.length, 0);

    // Pending q1 rejects both accept and clear before any host confirmation or side effect.
    decisions.value = true;
    clearDecisions.value = true;
    await controller.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: q1, operationId: 'queue-accept-q1-' + randomUUID().slice(0, 6), revision: cp!.revision,
    });
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: q1, operationId: 'queue-clear-pending-q1-' + randomUUID().slice(0, 6), revision: cp!.revision,
    });
    assert.deepEqual(confirmActions, [], 'Pending q1 must reject accept/clear before confirmation');
    assert.deepEqual(clearConfirmTurns, [], 'Pending q1 must not reach the normal clear confirmation');
    assert.equal(await service.isAccepted(q1), false);
    assert.ok((await service.store.listTurnIds()).includes(q1), 'Pending q1 clear must delete nothing');
    assert.equal(controller.snapshot().state.checkpoint?.turnId, q1);
    assert.equal(controller.snapshot().state.checkpoint?.recovery, 'pending');
    assert.equal(client.newRequests.length, 0);

    // Explicit recover (confirmed) must seal and display q1 before it can be accepted normally.
    cp = controller.snapshot().state.checkpoint!;
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: q1, operationId: 'queue-recover-q1-' + randomUUID().slice(0, 6), revision: cp!.revision,
    });
    assert.deepEqual(confirmActions, ['reconcile']);
    cp = controller.snapshot().state.checkpoint!;
    assert.equal(cp.turnId, q1);
    assert.equal(cp.recovery, 'generated');
    assert.equal(cp.reconciled, true);
    await controller.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: q1, operationId: 'queue-accept-q1-' + randomUUID().slice(0, 6), revision: cp.revision,
    });
    assert.deepEqual(confirmActions, ['reconcile'], 'A sealed review accept must not ask a recovery confirmation');
    assert.equal(await service.isAccepted(q1), true);
    assert.equal(controller.snapshot().state.checkpoint?.turnId, q2);
    assert.equal(client.newRequests.length, 0);

    // q2 is pending too: clear must not reach confirmation until explicit recover seals it.
    cp = controller.snapshot().state.checkpoint;
    assert.equal(cp?.turnId, q2);
    assert.equal(cp?.recovery, 'pending');
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: q2, operationId: 'queue-clear-pending-q2-' + randomUUID().slice(0, 6), revision: cp!.revision,
    });
    assert.deepEqual(confirmActions, ['reconcile'], 'Pending q2 clear must not ask for confirmation');
    assert.deepEqual(clearConfirmTurns, [], 'Pending q2 clear must not reach the normal confirmation');
    assert.ok((await service.store.listTurnIds()).includes(q2), 'Pending q2 clear must retain the snapshot');
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: q2, operationId: 'queue-recover-q2-' + randomUUID().slice(0, 6), revision: cp!.revision,
    });
    assert.deepEqual(confirmActions, ['reconcile', 'reconcile']);
    cp = controller.snapshot().state.checkpoint!;
    assert.equal(cp.turnId, q2);
    assert.equal(cp.recovery, 'generated');
    clearDecisions.value = false;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: q2, operationId: 'queue-clear-q2-decline-' + randomUUID().slice(0, 6), revision: cp.revision,
    });
    assert.deepEqual(clearConfirmTurns, [q2]);
    assert.ok((await service.store.listTurnIds()).includes(q2), 'Declined clear must retain the sealed snapshot');
    clearDecisions.value = true;
    cp = controller.snapshot().state.checkpoint!;
    await controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: q2, operationId: 'queue-clear-q2-' + randomUUID().slice(0, 6), revision: cp.revision,
    });
    assert.deepEqual(clearConfirmTurns, [q2, q2]);
    assert.equal(controller.snapshot().state.turnState, 'idle');
    assert.equal(controller.snapshot().state.checkpoint, undefined);
    assert.equal(client.newRequests.length, 1);
    client.newRequests[0]!.d.resolve({ sessionId: 'queue-ready-session', configOptions: [] });
    await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000, 'Auto-new session did not reach ready');
    controller.setEnvironment(readyEnv, conn);
    assert.equal(client.newRequests.length, 1, 'auto-new must happen at most once per connection');
  } finally {
    controller.dispose();
  }

  // ---- Async diff revalidation on the same real service/store ----
  const diffTurn = 'p3-async-diff-' + randomUUID().slice(0, 6);
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'before\n', 'utf8');
  await service.createBaseline({ turnId: diffTurn, workspaceRoot: root });
  service.markPromptSent(diffTurn);
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'after-turn\n', 'utf8');
  await service.reconcile({ turnId: diffTurn, workspaceRoot: root, outcome: 'completed' });
  const dCtrl = new SessionController('en', () => {}, {
    checkpoint: service, dirtyDocumentAdapter: dirtyDocuments, shutdownTimeoutMs: 500, initialViewCount: 1,
  });
  const origLoadDiff = service.loadDiffPair.bind(service);
  let loadCalls = 0;
  let diffGate: Promise<void> | undefined;
  let notifyLoadStarted: (() => void) | undefined;
  service.loadDiffPair = async (turnId, fileId) => {
    loadCalls += 1;
    notifyLoadStarted?.();
    if (diffGate) await diffGate;
    return origLoadDiff(turnId, fileId);
  };
  try {
    await dCtrl.discoverCheckpointReviews(root);
    let cp = dCtrl.snapshot().state.checkpoint!;
    assert.equal(cp.turnId, diffTurn, 'Accepted q1/q2 are not rediscovered; only diffTurn remains');
    assert.equal(cp.changes.length, 1);
    const fileId = cp.changes[0]!.fileId;
    const initialRevision = cp.revision;

    let release1!: () => void;
    diffGate = new Promise<void>(resolve => { release1 = resolve; });
    const started1 = new Promise<void>(resolve => { notifyLoadStarted = resolve; });
    const msg1 = { type: 'diff/open' as const, turnId: diffTurn, fileId, revision: initialRevision };
    const pending1 = resolveLoadedCheckpointDiff(dCtrl, service, msg1);
    await started1;
    dCtrl.reviewCheckpointFile({
      type: 'checkpoint/reviewFile', turnId: diffTurn, fileId,
      operationId: 'diff-meta-review-' + randomUUID().slice(0, 6), revision: cp.revision,
    });
    assert.equal(dCtrl.resolveCheckpointDiffTarget(msg1), undefined, 'Strict entry rejects old revision');
    assert.equal(dCtrl.isCheckpointDiffTargetCurrent(diffTurn, fileId), true);
    release1();
    const pair1 = await pending1;
    assert.ok(pair1, 'Async diff load must survive a metadata revision bump for the same review instance');
    assert.equal(pair1!.turnId, diffTurn);
    assert.equal(pair1!.fileId, fileId);
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'external-live-edit\n', 'utf8');
    assert.equal(await service.readDiffContent(diffTurn, fileId, 'after'), 'after-turn\n');
    assert.equal(await service.readDiffContent(diffTurn, fileId, 'before'), 'before\n');
    diffGate = undefined;

    const callsBeforeInvalid = loadCalls;
    cp = dCtrl.snapshot().state.checkpoint!;
    assert.equal(await resolveLoadedCheckpointDiff(dCtrl, service, { ...msg1, revision: initialRevision }), undefined);
    assert.equal(await resolveLoadedCheckpointDiff(dCtrl, service, { ...msg1, revision: cp.revision, uri: 'file:///x' } as never), undefined);
    assert.equal(await resolveLoadedCheckpointDiff(dCtrl, service, { ...msg1, fileId: 'f'.repeat(64), revision: cp.revision }), undefined);
    assert.equal(loadCalls, callsBeforeInvalid);

    await assert.rejects(resolveLoadedCheckpointDiff(dCtrl, {
      loadDiffPair: async () => { throw new Error('injected CAS read failure'); },
    }, { ...msg1, revision: cp.revision }), /injected CAS read failure/);

    let release2!: () => void;
    diffGate = new Promise<void>(resolve => { release2 = resolve; });
    const started2 = new Promise<void>(resolve => { notifyLoadStarted = resolve; });
    const pending2 = resolveLoadedCheckpointDiff(dCtrl, service, { ...msg1, revision: cp.revision });
    await started2;
    await dCtrl.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: diffTurn, operationId: 'diff-accept-' + randomUUID().slice(0, 6), revision: cp.revision,
    });
    assert.equal(dCtrl.snapshot().state.turnState, 'idle');
    release2();
    assert.equal(await pending2, undefined, 'Closed review instance must discard an in-flight diff load');
    assert.equal(dCtrl.isCheckpointDiffTargetCurrent(diffTurn, fileId), false);
  } finally {
    diffGate = undefined;
    service.loadDiffPair = origLoadDiff;
    dCtrl.dispose();
    await removeDirWithRetry(root);
    await removeDirWithRetry(storeRoot);
  }
}

/**
 * Real-store session safety counterexamples:
 * - a failed SENT marker sends zero Prompt/cancel, preserves the draft and leaves an UNSENT
 *   baseline that discovery never turns into a ghost review;
 * - process_error releases busy during an in-flight accept, a late resolve/reject from the old
 *   generation cannot overwrite the reconnected review, and retry with the current revision works;
 * - an accept started offline under process_error with no old connection is released immediately
 *   by a direct ready reconnect before its late callback settles, and the review stays retryable.
 */
async function p3SessionSafetyHostFixture(): Promise<void> {
  // ---- Marker write failure: zero Prompt, zero cancel, draft preserved, no ghost review. ----
  {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    let prompt: Promise<void> | undefined;
    try {
      const idsBefore = new Set(await service.store.listTurnIds());
      const originalMarkPromptSent = service.markPromptSent.bind(service);
      let markerCalls = 0;
      service.markPromptSent = () => {
        markerCalls += 1;
        throw new Error('injected prompt dispatch marker failure');
      };
      try {
        setFixtureDraft(controller, 'marker failure must send zero prompt');
        const draftBefore = controller.snapshot().state.draft.text;
        prompt = controller.prompt({
          operationId: 'p3-marker-fail-' + randomUUID().slice(0, 8),
          draftEpoch: controller.snapshot().state.draftEpoch,
        });
        await withTimeout(prompt, 15_000, 'Marker-failure prompt did not settle');
        prompt = undefined;
        assert.equal(markerCalls, 1, 'The real baseline path must attempt exactly one marker write');
        assert.equal(client.promptRequests.length, 0, 'A marker failure must send zero Prompt RPC');
        assert.equal(client.cancelCalls.length, 0, 'A marker failure must send zero remote cancel');
        const state = controller.snapshot().state;
        assert.equal(state.turnState, 'idle');
        assert.equal(state.activeTurnId, undefined);
        assert.ok(state.error?.message.includes('prompt dispatch marker could not be written'),
          'Marker failure must be reported as not sent: ' + state.error?.message);
        assertDraftTextUnchanged(state.draft.text, draftBefore, 'A marker failure must preserve the draft');
      } finally {
        service.markPromptSent = originalMarkPromptSent;
      }
      const newIds = (await service.store.listTurnIds()).filter(id => !idsBefore.has(id));
      assert.equal(newIds.length, 1, 'The failed Prompt must leave exactly its sealed baseline');
      const ghostId = newIds[0]!;
      assert.equal(service.store.readPromptState(ghostId), 'UNSENT',
        'A failed marker must leave only the UNSENT state');
      await controller.discoverCheckpointReviews(root);
      assert.equal(controller.snapshot().state.checkpoint, undefined,
        'An UNSENT zero-Prompt baseline must never become a ghost review');
      assert.equal(controller.snapshot().state.turnState, 'idle');
      assert.ok((await service.store.listTurnIds()).includes(ghostId), 'The ghost baseline is not deleted by discovery');
    } finally {
      if (prompt) {
        client.promptRequests[0]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      fixture.controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }

  // ---- process_error clears busy; stale late callbacks cannot overwrite a reconnected review. ----
  for (const outcome of ['resolve', 'reject'] as const) {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    let prompt: Promise<void> | undefined;
    const originalMarkAccepted = service.markAccepted.bind(service);
    try {
      setFixtureDraft(controller, 'busy retry ' + outcome);
      prompt = controller.prompt({
        operationId: 'p3-busy-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      await waitFor(() => client.promptRequests.length === 1, 15_000, 'Busy fixture baseline did not complete');
      fs.writeFileSync(path.join(root, 'src/a.ts'), 'busy-' + outcome + '\n', 'utf8');
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'review' &&
        controller.snapshot().state.checkpoint?.reconciled === true, 15_000,
        'Busy fixture real reconcile did not enter review');
      let cp = controller.snapshot().state.checkpoint!;
      assert.equal(cp.recovery, 'none');
      assert.equal(cp.busy, false);

      let releaseMark!: () => void;
      const markGate = new Promise<void>(resolve => { releaseMark = resolve; });
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      let markCalls = 0;
      service.markAccepted = async (turnId: string) => {
        markCalls += 1;
        if (markCalls === 1) {
          markStarted();
          await markGate;
          if (outcome === 'reject') throw new Error('injected stale accept failure');
        }
        return originalMarkAccepted(turnId);
      };
      const firstAccept = controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId,
        operationId: 'p3-busy-accept-' + outcome + '-' + randomUUID().slice(0, 6), revision: cp.revision,
      });
      await withTimeout(started, 5000, 'accept did not reach the real markAccepted write');
      assert.equal(controller.snapshot().state.checkpoint?.busy, true);

      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = controller.snapshot().state;
      assert.equal(state.env.state, 'process_error');
      assert.equal(state.turnState, 'review');
      assert.equal(state.checkpoint?.turnId, cp.turnId);
      assert.equal(state.checkpoint?.busy, false, 'process_error must release busy on the review');
      assert.equal(markCalls, 1);

      const reconnected = new MockAgentClient(defaultCapabilities());
      const caps = reconnected.capabilities;
      controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities: caps },
        { client: reconnected, connectionId: 'p3-busy-reconnect-' + outcome, root, capabilities: caps });
      state = controller.snapshot().state;
      assert.equal(state.checkpoint?.turnId, cp.turnId);
      assert.equal(state.checkpoint?.recovery, 'none');
      assert.equal(state.checkpoint?.busy, false, 'Reconnect must keep the restored review out of busy');
      assert.equal(reconnected.newRequests.length, 0, 'A queued review must suppress auto-new after reconnect');
      const revisionAfterReconnect = state.checkpoint!.revision;

      releaseMark();
      await firstAccept;
      await sleep(120);
      state = controller.snapshot().state;
      assert.equal(state.checkpoint?.turnId, cp.turnId);
      assert.equal(state.checkpoint?.busy, false);
      assert.equal(state.checkpoint?.revision, revisionAfterReconnect,
        'A stale accept completion must not overwrite the reconnected review');
      assert.equal(state.checkpoint?.error ?? null, null,
        'A stale accept failure must not surface on the reconnected review');
      assert.equal(markCalls, 1);

      // The persisted state is re-readable after reconnect, and a retry with the current revision succeeds.
      assert.equal(await service.isAccepted(cp.turnId), outcome === 'resolve');
      cp = state.checkpoint!;
      await controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId,
        operationId: 'p3-busy-retry-' + outcome + '-' + randomUUID().slice(0, 6), revision: cp.revision,
      });
      assert.equal(markCalls, 2, 'Retry must reach a fresh markAccepted write');
      await waitFor(() => controller.snapshot().state.turnState === 'idle', 5000, 'Retry accept did not close the review');
      assert.equal(controller.snapshot().state.checkpoint, undefined);
      assert.equal(await service.isAccepted(cp.turnId), true);
    } finally {
      service.markAccepted = originalMarkAccepted;
      if (prompt) {
        client.promptRequests[0]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      fixture.controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }

  // ---- Offline accept with no old connection: direct ready reconnect clears busy immediately. ----
  for (const outcome of ['resolve', 'reject'] as const) {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    let prompt: Promise<void> | undefined;
    const originalMarkAccepted = service.markAccepted.bind(service);
    try {
      setFixtureDraft(controller, 'offline busy retry ' + outcome);
      prompt = controller.prompt({
        operationId: 'p3-offline-busy-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      await waitFor(() => client.promptRequests.length === 1, 15_000, 'Offline busy fixture baseline did not complete');
      fs.writeFileSync(path.join(root, 'src/a.ts'), 'offline-busy-' + outcome + '\n', 'utf8');
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'review' &&
        controller.snapshot().state.checkpoint?.reconciled === true, 15_000,
        'Offline busy fixture real reconcile did not enter review');
      let cp = controller.snapshot().state.checkpoint!;
      assert.equal(cp.recovery, 'none');
      assert.equal(cp.busy, false);

      // Drop the existing connection first. The accept below must start while already offline, so
      // the ready reconnect has no old connection to detach and must release busy itself.
      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = controller.snapshot().state;
      assert.equal(state.env.state, 'process_error');
      assert.equal(state.connectionId, null, 'Offline setup must have no bound connection');
      assert.equal(state.turnState, 'review');
      assert.equal(state.checkpoint?.turnId, cp.turnId);
      assert.equal(state.checkpoint?.busy, false);

      let releaseMark!: () => void;
      const markGate = new Promise<void>(resolve => { releaseMark = resolve; });
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      let markCalls = 0;
      service.markAccepted = async (turnId: string) => {
        markCalls += 1;
        if (markCalls === 1) {
          markStarted();
          await markGate;
          if (outcome === 'reject') throw new Error('injected stale offline accept failure');
        }
        return originalMarkAccepted(turnId);
      };
      const firstAccept = controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId,
        operationId: 'p3-offline-busy-accept-' + outcome + '-' + randomUUID().slice(0, 6), revision: cp.revision,
      });
      await withTimeout(started, 5000, 'Offline accept did not reach the real markAccepted write');
      state = controller.snapshot().state;
      assert.equal(state.env.state, 'process_error');
      assert.equal(state.connectionId, null);
      assert.equal(state.checkpoint?.busy, true, 'Offline accept must hold busy while its write is in flight');
      assert.equal(markCalls, 1);

      const reconnected = new MockAgentClient(defaultCapabilities());
      const caps = reconnected.capabilities;
      controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities: caps },
        { client: reconnected, connectionId: 'p3-offline-busy-reconnect-' + outcome, root, capabilities: caps });
      state = controller.snapshot().state;
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, 'p3-offline-busy-reconnect-' + outcome);
      assert.equal(state.turnState, 'review');
      assert.equal(state.checkpoint?.turnId, cp.turnId);
      assert.equal(state.checkpoint?.recovery, 'none');
      assert.equal(state.checkpoint?.busy, false,
        'A direct ready reconnect with no old connection must release offline accept busy immediately');
      assert.equal(reconnected.newRequests.length, 0, 'A queued review must suppress auto-new after direct ready reconnect');
      const revisionAfterReconnect = state.checkpoint!.revision;

      releaseMark();
      await firstAccept;
      await sleep(120);
      state = controller.snapshot().state;
      assert.equal(state.checkpoint?.turnId, cp.turnId);
      assert.equal(state.checkpoint?.busy, false);
      assert.equal(state.checkpoint?.revision, revisionAfterReconnect,
        'A stale offline accept completion must not overwrite the reconnected review');
      assert.equal(state.checkpoint?.error ?? null, null,
        'A stale offline accept failure must not surface on the reconnected review');
      assert.equal(markCalls, 1);

      // The durable state is readable after ready, and a retry uses the still-current revision.
      const recovered = await service.getRecoveryCandidate(cp.turnId, { workspaceRoot: root });
      assert.equal(recovered?.turnId, cp.turnId, 'The reconnected host must be able to re-read the review candidate');
      assert.equal(recovered?.reconcile?.turnId, cp.turnId);
      assert.equal(recovered?.accepted, outcome === 'resolve');
      cp = state.checkpoint!;
      await controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId,
        operationId: 'p3-offline-busy-retry-' + outcome + '-' + randomUUID().slice(0, 6), revision: cp.revision,
      });
      assert.equal(markCalls, 2, 'Retry must reach a fresh markAccepted write');
      await waitFor(() => controller.snapshot().state.turnState === 'idle', 5000, 'Offline retry accept did not close the review');
      assert.equal(controller.snapshot().state.checkpoint, undefined);
      assert.equal(await service.isAccepted(cp.turnId), true);
    } finally {
      service.markAccepted = originalMarkAccepted;
      if (prompt) {
        client.promptRequests[0]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      fixture.controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }
}

/**
 * Real-store overlap counterexample:
 * - an already-issued whole-turn restore is suspended inside local checkpoint I/O;
 * - process_error and then ready with no old connection release busy but keep the review settling;
 * - keep/review/accept/clear/restore/prompt/new/resume stay fail-closed until the old promise
 *   actually resolves or rejects;
 * - the stale completion cannot overwrite the review, and the unchanged revision can continue.
 */
async function p3InvalidatedRestoreSettlingHostFixture(): Promise<void> {
  for (const outcome of ['resolve', 'reject'] as const) {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    const originalRestoreTurn = service.restoreTurn.bind(service);
    let prompt: Promise<void> | undefined;
    let promptClient = client;
    try {
      setFixtureDraft(controller, 'settling restore ' + outcome);
      prompt = controller.prompt({
        operationId: 'p3-settle-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      await waitFor(() => client.promptRequests.length === 1, 15_000,
        'Settling restore fixture baseline did not complete');
      fs.writeFileSync(path.join(root, 'src/a.ts'), 'settled-' + outcome + '\n', 'utf8');
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'review' &&
        controller.snapshot().state.checkpoint?.reconciled === true, 15_000,
        'Settling restore fixture real reconcile did not enter review');
      let cp = controller.snapshot().state.checkpoint!;
      assert.equal(cp.recovery, 'none');
      assert.equal(cp.busy, false);
      assert.deepEqual(cp.changes.map(change => change.pathKey), ['src/a.ts']);
      reviewAllChanges(controller, cp.turnId);
      cp = controller.snapshot().state.checkpoint!;
      assert.ok(cp.changes.every(change => change.reviewState === 'acknowledged'),
        'The fixture restore must be explicitly authorized for every change');
      const turnId = cp.turnId;
      const revision = cp.revision;
      const fileId = cp.changes[0]!.fileId;
      const changedText = 'settled-' + outcome + '\n';
      assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), changedText);

      let releaseRestore!: () => void;
      const restoreGate = new Promise<void>(resolve => { releaseRestore = resolve; });
      let notifyRestoreStarted!: () => void;
      const restoreStarted = new Promise<void>(resolve => { notifyRestoreStarted = resolve; });
      let restoreCalls = 0;
      service.restoreTurn = async input => {
        restoreCalls += 1;
        if (restoreCalls === 1) {
          notifyRestoreStarted();
          await restoreGate;
          if (outcome === 'reject') throw new Error('injected invalidated restore failure');
        }
        return originalRestoreTurn(input);
      };
      const oldRestore = controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId,
        operationId: 'p3-old-restore-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      });
      await withTimeout(restoreStarted, 5000,
        'The old restore did not reach suspended local checkpoint I/O');
      assert.equal(controller.snapshot().state.checkpoint?.busy, true);
      assert.equal(restoreCalls, 1);

      // The connection is already gone before ready arrives: busy must release, and the ready
      // reconnect with no old connection must not reopen mutating entries while I/O is suspended.
      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = controller.snapshot().state;
      assert.equal(state.connectionId, null);
      assert.equal(state.turnState, 'review');
      assert.equal(state.checkpoint?.turnId, turnId);
      assert.equal(state.checkpoint?.busy, false, 'process_error must release busy on the review');
      assert.equal(state.checkpoint?.settling, true,
        'process_error must keep the local-I/O barrier visible');
      assert.equal(state.checkpoint?.revision, revision);

      const reconnected = new MockAgentClient(defaultCapabilities());
      const capabilities = reconnected.capabilities;
      const connectionId = 'p3-settling-reconnect-' + outcome;
      controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities },
        { client: reconnected, connectionId, root, capabilities });
      promptClient = reconnected;
      state = controller.snapshot().state;
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId);
      assert.equal(state.turnState, 'review');
      assert.equal(state.checkpoint?.turnId, turnId);
      assert.equal(state.checkpoint?.recovery, 'none');
      assert.equal(state.checkpoint?.busy, false,
        'A ready reconnect with no old connection must release busy immediately');
      assert.equal(state.checkpoint?.settling, true,
        'A ready reconnect with no old connection must keep the settling barrier');
      assert.equal(state.checkpoint?.revision, revision);
      assert.equal(reconnected.newRequests.length, 0,
        'A settling review must suppress auto-new after ready reconnect');
      assert.equal(reconnected.resumeRequests.length, 0);
      assert.equal(reconnected.promptRequests.length, 0);

      // Local draft editing remains available, but every review mutation or new work entry is
      // rejected before any store write, host confirmation, or Agent RPC.
      setFixtureDraft(controller, 'draft ready while old restore settles');
      assert.equal(controller.snapshot().state.draft.text, 'draft ready while old restore settles');
      const version = controller.snapshot().state.version;
      const blockedKeep = {
        type: 'checkpoint/keepFile' as const, turnId, fileId,
        operationId: 'p3-blocked-keep-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      };
      assert.equal(isWebviewMessage(blockedKeep), true);
      assert.equal(dispatchSessionMessage(blockedKeep, controller), true);
      controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId, fileId,
        operationId: 'p3-blocked-review-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      });
      await controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId,
        operationId: 'p3-blocked-accept-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      });
      await controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId,
        operationId: 'p3-blocked-clear-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      });
      await controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId,
        operationId: 'p3-blocked-restore-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      });
      await controller.prompt({
        operationId: 'p3-blocked-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      await controller.createSession('p3-blocked-new-' + outcome + '-' + randomUUID().slice(0, 6));
      await controller.resumeSession('p3-blocked-resume-' + outcome + '-' + randomUUID().slice(0, 6));

      state = controller.snapshot().state;
      assert.equal(state.version, version, 'Blocked operations must not emit a state mutation');
      assert.equal(state.turnState, 'review');
      assert.equal(state.checkpoint?.turnId, turnId);
      assert.equal(state.checkpoint?.recovery, 'none');
      assert.equal(state.checkpoint?.revision, revision);
      assert.equal(state.checkpoint?.busy, false);
      assert.equal(state.checkpoint?.settling, true);
      assert.ok(state.checkpoint?.changes.every(change => change.reviewState === 'acknowledged'),
        'Blocked keep/review attempts must not change review markers');
      assert.equal(state.checkpoint?.lastResult ?? null, null);
      assert.equal(state.checkpoint?.error ?? null, null);
      assert.equal(state.draft.text, 'draft ready while old restore settles');
      assert.deepEqual(fixture.confirmCalls, [], 'Clear must not reach host confirmation while settling');
      assert.equal(restoreCalls, 1, 'Restore retry must not reach the engine while settling');
      assert.equal(await service.isAccepted(turnId), false);
      assert.ok((await service.store.listTurnIds()).includes(turnId));
      assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), changedText,
        'No blocked action or restore retry may write before the old restore settles');
      assert.equal(reconnected.newRequests.length, 0);
      assert.equal(reconnected.resumeRequests.length, 0);
      assert.equal(reconnected.promptRequests.length, 0);

      releaseRestore();
      await oldRestore;
      state = controller.snapshot().state;
      assert.equal(state.checkpoint?.turnId, turnId);
      assert.equal(state.checkpoint?.revision, revision,
        'A stale restore completion must not overwrite the current review');
      assert.equal(state.checkpoint?.busy, false);
      assert.equal(state.checkpoint?.settling ?? false, false,
        'Settling must clear only after the old restore promise actually settles');
      assert.equal(state.checkpoint?.lastResult ?? null, null,
        'A stale restore result must not paint the reconnected review');
      assert.equal(state.checkpoint?.error ?? null, null,
        'A stale restore failure must not surface on the reconnected review');
      assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'),
        outcome === 'resolve' ? 'line1\n' : changedText,
        outcome === 'resolve'
          ? 'The already-issued old restore may finish its authorized write'
          : 'A rejected old restore must not write');
      const recovered = await service.getRecoveryCandidate(turnId, { workspaceRoot: root });
      assert.equal(recovered?.turnId, turnId);
      assert.equal(recovered?.accepted, false,
        'The current review must remain unaccepted and re-readable after the barrier drains');

      // The current revision is usable in place: keep then re-review. A rejected old restore
      // can then be retried against the real engine; both outcomes close via current accept.
      cp = state.checkpoint!;
      const afterKeep = {
        type: 'checkpoint/keepFile' as const, turnId, fileId,
        operationId: 'p3-after-keep-' + outcome + '-' + randomUUID().slice(0, 6), revision,
      };
      assert.equal(isWebviewMessage(afterKeep), true);
      assert.equal(dispatchSessionMessage(afterKeep, controller), true);
      state = controller.snapshot().state;
      assert.equal(state.checkpoint?.changes[0]?.reviewState, 'kept');
      assert.equal(state.checkpoint?.revision, revision + 1);
      assert.equal(state.checkpoint?.settling ?? false, false);
      controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId, fileId,
        operationId: 'p3-after-review-' + outcome + '-' + randomUUID().slice(0, 6),
        revision: state.checkpoint!.revision,
      });
      state = controller.snapshot().state;
      assert.equal(state.checkpoint?.changes[0]?.reviewState, 'acknowledged');
      assert.equal(state.checkpoint?.revision, revision + 2);
      if (outcome === 'reject') {
        await controller.restoreCheckpointTurn({
          type: 'checkpoint/revertTurn', turnId,
          operationId: 'p3-after-restore-' + outcome + '-' + randomUUID().slice(0, 6),
          revision: state.checkpoint!.revision,
        });
        state = controller.snapshot().state;
        assert.equal(state.checkpoint?.lastResult?.status, 'restored');
        assert.equal(restoreCalls, 2, 'A fresh retry must reach the real restore after settling');
        assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), 'line1\n');
      }
      cp = state.checkpoint!;
      await controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId,
        operationId: 'p3-after-accept-' + outcome + '-' + randomUUID().slice(0, 6),
        revision: cp.revision,
      });
      state = controller.snapshot().state;
      assert.equal(state.turnState, 'idle');
      assert.equal(state.checkpoint, undefined);
      assert.equal(await service.isAccepted(turnId), true);

      if (outcome === 'resolve') {
        // No permanent barrier: after the review closes, resume the reconnected session and run
        // one fresh turn through completion and acceptance.
        const resumed = controller.resumeSession(
          'p3-after-resume-' + randomUUID().slice(0, 6), 'p3-session');
        await waitFor(() => reconnected.resumeRequests.length === 1, 5000,
          'The settled host did not resume the reconnected session');
        reconnected.resumeRequests[0]!.d.resolve({ sessionId: 'p3-session', configOptions: [] });
        await resumed;
        await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000,
          'The reconnected session did not become ready after settling');
        assert.equal(await service.isAccepted(turnId), true);
        setFixtureDraft(controller, 'new turn after old restore settled');
        prompt = controller.prompt({
          operationId: 'p3-after-new-turn-' + randomUUID().slice(0, 6),
          draftEpoch: controller.snapshot().state.draftEpoch,
        });
        await waitFor(() => reconnected.promptRequests.length === 1, 15_000,
          'A new turn did not dispatch after the old restore settled');
        fs.writeFileSync(path.join(root, 'src/a.ts'), 'new-turn-after-settle\n', 'utf8');
        reconnected.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
        await prompt;
        prompt = undefined;
        await waitFor(() => controller.snapshot().state.turnState === 'review' &&
          controller.snapshot().state.checkpoint?.reconciled === true, 15_000,
          'The new turn after settling did not enter review');
        const newReview = controller.snapshot().state.checkpoint!;
        await controller.acceptCheckpointTurn({
          type: 'checkpoint/acceptTurn', turnId: newReview.turnId,
          operationId: 'p3-after-new-accept-' + randomUUID().slice(0, 6),
          revision: newReview.revision,
        });
        state = controller.snapshot().state;
        assert.equal(state.turnState, 'idle');
        assert.equal(await service.isAccepted(newReview.turnId), true);
      }
    } finally {
      service.restoreTurn = originalRestoreTurn;
      if (prompt) {
        promptClient.promptRequests[promptClient.promptRequests.length - 1]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }
}

/**
 * Real-store zero-change settlement barrier:
 * - a real CheckpointService baseline/reconcile seals a zero-change turn and its terminal
 *   markAccepted disk write is suspended;
 * - process_error followed by ready with no old connection keeps that settlement fail-closed;
 * - new/resume/prompt/discovery are rejected without RPC or state mutation while it is pending;
 * - resolve/reject both drain to idle with no review or queued review, the reconnected state
 *   survives the late callback, and discovery/resume/new turns continue.
 */
async function p3ZeroChangeMarkerSettlingHostFixture(): Promise<void> {
  for (const outcome of ['resolve', 'reject'] as const) {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    const originalMarkAccepted = service.markAccepted.bind(service);
    let prompt: Promise<void> | undefined;
    let promptClient = client;
    let releaseMarker: (() => void) | undefined;
    try {
      setFixtureDraft(controller, 'zero-change marker settling ' + outcome);
      const markerGate = new Promise<void>(resolve => { releaseMarker = resolve; });
      let notifyMarkerStarted!: () => void;
      const markerStarted = new Promise<void>(resolve => { notifyMarkerStarted = resolve; });
      let markCalls = 0;
      service.markAccepted = async (turnId: string) => {
        markCalls += 1;
        if (markCalls === 1) {
          notifyMarkerStarted();
          await markerGate;
          if (outcome === 'reject') throw new Error('injected stale zero-change marker failure');
        }
        return originalMarkAccepted(turnId);
      };
      prompt = controller.prompt({
        operationId: 'p3-zero-change-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      const turnId = controller.snapshot().state.activeTurnId;
      assert.ok(turnId, 'The zero-change turn must expose its host-issued turnId');
      await waitFor(() => client.promptRequests.length === 1, 15000,
        'Real zero-change baseline did not complete');
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await withTimeout(markerStarted, 15000,
        'Real zero-change reconcile did not reach the suspended markAccepted write');
      let state = controller.snapshot().state;
      assert.equal(state.turnState, 'settling');
      assert.equal(state.activeTurnId, undefined);
      assert.equal(state.checkpoint, undefined);
      assert.equal(markCalls, 1);
      // The real service/disk store sealed an unaccepted zero-change reconcile.
      let candidate = await service.getRecoveryCandidate(turnId, { workspaceRoot: root });
      assert.equal(candidate?.reconcile?.changes.length, 0,
        'The real reconcile for an unchanged workspace must be zero-change');
      assert.equal(candidate?.accepted, false, 'The suspended marker must not yet be accepted on disk');

      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      state = controller.snapshot().state;
      assert.equal(state.connectionId, null);
      assert.equal(state.turnState, 'settling', 'process_error must keep the zero-change settlement barrier');
      assert.equal(state.checkpoint, undefined);
      assert.equal(state.sessionState, 'resume_available');
      assert.equal(state.sessionId, 'p3-session');

      const reconnected = new MockAgentClient(defaultCapabilities());
      const capabilities = reconnected.capabilities;
      const connectionId = 'p3-zero-change-reconnect-' + outcome;
      controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities },
        { client: reconnected, connectionId, root, capabilities });
      promptClient = reconnected;
      state = controller.snapshot().state;
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId);
      assert.equal(state.turnState, 'settling',
        'A direct ready reconnect must keep the zero-change settlement barrier');
      assert.equal(state.checkpoint, undefined);
      assert.equal(state.activeTurnId, undefined);
      assert.equal(state.sessionState, 'resume_available');
      assert.equal(state.sessionId, 'p3-session');
      assert.equal(state.items.length, 1);
      assert.equal(reconnected.newRequests.length, 0);
      assert.equal(reconnected.resumeRequests.length, 0);
      assert.equal(reconnected.promptRequests.length, 0);

      // Local draft editing stays available; every entry that could race the issued marker
      // is rejected before any Agent RPC, host confirmation, or durable write.
      const draftWhileSettling = 'draft ready while zero-change marker settles ' + outcome;
      setFixtureDraft(controller, draftWhileSettling);
      const version = controller.snapshot().state.version;
      await controller.prompt({
        operationId: 'p3-zero-blocked-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      await controller.createSession('p3-zero-blocked-new-' + outcome + '-' + randomUUID().slice(0, 6));
      await controller.resumeSession('p3-zero-blocked-resume-' + outcome + '-' + randomUUID().slice(0, 6));
      await assert.rejects(controller.discoverCheckpointReviews(root),
        /checkpoint discovery cannot run while a turn or checkpoint operation is active/,
        'Discovery must stay fail-closed while the zero-change marker settles');

      state = controller.snapshot().state;
      assert.equal(state.version, version, 'Blocked operations must not emit a state mutation');
      assert.equal(state.turnState, 'settling');
      assert.equal(state.checkpoint, undefined);
      assert.equal(state.draft.text, draftWhileSettling);
      assert.equal(state.items.length, 1);
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId);
      assert.equal(state.sessionId, 'p3-session');
      assert.equal(reconnected.newRequests.length, 0);
      assert.equal(reconnected.resumeRequests.length, 0);
      assert.equal(reconnected.promptRequests.length, 0);
      assert.equal(await service.isAccepted(turnId), false);
      candidate = await service.getRecoveryCandidate(turnId, { workspaceRoot: root });
      assert.equal(candidate?.reconcile?.changes.length, 0);
      assert.equal(candidate?.accepted, false);

      releaseMarker!();
      await withTimeout(prompt, 15000, 'The zero-change prompt did not resolve after its marker settled');
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'idle', 5000,
        'The settled zero-change turn did not return to idle');
      state = controller.snapshot().state;
      assert.equal(state.turnState, 'idle');
      assert.equal(state.activeTurnId, undefined);
      assert.equal(state.checkpoint, undefined, 'Zero-change settlement must not project a review');
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId,
        'A late marker completion must not replace the reconnected connection');
      assert.equal(state.sessionId, 'p3-session');
      assert.equal(state.sessionState, 'resume_available');
      assert.equal(state.items.length, 1);
      assert.equal(state.error ?? null, null,
        'A rejected old marker must not surface an error on the reconnected session');
      assert.equal(state.draft.text, draftWhileSettling);
      assert.equal(markCalls, 1);
      assert.equal(await service.isAccepted(turnId), outcome === 'resolve',
        'Only the resolved real marker write may accept the turn');

      // A sealed zero-change record is not revived into a fake review; discovery is clean.
      const discovered = await controller.discoverCheckpointReviews(root);
      assert.deepEqual(discovered, { applied: true, superseded: false });
      state = controller.snapshot().state;
      assert.equal(state.turnState, 'idle');
      assert.equal(state.checkpoint, undefined);

      // Legitimate recovery and a fresh zero-change turn both continue on the reconnected host.
      const resumed = controller.resumeSession(
        'p3-zero-after-resume-' + outcome + '-' + randomUUID().slice(0, 6));
      await waitFor(() => reconnected.resumeRequests.length === 1, 5000,
        'The settled host did not resume the reconnected session');
      reconnected.resumeRequests[0]!.d.resolve({ sessionId: 'p3-session', configOptions: [] });
      await resumed;
      await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000,
        'The reconnected session did not become ready after the zero-change marker settled');
      setFixtureDraft(controller, 'new zero-change turn after marker settled ' + outcome);
      prompt = controller.prompt({
        operationId: 'p3-zero-after-turn-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      const nextTurnId = controller.snapshot().state.activeTurnId;
      assert.ok(nextTurnId);
      await waitFor(() => reconnected.promptRequests.length === 1, 15000,
        'A new turn did not dispatch after the zero-change marker settled');
      reconnected.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'idle', 15000,
        'The next zero-change turn did not settle back to idle');
      state = controller.snapshot().state;
      assert.equal(state.checkpoint, undefined);
      assert.equal(markCalls, 2, 'The next zero-change turn must reach a fresh terminal marker write');
      assert.equal(await service.isAccepted(nextTurnId), true);
    } finally {
      service.markAccepted = originalMarkAccepted;
      releaseMarker?.();
      if (prompt) {
        promptClient.promptRequests[promptClient.promptRequests.length - 1]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }
}

/**
 * Real-store zero-change marker + auto-new:
 * - clearing the session while the terminal marker is suspended leaves auto-new deferred behind
 *   the shared local-I/O barrier after a direct ready reconnect;
 * - marker resolve/reject both drain to idle, then auto-new creates exactly one session;
 * - the late callback cannot overwrite the newer creating session, and a new turn completes.
 */
async function p3ZeroChangeMarkerAutoNewHostFixture(): Promise<void> {
  for (const outcome of ['resolve', 'reject'] as const) {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    const originalMarkAccepted = service.markAccepted.bind(service);
    let prompt: Promise<void> | undefined;
    let promptClient = client;
    let releaseMarker: (() => void) | undefined;
    try {
      const draftText = 'auto-new behind zero-change marker ' + outcome;
      setFixtureDraft(controller, draftText);
      const markerGate = new Promise<void>(resolve => { releaseMarker = resolve; });
      let notifyMarkerStarted!: () => void;
      const markerStarted = new Promise<void>(resolve => { notifyMarkerStarted = resolve; });
      let markCalls = 0;
      service.markAccepted = async (turnId: string) => {
        markCalls += 1;
        if (markCalls === 1) {
          notifyMarkerStarted();
          await markerGate;
          if (outcome === 'reject') throw new Error('injected stale zero-change marker failure before auto-new');
        }
        return originalMarkAccepted(turnId);
      };
      prompt = controller.prompt({
        operationId: 'p3-zero-autonew-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      const turnId = controller.snapshot().state.activeTurnId;
      assert.ok(turnId);
      await waitFor(() => client.promptRequests.length === 1, 15000,
        'Real zero-change baseline for auto-new did not complete');
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await withTimeout(markerStarted, 15000,
        'Real zero-change reconcile did not reach the suspended markAccepted write');
      assert.equal(controller.snapshot().state.turnState, 'settling');

      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      controller.setEnvironment({ state: 'restricted', reason: 'trust' });
      let state = controller.snapshot().state;
      assert.equal(state.turnState, 'idle');
      assert.equal(state.sessionState, 'none');
      assert.equal(state.sessionId, undefined);
      assert.equal(state.checkpoint, undefined);
      assert.deepEqual(state.items, []);

      const reconnected = new MockAgentClient(defaultCapabilities());
      const capabilities = reconnected.capabilities;
      const connectionId = 'p3-zero-autonew-reconnect-' + outcome;
      controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities },
        { client: reconnected, connectionId, root, capabilities });
      promptClient = reconnected;
      state = controller.snapshot().state;
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId);
      assert.equal(state.turnState, 'idle');
      assert.equal(state.sessionState, 'none');
      assert.equal(state.checkpoint, undefined);
      assert.equal(state.draft.text, '', 'The settled prompt clears its submitted draft');
      const draftWhilePending = 'draft while auto-new marker pending ' + outcome;
      setFixtureDraft(controller, draftWhilePending);
      await sleep(150);
      assert.equal(reconnected.newRequests.length, 0,
        'Auto-new must wait behind the suspended zero-change terminal marker');
      assert.equal(markCalls, 1);

      releaseMarker!();
      await withTimeout(prompt, 15000, 'The zero-change prompt did not resolve after its marker settled');
      prompt = undefined;
      await waitFor(() => reconnected.newRequests.length === 1, 5000,
        'Auto-new did not run after the zero-change marker I/O drained');
      state = controller.snapshot().state;
      assert.equal(state.sessionState, 'creating',
        'The late marker completion must not overwrite the newer auto-new session state');
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId);
      assert.equal(state.draft.text, draftWhilePending);
      assert.equal(markCalls, 1);
      reconnected.newRequests[0]!.d.resolve({ sessionId: 'p3-zero-auto-session', configOptions: [] });
      await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000,
        'The auto-created session did not become ready after the marker settled');
      state = controller.snapshot().state;
      assert.equal(state.sessionId, 'p3-zero-auto-session');
      assert.equal(state.turnState, 'idle');
      assert.equal(state.checkpoint, undefined);
      assert.equal(state.error ?? null, null);
      assert.equal(state.draft.text, draftWhilePending);
      assert.equal(await service.isAccepted(turnId), outcome === 'resolve');
      const candidate = await service.getRecoveryCandidate(turnId, { workspaceRoot: root });
      assert.equal(candidate?.reconcile?.changes.length, 0);
      assert.equal(candidate?.accepted, outcome === 'resolve');

      const discovered = await controller.discoverCheckpointReviews(root);
      assert.deepEqual(discovered, { applied: true, superseded: false });
      state = controller.snapshot().state;
      assert.equal(state.turnState, 'idle');
      assert.equal(state.checkpoint, undefined);

      setFixtureDraft(controller, 'new turn after auto-new ' + outcome);
      prompt = controller.prompt({
        operationId: 'p3-zero-autonew-followup-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      const nextTurnId = controller.snapshot().state.activeTurnId;
      assert.ok(nextTurnId);
      await waitFor(() => reconnected.promptRequests.length === 1, 15000,
        'A new turn did not dispatch on the auto-created session');
      reconnected.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'idle', 15000,
        'The follow-up zero-change turn did not settle to idle');
      assert.equal(controller.snapshot().state.checkpoint, undefined);
      assert.equal(markCalls, 2);
      assert.equal(await service.isAccepted(nextTurnId), true);
    } finally {
      service.markAccepted = originalMarkAccepted;
      releaseMarker?.();
      if (prompt) {
        promptClient.promptRequests[promptClient.promptRequests.length - 1]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }
}

/**
 * Real-store zero-change marker + reset:
 * - reset while the terminal marker is suspended establishes a newer environment and draft;
 * - marker resolve/reject only releases its own prompt and never commits over that state;
 * - after the marker settles, a fresh ready connection auto-creates one session, discovery
 *   stays clean and a new zero-change turn completes.
 */
async function p3ZeroChangeMarkerResetHostFixture(): Promise<void> {
  for (const outcome of ['resolve', 'reject'] as const) {
    const fixture = await readyP3HostFixture();
    const { client, controller, service, root } = fixture;
    const originalMarkAccepted = service.markAccepted.bind(service);
    let prompt: Promise<void> | undefined;
    let promptClient = client;
    let releaseMarker: (() => void) | undefined;
    try {
      setFixtureDraft(controller, 'reset while zero-change marker settles ' + outcome);
      const markerGate = new Promise<void>(resolve => { releaseMarker = resolve; });
      let notifyMarkerStarted!: () => void;
      const markerStarted = new Promise<void>(resolve => { notifyMarkerStarted = resolve; });
      let markCalls = 0;
      service.markAccepted = async (turnId: string) => {
        markCalls += 1;
        if (markCalls === 1) {
          notifyMarkerStarted();
          await markerGate;
          if (outcome === 'reject') throw new Error('injected stale zero-change marker failure after reset');
        }
        return originalMarkAccepted(turnId);
      };
      prompt = controller.prompt({
        operationId: 'p3-zero-reset-prompt-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      const turnId = controller.snapshot().state.activeTurnId;
      assert.ok(turnId);
      await waitFor(() => client.promptRequests.length === 1, 15000,
        'Real zero-change baseline for reset did not complete');
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await withTimeout(markerStarted, 15000,
        'Real zero-change reconcile did not reach the suspended markAccepted write');
      assert.equal(controller.snapshot().state.turnState, 'settling');

      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      controller.reset({ state: 'checking' });
      let state = controller.snapshot().state;
      assert.equal(state.env.state, 'checking');
      assert.equal(state.connectionId, null);
      assert.equal(state.turnState, 'idle');
      assert.equal(state.sessionState, 'none');
      assert.equal(state.sessionId, undefined);
      assert.equal(state.checkpoint, undefined);
      assert.deepEqual(state.items, []);
      // Establish newer state after reset that a stale terminal callback must not touch.
      const draftAfterReset = 'new draft after zero-change reset ' + outcome;
      setFixtureDraft(controller, draftAfterReset);
      state = controller.snapshot().state;
      const version = state.version;
      const draftEpoch = state.draftEpoch;
      releaseMarker!();
      await withTimeout(prompt, 15000, 'The zero-change prompt did not resolve after its reset marker settled');
      prompt = undefined;
      await sleep(120);
      state = controller.snapshot().state;
      assert.equal(state.version, version,
        'A stale terminal marker completion must not commit over the reset state');
      assert.equal(state.env.state, 'checking');
      assert.equal(state.connectionId, null);
      assert.equal(state.turnState, 'idle');
      assert.equal(state.sessionState, 'none');
      assert.equal(state.sessionId, undefined);
      assert.equal(state.checkpoint, undefined);
      assert.deepEqual(state.items, []);
      assert.equal(state.draft.text, draftAfterReset);
      assert.equal(state.draftEpoch, draftEpoch);
      assert.equal(state.error ?? null, null);
      assert.equal(markCalls, 1);
      assert.equal(await service.isAccepted(turnId), outcome === 'resolve');

      // A fresh ready connection after the barrier drained auto-creates one session.
      const reconnected = new MockAgentClient(defaultCapabilities());
      const capabilities = reconnected.capabilities;
      const connectionId = 'p3-zero-reset-reconnect-' + outcome;
      controller.setEnvironment({ state: 'ready', agentName: 'mock', dshPath: 'fixture', capabilities },
        { client: reconnected, connectionId, root, capabilities });
      promptClient = reconnected;
      await waitFor(() => reconnected.newRequests.length === 1, 5000,
        'A fresh ready connection did not auto-create a session after the reset marker settled');
      state = controller.snapshot().state;
      assert.equal(state.env.state, 'ready');
      assert.equal(state.connectionId, connectionId);
      assert.equal(state.sessionState, 'creating');
      reconnected.newRequests[0]!.d.resolve({ sessionId: 'p3-zero-reset-session', configOptions: [] });
      await waitFor(() => controller.snapshot().state.sessionState === 'ready', 5000,
        'The auto-created session after reset did not become ready');
      state = controller.snapshot().state;
      assert.equal(state.sessionId, 'p3-zero-reset-session');
      assert.equal(state.turnState, 'idle');
      assert.equal(state.checkpoint, undefined);
      assert.equal(state.draft.text, draftAfterReset);
      const discovered = await controller.discoverCheckpointReviews(root);
      assert.deepEqual(discovered, { applied: true, superseded: false });
      state = controller.snapshot().state;
      assert.equal(state.turnState, 'idle');
      assert.equal(state.checkpoint, undefined);

      setFixtureDraft(controller, 'new turn after reset marker settled ' + outcome);
      prompt = controller.prompt({
        operationId: 'p3-zero-reset-followup-' + outcome + '-' + randomUUID().slice(0, 6),
        draftEpoch: controller.snapshot().state.draftEpoch,
      });
      const nextTurnId = controller.snapshot().state.activeTurnId;
      assert.ok(nextTurnId);
      await waitFor(() => reconnected.promptRequests.length === 1, 15000,
        'A new turn did not dispatch after the reset marker settled');
      reconnected.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      prompt = undefined;
      await waitFor(() => controller.snapshot().state.turnState === 'idle', 15000,
        'The follow-up zero-change turn after reset did not settle to idle');
      assert.equal(controller.snapshot().state.checkpoint, undefined);
      assert.equal(markCalls, 2);
      assert.equal(await service.isAccepted(nextTurnId), true);
    } finally {
      service.markAccepted = originalMarkAccepted;
      releaseMarker?.();
      if (prompt) {
        promptClient.promptRequests[promptClient.promptRequests.length - 1]?.d.resolve({ stopReason: 'cancelled' });
        await prompt.catch(() => undefined);
      }
      try { await closeFixtureEditors(root); } catch { /* best-effort */ }
      fixture.providerRegistration.dispose();
      fixture.provider.dispose();
      controller.dispose();
      await removeDirWithRetry(root);
      await removeDirWithRetry(fixture.storeRoot);
    }
  }
}

/** Locale strings for modal recovery confirmations must carry the mandated bilingual risk disclosures. */
function assertRecoveryModalLabels(labels: Record<string, string>, zh: boolean): void {
  const reconcile = labels.checkpointRecoveryReconcileDetail!;
  const accept = labels.checkpointRecoveryAcceptDetail!;
  const clear = labels.checkpointRecoveryClearDetail!;
  for (const text of [reconcile, accept, clear]) {
    assert.ok(text.length > 80, 'Recovery confirmation detail must be explicit, not a bare prompt');
    assert.ok(zh ? text.includes('其他窗口') : text.toLowerCase().includes('other window'), 'Must mention other windows');
    assert.ok(zh ? text.includes('活动任务') : text.toLowerCase().includes('active task'), 'Must require no active task in other windows');
  }
  assert.ok(zh ? reconcile.includes('原子快照') : reconcile.toLowerCase().includes('atomic'), 'Reconcile must warn disk is not atomic turn-end snapshot');
  assert.ok(zh ? accept.includes('终态') && accept.includes('GC') : accept.includes('terminal') && accept.includes('GC'), 'Accept must explain terminal and GC risk');
  assert.ok(zh ? clear.includes('永久') && clear.includes('清理') : clear.includes('irreversible') && clear.includes('prunes'), 'Clear must explain deletion and pruning risk');
}

interface P4CloseRpcCall {
  sessionId: string;
  ok: boolean;
}

/**
 * Real P4 host path: two real CLI sessions over one real ACP connection, strict list/switch
 * intents through dispatchSessionMessage, and a seeded local HistoryStore record. No prompt is
 * sent to a model; only session/new, session/list, session/resume, session/close and local
 * history I/O are exercised so the case is deterministic without credentials. The real CLI lists
 * only non-active sessions, so setup closes the first session before listing it; the production
 * switch then resumes that listed session and closes the currently active second session.
 */
async function p4SessionHostFixture(cliBin: string): Promise<void> {
  const workspaceRoot = fs.realpathSync.native(vscode.workspace.workspaceFolders![0]!.uri.fsPath);
  const historyStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p4-host-history-'));
  const logs: string[] = [];
  const store = new HistoryStore({
    storageRoot: historyStorageRoot,
    workspaceRoot,
    dshHome: process.env.DSH_HOME,
    logger: code => logs.push(`[history] ${code}`),
  });
  const closeRpcCalls: P4CloseRpcCall[] = [];
  const promptCalls: string[] = [];
  const wrappedClients = new WeakMap<AgentClient, AgentClient>();
  const trackClient = (real: AgentClient): AgentClient => {
    const existing = wrappedClients.get(real);
    if (existing) return existing;
    const tracked = new Proxy(real, {
      get(target, prop) {
        if (prop === 'closeSession') {
          return async (sessionId: string) => {
            try {
              const result = await target.closeSession(sessionId);
              closeRpcCalls.push({ sessionId, ok: true });
              return result;
            } catch (error) {
              closeRpcCalls.push({ sessionId, ok: false });
              throw error;
            }
          };
        }
        if (prop === 'prompt') {
          return async (sessionId: string, blocks: Parameters<AgentClient['prompt']>[1]) => {
            promptCalls.push(sessionId);
            return target.prompt(sessionId, blocks);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    wrappedClients.set(real, tracked);
    return tracked;
  };

  let controller: SessionController | undefined;
  let runtime: DshRuntime | undefined;
  runtime = new DshRuntime(status => {
    if (status.state === 'ready') {
      const connection = runtime?.getConnection();
      if (connection) {
        controller?.setEnvironment(status, {
          client: trackClient(connection.client),
          connectionId: connection.connectionId,
          root: connection.root,
          capabilities: connection.capabilities,
        });
        return;
      }
    }
    controller?.setEnvironment(status);
  }, line => logs.push(line), undefined, {
    permissionDecider: (request, signal) => controller?.permissionDecider(request, signal) ?? 'cancelled',
  });
  const session = new SessionController('en', () => {}, {
    history: store,
    log: line => logs.push(line),
    shutdownTimeoutMs: 1000,
  });
  controller = session;
  try {
    await runtime.ensureStarted({ root: workspaceRoot, configuredPath: cliBin, timeout: 45_000 }, false);
    const first = await waitForValue(() => {
      const state = session.snapshot().state;
      if (state.env.state === 'dsh_missing' || state.env.state === 'process_error') {
        throw new Error(`P4 real CLI fixture could not start (${state.env.state})`);
      }
      return state.sessionState === 'ready' && state.sessionId ? state : undefined;
    }, 90_000, 'the first real CLI session did not become ready');
    if (first.env.state !== 'ready') throw new Error('P4 real CLI fixture did not report a ready environment');
    assert.equal(first.env.capabilities.list, true, 'the real CLI must declare sessionCapabilities.list');
    assert.equal(first.env.capabilities.resume, true, 'the real CLI must declare sessionCapabilities.resume');
    assert.equal(first.env.capabilities.close, true, 'the real CLI must declare sessionCapabilities.close');
    const firstId = first.sessionId!;

    const seededUserText = 'P4 host local history question ' + randomUUID().slice(0, 8);
    const seededAssistantText = 'P4 host local history answer ' + randomUUID().slice(0, 8);
    const seededTurnId = 'p4-host-turn-' + randomUUID().slice(0, 8);
    await store.openSession(firstId);
    // HistoryStore uses max(header.createdAt, turn.updatedAt); do not backdate the fixture turn.
    const seededAt = new Date().toISOString();
    await store.recordTurn({
      schemaVersion: 1,
      turnId: seededTurnId,
      startedAt: seededAt,
      updatedAt: seededAt,
      outcome: 'completed',
      thoughtOmitted: true,
      items: [
        {
          id: `p4-user-${seededTurnId}`, type: 'user', turnId: seededTurnId, at: seededAt,
          text: seededUserText, delivery: 'sent', chips: [],
        },
        {
          id: `p4-assistant-${seededTurnId}`, type: 'assistant', turnId: seededTurnId, at: seededAt,
          text: seededAssistantText,
        },
      ],
    }, firstId);
    const seededLoad = await store.load(firstId);
    assert.equal(seededLoad.status, 'local', 'the real HistoryStore must persist the seeded record');

    const newMessage = { type: 'session/new' as const, operationId: 'p4-host-new-' + randomUUID().slice(0, 8) };
    assert.equal(isWebviewMessage(newMessage), true, 'the session/new fixture intent must pass the strict gate');
    assert.equal(dispatchSessionMessage(newMessage, session), true, 'dispatchSessionMessage must route session/new');
    const secondId = await waitForValue(() => {
      const state = session.snapshot().state;
      return state.sessionState === 'ready' && typeof state.sessionId === 'string' && state.sessionId !== firstId
        ? state.sessionId : undefined;
    }, 30_000, 'the second real CLI session did not become ready');
    // ACP session/list exposes only non-active root sessions. Both live sessions stay active
    // until closed in the real CLI, so close the first explicitly to make it listable; the
    // switch below still owns and observes the close of the then-active second session.
    const realConnection = runtime.getConnection();
    assert.ok(realConnection, 'the real CLI connection must still be available before listing');
    await realConnection.client.closeSession(firstId);

    const listSessions = async (label: string) => {
      const message = { type: 'session/list' as const, operationId: 'p4-host-list-' + randomUUID().slice(0, 8) };
      assert.equal(isWebviewMessage(message), true, `${label}: session/list must pass the strict gate`);
      assert.equal(dispatchSessionMessage(message, session), true, `${label}: session/list must be routed`);
      return waitForValue(() => {
        const list = session.snapshot().state.sessionList;
        if (list.status === 'error') throw new Error(`${label}: ${list.message ?? 'session list failed'}`);
        return list.status === 'ready' ? list : undefined;
      }, 30_000, `${label}: session/list did not become ready`);
    };
    const listed = await listSessions('before switch');
    const firstEntry = listed.items.find(entry => entry.sessionId === firstId);
    assert.ok(firstEntry, 'the inactive first real CLI session must appear in session/list');
    const normalizeCwd = (value: string): string => {
      let resolved = value;
      try { resolved = fs.realpathSync.native(value); } catch { /* keep the CLI-reported cwd */ }
      resolved = path.resolve(resolved);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    assert.equal(normalizeCwd(firstEntry.cwd), normalizeCwd(workspaceRoot), 'listed cwd must match the workspace root');
    assert.equal(firstEntry.title, seededUserText, 'session/list must enrich the title only from the local record');
    assert.equal(firstEntry.updatedAt, seededAt, 'session/list must enrich the local update time');
    assert.equal(firstEntry.coverage, 'local', 'session/list must expose local coverage');

    const beforeSwitch = session.snapshot().state;
    assert.equal(beforeSwitch.sessionId, secondId);
    assert.equal(beforeSwitch.error, null);
    assert.equal(beforeSwitch.canSwitch, true, 'real CLI list/resume/close capabilities must enable switching');
    const switchMessage = {
      type: 'session/switch' as const,
      operationId: 'p4-host-switch-' + randomUUID().slice(0, 8),
      sessionId: firstId,
    };
    assert.equal(isWebviewMessage(switchMessage), true, 'the session/switch intent must pass the strict gate');
    assert.equal(dispatchSessionMessage(switchMessage, session), true, 'dispatchSessionMessage must route session/switch');
    const switched = await waitForValue(() => {
      const state = session.snapshot().state;
      if (state.error) throw new Error('session/switch failed: ' + state.error.message);
      return state.sessionState === 'ready' && state.sessionId === firstId ? state : undefined;
    }, 30_000, 'session/switch did not become ready on the first session');
    assert.deepEqual(closeRpcCalls, [{ sessionId: secondId, ok: true }],
      'switch must resume the target first and close the old session through the real CLI');
    assert.equal(switched.turnState, 'idle');
    assert.equal(switched.activeTurnId, undefined);
    assert.equal(switched.approvals.length, 0);

    const loaded = await waitForValue(() => {
      const state = session.snapshot().state;
      return state.sessionId === firstId && state.history.coverage === 'local' ? state : undefined;
    }, 15_000, 'local history did not load after the switch');
    assert.equal(loaded.historyUnavailable, false, 'a complete local record must clear the missing-history notice');
    assert.equal(loaded.items.length, 2, 'local history must restore only persisted items and never fabricate or replay');
    const restoredUser = loaded.items[0];
    assert.ok(restoredUser && restoredUser.type === 'user', 'the first restored item must be the local user item');
    assert.equal(restoredUser.text, seededUserText);
    const restoredAssistant = loaded.items[1];
    assert.ok(restoredAssistant && restoredAssistant.type === 'assistant',
      'the second restored item must be the local assistant item');
    assert.equal(restoredAssistant.text, seededAssistantText);

    const afterSwitchList = await listSessions('after switch');
    assert.ok(afterSwitchList.items.some(entry => entry.sessionId === secondId),
      'the closed previous session must be listed as an inactive real CLI session');
    assert.equal(promptCalls.length, 0, 'the real-model prompt path must not be called');
    assert.equal(logs.some(line => line.includes(seededUserText) || line.includes(seededAssistantText)), false,
      'local history content must never appear in logs');
  } finally {
    session.dispose();
    try {
      await runtime?.stop();
    } finally {
      await removeDirWithRetry(historyStorageRoot);
    }
  }
}

interface P4LayoutOffender {
  tag: string;
  className: string;
  label: string;
  left: number;
  right: number;
  width: number;
}

interface P4LayoutMeasurement {
  index: number;
  viewportWidth: number;
  documentScrollWidth: number;
  bodyScrollWidth: number;
  clientWidth: number;
  offenders: P4LayoutOffender[];
  offenderCount: number;
  controlCount: number;
  visibleControlCount: number;
}

interface P4LayoutResultMessage {
  type: 'p4-layout/result';
  results: P4LayoutMeasurement[];
}

/** Representative real-shaped state derived from the live extension snapshot. */
function p4LayoutProbeStates(base: SessionState): { states: SessionState[]; markers: string[] } {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8);
  const longFolder = 'layout-probe-deeply-nested-workspace-folder-' + suffix;
  const longPath = ['src', longFolder, 'nested', longFolder, 'even-deeper', 'layout-probe-file-with-a-very-long-name.ts'].join('/');
  const longOutput = 'P4_LONG_TOOL_OUTPUT_' + 'x'.repeat(1600) + '_' + suffix;
  const longTitle = 'P4 local title ' + 'with a deliberately long session description '.repeat(7) + suffix;
  const currentId = 'layout-current-' + suffix;
  const otherId = 'layout-other-' + suffix;
  const turnId = 'layout-turn-' + suffix;
  const nowIso = new Date().toISOString();
  const build = (locale: 'en' | 'zh-CN', offset: number): { state: SessionState; marker: string } => {
    const marker = 'P4_LAYOUT_PROBE_' + (locale === 'en' ? 'EN' : 'ZH') + '_' + suffix;
    const localeLine = locale === 'en'
      ? 'The session switcher and menus must wrap inside a 320px viewport.'
      : '会话切换器与会话菜单必须在 320 像素宽度内换行且不产生水平溢出。';
    const state: SessionState = {
      ...base,
      // Each locale also drives forward-only draft and model snapshots inside the probe.
      version: base.version + 1000 + offset * 10,
      envRevision: base.envRevision + offset,
      draftEpoch: base.draftEpoch,
      locale,
      env: {
        state: 'ready',
        agentName: 'P4 320px layout probe',
        dshPath: 'C:\\' + 'very-long-installed-cli-path-'.repeat(8) + 'bin.js',
        cliVersion: '0.1.5-rc.3',
        capabilities: { list: true, resume: true, close: true, image: true },
      },
      auth: 'verified',
      draft: {
        text: localeLine,
        chips: [{
          id: 'layout-chip-' + suffix,
          kind: 'terminal',
          source: 'terminal',
          command: 'pwsh -NoLogo -Command "' + 'Get-ChildItem -Recurse -Path .; '.repeat(8) + '"',
          content: longOutput,
          exitCode: 1,
          truncated: true,
        }],
        draftRevision: base.draft.draftRevision + 1,
      },
      connectionId: 'layout-probe-connection',
      sessionState: 'ready',
      sessionId: currentId,
      canResume: false,
      historyUnavailable: false,
      sessionList: {
        status: 'ready',
        items: [
          { sessionId: currentId, cwd: longPath, title: 'P4 layout probe current session', updatedAt: nowIso, coverage: 'local' },
          { sessionId: otherId, cwd: longPath, title: longTitle, updatedAt: nowIso, coverage: 'local' },
          { sessionId: 'layout-prefix-' + suffix, cwd: longPath, coverage: 'prefix-unavailable' },
        ],
        nextCursor: 'layout-probe-opaque-cursor-' + suffix,
      },
      history: { coverage: 'local' },
      canSwitch: true,
      canClearHistory: true,
      canClearAcceptedSnapshots: true,
      turnState: 'review',
      activeTurnId: undefined,
      config: [{
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'model-alpha',
        choices: [
          { value: 'model-alpha', name: 'A deliberately long model choice name that must stay inside 320px', description: longPath },
          { value: 'model-beta', name: 'Second model choice' },
        ],
      }],
      configPending: false,
      plan: undefined,
      usage: { used: 1234, size: 8192 },
      items: [
        {
          id: 'layout-user-' + suffix,
          type: 'user',
          turnId,
          operationId: 'layout-operation-' + suffix,
          status: 'sent',
          messageId: 'layout-user-message',
          text: marker + '\n\n' + localeLine + ' [' + longPath + ']',
          chips: [{
            id: 'layout-user-chip-' + suffix,
            relativePath: longPath,
            startLine: 1,
            endLine: 2,
            languageId: 'typescript',
            content: longOutput,
            kind: 'selection',
            source: 'selection',
          }],
        },
        {
          id: 'layout-assistant-' + suffix,
          type: 'assistant',
          turnId,
          messageId: 'layout-assistant-message',
          text: localeLine + ' long-identifier-' + 'A'.repeat(180) + '.' + suffix,
          blocks: [{ type: 'text', text: localeLine }],
        },
        {
          id: 'layout-tool-' + suffix,
          type: 'tool',
          turnId,
          toolCallId: 'layout-tool-call-' + suffix,
          tool: {
            toolCallId: 'layout-tool-call-' + suffix,
            title: 'Read ' + longPath,
            name: 'read_file',
            kind: 'read',
            status: 'completed',
            locations: [{ path: longPath, line: 42 }],
            rawInput: { path: longPath },
            rawOutput: longOutput,
          },
        },
      ],
      approvals: [{
        requestId: 'layout-approval-' + suffix,
        turnId,
        sessionId: currentId,
        toolCallId: 'layout-approval-tool-' + suffix,
        status: 'pending',
        options: ['allow_once', 'reject_once'],
        tool: {
          toolCallId: 'layout-approval-tool-' + suffix,
          title: 'Run the long layout probe command in ' + longPath,
          name: 'run_command',
          kind: 'execute',
          command: 'pwsh -NoLogo -Command "' + 'Get-ChildItem -Recurse -File | Select-Object FullName; '.repeat(8) + '"',
          paths: [longPath],
          sandboxPermissions: 'workspace-write',
          justification: 'Exercise a representative approval card at 320px.',
        },
      }],
      checkpoint: {
        turnId,
        revision: 1,
        status: 'review',
        outcome: 'completed',
        changes: [
          {
            fileId: 'layout-file-a-' + suffix,
            pathKey: longPath,
            changeType: 'modified',
            status: 'ready',
            recoverable: true,
            reason: null,
            addedLines: 123,
            removedLines: 45,
            reviewState: 'unreviewed',
          },
          {
            fileId: 'layout-file-b-' + suffix,
            pathKey: longPath + '.md',
            changeType: 'added',
            status: 'ready',
            recoverable: true,
            reason: null,
            addedLines: 2,
            removedLines: 0,
            reviewState: 'unreviewed',
          },
        ],
        summary: { added: 1, modified: 1, deleted: 0, ready: 2, excluded: 0, unrecoverable: 0 },
        addedLines: 125,
        removedLines: 45,
        lineStatsPartial: false,
        reconciled: true,
        recovery: 'none',
        busy: false,
        scope: {
          protectedFileCount: 3,
          excludedCount: 0,
          excludedByReason: {},
          maxFileBytes: 1048576,
          scopeNote: 'Layout probe scope contains ' + longPath,
        },
        lastResult: null,
        error: null,
      },
      error: null,
    };
    return { state, marker };
  };
  const first = build('en', 0);
  const second = build('zh-CN', 1);
  return { states: [first.state, second.state], markers: [first.marker, second.marker] };
}

/** Builds a test-only WebviewPanel harness; the product Webview bundle is embedded at exactly 320px. */
function p4LayoutProbeHtml(
  extensionUri: vscode.Uri,
  states: readonly SessionState[],
  markers: readonly string[],
): string {
  // Inline the built files instead of loading them from the webview resource host: an iframe
  // srcdoc has no VS Code resource allowlist, and inlining keeps the probe fully offline and
  // deterministic while still executing the exact built dist/webview bundle.
  const bundle = fs.readFileSync(
    path.join(extensionUri.fsPath, 'dist', 'webview', 'assets', 'index.js'), 'utf8',
  ).replace(/<\/script/gi, '<\\/script');
  const styles = fs.readFileSync(
    path.join(extensionUri.fsPath, 'dist', 'webview', 'assets', 'index.css'), 'utf8',
  ).replace(/<\/style/gi, '<\\/style');
  const iframePrelude = [
    '(function () {',
    '  function reportError(message) { parent.postMessage({ source: "dsh-p4-layout", kind: "error", message: String(message) }, "*"); }',
    '  const picks = [];',
    '  const edits = [];',
    '  const attached = [];',
    '  let latest;',
    '  window.acquireVsCodeApi = function () {',
    '    return {',
    '      getState: function () { return undefined; },',
    '      setState: function () {},',
    '      postMessage: function (message) {',
    '        if (message.type === "session/setConfig") picks.push(message);',
    '        if (message.type === "draft/update") edits.push(message);',
    '        if (message.type === "context/referenceFile") attached.push(message);',
    '        if (message.type === "session/prompt") reportError("Unexpected automatic prompt");',
    '        parent.postMessage({ source: "dsh-p4-layout", kind: "message", payload: message }, "*");',
    '      },',
    '    };',
    '  };',
    '  window.addEventListener("error", function (event) { const target = event.target && event.target.tagName ? " @" + event.target.tagName : ""; reportError((event.message || "script error") + target); }, true);',
    '  window.addEventListener("securitypolicyviolation", function (event) { reportError("csp " + event.violatedDirective + " " + event.blockedURI); });',
    '  document.addEventListener("securitypolicyviolation", function (event) { reportError("csp " + event.violatedDirective + " " + event.blockedURI); });',
    '  window.addEventListener("unhandledrejection", function (event) { reportError(event.reason || "unhandled rejection"); });',
    '  const measured = new Set();',
    '  async function checkComposer() {',
    '    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));',
    '    const state = { ...latest, version: latest.version + 1, turnState: "idle", items: [], approvals: [], checkpoint: undefined, draft: { text: "", chips: [], draftRevision: 7 } };',
    '    window.dispatchEvent(new MessageEvent("message", { data: { type: "state/snapshot", state } }));',
    '    await paint();',
    '    const input = document.querySelector(".dsh-input textarea");',
    '    const height = input.clientHeight;',
    '    document.querySelector(".dsh-starters button").click();',
    '    await paint();',
    '    if (!input.value || document.activeElement !== input || edits.length !== 1 || edits[0].text !== input.value) throw Error("Starter did not create one focused draft");',
    '    const long = Array(12).fill("Test").join(String.fromCharCode(10)) + " @";',
    '    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, long);',
    '    input.dispatchEvent(new Event("input", { bubbles: true }));',
    '    await paint();',
    '    if (input.clientHeight <= height || !document.querySelector(".dsh-file-suggestion")) throw Error("Draft auto-growth or file suggestion missing");',
    '    if (attached.length) throw Error("Typing @ must not open a file picker");',
    '    const ack = { type: "state/snapshot", editId: edits[1].editId, state: { ...state, version: state.version + 1, draft: { ...state.draft, text: long, draftRevision: 9 } } };',
    '    window.dispatchEvent(new MessageEvent("message", { data: ack }));',
    '    await paint();',
    '    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));',
    '    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));',
    '    document.querySelector(".dsh-file-suggestion").click();',
    '    await paint();',
    '    if (attached.length !== 1 || attached[0].draftRevision !== 9 || Object.keys(attached[0]).length !== 3) throw Error("File picker did not send a strict intent");',
    '    if (document.documentElement.scrollWidth > 320) throw Error("Expanded composer exceeds 320px");',
    '  }',
    '  async function checkModelPicker() {',
    '    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));',
    '    const state = { ...latest, version: latest.version + 1, turnState: "idle", approvals: [], checkpoint: undefined, configRevision: 9 };',
    '    window.dispatchEvent(new MessageEvent("message", { data: { type: "state/snapshot", state } }));',
    '    await paint();',
    '    const trigger = document.querySelector(".dsh-model-trigger");',
    '    trigger.click();',
    '    await paint();',
    '    const input = document.querySelector("input[role=combobox]");',
    '    if (!input || document.activeElement !== input) throw Error("Model search missing focus");',
    '    const rect = document.querySelector(".dsh-model-panel").getBoundingClientRect();',
    '    if (rect.left < 0 || rect.right > 320 || rect.top < 0 || rect.bottom > innerHeight) throw Error("Picker outside viewport");',
    '    const key = value => input.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));',
    '    key("ArrowDown");',
    '    await paint();',
    '    const active = document.getElementById(input.getAttribute("aria-activedescendant"));',
    '    if (!active || !active.textContent.includes("Second model")) throw Error("Keyboard selection mismatch");',
    '    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "second");',
    '    input.dispatchEvent(new Event("input", { bubbles: true }));',
    '    await paint();',
    '    if (document.querySelectorAll("[role=option]").length !== 1 || picks.length) throw Error("Search must only filter");',
    '    key("Enter");',
    '    await paint();',
    '    if (picks.length !== 1 || picks[0].value !== "model-beta" || picks[0].configRevision !== 9 || document.activeElement !== trigger) throw Error("Model receipt or focus mismatch");',
    '  }',
    '  window.addEventListener("message", async function (event) {',
    '    const data = event.data;',
    '    if (data && data.type === "state/snapshot") latest = data.state;',
    '    if (!data || data.type !== "dsh-p4-layout/measure" || measured.has(data.id)) return;',
    '    const marker = typeof data.marker === "string" ? data.marker : "";',
    '    const text = document.body ? (document.body.textContent || "") : "";',
    '    const ready = marker.length === 0 || text.indexOf(marker) >= 0;',
    '    if (!ready) { parent.postMessage({ source: "dsh-p4-layout", kind: "not-ready", id: data.id }, "*"); return; }',
    '      try {',
    '        measured.add(data.id);',
    '        const [chat, trace, changes] = document.querySelectorAll("nav button");',
    '        const review = document.querySelector(".dsh-review");',
    '        const approve = document.querySelector("section[aria-label] section[aria-labelledby]");',
    '        if (!review || !approve) throw Error("Missing review or approval card");',
    '        changes.click();',
    '        await new Promise(requestAnimationFrame);',
    '        if (!document.querySelector("main").hidden || !review.isConnected || !approve.isConnected || !review.clientHeight || !approve.clientHeight) throw Error("Review tab must keep approvals and review actions mounted");',
    '        trace.click();',
    '        await new Promise(requestAnimationFrame);',
    '        if (!document.querySelector(".dsh-timeline") || !document.querySelector("main .dsh-timeline article[role=listitem]")) throw Error("Activity timeline missing");',
    '        chat.click();',
    '        document.querySelector("header button[aria-expanded=false]")?.click();',
    '        await new Promise(requestAnimationFrame);',
    '        const drawer = document.querySelector(".dsh-drawer");',
    '        if (!drawer || !drawer.querySelector("input")?.getClientRects().length) throw Error("Session drawer missing");',
    '        drawer.querySelector(".dsh-drawer-head button")?.click();',
    '        await new Promise(requestAnimationFrame);',
    '        if (!document.querySelector("main article") || document.querySelector(".dsh-drawer")) throw Error("Chat after closing sessions missing");',
    '        const viewport = window.innerWidth;',
    '        const doc = document.documentElement;',
    '        const body = document.body;',
    '        const all = body ? Array.from(body.querySelectorAll("*")) : [];',
    '        const offenders = [];',
    '        for (const el of all) {',
    '          const rect = el.getBoundingClientRect();',
    '          if (!(rect.width > 0 && rect.height > 0)) continue;',
    '          if (rect.right > viewport + 0.5 || rect.left < -0.5) {',
    '            const className = typeof el.className === "string" ? el.className : "";',
    '            const label = (el.getAttribute("aria-label") || el.textContent || "").slice(0, 80);',
    '            offenders.push({',
    '              tag: el.tagName.toLowerCase(),',
    '              className: className.slice(0, 180),',
    '              label: label,',
    '              left: Math.round(rect.left * 100) / 100,',
    '              right: Math.round(rect.right * 100) / 100,',
    '              width: Math.round(rect.width * 100) / 100,',
    '            });',
    '          }',
    '        }',
    '        const controls = all.filter(function (el) { return el.matches("button, select, textarea, input, a[href], summary, [tabindex]"); });',
    '        const visibleControls = controls.filter(function (el) { const rect = el.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; });',
    '        if (data.id === 1) await checkModelPicker();',
    '        if (data.id === 0) await checkComposer();',
    '        parent.postMessage({',
    '          source: "dsh-p4-layout", kind: "layout", id: data.id,',
    '          viewportWidth: viewport, documentScrollWidth: doc.scrollWidth,',
    '          bodyScrollWidth: body ? body.scrollWidth : 0, clientWidth: doc.clientWidth,',
    '          offenders: offenders.slice(0, 40), offenderCount: offenders.length,',
    '          controlCount: controls.length, visibleControlCount: visibleControls.length,',
    '        }, "*");',
    '      } catch (error) { reportError(error && error.message ? error.message : error); }',
    '  });',
    '})();',
  ].join('\n');
  const appHtml = [
    '<!DOCTYPE html>',
    '<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<style>', styles, '</style>',
    '</head><body><div id="root"></div>',
    '<script>', iframePrelude, '</script>',
    '<script>', bundle, '</script>',
    '</body></html>',
  ].join('\n');
  const appHtmlJson = JSON.stringify(appHtml).replace(/</g, '\\u003c');
  const statesJson = JSON.stringify(states).replace(/</g, '\\u003c');
  const markersJson = JSON.stringify(markers).replace(/</g, '\\u003c');
  return [
    '<!DOCTYPE html>',
    '<html><head><meta charset="UTF-8"><style>',
    'html, body { margin: 0; padding: 0; }',
    '#frame { display: block; width: 320px; height: 900px; border: 0; }',
    '</style></head><body>',
    '<iframe id="frame" width="320" height="900" title="DSH 320px layout probe"></iframe>',
    '<script>',
    '(function () {',
    '  const vscode = acquireVsCodeApi();',
    '  const appHtml = ' + appHtmlJson + ';',
    '  const states = ' + statesJson + ';',
    '  const markers = ' + markersJson + ';',
    '  const frame = document.getElementById("frame");',
    '  let current = -1;',
    '  let poll = 0;',
    '  let finished = false;',
    '  const results = [];',
    '  function collectVscodeVars() {',
    '    const values = new Map();',
    '    function add(style) {',
    '      if (!style) return;',
    '      for (let index = 0; index < style.length; index += 1) {',
    '        const name = style.item(index);',
    '        if (name && name.indexOf("--vscode-") === 0) values.set(name, style.getPropertyValue(name));',
    '      }',
    '    }',
    '    Array.from(document.styleSheets).forEach(function (sheet) {',
    '      try {',
    '        function walk(rules) { Array.from(rules || []).forEach(function (rule) { if (rule.style) add(rule.style); if (rule.cssRules) walk(rule.cssRules); }); }',
    '        walk(sheet.cssRules);',
    '      } catch (error) { /* cross-origin built CSS declares no theme variables */ }',
    '    });',
    '    add(document.documentElement.style);',
    '    add(document.body.style);',
    '    return values;',
    '  }',
    '  function applyThemeVars() {',
    '    try {',
    '      const doc = frame.contentDocument;',
    '      if (!doc) return;',
    '      const values = collectVscodeVars();',
    '      values.forEach(function (value, name) { doc.documentElement.style.setProperty(name, value); });',
    '    } catch (error) { /* app rendering is still measured with fallback CSS values */ }',
    '  }',
    '  function fail(message) {',
    '    if (finished) return;',
    '    finished = true;',
    '    vscode.postMessage({ type: "p4-layout/error", message: String(message) });',
    '  }',
    '  function measure(index) {',
    '    if (finished || current !== index) return;',
    '    applyThemeVars();',
    '    frame.contentWindow.postMessage({ type: "state/snapshot", state: states[index] }, "*");',
    '    frame.contentWindow.postMessage({ type: "dsh-p4-layout/measure", id: index, marker: markers[index] }, "*");',
    '  }',
    '  function feed(index) {',
    '    if (finished || index >= states.length) return;',
    '    current = index;',
    '    applyThemeVars();',
    '    frame.contentWindow.postMessage({ type: "state/snapshot", state: states[index] }, "*");',
    '    let attempts = 0;',
    '    clearInterval(poll);',
    '    poll = setInterval(function () {',
    '      attempts += 1;',
    '      if (attempts > 80) { clearInterval(poll); fail("layout probe state " + index + " did not render"); return; }',
    '      measure(index);',
    '    }, 125);',
    '  }',
    '  window.addEventListener("message", function (event) {',
    '    const data = event.data;',
    '    if (!data || data.source !== "dsh-p4-layout") return;',
    '    if (data.kind === "message") {',
    '      if (data.payload && data.payload.type) vscode.postMessage({ type: "p4-layout/app-message", messageType: data.payload.type });',
    '      if (data.payload && data.payload.type === "webview/ready" && current < 0) { applyThemeVars(); feed(0); }',
    '      return;',
    '    }',
    '    if (data.kind === "error") { fail(data.message || "probe script error"); return; }',
    '    if (data.kind === "layout" && data.id === current && results.length === data.id) {',
    '      clearInterval(poll);',
    '      results.push({',
    '        index: data.id, viewportWidth: data.viewportWidth,',
    '        documentScrollWidth: data.documentScrollWidth, bodyScrollWidth: data.bodyScrollWidth,',
    '        clientWidth: data.clientWidth, offenders: data.offenders, offenderCount: data.offenderCount,',
    '        controlCount: data.controlCount, visibleControlCount: data.visibleControlCount,',
    '      });',
    '      if (current + 1 < states.length) {',
    '        const next = current + 1;',
    '        setTimeout(function () { if (!finished) feed(next); }, 150);',
    '      } else {',
    '        finished = true;',
    '        vscode.postMessage({ type: "p4-layout/result", results: results });',
    '      }',
    '    }',
    '  });',
    '  frame.addEventListener("load", function () {',
    '    applyThemeVars();',
    '    if (current < 0) feed(0);',
    '  });',
    '  frame.srcdoc = appHtml;',
    '  setTimeout(function () { if (!finished) fail("layout probe timed out before reporting"); }, 30000);',
    '})();',
    '</script>',
    '</body></html>',
  ].join('\n');
}

/** Real WebviewPanel rendering the built bundle in a 320px iframe; reports live DOM metrics. */
async function p4LayoutProbeFixture(extensionUri: vscode.Uri, api: DshExtensionTestApi): Promise<void> {
  const bundlePath = path.join(extensionUri.fsPath, 'dist', 'webview', 'assets', 'index.js');
  assert.ok(fs.existsSync(bundlePath), 'the built Webview bundle is required for the 320px probe');
  const { states, markers } = p4LayoutProbeStates(api.snapshot());
  const received: unknown[] = [];
  let panel: vscode.WebviewPanel | undefined;
  try {
    panel = vscode.window.createWebviewPanel(
      'dsh.fixture.p4Layout320', 'DSH P4 320px layout probe', vscode.ViewColumn.Beside,
      { enableScripts: true, localResourceRoots: [extensionUri] },
    );
    panel.webview.onDidReceiveMessage((raw: unknown) => { received.push(raw); });
    panel.webview.html = p4LayoutProbeHtml(extensionUri, states, markers);
    const outcome = await waitForValue(() => {
      const failed = received.find(raw =>
        !!raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'p4-layout/error');
      if (failed) {
        throw new Error('320px layout probe failed: ' + String((failed as { message?: unknown }).message ?? 'unknown error'));
      }
      const result = received.find(raw =>
        !!raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'p4-layout/result');
      return result as P4LayoutResultMessage | undefined;
    }, 45_000, 'the 320px layout probe did not report a result');
    assert.ok(received.some(raw =>
      !!raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'p4-layout/app-message' &&
      (raw as { messageType?: unknown }).messageType === 'webview/ready'),
    'the stubbed acquireVsCodeApi must deliver the app webview/ready message to the harness');
    const results = Array.isArray(outcome.results) ? outcome.results : [];
    assert.equal(results.length, states.length, 'both locale states must be measured at 320px');
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      assert.equal(result.index, index);
      assert.equal(result.viewportWidth, 320, 'the probe iframe must have a real 320px viewport');
      assert.ok(result.documentScrollWidth <= 320,
        `documentElement.scrollWidth must not overflow at 320px (got ${result.documentScrollWidth}, state ${index})`);
      assert.ok(result.bodyScrollWidth <= 320,
        `body.scrollWidth must not overflow at 320px (got ${result.bodyScrollWidth}, state ${index})`);
      assert.equal(result.offenderCount, 0,
        `elements must not cross the 320px viewport (state ${index}): ${JSON.stringify(result.offenders)}`);
      assert.ok(result.visibleControlCount > 0, 'the representative state must render visible interactive controls');
    }
  } finally {
    panel?.dispose();
  }
}

/** VS Code 1.151 and 1.93 load this module and await the exported run() contract. */
export async function run(): Promise<void> {
  assert.equal(vscode.workspace.isTrusted, true, 'The disposable test workspace must be trusted');
  assert.equal(vscode.workspace.workspaceFolders?.length, 1);
  assert.equal(vscode.workspace.workspaceFolders?.[0]?.uri.scheme, 'file');
  const home = process.env.DSH_HOME!;
  const cliBin = process.env.DSH_CLI_BIN!;
  assert.ok(home && cliBin);
  const extension = vscode.extensions.getExtension('vscode-dsh.vscode-dsh');
  assert.ok(extension, 'The development extension must be discoverable');
  const contribution = (extension!.packageJSON as { contributes?: PackageContribution }).contributes;
  const captureSetting = contribution?.configuration?.properties?.['dsh.terminalContext.enabled'];
  assert.equal(captureSetting?.default, false, 'Terminal capture must be off by default');
  assert.equal(captureSetting?.scope, 'application', 'Only user-level settings may opt into terminal capture');
  assert.ok(contribution?.commands?.some(command => command.command === 'vscode-dsh.addTerminalFailureToChat'),
    'The latest terminal failure command must be contributed');

  await vscode.workspace.getConfiguration('dsh').update('executablePath', cliBin, vscode.ConfigurationTarget.Global);
  await vscode.workspace.getConfiguration('dsh').update('openInRightByDefault', false, vscode.ConfigurationTarget.Global);
  const catalogTest = process.env.DSH_CATALOG_TEST === '1';
  if (catalogTest) {
    const patch = path.join(extension!.extensionPath, 'docs', 'examples', 'acp-providers.yml');
    await vscode.workspace.getConfiguration('dsh').update('acpPatchPath', patch, vscode.ConfigurationTarget.Global);
    await vscode.workspace.getConfiguration('dsh').update('nodePath', process.env.DSH_NODE_BIN, vscode.ConfigurationTarget.Global);
  }
  const api = await extension!.activate() as DshExtensionTestApi;
  assert.equal(extension!.isActive, true);
  assert.ok(api && typeof api.snapshot === 'function', 'extension.exports must expose the read-only test handle');
  assertDraftTextUnchanged(api.snapshot().draft.text, '',
    'The authoritative draft must be empty immediately after activation, before any Webview input');
  assert.equal(api.viewCount, 0, 'No webview may be reported before one is resolved');
  assert.equal(api.sessionViewCount, 0, 'SessionController must start with the real DshViewHost count');
  assert.equal(api.terminalCaptureEnabled, false, 'Terminal capture must not start without user opt-in');
  for (const forbidden of ['session', 'permissionDecider', 'decideApproval', 'addChip', 'setViewCount']) {
    assert.equal(forbidden in api, false, 'extension.exports must not expose mutable member ' + forbidden);
  }

  await vscode.commands.executeCommand('vscode-dsh.chatView.focus');
  await vscode.commands.executeCommand('vscode-dsh.openInEditorTab');
  await waitFor(() => api.viewCount === 2, 20000,
    'The sidebar and editor tab must be reported as two live views');
  assert.equal(api.sessionViewCount, 2, 'SessionController must receive the real live view count');
  const files = await waitForValue(() => {
    const current = sessionFiles(home);
    return current.length > 0 ? current : undefined;
  }, 100_000, 'No DSH session JSONL appeared in the isolated home');
  assert.equal(files.length, 1, 'Sidebar and editor tab must share one CLI session');
  if (catalogTest) {
    await waitFor(() => api.snapshot().sessionState === 'ready', 15_000, 'ACP model catalog not ready');
    const { env, config, auth } = api.snapshot();
    assert.ok(env.state === 'ready' && env.modelPatch && env.cliVersion && env.nodeVersion && env.launchSource === 'configured');
    assert.equal(auth, 'unknown', 'Catalog discovery is not a model request');
    const model = config.find(option => option.id === 'model');
    assert.ok(model?.type === 'select');
    const providers = new Set(model.choices.map(choice => choice.group?.id));
    for (const name of ['deepseek', 'minimax-cn', 'kimi-coding']) assert.ok(providers.has(name), 'missing ACP provider ' + name);
  }

  const webviewTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview);
  assert.ok(webviewTabs.length >= 1, 'The editor WebviewPanel must be open');
  const chatColumn = webviewTabs[0]!.group.viewColumn;
  assert.ok(chatColumn > vscode.ViewColumn.One, 'Chat must open beside the primary editor');
  await vscode.commands.executeCommand('vscode-dsh.openInEditorTab');
  const reopened = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview);
  assert.equal(reopened.length, 1, 'Reopening chat must reuse the same tab');
  assert.equal(reopened[0]!.group.viewColumn, chatColumn, 'Reopening must not move chat into a third group');
  await vscode.commands.executeCommand('vscode-dsh.moveChatRight');
  await waitFor(() => api.viewCount === 1 && api.sessionViewCount === 1, 5000,
    'Explorer must replace the sidebar while the right chat remains live');
  assert.equal(editorTabs().length, 1, 'Moving to the right must reuse the existing panel');
  assert.equal(dshEditorTabGroup()?.viewColumn, chatColumn, 'Moving must preserve the selected group');
  await vscode.commands.executeCommand('vscode-dsh.chatView.focus');
  await waitFor(() => api.viewCount === 2, 5000, 'Both chat surfaces should stay available');

  // Keep both live views connected for a settling window: neither may open a second CLI session.
  const settleUntil = Date.now() + 5_000;
  while (Date.now() < settleUntil) {
    const current = sessionFiles(home);
    assert.equal(current.length, 1, 'Observed more than one session JSONL while both views were open');
    assert.equal(api.viewCount, 2, 'Both live views must stay registered during the settling window');
    await sleep(200);
  }
  assert.ok(fs.statSync(files[0]!).size > 0, 'The shared session JSONL must contain persisted records');

  // R4 selection: real editor selection -> read-only extension.exports snapshot.
  const workspaceRoot = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const samplePath = path.join(workspaceRoot, 'context-sample.ts');
  fs.writeFileSync(samplePath, 'export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n', 'utf8');
  const sampleDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(samplePath));
  const sampleEditor = await vscode.window.showTextDocument(sampleDoc, { viewColumn: vscode.ViewColumn.One, preview: false });
  sampleEditor.selection = new vscode.Selection(1, 0, 2, 0);
  await waitFor(() => {
    const active = vscode.window.activeTextEditor;
    return active?.document.uri.fsPath === samplePath && !active.selection.isEmpty;
  }, 5000, 'The sample document with its selection did not become the active text editor');
  const selectionEditorBeforeCommand = vscode.window.activeTextEditor;
  assert.ok(selectionEditorBeforeCommand, 'A real editor must be active before adding its selection');
  assert.equal(selectionEditorBeforeCommand.document.uri.fsPath, samplePath,
    'The sample document must be the active text editor before adding its selection');
  assert.equal(selectionEditorBeforeCommand.selection.isEmpty, false,
    'The sample selection must be non-empty before invoking addSelectionToChat');
  const draftTextBeforeSelection = api.snapshot().draft.text;
  await vscode.commands.executeCommand('vscode-dsh.addSelectionToChat');
  await waitFor(() => api.snapshot().draft.chips.length === 1, 5000,
    'The selection chip was not added to the authoritative draft: ' + JSON.stringify({
      chips: api.snapshot().draft.chips.length,
      viewCount: api.viewCount,
      sessionViewCount: api.sessionViewCount,
      activeEditor: vscode.window.activeTextEditor?.document.uri.fsPath ?? null,
      selectionEmpty: vscode.window.activeTextEditor?.selection.isEmpty ?? null,
      draftTextLength: api.snapshot().draft.text.length,
      envState: api.snapshot().env.state,
    }));
  const withChip = api.snapshot();
  const chip = withChip.draft.chips[0]!;
  assert.equal(chip.relativePath, 'context-sample.ts');
  assert.equal(chip.startLine, 2);
  assert.equal(chip.endLine, 2);
  assert.equal(chip.content, 'export const beta = 2;\n');
  assert.equal(chip.languageId, 'typescript');
  assert.equal(withChip.turnState, 'idle');
  assertDraftTextUnchanged(withChip.draft.text, draftTextBeforeSelection,
    'Adding a selection must not alter draft text');
  assert.equal(withChip.items.filter(item => item.type === 'user').length, 0, 'Adding a selection must not submit a prompt');

  // exports.snapshot() is a copy: mutating it cannot change extension state.
  const selectionDraftText = withChip.draft.text;
  const copy = api.snapshot();
  copy.draft.text = selectionDraftText + 'tampered-by-test';
  copy.draft.chips.length = 0;
  const fresh = api.snapshot();
  assertDraftTextUnchanged(fresh.draft.text, selectionDraftText, 'The test handle must return a deep copy');
  assert.equal(fresh.draft.chips.length, 1, 'The test handle must not expose mutable draft chips');

  // Over-limit selection (32769 > 32768 UTF-16 code units) is refused, not truncated or attached.
  const largePath = path.join(workspaceRoot, 'context-large.ts');
  fs.writeFileSync(largePath, 'x'.repeat(32769), 'utf8');
  const largeDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(largePath));
  const largeEditor = await vscode.window.showTextDocument(largeDoc, { viewColumn: vscode.ViewColumn.One, preview: false });
  largeEditor.selection = new vscode.Selection(0, 0, 0, 32769);
  await vscode.commands.executeCommand('vscode-dsh.addSelectionToChat');
  await sleep(150);
  assert.equal(api.snapshot().draft.chips.length, 1, 'An over-limit selection must not be attached');
  assert.equal(api.snapshot().turnState, 'idle');

  // Editor visibility: a background WebviewPanel is not presentable; both hidden reaches zero.
  await openCodeTabInDshEditorGroup('background-sample.ts');
  await waitFor(() => api.viewCount === 1 && api.sessionViewCount === 1, 5000,
    'Switching the editor group to a code tab must hide the DSH editor panel from the view count');
  await vscode.commands.executeCommand('vscode-dsh.openInEditorTab');
  await waitFor(() => api.viewCount === 2 && api.sessionViewCount === 2, 5000,
    'Revealing the background DSH editor tab must restore both live views');
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await waitFor(() => api.viewCount === 1 && api.sessionViewCount === 1, 5000,
    'Hiding the sidebar while the editor tab is visible must leave one live view');
  await openCodeTabInDshEditorGroup('background-hidden-sample.ts');
  await waitFor(() => api.viewCount === 0 && api.sessionViewCount === 0, 5000,
    'Hiding both the sidebar and the editor tab must reach zero views');
  await vscode.commands.executeCommand('vscode-dsh.openInEditorTab');
  await waitFor(() => api.viewCount === 1 && api.sessionViewCount === 1, 5000,
    'Revealing the editor while the sidebar stays hidden must report one live view');
  await vscode.commands.executeCommand('vscode-dsh.chatView.focus');
  await waitFor(() => api.viewCount === 2 && api.sessionViewCount === 2, 5000,
    'Focusing the sidebar must restore both live views');

  // R4 terminal fallback: without a captured failure nothing is attached and nothing is submitted.
  const beforeAttach = api.snapshot();
  await vscode.commands.executeCommand('vscode-dsh.addTerminalFailureToChat');
  await sleep(150);
  const afterAttach = api.snapshot();
  assertDraftTextUnchanged(afterAttach.draft.text, beforeAttach.draft.text,
    'No captured failure may change draft text');
  assert.deepEqual(afterAttach.draft.chips, beforeAttach.draft.chips,
    'No captured failure may change the draft chips');
  assert.equal(afterAttach.draft.draftRevision, beforeAttach.draft.draftRevision,
    'No captured failure may change the draft revision');
  assert.equal(afterAttach.turnState, 'idle');
  assert.equal(api.terminalCaptureEnabled, false, 'Terminal capture stays off until the user enables it');

  // User opt-in setting: real pwsh.exe Shell Integration must settle a unique failure and attach once.
  await terminalFailureFixture(api);

  // Live view count: closing the editor tab must decrement SessionController through DshViewHost.
  const liveEditorTabs = editorTabs();
  assert.ok(liveEditorTabs.length >= 1, 'The editor tab must still be open before the view-count check: ' +
    JSON.stringify({ viewCount: api.viewCount, sessionViewCount: api.sessionViewCount,
      tabs: vscode.window.tabGroups.all.flatMap(group => group.tabs.map(tab => ({
        label: tab.label,
        webview: tab.input instanceof vscode.TabInputWebview ? tab.input.viewType : undefined,
      }))) }));
  const closedLive = await vscode.window.tabGroups.close(liveEditorTabs);
  assert.equal(closedLive, true, 'The live editor WebviewPanel should close');
  await waitFor(() => api.viewCount === 1 && api.sessionViewCount === 1, 5000,
    'Closing the editor tab did not update both live view counts');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await waitFor(() => api.viewCount === 1, 2000, 'The sidebar view must remain after closing editor tabs');

  // Hiding the only presentable view must reach zero; focusing it again restores one live view.
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await waitFor(() => api.viewCount === 0 && api.sessionViewCount === 0, 5000,
    'Hiding the sidebar without an editor panel did not report zero live views');
  await vscode.commands.executeCommand('vscode-dsh.chatView.focus');
  await waitFor(() => api.viewCount === 1 && api.sessionViewCount === 1, 5000,
    'Focusing the sidebar did not restore one live view');

  // Approval message and view-loss fixtures run inside this real Extension Host with a mock AgentClient.
  await approvalMessageFixture();
  await draftMessageFixture();
  const extensionUri = extension!.extensionUri;
  await viewLossFixture(extensionUri);
  await waitFor(() => api.viewCount === 1, 2000, 'Fixture view teardown must not affect the live sidebar view');
  await viewVisibilityFixture(extensionUri);
  await waitFor(() => api.viewCount === 1, 2000, 'Fixture visibility teardown must not affect the live sidebar view');

  // Real P3 checkpoint lifecycle, frozen native diff, dirty-document restore gate and cleanup.
  await p3CheckpointHostFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'P3 fixture teardown must not hide the live sidebar view');

  assertRecoveryModalLabels(hostLabels.en as unknown as Record<string, string>, false);
  assertRecoveryModalLabels(hostLabels['zh-CN'] as unknown as Record<string, string>, true);
  await p3DirtyBaselineAndStorageFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Dirty baseline fixture teardown must keep live sidebar view');
  await p3StartupBootDiscoveryFixture();
  await p3RestartRecoveryWebviewAndCrossProcessFixture(extension!.extensionPath);
  await waitFor(() => api.viewCount >= 1, 2000, 'Restart recovery fixture teardown must keep live sidebar view');
  await p3QueueRestrictedReadyAndAsyncDiffFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Queue/diff fixture teardown must keep live sidebar view');
  await p3SessionSafetyHostFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Session safety fixture teardown must keep live sidebar view');
  await p3InvalidatedRestoreSettlingHostFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Settling restore fixture teardown must keep live sidebar view');
  await p3ZeroChangeMarkerSettlingHostFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Zero-change settling fixture teardown must keep live sidebar view');
  await p3ZeroChangeMarkerAutoNewHostFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Zero-change auto-new fixture teardown must keep live sidebar view');
  await p3ZeroChangeMarkerResetHostFixture();
  await waitFor(() => api.viewCount >= 1, 2000, 'Zero-change reset fixture teardown must keep live sidebar view');

  assert.equal(sessionFiles(home).length, 1, 'P2/P3 checks must not create another CLI session');

  // P4 host cases: real CLI list/switch/history, then a real rendered 320px layout probe.
  await p4SessionHostFixture(cliBin);
  await p4LayoutProbeFixture(extension!.extensionUri, api);

  // Default-right behavior: activating the DSH sidebar should reveal the right editor panel.
  await vscode.commands.executeCommand('workbench.view.explorer');
  await waitFor(() => api.viewCount === 0, 5_000, 'Explorer must replace the DSH sidebar before the default-right check');
  await vscode.workspace.getConfiguration('dsh').update('openInRightByDefault', true, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('vscode-dsh.chatView.focus');
  await waitFor(() => editorTabs().length >= 1, 15_000, 'default-right launcher did not create the editor chat');
  const defaultRightTab = editorTabs().at(-1)!;
  assert.ok(defaultRightTab.group.viewColumn > vscode.ViewColumn.One,
    'default-right launcher must leave chat in a group to the right of the editor');
  await waitFor(() => api.viewCount === 1, 8_000,
    'default-right launcher must hide the sidebar after revealing the right panel');

  // Active editor context: keeping the file tab visible while chat has focus must not lose it.
  const workspaceUri = vscode.workspace.workspaceFolders![0]!.uri;
  const activeRelativePath = 'dsh-active-editor-context.md';
  const activeFilePath = path.join(workspaceUri.fsPath, activeRelativePath);
  fs.writeFileSync(activeFilePath, '# Active editor context\n', 'utf8');
  const activeDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(activeFilePath));
  await vscode.window.showTextDocument(activeDocument, { viewColumn: vscode.ViewColumn.One, preview: true });
  await waitFor(() => api.snapshot().activeEditor?.relativePath === activeRelativePath, 5_000,
    'host did not observe the active workspace file');
  await vscode.commands.executeCommand('vscode-dsh.openInEditorTab');
  await waitFor(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview,
    5_000, 'right-hand DSH chat must be able to take focus');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(api.snapshot().activeEditor?.relativePath, activeRelativePath,
    'focusing the chat must retain the active file from the visible editor tab');
}
