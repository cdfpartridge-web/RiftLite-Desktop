import { describe, expect, it } from "vitest";
import {
  riftboundBasePrintCode,
  riftboundCardCodeAliases,
  riftboundCardCodeFromValue,
  riftboundCanonicalArtCode,
  stripRiftboundCardCodes
} from "../src/shared/cardIdentity";

describe("Riftbound card print identity", () => {
  it.each([
    ["https://cards.test/UNL-089A.webp", "UNL-089A", "UNL-089"],
    ["[UNL-R03A]", "UNL-R03A", "UNL-R03"],
    ["SFD-R06B", "SFD-R06B", "SFD-R06"],
    ["https://cards.test/UNL-T01.webp", "UNL-T01", "UNL-T01"],
    ["https://cards.test/OGN-SP003B.webp", "OGN-SP003B", "OGN-SP003"],
    ["UNL-226*/219", "UNL-226*", "UNL-226"],
    ["https://cards.test/UNL-226-star.webp", "UNL-226*", "UNL-226"],
    ["https://cards.test/UNL-226%2A.webp", "UNL-226*", "UNL-226"],
    ["UNL-226", "UNL-226", "UNL-226"],
    ["W26-001", "W26-001", "W26-001"]
  ])("extracts %s and derives its base printing", (value, expectedCode, expectedBase) => {
    expect(riftboundCardCodeFromValue(value)).toBe(expectedCode);
    expect(riftboundBasePrintCode(value)).toBe(expectedBase);
  });

  it("returns exact and base aliases for signed and overnumbered rune prints", () => {
    expect(riftboundCardCodeAliases("UNL-089A")).toEqual(["UNL-089A", "UNL-089"]);
    expect(riftboundCardCodeAliases("SFD-R06B")).toEqual(["SFD-R06B", "SFD-R06"]);
    expect(riftboundCardCodeAliases("UNL-226*")).toEqual(["UNL-226*", "UNL-226"]);
    expect(riftboundCardCodeAliases("UNL-R03A-star")).toEqual(["UNL-R03A*", "UNL-R03A", "UNL-R03"]);
    expect(riftboundCardCodeAliases("UNL-226")).toEqual(["UNL-226"]);
  });

  it("keeps Atlas's registered promo filenames separate from literal collector codes", () => {
    expect(riftboundCardCodeFromValue("/cards/OGN-303A.webp")).toBe("OGN-303A*");
    expect(riftboundCardCodeFromValue("https://assets.riftatlas-workers.com/cdn-cgi/image/width=192/riftbound/cards/small-v2/OGN-303A.webp")).toBe("OGN-303A*");
    expect(riftboundCardCodeFromValue("OGN-303A")).toBe("OGN-303A");
    expect(riftboundCardCodeFromValue("OGN-303a/298-S-KR")).toBe("OGN-303A*");
    expect(riftboundCardCodeFromValue("OGN-303a/298-KR")).toBe("OGN-303A");
    expect(riftboundCardCodeFromValue("https://cards.test/OGN-303A.webp")).toBe("OGN-303A");
    expect(riftboundCardCodeAliases("VEN-139AP").slice(0, 2)).toEqual(["VEN-139AP", "VEN-139A"]);
    expect(riftboundCardCodeAliases("RAD-174AS").slice(0, 2)).toEqual(["RAD-174AS", "RAD-174A*"]);
    expect(riftboundCardCodeAliases("KDA-004").slice(0, 2)).toEqual(["KDA-004", "KDA-004*"]);
    expect(stripRiftboundCardCodes("Ahri OGN-303AS/298").trim()).toBe("Ahri");
    expect(stripRiftboundCardCodes("Ahri OGN-303a/298-S-KR").trim()).toBe("Ahri");
    expect(stripRiftboundCardCodes("Yasuo W26-001").trim()).toBe("Yasuo");
  });

  it.each([
    "1UNL-226",
    "UNL-226garbage",
    "RAD-111AS",
    "VEN-110AP",
    "UNL-nope",
    "card-UNL-R",
    "UNL-SP"
  ])("does not fuzzy-match malformed collector code %s", (value) => {
    expect(riftboundCardCodeFromValue(value)).toBe("");
  });

  it.each([
    ["UNL-R01A", "OGN-007"],
    ["SFD-R03A", "OGN-089"],
    ["SFD-R06B", "OGN-214"],
    ["UNL-R03A-star", "OGN-089"],
    ["UNL-089A", "UNL-089"],
    ["UNL-226", "UNL-226"]
  ])("selects available canonical artwork for %s", (value, expected) => {
    expect(riftboundCanonicalArtCode(value)).toBe(expected);
  });
});
