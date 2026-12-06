import { describe, expect, it } from "vitest";
import {
  enhancedInsightDecisionsForDraft,
  normalizePendingEnhancedInsightMarkers,
  removePersistedEnhancedInsightMarkers,
  updatePendingEnhancedInsightMarkerNote,
  type PendingEnhancedInsightMarker
} from "../src/shared/enhancedInsightPendingMarkers";
import type { MatchDraft } from "../src/shared/types";

function marker(sessionStartedAt = "2026-09-01T18:00:00.000Z"): PendingEnhancedInsightMarker {
  return {
    platform: "atlas",
    sessionStartedAt,
    decision: {
      id: "decision-1",
      capturedAt: "2026-09-01T18:04:00.000Z",
      family: "mulligan",
      source: "live-flag",
      createdAt: "2026-09-01T18:04:00.000Z"
    }
  };
}

function draft(capturedAt = "2026-09-01T18:00:00.000Z"): Pick<MatchDraft, "platform" | "capturedAt" | "updatedAt" | "insightContext"> {
  return {
    platform: "atlas",
    capturedAt,
    updatedAt: "2026-09-01T18:10:00.000Z"
  };
}

describe("pending Enhanced Insight markers", () => {
  it("keeps a quick note on the original bookmarked play when reopening match review", () => {
    const session = { platform: "atlas" as const, sessionStartedAt: "2026-09-01T18:00:00.000Z" };
    const first = marker(session.sessionStartedAt);
    first.decision.replayFlagId = "first-flag";
    const second = marker(session.sessionStartedAt);
    second.decision = { ...second.decision, id: "decision-2", replayFlagId: "second-flag", timeMs: 240_000 };
    const pending = [first, second];
    const partial = updatePendingEnhancedInsightMarkerNote(pending, session, "second-flag", "Leave 2");
    const edited = updatePendingEnhancedInsightMarkerNote(partial, session, "second-flag", "Leave 2 energy for Discipline");
    const reopened = normalizePendingEnhancedInsightMarkers(JSON.parse(JSON.stringify(edited)), {
      nowMs: Date.parse("2026-09-01T18:10:00.000Z")
    });
    const decisions = enhancedInsightDecisionsForDraft(reopened, draft());

    expect(decisions).toHaveLength(2);
    expect(decisions[0]?.note).toBeUndefined();
    expect(decisions[1]).toMatchObject({
      id: "decision-2", replayFlagId: "second-flag", timeMs: 240_000,
      capturedAt: second.decision.capturedAt, note: "Leave 2 energy for Discipline"
    });
    expect(updatePendingEnhancedInsightMarkerNote(edited, { ...session, platform: "tcga" }, "second-flag", "Another game")).toBe(edited);
    expect(updatePendingEnhancedInsightMarkerNote(edited, { ...session, sessionStartedAt: "2026-09-01T19:00:00.000Z" }, "second-flag", "A later match")).toBe(edited);

    const cleared = updatePendingEnhancedInsightMarkerNote(edited, session, "second-flag", "");
    const afterClear = enhancedInsightDecisionsForDraft(cleared, draft());
    expect(afterClear.map(({ id }) => id)).toEqual(["decision-1", "decision-2"]);
    expect(afterClear[1]?.note || "").toBe("");
  });

  it("keeps a matched marker retryable until its context is durably persisted", () => {
    const pending = [marker()];
    const firstAttempt = enhancedInsightDecisionsForDraft(pending, draft());

    expect(firstAttempt.map((decision) => decision.id)).toEqual(["decision-1"]);
    // A rejected save does not call the commit-removal helper.
    expect(enhancedInsightDecisionsForDraft(pending, draft()).map((decision) => decision.id)).toEqual(["decision-1"]);

    const persistedContext: NonNullable<MatchDraft["insightContext"]> = {
      version: 1,
      capturedWithEnhancedInsights: true,
      activeGoalIds: [],
      decisions: firstAttempt,
      updatedAt: "2026-09-01T18:11:00.000Z"
    };
    expect(removePersistedEnhancedInsightMarkers(pending, persistedContext)).toEqual([]);
  });

  it("does not attach or discard an older session marker when a later session draft arrives", () => {
    const pending = [marker()];
    const laterDraft = draft("2026-09-01T19:00:00.000Z");

    expect(enhancedInsightDecisionsForDraft(pending, laterDraft)).toEqual([]);
    expect(removePersistedEnhancedInsightMarkers(pending, laterDraft.insightContext)).toEqual(pending);
  });

  it("normalizes malformed persisted decision fields before Match Review can render them", () => {
    const normalized = normalizePendingEnhancedInsightMarkers([{
      platform: "atlas",
      sessionStartedAt: "2026-09-01T18:00:00.000Z",
      decision: {
        id: " persisted-decision ",
        capturedAt: "not-a-date",
        family: "not-a-family",
        decision: "mulligan-keep",
        assessment: "definitely-correct",
        source: "live-flag",
        createdAt: "2026-09-01T18:04:00.000Z"
      }
    }], {
      nowMs: Date.parse("2026-09-01T18:05:00.000Z"),
      maxAgeMs: 12 * 60 * 60 * 1_000,
      maxMarkers: 64
    });

    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.decision).toMatchObject({
      id: "persisted-decision",
      capturedAt: "2026-09-01T18:04:00.000Z",
      family: "other",
      assessment: "unsure",
      source: "live-flag"
    });
    expect(normalized[0]?.decision).not.toHaveProperty("decision");
  });

  it("rejects expired or non-live persisted marker records", () => {
    const stale = marker("2026-09-01T05:00:00.000Z");
    const wrongSource = {
      ...marker(),
      decision: { ...marker().decision, source: "post-game" }
    };
    expect(normalizePendingEnhancedInsightMarkers([stale, wrongSource], {
      nowMs: Date.parse("2026-09-01T18:05:00.000Z"),
      maxAgeMs: 12 * 60 * 60 * 1_000
    })).toEqual([]);
  });
});
