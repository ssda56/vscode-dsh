import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { ActiveEditorContext, ContextChip, SessionState, WebviewToExtMessage } from '../../shared/messages.js';
import { containsPath } from '../runtime/workspace.js';
import {
  isTerminalContextChip, MAX_CHIP_CONTENT_CHARS, MAX_CHIP_PATH_CHARS, normalizeRelativePath,
} from '../session/contextChips.js';

/** Maximum selected-text length admitted to a draft attachment (UTF-16 code units). */
export const MAX_EDITOR_SELECTION_CHARS = MAX_CHIP_CONTENT_CHARS;

export type EditorSelectionFailureReason =
  | 'no-selection'
  | 'unresolvable-path'
  | 'outside-workspace'
  | 'invalid-path'
  | 'path-too-long'
  | 'unreadable-document'
  | 'content-too-large';

/** Explicit refusal; size failures carry the limit and the untouched selection size. */
export interface EditorSelectionFailure {
  ok: false;
  reason: EditorSelectionFailureReason;
  limit?: number;
  actual?: number;
}

export type EditorSelectionResult = { ok: true; chip: ContextChip } | EditorSelectionFailure;

/**
 * Collects the active editor selection without ever truncating it.
 * - scheme must be `file`, the selection must be non-empty and the canonical
 *   realpath of the document must stay inside the trusted workspace root;
 * - lines are 1-based and a selection ending at column 0 of the next line does
 *   not count that next line;
 * - over-limit selections/paths return an explicit failure so the composition
 *   root can tell the user instead of silently attaching a shortened excerpt.
 */
export function collectEditorSelectionResult(workspaceRoot: string, editor = vscode.window.activeTextEditor): EditorSelectionResult {
  if (!editor || editor.selection.isEmpty || editor.document.uri.scheme !== 'file') {
    return { ok: false, reason: 'no-selection' };
  }
  const { document, selection } = editor;
  let target: string;
  try { target = fs.realpathSync.native(document.uri.fsPath); }
  catch { return { ok: false, reason: 'unresolvable-path' }; }
  if (!containsPath(workspaceRoot, target)) return { ok: false, reason: 'outside-workspace' };

  // Check the raw relative path before normalization can clamp or rewrite it.
  const rawRelative = path.relative(workspaceRoot, target).replaceAll('\\', '/');
  if (rawRelative.length > MAX_CHIP_PATH_CHARS) {
    return { ok: false, reason: 'path-too-long', limit: MAX_CHIP_PATH_CHARS, actual: rawRelative.length };
  }
  const relativePath = normalizeRelativePath(rawRelative);
  if (!relativePath) return { ok: false, reason: 'invalid-path' };

  let content: string;
  try { content = document.getText(selection); }
  catch { return { ok: false, reason: 'unreadable-document' }; }
  if (typeof content !== 'string') return { ok: false, reason: 'unreadable-document' };
  if (content.length === 0) return { ok: false, reason: 'no-selection' };
  if (content.length > MAX_EDITOR_SELECTION_CHARS) {
    return {
      ok: false, reason: 'content-too-large',
      limit: MAX_EDITOR_SELECTION_CHARS, actual: content.length,
    };
  }
  return {
    ok: true,
    chip: {
      id: crypto.randomUUID(),
      relativePath,
      startLine: selection.start.line + 1,
      endLine: selection.end.line + (selection.end.character === 0 ? 0 : 1),
      languageId: document.languageId,
      content,
    },
  };
}

