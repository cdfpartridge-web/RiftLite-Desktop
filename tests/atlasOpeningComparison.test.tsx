import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AtlasOpeningComparison } from "../src/renderer/AtlasOpeningComparison";
import { compareAtlasOpenings } from "../src/shared/atlasOpeningComparison";
import type { AtlasGameLogGame } from "../src/shared/atlasGameLog";
import type { AtlasGameBreakdown } from "../src/shared/atlasGameBreakdown";
import type { BreakdownHand } from "../src/shared/atlasBreakdownCards";
import type { OverviewMatch } from "../src/renderer/AtlasReviewOverview";

const match: OverviewMatch = {
  myName: "P1", opponentName: "P2", myChampion: "Sett", opponentChampion: "Diana",
  games: [{gameNumber: 1, result: "Loss", wentFirst: "2nd"}, {gameNumber: 2, result: "Win", wentFirst: "1st"}]
};
function card(name: string, opening: BreakdownHand["opening"]): BreakdownHand {
  return {id: name, name, opening, entered: {}, entry: "opening", outcome: "last seen", lowerBound: false};
}
function game(n: number): AtlasGameLogGame {
  const breakdown: AtlasGameBreakdown = {
    partial: true, players: ["Sett", "Diana"], scores: [], spells: [], handComplete: false, spellsComplete: false,
    hand: [card("Sentry", "kept"), card("Sentry", "kept"), card("Replacement spell", "replacement"), card("Unconfirmed card", "dealt")],
    points: [{turn: 2, side: 1, kind: "conquer", amount: 1, battlefield: "Grove", logId: "point"}],
    resources: [{turn: 1, side: 1, kind: "turn-end", text: "Ready runes", ready: 3},
      {turn: 2, side: 0, kind: "payment", text: "P1 paid 2E.", energy: 2, logId: "paid"}], markers: []
  };
  return {id: "game-" + n, gameNumber: n, breakdown, entries: [
    {id: n + "-init", time: "", actor: "P1", text: "P1 wins initiative (9 vs 4) and decides who plays first."},
    {id: n + "-pick", time: "", actor: "P1", text: "P1 chose P2 to take the first turn."},
    {id: n + "-their-mulligan", time: "", actor: "P2", text: "P2 finalized mulligan (1 recycled, 1 redrawn)."},
    {id: n + "-my-mulligan", time: "", actor: "P1", text: "P1 finalized mulligan (2 recycled, 2 redrawn)."},
    {id: n + "-hidden", time: "", turn: 1, actor: "P2", text: "P2 played hidden card."},
    {id: n + "-first", time: "", turn: 1, actor: "P2", text: "P2 played Vanguard Captain from hand to base."},
    {id: n + "-paid", nativeId: "paid", time: "", turn: 2, actor: "P1", text: "P1 paid 2E."},
    {id: n + "-move", time: "", turn: 2, actor: "P1", text: "P1 moved Sett to base."},
    {id: n + "-point", nativeId: "point", time: "", turn: 2, actor: "P2", text: "P2 conquered Grove and scored 1."}
  ]};
}
describe("Atlas opening comparisons", () => {
  it("compares game-scoped early plays, payments, confirmed keeps and the first recorded point for each player", () => {
    const [one, two] = compareAtlasOpenings([game(1), game(2)], match);
    expect(two.starter).toMatchObject({text: "Diana", entry: {id: "2-pick"}});
    expect(two.kept).toMatchObject({text: "Sentry ×2", entry: {id: "2-my-mulligan"}});
    expect(one.turns[0].play?.text).toBe("Diana · Vanguard Captain");
    expect(two.turns[0].spend).toBeUndefined();
    expect(two.turns[1].play).toMatchObject({text: "You · Moved Sett to base", entry: {id: "2-move"}});
    expect(two.turns[1].spend).toMatchObject({text: "You · Paid 2E", entry: {id: "2-paid"}});
    expect(two.firstPoints[1].fact).toMatchObject({text: "Turn 2 · Conquered Grove", entry: {id: "2-point"}});
    expect(two.firstPoints[0].fact).toBeUndefined();
  });
  it("distinguishes missing games and scoped-but-unlinked evidence without borrowing a different game or an unnumbered play", () => {
    const g = game(2);
    g.entries = [{id: "a", text: "P1 played Unplaced Spell.", time: "", actor: "P1"},
      {id: "b", text: "P1 ended their turn.", time: "", turn: 2}];
    const result = compareAtlasOpenings([g], match);
    expect(result[0].missing).toBe("Game log unavailable");
    expect(result[1].starter).toEqual({text: "You", turnContext: undefined});
    expect(result[1].turns.every(turn => !turn.play)).toBe(true);
    expect(result[1].firstPoints[1].fact).toEqual({text: "Turn 2 · Conquered Grove", entry: undefined, turnContext: 2});
    expect(compareAtlasOpenings([g, {...g, id: "duplicate"}], match)[1].missing).toMatch(/multiple captures/i);
    expect(compareAtlasOpenings([game(1)], {...match, games: [{gameNumber: 1, result: "Win"}, {gameNumber: 2, result: "Incomplete"}]})).toEqual([]);
  });
  it("renders a disclosure with an accessible target for the right match game and preserves unavailable cells", () => {
    const markup = renderToStaticMarkup(<AtlasOpeningComparison games={[game(2)]} match={match} onJump={() => {}} />);
    expect(markup).toContain("Compare openings");
    expect(markup).toContain("Game log unavailable");
    expect(markup).toContain("Game 2, Starting player, Diana. Open game log");
    expect(markup).not.toContain("Replacement spell");
    expect(markup).not.toContain("Unconfirmed card");
  });
});

