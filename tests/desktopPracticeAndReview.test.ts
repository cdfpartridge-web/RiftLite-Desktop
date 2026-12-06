import { afterAll, describe, expect, it, vi } from "vitest";
import { editedReviewSummary, scorepadInboxEntryToDraft, normalizeReviewDraft, reviewCaptureConfidence } from "../src/renderer/App";
import { createDefaultSettings } from "../src/shared/settingsDefaults";
import { matchingPracticeMoments, readPracticeMoments, removePracticeMoment, resolvePracticeMatch, savePracticeMoment, type PracticeMoment } from "../src/renderer/savedPracticeMoments";
import type { MatchDraft } from "../src/shared/types";

vi.hoisted(() => vi.stubGlobal("document", { getElementById: () => ({}) }));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock("../src/renderer/rendererCrashLogging", () => ({ installRendererCrashLogging: vi.fn(), reportRendererCrash: vi.fn() }));
afterAll(() => vi.unstubAllGlobals());

function ingest(games: object[], result: string, finishedEarly?: boolean) {
  return scorepadInboxEntryToDraft({id:"test", match:{games, result, format:"Bo3", finishedEarly}}, createDefaultSettings(), [])!;
}
const win = {result:"Win",myPoints:8,oppPoints:3,myBattlefield:"Mine",oppBattlefield:"Theirs",wentFirst:"2nd"};
const loss = {...win,result:"Loss",myPoints:5,oppPoints:8};

describe("phone series reviewed on desktop", () => {
  it("keeps an explicit conceded or timed match outcome distinct from the individual scores", () => {
    for (const result of ["Win","Draw","Loss"]) {
      expect(normalizeReviewDraft(ingest([win,loss], result, true))).toMatchObject({format:"Bo3",score:"1-1",result});
    }
    const early = normalizeReviewDraft(ingest([win], "Draw", true));
    expect(early).toMatchObject({format:"Bo3",score:"1-0",result:"Draw"});
    expect(early.games).toHaveLength(1);
    const corrected = normalizeReviewDraft(ingest([win,win], "Draw", true));
    expect(editedReviewSummary(early, corrected.games)).toEqual({result:"Draw", score:"2-0"});
    expect(editedReviewSummary(corrected, early.games)).toEqual({result:"Draw", score:"1-0"});
    expect(editedReviewSummary(early, early.games, "Bo1")).toEqual({result:"Win", score:"1-0"});
  });
  it("keeps existing imports on their calculated result", () => {
    expect(ingest([win,win], "Loss")).toMatchObject({result:"Win",score:"2-0"});
    expect(ingest([win,win], "invalid", true)).toMatchObject({result:"Win"});
  });
  it("keeps a zero-point draw explicitly entered on the phone, including its place in a series", () => {
    const draw = {...win, result:"Draw", myPoints:0, oppPoints:0};
    const solo = scorepadInboxEntryToDraft({id:"draw", match:{format:"Bo1", result:"Draw", games:[draw]}}, createDefaultSettings(), [])!;
    expect(normalizeReviewDraft(solo)).toMatchObject({result:"Draw", score:"0-0-1", games:[{result:"Draw", myPoints:0, oppPoints:0}]});
    const series = normalizeReviewDraft(ingest([draw,win,loss], "Draw"));
    expect(series.games.map(game => [game.gameNumber, game.result])).toEqual([[1,"Draw"],[2,"Win"],[3,"Loss"]]);
    expect(series).toMatchObject({result:"Draw", score:"1-1-1"});
    const captured = normalizeReviewDraft({...series, source:"capture"});
    expect(captured.games.map(game => game.result)).toEqual(["Win","Loss"]);
    expect(normalizeReviewDraft({...solo, source:"capture"}).games[0].result).toBe("Incomplete");
  });
  it("distinguishes retained event coverage from an actionable missing field", () => {
    const draft = {...ingest([win,loss,win], "Win"), opponentName:"Opponent", myChampion:"Sett", opponentChampion:"Diana"};
    expect(reviewCaptureConfidence(draft,draft.games,false)).toMatchObject({issues:[],label:"Match details complete",coverage:expect.stringContaining("Limited")});
    const incomplete = draft.games.map((game,i)=>i===2 ? {...game,oppPoints:undefined} : game);
    expect(reviewCaptureConfidence(draft,incomplete,false).issues).toEqual([{label:"Check Game 3 score",selector:'[data-review-score="3-opp"]'}]);
  });
});

describe("practice queue on one device", () => {
  it("survives rereading, deduplicates a live marker when the series is saved, and removes only the chosen moment", () => {
    const values = new Map<string,string>();
    const storage:Storage = {get length(){return values.size;},key:i=>[...values.keys()][i]??null,
      getItem:k=>values.get(k)??null,setItem:(k,v)=>{values.set(k,v);},removeItem:k=>{values.delete(k);},clear:()=>values.clear()};
    vi.stubGlobal("window", new EventTarget()); vi.stubGlobal("localStorage",storage);
    const live:PracticeMoment = {capturedAt:"2026-11-26T15:38:00Z",gameNumber:3,markerId:"8af91e24-1ef9-41b2-a6d6-ae8f6ff2b442",anchor:{at:50},label:"Play",question:"Hold?",savedAt:10};
    savePracticeMoment(live);
    const final = {...live,matchId:"saved",capturedAt:"2026-11-26T15:38:01Z",anchor:{at:50,turn:7},savedAt:30};
    expect(matchingPracticeMoments(final, storage).map(moment => moment.question)).toEqual(["Hold?"]);
    savePracticeMoment(final);
    expect(matchingPracticeMoments({...final, matchId:"different"}, storage)).toEqual([]);
    savePracticeMoment({...live,gameNumber:1,markerId:"first",savedAt:20});
    expect(readPracticeMoments(storage).map(m=>[m.matchId,m.gameNumber,m.anchor?.turn,m.savedAt])).toEqual([["saved",3,7,10],[undefined,1,undefined,20]]);
    const match = {...ingest([win],"Win",true),id:"saved",capturedAt:live.capturedAt};
    expect(resolvePracticeMatch(live,[match])).toBe(match);
    expect(resolvePracticeMatch(live,[match,{...match,id:"other"}])).toBeUndefined();
    expect(resolvePracticeMatch({...live,matchId:"missing"},[match])).toBeUndefined();
    expect(resolvePracticeMatch(live,[{...match,keepReplay:false}])).toBeUndefined();
    removePracticeMoment(readPracticeMoments(storage)[0]);
    expect(readPracticeMoments(storage).map(m=>m.markerId)).toEqual(["first"]);
  });
});

