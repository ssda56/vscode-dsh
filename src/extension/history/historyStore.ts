/**
 * P4 durable local chat-history store.
 *
 * Layout (all directory names are SHA-256 hex digests):
 *   <storageRoot>/history/v1/workspaces/<workspaceKey>/sources/<sourceKey>/sessions/<sessionKey>/
 *     header.json
 *     turns/<turnId>.json
 *
 * The store is intentionally independent of VS Code, the checkpoint driver and DSH:
 * it only reads and writes its own subtree and never touches DSH data, $DSH_HOME or
 * P3 snapshots. Header creation is a temp + fsync + exclusive hard-link publish; every
 * turn update is a temp + fsync + rename replacement. Decoding is strict and read-only
 * failures (corrupt, unknown fields, newer schema versions, I/O) are reported without
 * rewriting any file. There are no background timers; callers drive prune()/load().
 *
 * `openSession(sessionId)` creates (never overwrites) a session header and selects the
 * session used by the port's one-argument `recordTurn(turn)`. Call it after a successful
 * session/new and after a successful resume/switch so a subsequent prompt records into
 * the right session. If a turn arrives for the selected session after the user explicitly
 * cleared its history, the store starts a fresh header only when no turn files survive.
 *
 * Every failure is returned as a fixed HistoryErrorCode or logged via a callback that
 * receives only that fixed code; raw errors, paths, session ids and message text are never
 * logged or thrown to the caller.
 */
import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { TextDecoder } from 'node:util';
import type { SessionHistoryPort } from './ports.js';
import {
  effectiveHistoryDshHome,
  historySessionKey,
  historySourceKey,
  historyWorkspaceKey,
  HISTORY_SOURCE_KIND,
  isHistoryKey,
} from './historyKeys.js';
import {
  HISTORY_RETENTION_MS,
  HISTORY_SCHEMA_VERSION,
  MAX_HISTORY_SESSION_BYTES,
  MAX_HISTORY_WORKSPACE_BYTES,
  MAX_HISTORY_WORKSPACE_SESSIONS,
  decodeHistoryHeaderJson,
  decodeHistoryTurn,
  decodeHistoryTurnJson,
  isHistoryTurnId,
  type HistoryClearResult,
  type HistoryErrorCode,
  type HistoryHeader,
  type HistoryLoadResult,
  type HistorySummary,
  type HistoryTurn,
} from './historyTypes.js';

const MAX_SESSION_ID_LENGTH = 128;
const MAX_DESCRIBE_SESSIONS = 50;
const MAX_TITLE_CHARS = 200;

interface StoredMetadata { schemaVersion: 1; pinned?: true; title?: string; }

function decodeMetadata(text: string): StoredMetadata | undefined {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    if (Object.keys(record).some(key => !['schemaVersion', 'pinned', 'title'].includes(key))) return undefined;
    if (record.schemaVersion !== 1) return undefined;
    if (record.pinned !== undefined && record.pinned !== true) return undefined;
    if (record.title !== undefined) {
      if (typeof record.title !== 'string' || record.title.length === 0 || record.title.length > MAX_TITLE_CHARS ||
          record.title.trim() !== record.title || /[\u0000-\u001f\u007f]/.test(record.title)) return undefined;
    }
    return {
      schemaVersion: 1,
      ...(record.pinned === true ? { pinned: true } : {}),
      ...(typeof record.title === 'string' ? { title: record.title } : {}),
    };
  } catch { return undefined; }
}



export interface HistoryStoreOptions {
  /** Extension-private storage root (`context.storageUri ?? context.globalStorageUri`). */
  storageRoot?: string | undefined;
  /** Workspace root; the store resolves its realpath before deriving the key. */
  workspaceRoot: string;
  /** Effective DSH home; defaults to DSH_HOME when non-empty, else ~/.dsh. */
  dshHome?: string;
  /** Injectable clock returning epoch milliseconds (defaults to Date.now). */
  now?: () => number;
  /** Optional logger receiving only a fixed, redacted HistoryErrorCode. */
  logger?: (code: HistoryErrorCode) => void;
}

interface ResolvedKeys {
  workspaceKey: string;
  sourceKey: string;
}

interface ScannedTurn {
  turn: HistoryTurn;
  filePath: string;
  bytes: number;
}

