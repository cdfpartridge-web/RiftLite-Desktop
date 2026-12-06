import type { AtlasEvidenceFrame, AtlasEvidenceGame, AtlasEvidenceLog, AtlasWireRecord } from "./atlasBreakdownEvidence.js";
import { getAtlasBreakdownCards, type BreakdownHand, type BreakdownSpell } from "./atlasBreakdownCards.js";
import type { AtlasGameLogGame } from "./atlasGameLog.js";
import type { AtlasShowdown } from "./atlasShowdowns.js";
import type { MatchDraft, ReplayRecord } from "./types.js";
import { atlasGameTiming, type AtlasGameTiming } from "./atlasActionClock.js";
import type { AtlasDecisionPractice } from "./atlasDecisionPractice.js";

export interface BreakdownAnchor { turn?: number; at?: number; logId?: string }
type Side = 0 | 1;
interface ScorePoint extends BreakdownAnchor { turn: number; values: [number, number]; gapBefore?: boolean }
interface PointEvent extends BreakdownAnchor { side: Side; amount: number; kind: "conquer" | "hold" | "score" | "adjustment"; battlefield?: string }
export interface BreakdownResource extends BreakdownAnchor {
  side: Side; kind: "payment" | "runes" | "turn-end"; text: string; energy?: number; power?: number;
  exhausted?: number; recycled?: number; domains?: string; recycledByDomain?: Record<string,number>; ready?: number; onOpponentTurn?: boolean;
}
interface DecisionMarker extends BreakdownAnchor { id: string; label: string; note: string; practice?: AtlasDecisionPractice }
export interface AtlasGameBreakdown {
  partial: boolean; players: string[]; scores: ScorePoint[]; points: PointEvent[];
  resources: BreakdownResource[]; markers: DecisionMarker[]; hand: BreakdownHand[];
  spells: BreakdownSpell[]; handComplete: boolean; spellsComplete: boolean;
  timing?: AtlasGameTiming;
  showdowns?: AtlasShowdown[];
}

function object(value: unknown): AtlasWireRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AtlasWireRecord : undefined;
}
function records(value: unknown): AtlasWireRecord[] {
  return Array.isArray(value) ? value.map(object).filter((v): v is AtlasWireRecord => !!v) : [];
}
function nonnegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function epoch(value?: string): number | undefined {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : undefined;
}

function paidResources(log: AtlasEvidenceLog, side: Side, turn: number | undefined): BreakdownResource | undefined {
  const text = log.text;
  const paid = /\bpaid\s+\d/i.test(text);
  const standalone = /\b(?:exhausted|recycled)\s+\d+\s+(?:(?:[a-z]+)\s+)?runes?\b/i.test(text);
  if (!paid && !standalone) return;
  const amount = (re: RegExp) => { const m = re.exec(text); return m ? Number(m[1]) : undefined; };
  const energy = paid ? amount(/\b(\d+)\s*(?:energy|E)\b/i) : undefined;
  const power = paid ? amount(/\b(\d+)\s*(?:power|P)\b/i) : undefined;
  const exhausted = amount(/\bexhaust(?:ed)?\s+(\d+)\b/i);
  const recycledRunes = [...text.matchAll(/\brecycl(?:e|ed)\s+(\d+)(?:\s+(body|calm|chaos|fury|mind|order))?\s+runes?\b/gi)];
  const recycled = recycledRunes.length ? recycledRunes.reduce((sum, m) => sum + Number(m[1]), 0) : undefined;
  const domains = recycledRunes.filter(m => m[2]).map(m => m[1] + " " + m[2]).join(", ") || undefined;
  const recycledByDomain:Record<string,number> = {};
  for (const m of recycledRunes) if (m[2]) {
    const domain=m[2][0].toUpperCase()+m[2].slice(1).toLowerCase();
    recycledByDomain[domain]=(recycledByDomain[domain] ?? 0)+Number(m[1]);
  }
  if ([energy, power, exhausted, recycled].every(n => n === undefined)) return;
  return { side, kind: paid ? "payment" : "runes", energy, power, exhausted, recycled, domains, recycledByDomain, text, turn: log.turn ?? turn, at: log.at, logId: log.id };
}

