import { describe, expect, it, vi } from "vitest";
import { attachReplayVideoToStore } from "../src/main/services/replayVideoAttachment.js";
import type { ReplayFlag, ReplayRecord, ReplayVideoAsset } from "../src/shared/types.js";
import { mergeLiveReplayFlags, targetLiveFlagToVideo } from "../src/shared/liveReplayFlags.js";

function replay(video?: ReplayVideoAsset): ReplayRecord {
  return {
    id: "replay-match-1",
    matchId: "match-1",
    platform: "atlas",
    capturedAt: "2026-07-18T23:05:40.973Z",
    title: "Irelia vs Nasus",
    players: { me: "Player", opponent: "Opponent" },
    events: [],
    rawCapture: {
      captureSessionId: "capture-1",
      localPath: "raw.json",
      indexPath: "raw.json.riftlite-index.json",
      messageCount: 100,
      droppedCount: 0,
      uncompressedBytes: 1000,
      uploadStatus: "uploaded"
    },
    video
  };
}

function video(path = "match.webm", durationMs = 60_000): ReplayVideoAsset {
  return {
    path,
    url: `file:///${path}`,
    filename: path,
    directory: ".",
    mimeType: "video/webm",
    source: "game-frame-direct",
    platform: "atlas",
    startedAt: "2026-07-18T23:05:41.000Z",
    endedAt: "2026-07-18T23:06:41.000Z",
    durationMs,
    sizeBytes: 1000,
    width: 1920,
    height: 1080,
    fps: 30,
    captureIntervalMs: 33,
    bitrateKbps: 8000,
    codec: "VP8 WebM",
    quality: "youtube",
    hasAudio: false,
    containerFinalized: true
  };
}

