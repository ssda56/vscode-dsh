import type { AgentSessionInfo } from '../../protocol/agentClient.js';
import type { SessionListEntry, SessionState, WebviewToExtMessage } from '../../shared/messages.js';
import type { HistorySummary, SessionHistoryPort } from '../history/ports.js';
import { redactedErrorSummary } from './errors.js';
import { isOperationId, isPlainRecord, type BoundConnection, type SessionHost } from './sessionContracts.js';

const SESSION_LIST_PAGE_LIMIT = 200;
const SESSION_LIST_ENRICH_LIMIT = 50;
export const MAX_SESSION_ID_CHARS = 128;
const MAX_SESSION_CWD_CHARS = 4096;
const MAX_SESSION_TITLE_CHARS = 1000;
const MAX_OPAQUE_CURSOR_CHARS = 512;

interface DecodedSessionPage {
  sessions: AgentSessionInfo[];
  nextCursor?: string;
}

function isOpaqueHistoryCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_OPAQUE_CURSOR_CHARS;
}

function isSessionTitle(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_SESSION_TITLE_CHARS;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function decodeSessionInfo(raw: unknown): AgentSessionInfo | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const sessionId = raw['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > MAX_SESSION_ID_CHARS) {
    return undefined;
  }
  const cwd = raw['cwd'];
  if (typeof cwd !== 'string' || cwd.length < 1 || cwd.length > MAX_SESSION_CWD_CHARS) return undefined;
  const info: AgentSessionInfo = { sessionId, cwd };
  const title = raw['title'];
  if (title !== undefined) {
    if (!isSessionTitle(title)) return undefined;
    info.title = title;
  }
  const updatedAt = raw['updatedAt'];
  if (updatedAt !== undefined) {
    if (!isTimestamp(updatedAt)) return undefined;
    info.updatedAt = updatedAt;
  }
  return info;
}

/** Strict session/list page validation; any malformed field fails the whole page. */
function decodeSessionPage(value: unknown): DecodedSessionPage | undefined {
  if (!isPlainRecord(value)) return undefined;
  const rawSessions = value['sessions'];
  if (!Array.isArray(rawSessions) || rawSessions.length > SESSION_LIST_PAGE_LIMIT) return undefined;
  const sessions: AgentSessionInfo[] = [];
  for (const raw of rawSessions) {
    const info = decodeSessionInfo(raw);
    if (!info) return undefined;
    sessions.push(info);
  }
  let nextCursor: string | undefined;
  const rawCursor = value['nextCursor'];
  if (rawCursor !== undefined) {
    if (typeof rawCursor !== 'string' || rawCursor.length < 1 || rawCursor.length > MAX_OPAQUE_CURSOR_CHARS) {
      return undefined;
    }
    nextCursor = rawCursor;
  }
  return nextCursor !== undefined ? { sessions, nextCursor } : { sessions };
}

/** Bounded local metadata validation; a malformed summary is ignored, never fatal to the list. */
function decodeHistorySummary(value: unknown, requested: ReadonlySet<string>): HistorySummary | undefined {
  if (!isPlainRecord(value)) return undefined;
  const sessionId = value['sessionId'];
  if (typeof sessionId !== 'string' || !requested.has(sessionId)) return undefined;
  const coverage = value['coverage'];
  if (coverage !== 'locally-contiguous' && coverage !== 'prefix-unavailable') return undefined;
  const summary: HistorySummary = { sessionId, coverage };
  const title = value['title'];
  if (title !== undefined) {
    if (!isSessionTitle(title)) return undefined;
    summary.title = title;
  }
  if (value['pinned'] !== undefined) {
    if (typeof value['pinned'] !== 'boolean') return undefined;
    if (value['pinned']) summary.pinned = true;
  }
  const updatedAt = value['updatedAt'];
  if (updatedAt !== undefined) {
    if (!isTimestamp(updatedAt)) return undefined;
    summary.updatedAt = updatedAt;
  }
  return summary;
}

function sessionListEntry(info: AgentSessionInfo): SessionListEntry {
  const entry: SessionListEntry = { sessionId: info.sessionId, cwd: info.cwd };
  if (info.title !== undefined) entry.title = info.title;
  if (info.updatedAt !== undefined) entry.updatedAt = info.updatedAt;
  return entry;
}

