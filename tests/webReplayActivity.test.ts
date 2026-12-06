import { describe, expect, it, vi } from "vitest";

import {
  webReplayActivityItemVisible,
  webReplayCanClearActivity,
  webReplayActivityNeedsAttention,
  addWebReplayWarningDismissals,
  stopWebReplayDeliveries,
  parseWebReplayWarningDismissals,
  webReplayStopCandidates,
  webReplayReadyWarningDismissalKey,
  webReplayReadyWarningIsDismissed
} from "../src/shared/webReplayActivity.js";
import type { WebReplayUploadQueueItem } from "../src/shared/types.js";

function queueItem(patch: Partial<WebReplayUploadQueueItem> = {}): WebReplayUploadQueueItem {
  return {
    platform: "atlas",
    captureSessionId: "capture-warning",
    title: "Kennen vs Ambessa",
    capturedAt: "2026-08-03T14:42:55.000Z",
    stage: "ready",
    uploadStatus: "uploaded",
    processingStatus: "ready",
    visibility: "private",
    locallyAvailable: true,
    attemptCount: 1,
    recommendedAction: "open-replay",
    canUploadAnyway: false,
    partialWarnings: ["The replay did not capture the opening mulligan."],
    ...patch
  };
}

describe("Web Replay completed-warning activity", () => {
  it("creates a dismissal key only for completed replays with warnings", () => {
    const item = queueItem();
    const key = webReplayReadyWarningDismissalKey(item);

    expect(key).toContain("capture-warning");
    expect(webReplayReadyWarningDismissalKey(queueItem({ stage: "processing" }))).toBe("");
    expect(webReplayReadyWarningDismissalKey(queueItem({ partialWarnings: [] }))).toBe("");
    expect(webReplayReadyWarningIsDismissed(item, [key])).toBe(true);
  });

  it("shows the activity again if the completed replay receives a different warning", () => {
    const original = queueItem();
    const dismissed = [webReplayReadyWarningDismissalKey(original)];
    const changed = queueItem({ partialWarnings: ["A later section could not be reconstructed."] });

    expect(webReplayReadyWarningIsDismissed(original, dismissed)).toBe(true);
    expect(webReplayReadyWarningIsDismissed(changed, dismissed)).toBe(false);
  });

  it("keeps every currently cleared warning dismissed after a reload, including older rows beyond 200", () => {
    const queue = Array.from({ length: 256 }, (_, index) => queueItem({ captureSessionId: `warning-${index}` }));
    const keys = queue.map(webReplayReadyWarningDismissalKey);
    const cleared = addWebReplayWarningDismissals(["historical"], keys, queue);
    const restored = parseWebReplayWarningDismissals(JSON.stringify(cleared));
    expect(queue.filter((item) => webReplayActivityItemVisible(item, restored))).toEqual([]);
    expect(restored).not.toContain("historical");
    expect(webReplayActivityItemVisible(queueItem({ ...queue[0], partialWarnings: ["New capture issue"] }), restored)).toBe(true);
  });

  it("parses bounded durable dismissals and retains the most recent 200", () => {
    expect(parseWebReplayWarningDismissals("not-json")).toEqual([]);
    expect(parseWebReplayWarningDismissals(JSON.stringify(["one", "one", 2, "two"]))).toEqual(["one", "two"]);

    let dismissals: string[] = [];
    for (let index = 0; index < 205; index += 1) {
      dismissals = addWebReplayWarningDismissals(dismissals, [`warning-${index}`], []);
    }
    expect(dismissals).toHaveLength(200);
    expect(dismissals[0]).toBe("warning-5");
    expect(dismissals.at(-1)).toBe("warning-204");
  });
});

