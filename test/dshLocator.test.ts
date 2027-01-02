import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { clearLocateDshCache, clearNodeVersionCache, locateDsh } from '../src/extension/runtime/dshLocator.js';
import { checkWorkspace, containsPath } from '../src/extension/runtime/workspace.js';

const env = { PATH: 'D:\\Node;C:\\npm', APPDATA: 'C:\\Users\\test' };
const entry = 'C:\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js';
const system = {
  resolve: (p: string) => [entry, entry.replace('lib\\bin.js', 'package.json'), 'D:\\Node\\node.exe'].includes(p) ? p : undefined,
  read: () => JSON.stringify({ name: '@deepseek-ai/dsh', bin: { dsh: 'lib/bin.js' } }),
  nodeVersion: async () => 'v24.21.0',
};

describe('runtime boundaries', () => {
  it('only accepts a trusted local Windows folder', () => {
    const folder = { scheme: 'file', fsPath: 'D:/项目' };
    expect(checkWorkspace(true, undefined, [folder], 'win32')).toEqual({ root: 'D:\\项目' });
    for (const folders of [[], [folder, folder], [{ ...folder, scheme: 'vscode-remote' }]]) {
      expect(checkWorkspace(true, undefined, folders, 'win32')).toHaveProperty('reason');
    }
    expect(checkWorkspace(false, undefined, [folder], 'win32')).toEqual({ reason: 'trust' });
    expect(checkWorkspace(true, 'ssh', [folder], 'win32')).toHaveProperty('reason');
    expect(containsPath('D:/work', 'd:/work2/file')).toBe(false);
    expect(containsPath('D:/work', 'D:/work/sub/file')).toBe(true);
  });
  it('launches an installed package via node.exe instead of the Electron executable', async () => {
    await expect(locateDsh('D:/work', '', env, system)).resolves.toMatchObject({
      command: 'D:\\Node\\node.exe', args: [entry, '--profile', 'acp'],
    });
  });
  it('supports APPDATA when npm is not in PATH', async () => {
    const custom = { ...system, resolve: (p: string) => system.resolve(p.replace('C:\\Users\\test\\npm', 'C:\\npm')) };
    expect((await locateDsh('D:/work', '', { ...env, PATH: 'D:\\Node' }, custom))?.displayPath).toBe(entry);
  });
  it('does not use relative paths, scripts, workspace programs or stale configured paths', async () => {
    for (const p of ['other.exe', 'D:/demo/dsh.exe', 'D:/app/dsh.cmd', 'D:/app/dsh.ps1']) {
      await expect(locateDsh('D:/demo', p, env, { ...system, resolve: v => v })).rejects.toThrow('path');
    }
    await expect(locateDsh('D:/demo', 'D:/missing.exe', env, system)).rejects.toThrow('path');
    await expect(locateDsh('D:/demo', '', {}, system)).resolves.toBeNull();
  });
  it('uses the selected compatible Node and passes the external overlay as one argument', async () => {
    const patchPath = 'D:/private settings/acp.yml';
    const nodePath = 'D:/standalone/node.exe';
    const io = { ...system, resolve: (p: string) => [patchPath, nodePath].includes(p) ? p : system.resolve(p),
      read: () => JSON.stringify({ ...JSON.parse(system.read()), version: '0.4.0-rc.2', engines: { node: '>=24.22.3' } }),
      nodeVersion: async (p: string) => p === nodePath ? 'v24.22.3' : 'v24.21.0' };
    await expect(locateDsh('D:/work', entry, env, io)).rejects.toThrow('node');
    await expect(locateDsh('D:/work', entry, env, io, { nodePath, patchPath })).resolves.toEqual({
      command: nodePath, args: [entry, '--profile', 'acp', '--patch', patchPath],
      displayPath: entry, version: '0.4.0-rc.2', nodeVersion: 'v24.22.3',
    });
  });
  it('rejects relative, workspace and redirected overlays or Node paths without PATH fallback', async () => {
    const io = { ...system, resolve: (p: string) => p.replace('D:/link/', 'D:/work/') };
    for (const patchPath of ['relative.yml', 'D:/work/a.yml', 'D:/link/a.yaml', 'D:/app/script.cmd']) {
      await expect(locateDsh('D:/work', entry, env, io, { patchPath })).rejects.toThrow('patch');
    }
    for (const nodePath of ['node.exe', 'D:/work/node.exe', 'D:/link/node.exe', 'D:/app/Code.exe']) {
      await expect(locateDsh('D:/work', entry, env, io, { nodePath })).rejects.toThrow('node');
    }
  });
  it('rejects incompatible Node', async () => {
    await expect(locateDsh('D:/demo', entry, env, { ...system, nodeVersion: async () => 'v16.0.0' })).rejects.toThrow('node');
  });
});

