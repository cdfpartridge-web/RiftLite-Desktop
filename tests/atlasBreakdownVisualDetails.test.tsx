import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HandView, Resources, SpellView } from "../src/renderer/AtlasGameBreakdown";
import { ReviewCardThumbnail } from "../src/renderer/ReviewCardThumbnail";
import type { AtlasGameBreakdown } from "../src/shared/atlasGameBreakdown";

const base: AtlasGameBreakdown = {
  partial: true, players: ["Nasus", "Master Yi"], hand: [], spells: [], points: [],
  scores: [], resources: [], markers: [], handComplete: false, spellsComplete: false,
};
const onMoment = () => {};

describe("visual post-game detail views", () => {
  it("uses the local registered illustration and leaves unknown card names without invented artwork", () => {
    const html = renderToStaticMarkup(<ReviewCardThumbnail name=" Hidden Blade " />);
    expect(html).toContain('alt=""');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain("ogn-");
    expect(html).not.toMatch(/https?:\/\//);
    expect(renderToStaticMarkup(<ReviewCardThumbnail name="This card was not revealed" />)).toBe("");
  });
  it("separates cards sent back from their replacements and keeps distinct copies", () => {
    const hand: AtlasGameBreakdown["hand"] = [
      { id: "first", name: "Sacrifice", opening: "returned", entry: "opening", outcome: "returned",
        entered: { at: 100 }, exited: { at: 120 }, lowerBound: false },
      { id: "second", name: "Sacrifice", opening: "replacement", entry: "drawn", outcome: "played",
        entered: { at: 121 }, exited: { turn: 10 }, lowerBound: false },
      { id: "later", name: "Hidden Blade", entry: "drawn", outcome: "played",
        entered: { turn: 4 }, exited: { turn: 7 }, lowerBound: false },
    ];
    const html = renderToStaticMarkup(<HandView breakdown={{ ...base, hand }} onMoment={onMoment} />);
    expect(html.match(/<strong>Sacrifice<\/strong>/g)).toHaveLength(2);
    expect(html).toContain("Sent back");
    expect(html).toContain("Mulligan replacements");
    expect(html).toContain("Played · T10");
    expect(html).not.toContain("Hidden Blade");
  });

  it("shows a chain exchange for any card and reports targets only where recorded", () => {
    const spells: AtlasGameBreakdown["spells"] = [
      { id: "a", name: "Sacrifice", actor: "Nasus", pending: [], combatTrick: false, turn: 5 },
      { id: "b", name: "Punch First", actor: "Master Yi", pending: ["Sacrifice"], combatTrick: true, turn: 5, logId: "b" },
      { id: "c", name: "Rune Prison", actor: "Nasus", pending: [], target: "Sentry", combatTrick: true },
    ];
    const html = renderToStaticMarkup(<SpellView breakdown={{ ...base, spells }} onMoment={onMoment} />);
    expect(html).toContain("Played onto a chain");
    expect(html).toContain("Turn 5, 2 recorded spell plays");
    expect(html).toContain("Already on the chain");
    expect(html).toContain("Target unrecorded");
    expect(html).toContain("Recorded target · Sentry");
    expect(html).toContain("Show Punch First played in game log");
    expect(html).not.toContain("Defy");
  });

  it("pairs ready runes with this player's confirmed payments on the immediately following turn", () => {
    const resources: AtlasGameBreakdown["resources"] = [
      { kind: "turn-end", side: 0, turn: 4, text: "End turn", ready: 2 },
      { kind: "payment", side: 0, turn: 5, text: "Paid", energy: 2, onOpponentTurn: true },
      { kind: "payment", side: 1, turn: 5, text: "Paid", energy: 6 },
      { kind: "turn-end", side: 0, turn: 6, text: "End turn", ready: 0 },
      { kind: "payment", side: 0, turn: 7, text: "Paid", power: 4 },
    ];
    const html = renderToStaticMarkup(<Resources breakdown={{ ...base, resources }} onMoment={onMoment} />);
    expect(html).toContain("2 runes ready");
    expect(html).toContain("Paid 2 Energy");
    expect(html).toContain("0 runes ready");
    expect(html).toContain("No follow-up payment recorded");
    expect(html).not.toContain("Paid 4 Power");
    expect(html).not.toContain("Paid 6 Energy");
  });
});
