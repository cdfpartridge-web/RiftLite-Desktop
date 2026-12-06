import type { BreakdownAnchor } from "../shared/atlasGameBreakdown";
import type { MatchDraft } from "../shared/types";

const prefix = "riftlite.practice-moment.v1.";
export const practiceMomentsChanged = "riftlite-practice-moments-changed";

export interface PracticeSource {
  matchId?: string;
  capturedAt: string;
}

export interface PracticeMoment extends PracticeSource {
  gameNumber: number;
  gameId?: string;
  markerId?: string;
  anchor?: BreakdownAnchor;
  label: string;
  question: string;
  savedAt: number;
}

export function practiceMomentKey(moment: Omit<PracticeMoment, "savedAt" | "question">) {
  const { matchId, capturedAt, gameNumber, markerId, anchor } = moment;
  return prefix + JSON.stringify([matchId || capturedAt, gameNumber, markerId || anchor?.logId || "", anchor?.at ?? null, anchor?.turn ?? null]);
}

export function readPracticeMoments(storage: Storage): PracticeMoment[] {
  const result: PracticeMoment[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    try {
      const moment = JSON.parse(storage.getItem(key) || "null") as PracticeMoment | null;
      if (moment && typeof moment.capturedAt === "string" && Number.isInteger(moment.gameNumber) && moment.gameNumber > 0
        && typeof moment.question === "string" && typeof moment.label === "string" && Number.isFinite(moment.savedAt)
        && practiceMomentKey(moment) === key) result.push(moment);
    } catch { /* Leave an unreadable entry on disk and continue showing the rest of the queue. */ }
  }
  return result.sort((a, b) => a.savedAt - b.savedAt);
}

export function matchingPracticeMoments(moment: Omit<PracticeMoment, "question" | "savedAt">, storage: Storage) {
  const moments = readPracticeMoments(storage);
  const samePosition = moments.filter(item => {
    const sameMatch = item.matchId && moment.matchId ? item.matchId === moment.matchId : item.capturedAt === moment.capturedAt;
    if (!sameMatch) return false;
    if (moment.markerId) return item.markerId === moment.markerId;
    return !item.markerId && item.gameNumber === moment.gameNumber && item.anchor?.logId === moment.anchor?.logId
      && item.anchor?.at === moment.anchor?.at && item.anchor?.turn === moment.anchor?.turn;
  });
  if (samePosition.length || !moment.markerId || !moment.matchId) return samePosition;
  // A live bookmark has no match ID, and the final series can use a different start time.
  // Only a unique, locally generated marker can identify it across those two sources.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(moment.markerId)) return [];
  const live = moments.filter(item => !item.matchId && item.markerId === moment.markerId);
  return live.length === 1 ? live : [];
}

export function savePracticeMoment(moment: PracticeMoment, storage: Storage = localStorage) {
  // Each moment gets its own key so two open windows can save different turns independently.
  const previous = matchingPracticeMoments(moment, storage);
  const existing = previous[0];
  const updated = { ...moment, matchId:moment.matchId || existing?.matchId, savedAt:existing?.savedAt ?? moment.savedAt };
  const slot = practiceMomentKey(updated);
  storage.setItem(slot, JSON.stringify(updated));
  for (const item of previous) if (practiceMomentKey(item) !== slot) storage.removeItem(practiceMomentKey(item));
  window.dispatchEvent(new Event(practiceMomentsChanged));
}

export function removePracticeMoment(moment: PracticeMoment) {
  localStorage.removeItem(practiceMomentKey(moment));
  window.dispatchEvent(new Event(practiceMomentsChanged));
}

export function resolvePracticeMatch(moment: PracticeSource & { markerId?: string }, matches: MatchDraft[]) {
  if (moment.matchId) return matches.find(match => match.id === moment.matchId && !match.deletedAt && match.keepReplay !== false);
  // A post-game preview can arrive before the final series has a match ID.
  const available = matches.filter(match => match.platform === "atlas" && !match.deletedAt && match.keepReplay !== false);
  if (moment.markerId) {
    const withMarker = available.filter(match => match.insightContext?.decisions?.some(decision => decision.id === moment.markerId));
    if (withMarker.length === 1) return withMarker[0];
  }
  const candidates = available.filter(match => match.capturedAt === moment.capturedAt);
  return candidates.length === 1 ? candidates[0] : undefined;
}

