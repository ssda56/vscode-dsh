import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AcpClient } from '../src/protocol/acpClient.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { DshRuntime, type LaunchOptions, type RuntimeIo } from '../src/extension/runtime/dshRuntime.js';
import { locateDsh } from '../src/extension/runtime/dshLocator.js';
import { HistoryStore } from '../src/extension/history/historyStore.js';

const enabled = process.env.DSH_P6_LIVE_TEST === '1';
const liveIt = enabled ? it : it.skip;
const cliBin = process.env.DSH_CLI_BIN ?? path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const credentialsHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const credentialsPath = path.join(credentialsHome, '.credentials.yaml');
const nodePath = process.env.DSH_NODE_BIN;

/** One explicitly opted-in, short real model round trip in an isolated DSH_HOME. */
describe('P6 real model acceptance (DSH_P6_LIVE_TEST=1)', () => {
  let temp = '';
  let home = '';
  let workspace = '';
  let patch = '';
  let session: SessionController;
  let runtime: DshRuntime;
  let options: LaunchOptions;
  const children: ChildProcessWithoutNullStreams[] = [];

  beforeAll(() => {
    if (!enabled) return;
    if (!fs.existsSync(cliBin)) throw new Error('DSH CLI bin.js not found');
    if (!fs.existsSync(credentialsPath)) throw new Error('No existing DSH credential store; configure DSH first.');
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-dsh-p6-live-'));
    home = path.join(temp, 'isolated home');
    workspace = path.join(temp, 'workspace');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    patch = path.join(temp, 'credentials-reference.yml');
    const patchLines = [
      '- id: credentials',
      "  name: '@deepseek-ai/dsh-credentials-local'",
      '  config:',
      '    path: ' + JSON.stringify(credentialsPath),
    ];
    const provider = process.env.DSH_P6_PROVIDER;
    const keyRef = process.env.DSH_P6_KEY_REF;
    if (provider) {
      patchLines.push('- id: llm-pi-ai', '  config:', '    providers:', '      ' + provider + ':');
      if (keyRef) patchLines.push('        apiKeyEnv: ' + keyRef);
    }
    fs.writeFileSync(patch, patchLines.join('\n'));
  }, 30_000);

  afterAll(async () => {
    if (!enabled) return;
    try { if (session) await session.shutdown(); } finally {
      try { if (runtime) await runtime.stop(); } finally {
        session?.dispose();
        fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  }, 60_000);

  async function start() {
    const history = new HistoryStore({ storageRoot: path.join(temp, 'storage'), workspaceRoot: workspace, dshHome: home, logger: () => {} });
    session = new SessionController('en', () => {}, { history, shutdownTimeoutMs: 3000 });
    const io: RuntimeIo = {
      locate: async (root, configuredPath) => locateDsh(root, configuredPath, process.env, undefined,
        { nodePath, patchPath: patch }),
      launch: (target, cwd) => {
        const child = spawn(target.command, target.args, {
          cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, DSH_HOME: home },
        });
        children.push(child);
        return child;
      },
      connect: child => new AcpClient(child.stdout, child.stdin),
    };
    runtime = new DshRuntime(status => {
      session.setEnvironment(status, status.state === 'ready' ? runtime.getConnection() : undefined);
    }, () => {}, io);
    options = { root: workspace, configuredPath: cliBin, nodePath, timeout: 90_000 };
    await runtime.ensureStarted(options);
    await vi.waitFor(() => {
      if (session.snapshot().state.sessionState !== 'ready') throw new Error('Session is not ready');
    }, { timeout: 90_000, interval: 100 });
  }

  liveIt('completes one short model turn, records local history, and persists local session metadata', async () => {
    await start();
    let state = session.snapshot().state;
    expect(state.env.state).toBe('ready');
    const provider = process.env.DSH_P6_PROVIDER;
    if (provider) {
      const model = state.config.find(option => option.id === 'model' || option.category === 'model');
      const wanted = process.env.DSH_P6_MODEL;
      const route = model?.type === 'select' ? model.choices.find(choice => choice.group?.id === provider &&
        (!wanted || (choice.name + ' ' + choice.group?.name).toLowerCase().includes(wanted.toLowerCase()))) : undefined;
      expect(route, 'ACP did not advertise the requested provider/model').toBeDefined();
      if (model?.type === 'select' && route) {
        console.info('P6 live route:', route.group?.id, route.name);
        await session.setConfig('p6-live-route', model.id, route.value);
        state = session.snapshot().state;
        expect(state.error).toBeNull();
      }
    }
    const effort = state.config.find(option => option.id === 'reasoning_effort' && option.type === 'select');
    if (effort?.type === 'select') {
      const next = effort.choices.find(choice => choice.value !== effort.currentValue);
      if (next) await session.setConfig('p6-live-reasoning', effort.id, next.value);
    }
    const token = 'DSH-P6-' + Date.now().toString(36);
    const draftEpoch = session.snapshot().state.draftEpoch;
    session.edit({ type: 'draft/update', draftEpoch, clientId: 'p6-live-view', sequence: 1, editId: 'p6-live-draft',
      text: 'Reply with exactly this token and nothing else: ' + token });
    await session.prompt({ operationId: 'p6-live-prompt', draftEpoch });
    const after = session.snapshot().state;
    expect(after.turnState).toBe('idle');
    expect(after.items.some(item => item.type === 'assistant' && item.text.includes(token)),
      'Model turn did not return the token; error=' + (after.error?.message ?? 'none')).toBe(true);
    expect(after.auth).toBe('verified');
    expect(after.turnStartedAt).toBeDefined();
    expect(after.turnFinishedAt).toBeDefined();
    expect(after.items.every(item => item.at !== undefined)).toBe(true);
    const sessionId = after.sessionId!;
    expect(sessionId).toBeDefined();
    const history = new HistoryStore({ storageRoot: path.join(temp, 'storage'), workspaceRoot: workspace, dshHome: home, logger: () => {} });
    await vi.waitFor(async () => {
      const loaded = await history.load(sessionId);
      expect(loaded.status).toBe('local');
      if (loaded.status === 'local') {
        expect(loaded.turns.some(turn => turn.items.some(item => item.type === 'assistant' && item.text.includes(token)))).toBe(true);
      }
    }, { timeout: 20_000, interval: 100 });
    await session.updateSessionMetadata({ type: 'session/rename', operationId: 'p6-live-rename', sessionId, title: 'P6 live title' });
    await session.updateSessionMetadata({ type: 'session/pin', operationId: 'p6-live-pin', sessionId, pinned: true });
    expect(session.snapshot().state.sessionTitle).toBe('P6 live title');
    expect(session.snapshot().state.sessionPinned).toBe(true);
    const summary = (await history.describe([sessionId]))[0];
    expect(summary).toMatchObject({ sessionId, title: 'P6 live title', pinned: true });
  }, 300_000);
});
