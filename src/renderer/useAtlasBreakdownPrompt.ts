import { useRef, useState } from "react";
import type { AtlasReviewInput } from "../shared/atlasReview";
import type { AtlasBreakdownReady, CaptureEvent, MatchDraft, RiftLiteApi } from "../shared/types";

interface OpenBreakdown {
  match: MatchDraft;
  gameNumber: number;
  previewInput?: AtlasReviewInput;
  finalMatchId?: string;
}

const sameGame = (a: AtlasBreakdownReady, b: AtlasBreakdownReady) =>
  a.sessionStartedAt === b.sessionStartedAt && a.gameNumber === b.gameNumber;

export function breakdownGameForReview(match: MatchDraft | null, ready: AtlasBreakdownReady | null): number | undefined {
  if (!match || match.platform !== "atlas" || match.source === "manual" || match.source === "scorepad"
    || match.keepReplay === false || match.deletedAt) return undefined;
  if (ready?.matchId === match.id) return ready.gameNumber;
  const completed = match.games.filter(game => game.result !== "Incomplete");
  return Math.max(1, ...completed.map(game => game.gameNumber));
}

export function newGameAfterPrompt(start: CaptureEvent, ready: AtlasBreakdownReady): boolean {
  if (start.kind !== "match-start") return false;
  const startedAt = Date.parse(String(start.payload.enhancedInsightsSessionStartedAt || start.capturedAt));
  const previous = Date.parse(ready.sessionStartedAt);
  return startedAt > previous || (start.platform === "atlas" && startedAt === previous
    && Number(start.payload.gameNumber) > ready.gameNumber);
}

export function useAtlasBreakdownPrompt() {
  const [notice, setNotice] = useState<AtlasBreakdownReady | null>(null);
  const [opened, setOpened] = useState<OpenBreakdown | null>(null);
  const last = useRef<AtlasBreakdownReady | null>(null);
  const latestStart = useRef<CaptureEvent | null>(null);
  const handled = useRef(false);
  const generation = useRef(0);
  const [opening, setOpening] = useState(false);

  function cancelRead() {
    generation.current++;
    setOpening(false);
  }

  function receive(ready: AtlasBreakdownReady) {
    if (latestStart.current && newGameAfterPrompt(latestStart.current, ready)) return;
    if (ready.matchId) {
      setOpened(current => current?.previewInput && current.match.capturedAt === ready.sessionStartedAt
        ? { ...current, finalMatchId: ready.matchId } : current);
    }
    const previous = last.current;
    if (previous && sameGame(previous, ready)) {
      // The last child result and the final series draft can refer to the same game.
      if (!ready.matchId || previous.matchId) return;
      last.current = ready;
      if (!handled.current) setNotice(ready);
      return;
    }
    if (previous && (Date.parse(ready.sessionStartedAt) < Date.parse(previous.sessionStartedAt)
      || (ready.sessionStartedAt === previous.sessionStartedAt && ready.gameNumber < previous.gameNumber))) return;
    cancelRead();
    last.current = ready;
    handled.current = false;
    setNotice(ready);
  }

  function dismiss() {
    cancelRead();
    handled.current = true;
    setNotice(null);
  }

  function onStart(event: CaptureEvent) {
    latestStart.current = event;
    if (last.current && newGameAfterPrompt(event, last.current)) dismiss();
  }

  function openDraft(match: MatchDraft, gameNumber: number) {
    if (last.current?.matchId === match.id || last.current?.sessionStartedAt === match.capturedAt) dismiss();
    setOpened({ match, gameNumber });
  }

  async function openNotice(
    ready: AtlasBreakdownReady, matches: MatchDraft[],
    bridge: Pick<RiftLiteApi, "getAtlasBreakdownPreview" | "getMatches">,
    onUnavailable: (message: string) => void
  ) {
    const request = ++generation.current;
    setOpening(true);
    try {
      let target: OpenBreakdown | undefined;
      if (!ready.matchId) {
        const input = await bridge.getAtlasBreakdownPreview(ready.id);
        if (input) target = { match: input.match, gameNumber: ready.gameNumber, previewInput: input };
      }
      const finalMatchId = ready.matchId || (last.current && sameGame(last.current, ready) ? last.current.matchId : undefined);
      if (finalMatchId && request === generation.current) {
        const match = matches.find(item => item.id === finalMatchId)
          ?? (await bridge.getMatches()).find(item => item.id === finalMatchId);
        if (match && !match.deletedAt && match.keepReplay !== false) target = { match, gameNumber: ready.gameNumber };
        else target = undefined;
      }
      if (request !== generation.current) return;
      if (target) {
        dismiss();
        setOpened(target);
      } else {
        dismiss();
        onUnavailable("This game’s capture is no longer available here. You can check the saved match in Review → Matches.");
      }
    } catch {
      if (request === generation.current) onUnavailable("The breakdown couldn’t open. Try View game breakdown again.");
    } finally {
      if (generation.current === request) setOpening(false);
    }
  }
  return { notice, opened, opening, receive, onStart, dismiss, openDraft, openNotice, close: () => setOpened(null) };
}
