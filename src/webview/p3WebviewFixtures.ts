import { isValidElement, type ReactNode } from "react";
import { expect } from "vitest";
import type {
  CheckpointChangeView,
  CheckpointRestoreResultView,
  CheckpointReviewView,
  WebviewToExtMessage,
} from "../shared/messages";
import { labels } from "./i18n";

const tEn = labels.en;
const tZh = labels["zh-CN"];
const noopPost = (_msg: WebviewToExtMessage) => {};

function makeChange(overrides: Partial<CheckpointChangeView> = {}): CheckpointChangeView {
  return {
    fileId: "f-add",
    pathKey: "src/added.ts",
    changeType: "added",
    status: "ready",
    recoverable: true,
    reason: null,
    addedLines: 24,
    removedLines: 0,
    reviewState: "acknowledged",
    ...overrides,
  };
}

function makeReview(overrides: Partial<CheckpointReviewView> = {}): CheckpointReviewView {
  return {
    turnId: "turn-p3-001",
    revision: 3,
    status: "review",
    outcome: "completed",
    changes: [
      makeChange(),
      makeChange({
        fileId: "f-mod", pathKey: "src/modified.ts", changeType: "modified",
        addedLines: 34, removedLines: 12, reviewState: "acknowledged",
      }),
      makeChange({
        fileId: "f-del", pathKey: "src/deleted.ts", changeType: "deleted",
        addedLines: 0, removedLines: 40, reviewState: "unreviewed",
      }),
      makeChange({
        fileId: "f-ex", pathKey: ".env.local", changeType: "modified",
        status: "excluded", recoverable: false, reason: "after_excluded:too_large",
        addedLines: null, removedLines: null, reviewState: "unreviewed",
      }),
    ],
    summary: { added: 1, modified: 2, deleted: 1, ready: 3, excluded: 1, unrecoverable: 0 },
    addedLines: 58,
    removedLines: 52,
    lineStatsPartial: true,
    reconciled: true,
    busy: false,
    scope: {
      protectedFileCount: 128,
      excludedCount: 37,
      excludedByReason: { vcs: 12, dependency: 20, sensitive: 4, too_large: 1 },
      maxFileBytes: 5 * 1024 * 1024,
      scopeNote: "Only eligible workspace text files are protected.",
    },
    lastResult: null,
    error: null,
    ...overrides,
  };
}

function makeCleanReview(overrides: Partial<CheckpointReviewView> = {}): CheckpointReviewView {
  const base = makeReview();
  const restorable = base.changes.filter(c => c.status === "ready");
  return makeReview({
    changes: restorable.map(c => ({ ...c, reviewState: "acknowledged" as const })),
    summary: { ...base.summary, excluded: 0 },
    ...overrides,
  });
}

function makePendingReview(overrides: Partial<CheckpointReviewView> = {}): CheckpointReviewView {
  return makeReview({
    turnId: "turn-restart-pending",
    outcome: "interrupted",
    changes: [],
    summary: { added: 0, modified: 0, deleted: 0, ready: 0, excluded: 0, unrecoverable: 0 },
    addedLines: null,
    removedLines: null,
    lineStatsPartial: false,
    reconciled: false,
    recovery: "pending",
    lastResult: null,
    error: null,
    ...overrides,
  });
}

function makeGeneratedReview(overrides: Partial<CheckpointReviewView> = {}): CheckpointReviewView {
  return makeCleanReview({ recovery: "generated", ...overrides });
}

function makeResult(overrides: Partial<CheckpointRestoreResultView> = {}): CheckpointRestoreResultView {
  return {
    operationId: "op-restore-1",
    mode: "turn",
    status: "partially_restored",
    ok: false,
    turnId: "turn-p3-001",
    buckets: {
      restored: [{ fileId: "f-add", pathKey: "src/added.ts", changeType: "added", bucket: "restored", code: null, message: "deleted added file" }],
      failed: [{ fileId: "f-mod", pathKey: "src/modified.ts", changeType: "modified", bucket: "failed", code: "EXECUTION_FAILED", message: "write failed after preflight" }],
      skipped: [{ fileId: "f-other", pathKey: "src/later.ts", changeType: "modified", bucket: "skipped", code: "STOPPED_AFTER_FAILURE", message: "not executed after earlier failure" }],
      kept: [{ fileId: "f-ex", pathKey: ".env.local", changeType: "modified", bucket: "kept", code: "CHANGE_NOT_RESTORABLE", message: "excluded file is kept" }],
    },
    counts: { restored: 1, failed: 1, skipped: 1, kept: 1 },
    issues: [{ code: "EXECUTION_FAILED", message: "write failed after preflight", fileId: "f-mod" }],
    ...overrides,
  };
}

function buttonOpenTag(html: string, label: string): string {
  const needle = ">" + label + "</button>";
  const idx = html.indexOf(needle);
  expect(idx, `button not found for label: ${label}`).toBeGreaterThanOrEqual(0);
  const start = html.lastIndexOf("<button", idx);
  const openEnd = html.indexOf(">", start);
  return html.slice(start, openEnd + 1);
}

function findButtonsByText(root: ReactNode, text: string): Array<{ props: Record<string, unknown> }> {
  const found: Array<{ props: Record<string, unknown> }> = [];
  const visit = (node: ReactNode): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!isValidElement(node)) return;
    if (node.type === "button") {
      const props = node.props as { children?: ReactNode } & Record<string, unknown>;
      const flat = Array.isArray(props.children) ? props.children.join("") : String(props.children ?? "");
      if (flat === text) found.push(node as unknown as { props: Record<string, unknown> });
    }
    visit((node.props as { children?: ReactNode }).children);
  };
  visit(root);
  return found;
}

function stripIds(html: string): string {
  return html.replace(/(id|aria-labelledby)="[^"]*"/g, "$1=\"ID\"");
}

export {
  tEn,
  tZh,
  noopPost,
  makeChange,
  makeReview,
  makeCleanReview,
  makePendingReview,
  makeGeneratedReview,
  makeResult,
  buttonOpenTag,
  findButtonsByText,
  stripIds,
};
