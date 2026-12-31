import path from 'node:path';
import type { Restriction } from '../../shared/messages.js';

export type Workspace = { root: string } | { reason: Restriction };

export function checkWorkspace(trusted: boolean, remote: string | undefined,
  folders: readonly { scheme: string; fsPath: string }[], platform = process.platform): Workspace {
  if (!trusted) return { reason: 'trust' };
  if (remote || platform !== 'win32') return { reason: 'platform' };
  const folder = folders[0];
  if (folders.length !== 1 || folder?.scheme !== 'file' || !isLocalPath(folder.fsPath)) {
    return { reason: 'folder' };
  }
  return { root: path.win32.normalize(folder.fsPath) };
}

export function isLocalPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

export function containsPath(root: string, target: string): boolean {
  const rel = path.win32.relative(root, target);
  return !path.win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\');
}