/** Only resolve a location already displayed by the host, never a path supplied by the Webview. */
export function resolveChatLocation(root: string, state: Pick<SessionState, 'version' | 'items'>,
  msg: Extract<WebviewToExtMessage, { type: 'context/openLocation' }>): { file: string; line: number } | undefined {
  if (msg.version !== state.version) return;
  const items = state.items.filter(entry => entry.id === msg.itemId);
  const item = items.length === 1 ? items[0] : undefined;
  const chip = item?.type === 'user' ? item.chips[msg.index] : undefined;
  if (chip && isTerminalContextChip(chip)) return;
  const location = item?.type === 'tool' ? item.tool.locations?.[msg.index] : undefined;
  const name = location?.path ?? chip?.relativePath;
  if (!name || name.length > 4096) return;
  // Reject drive-relative paths, UNC/device namespaces, alternate streams and link traversal.
  if (path.isAbsolute(name) && !containsPath(root, name)) return;
  const relative = path.isAbsolute(name) ? path.relative(root, name) : name;
  if (relative.includes(':') || relative.split(/[\\/]/).includes('..')) return;
  const safe = normalizeRelativePath(relative);
  if (!safe) return;
  let file = root;
  try {
    for (const part of safe.split('/')) {
      file = path.join(file, part);
      if (fs.lstatSync(file).isSymbolicLink()) return;
    }
    file = fs.realpathSync.native(file);
    if (!containsPath(root, file) || !fs.statSync(file).isFile()) return;
  } catch { return; }
  const line = location?.line ?? chip?.startLine ?? 1;
  return { file, line: Number.isSafeInteger(line) && line > 0 && line <= 10_000_000 ? line : 1 };
}

/** Only the host file dialog chooses a file. Never read its content or accept a Webview path. */
export function workspaceFileReference(root: string, uri: vscode.Uri): string | null {
  if (uri.scheme !== 'file' || uri.authority || !path.isAbsolute(uri.fsPath) || !containsPath(root, uri.fsPath)) return null;
  try {
    const target = fs.realpathSync.native(uri.fsPath);
    if (!containsPath(root, target) || !fs.statSync(target).isFile()) return null;
    return normalizeRelativePath(path.relative(root, target));
  } catch { return null; }
}

/**
 * Resolve the workspace file the user is looking at. The active text editor wins; when focus is in
 * a webview (for example the right-hand DSH panel), fall back to the active file tab in the left-most
 * editor group so a markdown preview or custom editor still supplies its file path.
 */
export function collectActiveEditorContext(
  workspaceRoot: string,
  editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor,
  groups: readonly vscode.TabGroup[] = vscode.window.tabGroups?.all ?? [],
): ActiveEditorContext | undefined {
  if (editor) {
    const document = editor.document;
    if (document?.uri?.scheme !== 'file') return undefined;
    const relativePath = workspaceFileReference(workspaceRoot, document.uri);
    if (!relativePath) return undefined;
    return {
      relativePath,
      ...(typeof document.languageId === 'string' ? { languageId: document.languageId } : {}),
      ...(document.isDirty === true ? { dirty: true } : {}),
    };
  }
  const documents = vscode.workspace?.textDocuments ?? [];
  const ordered = [...groups].sort((left, right) =>
    Number(left.viewColumn ?? 0) - Number(right.viewColumn ?? 0));
  for (const group of ordered) {
    const input = group.activeTab?.input as { uri?: vscode.Uri; modified?: vscode.Uri } | undefined;
    const uri = input?.uri?.scheme === 'file' ? input.uri : input?.modified?.scheme === 'file' ? input.modified : undefined;
    if (!uri) continue;
    const relativePath = workspaceFileReference(workspaceRoot, uri);
    if (!relativePath) continue;
    const open = documents.find(item => item.uri?.scheme === 'file' && item.uri.fsPath === uri.fsPath);
    const languageId = open?.languageId ?? (path.extname(relativePath).slice(1) || undefined);
    return {
      relativePath,
      ...(languageId ? { languageId } : {}),
      ...(open?.isDirty === true ? { dirty: true } : {}),
    };
  }
  return undefined;
}

/**
 * Backwards-compatible chip-or-null wrapper. It applies the same limits but
 * collapses every refusal to null; new callers that need to explain an
 * over-limit selection should call collectEditorSelectionResult.
 */
export function collectEditorSelection(workspaceRoot: string): ContextChip | null {
  const result = collectEditorSelectionResult(workspaceRoot);
  return result.ok ? result.chip : null;
}
