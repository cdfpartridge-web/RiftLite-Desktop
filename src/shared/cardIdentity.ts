import { ATLAS_LEGEND_PRINT_ALIASES } from "./generatedLegendPrints.js";

/**
 * Collector-code grammar used by Riot/RiftCodex image URLs.
 *
 * A print can be a numbered card, rune, token or special/promo card. Alternate
 * art suffixes are letters and signed cards are represented either by `*` in
 * a public code or `-star` in an image slug. The optional `/set-size` portion
 * of a public code is deliberately not part of the stable identity.
 */
const RIFTBOUND_PRINT_CODE_PATTERN =
  /^([A-Z][A-Z0-9]{1,4}-(?:(?:SP|R|T)\d{1,4}|\d{1,4}))([A-Z]?)(\*)?$/;
const atlasSpecialCodes = Object.keys(ATLAS_LEGEND_PRINT_ALIASES)
  .filter(code => !RIFTBOUND_PRINT_CODE_PATTERN.test(code))
  .sort((a, b) => b.length - a.length)
  .map(code => code.replace(/[^A-Z0-9-]/g, "\\$&"));
const codePatterns = [...atlasSpecialCodes, "[A-Z][A-Z0-9]{1,4}-(?:SP|R|T)?\\d{1,4}[A-Z]?(?:\\*|-STAR)?"];
const RIFTBOUND_CARD_CODE_PATTERN = new RegExp("(?:^|[^A-Z0-9])(" + codePatterns.join("|") + ")(?=$|[^A-Z0-9*])", "i");
const CARD_CODES_IN_LABEL = new RegExp("\\b(?:" + codePatterns.join("|") + ")(?:/\\d+(?:-(?:S-)?[A-Z]{2})?)?(?=$|[^A-Z0-9*])", "gi");
const ATLAS_CARD_IMAGE = /^(?:\/cards\/|https:\/\/play\.riftatlas\.com\/cards\/|https:\/\/assets\.riftatlas-workers\.com\/(?:cdn-cgi\/image\/[^/]+\/)?riftbound\/cards\/[^/]+\/)([^/?#\\]+)\.webp(?:[?#].*)?$/i;
const CANONICAL_RUNE_ART_CODES: Record<string, string> = {
  "01": "OGN-007",
  "02": "OGN-042",
  "03": "OGN-089",
  "04": "OGN-126",
  "05": "OGN-166",
  "06": "OGN-214"
};

export function riftboundCardCodeFromValue(value: string): string {
  const decoded = decodeLoose(String(value ?? ""));
  // A provider's filename can conflict with a real collector code (Korean Ahri).
  // Keep the literal print for bare IDs, and use the verified Atlas mapping only on Atlas art.
  const atlasId = decoded.match(ATLAS_CARD_IMAGE)?.[1]?.toUpperCase();
  if (atlasId && Object.hasOwn(ATLAS_LEGEND_PRINT_ALIASES, atlasId)) return ATLAS_LEGEND_PRINT_ALIASES[atlasId];
  // The Korean Ahri print marks the autograph after the set size.
  if (/(?:^|[^A-Z0-9])OGN-303A\/298-S-KR(?=$|[^A-Z0-9*])/i.test(decoded)) return "OGN-303A*";
  const code = decoded.match(RIFTBOUND_CARD_CODE_PATTERN)?.[1]?.toUpperCase() ?? "";
  return code.replace(/-STAR$/i, "*");
}

export function stripRiftboundCardCodes(label: string): string {
  return label.replace(CARD_CODES_IN_LABEL, " ");
}

export function riftboundBasePrintCode(value: string): string {
  const code = riftboundCardCodeFromValue(value);
  return (ATLAS_LEGEND_PRINT_ALIASES[code] ?? code).match(RIFTBOUND_PRINT_CODE_PATTERN)?.[1] ?? code;
}

/** Look up the exact code first. Atlas also spells a signed collector's star as S. */
export function riftboundCompatiblePrintCode(code: string): string {
  return ATLAS_LEGEND_PRINT_ALIASES[code] ?? (code.endsWith("S") ? code.slice(0, -1) + "*" : "");
}

export function riftboundCardCodeAliases(value: string): string[] {
  const code = riftboundCardCodeFromValue(value);
  if (!code) {
    return [];
  }
  const compatible = riftboundCompatiblePrintCode(code);
  const unsignedCode = (compatible || code).replace(/\*$/, "");
  return [...new Set([code, compatible, unsignedCode, riftboundBasePrintCode(code)].filter(Boolean))];
}

export function riftboundCanonicalArtCode(value: string): string {
  const code = riftboundCardCodeFromValue(value);
  const runeNumber = code.match(/^[A-Z]{2,5}-R(\d{1,3})[A-Z]?\*?$/)?.[1]?.padStart(2, "0") ?? "";
  return CANONICAL_RUNE_ART_CODES[runeNumber] ?? riftboundBasePrintCode(code);
}

function decodeLoose(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
