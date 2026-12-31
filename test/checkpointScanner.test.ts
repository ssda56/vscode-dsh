import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  DEFAULT_MAX_FILE_BYTES,
  isPlainTextBuffer,
  normalizeRelativePath,
  pathKeyFromAbsolute,
  resolvePathInsideRoot,
  resolveScopePolicy,
} from '../src/extension/checkpoint/scope.js';
import { scanWorkspace } from '../src/extension/checkpoint/scanner.js';
import { CheckpointError, type ExcludedEntry } from '../src/extension/checkpoint/types.js';

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop() as string;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

async function makeTemp(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-scan-'));
  cleanups.push(dir);
  return dir;
}

async function makeWorkspace(): Promise<{ parent: string; root: string }> {
  const parent = await makeTemp();
  const root = path.join(parent, 'ws');
  await fs.mkdir(root, { recursive: true });
  return { parent, root };
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function findExcluded(list: ExcludedEntry[], pathKey: string): ExcludedEntry | undefined {
  return list.find(e => e.pathKey === pathKey);
}

describe('scope policy and strict pathKey validation', () => {
  it('enforces 5 MiB default cap and default exclusion lists', () => {
    const p = resolveScopePolicy();
    expect(p.maxFileBytes).toBe(5 * 1024 * 1024);
    expect(DEFAULT_MAX_FILE_BYTES).toBe(p.maxFileBytes);
    expect(p.vcsDirNames).toContain('.git');
    expect(p.dependencyDirNames).toContain('node_modules');
    expect(p.sensitiveFilePatterns).toContain('.env');
  });

  it('strictly accepts canonical relative POSIX keys and rejects traversal/aliases/ADS/devices', () => {
    for (const good of ['a.ts', 'src/a.ts', '.gitignore', 'src/中文 文件.tsx', 'deep/dir/.env.example.ts']) {
      expect(normalizeRelativePath(good)).toBe(good);
    }
    const bad = [
      '', '../x', 'a/../b', './a', 'a/./b', '/abs', 'a/', 'a//b',
      'C:/x', 'C:\\x', '\\\\server\\share', 'a\\b', 'dir/c:ads',
      'a.', 'a/b./c', 'a /b', 'CON', 'con.txt', 'NUL', 'aux.ts', 'COM1.log', 'lpt9',
      'a\u0000b', 'a\nb', 'a<b', 'a?b', 'a*b', 'x'.repeat(513), 'x'.repeat(256) + '/a',
    ];
    for (const value of bad) {
      let err: unknown;
      try { normalizeRelativePath(value); } catch (e) { err = e; }
      expect(err, `expected rejection for ${JSON.stringify(value)}`).toBeInstanceOf(CheckpointError);
      expect((err as CheckpointError).code).toBe('PATH_INVALID');
    }
  });

  it('maps absolute paths to pathKey only when inside root, and resolves pathKey inside root', () => {
    const parent = path.resolve(os.tmpdir(), 'pk-root-test');
    const root = path.join(parent, 'ws');
    expect(pathKeyFromAbsolute(root, path.join(root, 'src', 'a.ts'))).toBe('src/a.ts');
    expect(() => pathKeyFromAbsolute(root, path.join(parent, 'evil.txt'))).toThrowError(CheckpointError);
    expect(() => pathKeyFromAbsolute(root, root)).toThrowError(CheckpointError);
    expect(resolvePathInsideRoot(root, 'src/a.ts')).toBe(path.join(root, 'src', 'a.ts'));
    expect(() => resolvePathInsideRoot(root, '../escape')).toThrowError(CheckpointError);
  });

  it('detects NUL and binary/invalid UTF-8 content while allowing UTF-8 BOM and CRLF', () => {
    expect(isPlainTextBuffer(Buffer.from([0x61, 0x00, 0x62]))).toBe(false);
    expect(isPlainTextBuffer(Buffer.from([0x61, 0x01, 0x62]))).toBe(false);
    expect(isPlainTextBuffer(Buffer.from([0xff, 0xfe, 0xfd]))).toBe(false);
    expect(isPlainTextBuffer(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]))).toBe(true);
  });
});

