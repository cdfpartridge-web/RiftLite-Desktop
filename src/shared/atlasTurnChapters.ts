import type { AtlasGameLogEntry, AtlasGameLogGame } from "./atlasGameLog.js";
import type { AtlasGameBreakdown } from "./atlasGameBreakdown.js";
import type { AtlasShowdown } from "./atlasShowdowns.js";

export interface TurnChapter {
  turn: number | undefined;
  entries: AtlasGameLogEntry[];
  points: AtlasGameBreakdown["points"];
  markers: AtlasGameBreakdown["markers"];
  showdowns: AtlasShowdown[];
  time?: NonNullable<AtlasGameBreakdown["timing"]>["turns"][number];
  score?: [number, number];
  previousScore?: [number, number];
}

export function atlasTurnChapters(game: AtlasGameLogGame) {
  const chapters = new Map<number | undefined, TurnChapter>();
  const chapter = (n?: number) => {
    const turn = n && Number.isSafeInteger(n) && n > 0 ? n : undefined;
    let row = chapters.get(turn);
    if (!row) {
      row = { turn, entries: [], points: [], markers: [], showdowns: [] };
      chapters.set(turn, row);
    }
    return row;
  };
  const turnsById = new Map<string, number>();
  for (const entry of game.entries) {
    chapter(entry.turn).entries.push(entry);
    if (entry.turn) {
      turnsById.set(entry.id, entry.turn);
      if (entry.nativeId) turnsById.set(entry.nativeId, entry.turn);
    }
  }
  const report = game.breakdown;
  for (const t of report?.timing?.turns ?? []) chapter(t.turn).time = t;
  for (const p of report?.points ?? [])
    chapter(p.turn ?? (p.logId ? turnsById.get(p.logId) : undefined)).points.push(p);
  for (const m of report?.markers ?? [])
    chapter(m.turn ?? (m.logId ? turnsById.get(m.logId) : undefined)).markers.push(m);
  for (const s of report?.showdowns ?? []) chapter(s.turn).showdowns.push(s);
  const scored = new Map(report?.scores.map((p) => [p.turn, p]));
  for (const s of scored.values()) {
    const row = chapter(s.turn);
    row.score = s.values;
    if (!s.gapBefore) row.previousScore = scored.get(s.turn - 1)?.values;
  }
  return [...chapters.values()].sort((a, b) => (a.turn ?? 0) - (b.turn ?? 0));
}
