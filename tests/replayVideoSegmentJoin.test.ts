import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ReplayVideoConversionQueue } from "../src/main/services/replayVideoConversionQueue";
import { joinRecordingSegments, prepareNormalizedHighVideo, runRecordingFfmpeg } from "../src/main/services/replayVideoSegmentJoin";

const ffmpeg: string = createRequire(import.meta.url)("ffmpeg-static");
const run = promisify(execFile);
const settings = { width: 320, height: 180, fps: 24, bitrateKbps: 300 };
let directory: string;
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "riftlite-video-join-test-")); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

async function fixture(name: string, colour: string, width: number, audio: boolean, mp4 = false) {
  const path = join(directory, name + (mp4 ? ".mp4" : ".webm"));
  const args = ["-v", "error", "-f", "lavfi", "-i", `color=${colour}:size=${width}x180:rate=24`];
  if (audio) args.push("-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000", "-c:a", mp4 ? "aac" : "libopus");
  args.push("-t", "0.5", "-threads", "1", "-c:v", mp4 ? "libx264" : "libvpx");
  // Chromium WebM streams often have no duration field in their headers.
  if (!mp4) args.push("-live", "1");
  await run(ffmpeg, [...args, "-y", path], { windowsHide: true });
  return { path, durationMs: 500 };
}

async function frames(path: string) {
  const { stdout } = await run(ffmpeg, ["-v", "error", "-i", path, "-map", "0:v:0", "-c", "copy", "-copytb", "1", "-f", "framecrc", "pipe:1"], { windowsHide: true });
  const tb = /^#tb 0:\s*(\d+)\/(\d+)/m.exec(stdout)!;
  const timebase = Number(tb[1]) / Number(tb[2]);
  return stdout.split(/\r?\n/).filter(line => line.startsWith("0,")).map(line => {
    const fields = line.split(",").map(value => value.trim());
    return { pts: Number(fields[2]) * timebase, hash: fields[5] };
  });
}

