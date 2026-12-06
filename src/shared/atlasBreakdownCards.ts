import type { AtlasEvidenceFrame, AtlasEvidenceGame, AtlasWireRecord } from "./atlasBreakdownEvidence.js";
import { parseReplayCardActionText } from "./replayCardText.js";
import { AtlasShowdownHistory, type FieldUnit } from "./atlasShowdowns.js";

export interface CardAnchor { turn?: number; at?: number; logId?: string }
export interface BreakdownHand {
  id: string;
  name: string;
  opening?: "kept" | "returned" | "replacement" | "dealt";
  entry: "opening" | "drawn" | "returned" | "observed";
  outcome: "played" | "discarded" | "recycled" | "returned" | "left hand" | "still in hand" | "last seen";
  entered: CardAnchor;
  exited?: CardAnchor;
  turns?: number;
  lowerBound: boolean;
}
export interface BreakdownSpell extends CardAnchor {
  id: string;
  name: string;
  actor: string;
  showdown?: string;
  pending: string[];
  target?: string;
  combatTrick: boolean;
  resolved?: boolean;
}

function object(value: unknown): AtlasWireRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AtlasWireRecord : undefined;
}
function objects(value: unknown): AtlasWireRecord[] {
  return Array.isArray(value) ? value.filter((item): item is AtlasWireRecord => !!object(item)) : [];
}
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.map(text).filter(Boolean) : []; }

export function visibleAtlasCardName(card: AtlasWireRecord | undefined): string {
  if (!card || card.isPlaceholder === true || card.faceDown === true || card.isFaceDown === true || card.isHidden === true || text(card.id).startsWith("__hidden")) return "";
  const name = text(card.name);
  return /^(?:unknown|hidden|face[- ]?down|private)(?: card)?$/i.test(name) ? "" : name;
}

function anchor(frame: AtlasEvidenceFrame, name = ""): CardAnchor {
  // A hand change can share a frame with an unrelated turn message. A final
  // observation and a reconnect snapshot likewise only establish *when* we saw it.
  const matches = name && !frame.snapshot ? frame.logs.filter(row => row.text.toLowerCase().includes(name.toLowerCase())) : [];
  return {turn:frame.turn, at:frame.at, logId:matches.length === 1 ? matches[0].id : undefined};
}

// Positively identified printed effects in the Atlas card catalogue: temporary Might,
// Assault, Shield or Stun. A Reaction alone, or an optional unrecorded mode, is insufficient.
const combatModifiers = new Set([
  "Against the Odds", "Back Off", "Back to Back", "Block", "Blood Rush", "Brawl", "Call to Glory", "Cleave",
  "Combat Experience", "Consult the Heavens", "Convergent Mutation", "Counter Strike", "Danger Zone", "Deathgrip",
  "Decisive Strike", "Decree of Focus", "Decree of Insight", "Defiant Dance", "Discipline", "Dominus",
  "Dragon Form", "Eclipse", "En Garde", "Existential Dread", "Facebreaker", "Feral Strength", "For Demacia!", "Friendship",
  "Frigid Touch", "Gentlemen's Duel", "Grand Strategem", "Grim Resolve", "Guttural Roar", "Heroic Charge",
  "High Note", "Hold 'Em", "Ki Barrier", "Ki Burst", "Last Stand", "Moonfall", "Moonlight Affliction", "Ntofo Strikes", "One-Two Punch", "Onslaught",
  "Perfect Execution", "Primal Strength", "Punch First", "Raucous Anthem", "Realm of Death",
  "Resonating Strike", "Riposte", "Rune Prison", "Siphon Power", "Smoke Screen", "Square Up",
  "Stand United", "Stupefy", "Switcheroo", "Thwonk!", "Twilight Shroud", "Vault Breaker", "Zenith Blade",
].map(name => name.toLowerCase()));

function knownCombatTrick(name: string) {
  return combatModifiers.has(name.replace(/[‘’]/g, "'").toLowerCase());
}

type Change = {id:string; player:string; zone:string; card?:AtlasWireRecord};

function zoneChanges(ops: AtlasWireRecord[]) {
  const added: Change[] = [], removed: Change[] = [];
  for (const op of ops) {
    const player = text(op.playerId), zone = text(op.zone);
    if (op.op === "zone_insert") {
      for (const card of objects(op.cards)) added.push({id:text(card.id),player,zone,card});
    } else if (op.op === "zone_remove") {
      for (const id of strings(op.cardIds)) removed.push({id,player,zone});
    } else if (op.op === "zone_move") {
      const from = object(op.from), to = object(op.to), card = object(op.card);
      const id = text(op.cardId) || text(card?.id);
      removed.push({id,player:text(from?.playerId),zone:text(from?.zone)});
      added.push({id,player:text(to?.playerId),zone:text(to?.zone),card});
    }
  }
  return {added,removed};
}

