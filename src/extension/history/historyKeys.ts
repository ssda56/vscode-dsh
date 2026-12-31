/**
 * P4 local chat-history keys (pure Node, no fs / vscode / controller).
 *
 * Directory names are SHA-256 hex digests: the raw workspace root, DSH home and
 * session id never appear in a path and are never read back out of one.
 *
 * - workspaceKey = sha256(normalize(realpath(workspace root)))
 * - sourceKey    = sha256('dsh-acp\0' + normalize(effective DSH home))
 * - sessionKey   = sha256('vscode-dsh.history.v1\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId)
 *
 * `normalize` mirrors checkpointRootKey: backslashes become '/', trailing
 * slashes are removed and Windows (or any caller that opts in) case-folds.
 * Callers must pass the already-resolved realpath for workspace roots. The
 * connectionId, CLI version and install path must never participate: the
 * connection id is random per start and the others change across upgrades.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HISTORY_SOURCE_KIND = 'dsh-acp' as const;
export const HISTORY_KEY_NAMESPACE = 'vscode-dsh.history.v1';
export const HISTORY_KEY_HEX_LENGTH = 64;

const KEY_PATTERN = /^[0-9a-f]{64}$/;

/** Mirrors the checkpoint root-key normalization (separators + optional case fold). */
export function normalizeHistoryPath(value: string, caseInsensitive = process.platform === 'win32'): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/** Effective DSH home used for the source key: DSH_HOME when set, else ~/.dsh. */
export function effectiveHistoryDshHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  userHome: string = homedir(),
): string {
  const configured = env['DSH_HOME'];
  return typeof configured === 'string' && configured.trim().length > 0 ? configured : join(userHome, '.dsh');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** workspaceKey = sha256(normalized realpath workspace root). */
export function historyWorkspaceKey(workspaceRoot: string, caseInsensitive = process.platform === 'win32'): string {
  return sha256Hex(normalizeHistoryPath(workspaceRoot, caseInsensitive));
}

/** sourceKey = sha256('dsh-acp\0' + normalized effective DSH home). */
export function historySourceKey(dshHome: string, caseInsensitive = process.platform === 'win32'): string {
  return sha256Hex(HISTORY_SOURCE_KIND + '\0' + normalizeHistoryPath(dshHome, caseInsensitive));
}

/** sessionKey = sha256('vscode-dsh.history.v1\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId). */
export function historySessionKey(workspaceKey: string, sourceKey: string, sessionId: string): string {
  return sha256Hex(HISTORY_KEY_NAMESPACE + '\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId);
}

/** Derive all three keys for one (workspace, DSH home, session) triple. */
export function deriveHistoryKeys(
  workspaceRoot: string,
  dshHome: string,
  sessionId: string,
  caseInsensitive = process.platform === 'win32',
): { workspaceKey: string; sourceKey: string; sessionKey: string } {
  const workspaceKey = historyWorkspaceKey(workspaceRoot, caseInsensitive);
  const sourceKey = historySourceKey(dshHome, caseInsensitive);
  return { workspaceKey, sourceKey, sessionKey: historySessionKey(workspaceKey, sourceKey, sessionId) };
}

/** True only for a lowercase 64-char SHA-256 hex digest (no raw ids/paths). */
export function isHistoryKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}
