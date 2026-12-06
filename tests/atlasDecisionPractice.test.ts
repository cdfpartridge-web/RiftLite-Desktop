import { describe, expect, it } from "vitest";
import { attachAtlasDecisionPractice } from "../src/shared/atlasDecisionPractice";
import type { AtlasGameBreakdown } from "../src/shared/atlasGameBreakdown";
import type { AtlasGameLogGame } from "../src/shared/atlasGameLog";
import type { AtlasEvidenceFrame, AtlasEvidenceGame } from "../src/shared/atlasBreakdownEvidence";

type Marker = AtlasGameBreakdown["markers"][number];
const note=(id:string,at?:number,logId?:string):Marker=>({id,at,logId,label:"Decision",note:"my original line"});
const players=[{id:"p",name:"Player"},{id:"o",name:"Opponent"}];
const frame=(at:number,extra:Partial<AtlasEvidenceFrame>={}):AtlasEvidenceFrame=>({at,seq:at,turn:2,activePlayerId:"o",actionType:"",operations:[],logs:[],gap:false,undone:false,reversesSeqs:[],...extra});
const snapshot=()=>({players:[
  {...players[0],seat:0,selectedBattlefield:"Monastery of Hirana",board:{hand:[{id:"one",name:"Sentry"}],base:[],battlefieldA:[],runeArea:[{id:"r",name:"Rune",exhausted:false}],score:2}},
  {...players[1],seat:1,board:{hand:[{id:"opp",name:"Private opponent card"}],deck:[{id:"deck",name:"Undrawn secret"}],base:[{id:"hidden",name:"Masked secret",faceDown:true}],battlefieldA:[{id:"u",name:"Visible unit"}],runeArea:[],score:1}}
],chainEntries:[]});
const original=frame(100,{snapshot:snapshot()});
const played=frame(200,{operations:[
  {op:"zone_move",cardId:"one",from:{playerId:"p",zone:"hand"},to:{playerId:"p",zone:"base"}},
  {op:"patch_card_fields",cardId:"r",playerId:"p",zone:"runeArea",fields:{exhausted:true}},
  {op:"set_board_fields",playerId:"p",fields:{score:3}}
]});
function run(markers:Marker[],frames=[original,played,frame(400)],changes:Partial<AtlasEvidenceGame>={}, readyUrl?:string){
 const game:AtlasGameLogGame={id:"g",gameNumber:1,entries:[{id:"first",nativeId:"first",at:150,time:"",text:"First reply"},{id:"second",at:300,time:"",text:"Next reply"}],
   breakdown:{partial:false,players:[],scores:[],points:[],resources:[],markers,hand:[],spells:[],spellsComplete:false,handComplete:false}};
 attachAtlasDecisionPractice(game,{gameNumber:1,gameInstanceId:"game",players,viewerPlayerId:"p",perspectiveRestricted:false,frames,partial:false,ended:true,...changes},"match",readyUrl);
}
describe("perspective-limited Atlas decision practice",()=>{
 it("links the exact preceding revision only for a verified position and a RiftLite replay",()=>{
   const url="https://www.riftlite.com/replays/rl2_"+"a".repeat(32);
   const atAction=note("decision",200);
   run([atAction],[{...original,sequence:0},played,frame(400)],{},url);
   expect(atAction.practice?.replayPositionUrl).toBe(url+"#decisionGame=1&frameAt=100&frameSequence=0");
   run([atAction],undefined,{},url);
   expect(atAction.practice?.replayPositionUrl).toBeUndefined();
   for(const link of ["",url.replace("www.riftlite.com","example.org")]){
     run([atAction],[{...original,sequence:0},played,frame(400)],{},link);
     expect(atAction.practice?.replayPositionUrl).toBeUndefined();
   }
   run([atAction],[{...original,sequence:0},{...played,gap:true},frame(400)],{},url);
   expect(atAction.practice?.replayPositionUrl).toBeUndefined();
 });
 it("freezes the position strictly before an action and separates the plays that follow",()=>{
   const early=note("at-action",200),late=note("after",220);run([early,late]);
   expect(early.practice?.position?.seats[0]).toMatchObject({score:2,readyRunes:1,hand:[{name:"Sentry"}]});
   expect(early.practice?.position?.seats[1].areas).toContainEqual({label:"Monastery of Hirana",cards:[{name:"Visible unit",exhausted:undefined}]});
   expect(early.practice?.following).toEqual(["Next reply"]);
   expect(late.practice?.position?.seats[0]).toMatchObject({score:3,readyRunes:0,hand:[]});
   expect(JSON.stringify([early,late])).not.toMatch(/Private opponent|Masked secret|Undrawn secret/);
 });
 it("orders old log-ID anchors by their actual times before advancing through the board",()=>{
   const late=note("late",260),early=note("event",undefined,"first");run([late,early]);
   expect(early.practice?.position?.seats[0].score).toBe(2);expect(early.practice?.following).toEqual(["First reply","Next reply"]);
   expect(late.practice?.position?.seats[0].score).toBe(3);
 });
 it("withholds positions during a gap, outside this game, or when the viewer is unknown",()=>{
   const before=note("before",99),atGap=note("gap",190),after=note("after",205),restored=note("again",360);
   run([before,atGap,after,restored],[original,frame(200,{gap:true}),frame(350,{snapshot:snapshot()}),frame(400)]);
   expect([before,atGap,after].map(m=>m.practice?.position)).toEqual([undefined,undefined,undefined]);expect(before.practice?.following).toEqual([]);
   expect(restored.practice?.position?.seats[0].score).toBe(2);
   for(const change of [{perspectiveRestricted:true},{viewerPlayerId:undefined}]){
     const item=note("unverified",150);run([item],undefined,change);expect(item.practice?.position).toBeUndefined();
   }
 });
 it("does not unmask a hidden zone_move by looking up its previous private identity",()=>{
   const item=note("m",310);
   run([item],[original,frame(240,{operations:[
    {op:"zone_move",cardId:"opp",from:{playerId:"o",zone:"hand"},to:{playerId:"o",zone:"base"}},
    {op:"patch_card_fields",cardId:"hidden",playerId:"o",zone:"base",fields:{faceDown:false}}
   ]}),frame(400)]);
   const exposed=item.practice?.position?.seats[1].areas.find(a=>a.label==="Base")?.cards;
   expect(exposed?.map(c=>c.name)).toEqual(["Unidentified card","Unidentified card"]);
 });
});
