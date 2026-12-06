import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as realDelay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mergeRawCaptureReplayMetadata,
  RawCaptureService,
  rawCaptureDiscordActiveDeckFromMatch,
  rawCaptureMatchSummaryFromDraft,
  riftLiteTcgaWebReplayAutoUploadAccountUid,
  riftLiteTcgaWebReplayCaptureAccountUid,
  webReplayIncompleteOverrideAllowed
} from "../src/main/services/rawCaptureService";
import type { RiftLiteStore } from "../src/main/services/store";
import { GameplayMaintenanceDeferredError } from "../src/main/services/gameplayMaintenanceScheduler";
import type {
  MatchDraft,
  RawCaptureAppendFramePayload,
  RawCaptureReplayMetadata,
  ReplayRecord,
  ReplayVideoAsset,
  UserSettings
} from "../src/shared/types";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function settings(rawCapture: Partial<UserSettings["rawCapture"]>, replayDirectory: string): UserSettings {
  return {
    rawCapture: {
      enabled: false,
      webReplayAutoUploadEnabled: false,
      webReplayAutoUploadAccountUid: "",
      tcgaWebReplayAutoUploadEnabled: false,
      tcgaWebReplayAutoUploadAccountUid: "",
      webReplayDiscordShareEnabled: false,
      webReplayDiscordShareAccountUid: "",
      webReplayDiscordShareHubIds: [],
      uploadEnabled: false,
      endpoint: "https://riftreplay.com/api/v1/replays",
      apiKey: "",
      visibility: "private",
      ...rawCapture
    },
    replayDirectory,
    accountLastVerifiedAt: "2026-07-21T14:00:00.000Z",
    accountLastVerificationError: ""
  } as UserSettings;
}

function replay(id = "replay-1", roomCode = "ABCDE", platform: ReplayRecord["platform"] = "atlas"): ReplayRecord {
  return {
    id,
    matchId: "match-1",
    platform,
    capturedAt: "2026-06-29T10:00:00.000Z",
    title: "Ahri vs Vex",
    players: {
      me: "BMU",
      opponent: "Tester"
    },
    events: roomCode
      ? [{
          id: `event-${id}`,
          platform,
          kind: "match-end",
          capturedAt: "2026-06-29T10:00:00.000Z",
          url: "https://riftatlas.com/game",
          payload: { roomCode }
        }]
      : []
  };
}

function twoGameBo3Replay(id = "bo3-result-replay", roomCode = "ROOM2"): ReplayRecord {
  const base = replay(id, roomCode);
  return {
    ...base,
    matchSnapshot: {
      id: base.matchId,
      platform: "atlas",
      status: "saved",
      capturedAt: base.capturedAt,
      updatedAt: "2026-06-29T10:30:00.000Z",
      result: "Loss",
      format: "Bo3",
      score: "0-2",
      myName: "Private Perspective Player",
      opponentName: "Private Opponent",
      myChampion: "Akali",
      opponentChampion: "Akali",
      myBattlefield: "Stored Battlefield Must Not Upload",
      opponentBattlefield: "Stored Opponent Battlefield Must Not Upload",
      deckName: "Private Deck Name",
      deckSourceId: "private-deck-id",
      flags: "private flags",
      notes: "private notes",
      games: [{
        gameNumber: 1,
        result: "Loss",
        myPoints: 5,
        oppPoints: 8,
        myBattlefield: "Stored Game One Battlefield Must Not Upload",
        oppBattlefield: "Stored Game One Opponent Battlefield Must Not Upload"
      }, {
        gameNumber: 2,
        result: "Loss",
        myPoints: 4,
        oppPoints: 5,
        myBattlefield: "Stored Game Two Battlefield Must Not Upload",
        oppBattlefield: "Stored Game Two Opponent Battlefield Must Not Upload"
      }],
      rawEvidence: [{
        id: "private-evidence-id",
        platform: "atlas",
        kind: "match-end",
        capturedAt: "2026-06-29T10:30:00.000Z",
        url: "https://private.example/PRIVATE_ROOM",
        payload: { secret: "PRIVATE_RAW_EVIDENCE" }
      }],
      sync: {
        community: "disabled",
        hubs: {},
        teams: {}
      }
    }
  };
}

function oneGameBo1Replay(
  id = "bo1-result-replay",
  roomCode = "ROOM1",
  result: "Win" | "Loss" | "Draw" | "Incomplete" = "Win"
): ReplayRecord {
  const base = replay(id, roomCode);
  const resolved = result !== "Incomplete";
  return {
    ...base,
    matchSnapshot: {
      id: base.matchId,
      platform: "atlas",
      status: resolved ? "saved" : "incomplete",
      capturedAt: base.capturedAt,
      updatedAt: base.capturedAt,
      result,
      format: "Bo1",
      score: result === "Win" ? "1-0" : result === "Loss" ? "0-1" : result === "Draw" ? "0-0" : "",
      myName: "BMU",
      opponentName: "Tester",
      myChampion: "Akali",
      opponentChampion: "Lee Sin",
      myBattlefield: "",
      opponentBattlefield: "",
      deckName: "",
      deckSourceId: "",
      flags: "",
      notes: "",
      games: [{
        gameNumber: 1,
        result,
        myPoints: 4,
        oppPoints: 4,
        myBattlefield: "",
        oppBattlefield: ""
      }],
      rawEvidence: [],
      sync: { community: "disabled", hubs: {}, teams: {} }
    }
  };
}

function atlasFrame(
  raw: string,
  options: { ts?: number; requestUrl?: string; socketId?: string } = {}
): RawCaptureAppendFramePayload {
  return {
    platform: "atlas",
    requestUrl: options.requestUrl ?? "wss://riftatlas.example/room",
    frame: {
      seq: 99,
      ts: options.ts ?? 1781360000000,
      dir: "in",
      socketId: options.socketId,
      raw
    }
  };
}

async function tempReplayDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "riftlite-raw-capture-"));
  tempDirs.push(dir);
  return dir;
}

function fakeStore(initialSettings: UserSettings): RiftLiteStore {
  let currentSettings = initialSettings;
  let replays: ReplayRecord[] = [];
  const purgedReplayIds = new Set<string>();
  let matches: MatchDraft[] = [];
  const hasActiveParent = (replayId?: string, matchId?: string) => {
    if (replayId) {
      if (purgedReplayIds.has(replayId)) return false;
      const replay = replays.find((item) => item.id === replayId);
      if (replay) return !replay.deletedAt && (!matchId || replay.matchId === matchId);
    }
    return Boolean(matchId && matches.some((match) => match.id === matchId && !match.deletedAt));
  };
  return {
    getSettings: async () => currentSettings,
    saveReplay: async (next: ReplayRecord) => {
      replays = [next, ...replays.filter((item) => item.id !== next.id)];
      return next;
    },
    saveReplayIfMatchActive: async (next: ReplayRecord) => {
      if (purgedReplayIds.has(next.id)) return null;
      const existing = replays.find((item) => item.id === next.id);
      if (existing?.deletedAt) return null;
      replays = [next, ...replays.filter((item) => item.id !== next.id)];
      return next;
    },
    updateActiveReplay: async (id: string, update: (current: ReplayRecord) => ReplayRecord) => {
      if (purgedReplayIds.has(id)) return null;
      const current = replays.find((item) => item.id === id && !item.deletedAt);
      if (!current) {
        return null;
      }
      const next = update(current);
      replays = [next, ...replays.filter((item) => item.id !== id)];
      return next;
    },
    updateReplay: async (id: string, update: (current: ReplayRecord) => ReplayRecord) => {
      const current = replays.find((item) => item.id === id);
      if (!current) {
        return null;
      }
      const next = update(current);
      replays = [next, ...replays.filter((item) => item.id !== id)];
      return next;
    },
    getReplays: async () => replays.filter((item) => !item.deletedAt),
    getDeletedReplays: async () => replays.filter((item) => Boolean(item.deletedAt)),
    deleteReplay: async (id: string) => {
      replays = replays.map((item) => item.id === id
        ? { ...item, deletedAt: new Date().toISOString() }
        : item);
    },
    purgeReplay: async (id: string) => {
      purgedReplayIds.add(id);
      replays = replays.filter((item) => item.id !== id);
    },
    hasActiveRawCaptureParent: async (replayId?: string, matchId?: string) => hasActiveParent(replayId, matchId),
    hasActiveRawCaptureParents: async (parents: ReadonlyArray<{ replayId?: string; matchId?: string }>) => (
      parents.map(({ replayId, matchId }) => hasActiveParent(replayId, matchId))
    ),
    getMatches: async () => matches,
    getDeletedMatches: async () => [],
    saveMatch: async (next: MatchDraft) => {
      matches = [next, ...matches.filter((item) => item.id !== next.id)];
      return next;
    },
    saveSettings: async (patch: Partial<UserSettings>) => {
      currentSettings = { ...currentSettings, ...patch };
      return currentSettings;
    }
  } as unknown as RiftLiteStore;
}

const MISSING_MULLIGAN_ERROR = "RiftLite replay complete 422: Replay capture is incomplete: The replay did not capture the opening mulligan.";

async function failedMulliganUploadHarness() {
  const replayDirectory = await tempReplayDirectory();
  const store = fakeStore({
    ...settings({
      enabled: true,
      webReplayAutoUploadEnabled: true,
      webReplayAutoUploadAccountUid: "account-1",
      visibility: "private"
    }, replayDirectory),
    accountUid: "account-1",
    firebaseRefreshToken: "refresh-token"
  } as UserSettings);
  const rawDirectory = join(replayDirectory, "Raw Capture");
  await mkdir(rawDirectory, { recursive: true });
  const captureSessionId = "missing-mulligan-capture";
  const rawPath = join(rawDirectory, `${captureSessionId}.json`);
  const indexPath = `${rawPath}.riftlite-index.json`;
  const parent = oneGameBo1Replay("missing-mulligan-replay", "MULLIGAN");
  await store.saveMatch(parent.matchSnapshot!);
  await writeFile(rawPath, JSON.stringify({
    schema: "riftreplay-raw-capture",
    version: 1,
    capture: {
      captureSessionId,
      identity: {
        roomCode: "MULLIGAN",
        firstSeenAt: Date.parse(parent.capturedAt),
        lastSeenAt: Date.parse(parent.capturedAt) + 60_000
      },
      lifecycle: {
        lastPhase: "lobby",
        lastGameNumber: 1,
        boundaries: [],
        phases: [],
        games: []
      }
    },
    messages: []
  }), "utf8");
  const metadata: RawCaptureReplayMetadata = {
    provider: "riftlite-v2",
    captureSessionId,
    messageCount: 75,
    uploadStatus: "failed",
    processingStatus: "failed",
    localPath: rawPath,
    visibility: "private",
    webReplayAutoUploadEligible: true,
    webReplayAutoUploadAccountUid: "account-1",
    webReplayDiscordShareEligible: false,
    lastUploadAttemptAt: "2026-08-02T11:01:58.000Z",
    processingUpdatedAt: "2026-08-02T11:01:58.000Z",
    error: MISSING_MULLIGAN_ERROR
  };
  const replayWithCapture = await store.saveReplay({ ...parent, rawCapture: metadata });
  await writeFile(indexPath, JSON.stringify({
    schema: "riftlite-raw-capture-index",
    version: 1,
    updatedAt: "2026-08-02T11:01:58.000Z",
    platform: "atlas",
    artifactEncoding: "json",
    localPath: rawPath,
    indexPath,
    requiresLocalReplayParent: true,
    localReplayId: replayWithCapture.id,
    localMatchId: replayWithCapture.matchId,
    title: replayWithCapture.title,
    identity: {
      platform: "atlas",
      captureSessionId,
      roomCode: "MULLIGAN",
      localReplayId: replayWithCapture.id,
      localMatchId: replayWithCapture.matchId,
      capturedAt: replayWithCapture.capturedAt
    },
    metadata
  }), "utf8");
  return {
    captureSessionId,
    indexPath,
    rawPath,
    replay: replayWithCapture,
    service: new RawCaptureService(store, async () => "id-token"),
    store
  };
}

async function recoveredManifestHarness(
  packets: unknown[] = [{ type: "auth" }, { type: "ready" }],
  metadataPatch: Partial<RawCaptureReplayMetadata> = {},
  manifestPatch: Record<string, unknown> = {}
) {
  const replayDirectory = await tempReplayDirectory();
  const store = fakeStore({
    ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "owner" }, replayDirectory),
    accountUid: "owner", firebaseRefreshToken: "test-refresh"
  });
  const directory = join(replayDirectory, "Raw Capture");
  await mkdir(directory, { recursive: true });
  const captureSessionId = "older-recovery";
  const localPath = join(directory, `${captureSessionId}.json`);
  const indexPath = `${localPath}.riftlite-index.json`;
  const source = JSON.stringify({
    schema: "riftreplay-raw-capture", version: 1,
    capture: { captureSessionId, lifecycle: { lastPhase: null, phases: [], games: [] } },
    messages: packets.map((packet) => ({ raw: JSON.stringify(packet) }))
  });
  await writeFile(localPath, source, "utf8");
  const manifest = {
    schema: "riftlite-raw-capture-index", version: 1, platform: "atlas", artifactEncoding: "json",
    updatedAt: "2026-09-20T12:00:00.000Z", recoveredFromJournalAt: "2026-09-20T12:00:00.000Z",
    requiresLocalReplayParent: false, title: "Recovered Atlas capture", localPath, indexPath,
    identity: { platform: "atlas", captureSessionId },
    metadata: {
      provider: "riftlite-v2", captureSessionId, localPath, messageCount: packets.length,
      uploadStatus: "not-uploaded", processingStatus: "pending", deliveryStage: "queued",
      webReplayAutoUploadEligible: true, webReplayAutoUploadAccountUid: "owner", ...metadataPatch
    },
    ...manifestPatch
  };
  await writeFile(indexPath, JSON.stringify(manifest), "utf8");
  return { store, service: new RawCaptureService(store), manifest, source, localPath, indexPath };
}

async function readyDiscordQueueHarness() {
  const replayDirectory = await tempReplayDirectory();
  const initialSettings = { ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "account-1",
    webReplayDiscordShareEnabled: true, webReplayDiscordShareAccountUid: "account-1", webReplayDiscordShareHubIds: ["hub-1"], visibility: "private" }, replayDirectory),
    accountUid: "account-1", firebaseRefreshToken: "refresh-token", activeHubs: [{ id: "hub-1", name: "Team", sync: true, role: "member" }]
  } as UserSettings;
  const store = fakeStore(initialSettings);
  const service = new RawCaptureService(store, async () => "id-token");
  const add = async (id: string, patch: Partial<RawCaptureReplayMetadata> = {}) => {
    const parent = oneGameBo1Replay(`replay-${id}`, `ROOM-${id}`);
    parent.matchId = `match-${id}`;
    parent.matchSnapshot!.id = parent.matchId;
    parent.capturedAt = "2026-07-10T10:00:00.000Z";
    await store.saveMatch(parent.matchSnapshot!);
    const directory = join(replayDirectory, "Raw Capture");
    await mkdir(directory, { recursive: true });
    const localPath = join(directory, `${id}.json`);
    const summary = rawCaptureMatchSummaryFromDraft(parent.matchSnapshot)!;
    const source = JSON.stringify({ schema: "riftreplay-raw-capture", version: 1, capture: { captureSessionId: id, match: summary }, messages: [] });
    await writeFile(localPath, source, "utf8");
    const metadata: RawCaptureReplayMetadata = { provider: "riftlite-v2", captureSessionId: id, localPath, messageCount: 3,
      uploadId: `rl2_${id}`, uploadUrl: `https://www.riftlite.com/replays/rl2_${id}`, statusEndpoint: `https://www.riftlite.com/api/v2/replays/rl2_${id}/status`,
      uploadStatus: "uploaded", processingStatus: "ready", deliveryStage: "ready", visibility: "unlisted", resultStatus: "resolved",
      uploadedAt: "2026-07-10T10:00:00.000Z", lastUploadAttemptAt: "2026-07-10T10:00:00.000Z", processingUpdatedAt: "2026-07-10T10:00:00.000Z",
      webReplayAutoUploadEligible: true, webReplayAutoUploadAccountUid: "account-1", webReplayDiscordShareEligible: true,
      webReplayDiscordShareAccountUid: "account-1", webReplayDiscordShareHubIds: ["hub-1"], discordShareStatus: "failed",
      discordLastAttemptAt: "2026-07-10T10:00:00.000Z", checksumSha256: createHash("sha256").update(gzipSync(Buffer.from(source))).digest("hex"), ...patch };
    const saved = await store.saveReplay({ ...parent, rawCapture: metadata });
    const indexPath = `${localPath}.riftlite-index.json`;
    const manifest = { schema: "riftlite-raw-capture-index", version: 1, platform: "atlas", artifactEncoding: "json", updatedAt: metadata.processingUpdatedAt,
      localPath, indexPath, requiresLocalReplayParent: true, localReplayId: saved.id, localMatchId: saved.matchId, title: saved.title, match: summary,
      identity: { platform: "atlas", captureSessionId: id, localReplayId: saved.id, localMatchId: saved.matchId }, metadata };
    await writeFile(indexPath, JSON.stringify(manifest), "utf8");
    return { replay: saved, manifest, indexPath, source };
  };
  return { store, service, add, initialSettings };
}

