import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { checkpointRootKey } from '../src/extension/checkpoint/coordinator/reviewQueueProjection.js';
import {
  HISTORY_KEY_NAMESPACE,
  HISTORY_SOURCE_KIND,
  deriveHistoryKeys,
  effectiveHistoryDshHome,
  historySessionKey,
  historySourceKey,
  historyWorkspaceKey,
  isHistoryKey,
  normalizeHistoryPath,
} from '../src/extension/history/historyKeys.js';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

describe('history keys: normalization', () => {
  it('mirrors checkpointRootKey for separators, trailing slashes and Windows case folding', () => {
    const roots = ['C:\\Repo\\App\\\\', 'C:/Repo/App/', '/home/User/Proj//', 'Relative\\Dir\\', 'C:\\', '/'];
    for (const root of roots) {
      expect(normalizeHistoryPath(root, true)).toBe(checkpointRootKey(root, true));
      expect(normalizeHistoryPath(root, false)).toBe(checkpointRootKey(root, false));
    }
    expect(normalizeHistoryPath('C:\\Repo\\App\\\\', true)).toBe('c:/repo/app');
    expect(normalizeHistoryPath('C:\\Repo\\App\\\\', false)).toBe('C:/Repo/App');
  });

  it('resolves the effective DSH home from DSH_HOME and falls back to ~/.dsh', () => {
    const home = path.join('C:', 'Users', 'tester');
    expect(effectiveHistoryDshHome({ DSH_HOME: 'D:\\Custom Dsh' }, home)).toBe('D:\\Custom Dsh');
    expect(effectiveHistoryDshHome({}, home)).toBe(path.join(home, '.dsh'));
    expect(effectiveHistoryDshHome({ DSH_HOME: '' }, home)).toBe(path.join(home, '.dsh'));
    expect(effectiveHistoryDshHome({ DSH_HOME: '   ' }, home)).toBe(path.join(home, '.dsh'));
  });
});

describe('history keys: sha256 derivation', () => {
  it('derives keys with the exact v1 formulas', () => {
    const root = 'C:\\Repo\\App\\';
    const home = 'C:\\Users\\tester\\.dsh';
    const sessionId = 'session-alpha';
    expect(HISTORY_SOURCE_KIND).toBe('dsh-acp');
    expect(HISTORY_KEY_NAMESPACE).toBe('vscode-dsh.history.v1');
    const workspaceKey = historyWorkspaceKey(root, true);
    const sourceKey = historySourceKey(home, true);
    expect(workspaceKey).toBe(sha256('c:/repo/app'));
    expect(sourceKey).toBe(sha256('dsh-acp\0' + 'c:/users/tester/.dsh'));
    expect(historySessionKey(workspaceKey, sourceKey, sessionId)).toBe(
      sha256(HISTORY_KEY_NAMESPACE + '\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId),
    );
    expect(deriveHistoryKeys(root, home, sessionId, true)).toEqual({
      workspaceKey,
      sourceKey,
      sessionKey: historySessionKey(workspaceKey, sourceKey, sessionId),
    });
    expect(workspaceKey).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceKey).toMatch(/^[0-9a-f]{64}$/);
    expect(historySessionKey(workspaceKey, sourceKey, sessionId)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is stable for equivalent inputs and separates workspace, DSH home and session id', () => {
    const a = deriveHistoryKeys('C:\\Repo\\One', 'C:\\Users\\t\\.dsh', 'same-session', true);
    const again = deriveHistoryKeys('c:/repo/one/', 'c:/users/t/.dsh/', 'same-session', true);
    expect(again).toEqual(a);

    const otherWorkspace = deriveHistoryKeys('C:\\Repo\\Two', 'C:\\Users\\t\\.dsh', 'same-session', true);
    expect(otherWorkspace.workspaceKey).not.toBe(a.workspaceKey);
    expect(otherWorkspace.sourceKey).toBe(a.sourceKey);
    expect(otherWorkspace.sessionKey).not.toBe(a.sessionKey);

    const otherHome = deriveHistoryKeys('C:\\Repo\\One', 'D:\\OtherDsh', 'same-session', true);
    expect(otherHome.workspaceKey).toBe(a.workspaceKey);
    expect(otherHome.sourceKey).not.toBe(a.sourceKey);
    expect(otherHome.sessionKey).not.toBe(a.sessionKey);

    const otherSession = deriveHistoryKeys('C:\\Repo\\One', 'C:\\Users\\t\\.dsh', 'another-session', true);
    expect(otherSession.workspaceKey).toBe(a.workspaceKey);
    expect(otherSession.sourceKey).toBe(a.sourceKey);
    expect(otherSession.sessionKey).not.toBe(a.sessionKey);

    // Case-sensitive platforms keep differently cased roots distinct.
    expect(historyWorkspaceKey('C:\\Repo\\One', false)).not.toBe(historyWorkspaceKey('c:/repo/one/', false));
    // The same raw session id under another workspace/home never resolves to the same key.
    const cross = deriveHistoryKeys('D:\\Other', 'E:\\OtherHome', 'same-session', true);
    expect(new Set([a.sessionKey, otherWorkspace.sessionKey, otherHome.sessionKey, cross.sessionKey]).size).toBe(4);
  });

  it('hashes identifiers and paths instead of embedding them in directory names', () => {
    const workspaceRoot = 'C:\\Users\\RAW_WORKSPACE_MARKER\\repo';
    const dshHome = '/home/RAW_DSH_MARKER/.dsh';
    const sessionId = 'RAW_SESSION_MARKER_0123456789';
    const keys = deriveHistoryKeys(workspaceRoot, dshHome, sessionId, true);
    for (const key of Object.values(keys)) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(key).not.toContain(sessionId.toLowerCase());
      expect(key).not.toContain('RAW_SESSION_MARKER');
      expect(key).not.toContain('RAW_WORKSPACE_MARKER');
      expect(key).not.toContain('RAW_DSH_MARKER');
      expect(key).not.toContain('raw');
      expect(key).not.toContain('/');
      expect(key).not.toContain('\\');
      expect(isHistoryKey(key)).toBe(true);
    }
    expect(isHistoryKey('RAW_SESSION_MARKER')).toBe(false);
    expect(isHistoryKey('A'.repeat(64))).toBe(false);
    expect(isHistoryKey('a'.repeat(63))).toBe(false);
    expect(isHistoryKey('a'.repeat(65))).toBe(false);
    expect(isHistoryKey('a'.repeat(64))).toBe(true);
    expect(isHistoryKey(42)).toBe(false);
    expect(isHistoryKey(undefined)).toBe(false);
    expect(isHistoryKey(null)).toBe(false);
  });

  it('keeps the v1 namespace in the session key so a namespace change re-keys sessions', () => {
    const workspaceKey = historyWorkspaceKey('/workspace/project', false);
    const sourceKey = historySourceKey('/home/tester/.dsh', false);
    const sessionId = 'opaque-session-id';
    expect(historySessionKey(workspaceKey, sourceKey, sessionId)).not.toBe(
      sha256(workspaceKey + '\0' + sourceKey + '\0' + sessionId),
    );
    expect(historySessionKey(workspaceKey, sourceKey, sessionId)).not.toBe(
      sha256('vscode-dsh.history.v2\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId),
    );
  });
});
