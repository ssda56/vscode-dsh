import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isWebviewMessage, type ApprovalRequestState, type ContextChip, type WebviewToExtMessage } from "../shared/messages";
import { labels } from "./i18n";
import {
  approvalDecisionMessage, buildManualPasteDraft, chipSubject, hasReliableApprovalSummary,
  isTerminalChip, MAX_MANUAL_PASTE_CHARS, offeredApprovalDecisions,
} from "./approvals";
import { ApprovalCard } from "./components/ApprovalCard";
import { ContextChipCard } from "./components/ContextChipCard";
import { ManualPasteBox } from "./components/ManualPasteBox";

const tEn = labels.en;
const tZh = labels["zh-CN"];

function approval(overrides: Partial<ApprovalRequestState> = {}): ApprovalRequestState {
  return {
    requestId: "req-12345678",
    turnId: "turn-12345678",
    sessionId: "session-1",
    toolCallId: "tc-1",
    status: "pending",
    options: ["allow_once", "reject_once"],
    tool: {
      toolCallId: "tc-1",
      title: "Run terminal command",
      kind: "execute",
      command: "npm run test -- --grep \"a & b\"",
      paths: ["src/a.ts", "src/nested/long-directory-name-for-wrap-check/b.ts"],
    },
    ...overrides,
  };
}

const noopPost = (_msg: WebviewToExtMessage) => {};

describe("approval view model and wire safety", () => {
  it("only offers decisions present in item.options while pending", () => {
    expect(offeredApprovalDecisions(approval())).toEqual(["allow_once", "reject_once"]);
    expect(offeredApprovalDecisions(approval({ options: ["reject_once"] }))).toEqual(["reject_once"]);
    expect(offeredApprovalDecisions(approval({ options: ["allow_once"] }))).toEqual(["allow_once"]);
    expect(offeredApprovalDecisions(approval({ options: [] }))).toEqual([]);
    for (const status of ["allow_once", "reject_once", "cancelled"] as const) {
      expect(offeredApprovalDecisions(approval({ status }))).toEqual([]);
    }
  });

  it("never allows when summary is missing or does not match toolCallId", () => {
    const missing = approval({
      tool: { toolCallId: "tc-1", paths: [] },
      options: ["allow_once"],
    });
    expect(hasReliableApprovalSummary(missing.tool, missing.toolCallId)).toBe(false);
    expect(offeredApprovalDecisions(missing)).toEqual([]);

    const mismatched = approval({
      tool: { toolCallId: "other-tool", command: "rm -rf build", paths: [] },
    });
    expect(offeredApprovalDecisions(mismatched)).toEqual(["reject_once"]);

    const noTool = approval({ tool: undefined as unknown as ApprovalRequestState["tool"] });
    expect(offeredApprovalDecisions(noTool)).toEqual(["reject_once"]);
  });

  it("requires non-blank command or path from shared gate: title/name-only, blank paths and wrong IDs never Allow", () => {
    const unreliableTools: ApprovalRequestState["tool"][] = [
      { toolCallId: "tc-1", title: "Write file", paths: [] },
      { toolCallId: "tc-1", name: "write", paths: [] },
      { toolCallId: "tc-1", title: "Write", name: "write", paths: ["  ", "\t"] },
      { toolCallId: "tc-1", command: "   ", paths: [] },
      { toolCallId: "tc-other", command: "npm test", paths: ["src/a.ts"] },
    ];
    for (const tool of unreliableTools) {
      expect(hasReliableApprovalSummary(tool, "tc-1")).toBe(false);
      const item = approval({ tool, options: ["allow_once", "reject_once"] });
      expect(offeredApprovalDecisions(item)).toEqual(["reject_once"]);
      const html = renderToStaticMarkup(<ApprovalCard item={item} t={tEn} post={noopPost} />);
      expect(html).not.toContain(">Allow once</button>");
      expect(html).toContain(">Reject</button>");
      expect(html).toContain(tEn.approvalMissingSummary);
    }

    const allowOnly = approval({
      tool: { toolCallId: "tc-1", title: "Write file", paths: [] },
      options: ["allow_once"],
    });
    expect(offeredApprovalDecisions(allowOnly)).toEqual([]);
    expect(renderToStaticMarkup(<ApprovalCard item={allowOnly} t={tEn} post={noopPost} />)).not.toContain("<button");

    // A real write tool summary with a verifiable path can still be allowed.
    const realWrite = approval({
      tool: { toolCallId: "tc-1", title: "write", kind: "edit", paths: ["src/real.ts"] },
      options: ["allow_once", "reject_once"],
    });
    expect(hasReliableApprovalSummary(realWrite.tool, realWrite.toolCallId)).toBe(true);
    expect(offeredApprovalDecisions(realWrite)).toEqual(["allow_once", "reject_once"]);
    expect(renderToStaticMarkup(<ApprovalCard item={realWrite} t={tEn} post={noopPost} />)).toContain(">Allow once</button>");
  });

  it("treats C0/C1 control-only command and path summaries as unreliable in view and shared gate", () => {
    for (const bad of ["\u0001", "\u0000\u001f\u007f\u009f", "\u0001 \n\t"]) {
      const tool = { toolCallId: "tc-1", title: "Run", command: bad, paths: [bad] };
      expect(hasReliableApprovalSummary(tool, "tc-1")).toBe(false);
      const item = approval({ tool, options: ["allow_once", "reject_once"] });
      expect(offeredApprovalDecisions(item)).toEqual(["reject_once"]);
      const html = renderToStaticMarkup(<ApprovalCard item={item} t={tEn} post={noopPost} />);
      expect(html).not.toContain(">Allow once</button>");
      expect(html).toContain(">Reject</button>");
      expect(html).toContain(tEn.approvalMissingSummary);
    }
    expect(offeredApprovalDecisions(approval({
      tool: { toolCallId: "tc-1", command: "\u0001", paths: ["\u0002"] },
      options: ["allow_once"],
    }))).toEqual([]);
    expect(hasReliableApprovalSummary({ toolCallId: "tc-1", command: "npm test", paths: [] }, "tc-1")).toBe(true);
    expect(hasReliableApprovalSummary({ toolCallId: "tc-1", paths: ["src/a.ts"] }, "tc-1")).toBe(true);
  });

  it("builds strict context/addTerminalFailure intent with no injectable terminal fields", () => {
    const msg: WebviewToExtMessage = { type: "context/addTerminalFailure", draftEpoch: 3 };
    expect(isWebviewMessage(msg)).toBe(true);
    expect(isWebviewMessage({ ...msg, command: "whoami" })).toBe(false);
    expect(isWebviewMessage({ ...msg, content: "fake" })).toBe(false);
    expect(isWebviewMessage({ ...msg, exitCode: 1 })).toBe(false);
    expect(isWebviewMessage({ type: "context/addTerminalFailure", draftEpoch: -1 })).toBe(false);
  });

  it("builds exact 4-key approval/decide messages accepted by host validator", () => {
    const msg = approvalDecisionMessage(approval(), "allow_once");
    expect(Object.keys(msg).sort()).toEqual(["decision", "requestId", "turnId", "type"]);
    expect(msg).toEqual({ type: "approval/decide", requestId: "req-12345678", turnId: "turn-12345678", decision: "allow_once" });
    expect(isWebviewMessage(msg)).toBe(true);
    expect(isWebviewMessage({ ...msg, command: "whoami" })).toBe(false);
    expect(isWebviewMessage({ ...msg, optionId: "opt-1" })).toBe(false);
  });
});

