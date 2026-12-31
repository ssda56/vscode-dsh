import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ConfigOption, EnvStatus } from '../src/shared/messages.js';
import { DshRuntime } from '../src/extension/runtime/dshRuntime.js';

function select(config: ConfigOption[], id: string) {
  const option = config.find(item => item.id === id);
  return option?.type === 'select' ? option : undefined;
}

/** Real ACP, empty home, no prompt or access to the user credential store. */
it.skipIf(process.env.DSH_CATALOG_TEST !== '1')('switches installed provider routes and resumes the last selection', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-catalog-'));
  const root = path.join(temp, 'empty workspace');
  const home = path.join(temp, 'home');
  const statuses: EnvStatus[] = [];
  const runtime = new DshRuntime(status => statuses.push(status), () => {});
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(home);
    vi.stubEnv('DSH_HOME', home);
    for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE', 'ELECTRON_RUN_AS_NODE']) {
      vi.stubEnv(key, undefined);
    }
    const patchPath = path.resolve('docs/examples/acp-providers.yml');
    await runtime.ensureStarted({ root, configuredPath: process.env.DSH_CLI_BIN ?? '',
      nodePath: process.env.DSH_NODE_BIN, patchPath, timeout: 90_000 });
    expect(statuses.at(-1)).toMatchObject({ state: 'ready', modelPatch: true });
    const client = runtime.getConnection()!.client;
    const session = await client.newSession(root);
    const model = select(session.configOptions, 'model')!;
    const providers = ['deepseek', 'minimax-cn', 'kimi-coding'];
    const routes = model.choices.filter(choice => choice.group && providers.includes(choice.group.id));
    expect(new Set(routes.map(choice => choice.group!.id))).toEqual(new Set(providers));
    expect(new Set(routes.map(choice => choice.value)).size).toBe(routes.length);
    let last = model.currentValue;
    for (const choice of routes) {
      const config = await client.setConfigOption(session.sessionId, model.id, choice.value);
      expect(select(config, model.id)?.currentValue).toBe(choice.value);
      last = choice.value;
      const effort = select(config, 'reasoning_effort');
      const next = effort?.choices.find(item => item.value !== effort.currentValue);
      if (effort && next) {
        const updated = await client.setConfigOption(session.sessionId, effort.id, next.value);
        expect(select(updated, effort.id)?.currentValue).toBe(next.value);
      }
      console.info(choice.group!.id, choice.name, 'efforts:', effort?.choices.length ?? 0);
    }
    await client.closeSession(session.sessionId);
    const resumed = await client.resumeSession(session.sessionId, root);
    expect(select(resumed.configOptions, model.id)?.currentValue).toBe(last);
    await client.closeSession(session.sessionId);
  } finally {
    await runtime.stop();
    vi.unstubAllEnvs();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}, 150_000);