describe("Web Replay bulk stop", () => {
  function pendingItem(patch: Partial<WebReplayUploadQueueItem> = {}): WebReplayUploadQueueItem {
    return queueItem({ stage: "failed", uploadStatus: "failed", processingStatus: "failed", recommendedAction: "remove-from-queue", ...patch });
  }

  it("includes eligible captures beyond the six visible rows, once per capture", async () => {
    const queue = Array.from({ length: 16 }, (_, index) => pendingItem({ captureSessionId: `capture-${index}` }));
    queue.push({ ...queue[0] });
    const candidates = webReplayStopCandidates(queue);
    const remove = vi.fn().mockResolvedValue(undefined);

    expect(candidates).toHaveLength(16);
    expect(await stopWebReplayDeliveries(candidates, remove)).toEqual({ stoppedCount: 16, failures: [] });
    expect(remove).toHaveBeenCalledTimes(16);
    expect(remove).toHaveBeenLastCalledWith(candidates[15]);
  });

  it.each(["captured", "queued", "failed", "paused"] as const)("includes locally available %s captures", (stage) => {
    expect(webReplayStopCandidates([pendingItem({ stage, recommendedAction: "wait" })])).toHaveLength(1);
  });

  it.each(["authenticating", "initializing", "uploading", "completing", "processing", "ready"] as const)("excludes %s captures even with a stale removal recommendation", (stage) => {
    expect(webReplayStopCandidates([pendingItem({ stage })])).toEqual([]);
  });

  it("excludes online replays and captures without a keep-local action", () => {
    expect(webReplayStopCandidates([
      pendingItem({ processingStatus: "ready" }),
      pendingItem({ captureSessionId: "unavailable", locallyAvailable: false, recommendedAction: "wait" })
    ])).toEqual([]);
  });

  it("allows interrupted upload stages to be kept local only when the service confirms no live operation", () => {
    const interrupted = pendingItem({ stage: "completing", processingStatus: "uploading", locallyAvailable: true, recommendedAction: "wait", operationInProgress: false });
    expect(webReplayStopCandidates([interrupted])).toHaveLength(1);
    expect(webReplayStopCandidates([{ ...interrupted, operationInProgress: true }])).toEqual([]);
    expect(webReplayStopCandidates([{ ...interrupted, operationInProgress: undefined }])).toEqual([]);
    expect(webReplayStopCandidates([{ ...interrupted, processingStatus: "ready" }])).toEqual([]);
    expect(webReplayStopCandidates([interrupted, { ...interrupted, operationInProgress: true }])).toEqual([]);
  });

  it("excludes a whole capture when an alias is already online or active", () => {
    expect(webReplayStopCandidates([
      pendingItem(),
      queueItem(),
      pendingItem({ captureSessionId: "active" }),
      pendingItem({ captureSessionId: "active", stage: "uploading" })
    ])).toEqual([]);
  });

  it("continues after a service rejection, reports failures and progresses serially", async () => {
    const candidates = webReplayStopCandidates(["first", "became-ready", "last"].map((captureSessionId) => pendingItem({ captureSessionId })));
    let active = 0;
    let maxActive = 0;
    const remove = vi.fn(async ({ captureSessionId: id }: { captureSessionId: string }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      if (id === "became-ready") throw new Error("This Web Replay already exists online.");
    });
    const progress = vi.fn();

    const result = await stopWebReplayDeliveries(candidates, remove, progress);

    expect(result.stoppedCount).toBe(2);
    expect(result.failures).toEqual([{ ...candidates[1], error: "This Web Replay already exists online." }]);
    expect(remove.mock.calls.map(([item]) => item.captureSessionId)).toEqual(["first", "became-ready", "last"]);
    expect(maxActive).toBe(1);
    expect(progress.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);
  });

  it("uses only the confirmed snapshot if the queue changes during removal", async () => {
    const candidates = webReplayStopCandidates(["first", "second"].map((captureSessionId) => pendingItem({ captureSessionId })));
    const remove = vi.fn(async ({ captureSessionId: id }: { captureSessionId: string }) => {
      if (id === "first") {
        candidates[1].captureSessionId = "changed-after-confirmation";
        candidates.push({ captureSessionId: "new-arrival", platform: "atlas", title: "New game", delivery: "upload" });
      }
    });

    expect(await stopWebReplayDeliveries(candidates, remove)).toEqual({ stoppedCount: 2, failures: [] });
    expect(remove.mock.calls.map(([item]) => item.captureSessionId)).toEqual(["first", "second"]);
  });

  it("does nothing for an empty selection and does not overcount duplicate selections", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    expect(await stopWebReplayDeliveries([], remove)).toEqual({ stoppedCount: 0, failures: [] });
    expect(remove).not.toHaveBeenCalled();
    const [candidate] = webReplayStopCandidates([pendingItem()]);
    expect(await stopWebReplayDeliveries([candidate, candidate], remove)).toEqual({ stoppedCount: 1, failures: [] });
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe("Independent Discord delivery activity", () => {
  it("stops queued uploads and outstanding Discord work while leaving completed warnings clearable", () => {
    const uploads = queueItem({ captureSessionId: "upload", stage: "queued", uploadStatus: "not-uploaded", processingStatus: undefined });
    const review = queueItem({ captureSessionId: "review", recommendedAction: "review-result" });
    const waiting = queueItem({ captureSessionId: "waiting", discordShareStatus: "pending", partialWarnings: [] });
    const completed = queueItem({ captureSessionId: "completed", discordShareStatus: "shared" });
    const busy = queueItem({ captureSessionId: "active", discordShareStatus: "pending", operationInProgress: true });
    const queue = [uploads, review, waiting, completed, busy];
    expect(webReplayStopCandidates(queue).map(({ captureSessionId, delivery }) => [captureSessionId, delivery])).toEqual([
      ["upload", "upload"], ["review", "discord"], ["waiting", "discord"]
    ]);
    expect(queue.filter(webReplayCanClearActivity)).toEqual([completed]);
    expect(queue.filter(webReplayActivityNeedsAttention)).toEqual([review]);
    expect(webReplayActivityItemVisible(waiting)).toBe(true);
    const stopped = { ...review, recommendedAction: "open-replay" as const };
    expect(webReplayCanClearActivity(stopped)).toBe(true);
    const keys = [stopped, completed].map(webReplayReadyWarningDismissalKey);
    expect([stopped, completed].filter((item) => webReplayActivityItemVisible(item, keys))).toEqual([]);
    expect(webReplayActivityItemVisible(review, keys)).toBe(true);
  });

  it("does not stop conflicting actions or platforms sharing a capture ID", () => {
    const posting = queueItem({ discordShareStatus: "pending" });
    expect(webReplayStopCandidates([posting, { ...posting, platform: "tcga" }])).toEqual([]);
    expect(webReplayStopCandidates([posting, { ...posting, stage: "failed", processingStatus: "failed" }])).toEqual([]);
  });

  it("keeps failed and partial Discord deliveries visible after replay completion", () => {
    expect(webReplayActivityItemVisible(queueItem({ partialWarnings: [], discordShareStatus: "failed" }))).toBe(true);
    expect(webReplayActivityItemVisible(queueItem({ partialWarnings: [], discordShareStatus: "partial" }))).toBe(true);
    expect(webReplayActivityItemVisible(queueItem({ partialWarnings: [], discordShareStatus: "shared" }))).toBe(false);
  });
  it("does not let dismissing a board warning hide review or Discord actions", () => {
    const item = queueItem(); const dismissed = [webReplayReadyWarningDismissalKey(item)];
    expect(webReplayActivityItemVisible(item, dismissed)).toBe(false);
    expect(webReplayActivityItemVisible({...item, recommendedAction:"review-result"}, dismissed)).toBe(true);
    expect(webReplayActivityItemVisible({...item, discordShareStatus:"failed"}, dismissed)).toBe(true);
  });
});
