import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TurnState } from "../shared/messages";
import { changeBarVisible, footerPolicy } from "./checkpoint";
import { ChangeBar } from "./components/ChangeBar";
import { tEn, tZh, noopPost, makeReview } from "./p3WebviewFixtures";

describe("P3 composer and ChangeBar state boundaries", () => {
  const allTurns: TurnState[] = ["idle", "preparing", "running", "cancelling", "settling", "review", "interrupted"];

  it("only enables Send in idle, never in preparing/settling/review, and keeps draft policy explicit", () => {
    for (const turnState of allTurns) {
      const policy = footerPolicy(turnState);
      expect(policy.turnIdle).toBe(turnState === "idle");
      expect(policy.draftEditable).toBe(true);
      expect(policy.showP3ScopeNotice).toBe(changeBarVisible(turnState));
    }
    expect(footerPolicy("preparing").showCancel).toBe(true);
    expect(footerPolicy("running").showCancel).toBe(true);
    expect(footerPolicy("review").showCancel).toBe(false);
    expect(footerPolicy("settling").showCancel).toBe(false);
  });

  it("renders nothing for P1/P2 turn states even if a stale checkpoint object is passed", () => {
    const cp = makeReview();
    for (const turnState of ["idle", "running", "cancelling", "interrupted"] as const) {
      expect(renderToStaticMarkup(<ChangeBar turnState={turnState} checkpoint={cp} t={tEn} post={noopPost} />)).toBe("");
    }
  });

  it("renders truthful preparing and settling bars without restore/diff/clear buttons or P1-P2 notice", () => {
    for (const t of [tEn, tZh]) {
      const prep = renderToStaticMarkup(<ChangeBar turnState="preparing" t={t} post={noopPost} />);
      expect(prep).toContain(t.preparingBaseline);
      expect(prep).toContain(t.preparingScopeNote);
      expect(prep).toContain("role=\"status\"");
      expect(prep).not.toContain("<button");
      expect(prep).not.toContain(t.notice);

      const settling = renderToStaticMarkup(<ChangeBar turnState="settling" t={t} post={noopPost} />);
      expect(settling).toContain(t.settlingChanges);
      expect(settling).toContain("role=\"status\"");
      expect(settling).not.toContain("<button");
      expect(settling).not.toContain(t.notice);
    }
  });
});
