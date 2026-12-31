import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WebviewToExtMessage } from "../shared/messages";
import {
  canEndReview,
  canRecoverFromCurrentDisk,
  canRevertFile,
  canRevertTurn,
  changeBarLocalReducer,
  confirmIntent,
  confirmTargetForReview,
  executeConfirmedIntent,
  hasRestoreConflict,
  initialChangeBarLocalState,
  isCheckpointSettling,
  isFileRestorable,
  recoverTurnIntent,
  revertTurnBlockers,
} from "./checkpoint";
import { ChangeBar } from "./components/ChangeBar";
import {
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
  stripIds,
} from "./p3WebviewFixtures";

describe("ChangeBar review SSR, provenance and a11y", () => {
  it("renders A/M/D, partial line stats, exclusions, provenance, bilingual labels and a11y attributes", () => {
    for (const t of [tEn, tZh]) {
      const cp = makeReview();
      const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={t} post={noopPost} />);
      expect(html).toContain("A 1");
      expect(html).toContain("M 2");
      expect(html).toContain("D 1");
      expect(html).toContain("+58 / −52");
      expect(html).toContain(t.cpPartialShort);
      expect(html).toContain("—");
      expect(html).toContain("src/added.ts");
      expect(html).toContain("src/deleted.ts");
      expect(html).toContain(t.cpStatusExcluded);
      expect(html).toContain(t.cpReviewUnreviewed);
      expect(html).toContain(t.cpReviewAcknowledged);
      expect(html).toContain(t.cpExTooLarge);
      expect(html).toContain(t.cpScopeSummary);
      expect(html).toContain(cp.scope!.scopeNote);
      expect(html).toContain("5 MiB");
      expect(html).toContain("aria-labelledby=");
      expect(html).toContain(`aria-label="${t.cpViewDiff}: src/added.ts"`);
      expect(html).toContain(`aria-label="${t.cpRevertFile}: src/added.ts"`);
      expect(html).toContain(t.cpAccept);
      expect(html).toContain(t.cpRevertTurn);
      expect(html).toContain(t.cpClearTurn);
      expect(html).toContain(t.cpReviewOpenHint);
      // No P1/P2 unprotected claim, no fake all-success promise, no overlay/focus/hex styling.
      expect(html).not.toContain(t.notice);
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(html.toLowerCase()).not.toContain("autofocus");
      expect(html).not.toMatch(/class="[^"]*\b(fixed|absolute|sticky)\b[^"]*"/);
      const buttonCount = (html.match(/<button /g) ?? []).length;
      const typedButtonCount = (html.match(/<button type="button"/g) ?? []).length;
      expect(buttonCount).toBeGreaterThan(0);
      expect(typedButtonCount).toBe(buttonCount);
      expect(html).toContain("break-all");
      expect(html).toContain("overflow-y-auto");
      expect(html).toContain("max-h-[45%]");
    }
  });

  it("gates whole-turn revert like the host for unreviewed, kept, excluded/unrecoverable, conflict and empty reviews", () => {
    const clean = makeCleanReview();
    expect(canRevertTurn(clean)).toBe(true);
    expect(revertTurnBlockers(clean)).toEqual([]);
    const cleanHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={clean} t={tZh} post={noopPost} />);
    expect(buttonOpenTag(cleanHtml, tZh.cpRevertTurn)).not.toContain('disabled=""');

    const cp = makeReview();
    expect(canRevertTurn(cp)).toBe(false);
    expect(revertTurnBlockers(cp)).toEqual(["unrecoverable", "unreviewed"]);
    const blockedHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={tZh} post={noopPost} />);
    expect(buttonOpenTag(blockedHtml, tZh.cpRevertTurn)).toContain('disabled=""');
    expect(blockedHtml).toContain(tZh.cpBatchUnreviewed);
    expect(blockedHtml).toContain(tZh.cpBatchUnrecoverable);

    const withUnreviewed = makeCleanReview({
      changes: clean.changes.map((c, i) => i === 1 ? { ...c, reviewState: "unreviewed" as const } : c),
    });
    expect(canRevertTurn(withUnreviewed)).toBe(false);
    expect(revertTurnBlockers(withUnreviewed)).toEqual(["unreviewed"]);
    const unreviewedHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={withUnreviewed} t={tEn} post={noopPost} />);
    expect(buttonOpenTag(unreviewedHtml, tEn.cpRevertTurn)).toContain('disabled=""');
    expect(unreviewedHtml).toContain(tEn.cpBatchUnreviewed);

    const withKept = makeCleanReview({
      changes: clean.changes.map((c, i) => i === 1 ? { ...c, reviewState: "kept" as const } : c),
    });
    expect(canRevertTurn(withKept)).toBe(false);
    expect(revertTurnBlockers(withKept)).toEqual(["kept"]);
    const keptHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={withKept} t={tEn} post={noopPost} />);
    expect(buttonOpenTag(keptHtml, tEn.cpRevertTurn)).toContain('disabled=""');
    expect(keptHtml).toContain(tEn.cpBatchKept);

    const withExcluded = makeCleanReview({
      changes: [
        ...clean.changes,
        makeChange({ fileId: "f-ex2", pathKey: ".env.local", status: "excluded", recoverable: false, reviewState: "acknowledged" }),
      ],
    });
    expect(canRevertTurn(withExcluded)).toBe(false);
    expect(revertTurnBlockers(withExcluded)).toEqual(["unrecoverable"]);
    const excludedHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={withExcluded} t={tEn} post={noopPost} />);
    expect(buttonOpenTag(excludedHtml, tEn.cpRevertTurn)).toContain('disabled=""');

    const withError = makeCleanReview({ error: "previous restore failed" });
    const withPartial = makeCleanReview({ lastResult: makeResult({ status: "partially_restored" }) });
    expect(hasRestoreConflict(withError)).toBe(true);
    expect(hasRestoreConflict(withPartial)).toBe(true);
    expect(hasRestoreConflict(clean)).toBe(false);
    for (const conflicted of [withError, withPartial]) {
      expect(canRevertTurn(conflicted)).toBe(false);
      expect(revertTurnBlockers(conflicted)).toEqual(["conflict"]);
      const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={conflicted} t={tEn} post={noopPost} />);
      expect(buttonOpenTag(html, tEn.cpRevertTurn)).toContain('disabled=""');
      expect(html).toContain(tEn.cpBatchConflict);
    }

    const empty = makeCleanReview({ changes: [] });
    expect(canRevertTurn(empty)).toBe(false);
    expect(revertTurnBlockers(empty)).toEqual(["noReady"]);
    const emptyHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={empty} t={tEn} post={noopPost} />);
    expect(buttonOpenTag(emptyHtml, tEn.cpRevertTurn)).toContain('disabled=""');
  });

  it("allows only ready + acknowledged single files and hides revert for kept/unreviewed entries", () => {
    const clean = makeCleanReview();
    const reviewed = clean.changes.find(c => c.fileId === "f-mod")!;
    const kept = { ...reviewed, reviewState: "kept" as const };
    const unreviewed = { ...reviewed, reviewState: "unreviewed" as const };
    expect(isFileRestorable(reviewed)).toBe(true);
    expect(canRevertFile(clean, reviewed)).toBe(true);
    expect(isFileRestorable(kept)).toBe(false);
    expect(canRevertFile(clean, kept)).toBe(false);
    expect(isFileRestorable(unreviewed)).toBe(false);
    expect(canRevertFile(clean, unreviewed)).toBe(false);
    expect(isFileRestorable({ ...reviewed, status: "excluded" })).toBe(false);
    expect(isFileRestorable({ ...reviewed, recoverable: false })).toBe(false);

    const keptCp = makeCleanReview({ changes: clean.changes.map(c => c.fileId === "f-mod" ? kept : c) });
    const keptHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={keptCp} t={tEn} post={noopPost} />);
    expect(keptHtml).not.toContain(`aria-label="${tEn.cpRevertFile}: src/modified.ts"`);
    const reviewSourceLabel = tEn.cpReviewSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reauthorize = new RegExp(`<button[^>]*aria-label="${reviewSourceLabel}: src/modified\\.ts"[^>]*>`).exec(keptHtml);
    expect(reauthorize?.[0]).toBeTruthy();
    expect(reauthorize?.[0]).not.toContain('disabled=""');
    expect(reauthorize?.[0]).not.toMatch(/\bhidden\b/);

    const reviewedAgain = { ...kept, reviewState: "acknowledged" as const };
    expect(isFileRestorable(reviewedAgain)).toBe(true);
    expect(canRevertFile(keptCp, reviewedAgain)).toBe(true);

    const unreviewedHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={makeReview()} t={tEn} post={noopPost} />);
    expect(unreviewedHtml).not.toContain(`aria-label="${tEn.cpRevertFile}: src/deleted.ts"`);
    expect(unreviewedHtml).not.toContain(`aria-label="${tEn.cpRevertFile}: .env.local"`);
  });

  it("hides single-file Revert for non-restorable entries and disables everything conflicting while busy", () => {
    const busyCp = makeReview({ busy: true });
    const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={busyCp} t={tEn} post={noopPost} />);
    for (const label of [tEn.cpAccept, tEn.cpRevertTurn, tEn.cpClearTurn]) {
      expect(buttonOpenTag(html, label)).toContain('disabled=""');
    }
    for (const file of busyCp.changes) {
      for (const label of [tEn.cpKeepFile, tEn.cpReviewSource]) {
        const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const tags = html.match(new RegExp(`<button[^>]*aria-label="${escaped}: [^"]*"[^>]*>`, "g")) ?? [];
        expect(tags.length).toBeGreaterThan(0);
        for (const tag of tags) expect(tag).toContain('disabled=""');
      }
    }
    const revertTags = html.match(/<button[^>]*aria-label="Revert file: [^"]*"[^>]*>/g) ?? [];
    expect(revertTags.length).toBeGreaterThan(0);
    for (const tag of revertTags) expect(tag).toContain('disabled=""');
    expect(buttonOpenTag(html, tEn.cpViewDiff)).not.toContain('disabled=""');
    expect(html).toContain(tEn.cpBusy);

    const normalHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={makeReview()} t={tEn} post={noopPost} />);
    expect(normalHtml).not.toContain(`aria-label="${tEn.cpRevertFile}: .env.local"`);
  });

  it("locks every conflicting action and shows bilingual settling copy after busy is released, while diff and pending gates stay truthful", () => {
    const settlingCp = makeReview({ settling: true });
    for (const t of [tEn, tZh]) {
      const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={settlingCp} t={t} post={noopPost} />);
      expect(html).toContain(t.cpSettling);
      expect(html).not.toContain(t.cpBusy);
      expect(html).toContain('aria-live="polite"');
      for (const label of [t.cpAccept, t.cpRevertTurn, t.cpClearTurn]) {
        expect(buttonOpenTag(html, label)).toContain('disabled=""');
      }
      for (const file of settlingCp.changes) {
        for (const label of [t.cpKeepFile, t.cpReviewSource]) {
          const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const tags = html.match(new RegExp(`<button[^>]*aria-label="${escaped}: [^"]*"[^>]*>`, "g")) ?? [];
          expect(tags.length).toBeGreaterThan(0);
          for (const tag of tags) expect(tag).toContain('disabled=""');
        }
      }
      const revertLabel = t.cpRevertFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const revertTags = html.match(new RegExp(`<button[^>]*aria-label="${revertLabel}: [^"]*"[^>]*>`, "g")) ?? [];
      expect(revertTags.length).toBeGreaterThan(0);
      for (const tag of revertTags) expect(tag).toContain('disabled=""');
      expect(buttonOpenTag(html, t.cpViewDiff)).not.toContain('disabled=""');

      const pendingHtml = renderToStaticMarkup(
        <ChangeBar turnState="review" checkpoint={makePendingReview({ settling: true })} t={t} post={noopPost} />,
      );
      expect(pendingHtml).toContain(t.cpSettling);
      expect(buttonOpenTag(pendingHtml, t.cpRecoverFromDisk)).toContain('disabled=""');
      expect(pendingHtml).not.toContain(`aria-label="${t.cpRevertFile}: `);
      expect(pendingHtml).not.toContain(t.cpAccept);
    }

    const settling = makeCleanReview({ settling: true });
    expect(isCheckpointSettling(settling)).toBe(true);
    expect(isCheckpointSettling(makeCleanReview())).toBe(false);
    const settlingPending = makePendingReview({ settling: true });
    expect(canEndReview(settlingPending)).toBe(false);
    expect(canRecoverFromCurrentDisk(settlingPending)).toBe(true);
    expect(recoverTurnIntent(settlingPending, "op-settling-recover")).toBeNull();
    for (const target of [{ kind: "revertFile", fileId: "f-add" } as const, { kind: "revertTurn" } as const, { kind: "clearTurn" } as const]) {
      expect(confirmIntent(target, settling, "op-settling-confirm")).toBeNull();
    }
    const sent: WebviewToExtMessage[] = [];
    expect(executeConfirmedIntent({ kind: "clearTurn" }, settling, "op-settling-exec", m => sent.push(m))).toBe(false);
    expect(sent).toEqual([]);
    const initial = initialChangeBarLocalState({ kind: "clearTurn" }, settling.turnId, settling.revision);
    expect(confirmTargetForReview(initial, settling)).toBeNull();
    const local = initialChangeBarLocalState();
    expect(changeBarLocalReducer(local, { type: "openConfirm", target: { kind: "clearTurn" } }, settling)).toBe(local);
    // The same gates still allow ordinary reviews once settling is gone.
    expect(confirmIntent({ kind: "clearTurn" }, makeReview(), "op-normal-clear")).not.toBeNull();
    expect(recoverTurnIntent(makePendingReview(), "op-normal-recover")).not.toBeNull();
  });


  it("escapes hostile path text and handles very long paths at narrow width without hex colors", () => {
    const longPath = "src/<script>alert(1)</script>/" + "x".repeat(300) + ".ts";
    const cp = makeReview({ changes: [makeChange({ pathKey: longPath })] });
    const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={tZh} post={noopPost} />);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("break-all");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("produces identical markup for two independent views fed the same host snapshot (sidebar + editor tab)", () => {
    for (const cp of [makeCleanReview(), makePendingReview(), makeGeneratedReview()]) {
      const a = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={tZh} post={noopPost} />);
      const b = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={tZh} post={noopPost} />);
      expect(stripIds(a)).toBe(stripIds(b));
    }
  });

  it("surfaces unsealed reconcile and host errors via role=alert with restore disabled", () => {
    const cp = makeReview({ reconciled: false, error: "reconcile scan failed" });
    const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={tEn} post={noopPost} />);
    expect(html).toContain(tEn.cpNotReconciled);
    expect(html).toContain("reconcile scan failed");
    expect((html.match(/role="alert"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    const revertTags = html.match(new RegExp(`<button[^>]*aria-label="Revert file: [^"]*"[^>]*>`, "g")) ?? [];
    expect(revertTags.length).toBeGreaterThan(0);
    for (const tag of revertTags) expect(tag).toContain('disabled=""');
  });
});
