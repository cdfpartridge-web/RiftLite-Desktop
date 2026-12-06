import { describe, expect, it } from "vitest";
import { gameBreakdown } from "../src/shared/atlasGameBreakdown";
import type { AtlasEvidenceFrame, AtlasEvidenceGame } from "../src/shared/atlasBreakdownEvidence";
import { buildAtlasReview } from "../src/shared/atlasReview";
import { atlasBreakdownVideoMoment, loadAtlasMatchGameLog } from "../src/shared/atlasMatchGameLog";
import type { InsightDecisionContext, MatchInsightContext, ReplayRecord, ReplayStructuredEvent } from "../src/shared/types";
import { savedMatch, startedAt } from "./fixtures/atlasHistory";

const frame = (seq: number, change: Partial<AtlasEvidenceFrame>): AtlasEvidenceFrame => ({
  seq, at: startedAt+seq*1000, sequence:seq, turn:1, activePlayerId:"a", actionType:"", operations:[], logs:[], gap:false, undone:false, reversesSeqs:[], ...change
});
const players = [{id:"a",name:"Local"}, {id:"b",name:"Other"}];
const snapshot = {players:players.map(p=>({...p,board:{score:0,runeArea:[{id:"r",exhausted:false}]}})),chainEntries:[]};
const native = (frames:AtlasEvidenceFrame[]):AtlasEvidenceGame => ({gameNumber:1,gameInstanceId:"g",players,viewerPlayerId:"a",perspectiveRestricted:false,frames,partial:false,ended:true});
const logGame = {id:"one",gameNumber:1,entries:[]};
const note = (change:Partial<InsightDecisionContext>): InsightDecisionContext => ({id:"note",gameNumber:1,source:"live-flag",family:"other",note:"Hold Defy?",createdAt:new Date(startedAt).toISOString(),...change});
const decisions = (...items:InsightDecisionContext[]):MatchInsightContext => ({version:1,capturedWithEnhancedInsights:true,decisions:items,updatedAt:new Date(startedAt).toISOString()});
const replay = (overrides:Partial<ReplayRecord>={}):ReplayRecord => ({id:"replay",matchId:"one",platform:"atlas",capturedAt:new Date(startedAt).toISOString(),title:"Game",players:{me:"Local",opponent:"Other"},events:[],...overrides});

