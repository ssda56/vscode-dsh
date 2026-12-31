import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChangeBar, RecoveryPendingPanel } from "./components/ChangeBar";
import {
  tEn,
  tZh,
  noopPost,
  makeChange,
  makeCleanReview,
  makePendingReview,
  makeGeneratedReview,
  buttonOpenTag,
  findButtonsByText,
} from "./p3WebviewFixtures";

describe("Restart recovery pending and generated reviews", () => {
  it("renders pending recovery as unknown/not scanned, with a real generate action and no diff/restore", () => {
    for (const t of [tEn, tZh]) {
      const cp = makePendingReview();
      const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={t} post={noopPost} />);
      expect(html).toContain(t.cpRecoveryPendingTitle);
      expect(html).toContain(t.cpRecoveryPendingUnknown);
      expect(html).toContain(t.cpRecoveryPendingNotScanned);
      expect(html).toContain(t.cpRecoveryPendingExplanation);
      expect(html).toContain(t.cpRecoveryPendingConfirmHint);
      expect(html).toContain(t.cpRecoverFromDisk);
      expect(html).toContain(t.cpOutcomeInterrupted);
      expect(html).not.toContain(t.cpAccept);
      expect(html).not.toContain(t.cpClearTurn);
      expect(html).not.toContain(t.cpConfirmClearTitle);
      expect(html).not.toContain(t.cpConfirmBtn);
      expect(buttonOpenTag(html, t.cpRecoverFromDisk)).not.toContain('disabled=""');
      expect(html).not.toContain(t.cpRevertTurn);
      expect(html).not.toContain(t.cpRevertFile);
      expect(html).not.toContain(t.cpViewDiff);
      expect(html).not.toContain(t.cpReviewOpenHint);
      expect(html).not.toContain(t.cpNotReconciled);
      expect(html).not.toContain(t.cpRecoveryGeneratedBadge);
      expect(html).not.toContain("A 0");
      // Narrow viewport + accessibility + theme/no-overlay invariants.
      expect(html).toContain("whitespace-normal");
      expect(html).toContain("max-w-full");
      expect(html).toContain("break-words");
      expect(html).toContain("flex-wrap");
      expect(html).toContain("aria-labelledby=");
      expect(html).toContain("aria-describedby=");
      expect(html).toContain('role="status"');
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(html.toLowerCase()).not.toContain("autofocus");
      expect(html).not.toMatch(/class="[^"]*\b(fixed|absolute|sticky)\b[^"]*"/);
      const buttonCount = (html.match(/<button /g) ?? []).length;
      expect(buttonCount).toBeGreaterThan(0);
      expect((html.match(/<button type="button"/g) ?? []).length).toBe(buttonCount);
      const recoverTag = buttonOpenTag(html, t.cpRecoverFromDisk);
      expect(recoverTag).toContain('type="button"');
      expect(recoverTag).toContain("whitespace-normal");
      expect(recoverTag).toContain("max-w-full");
      expect(recoverTag).toContain("aria-describedby=");
      expect((html.match(/<button /g) ?? []).length).toBe(1);

      // A stale/forged local confirmation must not render a pending confirmation panel.
      const staleConfirmHtml = renderToStaticMarkup(
        <ChangeBar turnState="review" checkpoint={cp} t={t} post={noopPost} initialConfirmation={{ kind: "clearTurn" }} />,
      );
      expect(staleConfirmHtml).toContain(t.cpRecoverFromDisk);
      expect(staleConfirmHtml).not.toContain(t.cpConfirmClearTitle);
      expect(staleConfirmHtml).not.toContain(t.cpConfirmBtn);
      expect(staleConfirmHtml).not.toContain(t.cpClearWarning);
    }
    // Pending recovery never inherits a misleading stored outcome label.
    const staleOutcome = makePendingReview({ outcome: "completed" });
    const staleOutcomeHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={staleOutcome} t={tZh} post={noopPost} />);
    expect(staleOutcomeHtml).toContain(tZh.cpOutcomeInterrupted);
    expect(staleOutcomeHtml).not.toContain(tZh.cpOutcomeCompleted);
  });

  it("hides stale file data and disables conflicting pending actions while busy", () => {
    const withStaleChange = makePendingReview({ changes: [makeChange()] });
    const staleHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={withStaleChange} t={tEn} post={noopPost} />);
    expect(staleHtml).not.toContain("src/added.ts");
    expect(staleHtml).not.toContain(tEn.cpViewDiff);
    expect(staleHtml).not.toContain(tEn.cpRevertFile);
    expect(staleHtml).not.toContain(tEn.cpRevertTurn);

    const busy = makePendingReview({ busy: true });
    const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={busy} t={tEn} post={noopPost} />);
    expect(buttonOpenTag(html, tEn.cpRecoverFromDisk)).toContain('disabled=""');
    expect(html).not.toContain(tEn.cpAccept);
    expect(html).not.toContain(tEn.cpClearTurn);
    expect(html).toContain(tEn.cpBusy);
    expect(html).toContain(tEn.cpRecoveryPendingTitle);
    expect(html).not.toContain(tEn.cpViewDiff);
  });

  it("wires the real pending recovery button and exposes disabled semantics for busy or non-pending reviews", () => {
    let calls = 0;
    const element = RecoveryPendingPanel({
      cp: makePendingReview(), t: tEn, busy: false, titleId: "recovery-title", descriptionId: "recovery-description",
      onRecover: () => { calls += 1; },
    }) as unknown as ReactNode;
    const buttons = findButtonsByText(element, tEn.cpRecoverFromDisk);
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.props.type).toBe("button");
    expect(buttons[0]!.props["aria-describedby"]).toBe("recovery-description");
    expect(buttons[0]!.props.disabled).toBe(false);
    (buttons[0]!.props.onClick as () => void)();
    expect(calls).toBe(1);
    const root = (RecoveryPendingPanel({
      cp: makePendingReview(), t: tEn, busy: false, onRecover: () => {}, titleId: "recovery-title", descriptionId: "recovery-description",
    }) as { props: Record<string, unknown> }).props;
    expect(root["aria-labelledby"]).toBe("recovery-title");

    const busyButtons = findButtonsByText(RecoveryPendingPanel({
      cp: makePendingReview(), t: tEn, busy: true, onRecover: () => {}, titleId: "rt", descriptionId: "rd",
    }) as unknown as ReactNode, tEn.cpRecoverFromDisk);
    expect(busyButtons[0]!.props.disabled).toBe(true);
    const generatedButtons = findButtonsByText(RecoveryPendingPanel({
      cp: makeGeneratedReview(), t: tEn, busy: false, onRecover: () => {}, titleId: "rt", descriptionId: "rd",
    }) as unknown as ReactNode, tEn.cpRecoverFromDisk);
    expect(generatedButtons[0]!.props.disabled).toBe(true);
  });

  it("permanently marks generated reviews as restart/current-disk derivations and keeps normal actions", () => {
    for (const t of [tEn, tZh]) {
      const cp = makeGeneratedReview();
      const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={t} post={noopPost} />);
      expect(html).toContain(t.cpRecoveryGeneratedBadge);
      expect(html).toContain(t.cpRecoveryGeneratedExplanation);
      expect(html).toContain(t.cpReviewOpenHint);
      expect(html).not.toContain(t.cpRecoveryPendingTitle);
      expect(html).not.toContain(t.cpRecoverFromDisk);
      expect(html).not.toContain(t.cpRecoveryPendingExplanation);
      expect(html).not.toContain(t.cpNotReconciled);
      expect(buttonOpenTag(html, t.cpRevertTurn)).not.toContain('disabled=""');
      expect(buttonOpenTag(html, t.cpAccept)).not.toContain('disabled=""');
      expect(buttonOpenTag(html, t.cpClearTurn)).not.toContain('disabled=""');
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(html).not.toMatch(/class="[^"]*\b(fixed|absolute|sticky)\b[^"]*"/);
      expect(html.toLowerCase()).not.toContain("autofocus");
    }

    const busy = makeGeneratedReview({ busy: true, error: "host recovery error" });
    const busyHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={busy} t={tEn} post={noopPost} />);
    expect(busyHtml).toContain(tEn.cpRecoveryGeneratedBadge);
    expect(busyHtml).toContain(tEn.cpRecoveryGeneratedExplanation);
    expect(busyHtml).toContain("host recovery error");
    for (const label of [tEn.cpAccept, tEn.cpRevertTurn, tEn.cpClearTurn]) {
      expect(buttonOpenTag(busyHtml, label)).toContain('disabled=""');
    }
    const plainHtml = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={makeCleanReview()} t={tEn} post={noopPost} />);
    expect(plainHtml).not.toContain(tEn.cpRecoveryGeneratedBadge);
    expect(plainHtml).not.toContain(tEn.cpRecoverFromDisk);
  });
});
