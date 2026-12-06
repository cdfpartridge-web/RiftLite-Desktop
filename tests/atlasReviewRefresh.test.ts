import { describe, expect, it } from "vitest";
import { sameAtlasReviewSource, type AtlasReviewSource } from "../src/renderer/loadAtlasReview";
import type { MatchDraft, ReplayRecord } from "../src/shared/types";

const match = {
  id: "match", platform: "atlas", myName: "Player", opponentName: "Opponent", format: "Bo3", games: [],
  rawEvidence: [{ id: "capture", platform: "atlas", payload: { rows: [{ key: "row", text: "Paid 1 Energy." }] } }],
  insightContext: { decisions: [{ id: "decision", gameNumber: 2, note: "Check the next play" }] },
} as unknown as MatchDraft;
const replay = {
  id: "replay", matchId: "match", platform: "atlas", events: [], structuredEvents: [], flags: [],
  rawCapture: { captureSessionId: "series", localPath: "series.json", messageCount: 30 },
} as unknown as ReplayRecord;
const saved: AtlasReviewSource = { match, segments: [{matchId: match.id, replay}] };

describe("refreshing an open Atlas review", () => {
  it("keeps the current read for cloned IPC records, uploads and unrelated library edits", () => {
    const next = structuredClone(saved);
    next.match.updatedAt = "2026-11-26T16:00:00Z";
    next.segments[0].replay.rawCapture!.uploadStatus = "uploaded";
    next.segments[0].replay.favourite = true;
    expect(sameAtlasReviewSource(saved, next)).toBe(true);
  });

  it.each([
    (next: AtlasReviewSource) => { next.segments[0].replay.rawCapture = undefined; },
    (next: AtlasReviewSource) => { next.segments[0].replay.rawCapture!.checksumSha256 = "new-capture"; },
    (next: AtlasReviewSource) => { next.match.insightContext!.decisions[0].note = "Revised note"; },
    (next: AtlasReviewSource) => { next.match.rawEvidence[0].payload.rows = [{key:"row", text:"Paid 2 Energy."}]; },
    (next: AtlasReviewSource) => { next.match.keepReplay = false; },
    (next: AtlasReviewSource) => { next.segments[0].replay.deletedAt = "2026-11-26"; },
    (next: AtlasReviewSource) => { next.segments = []; },
    (next: AtlasReviewSource) => { next.previewInput = {match}; },
  ])("refreshes when the retained evidence or permission changes", mutate => {
    const next = structuredClone(saved);
    mutate(next);
    expect(sameAtlasReviewSource(saved, next)).toBe(false);
  });
});