describe("replay video attachment", () => {
  it("seeks into the right clip after a restart, excluding the gap, and keeps the note if just the first clip survives", () => {
    const first = video();
    const second = { ...video("second.webm"), startedAt: "2026-07-18T23:08:41.000Z", endedAt: "2026-07-18T23:09:41.000Z" };
    const merged = { ...video("joined.mp4", 120_000), endedAt: second.endedAt, segments: [first, second] };
    const flag: ReplayFlag = {
      id: "enhanced-insight-second-game", label: "Play bookmark", note: "Save a rune",
      targetType: "video-time", targetId: "pending", targetLabel: "", timeMs: 8300,
      capturedAt: "2026-07-18T23:08:49.350Z", createdAt: "2026-07-18T23:08:49.350Z"
    };
    expect(targetLiveFlagToVideo(flag, second, "replay-1", second.startedAt)).toMatchObject({ timeMs: 8300, targetId: "second.webm:8300" });
    expect(targetLiveFlagToVideo(flag, merged, "replay-1", second.startedAt)).toMatchObject({ timeMs: 68_300, targetId: "joined.mp4:68300" });
    expect(targetLiveFlagToVideo(flag, merged, "replay-1")).toMatchObject({ timeMs: 68_350, targetId: "joined.mp4:68350" });
    const afterFailedMerge = targetLiveFlagToVideo(flag, first, "replay-1", second.startedAt);
    expect(afterFailedMerge).toMatchObject({ targetType: "replay", targetId: "replay-1", note: "Save a rune", capturedAt: flag.capturedAt });
    expect(afterFailedMerge).not.toHaveProperty("timeMs");
    expect(targetLiveFlagToVideo({ ...flag, capturedAt: "2026-07-18T23:07:00.000Z" }, merged, "replay-1").targetType).toBe("replay");
  });

  it.each(["before", "after"])("keeps one seekable bookmark when Match Review saves %s video attachment", async (when) => {
    const asset = video();
    const id = "enhanced-insight-one";
    const decision: ReplayFlag = {
      id, targetType: "replay", targetId: "replay-match-1", targetLabel: "Bookmarked play",
      type: "good-line", label: "Play bookmark", note: "I kept two energy open.",
      createdAt: asset.startedAt, capturedAt: asset.startedAt, updatedAt: asset.endedAt, timeMs: 800
    };
    const videoFlag: ReplayFlag = {
      ...decision, type: "key-turn", targetType: "video-time", targetId: "match.webm:500", targetLabel: "Video 0:00",
      timeMs: 500, note: "Two energy", updatedAt: asset.startedAt
    };
    const previous: ReplayFlag = { ...decision, id: "other", label: "Earlier note" };
    let current: ReplayRecord = { ...replay(), flags: when === "before" ? [previous, decision] : [previous] };
    const store = {
      getReplays: async () => [current],
      updateReplay: async (_id: string, update: (row: ReplayRecord) => ReplayRecord) => current = update(current)
    };
    const attachment = await attachReplayVideoToStore(store, "match-1", asset, { flags: [videoFlag] });
    expect(attachment.attached).toBe(true);
    if (when === "after") current.flags = mergeLiveReplayFlags(current.flags, [decision]);
    expect(current.flags).toEqual([previous, { ...videoFlag, note: decision.note, updatedAt: decision.updatedAt, type: "good-line" }]);
    expect(mergeLiveReplayFlags(current.flags, [decision])).toEqual(current.flags);
    expect(mergeLiveReplayFlags(current.flags, [videoFlag])).toEqual(current.flags);
  });

  it("keeps separately tagged plays at the same media time and collapses legacy duplicate IDs", () => {
    const capturedAt = video().startedAt;
    const first: ReplayFlag = {
      id: "enhanced-insight-first", label: "Play bookmark", note: "First thought", targetType: "video-time",
      targetId: "match.webm:500", targetLabel: "Video 0:01", timeMs: 500, capturedAt, createdAt: capturedAt
    };
    const second = { ...first, id: "enhanced-insight-second", note: "Second thought" };
    const semantic = { ...first, targetType: "replay" as const, targetId: "replay-match-1" };
    expect(mergeLiveReplayFlags([semantic, first], [second])).toEqual([first, second]);
  });

  it("waits for the replay row and patches video without losing raw capture metadata", async () => {
    let current: ReplayRecord | null = null;
    const wait = vi.fn(async () => {
      current = replay();
    });
    const store = {
      getReplays: async () => current ? [current] : [],
      updateReplay: async (_id: string, update: (replay: ReplayRecord) => ReplayRecord) => {
        if (!current) return null;
        current = update(current);
        return current;
      }
    };

    const result = await attachReplayVideoToStore(store as never, "match-1", video(), {
      attempts: 2,
      retryDelayMs: 0,
      wait
    });

    expect(wait).toHaveBeenCalledOnce();
    expect(result.attached).toBe(true);
    expect(result.replay?.video?.path).toBe("match.webm");
    expect(result.replay?.rawCapture?.uploadStatus).toBe("uploaded");
  });

  it("retains the longer recording and remaps bookmarks using their capture times", async () => {
    let current = replay(video("longer.webm", 90_001));
    const store = {
      getReplays: async () => [current],
      updateReplay: async (_id: string, update: (replay: ReplayRecord) => ReplayRecord) => {
        current = update(current);
        return current;
      }
    };

    const shorter = video("shorter.webm");
    const flag: ReplayFlag = {
      id: "enhanced-insight-one", targetType: "video-time", targetId: "shorter.webm:100",
      targetLabel: "Video 0:00", label: "Play bookmark", note: "Wait here", timeMs: 100,
      capturedAt: new Date(Date.parse(shorter.startedAt) + 12_000).toISOString(), createdAt: shorter.startedAt
    };
    const late = { ...flag, id: "later", capturedAt: new Date(Date.parse(shorter.startedAt) + 100_000).toISOString() };
    const result = await attachReplayVideoToStore(store as never, "match-1", shorter, {
      attempts: 1, flags: [flag, late]
    });

    expect(result.attached).toBe(false);
    expect(result.replay?.video?.path).toBe("longer.webm");
    expect(result.replay?.rawCapture?.uploadStatus).toBe("uploaded");
    expect(result.replay?.flags?.[0]).toMatchObject({ id: flag.id, targetType: "video-time", targetId: "longer.webm:12000", timeMs: 12_000, note: flag.note });
    expect(result.replay?.flags?.[1]).toMatchObject({ id: late.id, targetType: "replay", targetId: current.id, capturedAt: late.capturedAt, note: late.note });
    expect(result.replay?.flags?.[1]).not.toHaveProperty("timeMs");
  });
});