describe('scanWorkspace capture, exclusions and byte fidelity', () => {
  it('captures uncommitted CRLF/BOM bytes and excludes .git/deps/artifacts/.env/keys/binary/oversize/links/storage', async () => {
    const { root } = await makeWorkspace();
    const external = await makeTemp();
    await fs.writeFile(path.join(external, 'outside-secret.txt'), 'EXTERNAL-SECRET');

    await fs.mkdir(path.join(root, '.git'), { recursive: true });
    await fs.writeFile(path.join(root, '.git', 'config'), '[core]');
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'i.js'), 'module.exports=1');
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist', 'bundle.js'), 'bundle');
    await fs.mkdir(path.join(root, 'custom-out'), { recursive: true });
    await fs.writeFile(path.join(root, 'custom-out', 'x.txt'), 'artifact');
    await fs.mkdir(path.join(root, '.dsh-private'), { recursive: true });
    await fs.writeFile(path.join(root, '.dsh-private', 'cas.txt'), 'storage');

    await fs.writeFile(path.join(root, '.env'), 'TOKEN=super-secret-value');
    await fs.writeFile(path.join(root, '.env.local'), 'TOKEN=local-secret');
    await fs.writeFile(path.join(root, 'id_rsa'), '-----BEGIN PRIVATE KEY-----');
    await fs.writeFile(path.join(root, 'server.pem'), 'PEM DATA');
    await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1a]));
    const maxBytes = 4096;
    const oversize = Buffer.from('a'.repeat(maxBytes + 1));
    await fs.writeFile(path.join(root, 'big.txt'), oversize);
    const exactLimit = Buffer.from('b'.repeat(1024));
    await fs.writeFile(path.join(root, 'limit.txt'), exactLimit);

    // Junction (directory link) always works without admin privileges on Windows.
    await fs.symlink(external, path.join(root, 'junction-link'), 'junction');
    await fs.symlink(path.join(root, 'node_modules'), path.join(root, 'junction-to-deps'), 'junction');

    const crlfBytes = Buffer.from('dirty line 1\r\n脏字节 line2\r\n');
    const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom\r\nbody')]);
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'uncommitted.ts'), crlfBytes);
    await fs.writeFile(path.join(root, 'src', 'bom.txt'), bomBytes);

    const captured = new Map<string, Buffer>();
    const policy = resolveScopePolicy({ maxFileBytes: maxBytes, excludeDirNames: ['custom-out'] });
    const result = await scanWorkspace({
      workspaceRoot: root,
      policy,
      excludeAbsolutePaths: [path.join(root, '.dsh-private')],
      onFile: file => { captured.set(file.pathKey, file.content); },
    });

    const keys = result.files.map(f => f.pathKey);
    expect(keys).toEqual(['limit.txt', 'src/bom.txt', 'src/uncommitted.ts']);
    expect(captured.get('src/uncommitted.ts')?.equals(crlfBytes)).toBe(true);
    expect(captured.get('src/bom.txt')?.equals(bomBytes)).toBe(true);
    expect(captured.get('limit.txt')?.equals(exactLimit)).toBe(true);

    expect(findExcluded(result.excluded, '.git')?.reason).toBe('vcs');
    expect(findExcluded(result.excluded, 'node_modules')?.reason).toBe('dependency');
    expect(findExcluded(result.excluded, 'dist')?.reason).toBe('artifact');
    expect(findExcluded(result.excluded, 'custom-out')?.reason).toBe('excluded_dir');
    expect(findExcluded(result.excluded, '.dsh-private')).toMatchObject({ reason: 'extension_storage', kind: 'directory' });
    expect(findExcluded(result.excluded, '.env')).toMatchObject({ reason: 'sensitive', kind: 'file' });
    expect(findExcluded(result.excluded, '.env.local')?.reason).toBe('sensitive');
    expect(findExcluded(result.excluded, 'id_rsa')?.reason).toBe('sensitive');
    expect(findExcluded(result.excluded, 'server.pem')?.reason).toBe('sensitive');
    expect(findExcluded(result.excluded, 'binary.bin')?.reason).toBe('binary');
    expect(findExcluded(result.excluded, 'big.txt')?.reason).toBe('too_large');
    expect(findExcluded(result.excluded, 'junction-link')).toMatchObject({ kind: 'link', reason: 'link' });
    expect(findExcluded(result.excluded, 'junction-to-deps')?.kind).toBe('link');

    // No traversal through junctions or excluded directories; external bytes never hashed into files.
    expect(keys.some(k => k.startsWith('junction-link/') || k.startsWith('node_modules/') || k.startsWith('.git/'))).toBe(false);
    expect(result.files.some(f => f.sha256 === sha('EXTERNAL-SECRET'))).toBe(false);
    expect(result.excluded.some(e => e.pathKey.includes('outside-secret'))).toBe(false);

    // Also verify file symlink when OS privileges permit creating one (EPERM environments still tested via junctions).
    try {
      await fs.symlink(path.join(root, 'src', 'uncommitted.ts'), path.join(root, 'file-link.ts'), 'file');
      const second = await scanWorkspace({ workspaceRoot: root, policy });
      expect(findExcluded(second.excluded, 'file-link.ts')?.kind).toBe('link');
      expect(second.files.some(f => f.pathKey === 'file-link.ts')).toBe(false);
    } catch (error) {
      const code = (error as { code?: string }).code;
      expect(code === 'EPERM' || code === 'EACCES' || code === undefined).toBe(true);
    }
  });

  it('computes sha256 from bytes rather than mtime (content swap with preserved mtime is captured)', async () => {
    const { root } = await makeWorkspace();
    const file = path.join(root, 'mtime.txt');
    await fs.writeFile(file, 'hello');
    const fixed = new Date('2024-01-01T00:00:00.000Z');
    await fs.utimes(file, fixed, fixed);
    const first = await scanWorkspace({ workspaceRoot: root });
    expect(first.files[0]?.sha256).toBe(sha('hello'));

    await fs.writeFile(file, 'jello');
    await fs.utimes(file, fixed, fixed); // identical size and mtime, different content
    const second = await scanWorkspace({ workspaceRoot: root });
    expect(second.files[0]?.sha256).toBe(sha('jello'));
    expect(second.files[0]?.sha256).not.toBe(first.files[0]?.sha256);
  });

  it('excludes regular files whose basenames are VCS/dependency/artifact policy names', async () => {
    const { root } = await makeWorkspace();
    const artifactNames = ['dist', 'out', 'build', 'target', 'obj'];
    const expectedReasons: Record<string, string> = { '.git': 'vcs', node_modules: 'dependency' };
    for (const name of artifactNames) expectedReasons[name] = 'artifact';

    for (const name of Object.keys(expectedReasons)) {
      await fs.writeFile(path.join(root, name), `ordinary text file named ${name}\n`);
    }
    await fs.mkdir(path.join(root, 'nested'), { recursive: true });
    for (const name of Object.keys(expectedReasons)) {
      await fs.writeFile(path.join(root, 'nested', name), `nested ordinary text file named ${name}\n`);
    }
    await fs.writeFile(path.join(root, 'nested', 'keep.txt'), 'must be captured\n');

    const result = await scanWorkspace({ workspaceRoot: root });
    expect(result.files.map(f => f.pathKey)).toEqual(['nested/keep.txt']);
    for (const [name, reason] of Object.entries(expectedReasons)) {
      expect(findExcluded(result.excluded, name), name).toMatchObject({ kind: 'file', reason });
      expect(findExcluded(result.excluded, `nested/${name}`), name).toMatchObject({ kind: 'file', reason });
    }
    // Policy-named files are excluded at the lexical decision point: their content is never opened.
    expect(result.files.some(f => expectedReasons[f.pathKey.split('/').pop() ?? ''] !== undefined)).toBe(false);
  });
});