const publicZones = new Set(["base", "battlefieldA", "battlefieldB", "battlefieldC", "battlefieldToken", "runeArea", "trash", "banished", "champion", "legend"]);

/** A zone_move may carry just an instance ID. Remember identities only from
 * the viewer's hand and face-up public zones, never a hidden hand or deck. */
class VisibleCards {
  private readonly known = new Map<string, AtlasWireRecord>();
  readonly board = new Map<string,string>();
  private readonly boardLocation = new Map<string,{player:string;zone:string}>();
  readonly fieldUnits = new Map<string,FieldUnit>();
  constructor(private viewer: string) {}

  reset() { this.known.clear(); this.board.clear(); this.boardLocation.clear(); this.fieldUnits.clear(); }
  private removePublic(id:string) {
    this.board.delete(id); this.boardLocation.delete(id); this.fieldUnits.delete(id);
  }
  private see(change: Change) {
    const publicZone = publicZones.has(change.zone);
    if (!publicZone && !(change.zone === "hand" && change.player === this.viewer)) return;
    if (!change.card) change.card = this.known.get(change.id);
    const name = visibleAtlasCardName(change.card);
    if (!name || !change.id || !change.card) { this.removePublic(change.id); this.known.delete(change.id); return; }
    this.known.set(change.id, change.card);
    if (publicZone) { this.board.set(change.id, name); this.boardLocation.set(change.id,{player:change.player,zone:change.zone}); }
    if (/^battlefield[A-C]$/.test(change.zone) && text(change.card.type).toLowerCase()==="unit") {
      this.fieldUnits.set(change.id,{player:change.player,zone:change.zone,name});
    }
  }

  snapshot(room: AtlasWireRecord) {
    this.board.clear();
    this.boardLocation.clear();
    this.fieldUnits.clear();
    for (const player of objects(room.players)) {
      const board = object(player.board);
      if (!board) continue;
      for (const zone of [...publicZones, ...(player.id === this.viewer ? ["hand"] : [])]) {
        for (const card of objects(board[zone])) this.see({player:text(player.id), zone, card, id:text(card.id)});
      }
    }
  }

  apply(frame: AtlasEvidenceFrame) {
    const changes:ReturnType<typeof zoneChanges> = {added:[],removed:[]};
    for (const op of frame.operations) {
      if (op.op==="zone_insert" || op.op==="zone_remove" || op.op==="zone_move") {
        const moved=zoneChanges([op]);
        for(const left of moved.removed) if(publicZones.has(left.zone))this.removePublic(left.id);
        for(const added of moved.added)this.see(added);
        changes.added.push(...moved.added);
        changes.removed.push(...moved.removed);
      }
      if (op.op==="set_board_fields" || op.op==="unset_board_fields") {
        const fields=object(op.fields);
        const replaced=fields ? Object.keys(fields) : strings(op.fields);
        for(const zone of replaced.filter(name=>publicZones.has(name))){
          for(const [id,loc] of this.boardLocation)if(loc.zone===zone && loc.player===op.playerId)this.removePublic(id);
          for(const card of objects(fields?.[zone]))this.see({player:text(op.playerId),zone,id:text(card.id),card});
        }
      }
      if (op.op !== "patch_card_fields") continue;
      const fields = object(op.fields);
      if (fields && (fields.faceDown === true || fields.isHidden === true || fields.isFaceDown === true || fields.isPlaceholder === true)) {
        this.removePublic(text(op.cardId)); this.known.delete(text(op.cardId));
      }
    }
    return changes;
  }
}

function until(row: BreakdownHand, end: CardAnchor): void {
  row.exited = end;
  const startTurn = row.entered.turn ?? (row.opening ? 1 : undefined);
  if (startTurn != null && end.turn != null && end.turn >= startTurn) row.turns = end.turn - startTurn;
}

class HandHistory {
  readonly rows: BreakdownHand[] = [];
  private readonly present = new Map<string, BreakdownHand>();
  private originalSeen = false;
  private stateKnown = false;
  private incomplete = false;
  constructor(private viewer: string) {}

  private add(id: string, card: AtlasWireRecord | undefined, frame: AtlasEvidenceFrame, entry: BreakdownHand["entry"], opening?:BreakdownHand["opening"]) {
    if (!this.viewer) return;
    const name = visibleAtlasCardName(card);
    if (!id || !name) { this.incomplete=true; return; }
    if (this.present.has(id)) return;
    const row: BreakdownHand = {id:id+":"+frame.seq,name,opening,entry,outcome:"last seen",entered:anchor(frame,name),lowerBound:entry==="observed"};
    this.present.set(id,row);
    this.rows.push(row);
  }

