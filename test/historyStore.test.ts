import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HistoryStore, type HistoryStoreOptions } from '../src/extension/history/historyStore.js';
import {
  historySessionKey,
  historySourceKey,
  historyWorkspaceKey,
} from '../src/extension/history/historyKeys.js';
import {
  HISTORY_RETENTION_MS,
  HISTORY_SCHEMA_VERSION,
  MAX_HISTORY_SESSION_BYTES,
  MAX_HISTORY_WORKSPACE_BYTES,
  MAX_HISTORY_WORKSPACE_SESSIONS,
  decodeHistoryHeaderJson,
  decodeHistoryTurnJson,
  type HistoryErrorCode,
  type HistoryHeader,
  type HistoryItem,
  type HistoryTurn,
  type HistoryUserItem,
} from '../src/extension/history/historyTypes.js';

const T0 = Date.parse('2026-04-01T00:00:00.000Z');
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function simpleTurn(turnId: string, atMs: number, text: string): HistoryTurn {
  const at = iso(atMs);
  const user: HistoryUserItem = {
    id: `user-${turnId}`,
    type: 'user',
    turnId,
    at,
    text,
    delivery: 'sent',
    chips: [],
  };
  return {
    schemaVersion: 1,
    turnId,
    startedAt: at,
    updatedAt: at,
    outcome: 'completed',
    thoughtOmitted: true,
    items: [
      user,
      { id: `assistant-${turnId}`, type: 'assistant', turnId, at, text: `reply:${text}` },
    ],
  };
}

function largeAssistantTurn(turnId: string, atMs: number, itemCount: number): HistoryTurn {
  const at = iso(atMs);
  const items: HistoryItem[] = [];
  const text = 'x'.repeat(65_000);
  for (let index = 0; index < itemCount; index += 1) {
    items.push({ id: `assistant-${turnId}-${index}`, type: 'assistant', turnId, at, text });
  }
  return {
    schemaVersion: 1,
    turnId,
    startedAt: at,
    updatedAt: at,
    outcome: 'completed',
    thoughtOmitted: true,
    items,
  };
}

interface Fixture {
  root: string;
  storage: string;
  workspace: string;
  workspaceOther: string;
  dshA: string;
  dshB: string;
  clock: { now: number };
  events: HistoryErrorCode[];
  store(overrides?: Partial<HistoryStoreOptions>): HistoryStore;
  keys(sessionId: string, dshHome?: string): { workspaceKey: string; sourceKey: string; sessionKey: string };
  sessionDir(sessionId: string, dshHome?: string): string;
  headerPath(sessionId: string, dshHome?: string): string;
  turnsDir(sessionId: string, dshHome?: string): string;
  turnPath(sessionId: string, turnId: string, dshHome?: string): string;
  header(sessionId: string, overrides?: Partial<HistoryHeader>): HistoryHeader;
  writeHeaderRaw(sessionId: string, value: unknown, dshHome?: string): Promise<void>;
  writeTurnRaw(sessionId: string, turn: HistoryTurn, dshHome?: string): Promise<void>;
  listTurnFiles(sessionId: string, dshHome?: string): Promise<string[]>;
  readHeader(sessionId: string, dshHome?: string): Promise<HistoryHeader>;
  readTurn(sessionId: string, turnId: string, dshHome?: string): Promise<HistoryTurn>;
}