describe("Atlas game breakdown beside the retained game log", () => {
  it("separates a payment from a standalone recycle, tracks end-turn ready runes and attaches scoring to its battlefield", () => {
    const report = gameBreakdown(native([
      frame(0,{snapshot}),
      frame(1,{actionType:"payment_batch",logs:[{id:"pay",at:startedAt+1000,actorId:"a",text:"Local paid 2E / 1P — Exhaust 2 · Recycle 1 Calm rune."}]}),
      frame(2,{actionType:"rune_batch",logs:[{id:"rune",at:startedAt+2000,actorId:"b",text:"Other recycled 2 Mind runes."}]}),
      frame(3,{actionType:"conquer",operations:[{op:"set_board_fields",playerId:"a",fields:{score:1}}],logs:[{id:"point",at:startedAt+3000,actorId:"a",text:"Local conquered Star Spring and scored 1."}]}),
      frame(4,{turn:2,activePlayerId:"b",actionType:"end_turn"}),
    ]),undefined,undefined,logGame,false);
    expect(report.resources).toMatchObject([
      {side:0,kind:"payment",energy:2,power:1,exhausted:2,recycled:1,recycledByDomain:{Calm:1}},
      {side:1,kind:"runes",recycled:2,onOpponentTurn:true}, {side:0,turn:1,kind:"turn-end",ready:1}
    ]);
    expect(report.points).toMatchObject([{side:0,kind:"conquer",amount:1,battlefield:"Star Spring",logId:"point"}]);
    expect(report.scores.map(s=>s.values)).toEqual([[1,0],[1,0]]);
  });
  it("does not award points across a gap, infer a hold from a turn change, or double-count a reverted payment", () => {
    const b=gameBreakdown(native([frame(0,{snapshot}),frame(1,{undone:true,logs:[{id:"undone",at:startedAt,actorId:"a",text:"Local paid 5E — Exhaust 5."}]}),
      frame(3,{turn:5,gap:true,snapshot:{players:players.map(p=>({...p,board:{score:3}}))}}),
      frame(4,{turn:6,actionType:"end_turn",activePlayerId:"b",operations:[{op:"set_board_fields",playerId:"b",fields:{score:4}}]})]),undefined,undefined,logGame,false);
    expect(b.scores.map(s=>s.values)).toEqual([[0,0],[3,3],[3,4]]);
    expect(b.scores[1].gapBefore).toBe(true);
    expect(b.points).toMatchObject([{kind:"score",amount:1}]);
    expect(b.resources).toEqual([]);
  });
  it("shows current notes and separate game numbers with no raw footage, including old capture mulligans", () => {
    const match={...savedMatch(),id:"one",insightContext:decisions(note({note:"Newest wording"}),note({id:"next",gameNumber:2}))};
    const saved=replay({matchSnapshot:{...match,insightContext:decisions(note({note:"Old wording"}))},structuredEvents:[
      {id:"mul",gameNumber:1,type:"mulligan",side:"me",capturedAt:match.capturedAt,evidence:{confidence:"confirmed"},mulligan:{kept:[{name:"Defy"}]}}
    ] as ReplayStructuredEvent[]});
    const result=buildAtlasReview({match,replay:saved});
    expect(result.games.map(g=>g.breakdown?.markers.map(m=>m.note))).toEqual([["Newest wording"],["Hold Defy?"]]);
    expect(result.games[0].breakdown?.hand).toMatchObject([{opening:"kept",name:"Defy",outcome:"last seen"}]);
    expect(result.games[0].breakdown?.partial).toBe(true);
  });
  it("remaps notes added to a repaired third game without showing the first game's notes there", async () => {
    const original={...savedMatch(),id:"three",insightContext:decisions(note({id:"source",gameNumber:1,note:"Original game"}))};
    const match={...original,id:"combined",combinedFromMatchIds:["one","two","three"],insightContext:decisions(note({id:"third",gameNumber:3,note:"Third only"}),note({id:"wrong",gameNumber:1,note:"First only"}))};
    const log=await loadAtlasMatchGameLog(match,[{matchId:"three",replay:replay({matchId:"three",matchSnapshot:original})}],async()=>undefined,buildAtlasReview);
    expect(log.games.map(g=>[g.gameNumber,g.breakdown?.markers.map(m=>m.note)])).toEqual([[3,["Original game","Third only"]]]);
  });
  it("uses a uniquely recorded room for a live marker with a stale game number", () => {
    function board(gameNumber: number, second: number, sequence: number) {
      return { ts: startedAt + second * 1000, parsed: { type: "authoritative_snapshot", payload: {
        gameInstanceId: "room-" + gameNumber, gameNumber, sequence,
        snapshot: { ...snapshot, gameNumber, turnNumber: 1, activeTurnPlayerId: "a" }
      } } };
    }
    const match = { ...savedMatch(), format: "Bo3" as const, insightContext: decisions(
      note({ id: "first", capturedAt: new Date(startedAt + 2000).toISOString() }),
      note({ id: "later", capturedAt: new Date(startedAt + 22000).toISOString() }),
      note({ id: "untimed" })
    ) };
    const messages = [board(1, 1, 0), board(1, 4, 1), board(3, 20, 0), board(3, 24, 1)];
    const review = buildAtlasReview({ match, payload: { messages } });
    expect(review.games.map(g => g.breakdown?.markers.map(m => m.id).sort())).toEqual([["first", "untimed"], ["later"]]);
    const overlapping = buildAtlasReview({ match, payload: { messages: [...messages, board(1, 23, 2)] } });
    expect(overlapping.games.find(g => g.gameNumber === 1)?.breakdown?.markers.map(m => m.id)).toContain("later");
  });
  it("seeks only within the correct segment's recorded video", () => {
    const match={...savedMatch(),combinedFromMatchIds:["one","two"]};
    const segments=[{matchId:"one",replay:replay({video:{startedAt:new Date(startedAt).toISOString(),durationMs:5000} as ReplayRecord["video"]})}];
    expect(atlasBreakdownVideoMoment(match,segments,1,startedAt+3000)?.timeMs).toBe(3000);
    expect(atlasBreakdownVideoMoment(match,segments,1,startedAt-1)).toBeUndefined();
    expect(atlasBreakdownVideoMoment(match,segments,2,startedAt+3000)).toBeUndefined();
  });
});
