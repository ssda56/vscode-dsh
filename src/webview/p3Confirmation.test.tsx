import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isWebviewMessage, type WebviewToExtMessage } from "../shared/messages";
import {
  acceptTurnMessage,
  changeBarLocalReducer,
  clearTurnSnapshotsMessage,
  confirmIntent,
  confirmTargetForReview,
  executeConfirmedIntent,
  initialChangeBarLocalState,
} from "./checkpoint";
import { ConfirmationPanel } from "./components/ChangeBar";
import { tZh, makeReview, makeCleanReview, makePendingReview, makeGeneratedReview, findButtonsByText } from "./p3WebviewFixtures";

describe("Confirmation state machine and panel behavior", () => {
  it("binds confirmations to the exact review instance and clears them on snapshot, cancel or turn change", () => {
    const cp = makeCleanReview();
    const target = { kind: "revertFile", fileId: "f-mod" } as const;
    let s = initialChangeBarLocalState();
    s = changeBarLocalReducer(s, { type: "openConfirm", target }, cp);
    expect(s.confirmTarget).toEqual(target);
    expect(s.confirmTurnId).toBe(cp.turnId);
    expect(s.confirmRevision).toBe(cp.revision);
    expect(confirmTargetForReview(s, cp)).toEqual(target);
    // An old confirmation cannot be replayed against a newer revision, busy review or recovery state.
    expect(confirmTargetForReview(s, { ...cp, revision: cp.revision + 1 })).toBeNull();
    expect(confirmTargetForReview(s, { ...cp, busy: true })).toBeNull();
    expect(confirmTargetForReview(s, { ...cp, recovery: "generated" })).toBeNull();

    // Invalid file never opens confirmation.
    const bad = changeBarLocalReducer(s, { type: "openConfirm", target: { kind: "revertFile", fileId: "missing" } }, cp);
    expect(bad).toBe(s);

    s = changeBarLocalReducer(s, { type: "posted", operationId: "op-sent-1" }, cp);
    expect(s.confirmTarget).toBeNull();
    expect(s.pendingOperationId).toBe("op-sent-1");
    expect(confirmTargetForReview(s, cp)).toBeNull();
    // While local operation is pending, opening new confirmations is rejected.
    const blocked = changeBarLocalReducer(s, { type: "openConfirm", target }, cp);
    expect(blocked.confirmTarget).toBeNull();

    // Any snapshot from the host settles the local lock and closes the local dialog,
    // including a same-turn snapshot or a busy round-trip.
    s = changeBarLocalReducer(s, { type: "snapshot", turnId: cp.turnId, revision: cp.revision, busy: false }, cp);
    expect(s.pendingOperationId).toBeNull();
    expect(s.confirmTarget).toBeNull();
    s = changeBarLocalReducer(s, { type: "snapshot", turnId: cp.turnId, revision: cp.revision + 1, busy: false }, { ...cp, revision: cp.revision + 1 });
    s = changeBarLocalReducer(s, { type: "openConfirm", target }, cp);
    expect(s.confirmTarget).toEqual(target);
    s = changeBarLocalReducer(s, { type: "cancelConfirm" }, cp);
    expect(s.confirmTarget).toBeNull();
    expect(s.confirmTurnId).toBeNull();
    expect(s.confirmRevision).toBeNull();
    expect(s.confirmRecovery).toBeNull();
    expect(s.pendingOperationId).toBeNull();

    // Pending clear confirmations can neither open nor bind, even from stale local state.
    const pending = makePendingReview();
    let p = initialChangeBarLocalState(null, pending.turnId, pending.revision, "pending");
    p = changeBarLocalReducer(p, { type: "openConfirm", target: { kind: "clearTurn" } }, pending);
    expect(p.confirmTarget).toBeNull();
    const staleInitial = initialChangeBarLocalState({ kind: "clearTurn" }, pending.turnId, pending.revision, "pending");
    expect(staleInitial.confirmTarget).toBeNull();
    expect(confirmTargetForReview(staleInitial, pending)).toBeNull();
    const legacy = {
      confirmTarget: { kind: "clearTurn" } as const,
      confirmTurnId: pending.turnId,
      confirmRevision: pending.revision,
      confirmRecovery: "pending" as const,
      pendingOperationId: null,
    };
    expect(confirmTargetForReview(legacy, pending)).toBeNull();
    const generated = makeGeneratedReview({ turnId: pending.turnId, revision: pending.revision });
    expect(confirmTargetForReview(legacy, generated)).toBeNull();
    expect(confirmTargetForReview(legacy, { ...pending, revision: pending.revision + 1 })).toBeNull();
    p = changeBarLocalReducer(legacy, { type: "snapshot", turnId: pending.turnId, revision: pending.revision + 1, busy: false }, generated);
    expect(p.confirmTarget).toBeNull();

    // Turn switch closes any open dialog even if the old target would be valid there.
    s = changeBarLocalReducer(s, { type: "openConfirm", target }, cp);
    const otherTurn = makeCleanReview({ turnId: "turn-other" });
    s = changeBarLocalReducer(s, { type: "snapshot", turnId: otherTurn.turnId, revision: 1, busy: false }, otherTurn);
    expect(s.confirmTarget).toBeNull();
  });

  it("posts exactly one strict intent only when currently valid and never bypasses kept/unreviewed/conflict gates", () => {
    const cp = makeCleanReview();
    const sent: WebviewToExtMessage[] = [];
    expect(executeConfirmedIntent({ kind: "revertFile", fileId: "f-mod" }, cp, "op-rf-1", m => sent.push(m))).toBe(true);
    expect(executeConfirmedIntent({ kind: "revertTurn" }, cp, "op-rt-1", m => sent.push(m))).toBe(true);
    expect(executeConfirmedIntent({ kind: "clearTurn" }, cp, "op-cl-1", m => sent.push(m))).toBe(true);
    expect(sent.map(m => m.type)).toEqual(["checkpoint/revertFile", "checkpoint/revertTurn", "checkpoint/clear"]);
    for (const m of sent) expect(isWebviewMessage(m)).toBe(true);

    expect(executeConfirmedIntent({ kind: "revertFile", fileId: "f-mod" }, { ...cp, busy: true }, "op-rf-2", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertTurn" }, { ...cp, busy: true }, "op-rt-busy", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertTurn" }, makeReview(), "op-rt-2", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertFile", fileId: "nope" }, cp, "op-rf-3", m => sent.push(m))).toBe(false);
    const kept = makeCleanReview({
      changes: cp.changes.map(c => c.fileId === "f-mod" ? { ...c, reviewState: "kept" as const } : c),
    });
    const unreviewed = makeCleanReview({
      changes: cp.changes.map(c => c.fileId === "f-mod" ? { ...c, reviewState: "unreviewed" as const } : c),
    });
    const conflicted = makeCleanReview({ error: "previous restore failed" });
    expect(executeConfirmedIntent({ kind: "revertFile", fileId: "f-mod" }, kept, "op-kept-file", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertTurn" }, kept, "op-kept-turn", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertFile", fileId: "f-mod" }, unreviewed, "op-unreviewed-file", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertTurn" }, unreviewed, "op-unreviewed-turn", m => sent.push(m))).toBe(false);
    expect(executeConfirmedIntent({ kind: "revertTurn" }, conflicted, "op-conflict-turn", m => sent.push(m))).toBe(false);
    expect(sent.length).toBe(3);
    expect(confirmIntent({ kind: "clearTurn" }, { ...cp, busy: true }, "op-x")).toBeNull();

    // Pending accept/clear are never produced by the UI, including forged callback targets.
    const pending = makePendingReview();
    expect(executeConfirmedIntent({ kind: "clearTurn" }, pending, "op-clear-pending", m => sent.push(m))).toBe(false);
    expect(acceptTurnMessage(pending, "op-accept-pending")).toBeNull();
    expect(clearTurnSnapshotsMessage(pending, "op-clear-pending-msg")).toBeNull();
    expect(sent.length).toBe(3);

    // Generated reviews remain operable with strict revision-bound intents.
    const generated = makeGeneratedReview();
    const accept = acceptTurnMessage(generated, "op-accept-generated");
    expect(accept).not.toBeNull();
    expect(isWebviewMessage(accept)).toBe(true);
    expect(accept).toMatchObject({ type: "checkpoint/acceptTurn", revision: generated.revision });
    expect(executeConfirmedIntent({ kind: "clearTurn" }, generated, "op-clear-generated", m => sent.push(m))).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: "checkpoint/clear", turnId: generated.turnId, revision: generated.revision });
    expect("force" in sent.at(-1)!).toBe(false);
  });

  it("cancel never posts and stale pending confirmations cannot execute against newer snapshots", () => {
    const cp = makeCleanReview();
    const sent: WebviewToExtMessage[] = [];
    let s = initialChangeBarLocalState();
    s = changeBarLocalReducer(s, { type: "openConfirm", target: { kind: "clearTurn" } }, cp);
    expect(confirmTargetForReview(s, cp)).toEqual({ kind: "clearTurn" });
    s = changeBarLocalReducer(s, { type: "cancelConfirm" }, cp);
    const canceledTarget = confirmTargetForReview(s, cp);
    if (canceledTarget) executeConfirmedIntent(canceledTarget, cp, "op-after-cancel", m => sent.push(m));
    expect(sent).toEqual([]);

    const pending = makePendingReview();
    const legacy = {
      confirmTarget: { kind: "clearTurn" } as const,
      confirmTurnId: pending.turnId,
      confirmRevision: pending.revision,
      confirmRecovery: "pending" as const,
      pendingOperationId: null,
    };
    expect(confirmTargetForReview(legacy, pending)).toBeNull();
    expect(executeConfirmedIntent({ kind: "clearTurn" }, pending, "op-stale-pending", m => sent.push(m))).toBe(false);
    const generated = makeGeneratedReview({ turnId: pending.turnId });
    const staleTarget = confirmTargetForReview(legacy, generated);
    expect(staleTarget).toBeNull();
    if (staleTarget) executeConfirmedIntent(staleTarget, generated, "op-stale", m => sent.push(m));
    expect(executeConfirmedIntent({ kind: "clearTurn" }, { ...generated, busy: true }, "op-stale-busy", m => sent.push(m))).toBe(false);
    expect(sent).toEqual([]);
  });

  it("ConfirmationPanel renders inline non-atomic disclaimers, click handlers and Escape-to-cancel", () => {
    const cp = makeReview();
    let confirmCount = 0;
    let cancelCount = 0;
    const props = {
      target: { kind: "revertTurn" } as const,
      cp,
      t: tZh,
      busy: false,
      onConfirm: () => { confirmCount += 1; },
      onCancel: () => { cancelCount += 1; },
    };
    // Hook-free direct invocation -> inspect real handlers and markup.
    const element = ConfirmationPanel(props) as unknown as ReactNode;
    const confirmBtns = findButtonsByText(element, tZh.cpConfirmBtn);
    const cancelBtns = findButtonsByText(element, tZh.cpCancelBtn);
    expect(confirmBtns.length).toBe(1);
    expect(cancelBtns.length).toBe(1);
    expect(confirmBtns[0]!.props.type).toBe("button");
    (confirmBtns[0]!.props.onClick as () => void)();
    expect(confirmCount).toBe(1);
    (cancelBtns[0]!.props.onClick as () => void)();
    expect(cancelCount).toBe(1);

    const rootProps = (ConfirmationPanel(props) as { props: Record<string, unknown> }).props;
    expect(rootProps.role).toBe("group");
    let prevented = false;
    let stopped = false;
    (rootProps.onKeyDown as (e: unknown) => void)({ key: "Escape", preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } });
    expect(cancelCount).toBe(2);
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    (rootProps.onKeyDown as (e: unknown) => void)({ key: "Enter", preventDefault: () => {}, stopPropagation: () => {} });
    expect(cancelCount).toBe(2);

    const html = renderToStaticMarkup(ConfirmationPanel(props));
    expect(html).toContain(tZh.cpConfirmNonAtomic);
    expect(html).toContain(tZh.cpConfirmNoSideEffects);
    expect(html).toContain(tZh.cpConfirmPreflight);
    expect(html).toContain("src/added.ts");
    expect(html).toContain("src/modified.ts");
    expect(html).toContain(tZh.cpNotRestoredInBatch);
    expect(html.indexOf(".env.local")).toBeGreaterThan(html.indexOf(tZh.cpNotRestoredInBatch));
    expect(html).not.toContain(tZh.cpClearWarning);

    const fileHtml = renderToStaticMarkup(ConfirmationPanel({ ...props, target: { kind: "revertFile", fileId: "f-mod" } }));
    expect(fileHtml).toContain("src/modified.ts");
    expect(fileHtml).not.toContain("src/added.ts");
    expect(fileHtml).toContain(tZh.cpEffectOverwrite);

    const clearHtml = renderToStaticMarkup(ConfirmationPanel({ ...props, target: { kind: "clearTurn" } }));
    expect(clearHtml).toContain(tZh.cpClearWarning);
    expect(clearHtml).toContain("不修改当前工作区文件");
    const clearEl = ConfirmationPanel({ ...props, target: { kind: "clearTurn" }, busy: true }) as unknown as ReactNode;
    expect(findButtonsByText(clearEl, tZh.cpConfirmBtn)[0]!.props.disabled).toBe(true);

    // Old confirmation props handed to an unsealed pending review render nothing at all.
    for (const target of [{ kind: "clearTurn" }, { kind: "revertTurn" }] as const) {
      const pendingPanel = ConfirmationPanel({ ...props, cp: makePendingReview(), target });
      expect(pendingPanel).toBeNull();
      expect(renderToStaticMarkup(pendingPanel)).toBe("");
    }
  });
});
