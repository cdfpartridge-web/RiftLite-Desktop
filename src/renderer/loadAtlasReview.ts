/// <reference types="vite/client" />
import equal from "fast-deep-equal";
import type { AtlasGameLog } from "../shared/atlasGameLog";
import { loadAtlasMatchGameLog, type AtlasGameLogSegment } from "../shared/atlasMatchGameLog";
import type { AtlasReviewInput } from "../shared/atlasReview";
import type { MatchDraft, ReplayRecord } from "../shared/types";

export interface AtlasReviewSource {
  match: MatchDraft;
  segments: AtlasGameLogSegment[];
  previewInput?: AtlasReviewInput;
}

function matchEvidence(match?: MatchDraft) {
  return match && [match.id, match.platform, match.deletedAt, match.keepReplay, match.combinedFromMatchIds,
    match.myName, match.opponentName, match.myChampion, match.opponentChampion, match.format, match.games,
    match.rawEvidence, match.insightContext?.decisions];
}

function replayEvidence(replay: ReplayRecord) {
  const raw = replay.rawCapture;
  return [replay.id, replay.matchId, replay.platform, replay.deletedAt, replay.payloadUnavailable,
    replay.players, replay.events, replay.structuredEvents, replay.flags, replay.video?.startedAt, matchEvidence(replay.matchSnapshot),
    raw && [raw.captureSessionId, raw.localPath, raw.checksumSha256, raw.messageCount, raw.lastSeenAt,
      raw.captureCompletedAt, raw.compressedBytes, raw.partialWarnings, raw.captureLoss]];
}

// IPC sends fresh objects even for delivery and library metadata changes. Compare
// only inputs used by the review, never video frames, deck snapshots or artwork.
export function sameAtlasReviewSource(a: AtlasReviewSource, b: AtlasReviewSource): boolean {
  if (a.previewInput || b.previewInput) return a.previewInput === b.previewInput;
  if (a.match !== b.match && !equal(matchEvidence(a.match), matchEvidence(b.match))) return false;
  return a.segments === b.segments || (a.segments.length === b.segments.length && a.segments.every((segment, i) => {
    const next = b.segments[i];
    return segment.matchId === next.matchId && (segment.replay === next.replay || equal(replayEvidence(segment.replay), replayEvidence(next.replay)));
  }));
}

export async function analyseAtlasReview(input: AtlasReviewInput, signal: AbortSignal): Promise<AtlasGameLog> {
  signal.throwIfAborted();
  if (typeof Worker === "undefined") {
    const { buildAtlasReview } = await import("../shared/atlasReview");
    signal.throwIfAborted();
    return buildAtlasReview(input);
  }
  const { default: ReviewWorker } = await import("./atlasReview.worker?worker&inline");
  signal.throwIfAborted();
  // Analyse large captures only while the post-game review is open.
  return new Promise((resolve, reject) => {
    const worker = new ReviewWorker();
    function close() { signal.removeEventListener("abort", abort); worker.terminate(); }
    function abort() { close(); reject(new DOMException("Review closed", "AbortError")); }
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event: MessageEvent<AtlasGameLog>) => { close(); resolve(event.data); };
    worker.onerror = event => { close(); reject(new Error(event.message || "Could not read the Atlas capture.")); };
    try { worker.postMessage(input); } catch (error) { close(); reject(error); }
  });
}

export function onlyAtlasPreviewGame(log: AtlasGameLog, gameNumber?: number): AtlasGameLog {
  return { ...log, games: log.games.filter(game => game.gameNumber === gameNumber) };
}

export function loadAtlasReview(match: MatchDraft, segments: AtlasGameLogSegment[], readPayload:(id:string)=>Promise<unknown>, signal:AbortSignal) {
  return loadAtlasMatchGameLog(match, segments, id => {
    signal.throwIfAborted();
    return readPayload(id);
  }, input => analyseAtlasReview(input, signal));
}

