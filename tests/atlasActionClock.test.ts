import { describe, expect, it } from "vitest";
import { atlasGameTiming, readAtlasActionClock } from "../src/shared/atlasActionClock";
import { readAtlasBreakdownEvidence } from "../src/shared/atlasBreakdownEvidence";
import { gameBreakdown } from "../src/shared/atlasGameBreakdown";

const start = 1_810_000_000_000;
const players = [{id:"b", name:"Second"}, {id:"a", name:"First"}];
const evidence = (packets: object[]) => readAtlasBreakdownEvidence({messages: packets.map((parsed, seq) =>
  ({ seq, ts: start + seq * 2300, dir: "in", parsed }))});
function clock(a: number, b: number, add = 0, scopeKey = "ONE:1") {
  return {scopeKey, totals:{a,b}, activeTargets:[{playerId:"b",reason:"chain"}],
    runningSince:start+a+b, serverNow:start+a+b+add};
}
const shell = (room: string, number: number, extra: object = {}) => ({
  type:"room_shell_sync", gameInstanceId:room, sessionDoc:{
    roomCode:room, gameNumber:number, seriesId:"series", viewer:{role:"player",playerId:"a"},
    publicPlayers:players, ...extra
  }
});
function snapshot(sequence: number, timing?: ReturnType<typeof clock>, state: object = {}, room = "ONE") {
  return {type:"authoritative_snapshot",sequence,gameInstanceId:room,actionClock:timing,snapshot:{players,...state}};
}
function move(sequence: number, action: string, timing: ReturnType<typeof clock> | undefined, fields: object = {}) {
  return {type:"authoritative_patch_commit", sequence, baseSequence:sequence-1, gameInstanceId:"ONE",
    action:{type:action},actionClock:timing,patch:{operations:[{op:"set_room_fields",fields}]}};
}
const turn = (n: number) => ({turnNumber:n, activeTurnPlayerId: n % 2 ? "a" : "b", phase:"in_game"});
const setup = [shell("ONE",1),snapshot(0,clock(0,0)),move(1,"submit_mulligan",clock(0,0),turn(1))];
const finish = {bo3CompletedGames:[{gameNumber:1,actionClockMsByPlayerId:{a:6000,b:9000}}]};

