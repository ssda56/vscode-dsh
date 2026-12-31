import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isWebviewMessage, type WebviewToExtMessage } from "../shared/messages";
import { labels } from "./i18n";
import { AddTerminalFailureButton, ManualPasteBox } from "./components/ManualPasteBox";
import { addTerminalFailureIntent } from "./vscodeApi";

function clickHandler(element: { props: unknown }): () => void {
  return (element.props as { onClick: () => void }).onClick;
}

describe("terminal attach entry intent and privacy boundary", () => {
  it("builds exact 2-key context/addTerminalFailure intent with no injectable fields", () => {
    for (const draftEpoch of [0, 1, 42, Number.MAX_SAFE_INTEGER]) {
      const msg = addTerminalFailureIntent(draftEpoch);
      expect(msg).toEqual({ type: "context/addTerminalFailure", draftEpoch });
      expect(Object.keys(msg).sort()).toEqual(["draftEpoch", "type"]);
      expect(isWebviewMessage(msg)).toBe(true);
      for (const extra of [{ command: "whoami" }, { content: "forged" }, { exitCode: 0 }, { text: "forged" }]) {
        expect(isWebviewMessage({ ...msg, ...extra })).toBe(false);
      }
    }
    expect(isWebviewMessage(addTerminalFailureIntent(-1))).toBe(false);
  });

  it("renders bilingual attach labels without auto-posting or auto-sending", () => {
    const enHtml = renderToStaticMarkup(
      <AddTerminalFailureButton draftEpoch={3} t={labels.en} post={() => { throw new Error("must not post on render"); }} />,
    );
    expect(enHtml).toContain(">Attach latest terminal error</button>");
    expect(enHtml).toContain('type="button"');
    expect(enHtml.toLowerCase()).not.toContain("autofocus");

    const zhHtml = renderToStaticMarkup(
      <AddTerminalFailureButton draftEpoch={3} t={labels["zh-CN"]} post={() => { throw new Error("must not post on render"); }} />,
    );
    expect(zhHtml).toContain(">附加最近终端错误</button>");
  });

  it("posts only the strict intent on explicit click, never prompt or draft text", () => {
    const sent: WebviewToExtMessage[] = [];
    const element = AddTerminalFailureButton({
      draftEpoch: 7,
      t: labels.en,
      post: msg => sent.push(msg),
    });
    expect(sent).toEqual([]);
    clickHandler(element)();
    expect(sent).toEqual([{ type: "context/addTerminalFailure", draftEpoch: 7 }]);
    expect(sent[0] && isWebviewMessage(sent[0])).toBe(true);
    expect(JSON.stringify(sent)).not.toContain("session/prompt");
  });

  it("ManualPasteBox exposes the attach button alongside manual paste without coupling them", () => {
    const posted: WebviewToExtMessage[] = [];
    const inserted: string[] = [];
    const html = renderToStaticMarkup(
      <ManualPasteBox
        currentText="existing draft"
        t={labels["zh-CN"]}
        insertDraft={next => inserted.push(next)}
        draftEpoch={5}
        post={msg => posted.push(msg)}
      />,
    );
    expect(html).toContain("附加最近终端错误");
    expect(html).toContain(labels["zh-CN"].manualTerminalAdd);
    // Manual paste button is disabled for empty paste; attach button is not disabled.
    expect(html).toContain("disabled=\"\"");
    expect(posted).toEqual([]);
    expect(inserted).toEqual([]);

    // Backward-compatible props without draftEpoch/post still render manual fallback.
    const legacy = renderToStaticMarkup(
      <ManualPasteBox currentText="" t={labels.en} insertDraft={next => inserted.push(next)} />,
    );
    expect(legacy).not.toContain("Attach latest terminal error");
    expect(inserted).toEqual([]);
  });

  it("keeps new attach label free of P3 promises in both locales", () => {
    for (const locale of [labels.en, labels["zh-CN"]]) {
      expect(locale.terminalAttachLatest).not.toMatch(/checkpoint|diff|rollback|revert|检查点|回滚|撤销修改/i);
    }
  });
});
