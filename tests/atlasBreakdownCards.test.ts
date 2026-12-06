import { describe, expect, it } from "vitest";
import { getAtlasBreakdownCards } from "../src/shared/atlasBreakdownCards";
import type { AtlasEvidenceFrame, AtlasEvidenceGame, AtlasWireRecord } from "../src/shared/atlasBreakdownEvidence";

const players = [{id:"me",name:"LeBlanc"},{id:"them",name:"Jax"}];
const card = (id:string, name:string, type="spell") => ({id,name,type});
const insert = (zone:string, cards:AtlasWireRecord[], playerId="me") => ({op:"zone_insert",playerId,zone,cards});
const remove = (zone:string, cardIds:string[], playerId="me") => ({op:"zone_remove",playerId,zone,cardIds});
const chain = (id:string, name:string, extra:AtlasWireRecord = {}) => ({id,card:card("chain-"+id,name),sourceCardId:id,fromZone:"hand",byPlayerId:"me",...extra});
const cast = (...entries:AtlasWireRecord[]) => ({op:"chain_insert",index:0,entries});
function frame(seq:number, turn:number | undefined, actionType:string, operations:AtlasWireRecord[], extra:Partial<AtlasEvidenceFrame> = {}):AtlasEvidenceFrame {
  return {seq,at:1000+seq,turn,phase:"in_game",actionType,operations,logs:[],gap:false,undone:false,reversesSeqs:[],...extra};
}
function snapshot(seq:number, mine:AtlasWireRecord[], theirs:AtlasWireRecord[] = []):AtlasEvidenceFrame {
  return frame(seq,seq ? 5 : undefined,"",[],{phase:seq ? "in_game" : "mulligan",snapshot:{chainEntries:[],players:[
    {...players[0],seat:0,selectedBattlefield:"Star Spring",board:{hand:mine}},
    {...players[1],seat:1,board:{hand:theirs}},
  ]}});
}
function game(frames:AtlasEvidenceFrame[], extra:Partial<AtlasEvidenceGame> = {}):AtlasEvidenceGame {
  return {gameNumber:1,gameInstanceId:"g",viewerPlayerId:"me",players,perspectiveRestricted:false,partial:false,ended:true,frames,...extra};
}

