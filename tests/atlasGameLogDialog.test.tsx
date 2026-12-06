import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AtlasGameLogContent, AtlasGameLogDialog, copyAtlasGameLog, findBreakdownLogEntry } from "../src/renderer/AtlasGameLogDialog";
import type { AtlasGameLog } from "../src/shared/atlasGameLog";
import type { MatchDraft } from "../src/shared/types";

const empty: AtlasGameLog = { source: "none", partial: false, games: [] };

describe("Atlas game log reader", () => {
  const copyLog: AtlasGameLog = { source: "raw", partial: false, games: [
    { id: "one", gameNumber: 1, entries: [{ id: "a", time: "13:36", text: "Played Qiyana." }, { id: "b", time: "13:37", text: "Paid 1 Energy." }] },
    { id: "two", gameNumber: 2, entries: [{ id: "a", time: "13:38", text: "Played Qiyana again." }] },
  ] };

  it("copies the complete log through the desktop bridge without browser clipboard permission", async () => {
    const bridge = { writeClipboardText: vi.fn(async () => true) };
    expect(await copyAtlasGameLog(copyLog, bridge)).toBe(true);
    expect(bridge.writeClipboardText).toHaveBeenCalledWith("Game 1\n13:36 Played Qiyana.\n13:37 Paid 1 Energy.\n\nGame 2\n13:38 Played Qiyana again.");
  });

  it("copies only the selected game's search results", async () => {
    const bridge = { writeClipboardText: vi.fn(async () => true) };
    expect(await copyAtlasGameLog(copyLog, bridge, "one", "qiyana")).toBe(true);
    expect(bridge.writeClipboardText).toHaveBeenCalledWith("Game 1\n13:36 Played Qiyana.");
  });

  it("does not report success for a refused or failed clipboard write", async () => {
    expect(await copyAtlasGameLog(copyLog, { writeClipboardText: async () => false })).toBe(false);
    expect(await copyAtlasGameLog(copyLog, { writeClipboardText: async () => { throw new Error("IPC failed"); } })).toBe(false);
  });

  it("distinguishes loading, missing capture and failed reads", () => {
    expect(renderToStaticMarkup(<AtlasGameLogContent log={empty} loading />)).toContain("Loading captured game log");
    expect(renderToStaticMarkup(<AtlasGameLogContent log={empty} />)).toContain("No game log was saved");
    expect(renderToStaticMarkup(<AtlasGameLogContent log={empty} failed />)).toContain('role="alert"');
  });

  it("opens the exact requested game when the finished series is available", () => {
    const markup = renderToStaticMarkup(<AtlasGameLogContent log={copyLog} initialGameNumber={2} initialView="breakdown" />);
    expect(markup).toContain('aria-pressed="true">Game 2');
    expect(markup).toContain("Played Qiyana again.");
    expect(markup).not.toContain("Paid 1 Energy.");
  });

  it("waits for a missing game and leaves other saved games as an explicit choice", () => {
    const markup = renderToStaticMarkup(<AtlasGameLogContent log={copyLog} initialGameNumber={3} initialView="breakdown" onRetry={() => {}} />);
    expect(markup).toContain("Game 3 isn’t available in the saved capture yet");
    expect(markup).toContain("Check again");
    expect(markup).toContain("View Game 1");
    expect(markup).not.toContain("Played Qiyana");
    expect(renderToStaticMarkup(<AtlasGameLogContent log={copyLog} initialGameNumber={3} loading />)).toContain("Loading Game 3");
  });

  it("limits an in-progress series preview to the game that finished, including the log and copy scope", () => {
    const markup = renderToStaticMarkup(<AtlasGameLogContent log={copyLog} initialGameNumber={2} preview />);
    expect(markup).toContain("The series is still being recorded.");
    expect(markup).toContain("Played Qiyana again.");
    expect(markup).not.toContain("Paid 1 Energy.");
    expect(markup).not.toContain("All games");
    const missing = renderToStaticMarkup(<AtlasGameLogContent log={copyLog} initialGameNumber={3} preview />);
    expect(missing).toContain("Check Review → Matches after the series.");
    expect(missing).not.toContain("View Game");
    expect(missing).not.toContain("Played Qiyana");
  });

  it("shows the requested game's points in player order even before the log loads", () => {
    const match = {
      id: "preview", capturedAt: "2026-11-25T22:05:00Z", myChampion: "Nasus", opponentChampion: "Master Yi",
      games: [{gameNumber: 1, result: "Win", myPoints: 8, oppPoints: 7}, {gameNumber: 2, result: "Loss", myPoints: 0, oppPoints: 8}],
    } as MatchDraft;
    const show = (number: number, previewMatch = match) => renderToStaticMarkup(
      <AtlasGameLogDialog match={match} segments={[]} onClose={() => {}} initialGameNumber={number} previewInput={{match: previewMatch}} />
    );
    expect(show(1)).toContain("<strong>Game 1 · Nasus 8–7 Master Yi</strong>");
    expect(show(2)).toContain("<strong>Game 2 · Nasus 0–8 Master Yi</strong>");
    expect(show(3)).not.toContain("<strong>Game");
    expect(show(2, {...match, games: [{gameNumber: 2, result: "Loss", myPoints: NaN, oppPoints: 8}]})).not.toContain("<strong>Game");
    expect(show(2, {...match, games: [{gameNumber: 2, result: "Loss", myPoints: 3}]})).not.toContain("<strong>Game");
  });

  it("renders source text safely and identifies partial evidence", () => {
    const log: AtlasGameLog = { source: "captured", partial: true, games: [{ id: "g1", gameNumber: 1, entries: [
      { id: "one", time: "13:36", text: 'Moved <img src=x onerror="alert(1)"> to trash.' }
    ] }] };
    const markup = renderToStaticMarkup(<AtlasGameLogContent log={log} />);
    expect(markup).toContain("Only retained entries");
    expect(markup).toContain("&lt;img");
    expect(markup).not.toContain("<img");
    expect(markup).toContain("Copy log");
  });

  it("paginates large captures without truncating the available total", () => {
    const log: AtlasGameLog = { source: "raw", partial: false, games: [{ id: "g1", gameNumber: 1, entries:
      Array.from({ length: 451 }, (_, index) => ({ id: String(index), time: "13:36", text: `Original action ${index}` }))
    }] };
    const markup = renderToStaticMarkup(<AtlasGameLogContent log={log} />);
    expect(markup).toContain("451 entries");
    expect(markup).toContain("Original action 199");
    expect(markup).not.toContain("Original action 200");
    expect(markup).toContain('aria-label="Game log pages"');
  });

  it("jumps to native entry identity even when names or timestamps repeat", () => {
    const rows = [
      { id: "a", nativeId: "p1", turn: 4, at: 500, time: "", text: "Played Defy." },
      { id: "b", nativeId: "p2", turn: 4, at: 500, time: "", text: "Played Defy." },
    ];
    expect(findBreakdownLogEntry(rows, { logId: "p2", at: 500 })).toEqual({ entry: rows[1], exact: true });
  });

  it("keeps approximate log jumps on the selected turn and declines distant unlinked rows", () => {
    const rows = [
      { id: "a", turn: 5, at: 1_000, time: "", text: "Turn begins." },
      { id: "b", turn: 5, at: 20_000, time: "", text: "Turn ends." },
      { id: "c", turn: 6, at: 21_000, time: "", text: "Next turn." },
    ];
    expect(findBreakdownLogEntry(rows, { turn: 5, at: 21_000 })).toEqual({ entry: rows[1], exact: false });
    expect(findBreakdownLogEntry(rows, { turn: 12, at: 180_000 })).toBeUndefined();
    expect(findBreakdownLogEntry(rows, {})).toBeUndefined();
  });

  it("keeps decision pins and incomplete game data available when the transcript is empty", () => {
    const log: AtlasGameLog = { source: "raw", partial: true, games: [{ id: "a", gameNumber: 1, entries: [], breakdown: {
      partial: true, players: ["LeBlanc", "Jax"], scores: [{ turn: 2, values: [0,1] }, { turn: 3, values: [1,1], gapBefore: true }],
      points: [], resources: [], hand: [], spells: [], handComplete: false, spellsComplete: false,
      markers: [{ id: "m", turn: 2, label: "Review this play", note: "" }],
    } }] };
    const markup = renderToStaticMarkup(<AtlasGameLogContent log={log} initialView="breakdown" />);
    expect(markup).toContain("Game breakdown");
    expect(markup).toContain("Show decision on turn 2");
    expect(markup).toContain("No log entries were retained");
    expect(markup).toContain('d="M 0 98 M 100 86.375"');
  });
});
