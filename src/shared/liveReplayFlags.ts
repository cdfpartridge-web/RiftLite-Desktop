import type { ReplayFlag, ReplayVideoAsset } from "./types.js";

export function targetLiveFlagToVideo(
  flag: ReplayFlag,
  video: ReplayVideoAsset,
  replayId: string,
  sourceStartedAt?: string
): ReplayFlag {
  const capturedAt = Date.parse(flag.capturedAt);
  let precedingMs = 0;
  for (const segment of video.segments ?? [video]) {
    const start = Date.parse(segment.startedAt);
    const wallOffset = capturedAt - start;
    const sourceMatches = sourceStartedAt === segment.startedAt;
    // A live offset is measured from recorder startup. Capture time locates bookmarks
    // in a different retained recording whose media clock may start elsewhere.
    const localMs = sourceMatches && typeof flag.timeMs === "number" ? flag.timeMs : wallOffset;
    const belongs = sourceStartedAt ? sourceMatches : wallOffset >= 0 && capturedAt <= Date.parse(segment.endedAt);
    if (belongs && Number.isFinite(localMs) && localMs >= 0 && (sourceMatches || localMs <= segment.durationMs)) {
      const timeMs = Math.min(video.durationMs, precedingMs + Math.min(localMs, segment.durationMs));
      const seconds = Math.round(timeMs / 1000);
      return { ...flag, targetType: "video-time", timeMs,
        targetId: `${video.path || video.url || video.filename}:${Math.round(timeMs)}`,
        targetLabel: `Video ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` };
    }
    precedingMs += segment.durationMs;
  }
  // Preserve the original timestamp and note when this video omits the source moment.
  const { timeMs: _offsetInMissingClip, ...bookmark } = flag;
  return { ...bookmark, targetType: "replay", targetId: replayId, targetLabel: "Bookmarked play" };
}

/** Match review owns the assessment and note. The recording owns the seek target. */
function combineLiveFlag(previous: ReplayFlag, incoming: ReplayFlag): ReplayFlag {
  if (incoming.targetType !== "video-time" && previous.targetType !== "video-time") {
    return { ...previous, ...incoming };
  }
  const video = incoming.targetType === "video-time" ? incoming : previous;
  const decision = incoming.targetType === "video-time" ? previous : incoming;
  const newerVideoNote = Boolean(video.updatedAt && (!decision.updatedAt || video.updatedAt > decision.updatedAt));
  return {
    ...video,
    ...decision,
    targetType: "video-time",
    targetId: video.targetId,
    targetLabel: video.targetLabel,
    capturedAt: video.capturedAt,
    timeMs: video.timeMs,
    ...(newerVideoNote ? { note: video.note, updatedAt: video.updatedAt } : {})
  };
}

/** A recorded and a semantic bookmark can arrive in either order with the same ID. */
export function mergeLiveReplayFlags(existing: readonly ReplayFlag[] = [], additions: readonly ReplayFlag[]): ReplayFlag[] {
  const flags = new Map<string, ReplayFlag>();
  const videoTargets = new Set<string>();
  function add(flag: ReplayFlag, isNew: boolean) {
    const previous = flags.get(flag.id);
    if (flag.targetType === "video-time") {
      const target = `${flag.targetId}:${flag.label.toLowerCase()}`;
      if (isNew && !previous && !flag.id.startsWith("enhanced-insight-") && videoTargets.has(target)) return;
      videoTargets.add(target);
    }
    flags.set(flag.id, previous ? combineLiveFlag(previous, flag) : flag);
  }
  for (const flag of existing) add(flag, false);
  for (const flag of additions) add(flag, true);
  return [...flags.values()];
}