async function makeFixture(): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-history-store-'));
  tempDirs.push(root);
  const storage = path.join(root, 'storage');
  const workspace = path.join(root, 'workspace');
  const workspaceOther = path.join(root, 'workspace-other');
  const dshA = path.join(root, 'dsh-a');
  const dshB = path.join(root, 'dsh-b');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(workspaceOther, { recursive: true });
  await fs.mkdir(dshA, { recursive: true });
  await fs.mkdir(dshB, { recursive: true });
  const workspaceReal = await fs.realpath(workspace);
  const clock = { now: T0 };
  const events: HistoryErrorCode[] = [];

  const keys = (sessionId: string, dshHome = dshA) => {
    const workspaceKey = historyWorkspaceKey(workspaceReal);
    const sourceKey = historySourceKey(dshHome);
    return { workspaceKey, sourceKey, sessionKey: historySessionKey(workspaceKey, sourceKey, sessionId) };
  };
  const sessionDir = (sessionId: string, dshHome = dshA) => {
    const entry = keys(sessionId, dshHome);
    return path.join(
      storage, 'history', 'v1', 'workspaces', entry.workspaceKey, 'sources', entry.sourceKey, 'sessions', entry.sessionKey,
    );
  };
  const headerPath = (sessionId: string, dshHome = dshA) => path.join(sessionDir(sessionId, dshHome), 'header.json');
  const turnsDir = (sessionId: string, dshHome = dshA) => path.join(sessionDir(sessionId, dshHome), 'turns');
  const turnPath = (sessionId: string, turnId: string, dshHome = dshA) => {
    return path.join(turnsDir(sessionId, dshHome), `${turnId}.json`);
  };
  const header = (sessionId: string, overrides: Partial<HistoryHeader> = {}): HistoryHeader => {
    const entry = keys(sessionId);
    return {
      schemaVersion: HISTORY_SCHEMA_VERSION,
      workspaceKey: entry.workspaceKey,
      sourceKey: entry.sourceKey,
      sessionId,
      sourceKind: 'dsh-acp',
      createdAt: iso(T0),
      localCoverage: 'locally-contiguous',
      ...overrides,
    };
  };
  const writeHeaderRaw = async (sessionId: string, value: unknown, dshHome = dshA) => {
    await fs.mkdir(path.dirname(headerPath(sessionId, dshHome)), { recursive: true });
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    await fs.writeFile(headerPath(sessionId, dshHome), text, 'utf8');
  };
  const writeTurnRaw = async (sessionId: string, turn: HistoryTurn, dshHome = dshA) => {
    await fs.mkdir(turnsDir(sessionId, dshHome), { recursive: true });
    await fs.writeFile(turnPath(sessionId, turn.turnId, dshHome), JSON.stringify(turn), 'utf8');
  };
  const listTurnFiles = async (sessionId: string, dshHome = dshA) => {
    try {
      return (await fs.readdir(turnsDir(sessionId, dshHome))).sort();
    } catch {
      return [];
    }
  };
  const readHeader = async (sessionId: string, dshHome = dshA) => {
    const decoded = decodeHistoryHeaderJson(await fs.readFile(headerPath(sessionId, dshHome), 'utf8'));
    if (decoded.status !== 'ok') throw new Error(`expected a valid header, got ${decoded.status}`);
    return decoded.value;
  };
  const readTurn = async (sessionId: string, turnId: string, dshHome = dshA) => {
    const decoded = decodeHistoryTurnJson(await fs.readFile(turnPath(sessionId, turnId, dshHome), 'utf8'));
    if (decoded.status !== 'ok') throw new Error(`expected a valid turn, got ${decoded.status}`);
    return decoded.value;
  };

  return {
    root,
    storage,
    workspace,
    workspaceOther,
    dshA,
    dshB,
    clock,
    events,
    store(overrides: Partial<HistoryStoreOptions> = {}) {
      return new HistoryStore({
        storageRoot: storage,
        workspaceRoot: workspace,
        dshHome: dshA,
        now: () => clock.now,
        logger: code => events.push(code),
        ...overrides,
      });
    },
    keys,
    sessionDir,
    headerPath,
    turnsDir,
    turnPath,
    header,
    writeHeaderRaw,
    writeTurnRaw,
    listTurnFiles,
    readHeader,
    readTurn,
  };
}

