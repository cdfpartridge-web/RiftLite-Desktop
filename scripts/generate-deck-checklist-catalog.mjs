// Rebuild the offline print reference from Riot's English card gallery export.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const resources = new URL("../resources/", import.meta.url);
if (!process.argv[2]) throw new Error("Pass the English Riot gallery JSON file.");
const gallery = JSON.parse(readFileSync(process.argv[2], "utf8"));
const registry = JSON.parse(readFileSync(new URL("riftbound_card_registry.json", resources), "utf8"));
const registryPrints = new Map(registry.cards.map(card => [card.printId.toUpperCase(), card]));
const result = gallery.map(card => {
  const code = card.publicCode.split("/")[0].toUpperCase();
  const known = registryPrints.get(code);
  const officialName = [card.name, card.subtitle].filter(Boolean).join(", ");
  const domains = card.name === "Pillaged Armory" && code.startsWith("RAD-073")
    ? ["Body"] : card.domain.values.map(item => item.label === "Colorless" ? "Colourless" : item.label);
  const legend = card.cardType.type.some(type => type.id === "legend");
  const names = [...new Set([officialName, known?.name, ...(known?.aliases ?? []), ...(legend ? [known?.champion] : [])].filter(Boolean))];
  const images = [...new Set([known?.imageHash, ...known?.imageHashAliases ?? []].filter(Boolean))];
  return { code, names, set: card.set.value.label, rarity: card.rarity.value.label, domains, images, legend };
});
if (new Set(result.map(card => card.code)).size !== result.length) throw new Error("Gallery has ambiguous collector codes.");
writeFileSync(fileURLToPath(new URL("deck_checklist_prints.json", resources)), "[\n"+result.sort((a,b) => a.code.localeCompare(b.code)).map(row=>JSON.stringify(row)).join(",\n")+"\n]\n");
