import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { breakdownGameForReview, newGameAfterPrompt } from "../src/renderer/useAtlasBreakdownPrompt";
import type { AtlasBreakdownReady, CaptureEvent, MatchDraft } from "../src/shared/types";

const sessionStartedAt = "2026-11-25T22:04:34.000Z";
const ready: AtlasBreakdownReady = {
  id: "finished-first-game", sessionStartedAt, gameNumber: 1, myChampion: "Nasus", opponentChampion: "Master Yi",
};
const start: CaptureEvent = {
  id: "game-start", platform: "atlas", kind: "match-start", capturedAt: "2026-11-25T22:18:49.000Z",
  url: "", payload: { enhancedInsightsSessionStartedAt: sessionStartedAt, gameNumber: 1 },
};

describe("Atlas game breakdown notices during play", () => {
  it("targets the last finished game in this review even while another series has a notice", () => {
    const match = { id: "current", platform: "atlas", source: "capture", games: [
      { gameNumber: 1, result: "Loss" }, { gameNumber: 2, result: "Win" }, { gameNumber: 3, result: "Incomplete" }
    ] } as MatchDraft;
    expect(breakdownGameForReview(match, { ...ready, matchId: "earlier" })).toBe(2);
    expect(breakdownGameForReview(match, { ...ready, matchId: match.id, gameNumber: 3 })).toBe(3);
    expect(breakdownGameForReview({ ...match, keepReplay: false }, null)).toBeUndefined();
    expect(breakdownGameForReview({ ...match, source: "manual" }, null)).toBeUndefined();
    expect(breakdownGameForReview({ ...match, platform: "tcga" }, null)).toBeUndefined();
  });
  it("gives the stacked breakdown and result forms distinct React identities for the same match", () => {
    const app = readFileSync(new URL("../src/renderer/App.tsx", import.meta.url), "utf8");
    expect(app).toMatch(/<MatchReviewModal\s+key=\{reviewDraft\.id\}/);
    expect(app).toContain('<AtlasGameLogDialog key={`postgame-breakdown:${postgame.opened.match.id}`}');
  });
  it("retires Game 1 as soon as Game 2 starts in the same series", () => {
    expect(newGameAfterPrompt({ ...start, payload: { ...start.payload, gameNumber: 2 } }, ready)).toBe(true);
  });
  it("keeps the offer through reconnects to the same game and late snapshots", () => {
    expect(newGameAfterPrompt(start, ready)).toBe(false);
    expect(newGameAfterPrompt({ ...start, kind: "match-snapshot", payload: {} }, ready)).toBe(false);
  });
  it("ignores a late offer from an older match when a new match has already started", () => {
    expect(newGameAfterPrompt({ ...start, payload: {} }, ready)).toBe(true);
    expect(newGameAfterPrompt({ ...start, platform: "tcga", payload: {} }, ready)).toBe(true);
    expect(newGameAfterPrompt({ ...start, capturedAt: "2026-11-25T21:30:00.000Z", payload: {} }, ready)).toBe(false);
  });
});