  private leave(id: string, end: CardAnchor, outcome: BreakdownHand["outcome"]) {
    const row = this.present.get(id);
    if (!row) return;
    until(row,end);
    row.outcome = outcome;
    if (outcome === "last seen") row.lowerBound = true;
    if (outcome === "returned" && (row.opening === "kept" || row.opening === "dealt")) row.opening = "returned";
    this.present.delete(id);
  }

  gap(last: CardAnchor) {
    this.incomplete=true;
    this.stateKnown=false;
    for (const id of this.present.keys()) this.leave(id,last,"last seen");
  }

  snapshot(frame: AtlasEvidenceFrame, last: CardAnchor) {
    const board = object(objects(frame.snapshot?.players).find(player=>player.id===this.viewer)?.board);
    if (!Array.isArray(board?.hand)) return;
    const cards = objects(board.hand);
    const available = new Set(cards.map(card=>text(card.id)));
    for (const id of this.present.keys()) {
      if (!available.has(id)) {
        this.leave(id,last,"last seen");
        this.incomplete=true;
      }
    }
    const choosing = frame.phase === "mulligan"
      && Array.isArray(frame.snapshot?.mulliganDonePlayerIds)
      && !strings(frame.snapshot.mulliganDonePlayerIds).includes(this.viewer);
    for (const card of cards) {
      // A fresh snapshot can start after the first draw, so it cannot date the
      // original entry. Existing instances retain their earlier proven anchor.
      this.add(text(card.id),card,frame,choosing ? "opening" : "observed",choosing ? "dealt" : undefined);
    }
    if (choosing && cards.length) this.originalSeen = true;
    this.stateKnown=true;
  }

  patch(frame: AtlasEvidenceFrame, chained: Map<string, string>, {added,removed}: ReturnType<typeof zoneChanges>) {
    if (!this.viewer) return;
    const mulligan = frame.actionType === "submit_mulligan";
    const dealing = frame.actionType === "choose_first_player" && frame.phase === "mulligan";
    const playback = frame.operations.map(op => object(object(object(op.fields)?.mulliganPlaybackByPlayerId)?.[this.viewer])).find(Boolean);
    const drawKinds = new Map(objects(playback?.draws).map(draw=>[text(draw.cardId),text(draw.kind)]));
    const incoming = added.filter(change=>change.player === this.viewer && change.zone === "hand");
    const outgoing = removed.filter(change=>change.player === this.viewer && change.zone === "hand");
    if (dealing && incoming.length) {
      this.originalSeen=true;
      this.stateKnown=true;
    }
    for (const change of outgoing) {
      const row = this.present.get(change.id);
      if (!row || incoming.some(card=>card.id===change.id)) continue;
      const destination = added.find(c=>c.id === change.id && c.zone !== "hand")?.zone ?? "";
      const namedPlay = frame.logs.some(log => log.text.toLowerCase().includes(row.name.toLowerCase()) && /\bplayed\b/i.test(log.text));
      let outcome: BreakdownHand["outcome"] = "left hand";
      if (mulligan && (row.opening === "dealt" || row.opening === "kept")) outcome = "returned";
      else if (chained.has(change.id) || namedPlay) outcome = "played";
      else if (destination === "deck" || /recycle/.test(frame.actionType)) outcome = "recycled";
      else if (/discard/.test(frame.actionType) || destination === "trash" && frame.logs.some(log=>/discard/i.test(log.text))) outcome = "discarded";
      this.leave(change.id,anchor(frame,row.name),outcome);
    }
    for (const change of incoming) {
      const origin = removed.find(card=>card.id===change.id && card.zone !== "hand")?.zone;
      const refill = drawKinds.get(change.id) === "refill";
      const isDraw = origin === "deck" || /^(?:draw(?:_.*)?|end_turn|end_beginning_phase)$/.test(frame.actionType) || drawKinds.has(change.id);
      const entry: BreakdownHand["entry"] = dealing || refill ? "opening" : origin && origin !== "deck" ? "returned" : isDraw ? "drawn" : "observed";
      this.add(change.id,change.card,frame,entry,dealing ? "dealt" : refill ? "replacement" : undefined);
    }
    if (mulligan && (playback || frame.phase==="in_game")) {
      for (const row of this.present.values()) if (row.opening === "dealt") row.opening="kept";
    }
  }

