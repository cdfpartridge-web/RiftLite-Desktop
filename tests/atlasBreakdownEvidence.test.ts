import { describe, expect, it } from "vitest";
import { readAtlasBreakdownEvidence } from "../src/shared/atlasBreakdownEvidence";

const start = 1_790_000_000_000;
const frame = (seq: number, parsed: object, dir = "in") => ({seq, ts: start + seq * 500, parsed, dir});
const log = (id: string, text: string, turn = 3) => ({id, text, turnNumber: turn, authorPlayerId: "a"});
const patch = (sequence: number, actionType: string, operations: object[]) => ({
  type:"authoritative_patch_commit", sequence, baseSequence:sequence - 1, action:{type: actionType}, patch:{operations},
});
const insert = (id: string, message: string) => ({op:"log_insert", entries:[log(id,message)]});
const state = {players:[{id:"a",name:"Alpha"},{id:"b",name:"Beta"}],turnNumber:3,activeTurnPlayerId:"a",phase:"in_game"};
const snapshot = (sequence: number, room = "room", entries: object[] = []) => ({
  type:"authoritative_snapshot", gameInstanceId:room, sequence, snapshot:state, gameplayLog:entries,
});

describe("post-game Atlas wire evidence", () => {
  it("uses authoritative actions once, keeps same-name plays with different log ids, and separates reused rooms", () => {
    const room = "room";
    const messages = [
      frame(1, {type:"join_game",gameInstanceId:room,viewerRole:"player",playerId:"a"},"out"),
      frame(2,snapshot(0)), frame(3,patch(1,"chain_add",[insert("one","Played Defy.")])),
      frame(4,patch(1,"chain_add",[insert("one","Played Defy.")])),
      frame(5,patch(2,"chain_add",[insert("two","Played Defy.")])),
      frame(6,snapshot(2,room,[log("two","Played Defy."),log("one","Played Defy.")])),
      frame(7,snapshot(0)), frame(8,patch(1,"chain_add",[insert("one","Game 2 play.")])),
    ];
    const result = readAtlasBreakdownEvidence({messages, capture:{lifecycle:{games:[
      {gameNumber:1,source:{fromSeq:1,toSeq:6}}, {gameNumber:2,source:{fromSeq:7,toSeq:8}},
    ]},match:{games:[{gameNumber:1,result:"win"},{gameNumber:2,result:"incomplete"}]}}});
    expect(result.map(g => [g.gameNumber,g.ended,g.partial])).toEqual([[1,true,false],[2,false,false]]);
    expect(result[0].viewerPlayerId).toBe("a");
    expect(result[0].frames.flatMap(f=>f.logs.map(e=>e.id))).toEqual(["one","two"]);
    expect(result[1].frames.flatMap(f=>f.logs.map(e=>e.text))).toEqual(["Game 2 play."]);
  });

  it("marks skipped native sequences and clears stale turn/actor context, then recovers from a snapshot", () => {
    const [g] = readAtlasBreakdownEvidence({messages:[
      frame(0,snapshot(0)), frame(1,patch(2,"draw_cards",[insert("x","Drew a card.")])),
      frame(2,snapshot(2,"room",[log("x","Drew a card.")])),
      frame(3,patch(3,"move_card",[])),
    ]});
    expect(g.partial).toBe(true);
    expect(g.frames.map(f=>[f.gap,f.turn])).toEqual([[false,3],[true,undefined],[false,3],[false,3]]);
  });

  it("only marks the matching series' game as completed after moving between rooms", () => {
    const shell = (room: string, seriesId: string, completed: boolean) => ({
      type:"room_shell_sync", gameInstanceId:room, sessionDoc:{
        roomCode:room, seriesId, gameNumber:1, bo3CompletedGames:completed ? [{gameNumber:1}] : []
      }
    });
    const games = readAtlasBreakdownEvidence({capture:{match:{games:[{gameNumber:1,result:"win"}]}}, messages:[
      frame(0,shell("first","one",false)), frame(1,snapshot(0,"first")),
      frame(2,shell("second","two",false)), frame(3,snapshot(0,"second")),
      frame(4,shell("second","two",true)),
    ]});
    expect(games.map(game => [game.gameInstanceId,game.ended])).toEqual([["first",false],["second",true]]);
  });

  it("removes reverted actions but preserves routine log rollover and honours redos", () => {
    const [g] = readAtlasBreakdownEvidence({messages:[
      frame(0,snapshot(0)), frame(1,patch(1,"draw_cards",[insert("d","Drew a card.")])),
      frame(2,patch(2,"rewind_last_action",[{op:"log_remove",entryIds:["d"]},insert("r","Rewound.")])),
      frame(3,patch(3,"forward_last_action",[{op:"log_remove",entryIds:["r"]},insert("d","Drew a card.")])),
      frame(4,patch(4,"payment_batch",[insert("p","Paid 2 Energy."),{op:"log_remove",entryIds:["d"]}])),
      frame(5,patch(5,"rewind_last_action",[{op:"log_remove",entryIds:["p"]},insert("r2","Rewound.")])),
    ]});
    expect(g.frames[1].undone).toBe(false);
    expect(g.frames[1].logs[0].id).toBe("d");
    expect(g.frames[2].reversesSeqs).toEqual([1]);
    expect(g.frames[4]).toMatchObject({undone:true, logs:[]});
    expect(g.frames[5].reversesSeqs).toEqual([4]);
  });

  it("keeps mid-game snapshot and confirmed actor/log time; rejects spectator or conflicting identities", () => {
    const [g] = readAtlasBreakdownEvidence({messages:[
      frame(0,{type:"room_shell_sync",gameInstanceId:"room",sessionDoc:{viewer:{role:"spectator"},selfPlayer:{id:"a"}}}),
      frame(1,snapshot(20)), frame(2,patch(21,"chain_add",[insert("c","Played Defy.")])),
    ]});
    expect(g).toMatchObject({perspectiveRestricted:true,partial:true});
    expect(g.viewerPlayerId).toBeUndefined();
    expect(g.frames[1]).toMatchObject({at:start+1000,turn:3,actorId:"a",logs:[{id:"c",at:start+1000}]});
  });
});