describe("Atlas breakdown card evidence",()=>{
  it("keeps observation times without labelling a turn message or a historic snapshot row as the card’s log entry", () => {
    const result = getAtlasBreakdownCards(game([
      { ...snapshot(0, [card("seen", "Cleave")]), logs: [{ id: "historic", at: 500, text: "Played Cleave." }] },
      frame(1, 3, "end_turn", [insert("hand", [card("held", "Tomb-Raider Barbara", "unit")])], {
        logs: [{ id: "turn-end", at: 1001, text: "Other player ended their turn." }],
      }),
      frame(2, 15, "end_turn", [], { logs: [{ id: "another-play", at: 1002, text: "Approved Thousand-Tailed Watcher." }] }),
    ]));
    expect(result.hand[0].entered.logId).toBeUndefined();
    expect(result.hand[1]).toMatchObject({ outcome: "still in hand",
      entered: { turn: 3, at: 1001, logId: undefined }, exited: { turn: 15, at: 1002, logId: undefined } });
  });
  it("keeps individual copies, mulligan replacements, and turn changes across both players' turns",()=>{
    const f=[
      snapshot(0,[]),
      frame(1,undefined,"choose_first_player",[insert("hand",[card("a","Sacrifice"),card("b","Ruined Rex","unit")])],{phase:"mulligan"}),
      frame(2,1,"submit_mulligan",[remove("hand",["a"]),insert("hand",[card("c","Sacrifice")]),
        {op:"set_room_fields",fields:{mulliganPlaybackByPlayerId:{me:{draws:[{kind:"refill",cardId:"c"}]}}}}]),
      frame(3,4,"end_turn",[insert("hand",[card("d","Sacrifice")])]),
      frame(4,7,"chain_add",[cast(chain("d","Sacrifice")),remove("hand",["d"])],{logs:[{id:"play",at:1004,text:"Played Sacrifice from hand."}]}),
    ];
    const result=getAtlasBreakdownCards(game(f));
    expect(result.handComplete).toBe(true);
    expect(result.hand).toMatchObject([
      {name:"Sacrifice",opening:"returned",outcome:"returned"},
      {name:"Ruined Rex",opening:"kept",outcome:"still in hand"},
      {name:"Sacrifice",opening:"replacement",outcome:"still in hand"},
      {name:"Sacrifice",entry:"drawn",turns:3,entered:{turn:4},exited:{turn:7,logId:"play"},outcome:"played"},
    ]);
    expect(new Set(result.hand.map(row=>row.id)).size).toBe(4);
  });

  it("requires private perspective, never follows an opponent hand, and bounds gaps and interrupted endings",()=>{
    const first=snapshot(0,[card("a","My card")],[card("b","Private opponent card")]);
    const next={...snapshot(5,[card("a","My card")]),gap:true};
    const g=game([first,frame(2,2,"end_turn",[]),next,frame(8,8,"end_turn",[])],{partial:true,ended:false});
    const result=getAtlasBreakdownCards(g);
    expect(result.handComplete).toBe(false);
    expect(result.hand).toMatchObject([
      {name:"My card",exited:{turn:2},outcome:"last seen",lowerBound:true},
      {name:"My card",entered:{turn:5},exited:{turn:8},turns:3,outcome:"last seen",lowerBound:true},
    ]);
    expect(getAtlasBreakdownCards({...g,perspectiveRestricted:true}).hand).toEqual([]);
    expect(getAtlasBreakdownCards({...g,viewerPlayerId:undefined}).hand).toEqual([]);
  });

  it("lists each spell play once, keeps the waiting chain separate from an explicit target, and classifies effects",()=>{
    const playing=frame(4,6,"chain_add",[cast(chain("d","Defy",{byPlayerId:"them"}))]);
    const closing=frame(5,6,"chain_resolve",[{op:"chain_remove",entryIds:["d"]}],{logs:[{id:"resolve",at:1005,text:"Chain resolved: Defy."}]});
    const room={op:"set_room_fields",fields:{pendingBattlefieldConquerAssist:{zone:"battlefieldA"}}};
    const turns=[
      snapshot(0,[]),frame(1,6,"move_card",[room]),
      frame(3,6,"chain_add",[cast(chain("s","Sacrifice"))]),playing,closing,
      frame(6,6,"chain_add",[cast(chain("p","Punch First",{targetChainEntryId:"s"}))]),
      frame(7,6,"chain_replace",[{op:"chain_replace",entries:[chain("s","Sacrifice"),chain("p","Punch First")]}]),
      frame(8,6,"chain_add",[cast(chain("gear","Example",{card:card("gear","Example","gear")}))]),
    ];
    const result=getAtlasBreakdownCards(game(turns));
    expect(result.spells.map(s=>s.name)).toEqual(["Sacrifice","Defy","Punch First"]);
    expect(result.spells[1]).toMatchObject({actor:"Jax",showdown:"Star Spring",pending:["Sacrifice"],resolved:true,combatTrick:false});
    expect(result.spells[1].target).toBeUndefined();
    expect(result.spells[2]).toMatchObject({target:"Sacrifice",combatTrick:true});
  });

  it("does not count an undone play or its inverse as an observed play or a new hand entry",()=>{
    const result=getAtlasBreakdownCards(game([
      snapshot(0,[card("a","Defy")]),
      frame(3,3,"chain_add",[cast(chain("a","Defy")),remove("hand",["a"])],{undone:true}),
      snapshot(4,[]),
      frame(5,3,"rewind_last_action",[{op:"chain_remove",entryIds:["a"]},insert("hand",[card("a","Defy")])],{reversesSeqs:[3]}),
      frame(6,4,"chain_add",[cast(chain("a","Defy")),remove("hand",["a"])]),
    ]));
    expect(result.spells.map(s=>s.turn)).toEqual([4]);
    expect(result.hand).toHaveLength(1);
    expect(result.hand[0]).toMatchObject({entry:"observed",outcome:"played",exited:{turn:4}});
  });

  it("recognises a direct typed spell play by the named instance without claiming it resolved",()=>{
    const result=getAtlasBreakdownCards(game([
      snapshot(0,[card("a","Cleave"),card("b","Guide","unit")]),
      frame(3,3,"move_card",[{op:"zone_move",cardId:"a",from:{zone:"hand",playerId:"me"},to:{zone:"trash",playerId:"me"}}],{
        logs:[{id:"direct",text:"Played Cleave from hand.",at:1003}]}),
      frame(4,4,"move_card",[{op:"zone_move",cardId:"b",from:{zone:"hand",playerId:"me"},to:{zone:"base",playerId:"me"}}],{
        logs:[{id:"unit",text:"Played Guide from hand to base.",at:1004}]}),
    ]));
    expect(result.spells).toHaveLength(1);
    expect(result.spells[0]).toMatchObject({actor:"LeBlanc",name:"Cleave",combatTrick:true,logId:"direct",turn:3});
    expect(result.spells[0].resolved).toBeUndefined();
    expect(result.hand[0].outcome).toBe("played");
  });

  it("uses a known public target when recorded and withholds private board identities",()=>{
    const f = [
      snapshot(0,[],[card("private","Opponent private card")]),
      frame(1,2,"move_card",[insert("base",[card("guide","Guide","unit")])]),
      frame(2,2,"chain_add",[cast(chain("a","Discipline",{targetCardId:"guide"}))]),
      frame(3,2,"chain_add",[cast(chain("b","Discipline",{targetCardId:"private"}))]),
    ];
    const result = getAtlasBreakdownCards(game(f));
    expect(result.spells[0].target).toBe("Guide");
    expect(result.spells[1].target).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("Opponent private card");
  });

  it("counts each trip through hand separately if a played permanent comes back",()=>{
    const guide=card("c","Guide","unit");
    const result=getAtlasBreakdownCards(game([
      snapshot(0,[]),frame(1,3,"draw_card",[insert("hand",[guide])]),
      frame(2,3,"move_card",[{op:"zone_move",cardId:"c",card:guide,from:{zone:"hand",playerId:"me"},to:{zone:"base",playerId:"me"}}],{
        logs:[{id:"play",text:"LeBlanc played Guide from hand to base.",at:1002}]}),
      frame(3,5,"move_card",[{op:"zone_move",cardId:"c",card:guide,from:{zone:"base",playerId:"me"},to:{zone:"hand",playerId:"me"}}]),
    ]));
    expect(result.hand).toMatchObject([{entry:"drawn",outcome:"played",turns:0},{entry:"returned",outcome:"still in hand",turns:0}]);
  });
});