describe("RawCaptureService", () => {

  it("cancels a timed-out response body before retrying a pending visibility update", async () => {
    const harness = await readyDiscordQueueHarness();
    await harness.add("body-deadline", { visibility: "unlisted", pendingVisibility: "private",
      webReplayDiscordShareEligible: false, discordShareStatus: undefined,
      deliveryStage: "paused", error: "Visibility change is waiting." });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(stream, { status: 503 }))
      .mockImplementationOnce(async () => {
        expect(cancel).toHaveBeenCalledOnce();
        expect(stream.locked).toBe(false);
        expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
        return new Response(JSON.stringify({ replay: { replayId: "rl2_body-deadline", status: "ready", visibility: "private" } }));
      });
    vi.useFakeTimers();
    const task = harness.service.uploadPendingRawCaptures(5, true);
    for (let tries = 0; !fetchMock.mock.calls.length && tries < 200; tries++) await realDelay(5);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    for (let tries = 0; fetchMock.mock.calls.length < 2 && tries < 100; tries++) {
      await vi.advanceTimersByTimeAsync(250);
      await realDelay(5);
    }
    expect(await task).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await harness.store.getReplays())[0].rawCapture).toMatchObject({ visibility: "private", deliveryStage: "ready" });
  });
  it.each(["private", "unlisted", "public"] as const)("keeps a healthy finished %s replay out of the queue when future defaults change", async (visibility) => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("finished-privacy", { visibility, webReplayDiscordShareEligible: false, discordShareStatus: undefined });
    await harness.store.saveSettings({ rawCapture: { ...harness.initialSettings.rawCapture,
      visibility: visibility === "public" ? "private" : "public", webReplayDiscordShareEnabled: false } });
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const restarted = new RawCaptureService(harness.store, async () => "id-token");

    expect(await restarted.uploadPendingRawCaptures()).toBe(0);
    expect(await restarted.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await harness.store.getReplays())[0].rawCapture?.visibility).toBe(visibility);
    expect(JSON.parse(await readFile(entry.indexPath, "utf8")).metadata.visibility).toBe(visibility);
  });

  it("does not use a foreground upload retry to rewrite a completed replay with the new default", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("foreground-privacy", { visibility: "unlisted", webReplayDiscordShareEligible: false });
    const fetchMock = vi.spyOn(globalThis, "fetch");
    await expect(harness.service.uploadRawCaptureToRiftLite(entry.replay.id, "public", { forceRetry: true }))
      .resolves.toMatchObject({ visibility: "unlisted" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await harness.store.getReplays())[0].rawCapture?.visibility).toBe("unlisted");
  });

  it.each(["current", "legacy"] as const)("resumes a %s failed visibility change after restart using its saved target", async (receipt) => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("pending-privacy", { visibility: "unlisted", webReplayDiscordShareEligible: false,
      discordShareStatus: undefined, deliveryStage: "paused", nextRetryAt: "2026-07-10T10:00:00.000Z",
      pendingVisibility: receipt === "current" ? "private" : undefined,
      error: "Replay is online, but RiftLite could not set its visibility to private: Temporary service error." });
    await harness.store.saveSettings({ rawCapture: { ...harness.initialSettings.rawCapture, visibility: "public", webReplayDiscordShareEnabled: false } });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      replay: { replayId: "rl2_pending-privacy", status: "ready", visibility: "private" }
    }), { status: 200 }));
    const restarted = new RawCaptureService(harness.store, async () => "id-token");

    expect(await restarted.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "PATCH", body: JSON.stringify({ visibility: "private" }) });
    const metadata = (await harness.store.getReplays())[0].rawCapture!;
    expect(metadata).toMatchObject({ visibility: "private", processingStatus: "ready", deliveryStage: "ready" });
    expect(metadata.pendingVisibility).toBeUndefined();
    expect(metadata.error).toBeUndefined();
    expect(JSON.parse(await readFile(entry.indexPath, "utf8")).metadata.pendingVisibility).toBeUndefined();
    expect(await restarted.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not treat an unrelated paused error as consent to change a finished replay", async () => {
    const harness = await readyDiscordQueueHarness();
    await harness.add("unrelated-error", { visibility: "unlisted", webReplayDiscordShareEligible: false,
      discordShareStatus: undefined, deliveryStage: "paused", error: "Temporary replay service error." });
    const fetchMock = vi.spyOn(globalThis, "fetch");
    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("marks background Discord retries as automatic and respects a server-side Private choice after restart", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("private-on-website");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: "replay_visibility_changed", message: "This replay is now Private. Automatic Discord sharing has stopped." }
    }), { status: 403 }));

    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ automatic: true, retryDelivery: true, hubIds: ["hub-1"] });
    const stopped = (await harness.store.getReplays())[0].rawCapture!;
    expect(stopped).toMatchObject({ visibility: "private", processingStatus: "ready", uploadStatus: "uploaded",
      webReplayDiscordShareEligible: false, discordShareStoppedAt: expect.any(String) });
    expect(stopped.discordShareStatus).toBeUndefined();
    expect(JSON.parse(await readFile(entry.indexPath, "utf8")).metadata.visibility).toBe("private");
    const restarted = new RawCaptureService(harness.store, async () => "id-token");
    expect(await restarted.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    await expect(restarted.shareRawCaptureToDiscord(entry.replay.id, ["hub-1"])).resolves.toMatchObject({ status: "shared", visibility: "unlisted" });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).not.toHaveProperty("automatic");
  });

  it("keeps a Public replay Public when an automatic Discord retry confirms that choice", async () => {
    const harness = await readyDiscordQueueHarness();
    await harness.add("public-on-website", { visibility: "public" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ ok: true,
      visibility: "public", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain("/share-discord");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).automatic).toBe(true);
    expect((await harness.store.getReplays())[0].rawCapture?.visibility).toBe("public");
  });

  it("does not remove the automatic privacy guard to retry an older website's strict request schema", async () => {
    const harness = await readyDiscordQueueHarness();
    await harness.add("old-website-auto");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: "invalid_hubs", message: "Choose one or more valid private hubs." }
    }), { status: 400 }));
    expect(await harness.service.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((await harness.store.getReplays())[0].rawCapture).toMatchObject({ processingStatus: "ready", discordShareBlockedReason: "setup" });
    expect(await harness.service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("stops only this ready capture's Discord retries across aliases and restart without changing privacy or past posts", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("stop-share", { discordShareStatus: "partial", discordSharedHubIds: ["prior-hub"], discordSharedAt: "2026-07-10T10:01:00.000Z", discordShareError: "One destination failed." });
    await harness.store.saveReplay({ ...entry.replay, id: "same-capture-alias" });
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const publish = vi.fn();
    const updateLocal = vi.fn();
    const service = new RawCaptureService(harness.store, async () => "id-token", publish, updateLocal);
    await service.stopWebReplayDiscordRetries("stop-share");
    expect(publish).not.toHaveBeenCalled();
    expect(updateLocal).toHaveBeenCalledTimes(2);
    for (const replay of await harness.store.getReplays()) {
      expect(replay.rawCapture).toMatchObject({ processingStatus: "ready", uploadStatus: "uploaded", uploadId: "rl2_stop-share", visibility: "unlisted",
        webReplayAutoUploadEligible: true, webReplayDiscordShareEligible: false, discordSharedHubIds: ["prior-hub"], discordSharedAt: "2026-07-10T10:01:00.000Z", discordShareStoppedAt: expect.any(String) });
      expect(replay.rawCapture?.discordShareStatus).toBeUndefined();
      expect(replay.rawCapture?.discordShareError).toBeUndefined();
    }
    expect(JSON.parse(await readFile(entry.indexPath, "utf8")).metadata.discordShareStoppedAt).toEqual((await harness.store.getReplays())[0].rawCapture?.discordShareStoppedAt);
    const restarted = new RawCaptureService(harness.store, async () => "id-token");
    expect(await restarted.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await harness.store.getSettings()).toEqual(harness.initialSettings);
    await expect(readFile(entry.replay.rawCapture!.localPath!, "utf8")).resolves.toBe(entry.source);
  });

  it("preserves one-game Unlisted sharing after stopping retries even while the automatic default is Private", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("manual-after-stop");
    await harness.service.stopWebReplayDiscordRetries("manual-after-stop");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    await expect(harness.service.shareRawCaptureToDiscord(entry.replay.id, ["hub-1"])).resolves.toMatchObject({ status: "shared", visibility: "unlisted" });
    expect((await harness.store.getReplays())[0].rawCapture).toMatchObject({ webReplayDiscordShareEligible: false, discordShareStoppedAt: expect.any(String), discordManualShareAt: expect.any(String) });
    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("refuses stopping Discord when no replay is ready or an identifier refers to separate sources", async () => {
    const harness = await readyDiscordQueueHarness();
    const pending = await harness.add("not-ready", { processingStatus: "processing", deliveryStage: "processing" });
    await expect(harness.service.stopWebReplayDiscordRetries("not-ready")).rejects.toThrow("after the Web Replay is ready online");
    const entry = await harness.add("conflicting-stop");
    await harness.store.saveReplay({ ...entry.replay, id: "separate-source", rawCapture: { ...entry.replay.rawCapture!, localPath: `${entry.replay.rawCapture!.localPath}.other` } });
    await expect(harness.service.stopWebReplayDiscordRetries("conflicting-stop")).rejects.toThrow("separate Web Replay capture");
    expect(JSON.parse(await readFile(entry.indexPath, "utf8")).metadata.webReplayDiscordShareEligible).toBe(true);
    expect(JSON.parse(await readFile(pending.indexPath, "utf8")).metadata.webReplayDiscordShareEligible).toBe(true);
  });

  it("reports real capture work separately from a stale persisted completing stage", async () => {
    const harness = await readyDiscordQueueHarness();
    await harness.add("stale-completing", { processingStatus: "uploading", deliveryStage: "completing", uploadStatus: "not-uploaded" });
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue[0]).toMatchObject({ stage: "completing", operationInProgress: false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = (harness.service as any).withCaptureTask("stale-completing", () => gate);
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue[0].operationInProgress).toBe(true);
    try {
      await expect(harness.service.removeWebReplayUploadFromQueue("stale-completing")).rejects.toThrow("busy");
      await expect(harness.service.stopWebReplayDiscordRetries("stale-completing")).rejects.toThrow("busy");
    } finally {
      release(); await running;
    }
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue[0].operationInProgress).toBe(false);
  });

  it("keeps older warnings and outstanding Discord deliveries available beyond the recent history preview", async () => {
    const harness = await readyDiscordQueueHarness();
    const { replay: base } = await harness.add("older-warning", {
      partialWarnings: ["Missing opening frames"], discordShareStatus: undefined
    });
    const addRow = async (id: string, patch: Partial<RawCaptureReplayMetadata>) =>
      harness.store.saveReplay({ ...base, id, rawCapture: {
        ...base.rawCapture!, captureSessionId: id, partialWarnings: undefined, ...patch
      } });
    await addRow("older-discord", { discordShareStatus: "pending" });
    for (let i = 0; i < 102; i++) {
      await addRow(`clean-${i}`, { lastUploadAttemptAt: "2026-09-20T12:00:00Z" });
    }
    const { queue } = await harness.service.getWebReplayUploadDiagnostics();
    expect(queue.filter((item) => item.captureSessionId.startsWith("clean-"))).toHaveLength(100);
    expect(queue.map((item) => item.captureSessionId)).toEqual(expect.arrayContaining(["older-warning", "older-discord"]));
  });

  it("preserves a completed Discord delivery if it finished between selection and stop", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("already-shared", { discordShareStatus: "shared", discordSharedHubIds: ["hub-1"] });
    await expect(harness.service.stopWebReplayDiscordRetries("already-shared")).rejects.toThrow("no longer has a Discord delivery");
    expect(JSON.parse(await readFile(entry.indexPath, "utf8")).metadata).toEqual(entry.manifest.metadata);
    expect((await harness.store.getReplays())[0]).toEqual(entry.replay);
  });

  it("rotates five old ready Discord retries so a newer interrupted completion proceeds on the next pass", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
    const harness = await readyDiscordQueueHarness();
    for (let index = 0; index < 5; index++) await harness.add(`old-${index}`);
    await harness.add("sept-completing", { uploadStatus: "not-uploaded", processingStatus: "uploading", deliveryStage: "completing",
      uploadedAt: undefined, lastUploadAttemptAt: "2026-09-22T18:46:28.417Z", processingUpdatedAt: "2026-09-22T19:34:40.758Z",
      nextRetryAt: "2026-09-22T19:34:45.758Z", discordShareStatus: "pending", discordLastAttemptAt: undefined,
      webReplayDiscordShareEligible: false, webReplayDiscordShareHubIds: [], visibility: "private" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/status")) return new Response(JSON.stringify({ replay: { replayId: "rl2_sept-completing", status: "uploading", stage: "processing-required", recommendedAction: "retry-processing", retryable: true } }), { status: 200 });
      if (String(url).endsWith("/complete")) return new Response(JSON.stringify({ replay: { replayId: "rl2_sept-completing", status: "ready", visibility: "private" } }), { status: 200 });
      return new Response(JSON.stringify({ ok: false, visibility: "unlisted", results: [{ hubId: "hub-1", status: "failed" }] }), { status: 200 });
    });
    await harness.service.uploadPendingRawCaptures(5);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls.every(([url]) => String(url).endsWith("/share-discord"))).toBe(true);
    await vi.advanceTimersByTimeAsync(121_000);
    await harness.service.uploadPendingRawCaptures(5);
    expect(fetchMock.mock.calls[5][0]).toContain("rl2_sept-completing/status");
    expect(fetchMock.mock.calls[6][0]).toContain("rl2_sept-completing/complete");
    expect((await harness.store.getReplays()).find((value) => value.id === "replay-sept-completing")?.rawCapture).toMatchObject({ processingStatus: "ready", uploadStatus: "uploaded" });
  });

  it("pauses legacy invalid-request failures until an explicit retry instead of retrying every background pass", async () => {
    const harness = await readyDiscordQueueHarness();
    await harness.add("old-invalid", { discordShareError: "RiftLite replay Discord replay share 400: Choose one or more valid private hubs." });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    expect(await harness.service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue[0]).toMatchObject({ stage: "ready", recommendedAction: "retry", discordShareError: expect.stringContaining("website rejected") });
    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries a blocked website result only after its reviewed summary changes or the user explicitly retries", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("website-result");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "replay_result_pending", message: "The completed match result is not available yet." } }), { status: 409 }));
    await harness.service.uploadPendingRawCaptures();
    const metadata = (await harness.store.getReplays())[0].rawCapture!;
    expect(metadata).toMatchObject({ processingStatus: "ready", discordShareBlockedReason: "result", discordShareBlockedResult: expect.any(String) });
    const restarted = new RawCaptureService(harness.store, async () => "id-token");
    expect(await restarted.uploadPendingRawCaptures()).toBe(0);
    expect((await restarted.getWebReplayUploadDiagnostics()).queue[0]).toMatchObject({ recommendedAction: "retry", discordShareError: expect.stringContaining("website has not accepted") });
    const correction = oneGameBo1Replay(entry.replay.id, "ROOM-website-result", "Loss").matchSnapshot!;
    correction.id = entry.replay.matchId;
    await harness.store.saveMatch(correction);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    // A newly reviewed result releases the blocked state without waiting for an upload cooldown.
    expect(await restarted.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).reviewedResult.match.result).toBe("loss");
  });

  it("falls back once to the older strict Discord request shape only when the uploaded result matches review", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("legacy-shape");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "invalid_hubs", message: "Choose one or more valid private hubs." } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    await expect(harness.service.shareRawCaptureToDiscord(entry.replay.id, ["hub-1"])).resolves.toMatchObject({ status: "shared" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ hubIds: ["hub-1"], retryDelivery: true, reviewedResult: expect.any(Object) });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ hubIds: ["hub-1"] });
  });

  it("does not repeat compatibility fallback after a second validation rejection", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("legacy-rejected");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: { code: "invalid_hubs", message: "Choose one or more valid private hubs." } }), { status: 400 }));
    await expect(harness.service.shareRawCaptureToDiscord(entry.replay.id, ["hub-1"])).resolves.toMatchObject({ status: "failed" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await harness.store.getReplays())[0].rawCapture?.discordShareBlockedReason).toBe("setup");
  });

  it("keeps the extended request on server errors instead of falling back and risking another delivery", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("server-failure");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: { code: "service_unavailable", message: "Temporarily unavailable." } }), { status: 503 }));
    await expect(harness.service.shareRawCaptureToDiscord(entry.replay.id, ["hub-1"])).resolves.toMatchObject({ status: "failed" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.every(([, init]) => Boolean(JSON.parse(String(init?.body)).reviewedResult))).toBe(true);
    expect((await harness.store.getReplays())[0].rawCapture?.discordShareBlockedReason).toBeUndefined();
  });

  it("does not fall back to an older captured result after the reviewed result changes", async () => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add("legacy-wrong-result");
    const corrected = oneGameBo1Replay(entry.replay.id, "ROOM-legacy-wrong-result", "Loss").matchSnapshot!; corrected.id = entry.replay.matchId;
    await harness.store.saveMatch(corrected);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "invalid_hubs", message: "Choose one or more valid private hubs." } }), { status: 400 }));
    await expect(harness.service.shareRawCaptureToDiscord(entry.replay.id, ["hub-1"])).resolves.toMatchObject({ status: "failed", error: expect.stringContaining("website version") });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((await harness.store.getReplays())[0].rawCapture).toMatchObject({ processingStatus: "ready", discordShareBlockedReason: "result" });
  });

  it("offers Upload anyway only for the exact missing-opening-mulligan failure", () => {
    expect(webReplayIncompleteOverrideAllowed(MISSING_MULLIGAN_ERROR)).toBe(true);
    expect(webReplayIncompleteOverrideAllowed(
      `${MISSING_MULLIGAN_ERROR} The replay ended before gameplay was captured.`
    )).toBe(false);
    expect(webReplayIncompleteOverrideAllowed("RiftLite replay complete 422: missing both players")).toBe(false);
  });

  it("removes a failed capture from the upload queue without deleting its local replay or raw file", async () => {
    const harness = await failedMulliganUploadHarness();

    await harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId);

    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "disabled",
      processingStatus: "pending",
      webReplayAutoUploadEligible: false,
      webReplayDiscordShareEligible: false
    });
    expect(saved?.rawCapture?.error).toBeUndefined();
    expect(saved?.rawCapture?.uploadQueueRemoval).toMatchObject({
      reason: "user-kept-local",
      removedAt: expect.any(String),
      uploadStatus: "failed",
      processingStatus: "failed",
      lastUploadAttemptAt: "2026-08-02T11:01:58.000Z",
      error: MISSING_MULLIGAN_ERROR
    });
    await expect(readFile(harness.rawPath, "utf8")).resolves.toContain("riftreplay-raw-capture");
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as {
      metadata: RawCaptureReplayMetadata;
    };
    expect(manifest.metadata).toMatchObject({
      uploadStatus: "disabled",
      processingStatus: "pending",
      webReplayAutoUploadEligible: false
    });

    const diagnostics = await harness.service.getWebReplayUploadDiagnostics();
    expect(diagnostics.lanes.atlas).toMatchObject({ captured: 1, eligible: 0, failed: 0 });
    expect(diagnostics.recentFailures).toEqual([]);
    expect(manifest.metadata.uploadQueueRemoval).toEqual(saved?.rawCapture?.uploadQueueRemoval);
    await harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId);
    expect((await harness.store.getReplays())[0].rawCapture?.uploadQueueRemoval).toEqual(saved?.rawCapture?.uploadQueueRemoval);
  });

  it("keeps a stopped upload local through forced retries, including an already-selected capture and legacy upload settings", async () => {
    const harness = await failedMulliganUploadHarness();
    const staleManifest = JSON.parse(await readFile(harness.indexPath, "utf8"));
    const initialSettings = await harness.store.getSettings();
    const configured = await harness.store.saveSettings({ rawCapture: {
      ...initialSettings.rawCapture, uploadEnabled: true, apiKey: "test-key"
    } });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network request for a stopped capture");
    });
    await harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId);
    const stoppedManifest = await readFile(harness.indexPath, "utf8");
    const source = await readFile(harness.rawPath);
    await expect((harness.service as any).uploadPersistedCaptureToRiftLite(
      staleManifest, "private", configured, { automatic: true, forceRetry: true }
    )).rejects.toThrow("removed from automatic upload");
    const restarted = new RawCaptureService(harness.store, async () => "id-token");
    expect(await restarted.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(harness.indexPath, "utf8")).toBe(stoppedManifest);
    expect(await readFile(harness.rawPath)).toEqual(source);
    expect((await restarted.getWebReplayUploadDiagnostics()).queue).toEqual([]);
  });

  it("removes same-file replay aliases from the upload queue while preserving every local record", async () => {
    const harness = await failedMulliganUploadHarness();
    const alias: ReplayRecord = {
      ...harness.replay,
      id: "missing-mulligan-replay-alias",
      matchId: "missing-mulligan-match-alias",
      title: "Later corrected match title",
      rawCapture: { ...harness.replay.rawCapture! }
    };
    await harness.store.saveReplay(alias);

    await harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId);

    const saved = await harness.store.getReplays();
    expect(saved.map((replay) => replay.id).sort()).toEqual([
      harness.replay.id,
      alias.id
    ].sort());
    expect(saved.every((replay) => (
      replay.rawCapture?.uploadStatus === "disabled" &&
      replay.rawCapture.processingStatus === "pending" &&
      replay.rawCapture.webReplayAutoUploadEligible === false
    ))).toBe(true);
    await expect(readFile(harness.rawPath, "utf8")).resolves.toContain("riftreplay-raw-capture");
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as {
      metadata: RawCaptureReplayMetadata;
    };
    expect(manifest.metadata).toMatchObject({
      uploadStatus: "disabled",
      processingStatus: "pending",
      webReplayAutoUploadEligible: false
    });
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue).toEqual([]);
  });

  it("can dismiss a disabled legacy failure while retaining its error receipt", async () => {
    const harness = await failedMulliganUploadHarness();
    const metadata = { ...harness.replay.rawCapture!, uploadStatus: "disabled" as const, webReplayAutoUploadEligible: false };
    await harness.store.saveReplay({ ...harness.replay, rawCapture: metadata });
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8"));
    await writeFile(harness.indexPath, JSON.stringify({ ...manifest, metadata }), "utf8");
    await harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId);
    const saved = (await harness.store.getReplays())[0].rawCapture!;
    expect(saved.processingStatus).toBe("pending");
    expect(saved.error).toBeUndefined();
    expect(saved.uploadQueueRemoval?.error).toBe(MISSING_MULLIGAN_ERROR);
    expect((await harness.service.getWebReplayUploadDiagnostics()).recentFailures).toEqual([]);
  });

  it("refuses queue alias removal when one capture identifier points at separate local artifacts", async () => {
    const harness = await failedMulliganUploadHarness();
    const conflictingPath = join(dirname(harness.rawPath), "conflicting-capture.json");
    await writeFile(conflictingPath, JSON.stringify({ schema: "riftreplay-raw-capture", version: 1 }), "utf8");
    const alias: ReplayRecord = {
      ...harness.replay,
      id: "conflicting-capture-alias",
      matchId: "conflicting-capture-match",
      rawCapture: {
        ...harness.replay.rawCapture!,
        localPath: conflictingPath
      }
    };
    await harness.store.saveReplay(alias);

    await expect(harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId))
      .rejects.toThrow("More than one separate Web Replay capture uses this identifier");

    const saved = await harness.store.getReplays();
    expect(saved.every((replay) => replay.rawCapture?.uploadStatus === "failed")).toBe(true);
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as {
      metadata: RawCaptureReplayMetadata;
    };
    expect(manifest.metadata.uploadStatus).toBe("failed");
    await expect(readFile(harness.rawPath, "utf8")).resolves.toContain("riftreplay-raw-capture");
    await expect(readFile(conflictingPath, "utf8")).resolves.toContain("riftreplay-raw-capture");
  });

  it("does not hide a ready Web Replay when a stale alias still looks failed", async () => {
    const harness = await failedMulliganUploadHarness();
    const readyAlias: ReplayRecord = {
      ...harness.replay,
      id: "ready-capture-alias",
      matchId: "ready-capture-match",
      rawCapture: {
        ...harness.replay.rawCapture!,
        uploadStatus: "uploaded",
        processingStatus: "ready",
        uploadId: "rl2_ready_alias",
        uploadUrl: "https://www.riftlite.com/replays/rl2_ready_alias"
      }
    };
    await harness.store.saveReplay(readyAlias);

    await expect(harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId))
      .rejects.toThrow("already exists online");

    const saved = await harness.store.getReplays();
    expect(saved.find((replay) => replay.id === harness.replay.id)?.rawCapture?.uploadStatus).toBe("failed");
    expect(saved.find((replay) => replay.id === readyAlias.id)?.rawCapture?.processingStatus).toBe("ready");
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as {
      metadata: RawCaptureReplayMetadata;
    };
    expect(manifest.metadata.uploadStatus).toBe("failed");
  });

  it("can dismiss a failed initialized remote shell while preserving the local capture", async () => {
    const harness = await failedMulliganUploadHarness();
    const uploadId = "rl2_failed_shell";
    const remoteMetadata: RawCaptureReplayMetadata = {
      ...harness.replay.rawCapture!,
      uploadStatus: "uploaded",
      uploadId,
      uploadUrl: `https://www.riftlite.com/replays/${uploadId}`,
      statusEndpoint: `https://www.riftlite.com/api/v2/replays/${uploadId}/status`,
      processingStatus: "failed",
      deliveryStage: "failed",
      lastErrorCode: "replay_capture_invalid",
      lastErrorClass: "capture"
    };
    await harness.store.saveReplay({ ...harness.replay, rawCapture: remoteMetadata });
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as Record<string, unknown>;
    await writeFile(harness.indexPath, JSON.stringify({ ...manifest, metadata: remoteMetadata }), "utf8");

    await harness.service.removeWebReplayUploadFromQueue(harness.captureSessionId);

    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "disabled",
      processingStatus: "pending",
      deliveryStage: "captured",
      webReplayAutoUploadEligible: false
    });
    expect(saved?.rawCapture?.uploadId).toBeUndefined();
    expect(saved?.rawCapture?.uploadUrl).toBeUndefined();
    expect(saved?.rawCapture?.statusEndpoint).toBeUndefined();
    expect(saved?.rawCapture?.error).toBeUndefined();
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue).toEqual([]);
    await expect(readFile(harness.rawPath, "utf8")).resolves.toContain("riftreplay-raw-capture");
  });

  it.each([true, false])("uploads a missing-mulligan capture with capture preference %s and explicit partial consent", async (enabled) => {
    const harness = await failedMulliganUploadHarness();
    const previousSettings = await harness.store.getSettings();
    await harness.store.saveSettings({ rawCapture: { ...previousSettings.rawCapture, enabled, webReplayAutoUploadEnabled: enabled } });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_incomplete_mulligan", status: "uploading", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_incomplete_mulligan/complete",
        playerPath: "/replays/rl2_incomplete_mulligan"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_incomplete_mulligan", status: "ready", visibility: "private" },
        playerPath: "/replays/rl2_incomplete_mulligan"
      }), { status: 200 }));

    const result = await harness.service.uploadIncompleteWebReplay(harness.captureSessionId);

    expect(result).toMatchObject({
      replayId: "rl2_incomplete_mulligan",
      url: "https://www.riftlite.com/replays/rl2_incomplete_mulligan",
      status: "ready"
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ allowIncomplete: true })
    });
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("content-type")).toBe("application/json");
    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "rl2_incomplete_mulligan"
    });
    expect(saved?.rawCapture?.error).toBeUndefined();
  });

  it("automatically retries only the missing-opening-mulligan completion with allowIncomplete", async () => {
    const harness = await failedMulliganUploadHarness();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_auto_incomplete", status: "processing", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_auto_incomplete/complete",
        statusEndpoint: "/api/v2/replays/rl2_auto_incomplete/status",
        playerPath: "/replays/rl2_auto_incomplete"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: "replay_capture_missing_mulligan",
          errorClass: "capture",
          retryable: false,
          recommendedAction: "upload-source",
          message: "Replay capture is incomplete: The replay did not capture the opening mulligan."
        }
      }), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_auto_incomplete", status: "ready", visibility: "private" },
        statusEndpoint: "/api/v2/replays/rl2_auto_incomplete/status",
        playerPath: "/replays/rl2_auto_incomplete",
        warnings: ["Opening mulligan was not captured."]
      }), { status: 200 }));

    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "POST", body: "{}" });
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ allowIncomplete: true })
    });
    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "rl2_auto_incomplete",
      statusEndpoint: "https://www.riftlite.com/api/v2/replays/rl2_auto_incomplete/status",
      partialWarnings: ["Opening mulligan was not captured."]
    });
  });

  it("reconciles a durable processing replay through its authenticated status endpoint", async () => {
    const harness = await failedMulliganUploadHarness();
    const replayId = "rl2_status_ready";
    const statusEndpoint = `https://www.riftlite.com/api/v2/replays/${replayId}/status`;
    const metadata: RawCaptureReplayMetadata = {
      ...harness.replay.rawCapture!,
      uploadStatus: "uploaded",
      uploadId: replayId,
      uploadUrl: `https://www.riftlite.com/replays/${replayId}`,
      statusEndpoint,
      processingStatus: "processing",
      deliveryStage: "processing",
      nextRetryAt: "2026-08-02T11:02:03.000Z",
      error: undefined
    };
    await harness.store.saveReplay({ ...harness.replay, rawCapture: metadata });
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as {
      metadata: RawCaptureReplayMetadata;
      updatedAt: string;
    };
    await writeFile(harness.indexPath, JSON.stringify({
      ...manifest,
      updatedAt: "2026-08-02T11:02:03.000Z",
      metadata
    }), "utf8");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      replay: { replayId, status: "ready", stage: "ready", visibility: "private" },
      statusEndpoint: `/api/v2/replays/${replayId}/status`,
      playerPath: `/replays/${replayId}`,
      warnings: ["Recovered after desktop restart."]
    }), { status: 200 }));

    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(statusEndpoint);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer id-token");
    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      deliveryStage: "ready",
      partialWarnings: ["Recovered after desktop restart."]
    });
  });

  it("polls a due pending replay without a forced retry and reschedules another pending status", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-08-03T14:00:00.000Z");
    vi.setSystemTime(now);
    const harness = await failedMulliganUploadHarness();
    const replayId = "rl2_status_pending";
    const statusEndpoint = `https://www.riftlite.com/api/v2/replays/${replayId}/status`;
    const metadata: RawCaptureReplayMetadata = {
      ...harness.replay.rawCapture!,
      uploadStatus: "uploaded",
      uploadId: replayId,
      uploadUrl: `https://www.riftlite.com/replays/${replayId}`,
      statusEndpoint,
      processingStatus: "pending",
      deliveryStage: "processing",
      processingUpdatedAt: new Date(now.getTime() - 1_000).toISOString(),
      nextRetryAt: new Date(now.getTime() - 1).toISOString(),
      lastErrorCode: undefined,
      lastErrorClass: undefined,
      error: undefined
    };
    await harness.store.saveReplay({ ...harness.replay, rawCapture: metadata });
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as Record<string, unknown>;
    await writeFile(harness.indexPath, JSON.stringify({ ...manifest, metadata }), "utf8");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId, status: "pending", visibility: "private" },
        statusEndpoint: `/api/v2/replays/${replayId}/status`,
        playerPath: `/replays/${replayId}`
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId, status: "ready", stage: "ready", visibility: "private" },
        statusEndpoint: `/api/v2/replays/${replayId}/status`,
        playerPath: `/replays/${replayId}`
      }), { status: 200 }));

    await harness.service.uploadPendingRawCaptures(5);

    expect(fetchMock).toHaveBeenCalledOnce();
    let saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "pending",
      deliveryStage: "processing",
      nextRetryAt: "2026-08-03T14:00:05.000Z"
    });

    await harness.service.uploadPendingRawCaptures(5);
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.setSystemTime(new Date(now.getTime() + 5_001));
    await harness.service.uploadPendingRawCaptures(5);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      deliveryStage: "ready"
    });
    expect(saved?.rawCapture?.nextRetryAt).toBeUndefined();
  });

  it("shares immediately when status recovery reaches ready without re-uploading the local source", async () => {
    const harness = await failedMulliganUploadHarness();
    const replayId = "rl2_status_ready_discord";
    const statusEndpoint = `https://www.riftlite.com/api/v2/replays/${replayId}/status`;
    const currentSettings = await harness.store.getSettings();
    await harness.store.saveSettings({
      rawCapture: {
        ...currentSettings.rawCapture,
        visibility: "unlisted",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-ready"]
      },
      activeHubs: [{ id: "hub-ready", name: "Ready hub", sync: true, role: "member" }]
    });
    const metadata: RawCaptureReplayMetadata = {
      ...harness.replay.rawCapture!,
      uploadStatus: "uploaded",
      uploadId: replayId,
      uploadUrl: `https://www.riftlite.com/replays/${replayId}`,
      statusEndpoint,
      processingStatus: "processing",
      deliveryStage: "processing",
      visibility: "unlisted",
      nextRetryAt: "2026-08-02T11:02:03.000Z",
      webReplayDiscordShareEligible: true,
      webReplayDiscordShareAccountUid: "account-1",
      webReplayDiscordShareHubIds: ["hub-ready"],
      discordShareStatus: "pending",
      error: undefined
    };
    await harness.store.saveReplay({ ...harness.replay, rawCapture: metadata });
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as Record<string, unknown>;
    await writeFile(harness.indexPath, JSON.stringify({ ...manifest, metadata }), "utf8");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId, status: "ready", stage: "ready", visibility: "unlisted" },
        statusEndpoint: `/api/v2/replays/${replayId}/status`,
        playerPath: `/replays/${replayId}`
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        visibility: "unlisted",
        results: [{ hubId: "hub-ready", status: "shared" }]
      }), { status: 200 }));

    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(statusEndpoint);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      `https://www.riftlite.com/api/v2/replays/${replayId}/share-discord`
    );
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith("/init"))).toBe(false);
    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      deliveryStage: "ready",
      discordShareStatus: "shared",
      discordSharedHubIds: ["hub-ready"]
    });
    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("foreground Retry completes remote processing without needing the local source or a retry hint", async () => {
    const harness = await failedMulliganUploadHarness();
    const replayId = "rl2_retry_processing";
    const statusEndpoint = `https://www.riftlite.com/api/v2/replays/${replayId}/status`;
    const metadata: RawCaptureReplayMetadata = {
      ...harness.replay.rawCapture!,
      uploadStatus: "uploaded",
      uploadId: replayId,
      uploadUrl: `https://www.riftlite.com/replays/${replayId}`,
      statusEndpoint,
      processingStatus: "processing",
      deliveryStage: "processing",
      nextRetryAt: "2026-08-02T11:02:03.000Z",
      error: undefined
    };
    await harness.store.saveReplay({ ...harness.replay, rawCapture: metadata });
    const manifest = JSON.parse(await readFile(harness.indexPath, "utf8")) as Record<string, unknown> & {
      metadata: RawCaptureReplayMetadata;
    };
    await writeFile(harness.indexPath, JSON.stringify({ ...manifest, metadata }), "utf8");
    await rm(harness.rawPath);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: {
          replayId,
          status: "failed",
          stage: "processing-required",
          retryable: true,
          recommendedAction: "retry-processing",
          visibility: "private",
          failure: {
            code: "processing_failed",
            class: "processing",
            retryable: true,
            recommendedAction: "retry-processing",
            message: "Processing must be retried."
          }
        },
        statusEndpoint: `/api/v2/replays/${replayId}/status`
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId, status: "ready", visibility: "private" },
        statusEndpoint: `/api/v2/replays/${replayId}/status`,
        playerPath: `/replays/${replayId}`
      }), { status: 200 }));

    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(1);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "GET" });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `https://www.riftlite.com/api/v2/replays/${replayId}/complete`
    );
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "POST", body: "{}" });
  });

  it("rechecks automatic-upload consent before retrying an API request", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store, async () => "id-token");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      await store.saveSettings({
        rawCapture: { ...initialSettings.rawCapture, webReplayAutoUploadEnabled: false }
      });
      return new Response(JSON.stringify({
        error: {
          code: "service_unavailable",
          errorClass: "server",
          retryable: true,
          recommendedAction: "retry-later",
          message: "Temporarily unavailable."
        }
      }), { status: 503 });
    });
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "RETRY-CONSENT", phase: "in_game", gameNumber: 1 }
    })));

    const saved = await service.finishForReplay(replay("retry-consent", "RETRY-CONSENT"));

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(saved.rawCapture).toMatchObject({ uploadStatus: "failed", processingStatus: "failed" });
    expect(saved.rawCapture?.error).toContain("automatic upload was disabled");
  });

  it("keeps websocket frames ordered when an earlier settings lookup is slow", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const originalGetSettings = store.getSettings.bind(store);
    let releaseFirstLookup!: () => void;
    const firstLookupGate = new Promise<void>((resolve) => { releaseFirstLookup = resolve; });
    let firstLookup = true;
    store.getSettings = vi.fn(async () => {
      if (firstLookup) {
        firstLookup = false;
        await firstLookupGate;
      }
      return originalGetSettings();
    });
    const service = new RawCaptureService(store);
    const firstRaw = JSON.stringify({ type: "room_shell_sync", roomCode: "ORDERED", marker: 1 });
    const secondRaw = JSON.stringify({ type: "authoritative_snapshot", roomCode: "ORDERED", marker: 2 });

    const firstAppend = service.appendFrame(atlasFrame(firstRaw));
    await Promise.resolve();
    const secondAppend = service.appendFrame(atlasFrame(secondRaw, { ts: 1781360000001 }));
    releaseFirstLookup();
    await Promise.all([firstAppend, secondAppend]);
    const saved = await service.finishForReplay(replay("ordered-replay", "ORDERED"));
    const payload = JSON.parse(await readFile(saved.rawCapture!.localPath!, "utf8")) as {
      messages: Array<{ raw: string }>;
    };

    expect(payload.messages.map((frame) => frame.raw)).toEqual([firstRaw, secondRaw]);
  });

  it("keeps opt-out captures local instead of presenting them as an upload queue", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true, webReplayAutoUploadEnabled: false }, replayDirectory));
    const service = new RawCaptureService(store);
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "LOCAL-ONLY", phase: "in_game", gameNumber: 1 }
    })));

    const saved = await service.finishForReplay(replay("local-only-replay", "LOCAL-ONLY"));
    const diagnostics = await service.getWebReplayUploadDiagnostics();

    expect(saved.rawCapture).toMatchObject({
      webReplayAutoUploadEligible: false,
      deliveryStage: "captured",
      uploadStatus: "not-uploaded"
    });
    expect(diagnostics.queue).toEqual([]);
  });

  it("runs a forced pending-upload pass requested during an automatic pass", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({}, replayDirectory)));
    let releaseAutomatic!: (count: number) => void;
    const automaticGate = new Promise<number>((resolve) => { releaseAutomatic = resolve; });
    const uploadPass = vi.spyOn(service as any, "uploadPendingRawCapturesNow")
      .mockImplementationOnce(() => automaticGate)
      .mockResolvedValueOnce(2);

    const automatic = service.uploadPendingRawCaptures(1, false);
    await vi.waitFor(() => expect(uploadPass).toHaveBeenCalledTimes(1));
    const forced = service.uploadPendingRawCaptures(4, true);
    releaseAutomatic(1);

    await expect(automatic).resolves.toBe(3);
    await expect(forced).resolves.toBe(3);
    expect(uploadPass.mock.calls).toEqual([[1, false, undefined], [4, true]]);
  });

  it("defers automatic upload before reading settings when gameplay is busy", async () => {
    const store = fakeStore(settings({}, await tempReplayDirectory()));
    const getSettings = vi.spyOn(store, "getSettings");
    const getReplays = vi.spyOn(store, "getReplays");
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const checkpoint = () => { throw new GameplayMaintenanceDeferredError(); };

    await expect(service.uploadPendingRawCaptures(5, false, checkpoint)).rejects.toBeInstanceOf(GameplayMaintenanceDeferredError);

    expect(getSettings).not.toHaveBeenCalled();
    expect(getReplays).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    // A paused request releases single-flight ownership so an explicit retry can run.
    await expect(service.uploadPendingRawCaptures(5, true)).resolves.toBe(0);
    expect(getSettings).toHaveBeenCalled();
  });

  it("does not start interrupted-capture recovery when gameplay begins during settings lookup", async () => {
    const store = fakeStore(settings({ enabled: true }, await tempReplayDirectory()));
    let ready = true;
    vi.spyOn(store, "getSettings").mockImplementationOnce(async () => {
      ready = false;
      return settings({ enabled: true }, "unused-capture-directory");
    });
    const service = new RawCaptureService(store);
    const recover = vi.spyOn(service as any, "ensureInterruptedCaptureRecovery");

    await expect(service.uploadPendingRawCaptures(5, false, () => {
      if (!ready) throw new GameplayMaintenanceDeferredError();
    })).rejects.toBeInstanceOf(GameplayMaintenanceDeferredError);
    expect(recover).not.toHaveBeenCalled();
  });

  it("finishes one in-flight upload then pauses before the next replay and resumes without repeating it", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "account-1" }, replayDirectory),
      accountUid: "account-1", firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    for (const id of ["first-idle-upload", "second-idle-upload"]) {
      await store.saveReplay({ ...replay(id), rawCapture: {
        provider: "riftlite-v2", captureSessionId: id, messageCount: 1,
        uploadStatus: "not-uploaded", localPath: join(replayDirectory, `${id}.json`), visibility: "private",
        webReplayAutoUploadEligible: true, webReplayAutoUploadAccountUid: "account-1"
      } });
    }
    const service = new RawCaptureService(store);
    let ready = true;
    const uploadedIds: string[] = [];
    const upload = vi.spyOn(service, "uploadRawCaptureToRiftLite").mockImplementation(async (id) => {
      const record = (await store.getReplays()).find((item) => item.id === id)!;
      const url = `https://www.riftlite.com/replays/${id}`;
      await store.saveReplay({ ...record, rawCapture: { ...record.rawCapture!,
        uploadStatus: "uploaded", processingStatus: "ready", uploadId: id, uploadUrl: url } });
      uploadedIds.push(id);
      if (uploadedIds.length === 1) ready = false;
      return { replayId: id, url, visibility: "private", status: "ready" };
    });
    const reconcile = vi.spyOn(service as any, "reconcilePublishedManifestAssociations");
    const checkpoint = () => { if (!ready) throw new GameplayMaintenanceDeferredError(); };

    await expect(service.uploadPendingRawCaptures(5, false, checkpoint)).rejects.toBeInstanceOf(GameplayMaintenanceDeferredError);
    expect(upload).toHaveBeenCalledOnce();
    expect(reconcile).not.toHaveBeenCalled();
    const paused = await store.getReplays();
    expect(paused.filter((record) => record.rawCapture?.uploadStatus === "uploaded")).toHaveLength(1);
    expect(paused.filter((record) => record.rawCapture?.uploadStatus === "not-uploaded")).toHaveLength(1);
    expect(paused.every((record) => !record.rawCapture?.error && !record.rawCapture?.attemptCount)).toBe(true);

    ready = true;
    await service.uploadPendingRawCaptures(5, false, checkpoint);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(new Set(uploadedIds).size).toBe(2);
    expect((await store.getReplays()).every((record) => record.rawCapture?.uploadStatus === "uploaded")).toBe(true);
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it.each(["init", "raw", "retry"] as const)("pauses automatic delivery after %s and resumes the exact remote capture without a failure budget", async (pauseAt) => {
    const harness = await failedMulliganUploadHarness();
    let ready = true;
    let paused = false;
    let remoteHasSource = false;
    const calls: Array<{ endpoint: string; body: unknown }> = [];
    const checkpoint = () => { if (!ready) throw new GameplayMaintenanceDeferredError(); };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const endpoint = String(input);
      calls.push({ endpoint, body: init?.body });
      if (endpoint.endsWith("/status")) return new Response(JSON.stringify({
        replay: { replayId: "rl2_stage_pause", visibility: "private", status: remoteHasSource ? "pending" : "uploading" },
        stage: remoteHasSource ? "processing-required" : "source-upload-required",
        recommendedAction: remoteHasSource ? "retry-processing" : "upload-source"
      }));
      if (endpoint.endsWith("/init")) {
        if (!paused && (pauseAt === "init" || pauseAt === "retry")) { ready = false; paused = true; }
        if (pauseAt === "retry" && calls.length === 1) return new Response("Temporary service failure", { status: 503 });
        return new Response(JSON.stringify({ replay: { replayId: "rl2_stage_pause", visibility: "private" },
          uploadRequired: !remoteHasSource,
          upload: { endpoint: "/api/v2/replays/rl2_stage_pause/raw" },
          completeEndpoint: "/api/v2/replays/rl2_stage_pause/complete",
          statusEndpoint: "/api/v2/replays/rl2_stage_pause/status" }));
      }
      if (endpoint.endsWith("/raw")) {
        remoteHasSource = true;
        if (!paused && pauseAt === "raw") { ready = false; paused = true; }
        return new Response("{}");
      }
      if (endpoint.endsWith("/complete")) return new Response(JSON.stringify({
        replay: { replayId: "rl2_stage_pause", status: "ready", visibility: "private" }
      }));
      throw new Error(`Unexpected synthetic endpoint: ${endpoint}`);
    });

    await expect(harness.service.uploadPendingRawCaptures(5, false, checkpoint)).rejects.toBeInstanceOf(GameplayMaintenanceDeferredError);
    expect(calls.map((call) => call.endpoint.split("/").at(-1))).toEqual(pauseAt === "raw" ? ["init", "raw"] : ["init"]);
    const pausedManifest = JSON.parse(await readFile(harness.indexPath, "utf8"));
    expect(pausedManifest.metadata.processingStatus).not.toBe("failed");
    expect(pausedManifest.metadata.error).toBeUndefined();
    expect(pausedManifest.metadata.lastErrorClass).toBeUndefined();
    expect(pausedManifest.metadata.attemptCount).toBeUndefined();
    expect(Date.parse(pausedManifest.metadata.nextRetryAt)).toBeLessThanOrEqual(Date.now());
    if (pauseAt !== "retry") expect(pausedManifest.metadata.uploadId).toBe("rl2_stage_pause");

    ready = true;
    await harness.service.uploadPendingRawCaptures(5, false, checkpoint);
    const completed = JSON.parse(await readFile(harness.indexPath, "utf8"));
    expect(completed.metadata.processingStatus).toBe("ready");
    expect(completed.metadata.uploadId).toBe("rl2_stage_pause");
    expect(calls.filter((call) => call.endpoint.endsWith("/raw"))).toHaveLength(1);
    expect(calls.filter((call) => call.endpoint.endsWith("/complete"))).toHaveLength(1);
    const declarations = calls.filter((call) => call.endpoint.endsWith("/init")).map((call) => JSON.parse(String(call.body)));
    expect(new Set(declarations.map((value) => `${value.captureId}:${value.sha256}:${value.bytes}`)).size).toBe(1);
  });

  it("uses the default gameplay guard for automatic direct uploads but lets explicit retry retain account checks", async () => {
    const harness = await failedMulliganUploadHarness();
    const checkpoint = vi.fn(() => { throw new GameplayMaintenanceDeferredError(); });
    const service = new RawCaptureService(harness.store, async () => "id-token", undefined, undefined, undefined, checkpoint);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      error: "Synthetic terminal capture failure", code: "replay_capture_incomplete", errorClass: "capture", retryable: false
    }), { status: 422 }));
    await expect(service.uploadRawCaptureToRiftLite(harness.replay.id, "private", { automatic: true })).rejects.toBeInstanceOf(GameplayMaintenanceDeferredError);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(service.uploadRawCaptureToRiftLite(harness.replay.id, "private", { automatic: true, forceRetry: true })).rejects.toThrow("Synthetic terminal capture failure");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledOnce();
  });

  it.each(["visibility", "discord"] as const)("defers ready replay %s work without losing its intent or advancing its retry clock", async (kind) => {
    const harness = await readyDiscordQueueHarness();
    const entry = await harness.add(`paused-${kind}`, kind === "visibility" ? {
      pendingVisibility: "private", webReplayDiscordShareEligible: false, discordShareStatus: undefined
    } : {});
    let ready = true;
    let firstToken = true;
    const checkpoint = () => { if (!ready) throw new GameplayMaintenanceDeferredError(); };
    const service = new RawCaptureService(harness.store, async () => {
      if (firstToken) { firstToken = false; ready = false; }
      return "id-token";
    }, undefined, undefined, undefined, checkpoint);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(kind === "visibility"
      ? { replay: { visibility: "private" } }
      : { visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] })));
    await expect(service.uploadPendingRawCaptures(5, false, checkpoint)).rejects.toBeInstanceOf(GameplayMaintenanceDeferredError);
    expect(fetchMock).not.toHaveBeenCalled();
    const paused = JSON.parse(await readFile(entry.indexPath, "utf8")).metadata;
    expect(paused.processingStatus).toBe("ready");
    expect(paused.error).toBeUndefined();
    if (kind === "visibility") expect(paused.pendingVisibility).toBe("private");
    else expect(paused.discordLastAttemptAt).toBe(entry.manifest.metadata.discordLastAttemptAt);
    ready = true;
    await service.uploadPendingRawCaptures(5, false, checkpoint);
    expect(fetchMock).toHaveBeenCalledOnce();
    const completed = JSON.parse(await readFile(entry.indexPath, "utf8")).metadata;
    if (kind === "visibility") {
      expect(completed.visibility).toBe("private");
      expect(completed.pendingVisibility).toBeUndefined();
    } else expect(completed.discordShareStatus).toBe("shared");
  });

  it("honours a foreground forced retry that joins a gameplay-deferred automatic pass", async () => {
    const service = new RawCaptureService(fakeStore(settings({}, await tempReplayDirectory())));
    let releaseAutomatic!: () => void;
    const automaticGate = new Promise<void>((resolve) => { releaseAutomatic = resolve; });
    const checkpoint = vi.fn(() => { throw new GameplayMaintenanceDeferredError(); });
    const uploadPass = vi.spyOn(service as any, "uploadPendingRawCapturesNow")
      .mockImplementationOnce(async (_limit, _forced, automaticCheckpoint) => {
        await automaticGate;
        (automaticCheckpoint as () => void)();
      })
      .mockResolvedValueOnce(2);
    const automatic = service.uploadPendingRawCaptures(1, false, checkpoint);
    const forced = service.uploadPendingRawCaptures(4, true);
    releaseAutomatic();

    await expect(automatic).resolves.toBe(2);
    await expect(forced).resolves.toBe(2);
    expect(uploadPass.mock.calls).toEqual([[1, false, checkpoint], [4, true]]);
    expect(checkpoint).toHaveBeenCalledOnce();
  });

  it("releases the global upload queue when a request never settles", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T12:00:00.000Z"));
    const harness = await failedMulliganUploadHarness();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => undefined));

    const pending = harness.service.uploadPendingRawCaptures(5, true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await vi.advanceTimersByTimeAsync(31_000);

    await expect(pending).resolves.toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const diagnostics = await harness.service.getWebReplayUploadDiagnostics();
    expect(diagnostics.retryInProgress).toBe(false);
    expect(diagnostics.recentFailures[0]).toMatchObject({ errorClass: "network", recommendedAction: "retry" });
  });

  it("does not hold the shared queue for a long server Retry-After", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T12:00:00.000Z"));
    const harness = await failedMulliganUploadHarness();
    const responseBody = JSON.stringify({
      error: {
        code: "rate_limited",
        errorClass: "server",
        retryable: true,
        recommendedAction: "retry-later",
        message: "Try again later."
      }
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(responseBody, {
      status: 429,
      headers: { "Retry-After": "1800" }
    }));

    const pending = harness.service.uploadPendingRawCaptures(5, true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1_100);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(1_100);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    await expect(pending).resolves.toBe(0);
    const saved = (await harness.store.getReplays()).find((candidate) => candidate.id === harness.replay.id);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "failed",
      lastHttpStatus: 429,
      lastErrorCode: "rate_limited",
      lastErrorClass: "server"
    });
    const retryDelayMs = Date.parse(saved?.rawCapture?.nextRetryAt || "") - Date.now();
    expect(retryDelayMs).toBeGreaterThanOrEqual(30 * 60 * 1000 - 1_000);
    expect(retryDelayMs).toBeLessThanOrEqual(30 * 60 * 1000);
  });

  it("serializes overlapping work for the same persisted capture", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({}, replayDirectory)));
    const manifest = {
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: "2026-08-03T10:00:00.000Z",
      platform: "atlas",
      localPath: join(replayDirectory, "mutex.json"),
      indexPath: join(replayDirectory, "mutex.json.riftlite-index.json"),
      identity: { captureSessionId: "mutex-capture" },
      metadata: {
        provider: "riftlite-v2",
        captureSessionId: "mutex-capture",
        messageCount: 1,
        uploadStatus: "not-uploaded"
      }
    };
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const unlocked = vi.spyOn(service as any, "uploadPersistedCaptureToRiftLiteUnlocked")
      .mockImplementationOnce(async () => {
        await firstGate;
        return manifest;
      })
      .mockResolvedValueOnce(manifest);
    const invoke = () => (service as any).uploadPersistedCaptureToRiftLite(
      manifest,
      "private",
      settings({}, replayDirectory)
    ) as Promise<unknown>;

    const first = invoke();
    const second = invoke();
    await vi.waitFor(() => expect(unlocked).toHaveBeenCalledTimes(1));
    releaseFirst();
    await Promise.all([first, second]);

    expect(unlocked).toHaveBeenCalledTimes(2);
  });

  it("summarizes replay records and manifest-only Web Replay upload failures", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        tcgaWebReplayAutoUploadEnabled: true,
        tcgaWebReplayAutoUploadAccountUid: "account-1"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    await store.saveReplay({
      ...replay("diagnostic-atlas-failure", "DIAG-ATLAS"),
      rawCapture: {
        provider: "riftlite-v2",
        captureSessionId: "diagnostic-atlas-failure-capture",
        messageCount: 42,
        uploadStatus: "failed",
        processingStatus: "failed",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1",
        lastUploadAttemptAt: "2026-08-01T12:05:00.000Z",
        error: "RiftLite replay init 503: temporarily unavailable"
      }
    });
    await store.saveReplay({
      ...replay("diagnostic-tcga-ready", "", "tcga"),
      rawCapture: {
        provider: "riftlite-v2",
        captureSessionId: "diagnostic-tcga-ready-capture",
        messageCount: 84,
        uploadStatus: "uploaded",
        processingStatus: "ready",
        uploadUrl: "https://www.riftlite.com/replays/diagnostic_tcga_ready",
        uploadedAt: "2026-08-01T12:10:00.000Z",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1"
      }
    });
    const manifestParent = {
      ...oneGameBo1Replay("diagnostic-manifest-parent", "DIAG-MANIFEST").matchSnapshot!,
      id: "diagnostic-manifest-parent"
    };
    await store.saveMatch(manifestParent);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const rawPath = join(rawDirectory, "diagnostic-manifest-only.json");
    const indexPath = `${rawPath}.riftlite-index.json`;
    await writeFile(rawPath, JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      messages: []
    }), "utf8");
    await writeFile(indexPath, JSON.stringify({
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: "2026-08-01T12:15:00.000Z",
      platform: "atlas",
      localPath: rawPath,
      indexPath,
      localMatchId: manifestParent.id,
      title: "Manifest-only Atlas replay",
      identity: {
        platform: "atlas",
        captureSessionId: "diagnostic-manifest-only-capture",
        localMatchId: manifestParent.id,
        capturedAt: "2026-08-01T12:00:00.000Z"
      },
      metadata: {
        provider: "riftlite-v2",
        captureSessionId: "diagnostic-manifest-only-capture",
        messageCount: 21,
        uploadStatus: "not-uploaded",
        processingStatus: "pending",
        localPath: rawPath,
        visibility: "private",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1"
      }
    }), "utf8");

    const diagnostics = await new RawCaptureService(store).getWebReplayUploadDiagnostics();

    expect(diagnostics).toMatchObject({
      state: "error",
      captureEnabled: true,
      accountLinked: true,
      accountVerified: true,
      lanes: {
        atlas: {
          enabled: true,
          captured: 2,
          eligible: 2,
          pending: 1,
          failed: 1,
          lastError: "RiftLite replay init 503: temporarily unavailable"
        },
        tcga: {
          enabled: true,
          captured: 1,
          eligible: 1,
          uploaded: 1,
          failed: 0
        }
      }
    });
    expect(diagnostics.recentFailures).toEqual([
      expect.objectContaining({
        platform: "atlas",
        captureSessionId: "diagnostic-atlas-failure-capture",
        error: "RiftLite replay init 503: temporarily unavailable",
        canUploadAnyway: false
      })
    ]);
  });

  it("merges only fields changed by a raw-capture operation", () => {
    const operationBase: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-race",
      messageCount: 100,
      uploadStatus: "not-uploaded",
      processingStatus: "pending",
      resultStatus: "pending",
      discordShareStatus: "pending",
      error: "Waiting for match result"
    };
    const current: RawCaptureReplayMetadata = {
      ...operationBase,
      uploadStatus: "uploaded",
      uploadId: "remote-replay",
      uploadUrl: "https://www.riftlite.com/replays/remote-replay",
      uploadedAt: "2026-07-19T09:00:00.000Z",
      processingStatus: "ready",
      discordShareStatus: "shared",
      discordSharedHubIds: ["hub-1"],
      discordSharedAt: "2026-07-19T09:00:05.000Z",
      error: undefined
    };
    const completedResult: RawCaptureReplayMetadata = {
      ...operationBase,
      resultStatus: "resolved",
      resultFinalizedAt: "2026-07-19T09:00:10.000Z",
      error: undefined
    };

    expect(mergeRawCaptureReplayMetadata(current, operationBase, completedResult)).toEqual({
      ...current,
      resultStatus: "resolved",
      resultFinalizedAt: "2026-07-19T09:00:10.000Z"
    });
  });

  it("does not let a losing first-attachment race replace existing delivery state", () => {
    const current: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-race",
      messageCount: 100,
      uploadStatus: "uploaded",
      uploadId: "remote-replay",
      processingStatus: "ready"
    };
    const staleFirstAttachment: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-race",
      messageCount: 100,
      uploadStatus: "not-uploaded",
      processingStatus: "pending",
      localPath: "raw-capture.json"
    };

    expect(mergeRawCaptureReplayMetadata(current, undefined, staleFirstAttachment)).toEqual({
      ...current,
      localPath: "raw-capture.json"
    });
  });

  it("keeps a successful upload when an older attempt fails later", () => {
    const operationBase: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-upload-order",
      messageCount: 100,
      uploadStatus: "not-uploaded",
      processingStatus: "pending"
    };
    const current: RawCaptureReplayMetadata = {
      ...operationBase,
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "remote-replay",
      uploadUrl: "https://www.riftlite.com/replays/remote-replay",
      lastUploadAttemptAt: "2026-07-19T10:02:00.000Z",
      uploadedAt: "2026-07-19T10:02:10.000Z",
      processingUpdatedAt: "2026-07-19T10:02:10.000Z"
    };
    const olderFailure: RawCaptureReplayMetadata = {
      ...operationBase,
      uploadStatus: "failed",
      processingStatus: "failed",
      lastUploadAttemptAt: "2026-07-19T10:01:00.000Z",
      processingUpdatedAt: "2026-07-19T10:03:00.000Z",
      error: "Older request failed late"
    };

    expect(mergeRawCaptureReplayMetadata(current, operationBase, olderFailure)).toEqual(current);
  });

  it("keeps remote upload existence even when its attempt started before a failed retry", () => {
    const operationBase: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-upload-success",
      messageCount: 100,
      uploadStatus: "not-uploaded",
      processingStatus: "pending"
    };
    const current: RawCaptureReplayMetadata = {
      ...operationBase,
      uploadStatus: "failed",
      processingStatus: "failed",
      lastUploadAttemptAt: "2026-07-19T10:02:00.000Z",
      processingUpdatedAt: "2026-07-19T10:02:05.000Z",
      error: "Retry failed"
    };
    const olderSuccess: RawCaptureReplayMetadata = {
      ...operationBase,
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "remote-replay",
      uploadUrl: "https://www.riftlite.com/replays/remote-replay",
      lastUploadAttemptAt: "2026-07-19T10:01:00.000Z",
      uploadedAt: "2026-07-19T10:03:00.000Z",
      processingUpdatedAt: "2026-07-19T10:03:00.000Z",
      error: undefined
    };

    const merged = mergeRawCaptureReplayMetadata(current, operationBase, olderSuccess);
    expect(merged).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "remote-replay"
    });
    expect(merged.error).toBeUndefined();
    expect(mergeRawCaptureReplayMetadata(current, undefined, olderSuccess)).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "remote-replay"
    });
  });

  it("orders Discord delivery updates by their attempt rather than completion", () => {
    const operationBase: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-discord-order",
      messageCount: 100,
      uploadStatus: "uploaded",
      discordShareStatus: "pending",
      webReplayDiscordShareHubIds: ["hub-1"]
    };
    const current: RawCaptureReplayMetadata = {
      ...operationBase,
      discordShareStatus: "shared",
      discordSharedHubIds: ["hub-1"],
      discordLastAttemptAt: "2026-07-19T10:02:00.000Z",
      discordSharedAt: "2026-07-19T10:02:05.000Z"
    };
    const olderFailure: RawCaptureReplayMetadata = {
      ...operationBase,
      discordShareStatus: "failed",
      discordSharedHubIds: [],
      discordLastAttemptAt: "2026-07-19T10:01:00.000Z",
      discordShareError: "Older request failed late"
    };
    expect(mergeRawCaptureReplayMetadata(current, operationBase, olderFailure)).toEqual(current);

    const expandedTargets: RawCaptureReplayMetadata = {
      ...operationBase,
      webReplayDiscordShareHubIds: ["hub-1", "hub-2"],
      discordShareStatus: "partial",
      discordSharedHubIds: ["hub-1"],
      discordLastAttemptAt: "2026-07-19T10:03:00.000Z",
      discordShareError: "hub-2 failed"
    };
    expect(mergeRawCaptureReplayMetadata(current, operationBase, expandedTargets)).toMatchObject({
      webReplayDiscordShareHubIds: ["hub-1", "hub-2"],
      discordShareStatus: "partial",
      discordSharedHubIds: ["hub-1"],
      discordShareError: "hub-2 failed"
    });
  });

  it("keeps resolved results and refuses metadata from another capture session", () => {
    const operationBase: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: "capture-result",
      messageCount: 100,
      uploadStatus: "not-uploaded",
      resultStatus: "pending"
    };
    const current: RawCaptureReplayMetadata = {
      ...operationBase,
      resultStatus: "resolved",
      resultFinalizedAt: "2026-07-19T10:02:00.000Z"
    };
    const stalePending: RawCaptureReplayMetadata = {
      ...operationBase,
      resultStatus: "pending",
      resultFinalizedAt: undefined
    };
    expect(mergeRawCaptureReplayMetadata(current, operationBase, stalePending)).toEqual(current);

    const wrongCapture: RawCaptureReplayMetadata = {
      ...operationBase,
      captureSessionId: "different-capture",
      localPath: "wrong-capture.json"
    };
    expect(mergeRawCaptureReplayMetadata(current, operationBase, wrongCapture)).toBe(current);
  });

  it.each(["decks/", "decks/view/"])("exposes only a verified Piltover %s link when the saved deck Legend matches the captured player", (path) => {
    const match = oneGameBo1Replay().matchSnapshot!;
    match.deckName = "Akali Tempo";
    match.deckSourceUrl = `https://www.piltoverarchive.com/${path}11111111-1111-4111-8111-111111111111?ref=desktop`;
    match.deckSnapshotJson = JSON.stringify({
      title: "Snapshot title",
      legend: "Akali, Rogue Assassin",
      main_deck: [{ name: "Must never be sent", qty: 3 }]
    });

    expect(rawCaptureDiscordActiveDeckFromMatch(match)).toEqual({
      title: "Akali Tempo",
      legend: "Akali",
      sourceUrl: "https://piltoverarchive.com/decks/11111111-1111-4111-8111-111111111111"
    });
    expect(rawCaptureDiscordActiveDeckFromMatch({ ...match, myChampion: "Ahri" })).toBeUndefined();
    expect(rawCaptureDiscordActiveDeckFromMatch({ ...match, deckSourceUrl: match.deckSourceUrl.replace("https:", "http:") })).toBeUndefined();
    expect(rawCaptureDiscordActiveDeckFromMatch({
      ...match,
      deckSourceUrl: "https://piltoverarchive.com.evil.example/decks/view/11111111-1111-4111-8111-111111111111"
    })).toBeUndefined();
    expect(rawCaptureDiscordActiveDeckFromMatch({
      ...match,
      deckSourceUrl: "tcga://deck/11111111-1111-4111-8111-111111111111"
    })).toBeUndefined();
  });

  it("stays idle when the feature is disabled", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: false }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync" })));

    expect(await service.getStatus()).toMatchObject({
      enabled: false,
      active: false,
      messageCount: 0
    });
  });

  it("ignores TCGA frames even when raw capture is enabled", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame({
      platform: "tcga",
      frame: {
        seq: 0,
        ts: 1781360000000,
        dir: "in",
        raw: JSON.stringify({ type: "room_shell_sync", roomCode: "ABCDE" })
      }
    });

    expect(await service.getStatus()).toMatchObject({
      enabled: true,
      active: false,
      messageCount: 0
    });
  });

  it("bounds the number of simultaneously buffered Atlas sessions", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));

    for (let index = 0; index < 24; index += 1) {
      await service.appendFrame(atlasFrame(JSON.stringify({
        type: "matched",
        roomCode: `ROOM-${index}`
      }), {
        ts: 1781360000000 + index,
        requestUrl: `wss://riftatlas.example/session-${index}`,
        socketId: `socket-${index}`
      }));
    }

    const sessions = (service as unknown as { sessions: Map<string, unknown> }).sessions;
    expect(sessions.size).toBe(16);
  });

  it("recovers an interrupted frame journal into a visible queued capture after restart", async () => {
    const replayDirectory = await tempReplayDirectory();
    const accountUid = "journal-owner";
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: accountUid,
        visibility: "private"
      }, replayDirectory),
      accountUid,
      firebaseRefreshToken: "refresh-token"
    });
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: {
        roomCode: "CRASH-ROOM",
        seriesId: "series-crash-recovery",
        phase: "mulligan",
        gameNumber: 1
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_snapshot",
      roomCode: "CRASH-ROOM",
      body: { turn: 1 }
    }), { ts: 1781360001000 }));

    const rawDirectory = join(replayDirectory, "Raw Capture");
    const journalName = (await readdir(rawDirectory)).find((name) => name.endsWith(".riftlite-active.jsonl"));
    expect(journalName).toBeTruthy();
    const journalPath = join(rawDirectory, journalName!);
    const activeStatus = await service.getStatus();
    await (service as unknown as {
      closeSessionJournalHandle(captureSessionId: string): Promise<void>;
    }).closeSessionJournalHandle(activeStatus.captureSessionId!);
    const journalBeforeCrash = await readFile(journalPath, "utf8");
    // A final partial JSONL row is a realistic process-stop boundary. Recovery
    // must retain every earlier complete frame.
    await writeFile(journalPath, `${journalBeforeCrash}{"truncated"`, "utf8");

    const restartedService = new RawCaptureService(store);
    expect(await restartedService.getStatus()).toMatchObject({ active: false, messageCount: 0 });

    const recoveredFiles = await readdir(rawDirectory);
    expect(recoveredFiles.some((name) => name.endsWith(".riftlite-active.jsonl"))).toBe(false);
    const manifestName = recoveredFiles.find((name) => name.endsWith(".riftlite-index.json"));
    expect(manifestName).toBeTruthy();
    const manifest = JSON.parse(await readFile(join(rawDirectory, manifestName!), "utf8")) as {
      localPath: string;
      requiresLocalReplayParent?: boolean;
      recoveredFromJournalAt?: string;
      metadata: RawCaptureReplayMetadata;
    };
    expect(manifest.requiresLocalReplayParent).toBe(false);
    expect(manifest.recoveredFromJournalAt).toBeTruthy();
    expect(manifest.metadata).toMatchObject({
      provider: "riftlite-v2",
      messageCount: 2,
      roomCode: "CRASH-ROOM",
      uploadStatus: "not-uploaded",
      processingStatus: "pending",
      deliveryStage: "queued",
      webReplayAutoUploadEligible: true,
      webReplayAutoUploadAccountUid: accountUid
    });
    expect(manifest.metadata.partialWarnings).toContain(
      "Recovered after an unexpected desktop shutdown. The final moments of this replay may be missing."
    );
    const payload = JSON.parse(await readFile(manifest.localPath, "utf8")) as {
      messages: RawCaptureAppendFramePayload["frame"][];
      diagnostics: Array<{ code: string }>;
      capture: { lifecycle: { boundaries: Array<{ reason: string }> } };
    };
    expect(payload.messages).toHaveLength(2);
    expect(payload.diagnostics).toContainEqual(expect.objectContaining({ code: "recovered_after_unexpected_shutdown" }));
    expect(payload.capture.lifecycle.boundaries).toContainEqual(
      expect.objectContaining({ reason: "desktop-restart-recovery" })
    );

    const liveParentCheck = vi.spyOn(store, "hasActiveRawCaptureParent");
    const batchParentCheck = vi.spyOn(store, "hasActiveRawCaptureParents");
    const diagnostics = await restartedService.getWebReplayUploadDiagnostics();
    expect(batchParentCheck).toHaveBeenCalledTimes(1);
    expect(await batchParentCheck.mock.results[0].value).toEqual([false]);
    expect(liveParentCheck).not.toHaveBeenCalled();
    expect(diagnostics.queue).toContainEqual(expect.objectContaining({
      captureSessionId: manifest.metadata.captureSessionId,
      stage: "queued",
      locallyAvailable: true,
      partialWarnings: expect.arrayContaining([expect.stringContaining("unexpected desktop shutdown")])
    }));
  });

  it.each([
    [{ type: "auth" }, { type: "ready" }],
    [{ type: "presence_event" }, { type: "presence_update" }],
    [{ type: "room_shell_sync", sessionDoc: { roomCode: "LOBBY", phase: "lobby", gameNumber: 1 } }, { type: "setup_log_sync" }]
  ])("keeps connection/lobby journal recovery locally without upload or attention", async (...packets) => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "owner" }, replayDirectory),
      accountUid: "owner", firebaseRefreshToken: "test-refresh"
    });
    const service = new RawCaptureService(store);
    for (const packet of packets) await service.appendFrame(atlasFrame(JSON.stringify(packet)));
    const captureId = (await service.getStatus()).captureSessionId!;
    await (service as unknown as { closeSessionJournalHandle(id: string): Promise<void> }).closeSessionJournalHandle(captureId);
    const restarted = new RawCaptureService(store);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    const diagnostics = await restarted.getWebReplayUploadDiagnostics();
    expect(diagnostics.queue).toEqual([]);
    expect(diagnostics.recentFailures).toEqual([]);
    expect(diagnostics.lanes.atlas).toMatchObject({ eligible: 0, pending: 0, failed: 0 });
    expect(await restarted.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const folder = join(replayDirectory, "Raw Capture");
    const files = await readdir(folder);
    expect(files.some((file) => file.endsWith(".riftlite-active.jsonl"))).toBe(false);
    const manifest = JSON.parse(await readFile(join(folder, files.find((file) => file.endsWith(".riftlite-index.json"))!), "utf8"));
    expect(manifest).toMatchObject({ recoveryDisposition: "local-diagnostic", metadata: {
      uploadStatus: "disabled", deliveryStage: "captured", webReplayAutoUploadEligible: false,
      uploadQueueRemoval: { reason: "connection-or-lobby-only" }
    } });
    const retained = JSON.parse(await readFile(manifest.localPath, "utf8"));
    expect(retained.messages.map((frame: { raw: string }) => JSON.parse(frame.raw))).toEqual(packets);
  });

  it("finishes an authorised journal-recovery upload without queuing a Discord result review", async () => {
    const directory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "owner",
        webReplayDiscordShareEnabled: true, webReplayDiscordShareAccountUid: "owner", webReplayDiscordShareHubIds: ["test-hub"] }, directory),
      accountUid: "owner", firebaseRefreshToken: "refresh", activeHubs: [{ id: "test-hub", name: "Test", sync: true, role: "member" }]
    });
    const writer = new RawCaptureService(store);
    await writer.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", sessionDoc: { roomCode: "RECOVER", phase: "in_game", gameNumber: 1 } })));
    const captureId = (await writer.getStatus()).captureSessionId!;
    await (writer as unknown as { closeSessionJournalHandle(id: string): Promise<void> }).closeSessionJournalHandle(captureId);
    const service = new RawCaptureService(store, async () => "test-token");
    const playerPath = "/replays/rl2_recovered";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ replay: { replayId: "rl2_recovered", status: "uploading", visibility: "unlisted" },
        uploadRequired: true, upload: { endpoint: "/api/v2/replays/rl2_recovered/raw" }, completeEndpoint: "/api/v2/replays/rl2_recovered/complete", playerPath })))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ replay: { replayId: "rl2_recovered", status: "ready", visibility: "unlisted" }, playerPath })));
    expect(await service.uploadPendingRawCaptures()).toBe(1);
    expect((await service.getWebReplayUploadDiagnostics()).queue[0]).toMatchObject({ captureSessionId: captureId, recommendedAction: "open-replay" });
    const folder = join(directory, "Raw Capture");
    const filename = (await readdir(folder)).find(name => name.endsWith(".riftlite-index.json"))!;
    const metadata = JSON.parse(await readFile(join(folder, filename), "utf8")).metadata;
    expect(metadata).toMatchObject({ processingStatus: "ready", webReplayDiscordShareEligible: true });
    expect(metadata.discordResultReviewRequired).toBeUndefined();
    expect(metadata.discordShareStatus).toBeUndefined();
    expect(await service.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("offers an online recovered game without asking for a missing match, then honours review after attachment", async () => {
    const { store, indexPath, localPath, source } = await recoveredManifestHarness([{ type: "authoritative_snapshot" }], {
      uploadId: "rl2_recovered", uploadUrl: "https://www.riftlite.com/replays/rl2_recovered", visibility: "unlisted",
      uploadStatus: "uploaded", processingStatus: "ready", deliveryStage: "ready",
      webReplayDiscordShareEligible: true, webReplayDiscordShareAccountUid: "owner", webReplayDiscordShareHubIds: ["test-hub"],
      discordShareStatus: "pending", discordResultReviewRequired: true, discordShareError: "Review and save the match result before posting to Discord."
    }, { recoveryDisposition: "replay" });
    const configuration = await store.getSettings();
    await store.saveSettings({
      activeHubs: [{ id: "test-hub", name: "Test", sync: true, role: "member" }],
      rawCapture: { ...configuration.rawCapture, webReplayDiscordShareEnabled: true, webReplayDiscordShareAccountUid: "owner",
        webReplayDiscordShareHubIds: ["test-hub"] }
    });
    const service = new RawCaptureService(store, async () => "test-token");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call"));
    expect((await service.getWebReplayUploadDiagnostics()).queue[0]).toMatchObject({
      recommendedAction: "open-replay", stage: "ready", discordShareStatus: undefined, discordShareError: undefined
    });
    expect(await service.uploadPendingRawCaptures(5, true)).toBe(0);
    const match = oneGameBo1Replay().matchSnapshot!;
    await store.saveMatch({ ...match, status: "pending-review" });
    await service.finishCapture({ platform: "atlas", captureSessionId: "older-recovery", localMatchId: match.id, title: "Recovered match" });
    expect((await service.getWebReplayUploadDiagnostics()).queue[0]).toMatchObject({
      localMatchId: match.id, title: "Recovered match", recommendedAction: "review-result", discordShareStatus: "pending"
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await store.saveMatch(match);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "test-hub", status: "shared" }] })));
    expect(await service.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/rl2_recovered/share-discord");
    expect(JSON.parse(await readFile(indexPath, "utf8")).metadata.discordShareStatus).toBe("shared");
    expect(await readFile(localPath, "utf8")).toBe(source);
  });

  it("quietly retains a previously queued non-game recovery before a forced retry", async () => {
    const harness = await recoveredManifestHarness();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected upload"));
    expect(await harness.service.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await harness.service.getWebReplayUploadDiagnostics()).queue).toEqual([]);
    const persisted = JSON.parse(await readFile(harness.indexPath, "utf8"));
    expect(persisted).toMatchObject({ recoveryDisposition: "local-diagnostic", metadata: {
      uploadStatus: "disabled", webReplayAutoUploadEligible: false,
      uploadQueueRemoval: { reason: "connection-or-lobby-only", uploadStatus: "not-uploaded" }
    } });
    expect(await readFile(harness.localPath, "utf8")).toBe(harness.source);
    const firstReview = await readFile(harness.indexPath, "utf8");
    await new RawCaptureService(harness.store).getStatus();
    expect(await readFile(harness.indexPath, "utf8")).toBe(firstReview);
  });

  it.each(["failed", "uploaded"] as const)("archives an old %s fragment's failure without keeping an attention alert", async (uploadStatus) => {
    const harness = await recoveredManifestHarness(undefined, {
      uploadStatus, processingStatus: "failed", deliveryStage: "failed", attemptCount: 3,
      lastUploadAttemptAt: "2026-09-20T12:01:00.000Z", lastHttpStatus: 422,
      lastErrorCode: "replay_capture_incomplete", lastErrorClass: "capture",
      error: "Replay capture is incomplete: The replay ended before gameplay was captured.",
      uploadId: "rl2_fragment", uploadUrl: "https://www.riftlite.com/replays/rl2_fragment"
    });
    const diagnostics = await harness.service.getWebReplayUploadDiagnostics();
    expect(diagnostics.queue).toEqual([]);
    expect(diagnostics.recentFailures).toEqual([]);
    expect(diagnostics.lanes.atlas.failed).toBe(0);
    const persisted = JSON.parse(await readFile(harness.indexPath, "utf8"));
    expect(persisted.metadata.uploadQueueRemoval).toMatchObject({
      reason: "connection-or-lobby-only", uploadStatus, processingStatus: "failed", attemptCount: 3,
      lastHttpStatus: 422, lastErrorCode: "replay_capture_incomplete", lastErrorClass: "capture",
      error: harness.manifest.metadata.error, uploadId: "rl2_fragment", uploadUrl: harness.manifest.metadata.uploadUrl
    });
    expect(persisted.metadata.error).toBeUndefined();
    expect(await readFile(harness.localPath, "utf8")).toBe(harness.source);
  });

  it.each(["authoritative_snapshot", "new_game_protocol_packet"])("leaves a queued %s recovery eligible", async (type) => {
    const harness = await recoveredManifestHarness([{ type, body: { turn: 2 } }]);
    const diagnostics = await harness.service.getWebReplayUploadDiagnostics();
    expect(diagnostics.queue).toContainEqual(expect.objectContaining({ captureSessionId: "older-recovery", stage: "queued" }));
    const persisted = JSON.parse(await readFile(harness.indexPath, "utf8"));
    expect(persisted.recoveryDisposition).toBe("replay");
    expect(persisted.metadata).toEqual(harness.manifest.metadata);
    expect(await readFile(harness.localPath, "utf8")).toBe(harness.source);
  });

  it.each([
    { metadata: { uploadStatus: "disabled", webReplayAutoUploadEligible: false }, manifest: {} },
    { metadata: { uploadStatus: "uploaded", processingStatus: "ready" }, manifest: {} },
    { metadata: {}, manifest: { localMatchId: "real-match", requiresLocalReplayParent: true } },
    { metadata: {}, manifest: { identity: { platform: "atlas", captureSessionId: "older-recovery", localReplayId: "real-replay" } } },
    { metadata: {}, manifest: { platform: "tcga" } },
    { metadata: {}, manifest: { artifactEncoding: "gzip" } }
  ])("preserves explicit local choices, ready replays, match-owned captures and other formats: %j", async ({ metadata, manifest }) => {
    const harness = await recoveredManifestHarness(undefined, metadata as Partial<RawCaptureReplayMetadata>, manifest);
    const before = await readFile(harness.indexPath, "utf8");
    await harness.service.getStatus();
    expect(await readFile(harness.indexPath, "utf8")).toBe(before);
    expect(await readFile(harness.localPath, "utf8")).toBe(harness.source);
  });

  it("leaves an unreadable recovery source available for diagnostics", async () => {
    const harness = await recoveredManifestHarness();
    await writeFile(harness.localPath, "{incomplete", "utf8");
    const before = await readFile(harness.indexPath, "utf8");
    await harness.service.getStatus();
    expect(await readFile(harness.indexPath, "utf8")).toBe(before);
    expect(await readFile(harness.localPath, "utf8")).toBe("{incomplete");
  });

  it("preserves a recovered source already attached to a replay even if its sidecar has not caught up", async () => {
    const harness = await recoveredManifestHarness();
    await harness.store.saveReplay({ ...replay(), rawCapture: harness.manifest.metadata as RawCaptureReplayMetadata });
    const before = await readFile(harness.indexPath, "utf8");
    await harness.service.getStatus();
    expect(await readFile(harness.indexPath, "utf8")).toBe(before);
  });

  it("promotes a stale Atlas journal to a durable source before releasing its session", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);
    const firstSeenAt = 1781360000000;

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "STALE-RETAINED", phase: "in_game", gameNumber: 1 }
    }), {
      ts: firstSeenAt,
      requestUrl: "wss://riftatlas.example/stale-retained",
      socketId: "stale-retained-socket"
    }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "STALE-RETAINED", phase: "lobby", gameNumber: 1 }
    }), {
      ts: firstSeenAt + 1,
      requestUrl: "wss://riftatlas.example/stale-retained",
      socketId: "stale-retained-socket"
    }));
    const staleCaptureId = (await service.getStatus()).captureSessionId!;
    const rawDirectory = join(replayDirectory, "Raw Capture");
    const staleJournalPath = join(rawDirectory, `${staleCaptureId}.riftlite-active.jsonl`);
    await expect(readFile(staleJournalPath, "utf8")).resolves.toContain("STALE-RETAINED");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "NEXT-CAPTURE", phase: "in_game", gameNumber: 1 }
    }), {
      ts: firstSeenAt + (6 * 60 * 60 * 1000) + 2,
      requestUrl: "wss://riftatlas.example/next-capture",
      socketId: "next-capture-socket"
    }));

    await expect(readFile(staleJournalPath).catch(() => null)).resolves.toBeNull();
    const manifestPaths = (await readdir(rawDirectory))
      .filter((name) => name.endsWith(".riftlite-index.json"))
      .map((name) => join(rawDirectory, name));
    const manifests = await Promise.all(manifestPaths.map(async (path) => (
      JSON.parse(await readFile(path, "utf8")) as {
        recoveredFromJournalAt?: string;
        localPath: string;
        metadata: RawCaptureReplayMetadata;
      }
    )));
    const retained = manifests.find((manifest) => manifest.metadata.captureSessionId === staleCaptureId);
    expect(retained).toMatchObject({
      recoveredFromJournalAt: expect.any(String),
      metadata: {
        captureSessionId: staleCaptureId,
        uploadStatus: "not-uploaded",
        deliveryStage: "captured",
        partialWarnings: expect.arrayContaining([expect.stringContaining("Retained locally")])
      }
    });
    await expect(readFile(retained!.localPath, "utf8")).resolves.toContain("STALE-RETAINED");
    expect((service as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(1);
    expect((await service.getStatus()).captureSessionId).not.toBe(staleCaptureId);
  });

  it("deletes stale search-only journals instead of promoting them into orphan captures", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    const firstSeenAt = 1781360000000;
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "search", query: "ranked" }), {
      ts: firstSeenAt,
      requestUrl: "wss://riftatlas.example/search-only",
      socketId: "search-only-socket"
    }));
    const searchCaptureId = (await service.getStatus()).captureSessionId!;
    const rawDirectory = join(replayDirectory, "Raw Capture");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "AFTER-SEARCH", phase: "in_game", gameNumber: 1 }
    }), {
      ts: firstSeenAt + (6 * 60 * 60 * 1000) + 1,
      requestUrl: "wss://riftatlas.example/after-search",
      socketId: "after-search-socket"
    }));

    const files = await readdir(rawDirectory);
    expect(files).not.toContain(`${searchCaptureId}.riftlite-active.jsonl`);
    expect(files.some((name) => name.endsWith(".riftlite-index.json"))).toBe(false);
  });

  it("records and attaches the next Atlas game with the session slots full of old lobby connections", async () => {
    const directory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, directory)));
    const start = Date.parse(replay().capturedAt);
    // An older unknown packet must survive. The other fifteen connections
    // have exchanged only the handshakes seen in the affected profile.
    for (let i = 0; i < 16; i++) {
      const transport = { requestUrl: `wss://riftatlas.example/${i}`, socketId: `socket-${i}`, ts: start + i };
      await service.appendFrame(atlasFrame(JSON.stringify({ type: i === 0 ? "new_atlas_packet" : "auth" }), transport));
      await service.appendFrame(atlasFrame('{"type":"ready"}', transport));
    }
    const next = { requestUrl: "wss://riftatlas.example/new", socketId: "new", ts: start + 30 };
    await service.appendFrame(atlasFrame('{"type":"room_shell_sync","sessionDoc":{"roomCode":"ABCDE","phase":"in_game"}}', next));
    await service.appendFrame(atlasFrame('{"type":"first_play","roomCode":"ABCDE"}', next));
    const saved = await service.finishForReplay(replay());
    expect(saved.rawCapture?.messageCount).toBe(2);
    const payload = JSON.parse(await readFile(saved.rawCapture!.localPath!, "utf8"));
    expect(payload.messages.map((frame: { type: string }) => frame.type)).toEqual(["room_shell_sync", "first_play"]);
    const rawDirectory = join(directory, "Raw Capture");
    const files = await readdir(rawDirectory);
    const journals = files.filter(name => name.endsWith(".riftlite-active.jsonl"));
    expect(journals).toHaveLength(15);
    const data = await Promise.all(journals.map(name => readFile(join(rawDirectory, name), "utf8")));
    expect(data.some(journal => journal.includes("new_atlas_packet"))).toBe(true);
    expect(files.filter(name => name.endsWith(".riftlite-index.json"))).toHaveLength(1);
  });

  it("keeps ongoing games separate when every recording slot holds gameplay", async () => {
    const directory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, directory)));
    const start = Date.parse(replay().capturedAt);
    const send = (i: number, packet: object) => service.appendFrame(atlasFrame(JSON.stringify(packet), {
      requestUrl: `wss://riftatlas.example/active-${i}`, socketId: `socket-${i}`, ts: start + 100
    }));
    for (let i = 0; i < 16; i++) {
      await send(i, { type: "room_shell_sync", sessionDoc: { roomCode: `ACTIVE-${i}`, phase: "in_game" } });
    }
    await send(0, { type: "search" });
    expect((await service.getStatus()).lastError).toContain("slots");
    await send(0, { type: "unidentified_play" });
    await send(0, { type: "known_play", roomCode: "ACTIVE-0" });
    const saved = await service.finishForReplay(replay("full-library", "ACTIVE-0"));
    expect(saved.rawCapture?.messageCount).toBe(2);
    const data = await readFile(saved.rawCapture!.localPath!, "utf8");
    expect(data).toContain("known_play");
    expect(data).not.toContain("unidentified_play");
  });

  it("promotes an ended Atlas session before reclaiming its bounded capacity slot", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    const firstSeenAt = 1781360000000;

    for (let index = 0; index < 16; index += 1) {
      await service.appendFrame(atlasFrame(JSON.stringify({
        type: "room_shell_sync",
        sessionDoc: { roomCode: `ENDED-${index}`, phase: "in_game", gameNumber: 1 }
      }), {
        ts: firstSeenAt + (index * 2),
        requestUrl: `wss://riftatlas.example/ended-${index}`,
        socketId: `ended-socket-${index}`
      }));
      await service.appendFrame(atlasFrame(JSON.stringify({
        type: "room_shell_sync",
        sessionDoc: { roomCode: `ENDED-${index}`, phase: "lobby", gameNumber: 1 }
      }), {
        ts: firstSeenAt + (index * 2) + 1,
        requestUrl: `wss://riftatlas.example/ended-${index}`,
        socketId: `ended-socket-${index}`
      }));
    }
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "CAPACITY-NEW", phase: "in_game", gameNumber: 1 }
    }), {
      ts: firstSeenAt + 100,
      requestUrl: "wss://riftatlas.example/capacity-new",
      socketId: "capacity-new-socket"
    }));

    const rawDirectory = join(replayDirectory, "Raw Capture");
    const files = await readdir(rawDirectory);
    expect(files.some((name) => name.endsWith(".riftlite-index.json"))).toBe(true);
    expect((service as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(16);
    expect(await service.getStatus()).toMatchObject({ active: true, lastError: undefined });
  });

  it("journals a burst through one persistent append handle without dropping frames", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    for (let index = 0; index < 400; index += 1) {
      await service.appendFrame(atlasFrame(JSON.stringify({
        type: index === 0 ? "room_shell_sync" : "authoritative_snapshot",
        roomCode: "JOURNAL-BURST",
        body: { index }
      }), { ts: 1781360000000 + index }));
    }
    const status = await service.getStatus();
    expect(status).toMatchObject({ active: true, messageCount: 400 });
    const handles = (service as unknown as { journalHandlesBySessionId: Map<string, unknown> })
      .journalHandlesBySessionId;
    expect(handles.size).toBe(1);
    await (service as unknown as {
      closeSessionJournalHandle(captureSessionId: string): Promise<void>;
    }).closeSessionJournalHandle(status.captureSessionId!);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    const journalName = (await readdir(rawDirectory)).find((name) => name.endsWith(".riftlite-active.jsonl"));
    const completeRows = (await readFile(join(rawDirectory, journalName!), "utf8"))
      .split(/\r?\n/)
      .filter(Boolean);
    expect(completeRows).toHaveLength(400);
  });

  it("retries journal recovery after the configured replay folder is temporarily unavailable", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "RECOVERY-RETRY", phase: "in_game", gameNumber: 1 }
    })));
    const activeStatus = await service.getStatus();
    await (service as unknown as {
      closeSessionJournalHandle(captureSessionId: string): Promise<void>;
    }).closeSessionJournalHandle(activeStatus.captureSessionId!);

    const unavailableDirectory = join(replayDirectory, "temporarily-a-file");
    await writeFile(unavailableDirectory, "blocked", "utf8");
    await store.saveSettings({ replayDirectory: unavailableDirectory });
    const restartedService = new RawCaptureService(store);
    expect((await restartedService.getStatus()).lastError).toContain("could not recover");

    await store.saveSettings({ replayDirectory });
    expect(await restartedService.getStatus()).toMatchObject({ active: false });
    const recoveredFiles = await readdir(join(replayDirectory, "Raw Capture"));
    expect(recoveredFiles.some((name) => name.endsWith(".riftlite-active.jsonl"))).toBe(false);
    expect(recoveredFiles.some((name) => name.endsWith(".riftlite-index.json"))).toBe(true);
  });

  it("makes a recovered manifest replay-owned once it is attached and stops it after replay deletion", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "RECOVERY-ATTACH", phase: "in_game", gameNumber: 1 }
    })));
    const activeStatus = await service.getStatus();
    await (service as unknown as {
      closeSessionJournalHandle(captureSessionId: string): Promise<void>;
    }).closeSessionJournalHandle(activeStatus.captureSessionId!);

    const restartedService = new RawCaptureService(store);
    await restartedService.getStatus();
    const recoveredReplayStartedAt = 1781360000000;
    const recoveredReplay: ReplayRecord = {
      ...replay("recovered-replay", "RECOVERY-ATTACH"),
      capturedAt: new Date(recoveredReplayStartedAt).toISOString(),
      events: [{
        id: "recovered-replay-end",
        platform: "atlas",
        kind: "match-end",
        capturedAt: new Date(recoveredReplayStartedAt + 60_000).toISOString(),
        url: "https://riftatlas.example/game",
        payload: { roomCode: "RECOVERY-ATTACH" }
      }]
    };
    const attached = await restartedService.finishForReplay(recoveredReplay);
    expect(attached.rawCapture?.captureSessionId).toBe(activeStatus.captureSessionId);
    const attachedManifest = JSON.parse(await readFile(
      `${attached.rawCapture!.localPath!}.riftlite-index.json`,
      "utf8"
    )) as { requiresLocalReplayParent?: boolean };
    expect(attachedManifest.requiresLocalReplayParent).toBe(true);

    await store.deleteReplay(attached.id);
    const diagnostics = await restartedService.getWebReplayUploadDiagnostics();
    expect(diagnostics.queue.some((item) => item.captureSessionId === activeStatus.captureSessionId)).toBe(false);
  });

  it("persists Atlas raw frames in the RiftReplay payload shape", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true, visibility: "unlisted" }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: {
        roomCode: "ABCDE",
        phase: "in_game",
        gameNumber: 1
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "authoritative_snapshot", body: { x: 1 } })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "chat_message", text: "not replay relevant" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "presence_update", hover: { x: 1 } })));

    const rawDirectory = join(replayDirectory, "Raw Capture");
    expect((await readdir(rawDirectory)).some((name) => name.endsWith(".riftlite-active.jsonl"))).toBe(true);

    const saved = await service.finishForReplay(replay());

    expect((await readdir(rawDirectory)).some((name) => name.endsWith(".riftlite-active.jsonl"))).toBe(false);

    expect(saved.rawCapture).toMatchObject({
      provider: "riftlite-v2",
      messageCount: 3,
      roomCode: "ABCDE",
      uploadStatus: "not-uploaded",
      visibility: "unlisted"
    });
    expect(saved.rawCapture?.error).toBeUndefined();
    expect(saved.rawCapture?.localPath).toBeTruthy();

    const rawPayload = JSON.parse(await readFile(saved.rawCapture!.localPath!, "utf8")) as {
      schema: string;
      version: number;
      exportedAt: string;
      capture: {
        identity: { roomCode?: string | null };
        lifecycle: { lastPhase?: string | null; lastGameNumber?: number | null; boundaries: Array<{ reason: string }> };
      };
      script: { name: string; version: string };
      sockets: Array<{ socketId: string; url: string }>;
      filter: { keptCount: number; droppedCount: number; byType: Record<string, { kept: number; dropped: number }> };
      messages: Array<{ seq: number; raw: string; type?: string | null; drop?: boolean; dropReason?: string | null }>;
    };
    expect(rawPayload.schema).toBe("riftreplay-raw-capture");
    expect(rawPayload.version).toBe(1);
    expect(rawPayload.capture.identity.roomCode).toBe("ABCDE");
    expect(rawPayload.capture.lifecycle.lastPhase).toBe("in_game");
    expect(rawPayload.capture.lifecycle.lastGameNumber).toBe(1);
    expect(rawPayload.capture.lifecycle.boundaries.some((item) => item.reason === "session-start")).toBe(true);
    expect(rawPayload.script.name).toBe("RiftLite Raw Capture");
    expect(rawPayload.sockets.length).toBeGreaterThan(0);
    expect(rawPayload.messages.map((message) => message.seq)).toEqual([0, 1, 2, 3]);
    expect(rawPayload.filter.keptCount).toBe(3);
    expect(rawPayload.filter.droppedCount).toBe(1);
    expect(rawPayload.filter.byType.presence_update.dropped).toBe(1);
    expect(rawPayload.messages.at(-1)).toMatchObject({
      type: "presence_update",
      drop: true,
      dropReason: "drop_type:presence_update"
    });
  });

  it("embeds only a perspective-safe two-game BO3 result summary in raw captures and retry manifests", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM1",
      sessionDoc: {
        roomCode: "ROOM1",
        seriesId: "series-bo3-result",
        matchFormat: "bo3",
        phase: "in_game",
        gameNumber: 1
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM2",
      sessionDoc: {
        roomCode: "ROOM2",
        previousRoomCode: "ROOM1",
        seriesId: "series-bo3-result",
        matchFormat: "bo3",
        phase: "sideboarding",
        gameNumber: 2
      }
    })));

    const saved = await service.finishForReplay(
      twoGameBo3Replay(),
      { seriesId: "series-bo3-result" }
    );
    const rawPayload = JSON.parse(await readFile(saved.rawCapture!.localPath!, "utf8")) as {
      capture: { match?: unknown };
    };
    const manifest = JSON.parse(await readFile(
      `${saved.rawCapture!.localPath!}.riftlite-index.json`,
      "utf8"
    )) as { match?: unknown; identity?: Record<string, unknown> };
    const expectedMatch = {
      format: "bo3",
      result: "loss",
      score: { perspective: 0, opponent: 2 },
      games: [{
        gameNumber: 1,
        result: "loss",
        perspectivePoints: 5,
        opponentPoints: 8
      }, {
        gameNumber: 2,
        result: "loss",
        perspectivePoints: 4,
        opponentPoints: 5
      }]
    };

    expect(rawPayload.capture.match).toEqual(expectedMatch);
    expect(manifest.match).toEqual(expectedMatch);
    expect(manifest.identity).not.toHaveProperty("match");
    const serializedMatch = JSON.stringify(rawPayload.capture.match);
    expect(serializedMatch).not.toContain("Private Perspective Player");
    expect(serializedMatch).not.toContain("Private Opponent");
    expect(serializedMatch).not.toContain("Battlefield Must Not Upload");
    expect(serializedMatch).not.toContain("Private Deck Name");
    expect(serializedMatch).not.toContain("PRIVATE_RAW_EVIDENCE");
  });

  it("never uploads when legacy capture is enabled without explicit upload consent", async () => {
    const replayDirectory = await tempReplayDirectory();
    const legacySettings = {
      ...settings({ enabled: true, apiKey: "legacy-api-key", visibility: "public" }, replayDirectory),
      firebaseRefreshToken: "legacy-refresh-token"
    } as UserSettings;
    delete (legacySettings.rawCapture as Partial<UserSettings["rawCapture"]>).uploadEnabled;
    const store = fakeStore(legacySettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "LEGACY", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("legacy-replay", "LEGACY"));
    const manualAttempt = await service.uploadRawCapture(saved.id);
    const pendingCount = await service.uploadPendingRawCaptures();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "not-uploaded",
      visibility: "public"
    });
    expect(manualAttempt?.rawCapture).toMatchObject({
      uploadStatus: "disabled",
      error: "Raw replay upload is disabled."
    });
    expect(pendingCount).toBe(0);
  });

  it("does not auto-upload captures after the linked account changes", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-a"
      }, replayDirectory),
      accountUid: "account-b",
      firebaseRefreshToken: "refresh-token-b"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ACCOUNT-BOUND", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("account-bound", "ACCOUNT-BOUND"));

    expect(saved.rawCapture?.uploadStatus).toBe("not-uploaded");
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not auto-upload captures until the linked account is verified", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      accountLastVerifiedAt: "",
      accountLastVerificationError: "The website account does not match this device."
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "UNVERIFIED", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("unverified-account", "UNVERIFIED"));

    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "not-uploaded",
      webReplayAutoUploadEligible: false
    });
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the Atlas source and index when replay association storage throws", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const sourceReplay = replay("association-write-failure", "ASSOCIATION-FAILURE");
    await store.saveReplay(sourceReplay);
    const service = new RawCaptureService(store);
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ASSOCIATION-FAILURE", phase: "game_end", gameNumber: 1 }
    })));
    const captureSessionId = (await service.getStatus()).captureSessionId!;
    const associationWrite = vi.spyOn(store, "updateActiveReplay")
      .mockRejectedValueOnce(new Error("temporary replay association database failure"));

    await expect(service.finishForReplay(sourceReplay))
      .rejects.toThrow("temporary replay association database failure");
    associationWrite.mockRestore();

    const rawDirectory = join(replayDirectory, "Raw Capture");
    const filesAfterFailure = await readdir(rawDirectory);
    expect(filesAfterFailure.some((name) => name.endsWith(".riftlite-active.jsonl"))).toBe(false);
    const indexName = filesAfterFailure.find((name) => name.endsWith(".riftlite-index.json"));
    expect(indexName).toBeTruthy();
    const manifest = JSON.parse(await readFile(join(rawDirectory, indexName!), "utf8")) as {
      localPath: string;
      metadata: RawCaptureReplayMetadata;
    };
    expect(manifest.metadata.captureSessionId).toBe(captureSessionId);
    await expect(readFile(manifest.localPath, "utf8")).resolves.toContain("ASSOCIATION-FAILURE");

    const restartedService = new RawCaptureService(store);
    const attached = await restartedService.finishForReplay(sourceReplay);
    expect(attached.rawCapture).toMatchObject({
      captureSessionId,
      localPath: manifest.localPath,
      uploadStatus: "not-uploaded"
    });
  });

  it("retains explicit upload consent through a transient account verification error", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      accountLastVerifiedAt: "2026-08-03T10:00:00.000Z",
      accountLastVerificationError: "Temporary verification service error."
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "TRANSIENT", phase: "in_game", gameNumber: 1 }
    })));

    const failed = await service.finishForReplay(replay("transient-verification", "TRANSIENT"));

    expect(failed.rawCapture).toMatchObject({
      uploadStatus: "failed",
      webReplayAutoUploadEligible: true,
      webReplayAutoUploadAccountUid: "account-1",
      lastErrorClass: "authentication"
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await store.saveSettings({ accountLastVerificationError: "" });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_transient", status: "processing", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_transient/complete",
        statusEndpoint: "/api/v2/replays/rl2_transient/status",
        playerPath: "/replays/rl2_transient"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_transient", status: "ready", visibility: "private" },
        statusEndpoint: "/api/v2/replays/rl2_transient/status",
        playerPath: "/replays/rl2_transient"
      }), { status: 200 }));

    expect(await service.uploadPendingRawCaptures(5, true)).toBe(1);
    expect((await store.getReplays()).find((candidate) => candidate.id === failed.id)?.rawCapture)
      .toMatchObject({ uploadStatus: "uploaded", processingStatus: "ready" });
  });

  it("persists account-bound eligibility and lets a manual retry bypass the background cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T12:00:00.000Z"));
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "expired token" }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "eligible_retry", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/eligible_retry/complete",
        playerPath: "/replays/eligible_retry"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "eligible_retry", status: "ready", visibility: "private" },
        playerPath: "/replays/eligible_retry"
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ELIGIBLE", phase: "in_game", gameNumber: 1 }
    })));
    const initiallyFailed = await service.finishForReplay(replay("eligible-retry", "ELIGIBLE"));

    expect(initiallyFailed.rawCapture).toMatchObject({
      uploadStatus: "failed",
      webReplayAutoUploadEligible: true,
      webReplayAutoUploadAccountUid: "account-1",
      lastUploadAttemptAt: expect.any(String)
    });
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-07-10T12:01:59.999Z"));
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await service.uploadPendingRawCaptures(5, true)).toBe(1);
    const uploaded = (await store.getReplays()).find((item) => item.id === "eligible-retry");
    expect(uploaded?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      uploadUrl: "https://www.riftlite.com/replays/eligible_retry",
      webReplayAutoUploadEligible: true,
      webReplayAutoUploadAccountUid: "account-1"
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("prefers never-attempted eligible captures over recent permanent failures in a limited batch", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const recentFailurePath = join(rawDirectory, "recent-failure.json");
    const neverAttemptedPath = join(rawDirectory, "never-attempted.json");
    const payload = JSON.stringify({ schema: "riftreplay-raw-capture", version: 1, messages: [] });
    await writeFile(recentFailurePath, payload, "utf8");
    await writeFile(neverAttemptedPath, payload, "utf8");
    await store.saveReplay({
      ...replay("recent-permanent-failure", "RECENT"),
      capturedAt: "2026-07-10T18:00:00.000Z",
      rawCapture: {
        provider: "riftlite-v2",
        captureSessionId: "recent-permanent-capture",
        messageCount: 1,
        uploadStatus: "failed",
        localPath: recentFailurePath,
        visibility: "private",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1",
        lastUploadAttemptAt: "2026-07-10T18:05:00.000Z"
      }
    });
    await store.saveReplay({
      ...replay("never-attempted-eligible", "NEVER"),
      capturedAt: "2026-07-09T18:00:00.000Z",
      rawCapture: {
        provider: "riftlite-v2",
        captureSessionId: "never-attempted-capture",
        messageCount: 1,
        uploadStatus: "not-uploaded",
        localPath: neverAttemptedPath,
        visibility: "private",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1"
      }
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "never_attempted", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/never_attempted/complete",
        playerPath: "/replays/never_attempted"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "never_attempted", status: "ready", visibility: "private" },
        playerPath: "/replays/never_attempted"
      }), { status: 200 }));

    expect(await service.uploadPendingRawCaptures(1)).toBe(1);
    const initBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { localReplayId?: string };
    expect(initBody.localReplayId).toBe("never-attempted-eligible");
    expect((await store.getReplays()).find((item) => item.id === "recent-permanent-failure")?.rawCapture?.uploadStatus)
      .toBe("failed");
  });

  it("does not make a capture eligible when opt-in starts after its first frame, but allows manual upload", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = settings({ enabled: true, visibility: "private" }, replayDirectory);
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "PROSPECTIVE", phase: "in_game", gameNumber: 1 }
    })));
    await store.saveSettings({
      rawCapture: {
        ...initialSettings.rawCapture,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1"
      },
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    });
    const saved = await service.finishForReplay({
      ...replay("prospective-opt-in", "PROSPECTIVE"),
      capturedAt: "invalid-capture-time"
    });

    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "not-uploaded",
      webReplayAutoUploadEligible: false
    });
    expect(saved.rawCapture?.webReplayAutoUploadAccountUid).toBeUndefined();
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "manual_prospective", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/manual_prospective/complete",
        playerPath: "/replays/manual_prospective"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "manual_prospective", status: "ready", visibility: "private" },
        playerPath: "/replays/manual_prospective"
      }), { status: 200 }));

    await expect(service.uploadRawCaptureToRiftLite(saved.id, "private")).resolves.toMatchObject({
      replayId: "manual_prospective",
      visibility: "private"
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const initBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { capturedAt?: string };
    expect(initBody.capturedAt).toBe(new Date(1781360000000).toISOString());
  });

  it("does not transfer a session's automatic-upload eligibility to a different account", async () => {
    const replayDirectory = await tempReplayDirectory();
    const accountASettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-a"
      }, replayDirectory),
      accountUid: "account-a",
      firebaseRefreshToken: "refresh-token-a"
    } as UserSettings;
    const store = fakeStore(accountASettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ACCOUNT-SWITCH", phase: "in_game", gameNumber: 1 }
    })));
    await store.saveSettings({
      rawCapture: {
        ...accountASettings.rawCapture,
        webReplayAutoUploadAccountUid: "account-b"
      },
      accountUid: "account-b",
      firebaseRefreshToken: "refresh-token-b"
    });

    const saved = await service.finishForReplay(replay("account-switch-session", "ACCOUNT-SWITCH"));
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "not-uploaded",
      webReplayAutoUploadEligible: false
    });
    expect(saved.rawCapture?.webReplayAutoUploadAccountUid).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats a case-only Firebase UID change as a different consenting account", async () => {
    const replayDirectory = await tempReplayDirectory();
    const originalSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "FirebaseUserA"
      }, replayDirectory),
      accountUid: "FirebaseUserA",
      firebaseRefreshToken: "refresh-token-a"
    } as UserSettings;
    const store = fakeStore(originalSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "CASE-SWITCH", phase: "in_game", gameNumber: 1 }
    })));
    await store.saveSettings({
      rawCapture: {
        ...originalSettings.rawCapture,
        webReplayAutoUploadAccountUid: "firebaseusera"
      },
      accountUid: "firebaseusera",
      firebaseRefreshToken: "refresh-token-lowercase"
    });

    const saved = await service.finishForReplay(replay("case-only-account-switch", "CASE-SWITCH"));
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "not-uploaded",
      webReplayAutoUploadEligible: false
    });
    expect(saved.rawCapture?.webReplayAutoUploadAccountUid).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses private visibility when an incomplete legacy setting has no visibility", async () => {
    const replayDirectory = await tempReplayDirectory();
    const currentSettings = settings({ enabled: true }, replayDirectory);
    delete (currentSettings.rawCapture as Partial<UserSettings["rawCapture"]>).visibility;
    const service = new RawCaptureService(fakeStore(currentSettings));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "PRIVATE", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("private-default", "PRIVATE"));

    expect(saved.rawCapture?.visibility).toBe("private");
    expect(saved.rawCapture?.uploadStatus).toBe("not-uploaded");
  });

  it("uploads V2 gzip bytes with a checksum and idempotently retries init", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "public"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rlr_123", captureId: "capture-123", status: "pending", visibility: "public" },
        uploadRequired: true,
        upload: {
          method: "PUT",
          endpoint: "/api/v2/replays/rlr_123/raw",
          contentType: "application/gzip",
          headers: {}
        },
        completeEndpoint: "/api/v2/replays/rlr_123/complete",
        canonicalEndpoint: "/api/v2/replays/rlr_123",
        playerPath: "/replays/rlr_123"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rlr_123", status: "ready", visibility: "public" },
        playerPath: "/replays/rlr_123"
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ABCDE", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("riftlite-upload-replay"));

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[0][0]).toContain("securetoken.googleapis.com");
    expect(fetchMock.mock.calls[1][0]).toBe("https://www.riftlite.com/api/v2/replays/init");
    expect(fetchMock.mock.calls[2][0]).toBe("https://www.riftlite.com/api/v2/replays/init");
    const [, init] = fetchMock.mock.calls[2];
    expect(init?.headers).toMatchObject({
      "Authorization": "Bearer id-token",
      "Content-Type": "application/json"
    });
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(String(init?.body)) as {
      visibility: string;
      captureId: string;
      sha256: string;
      bytes: number;
      localReplayId: string;
      roomCode?: string;
      capturedAt?: string;
    };
    expect(body.visibility).toBe("public");
    expect(body).toMatchObject({
      localReplayId: "riftlite-upload-replay",
      roomCode: "ABCDE",
      capturedAt: "2026-06-29T10:00:00.000Z"
    });
    expect(body.sha256).toMatch(/^[a-f0-9]{64}$/);
    const [, put] = fetchMock.mock.calls[3];
    const gzip = put?.body as Buffer;
    expect(gzip).toBeInstanceOf(Buffer);
    expect(body.bytes).toBe(gzip.byteLength);
    expect(body.sha256).toBe(createHash("sha256").update(gzip).digest("hex"));
    expect(put?.headers).toMatchObject({
      "Authorization": "Bearer id-token",
      "Content-Type": "application/gzip",
      "X-Replay-SHA256": body.sha256,
      "X-Replay-Bytes": String(body.bytes)
    });
    expect(put?.redirect).toBe("error");
    expect(fetchMock.mock.calls[4][1]?.redirect).toBe("error");
    expect(saved.rawCapture?.uploadStatus).toBe("uploaded");
    expect(saved.rawCapture?.processingStatus).toBe("ready");
    expect(saved.rawCapture?.uploadUrl).toBe("https://www.riftlite.com/replays/rlr_123");
    expect(saved.rawCapture?.uploadId).toBe("rlr_123");

    fetchMock.mockRestore();
  });

  it("commits an account-authorized TCGA artifact before deferred upload and Discord delivery", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: false,
        webReplayAutoUploadAccountUid: "",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["atlas-hub"],
        tcgaWebReplayAutoUploadEnabled: true,
        tcgaWebReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "atlas-hub", name: "Atlas hub", sync: true, role: "member" }]
    } as UserSettings);
    const source = {
      schema: "riftlite-tcga-raw-capture",
      version: 1,
      exportedAt: "2026-06-29T10:10:00.000Z",
      capture: {
        captureSessionId: "tcga_capture_exact_gzip",
        identity: {
          perspectivePlayerId: "player-self",
          firstSeenAt: 1782727200000,
          lastSeenAt: 1782727800000
        },
        lifecycle: {
          channelKey: "channel-2",
          openedAt: 1782727200000,
          closedAt: 1782727800000,
          endedByLeaving: true
        },
        source: {
          schema: "riftlite-tcga-web-replay",
          version: 1,
          sha256: "a".repeat(64)
        },
        match: { result: "loss", perspectivePoints: 7, opponentPoints: 7 }
      },
      transport: {
        frames: 3,
        decodedFrames: 3,
        logicalMessages: 3,
        chunkGroups: 0,
        completeChunkGroups: 0,
        incompleteChunkGroups: 0,
        incompleteChunkCount: 0,
        duplicateChunks: 0,
        issueCounts: {}
      },
      messages: [{
        seq: 0,
        ts: 1782727200000,
        dir: "out",
        firstTransportSequence: 1,
        completedTransportSequence: 1,
        parsed: { type: "PLAYER_DATA", gameId: "player-self" }
      }, {
        seq: 1,
        ts: 1782727200100,
        dir: "in",
        firstTransportSequence: 2,
        completedTransportSequence: 2,
        parsed: { type: "PLAYER_DATA", gameId: "player-opponent" }
      }, {
        seq: 2,
        ts: 1782727200200,
        dir: "out",
        firstTransportSequence: 3,
        completedTransportSequence: 3,
        parsed: { type: "GAME_DATA", gameId: "player-self", payload: {} }
      }]
    };
    const exactGzip = gzipSync(Buffer.from(JSON.stringify(source), "utf8"), { level: 9 });
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const localPath = join(rawDirectory, "tcga-exact.json.gz");
    await writeFile(localPath, exactGzip);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_tcga_exact", status: "pending", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_tcga_exact/raw" },
        completeEndpoint: "/api/v2/replays/rl2_tcga_exact/complete",
        playerPath: "/replays/rl2_tcga_exact"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_tcga_exact", status: "ready", visibility: "unlisted" },
        playerPath: "/replays/rl2_tcga_exact"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        visibility: "unlisted",
        results: [{ hubId: "atlas-hub", status: "shared" }]
      }), { status: 200 }));
    const published = vi.fn();
    const service = new RawCaptureService(store, async () => "id-token", published);
    const tcgaReplay = replay("tcga-exact-replay", "", "tcga");
    const confirmedTcgaMatch = oneGameBo1Replay("tcga-exact-match", "", "Loss").matchSnapshot!;
    await store.saveMatch({
      ...confirmedTcgaMatch,
      id: tcgaReplay.matchId,
      platform: "tcga",
      games: [{
        ...confirmedTcgaMatch.games[0],
        result: "Loss",
        myPoints: 7,
        oppPoints: 7
      }]
    });
    const committed = await service.registerPreparedTcgaCapture({
      platform: "tcga",
      artifactEncoding: "gzip",
      captureSessionId: source.capture.captureSessionId,
      localPath,
      messageCount: source.messages.length,
      firstSeenAt: source.capture.identity.firstSeenAt,
      lastSeenAt: source.capture.identity.lastSeenAt,
      expectedAccountUid: "account-1",
      discordShareHubIds: ["atlas-hub"]
    }, {
      platform: "tcga",
      localMatchId: tcgaReplay.matchId,
      localReplayId: tcgaReplay.id,
      title: tcgaReplay.title,
      capturedAt: "2026-06-29T10:00:00.000Z",
      completedAt: "2026-06-29T10:10:00.000Z",
      match: {
        format: "bo1",
        result: "loss",
        score: { perspective: 0, opponent: 1 },
        games: [{ gameNumber: 1, result: "loss", perspectivePoints: 7, opponentPoints: 7 }]
      }
    }, tcgaReplay, { deferDelivery: true });

    const committedManifest = JSON.parse(await readFile(`${localPath}.riftlite-index.json`, "utf8")) as {
      metadata: { uploadStatus: string; processingStatus: string };
    };
    expect(fetchMock).not.toHaveBeenCalled();
    expect(committed?.rawCapture).toMatchObject({
      uploadStatus: "not-uploaded",
      processingStatus: "pending",
      discordShareStatus: "pending"
    });
    expect(committedManifest.metadata).toMatchObject({
      uploadStatus: "not-uploaded",
      processingStatus: "pending"
    });

    // Model a process restart after the match popup has already closed. The
    // new service can recover the durable manifest through its normal startup
    // pending-upload path without the awaiting-result sidecar.
    const restartedService = new RawCaptureService(store, async () => "id-token", published);
    expect(await restartedService.uploadPendingRawCaptures()).toBe(1);
    const saved = (await store.getReplays()).find((candidate) => candidate.id === tcgaReplay.id);

    const manifest = JSON.parse(await readFile(`${localPath}.riftlite-index.json`, "utf8")) as {
      metadata?: { error?: string };
    };
    expect(
      fetchMock,
      saved?.rawCapture?.error || manifest.metadata?.error || "TCGA upload did not reach the API"
    ).toHaveBeenCalledTimes(4);
    const init = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(init).toMatchObject({
      platform: "tcga",
      captureId: "tcga_capture_exact_gzip",
      visibility: "unlisted"
    });
    expect(fetchMock.mock.calls[1][1]?.body).toEqual(exactGzip);
    expect(saved?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      uploadId: "rl2_tcga_exact",
      webReplayDiscordShareEligible: true,
      discordShareStatus: "shared",
      discordSharedHubIds: ["atlas-hub"]
    });
    expect(fetchMock.mock.calls[3][0]).toBe(
      "https://www.riftlite.com/api/v2/replays/rl2_tcga_exact/share-discord"
    );
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toMatchObject({ hubIds: ["atlas-hub"] });

    const noLocalMatch = {
      ...oneGameBo1Replay("tcga-no-local-parent", "").matchSnapshot!,
      id: "tcga-no-local-match",
      platform: "tcga" as const
    };
    await store.saveMatch(noLocalMatch);
    const noLocalSource = {
      ...source,
      capture: {
        ...source.capture,
        captureSessionId: "tcga_capture_without_local_replay"
      }
    };
    const noLocalGzip = gzipSync(Buffer.from(JSON.stringify(noLocalSource), "utf8"), { level: 9 });
    const noLocalPath = join(rawDirectory, "tcga-no-local.json.gz");
    await writeFile(noLocalPath, noLocalGzip);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_tcga_no_local", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_tcga_no_local/complete",
        playerPath: "/replays/rl2_tcga_no_local"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_tcga_no_local", status: "ready", visibility: "private" },
        playerPath: "/replays/rl2_tcga_no_local"
      }), { status: 200 }));

    await expect(service.registerPreparedTcgaCapture({
      platform: "tcga",
      artifactEncoding: "gzip",
      captureSessionId: noLocalSource.capture.captureSessionId,
      localPath: noLocalPath,
      messageCount: noLocalSource.messages.length,
      firstSeenAt: noLocalSource.capture.identity.firstSeenAt,
      lastSeenAt: noLocalSource.capture.identity.lastSeenAt,
      expectedAccountUid: "account-1"
    }, {
      platform: "tcga",
      localMatchId: noLocalMatch.id,
      localReplayId: `replay-${noLocalMatch.id}`,
      title: "Akali vs Irelia",
      capturedAt: noLocalMatch.capturedAt,
      completedAt: "2026-06-29T10:10:00.000Z",
      match: {
        format: "bo1",
        result: "loss",
        score: { perspective: 0, opponent: 1 },
        games: [{ gameNumber: 1, result: "loss", perspectivePoints: 7, opponentPoints: 7 }]
      }
    }, undefined)).resolves.toBeNull();

    const noLocalManifest = JSON.parse(await readFile(`${noLocalPath}.riftlite-index.json`, "utf8")) as {
      requiresLocalReplayParent?: boolean;
      localReplayId?: string;
      metadata: { uploadStatus: string; uploadId?: string };
    };
    expect(noLocalManifest).toMatchObject({
      requiresLocalReplayParent: false,
      localReplayId: `replay-${noLocalMatch.id}`,
      metadata: { uploadStatus: "uploaded", uploadId: "rl2_tcga_no_local" }
    });
    expect(published).toHaveBeenCalledWith(
      noLocalMatch.id,
      "rl2_tcga_no_local",
      "account-1"
    );
    const noLocalInit = JSON.parse(String(fetchMock.mock.calls[4][1]?.body)) as Record<string, unknown>;
    expect(noLocalInit.localReplayId).toBe(`replay-${noLocalMatch.id}`);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true,
      visibility: "unlisted",
      results: [{ hubId: "atlas-hub", status: "already-shared" }]
    }), { status: 200 }));
    await expect(service.shareRawCaptureToDiscord(tcgaReplay.id)).resolves.toMatchObject({
      replayId: "rl2_tcga_exact",
      status: "shared",
      sharedHubIds: ["atlas-hub"]
    });
    expect(fetchMock.mock.calls[6][0]).toBe(
      "https://www.riftlite.com/api/v2/replays/rl2_tcga_exact/share-discord"
    );
  });

  it("does not let Atlas consent authorize a TCGA capture", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store, async () => "id-token");
    await expect(service.registerPreparedTcgaCapture({
      platform: "tcga",
      artifactEncoding: "gzip",
      captureSessionId: "tcga_not_authorized",
      localPath: join(replayDirectory, "Raw Capture", "missing.json.gz"),
      messageCount: 1,
      firstSeenAt: 1,
      lastSeenAt: 2,
      expectedAccountUid: "account-1"
    }, {
      platform: "tcga",
      capturedAt: "2026-06-29T10:00:00.000Z",
      completedAt: "2026-06-29T10:10:00.000Z",
      match: {
        format: "bo1",
        result: "loss",
        score: { perspective: 0, opponent: 1 },
        games: [{ gameNumber: 1, result: "loss" }]
      }
    })).rejects.toThrow("TCGA Web Replay automatic upload was disabled");
  });

  it("persists a consented TCGA capture locally while account verification is unavailable", async () => {
    const replayDirectory = await tempReplayDirectory();
    const unverifiedSettings = {
      ...settings({
        enabled: true,
        tcgaWebReplayAutoUploadEnabled: true,
        tcgaWebReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "",
      accountLastVerifiedAt: "",
      accountLastVerificationError: "The linked account could not be verified."
    } as UserSettings;
    expect(riftLiteTcgaWebReplayCaptureAccountUid(unverifiedSettings)).toBe("account-1");
    expect(riftLiteTcgaWebReplayAutoUploadAccountUid(unverifiedSettings)).toBe("");

    const store = fakeStore(unverifiedSettings);
    const tokenProvider = vi.fn(async () => "id-token");
    const service = new RawCaptureService(store, tokenProvider);
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const localPath = join(rawDirectory, "tcga-unverified.json.gz");
    const source = {
      schema: "riftlite-tcga-raw-capture",
      version: 1,
      capture: {
        captureSessionId: "tcga_capture_unverified",
        identity: {
          perspectivePlayerId: "player-self",
          firstSeenAt: 1782727200000,
          lastSeenAt: 1782727800000
        },
        source: { schema: "riftlite-tcga-web-replay", version: 1 },
        match: { result: "win", perspectivePoints: 8, opponentPoints: 4 }
      },
      transport: {
        incompleteChunkGroups: 0,
        incompleteChunkCount: 0,
        issueCounts: {}
      },
      messages: [{ seq: 0, parsed: { type: "GAME_DATA" } }]
    };
    await writeFile(localPath, gzipSync(Buffer.from(JSON.stringify(source), "utf8")));
    const localReplay = replay("tcga-unverified-replay", "", "tcga");
    const saved = await service.registerPreparedTcgaCapture({
      platform: "tcga",
      artifactEncoding: "gzip",
      captureSessionId: source.capture.captureSessionId,
      localPath,
      messageCount: source.messages.length,
      firstSeenAt: source.capture.identity.firstSeenAt,
      lastSeenAt: source.capture.identity.lastSeenAt,
      expectedAccountUid: "account-1"
    }, {
      platform: "tcga",
      localMatchId: localReplay.matchId,
      localReplayId: localReplay.id,
      title: localReplay.title,
      capturedAt: localReplay.capturedAt,
      completedAt: "2026-06-29T10:10:00.000Z",
      match: {
        format: "bo1",
        result: "win",
        score: { perspective: 1, opponent: 0 },
        games: [{ gameNumber: 1, result: "win", perspectivePoints: 8, opponentPoints: 4 }]
      }
    }, localReplay);

    expect(saved?.rawCapture).toMatchObject({
      localPath,
      uploadStatus: "not-uploaded",
      processingStatus: "pending",
      deliveryStage: "captured",
      webReplayAutoUploadEligible: true,
      webReplayAutoUploadAccountUid: "account-1",
      webReplayDiscordShareEligible: false
    });
    await expect(readFile(localPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(`${localPath}.riftlite-index.json`, "utf8")).resolves.toContain(
      '"captureSessionId":"tcga_capture_unverified"'
    );
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(tokenProvider).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    await store.saveSettings({
      firebaseRefreshToken: "refresh-token",
      accountLastVerifiedAt: "2026-08-06T15:00:00.000Z",
      accountLastVerificationError: ""
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "tcga_recovered", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/tcga_recovered/complete",
        playerPath: "/replays/tcga_recovered"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "tcga_recovered", status: "ready", visibility: "private" },
        playerPath: "/replays/tcga_recovered"
      }), { status: 200 }));

    expect(await service.uploadPendingRawCaptures()).toBe(1);
    expect(tokenProvider).toHaveBeenCalledWith("account-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await store.getReplays()).find((candidate) => candidate.id === localReplay.id)?.rawCapture)
      .toMatchObject({
        uploadStatus: "uploaded",
        processingStatus: "ready",
        deliveryStage: "ready",
        uploadId: "tcga_recovered"
      });
  });

  it("uses the canonical account token provider and accepts its same-account credential repair", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, visibility: "private" }, replayDirectory),
      accountUid: "account-1",
      firebaseUid: "historical-desktop-alias",
      firebaseRefreshToken: "historical-refresh-token"
    } as UserSettings);
    const canonicalTokenProvider = vi.fn(async (_expectedAccountUid: string) => {
      await store.saveSettings({
        firebaseUid: "account-1",
        firebaseRefreshToken: "canonical-refresh-token"
      });
      return "canonical-id-token";
    });
    const service = new RawCaptureService(store, canonicalTokenProvider);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "canonical_owner", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/canonical_owner/complete",
        playerPath: "/replays/canonical_owner"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "canonical_owner", status: "ready", visibility: "private" },
        playerPath: "/replays/canonical_owner"
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "CANONICAL", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("canonical-owner-replay", "CANONICAL"));
    await expect(service.uploadRawCaptureToRiftLite(saved.id, "private")).resolves.toMatchObject({
      replayId: "canonical_owner",
      visibility: "private"
    });

    expect(canonicalTokenProvider).toHaveBeenCalledOnce();
    expect(canonicalTokenProvider).toHaveBeenCalledWith("account-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("securetoken.googleapis.com"))).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
      "Authorization": "Bearer canonical-id-token"
    });
    expect(await store.getSettings()).toMatchObject({
      accountUid: "account-1",
      firebaseUid: "account-1",
      firebaseRefreshToken: "canonical-refresh-token"
    });
  });

  it("requires a linked account and rejects an anonymous or mismatched Firebase owner", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, uploadEnabled: true }, replayDirectory),
      firebaseRefreshToken: "anonymous-refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "OWNER", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("owner-replay", "OWNER"));

    expect(fetchMock).not.toHaveBeenCalled();
    await expect(service.uploadRawCaptureToRiftLite(saved.id))
      .rejects.toThrow("Verify or reconnect your RiftLite account");

    await store.saveSettings({
      accountUid: "linked-account",
      firebaseUid: "different-account",
      firebaseRefreshToken: "linked-refresh-token"
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      id_token: "wrong-owner-token",
      user_id: "different-account"
    }), { status: 200 }));

    await expect(service.uploadRawCaptureToRiftLite(saved.id))
      .rejects.toThrow("Could not refresh RiftLite account token");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("turns a Replay V2 authentication 401 into retry guidance and keeps the capture", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, visibility: "private" }, replayDirectory),
      accountUid: "account-1",
      firebaseUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store, async () => "id-token");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      error: "A linked RiftLite account token is required.",
      code: "authentication_required"
    }), { status: 401 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "AUTH-401", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("auth-401-replay", "AUTH-401"));

    await expect(service.uploadRawCaptureToRiftLite(saved.id))
      .rejects.toThrow("Open Account, finish verification or reconnect the same account");

    const preserved = (await store.getReplays()).find((item) => item.id === saved.id);
    expect(preserved?.rawCapture).toMatchObject({
      uploadStatus: "failed",
      processingStatus: "failed",
      localPath: saved.rawCapture?.localPath,
      error: expect.stringContaining("local replay capture is safe")
    });
    expect(await readFile(saved.rawCapture!.localPath, "utf8")).toContain("AUTH-401");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("uploads opted-in hub replays as unlisted and posts the link to Discord", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Team UK", sync: true, role: "member" }]
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_discord", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_discord/raw" },
        completeEndpoint: "/api/v2/replays/rl2_discord/complete",
        playerPath: "/replays/rl2_discord"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_discord", status: "ready", visibility: "unlisted" },
        playerPath: "/replays/rl2_discord"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        visibility: "unlisted",
        results: [{ hubId: "hub-1", status: "shared" }]
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "DISCORD", phase: "in_game", gameNumber: 1 }
    })));
    const discordReplay = oneGameBo1Replay("discord-share", "DISCORD");
    discordReplay.matchSnapshot!.deckName = "Akali Tempo";
    discordReplay.matchSnapshot!.deckSourceUrl = "https://piltoverarchive.com/decks/view/11111111-1111-4111-8111-111111111111";
    discordReplay.matchSnapshot!.deckSnapshotJson = JSON.stringify({
      legend_key: "Akali",
      main_deck: [{ name: "Must never be sent", qty: 3 }]
    });
    await store.saveMatch(discordReplay.matchSnapshot!);
    const saved = await service.finishForReplay(discordReplay);

    const initBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { visibility: string };
    expect(initBody.visibility).toBe("unlisted");
    expect(fetchMock.mock.calls[4][0]).toBe("https://www.riftlite.com/api/v2/replays/rl2_discord/share-discord");
    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toMatchObject({
      hubIds: ["hub-1"],
      activeDeck: {
        title: "Akali Tempo",
        legend: "Akali",
        sourceUrl: "https://piltoverarchive.com/decks/11111111-1111-4111-8111-111111111111"
      }
    });
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      visibility: "unlisted",
      resultStatus: "resolved",
      captureCompletedAt: expect.any(String),
      resultFinalizedAt: expect.any(String),
      processingUpdatedAt: expect.any(String),
      discordShareStatus: "shared",
      discordLastAttemptAt: expect.any(String),
      discordSharedAt: expect.any(String),
      discordSharedHubIds: ["hub-1"]
    });
  });

  it("binds Discord replay consent when the real Atlas match starts rather than on an earlier prelude frame", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({ enabled: true, visibility: "private" }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Team UK", sync: true, role: "member" }]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_authoritative_consent", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_authoritative_consent/raw" },
        completeEndpoint: "/api/v2/replays/rl2_authoritative_consent/complete",
        playerPath: "/replays/rl2_authoritative_consent"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_authoritative_consent", status: "ready", visibility: "unlisted" },
        playerPath: "/replays/rl2_authoritative_consent"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        visibility: "unlisted",
        results: [{ hubId: "hub-1", status: "shared" }]
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "search" })));
    await store.saveSettings({
      rawCapture: {
        ...initialSettings.rawCapture,
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        visibility: "unlisted"
      }
    });
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "AUTHORITATIVE-CONSENT", phase: "in_game", gameNumber: 1 }
    })));

    const authoritativeReplay = oneGameBo1Replay("authoritative-consent", "AUTHORITATIVE-CONSENT");
    await store.saveMatch(authoritativeReplay.matchSnapshot!);
    const saved = await service.finishForReplay(authoritativeReplay);

    expect(fetchMock.mock.calls[4][0]).toBe(
      "https://www.riftlite.com/api/v2/replays/rl2_authoritative_consent/share-discord"
    );
    expect(saved.rawCapture).toMatchObject({
      webReplayDiscordShareEligible: true,
      webReplayDiscordShareHubIds: ["hub-1"],
      discordShareStatus: "shared"
    });
  });

  it("shares only to hubs selected both at match start and match completion", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1", "hub-2"],
        visibility: "unlisted"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [
        { id: "hub-1", name: "Team UK", sync: true, role: "member" },
        { id: "hub-2", name: "Second Hub", sync: true, role: "member" },
        { id: "hub-3", name: "New Hub", sync: true, role: "member" }
      ]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_consent_intersection", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_consent_intersection/raw" },
        completeEndpoint: "/api/v2/replays/rl2_consent_intersection/complete",
        playerPath: "/replays/rl2_consent_intersection"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_consent_intersection", status: "ready", visibility: "unlisted" },
        playerPath: "/replays/rl2_consent_intersection"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        visibility: "unlisted",
        results: [{ hubId: "hub-1", status: "shared" }]
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "CONSENT-INTERSECTION", phase: "in_game", gameNumber: 1 }
    })));
    await store.saveSettings({
      rawCapture: {
        ...initialSettings.rawCapture,
        webReplayDiscordShareHubIds: ["hub-1", "hub-3"]
      }
    });

    const consentIntersectionReplay = oneGameBo1Replay("consent-intersection", "CONSENT-INTERSECTION");
    await store.saveMatch(consentIntersectionReplay.matchSnapshot!);
    const saved = await service.finishForReplay(consentIntersectionReplay);

    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toMatchObject({ hubIds: ["hub-1"] });
    expect(saved.rawCapture).toMatchObject({
      webReplayDiscordShareEligible: true,
      webReplayDiscordShareHubIds: ["hub-1"],
      discordShareStatus: "shared"
    });
  });

  it.each(["Loss", "Incomplete"] as const)("uploads %s before review and resumes only Discord after restart with the reviewed result", async (result) => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true, webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"], visibility: "unlisted" }, replayDirectory),
      accountUid: "account-1", firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Team", sync: true, role: "member" }]
    } as UserSettings);
    const published = vi.fn();
    const service = new RawCaptureService(store, async () => "id-token", published);
    const pendingReview = oneGameBo1Replay("review-after-upload", "DELAYED", result);
    pendingReview.matchSnapshot!.status = "pending-review";
    await store.saveMatch(pendingReview.matchSnapshot!);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ replay: { replayId: "rl2_delayed", status: "uploading", visibility: "unlisted" },
        uploadRequired: true, upload: { endpoint: "/api/v2/replays/rl2_delayed/raw" },
        completeEndpoint: "/api/v2/replays/rl2_delayed/complete", playerPath: "/replays/rl2_delayed" }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ replay: { replayId: "rl2_delayed", status: "ready", visibility: "unlisted" },
        playerPath: "/replays/rl2_delayed" }), { status: 200 }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", sessionDoc: { roomCode: "DELAYED", phase: "in_game", gameNumber: 1 } })));
    const saved = await service.finishForReplay(pendingReview);
    expect(saved.rawCapture).toMatchObject({ uploadStatus: "uploaded", processingStatus: "ready", discordShareStatus: "pending", discordResultReviewRequired: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(published).toHaveBeenCalledOnce();
    const sourceBefore = await readFile(saved.rawCapture!.localPath!);
    const uploaded = JSON.parse(gunzipSync(Buffer.from(fetchMock.mock.calls[1][1]?.body as Uint8Array)).toString("utf8"));
    expect(uploaded.capture.match.result).toBe(result.toLowerCase());
    const diagnostics = await service.getWebReplayUploadDiagnostics();
    expect(diagnostics.queue).toEqual(expect.arrayContaining([expect.objectContaining({ stage: "ready", recommendedAction: "review-result", localMatchId: "match-1" })]));
    // A pending review is not a failed upload and must not occupy the next upload pass.
    const restarted = new RawCaptureService(store, async () => "id-token");
    expect(await restarted.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await store.saveMatch(oneGameBo1Replay("review-after-upload", "DELAYED", "Win").matchSnapshot!);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted", results: [{ hubId: "hub-1", status: "shared" }] }), { status: 200 }));
    expect(await restarted.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[3][0])).toContain("/share-discord");
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toMatchObject({ reviewedResult: {
      captureSessionId: saved.rawCapture!.captureSessionId, match: { result: "win", score: { perspective: 1, opponent: 0 } }
    } });
    expect(await readFile(saved.rawCapture!.localPath!)).toEqual(sourceBefore);
    expect((await store.getReplays())[0].rawCapture).toMatchObject({ processingStatus: "ready", discordShareStatus: "shared", discordResultReviewRequired: false });
    expect(await restarted.uploadPendingRawCaptures()).toBe(0);
  });

  it("marks a foreground retry to recheck failed Discord destinations without changing automatic consent", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({ enabled: true, webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true, webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1", "hub-2"], visibility: "unlisted" }, replayDirectory),
      accountUid: "account-1", firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "First", sync: true, role: "member" },
        { id: "hub-2", name: "Second", sync: true, role: "member" }]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store, async () => "id-token");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_foreground_discord", status: "uploading", visibility: "unlisted" }, uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_foreground_discord/complete", playerPath: "/replays/rl2_foreground_discord"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_foreground_discord", status: "ready", visibility: "unlisted" }, playerPath: "/replays/rl2_foreground_discord"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, visibility: "unlisted",
        results: [{ hubId: "hub-1", status: "shared" }, { hubId: "hub-2", status: "not-configured" }]
      }), { status: 200 }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", sessionDoc: { roomCode: "FOREGROUND-DISCORD", phase: "in_game", gameNumber: 1 } })));
    const localReplay = oneGameBo1Replay("foreground-discord", "FOREGROUND-DISCORD");
    await store.saveMatch(localReplay.matchSnapshot!);
    const saved = await service.finishForReplay(localReplay);
    expect(saved.rawCapture).toMatchObject({ processingStatus: "ready", discordShareStatus: "partial", discordSharedHubIds: ["hub-1"] });
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).not.toHaveProperty("retryDelivery");
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, visibility: "unlisted",
      results: [{ hubId: "hub-1", status: "already-shared" }, { hubId: "hub-2", status: "shared" }]
    }), { status: 200 }));
    expect(await service.uploadPendingRawCaptures(5, true)).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3][0]).toBe("https://www.riftlite.com/api/v2/replays/rl2_foreground_discord/share-discord");
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toMatchObject({ hubIds: ["hub-1", "hub-2"], retryDelivery: true });
    expect((await store.getReplays())[0].rawCapture).toMatchObject({ discordShareStatus: "shared", discordSharedHubIds: ["hub-1", "hub-2"] });
    expect(await store.getSettings()).toEqual(initialSettings);
    expect(await service.uploadPendingRawCaptures(5, true)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("uploads an existing local capture while future capture and upload preferences remain off", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({ ...settings({ enabled: true }, replayDirectory), accountUid: "account-1", firebaseRefreshToken: "refresh-token" });
    const service = new RawCaptureService(store, async () => "id-token");
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", sessionDoc: { roomCode: "ONE-SHOT", phase: "in_game", gameNumber: 1 } })));
    const saved = await service.finishForReplay(oneGameBo1Replay("one-shot-upload", "ONE-SHOT"));
    const disabled = { ...await store.getSettings(), rawCapture: { ...(await store.getSettings()).rawCapture, enabled: false } };
    await store.saveSettings(disabled);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ replay: { replayId: "rl2_manual", status: "uploading", visibility: "private" }, uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_manual/complete", playerPath: "/replays/rl2_manual" }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ replay: { replayId: "rl2_manual", status: "ready", visibility: "private" }, playerPath: "/replays/rl2_manual" }), { status: 200 }));
    await expect(service.uploadRawCaptureToRiftLite(saved.id)).resolves.toMatchObject({ replayId: "rl2_manual", status: "ready" });
    expect(await store.getSettings()).toEqual(disabled);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await service.uploadPendingRawCaptures()).toBe(0);
  });

  it("retries a one-game Discord share after asynchronous processing while future uploads stay off", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({ enabled: true }, replayDirectory),
      accountUid: "account-1", firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "teamuk", name: "TeamUK", sync: true, role: "member" }]
    } as UserSettings);
    const service = new RawCaptureService(store, async () => "id-token");
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync", sessionDoc: { roomCode: "MANUAL-PROCESSING", phase: "in_game", gameNumber: 1 }
    })));
    const localReplay = oneGameBo1Replay("manual-processing", "MANUAL-PROCESSING");
    await store.saveMatch(localReplay.matchSnapshot!);
    const saved = await service.finishForReplay(localReplay);
    const disabled = { ...await store.getSettings(), rawCapture: { ...(await store.getSettings()).rawCapture,
      enabled: false, webReplayAutoUploadEnabled: false, webReplayDiscordShareEnabled: false } };
    await store.saveSettings(disabled);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_manual_processing", status: "uploading", visibility: "private" }, uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_manual_processing/complete", playerPath: "/replays/rl2_manual_processing"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_manual_processing", status: "processing", visibility: "private" },
        statusEndpoint: "/api/v2/replays/rl2_manual_processing/status", playerPath: "/replays/rl2_manual_processing"
      }), { status: 202 }));

    await expect(service.shareRawCaptureToDiscord(saved.id, ["teamuk"])).rejects.toThrow("not ready to share yet");
    expect((await store.getReplays())[0].rawCapture).toMatchObject({
      uploadId: "rl2_manual_processing", uploadStatus: "uploaded", processingStatus: "processing", visibility: "private"
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await service.uploadPendingRawCaptures()).toBe(0);

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_manual_processing", status: "ready", stage: "ready", visibility: "private" },
        statusEndpoint: "/api/v2/replays/rl2_manual_processing/status", playerPath: "/replays/rl2_manual_processing"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true, visibility: "unlisted", results: [{ hubId: "teamuk", status: "shared" }]
      }), { status: 200 }));
    const restarted = new RawCaptureService(store, async () => "id-token");
    await expect(restarted.shareRawCaptureToDiscord(saved.id, ["teamuk"])).resolves.toMatchObject({
      replayId: "rl2_manual_processing", status: "shared", sharedHubIds: ["teamuk"], visibility: "unlisted"
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2][0]).toBe("https://www.riftlite.com/api/v2/replays/rl2_manual_processing/status");
    expect(fetchMock.mock.calls[2][1]?.method).toBe("GET");
    expect(fetchMock.mock.calls[3][0]).toBe("https://www.riftlite.com/api/v2/replays/rl2_manual_processing/share-discord");
    expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toMatchObject({ hubIds: ["teamuk"], retryDelivery: true });
    expect((await store.getReplays())[0].rawCapture).toMatchObject({
      processingStatus: "ready", discordShareStatus: "shared", discordSharedHubIds: ["teamuk"],
      webReplayAutoUploadEligible: false, webReplayDiscordShareEligible: false
    });
    expect(await store.getSettings()).toEqual(disabled);
  });

  it("explicitly converts an existing private replay to Unlisted and posts it to the selected hub", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "teamuk", name: "TeamUK", sync: true, role: "member" }]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const canonicalTokenProvider = vi.fn(async () => "canonical-id-token");
    const service = new RawCaptureService(store, canonicalTokenProvider);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_existing_private", status: "uploading", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_existing_private/complete",
        playerPath: "/replays/rl2_existing_private"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_existing_private", status: "ready", visibility: "private" },
        playerPath: "/replays/rl2_existing_private"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        visibility: "unlisted",
        results: [{ hubId: "teamuk", status: "shared" }]
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "MANUAL-SHARE", phase: "in_game", gameNumber: 1 }
    })));
    const manualReplay = oneGameBo1Replay("manual-discord-share", "MANUAL-SHARE");
    await store.saveMatch(manualReplay.matchSnapshot!);
    const saved = await service.finishForReplay(manualReplay);
    expect(saved.rawCapture).toMatchObject({
      visibility: "private",
      uploadId: "rl2_existing_private",
      webReplayDiscordShareEligible: false
    });

    const manualSettings = { ...initialSettings, rawCapture: { ...initialSettings.rawCapture,
      enabled: false, webReplayAutoUploadEnabled: false, webReplayAutoUploadAccountUid: "" } };
    await store.saveSettings(manualSettings);
    await expect(service.shareRawCaptureToDiscord(saved.id, ["teamuk"])).resolves.toMatchObject({
      replayId: "rl2_existing_private",
      visibility: "unlisted",
      status: "shared",
      sharedHubIds: ["teamuk"]
    });

    expect(await store.getSettings()).toEqual(manualSettings);
    await expect(service.shareRawCaptureToDiscord(saved.id, ["not-joined"])).rejects.toThrow("Join the selected private hub");
    const pendingMatch = { ...manualReplay.matchSnapshot!, status: "pending-review" as const };
    await store.saveMatch(pendingMatch);
    await expect(service.shareRawCaptureToDiscord(saved.id, ["teamuk"])).rejects.toThrow("Review and save");
    expect(canonicalTokenProvider).toHaveBeenCalledTimes(2);
    expect(canonicalTokenProvider).toHaveBeenNthCalledWith(1, "account-1");
    expect(canonicalTokenProvider).toHaveBeenNthCalledWith(2, "account-1");
    expect(fetchMock.mock.calls[2][0]).toBe(
      "https://www.riftlite.com/api/v2/replays/rl2_existing_private/share-discord"
    );
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({ hubIds: ["teamuk"] });
    expect(fetchMock.mock.calls.every((call) => call[1]?.headers && new Headers(call[1].headers).get("Authorization") === "Bearer canonical-id-token")).toBe(true);
    expect((await store.getReplays()).find((item) => item.id === saved.id)?.rawCapture).toMatchObject({
      visibility: "unlisted",
      webReplayDiscordShareEligible: false,
      discordShareStatus: "shared",
      discordSharedHubIds: ["teamuk"]
    });
  });

  it("reconciles an existing server replay to the newly requested private visibility", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_existing", status: "uploading", visibility: "public" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/rl2_existing/complete",
        playerPath: "/replays/rl2_existing"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_existing", status: "uploading", visibility: "private" }
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_existing", status: "ready", visibility: "private" },
        playerPath: "/replays/rl2_existing"
      }), { status: 200 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "VISIBILITY", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("visibility-retry", "VISIBILITY"));

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2][0]).toBe("https://www.riftlite.com/api/v2/replays/rl2_existing");
    expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: "PATCH", redirect: "error" });
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({ visibility: "private" });
    expect(saved.rawCapture).toMatchObject({ visibility: "private", uploadStatus: "uploaded" });
  });

  it("stops a first-party upload when the linked account changes after init", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "public"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token-1"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id_token: "id-token-1",
        user_id: "account-1"
      }), { status: 200 }))
      .mockImplementationOnce(async () => {
        await store.saveSettings({
          accountUid: "account-2",
          firebaseRefreshToken: "refresh-token-2"
        });
        return new Response(JSON.stringify({
          replay: { replayId: "rl2_account_race", status: "uploading", visibility: "public" },
          uploadRequired: true,
          upload: { endpoint: "/api/v2/replays/rl2_account_race/raw" },
          completeEndpoint: "/api/v2/replays/rl2_account_race/complete"
        }), { status: 200 });
      });

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ACCOUNT-RACE", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("account-race", "ACCOUNT-RACE"));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "failed",
      processingStatus: "failed"
    });
    expect(saved.rawCapture?.error).toContain("linked RiftLite account changed");
  });

  it("stops an automatic upload when opt-in is disabled after init", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id_token: "id-token",
        user_id: "account-1"
      }), { status: 200 }))
      .mockImplementationOnce(async () => {
        await store.saveSettings({
          rawCapture: {
            ...initialSettings.rawCapture,
            webReplayAutoUploadEnabled: false
          }
        });
        return new Response(JSON.stringify({
          replay: { replayId: "rl2_disabled_race", status: "pending", visibility: "private" },
          uploadRequired: false,
          completeEndpoint: "/api/v2/replays/rl2_disabled_race/complete",
          playerPath: "/replays/rl2_disabled_race"
        }), { status: 200 });
      });

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "DISABLE-RACE", phase: "in_game", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay("disable-race", "DISABLE-RACE"));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "failed",
      uploadId: "rl2_disabled_race",
      statusEndpoint: "https://www.riftlite.com/api/v2/replays/rl2_disabled_race/status",
      webReplayAutoUploadEligible: true,
      webReplayAutoUploadAccountUid: "account-1"
    });
    expect(saved.rawCapture?.error).toContain("automatic upload was disabled");
  });

  it("marks captures over the website gzip limit as too large and never retries them", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "OVERSIZE", phase: "in_game", gameNumber: 1 }
    })));
    for (let index = 0; index < 5; index += 1) {
      await service.appendFrame(atlasFrame(JSON.stringify({
        type: "authoritative_patch_commit",
        payload: randomBytes(1_000_000).toString("base64")
      })));
    }

    const saved = await service.finishForReplay(replay("oversize-replay", "OVERSIZE"));

    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "too-large",
      processingStatus: "failed"
    });
    expect(saved.rawCapture?.compressedBytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a stale unnumbered room separate when Atlas returns to a new Game 1 lobby", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_snapshot", gameInstanceId: "PREVIOUS", sequence: 456,
      snapshot: { roomCode: "PREVIOUS", phase: "in_game", players: [] }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "join_shell", gameInstanceId: "NEW" })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync", gameInstanceId: "NEW", sessionDoc: {
        roomCode: "NEW", previousRoomCode: "PREVIOUS", seriesId: "series-new",
        gameNumber: 1, phase: "lobby", matchFormat: "bo3"
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_snapshot", gameInstanceId: "NEW", sequence: 0,
      snapshot: { roomCode: "NEW", phase: "battlefield_pick", players: [] }
    })));

    const saved = await service.finishForReplay(replay("new-series", "NEW"), { seriesId: "series-new" });
    const payload = JSON.parse(await readFile(saved.rawCapture!.localPath!, "utf8"));
    expect(payload.capture.identity.roomCodes).toEqual(["NEW"]);
    expect(payload.messages.map((message: { raw: string }) => JSON.parse(message.raw).gameInstanceId)).toEqual([
      "NEW", "NEW", "NEW"
    ]);
    const prior = await service.finishForReplay(replay("previous-room", "PREVIOUS"));
    expect(prior.rawCapture?.roomCodes).toEqual(["PREVIOUS"]);
    expect(prior.rawCapture?.messageCount).toBe(1);
  });

  it.each(["active", "restarted", "legacy", "legacy restarted", "partial markers", "conflicting markers", "stale journal", "two played series"] as const)(
    "matches the played Atlas rooms after a manual review from the return lobby (%s)", async mode => {
      const directory = await tempReplayDirectory();
      const store = fakeStore(settings({ enabled: true }, directory));
      let service = new RawCaptureService(store);
      const reviewed = twoGameBo3Replay("returned-to-lobby", "FRESH");
      const startedAt = Date.parse(reviewed.capturedAt);
      const rooms = ["FIRST", "SECOND"];
      const markers = rooms.map((roomCode, index) => ({
        roomCode, gameNumber: index + 1, startedAt: startedAt + index * 60_000
      }));
      for (const marker of markers) {
        await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", sessionDoc: {
          ...marker, previousRoomCode: marker.gameNumber === 2 ? "FIRST" : "",
          matchFormat: "bo3", seriesId: "played-series", phase: "in_game"
        } }), { ts: mode === "stale journal" ? marker.startedAt - 3_600_000 : marker.startedAt }));
      }
      const completedAt = startedAt + 2 * 60_000;
      await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", sessionDoc: {
        roomCode: "FRESH", previousRoomCode: "SECOND", gameNumber: 1, seriesId: "FRESH", phase: "lobby"
      } }), { ts: completedAt }));
      if (mode === "two played series") {
        await service.appendFrame(atlasFrame(JSON.stringify({ type: "authoritative_snapshot", gameInstanceId: "FRESH" }), { ts: completedAt + 1 }));
      }
      const end = reviewed.events[0];
      const hasMarkers = mode !== "legacy" && mode !== "legacy restarted" && mode !== "two played series";
      reviewed.matchSnapshot!.atlasHistoryMarkers = mode === "partial markers" ? markers.slice(1)
        : mode === "conflicting markers" ? [...markers, { ...markers[1], roomCode: "FRESH" }]
        : hasMarkers ? markers : undefined;
      reviewed.events = [
        { ...end, kind: "match-snapshot", payload: { roomCode: "SECOND" } },
        { ...end, capturedAt: new Date(completedAt + 10).toISOString(), payload: {
          reason: "manual-force-review", roomCode: "FRESH", ...(mode !== "two played series" ? { seriesId: "FRESH" } : {})
        } }
      ];
      if (mode === "restarted" || mode === "legacy restarted") {
        const journals = (await readdir(join(directory, "Raw Capture"))).filter(name => name.endsWith(".riftlite-active.jsonl"));
        expect(journals).toHaveLength(2);
        const writer = service as unknown as { closeSessionJournalHandle(id: string): Promise<void> };
        for (const journal of journals) await writer.closeSessionJournalHandle(journal.split(".")[0]);
        service = new RawCaptureService(store);
      }
      const saved = await service.finishForReplay(reviewed);
      if (mode === "two played series" || mode === "stale journal" || mode === "conflicting markers") {
        expect(saved.rawCapture).toBeUndefined();
      } else {
        expect(saved.rawCapture).toMatchObject({ roomCodes: rooms, seriesId: "played-series", messageCount: 2 });
      }
    }
  );

  it("keeps one Atlas BO3 raw session across per-game room code changes", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM1",
      sessionDoc: {
        roomCode: "ROOM1",
        seriesId: "series-abc",
        matchId: "atlas-game-1",
        captureSessionId: "atlas-capture-1",
        phase: "in_game",
        matchFormat: "bo3",
        gameNumber: 1
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_patch_commit",
      gameInstanceId: "ROOM1",
      patch: { operations: [{ op: "log_insert", entries: [{ text: "Game 1 action." }] }] }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM2",
      sessionDoc: {
        roomCode: "ROOM2",
        previousRoomCode: "ROOM1",
        seriesId: "series-abc",
        matchId: "atlas-game-2",
        captureSessionId: "atlas-capture-2",
        phase: "sideboarding",
        matchFormat: "bo3",
        gameNumber: 2
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM3",
      sessionDoc: {
        roomCode: "ROOM3",
        previousRoomCode: "ROOM2",
        seriesId: "series-abc",
        matchId: "atlas-game-3",
        captureSessionId: "atlas-capture-3",
        phase: "in_game",
        matchFormat: "bo3",
        gameNumber: 3
      }
    })));

    const saved = await service.finishForReplay(replay("bo3-replay", "ROOM3"));

    expect(saved.rawCapture?.messageCount).toBe(4);
    expect(saved.rawCapture?.roomCode).toBe("ROOM1");
    expect(saved.rawCapture?.roomCodes).toEqual(["ROOM1", "ROOM2", "ROOM3"]);
    expect(saved.rawCapture?.seriesId).toBe("series-abc");
    expect(saved.rawCapture?.matchIds).toEqual(["atlas-game-1", "atlas-game-2", "atlas-game-3"]);

    const rawPayload = JSON.parse(await readFile(saved.rawCapture!.localPath!, "utf8")) as {
      capture: {
        identity: { roomCode?: string | null; roomCodes?: string[]; seriesId?: string | null };
        lifecycle: {
          boundaries: Array<{ reason: string }>;
          phases: Array<{ phase: string; gameNumber: number | null; source: { fromSeq: number; toSeq: number } }>;
          games: Array<{
            gameNumber: number;
            matchIds: string[];
            source: { fromSeq: number; toSeq: number };
            phases: Array<{ phase: string }>;
          }>;
        };
      };
      messages: Array<{ type?: string | null }>;
    };
    expect(rawPayload.capture.identity.roomCode).toBe("ROOM1");
    expect(rawPayload.capture.identity.roomCodes).toEqual(["ROOM1", "ROOM2", "ROOM3"]);
    expect(rawPayload.capture.identity.seriesId).toBe("series-abc");
    expect(rawPayload.capture.lifecycle.boundaries.map((item) => item.reason)).toContain("room-code-change:ROOM1->ROOM2");
    expect(rawPayload.capture.lifecycle.boundaries.map((item) => item.reason)).toContain("room-code-change:ROOM2->ROOM3");
    expect(rawPayload.capture.lifecycle.phases).toEqual([
      expect.objectContaining({ phase: "in_game", gameNumber: 1, source: { fromSeq: 0, toSeq: 1 } }),
      expect.objectContaining({ phase: "sideboarding", gameNumber: 2, source: { fromSeq: 2, toSeq: 2 } }),
      expect.objectContaining({ phase: "in_game", gameNumber: 3, source: { fromSeq: 3, toSeq: 3 } })
    ]);
    expect(rawPayload.capture.lifecycle.games.map((game) => ({
      gameNumber: game.gameNumber,
      matchIds: game.matchIds,
      source: game.source,
      phases: game.phases.map((phase) => phase.phase)
    }))).toEqual([
      { gameNumber: 1, matchIds: ["atlas-game-1"], source: { fromSeq: 0, toSeq: 1 }, phases: ["in_game"] },
      { gameNumber: 2, matchIds: ["atlas-game-2"], source: { fromSeq: 2, toSeq: 2 }, phases: ["sideboarding"] },
      { gameNumber: 3, matchIds: ["atlas-game-3"], source: { fromSeq: 3, toSeq: 3 }, phases: ["in_game"] }
    ]);
    expect(rawPayload.messages).toHaveLength(4);
  });

  it("merges identity-free BO3 prelude frames when authoritative series identity arrives", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM1",
      sessionDoc: {
        roomCode: "ROOM1",
        seriesId: "series-continuation",
        matchFormat: "bo3",
        phase: "in_game",
        gameNumber: 1
      }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_leave", gameInstanceId: "ROOM1" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "search", playMode: "constructed" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "searching", roomCode: "ROOM2" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched", roomCode: "ROOM2", matchFormat: "bo3" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "join_shell", gameInstanceId: "ROOM2" })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "ROOM2",
      sessionDoc: {
        roomCode: "ROOM2",
        seriesId: "series-continuation",
        matchFormat: "bo3",
        phase: "sideboarding",
        gameNumber: 2
      }
    })));

    const saved = await service.finishForReplay(
      replay("bo3-prelude", "ROOM2"),
      { seriesId: "series-continuation" }
    );
    const payload = await service.getRawCapturePayload(saved.id) as {
      capture: { identity: { roomCodes: string[] }; lifecycle: { boundaries: Array<{ reason: string }> } };
      messages: Array<{ type: string }>;
    };

    expect(payload.messages.map((frame) => frame.type)).toEqual([
      "room_shell_sync",
      "room_shell_leave",
      "search",
      "searching",
      "matched",
      "join_shell",
      "room_shell_sync"
    ]);
    expect(payload.capture.identity.roomCodes).toEqual(["ROOM1", "ROOM2"]);
    expect(payload.capture.lifecycle.boundaries.map((item) => item.reason)).toContain(
      "room-code-change:ROOM1->ROOM2"
    );
    expect(await service.getStatus()).toMatchObject({ active: false });
  });

  it("starts identity-free matchmaking frames in a new capture instead of the prior match", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "OLD",
      sessionDoc: { roomCode: "OLD", seriesId: "series-old", matchFormat: "bo1", phase: "in_game", gameNumber: 1 }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_leave", gameInstanceId: "OLD" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "search", playMode: "constructed" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "searching", roomCode: "NEW" })));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched", roomCode: "NEW", matchFormat: "bo1" })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "NEW",
      sessionDoc: { roomCode: "NEW", seriesId: "series-new", matchFormat: "bo1", phase: "in_game", gameNumber: 1 }
    })));

    const savedOld = await service.finishForReplay(replay("old-replay", "OLD"), { seriesId: "series-old" });
    const oldPayload = await service.getRawCapturePayload(savedOld.id) as { messages: Array<{ type: string }> };
    expect(oldPayload.messages.map((frame) => frame.type)).toEqual(["room_shell_sync", "room_shell_leave"]);

    const savedNew = await service.finishForReplay(replay("new-replay", "NEW"), { seriesId: "series-new" });
    const newPayload = await service.getRawCapturePayload(savedNew.id) as { messages: Array<{ type: string }> };
    expect(newPayload.messages.map((frame) => frame.type)).toEqual([
      "search",
      "searching",
      "matched",
      "room_shell_sync"
    ]);
  });

  it("uniquely attaches an identity-free current-protocol session by its match time window", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    const startedAt = Date.parse("2026-07-10T14:44:18.133Z");
    const completedAt = Date.parse("2026-07-10T15:03:31.286Z");

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "search" }), { ts: startedAt - 20_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "searching" }), { ts: startedAt - 5_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched" }), { ts: startedAt + 1_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_patch_commit",
      patch: { operations: [] }
    }), { ts: completedAt - 10_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_snapshot",
      snapshot: { turn: 12 }
    }), { ts: completedAt - 1_000 }));

    const saved = await service.finishCapture({
      platform: "atlas",
      localMatchId: "local-current-protocol-match",
      localReplayId: "identity-free-current-protocol",
      capturedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString()
    }, {
      ...replay("identity-free-current-protocol", ""),
      matchId: "local-current-protocol-match",
      capturedAt: new Date(startedAt).toISOString()
    });

    expect(saved?.rawCapture).toMatchObject({
      messageCount: 5,
      uploadStatus: "not-uploaded"
    });
    expect(saved?.rawCapture?.roomCode).toBeUndefined();
    const payload = await service.getRawCapturePayload("identity-free-current-protocol") as {
      messages: Array<{ type: string }>;
    };
    expect(payload.messages.map((frame) => frame.type)).toEqual([
      "search",
      "searching",
      "matched",
      "authoritative_patch_commit",
      "authoritative_snapshot"
    ]);
    expect(await service.getStatus()).toMatchObject({ active: false });
  });

  it("attaches the unique room-backed Atlas session when DOM finish evidence has no remote identity", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    const startedAt = Date.parse("2026-07-10T17:22:00.000Z");
    const completedAt = Date.parse("2026-07-10T17:37:00.000Z");

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "search" }), { ts: startedAt - 20_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "matched",
      roomCode: "BLD4G",
      matchFormat: "bo1"
    }), { ts: startedAt - 5_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      gameInstanceId: "BLD4G",
      sessionDoc: { roomCode: "BLD4G", phase: "in_game", gameNumber: 1 }
    }), { ts: startedAt + 1_000 }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_patch_commit",
      patch: { operations: [] }
    }), { ts: completedAt - 1_000 }));

    const saved = await service.finishCapture({
      platform: "atlas",
      localMatchId: "local-akali-mirror",
      localReplayId: "akali-mirror-replay",
      capturedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString()
    }, {
      ...replay("akali-mirror-replay", ""),
      matchId: "local-akali-mirror",
      capturedAt: new Date(startedAt).toISOString()
    });

    expect(saved?.rawCapture).toMatchObject({
      roomCode: "BLD4G",
      messageCount: 4,
      uploadStatus: "not-uploaded"
    });
    const payload = await service.getRawCapturePayload("akali-mirror-replay") as {
      messages: Array<{ type: string }>;
    };
    expect(payload.messages.map((frame) => frame.type)).toEqual([
      "search",
      "matched",
      "room_shell_sync",
      "authoritative_patch_commit"
    ]);
    expect(await service.getStatus()).toMatchObject({ active: false, lastError: undefined });
  });

  it.each(["unique", "overlapping", "late fragment"])("checks active and recovered games together for an identity-free finish (%s)", async scenario => {
    const startedAt = Date.parse("2026-09-20T10:00:00.000Z");
    const completedAt = startedAt + 15 * 60_000;
    const { service, store } = await recoveredManifestHarness([{ type: "authoritative_snapshot" }], {
      firstSeenAt: new Date(scenario === "late fragment" ? completedAt - 30_000 : startedAt).toISOString(),
      lastSeenAt: new Date(completedAt).toISOString(),
      roomCode: "RECOVERED", webReplayAutoUploadEligible: false
    }, { recoveryDisposition: "replay" });
    if (scenario === "overlapping") {
      await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched", roomCode: "OTHER" }), { ts: startedAt }));
      await service.appendFrame(atlasFrame(JSON.stringify({ type: "authoritative_snapshot" }), { ts: completedAt }));
    }
    const record = { ...replay("late-review", ""), capturedAt: new Date(startedAt).toISOString() };
    const saved = await service.finishForReplay(record, { completedAt: new Date(completedAt).toISOString() });
    if (scenario !== "unique") {
      expect(saved.rawCapture).toBeUndefined();
      expect(await store.getReplays()).toEqual([]);
      expect((await service.getStatus()).active).toBe(scenario === "overlapping");
    } else {
      expect(saved.rawCapture?.captureSessionId).toBe("older-recovery");
      expect((await service.getStatus()).lastError).toBeUndefined();
    }
  });

  it("refuses an ambiguous temporal match between two room-backed sessions", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    const startedAt = Date.parse("2026-07-10T16:00:00.000Z");
    const completedAt = Date.parse("2026-07-10T16:20:00.000Z");

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched", roomCode: "ROOM-A" }), {
      ts: startedAt + 1_000,
      requestUrl: "wss://riftatlas.example/session-a",
      socketId: "session-a"
    }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "authoritative_snapshot" }), {
      ts: completedAt - 1_000,
      requestUrl: "wss://riftatlas.example/session-a",
      socketId: "session-a"
    }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched", roomCode: "ROOM-B" }), {
      ts: startedAt + 2_000,
      requestUrl: "wss://riftatlas.example/session-b",
      socketId: "session-b"
    }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "authoritative_snapshot" }), {
      ts: completedAt - 2_000,
      requestUrl: "wss://riftatlas.example/session-b",
      socketId: "session-b"
    }));

    const saved = await service.finishCapture({
      platform: "atlas",
      localMatchId: "ambiguous-local-match",
      capturedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString()
    }, {
      ...replay("ambiguous-temporal-replay", ""),
      matchId: "ambiguous-local-match",
      capturedAt: new Date(startedAt).toISOString()
    });

    expect(saved?.rawCapture).toBeUndefined();
    expect(await service.getStatus()).toMatchObject({
      active: true,
      lastError: "RiftLite couldn’t identify a single Atlas recording for Ahri vs Vex. Any available recordings have been kept."
    });
  });

  it("refuses a stale room-backed session outside the final match window", async () => {
    const replayDirectory = await tempReplayDirectory();
    const service = new RawCaptureService(fakeStore(settings({ enabled: true }, replayDirectory)));
    const startedAt = Date.parse("2026-07-10T18:00:00.000Z");
    const completedAt = Date.parse("2026-07-10T18:20:00.000Z");

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "matched", roomCode: "STALE" }), {
      ts: startedAt - 30 * 60_000
    }));
    await service.appendFrame(atlasFrame(JSON.stringify({ type: "authoritative_snapshot" }), {
      ts: startedAt - 20 * 60_000
    }));

    const saved = await service.finishCapture({
      platform: "atlas",
      localMatchId: "stale-local-match",
      capturedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString()
    }, {
      ...replay("stale-temporal-replay", ""),
      matchId: "stale-local-match",
      capturedAt: new Date(startedAt).toISOString()
    });

    expect(saved?.rawCapture).toBeUndefined();
    expect(await service.getStatus()).toMatchObject({ active: true, messageCount: 2 });
  });

  it("does not reparent an earlier persisted capture from a stale repeated room code", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);
    const firstStartedAt = Date.parse("2026-08-05T17:05:00.000Z");
    const firstCompletedAt = Date.parse("2026-08-05T17:43:00.000Z");
    const firstReplay: ReplayRecord = {
      ...replay("first-room-owner", "REUSED"),
      matchId: "first-room-owner-match",
      capturedAt: new Date(firstStartedAt).toISOString(),
      title: "Leona vs Jax",
      events: [{
        id: "first-room-owner-end",
        platform: "atlas",
        kind: "match-end",
        capturedAt: new Date(firstCompletedAt).toISOString(),
        url: "https://riftatlas.example/game",
        payload: { roomCode: "REUSED" }
      }]
    };
    await store.saveReplay(firstReplay);
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "REUSED", phase: "in_game", gameNumber: 1 }
    }), { ts: firstStartedAt }));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_snapshot",
      roomCode: "REUSED"
    }), { ts: firstCompletedAt - 1_000 }));

    const firstSaved = await service.finishForReplay(firstReplay);
    expect(firstSaved.rawCapture?.captureSessionId).toBeTruthy();

    const secondStartedAt = Date.parse("2026-08-05T17:49:00.000Z");
    const secondCompletedAt = Date.parse("2026-08-05T18:06:00.000Z");
    const secondReplay: ReplayRecord = {
      ...replay("later-stale-room", "REUSED"),
      matchId: "later-stale-room-match",
      capturedAt: new Date(secondStartedAt).toISOString(),
      title: "Darius vs Lillia",
      events: [{
        id: "later-stale-room-end",
        platform: "atlas",
        kind: "match-end",
        capturedAt: new Date(secondCompletedAt).toISOString(),
        url: "https://riftatlas.example/game",
        payload: { roomCode: "REUSED" }
      }]
    };
    await store.saveReplay(secondReplay);

    const secondSaved = await service.finishForReplay(secondReplay);

    expect(secondSaved.rawCapture).toBeUndefined();
    const staleIdentifiers = await service.finishForReplay(secondReplay, {
      captureSessionId: firstSaved.rawCapture!.captureSessionId, matchId: firstReplay.matchId, replayId: firstReplay.id
    });
    expect(staleIdentifiers.rawCapture).toBeUndefined();
    expect((await store.getReplays()).find((candidate) => candidate.id === secondReplay.id)?.rawCapture)
      .toBeUndefined();
    expect((await store.getReplays()).find((candidate) => candidate.id === firstReplay.id)?.rawCapture?.captureSessionId)
      .toBe(firstSaved.rawCapture?.captureSessionId);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    const indexName = (await readdir(rawDirectory)).find((name) => name.endsWith(".riftlite-index.json"));
    const manifest = JSON.parse(await readFile(join(rawDirectory, indexName!), "utf8")) as {
      localReplayId?: string;
      localMatchId?: string;
      title?: string;
    };
    expect(manifest).toMatchObject({
      localReplayId: firstReplay.id,
      localMatchId: firstReplay.matchId,
      title: firstReplay.title
    });
  });

  it("finalizes raw capture without a video replay and attaches its persistent index later", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: {
        roomCode: "RAW-ONLY",
        seriesId: "series-raw-only",
        matchId: "atlas-game-raw-only",
        phase: "in_game",
        gameNumber: 1
      }
    })));

    const finalized = await service.finishCapture({
      platform: "atlas",
      seriesId: "series-raw-only",
      matchId: "atlas-game-raw-only",
      localMatchId: "local-match-raw-only",
      title: "Raw only match",
      match: {
        format: "bo1",
        result: "win",
        score: { perspective: 1, opponent: 0 },
        games: [{ gameNumber: 1, result: "win", perspectivePoints: 8, opponentPoints: 5 }]
      }
    });

    expect(finalized).toBeNull();
    expect(await store.getReplays()).toEqual([]);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    const rawFiles = await readdir(rawDirectory);
    expect(rawFiles.some((name) => name.endsWith(".riftlite-index.json"))).toBe(true);
    const rawPayloadPath = join(rawDirectory, rawFiles.find((name) => (
      name.endsWith(".json") && !name.endsWith(".riftlite-index.json")
    ))!);
    const rawPayload = JSON.parse(await readFile(rawPayloadPath, "utf8")) as {
      capture: { match?: unknown };
    };
    expect(rawPayload.capture.match).toEqual({
      format: "bo1",
      result: "win",
      score: { perspective: 1, opponent: 0 },
      games: [{ gameNumber: 1, result: "win", perspectivePoints: 8, opponentPoints: 5 }]
    });

    const attached = await service.finishForReplay({
      ...replay("replay-raw-only", "RAW-ONLY"),
      matchId: "local-match-raw-only"
    }, { seriesId: "series-raw-only" });

    expect(attached.rawCapture).toMatchObject({
      captureSessionId: expect.any(String),
      seriesId: "series-raw-only",
      matchIds: ["atlas-game-raw-only"],
      uploadStatus: "not-uploaded"
    });
    expect(await store.getReplays()).toHaveLength(1);
  });

  it("patches raw-capture metadata without overwriting a concurrently attached video", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: {
        roomCode: "VIDEO-RACE",
        seriesId: "series-video-race",
        phase: "in_game",
        gameNumber: 1
      }
    })));

    const staleReplay = replay("replay-video-race", "VIDEO-RACE");
    const attachedVideo: ReplayVideoAsset = {
      path: "video-race.webm",
      url: "file:///video-race.webm",
      filename: "video-race.webm",
      directory: ".",
      mimeType: "video/webm",
      source: "game-frame-direct",
      platform: "atlas",
      startedAt: "2026-06-29T10:00:00.000Z",
      endedAt: "2026-06-29T10:01:00.000Z",
      durationMs: 60_000,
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
    await store.saveReplay(staleReplay);
    await store.saveReplay({ ...staleReplay, video: attachedVideo });

    const finalized = await service.finishForReplay(staleReplay, { seriesId: "series-video-race" });
    const persisted = (await store.getReplays()).find((item) => item.id === staleReplay.id);

    expect(finalized.video?.path).toBe(attachedVideo.path);
    expect(finalized.rawCapture?.captureSessionId).toBeTruthy();
    expect(persisted?.video?.path).toBe(attachedVideo.path);
    expect(persisted?.rawCapture?.uploadStatus).toBe("not-uploaded");
  });

  it("does not backfill match metadata into an artifact that is already uploaded", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: {
        roomCode: "IMMUTABLE",
        seriesId: "series-immutable",
        phase: "in_game",
        gameNumber: 1
      }
    })));
    await service.finishCapture({
      platform: "atlas",
      seriesId: "series-immutable",
      localMatchId: "match-1",
      title: "Already uploaded"
    });

    const rawDirectory = join(replayDirectory, "Raw Capture");
    const files = await readdir(rawDirectory);
    const rawPath = join(rawDirectory, files.find((name) => (
      name.endsWith(".json") && !name.endsWith(".riftlite-index.json")
    ))!);
    const indexPath = `${rawPath}.riftlite-index.json`;
    const before = await readFile(rawPath, "utf8");
    const manifest = JSON.parse(await readFile(indexPath, "utf8")) as {
      metadata: Record<string, unknown>;
    };
    manifest.metadata.uploadStatus = "uploaded";
    manifest.metadata.processingStatus = "ready";
    await writeFile(indexPath, JSON.stringify(manifest), "utf8");

    const attached = await service.finishForReplay(
      twoGameBo3Replay("immutable-replay", "IMMUTABLE"),
      { seriesId: "series-immutable" }
    );

    expect(attached.rawCapture?.uploadStatus).toBe("uploaded");
    expect(await readFile(rawPath, "utf8")).toBe(before);
    const payload = JSON.parse(before) as { capture: { match?: unknown } };
    expect(payload.capture.match).toBeUndefined();
    const updatedManifest = JSON.parse(await readFile(indexPath, "utf8")) as { match?: unknown };
    expect(updatedManifest.match).toBeUndefined();
  });

  it("retains the live session when atomic persistence fails and can retry safely", async () => {
    const replayDirectory = await tempReplayDirectory();
    const blockedReplayDirectory = join(replayDirectory, "not-a-directory");
    await writeFile(blockedReplayDirectory, "blocked", "utf8");
    const store = fakeStore(settings({ enabled: true }, blockedReplayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "RETRY", seriesId: "series-retry", phase: "in_game", gameNumber: 1 }
    })));
    await expect(service.finishForReplay(replay("retry-persist", "RETRY"), { seriesId: "series-retry" }))
      .rejects.toThrow();
    expect(await service.getStatus()).toMatchObject({ active: true, messageCount: 1 });

    const validReplayDirectory = join(replayDirectory, "valid");
    await store.saveSettings({ replayDirectory: validReplayDirectory });
    const saved = await service.finishForReplay(
      replay("retry-persist", "RETRY"),
      { seriesId: "series-retry" }
    );
    expect(saved.rawCapture?.localPath).toContain(validReplayDirectory);
    const files = await readdir(join(validReplayDirectory, "Raw Capture"));
    expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(await service.getStatus()).toMatchObject({ active: false });
  });

  it("keeps captures bound to their match across delayed and out-of-order replay finalization", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ROOM-A", matchId: "atlas-match-a", phase: "in_game", gameNumber: 1 }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_patch_commit",
      roomCode: "ROOM-A",
      matchId: "atlas-match-a",
      patch: { label: "A-only" }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ROOM-B", matchId: "atlas-match-b", phase: "in_game", gameNumber: 1 }
    })));
    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "authoritative_patch_commit",
      roomCode: "ROOM-B",
      matchId: "atlas-match-b",
      patch: { label: "B-only" }
    })));

    const unrelated = await service.finishForReplay(replay("unrelated", "ROOM-X"));
    expect(unrelated.rawCapture).toBeUndefined();

    const savedA = await service.finishForReplay(
      replay("delayed-a", ""),
      { matchId: "atlas-match-a" }
    );
    expect(savedA.rawCapture).toMatchObject({ roomCode: "ROOM-A", messageCount: 2 });
    expect(await service.getStatus()).toMatchObject({ active: true, messageCount: 2 });

    const payloadA = await service.getRawCapturePayload(savedA.id) as {
      capture: { identity: { matchId?: string | null } };
      messages: Array<{ raw: string }>;
    };
    expect(payloadA.capture.identity.matchId).toBe("atlas-match-a");
    expect(payloadA.messages.every((frame) => frame.raw.includes("ROOM-A"))).toBe(true);
    expect(payloadA.messages.some((frame) => frame.raw.includes("ROOM-B"))).toBe(false);

    const savedB = await service.finishForReplay(
      replay("delayed-b", ""),
      { matchId: "atlas-match-b" }
    );
    expect(savedB.rawCapture).toMatchObject({ roomCode: "ROOM-B", messageCount: 2 });
    expect(await service.getStatus()).toMatchObject({ active: false, messageCount: 0 });

    const payloadB = await service.getRawCapturePayload(savedB.id) as {
      messages: Array<{ raw: string }>;
    };
    expect(payloadB.messages.every((frame) => frame.raw.includes("ROOM-B"))).toBe(true);
    expect(payloadB.messages.some((frame) => frame.raw.includes("ROOM-A"))).toBe(false);
  });

  it("marks manual upload as not uploaded when the API key is missing", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true, uploadEnabled: true }, replayDirectory));
    const service = new RawCaptureService(store);

    await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", roomCode: "ABCDE" })));
    const saved = await service.finishForReplay(replay());
    const uploaded = await service.uploadRawCapture(saved.id);

    expect(uploaded?.rawCapture?.uploadStatus).toBe("not-uploaded");
    expect(uploaded?.rawCapture?.error).toBe("RiftReplay API key is missing.");
  });

  it("uploads the RiftReplay payload as gzip with the expected headers", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true, uploadEnabled: true, apiKey: "rr-secret" }, replayDirectory));
    const service = new RawCaptureService(store);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      replayId: "rp_123",
      url: "https://test.riftreplay.com/rl/rp_123"
    }), { status: 201 }));

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "ABCDE", phase: "lobby", gameNumber: 1 }
    })));
    const saved = await service.finishForReplay(replay());

    expect(saved.rawCapture?.uploadStatus).toBe("uploaded");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0];
    expect(init?.headers).toMatchObject({
      "Authorization": "Bearer rr-secret",
      "Content-Type": "application/json",
      "Content-Encoding": "gzip"
    });
    const body = init?.body;
    expect(body).toBeInstanceOf(Buffer);
    const payload = JSON.parse(gunzipSync(body as Buffer).toString("utf8")) as { schema: string; messages: unknown[] };
    expect(payload.schema).toBe("riftreplay-raw-capture");
    expect(payload.messages.length).toBe(1);

    fetchMock.mockRestore();
  });

  it("retries pending RiftReplay uploads for saved raw sidecars", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true, uploadEnabled: true, apiKey: "rr-secret" }, replayDirectory));
    const service = new RawCaptureService(store);
    const rawPath = join(replayDirectory, "pending-sidecar.json");
    await writeFile(rawPath, JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      capture: {
        captureSessionId: "pending-capture",
        identity: { roomCode: "PEND1", firstSeenAt: 1781360000000, lastSeenAt: 1781360001000 },
        lifecycle: { lastPhase: "in_game", lastGameNumber: 1, boundaries: [] }
      },
      messages: [atlasFrame(JSON.stringify({ type: "room_shell_sync", roomCode: "PEND1" })).frame],
      meta: { visibility: "private" }
    }), "utf8");
    await store.saveReplay({
      ...replay("pending-replay"),
      rawCapture: {
        provider: "riftreplay",
        captureSessionId: "pending-capture",
        messageCount: 1,
        firstSeenAt: 1781360000000,
        lastSeenAt: 1781360001000,
        roomCode: "PEND1",
        uploadStatus: "not-uploaded",
        localPath: rawPath,
        visibility: "private"
      }
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      replayId: "rp_pending",
      url: "https://test.riftreplay.com/rl/rp_pending"
    }), { status: 201 }));

    const uploaded = await service.uploadPendingRawCaptures();
    const saved = (await store.getReplays()).find((item) => item.id === "pending-replay");

    expect(uploaded).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(saved?.rawCapture?.uploadStatus).toBe("uploaded");
    expect(saved?.rawCapture?.uploadUrl).toBe("https://test.riftreplay.com/rl/rp_pending");

    fetchMock.mockRestore();
  });

  it("does not auto-migrate legacy replay or orphan sidecars with undefined eligibility", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const replayRawPath = join(rawDirectory, "legacy-replay-sidecar.json");
    const orphanRawPath = join(rawDirectory, "legacy-orphan-sidecar.json");
    const rawPayload = JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      capture: {
        captureSessionId: "legacy-capture",
        identity: { roomCode: "LEGACY", firstSeenAt: 1781360000000, lastSeenAt: 1781360001000 },
        lifecycle: { lastPhase: "in_game", lastGameNumber: 1, boundaries: [] }
      },
      messages: []
    });
    await writeFile(replayRawPath, rawPayload, "utf8");
    await writeFile(orphanRawPath, rawPayload, "utf8");
    await store.saveReplay({
      ...replay("legacy-undefined-replay", "LEGACY"),
      rawCapture: {
        provider: "riftreplay",
        captureSessionId: "legacy-replay-capture",
        messageCount: 1,
        firstSeenAt: 1781360000000,
        lastSeenAt: 1781360001000,
        roomCode: "LEGACY",
        uploadStatus: "not-uploaded",
        localPath: replayRawPath,
        visibility: "public"
      }
    });
    const orphanIndexPath = `${orphanRawPath}.riftlite-index.json`;
    await writeFile(orphanIndexPath, JSON.stringify({
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: "2026-07-01T00:00:00.000Z",
      platform: "atlas",
      localPath: orphanRawPath,
      indexPath: orphanIndexPath,
      identity: {
        platform: "atlas",
        captureSessionId: "legacy-orphan-capture",
        capturedAt: "2026-07-01T00:00:00.000Z"
      },
      metadata: {
        provider: "riftreplay",
        captureSessionId: "legacy-orphan-capture",
        messageCount: 1,
        firstSeenAt: 1781360000000,
        lastSeenAt: 1781360001000,
        uploadStatus: "not-uploaded",
        localPath: orphanRawPath,
        visibility: "public"
      }
    }), "utf8");
    const fetchMock = vi.spyOn(globalThis, "fetch");

    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await store.getReplays())[0].rawCapture?.uploadStatus).toBe("not-uploaded");
  });

  it("applies the automatic retry cooldown to eligible orphan manifests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T14:00:00.000Z"));
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    await store.saveMatch(oneGameBo1Replay("cooldown-parent", "COOLDOWN").matchSnapshot!);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const rawPath = join(rawDirectory, "cooldown-orphan.json");
    const indexPath = `${rawPath}.riftlite-index.json`;
    await writeFile(rawPath, JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      messages: []
    }), "utf8");
    await writeFile(indexPath, JSON.stringify({
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: "2026-07-10T14:00:00.000Z",
      platform: "atlas",
      localPath: rawPath,
      indexPath,
      localMatchId: "match-1",
      identity: {
        platform: "atlas",
        captureSessionId: "cooldown-orphan-capture",
        localMatchId: "match-1",
        capturedAt: "2026-07-10T13:30:00.000Z"
      },
      metadata: {
        provider: "riftlite-v2",
        captureSessionId: "cooldown-orphan-capture",
        messageCount: 1,
        firstSeenAt: Date.parse("2026-07-10T13:30:00.000Z"),
        lastSeenAt: Date.parse("2026-07-10T13:55:00.000Z"),
        uploadStatus: "failed",
        processingStatus: "failed",
        localPath: rawPath,
        visibility: "private",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1",
        lastUploadAttemptAt: "2026-07-10T14:00:00.000Z"
      }
    }), "utf8");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "cooldown_orphan", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/cooldown_orphan/complete",
        playerPath: "/replays/cooldown_orphan"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "cooldown_orphan", status: "ready", visibility: "private" },
        playerPath: "/replays/cooldown_orphan"
      }), { status: 200 }));

    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-07-10T14:02:00.000Z"));
    expect(await service.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries publication association failures from an uploaded orphan without downgrading its upload", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const parent = oneGameBo1Replay("published-orphan-parent", "PUBLISHED").matchSnapshot!;
    await store.saveMatch(parent);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const rawPath = join(rawDirectory, "published-orphan.json");
    const indexPath = `${rawPath}.riftlite-index.json`;
    await writeFile(rawPath, JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      messages: []
    }), "utf8");
    await writeFile(indexPath, JSON.stringify({
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: "2026-07-10T14:00:00.000Z",
      platform: "atlas",
      localPath: rawPath,
      indexPath,
      localMatchId: parent.id,
      identity: {
        platform: "atlas",
        captureSessionId: "published-orphan-capture",
        localMatchId: parent.id,
        capturedAt: parent.capturedAt
      },
      metadata: {
        provider: "riftlite-v2",
        captureSessionId: "published-orphan-capture",
        messageCount: 1,
        uploadStatus: "uploaded",
        uploadId: "rl2_published_orphan",
        uploadUrl: "https://www.riftlite.com/replays/rl2_published_orphan",
        uploadedAt: "2026-07-10T14:00:00.000Z",
        processingStatus: "ready",
        localPath: rawPath,
        visibility: "private",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1"
      }
    }), "utf8");
    const published = vi.fn()
      .mockRejectedValueOnce(new Error("temporary local association failure"))
      .mockImplementationOnce(async (matchId: string, replayId: string, expectedAccountUid: string) => {
        expect(expectedAccountUid).toBe("account-1");
        const match = (await store.getMatches()).find((candidate) => candidate.id === matchId)!;
        await store.saveMatch({
          ...match,
          webReplayId: replayId,
          webReplayAccountUid: "account-1"
        });
      });
    const service = new RawCaptureService(store, async () => "id-token", published);
    const fetchMock = vi.spyOn(globalThis, "fetch");

    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(published).toHaveBeenCalledOnce();
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(published).toHaveBeenCalledTimes(2);
    expect(await service.uploadPendingRawCaptures()).toBe(0);
    expect(published).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    const manifest = JSON.parse(await readFile(indexPath, "utf8")) as {
      metadata: { uploadStatus: string; processingStatus?: string };
    };
    expect(manifest.metadata).toMatchObject({ uploadStatus: "uploaded", processingStatus: "ready" });
  });

  it.each(["soft-delete", "purge"] as const)(
    "does not recover an orphan manifest after its named replay is %s even while the match remains active",
    async (removal) => {
      const replayDirectory = await tempReplayDirectory();
      const store = fakeStore({
        ...settings({
          enabled: true,
          webReplayAutoUploadEnabled: true,
          webReplayAutoUploadAccountUid: "account-1",
          visibility: "private"
        }, replayDirectory),
        accountUid: "account-1",
        firebaseRefreshToken: "refresh-token"
      } as UserSettings);
      const parentReplay = oneGameBo1Replay(`removed-parent-${removal}`, "REMOVED");
      await store.saveMatch(parentReplay.matchSnapshot!);
      const rawDirectory = join(replayDirectory, "Raw Capture");
      await mkdir(rawDirectory, { recursive: true });
      const rawPath = join(rawDirectory, `removed-parent-${removal}.json`);
      const indexPath = `${rawPath}.riftlite-index.json`;
      const captureSessionId = `removed-parent-${removal}-capture`;
      await writeFile(rawPath, JSON.stringify({
        schema: "riftreplay-raw-capture",
        version: 1,
        messages: []
      }), "utf8");
      await writeFile(indexPath, JSON.stringify({
        schema: "riftlite-raw-capture-index",
        version: 1,
        updatedAt: "2026-07-10T13:00:00.000Z",
        platform: "atlas",
        localPath: rawPath,
        indexPath,
        localReplayId: parentReplay.id,
        localMatchId: parentReplay.matchId,
        identity: {
          platform: "atlas",
          captureSessionId,
          localReplayId: parentReplay.id,
          localMatchId: parentReplay.matchId,
          capturedAt: parentReplay.capturedAt
        },
        metadata: {
          provider: "riftlite-v2",
          captureSessionId,
          messageCount: 1,
          uploadStatus: "not-uploaded",
          processingStatus: "pending",
          localPath: rawPath,
          indexPath,
          visibility: "private",
          webReplayAutoUploadEligible: true,
          webReplayAutoUploadAccountUid: "account-1"
        }
      }), "utf8");
      await store.saveReplay({
        ...parentReplay,
        rawCapture: {
          provider: "riftlite-v2",
          captureSessionId,
          messageCount: 1,
          uploadStatus: "not-uploaded",
          localPath: rawPath,
          indexPath,
          visibility: "private",
          webReplayAutoUploadEligible: true,
          webReplayAutoUploadAccountUid: "account-1"
        }
      });
      if (removal === "soft-delete") {
        await store.deleteReplay(parentReplay.id);
      } else {
        await store.purgeReplay(parentReplay.id);
      }
      const fetchMock = vi.spyOn(globalThis, "fetch");
      const published = vi.fn();
      const service = new RawCaptureService(store, async () => "id-token", published);

      expect(await service.uploadPendingRawCaptures()).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(published).not.toHaveBeenCalled();
    }
  );

  it("stops an in-flight automatic upload before Discord sharing when the replay is deleted", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Hub One", sync: true, role: "member" }]
    } as UserSettings);
    const parentReplay = oneGameBo1Replay("deleted-in-flight", "INFLIGHT");
    await store.saveMatch(parentReplay.matchSnapshot!);
    const rawDirectory = join(replayDirectory, "Raw Capture");
    await mkdir(rawDirectory, { recursive: true });
    const rawPath = join(rawDirectory, "deleted-in-flight.json");
    await writeFile(rawPath, JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      capture: {
        captureSessionId: "deleted-in-flight-capture",
        identity: {
          roomCode: "INFLIGHT",
          firstSeenAt: Date.parse(parentReplay.capturedAt),
          lastSeenAt: Date.parse(parentReplay.capturedAt) + 1_000
        },
        lifecycle: {
          lastPhase: "lobby",
          lastGameNumber: 1,
          boundaries: [],
          phases: [],
          games: []
        }
      },
      messages: []
    }), "utf8");
    const saved = await store.saveReplay({
      ...parentReplay,
      rawCapture: {
        provider: "riftlite-v2",
        captureSessionId: "deleted-in-flight-capture",
        messageCount: 1,
        uploadStatus: "not-uploaded",
        localPath: rawPath,
        visibility: "unlisted",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEligible: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        discordShareStatus: "pending"
      }
    });
    let resolveComplete!: (response: Response) => void;
    const completeGate = new Promise<Response>((resolve) => {
      resolveComplete = resolve;
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_deleted_in_flight", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_deleted_in_flight/raw" },
        completeEndpoint: "/api/v2/replays/rl2_deleted_in_flight/complete",
        playerPath: "/replays/rl2_deleted_in_flight"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementationOnce(() => completeGate);
    const service = new RawCaptureService(store, async () => "id-token");

    const uploading = service.uploadRawCaptureToRiftLite(saved.id, "unlisted", { automatic: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await store.deleteReplay(saved.id);
    resolveComplete(new Response(JSON.stringify({
      replay: { replayId: "rl2_deleted_in_flight", status: "ready", visibility: "unlisted" },
      playerPath: "/replays/rl2_deleted_in_flight"
    }), { status: 200 }));

    await expect(uploading).rejects.toThrow("removed while its Web Replay operation was running");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("share-discord"))).toBe(false);
    expect((await store.getReplays()).some((candidate) => candidate.id === saved.id)).toBe(false);
    expect((await store.getDeletedReplays()).find((candidate) => candidate.id === saved.id)?.rawCapture?.uploadStatus)
      .toBe("not-uploaded");
  });

  it("keeps a completed automatic upload ready without posting when Discord consent is revoked in flight", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Hub One", sync: true, role: "member" }]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    let resolveComplete!: (response: Response) => void;
    const completeGate = new Promise<Response>((resolve) => {
      resolveComplete = resolve;
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_consent_revoked", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_consent_revoked/raw" },
        completeEndpoint: "/api/v2/replays/rl2_consent_revoked/complete",
        playerPath: "/replays/rl2_consent_revoked"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementationOnce(() => completeGate)
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_consent_revoked", status: "ready", visibility: "private" }
      }), { status: 200 }));
    const service = new RawCaptureService(store, async () => "id-token");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "CONSENT-REVOKED", phase: "in_game", gameNumber: 1 }
    })));
    const consentRevokedReplay = oneGameBo1Replay("consent-revoked", "CONSENT-REVOKED");
    await store.saveMatch(consentRevokedReplay.matchSnapshot!);
    const finishing = service.finishForReplay(consentRevokedReplay);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await store.saveSettings({
      rawCapture: {
        ...initialSettings.rawCapture,
        webReplayDiscordShareEnabled: false,
        webReplayDiscordShareAccountUid: "",
        webReplayDiscordShareHubIds: []
      }
    });
    resolveComplete(new Response(JSON.stringify({
      replay: { replayId: "rl2_consent_revoked", status: "ready", visibility: "unlisted" },
      playerPath: "/replays/rl2_consent_revoked"
    }), { status: 200 }));

    const saved = await finishing;
    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      visibility: "private",
      discordShareStatus: "pending"
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({ visibility: "private" })
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("share-discord"))).toBe(false);
  });

  it("retries a failed revoked-consent visibility update without downgrading the ready replay", async () => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Hub One", sync: true, role: "member" }]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    let resolveComplete!: (response: Response) => void;
    const completeGate = new Promise<Response>((resolve) => {
      resolveComplete = resolve;
    });
    const temporaryVisibilityFailure = () => new Response(JSON.stringify({
      error: {
        code: "visibility_temporarily_unavailable",
        errorClass: "server",
        message: "Visibility service is temporarily unavailable.",
        retryable: true,
        retryAfterMs: 0
      }
    }), { status: 503, headers: { "retry-after": "0" } });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_visibility_retry", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_visibility_retry/raw" },
        completeEndpoint: "/api/v2/replays/rl2_visibility_retry/complete",
        playerPath: "/replays/rl2_visibility_retry"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementationOnce(() => completeGate)
      .mockResolvedValueOnce(temporaryVisibilityFailure())
      .mockResolvedValueOnce(temporaryVisibilityFailure())
      .mockResolvedValueOnce(temporaryVisibilityFailure())
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_visibility_retry", status: "ready", visibility: "private" }
      }), { status: 200 }));
    const service = new RawCaptureService(store, async () => "id-token");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "VISIBILITY-RETRY", phase: "in_game", gameNumber: 1 }
    })));
    const visibilityRetryReplay = oneGameBo1Replay("visibility-retry-ready", "VISIBILITY-RETRY");
    await store.saveMatch(visibilityRetryReplay.matchSnapshot!);
    const finishing = service.finishForReplay(visibilityRetryReplay);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await store.saveSettings({
      rawCapture: {
        ...initialSettings.rawCapture,
        webReplayDiscordShareEnabled: false,
        webReplayDiscordShareAccountUid: "",
        webReplayDiscordShareHubIds: []
      }
    });
    resolveComplete(new Response(JSON.stringify({
      replay: { replayId: "rl2_visibility_retry", status: "ready", visibility: "unlisted" },
      playerPath: "/replays/rl2_visibility_retry"
    }), { status: 200 }));

    const firstPass = await finishing;
    expect(firstPass.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      deliveryStage: "paused",
      visibility: "unlisted",
      lastHttpStatus: 503,
      lastErrorCode: "visibility_temporarily_unavailable",
      lastErrorClass: "server"
    });
    expect(firstPass.rawCapture?.nextRetryAt).toBeTruthy();
    expect(firstPass.rawCapture?.error).toContain("could not set its visibility to private");
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const diagnostics = await service.getWebReplayUploadDiagnostics();
    expect(diagnostics.state).toBe("error");
    expect(diagnostics.lanes.atlas.failed).toBe(1);
    expect(diagnostics.queue.find((item) => item.captureSessionId === firstPass.rawCapture?.captureSessionId))
      .toMatchObject({
        stage: "paused",
        processingStatus: "ready",
        recommendedAction: "retry",
        visibility: "unlisted"
      });
    expect(diagnostics.recentFailures[0]).toMatchObject({
      processingStatus: "ready",
      recommendedAction: "retry"
    });

    await service.uploadPendingRawCaptures(5, true);

    const reconciled = (await store.getReplays()).find((candidate) => candidate.id === firstPass.id);
    expect(reconciled?.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      deliveryStage: "ready",
      visibility: "private"
    });
    expect(reconciled?.rawCapture?.nextRetryAt).toBeUndefined();
    expect(reconciled?.rawCapture?.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(fetchMock.mock.calls.slice(6).every(([, init]) => init?.method === "PATCH")).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("share-discord"))).toBe(false);
  });

  it.each(["consent", "result"] as const)("rechecks Discord %s before a share retry without downgrading the ready upload", async (changed) => {
    const replayDirectory = await tempReplayDirectory();
    const initialSettings = {
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        webReplayDiscordShareEnabled: true,
        webReplayDiscordShareAccountUid: "account-1",
        webReplayDiscordShareHubIds: ["hub-1"],
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token",
      activeHubs: [{ id: "hub-1", name: "Hub One", sync: true, role: "member" }]
    } as UserSettings;
    const store = fakeStore(initialSettings);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_consent_retry", status: "uploading", visibility: "unlisted" },
        uploadRequired: true,
        upload: { endpoint: "/api/v2/replays/rl2_consent_retry/raw" },
        completeEndpoint: "/api/v2/replays/rl2_consent_retry/complete",
        playerPath: "/replays/rl2_consent_retry"
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "rl2_consent_retry", status: "ready", visibility: "unlisted" },
        playerPath: "/replays/rl2_consent_retry"
      }), { status: 200 }))
      .mockImplementationOnce(async () => {
        if (changed === "result") {
          await store.saveMatch(oneGameBo1Replay("consent-retry", "CONSENT-RETRY", "Loss").matchSnapshot!);
        } else await store.saveSettings({
          rawCapture: {
            ...initialSettings.rawCapture,
            webReplayDiscordShareEnabled: false,
            webReplayDiscordShareAccountUid: "",
            webReplayDiscordShareHubIds: []
          }
        });
        return new Response("temporarily unavailable", { status: 503 });
      });
    const service = new RawCaptureService(store, async () => "id-token");

    await service.appendFrame(atlasFrame(JSON.stringify({
      type: "room_shell_sync",
      sessionDoc: { roomCode: "CONSENT-RETRY", phase: "in_game", gameNumber: 1 }
    })));
    const consentRetryReplay = oneGameBo1Replay("consent-retry", "CONSENT-RETRY");
    await store.saveMatch(consentRetryReplay.matchSnapshot!);
    const saved = await service.finishForReplay(consentRetryReplay);

    expect(saved.rawCapture).toMatchObject({
      uploadStatus: "uploaded",
      processingStatus: "ready",
      discordShareStatus: "pending"
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("share-discord"))).toHaveLength(1);
    if (changed === "result") expect(saved.rawCapture?.discordResultReviewRequired).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("uses the current private setting for pending uploads with legacy public metadata", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore({
      ...settings({
        enabled: true,
        webReplayAutoUploadEnabled: true,
        webReplayAutoUploadAccountUid: "account-1",
        visibility: "private"
      }, replayDirectory),
      accountUid: "account-1",
      firebaseRefreshToken: "refresh-token"
    } as UserSettings);
    const service = new RawCaptureService(store);
    const rawPath = join(replayDirectory, "legacy-public-sidecar.json");
    await writeFile(rawPath, JSON.stringify({
      schema: "riftreplay-raw-capture",
      version: 1,
      capture: {
        captureSessionId: "legacy-public-capture",
        identity: { roomCode: "LEGACY-PUBLIC", firstSeenAt: 1, lastSeenAt: 2 },
        lifecycle: { lastPhase: "in_game", lastGameNumber: 1, boundaries: [] }
      },
      messages: []
    }), "utf8");
    await store.saveReplay({
      ...replay("legacy-public-replay", "LEGACY-PUBLIC"),
      rawCapture: {
        provider: "riftreplay",
        captureSessionId: "legacy-public-capture",
        messageCount: 1,
        uploadStatus: "not-uploaded",
        localPath: rawPath,
        visibility: "public",
        webReplayAutoUploadEligible: true,
        webReplayAutoUploadAccountUid: "account-1"
      }
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: "id-token", user_id: "account-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "private_pending", captureId: "legacy-public-capture", status: "pending", visibility: "private" },
        uploadRequired: false,
        completeEndpoint: "/api/v2/replays/private_pending/complete",
        canonicalEndpoint: "/api/v2/replays/private_pending",
        playerPath: "/replays/private_pending"
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        replay: { replayId: "private_pending", status: "ready", visibility: "private" },
        playerPath: "/replays/private_pending"
      }), { status: 200 }));

    expect(await service.uploadPendingRawCaptures()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { visibility: string };
    expect(body.visibility).toBe("private");
  });

  it("does not resurrect a permanently purged replay when delayed upload metadata arrives", async () => {
    const replayDirectory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, replayDirectory));
    const service = new RawCaptureService(store);
    const original = await store.saveReplay({
      ...replay("purged-during-upload", "PURGED"),
      rawCapture: {
        provider: "riftlite-v2",
        captureSessionId: "purged-capture",
        messageCount: 1,
        uploadStatus: "not-uploaded"
      }
    });
    await store.purgeReplay(original.id);
    const saveMetadata = (service as unknown as {
      saveReplayRawCapture(replay: ReplayRecord, metadata: RawCaptureReplayMetadata): Promise<ReplayRecord>;
    }).saveReplayRawCapture.bind(service);

    await expect(saveMetadata(original, {
      ...original.rawCapture!,
      uploadStatus: "uploaded",
      uploadId: "remote-after-purge"
    })).rejects.toThrow("Replay was removed");
    expect((await store.getReplays()).some((candidate) => candidate.id === original.id)).toBe(false);
  });

  it("coalesces concurrent upload diagnostics but reads fresh data after the completed snapshot", async () => {
    const directory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, directory));
    const service = new RawCaptureService(store);
    await service.getStatus(); // Complete the one-time recovery before this measured read.
    const originalRead = store.getReplays.bind(store);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reads = vi.spyOn(store, "getReplays").mockImplementation(async () => { await held; return originalRead(); });
    const requests = Array.from({ length: 10 }, () => service.getWebReplayUploadDiagnostics());
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    release();
    const results = await Promise.all(requests);
    expect(results.every(result => result === results[0])).toBe(true);
    await store.saveReplay({ ...replay("new-diagnostic-replay"), rawCapture: {
      provider: "riftlite-v2", captureSessionId: "new-diagnostic-capture", localPath: "", messageCount: 1,
      uploadStatus: "failed", processingStatus: "failed", error: "New synthetic failure"
    } });
    const refreshed = await service.getWebReplayUploadDiagnostics();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(refreshed.recentFailures.some(failure => failure.error === "New synthetic failure")).toBe(true);
  });

  it("does not share an in-flight diagnostics snapshot across settings/account changes", async () => {
    const directory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, directory));
    const service = new RawCaptureService(store);
    await service.getStatus();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reads = vi.spyOn(store, "getReplays").mockImplementation(async () => { await held; return []; });
    const first = service.getWebReplayUploadDiagnostics();
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    await store.saveSettings({ accountUid: "new-diagnostic-account" });
    const second = service.getWebReplayUploadDiagnostics();
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    release();
    expect((await first).accountLinked).toBe(false);
    expect((await second).accountLinked).toBe(true);
  });

  it("releases a failed diagnostics read so the next refresh can recover", async () => {
    const directory = await tempReplayDirectory();
    const store = fakeStore(settings({ enabled: true }, directory));
    const service = new RawCaptureService(store);
    await service.getStatus();
    vi.spyOn(store, "getReplays").mockRejectedValueOnce(new Error("Synthetic read failure"));
    await expect(service.getWebReplayUploadDiagnostics()).rejects.toThrow("Synthetic read failure");
    await expect(service.getWebReplayUploadDiagnostics()).resolves.toMatchObject({ captureEnabled: true });
  });

  describe("local active journal staging", () => {
    async function harness() {
      const directory = await tempReplayDirectory();
      const staging = await tempReplayDirectory();
      const store = fakeStore({ ...settings({ enabled: true,
        webReplayAutoUploadEnabled: true, webReplayAutoUploadAccountUid: "original-owner"
      }, directory), accountUid: "original-owner", firebaseRefreshToken: "synthetic-refresh" });
      const create = () => new RawCaptureService(store, undefined, undefined, undefined, staging);
      const service = create();
      const append = (index: number) => service.appendFrame(atlasFrame(JSON.stringify({
        type: "authoritative_snapshot", roomCode: "STAGING", seriesId: "staging-series", phase: "in_game", body: { index }
      }), { ts: 1781360000000 + index }));
      await append(1);
      const id = (await service.getStatus()).captureSessionId!;
      const name = `${id}.riftlite-active.jsonl`;
      const stagePath = join(staging, name);
      const legacyPath = join(directory, "Raw Capture", name);
      const close = () => (service as any).closeSessionJournalHandle(id);
      return { directory, staging, store, service, create, append, id, stagePath, legacyPath, close };
    }

    async function manifests(directory: string) {
      const rawDirectory = join(directory, "Raw Capture");
      return Promise.all((await readdir(rawDirectory)).filter(name => name.endsWith(".riftlite-index.json"))
        .map(async name => JSON.parse(await readFile(join(rawDirectory, name), "utf8"))));
    }

    it("writes live frames only in staging, then publishes the complete capture to the selected folder", async () => {
      const h = await harness();
      await h.append(2);
      await h.close();
      expect((await readFile(h.stagePath, "utf8")).trim().split("\n")).toHaveLength(2);
      await expect(readFile(h.legacyPath)).rejects.toThrow();
      await h.service.finishCapture({ platform: "atlas", captureSessionId: h.id, title: "Staged game" });
      const saved = await manifests(h.directory);
      expect(saved).toHaveLength(1);
      expect(saved[0].localPath.startsWith(join(h.directory, "Raw Capture"))).toBe(true);
      expect(JSON.parse(await readFile(saved[0].localPath, "utf8")).messages).toHaveLength(2);
      await expect(readFile(h.stagePath)).rejects.toThrow();
    });

    it("recovers a staged journal after a restart without granting a newly signed-in account upload consent", async () => {
      const h = await harness();
      await h.close();
      const current = await h.store.getSettings();
      await h.store.saveSettings({ accountUid: "new-owner", rawCapture: {
        ...current.rawCapture, webReplayAutoUploadAccountUid: "new-owner"
      } });
      await h.create().getStatus();
      const saved = await manifests(h.directory);
      expect(saved).toHaveLength(1);
      expect(saved[0].metadata.webReplayAutoUploadEligible).toBe(false);
      expect(saved[0].metadata.webReplayAutoUploadAccountUid).toBeUndefined();
      await expect(readFile(h.stagePath)).rejects.toThrow();
    });

    it("recovers legacy journals when local staging is newly enabled", async () => {
      const h = await harness();
      await h.close();
      const original = await readFile(h.stagePath, "utf8");
      await writeFile(h.legacyPath, original);
      await rm(h.stagePath);
      await h.create().getStatus();
      expect(await manifests(h.directory)).toHaveLength(1);
      await expect(readFile(h.legacyPath)).rejects.toThrow();
    });

    it("keeps the staging journal when final export is unavailable and recovers once the selected folder returns", async () => {
      const h = await harness();
      await h.close();
      const blocked = join(h.directory, "offline-volume");
      await writeFile(blocked, "synthetic blocked destination");
      await h.store.saveSettings({ replayDirectory: blocked });
      const restarted = h.create();
      expect((await restarted.getStatus()).lastError).toContain("could not recover");
      expect(await readFile(h.stagePath, "utf8")).toContain("authoritative_snapshot");
      await h.store.saveSettings({ replayDirectory: h.directory });
      await restarted.getStatus();
      expect(await manifests(h.directory)).toHaveLength(1);
      await expect(readFile(h.stagePath)).rejects.toThrow();
    });

    it("continues staging live frames when the completed replay destination is unavailable", async () => {
      const h = await harness();
      const blocked = join(h.directory, "offline-volume");
      await writeFile(blocked, "synthetic blocked destination");
      await h.store.saveSettings({ replayDirectory: blocked });
      await h.append(2);
      await h.close();
      expect((await readFile(h.stagePath, "utf8")).trim().split("\n")).toHaveLength(2);
      await expect(h.service.finishCapture({ platform: "atlas", captureSessionId: h.id })).rejects.toThrow();
      expect(await readFile(h.stagePath, "utf8")).toContain("authoritative_snapshot");
    });

    it("falls back with every retained frame after a staging disk write fails, retaining the original until durable recovery", async () => {
      const h = await harness();
      await h.append(2);
      await h.close();
      const original = await readFile(h.stagePath, "utf8");
      (h.service as any).journalHandlesBySessionId.set(h.id, {
        appendFile: async () => { throw new Error("synthetic staging disk full"); }, close: async () => undefined
      });
      await h.append(3);
      expect((await h.service.getStatus()).lastError).toContain("using your selected replay folder");
      expect(await readFile(h.stagePath, "utf8")).toBe(original);
      const fallback = JSON.parse((await readFile(h.legacyPath, "utf8")).trim());
      expect(fallback.kind).toBe("checkpoint");
      expect(fallback.session.frames).toHaveLength(3);
      await h.create().getStatus();
      const saved = await manifests(h.directory);
      expect(saved).toHaveLength(1);
      expect(JSON.parse(await readFile(saved[0].localPath, "utf8")).messages).toHaveLength(3);
      await expect(readFile(h.stagePath)).rejects.toThrow();
      await expect(readFile(h.legacyPath)).rejects.toThrow();
    });

    it("keeps frames in memory with a visible warning if both staging and fallback fail, then checkpoints all on retry", async () => {
      const h = await harness();
      await h.close();
      (h.service as any).journalHandlesBySessionId.set(h.id, {
        appendFile: async () => { throw new Error("synthetic staging disk full"); }, close: async () => undefined
      });
      const blocked = join(h.directory, "offline-volume");
      await writeFile(blocked, "synthetic blocked destination");
      await h.store.saveSettings({ replayDirectory: blocked });
      await h.append(2);
      expect(await h.service.getStatus()).toMatchObject({ messageCount: 2, lastError: expect.stringContaining("cannot save") });
      await h.store.saveSettings({ replayDirectory: h.directory });
      await h.append(3);
      await h.close();
      expect(JSON.parse((await readFile(h.legacyPath, "utf8")).trim()).session.frames).toHaveLength(3);
      await h.service.finishCapture({ platform: "atlas", captureSessionId: h.id });
      await expect(readFile(h.stagePath)).rejects.toThrow();
      await expect(readFile(h.legacyPath)).rejects.toThrow();
    });

    it("falls back when staging is unavailable at startup without rescanning all manifests on every frame", async () => {
      const directory = await tempReplayDirectory();
      const blockedStaging = join(directory, "staging-unavailable");
      await writeFile(blockedStaging, "synthetic unavailable staging volume");
      const store = fakeStore(settings({ enabled: true }, directory));
      const reads = vi.spyOn(store, "getReplays");
      const service = new RawCaptureService(store, undefined, undefined, undefined, blockedStaging);
      for (let index = 0; index < 3; index++) {
        await service.appendFrame(atlasFrame(JSON.stringify({ type: "room_shell_sync", roomCode: "FALLBACK", phase: "in_game", index }),
          { ts: 1781360000000 + index }));
      }
      const status = await service.getStatus();
      expect(status).toMatchObject({ messageCount: 3, lastError: expect.stringContaining("using your selected replay folder") });
      expect(reads).toHaveBeenCalledTimes(1);
      await (service as any).closeSessionJournalHandle(status.captureSessionId);
      const path = join(directory, "Raw Capture", `${status.captureSessionId}.riftlite-active.jsonl`);
      expect((await (service as any).readActiveCaptureJournal(path)).session.frames).toHaveLength(3);
    });

    it.each(["frames", "owner"])("retains conflicting %s copies without overwriting either or creating a capture", async conflict => {
      const h = await harness();
      await h.close();
      const original = await readFile(h.stagePath, "utf8");
      const other = JSON.parse(original.trim());
      if (conflict === "frames") other.frame.raw = JSON.stringify({ type: "authoritative_snapshot", roomCode: "OTHER" });
      else other.consent.webReplayAutoUploadAccountUid = "another-owner";
      const conflicting = `${JSON.stringify(other)}\n`;
      await writeFile(h.legacyPath, conflicting);
      expect((await h.create().getStatus()).lastError).toContain("conflicting");
      expect(await manifests(h.directory)).toHaveLength(0);
      expect(await readFile(h.stagePath, "utf8")).toBe(original);
      expect(await readFile(h.legacyPath, "utf8")).toBe(conflicting);
    });

    it("accepts a provisional-to-authoritative prefix during fallback recovery", async () => {
      const h = await harness();
      await h.close();
      const old = JSON.parse((await readFile(h.stagePath, "utf8")).trim());
      old.consent.provisional = true;
      await writeFile(h.stagePath, `${JSON.stringify(old)}\n`);
      const session = (h.service as any).sessions.get(h.id);
      expect(session.provisional).toBe(false);
      await writeFile(h.legacyPath, JSON.stringify({ schema: "riftlite-active-raw-capture-journal", version: 1,
        kind: "checkpoint", captureSessionId: h.id, session }) + "\n");
      await h.create().getStatus();
      expect(await manifests(h.directory)).toHaveLength(1);
      await expect(readFile(h.stagePath)).rejects.toThrow();
      await expect(readFile(h.legacyPath)).rejects.toThrow();
    });

    it("does not delete any duplicate until both the final raw file and manifest are saved", async () => {
      const h = await harness();
      await h.close();
      const original = await readFile(h.stagePath, "utf8");
      await writeFile(h.legacyPath, original);
      const blockedIndex = join(h.directory, "Raw Capture", `Recovered-Atlas-capture-${h.id}.json.riftlite-index.json`);
      await mkdir(blockedIndex);
      const restarted = h.create();
      expect((await restarted.getStatus()).lastError).toContain("could not recover");
      expect(await readFile(h.stagePath, "utf8")).toBe(original);
      expect(await readFile(h.legacyPath, "utf8")).toBe(original);
      expect(JSON.parse(await readFile(blockedIndex.replace(/\.riftlite-index\.json$/, ""), "utf8")).messages).toHaveLength(1);
      // This fixture-created empty directory simulates failure of sidecar publication.
      await rmdir(blockedIndex);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
      await restarted.getStatus();
      expect(await manifests(h.directory)).toHaveLength(1);
      await expect(readFile(h.stagePath)).rejects.toThrow();
      await expect(readFile(h.legacyPath)).rejects.toThrow();
    });

    it("retains an existing capture's journal if its sidecar cannot prove the raw file is complete", async () => {
      const h = await harness();
      await h.close();
      const original = await readFile(h.stagePath, "utf8");
      const session = (h.service as any).sessions.get(h.id);
      const saved = await (h.service as any).persistSession(session, { platform: "atlas" }, undefined, await h.store.getSettings());
      await rm(saved.localPath);
      expect((await h.create().getStatus()).lastError).toContain("additional Web Replay journal");
      expect(await readFile(h.stagePath, "utf8")).toBe(original);
    });

    it.each([false, true])("retains merged source journals until their owning capture is durably saved (different owner: %s)", async differentOwner => {
      const h = await harness();
      await h.close();
      const target = structuredClone((h.service as any).sessions.get(h.id));
      const sourceId = `${h.id}-source`;
      const source = { ...structuredClone(target), captureSessionId: sourceId, provisional: true };
      if (differentOwner) source.webReplayAutoUploadAccountUid = "other-owner";
      target.sourceCaptureSessionIds = [sourceId];
      const serialize = (session: typeof target) => JSON.stringify({ schema: "riftlite-active-raw-capture-journal", version: 1,
        kind: "checkpoint", captureSessionId: session.captureSessionId, session }) + "\n";
      const targetBytes = serialize(target);
      const sourceBytes = serialize(source);
      const sourcePath = join(h.directory, "Raw Capture", `${sourceId}.riftlite-active.jsonl`);
      await writeFile(h.stagePath, targetBytes);
      await writeFile(sourcePath, sourceBytes);
      const blockedId = differentOwner ? sourceId : h.id;
      const blockedIndex = join(h.directory, "Raw Capture", `Recovered-Atlas-capture-${blockedId}.json.riftlite-index.json`);
      await mkdir(blockedIndex);
      const restarted = h.create();
      expect((await restarted.getStatus()).lastError).toContain("could not recover");
      // A failed parent must never consume its merged source; a different owner
      // must never be treated as incorporated even if every frame is present.
      expect(await readFile(sourcePath, "utf8")).toBe(sourceBytes);
      if (!differentOwner) expect(await readFile(h.stagePath, "utf8")).toBe(targetBytes);
      await rmdir(blockedIndex);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
      await restarted.getStatus();
      const saved = await manifests(h.directory);
      expect(saved).toHaveLength(differentOwner ? 2 : 1);
      if (differentOwner) expect(saved.find(entry => entry.metadata.captureSessionId === sourceId).metadata.webReplayAutoUploadEligible).toBe(false);
      await expect(readFile(sourcePath)).rejects.toThrow();
    });

    it("bounds failed recovery scans to later polls or changed settings, never repeated frame ingress", async () => {
      const h = await harness();
      await h.close();
      const blocked = join(h.directory, "offline-volume");
      await writeFile(blocked, "synthetic unavailable final destination");
      await h.store.saveSettings({ replayDirectory: blocked });
      const reads = vi.spyOn(h.store, "getReplays");
      const restarted = h.create();
      await restarted.getStatus();
      expect(reads).toHaveBeenCalledTimes(1);
      const append = (index: number) => restarted.appendFrame(atlasFrame(JSON.stringify({
        type: "room_shell_sync", roomCode: "NEW-STAGED", phase: "in_game", index
      }), { ts: 1781360001000 + index }));
      for (let index = 0; index < 3; index++) {
        await append(index);
        await restarted.getStatus();
      }
      expect(reads).toHaveBeenCalledTimes(1);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
      await append(3);
      expect(reads).toHaveBeenCalledTimes(1);
      await restarted.getStatus();
      expect(reads).toHaveBeenCalledTimes(2);
      await h.store.saveSettings({ replayDirectory: h.directory });
      await append(4);
      expect(reads).toHaveBeenCalledTimes(3);
      expect(await manifests(h.directory)).toHaveLength(1);
      clock.mockReturnValue(Date.now() + 31_000);
      await restarted.getStatus();
      await append(5);
      expect(reads).toHaveBeenCalledTimes(3); // Successful recovery is cached again.
      for (const id of (restarted as any).sessions.keys()) await (restarted as any).closeSessionJournalHandle(id);
    });
  });
});
