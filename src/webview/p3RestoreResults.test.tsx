import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CheckpointRestoreResultView } from "../shared/messages";
import { ChangeBar, RestoreResultPanel } from "./components/ChangeBar";
import { tEn, tZh, noopPost, makeReview, makeResult, buttonOpenTag } from "./p3WebviewFixtures";

describe("Restore four-bucket results and review retention", () => {
  it("renders all four buckets with counts, messages and non-success status while keeping review open", () => {
    for (const t of [tEn, tZh]) {
      const cp = makeReview({ lastResult: makeResult() });
      const html = renderToStaticMarkup(<ChangeBar turnState="review" checkpoint={cp} t={t} post={noopPost} />);
      expect(html).toContain(t.cpResultTitle);
      expect(html).toContain(`${t.cpBucketRestored} 1`);
      expect(html).toContain(`${t.cpBucketFailed} 1`);
      expect(html).toContain(`${t.cpBucketSkipped} 1`);
      expect(html).toContain(`${t.cpBucketKept} 1`);
      expect(html).toContain("src/added.ts");
      expect(html).toContain("src/later.ts");
      expect(html).toContain("STOPPED_AFTER_FAILURE");
      expect(html).toContain("write failed after preflight");
      expect(html).toContain(t.cpResultPartial);
      expect(html).not.toContain("全部成功");
      expect(html).not.toContain("All restored");
      expect(buttonOpenTag(html, t.cpAccept)).not.toContain('disabled=""');
    }
  });

  it("maps all five restore statuses to truthful non-absolute text", () => {
    const statuses: Array<CheckpointRestoreResultView["status"]> = ["restored", "partially_restored", "blocked", "failed", "nothing_to_restore"];
    for (const status of statuses) {
      const html = renderToStaticMarkup(<RestoreResultPanel result={makeResult({ status, ok: status === "restored" })} t={tEn} />);
      expect(html).toContain("review");
      expect(html).not.toContain("All files restored");
      const zhHtml = renderToStaticMarkup(<RestoreResultPanel result={makeResult({ status })} t={tZh} />);
      expect(zhHtml).not.toContain("全部成功");
    }
  });
});