  finish(game: AtlasEvidenceGame, last:CardAnchor) {
    for (const id of this.present.keys()) this.leave(id,last,game.ended && !game.partial && this.stateKnown ? "still in hand" : "last seen");
    return !!this.viewer && this.originalSeen && !this.incomplete && !game.partial && game.ended;
  }
}

type ChainItem = {id:string;name:string;source:string};
function chainItem(entry: AtlasWireRecord): ChainItem {
  return {id:text(entry.id),name:visibleAtlasCardName(object(entry.card)),source:text(entry.sourceCardId)};
}

class ChainHistory {
  readonly spells:BreakdownSpell[] = [];
  private chain:ChainItem[] = [];
  private readonly casts = new Map<string,BreakdownSpell>();
  private readonly seats = new Map<string,string>();
  private readonly fields = new Map<string,string>();
  private readonly playerNames: Map<string,string>;
  contest?: AtlasWireRecord;
  incomplete = false;

  constructor(players:AtlasEvidenceGame["players"]) { this.playerNames = new Map(players.map(p=>[p.id,p.name])); }

  gap() { this.incomplete=true; this.chain=[]; this.casts.clear(); this.contest=undefined; }

  private player(id:string, player:AtlasWireRecord) {
    const seat = player.seat;
    if (seat === 0 || seat === 1 || seat === 2) this.seats.set(id,["battlefieldA","battlefieldB","battlefieldC"][seat]);
    const zone = this.seats.get(id);
    if (zone && typeof player.selectedBattlefield === "string") this.fields.set(zone,player.selectedBattlefield);
  }

  showdown() {
    const zone = text(this.contest?.zone);
    return zone ? this.fields.get(zone) || zone.replace(/^battlefield([A-C])$/, "Battlefield $1") : undefined;
  }

  publicCardName(id:string) { return this.chain.find(item=>item.id===id || item.source===id)?.name; }

  snapshot(frame:AtlasEvidenceFrame) {
    const room=frame.snapshot!;
    this.contest=object(room.pendingBattlefieldConquerAssist);
    for (const player of objects(room.players)) this.player(text(player.id),player);
    if (Array.isArray(room.chainEntries)) {
      const chain=objects(room.chainEntries).map(chainItem);
      if (chain.some(item=>!this.chain.some(old=>old.id===item.id))) this.incomplete=true;
      this.chain=chain;
    }
  }

  patch(frame:AtlasEvidenceFrame, moved: Change[], board: Map<string,string>): Map<string,string> {
    const chained=new Map<string,string>();
    const castHere = new Set<string>();
    for(const op of frame.operations) {
      if(op.op==="set_player_fields") this.player(text(op.playerId),object(op.fields) ?? {});
      if(op.op==="set_room_fields") {
        const fields=object(op.fields);
        if(fields && "pendingBattlefieldConquerAssist" in fields) this.contest=object(fields.pendingBattlefieldConquerAssist);
      }
      if(op.op==="unset_room_fields" && strings(op.fields).includes("pendingBattlefieldConquerAssist")) this.contest=undefined;
    }
    for (const op of frame.operations) {
      if (op.op==="chain_insert") {
        const items=objects(op.entries);
        for (const entry of items) {
          const item=chainItem(entry), card=object(entry.card);
          if (item.source && entry.fromZone==="hand") chained.set(item.source,item.id);
          if (text(card?.type).toLowerCase() !== "spell" || !item.id || !item.name) continue;
          if (this.chain.some(old=>old.id===item.id)) continue;
          if (entry.isAbility || text(entry.kind)==="ability") continue;
          const actorId=text(entry.byPlayerId) || text(card?.ownerPlayerId);
          const targetId=text(entry.targetChainEntryId) || text(entry.targetCardId);
          const targeted=this.chain.find(old=>targetId && (old.id===targetId || old.source===targetId));
          const spell:BreakdownSpell = {...anchor(frame,item.name),id:item.id+":"+frame.seq,name:item.name,
            actor:this.playerNames.get(actorId) || text(entry.byPlayerName) || "Unknown player",
            showdown:this.showdown(),
            pending:this.chain.map(old=>old.name).filter(Boolean),target:targeted?.name || board.get(targetId),
            combatTrick:knownCombatTrick(item.name)};
          this.spells.push(spell);
          this.casts.set(item.id,spell);
          castHere.add(item.name.toLowerCase());
        }
        const index=typeof op.index==="number" ? op.index : this.chain.length;
        this.chain.splice(index,0,...items.map(chainItem));
      }
      if (op.op==="chain_replace") {
        const updated = objects(op.entries).map(chainItem);
        if (updated.some(item => !this.chain.some(old => old.id === item.id))) this.incomplete = true;
        this.chain = updated;
      }
      if (op.op==="chain_remove") {
        const ids=new Set(strings(op.entryIds));
        if (/^chain_resolve$/.test(frame.actionType)) {
          for (const id of ids) {
            const spell=this.casts.get(id);
            if (spell && frame.logs.some(row=> row.text.trim().replace(/[.]$/,"").toLowerCase() === "chain resolved: "+spell.name.toLowerCase())) spell.resolved=true;
          }
        }
        this.chain=this.chain.filter(item=>!ids.has(item.id));
        for (const id of ids) this.casts.delete(id);
      }
    }
    // Atlas also allows a manual play directly to a zone. Count it only if the
    // confirmed play line and the typed card moved in this action agree.
    for (const log of frame.logs) {
      const play = parseReplayCardActionText(log.text);
      if (play?.kind !== "play" || castHere.has(play.name.toLowerCase())) continue;
      const name = frame.actionType === "create_token" ? play.name.replace(/ token$/i, "") : play.name;
      const candidates = moved.filter(change => publicZones.has(change.zone) && visibleAtlasCardName(change.card).toLowerCase() === name.toLowerCase());
      if (!candidates.length || candidates.some(change => !text(change.card?.type))) {
        this.incomplete = true;
        continue;
      }
      if (!candidates.every(change => text(change.card?.type).toLowerCase() === "spell")) continue;
      const player = log.actorId || frame.actorId || candidates[0].player;
      this.spells.push({
        id:log.id, name:play.name, actor:this.playerNames.get(player) || "Unknown player",
        at:frame.at, turn:log.turn ?? frame.turn, logId:log.id,
        pending:this.chain.map(item => item.name).filter(Boolean), combatTrick:knownCombatTrick(play.name),
        showdown:this.showdown(),
      });
    }
    return chained;
  }
}

