import { describe, expect, it } from "vitest";
import type { AtlasGameBreakdown } from "../src/shared/atlasGameBreakdown";
import { atlasReviewHighlights } from "../src/shared/atlasReviewHighlights";

function report(fields: Partial<AtlasGameBreakdown> = {}): AtlasGameBreakdown {
  return { partial: false, players: ["Nasus", "Master Yi"], scores: [], points: [], hand: [], handComplete: true,
    spells: [], spellsComplete: true, resources: [], markers: [], ...fields };
}

describe("moments to revisit in an Atlas game", () => {
  it("shows which side flipped a score and selects the matching scoring play", () => {
    const b = report({
      scores: [{ turn: 14, values: [6, 7] }, { turn: 15, values: [8, 7], at: 225, logId: "other-event" }],
      points: [{ turn: 15, side: 0, amount: 1, kind: "score" },
        { turn: 15, at: 225, logId: "grove", side: 0, amount: 1, kind: "conquer", battlefield: "Grove of the God-Willow" }],
    });
    expect(atlasReviewHighlights(b)).toMatchObject([{ kind: "score", title: "Nasus took the lead",
      detail: expect.stringContaining("conquered Grove of the God-Willow"), anchor: { logId: "grove" },
      scoreChange: { before: [6, 7], after: [8, 7], side: 0 } }]);
  });

  it("does not invent a swing across a missing turn, a reconnection, or a score correction", () => {
    const before = { turn: 4, values: [6, 5] as [number, number] }, after = { turn: 5, values: [6, 7] as [number, number] };
    for (const other of [{ ...after, turn: 7 }, { ...after, gapBefore: true }, { ...after, values: [5, 7] as [number, number] }]) {
      expect(atlasReviewHighlights(report({ scores: [before, other] }))).toEqual([]);
    }
  });

  it("prefers the lasting lead and distinguishes seats when both players used the same legend", () => {
    const scores = ([[1, 0], [1, 2], [2, 2], [4, 2], [4, 3]] as [number, number][])
      .map((values, i) => ({ turn: i + 1, values }));
    expect(atlasReviewHighlights(report({ players: ["Riven", "Riven"], scores }))[0])
      .toMatchObject({ title: "Player 1 took the lead", anchor: { turn: 4 }, scoreChange: { before: [2, 2], after: [4, 2] } });
  });

  it("describes a spell coming in during another play without inferring a target or the outcome", () => {
    const spell = { id: "hb", name: "Hidden Blade", actor: "A", pending: ["Punch First"], showdown: "Sunken Temple",
      combatTrick: false, turn: 7, logId: "cast" };
    const [exchange] = atlasReviewHighlights(report({ spells: [spell] }));
    expect(exchange).toMatchObject({ kind: "exchange", title: "Showdown at Sunken Temple",
      detail: "Punch First was already on the chain when Hidden Blade was played.", cardNames: ["Hidden Blade", "Punch First"],
      anchor: { logId: "cast" } });
    expect(atlasReviewHighlights(report({ spells: [{ ...spell, target: "Sentry" }] }))[0].detail)
      .toContain("Hidden Blade targeted Sentry");
  });

  it("follows a single confirmed card copy through the hand and skips an unknown duration", () => {
    const b = report({ hand: [
      { id: "earlier", name: "Hidden Blade", entry: "observed", entered: { turn: 1 }, exited: { turn: 10 }, turns: 9,
        outcome: "last seen", lowerBound: true },
      { id: "known", name: "Hidden Blade", entry: "drawn", entered: { turn: 4 }, exited: { turn: 7, logId: "played" }, turns: 3,
        outcome: "played", lowerBound: false },
    ] });
    expect(atlasReviewHighlights(b)).toMatchObject([{ kind: "hand", title: "You played Hidden Blade on turn 7",
      detail: expect.stringContaining("drew this copy on turn 4"), anchor: { logId: "played" }, turnRange: { from: 4, to: 7 } }]);
  });

  it("links an actual payment to the previous player's ready runes without crossing a gap or guessing which rune paid", () => {
    const b = report({ resources: [
      { side: 0, kind: "turn-end", text: "", ready: 2, turn: 5 },
      { side: 1, kind: "payment", text: "", turn: 6, onOpponentTurn: true, energy: 6 },
      { side: 0, kind: "payment", text: "", turn: 6, onOpponentTurn: true, energy: 1, logId: "paid" },
    ] });
    expect(atlasReviewHighlights(b)).toMatchObject([{ kind: "runes", detail: expect.stringContaining("paid 1 Energy"), anchor: { logId: "paid" } }]);
    expect(atlasReviewHighlights({ ...b, scores: [{ turn: 6, values: [2, 4], gapBefore: true }] })).toEqual([]);
  });

  it("keeps the player's own marked decision and stays quiet when there is only an unplaced timestamp", () => {
    const b = report({ partial: true, markers: [
      { id: "after", at: 999, label: "Unplaced", note: "No known game moment" },
      { id: "turn", turn: 8, label: "Play or hold?", note: "Could wait until next turn" },
    ] });
    expect(atlasReviewHighlights(b)).toMatchObject([{ kind: "decision", title: "Play or hold?", detail: "Could wait until next turn", anchor: { turn: 8 } }]);
    expect(atlasReviewHighlights(report({ partial: true }))).toEqual([]);
  });

  it("offers a bookmarked spell play once", () => {
    const b = report({
      markers: [{ id: "mine", label: "Keep the last rune?", note: "Compare the other option.", turn: 4, logId: "shared" }],
      spells: [{ id: "s", name: "Stupefy", actor: "A", turn: 4, pending: ["En Garde"], combatTrick: true, logId: "shared" }],
    });
    expect(atlasReviewHighlights(b).map(item => item.kind)).toEqual(["decision"]);
  });
});
