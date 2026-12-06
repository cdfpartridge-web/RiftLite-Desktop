import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AtlasGameBreakdown } from "../src/shared/atlasGameBreakdown";
import { BattlefieldPoints, ReviewScoreboard, type OverviewMatch } from "../src/renderer/AtlasReviewOverview";
import { AtlasReviewTiming } from "../src/renderer/AtlasReviewTiming";

const report: AtlasGameBreakdown = {
  players: ["Nasus", "Master Yi"], partial: false, scores: [], points: [], resources: [], markers: [],
  hand: [], spells: [], handComplete: false, spellsComplete: false,
};
const match: OverviewMatch = {
  myChampion: "Nasus", opponentChampion: "Master Yi", myName: "", opponentName: "",
  games: [{gameNumber: 1, result: "Win", myPoints: 8, oppPoints: 7}, {gameNumber: 2, result: "Loss", myPoints: 0, oppPoints: 8}],
};

describe("visual game overview", () => {
  it("uses the selected game's saved result, including zero, with the correct legends", () => {
    const markup = renderToStaticMarkup(<ReviewScoreboard breakdown={report} gameNumber={2} match={match} />);
    expect(markup).toContain('aria-label="Nasus 0, Master Yi 8"');
    expect(markup).toContain('data-result="Loss"');
    expect(markup.match(/class="review-legend-portrait"/g)).toHaveLength(2);
  });
  it("labels the last observation separately and leaves a missing score open", () => {
    const available = { ...report, scores: [{turn: 5, values: [3, 2] as [number, number]}] };
    const markup = renderToStaticMarkup(<ReviewScoreboard breakdown={available} gameNumber={3} match={match} />);
    expect(markup).toContain('aria-label="Nasus 3, Master Yi 2"');
    expect(markup).toContain("Last recorded score");
    expect(markup).not.toContain("Recorded result");
    const absent = renderToStaticMarkup(<ReviewScoreboard breakdown={report} gameNumber={3} match={match} />);
    expect(absent).not.toContain("Last recorded score");
    expect(absent).not.toContain("Recorded result");
  });
  it("totals only recorded positive plays and keeps unidentified battlefields separate", () => {
    const breakdown: AtlasGameBreakdown = { ...report, points: [
      {side: 0, amount: 1, kind: "conquer", battlefield: "Rockfall Path", turn: 3},
      {side: 0, amount: 2, kind: "hold", battlefield: "Rockfall Path", turn: 4},
      {side: 0, amount: -1, kind: "adjustment", battlefield: "Rockfall Path", turn: 5},
      {side: 1, amount: 2, kind: "score", turn: 5},
    ] };
    const markup = renderToStaticMarkup(<BattlefieldPoints breakdown={breakdown} onMoment={() => {}} />);
    expect(markup).toContain("Nasus · 3 recorded points · Rockfall Path");
    expect(markup).toContain("Master Yi · 2 recorded points · Battlefield unrecorded");
    expect(renderToStaticMarkup(<BattlefieldPoints breakdown={report} onMoment={() => {}} />)).toBe("");
  });
});

describe("Atlas action clock display", () => {
  it("compares clocks and links to the turn where the local clock ran longest, including an opposing turn", () => {
    const breakdown: AtlasGameBreakdown = { ...report, timing: {
      source: "completed-game", localFirst: true, totalsMs: [73500, 29000], gameDurationMs:132500, beforePlayMs:30000,
      turns: [
        {turn: 1, activeSide: 0, actionMs: [10000, 2000]},
        {turn: 2, activeSide: 1, actionMs: [63500, 27000]},
      ],
    }};
    const markup = renderToStaticMarkup(<AtlasReviewTiming breakdown={breakdown} onMoment={() => {}} />);
    expect(markup).toContain("Game duration 2m 13s");
    expect(markup).toContain("30s before play began");
    expect(markup).toContain("<dt>You</dt><dd>1m 14s</dd>");
    expect(markup).toContain("<dt>Opponent</dt><dd>29s</dd>");
    expect(markup).toContain("Show turn 2, your longest recorded action time, in the game log");
    expect(markup).toContain("<td>Opponent</td><td>1m 4s</td><td>27s</td>");
    expect(markup).not.toContain("Time outside recorded turns");
  });
  it("shows unassigned action time when a turn boundary is missing", () => {
    const breakdown: AtlasGameBreakdown = {...report,timing:{source:"completed-game",localFirst:true,
      totalsMs:[12000,9000],turns:[{turn:3,activeSide:0,actionMs:[5000,9000]}]}};
    const markup = renderToStaticMarkup(<AtlasReviewTiming breakdown={breakdown} onMoment={() => {}} />);
    expect(markup).toContain("Time outside recorded turns</th><td>7s</td><td>0s</td>");
    expect(markup).not.toContain("Game duration");
  });
  it("distinguishes a partial last reading from an unknown clock and uses names when perspective is unknown", () => {
    const breakdown: AtlasGameBreakdown = { ...report, timing: {source: "last-recorded", localFirst: false, totalsMs: [0, 400], turns: []} };
    const markup = renderToStaticMarkup(<AtlasReviewTiming breakdown={breakdown} onMoment={() => {}} />);
    expect(markup).toContain("last clock readings captured");
    expect(markup).toContain("<dt>Nasus</dt><dd>0s</dd>");
    expect(markup).toContain("<dt>Master Yi</dt><dd>&lt;1s</dd>");
    expect(markup).not.toContain("<table>");
    const absent = renderToStaticMarkup(<AtlasReviewTiming breakdown={report} onMoment={() => {}} />);
    expect(absent).toContain("weren’t recorded");
    expect(absent).not.toContain("<dd>");
  });
});
