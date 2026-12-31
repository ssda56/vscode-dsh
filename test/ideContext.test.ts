import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ editor: undefined as unknown }));
vi.mock('vscode', () => ({
  window: {
    get activeTextEditor() { return mock.editor; },
  },
  workspace: {
    get textDocuments() { return []; },
  },
}));

import {
  collectActiveEditorContext, collectEditorSelection, collectEditorSelectionResult, MAX_EDITOR_SELECTION_CHARS, resolveChatLocation, workspaceFileReference,
} from '../src/extension/context/ideContext.js';
import { MAX_CHIP_CONTENT_CHARS, MAX_CHIP_PATH_CHARS } from '../src/extension/session/contextChips.js';

interface FakeSelection {
  start: { line: number; character: number };
  end: { line: number; character: number };
  isEmpty: boolean;
}
interface FakeEditor {
  selection: FakeSelection;
  document: {
    uri: { scheme: string; fsPath: string };
    languageId: string;
    isDirty?: boolean;
    getText: (selection: unknown) => string;
  };
}
const state = mock as { editor: FakeEditor | undefined };

function setEditor(filePath: string, options: {
  content?: string;
  selection?: Partial<FakeSelection>;
  scheme?: string;
  languageId?: string;
  dirty?: boolean;
  getTextImpl?: (selection: unknown) => string;
} = {}): FakeEditor {
  const selection: FakeSelection = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 4 },
    isEmpty: false,
    ...options.selection,
  };
  const content = options.content ?? 'code';
  const getText = options.getTextImpl ?? (() => content);
  const editor: FakeEditor = {
    selection,
    document: {
      uri: { scheme: options.scheme ?? 'file', fsPath: filePath },
      languageId: options.languageId ?? 'typescript',
      ...(options.dirty === undefined ? {} : { isDirty: options.dirty }),
      getText,
    },
  };
  state.editor = editor;
  return editor;
}

