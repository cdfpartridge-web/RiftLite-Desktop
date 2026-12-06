import type { AtlasGameBreakdown, BreakdownAnchor } from "./atlasGameBreakdown.js";

type Side = 0 | 1;
type Score = [number, number];
export interface AtlasReviewHighlight {
  kind: "score" | "decision" | "hand" | "exchange" | "runes";
  title: string;
  detail: string;
  question?: string;
  anchor: BreakdownAnchor;
  cardNames?: string[];
  turnRange?: { from: number; to: number };
  /** Both pairs follow the scoreboard's player order. */
  scoreChange?: { before: Score; after: Score; side: Side };
}

interface Candidate extends AtlasReviewHighlight { priority: number }
const hasTurn = (turn?: number): turn is number => Number.isInteger(turn) && turn! > 0;
function player(b: AtlasGameBreakdown, side: Side) {
  return b.players[side] && b.players[0] !== b.players[1] ? b.players[side] : `Player ${side + 1}`;
}
function strongest(rows: Candidate[]): Candidate | undefined {
  return rows.reduce<Candidate | undefined>((best, row) => !best || row.priority > best.priority
    || (row.priority === best.priority && (row.anchor.turn ?? 0) > (best.anchor.turn ?? 0)) ? row : best, undefined);
}

function groupBy<T, K>(rows: T[], keyOf: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row), group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function scoreMoment(b: AtlasGameBreakdown): Candidate | undefined {
  const options: Candidate[] = [];
  const pointsByTurn = groupBy(b.points, point => point.turn);
  // Prefer the lead that lasted to the end of the recorded game over an earlier tie.
  const last = b.scores.at(-1);
  const finalLead = last && Math.sign(last.values[0] - last.values[1]);
  let lastingLeadAt: number | undefined;
  if (!b.partial && finalLead) {
    for (let i = b.scores.length - 1; i > 0; i--) {
      const curr = b.scores[i], prev = b.scores[i - 1];
      if (curr.gapBefore || curr.turn !== prev.turn + 1) break;
      if (Math.sign(prev.values[0] - prev.values[1]) !== finalLead) { lastingLeadAt = curr.turn; break; }
    }
  }
  for (let i = 1; i < b.scores.length; i++) {
    const prev = b.scores[i - 1], curr = b.scores[i];
    if (curr.gapBefore || curr.turn !== prev.turn + 1) continue;
    const before = prev.values, after = curr.values;
    const oldLead = before[0] - before[1], newLead = after[0] - after[1];
    const shift = newLead - oldLead;
    const points = pointsByTurn.get(curr.turn) ?? [];
    if (!shift || after.some((value, side) => value < before[side]) || points.some(p => p.kind === "adjustment")) continue;
    const side = shift > 0 ? 0 : 1;
    const name = player(b, side), advantageBefore = side === 0 ? oldLead : -oldLead;
    const advantageAfter = side === 0 ? newLead : -newLead;
    const overtook = advantageBefore < 0 && advantageAfter > 0;
    const levelled = advantageBefore < 0 && advantageAfter === 0;
    const tookLead = advantageBefore === 0 && advantageAfter > 0;
    const change = Math.abs(shift);
    if (!overtook && !levelled && !tookLead && change < 2) continue;
    const title = overtook || tookLead ? `${name} took the lead`
      : levelled ? `${name} drew level`
      : advantageAfter > 0 ? `${name} extended the lead` : `${name} closed the gap`;
    const plays = points.filter(p => p.side === side && p.amount > 0);
    const known = plays.filter(p => p.battlefield && (p.kind === "hold" || p.kind === "conquer"));
    const fields = [...new Set(known.filter(p => p.kind === "conquer").map(p => p.battlefield!))];
    const gained = after[side] - before[side];
    const gain = `${name} gained ${gained === 1 ? "a point" : `${gained} points`} this turn`;
    let detail = gain + ".";
    if (fields.length >= 2) detail = `${name} conquered ${fields.slice(0, 2).join(" and ")} on turn ${curr.turn}.`;
    else if (known.length) {
      const play = known[known.length - 1];
      const action = `${play.kind === "hold" ? "held" : "conquered"} ${play.battlefield}`;
      detail = gained > play.amount
        ? `${gain}, including ${play.amount === 1 ? "one" : play.amount} when they ${action}.`
        : `${name} ${action} for ${play.amount === 1 ? "a point" : `${play.amount} points`}.`;
    }
    options.push({
      kind: "score", title, detail, scoreChange: { before, after, side },
      anchor: plays.filter(p => curr.at !== undefined && p.at === curr.at && p.logId).at(-1) ?? curr,
      priority: 100 + (overtook ? 15 : levelled ? 7 : tookLead ? 8 : 0) + Math.min(change, 4)
        + (curr.turn === lastingLeadAt ? 10 : 0),
    });
  }
  return strongest(options);
}

