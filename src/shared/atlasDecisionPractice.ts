import { visibleAtlasCardName } from "./atlasBreakdownCards.js";
import type { AtlasEvidenceFrame, AtlasEvidenceGame, AtlasWireRecord } from "./atlasBreakdownEvidence.js";
import type { AtlasGameLogGame } from "./atlasGameLog.js";

export interface PracticeCard { name: string; exhausted?: boolean }
export interface PracticeSeat {
  score?: number;
  readyRunes?: number;
  areas: { label: string; cards: PracticeCard[] }[];
  hand?: PracticeCard[];
}
export interface PracticePosition { turn?: number; active?: "You" | "Opponent"; seats: [PracticeSeat, PracticeSeat]; chain?: string[] }
export interface AtlasDecisionPractice {
  matchId?: string;
  position?: PracticePosition;
  replayPositionUrl?: string;
  following: string[];
}

const publicAreas = {base:"Base", battlefieldA:"Battlefield A", battlefieldB:"Battlefield B", battlefieldC:"Battlefield C", champion:"Champion", legend:"Legend"};
const boardZones = new Set([...Object.keys(publicAreas), "runeArea", "hand"]);
type Card = AtlasWireRecord & {id:string;name:string};
type Board = { zones: Map<string,Map<string,Card>>; score?: number; seat?:number; battlefield?:string };