describe("ApprovalCard rendering, a11y and settled states", () => {
  it("renders offered pending buttons with accessible names, aria wiring, and no autofocus", () => {
    const html = renderToStaticMarkup(<ApprovalCard item={approval()} t={tEn} post={noopPost} />);
    expect(html).toContain(">Allow once</button>");
    expect(html).toContain(">Reject</button>");
    expect(html).toContain("npm run test");
    expect(html).toContain("src/a.ts");
    expect(html).toContain("aria-labelledby=");
    expect(html).toContain("aria-describedby=");
    expect(html).toContain("type=\"button\"");
    expect(html.toLowerCase()).not.toContain("autofocus");
    expect(html).not.toMatch(/class="[^"]*(fixed|absolute|sticky)[^"]*"/);
    // Visible label is a prefix of accessible name (WCAG Label in Name).
    expect(html).toContain('aria-label="Allow once:');
    expect(html).toContain('aria-label="Reject:');
  });

  it("escapes markup in command and path text", () => {
    const html = renderToStaticMarkup(<ApprovalCard item={approval({
      tool: { toolCallId: "tc-1", command: "<script>alert(1)</script>", paths: ["<img src=x>"] },
    })} t={tEn} post={noopPost} />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x&gt;");
  });

  it("hides Allow and shows missing-summary warning when summary is unreliable", () => {
    const html = renderToStaticMarkup(<ApprovalCard item={approval({
      tool: { toolCallId: "tc-1", paths: [] },
      options: ["allow_once", "reject_once"],
    })} t={tZh} post={noopPost} />);
    expect(html).not.toContain("允许一次</button>");
    expect(html).toContain(">拒绝</button>");
    expect(html).toContain(tZh.approvalMissingSummary);
  });

  it("renders no buttons and shows settled status after snapshot settlement", () => {
    const cases: Array<[ApprovalRequestState["status"], ApprovalRequestState["reason"], string]> = [
      ["allow_once", undefined, tZh.approvalAllowedOnce],
      ["reject_once", undefined, tZh.approvalRejected],
      ["cancelled", "view_closed", tZh.approvalCancelled],
      ["cancelled", "turn_settled", tZh.approvalReasonTurnSettled],
      ["cancelled", "disconnected", tZh.approvalReasonDisconnected],
    ];
    for (const [status, reason, expected] of cases) {
      const html = renderToStaticMarkup(<ApprovalCard item={approval({ status, ...(reason ? { reason } : {}) })} t={tZh} post={noopPost} />);
      expect(html).not.toContain("<button");
      expect(html).toContain(expected);
      expect(html).toContain('role="status"');
    }
  });
});

describe("terminal and selection chip cards", () => {
  it("previews terminal command, exit code, truncation and content with a remove button", () => {
    const chip: ContextChip = {
      id: "term-1", kind: "terminal", command: "pnpm test", exitCode: 1, truncated: true, content: "FAIL src/x.test.ts\nError: boom",
    };
    expect(isTerminalChip(chip)).toBe(true);
    const html = renderToStaticMarkup(<ContextChipCard chip={chip} draftEpoch={3} t={tZh} post={noopPost} />);
    expect(html).toContain("pnpm test");
    expect(html).toContain("退出码");
    expect(html).toContain("1");
    expect(html).toContain(tZh.terminalTruncated);
    expect(html).toContain("Error: boom");
    expect(html).toContain("aria-label=\"移除附件:");
    expect(html).toContain("flex-wrap");
    expect(html).not.toContain("undefined");
  });

  it("omits unknown exit codes instead of guessing or printing undefined", () => {
    const chip: ContextChip = { id: "term-2", kind: "terminal", command: "echo ok", content: "ok" };
    const html = renderToStaticMarkup(<ContextChipCard chip={chip} draftEpoch={1} t={tEn} post={noopPost} />);
    expect(html).not.toContain("Exit code");
    expect(html).not.toContain("undefined");
  });

  it("renders selection chips without undefined line numbers", () => {
    const chip: ContextChip = { id: "sel-1", relativePath: "src/main.ts", startLine: 4, content: "const x = 1;" };
    expect(chipSubject(chip, tEn)).toBe("src/main.ts:4–4");
    const html = renderToStaticMarkup(<ContextChipCard chip={chip} draftEpoch={1} t={tEn} post={noopPost} />);
    expect(html).toContain("src/main.ts:4–4");
    expect(html).toContain("const x = 1;");
    expect(html).not.toContain("undefined");
  });
});

describe("manual paste fallback and draft bounds", () => {
  it("renders manual paste hint and never auto-submits (button disabled while empty)", () => {
    const html = renderToStaticMarkup(<ManualPasteBox currentText="" t={tEn} insertDraft={noopPost as never} />);
    expect(html).toContain(tEn.manualTerminalHint);
    expect(html).toContain(tEn.manualTerminalAdd);
    expect(html).toContain("disabled=\"\"");
  });

  it("inserts bounded text into draft without losing existing draft content", () => {
    const appended = buildManualPasteDraft("请先分析这个报错", "line1\nline2");
    expect(appended.text).toBe("请先分析这个报错\n\nline1\nline2");
    expect(appended.truncated).toBe(false);

    const huge = "x".repeat(MAX_MANUAL_PASTE_CHARS + 500);
    const bounded = buildManualPasteDraft("", huge);
    expect(bounded.text.length).toBe(MAX_MANUAL_PASTE_CHARS);
    expect(bounded.truncated).toBe(true);

    const capped = buildManualPasteDraft("a".repeat(100), "b".repeat(200), 150);
    expect(capped.text.length).toBeLessThanOrEqual(150);
    expect(capped.truncated).toBe(true);
  });
});

describe("i18n completeness and P3 boundary", () => {
  it("keeps en and zh-CN keys aligned and string-valued", () => {
    expect(Object.keys(labels.en).sort()).toEqual(Object.keys(labels["zh-CN"]).sort());
    for (const locale of [labels.en, labels["zh-CN"]]) {
      for (const value of Object.values(locale)) {
        expect(typeof value).toBe("string");
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });

  it("new approval/terminal labels never mention P3 features", () => {
    const newKeys = Object.keys(tEn).filter(k =>
      k.startsWith("approval") || k.startsWith("manualTerminal") ||
      ["approvals", "commandLabel", "pathsLabel", "sandboxLabel", "terminalChip", "terminalExitCode", "terminalTruncated"].includes(k),
    );
    for (const key of newKeys) {
      for (const locale of [labels.en, labels["zh-CN"]]) {
        const text = locale[key as keyof typeof tEn];
        expect(text).not.toMatch(/checkpoint|diff|rollback|revert|检查点|回滚|撤销修改/i);
      }
    }
  });
});
