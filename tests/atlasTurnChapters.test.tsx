import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AtlasEvidenceFrame, AtlasEvidenceGame } from "../src/shared/atlasBreakdownEvidence";
import { gameBreakdown } from "../src/shared/atlasGameBreakdown";
import { atlasTurnChapters } from "../src/shared/atlasTurnChapters";
import { AtlasGameLogContent } from "../src/renderer/AtlasGameLogDialog";
import type { AtlasGameLogGame } from "../src/shared/atlasGameLog";

const players = [
  { id: "a", name: "Local" },
  { id: "b", name: "Other" },
];
const frame = (seq: number, changes: Partial<AtlasEvidenceFrame>): AtlasEvidenceFrame => ({
  seq,
  at: seq * 1000,
  turn: 3,
  activePlayerId: "a",
  operations: [],
  actionType: "",
  gap: false,
  undone: false,
  reversesSeqs: [],
  logs: [],
  ...changes,
});
const play = (id: string, name: string, type = "unit") => ({ id, name, type });
const pending = { zone: "battlefieldA", attackerPlayerId: "a", turnNumber: 3, stage: "attacker_focus" };
const base = {
  players: players.map((p, i) => ({
    ...p,
    seat: i,
    selectedBattlefield: i === 0 ? "Training Grounds" : "Monastery of Hirana",
    board: {
      score: 0,
      battlefieldA: i ? [] : [play("sentry", "Sentry")],
      hand: i ? [play("secret", "Private opponent card")] : [],
    },
  })),
  targetArrowsByPlayer: {},
  chainEntries: [],
};
const native = (frames: AtlasEvidenceFrame[]): AtlasEvidenceGame => ({
  gameNumber: 1,
  gameInstanceId: "room",
  players,
  viewerPlayerId: "a",
  perspectiveRestricted: false,
  frames,
  partial: false,
  ended: true,
});
const setContest = (value: unknown) => ({
  op: "set_room_fields",
  fields: { pendingBattlefieldConquerAssist: value },
});
const cast = (id: string, name: string, by = "a", target?: string) => ({
  op: "chain_insert",
  entries: [
    {
      id,
      byPlayerId: by,
      sourceCardId: id + "-source",
      card: play(id + "-card", name, "spell"),
      targetChainEntryId: target,
    },
  ],
});
const line = (id: string, text: string, at: number) => ({ id, text, at });
const event = (id: string, text: string) => ({ id: "g-" + id, nativeId: id, text, time: "", at: 2500 });
describe("turn chapters from retained Atlas evidence", () => {
  it("groups the chain in play order, retains participants and explicit targets, and resolves a changed conquer confirmation in the same exchange", () => {
    const raw = native([
      frame(0, { snapshot: base }),
      frame(1, { operations: [setContest(pending)] }),
      frame(2, {
        operations: [cast("first", "Discipline")],
        logs: [line("p1", "Local played Discipline.", 2000)],
      }),
      frame(3, {
        operations: [cast("counter", "Defy", "b", "first")],
        logs: [line("p2", "Other played Defy.", 3000)],
      }),
      frame(4, {
        actionType: "target_arrow_add",
        actorId: "b",
        operations: [
          {
            op: "set_room_fields",
            fields: {
              targetArrowsByPlayer: {
                b: [
                  { sourceCardId: "counter-source", targetCardId: "sentry" },
                  { sourceCardId: "counter-source", targetCardId: "secret" },
                ],
              },
            },
          },
        ],
      }),
      frame(5, {
        operations: [setContest({ ...pending, attackerPlayerId: "b", stage: "attacker_confirm_conquer" })],
      }),
      frame(6, {
        operations: [setContest(null)],
        logs: [line("won", "Other conquered Training Grounds and scored 1.", 6000)],
      }),
      frame(7, { operations: [setContest(pending)] }),
      frame(8, {
        gap: true,
        operations: [setContest(null)],
        logs: [line("later", "Local conquered Training Grounds and scored 1.", 8000)],
      }),
    ]);
    const game: AtlasGameLogGame = {
      id: "g",
      gameNumber: 1,
      entries: [event("p1", "Local played Discipline."), event("p2", "Other played Defy.")],
    };
    game.breakdown = gameBreakdown(raw, undefined, undefined, game, false);
    expect(game.breakdown.showdowns).toHaveLength(2);
    const [first, second] = game.breakdown.showdowns!;
    expect(first).toMatchObject({
      turn: 3,
      battlefield: "Training Grounds",
      units: [{ name: "Sentry", player: "Local" }],
      arrows: [{ source: "Defy", target: "Sentry" }],
      logIds: ["p1", "p2", "won"],
      outcome: "Other conquered Training Grounds and scored 1.",
    });
    expect(first.spellIds.map((id) => game.breakdown!.spells.find((s) => s.id === id)!.name)).toEqual([
      "Discipline",
      "Defy",
    ]);
    expect(game.breakdown.spells[1]).toMatchObject({ target: "Discipline", pending: ["Discipline"] });
    expect(second.outcome).toBeUndefined();
    expect(JSON.stringify(game.breakdown.showdowns)).not.toContain("Private opponent card");
    const [chapter] = atlasTurnChapters(game);
    expect(chapter.entries).toEqual(game.entries);
    expect(chapter.turn).toBe(3);
    expect(chapter.showdowns).toHaveLength(2);
  });
  it("keeps setup and uncertain log times outside numbered turns, including old rows seen only in a reconnect snapshot", () => {
    const game: AtlasGameLogGame = {
      id: "g",
      gameNumber: 1,
      entries: [
        event("snap", "Previously recorded play"),
        event("end", "Passed priority"),
        event("ordinary", "Local played Sentry."),
      ],
    };
    game.breakdown = gameBreakdown(
      native([
        frame(1, { snapshot: base, logs: [line("snap", "Previously recorded play", 20)] }),
        frame(2, { actionType: "end_turn", turn: 4, logs: [line("end", "Passed priority", 2000)] }),
        frame(3, { turn: 4, logs: [line("ordinary", "Local played Sentry.", 3000)] }),
      ]),
      undefined,
      undefined,
      game,
      false,
    );
    const chapters = atlasTurnChapters(game);
    expect(chapters.find((c) => !c.turn)?.entries.map((e) => e.nativeId)).toEqual(["snap", "end"]);
    expect(chapters.find((c) => c.turn === 4)?.entries.map((e) => e.nativeId)).toEqual(["ordinary"]);
  });
  it("lists notes without trustworthy turn evidence separately and never makes up a score transition across a gap", () => {
    const game: AtlasGameLogGame = { id: "g", gameNumber: 1, entries: [{ ...event("t", "Play"), turn: 2 }] };
    game.breakdown = {
      partial: true,
      players: ["A", "B"],
      scores: [
        { turn: 1, values: [1, 0] },
        { turn: 2, values: [3, 1], gapBefore: true },
      ],
      hand: [],
      resources: [],
      points: [],
      spells: [],
      handComplete: false,
      spellsComplete: false,
      markers: [
        { id: "a", label: "Other moment", note: "Look again" },
        { id: "b", label: "Here", note: "", logId: "t" },
      ],
    };
    const chapters = atlasTurnChapters(game);
    expect(chapters.find((c) => !c.turn)?.markers[0].label).toBe("Other moment");
    expect(chapters.find((c) => c.turn === 2)).toMatchObject({ markers: [{ label: "Here" }], score: [3, 1] });
    expect(chapters.find((c) => c.turn === 2)?.previousScore).toBeUndefined();
    const markup = renderToStaticMarkup(
      <AtlasGameLogContent log={{ games: [game], source: "raw", partial: true }} />,
    );
    expect(markup).toContain('aria-label="Filter turn chapters"');
    expect(markup).toContain("Original log");
    expect(markup).toContain("My notes");
    expect(markup).toContain('aria-label="Turn 2"');
    expect(markup).toContain("aria-describedby=");
  });
});