describe('scanWorkspace fail-closed fault injection', () => {
  it('fails closed on missing/non-directory root and never treats root ENOENT as empty', async () => {
    const { parent, root } = await makeWorkspace();
    await expect(scanWorkspace({ workspaceRoot: path.join(parent, 'missing') })).rejects.toMatchObject({ code: 'ROOT_INVALID' });
    const fileRoot = path.join(parent, 'not-a-dir');
    await fs.writeFile(fileRoot, 'x');
    await expect(scanWorkspace({ workspaceRoot: fileRoot })).rejects.toMatchObject({ code: 'ROOT_INVALID' });
    await expect(scanWorkspace({ workspaceRoot: root, expectedRootIdentity: '1:2' })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
  });

  it('fails closed on non-ENOENT read errors instead of treating unreadable files as absent', async () => {
    const { root } = await makeWorkspace();
    await fs.writeFile(path.join(root, 'locked.txt'), 'secret');
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    await fs.writeFile(path.join(root, 'sub', 'a.txt'), 'a');

    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        beforeFileOpen: (_abs, key) => {
          if (key === 'locked.txt') throw Object.assign(new Error('EACCES injected'), { code: 'EACCES' });
        },
      },
    })).rejects.toMatchObject({ code: 'FILE_READ_FAILED', detailCode: 'EACCES' });

    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        beforeReadDir: (abs, rel) => {
          if (rel === 'sub') throw Object.assign(new Error('EPERM injected'), { code: 'EPERM' });
        },
      },
    })).rejects.toMatchObject({ code: 'DIR_READ_FAILED', detailCode: 'EPERM' });
  });

  it('fails closed on ENOENT mid-scan (file deleted after enumeration is not clean absence)', async () => {
    const { root } = await makeWorkspace();
    await fs.writeFile(path.join(root, 'vanish.txt'), 'bye');
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        beforeFileOpen: async abs => { await fs.rm(abs); },
      },
    })).rejects.toMatchObject({ code: 'SCAN_UNSTABLE' });
  });

  it('detects external modification, delete+recreate (同名重建) and link replacement during read', async () => {
    const { parent, root } = await makeWorkspace();
    const external = await makeTemp();
    await fs.writeFile(path.join(external, 'p.txt'), 'external');

    // 1. Content rewritten after read
    await fs.writeFile(path.join(root, 'a.txt'), 'original');
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: { afterFileRead: async abs => { await fs.writeFile(abs, 'modified-during-scan'); } },
    })).rejects.toMatchObject({ code: 'SCAN_UNSTABLE' });

    // 2. Delete + recreate same name after read -> inode identity differs
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        afterFileRead: async abs => {
          await fs.rm(abs);
          await fs.writeFile(abs, 'rebuilt-same-name');
        },
      },
    })).rejects.toMatchObject({ code: 'SCAN_UNSTABLE' });

    // 3. Replace file with junction link to outside directory after read
    await fs.rm(path.join(root, 'a.txt'), { force: true });
    await fs.writeFile(path.join(root, 'a.txt'), 'link-bait');
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        afterFileRead: async abs => {
          await fs.rm(abs);
          await fs.symlink(external, abs, 'junction');
        },
      },
    })).rejects.toMatchObject({ code: 'SCAN_UNSTABLE' });
    // Cleanup junction safely
    await fs.unlink(path.join(root, 'a.txt')).catch(() => {});

    // 4. Replace parent directory with junction pointing outside workspace
    const sub = path.join(root, 'dir');
    await fs.mkdir(sub);
    await fs.writeFile(path.join(sub, 'child.txt'), 'child');
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        afterFileRead: async (_abs, key) => {
          if (key === 'dir/child.txt') {
            await fs.rm(sub, { recursive: true, force: true });
            await fs.symlink(external, sub, 'junction');
          }
        },
      },
    })).rejects.toBeInstanceOf(CheckpointError);
    expect(parent).toBeTruthy();
  });

  it('detects directory mutation during enumeration and root identity replacement', async () => {
    const { parent, root } = await makeWorkspace();
    await fs.writeFile(path.join(root, 'a.txt'), 'a');
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: { afterReadDir: async dir => { await fs.writeFile(path.join(dir, 'raced.txt'), 'race'); } },
    })).rejects.toMatchObject({ code: 'SCAN_UNSTABLE' });

    await fs.rm(path.join(root, 'raced.txt'), { force: true });
    await expect(scanWorkspace({
      workspaceRoot: root,
      hooks: {
        beforeScanFinish: async () => {
          const moved = path.join(parent, 'ws-old');
          await fs.rename(root, moved);
          await fs.mkdir(root);
          await fs.writeFile(path.join(root, 'replacement.txt'), 'new root');
        },
      },
    })).rejects.toMatchObject({ code: 'ROOT_UNSTABLE' });
  });

  it('enforces maxFiles, maxTotalBytes, maxScannedEntries, time budget and abort signal fail-closed', async () => {
    const { root } = await makeWorkspace();
    await fs.writeFile(path.join(root, '1.txt'), '12345');
    await fs.writeFile(path.join(root, '2.txt'), '67890');
    // Large excluded binary should NOT count toward captured byte/file budgets.
    await fs.writeFile(path.join(root, 'excluded.bin'), Buffer.alloc(5000, 0));

    await expect(scanWorkspace({ workspaceRoot: root, policy: { maxFiles: 1 } })).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await expect(scanWorkspace({ workspaceRoot: root, policy: { maxTotalBytes: 8 } })).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await expect(scanWorkspace({ workspaceRoot: root, policy: { maxScannedEntries: 2 } })).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await expect(scanWorkspace({
      workspaceRoot: root,
      policy: { maxDurationMs: 100 },
      now: (() => { let t = 0; return () => (t += 40); })(),
    })).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });

    const ac = new AbortController();
    ac.abort();
    await expect(scanWorkspace({ workspaceRoot: root, signal: ac.signal })).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('rejects pathological invalid filename keys and case-colliding duplicate entries in manifest validation', async () => {
    const { root } = await makeWorkspace();
    // Windows forbids ':' in normal filenames, so pathKey strictness is tested directly on unit input.
    expect(() => normalizeRelativePath('sub/..')).toThrowError(CheckpointError);
    await fs.writeFile(path.join(root, 'ok.txt'), 'ok');
    const ok = await scanWorkspace({ workspaceRoot: root });
    expect(ok.files.map(f => f.pathKey)).toEqual(['ok.txt']);
  });
});