describe("post-game VOD conversion", () => {
  it.each([false, true])("joins matching streams without decoding the video, MP4=%s", async (mp4) => {
    const a = await fixture("my 'first' " + mp4, "red", 320, true, mp4);
    const b = await fixture("second " + mp4, "blue", 320, true, mp4);
    const joined = await joinRecordingSegments(ffmpeg, [a, b], settings, join(directory, "joined-" + mp4), new AbortController().signal);
    expect(joined).toMatchObject({ hasAudio: true, width: 320, mimeType: mp4 ? "video/mp4" : "video/webm" });
    const frameList = await frames(joined.path);
    const aFrames = await frames(a.path);
    const bFrames = await frames(b.path);
    // H.264 concat may add parameter sets to a keyframe. All other packets must be bit-identical.
    expect(frameList.slice(1, 12).map(f => f.hash)).toEqual(aFrames.slice(1).map(f => f.hash));
    expect(frameList.slice(13).map(f => f.hash)).toEqual(bFrames.slice(1).map(f => f.hash));
    expect(Math.max(...frameList.map(f => f.pts))).toBeGreaterThan(0.85);
    expect(Math.max(...frameList.map(f => f.pts))).toBeLessThan(1.1);
    await run(ffmpeg, ["-v", "error", "-xerror", "-i", joined.path, "-map", "0", "-f", "null", "-"], { windowsHide: true });
  });

  it.each([false, true])("prepares seekable High footage while retaining the native source and audio, mp4=%s", async mp4 => {
    const source = await fixture("native High " + mp4, "green", 300, true, mp4);
    const sourceFrames = await frames(source.path);
    const output = await prepareNormalizedHighVideo(ffmpeg, source.path, mp4 ? "video/mp4" : "video/webm", new AbortController().signal);
    expect(await frames(source.path)).toEqual(sourceFrames);
    expect(output.hasAudio).toBe(true);
    const resultFrames = await frames(output.path);
    expect(resultFrames.length).toBeGreaterThanOrEqual(14);
    expect(resultFrames.length).toBeLessThanOrEqual(16);
    const hashAudio = async (path: string) => (await run(ffmpeg, ["-v", "error", "-i", path, "-map", "0:a", "-c", "copy", "-f", "hash", "pipe:1"], { windowsHide: true })).stdout;
    expect(await hashAudio(output.path)).toEqual(await hashAudio(source.path));
  });

  it("normalises incompatible source sizes while retaining audio from voiced segments", async () => {
    const silent = await fixture("silent", "yellow", 300, false);
    const voiced = await fixture("voiced", "cyan", 320, true);
    const joined = await joinRecordingSegments(ffmpeg, [silent, voiced], { ...settings, width: 319, height: 179 }, join(directory, "mixed"), new AbortController().signal);
    expect(joined).toMatchObject({ mimeType: "video/mp4", width: 320, height: 180, hasAudio: true });
    const { stdout } = await run(ffmpeg, ["-v", "error", "-i", joined.path, "-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "8000", "pipe:1"], { encoding: "buffer", windowsHide: true });
    const energy = (start: number, end: number) => {
      let sum = 0;
      for (let i = start; i < end; i++) sum += Math.abs(stdout.readInt16LE(i * 2));
      return sum / (end - start);
    };
    expect(energy(1000, 2500)).toBeLessThan(20);
    expect(energy(5200, 6500)).toBeGreaterThan(100);
    expect((await frames(joined.path)).length).toBe(24);
  });

  it("keeps the picture before and after a mid-recording resize when joining incompatible segments", async () => {
    await fixture("before-resize", "red", 320, false);
    await fixture("after-resize", "blue", 180, false);
    const next = await fixture("after-rollover", "green", 420, false);
    const manifest = join(directory, "resize-inputs.ffconcat");
    await writeFile(manifest, "file 'before-resize.webm'\nduration 0.5\nfile 'after-resize.webm'\nduration 0.5\n");
    const resized = join(directory, "native-resize.webm");
    await run(ffmpeg, ["-v","error","-f","concat","-safe","0","-i",manifest,"-c","copy","-y",resized], {windowsHide:true});
    const joined = await joinRecordingSegments(ffmpeg, [{path:resized,durationMs:1000}, next], settings,
      join(directory,"joined-resize"), new AbortController().signal);
    const { stdout } = await run(ffmpeg, ["-v","error","-i",joined.path,"-map","0:v:0","-vf","crop=2:2,scale=1:1",
      "-pix_fmt","rgb24","-f","rawvideo","pipe:1"], {windowsHide:true,encoding:"buffer"});
    expect(stdout.length).toBe(36 * 3);
    for (const [frame, channel] of [[5,0], [17,2], [29,1]]) {
      const pixel = [...stdout.subarray(3 * frame, 3 * frame + 3)];
      expect(pixel.indexOf(Math.max(...pixel))).toBe(channel);
    }
  });

  it("releases the maintenance slot when a game or a conversion owns it", async () => {
    let idle = true;
    const queue = new ReplayVideoConversionQueue(() => idle, 15);
    let started = false;
    const pending = queue.run(async signal => {
      started = true;
      return new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
    }, true);
    const rejected = expect(pending).rejects.toHaveProperty("name", "GameplayMaintenanceDeferredError");
    await vi.waitFor(() => expect(started).toBe(true));
    await expect(queue.run(async () => 1, true)).rejects.toHaveProperty("name", "GameplayMaintenanceDeferredError");
    idle = false;
    await rejected;
    await expect(queue.run(async () => 1, true)).rejects.toHaveProperty("name", "GameplayMaintenanceDeferredError");
    idle = true;
    await expect(queue.run(async () => 1, true)).resolves.toBe(1);
    queue.dispose();
  });

  it("waits during play, interrupts a running FFmpeg process and retries serially when idle", async () => {
    let idle = false;
    const queue = new ReplayVideoConversionQueue(() => idle, 20);
    let attempts = 0;
    let aborted = false;
    const order: string[] = [];
    const job = queue.run(async signal => {
      attempts++;
      if (attempts === 1) {
        try {
          await runRecordingFfmpeg(ffmpeg, ["-re", "-f", "lavfi", "-i", "color=s=16x16:r=1", "-t", "30", "-f", "null", "-"], 60_000, signal);
        } finally {
          aborted = signal.aborted;
        }
      }
      order.push("first");
    });
    const next = queue.run(async () => { order.push("next"); });
    await new Promise(r => setTimeout(r, 35));
    expect(attempts).toBe(0);
    idle = true;
    await vi.waitFor(() => expect(attempts).toBe(1));
    idle = false;
    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 2000 });
    expect(order).toEqual([]);
    expect(attempts).toBe(1);
    idle = true;
    await Promise.all([job, next]);
    expect(order).toEqual(["first", "next"]);
    expect(attempts).toBe(2);
    queue.dispose();
    expect((await readdir(directory)).some(f => f.includes(".partial"))).toBe(false);
  });
});