describe('HistoryStore durability', () => {
  it('round-trips ordered turns through hashed paths without overwriting an existing header', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const sessionId = 'session-alpha';
    const turnOne = simpleTurn('turn-1', T0, 'first message');
    const turnTwo = simpleTurn('turn-2', T0 + MINUTE, 'second message');
    fx.clock.now = T0;
    await store.openSession(sessionId);
    await store.recordTurn(turnOne);
    await store.recordTurn(turnTwo);

    const loaded = await store.load(sessionId);
    expect(loaded).toEqual({ status: 'local', coverage: 'locally-contiguous', turns: [turnOne, turnTwo] });

    const entry = fx.keys(sessionId);
    expect(fx.sessionDir(sessionId)).toBe(path.join(
      fx.storage, 'history', 'v1', 'workspaces', entry.workspaceKey,
      'sources', entry.sourceKey, 'sessions', entry.sessionKey,
    ));
    expect(fx.sessionDir(sessionId)).not.toContain(sessionId);
    expect(entry.workspaceKey).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.sourceKey).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.sessionKey).toMatch(/^[0-9a-f]{64}$/);

    expect(await fx.readHeader(sessionId)).toEqual(fx.header(sessionId, { createdAt: iso(T0) }));
    expect(await fx.readTurn(sessionId, 'turn-1')).toEqual(turnOne);
    expect(await fx.readTurn(sessionId, 'turn-2')).toEqual(turnTwo);
    expect(await fx.listTurnFiles(sessionId)).toEqual(['turn-1.json', 'turn-2.json']);

    const rawHeader = await fs.readFile(fx.headerPath(sessionId), 'utf8');
    const rawTurn = JSON.parse(await fs.readFile(fx.turnPath(sessionId, 'turn-1'), 'utf8')) as Record<string, unknown>;
    expect(JSON.parse(rawHeader)).toMatchObject({ schemaVersion: 1, sourceKind: 'dsh-acp', sessionId });
    expect(rawTurn['schemaVersion']).toBe(1);
    expect(rawTurn['thoughtOmitted']).toBe(true);
    expect(Object.keys(rawTurn).sort()).toEqual([
      'items', 'outcome', 'schemaVersion', 'startedAt', 'thoughtOmitted', 'turnId', 'updatedAt',
    ]);

    // Re-opening an existing session must not refresh or replace its header.
    fx.clock.now = T0 + 10 * MINUTE;
    await store.openSession(sessionId);
    expect(await fs.readFile(fx.headerPath(sessionId), 'utf8')).toBe(rawHeader);
    expect((await fx.readHeader(sessionId)).createdAt).toBe(iso(T0));
    expect(await store.load(sessionId)).toEqual({
      status: 'local', coverage: 'locally-contiguous', turns: [turnOne, turnTwo],
    });
  });

  it('atomically replaces one turn and leaves the prior file intact when rename fails', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const sessionId = 'session-atomic';
    await store.openSession(sessionId);
    await store.recordTurn(simpleTurn('turn-1', T0, 'first'));
    await store.recordTurn(simpleTurn('turn-1', T0 + MINUTE, 'second'));
    expect(await fx.listTurnFiles(sessionId)).toEqual(['turn-1.json']);
    const beforeFailure = await fs.readFile(fx.turnPath(sessionId, 'turn-1'), 'utf8');

    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('simulated rename failure'));
    await expect(store.recordTurn(simpleTurn('turn-1', T0 + 2 * MINUTE, 'third'))).resolves.toBeUndefined();
    renameSpy.mockRestore();

    expect(await fs.readFile(fx.turnPath(sessionId, 'turn-1'), 'utf8')).toBe(beforeFailure);
    expect(await fx.listTurnFiles(sessionId)).toEqual(['turn-1.json']);
    expect(fx.events).toContain('HISTORY_IO');
    const afterFailure = await store.load(sessionId);
    expect(afterFailure.status).toBe('local');
    if (afterFailure.status === 'local') {
      expect(afterFailure.turns).toHaveLength(1);
      expect(afterFailure.turns[0]?.items[0]).toMatchObject({ type: 'user', text: 'second' });
    }

    const newTurnSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('simulated rename failure'));
    await expect(store.recordTurn(simpleTurn('turn-2', T0 + 3 * MINUTE, 'new'))).resolves.toBeUndefined();
    newTurnSpy.mockRestore();
    expect(await fx.listTurnFiles(sessionId)).toEqual(['turn-1.json']);
    expect((await store.load(sessionId)).status).toBe('local');
  });
});