type RuneArea = Map<string, boolean | undefined>;
function replaceArea(areas: Map<string,RuneArea>, id:string, value: unknown) {
  areas.delete(id);
  if(!Array.isArray(value))return;
  const area: RuneArea = new Map();
  for(const card of records(value)){
    if(typeof card.id!=="string")return;
    area.set(card.id,typeof card.exhausted==="boolean" ? card.exhausted : undefined);
  }
  if(area.size===value.length)areas.set(id,area);
}
function applyRunes(areas: Map<string, RuneArea>, frame: AtlasEvidenceFrame) {
  if (frame.gap || frame.snapshot) areas.clear();
  for (const p of records(frame.snapshot?.players)) {
    if(typeof p.id==="string")replaceArea(areas,p.id,object(p.board)?.runeArea);
  }
  for (const op of frame.operations) {
    if(op.op==="zone_move"){
      const from=object(op.from), to=object(op.to);
      const card=object(op.card), id=typeof op.cardId==="string" ? op.cardId : card?.id;
      if(from?.zone==="runeArea" && typeof from.playerId==="string"){
        if(typeof id==="string")areas.get(from.playerId)?.delete(id); else areas.delete(from.playerId);
      }
      if(to?.zone==="runeArea" && typeof to.playerId==="string"){
        if(typeof id==="string")areas.get(to.playerId)?.set(id,typeof card?.exhausted==="boolean" ? card.exhausted : undefined);
        else areas.delete(to.playerId);
      }
    }
    if(op.op==="set_board_fields" && typeof op.playerId==="string" && object(op.fields) && "runeArea" in (op.fields as AtlasWireRecord)){
      replaceArea(areas,op.playerId,(op.fields as AtlasWireRecord).runeArea);
    }
    if (op.zone !== "runeArea" || typeof op.playerId !== "string") continue;
    const area = areas.get(op.playerId);
    if (!area) continue;
    if (op.op === "zone_insert" && Array.isArray(op.cards)) {
      for (const c of records(op.cards)) {
        if (typeof c.id !== "string") { areas.delete(op.playerId); break; }
        area.set(c.id, typeof c.exhausted === "boolean" ? c.exhausted : undefined);
      }
    } else if (op.op === "zone_remove" && Array.isArray(op.cardIds)) {
      for (const id of op.cardIds) if (typeof id === "string") area.delete(id);
    } else if (op.op === "patch_card_fields" && typeof op.cardId === "string" && area.has(op.cardId)) {
      const fields = object(op.fields);
      if (fields && "exhausted" in fields) area.set(op.cardId, typeof fields.exhausted === "boolean" ? fields.exhausted : undefined);
    } else if (op.op !== "zone_reorder") areas.delete(op.playerId);
  }
}

