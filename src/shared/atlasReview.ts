import { readAtlasBreakdownEvidence, type AtlasEvidenceGame } from "./atlasBreakdownEvidence.js";
import { attachAtlasDecisionPractice } from "./atlasDecisionPractice.js";
import { gameBreakdown, type BreakdownAnchor } from "./atlasGameBreakdown.js";
import { buildAtlasGameLog, type AtlasGameLog, type AtlasGameLogGame } from "./atlasGameLog.js";
import type { MatchDraft, ReplayRecord } from "./types.js";

export interface AtlasReviewInput {
  payload?: unknown;
  replay?: ReplayRecord;
  match?: MatchDraft;
  // Combined history rows can contain decisions added after the original games were joined.
  combined?: { match: MatchDraft; number: number };
}
interface GameWindow {game: AtlasGameLogGame; native?: AtlasEvidenceGame; start?:number; end?:number}
function timestamp(value?:string) {
  const result=Date.parse(value ?? "");
  return Number.isFinite(result) ? result : undefined;
}
function attachDecisions(windows:GameWindow[], {match,replay,combined}:AtlasReviewInput) {
  const flags=new Map((replay?.flags ?? []).map(flag=>[flag.id,flag]));
  const decisions=new Map((replay?.matchSnapshot?.insightContext?.decisions ?? []).map(d=>[d.id,d]));
  for(const d of match?.insightContext?.decisions ?? []) decisions.set(d.id,d);
  if(combined && windows[0]) {
    for(const d of combined.match.insightContext?.decisions ?? []) {
      if(d.gameNumber === combined.number) decisions.set(d.id,{...d,gameNumber:windows[0].game.gameNumber});
    }
  }
  const videoStart=timestamp(replay?.video?.startedAt);
  const atOffset=(ms?:number)=>videoStart!==undefined && ms!==undefined && Number.isFinite(ms) ? videoStart+ms : undefined;
  function add(id:string,label:string,note:string,at?:number,number?:number,eventId?:string) {
    const event=eventId && replay?.structuredEvents?.find(e=>e.id===eventId || e.sourceEventId===eventId);
    if(event) {number ??= event.gameNumber; at ??= timestamp(event.capturedAt);}
    const inWindow=(w:GameWindow)=>at!==undefined && w.start!==undefined && w.end!==undefined && w.start<=at && at<=w.end;
    const byTime = windows.filter(inWindow);
    let candidates = number ? windows.filter(w => w.game.gameNumber === number) : byTime;
    if (candidates.length > 1) candidates = candidates.filter(inWindow);
    // Older live markers sometimes kept Game 1's number after the next room
    // opened. Only correct that hint when a single captured room owns the time.
    const observedRoom = byTime.length === 1 && byTime[0].native ? byTime[0] : undefined;
    const onlyGame = !number && windows.length === 1 && (match?.format === "Bo1" || replay?.matchSnapshot?.format === "Bo1");
    const w = observedRoom ?? (candidates.length === 1 ? candidates[0] : onlyGame ? windows[0] : undefined);
    if(!w?.game.breakdown)return;
    const anchor:BreakdownAnchor={at};
    if(at!==undefined && w.start!==undefined && w.end!==undefined && at>=w.start && at<=w.end){
      let i=w.native ? w.native.frames.length-1 : undefined;
      while(i!==undefined && i>=0 && w.native!.frames[i].at>at)i--;
      const frame=i!==undefined && i>=0 ? w.native?.frames[i] : undefined;
      const next=i!==undefined ? w.native?.frames[i+1] : undefined;
      if(frame && !next?.gap)anchor.turn=frame.turn;
    }
    if(event && (!event.gameNumber || event.gameNumber === w.game.gameNumber)){
      anchor.turn ??= event.turnNumber;
      const row=w.game.entries.find(e=>e.nativeId===event.id);
      if(row)anchor.logId=row.nativeId;
    }
    w.game.breakdown.markers.push({id,label,note,...anchor});
  }
  for(const d of decisions.values()){
    const flag=d.replayFlagId ? flags.get(d.replayFlagId) : undefined;
    if(flag)flags.delete(flag.id);
    const label=flag?.label || d.subject?.cardName || d.subject?.battlefieldName || (d.family==="other" ? "Decision marker" : d.family.charAt(0).toUpperCase()+d.family.slice(1)+" decision");
    add(d.id,label,d.note || flag?.note || d.intendedPlan || "",timestamp(d.capturedAt) ?? timestamp(flag?.capturedAt) ?? atOffset(flag?.timeMs ?? d.timeMs),d.gameNumber,d.eventId);
  }
  for(const f of flags.values()) {
    if(f.targetType==="replay")continue;
    add(f.id,f.label || "Replay marker",f.note,timestamp(f.capturedAt) ?? atOffset(f.timeMs));
  }
  for(const {game} of windows)game.breakdown?.markers.sort((a,b)=>(a.at??Infinity)-(b.at??Infinity));
}

export function buildAtlasReview(input:AtlasReviewInput):AtlasGameLog {
  const log=buildAtlasGameLog(input);
  if(input.match?.keepReplay===false || input.replay?.deletedAt || input.replay?.matchSnapshot?.keepReplay===false)return log;
  const evidence=readAtlasBreakdownEvidence(input.payload);
  const associations=new Map<AtlasGameLogGame,AtlasEvidenceGame>();
  for(const [index,native] of evidence.entries()){
    const sameGame=log.games.filter(g=>g.gameNumber===native.gameNumber && !associations.has(g));
    let target=sameGame.length===1 && evidence.filter(g=>g.gameNumber===native.gameNumber).length===1 ? sameGame[0] : undefined;
    if(!target && sameGame.length){
      const logIds=new Set(native.frames.flatMap(f=>f.logs.map(l=>l.id)));
      const matches=sameGame.filter(g=>g.entries.some(e=>e.nativeId && logIds.has(e.nativeId) && e.at!==undefined && e.at>=native.frames[0].at-60000 && e.at<=native.frames.at(-1)!.at+60000));
      if(matches.length===1)target=matches[0];
    }
    if(!target){
      target={id:"atlas-review-game-"+native.gameNumber+"-"+index,gameNumber:native.gameNumber,entries:[]};
      log.games.push(target);
    }
    associations.set(target,native);
  }
  const numbers=new Set([...(input.match?.insightContext?.decisions ?? []).map(d=>d.gameNumber),
    ...(input.replay?.structuredEvents ?? []).filter(e=>e.evidence?.confidence==="confirmed").map(e=>e.gameNumber)]);
  for(const n of numbers)if(n && !log.games.some(g=>g.gameNumber===n))log.games.push({id:"atlas-review-game-"+n,gameNumber:n,entries:[]});
  log.games.sort((a,b)=>a.gameNumber-b.gameNumber);
  const windows=log.games.map(game=>{
    const native=associations.get(game);
    game.breakdown=gameBreakdown(native,input.match,input.replay,game,log.partial);
    return {game,native,start:native?.frames[0]?.at ?? game.entries[0]?.at,end:native?.frames.at(-1)?.at ?? game.entries.at(-1)?.at};
  });
  attachDecisions(windows,input);
  for (const { game, native } of windows) {
    const capture = input.replay?.rawCapture;
    const readyUrl = capture?.provider === "riftlite-v2" && capture.processingStatus === "ready" ? capture.uploadUrl : undefined;
    attachAtlasDecisionPractice(game, native, input.match?.id ?? input.replay?.matchId, readyUrl);
  }
  return log;
}

