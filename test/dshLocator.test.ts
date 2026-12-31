import { describe, expect, it } from 'vitest';
import { locateDsh } from '../src/extension/runtime/dshLocator.js';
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