function trackGame(game: AtlasEvidenceGame, report: AtlasGameBreakdown, ids: string[]) {
  const scores = new Map<number, ScorePoint>();
  const values: [number | undefined, number | undefined] = [undefined, undefined];
  const areas = new Map<string, RuneArea>();
  let previous: AtlasEvidenceFrame | undefined;
  let discontinuity = false;
  const sideOf = (id?: unknown): Side | undefined => {
    const i = ids.indexOf(typeof id === "string" ? id : "");
    return i === 0 || i === 1 ? i : undefined;
  };
  for (const frame of game.frames) {
    const { turn } = frame;
    if (frame.gap) { values[0] = values[1] = undefined; discontinuity = true; }
    if (frame.snapshot) {
      values[0] = values[1] = undefined;
      for (const player of records(frame.snapshot.players)) {
        const side = sideOf(player.id);
        if (side !== undefined) values[side] = nonnegative(object(player.board)?.score);
      }
    }
    if (!frame.undone && !frame.gap && frame.actionType === "end_turn" && previous?.turn && previous.activePlayerId
      && turn === previous.turn + 1 && frame.activePlayerId && frame.activePlayerId !== previous.activePlayerId) {
      // The outgoing player's rune area before the next player's beginning phase.
      const area = areas.get(previous.activePlayerId);
      const side = sideOf(previous.activePlayerId);
      if (side !== undefined && area && ![...area.values()].includes(undefined)) {
        const log = frame.logs.find(l => /end(?:ed|s)?\s+(?:their |the )?turn/i.test(l.text));
        report.resources.push({side, kind:"turn-end", turn:previous.turn, at:frame.at, logId:log?.id, text:"Ready runes at the end of the turn", ready:[...area.values()].filter(v => v === false).length});
      }
    }
    applyRunes(areas, frame);
    const before = [...values];
    for (const op of frame.operations) {
      const side = sideOf(op.playerId);
      if (side === undefined || op.op !== "set_board_fields") continue;
      const fields = object(op.fields);
      if (fields && "score" in fields) values[side] = nonnegative(fields.score);
    }
    if (!frame.undone) {
      const rewind = /rewind|undo|redo|forward/i.test(frame.actionType);
      for (const side of [0,1] as const) {
        const from = before[side], to = values[side];
        if (from === undefined || to === undefined || to === from || frame.gap || rewind) continue;
        const amount = to - from;
        const scoring = frame.logs.filter(l => l.actorId === ids[side] && /\b(?:scored?|conquered|held|holds)\b/i.test(l.text));
        const row = scoring.length === 1 ? scoring[0] : undefined;
        const named = row?.text.match(/\b(conquered|held|holds)\s+(.+?)\s+and\s+scored?\s+(\d+)/i);
        const identified = named && Number(named[3]) === amount ? named : undefined;
        report.points.push({ side, amount, turn, at:frame.at, logId:row?.id, kind: amount < 0 ? "adjustment" : identified ? (/^conquer/i.test(identified[1]) ? "conquer" : "hold") : "score", battlefield:identified?.[2] });
      }
      for (const log of frame.logs) {
        const side = sideOf(log.actorId);
        if (side === undefined) continue;
        const item = paidResources(log,side,turn);
        if (item) {
          // A snapshot may introduce older log rows; its active player does not date those actions.
          if (!frame.snapshot && frame.activePlayerId && item.turn === turn) item.onOpponentTurn = frame.activePlayerId !== ids[side];
          report.resources.push(item);
        }
      }
      if (turn && values[0] !== undefined && values[1] !== undefined) {
        if (rewind) for (const t of scores.keys()) if (t > turn) scores.delete(t);
        const old = scores.get(turn);
        if (!old || old.values[0] !== values[0] || old.values[1] !== values[1] || discontinuity) {
          scores.set(turn,{turn,values:[values[0],values[1]],at:frame.at,logId:frame.logs.find(l=>l.turn===turn)?.id,gapBefore:old?.gapBefore || discontinuity});
          discontinuity=false;
        }
      }
    }
    previous=frame;
  }
  report.scores = [...scores.values()].sort((a,b)=>a.turn-b.turn);
}

