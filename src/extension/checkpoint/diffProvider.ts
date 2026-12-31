import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { isCheckpointTurnId } from '../../shared/messages.js';

/** Host-only side names; the Webview never names a side, URI, path or hash. */
export type CheckpointDiffSideName = 'before' | 'after';

/** Frozen-content source; production is CheckpointService (CAS-backed, never live disk). */
export interface CheckpointDiffContentSource {
  readDiffContent(turnId: string, fileId: string, side: CheckpointDiffSideName): Promise<string>;
}

export interface CheckpointDiffProviderOptions {
  /** Test seam only; production mints 192-bit random tokens. */
  createToken?: () => string;
  /** Bounded host mapping; least-recently issued entries are revoked first. */
  maxEntries?: number;
  /** Receives content-read failures; never receives Webview input or file contents. */
  onError?: (error: unknown) => void;
}

interface DiffMapping {
  turnId: string;
  fileId: string;
  side: CheckpointDiffSideName;
  generation: number;
  uri: vscode.Uri;
}

const FILE_ID = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Native vscode.TextDocumentContentProvider for checkpoint diffs.
 *
 * The provider never reads the workspace, manifests or active disk. A URI is only an opaque,
 * randomly minted token; all meaning (turnId, fileId, side and generation) lives in the host's
 * private map. Unknown, forged, revoked or disposed tokens resolve to the empty document. For an
 * issued mapping, a real CAS/content read failure is propagated so VS Code shows a read error;
 * it is never downgraded to the empty side that legitimately represents an added/deleted file.
 */
export class CheckpointDiffProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'dsh-checkpoint';

  private readonly mappings = new Map<string, DiffMapping>();
  private readonly listeners = new Set<(uri: vscode.Uri) => unknown>();
  private readonly createToken: () => string;
  private readonly maxEntries: number;
  private readonly onError?: (error: unknown) => void;
  private generation = 0;
  private disposed = false;

  readonly onDidChange: vscode.Event<vscode.Uri> = (listener, thisArgs) => {
    if (this.disposed) return { dispose: () => {} };
    const bound = typeof thisArgs === 'undefined'
      ? listener as (uri: vscode.Uri) => unknown
      : (uri: vscode.Uri) => listener.call(thisArgs, uri);
    this.listeners.add(bound);
    return { dispose: () => { this.listeners.delete(bound); } };
  };

  constructor(private readonly source: CheckpointDiffContentSource, options: CheckpointDiffProviderOptions = {}) {
    this.createToken = options.createToken ?? (() => randomBytes(24).toString('hex'));
    const max = options.maxEntries;
    this.maxEntries = typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : 256;
    if (options.onError) this.onError = options.onError;
  }

  /**
   * Mints host-only URIs for one frozen (turnId, fileId) pair. Re-issuing a pair revokes the
   * previous tokens for that same side and pair. Throws on malformed host input or after dispose.
   */
  issueDiffUris(turnId: string, fileId: string): { before: vscode.Uri; after: vscode.Uri } {
    return {
      before: this.issue(turnId, fileId, 'before'),
      after: this.issue(turnId, fileId, 'after'),
    };
  }

  private issue(turnId: string, fileId: string, side: CheckpointDiffSideName): vscode.Uri {
    if (this.disposed) throw new Error('CheckpointDiffProvider is disposed');
    if (!isCheckpointTurnId(turnId) || !FILE_ID.test(fileId)) {
      throw new Error('CheckpointDiffProvider only accepts host-issued checkpoint identifiers');
    }
    const token = this.createToken();
    if (typeof token !== 'string' || !TOKEN.test(token)) {
      throw new Error('CheckpointDiffProvider token factory returned an invalid token');
    }
    const stale: vscode.Uri[] = [];
    for (const [key, mapping] of this.mappings) {
      if (mapping.turnId !== turnId || mapping.fileId !== fileId || mapping.side !== side) continue;
      this.mappings.delete(key);
      stale.push(mapping.uri);
    }
    const uri = vscode.Uri.from({ scheme: CheckpointDiffProvider.scheme, path: '/' + token });
    this.mappings.set(uri.path, { turnId, fileId, side, generation: this.generation, uri });
    while (this.mappings.size > this.maxEntries) {
      const oldest = this.mappings.keys().next().value;
      if (typeof oldest === 'undefined') break;
      const removed = this.mappings.get(oldest);
      this.mappings.delete(oldest);
      if (removed) stale.push(removed.uri);
    }
    for (const old of stale) this.fire(old);
    return uri;
  }

  /**
   * Resolves only the opaque token stored in the URI path. Query, fragment and authority are never
   * interpreted; any extra component is rejected outright. Missing sides resolve to ''.
   */
  async provideTextDocumentContent(uri: vscode.Uri, _token?: vscode.CancellationToken): Promise<string> {
    if (this.disposed || !uri || uri.scheme !== CheckpointDiffProvider.scheme ||
        !!uri.authority || !!uri.query || !!uri.fragment) return '';
    const mapping = this.mappings.get(uri.path);
    if (!mapping || mapping.generation !== this.generation) return '';
    try {
      return await this.source.readDiffContent(mapping.turnId, mapping.fileId, mapping.side);
    } catch (error) {
      try { this.onError?.(error); } catch { /* error reporting must not leak or throw into VS Code */ }
      // Never masquerade a missing/corrupt CAS blob as a legitimate empty before/after side.
      throw error;
    }
  }

  /** Revokes every issued token. Old-generation URIs on already-open editors reload as ''. */
  invalidate(): void {
    if (this.disposed) return;
    const old = [...this.mappings.values()].map(mapping => mapping.uri);
    this.generation += 1;
    this.mappings.clear();
    for (const uri of old) this.fire(uri);
  }

  /** Number of live token mappings (host diagnostics/tests only; exposes no inputs). */
  get liveMappingCount(): number { return this.mappings.size; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.mappings.clear();
    this.listeners.clear();
  }

  private fire(uri: vscode.Uri): void {
    for (const listener of [...this.listeners]) {
      try { listener(uri); } catch { /* one bad listener must not break revocation for others */ }
    }
  }
}