describe('locateDsh cache re-validation', () => {
  const temps: string[] = [];
  const origEnv = { PATH: process.env.PATH, Path: process.env.Path, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };

  afterEach(async () => {
    clearLocateDshCache();
    clearNodeVersionCache();
    if (origEnv.PATH === undefined) delete process.env.PATH; else process.env.PATH = origEnv.PATH;
    if (origEnv.Path === undefined) delete process.env.Path; else process.env.Path = origEnv.Path;
    if (origEnv.APPDATA === undefined) delete process.env.APPDATA; else process.env.APPDATA = origEnv.APPDATA;
    if (origEnv.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = origEnv.LOCALAPPDATA;
    while (temps.length) {
      await fs.rm(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => {});
    }
  });

  it('re-validates cached dsh.exe and patch file on every lookup and rejects deletions', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dsh-loc-cache-')));
    temps.push(dir);
    const workspace = nodePath.join(dir, 'ws');
    const external = nodePath.join(dir, 'ext');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(external, { recursive: true });

    const dshExe = nodePath.join(external, 'dsh.exe');
    const patchFile = nodePath.join(external, 'acp.yml');
    await fs.writeFile(dshExe, 'fake-exe', 'utf8');
    await fs.writeFile(patchFile, 'plugins: []\n', 'utf8');

    const first = await locateDsh(workspace, dshExe, process.env, undefined, { patchPath: patchFile });
    expect(first).toEqual({
      command: dshExe,
      args: ['--profile', 'acp', '--patch', patchFile],
      displayPath: dshExe,
    });
    // Mutating returned args must not corrupt cached entry.
    first!.args.push('--tampered');
    const second = await locateDsh(workspace, dshExe, process.env, undefined, { patchPath: patchFile });
    expect(second!.args).toEqual(['--profile', 'acp', '--patch', patchFile]);

    // Deleting the cached patch file must immediately fail re-validation even within cache TTL.
    await fs.rm(patchFile);
    await expect(locateDsh(workspace, dshExe, process.env, undefined, { patchPath: patchFile })).rejects.toThrow('patch');

    // Deleting the cached dsh.exe must immediately fail re-validation even within cache TTL.
    await fs.writeFile(patchFile, 'plugins: []\n', 'utf8');
    expect(await locateDsh(workspace, dshExe, process.env, undefined, { patchPath: patchFile })).not.toBeNull();
    await fs.rm(dshExe);
    await expect(locateDsh(workspace, dshExe, process.env, undefined, { patchPath: patchFile })).rejects.toThrow('path');
  });

  it('invalidates cached bin.js when package.json is modified or deleted', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dsh-loc-pkg-')));
    temps.push(dir);
    const workspace = nodePath.join(dir, 'ws');
    const pkgDir = nodePath.join(dir, 'ext', 'node_modules', '@deepseek-ai', 'dsh');
    const binJs = nodePath.join(pkgDir, 'lib', 'bin.js');
    const pkgJson = nodePath.join(pkgDir, 'package.json');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(nodePath.dirname(binJs), { recursive: true });
    await fs.writeFile(binJs, '// bin\n', 'utf8');
    await fs.writeFile(pkgJson, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.1.5-rc.3', bin: { dsh: 'lib/bin.js' }, engines: { node: '>=18' } }), 'utf8');

    const nodeExe = process.execPath;
    if (nodePath.basename(nodeExe).toLowerCase() !== 'node.exe') return;

    const first = await locateDsh(workspace, binJs, process.env, undefined, { nodePath: nodeExe });
    expect(first?.version).toBe('0.1.5-rc.3');

    // Tampering package.json must invalidate the cache and re-read manifest (rejecting invalid name).
    await fs.writeFile(pkgJson, JSON.stringify({ name: 'wrong-package', version: '9.9.9', bin: { dsh: 'lib/bin.js' } }), 'utf8');
    await expect(locateDsh(workspace, binJs, process.env, undefined, { nodePath: nodeExe })).rejects.toThrow('path');

    // Deleting bin.js after restoring manifest must also fail immediately.
    await fs.writeFile(pkgJson, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.1.5-rc.3', bin: { dsh: 'lib/bin.js' }, engines: { node: '>=18' } }), 'utf8');
    expect((await locateDsh(workspace, binJs, process.env, undefined, { nodePath: nodeExe }))?.displayPath).toBe(binJs);
    await fs.rm(binJs);
    await expect(locateDsh(workspace, binJs, process.env, undefined, { nodePath: nodeExe })).rejects.toThrow('path');
  });

  it('includes APPDATA in cache key so environment changes do not reuse stale targets', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dsh-loc-env-')));
    temps.push(dir);
    const workspace = nodePath.join(dir, 'ws');
    const appDataA = nodePath.join(dir, 'appdata-a');
    const appDataB = nodePath.join(dir, 'appdata-b');
    await fs.mkdir(workspace, { recursive: true });
    for (const [base, ver] of [[appDataA, '0.1.5-a'], [appDataB, '0.1.5-b']] as const) {
      const pkgDir = nodePath.join(base, 'npm', 'node_modules', '@deepseek-ai', 'dsh');
      await fs.mkdir(nodePath.join(pkgDir, 'lib'), { recursive: true });
      await fs.writeFile(nodePath.join(pkgDir, 'lib', 'bin.js'), '// bin\n', 'utf8');
      await fs.writeFile(nodePath.join(pkgDir, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/dsh', version: ver, bin: { dsh: 'lib/bin.js' }, engines: { node: '>=18' },
      }), 'utf8');
    }

    const nodeExe = process.execPath;
    if (nodePath.basename(nodeExe).toLowerCase() !== 'node.exe') return;
    process.env.PATH = nodePath.dirname(nodeExe);
    delete process.env.Path;
    process.env.APPDATA = appDataA;
    delete process.env.LOCALAPPDATA;
    expect((await locateDsh(workspace, '', process.env, undefined, { nodePath: nodeExe }))?.version).toBe('0.1.5-a');

    process.env.APPDATA = appDataB;
    expect((await locateDsh(workspace, '', process.env, undefined, { nodePath: nodeExe }))?.version).toBe('0.1.5-b');
  });
});
