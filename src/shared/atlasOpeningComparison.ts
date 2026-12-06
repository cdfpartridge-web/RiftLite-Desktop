import type { AtlasGameLogEntry, AtlasGameLogGame } from "./atlasGameLog.js";
import type { BreakdownAnchor } from "./atlasGameBreakdown.js";
import { parseReplayCardActionText } from "./replayCardText.js";
import type { MatchDraft } from "./types.js";

type OpeningMatch = Pick<MatchDraft, "games" | "myName" | "opponentName" | "myChampion" | "opponentChampion">;

interface OpeningFact {
  text: string;
  entry?: AtlasGameLogEntry;
  turnContext?: number;
}
interface TurnOpening {
  play?: OpeningFact;
  movedOnly?: boolean;
  spend?: OpeningFact;
}
export interface ComparedOpening {
  number: number;
  game?: AtlasGameLogGame;
  result?: string;
  missing?: string;
  starter?: OpeningFact;
  kept?: OpeningFact;
  turns: [TurnOpening, TurnOpening];
  firstPoints: { player: string; fact?: OpeningFact }[];
}

function clean(text: string) {
  return text.trim().replace(/[.!]$/, "");
}
function sameName(a?: string, b?: string) {
  return !!a?.trim() && !!b?.trim() && a.trim().toLowerCase() === b.trim().toLowerCase();
}
function removeActor(line: string, actor?: string) {
  const text = clean(line);
  return actor && text.toLowerCase().startsWith(actor.toLowerCase() + " ") ? text.slice(actor.length + 1) : text;
}

function openingForGame(number: number, candidates: AtlasGameLogGame[], match?: OpeningMatch): ComparedOpening {
  const saved = match?.games.find(game => game.gameNumber === number);
  const game = candidates.length === 1 ? candidates[0] : undefined;
  const result = saved && saved.result !== "Incomplete" ? saved.result : undefined;
  const opening: ComparedOpening = {number, game, result, turns: [{}, {}], firstPoints: []};
  if (!game) {
    opening.missing = candidates.length ? "Multiple captures for this game" : "Game log unavailable";
    return opening;
  }

  const report = game.breakdown;
  const names = (nickname?: string) => {
    if (sameName(nickname, match?.myName) && !sameName(nickname, match?.opponentName)) return "You";
    if (sameName(nickname, match?.opponentName) && !sameName(nickname, match?.myName)) return match?.opponentChampion || "Opponent";
    return nickname;
  };
  const byId = new Map<string, AtlasGameLogEntry>();
  for (const entry of game.entries) {
    byId.set(entry.id, entry);
    if (entry.nativeId) byId.set(entry.nativeId, entry);
  }
  const exact = (anchor?: BreakdownAnchor) => anchor?.logId ? byId.get(anchor.logId) : undefined;
  const context = (n?: number) => n && game.entries.some(e => e.turn === n) ? n : undefined;
  const starter = game.entries.find(row => /\bchose .+? to take the first turn\b/i.test(row.text));
  const chosen = starter?.text.match(/\bchose (.+?) to take the first turn\b/i)?.[1];
  if (starter && chosen) opening.starter = {text: names(chosen) || chosen, entry: starter};
  else if (saved?.wentFirst === "1st" || saved?.wentFirst === "2nd") {
    opening.starter = {text: saved.wentFirst === "1st" ? "You" : match?.opponentChampion || "Opponent", turnContext: context(1)};
  }

  // Only the player's verified kept cards qualify. Dealt and replacement cards have different meanings.
  const kept = report?.hand.filter(card => card.opening === "kept") ?? [];
  if (kept.length) {
    const tally = new Map<string, number>();
    for (const card of kept) tally.set(card.name, (tally.get(card.name) ?? 0) + 1);
    const text = [...tally].map(([card, count]) => count > 1 ? card + " ×" + count : card).join(", ");
    const mulligan = game.entries.find(row => /\bfinali[sz]ed (?:the |their )?mulligan\b/i.test(row.text) &&
      (sameName(row.actor, match?.myName) || (!row.actor && match?.myName && row.text.toLowerCase().startsWith(match.myName.toLowerCase() + " "))));
    opening.kept = {text, entry: mulligan ?? exact(kept[0].entered), turnContext: context(1)};
  }

  for (const n of [1, 2] as const) {
    const turn = opening.turns[n - 1];
    let firstMove: OpeningFact | undefined;
    for (const entry of game.entries) {
      if (entry.turn !== n) continue;
      const card = parseReplayCardActionText(entry.text);
      if (!card || /^(?:hidden|private|unknown|face[- ]?down)(?: card)?$/i.test(card.name)) continue;
      if (card.kind === "move" && !firstMove) {
        const moved = "Moved " + card.name + (card.toZone ? " to " + card.toZone : "");
        firstMove = {text: [names(entry.actor), moved].filter(Boolean).join(" · "), entry};
      }
      if (card.kind !== "play") continue;
      turn.play = {text: [names(entry.actor), card.name].filter(Boolean).join(" · "), entry};
      break;
    }
    if (!turn.play && firstMove) {
      turn.play = firstMove;
      turn.movedOnly = true;
    }
    const spent = report?.resources.find(resource => resource.turn === n && resource.kind !== "turn-end" &&
      [resource.energy, resource.power, resource.exhausted, resource.recycled].some(amount => typeof amount === "number" && amount > 0));
    if (spent) {
      const entry = exact(spent);
      const actor = entry?.actor;
      const action = removeActor(spent.text, actor);
      const owner = actor ? names(actor) : undefined;
      turn.spend = {text: (owner ? owner + " · " : "") + action.charAt(0).toUpperCase() + action.slice(1), entry, turnContext: context(n)};
    }
  }

  for (const side of [0, 1] as const) {
    const player = report?.players[side] || (side === 0 ? match?.myChampion : match?.opponentChampion) || "Player " + (side + 1);
    const point = report?.points.find(item => item.side === side && item.amount > 0 && item.kind !== "adjustment");
    if (!point) {
      opening.firstPoints.push({player});
      continue;
    }
    const action = point.kind === "conquer" ? "Conquered" : point.kind === "hold" ? "Held" : "";
    const detail = action && point.battlefield ? action + " " + point.battlefield : "+" + point.amount;
    const text = [point.turn ? "Turn " + point.turn : "", detail].filter(Boolean).join(" · ");
    opening.firstPoints.push({player, fact: {text, entry: exact(point), turnContext: context(point.turn)}});
  }
  return opening;
}

export function compareAtlasOpenings(games: AtlasGameLogGame[], match?: OpeningMatch): ComparedOpening[] {
  const numbers = new Set(games.map(game => game.gameNumber));
  for (const saved of match?.games ?? []) if (saved.result !== "Incomplete") numbers.add(saved.gameNumber);
  const series = [...numbers].filter(number => number >= 1 && number <= 3).sort((a, b) => a - b);
  return series.length >= 2 ? series.map(n => openingForGame(n, games.filter(g => g.gameNumber === n), match)) : [];
}

