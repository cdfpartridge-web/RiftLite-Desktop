import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { replayMediaDurationMsFromFfmpegOutput } from "../../shared/replayMediaRecovery.js";
import type { ReplayVideoAsset, ReplayVideoMimeType } from "../../shared/types.js";

const execFileAsync = promisify(execFile);

export async function runRecordingFfmpeg(ffmpeg: string, args: string[], timeout: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const process = execFileAsync(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", ...args], {
    windowsHide: true, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024
  });
  // Wait for process exit and closed file handles before deleting or retrying its output.
  const stop = () => { process.child.kill("SIGKILL"); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await process;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

type Segment = Pick<ReplayVideoAsset, "path" | "durationMs">;
type JoinSettings = Pick<ReplayVideoAsset, "width" | "height" | "fps" | "bitrateKbps">;
type Joined = { path: string; mimeType: ReplayVideoMimeType; codec: string; width: number; height: number; hasAudio: boolean };

async function readStreams(ffmpeg: string, path: string, signal: AbortSignal) {
  // Framecrc reports the actual codec, dimensions, time base, channel layout and
  // codec extradata checksum. A zero-duration stream copy reads just the headers.
  const { stdout: header, stderr } = await runRecordingFfmpeg(ffmpeg, ["-v", "info", "-i", path, "-t", "0", "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-copytb", "1", "-f", "framecrc", "pipe:1"], 30_000, signal);
  const dimensions = /^#dimensions 0:\s*(\d+)x(\d+)/m.exec(header);
  if (!dimensions) throw new Error("A replay segment has no readable video dimensions.");
  const headerDuration = /^\s*Duration:[^\r\n]*/m.exec(stderr)?.[0] ?? "";
  let durationMs = replayMediaDurationMsFromFfmpegOutput(headerDuration);
  if (!durationMs) {
    // A live MediaRecorder WebM normally omits the duration. Demux packets
    // without decoding so the timeline check uses the file, not a wall clock.
    const scan = await runRecordingFfmpeg(ffmpeg, [
      "-i", path, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
      "-stats_period", "30", "-progress", "pipe:1", "-nostats", "-f", "null", "-"
    ], 300_000, signal);
    durationMs = replayMediaDurationMsFromFfmpegOutput(scan.stdout);
  }
  return {
    durationMs, signature: header.split(/\r?\n/).filter(line => line.startsWith("#")).join("\n"),
    video: /^#codec_id 0:\s*(\w+)/m.exec(header)?.[1],
    audio: /^#codec_id 1:\s*(\w+)/m.exec(header)?.[1],
    width: Number(dimensions[1]), height: Number(dimensions[2])
  };
}

function concatFileEntry(path: string): string {
  if (/[\r\n\0]/.test(path)) throw new Error("A replay path cannot be used in a concat manifest.");
  const absolute = process.platform === "win32" ? resolve(path).replaceAll("\\", "/") : resolve(path);
  return "file 'file:" + absolute.replaceAll("'", "'\\''") + "'";
}

/** Only completed output is published. The caller retains every source until attachment succeeds. */
export async function joinRecordingSegments(
  ffmpeg: string, segments: Segment[], settings: JoinSettings, outputBase: string, signal: AbortSignal
): Promise<Joined> {
  const streams = [];
  for (const segment of segments) streams.push(await readStreams(ffmpeg, segment.path, signal));
  const first = streams[0];
  if (!first) throw new Error("No video segments were supplied.");
  const same = streams.every(stream => stream.signature === first.signature);
  const webm = ["vp8", "vp9"].includes(first.video ?? "") && (!first.audio || ["opus", "vorbis"].includes(first.audio));
  const mp4 = first.video === "h264" && (!first.audio || first.audio === "aac");
  const fps = settings.fps || 24;
  const bitrate = settings.bitrateKbps || 1100;
  const timeout = Math.min(2_147_000_000, Math.max(300_000, 2 * segments.reduce((total, s) => total + (s.durationMs || 0), 0)));
  const partialBase = join(dirname(outputBase), ".vod-merge-" + randomUUID() + ".partial");
  const webmPartial = partialBase + ".webm";
  const mp4Partial = partialBase + ".mp4";
  try {
    if (same && (webm || mp4)) {
      const dir = await mkdtemp(join(tmpdir(), "riftlite-concat-"));
      const manifest = join(dir, "inputs.ffconcat");
      const partial = webm ? webmPartial : mp4Partial;
      const path = outputBase + (webm ? ".webm" : ".mp4");
      try {
        await writeFile(manifest, ["ffconcat version 1.0", ...segments.map(s => concatFileEntry(s.path)), ""].join("\n"));
        await runRecordingFfmpeg(ffmpeg, [
          "-y", "-f", "concat", "-safe", "0", "-protocol_whitelist", "file", "-i", manifest,
          "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", ...(mp4 ? ["-movflags", "+faststart"] : []), partial
        ], timeout, signal);
        const joined = await readStreams(ffmpeg, partial, signal);
        const expected = streams.reduce((sum, stream) => sum + stream.durationMs, 0);
        // AAC priming and the last DTS of duration-less streams can vary by a few frames.
        const tolerance = segments.length * Math.max(125, 3000 / fps);
        if (!joined.durationMs || (expected > 0 && Math.abs(joined.durationMs - expected) > tolerance)) {
          throw new Error("Copied VOD timeline does not cover its source segments.");
        }
        await rename(partial, path);
        return {
          path, mimeType: webm ? "video/webm" : "video/mp4", codec: webm ? first.video!.toUpperCase() + " WebM" : "H.264 MP4",
          width: first.width, height: first.height, hasAudio: Boolean(first.audio)
        };
      } catch (error) {
        // A container can reject concatenation even when headers match.
        if (signal.aborted) throw error;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    const width = Math.ceil((settings.width || first.width) / 2) * 2;
    const height = Math.ceil((settings.height || first.height) / 2) * 2;
    const withAudio = streams.some(stream => stream.audio);
    const args = ["-y", "-xerror", "-filter_complex_threads", "2"];
    const filters: string[] = [];
    const concatInputs: string[] = [];
    for (const [i, segment] of segments.entries()) {
      // A native recording can resize within one input. Reinitialising the concat
      // graph would reset its timeline and drop frames already seen for that input.
      args.push("-threads", "1", "-fflags", "+genpts", "-reinit_filter", "0", "-i", segment.path);
      filters.push(`[${i}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:eval=frame,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:eval=frame,fps=${fps},setsar=1,setpts=PTS-STARTPTS[v${i}]`);
      concatInputs.push(`[v${i}]`);
      if (withAudio) {
        const audio = streams[i].audio
          ? `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo`
          : `anullsrc=r=48000:cl=stereo,atrim=duration=${(streams[i].durationMs || Math.max(0, segment.durationMs)) / 1000}`;
        filters.push(`${audio},asetpts=PTS-STARTPTS[a${i}]`);
        concatInputs.push(`[a${i}]`);
      }
    }
    filters.push(concatInputs.join("") + `concat=n=${segments.length}:v=1:a=${withAudio ? 1 : 0}[v]` + (withAudio ? "[a]" : ""));
    args.push("-filter_complex", filters.join(";"), "-map", "[v]");
    if (withAudio) args.push("-map", "[a]", "-c:a", "aac", "-b:a", "96k");
    args.push("-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-b:v", bitrate + "k", "-maxrate", Math.round(bitrate * 1.35) + "k",
      "-bufsize", Math.round(bitrate * 2) + "k", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4Partial);
    await runRecordingFfmpeg(ffmpeg, args, timeout, signal);
    const path = outputBase + ".mp4";
    await rename(mp4Partial, path);
    return { path, mimeType: "video/mp4", codec: "H.264 MP4", width, height, hasAudio: withAudio };
  } finally {
    await Promise.all([webmPartial, mp4Partial].map(path => rm(path, { force: true })));
  }
}

/** A deterministic sibling lets an interrupted attempt retry on the same volume.
 * Its name is deliberately outside the automatic crash-recovery filename pattern. */
export function normalizedHighPartial(path: string, mimeType: ReplayVideoMimeType): string {
  const key = createHash("sha256").update(basename(path)).digest("hex").slice(0, 24);
  return join(dirname(path), ".vod-high-" + key + (mimeType === "video/mp4" ? ".mp4" : ".webm"));
}

/** Prepares and validates the derivative; ownership and atomic replacement are the caller's commit. */
export async function prepareNormalizedHighVideo(
  ffmpeg: string, source: string, mimeType: ReplayVideoMimeType, signal: AbortSignal
): Promise<{ path: string; codec: string; hasAudio: boolean }> {
  const input = await readStreams(ffmpeg, source, signal);
  if (!input.durationMs) throw new Error("Could not establish the source VOD duration.");
  const mp4 = mimeType === "video/mp4";
  const path = normalizedHighPartial(source, mimeType);
  const timeout = Math.min(2_147_000_000, Math.max(300_000, input.durationMs * 6));
  // Keep the filter clock when the source resolution changes. Reinitialising
  // an fps filter at every resize loses its buffered last frame and timestamps.
  const filters = "scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:eval=frame," +
    "pad=1920:1080:(ow-iw)/2:(oh-ih)/2:eval=frame,setsar=1," +
    `fps=30:start_time=0:eof_action=pass,tpad=stop_mode=clone:stop=-1,trim=end=${(input.durationMs / 1000).toFixed(3)}`;
  try {
    const encoded = await runRecordingFfmpeg(ffmpeg, [
      "-progress", "pipe:1", "-stats_period", "30", "-nostats", "-y", "-xerror", "-threads", "1", "-reinit_filter", "0", "-i", source,
      "-filter_threads", "1", "-vf", filters, "-map", "0:v:0", "-map", "0:a:0?", "-c:a", "copy",
      "-c:v", mp4 ? "libx264" : "libvpx", "-threads", "2", "-pix_fmt", "yuv420p", "-b:v", "8000k",
      ...(mp4 ? ["-preset", "veryfast", "-movflags", "+faststart"] : ["-deadline", "realtime", "-cpu-used", "5"]),
      path
    ], timeout, signal);
    const output = await readStreams(ffmpeg, path, signal);
    if (output.width !== 1920 || output.height !== 1080 || output.audio !== input.audio ||
        output.video !== (mp4 ? "h264" : "vp8") || Math.abs(output.durationMs - input.durationMs) > 150) {
      throw new Error("Fixed-size VOD failed its stream or duration check.");
    }
    // Check the encoded frame count and decode the ending. A complete audio
    // stream alone must not make a prematurely frozen/truncated video pass.
    const frames = Number([...encoded.stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
    if (!Number.isFinite(frames) || Math.abs(frames - 30 * input.durationMs / 1000) > 3) {
      throw new Error(`Fixed-size VOD encoded ${frames} frames for ${input.durationMs} ms.`);
    }
    const tail = await runRecordingFfmpeg(ffmpeg, ["-xerror", "-sseof", "-0.25", "-threads", "1", "-i", path, "-map", "0:v:0", "-frames:v", "1", "-threads", "1", "-f", "framecrc", "pipe:1"], 30_000, signal);
    if (!/^0,/m.test(tail.stdout)) throw new Error("Fixed-size VOD has no decodable end frame.");
    return { path, codec: mp4 ? "H.264 MP4" : "VP8 WebM", hasAudio: Boolean(output.audio) };
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}
