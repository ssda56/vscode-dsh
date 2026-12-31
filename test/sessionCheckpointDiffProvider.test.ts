import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { CheckpointDiffProvider } from '../src/extension/checkpoint/diffProvider.js';

// The provider only needs vscode.Uri at runtime; the Extension Host integration suite exercises the real API.
vi.mock('vscode', () => {
  class MockUri {
    readonly scheme: string;
    readonly path: string;
    readonly query: string;
    readonly fragment: string;
    readonly authority: string;
    constructor(scheme: string, uriPath: string, query = '', fragment = '', authority = '') {
      this.scheme = scheme;
      this.path = uriPath;
      this.query = query;
      this.fragment = fragment;
      this.authority = authority;
    }
    static from(parts: { scheme: string; path?: string; query?: string; fragment?: string; authority?: string }): MockUri {
      return new MockUri(parts.scheme, parts.path ?? '', parts.query ?? '', parts.fragment ?? '', parts.authority ?? '');
    }
  }
  return { Uri: MockUri };
});

describe('CheckpointDiffProvider host-only frozen URI mapping', () => {
  const TURN = 'turn-1';
  const FILE_ID = 'a'.repeat(64);

  function makeProvider(
    read?: (turnId: string, fileId: string, side: 'before' | 'after') => Promise<string>,
    options: { onError?: (error: unknown) => void } = {},
  ) {
    const source = read ?? (async (_turnId: string, _fileId: string, side: 'before' | 'after') =>
      side === 'before' ? 'before\n' : 'after\n');
    const spy = vi.fn(source);
    let seq = 0;
    const provider = new CheckpointDiffProvider({ readDiffContent: spy }, {
      createToken: () => `host-token-${++seq}-` + 'x'.repeat(24),
      ...(options.onError ? { onError: options.onError } : {}),
    });
    return { provider, read: spy };
  }

  it('mints opaque random tokens that never embed identifiers and resolves only mapped sides', async () => {
    const provider = new CheckpointDiffProvider({ readDiffContent: async () => '' });
    const first = provider.issueDiffUris(TURN, FILE_ID);
    const second = provider.issueDiffUris(TURN, FILE_ID);
    for (const uri of [first.before, first.after, second.before, second.after]) {
      expect(uri.scheme).toBe(CheckpointDiffProvider.scheme);
      expect(uri.path).toMatch(/^\/[0-9a-f]{48}$/);
      expect(uri.path).not.toContain(TURN);
      expect(uri.path).not.toContain(FILE_ID);
    }
    expect(new Set([first.before.path, first.after.path, second.before.path, second.after.path]).size).toBe(4);
    provider.dispose();
  });

  it('reads only host-saved turnId/fileId/side mappings and rejects forged, extended and non-checkpoint URIs', async () => {
    const { provider, read } = makeProvider();
    const { before, after } = provider.issueDiffUris(TURN, FILE_ID);
    expect(before.path).not.toContain(TURN);
    expect(before.path).not.toContain(FILE_ID);
    expect(await provider.provideTextDocumentContent(before)).toBe('before\n');
    expect(await provider.provideTextDocumentContent(after)).toBe('after\n');
    expect(read.mock.calls[0]).toEqual([TURN, FILE_ID, 'before']);
    expect(read.mock.calls[1]).toEqual([TURN, FILE_ID, 'after']);

    // Unknown token, an active-disk-like file URI, or any extra URI component must never read content.
    const forged = vscode.Uri.from({ scheme: CheckpointDiffProvider.scheme, path: '/forged-token-0000000000' });
    expect(await provider.provideTextDocumentContent(forged)).toBe('');
    expect(await provider.provideTextDocumentContent(
      vscode.Uri.from({ scheme: 'file', path: '/workspace/src/a.ts' }))).toBe('');
    expect(await provider.provideTextDocumentContent(
      vscode.Uri.from({ scheme: CheckpointDiffProvider.scheme, path: before.path, query: 'force=true' }))).toBe('');
    expect(await provider.provideTextDocumentContent(
      vscode.Uri.from({ scheme: CheckpointDiffProvider.scheme, path: before.path, fragment: 'after' }))).toBe('');
    expect(await provider.provideTextDocumentContent(
      vscode.Uri.from({ scheme: CheckpointDiffProvider.scheme, path: before.path, authority: 'elsewhere' }))).toBe('');
    expect(read).toHaveBeenCalledTimes(2);

    // A missing frozen side is an empty document.
    const empty = makeProvider(async () => '');
    const emptyUris = empty.provider.issueDiffUris(TURN, FILE_ID);
    expect(await empty.provider.provideTextDocumentContent(emptyUris.before)).toBe('');
    provider.dispose();
    empty.provider.dispose();
  });

  it('revokes tokens on reissue, invalidation and dispose, and surfaces real source read errors', async () => {
    const { provider } = makeProvider();
    const first = provider.issueDiffUris(TURN, FILE_ID);
    const second = provider.issueDiffUris(TURN, FILE_ID);
    expect(second.before.path).not.toBe(first.before.path);
    expect(await provider.provideTextDocumentContent(first.before)).toBe('');
    expect(await provider.provideTextDocumentContent(first.after)).toBe('');
    expect(await provider.provideTextDocumentContent(second.after)).toBe('after\n');

    const changed: string[] = [];
    const subscription = provider.onDidChange(uri => changed.push(uri.path));
    provider.invalidate();
    expect(changed.sort()).toEqual([second.before.path, second.after.path].sort());
    expect(provider.liveMappingCount).toBe(0);
    expect(await provider.provideTextDocumentContent(second.before)).toBe('');
    expect(await provider.provideTextDocumentContent(second.after)).toBe('');
    const third = provider.issueDiffUris(TURN, FILE_ID);
    expect(await provider.provideTextDocumentContent(third.before)).toBe('before\n');
    subscription.dispose();

    provider.dispose();
    expect(provider.liveMappingCount).toBe(0);
    expect(await provider.provideTextDocumentContent(third.after)).toBe('');
    expect(() => provider.issueDiffUris(TURN, FILE_ID)).toThrow(/disposed/);
    provider.dispose();

    // An issued mapping whose CAS blob is missing/corrupt must reject (VS Code shows a read error),
    // never masquerade as a legitimate empty side; unknown tokens still resolve empty without reading.
    const errors: unknown[] = [];
    const failing = makeProvider(async () => { throw new Error('corrupt blob'); }, {
      onError: error => errors.push(error),
    });
    const failedUri = failing.provider.issueDiffUris(TURN, FILE_ID);
    await expect(failing.provider.provideTextDocumentContent(failedUri.after)).rejects.toThrow(/corrupt blob/);
    expect(errors).toHaveLength(1);
    const unknownUri = vscode.Uri.from({ scheme: CheckpointDiffProvider.scheme, path: '/unknown-token-000000000000' });
    expect(await failing.provider.provideTextDocumentContent(unknownUri)).toBe('');
    failing.provider.dispose();
  });
});