export function gameBreakdown(game: AtlasEvidenceGame | undefined, match: MatchDraft | undefined, replay: ReplayRecord | undefined, logGame: AtlasGameLogGame, partial: boolean): AtlasGameBreakdown {
  const viewer = game?.viewerPlayerId ?? game?.players.find(p=>p.name === (replay?.players.me || match?.myName))?.id;
  const players = game ? [...game.players].sort((a,b)=>Number(b.id===viewer)-Number(a.id===viewer)) : [];
  const named = players.map(p=>p.name);
  const localFirst = !!viewer && players[0]?.id === viewer;
  const names = localFirst || !named.length ? [match?.myChampion || named[0] || replay?.players.me || "You", match?.opponentChampion || named[1] || replay?.players.opponent || "Opponent"] : [named[0] || "Player 1", named[1] || "Player 2"];
  const report: AtlasGameBreakdown = {partial:partial || !game || game.partial || !game.ended,players:names,scores:[],points:[],resources:[],markers:[],hand:[],spells:[],handComplete:false,spellsComplete:false};
  if (game) {
    const ids = players.map(p => p.id);
    const undatedTurns=new Map(logGame.entries.filter(entry=>entry.nativeId && !entry.turn).map(entry=>[entry.nativeId!,entry]));
    for (const frame of game.frames) {
      if (!frame.turn || frame.snapshot || frame.gap || frame.undone || frame.actionType==="end_turn") continue;
      for(const row of frame.logs) {
        const entry=undatedTurns.get(row.id);
        if(entry) entry.turn=row.turn ?? frame.turn;
      }
    }
    trackGame(game, report, ids);
    report.timing = atlasGameTiming(game, ids);
    Object.assign(report, getAtlasBreakdownCards(game));
  } else {
    const events = (replay?.structuredEvents ?? []).filter(e=>e.gameNumber===logGame.gameNumber);
    const undone = new Set(events.flatMap(e=>e.undoOf ? [e.undoOf] : []));
    const seen = new Set<string>();
    for (const e of events) {
      if(e.undoOf || undone.has(e.actionId || e.id) || undone.has(e.id) || seen.has(e.id)
        || e.visibility==="hidden" || e.visibility==="private-opponent" || e.evidence?.confidence!=="confirmed") continue;
      seen.add(e.id);
      const at = epoch(e.capturedAt);
      const anchor = {turn:e.turnNumber,at,logId:e.id};
      const side = e.side==="me" ? 0 : e.side==="opponent" ? 1 : undefined;
      if(e.turnNumber && e.score?.me!==undefined && e.score.opponent!==undefined) {
        const score = {...anchor,turn:e.turnNumber,values:[e.score.me,e.score.opponent] as [number,number]};
        const old = report.scores.findIndex(s=>s.turn===score.turn);
        if(old>=0)report.scores[old]=score; else report.scores.push(score);
      }
      if(side!==undefined && e.type==="score" && e.pointsScored && Number.isInteger(e.pointsScored)) {
        report.points.push({...anchor,side,amount:e.pointsScored,battlefield:e.battlefield || undefined,
          kind:e.pointsScored<0 ? "adjustment" : e.scoreReason==="hold" || e.scoreReason==="conquer" ? e.scoreReason : "score"});
      }
      if(side!==undefined && at!==undefined){
        const row = paidResources({id:e.id,text:e.text,at},side,e.turnNumber);
        if(row)report.resources.push(row);
        const ready = e.resource?.after?.runesReady ?? e.snapshot?.resources[e.side==="me" ? "me" : "opponent"]?.runesReady;
        if(e.type==="turn-end" && ready!==undefined)report.resources.push({...anchor,side,kind:"turn-end",text:"Ready runes at the end of the turn",ready});
      }
      if(e.side==="me" && e.mulligan && e.type==="mulligan" && !report.hand.length) {
        for(const opening of ["kept","returned"] as const) {
          const cards = opening==="kept" ? e.mulligan.kept : e.mulligan.redrawn;
          for(const [index,c] of (cards ?? []).entries()) {
            if(!c.name || /^(?:hidden|unknown)(?: card)?$/i.test(c.name))continue;
            report.hand.push({id:e.id+"-"+opening+"-"+index,name:c.name,opening,entry:"opening",entered:anchor,
              outcome:opening==="returned" ? "returned" : "last seen",exited:opening==="returned" ? anchor : undefined,lowerBound:true});
          }
        }
      }
    }
    report.scores.sort((a,b)=>a.turn-b.turn);
  }
  return report;
}

