import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const source = ts.createSourceFile("App.tsx",
  readFileSync(new URL("../src/renderer/App.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function rendererCallback(name: string, context: Record<string, unknown>) {
  let body: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) body = node.getText(source);
    else ts.forEachChild(node, visit);
  }
  visit(source);
  if (!body) throw new Error(`Missing recorder callback ${name}`);
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(context), js + "\nreturn " + name)(...Object.values(context));
}

const draft = { id: "previous", platform: "atlas" };
const first = { platform: "atlas", path: "game-one.webm", startedAt: "2026-12-01T12:00:00Z" };
const second = { ...first, path: "game-two.webm", startedAt: "2026-12-01T12:10:00Z" };
const combined = { ...first, path: "combined.webm" };

describe("recording across match boundaries", () => {
  it("starts the subsequent game before the last disk write or video attachment completes", async () => {
    let finishWrite!: () => void;
    const writeChain = new Promise<void>((resolve) => { finishWrite = resolve; });
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] };
    const nextStart = { platform: "atlas", payload: {} };
    const runtime = { platform: "atlas", source: "game-frame-direct", quality: "youtube", fileMimeType: "video/webm", stream, sourceStream: stream,
      recorder: {}, session: { id: "old" }, profile: { fps: 30 }, writeChain, pendingWrites: [writeChain], startedMs: Date.now() };
    const current = { current: runtime as object | null };
    const nextRuntime = { id: "new" };
    const startNext = vi.fn(() => { expect(stop).toHaveBeenCalled(); current.current = nextRuntime; });
    const finish = vi.fn(async () => first);
    const attach = vi.fn();
    const callback = rendererCallback("stopReplayVideoForDraft", {
      replayVideoRef: current, replayStartEventAfterRuntime: () => nextStart, takeReplayVideoSegmentsForDraft: async () => [],
      stopReplayShadowClipRuntime: async () => {}, stopMediaRecorderSafely: async () => "stopped",
      reportReplayVideoDebug: vi.fn(), maybeStartReplayVideo: startNext,
      window: { clearInterval: vi.fn(), clearTimeout: vi.fn(), riftlite: { finishReplayVideoCapture: finish } },
      pendingReplayVideoSegment: (video: unknown) => ({ video }), attachReplayVideoToDraft: attach, showActionFeedback: vi.fn()
    });
    const stopping = callback(draft);
    await vi.waitFor(() => expect(startNext).toHaveBeenCalledOnce());
    expect(finish).not.toHaveBeenCalled();
    finishWrite();
    await stopping;
    expect(finish).toHaveBeenCalledWith("old", expect.objectContaining({ normalizeNativeHigh: true }));
    expect(attach).toHaveBeenCalledWith(draft, [first]);
    expect(current.current).toBe(nextRuntime);
  });

  it("leaves another platform's recorder running when an older match is reviewed", async () => {
    const current = { current: { platform: "tcga" } };
    const attach = vi.fn();
    const stop = vi.fn();
    const callback = rendererCallback("stopReplayVideoForDraft", {
      replayVideoRef: current, takeReplayVideoSegmentsForDraft: async () => [first],
      attachReplayVideoToDraft: attach, stopMediaRecorderSafely: stop
    });
    await callback(draft);
    expect(attach).toHaveBeenCalledWith(draft, [first]);
    expect(stop).not.toHaveBeenCalled();
    expect(current.current.platform).toBe("tcga");
  });

  function attachmentHarness() {
    const merge = vi.fn(async () => combined);
    const attach = vi.fn<() => Promise<{ video: typeof first } | null>>().mockResolvedValue({ video: combined });
    const discard = vi.fn(async () => {});
    const callback = rendererCallback("attachReplayVideoToDraft", { mergedReplayVideoForDraft: merge,
      pendingReplayHotkeyFlagsRef: { current: [] }, consumePendingReplayFlags: vi.fn(), showActionFeedback: vi.fn(),
      window: { riftlite: { attachReplayVideo: attach, discardReplayVideo: discard, getReplays: async () => [] } },
      setReplays: vi.fn(), formatBytes: vi.fn() });
    return { merge, attach, discard, callback };
  }

  it("discards unwanted recordings before starting a conversion", async () => {
    const h = attachmentHarness();
    await h.callback({ ...draft, keepReplay: false }, [first, second]);
    expect(h.discard.mock.calls).toHaveLength(2);
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.attach).not.toHaveBeenCalled();
  });

  it("preserves both source files until the store confirms the joined video", async () => {
    const h = attachmentHarness();
    h.attach.mockResolvedValueOnce(null).mockResolvedValueOnce({ video: first });
    await expect(h.callback(draft, [first, second])).rejects.toThrow();
    await h.callback(draft, [first, second]);
    expect(h.discard).not.toHaveBeenCalled();
    await h.callback(draft, [first, second]);
    expect(h.discard).toHaveBeenCalledWith(first);
    expect(h.discard).toHaveBeenCalledWith(second);
  });

  it("keeps both originals when only one segment could be attached", async () => {
    const h = attachmentHarness();
    h.merge.mockResolvedValueOnce(first);
    h.attach.mockResolvedValueOnce({ video: first });
    await h.callback(draft, [first, second]);
    expect(h.discard).not.toHaveBeenCalled();
  });
});
