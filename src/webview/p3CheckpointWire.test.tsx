import { describe, expect, it } from "vitest";
import { isWebviewMessage, type WebviewToExtMessage } from "../shared/messages";
import { labels } from "./i18n";
import {
  acceptTurnMessage,
  canEndReview,
  canOpenDiff,
  canRecoverFromCurrentDisk,
  canRevertFile,
  canRevertTurn,
  checkpointRecoveryState,
  clearTurnSnapshotsMessage,
  confirmIntent,
  diffOpenMessage,
  executeConfirmedIntent,
  isFileRestorable,
  keepFileMessage,
  recoverTurnIntent,
  recoverTurnMessage,
  revertFileMessage,
  revertTurnMessage,
  reviewFileMessage,
} from "./checkpoint";
import { tEn, tZh, makeChange, makeReview, makePendingReview, makeGeneratedReview } from "./p3WebviewFixtures";

describe("P3 checkpoint wire safety and strict intents", () => {
  type P3IntentType = Extract<WebviewToExtMessage, { type:
    | "diff/open" | "checkpoint/revertFile" | "checkpoint/revertTurn" | "checkpoint/acceptTurn"
    | "checkpoint/reviewFile" | "checkpoint/keepFile" | "checkpoint/recoverTurn" | "checkpoint/clear" }>;
  type P3IntentHasRevision = P3IntentType extends { revision: number } ? true : false;

  it("keeps en and zh-CN P3 label sets aligned and non-empty", () => {
    expect(Object.keys(labels.en).sort()).toEqual(Object.keys(labels["zh-CN"]).sort());
    for (const key of Object.keys(tEn).filter(k => k.startsWith("cp") || k.startsWith("preparing") || k.startsWith("settling") || k === "reviewDraftHint" || k === "reviewPendingRecoveryHint" || k === "cancelPreparing")) {
      expect(tEn[key as keyof typeof tEn].length).toBeGreaterThan(0);
      expect(tZh[key as keyof typeof tZh].length).toBeGreaterThan(0);
    }
  });

  it("requires revision on every P3 intent at both the type and runtime boundary", () => {
    const allHaveRevision: P3IntentHasRevision = true;
    expect(allHaveRevision).toBe(true);
    // @ts-expect-error P3 intents, including recoverTurn, require revision in the shared wire type.
    const missingRecover: WebviewToExtMessage = { type: "checkpoint/recoverTurn", turnId: "turn-p3-001", operationId: "op-missing-revision" };
    // @ts-expect-error diff/open also requires revision; no revisionless legacy shape remains.
    const missingDiff: WebviewToExtMessage = { type: "diff/open", turnId: "turn-p3-001", fileId: "f-add" };
    const cp = makeReview();
    const valid = recoverTurnMessage(cp, "op-valid");
    expect(isWebviewMessage(valid)).toBe(true);
    expect(isWebviewMessage(missingRecover)).toBe(false);
    expect(isWebviewMessage(missingDiff)).toBe(false);
    const missingRevision: unknown[] = [
      { type: "diff/open", turnId: cp.turnId, fileId: "f-add" },
      { type: "checkpoint/revertFile", turnId: cp.turnId, fileId: "f-add", operationId: "op" },
      { type: "checkpoint/revertTurn", turnId: cp.turnId, operationId: "op" },
      { type: "checkpoint/acceptTurn", turnId: cp.turnId, operationId: "op" },
      { type: "checkpoint/reviewFile", turnId: cp.turnId, fileId: "f-add", operationId: "op" },
      { type: "checkpoint/keepFile", turnId: cp.turnId, fileId: "f-add", operationId: "op" },
      { type: "checkpoint/recoverTurn", turnId: cp.turnId, operationId: "op" },
      { type: "checkpoint/clear", operationId: "op" },
    ];
    for (const msg of missingRevision) expect(isWebviewMessage(msg)).toBe(false);
    for (const revision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", null, undefined, Number.NaN]) {
      expect(isWebviewMessage({ ...valid, revision })).toBe(false);
    }
  });

  it("builds exact host-allowed messages with only IDs, operationId and revision", () => {
    const cp = makeReview({
      changes: [makeChange({ pathKey: "../../outside/evil.ts?cmd=rm" })],
    });
    const diff = diffOpenMessage(cp, "f-add");
    expect(diff).not.toBeNull();
    const recover = recoverTurnMessage(cp, "op-7");
    const accept = acceptTurnMessage(cp, "op-3");
    const clear = clearTurnSnapshotsMessage(cp, "op-6");
    expect(accept).not.toBeNull();
    expect(clear).not.toBeNull();
    const messages: WebviewToExtMessage[] = [
      diff!,
      revertFileMessage(cp, "f-add", "op-1"),
      revertTurnMessage(cp, "op-2"),
      accept!,
      reviewFileMessage(cp, "f-add", "op-4"),
      keepFileMessage(cp, "f-add", "op-5"),
      clear!,
      recover,
    ];
    for (const msg of messages) {
      expect(isWebviewMessage(msg)).toBe(true);
      expect((msg as { revision?: number }).revision).toBe(cp.revision);
      expect((msg as { turnId?: string }).turnId).toBe(cp.turnId);
      expect(JSON.stringify(msg)).not.toContain("outside");
      expect("force" in msg).toBe(false);
      expect("confirm" in msg).toBe(false);
      expect("path" in msg).toBe(false);
      for (const extra of [{ force: true }, { path: "src/x.ts" }, { uri: "file:///etc/passwd" }, { sha256: "a".repeat(64) }, { hash: "x" }, { confirm: true }, { reconcileDigest: "b".repeat(64) }]) {
        expect(isWebviewMessage({ ...msg, ...extra })).toBe(false);
      }
    }
    expect(Object.keys(messages[0]!).sort()).toEqual(["fileId", "revision", "turnId", "type"]);
    expect(Object.keys(messages[1]!).sort()).toEqual(["fileId", "operationId", "revision", "turnId", "type"]);
    expect(Object.keys(messages[2]!).sort()).toEqual(["operationId", "revision", "turnId", "type"]);
    expect(Object.keys(recover).sort()).toEqual(["operationId", "revision", "turnId", "type"]);
  });

  it("rejects pending recovery bypasses even when stale file data is present", () => {
    const reviewed = makeChange({ reviewState: "acknowledged" });
    const pending = makePendingReview({ changes: [reviewed] });
    expect(checkpointRecoveryState(pending)).toBe("pending");
    expect(checkpointRecoveryState(makeReview())).toBe("none");
    expect(canEndReview(pending)).toBe(false);
    expect(canEndReview(makeReview())).toBe(true);
    expect(canEndReview(makeGeneratedReview())).toBe(true);
    expect(isFileRestorable(reviewed)).toBe(true);
    expect(canRecoverFromCurrentDisk(pending)).toBe(true);
    expect(canOpenDiff(pending, reviewed.fileId)).toBe(false);
    expect(diffOpenMessage(pending, reviewed.fileId)).toBeNull();
    expect(canRevertFile(pending, reviewed)).toBe(false);
    expect(canRevertTurn(pending)).toBe(false);
    expect(confirmIntent({ kind: "revertFile", fileId: reviewed.fileId }, pending, "op-pending-file")).toBeNull();
    expect(confirmIntent({ kind: "revertTurn" }, pending, "op-pending-turn")).toBeNull();
    expect(confirmIntent({ kind: "clearTurn" }, pending, "op-pending-clear")).toBeNull();
    expect(acceptTurnMessage(pending, "op-pending-accept")).toBeNull();
    expect(clearTurnSnapshotsMessage(pending, "op-pending-clear")).toBeNull();
    const sent: WebviewToExtMessage[] = [];
    expect(executeConfirmedIntent({ kind: "clearTurn" }, pending, "op-pending-confirmed", m => sent.push(m))).toBe(false);
    expect(sent).toEqual([]);

    const recover = recoverTurnIntent(pending, "op-recover");
    expect(recover).not.toBeNull();
    expect(isWebviewMessage(recover)).toBe(true);
    expect(recover).toMatchObject({ type: "checkpoint/recoverTurn", turnId: pending.turnId, revision: pending.revision, operationId: "op-recover" });
    expect(recoverTurnIntent({ ...pending, busy: true }, "op-busy")).toBeNull();
    expect(recoverTurnIntent({ ...pending, reconciled: true }, "op-sealed")).toBeNull();
    expect(recoverTurnIntent(makeGeneratedReview(), "op-generated")).toBeNull();
    expect(canRecoverFromCurrentDisk(makeGeneratedReview())).toBe(false);

    // Generated and ordinary reviews keep their exact-revision Accept/Clear intents.
    const normal = makeReview();
    const generated = makeGeneratedReview();
    for (const cp of [normal, generated]) {
      expect(acceptTurnMessage(cp, "op-accept")).toMatchObject({
        type: "checkpoint/acceptTurn", turnId: cp.turnId, revision: cp.revision, operationId: "op-accept",
      });
      expect(clearTurnSnapshotsMessage(cp, "op-clear")).toMatchObject({
        type: "checkpoint/clear", turnId: cp.turnId, revision: cp.revision, operationId: "op-clear",
      });
    }
  });
});
