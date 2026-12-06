import type { AtlasEvidenceFrame, AtlasEvidenceGame, AtlasWireRecord } from "./atlasBreakdownEvidence.js";

type ClockPair = [number, number];
type Side = 0 | 1;
type Totals = Record<string, number>;
export interface AtlasClockReading { totals: Totals; final: boolean }
export interface AtlasTimingTurn { turn: number; activeSide: Side; actionMs: ClockPair; at?: number; logId?: string }
export interface AtlasGameTiming {
  totalsMs: ClockPair;
  gameDurationMs?: number;
  beforePlayMs?: number;
  source: "completed-game" | "last-recorded";
  localFirst: boolean;
  turns: AtlasTimingTurn[];
}

function record(value: unknown): AtlasWireRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AtlasWireRecord : undefined;
}
function milliseconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readAtlasClockTotals(value: unknown): Totals | undefined {
  const entries = Object.entries(record(value) ?? {});
  if (entries.length !== 2 || !entries.every(([key, ms]) => key.length > 0 && key.length <= 160 && milliseconds(ms))) return;
  return Object.fromEntries(entries) as Totals;
}

/** Sample the native action clock at Atlas's timestamp. No client wall time enters these values. */
export function readAtlasActionClock(value: unknown, expectedScope: string, endedAt?: number): AtlasClockReading | undefined {
  const clock = record(value);
  const totals = readAtlasClockTotals(clock?.totals);
  if (!clock || clock.scopeKey !== expectedScope || !totals || !milliseconds(clock.serverNow) ||
      !Array.isArray(clock.activeTargets) || clock.activeTargets.length > 2) return;
  const at = endedAt ?? clock.serverNow;
  if (!milliseconds(at) || at > clock.serverNow) return;
  if (clock.activeTargets.length) {
    if (!milliseconds(clock.runningSince) || clock.runningSince > at) return;
    const active = new Set<string>();
    for (const target of clock.activeTargets) {
      const id = record(target)?.playerId;
      if (typeof id !== "string" || !Object.hasOwn(totals, id)) return;
      active.add(id);
    }
    for (const id of active) {
      totals[id] += at - clock.runningSince;
      if (!milliseconds(totals[id])) return;
    }
  } else if (clock.runningSince != null || (endedAt !== undefined && at !== clock.serverNow)) return;
  return { totals, final: endedAt !== undefined };
}

export function atlasGameTiming(game: AtlasEvidenceGame, ids: string[]): AtlasGameTiming | undefined {
  if (ids.length !== 2 || ids[0] === ids[1]) return;
  function pair(totals?: Totals): ClockPair | undefined {
    if (totals && Object.hasOwn(totals, ids[0]) && Object.hasOwn(totals, ids[1])) return [totals[ids[0]], totals[ids[1]]];
  }
  const completed = pair(game.completedClock?.totals);
  const turns = new Map<number, AtlasTimingTurn>();
  let opening: {turn: number; side: Side; totals: ClockPair; at?: number} | undefined;
  let previous: AtlasEvidenceFrame | undefined;
  let last: ClockPair | undefined;
  let final: ClockPair | undefined;
  function finish(totals: ClockPair) {
    if (!opening || totals[0] < opening.totals[0] || totals[1] < opening.totals[1]) return;
    turns.set(opening.turn, {turn: opening.turn, activeSide: opening.side, at: opening.at,
      actionMs: [totals[0] - opening.totals[0], totals[1] - opening.totals[1]]});
  }
  for (const frame of game.frames) {
    if (game.completedClock?.seq !== undefined && frame.seq > game.completedClock.seq) break;
    const totals = pair(frame.actionClock?.totals);
    const turn = frame.turn;
    const side = ids.indexOf(frame.activePlayerId ?? "");
    const regressed = totals && last && (totals[0] < last[0] || totals[1] < last[1]);
    const rewind = !!frame.reversesSeqs.length || /rewind|undo|redo|forward/i.test(frame.actionType);
    const sameTurn = !!turn && turn === previous?.turn && !!frame.activePlayerId && frame.activePlayerId === previous.activePlayerId;
    // Board actions can be rewound while the clock keeps charging the same turn.
    // A rewind across a turn boundary makes that allocation ambiguous.
    if ((rewind && !sameTurn) || (turn && previous?.turn && turn < previous.turn)) {
      for (const key of turns.keys()) if (!turn || key >= turn) turns.delete(key);
      opening = undefined;
    }
    if ((frame.gap && !frame.sameTurnTerminalClock) || regressed) opening = undefined;
    if (regressed) turns.clear();
    const turnChanged = turn !== previous?.turn || frame.activePlayerId !== previous?.activePlayerId;
    if (turnChanged) {
      const nextTurn = !!previous?.turn && turn === previous.turn + 1 && frame.activePlayerId !== previous.activePlayerId;
      const startTurn = turn === 1 && !previous?.turn && frame.actionType === "submit_mulligan";
      const boundary = !frame.gap && !frame.undone && !regressed && !!turn && (side === 0 || side === 1) && totals &&
        (startTurn || (frame.actionType === "end_turn" && nextTurn));
      if (boundary && nextTurn && opening?.turn === previous?.turn) finish(totals);
      opening = boundary ? {turn, side, totals, at:frame.at || undefined} : undefined;
    }
    if (totals) {
      last = totals;
      if (frame.actionClock?.final) { final = totals; finish(totals); break; }
    }
    const repeat = frame.repeatedClock;
    if (repeat && (game.completedClock?.seq === undefined || repeat.seq <= game.completedClock.seq)) {
      const reading = pair(repeat.reading.totals);
      if (reading && (!last || (reading[0] >= last[0] && reading[1] >= last[1]))) {
        last = reading;
        if (repeat.reading.final) { final = reading; finish(reading); break; }
      }
    }
    previous = frame;
  }
  // Only a result observed in this room closes its known final turn. Later rooms can confirm
  // the previous game's total without telling us which turn its missing time belongs to.
  if (completed && game.completedClock?.seq !== undefined && !game.clockTailMissing && !final) finish(completed);
  const totalsMs = completed ?? final ?? last;
  if (!totalsMs) return;
  const gameDurationMs = (completed ? game.completedClock?.durationMs : undefined) ?? game.terminalDurationMs;
  return {totalsMs, source: completed || final ? "completed-game" : "last-recorded",
    gameDurationMs,
    beforePlayMs: gameDurationMs !== undefined && game.beforePlayMs !== undefined && game.beforePlayMs <= gameDurationMs
      ? game.beforePlayMs : undefined,
    localFirst: !game.perspectiveRestricted && game.viewerPlayerId === ids[0],
    turns: [...turns.values()].sort((a,b) => a.turn - b.turn)};
}