describe('HistoryStore strict reads', () => {
  it('reports corrupt and unknown-field files as unreadable without changing them', async () => {
    const fx = await makeFixture();
    const store = fx.store();

    await fx.writeHeaderRaw('corrupt-header', '{"schemaVersion":1,');
    const corruptHeaderBefore = await fs.readFile(fx.headerPath('corrupt-header'), 'utf8');
    expect(await store.load('corrupt-header')).toEqual({ status: 'unreadable', code: 'HISTORY_CORRUPT' });
    expect(await fs.readFile(fx.headerPath('corrupt-header'), 'utf8')).toBe(corruptHeaderBefore);
    await store.openSession('corrupt-header');
    await store.prune();
    expect(await fs.readFile(fx.headerPath('corrupt-header'), 'utf8')).toBe(corruptHeaderBefore);
    expect(await store.describe(['corrupt-header'])).toEqual([]);

    const unknownHeader = { ...fx.header('unknown-field'), unexpected: true };
    await fx.writeHeaderRaw('unknown-field', unknownHeader);
    const unknownHeaderBefore = await fs.readFile(fx.headerPath('unknown-field'), 'utf8');
    expect(await store.load('unknown-field')).toEqual({ status: 'unreadable', code: 'HISTORY_CORRUPT' });
    await store.openSession('unknown-field');
    await store.prune();
    expect(await fs.readFile(fx.headerPath('unknown-field'), 'utf8')).toBe(unknownHeaderBefore);

    await store.openSession('corrupt-turn');
    await store.recordTurn(simpleTurn('turn-a', T0, 'original'));
    await fs.writeFile(fx.turnPath('corrupt-turn', 'turn-a'), '{broken', 'utf8');
    const corruptTurnBefore = await fs.readFile(fx.turnPath('corrupt-turn', 'turn-a'), 'utf8');
    expect(await store.load('corrupt-turn')).toEqual({ status: 'unreadable', code: 'HISTORY_CORRUPT' });
    await store.recordTurn(simpleTurn('turn-a', T0 + MINUTE, 'replacement'));
    await store.prune();
    expect(await fs.readFile(fx.turnPath('corrupt-turn', 'turn-a'), 'utf8')).toBe(corruptTurnBefore);
    expect(await fx.listTurnFiles('corrupt-turn')).toEqual(['turn-a.json']);

    await store.openSession('unknown-turn');
    await store.recordTurn(simpleTurn('turn-b', T0, 'original'));
    const parsedTurn = JSON.parse(await fs.readFile(fx.turnPath('unknown-turn', 'turn-b'), 'utf8')) as Record<string, unknown>;
    parsedTurn['unexpected'] = true;
    await fs.writeFile(fx.turnPath('unknown-turn', 'turn-b'), JSON.stringify(parsedTurn), 'utf8');
    const unknownTurnBefore = await fs.readFile(fx.turnPath('unknown-turn', 'turn-b'), 'utf8');
    expect(await store.load('unknown-turn')).toEqual({ status: 'unreadable', code: 'HISTORY_CORRUPT' });
    await store.recordTurn(simpleTurn('turn-b', T0 + MINUTE, 'replacement'));
    expect(await fs.readFile(fx.turnPath('unknown-turn', 'turn-b'), 'utf8')).toBe(unknownTurnBefore);

    await fx.writeTurnRaw('orphan', simpleTurn('turn-orphan', T0, 'orphan'));
    expect(await store.load('orphan')).toEqual({ status: 'unreadable', code: 'HISTORY_CORRUPT' });
    await store.openSession('orphan');
    await expect(fs.access(fx.headerPath('orphan'))).rejects.toThrow();
    expect(await fx.listTurnFiles('orphan')).toEqual(['turn-orphan.json']);
  });

  it('preserves newer schema versions read-only even when they are expired or oversized', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    await fx.writeHeaderRaw('newer-header', { schemaVersion: 2, sessionId: 'newer-header', future: { anything: true } });
    const newerHeaderBefore = await fs.readFile(fx.headerPath('newer-header'), 'utf8');
    expect(await store.load('newer-header')).toEqual({ status: 'unreadable', code: 'HISTORY_SCHEMA' });
    await store.openSession('newer-header');
    await store.prune();
    expect(await fs.readFile(fx.headerPath('newer-header'), 'utf8')).toBe(newerHeaderBefore);

    await store.openSession('newer-turn');
    await store.recordTurn(simpleTurn('turn-newer', T0, 'original'));
    const newerTurnRaw = JSON.stringify({ schemaVersion: 2, turnId: 'turn-newer', items: [] });
    await fs.writeFile(fx.turnPath('newer-turn', 'turn-newer'), newerTurnRaw, 'utf8');
    const headerBefore = await fs.readFile(fx.headerPath('newer-turn'), 'utf8');
    expect(await store.load('newer-turn')).toEqual({ status: 'unreadable', code: 'HISTORY_SCHEMA' });
    await store.recordTurn(simpleTurn('turn-newer', T0 + MINUTE, 'replacement'));
    await store.prune();
    expect(await fs.readFile(fx.turnPath('newer-turn', 'turn-newer'), 'utf8')).toBe(newerTurnRaw);
    expect(await fs.readFile(fx.headerPath('newer-turn'), 'utf8')).toBe(headerBefore);
    expect(await store.describe(['newer-header', 'newer-turn'])).toEqual([]);

    fx.clock.now = T0 + HISTORY_RETENTION_MS + DAY;
    await store.prune();
    expect(await fs.readFile(fx.headerPath('newer-header'), 'utf8')).toBe(newerHeaderBefore);
    expect(await fs.readFile(fx.turnPath('newer-turn', 'turn-newer'), 'utf8')).toBe(newerTurnRaw);
    expect(await fs.readFile(fx.headerPath('newer-turn'), 'utf8')).toBe(headerBefore);
  });

  it('rejects invalid turn payloads before any write and never logs payload content', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    await store.openSession('s');
    const invalid = {
      ...simpleTurn('turn-bad', T0, 'SECRET_MESSAGE'),
      extra: 'not allowed',
    } as unknown as HistoryTurn;
    await store.recordTurn(invalid);
    expect(await fx.listTurnFiles('s')).toEqual([]);
    expect(fx.events).toContain('HISTORY_SCHEMA');
    expect(fx.events.join('|')).not.toContain('SECRET_MESSAGE');

    await store.recordTurn(simpleTurn('turn-huge', T0, 'y'.repeat(65_537)));
    expect(await fx.listTurnFiles('s')).toEqual([]);
    expect(fx.events.every(code => /^HISTORY_[A-Z_]+$/.test(code))).toBe(true);
  });

  it('swallows logger failures so local history errors never escape', async () => {
    const fx = await makeFixture();
    const store = fx.store({
      logger: () => {
        throw new Error('logger failed');
      },
    });
    await fx.writeHeaderRaw('bad', '{');
    await expect(store.load('bad')).resolves.toEqual({ status: 'unreadable', code: 'HISTORY_CORRUPT' });
    await expect(store.prune()).resolves.toBeUndefined();
  });
});

