import cardRegistryData from "../../resources/riftbound_card_registry.json";
import {
  riftboundCardCodeAliases,
  riftboundCardCodeFromValue,
  riftboundCompatiblePrintCode,
  riftboundCanonicalArtCode
} from "../shared/cardIdentity";
import { deckTrackerImageUrlFromId } from "../shared/deckTracker";
import { standardLegendPrintId } from "../shared/legendImages";

const CARD_IMAGE_BY_CODE: ReadonlyMap<string, string> = new Map(
  cardRegistryData.cards.flatMap((card) => {
    const code = riftboundCardCodeFromValue(card.printId);
    const imageUrl = card.imageUrl.trim();
    return code && imageUrl ? [[code, imageUrl] as const] : [];
  })
);
const CAPTURED_ART_ALIASES = new Map(cardRegistryData.cards.flatMap(card =>
  "imageUrlAliases" in card && Array.isArray(card.imageUrlAliases)
    ? card.imageUrlAliases.map(url => [imageAliasKey(url), card.printId] as const) : []
));

type RegistryCard = (typeof cardRegistryData.cards)[number];
const legendPrints = new Map<string, RegistryCard>();
const legendImages = new Map<string, { card: RegistryCard; url: string } | null>();
for (const card of cardRegistryData.cards) {
  if (card.type !== "Legend") continue;
  legendPrints.set(card.printId, card);
  for (const url of [card.imageUrl, ...("imageUrlAliases" in card ? card.imageUrlAliases ?? [] : [])]) {
    const key = imageAliasKey(url);
    const previous = legendImages.get(key);
    legendImages.set(key, previous === undefined || previous?.card === card ? { card, url } : null);
  }
}

function imageAliasKey(url: string): string {
  return url.split(/[?#]/)[0];
}

function legendPrint(code: string) {
  return legendPrints.get(code) ?? legendPrints.get(riftboundCompatiblePrintCode(code));
}

/** Imports and captures can carry the standard legend ID alongside the selected print's image. */
function registeredLegendImage(code: string, source: string): string {
  if (!source) return "";
  const declared = legendPrint(code);
  if (code && !declared) return "";
  const registered = legendImages.get(imageAliasKey(source));
  if (registered === null) return "";
  const pictured = registered?.card ?? legendPrint(riftboundCardCodeFromValue(source));
  if (!pictured) return "";
  if (declared && declared !== pictured) {
    if (declared.name !== pictured.name) return declared.imageUrl;
    if (declared.printId !== standardLegendPrintId(declared.name) && pictured.printId !== declared.printId + "*") return declared.imageUrl;
  }
  return registered?.url ?? pictured.imageUrl;
}

/** Home and deck-share art must come from the bundled catalogue. */
export function resolveBundledDeckArtwork(card: { cardId?: string; imageUrl?: string }): string {
  const code = riftboundCardCodeFromValue(card.cardId ?? "");
  return registeredLegendImage(code, card.imageUrl ?? "") || resolveBundledCardImage(code) || resolveBundledCardImage(card.imageUrl ?? "");
}

/** Fallback aliases are queried in order, never registered over exact prints. */
export function resolveBundledCardImage(
  value: string,
  imageByCode: ReadonlyMap<string, string> = CARD_IMAGE_BY_CODE
): string {
  const code = riftboundCardCodeFromValue(value);
  const exact = exactPrintImage(code, imageByCode);
  if (exact) return exact;
  for (const alias of riftboundCardCodeAliases(value)) {
    const image = imageByCode.get(alias);
    if (image) return image;
  }
  const canonicalArtCode = riftboundCanonicalArtCode(value);
  return canonicalArtCode ? imageByCode.get(canonicalArtCode) || "" : "";
}

/** A captured/imported image must not lose to a different bundled printing. */
export function resolveCardArtwork(
  value: string,
  sourceImageUrl = "",
  imageByCode: ReadonlyMap<string, string> = CARD_IMAGE_BY_CODE
): string {
  const code = riftboundCardCodeFromValue(value) || riftboundCardCodeFromValue(sourceImageUrl);
  const aliasCode = CAPTURED_ART_ALIASES.get(imageAliasKey(sourceImageUrl));
  if (aliasCode && (!code || aliasCode === code)) return sourceImageUrl;
  const selectedLegend = imageByCode === CARD_IMAGE_BY_CODE && registeredLegendImage(code, sourceImageUrl);
  if (selectedLegend) return selectedLegend;
  return exactPrintImage(code, imageByCode) || sourceImageUrl || resolveBundledCardImage(code, imageByCode);
}

function exactPrintImage(code: string, imageByCode: ReadonlyMap<string, string>): string {
  return imageByCode.get(code) || imageByCode.get(riftboundCompatiblePrintCode(code)) || "";
}

/** Presentation only: card keys, grouping, quantities and saved data stay intact. */
export function resolveDeckCardArtwork(card: {
  cardId?: string;
  code?: string;
  imageUrl?: string;
}): string {
  const code = riftboundCardCodeFromValue(card.cardId || "") || riftboundCardCodeFromValue(card.code || "");
  // Imports can deliberately pair a base ID with selected alternate artwork.
  // Repair only our recognisable generated base URL for a different print.
  const sourceImageUrl = card.imageUrl || "";
  const legendArt = registeredLegendImage(code, sourceImageUrl);
  if (legendArt) return legendArt;
  const generatedBaseImage = code !== riftboundCanonicalArtCode(code)
    && sourceImageUrl === deckTrackerImageUrlFromId(code);
  if (sourceImageUrl && !generatedBaseImage) return sourceImageUrl;
  return resolveCardArtwork(code, card.imageUrl)
    || deckTrackerImageUrlFromId(code);
}