describe("recorded Atlas action time", () => {
  it("uses both native clocks on each turn, adds the running interval and closes the last turn at the official room result", () => {
    const [game]=evidence([...setup,
      move(2,"chain_add",clock(1000,1000)), move(3,"end_turn",clock(3000,2000,1000),turn(2)),
      move(4,"move_card",clock(4000,6000)),shell("ONE",1,finish),
      snapshot(4,clock(6000,9000,15000),turn(2))
    ]);
    const result=gameBreakdown(game,undefined,undefined,{id:"one",gameNumber:1,entries:[]},false);
    expect(result.timing).toMatchObject({source:"completed-game",localFirst:true,totalsMs:[6000,9000],turns:[
      {turn:1,activeSide:0,actionMs:[3000,3000]},{turn:2,activeSide:1,actionMs:[3000,6000]}
    ]});
  });

  it("reports a late snapshot as the last reading, even if it repeats the board revision; a concession can settle it", () => {
    const since = start+4000;
    const samples=[shell("ONE",1),snapshot(0,clock(2000,2000),turn(7)),snapshot(0,clock(2000,2000,7000),turn(7))];
    const [partial] = evidence(samples);
    expect(atlasGameTiming(partial,["a","b"])).toMatchObject({source:"last-recorded",totalsMs:[2000,9000],turns:[]});
    const [ended]=evidence([...samples,snapshot(0,clock(2000,2000,9000),{
      ...turn(7),gameHistoryEndedAt:since+8000,gameOutcome:{reason:"concession",winnerPlayerIds:["b"]}
    })]);
    expect(atlasGameTiming(ended,["b","a"])).toMatchObject({source:"completed-game",totalsMs:[10000,2000],localFirst:false,turns:[]});
  });

  it("skips turns when a clock, boundary, or native sequence is missing, and resumes on a later complete turn", () => {
    const [game]=evidence([...setup,move(2,"end_turn",undefined,turn(2)),move(3,"end_turn",clock(2000,2000),turn(3)),
      move(5,"end_turn",clock(3000,3000),turn(4)),move(6,"end_turn",clock(4000,4000),turn(5)),
      move(7,"end_turn",clock(5000,4000),turn(6))]);
    expect(atlasGameTiming(game,["a","b"])).toMatchObject({
      source:"last-recorded", totalsMs:[5000,4000], turns:[{turn:5,actionMs:[1000,0]}]
    });
  });

  it("retains the last clock on a repeated board when later packets have no clock", () => {
    const samples = [shell("ONE",1), snapshot(0,clock(2000,2000),turn(7))];
    const laterBoard = move(1,"move_card",undefined);
    const [partial] = evidence([...samples,snapshot(0,clock(2000,2000,7000),turn(7)),
      snapshot(0,clock(2000,2000),turn(7)),laterBoard]);
    expect(atlasGameTiming(partial,["a","b"])).toMatchObject({source:"last-recorded",totalsMs:[2000,9000]});
    const [complete] = evidence([...samples,snapshot(0,clock(2000,2000,9000),{
      ...turn(7),gameHistoryEndedAt:start+12000,gameOutcome:{reason:"concession",winnerPlayerIds:["a"]}
    }),laterBoard]);
    expect(atlasGameTiming(complete,["a","b"])).toMatchObject({source:"completed-game",totalsMs:[2000,10000]});
  });

  it("counts time spent on a recorded rewind inside a turn whose native clocks keep running", () => {
    const play = {...move(2,"move_card",clock(1200,1000)), patch:{operations:[
      {op:"log_insert",entries:[{id:"played",text:"Played a unit"}]}
    ]}};
    const undo = {...move(3,"rewind_last_action",clock(3000,2200)), patch:{operations:[
      {op:"log_remove",entryIds:["played"]}
    ]}};
    const [game] = evidence([...setup,play,undo,move(4,"end_turn",clock(5000,3000),turn(2))]);
    expect(atlasGameTiming(game,["a","b"])?.turns).toMatchObject([{turn:1,actionMs:[5000,3000]}]);
  });

  it("closes the last turn on a single terminal revision, but leaves missing edits and player changes unassigned", () => {
    const room = shell("ONE",1,{createdAt:start-4000});
    const play = [room,...setup.slice(1),move(2,"end_turn",clock(1000,2000),turn(2))];
    const terminal = (sequence: number, activePlayer = "b") => snapshot(sequence,clock(6000,9000),{
      ...turn(2),activeTurnPlayerId:activePlayer,gameHistoryStartedAt:start,gameHistoryEndedAt:start+15000,
      gameOutcome:{reason:"concession",winnerPlayerIds:["a"]}
    });
    const [complete] = evidence([...play,terminal(3)]);
    expect(complete.frames.at(-1)?.gap).toBe(true);
    expect(atlasGameTiming(complete,["a","b"])).toMatchObject({source:"completed-game",totalsMs:[6000,9000],
      gameDurationMs:19000,beforePlayMs:4000,turns:[
        {turn:1,actionMs:[1000,2000]}, {turn:2,actionMs:[5000,7000]}
      ]});
    for (const last of [terminal(4),terminal(3,"a")]) {
      const [gap] = evidence([...play,last]);
      expect(atlasGameTiming(gap,["a","b"])?.turns).toMatchObject([{turn:1,actionMs:[1000,2000]}]);
    }
    const dropped = readAtlasBreakdownEvidence({messages:[...play.map((parsed,seq)=>({seq,dir:"in",parsed})),
      {seq:play.length,type:"authoritative_patch_commit",drop:true},{seq:play.length+1,dir:"in",parsed:terminal(3)}]});
    expect(atlasGameTiming(dropped[0],["a","b"])?.turns).toHaveLength(1);
  });

  it("drops rewound turn boundaries and refuses clock data for the wrong game or player", () => {
    const [game] = evidence([...setup,move(2,"end_turn",clock(2000,1000),turn(2)),
      move(3,"rewind_last_action",clock(2000,1500),turn(1)),move(4,"end_turn",clock(3000,2000),turn(2)),
      move(5,"end_turn",clock(4000,3000),turn(3)),move(6,"move_card",clock(100,100,0,"OTHER:3"))]);
    expect(atlasGameTiming(game,["a","b"])?.turns).toMatchObject([{turn:2,actionMs:[1000,1000]}]);
    expect(atlasGameTiming(game,["c","b"])).toBeUndefined();
    expect(readAtlasActionClock({...clock(1,2),activeTargets:[{playerId:"c"}]},"ONE:1")).toBeUndefined();
    expect(readAtlasActionClock(clock(-1,2),"ONE:1")).toBeUndefined();
    expect(readAtlasActionClock(clock(0,0),"OTHER:1")).toBeUndefined();
  });

  it("accepts a later room's previous-game total only in the same series, without assigning its tail to a turn", () => {
    const history = [shell("ONE",1),snapshot(0,clock(500,100),turn(5))];
    const [same] = evidence([...history,shell("TWO",2,finish)]);
    expect(atlasGameTiming(same,["a","b"])).toMatchObject({source:"completed-game",totalsMs:[6000,9000],turns:[]});
    const [other] = evidence([...history,shell("TWO",2,{...finish,seriesId:"other"})]);
    expect(atlasGameTiming(other,["a","b"])).toMatchObject({source:"last-recorded",totalsMs:[500,100]});
    const [noClock] = evidence([shell("ONE",1),snapshot(0,undefined,turn(2)),move(1,"end_turn",undefined,turn(3))]);
    expect(atlasGameTiming(noClock,["a","b"])).toBeUndefined();
  });

  it("takes game duration from the matched completed room and handles a repeated terminal snapshot", () => {
    const [first] = evidence([shell("ONE",1,{createdAt:start-5000}),snapshot(0,clock(0,0),{gameHistoryStartedAt:start}),
      shell("TWO",2,{createdAt:start+30000,bo3CompletedGames:[
        {gameNumber:1,durationMs:20000,actionClockMsByPlayerId:{a:6000,b:9000}}
      ]})]);
    expect(atlasGameTiming(first,["a","b"])).toMatchObject({gameDurationMs:20000,beforePlayMs:5000,turns:[]});
    const [last] = evidence([shell("ONE",1,{createdAt:start-4000}),snapshot(0,clock(0,0),turn(1)),
      snapshot(0,clock(500,1500),{...turn(1),gameHistoryStartedAt:start,gameHistoryEndedAt:start+2000,
        gameOutcome:{reason:"concession",winnerPlayerIds:["a"]}})]);
    expect(atlasGameTiming(last,["a","b"])).toMatchObject({gameDurationMs:6000,beforePlayMs:4000,totalsMs:[500,1500]});
  });
});