let root = '';
let outside = '';
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ide-root-')));
  outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ide-outside-')));
});
afterEach(() => {
  state.editor = undefined;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function workspaceFile(relativePath: string, base = root): string {
  const file = path.join(base, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '// fixture\n');
  return file;
}

describe('workspace file reference picker', () => {
  it('resolves only current chat locations by id and blocks unavailable or nonlocal files', () => {
    const file = workspaceFile('src/example.ts');
    const outsideFile = workspaceFile('a.ts', outside);
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    const locations = [file, outsideFile, 'link/a.ts', 'src', 'gone.ts', 'src/example.ts:stream', '../outside'].map(path => ({ path, line: 3 }));
    const item = { id: 'task', type: 'tool' as const, turnId: 't', toolCallId: 'c', tool: { toolCallId: 'c', locations } };
    const msg = { type: 'context/openLocation' as const, version: 5, itemId: 'task', index: 0 };
    const state = { version: 5, items: [item] };
    expect(resolveChatLocation(root, state, msg)).toEqual({ file, line: 3 });
    for (let index = 1; index <= locations.length; index++) {
      expect(resolveChatLocation(root, state, { ...msg, index })).toBeUndefined();
    }
    expect(resolveChatLocation(root, state, { ...msg, version: 4 })).toBeUndefined();
    expect(resolveChatLocation(root, state, { ...msg, itemId: 'unknown' })).toBeUndefined();
    expect(resolveChatLocation(root, { ...state, items: [item, item] }, msg)).toBeUndefined();
    const chip = { id: 'sel', relativePath: 'src/example.ts', startLine: 4, content: 'sample' };
    const user = { id: 'task', type: 'user' as const, operationId: 'op', turnId: 't', status: 'sent' as const, text: '',
      chips: [chip, { ...chip, kind: 'terminal' as const }] };
    expect(resolveChatLocation(root, { ...state, items: [user] }, msg)).toEqual({ file, line: 4 });
    expect(resolveChatLocation(root, { ...state, items: [user] }, { ...msg, index: 1 })).toBeUndefined();
  });

  it('only returns canonical local file paths relative to the current workspace', () => {
    const file = (fsPath: string, scheme = 'file') => ({ fsPath, scheme } as import('vscode').Uri);
    const target = workspaceFile('src/文件 name.ts');
    expect(workspaceFileReference(root, file(target))).toBe('src/文件 name.ts');
    expect(workspaceFileReference(root, file(target, 'vscode-remote'))).toBeNull();
    expect(workspaceFileReference(root, file(workspaceFile('other.ts', outside)))).toBeNull();
    expect(workspaceFileReference(root, file(root))).toBeNull();
    expect(workspaceFileReference(root, file(path.join(root, 'missing')))).toBeNull();
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    expect(workspaceFileReference(root, file(path.join(root, 'linked', 'other.ts')))).toBeNull();
  });
});

describe('current editor file context', () => {
  it('returns the active workspace file without reading its contents', () => {
    const target = workspaceFile('docs/guide.md');
    setEditor(target, { languageId: 'markdown', dirty: true });
    expect(collectActiveEditorContext(root)).toEqual({
      relativePath: 'docs/guide.md', languageId: 'markdown', dirty: true,
    });
  });

  it('falls back to the left-most file tab when a webview or markdown preview has focus', () => {
    const leftFile = workspaceFile('docs/left.md');
    const rightFile = workspaceFile('docs/right.md');
    const groups = [
      { viewColumn: 2, activeTab: { input: { uri: { scheme: 'file', fsPath: rightFile } } } },
      { viewColumn: 1, activeTab: { input: { viewType: 'vscode.markdown.preview.editor', uri: { scheme: 'file', fsPath: leftFile } } } },
    ] as unknown as import('vscode').TabGroup[];
    expect(collectActiveEditorContext(root, undefined, groups)).toEqual({
      relativePath: 'docs/left.md', languageId: 'md',
    });
  });

  it('does not replace an outside-workspace active editor with a different workspace tab', () => {
    const outsideFile = workspaceFile('other.md', outside);
    const insideFile = workspaceFile('docs/inside.md');
    setEditor(outsideFile, { languageId: 'markdown' });
    const groups = [{ viewColumn: 1, activeTab: { input: { uri: { scheme: 'file', fsPath: insideFile } } } }] as unknown as import('vscode').TabGroup[];
    expect(collectActiveEditorContext(root, state.editor as unknown as import('vscode').TextEditor, groups)).toBeUndefined();
  });

  it('ignores non-file tabs and files outside the workspace', () => {
    const outsideFile = workspaceFile('outside.md', outside);
    const groups = [
      { viewColumn: 1, activeTab: { input: { uri: { scheme: 'untitled', fsPath: 'Untitled-1' } } } },
      { viewColumn: 2, activeTab: { input: { modified: { scheme: 'file', fsPath: outsideFile } } } },
    ] as unknown as import('vscode').TabGroup[];
    expect(collectActiveEditorContext(root, undefined, groups)).toBeUndefined();
  });
});

describe('editor selection collection boundaries', () => {
  it('uses the shared 32K attachment cap', () => {
    expect(MAX_EDITOR_SELECTION_CHARS).toBe(MAX_CHIP_CONTENT_CHARS);
    expect(MAX_EDITOR_SELECTION_CHARS).toBe(32_768);
    expect(MAX_CHIP_PATH_CHARS).toBe(512);
  });

  it('returns an explicit no-selection result for missing, empty or non-file editors', () => {
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'no-selection' });
    expect(collectEditorSelection(root)).toBeNull();

    const file = workspaceFile('src/a.ts');
    setEditor(file, { selection: { isEmpty: true } });
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'no-selection' });

    setEditor(file, { scheme: 'untitled' });
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'no-selection' });
  });

  it('keeps canonical workspace-relative paths, 1-based ranges, language and full text', () => {
    const file = workspaceFile('src/example.ts');
    const viaParentSegment = path.join(root, 'src', '..', 'src', 'example.ts');
    const content = 'const first = 1;';
    setEditor(viaParentSegment, {
      content,
      languageId: 'typescript',
      selection: {
        start: { line: 2, character: 4 },
        end: { line: 4, character: 2 },
      },
    });

    const result = collectEditorSelectionResult(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chip).toMatchObject({
      relativePath: 'src/example.ts',
      startLine: 3,
      endLine: 5,
      languageId: 'typescript',
      content,
    });
    expect(result.chip.id.length).toBeGreaterThan(0);
    expect(result.chip.kind).toBeUndefined();
    expect(collectEditorSelection(root)).toMatchObject({
      relativePath: 'src/example.ts', content, startLine: 3, endLine: 5,
    });
  });

  it('does not count the next line when the selection ends at column 0', () => {
    const file = workspaceFile('src/lines.ts');
    const cases = [
      { start: { line: 0, character: 0 }, end: { line: 0, character: 5 }, expected: [1, 1] },
      { start: { line: 0, character: 0 }, end: { line: 1, character: 0 }, expected: [1, 1] },
      { start: { line: 0, character: 0 }, end: { line: 1, character: 1 }, expected: [1, 2] },
      { start: { line: 2, character: 3 }, end: { line: 4, character: 0 }, expected: [3, 4] },
      { start: { line: 2, character: 3 }, end: { line: 4, character: 1 }, expected: [3, 5] },
    ];
    for (const entry of cases) {
      setEditor(file, {
        content: 'selected text',
        selection: { start: entry.start, end: entry.end, isEmpty: false },
      });
      const result = collectEditorSelectionResult(root);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect([result.chip.startLine, result.chip.endLine]).toEqual(entry.expected);
    }
  });

  it('rejects missing realpaths and files outside the canonical workspace', () => {
    setEditor(path.join(root, 'missing.ts'));
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'unresolvable-path' });
    expect(collectEditorSelection(root)).toBeNull();

    const outsideFile = workspaceFile('secret.ts', outside);
    setEditor(outsideFile);
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(collectEditorSelection(root)).toBeNull();
  });

  it('resolves a workspace junction through realpath and rejects one escaping the workspace', () => {
    const mode = process.platform === 'win32' ? 'junction' : 'dir';
    const realFile = workspaceFile('actual/src/file.ts');
    const internalLink = path.join(root, 'alias');
    fs.symlinkSync(path.join(root, 'actual'), internalLink, mode);
    setEditor(path.join(internalLink, 'src', 'file.ts'));
    const inside = collectEditorSelectionResult(root);
    expect(inside.ok).toBe(true);
    if (inside.ok) {
      expect(inside.chip.relativePath).toBe('actual/src/file.ts');
      expect(inside.chip.content).toBe('code');
    }

    const outsideFile = workspaceFile('secret.ts', outside);
    const escapingLink = path.join(root, 'escape');
    fs.symlinkSync(outside, escapingLink, mode);
    setEditor(path.join(escapingLink, path.basename(outsideFile)));
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(realFile.length).toBeGreaterThan(0);
  });

  it('refuses an over-limit selection without truncating or mutating editor state', () => {
    const file = workspaceFile('src/big.ts');
    const content = 'x'.repeat(MAX_EDITOR_SELECTION_CHARS + 1);
    const editor = setEditor(file, { content });
    const originalSelection = editor.selection;

    expect(collectEditorSelectionResult(root)).toEqual({
      ok: false, reason: 'content-too-large',
      limit: MAX_EDITOR_SELECTION_CHARS, actual: MAX_EDITOR_SELECTION_CHARS + 1,
    });
    expect(editor.selection).toBe(originalSelection);
    expect(editor.document.getText(editor.selection)).toBe(content);
    expect(editor.document.getText(editor.selection)).toHaveLength(MAX_EDITOR_SELECTION_CHARS + 1);
    expect(collectEditorSelection(root)).toBeNull();

    setEditor(file, { content: 'y'.repeat(MAX_EDITOR_SELECTION_CHARS) });
    const atLimit = collectEditorSelectionResult(root);
    expect(atLimit.ok).toBe(true);
    if (atLimit.ok) expect(atLimit.chip.content).toHaveLength(MAX_EDITOR_SELECTION_CHARS);
  });

  it('reports content extraction failures and empty extracted text explicitly', () => {
    const file = workspaceFile('src/closed.ts');
    setEditor(file, { getTextImpl: () => { throw new Error('document closed'); } });
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'unreadable-document' });

    setEditor(file, { content: '' });
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'no-selection' });
  });

  it('reports an oversized relative path and malformed relative paths without touching content', () => {
    const file = workspaceFile('src/path.ts');
    const editor = setEditor(file, { content: 'untouched' });
    const segments = Array.from({ length: 20 }, (_unused, index) => 'segment-' + index + '-' + 'x'.repeat(24));
    const longTarget = path.join(root, ...segments, 'file.ts');
    const spy = vi.spyOn(fs.realpathSync, 'native');
    spy.mockReturnValue(longTarget);
    const expectedLength = path.relative(root, longTarget).replaceAll('\\', '/').length;
    expect(expectedLength).toBeGreaterThan(MAX_CHIP_PATH_CHARS);
    expect(collectEditorSelectionResult(root)).toEqual({
      ok: false, reason: 'path-too-long', limit: MAX_CHIP_PATH_CHARS, actual: expectedLength,
    });
    expect(editor.document.getText(editor.selection)).toBe('untouched');

    spy.mockReturnValue(path.join(root, 'bad\nname.ts'));
    expect(collectEditorSelectionResult(root)).toEqual({ ok: false, reason: 'invalid-path' });
  });
});