describe('HistoryStore describe', () => {
  it('returns local titles and timestamps in input order without inventing missing data', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    fx.clock.now = T0;
    await store.openSession('first');
    await store.recordTurn(simpleTurn('turn-first', T0, '  first\nline  '));
    fx.clock.now = T0 + MINUTE;
    await store.openSession('long');
    await store.recordTurn(simpleTurn('turn-long', T0 + MINUTE, 'A'.repeat(300)));
    await fx.writeHeaderRaw('corrupt', '{broken');

    const summaries = await store.describe(['missing', 'first', 'corrupt', 'long']);
    expect(summaries).toEqual([
      { sessionId: 'first', title: 'first line', updatedAt: iso(T0), coverage: 'locally-contiguous' },
      { sessionId: 'long', title: `${'A'.repeat(199)}…`, updatedAt: iso(T0 + MINUTE), coverage: 'locally-contiguous' },
    ]);
    expect(summaries[1]?.title?.length).toBe(200);
  });

  it('caps description at 50 sessions and omits expired or unreadable records without deleting them', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    fx.clock.now = T0 - HISTORY_RETENTION_MS - DAY;
    await store.openSession('expired');
    fx.clock.now = T0;
    const ids: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      const id = `list-${String(index).padStart(2, '0')}`;
      ids.push(id);
      await store.openSession(id);
    }
    await fx.writeHeaderRaw(ids[25]!, '{broken');

    const summaries = await store.describe(['expired', ...ids, 'missing']);
    const expected = ids.slice(0, 49).filter(id => id !== ids[25]);
    expect(summaries).toHaveLength(48);
    expect(summaries.map(summary => summary.sessionId)).toEqual(expected);
    expect(summaries.every(summary => summary.title === undefined)).toBe(true);
    expect(summaries.every(summary => summary.updatedAt === iso(T0))).toBe(true);
    await expect(fs.access(fx.headerPath('expired'))).resolves.toBeUndefined();
    await expect(fs.access(fx.headerPath(ids[25]!))).resolves.toBeUndefined();
  });
});


