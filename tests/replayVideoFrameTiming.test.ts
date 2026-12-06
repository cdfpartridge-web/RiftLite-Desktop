import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Exercise the recorder's actual callbacks with controllable video frames and clocks.
const app = ts.createSourceFile("App.tsx", readFileSync(new URL("../src/renderer/App.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = [
  "drawFittedReplayFrame", "drawDirectGameFrameReplayFrame", "drawSystemWindowReplayFrame",
  "scheduleDirectGameFrameReplayFrame", "scheduleSystemWindowReplayFrame"
];
const functions: string[] = [];
function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) functions.push(node.getText(app));
  ts.forEachChild(node, collect);
}
collect(app);
if (functions.length !== names.length) throw new Error("Missing replay frame callbacks");
const compiled = ts.transpileModule(functions.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function capture(mode: "game-frame-direct" | "system-window-crop", fps: number, drawMs = 0, useSourceCallbacks = true) {
  let time = 0;
  let nextHandle = 0;
  let onFrame: (() => void) | undefined;
  let onTimeout: (() => void) | undefined;
  let onInterval: (() => void) | undefined;
  const canvas = { width: 1920, height: 1080 };
  const requestVideoFrameCallback = vi.fn((callback: () => void) => {
    expect(onFrame).toBeUndefined();
    onFrame = callback;
    return ++nextHandle;
  });
  const setTimeout = vi.fn((callback: () => void, _delay: number) => {
    expect(onTimeout).toBeUndefined();
    onTimeout = callback;
    return ++nextHandle;
  });
  const setInterval = vi.fn((callback: () => void, _delay: number) => {
    expect(onInterval).toBeUndefined();
    onInterval = callback;
    return ++nextHandle;
  });
  const clearRect = vi.fn();
  const drawImage = vi.fn(() => { time += drawMs; });
  const sourceVideo = {
    videoWidth: 1280, videoHeight: 720, readyState: 4,
    requestVideoFrameCallback: useSourceCallbacks ? requestVideoFrameCallback : undefined
  };
  const runtime = { source: mode, profile: { fps }, canvas, context: { drawImage, clearRect }, recorder: { state: "recording" },
    sourceVideo, frameCount: 0, timer: 0, cropResumeAt: 0 };
  const crop = { sx: 50, sy: 20, sw: 880, sh: 600 };
  const environment = {
    window: { setTimeout, setInterval }, performance: { now: () => time }, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    Date: { now: () => Math.floor(time) }, activeViewRef: { current: "play" },
    systemReplayCrop: () => crop
  };
  const api = new Function(...Object.keys(environment), `${compiled}\nreturn {${names.join(",")}};`)(...Object.values(environment)) as Record<string, (runtime: unknown) => void>;
  const schedule = () => mode === "system-window-crop"
    ? api.scheduleSystemWindowReplayFrame(runtime) : api.scheduleDirectGameFrameReplayFrame(runtime);
  schedule();
  return {
    schedule, runtime, crop, drawImage, clearRect, setInterval, setTimeout, sourceVideo, requestVideoFrameCallback,
    frame(at: number) {
      time = at;
      const callback = onFrame;
      onFrame = undefined;
      if (!callback) throw new Error("Missing source frame callback");
      callback();
    },
    timer(at: number) {
      time = at;
      const callback = onTimeout ?? onInterval;
      onTimeout = undefined;
      if (!callback) throw new Error("Missing timer");
      callback();
    }
  };
}

describe("live VOD frame timing", () => {
  it("draws the fixed canvas on every tick, including early ticks and still board frames", () => {
    const c = capture("game-frame-direct", 30);
    c.schedule();
    expect(c.setInterval).toHaveBeenCalledTimes(1);
    expect(c.setInterval.mock.calls[0][1]).toBeCloseTo(1000 / 30);
    for (const tick of [33, 65, 100, 134, 166, 198]) c.timer(tick);
    expect(c.drawImage).toHaveBeenCalledTimes(6);
    expect(c.drawImage).toHaveBeenLastCalledWith(c.sourceVideo, 0, 0, 1280, 720, 0, 0, 1920, 1080);
    expect(c.requestVideoFrameCallback).not.toHaveBeenCalled();
  });

  it("preserves the whole board across wide and tall window resizes and only repaints its bars once", () => {
    const c = capture("game-frame-direct", 30);
    c.timer(34);
    expect(c.clearRect).not.toHaveBeenCalled();
    c.sourceVideo.videoWidth = 1600;
    c.sourceVideo.videoHeight = 600;
    c.timer(68);
    expect(c.drawImage).toHaveBeenLastCalledWith(c.sourceVideo, 0, 0, 1600, 600, 0, 180, 1920, 720);
    c.timer(101);
    expect(c.clearRect).toHaveBeenCalledTimes(1);
    c.sourceVideo.videoWidth = 720;
    c.sourceVideo.videoHeight = 960;
    c.timer(136);
    expect(c.drawImage).toHaveBeenLastCalledWith(c.sourceVideo, 0, 0, 720, 960, 555, 0, 810, 1080);
    expect(c.clearRect).toHaveBeenCalledTimes(2);
  });

  it.each([24, 30])("keeps every incoming %i fps window frame despite callback jitter or 25 ms draws", fps => {
    const c = capture("system-window-crop", fps, 25);
    c.schedule();
    for (let i = 0; i < 3 * fps; i++) c.frame(i * 1000 / fps + (i % 2 ? 2 : 0));
    expect(c.drawImage).toHaveBeenCalledTimes(3 * fps);
    expect(c.setTimeout).not.toHaveBeenCalled();
    expect(c.drawImage).toHaveBeenLastCalledWith(c.sourceVideo, 50, 20, 880, 600, 168, 0, 1584, 1080);
    expect(c.clearRect).toHaveBeenCalledTimes(1);
    c.crop.sw = 1440;
    c.frame(3_050);
    expect(c.drawImage).toHaveBeenLastCalledWith(c.sourceVideo, 50, 20, 1440, 600, 0, 140, 1920, 800);
    expect(c.clearRect).toHaveBeenCalledTimes(2);
  });

  it("yields briefly after an over-budget draw and captures the pending frame even if the board stops moving", () => {
    const c = capture("system-window-crop", 30, 45);
    c.frame(0);
    c.frame(46);
    expect(c.drawImage).toHaveBeenCalledTimes(1);
    const delay = c.setTimeout.mock.calls[0][1];
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(1000 / 30 / 2);
    c.timer(46 + delay);
    expect(c.drawImage).toHaveBeenCalledTimes(2);
    c.frame(200);
    expect(c.drawImage).toHaveBeenCalledTimes(3);
    expect(c.setTimeout).toHaveBeenCalledTimes(1);
  });

  it("schedules one crop timer when video frame callbacks are unavailable, and ends it with the recorder", () => {
    const c = capture("system-window-crop", 24, 25, false);
    c.schedule();
    expect(c.setTimeout).toHaveBeenCalledTimes(1);
    expect(c.setTimeout.mock.calls[0][1]).toBeCloseTo(1000 / 24);
    c.timer(41);
    expect(c.setTimeout.mock.calls[1][1]).toBeCloseTo(1000 / 24 - 25);
    c.timer(82);
    c.runtime.recorder.state = "inactive";
    c.timer(123);
    expect(c.runtime.frameCount).toBe(2);
    expect(c.setTimeout).toHaveBeenCalledTimes(3);
  });
});
