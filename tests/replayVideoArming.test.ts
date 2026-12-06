import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { gamePlatformForTrustedUrl } from "../src/shared/embeddedContentSecurity";

// Run the production callbacks with controllable media promises. This covers
// navigation and recording races without accessing a profile or capture device.
const source = ts.createSourceFile(
  "App.tsx",
  readFileSync(new URL("../src/renderer/App.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const names = [
  "armReplayVideoSource", "stopArmedReplaySources", "stopReplaySource", "takeArmedReplaySource",
  "maybeStartReplayVideo", "startReplayVideo"
];
const declarations: string[] = [];
function visit(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) {
    declarations.push(node.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (declarations.length !== names.length) throw new Error("Missing replay arming callbacks");
const compiled = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText;

function mediaSource(kind = "game-frame-direct") {
  const track = { readyState: "live", stop: vi.fn() };
  return {
    source: kind,
    stream: { getVideoTracks: () => [track], getTracks: () => [track] },
    track
  };
}

function harness(overrides: Record<string, unknown> = {}) {
  let url = "https://play.riftatlas.com/";
  const prepareDisplayReplaySource = vi.fn<(...args: unknown[]) => Promise<ReturnType<typeof mediaSource> | null>>()
    .mockResolvedValue(null);
  const prepareSystemWindowReplaySource = vi.fn().mockResolvedValue(mediaSource("system-window-crop"));
  const armedReplayVideoRef = { current: {} as Record<string, { source: ReturnType<typeof mediaSource> }> };
  const replayVideoArmRequestRef = { current: null as object | null };
  const replayVideoArmGenerationRef = { current: 0 };
  const replayVideoStartPendingRef = { current: false };
  const activeViewRef = { current: "play" };
  const environment = {
    activePlatform: "atlas",
    settingsRef: { current: { replayCaptureEnabled: true, replayVideoEnabled: true, replayVideoQuality: "youtube" } },
    replayVideoRef: { current: null },
    armedReplayVideoRef,
    replayVideoArmRequestRef,
    replayVideoArmGenerationRef,
    replayVideoStartPendingRef,
    activeViewRef,
    gameRef: { current: { getURL: () => url } },
    gamePlatformForTrustedUrl,
    lastReplayArmAttemptRef: { current: 0 },
    REPLAY_VIDEO_ARM_THROTTLE_MS: 7500,
    REPLAY_VIDEO_PROFILES: { youtube: {} },
    prepareDisplayReplaySource,
    prepareSystemWindowReplaySource,
    MediaRecorder: class {},
    replayVideoStartBlockedReason: () => "",
    lastReplayStartEventRef: { current: null },
    composeReplayRecorderStream: async (stream: unknown) => ({ stream }),
    supportedReplayVideoFormats: () => [],
    primeReplayVideoTarget: vi.fn(),
    showActionFeedback: vi.fn(),
    reportReplayVideoDebug: vi.fn()
  };
  const bindings = { ...environment, ...overrides };
  const api = new Function(...Object.keys(bindings), `${compiled}\nreturn {${names.join(",")}};`)
    (...Object.values(bindings)) as {
      armReplayVideoSource(platform?: string): Promise<void>;
      maybeStartReplayVideo(event: unknown): Promise<void>;
      stopArmedReplaySources(): void;
      takeArmedReplaySource(platform: string, mode: string, quality: string): ReturnType<typeof mediaSource> | null;
    };
  return {
    ...api, ...environment,
    navigate(nextUrl: string) { url = nextUrl; }
  };
}

describe("speculative replay video arming", () => {
  it("does not capture the whole app after direct capture fails before a match", async () => {
    const h = harness();
    await h.armReplayVideoSource();
    expect(h.prepareDisplayReplaySource).toHaveBeenCalledTimes(2);
    expect(h.prepareSystemWindowReplaySource).not.toHaveBeenCalled();
    expect(h.armedReplayVideoRef.current.atlas).toBeUndefined();
  });

  it("does not request capture while the guest is on the Atlas deck editor", async () => {
    const h = harness();
    h.navigate("https://riftatlas.com/decks/example");
    await h.armReplayVideoSource();
    expect(h.prepareDisplayReplaySource).not.toHaveBeenCalled();
    expect(h.prepareSystemWindowReplaySource).not.toHaveBeenCalled();
  });

  it("stops a late direct stream after armed sources were cancelled", async () => {
    const h = harness();
    const direct = mediaSource();
    let resolve!: (source: ReturnType<typeof mediaSource>) => void;
    h.prepareDisplayReplaySource.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const pending = h.armReplayVideoSource();
    h.stopArmedReplaySources();
    resolve(direct);
    await pending;
    expect(direct.track.stop).toHaveBeenCalledOnce();
    expect(h.armedReplayVideoRef.current.atlas).toBeUndefined();
  });

  it("stops a pending stream when Play navigates to the deck editor", async () => {
    const h = harness();
    const direct = mediaSource();
    let resolve!: (source: ReturnType<typeof mediaSource>) => void;
    h.prepareDisplayReplaySource.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const pending = h.armReplayVideoSource();
    h.navigate("https://riftatlas.com/decks/example");
    resolve(direct);
    await pending;
    expect(direct.track.stop).toHaveBeenCalledOnce();
    expect(h.armedReplayVideoRef.current.atlas).toBeUndefined();
    expect(h.prepareSystemWindowReplaySource).not.toHaveBeenCalled();
  });

  it("does not arm a stream after a match starts acquiring its recording source", async () => {
    const h = harness();
    const direct = mediaSource();
    let resolve!: (source: ReturnType<typeof mediaSource>) => void;
    h.prepareDisplayReplaySource.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const pending = h.armReplayVideoSource();
    h.replayVideoStartPendingRef.current = true;
    resolve(direct);
    await pending;
    expect(direct.track.stop).toHaveBeenCalledOnce();
    expect(h.armedReplayVideoRef.current.atlas).toBeUndefined();
  });

  it("keeps one prearm request in flight even when the focus throttle expires", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const h = harness();
      const direct = mediaSource();
      let resolve!: (source: ReturnType<typeof mediaSource>) => void;
      h.prepareDisplayReplaySource.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
      const pending = h.armReplayVideoSource();
      now.mockReturnValue(20_000);
      await h.armReplayVideoSource();
      expect(h.prepareDisplayReplaySource).toHaveBeenCalledOnce();
      resolve(direct);
      await pending;
      expect(h.armedReplayVideoRef.current.atlas.source).toBe(direct);
    } finally {
      now.mockRestore();
    }
  });

  it("retains a successful direct stream for the first match without requesting it twice", async () => {
    const h = harness();
    const direct = mediaSource();
    h.prepareDisplayReplaySource.mockResolvedValue(direct);
    await h.armReplayVideoSource();
    expect(h.takeArmedReplaySource("atlas", "game-frame", "youtube")).toBe(direct);
    expect(h.armedReplayVideoRef.current.atlas).toBeUndefined();
    expect(direct.track.stop).not.toHaveBeenCalled();
  });

  it("retries direct capture at match start after a speculative failure", async () => {
    const h = harness();
    await h.armReplayVideoSource();
    h.prepareDisplayReplaySource.mockResolvedValueOnce(mediaSource());
    await h.maybeStartReplayVideo({ kind: "match-start", platform: "atlas", payload: {} });
    expect(h.prepareDisplayReplaySource).toHaveBeenCalledTimes(3);
    expect(h.prepareSystemWindowReplaySource).not.toHaveBeenCalled();
  });

  it("reuses the armed direct stream at match start without another acquisition", async () => {
    const h = harness();
    h.prepareDisplayReplaySource.mockResolvedValueOnce(mediaSource());
    await h.armReplayVideoSource();
    await h.maybeStartReplayVideo({ kind: "match-start", platform: "atlas", payload: {} });
    expect(h.prepareDisplayReplaySource).toHaveBeenCalledOnce();
    expect(h.prepareSystemWindowReplaySource).not.toHaveBeenCalled();
    expect(h.armedReplayVideoRef.current.atlas).toBeUndefined();
  });

  it("preserves the window fallback when direct capture fails at actual match start", async () => {
    const h = harness();
    h.prepareSystemWindowReplaySource.mockResolvedValue(null);
    await h.maybeStartReplayVideo({ kind: "match-start", platform: "atlas", payload: {} });
    expect(h.prepareDisplayReplaySource).toHaveBeenCalledOnce();
    expect(h.prepareSystemWindowReplaySource).toHaveBeenCalledOnce();
    expect(h.replayVideoStartPendingRef.current).toBe(false);
  });

  it("does not create competing capture requests for duplicate match-start signals", async () => {
    const h = harness();
    h.prepareSystemWindowReplaySource.mockResolvedValue(null);
    let resolve!: (value: null) => void;
    h.prepareDisplayReplaySource.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const event = { kind: "match-start", platform: "atlas", payload: {} };
    const pending = h.maybeStartReplayVideo(event);
    await h.maybeStartReplayVideo(event);
    await h.armReplayVideoSource();
    expect(h.prepareDisplayReplaySource).toHaveBeenCalledOnce();
    resolve(null);
    await pending;
    expect(h.replayVideoStartPendingRef.current).toBe(false);
  });
});

describe("continuous direct recording through a resize", () => {
  const formats = ["video/webm;codecs=vp8,opus", "video/mp4;codecs=avc3.640028,mp4a.40.2", "video/mp4;codecs=avc1.640028,mp4a.40.2"];
  it.each(formats)("keeps one recorder and the mixed audio track for %s", async (mimeType) => {
    const direct = mediaSource();
    const fixedVideoTrack = {};
    const mixedAudioTrack = {};
    const mixedStream = { getVideoTracks: () => [direct.track], getAudioTracks: () => [mixedAudioTrack] };
    const getContext = vi.fn(() => ({}));
    const canvas = { getContext, captureStream: () => ({ getVideoTracks: () => [fixedVideoTrack] }) };
    const createElement = vi.fn((tag: string) => tag === "canvas" ? canvas : { play: async () => undefined });
    const startReplayVideoCapture = vi.fn().mockResolvedValue({ id: "resize-test", startedAt: new Date().toISOString() });
    const host = Object.assign(new EventTarget(), { riftlite: { startReplayVideoCapture } });
    const recorderStart = vi.fn();
    const recordedStreams: Array<typeof mixedStream> = [];
    const h = harness({
      window: host, document: { createElement },
      MediaStream: class {
        constructor(private tracks: unknown[]) {}
        getVideoTracks() { return this.tracks.slice(0, 1); }
        getAudioTracks() { return this.tracks.slice(1); }
      },
      MediaRecorder: class {
        constructor(stream: typeof mixedStream, format: { mimeType: string }) {
          // Exercise fallback after a codec advertised as supported fails to initialise.
          if (format.mimeType !== mimeType) throw new Error("Unavailable encoder");
          recordedStreams.push(stream);
        }
        start = recorderStart;
      },
      settingsRef: { current: { replayCaptureEnabled: true, replayVideoEnabled: true, replayVideoQuality: "sharp" } },
      REPLAY_VIDEO_PROFILES: { sharp: { width: 1920, height: 1080, fps: 24, bitrateKbps: 1100 } },
      REPLAY_VIDEO_WRITE_CHUNK_MS: 5000,
      composeReplayRecorderStream: async () => ({ stream: mixedStream, gameAudioIncluded: true, micAudioIncluded: true }),
      supportedReplayVideoFormats: () => formats.map(recorderMimeType => ({ fileMimeType: recorderMimeType.split(";")[0], recorderMimeType })),
      installReplayVideoFailureGuard: vi.fn(), startReplayShadowClipRuntime: vi.fn(),
      drawDirectGameFrameReplayFrame: vi.fn(), scheduleDirectGameFrameReplayFrame: vi.fn()
    });
    h.prepareDisplayReplaySource.mockResolvedValueOnce(direct);
    await h.maybeStartReplayVideo({ kind: "match-start", platform: "atlas", capturedAt: new Date().toISOString(), payload: {} });
    host.dispatchEvent(new Event("resize"));
    host.dispatchEvent(new Event("resize"));
    expect(startReplayVideoCapture).toHaveBeenCalledOnce();
    expect(recorderStart).toHaveBeenCalledOnce();
    expect(recordedStreams[0].getVideoTracks()).toEqual([mimeType.includes("avc1") ? fixedVideoTrack : direct.track]);
    expect(recordedStreams[0].getAudioTracks()).toEqual([mixedAudioTrack]);
    expect(createElement.mock.calls.filter(([tag]) => tag === "canvas")).toHaveLength(mimeType.includes("avc1") ? 1 : 0);
    if (mimeType.includes("avc1")) {
      expect(getContext).toHaveBeenCalledWith("2d", expect.objectContaining({ willReadFrequently: true }));
    }
    expect(direct.track.stop).not.toHaveBeenCalled();
  });
});