describe('HistoryStore local metadata', () => {
  it('stores rename/pin separately from turns, preserves v1 schema and clears with workspace history', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    fx.clock.now = T0;
    await store.openSession('meta-session');
    await store.recordTurn(simpleTurn('turn-meta', T0, 'original title'));
    expect(await store.setMetadata('meta-session', { title: '  My renamed task  ' })).toBe(true);
    expect(await store.setMetadata('meta-session', { pinned: true })).toBe(true);
    expect(await store.setMetadata('meta-session', { title: '   ' })).toBe(true);
    const summary = (await store.describe(['meta-session']))[0];
    expect(summary).toMatchObject({ sessionId: 'meta-session', title: 'original title', pinned: true, coverage: 'locally-contiguous' });
    const header = await fx.readHeader('meta-session');
    expect(header).toMatchObject({ schemaVersion: 1, localCoverage: 'locally-contiguous' });
    expect((await store.load('meta-session')).status).toBe('local');
    expect(await store.setMetadata('meta-session', { title: 'Final name' })).toBe(true);
    expect((await store.describe(['meta-session']))[0]?.title).toBe('Final name');
    expect(await store.setMetadata('meta-session', { pinned: false })).toBe(true);
    expect((await store.describe(['meta-session']))[0]?.pinned).toBeUndefined();
    expect(await store.setMetadata('meta-session', { title: 'x\u0000bad' })).toBe(false);
    expect(await store.clearWorkspace()).toMatchObject({ status: 'cleared', deletedSessions: 1 });
    expect(await store.describe(['meta-session'])).toEqual([]);
  });

  it('ignores malformed metadata without hiding the local history record', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    fx.clock.now = T0;
    await store.openSession('meta-bad');
    await store.recordTurn(simpleTurn('turn-bad', T0, 'keep title'));
    await fs.writeFile(path.join(fx.sessionDir('meta-bad'), 'metadata.json'), '{not-json', 'utf8');
    expect(await store.describe(['meta-bad'])).toEqual([{
      sessionId: 'meta-bad', title: 'keep title', updatedAt: iso(T0), coverage: 'locally-contiguous',
    }]);
    expect((await store.load('meta-bad')).status).toBe('local');
  });
});