function withHistorySummary(entry: SessionListEntry, summary: HistorySummary | undefined): SessionListEntry {
  if (!summary) return entry;
  const next: SessionListEntry = { ...entry };
  if (summary.title !== undefined) next.title = summary.title;
  if (summary.updatedAt !== undefined) next.updatedAt = summary.updatedAt;
  if (summary.pinned === true) next.pinned = true;
  next.coverage = summary.coverage === 'prefix-unavailable' ? 'prefix-unavailable' : 'local';
  return next;
}

/** Append unseen entries, keeping the first entry for a session id (stable list order). */
function mergeSessionList(
  base: readonly SessionListEntry[], incoming: readonly SessionListEntry[],
): SessionListEntry[] {
  const merged = [...base];
  const seen = new Set(merged.map(entry => entry.sessionId));
  for (const entry of incoming) {
    if (seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    merged.push(entry);
  }
  return merged;
}

function enrichEntries(
  entries: SessionListEntry[], requested: ReadonlySet<string>, summaries: HistorySummary[],
): SessionListEntry[] {
  const byId = new Map<string, HistorySummary>();
  if (Array.isArray(summaries)) {
    for (const raw of summaries.slice(0, SESSION_LIST_ENRICH_LIMIT)) {
      const summary = decodeHistorySummary(raw, requested);
      if (summary && !byId.has(summary.sessionId)) byId.set(summary.sessionId, summary);
    }
  }
  return entries.map(entry => withHistorySummary(entry, byId.get(entry.sessionId)));
}

type MetadataIntent = Extract<WebviewToExtMessage, { type: 'session/rename' | 'session/pin' }>;

function metadataPatch(msg: MetadataIntent) {
  return msg.type === 'session/pin'
    ? { pinned: msg.pinned }
    : { title: msg.title.trim().length === 0 ? null : msg.title.trim() };
}

/** Session directory and local title/pin projection. Late pages are scoped to one connection. */
export class SessionCatalog {
  /** Monotonic token rejecting late session/list pages and enrichment. */
  private listOpToken = 0;

  constructor(
    private readonly host: SessionHost,
    private readonly history: SessionHistoryPort,
    private readonly readyConnection: () => BoundConnection | undefined,
  ) {}

  invalidate(): void { this.listOpToken += 1; }

  /** Refresh the authoritative current-session local title/pin after a session switch. */
  async refreshSessionMetadata(sessionId: string, sessionToken: number): Promise<void> {
    if (!this.history.enabled) return;
    try {
      const summaries = await this.history.describe([sessionId]);
      if (this.stopped() || this.host.sessionToken !== sessionToken || this.host.state.sessionId !== sessionId) return;
      const summary = decodeHistorySummary(summaries[0], new Set([sessionId]));
      if (!summary) return;
      this.host.commit({ sessionTitle: summary.title, sessionPinned: summary.pinned === true });
    } catch { this.host.log('[history] HISTORY_IO'); }
  }

  private metadataFailed(operationId: string): void {
    this.host.log('[history] HISTORY_IO');
    this.host.commit({ error: { kind: 'generic', operationId, message: this.host.state.locale === 'zh-CN'
      ? '无法保存会话信息。' : 'Could not save session details.' } }, { operationId });
  }

  private applyMetadata(msg: MetadataIntent, listed: boolean, summary: HistorySummary, operationId: string): void {
    const nextPatch: Partial<SessionState> = {};
    if (listed) {
      let changed = false;
      const items = this.host.state.sessionList.items.map(entry => {
        if (entry.sessionId !== msg.sessionId) return entry;
        const next = { ...entry };
        if (summary.title !== undefined) next.title = summary.title; else delete next.title;
        if (summary.pinned === true) next.pinned = true; else delete next.pinned;
        if (next.title !== entry.title || next.pinned !== entry.pinned) changed = true;
        return next;
      });
      if (changed) nextPatch.sessionList = { ...this.host.state.sessionList, items };
    }
    if (this.host.state.sessionId === msg.sessionId) {
      nextPatch.sessionTitle = summary.title;
      nextPatch.sessionPinned = summary.pinned === true;
    }
    if (nextPatch.sessionList || 'sessionTitle' in nextPatch) this.host.commit(nextPatch, { operationId });
    else this.host.receipt(undefined, operationId);
  }

  /** Local-only rename/pin; accepted only for the current session or a listed session. */
  async updateSessionMetadata(msg: MetadataIntent): Promise<void> {
    const { operationId } = msg;
    if (!isOperationId(operationId) || this.host.operationGate.hasSeen(operationId) || !this.history.enabled ||
        typeof this.history.setMetadata !== 'function') {
      this.host.receipt(undefined, operationId); return;
    }
    const listed = this.host.state.sessionList.items.some(entry => entry.sessionId === msg.sessionId);
    if (msg.sessionId !== this.host.state.sessionId && !listed) { this.host.receipt(undefined, operationId); return; }
    const patch = metadataPatch(msg);
    this.host.operationGate.register(operationId);
    try {
      const ok = await this.history.setMetadata(msg.sessionId, patch);
      if (this.stopped()) return;
      let summary: HistorySummary | undefined;
      if (ok) {
        const summaries = await this.history.describe([msg.sessionId]);
        summary = decodeHistorySummary(summaries[0], new Set([msg.sessionId]));
      }
      if (this.stopped()) return;
      if (!ok || !summary) return this.metadataFailed(operationId);
      this.applyMetadata(msg, listed, summary, operationId);
    } catch {
      if (!this.stopped()) this.metadataFailed(operationId);
    }
  }

  private stopped(): boolean { return this.host.disposed || this.host.shuttingDown; }

  private listTarget(operationId: string, cursor?: string): { conn: BoundConnection; pageCursor?: string } | undefined {
    if (!isOperationId(operationId) || this.host.operationGate.hasSeen(operationId)) {
      this.host.receipt(undefined, operationId); return undefined;
    }
    const conn = this.readyConnection();
    const envCaps = this.host.state.env.state === 'ready' ? this.host.state.env.capabilities : undefined;
    const pageCursor = cursor !== undefined && isOpaqueHistoryCursor(cursor) ? cursor : undefined;
    if (!conn || !envCaps?.list || !conn.capabilities.list ||
      (cursor !== undefined && pageCursor === undefined)) {
      this.host.receipt(undefined, operationId); return undefined;
    }
    return { conn, pageCursor };
  }

  /**
   * Capability-gated full session list for the current workspace root. Only sessionList changes
   * (plus the snapshot version); a failure is a generic error state and never alters any other
   * session field. Late pages are rejected by token; local enrichment is bounded to 50 entries.
   */
  async listSessions(operationId: string, cursor?: string): Promise<void> {
    const target = this.listTarget(operationId, cursor);
    if (!target) return;
    const { conn, pageCursor } = target;
    this.host.operationGate.register(operationId);
    const token = ++this.listOpToken;
    const stale = () => this.host.disposed || this.host.connection !== conn || this.listOpToken !== token;
    const base = this.host.state.sessionList;
    this.host.commit({
      sessionList: {
        status: 'loading', items: base.items,
        ...(base.nextCursor !== undefined ? { nextCursor: base.nextCursor } : {}),
      },
    }, { operationId });

    const fail = (logLine: string): void => {
      if (stale()) return;
      this.host.log(logLine);
      this.host.commit({
        sessionList: {
          status: 'error', items: base.items,
          ...(base.nextCursor !== undefined ? { nextCursor: base.nextCursor } : {}),
          message: this.host.state.locale === 'zh-CN' ? '无法加载会话列表。' : 'The session list could not be loaded.',
        },
      }, { operationId });
    };

    let page: DecodedSessionPage | undefined;
    try {
      page = decodeSessionPage(await conn.client.listSessions(conn.root, pageCursor));
    } catch (error) {
      fail(`[session] session/list failed: ${redactedErrorSummary(error)}`);
      return;
    }
    if (stale()) return;
    if (!page) { fail('[session] session/list failed: invalid response'); return; }

    let entries: SessionListEntry[] = page.sessions.map(sessionListEntry);
    if (this.history.enabled && entries.length > 0) {
      const requested = new Set(entries.slice(0, SESSION_LIST_ENRICH_LIMIT).map(entry => entry.sessionId));
      try {
        const summaries = await this.history.describe([...requested]);
        if (stale()) return;
        entries = enrichEntries(entries, requested, summaries);
      } catch {
        // Local enrichment failures never fail the DSH list or invent local metadata.
        this.host.log('[history] HISTORY_IO');
      }
    }
    if (stale()) return;
    const items = pageCursor === undefined
      ? mergeSessionList([], entries)
      : mergeSessionList(base.items, entries);
    this.host.commit({
      sessionList: {
        status: 'ready', items,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      },
    }, { operationId });
  }
}