function record(value: unknown): AtlasWireRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AtlasWireRecord : undefined;
}
function whole(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// Retain only fields needed for this exercise. A facedown card stays anonymous
// even if an opponent's packet contains its printed name.
function cardInView(value: unknown): Card | undefined {
  const raw = record(value);
  if (!raw || typeof raw.id !== "string") return;
  return {id:raw.id, name:visibleAtlasCardName(raw), exhausted:raw.exhausted,
    faceDown:raw.faceDown, isFaceDown:raw.isFaceDown, isHidden:raw.isHidden, isPlaceholder:raw.isPlaceholder};
}
function cardsInZone(value: unknown) {
  if (!Array.isArray(value)) return;
  const result = new Map<string,Card>();
  for (const item of value) {
    const card = cardInView(item);
    if (!card || result.has(card.id)) return;
    result.set(card.id,card);
  }
  return result;
}

class VisiblePosition {
  private boards = new Map<string,Board>();
  private chain?: {id:string;name:string}[];
  turn?: number;
  active?: string;

  constructor(private you: string, private opponent: string) {}

  private visibleZone(owner: unknown, key: unknown): key is string {
    return typeof key === "string" && boardZones.has(key) && (key !== "hand" || owner === this.you);
  }
  private setZone(owner: string, board: Board, zone: string, value: unknown) {
    if (!this.visibleZone(owner,zone)) return;
    const cards = cardsInZone(value);
    if (cards) board.zones.set(zone,cards); else board.zones.delete(zone);
  }
  private chainEntries(value: unknown) {
    if (!Array.isArray(value)) return;
    const items: {id:string;name:string}[] = [];
    for (const raw of value) {
      const entry = record(raw);
      if (!entry || typeof entry.id !== "string") return;
      items.push({id:entry.id,name:visibleAtlasCardName(record(entry.card)) || "Unidentified card"});
    }
    return items;
  }
  private zoneFor(location: AtlasWireRecord | undefined) {
    if (!location || typeof location.playerId !== "string" || !this.visibleZone(location.playerId,location.zone)) return;
    return this.boards.get(location.playerId)?.zones.get(location.zone);
  }
  private invalidate(location: AtlasWireRecord) {
    if (typeof location.playerId === "string" && typeof location.zone === "string") this.boards.get(location.playerId)?.zones.delete(location.zone);
  }
  apply(frame: AtlasEvidenceFrame) {
    if (frame.gap || frame.snapshot) { this.boards.clear(); this.chain=undefined; }
    const snapshot = frame.snapshot;
    if (snapshot && Array.isArray(snapshot.players)) {
      for (const item of snapshot.players) {
        const p=record(item), fields=record(p?.board);
        if (!p || !fields || typeof p.id !== "string" || (p.id !== this.you && p.id !== this.opponent)) continue;
        const board:Board={zones:new Map(),score:whole(fields.score),seat:whole(p.seat),
          battlefield:typeof p.selectedBattlefield==="string" ? p.selectedBattlefield : undefined};
        for (const key of boardZones) this.setZone(p.id,board,key,fields[key]);
        this.boards.set(p.id,board);
      }
      this.chain=this.chainEntries(snapshot.chainEntries);
    }
    for (const op of frame.operations) this.patch(op);
    this.turn=frame.turn;
    this.active=frame.activePlayerId;
  }
  private patch(op: AtlasWireRecord) {
    const kind=op.op;
    const owner=typeof op.playerId === "string" ? op.playerId : "";
    const board=this.boards.get(owner);
    const fields=record(op.fields);
    if (kind==="set_board_fields" && board && fields) {
      if ("score" in fields) board.score=whole(fields.score);
      for (const k of Object.keys(fields)) this.setZone(owner,board,k,fields[k]);
    } else if (kind==="unset_board_fields" && board && Array.isArray(op.fields)) {
      for (const k of op.fields) {
        if(k==="score") board.score=undefined;
        if(typeof k==="string") board.zones.delete(k);
      }
    } else if (kind==="zone_move") {
      const from=record(op.from),to=record(op.to);
      const id=typeof op.cardId==="string"?op.cardId:record(op.card)?.id;
      const source=this.zoneFor(from),dest=this.zoneFor(to);
      const known=typeof id==="string"?source?.get(id):undefined;
      if (typeof id==="string") source?.delete(id); else if(from) this.invalidate(from);
      if(dest && to) {
        const moved=cardInView(op.card) ?? known;
        if(moved && typeof id==="string" && moved.id===id) dest.set(id,moved);
        else if(typeof id==="string") dest.set(id,{id,name:"",exhausted:undefined});
        else this.invalidate(to);
      }
    } else if (kind==="chain_replace") {
      this.chain=this.chainEntries(op.entries);
    } else if (kind==="chain_insert") {
      const index=whole(op.index), more=this.chainEntries(op.entries);
      if(this.chain && index!==undefined && index<=this.chain.length && more) this.chain.splice(index,0,...more);
      else this.chain=undefined;
    } else if (kind==="chain_remove") {
      const ids=op.entryIds;
      this.chain=Array.isArray(ids)?this.chain?.filter(e=>!ids.includes(e.id)):undefined;
    } else if (kind==="set_room_fields" && fields) {
      if("chainEntries" in fields) this.chain=this.chainEntries(fields.chainEntries);
      if("players" in fields) this.boards.clear();
    } else if (kind==="unset_room_fields" && Array.isArray(op.fields)) {
      if(op.fields.includes("chainEntries")) this.chain=undefined;
      if(op.fields.includes("players")) this.boards.clear();
    } else if (kind==="unset_player_fields" && board && Array.isArray(op.fields)) {
      if(op.fields.includes("seat")) board.seat=undefined;
      if(op.fields.includes("selectedBattlefield")) board.battlefield=undefined;
      if(op.fields.includes("board")) this.boards.delete(owner);
    } else if (kind==="set_player_fields" && board && fields) {
      if("seat" in fields) board.seat=whole(fields.seat);
      if("selectedBattlefield" in fields) board.battlefield=typeof fields.selectedBattlefield==="string" ? fields.selectedBattlefield : undefined;
      if("board" in fields) {
        const full=record(fields.board);
        board.zones.clear();board.score=whole(full?.score);
        if(full) for(const k of boardZones) this.setZone(owner,board,k,full[k]);
      }
    } else if (kind==="zone_insert" || kind==="zone_remove" || kind==="patch_card_fields" || kind==="unset_card_fields") {
      const zone=this.zoneFor(op);
      if (!zone) return;
      if (kind==="zone_insert") {
        const added=cardsInZone(op.cards);
        if(!added) this.invalidate(op);
        else for(const [id,card] of added) zone.set(id,card);
      } else if (kind==="zone_remove") {
        if(!Array.isArray(op.cardIds)) this.invalidate(op);
        else for(const id of op.cardIds) if(typeof id==="string") zone.delete(id);
      } else if (typeof op.cardId==="string" && zone.has(op.cardId)) {
        const updated={...zone.get(op.cardId)};
        if (kind==="patch_card_fields" && fields) Object.assign(updated,fields);
        else if (kind==="unset_card_fields" && Array.isArray(op.fields)) {
          for (const k of op.fields) if(typeof k==="string") delete updated[k];
        }
        const card=cardInView(updated);
        if (card) zone.set(op.cardId,card); else this.invalidate(op);
      }
    } else if (typeof kind==="string" && /^(?:zone_|chain_|.*board|.*card_fields)/.test(kind) && kind!=="zone_reorder") {
      // A new Atlas mutation must not leave a stale zone presented as current.
      if (kind.startsWith("chain_")) this.chain=undefined;
      else if (op.zone) this.invalidate(op);
      else if (board) this.boards.delete(owner);
      else this.boards.clear();
    }
  }
  position(): PracticePosition | undefined {
    const battlefield=(zone:string)=>{
      const index=["battlefieldA","battlefieldB","battlefieldC"].indexOf(zone);
      if(index<0) return;
      const owners=[...this.boards.values()].filter(b=>b.seat===index);
      if(owners.length===1) return owners[0].battlefield;
    };
    const seat=(id:string):PracticeSeat|undefined=>{
      const board=this.boards.get(id);
      if (!board) return;
      const describe=(zone:string)=> {
        const cards=board.zones.get(zone); if(!cards) return;
        return [...cards.values()].map(c=>({name:visibleAtlasCardName(c)||"Unidentified card",exhausted:typeof c.exhausted==="boolean"?c.exhausted:undefined}));
      };
      const areas=Object.entries(publicAreas).flatMap(([k,label])=>{
        const cards=describe(k); return cards ? [{label:battlefield(k)||label,cards}] : [];
      });
      const runes=board.zones.get("runeArea");
      const readyRunes=runes && [...runes.values()].every(c=>typeof c.exhausted==="boolean")
        ? [...runes.values()].filter(c=>!c.exhausted).length : undefined;
      return {score:board.score,readyRunes,areas,hand:id===this.you ? describe("hand") : undefined};
    };
    const you=seat(this.you),opponent=seat(this.opponent);
    if (!you || !opponent) return;
    return {turn:this.turn,active:this.active===this.you?"You":this.active===this.opponent?"Opponent":undefined,
      seats:[you,opponent],chain:this.chain?.map(e=>e.name)};
  }
}

export function attachAtlasDecisionPractice(game: AtlasGameLogGame, native: AtlasEvidenceGame | undefined, matchId?: string, readyReplayUrl?: string) {
  const markers=game.breakdown?.markers;
  if (!markers?.length) return;
  const following=game.entries.filter(row=>typeof row.at==="number").sort((a,b)=>a.at!-b.at!);
  const you=native?.viewerPlayerId;
  const other=native?.players.filter(p=>p.id!==you);
  const frames=native?.frames ?? [];
  const board=native && !native.perspectiveRestricted && you && native.players.some(p=>p.id===you) && other?.length===1 &&
    frames.every((f,i)=>Number.isFinite(f.at) && (i===0 || f.at>=frames[i-1].at)) ? new VisiblePosition(you,other[0].id) : undefined;
  const logTimes=new Map(following.filter(row=>row.nativeId).map(row=>[row.nativeId,row.at]));
  const ordered=markers.map(m=>({m,at:m.at ?? (m.logId ? logTimes.get(m.logId) : undefined)}))
    .sort((a,b)=>(a.at??Infinity)-(b.at??Infinity));
  const first=frames[0]?.at ?? following[0]?.at, last=frames.at(-1)?.at ?? following.at(-1)?.at;
  let next=0, logIndex=0;
  for (const {m,at} of ordered) {
    const practice:AtlasDecisionPractice=m.practice={matchId,following:[]};
    if (at===undefined || !Number.isFinite(at) || first===undefined || last===undefined || at<first || at>last) continue;
    while(logIndex<following.length && following[logIndex].at!<at) logIndex++;
    practice.following=following.slice(logIndex,logIndex+4).map(row=>row.text);
    if (!board) continue;
    while (next<frames.length && frames[next].at<at) board.apply(frames[next++]);
    // A decision at the exact time of an Atlas action uses the preceding
    // position. A missing boundary cannot prove what was visible at that point.
    if (next === 0 || next >= frames.length || frames[next].gap) continue;
    practice.position = board.position();
    const previous = frames[next - 1];
    if (practice.position && !previous.undone && previous.sequence !== undefined &&
        readyReplayUrl && /^https:\/\/www\.riftlite\.com\/replays\/rl2_[a-f0-9]{32}\/?$/.test(readyReplayUrl)) {
      const frame = new URLSearchParams({
        decisionGame: String(game.gameNumber), frameAt: String(previous.at), frameSequence: String(previous.sequence),
      });
      practice.replayPositionUrl = readyReplayUrl + "#" + frame.toString();
    }
  }
}