/** All private journeys stay on the retained player's side, even if a packet contains two named hands. */
export function getAtlasBreakdownCards(game:AtlasEvidenceGame) {
  const viewer = game.perspectiveRestricted ? "" : game.viewerPlayerId ?? "";
  const hand = new HandHistory(viewer);
  const cards = new VisibleCards(viewer);
  const chain = new ChainHistory(game.players);
  const showdowns = new AtlasShowdownHistory(game.players);
  let last:CardAnchor = {};
  // A reconnect can snapshot a play before it is undone. Ignore that transient
  // snapshot when projecting the final branch, or it can resurrect the cast.
  const rewound = new Set(game.frames.filter(frame => frame.undone).map(frame => frame.seq));
  const starts = new Map<number, number>();
  for (const frame of game.frames) {
    const reversed = frame.reversesSeqs.filter(seq => rewound.has(seq));
    if (!frame.gap && reversed.length) {
      const first = reversed.reduce((a, b) => Math.min(a, b));
      starts.set(first, Math.max(frame.seq, starts.get(first) ?? 0));
    }
  }
  let ignoreSnapshotsUntil = -1;
  for (const frame of game.frames) {
    ignoreSnapshotsUntil = Math.max(ignoreSnapshotsUntil, starts.get(frame.seq) ?? -1);
    if (frame.snapshot && !frame.gap && frame.seq < ignoreSnapshotsUntil) continue;
    if (frame.undone || frame.reversesSeqs.length && !frame.gap || /forward|undo_last_rewind|redo/i.test(frame.actionType) && !frame.gap) continue;
    if (frame.gap) { hand.gap(last); chain.gap(); cards.reset(); showdowns.gap(); }
    const firstSpell=chain.spells.length;
    if(frame.snapshot) { cards.snapshot(frame.snapshot); hand.snapshot(frame,last); chain.snapshot(frame); }
    else if (!/rewind|undo/i.test(frame.actionType) || !frame.gap) {
      const changes = cards.apply(frame);
      hand.patch(frame,chain.patch(frame,changes.added,cards.board),changes);
    }
    showdowns.read(frame,chain.contest,chain.showdown(),cards.fieldUnits,chain.spells.slice(firstSpell),id=>chain.publicCardName(id) || cards.board.get(id));
    showdowns.rememberArrows(frame);
    last=anchor(frame);
  }
  const handComplete=hand.finish(game,last);
  const start = game.frames[0];
  const observedStart = start?.snapshot && !start.turn && Array.isArray(start.snapshot.chainEntries);
  return {hand:hand.rows,spells:chain.spells,showdowns:showdowns.rows,handComplete,spellsComplete:!!observedStart && !game.partial && game.ended && !chain.incomplete};
}