describe('HistoryStore pruning', () => {
  it('removes whole sessions whose last local update is at least 30 days old', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const oldId = 'old';
    fx.clock.now = T0;
    await store.openSession(oldId);
    await store.recordTurn(simpleTurn('turn-old', T0, 'old'));

    const future = T0 + HISTORY_RETENTION_MS + DAY;
    fx.clock.now = future;
    await store.openSession('fresh');
    await store.recordTurn(simpleTurn('turn-fresh', future, 'fresh'));

    const extendedId = 'extended';
    fx.clock.now = T0;
    await store.openSession(extendedId);
    await fx.writeTurnRaw(extendedId, simpleTurn('turn-extended', future - DAY, 'recent turn'));
    fx.clock.now = future + MINUTE;
    await store.prune();

    await expect(fs.access(fx.sessionDir(oldId))).rejects.toThrow();
    expect(await store.load(oldId)).toEqual({ status: 'none' });
    expect((await store.load('fresh')).status).toBe('local');
    expect((await store.load(extendedId)).status).toBe('local');
    expect((await fx.readHeader('fresh')).localCoverage).toBe('locally-contiguous');
  });

  it('trims whole oldest turns when one session exceeds 8 MiB and marks prefix-unavailable', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const sessionId = 'big';
    fx.clock.now = T0;
    await store.openSession(sessionId);
    await fx.writeTurnRaw(sessionId, largeAssistantTurn('turn-1', T0 + MINUTE, 48));
    await fx.writeTurnRaw(sessionId, largeAssistantTurn('turn-2', T0 + 2 * MINUTE, 48));
    await fx.writeTurnRaw(sessionId, largeAssistantTurn('turn-3', T0 + 3 * MINUTE, 48));
    fx.clock.now = T0 + 4 * MINUTE;
    await store.prune();

    expect((await fx.readHeader(sessionId)).localCoverage).toBe('prefix-unavailable');
    expect(await fx.listTurnFiles(sessionId)).toEqual(['turn-2.json', 'turn-3.json']);
    const loaded = await store.load(sessionId);
    expect(loaded.status).toBe('local');
    if (loaded.status === 'local') {
      expect(loaded.coverage).toBe('prefix-unavailable');
      expect(loaded.turns.map(turn => turn.turnId)).toEqual(['turn-2', 'turn-3']);
      expect(loaded.turns[0]?.items).toHaveLength(48);
    }
    expect(await store.describe([sessionId])).toEqual([{
      sessionId,
      updatedAt: iso(T0 + 3 * MINUTE),
      coverage: 'prefix-unavailable',
    }]);
    const sizes = await Promise.all([
      fs.stat(fx.headerPath(sessionId)),
      fs.stat(fx.turnPath(sessionId, 'turn-2')),
      fs.stat(fx.turnPath(sessionId, 'turn-3')),
    ]);
    expect(sizes.reduce((sum, stat) => sum + stat.size, 0)).toBeLessThanOrEqual(MAX_HISTORY_SESSION_BYTES);
  });

  it('makes room for a newly recorded turn before writing it when the session would exceed 8 MiB', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const sessionId = 'rollover';
    fx.clock.now = T0;
    await store.openSession(sessionId);
    await fx.writeTurnRaw(sessionId, largeAssistantTurn('turn-1', T0 + MINUTE, 48));
    await fx.writeTurnRaw(sessionId, largeAssistantTurn('turn-2', T0 + 2 * MINUTE, 48));
    await store.recordTurn(largeAssistantTurn('turn-3', T0 + 3 * MINUTE, 48));

    expect((await fx.readHeader(sessionId)).localCoverage).toBe('prefix-unavailable');
    expect(await fx.listTurnFiles(sessionId)).toEqual(['turn-2.json', 'turn-3.json']);
    const loaded = await store.load(sessionId);
    expect(loaded.status).toBe('local');
    if (loaded.status === 'local') {
      expect(loaded.coverage).toBe('prefix-unavailable');
      expect(loaded.turns.map(turn => turn.turnId)).toEqual(['turn-2', 'turn-3']);
    }
    const sizes = await Promise.all([
      fs.stat(fx.headerPath(sessionId)),
      fs.stat(fx.turnPath(sessionId, 'turn-2')),
      fs.stat(fx.turnPath(sessionId, 'turn-3')),
    ]);
    expect(sizes.reduce((sum, stat) => sum + stat.size, 0)).toBeLessThanOrEqual(MAX_HISTORY_SESSION_BYTES);
  });

  it('keeps at most 50 sessions per workspace by deleting the oldest whole sessions', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const ids: string[] = [];
    for (let index = 0; index < 52; index += 1) {
      const id = `session-${String(index).padStart(2, '0')}`;
      const at = T0 + index * MINUTE;
      fx.clock.now = at;
      await store.openSession(id);
      await store.recordTurn(simpleTurn(`turn-${index}`, at, `message ${index}`));
      ids.push(id);
    }
    fx.clock.now = T0 + 60 * MINUTE;
    await store.prune();
    const entry = fx.keys('probe');
    const sessionsDir = path.join(
      fx.storage, 'history', 'v1', 'workspaces', entry.workspaceKey,
      'sources', entry.sourceKey, 'sessions',
    );
    const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
    expect(entries.filter(item => item.isDirectory())).toHaveLength(MAX_HISTORY_WORKSPACE_SESSIONS);
    expect(await store.load(ids[0]!)).toEqual({ status: 'none' });
    expect(await store.load(ids[1]!)).toEqual({ status: 'none' });
    expect((await store.load(ids[2]!)).status).toBe('local');
    expect((await store.load(ids[51]!)).status).toBe('local');
  });

  it('keeps the workspace under 50 MiB by deleting the oldest complete sessions', async () => {
    const fx = await makeFixture();
    const store = fx.store();
    const ids: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const id = `byte-${index}`;
      const at = T0 + index * MINUTE;
      fx.clock.now = at;
      await store.openSession(id);
      await fx.writeTurnRaw(id, largeAssistantTurn(`turn-${index}-a`, at + 1000, 48));
      await fx.writeTurnRaw(id, largeAssistantTurn(`turn-${index}-b`, at + 2000, 48));
      ids.push(id);
    }
    fx.clock.now = T0 + 10 * MINUTE;
    await store.prune();

    await expect(fs.access(fx.sessionDir(ids[0]!))).rejects.toThrow();
    const entry = fx.keys('probe');
    const sessionsDir = path.join(
      fx.storage, 'history', 'v1', 'workspaces', entry.workspaceKey,
      'sources', entry.sourceKey, 'sessions',
    );
    const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
    expect(entries.filter(item => item.isDirectory())).toHaveLength(8);
    for (const id of ids.slice(1)) {
      await expect(fs.access(fx.sessionDir(id))).resolves.toBeUndefined();
    }
    expect(MAX_HISTORY_WORKSPACE_BYTES).toBe(50 * 1024 * 1024);
  });
});