function handMoment(b: AtlasGameBreakdown): Candidate | undefined {
  const options: Candidate[] = [];
  for (const card of b.hand) {
    const end = card.exited;
    if (card.lowerBound || !hasTurn(end?.turn) || !card.turns || card.turns < 2 || !end
      || (card.outcome !== "played" && card.outcome !== "still in hand")) continue;
    const opening = card.opening === "kept" || card.opening === "replacement" || card.opening === "dealt";
    const start = card.entered.turn;
    if (!opening && !hasTurn(start)) continue;
    const origin = card.opening === "replacement" ? "You drew this copy in the mulligan"
      : opening ? "You had this copy in your opening hand"
      : card.entry === "drawn" ? `You drew this copy on turn ${start}` : `This copy entered your hand on turn ${start}`;
    const played = card.outcome === "played";
    options.push({
      kind: "hand", title: played ? `You played ${card.name} on turn ${end.turn}` : `${card.name} stayed in hand`,
      detail: `${origin}${played ? `, ${card.turns} turns before you played it.`
        : `, and it was still in your hand on turn ${end.turn}.`}`,
      question: played ? "What made this the turn to play it?" : "Was there an earlier turn when you wanted to play it?",
      anchor: played || !hasTurn(start) ? end : card.entered, cardNames: [card.name],
      turnRange: hasTurn(start) ? { from: start, to: end.turn } : undefined,
      priority: 61 + Math.min(card.turns, 10) + (opening ? 4 : 0) + (!played && card.turns >= 6 ? 4 : 0),
    });
  }
  return strongest(options);
}

function exchangeMoment(b: AtlasGameBreakdown, scoreTurn?: number): Candidate | undefined {
  const options: Candidate[] = [];
  const groups = groupBy(b.spells.filter(s => s.showdown && hasTurn(s.turn)), s => `${s.turn}/${s.showdown}`);
  for (const spells of groups.values()) {
    const names = [...new Set(spells.map(s => s.name))];
    if (names.length < 2) continue;
    const last = spells[spells.length - 1];
    options.push({
      kind: "exchange", title: `Spells at ${last.showdown}`,
      detail: `${names.slice(0, 2).join(" and ")} were both played there on turn ${last.turn}.`,
      anchor: last, cardNames: names.slice(0, 3),
      priority: 65 + Math.min(names.length, 4) + (last.turn === scoreTurn ? 6 : 0),
    });
  }
  for (const spell of b.spells) {
    if (!hasTurn(spell.turn) || (!spell.pending.length && !spell.target && !spell.showdown)) continue;
    const pendingNames = [...new Set(spell.pending)].slice(0, 2);
    const pending = pendingNames.join(" and ");
    const title = spell.showdown ? `Showdown at ${spell.showdown}` : pending ? "A play on an open chain" : `${spell.name} picked a target`;
    // A pending card and the actual target are separate pieces of evidence.
    let detail = pending ? `${pending} ${pendingNames.length > 1 ? "were" : "was"} already on the chain when ${spell.name} was played.`
      : `${spell.name} was played during the Showdown.`;
    if (spell.target) detail = `${spell.name} targeted ${spell.target}.` + (pending ? ` ${pending} ${pendingNames.length > 1 ? "were" : "was"} already on the chain.` : "");
    options.push({
      kind: "exchange", title, detail, anchor: spell,
      cardNames: [...new Set([spell.name, ...pendingNames, ...(spell.target ? [spell.target] : [])])],
      priority: 54 + (spell.target ? 10 : 0) + (pending ? 10 : 0) + (spell.showdown ? 5 : 0)
        + (spell.turn === scoreTurn ? 6 : 0) + Math.min(spell.pending.length, 3),
    });
  }
  return strongest(options);
}

function runeMoment(b: AtlasGameBreakdown): Candidate | undefined {
  // Match recorded spending to the following opponent turn. Ready runes may have
  // several uses, and the capture does not establish the player's intention.
  const payments = groupBy(b.resources.filter(r => r.kind === "payment" && r.onOpponentTurn && hasTurn(r.turn)), r => r.turn);
  const gaps = new Set(b.scores.filter(s => s.gapBefore).map(s => s.turn));
  const options: Candidate[] = [];
  for (const end of b.resources) {
    if (end.kind !== "turn-end" || !hasTurn(end.turn) || !end.ready || gaps.has(end.turn + 1)) continue;
    const paid = payments.get(end.turn + 1)?.find(p => p.side === end.side && (p.energy || p.power));
    if (!paid) continue;
    const amount = [paid.energy ? `${paid.energy} Energy` : "", paid.power ? `${paid.power} Power` : ""].filter(Boolean).join(" and ");
    const name = player(b, end.side);
    options.push({
      kind: "runes", title: `${name} kept ${end.ready} ${end.ready === 1 ? "rune" : "runes"} ready`,
      detail: `${name} ended turn ${end.turn} with ${end.ready} ready, then paid ${amount} on the opponent’s turn.`,
      question: "What could that player still do after passing?", anchor: paid,
      priority: 58 + Math.min(end.ready, 4) + Math.min((paid.energy ?? 0) + (paid.power ?? 0), 4),
    });
  }
  return strongest(options);
}

/** Up to three distinct moments to inspect straight away. Each link belongs to this game. */
export function atlasReviewHighlights(b: AtlasGameBreakdown): AtlasReviewHighlight[] {
  const score = scoreMoment(b);
  const marker = b.markers.find(m => m.note && (m.logId || hasTurn(m.turn)))
    ?? b.markers.find(m => m.logId || hasTurn(m.turn));
  const marked: Candidate | undefined = marker && {
    kind: "decision", priority: 99, title: marker.label, detail: marker.note || "You marked this moment during the game.", anchor: marker,
  };
  const candidates = [score, marked, handMoment(b), exchangeMoment(b, score?.anchor.turn), runeMoment(b)]
    .filter((c): c is Candidate => !!c).sort((a, z) => z.priority - a.priority);
  const selected: AtlasReviewHighlight[] = [];
  for (const { priority: _, ...row } of candidates) {
    if (selected.some(({ anchor }) => (row.anchor.logId && row.anchor.logId === anchor.logId)
      || (row.anchor.at != null && row.anchor.at === anchor.at))) continue;
    selected.push(row);
    if (selected.length === 3) break;
  }
  return selected;
}