interface ScannedSession {
  status: 'ok';
  sessionKey: string;
  sessionDir: string;
  headerPath: string;
  turnsDir: string;
  header: HistoryHeader;
  headerBytes: number;
  turns: ScannedTurn[];
  totalBytes: number;
  lastUpdate: number;
}

type SessionScan =
  | ScannedSession
  | { status: 'missing' }
  | { status: 'unreadable'; code: HistoryErrorCode };

function errnoOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SESSION_ID_LENGTH;
}

function decodeUtf8(buffer: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return undefined;
  }
}

function isExpired(lastUpdate: number, now: number): boolean {
  return now - lastUpdate >= HISTORY_RETENTION_MS;
}

function lastUpdateOf(header: HistoryHeader, turns: readonly ScannedTurn[]): number {
  let last = Date.parse(header.createdAt);
  for (const entry of turns) {
    const updated = Date.parse(entry.turn.updatedAt);
    if (updated > last) last = updated;
  }
  return last;
}

function titleExcerpt(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed;
  let cut = MAX_TITLE_CHARS - 1;
  const last = collapsed.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${collapsed.slice(0, cut)}…`;
}

function titleFromTurns(turns: readonly ScannedTurn[]): string | undefined {
  for (const entry of turns) {
    for (const item of entry.turn.items) {
      if (item.type !== 'user') continue;
      const title = titleExcerpt(item.text);
      if (title !== undefined) return title;
    }
  }
  return undefined;
}

export class HistoryStore implements SessionHistoryPort {
  private readonly storageRoot: string | undefined;
  private readonly workspaceRoot: string;
  private readonly sourceKey: string;
  private readonly now: () => number;
  private readonly logger: (code: HistoryErrorCode) => void;
  private readonly enabledFlag: boolean;
  private workspaceKeyCache: string | undefined;
  private activeSessionId: string | undefined;

  constructor(options: HistoryStoreOptions) {
    const storageRoot = options?.storageRoot;
    this.storageRoot = typeof storageRoot === 'string' && storageRoot.trim().length > 0
      ? path.resolve(storageRoot)
      : undefined;
    this.workspaceRoot = typeof options?.workspaceRoot === 'string' ? options.workspaceRoot : '';
    const configuredDshHome = options?.dshHome;
    const dshHome = typeof configuredDshHome === 'string' && configuredDshHome.trim().length > 0
      ? configuredDshHome
      : effectiveHistoryDshHome();
    this.sourceKey = historySourceKey(dshHome);
    this.enabledFlag = this.storageRoot !== undefined && this.workspaceRoot.trim().length > 0;
    this.now = typeof options?.now === 'function' ? options.now : Date.now;
    this.logger = typeof options?.logger === 'function'
      ? options.logger
      : (code: HistoryErrorCode) => console.warn(`[vscode-dsh][history] ${code}`);
  }

  get enabled(): boolean {
    return this.enabledFlag;
  }

  /** Create/select the session used by recordTurn; an existing header is never overwritten. */
  async openSession(sessionId: string): Promise<void> {
    try {
      if (this.activeSessionId !== sessionId) this.activeSessionId = undefined;
      if (!this.enabledFlag) {
        this.log('HISTORY_DISABLED');
        return;
      }
      if (!isValidSessionId(sessionId)) {
        this.log('HISTORY_SCHEMA');
        return;
      }
      const keys = await this.resolveKeys();
      if (!keys) {
        this.log('HISTORY_IO');
        return;
      }
      const scan = await this.openOrCreateHeader(keys, sessionId);
      if (!scan) return;
      this.activeSessionId = sessionId;
    } catch {
      this.log('HISTORY_IO');
    }
  }

  /** Atomically replace one whitelisted turn for the selected (or explicitly supplied) session. */
  async recordTurn(turn: HistoryTurn, sessionId?: string): Promise<void> {
    try {
      if (!this.enabledFlag) {
        this.log('HISTORY_DISABLED');
        return;
      }
      const decoded = decodeHistoryTurn(turn);
      if (decoded.status !== 'ok') {
        this.log('HISTORY_SCHEMA');
        return;
      }
      const targetSessionId = sessionId ?? this.activeSessionId;
      if (!isValidSessionId(targetSessionId)) {
        this.log('HISTORY_SCHEMA');
        return;
      }
      const keys = await this.resolveKeys();
      if (!keys) {
        this.log('HISTORY_IO');
        return;
      }
      const scan = await this.openOrCreateHeader(keys, targetSessionId);
      if (!scan) return;

      const normalized = decoded.value;
      const turnJson = JSON.stringify(normalized);
      const turnBytes = Buffer.byteLength(turnJson, 'utf8');
      if (scan.headerBytes + turnBytes > MAX_HISTORY_SESSION_BYTES) {
        this.log('HISTORY_SCHEMA');
        return;
      }
      const otherTurns = scan.turns.filter(entry => entry.turn.turnId !== normalized.turnId);
      const otherBytes = otherTurns.reduce((sum, entry) => sum + entry.bytes, 0);
      if (scan.headerBytes + turnBytes + otherBytes > MAX_HISTORY_SESSION_BYTES) {
        // Mark the header before deleting any turn: losing old turns without the
        // prefix-unavailable flag would make the remaining record look complete.
        if (!(await this.markPrefixUnavailable(scan))) {
          this.log('HISTORY_IO');
          return;
        }
        let total = scan.headerBytes + turnBytes + otherBytes;
        for (const old of otherTurns) {
          if (total <= MAX_HISTORY_SESSION_BYTES) break;
          try {
            await fs.unlink(old.filePath);
          } catch (error) {
            if (errnoOf(error) !== 'ENOENT') {
              this.log('HISTORY_IO');
              return;
            }
          }
          total -= old.bytes;
        }
        if (total > MAX_HISTORY_SESSION_BYTES) {
          this.log('HISTORY_SCHEMA');
          return;
        }
      }

      const sessionKey = historySessionKey(keys.workspaceKey, keys.sourceKey, targetSessionId);
      const turnPath = path.join(
        this.sessionDirFor(keys, sessionKey), 'turns', `${normalized.turnId}.json`,
      );
      if (!(await this.writeAtomic(turnPath, turnJson))) this.log('HISTORY_IO');
    } catch {
      this.log('HISTORY_IO');
    }
  }

  async load(sessionId: string): Promise<HistoryLoadResult> {
    try {
      if (!this.enabledFlag) return { status: 'none' };
      if (!isValidSessionId(sessionId)) return { status: 'none' };
      const keys = await this.resolveKeys();
      if (!keys) {
        this.log('HISTORY_IO');
        return { status: 'unreadable', code: 'HISTORY_IO' };
      }
      // Retention and size bounds are enforced before returning a record. A pruning
      // failure degrades only local history and never throws from load().
      try {
        await this.pruneInternal(keys);
      } catch {
        this.log('HISTORY_IO');
      }
      const sessionKey = historySessionKey(keys.workspaceKey, keys.sourceKey, sessionId);
      const scan = await this.scanSessionByDir(keys, sessionKey, sessionId);
      if (scan.status === 'missing') return { status: 'none' };
      if (scan.status === 'unreadable') {
        this.log(scan.code);
        return { status: 'unreadable', code: scan.code };
      }
      if (isExpired(scan.lastUpdate, this.nowMs())) return { status: 'none' };
      return {
        status: 'local',
        coverage: scan.header.localCoverage,
        turns: scan.turns.map(entry => entry.turn),
      };
    } catch {
      this.log('HISTORY_IO');
      return { status: 'unreadable', code: 'HISTORY_IO' };
    }
  }

  /** Persist optional local-only pin/title metadata without changing the v1 turn schema. */
  async setMetadata(sessionId: string, patch: { pinned?: boolean; title?: string | null }): Promise<boolean> {
    try {
      if (!this.enabledFlag || !isValidSessionId(sessionId) || !patch || typeof patch !== 'object') return false;
      const keys = await this.resolveKeys();
      if (!keys) return false;
      const sessionKey = historySessionKey(keys.workspaceKey, keys.sourceKey, sessionId);
      let scan = await this.scanSessionByDir(keys, sessionKey, sessionId);
      if (scan.status === 'unreadable') { this.log(scan.code); return false; }
      if (scan.status === 'missing') {
        const opened = await this.openOrCreateHeader(keys, sessionId);
        if (!opened) return false;
        scan = opened;
      }
      const metadataPath = path.join(scan.sessionDir, 'metadata.json');
      const current = await this.readMetadata(metadataPath) ?? { schemaVersion: 1 as const };
      const next: StoredMetadata = { schemaVersion: 1 };
      if (current.pinned === true) next.pinned = true;
      if (current.title !== undefined) next.title = current.title;
      if (typeof patch.pinned === 'boolean') {
        if (patch.pinned) next.pinned = true;
        else delete next.pinned;
      }
      if (patch.title !== undefined) {
        if (patch.title === null) delete next.title;
        else if (typeof patch.title === 'string') {
          const title = patch.title.trim();
          if (title.length > MAX_TITLE_CHARS || /[\u0000-\u001f\u007f]/.test(title)) return false;
          if (title.length === 0) delete next.title;
          else next.title = title;
        } else return false;
      }
      if (next.pinned !== true && next.title === undefined) {
        try { await fs.unlink(metadataPath); } catch (error) { if (errnoOf(error) !== 'ENOENT') return false; }
        return true;
      }
      return await this.writeAtomic(metadataPath, JSON.stringify(next));
    } catch {
      this.log('HISTORY_IO');
      return false;
    }
  }

  private async readMetadata(metadataPath: string): Promise<StoredMetadata | undefined> {
    try {
      const buffer = await fs.readFile(metadataPath);
      if (buffer.byteLength > 4096) return undefined;
      const text = decodeUtf8(buffer);
      return text === undefined ? undefined : decodeMetadata(text);
    } catch { return undefined; }
  }

  async describe(sessionIds: readonly string[]): Promise<HistorySummary[]> {
    try {
      if (!this.enabledFlag) return [];
      if (!Array.isArray(sessionIds)) return [];
      const keys = await this.resolveKeys();
      if (!keys) {
        this.log('HISTORY_IO');
        return [];
      }
      const now = this.nowMs();
      const summaries: HistorySummary[] = [];
      for (const sessionId of sessionIds.slice(0, MAX_DESCRIBE_SESSIONS)) {
        if (!isValidSessionId(sessionId)) continue;
        const sessionKey = historySessionKey(keys.workspaceKey, keys.sourceKey, sessionId);
        const scan = await this.scanSessionByDir(keys, sessionKey, sessionId);
        if (scan.status === 'missing') continue;
        if (scan.status === 'unreadable') {
          this.log(scan.code);
          continue;
        }
        if (isExpired(scan.lastUpdate, now)) continue;
        const summary: HistorySummary = {
          sessionId,
          coverage: scan.header.localCoverage,
          updatedAt: new Date(scan.lastUpdate).toISOString(),
        };
        const metadata = await this.readMetadata(path.join(scan.sessionDir, 'metadata.json'));
        const title = metadata?.title ?? titleFromTurns(scan.turns);
        if (title !== undefined) summary.title = title;
        if (metadata?.pinned === true) summary.pinned = true;
        summaries.push(summary);
      }
      return summaries;
    } catch {
      this.log('HISTORY_IO');
      return [];
    }
  }

  /** Delete only this workspace + effective-DSH-home session records (explicit user clear). */
  async clearWorkspace(): Promise<HistoryClearResult> {
    try {
      if (!this.enabledFlag) return { status: 'failed', code: 'HISTORY_DISABLED' };
      const keys = await this.resolveKeys();
      if (!keys) {
        this.log('HISTORY_IO');
        return { status: 'failed', code: 'HISTORY_IO' };
      }
      const sessionsDir = this.sessionsDirFor(keys);
      let entries: Dirent[];
      try {
        entries = await fs.readdir(sessionsDir, { withFileTypes: true });
      } catch (error) {
        if (errnoOf(error) === 'ENOENT') {
          return { status: 'cleared', deletedSessions: 0, deletedTurns: 0 };
        }
        this.log('HISTORY_CLEAR_FAILED');
        return { status: 'failed', code: 'HISTORY_CLEAR_FAILED' };
      }
      let deletedSessions = 0;
      let deletedTurns = 0;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        deletedSessions += 1;
        try {
          const turnEntries = await fs.readdir(path.join(sessionsDir, entry.name, 'turns'), { withFileTypes: true });
          deletedTurns += turnEntries.filter(item => item.isFile() && item.name.endsWith('.json')).length;
        } catch {
          // Counting is best-effort; the removal below decides success.
        }
      }
      try {
        await fs.rm(sessionsDir, { recursive: true, force: true });
      } catch {
        this.log('HISTORY_CLEAR_FAILED');
        return { status: 'failed', code: 'HISTORY_CLEAR_FAILED' };
      }
      // Keep the in-memory active session binding: the next prompt may start a fresh record.
      return { status: 'cleared', deletedSessions, deletedTurns };
    } catch {
      this.log('HISTORY_CLEAR_FAILED');
      return { status: 'failed', code: 'HISTORY_CLEAR_FAILED' };
    }
  }

  /** Enforce retention and per-session/per-workspace bounds; no timers are scheduled. */
  async prune(): Promise<void> {
    try {
      if (!this.enabledFlag) {
        this.log('HISTORY_DISABLED');
        return;
      }
      const keys = await this.resolveKeys();
      if (!keys) {
        this.log('HISTORY_IO');
        return;
      }
      await this.pruneInternal(keys);
    } catch {
      this.log('HISTORY_IO');
    }
  }

  private async pruneInternal(keys: ResolvedKeys): Promise<void> {
    const sessionsDir = this.sessionsDirFor(keys);
    let entries: Dirent[];
    try {
      entries = await fs.readdir(sessionsDir, { withFileTypes: true });
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return;
      this.log('HISTORY_IO');
      return;
    }
    const now = this.nowMs();
    const managed: ScannedSession[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isHistoryKey(entry.name)) continue;
      const scan = await this.scanSessionByDir(keys, entry.name);
      if (scan.status === 'missing') continue;
      if (scan.status === 'unreadable') {
        // Unknown newer versions, corrupt records and unreadable sessions are never pruned.
        this.log(scan.code);
        continue;
      }
      managed.push(scan);
    }

    const retained: ScannedSession[] = [];
    for (const scan of managed) {
      if (isExpired(scan.lastUpdate, now)) {
        if (await this.deleteSession(scan.sessionDir)) continue;
        this.log('HISTORY_IO');
      }
      retained.push(scan);
    }

    for (const scan of retained) {
      if (scan.totalBytes <= MAX_HISTORY_SESSION_BYTES) continue;
      if (!(await this.markPrefixUnavailable(scan))) {
        this.log('HISTORY_IO');
        continue;
      }
      let removed = 0;
      for (const entry of scan.turns) {
        if (scan.totalBytes <= MAX_HISTORY_SESSION_BYTES) break;
        try {
          await fs.unlink(entry.filePath);
        } catch (error) {
          if (errnoOf(error) !== 'ENOENT') {
            this.log('HISTORY_IO');
            break;
          }
        }
        scan.totalBytes -= entry.bytes;
        removed += 1;
      }
      if (removed > 0) {
        scan.turns = scan.turns.slice(removed);
        scan.lastUpdate = lastUpdateOf(scan.header, scan.turns);
      }
    }

    const afterTurns: ScannedSession[] = [];
    for (const scan of retained) {
      if (isExpired(scan.lastUpdate, now)) {
        if (await this.deleteSession(scan.sessionDir)) continue;
        this.log('HISTORY_IO');
      }
      afterTurns.push(scan);
    }

    let kept = afterTurns;
    let totalBytes = kept.reduce((sum, scan) => sum + scan.totalBytes, 0);
    while (kept.length > MAX_HISTORY_WORKSPACE_SESSIONS || totalBytes > MAX_HISTORY_WORKSPACE_BYTES) {
      if (kept.length === 0) break;
      let oldestIndex = 0;
      for (let index = 1; index < kept.length; index += 1) {
        const candidate = kept[index]!;
        const current = kept[oldestIndex]!;
        if (candidate.lastUpdate < current.lastUpdate
          || (candidate.lastUpdate === current.lastUpdate && candidate.sessionKey < current.sessionKey)) {
          oldestIndex = index;
        }
      }
      const victim = kept[oldestIndex]!;
      if (!(await this.deleteSession(victim.sessionDir))) {
        this.log('HISTORY_IO');
        break;
      }
      totalBytes -= victim.totalBytes;
      kept = kept.filter((_, index) => index !== oldestIndex);
    }
  }

  private async resolveKeys(): Promise<ResolvedKeys | undefined> {
    if (!this.enabledFlag) return undefined;
    let workspaceKey = this.workspaceKeyCache;
    if (!workspaceKey) {
      try {
        workspaceKey = historyWorkspaceKey(await fs.realpath(this.workspaceRoot));
      } catch {
        return undefined;
      }
      this.workspaceKeyCache = workspaceKey;
    }
    return { workspaceKey, sourceKey: this.sourceKey };
  }

  private historyRoot(): string {
    return path.join(this.storageRoot!, 'history', 'v1');
  }

  private sessionsDirFor(keys: ResolvedKeys): string {
    return path.join(this.historyRoot(), 'workspaces', keys.workspaceKey, 'sources', keys.sourceKey, 'sessions');
  }

  private sessionDirFor(keys: ResolvedKeys, sessionKey: string): string {
    return path.join(this.sessionsDirFor(keys), sessionKey);
  }

  private nowMs(): number {
    let value: number;
    try {
      value = this.now();
    } catch {
      value = Date.now();
    }
    return Number.isFinite(value) ? value : Date.now();
  }

  private nowIso(): string {
    try {
      return new Date(this.nowMs()).toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  private log(code: HistoryErrorCode): void {
    try {
      this.logger(code);
    } catch {
      // Redacted logging must never fail the caller.
    }
  }

  private newHeader(keys: ResolvedKeys, sessionId: string): HistoryHeader {
    return {
      schemaVersion: HISTORY_SCHEMA_VERSION,
      workspaceKey: keys.workspaceKey,
      sourceKey: keys.sourceKey,
      sessionId,
      sourceKind: HISTORY_SOURCE_KIND,
      createdAt: this.nowIso(),
      localCoverage: 'locally-contiguous',
    };
  }

  private async openOrCreateHeader(keys: ResolvedKeys, sessionId: string): Promise<ScannedSession | undefined> {
    const sessionKey = historySessionKey(keys.workspaceKey, keys.sourceKey, sessionId);
    const existing = await this.scanSessionByDir(keys, sessionKey, sessionId);
    if (existing.status === 'ok') return existing;
    if (existing.status === 'unreadable') {
      this.log(existing.code);
      return undefined;
    }
    const header = this.newHeader(keys, sessionId);
    const sessionDir = this.sessionDirFor(keys, sessionKey);
    const result = await this.writeExclusive(path.join(sessionDir, 'header.json'), JSON.stringify(header));
    if (result === 'failed') {
      this.log('HISTORY_IO');
      return undefined;
    }
    const after = await this.scanSessionByDir(keys, sessionKey, sessionId);
    if (after.status === 'ok') return after;
    this.log(after.status === 'unreadable' ? after.code : 'HISTORY_IO');
    return undefined;
  }

  private async scanSessionByDir(
    keys: ResolvedKeys,
    sessionKey: string,
    expectedSessionId?: string,
  ): Promise<SessionScan> {
    if (!isHistoryKey(sessionKey)) return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
    const sessionDir = this.sessionDirFor(keys, sessionKey);
    const headerPath = path.join(sessionDir, 'header.json');
    const turnsDir = path.join(sessionDir, 'turns');

    let headerBuffer: Buffer;
    try {
      headerBuffer = await fs.readFile(headerPath);
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') return { status: 'unreadable', code: 'HISTORY_IO' };
      // A missing header is only a missing record when no turn file survives.
      let orphanEntries: Dirent[];
      try {
        orphanEntries = await fs.readdir(turnsDir, { withFileTypes: true });
      } catch (entriesError) {
        if (errnoOf(entriesError) === 'ENOENT') return { status: 'missing' };
        return { status: 'unreadable', code: 'HISTORY_IO' };
      }
      if (orphanEntries.some(entry => entry.name.endsWith('.json'))) {
        return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
      }
      return { status: 'missing' };
    }

    const headerText = decodeUtf8(headerBuffer);
    if (headerText === undefined) return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
    const decodedHeader = decodeHistoryHeaderJson(headerText);
    if (decodedHeader.status === 'unsupported') return { status: 'unreadable', code: 'HISTORY_SCHEMA' };
    if (decodedHeader.status !== 'ok') return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
    const header = decodedHeader.value;
    if (header.workspaceKey !== keys.workspaceKey
      || header.sourceKey !== keys.sourceKey
      || header.sourceKind !== HISTORY_SOURCE_KIND
      || (expectedSessionId !== undefined && header.sessionId !== expectedSessionId)
      || historySessionKey(keys.workspaceKey, keys.sourceKey, header.sessionId) !== sessionKey) {
      return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
    }

    let turnEntries: Dirent[];
    try {
      turnEntries = await fs.readdir(turnsDir, { withFileTypes: true });
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') turnEntries = [];
      else return { status: 'unreadable', code: 'HISTORY_IO' };
    }
    const turns: ScannedTurn[] = [];
    let totalBytes = headerBuffer.byteLength;
    for (const entry of turnEntries) {
      if (!entry.name.endsWith('.json')) continue;
      if (!entry.isFile()) return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
      const turnId = entry.name.slice(0, -'.json'.length);
      if (!isHistoryTurnId(turnId)) return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
      const filePath = path.join(turnsDir, entry.name);
      let turnBuffer: Buffer;
      try {
        turnBuffer = await fs.readFile(filePath);
      } catch {
        return { status: 'unreadable', code: 'HISTORY_IO' };
      }
      const turnText = decodeUtf8(turnBuffer);
      if (turnText === undefined) return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
      const decodedTurn = decodeHistoryTurnJson(turnText);
      if (decodedTurn.status === 'unsupported') return { status: 'unreadable', code: 'HISTORY_SCHEMA' };
      if (decodedTurn.status !== 'ok') return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
      if (decodedTurn.value.turnId !== turnId) return { status: 'unreadable', code: 'HISTORY_CORRUPT' };
      turns.push({ turn: decodedTurn.value, filePath, bytes: turnBuffer.byteLength });
      totalBytes += turnBuffer.byteLength;
    }
    turns.sort((left, right) => {
      const started = Date.parse(left.turn.startedAt) - Date.parse(right.turn.startedAt);
      if (started !== 0) return started;
      const updated = Date.parse(left.turn.updatedAt) - Date.parse(right.turn.updatedAt);
      if (updated !== 0) return updated;
      return left.turn.turnId.localeCompare(right.turn.turnId);
    });
    const scan: ScannedSession = {
      status: 'ok',
      sessionKey,
      sessionDir,
      headerPath,
      turnsDir,
      header,
      headerBytes: headerBuffer.byteLength,
      turns,
      totalBytes,
      lastUpdate: lastUpdateOf(header, turns),
    };
    return scan;
  }

  private async markPrefixUnavailable(scan: ScannedSession): Promise<boolean> {
    if (scan.header.localCoverage === 'prefix-unavailable') return true;
    const updated: HistoryHeader = { ...scan.header, localCoverage: 'prefix-unavailable' };
    const json = JSON.stringify(updated);
    if (!(await this.writeAtomic(scan.headerPath, json))) return false;
    const before = scan.headerBytes;
    scan.header = updated;
    scan.headerBytes = Buffer.byteLength(json, 'utf8');
    scan.totalBytes += scan.headerBytes - before;
    return true;
  }

  private async deleteSession(sessionDir: string): Promise<boolean> {
    try {
      await fs.rm(sessionDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  private async writeAtomic(filePath: string, data: string): Promise<boolean> {
    const dir = path.dirname(filePath);
    const baseName = path.basename(filePath);
    const tmpPath = path.join(dir, `.${baseName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
    let tempCreated = false;
    let renamed = false;
    try {
      await fs.mkdir(dir, { recursive: true });
      const handle = await fs.open(tmpPath, 'wx');
      tempCreated = true;
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmpPath, filePath);
      renamed = true;
      return true;
    } catch {
      return false;
    } finally {
      if (tempCreated && !renamed) {
        try {
          await fs.unlink(tmpPath);
        } catch {
          // Best effort: the previous target file is untouched and the temp is ignorable.
        }
      }
    }
  }

  private async writeExclusive(filePath: string, data: string): Promise<'created' | 'exists' | 'failed'> {
    const dir = path.dirname(filePath);
    const baseName = path.basename(filePath);
    const tmpPath = path.join(dir, `.${baseName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
    let tempCreated = false;
    try {
      await fs.mkdir(dir, { recursive: true });
      const handle = await fs.open(tmpPath, 'wx');
      tempCreated = true;
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await fs.link(tmpPath, filePath);
        return 'created';
      } catch (error) {
        return errnoOf(error) === 'EEXIST' ? 'exists' : 'failed';
      }
    } catch {
      return 'failed';
    } finally {
      if (tempCreated) {
        try {
          await fs.unlink(tmpPath);
        } catch {
          // The published hard link is authoritative; a leftover temp file is ignorable.
        }
      }
    }
  }
}