describe('HistoryStore clear and source isolation', () => {
  it('clears only this workspace and source history, reporting deleted sessions and turns', async () => {
    const fx = await makeFixture();
    const storeA = fx.store();
    const storeB = fx.store({ dshHome: fx.dshB });
    const otherWorkspace = fx.store({ workspaceRoot: fx.workspaceOther });
    const seed = async (store: HistoryStore) => {
      await store.openSession('s1');
      await store.recordTurn(simpleTurn('t1', T0, 'first'));
      await store.recordTurn(simpleTurn('t2', T0 + MINUTE, 'second'));
      await store.openSession('s2');
      await store.recordTurn(simpleTurn('t3', T0 + 2 * MINUTE, 'third'));
    };
    await seed(storeA);
    await seed(storeB);
    await seed(otherWorkspace);

    const checkpoint = path.join(fx.storage, 'checkpoints', 'ws', 'turn-1', 'manifest.json');
    await fs.mkdir(path.dirname(checkpoint), { recursive: true });
    await fs.writeFile(checkpoint, 'P3_SNAPSHOT', 'utf8');
    const dshSession = path.join(fx.dshA, 'sessions', 's1.json');
    await fs.mkdir(path.dirname(dshSession), { recursive: true });
    await fs.writeFile(dshSession, 'DSH_SESSION_LOG', 'utf8');
    await fx.writeHeaderRaw('broken', '{broken');

    expect(await storeA.clearWorkspace()).toEqual({
      status: 'cleared', deletedSessions: 3, deletedTurns: 3,
    });
    expect(await fs.readFile(checkpoint, 'utf8')).toBe('P3_SNAPSHOT');
    expect(await fs.readFile(dshSession, 'utf8')).toBe('DSH_SESSION_LOG');
    expect(await storeA.load('s1')).toEqual({ status: 'none' });
    expect(await storeA.load('broken')).toEqual({ status: 'none' });
    expect(await storeA.describe(['s1', 's2'])).toEqual([]);
    expect((await storeB.load('s1')).status).toBe('local');
    expect((await otherWorkspace.load('s1')).status).toBe('local');
    expect(await storeA.clearWorkspace()).toEqual({
      status: 'cleared', deletedSessions: 0, deletedTurns: 0,
    });
  });

  it('separates records from two effective DSH homes for the same workspace and session id', async () => {
    const fx = await makeFixture();
    const storeA = fx.store();
    const storeB = fx.store({ dshHome: fx.dshB });
    await storeA.openSession('shared');
    await storeA.recordTurn(simpleTurn('turn-shared', T0, 'home-a'));
    await storeB.openSession('shared');
    await storeB.recordTurn(simpleTurn('turn-shared', T0, 'home-b'));
    expect(fx.sessionDir('shared', fx.dshA)).not.toBe(fx.sessionDir('shared', fx.dshB));

    const loadedA = await storeA.load('shared');
    const loadedB = await storeB.load('shared');
    expect(loadedA.status).toBe('local');
    expect(loadedB.status).toBe('local');
    if (loadedA.status === 'local' && loadedB.status === 'local') {
      expect(loadedA.turns[0]?.items[0]).toMatchObject({ type: 'user', text: 'home-a' });
      expect(loadedB.turns[0]?.items[0]).toMatchObject({ type: 'user', text: 'home-b' });
    }
    await storeA.clearWorkspace();
    expect((await storeB.load('shared')).status).toBe('local');
  });

  it('fails closed when storage is absent and never throws when the workspace is unavailable', async () => {
    const fx = await makeFixture();
    const disabled = fx.store({ storageRoot: undefined });
    expect(disabled.enabled).toBe(false);
    await expect(disabled.openSession('s')).resolves.toBeUndefined();
    await expect(disabled.recordTurn(simpleTurn('turn-1', T0, 'hello'))).resolves.toBeUndefined();
    expect(await disabled.load('s')).toEqual({ status: 'none' });
    expect(await disabled.describe(['s'])).toEqual([]);
    await expect(disabled.prune()).resolves.toBeUndefined();
    expect(await disabled.clearWorkspace()).toEqual({ status: 'failed', code: 'HISTORY_DISABLED' });
    await expect(fs.access(path.join(fx.storage, 'history'))).rejects.toThrow();

    expect(fx.store({ storageRoot: '   ' }).enabled).toBe(false);

    const missingWorkspace = fx.store({ workspaceRoot: path.join(fx.root, 'no-such-workspace') });
    expect(await missingWorkspace.load('s')).toEqual({ status: 'unreadable', code: 'HISTORY_IO' });
    expect(await missingWorkspace.describe(['s'])).toEqual([]);
    expect(await missingWorkspace.clearWorkspace()).toEqual({ status: 'failed', code: 'HISTORY_IO' });
    await expect(missingWorkspace.openSession('s')).resolves.toBeUndefined();
    await expect(missingWorkspace.recordTurn(simpleTurn('turn-1', T0, 'hello'), 's')).resolves.toBeUndefined();
    await expect(missingWorkspace.prune()).resolves.toBeUndefined();
    await expect(fs.access(path.join(fx.storage, 'history'))).rejects.toThrow();
  });
});
