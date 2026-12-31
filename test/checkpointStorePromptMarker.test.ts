import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import fsSync, { existsSync } from 'node:fs';
import path from 'node:path';
import {
  CheckpointStore,
  PROMPT_STATE_FILE,
  PROMPT_STATE_MAX_BYTES,
  createCheckpointStore,
} from '../src/extension/checkpoint/store.js';
import {
  cleanupCheckpointStoreFixtures,
  makeFixture,
} from './checkpointStoreFixtures.js';

afterEach(cleanupCheckpointStoreFixtures);

describe('CheckpointStore strict Prompt dispatch marker', () => {
  function markerPath(storage: string, turnId: string): string {
    return path.join(storage, 'turns', turnId, PROMPT_STATE_FILE);
  }

  // White-box seam for storage-level init-vs-init races: createBaseline only lets the exclusive
  // baseline winner reach initialization, so the test invokes the private initializer directly.
  function initializeMarker(store: CheckpointStore, turnId: string, dir: string, baselineDigest: string): void {
    const initialize = Reflect.get(store, 'initializePromptMarkerSync') as (
      this: CheckpointStore, turnId: string, dir: string, baselineDigest: string,
    ) => void;
    initialize.call(store, turnId, dir, baselineDigest);
  }

  it('commits a strict UNSENT marker with the sealed baseline and marks SENT atomically/idempotently', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-1';
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    const marker = markerPath(storage, turnId);
    const baselinePath = path.join(dir, 'baseline.json');
    const expected = { schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'UNSENT' };

    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toEqual(expected);
    expect(store.readPromptState(turnId)).toBe('UNSENT');
    const baselineBytes = await fs.readFile(baselinePath, 'utf8');
    const unsentBytes = await fs.readFile(marker, 'utf8');

    expect(store.markPromptSent(turnId)).toBeUndefined();
    expect(store.readPromptState(turnId)).toBe('SENT');
    const sentBytes = await fs.readFile(marker, 'utf8');
    expect(JSON.parse(sentBytes)).toEqual({ ...expected, state: 'SENT' });
    expect(await fs.readFile(baselinePath, 'utf8')).toBe(baselineBytes);
    expect((await store.loadBaseline(turnId)).digest).toBe(baseline.digest);
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);

    const sentStat = await fs.stat(marker);
    expect(store.markPromptSent(turnId)).toBeUndefined();
    expect(await fs.readFile(marker, 'utf8')).toBe(sentBytes);
    expect((await fs.stat(marker)).mtimeMs).toBe(sentStat.mtimeMs);

    const secondStore = createCheckpointStore({ rootDir: storage });
    expect(secondStore.readPromptState(turnId)).toBe('SENT');
    secondStore.markPromptSent(turnId);
    expect(store.readPromptState(turnId)).toBe('SENT');

    // Removing the marker from a valid sealed baseline is the explicit legacy state; an explicit
    // markPromptSent upgrades it conservatively, while discovery alone never writes it.
    await fs.rm(marker);
    expect(store.readPromptState(turnId)).toBe('LEGACY_UNKNOWN');
    expect(await fs.readFile(marker, 'utf8').catch(() => null)).toBeNull();
    store.markPromptSent(turnId);
    expect(store.readPromptState(turnId)).toBe('SENT');
    expect(await fs.readFile(baselinePath, 'utf8')).toBe(baselineBytes);

    await fs.rm(marker);
    await fs.writeFile(marker, unsentBytes);
    expect(store.readPromptState(turnId)).toBe('UNSENT');
    expect(await fs.readFile(marker, 'utf8')).toBe(unsentBytes);
  });

  async function expectBadMarker(store: CheckpointStore, turnId: string, marker: string, dir: string): Promise<void> {
    const before = await fs.lstat(marker).catch(() => null);
    const hadBytes = before !== null && before.isFile() && !before.isSymbolicLink();
    const beforeBytes = hadBytes ? await fs.readFile(marker) : null;
    expect(() => store.readPromptState(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    expect(() => store.markPromptSent(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    if (beforeBytes !== null) expect(await fs.readFile(marker)).toEqual(beforeBytes);
    if (beforeBytes === null) {
      const after = await fs.lstat(marker).catch(() => null);
      expect(after?.isFile() ?? false).toBe(false);
    }
    expect((await fs.readdir(dir)).some(name => name.endsWith('.tmp'))).toBe(false);
  }

  it('fails closed on malformed or unsafe markers and bad baselines without overwriting them', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-bad';
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    const marker = markerPath(storage, turnId);
    const baselinePath = path.join(dir, 'baseline.json');
    const originalText = await fs.readFile(marker, 'utf8');
    const original = JSON.parse(originalText) as Record<string, unknown>;
    const restoreMarker = async (): Promise<void> => {
      await fs.rm(marker, { recursive: true, force: true });
      await fs.writeFile(marker, originalText);
    };

    const invalidMarkers = [
      '{not-json',
      JSON.stringify({ ...original, turnId: 'other-turn' }),
      JSON.stringify({ ...original, baselineDigest: '0'.repeat(64) }),
      JSON.stringify({ ...original, state: 'LEGACY_UNKNOWN' }),
      JSON.stringify({ ...original, extra: true }),
      JSON.stringify({ ...original, schemaVersion: 2 }),
    ];
    for (const text of invalidMarkers) {
      await fs.writeFile(marker, text);
      await expectBadMarker(store, turnId, marker, dir);
      await restoreMarker();
      expect(store.readPromptState(turnId)).toBe('UNSENT');
    }

    await fs.writeFile(marker, Buffer.alloc(PROMPT_STATE_MAX_BYTES + 1, 0x20));
    await expectBadMarker(store, turnId, marker, dir);
    await restoreMarker();

    await fs.rm(marker);
    await fs.mkdir(marker);
    await expectBadMarker(store, turnId, marker, dir);
    await restoreMarker();

    await fs.rm(marker);
    let symlinkCreated = false;
    try {
      await fs.symlink(baselinePath, marker, 'file');
      symlinkCreated = true;
    } catch { /* Windows without symlink privilege: the non-regular directory case covers the safety check */ }
    if (symlinkCreated) {
      await expectBadMarker(store, turnId, marker, dir);
      await fs.unlink(marker);
    }
    await fs.writeFile(marker, originalText);

    // A tampered baseline must block markPromptSent before touching the still-UNSENT marker.
    const baselineBytes = await fs.readFile(baselinePath, 'utf8');
    const tampered = { ...JSON.parse(baselineBytes) as Record<string, unknown>, digest: '0'.repeat(64) };
    await fs.writeFile(baselinePath, JSON.stringify(tampered));
    expect(() => store.readPromptState(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    expect(() => store.markPromptSent(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toEqual(original);
    await fs.writeFile(baselinePath, baselineBytes);
    expect(store.readPromptState(turnId)).toBe('UNSENT');

    // No sealed baseline means no LEGACY_UNKNOWN is synthesized and no marker is promoted.
    await fs.rm(baselinePath);
    expect(() => store.readPromptState(turnId)).toThrowError(expect.objectContaining({ code: 'BASELINE_NOT_FOUND' }));
    expect(() => store.markPromptSent(turnId)).toThrowError(expect.objectContaining({ code: 'BASELINE_NOT_FOUND' }));
    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toEqual(original);
    await fs.writeFile(baselinePath, baselineBytes);

    expect((await store.loadBaseline(turnId)).digest).toBe(baseline.digest);
    store.markPromptSent(turnId);
    expect(store.readPromptState(turnId)).toBe('SENT');
  });

  it('throws on marker write failure and leaves a recognizable UNSENT/legacy state with no SENT or temp file', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-write-fail';
    await store.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    const marker = markerPath(storage, turnId);
    const unsentBytes = await fs.readFile(marker, 'utf8');

    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('simulated marker rename failure'), { code: 'EIO' });
    });
    let error: unknown;
    try {
      store.markPromptSent(turnId);
    } catch (caught) {
      error = caught;
    } finally {
      renameSpy.mockRestore();
    }
    expect(error).toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
    expect(store.readPromptState(turnId)).toBe('UNSENT');
    expect(await fs.readFile(marker, 'utf8')).toBe(unsentBytes);
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
    store.markPromptSent(turnId);
    expect(store.readPromptState(turnId)).toBe('SENT');

    // A failure while initializing a freshly sealed baseline is post-commit, never a fake SENT.
    const failTurn = 'prompt-init-fail';
    const initSpy = vi.spyOn(fsSync, 'linkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('simulated init marker link failure'), { code: 'EIO' });
    });
    let initError: unknown;
    try {
      await store.createBaseline({ workspaceRoot: ws, turnId: failTurn });
    } catch (caught) {
      initError = caught;
    } finally {
      initSpy.mockRestore();
    }
    expect(initError).toMatchObject({ code: 'STORAGE_WRITE_FAILED', committed: true });
    const failDir = path.join(storage, 'turns', failTurn);
    expect(existsSync(path.join(failDir, 'baseline.json'))).toBe(true);
    expect(existsSync(markerPath(storage, failTurn))).toBe(false);
    expect(store.readPromptState(failTurn)).toBe('LEGACY_UNKNOWN');
    expect((await fs.readdir(failDir)).sort()).toEqual(['baseline.json']);
    await expect(store.createBaseline({ workspaceRoot: ws, turnId: failTurn })).rejects.toMatchObject({ code: 'BASELINE_EXISTS' });
    expect(store.readPromptState(failTurn)).toBe('LEGACY_UNKNOWN');
  });

  it('keeps the old UNSENT marker and removes the temp when fsync fails before replacement', async () => {
    const { ws, store, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-fsync-fail';
    await store.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    const marker = markerPath(storage, turnId);
    const unsentBytes = await fs.readFile(marker, 'utf8');
    const fsyncSpy = vi.spyOn(fsSync, 'fsyncSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('simulated marker fsync failure'), { code: 'EIO' });
    });
    let error: unknown;
    try {
      store.markPromptSent(turnId);
    } catch (caught) {
      error = caught;
    } finally {
      fsyncSpy.mockRestore();
    }

    expect(error).toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
    expect(store.readPromptState(turnId)).toBe('UNSENT');
    expect(await fs.readFile(marker, 'utf8')).toBe(unsentBytes);
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });

  it('concurrent A/B reads and marks keep one valid marker state and no temp leftovers', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-concurrent';
    const storeA = createCheckpointStore({ rootDir: storage });
    const storeB = createCheckpointStore({ rootDir: storage });
    const baseline = await storeA.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    const marker = markerPath(storage, turnId);
    const observedStates: string[] = [];
    const observedRaw: string[] = [];

    const reader = (async () => {
      for (let i = 0; i < 30; i++) {
        observedStates.push(storeA.readPromptState(turnId));
        // Use the production synchronous read path: it closes its handle before returning, so
        // Windows rename-over-existing can proceed between JS turns without a held read lock.
        observedRaw.push(fsSync.readFileSync(marker, 'utf8'));
        await Promise.resolve();
      }
    })();
    const markA = (async () => {
      await Promise.resolve();
      storeA.markPromptSent(turnId);
      storeA.markPromptSent(turnId);
    })();
    const markB = (async () => {
      await Promise.resolve();
      storeB.markPromptSent(turnId);
      storeB.markPromptSent(turnId);
    })();
    await Promise.all([reader, markA, markB]);

    expect(observedStates).toHaveLength(30);
    expect(observedStates.every(state => state === 'UNSENT' || state === 'SENT')).toBe(true);
    expect(observedRaw.every(raw => {
      const parsed = JSON.parse(raw) as { state?: unknown };
      return parsed.state === 'UNSENT' || parsed.state === 'SENT';
    })).toBe(true);
    expect(storeA.readPromptState(turnId)).toBe('SENT');
    expect(storeB.readPromptState(turnId)).toBe('SENT');
    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toEqual({
      schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'SENT',
    });
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });

  it('preserves SENT published between the initializer read and its exclusive UNSENT create', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-init-vs-mark';
    const winner = createCheckpointStore({ rootDir: storage });
    const published: string[] = [];
    let interleaved = false;
    const store = createCheckpointStore({
      rootDir: storage,
      storeHooks: {
        beforePromptMarkerPublish(id, state) {
          if (id !== turnId) return;
          published.push(state);
          if (interleaved) return;
          interleaved = true;
          // The other window observes LEGACY_UNKNOWN, then publishes SENT while this initializer is
          // poised to create UNSENT. Initialization must not rename over the newer SENT marker.
          winner.markPromptSent(id);
        },
      },
    });
    const baseline = await store.createBaseline({ workspaceRoot: ws, turnId });

    expect(interleaved).toBe(true);
    expect(published).toEqual(['UNSENT']);
    expect(store.readPromptState(turnId)).toBe('SENT');
    expect(JSON.parse(await fs.readFile(markerPath(storage, turnId), 'utf8'))).toEqual({
      schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'SENT',
    });
    expect((await fs.readdir(path.join(storage, 'turns', turnId))).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });

  it('concurrent initializers converge on one valid UNSENT marker via exclusive create and strict re-read', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-init-vs-init';
    const setup = createCheckpointStore({ rootDir: storage });
    const baseline = await setup.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    await fs.rm(markerPath(storage, turnId));
    const second = createCheckpointStore({ rootDir: storage });
    const published: string[] = [];
    let interleaved = false;
    const first = createCheckpointStore({
      rootDir: storage,
      storeHooks: {
        beforePromptMarkerPublish(id, state) {
          if (id !== turnId) return;
          published.push(state);
          if (interleaved) return;
          interleaved = true;
          // The second initializer wins the exclusive create while the first is still poised to link.
          initializeMarker(second, id, dir, baseline.digest);
        },
      },
    });
    initializeMarker(first, turnId, dir, baseline.digest);

    expect(interleaved).toBe(true);
    expect(published).toEqual(['UNSENT']);
    expect(first.readPromptState(turnId)).toBe('UNSENT');
    expect(JSON.parse(await fs.readFile(markerPath(storage, turnId), 'utf8'))).toEqual({
      schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'UNSENT',
    });
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
    // Initializing against an existing valid marker is a strict no-op.
    initializeMarker(first, turnId, dir, baseline.digest);
    expect(published).toEqual(['UNSENT']);
  });

  it('lets a legacy mark converge to SENT when an initializer publishes UNSENT before its create', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-mark-vs-init';
    const setup = createCheckpointStore({ rootDir: storage });
    const baseline = await setup.createBaseline({ workspaceRoot: ws, turnId });
    const dir = path.join(storage, 'turns', turnId);
    await fs.rm(markerPath(storage, turnId));
    const initializer = createCheckpointStore({ rootDir: storage });
    const published: string[] = [];
    let interleaved = false;
    const marker = createCheckpointStore({
      rootDir: storage,
      storeHooks: {
        beforePromptMarkerPublish(id, state) {
          if (id !== turnId) return;
          published.push(state);
          if (interleaved) return;
          interleaved = true;
          // The initializer creates UNSENT while the legacy mark is poised to create SENT.
          initializeMarker(initializer, id, dir, baseline.digest);
        },
      },
    });
    marker.markPromptSent(turnId);

    expect(interleaved).toBe(true);
    // The first SENT create loses EEXIST to UNSENT; the retry strict-reads UNSENT and replaces it.
    expect(published).toEqual(['SENT', 'SENT']);
    expect(marker.readPromptState(turnId)).toBe('SENT');
    expect(JSON.parse(await fs.readFile(markerPath(storage, turnId), 'utf8'))).toEqual({
      schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'SENT',
    });
    expect((await fs.readdir(dir)).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });

  it('keeps SENT when another window marks it between the first mark validation and its replace', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-mark-vs-mark';
    const other = createCheckpointStore({ rootDir: storage });
    let interleaved = false;
    const first = createCheckpointStore({
      rootDir: storage,
      storeHooks: {
        beforePromptMarkerPublish(id, state) {
          if (id === turnId && state === 'SENT' && !interleaved) {
            interleaved = true;
            other.markPromptSent(id);
          }
        },
      },
    });
    const baseline = await first.createBaseline({ workspaceRoot: ws, turnId });
    first.markPromptSent(turnId);

    expect(interleaved).toBe(true);
    expect(first.readPromptState(turnId)).toBe('SENT');
    expect(other.readPromptState(turnId)).toBe('SENT');
    expect(JSON.parse(await fs.readFile(markerPath(storage, turnId), 'utf8'))).toEqual({
      schemaVersion: 1, turnId, baselineDigest: baseline.digest, state: 'SENT',
    });
    expect((await fs.readdir(path.join(storage, 'turns', turnId))).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });

  it('fails closed and preserves a corrupt marker that appears before the initializer exclusive create', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-init-bad-race';
    const marker = markerPath(storage, turnId);
    let corrupted = false;
    const store = createCheckpointStore({
      rootDir: storage,
      storeHooks: {
        beforePromptMarkerPublish(id, state) {
          if (id !== turnId || state !== 'UNSENT' || corrupted) return;
          corrupted = true;
          fsSync.writeFileSync(marker, '{corrupt');
        },
      },
    });
    let error: unknown;
    try {
      await store.createBaseline({ workspaceRoot: ws, turnId });
    } catch (caught) {
      error = caught;
    }

    expect(corrupted).toBe(true);
    expect(error).toMatchObject({ code: 'MANIFEST_INVALID', committed: true });
    expect(await fs.readFile(marker, 'utf8')).toBe('{corrupt');
    expect(existsSync(path.join(storage, 'turns', turnId, 'baseline.json'))).toBe(true);
    expect(() => store.readPromptState(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    expect(() => store.markPromptSent(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    expect((await fs.readdir(path.join(storage, 'turns', turnId))).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });

  it('fails closed and preserves a corrupt marker that appears before a validated UNSENT->SENT replace', async () => {
    const { ws, storage } = await makeFixture();
    await fs.writeFile(path.join(ws, 'a.txt'), 'before\n');
    const turnId = 'prompt-replace-bad-race';
    const setup = createCheckpointStore({ rootDir: storage });
    await setup.createBaseline({ workspaceRoot: ws, turnId });
    const marker = markerPath(storage, turnId);
    let corrupted = false;
    const store = createCheckpointStore({
      rootDir: storage,
      storeHooks: {
        beforePromptMarkerPublish(id, state) {
          if (id !== turnId || state !== 'SENT' || corrupted) return;
          corrupted = true;
          fsSync.writeFileSync(marker, '{corrupt');
        },
      },
    });

    expect(() => store.markPromptSent(turnId)).toThrowError(expect.objectContaining({ code: 'MANIFEST_INVALID' }));
    expect(corrupted).toBe(true);
    expect(await fs.readFile(marker, 'utf8')).toBe('{corrupt');
    expect((await fs.readdir(path.join(storage, 'turns', turnId))).sort()).toEqual(['baseline.json', PROMPT_STATE_FILE]);
  });
});
