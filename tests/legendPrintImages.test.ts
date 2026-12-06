import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import registry from "../resources/riftbound_card_registry.json";
import { resolveBundledCardImage, resolveCardArtwork, resolveBundledDeckArtwork, resolveDeckCardArtwork } from "../src/renderer/cardArtwork";
import { generatedLegendPrintsSource } from "../scripts/generate-legend-prints.mjs";
import { LEGEND_PRINTS } from "../src/shared/generatedLegendPrints";
import { parseAtlasDeckTrackerFrame } from "../src/shared/atlasEventDeckTracker";
import { legendFromImageUrl, standardLegendPrintId } from "../src/shared/legendImages";
import { buildMulliganLabRegistry, mulliganLabLegendCodeFromSnapshot, mulliganLabLegendOptions } from "../src/shared/mulliganLab";
import { canonicalLegendName } from "../src/shared/legendNames";

describe("legend print image identification", () => {
  it("keeps the lightweight preload lookup synchronized with every packaged legend print and source alias", () => {
    expect(readFileSync(new URL("../src/shared/generatedLegendPrints.ts", import.meta.url), "utf8"))
      .toBe(generatedLegendPrintsSource(registry));
  });

  it("identifies every base, alternate and signed legend from its exact image URL, hash and collector code", () => {
    for (const [printId, name, urls, hashes] of LEGEND_PRINTS) {
      const legend = canonicalLegendName(name);
      expect(legend, printId).not.toBe("");
      for (const value of [printId, ...urls, ...hashes]) {
        expect(legendFromImageUrl(value), `${printId}: ${value}`).toBe(legend);
      }
      for (const url of urls) {
        expect(legendFromImageUrl(`${url}${url.includes("?") ? "&" : "?"}width=400`), printId).toBe(legend);
        expect(legendFromImageUrl(encodeURIComponent(url)), printId).toBe(legend);
      }
      if (printId.endsWith("*")) {
        for (const suffix of ["S", "-star", "%2A"]) {
          expect(legendFromImageUrl(`https://cards.example/${printId.slice(0, -1)}${suffix}.webp`), printId).toBe(legend);
        }
      }
    }
  });

  it("retains the distinct Wuju Bladesman and Wuju Master gameplay identities", () => {
    expect(legendFromImageUrl("OGS-019")).toBe("Master Yi, Wuju Bladesman");
    expect(legendFromImageUrl("UNL-191")).toBe("Master Yi, Wuju Master");
    expect(legendFromImageUrl("UNL-231S")).toBe("Master Yi, Wuju Master");
  });

  it("matches the picture on Atlas and keeps literal Korean collector IDs distinct", () => {
    const cards = new Map(registry.cards.map(card => [card.printId, card]));
    for (const [alias, printId] of [
      ["RAD-174AS", "RAD-174A*"], ["VEN-139AP", "VEN-139A"], ["KDA-001", "KDA-001*"],
      ["KDA-002", "KDA-002*"], ["KDA-003", "KDA-003*"], ["KDA-004", "KDA-004*"],
      ["W26-001", "W26-001"], ["OGN-303AS", "OGN-303A*"], ["/cards/OGN-303A.webp", "OGN-303A*"],
      ["OGN-303A", "OGN-303A"]
    ]) {
      const card = cards.get(printId)!;
      expect(legendFromImageUrl(alias), alias).toBe(canonicalLegendName(card.name));
      expect(resolveBundledCardImage(alias), alias).toBe(card.imageUrl);
    }
    expect(resolveCardArtwork("OGN-303A", "/cards/OGN-303A.webp")).toBe(cards.get("OGN-303A*")!.imageUrl);
    expect(resolveDeckCardArtwork({ cardId: "OGN-303A", imageUrl: "/cards/OGN-303A.webp" })).toBe(cards.get("OGN-303A*")!.imageUrl);
    expect(resolveBundledDeckArtwork({ cardId: "FND-251", imageUrl: cards.get("OGN-251")!.imageUrl })).toBe(cards.get("FND-251")!.imageUrl);
    expect(resolveBundledDeckArtwork({ cardId: "KDA-001", imageUrl: cards.get("OGN-255")!.imageUrl })).toBe(cards.get("KDA-001*")!.imageUrl);
    expect(resolveDeckCardArtwork({ cardId: "KDA-001", imageUrl: cards.get("OGN-255")!.imageUrl })).toBe(cards.get("KDA-001*")!.imageUrl);
  });

  it("keeps every verified legend available to deck analysis and keeps the usual artwork for name-only lookups", () => {
    const lab = buildMulliganLabRegistry(registry);
    for (const [id, name] of LEGEND_PRINTS) {
      expect(lab.byCode.get(id)?.name, id).toBe(name);
      expect(standardLegendPrintId(name), name).not.toBe("");
    }
    const options = new Map(mulliganLabLegendOptions(lab).map(card => [card.name, card.code]));
    expect(options.get("Jinx, Loose Cannon")).toBe("OGN-251");
    expect(options.get("Yasuo, Unforgiven")).toBe("OGN-259");
    expect(options.get("Seraphine, Starry-Eyed Songstress")).toBe("RAD-151");
    expect(mulliganLabLegendCodeFromSnapshot(JSON.stringify({ legendCode: "RAD-174AS" }), lab)).toBe("RAD-174A*");
    expect(mulliganLabLegendCodeFromSnapshot(JSON.stringify({ legendCode: "W26-001" }), lab)).toBe("W26-001");
  });

  it("recognizes an opponent from alternate legend artwork in an Atlas room without a name or code", () => {
    const art = registry.cards.find(card => card.printId === "RAD-168*")!.imageUrl;
    const result = parseAtlasDeckTrackerFrame({
      platform: "atlas",
      frame: {
        seq: 1, ts: 1791198000000, dir: "in", socketId: "legend-test",
        raw: JSON.stringify({
          type: "room_shell_sync",
          sessionDoc: {
            viewer: { role: "player", playerId: "local" },
            players: [{ id: "local" }, { id: "opponent", legend: { imageUrl: art } }],
          },
        }),
      },
    });
    expect(result.opponentLegend).toBe("Ekko");
  });

  it("does not treat champion units or unknown artwork as a legend", () => {
    const championUnit = registry.cards.find(card => card.printId === "RAD-015")!;
    expect(legendFromImageUrl(championUnit.imageUrl)).toBe("");
    expect(legendFromImageUrl(championUnit.printId)).toBe("");
    expect(legendFromImageUrl("https://cdn.piltoverarchive.com/temporary/unknown-legend.webp")).toBe("");
  });
});
