import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  createCheckpointStore,
  type CheckpointStore,
} from '../src/extension/checkpoint/store.js';
import { canonicalJson } from '../src/extension/checkpoint/scope.js';

const cleanups: string[] = [];

export async function cleanupCheckpointStoreFixtures(): Promise<void> {
  while (cleanups.length) {
    const dir = cleanups.pop() as string;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }).catch(() => {});
  }
}

export async function makeFixture(): Promise<{ parent: string; ws: string; storage: string; store: CheckpointStore }> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-store-'));
  cleanups.push(parent);
  const ws = path.join(parent, 'ws');
  const storage = path.join(parent, 'private-storage');
  await fs.mkdir(ws, { recursive: true });
  const store = createCheckpointStore({ rootDir: storage });
  return { parent, ws, storage, store };
}

export const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

export function makeRaceGate(expected: number): { wait: () => Promise<void> } {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  return {
    async wait(): Promise<void> {
      arrived++;
      if (arrived === expected) release();
      await open;
    },
  };
}

export function reseal<T extends { digest: string }>(manifest: T): T {
  const body = { ...(manifest as unknown as Record<string, unknown>) };
  delete body.digest;
  return { ...(body as unknown as T), digest: sha(canonicalJson(body)) };
}

export async function listFilesRecursive(dir: string): Promise<string[]> {
  let out: string[] = [];
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) out = out.concat(await listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}
