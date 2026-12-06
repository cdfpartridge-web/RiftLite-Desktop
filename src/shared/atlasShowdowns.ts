import type { AtlasEvidenceFrame, AtlasEvidenceGame, AtlasWireRecord } from "./atlasBreakdownEvidence.js";
import type { BreakdownSpell } from "./atlasBreakdownCards.js";

export interface ShowdownUnit {
  player: string;
  name: string;
}
export interface AtlasShowdown {
  id: string;
  turn: number;
  at: number;
  battlefield: string;
  units: ShowdownUnit[];
  spellIds: string[];
  logIds: string[];
  arrows: { source: string; target: string; at: number }[];
  outcome?: string;
}
export interface FieldUnit {
  zone: string;
  player: string;
  name: string;
}
function obj(value: unknown): AtlasWireRecord | undefined {
  return !!value && typeof value === "object" && !Array.isArray(value) ? (value as AtlasWireRecord) : undefined;
}

/** Bound an exchange to the native contest lifecycle. Two contests at the same
 * battlefield on the same turn still have separate lists of units and spells. */
export class AtlasShowdownHistory {
  readonly rows: AtlasShowdown[] = [];
  private current?: { row: AtlasShowdown; zone: string; units: Set<string>; arrowKeys: Set<string> };
  private names: Map<string, string>;
  constructor(players: AtlasEvidenceGame["players"]) {
    this.names = new Map(players.map((p) => [p.id, p.name]));
  }
  gap() {
    this.current = undefined;
    this.lastArrowKeys = undefined;
  }

  read(
    frame: AtlasEvidenceFrame,
    contest: AtlasWireRecord | undefined,
    field: string | undefined,
    units: Map<string, FieldUnit>,
    spells: BreakdownSpell[],
    visibleName: (id: string) => string | undefined,
  ) {
    const zone = typeof contest?.zone === "string" ? contest.zone : undefined;
    // Atlas can hand the conquer confirmation to the other player within a
    // single contest. The active zone, turn and explicit clearing delimit it.
    if (
      this.current &&
      ((zone && zone !== this.current.zone) || frame.turn !== this.current.row.turn || (frame.snapshot && !zone))
    )
      this.current = undefined;
    if (!this.current && zone && field && frame.turn) {
      const row: AtlasShowdown = {
        id: "showdown-" + frame.seq,
        turn: frame.turn,
        at: frame.at,
        battlefield: field,
        units: [],
        spellIds: [],
        logIds: [],
        arrows: [],
      };
      this.rows.push(row);
      this.current = { row, zone, units: new Set(), arrowKeys: new Set() };
    }
    const current = this.current;
    if (!current) return;
    const { row } = current;
    for (const [id, unit] of units)
      if (unit.zone === current.zone && !current.units.has(id)) {
        current.units.add(id);
        row.units.push({ player: this.names.get(unit.player) || "Unknown player", name: unit.name });
      }
    if (!frame.snapshot) {
      row.spellIds.push(...spells.map((spell) => spell.id));
      for (const line of frame.logs) {
        if (line.turn && line.turn !== row.turn) continue;
        row.logIds.push(line.id);
        const scoring = /\b(?:conquered|held)\s+(.+?)\s+and scored\b/i.exec(line.text);
        if (scoring && scoring[1].toLowerCase() === row.battlefield.toLowerCase()) row.outcome = line.text;
      }
      if (frame.actionType === "target_arrow_add") {
        for (const op of frame.operations) {
          const arrows = obj(obj(op.fields)?.targetArrowsByPlayer);
          const actor = frame.actorId && arrows?.[frame.actorId];
          if (!Array.isArray(actor)) continue;
          // Atlas sends all current arrows. Only the newly added arrow is
          // evidence for this action, and only public endpoints can be named.
          const previous = this.lastArrowKeys;
          for (const value of actor) {
            const arrow = obj(value);
            if (typeof arrow?.sourceCardId !== "string" || typeof arrow.targetCardId !== "string") continue;
            const key = JSON.stringify([frame.actorId, arrow.sourceCardId, arrow.targetCardId]);
            if (!previous || previous.has(key) || current.arrowKeys.has(key)) continue;
            const source = visibleName(arrow.sourceCardId),
              target = visibleName(arrow.targetCardId);
            if (source && target) {
              row.arrows.push({ source, target, at: frame.at });
              current.arrowKeys.add(key);
            }
          }
        }
      }
    }
    if (!zone) this.current = undefined;
  }
  private lastArrowKeys?: Set<string>;
  rememberArrows(frame: AtlasEvidenceFrame) {
    if (frame.gap) this.lastArrowKeys = undefined;
    const update = (value: unknown) => {
      const arrows = obj(value);
      if (!arrows) {
        this.lastArrowKeys = undefined;
        return;
      }
      const keys = new Set<string>();
      for (const [actor, rows] of Object.entries(arrows))
        if (Array.isArray(rows))
          for (const value of rows) {
            const arrow = obj(value);
            if (typeof arrow?.sourceCardId === "string" && typeof arrow.targetCardId === "string")
              keys.add(JSON.stringify([actor, arrow.sourceCardId, arrow.targetCardId]));
          }
      this.lastArrowKeys = keys;
    };
    if (frame.snapshot) update(frame.snapshot.targetArrowsByPlayer ?? {});
    for (const op of frame.operations) {
      const fields = obj(op.fields);
      if (op.op === "set_room_fields" && fields && "targetArrowsByPlayer" in fields)
        update(fields.targetArrowsByPlayer);
      if (op.op === "unset_room_fields" && Array.isArray(op.fields) && op.fields.includes("targetArrowsByPlayer"))
        update({});
    }
  }
}
