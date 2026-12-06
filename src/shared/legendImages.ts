import { riftboundCardCodeAliases } from "./cardIdentity.js";
import { LEGEND_PRINTS } from "./generatedLegendPrints.js";
import { canonicalLegendName } from "./legendNames.js";

const LEGEND_BY_PRINT = new Map<string, string>();
const LEGEND_BY_IMAGE = new Map<string, string>();
const LEGEND_BY_HASH = new Map<string, string>();

for (const [printId, name, urls, hashes] of LEGEND_PRINTS) {
  const legend = canonicalLegendName(name);
  if (!legend) continue;
  addLegendIdentity(LEGEND_BY_PRINT, printId, legend);
  for (const url of urls) {
    addLegendIdentity(LEGEND_BY_IMAGE, decodeLoose(url).split(/[?#]/)[0], legend);
    addLegendIdentity(LEGEND_BY_HASH, imageHash(url), legend);
  }
  for (const hash of hashes) addLegendIdentity(LEGEND_BY_HASH, hash.toLowerCase(), legend);
}

function addLegendIdentity(index: Map<string, string>, key: string, legend: string): void {
  if (!key) return;
  // Conflicting source images must not identify either player's legend.
  const previous = index.get(key);
  index.set(key, previous === undefined || previous === legend ? legend : "");
}

function riftAtlasCardImageUrl(cardCode: string): string {
  return `https://assets.riftatlas-workers.com/cdn-cgi/image/width=192,quality=85,format=auto,fit=scale-down/riftbound/cards/small-v2/${cardCode}.webp`;
}

const LEGEND_IMAGE_URLS: Record<string, string> = {
  "Riven": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/342befcaab98642a2348bd2f6fdb92c68563b6d7-744x1039.png?accountingTag=RB",
  "Evelynn": "https://cdn.piltoverarchive.com/cards/RAD-153.webp",
  "Mordekaiser": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/90ec3319518771820909592eee963d34dab037bc-744x1039.png?accountingTag=RB",
  "Ekko": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/8ca3ef446631784ce1d261e30f6a163843ffcb2b-744x1039.png?accountingTag=RB",
  "Ziggs": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/69899f4d5e05ff0a060b9f38894cd77f9e17d195-744x1039.png?accountingTag=RB",
  "Orianna": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/d1f940425d4d913d8f56c017254343bc898f4892-744x1039.png?accountingTag=RB",
  "K'Sante": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/190a27bf844fa21105824efc19de4e71c3137df6-744x1039.png?accountingTag=RB",
  "Seraphine": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/399262205b15aa3b6306eb1d80a308791dcbe2ca-744x1039.png?accountingTag=RB",
  "Jarvan IV": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/e85c005f938e44655f926bb406a47359ae51ecc1-744x1039.png?accountingTag=RB",
  "Ahri": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-255/full-desktop-2x.avif",
  "Akali": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/0d53b477ed43fb9bbed84858443a606b2b51a2b5-744x1039.png?accountingTag=RB&auto=format&fit=fill&q=80&w=444",
  "Ambessa": riftAtlasCardImageUrl("VEN-153"),
  "Annie": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGS/cards/OGS-017/full-desktop-2x.avif",
  "Azir": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/42c04e4d7ef5d7395494587c2e15ac945b37b71e-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Darius": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-253/full-desktop-2x.avif",
  "Diana": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/8bd4006c34aa020211e501e3cb7ee14ab5b4c41f-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Draven": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/5a06fcd2cadbdb574d34d210ca97441ec33c9277-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Ezreal": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/3ba4f1d3d61d80e7becc9d046e1974f17bff4b10-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Fiora": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/720df5a56619a6b53aa1217cb84446f2469b40e5-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Garen": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGS/cards/OGS-023/full-desktop-2x.avif",
  "Irelia": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/8258072391bbb8d24e9d6e603c3ba1434979a911-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Ivern": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/d200178cde5075990f7ca1856675d02c4c2538be-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Jax": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/941f72a422e0143524b3dd0cba1fd87e4286ecb4-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Jhin": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/47f10693258104e9373396165e335014bf5783a2-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Jinx": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-251/full-desktop-2x.avif",
  "Jayce": riftAtlasCardImageUrl("VEN-149"),
  "Kai'Sa": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-247/full-desktop-2x.avif",
  "Kennen": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/0eab83392b310417d2630d50a3bfee3dd02b31c4-744x1039.png?accountingTag=RB&auto=format&fit=fill&q=80&w=444",
  "Kha'Zix": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/ffed0102adcae6fe01d173042487ea85ebe899bc-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "LeBlanc": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/656450f89be4dc253438a4e0af7f7638ed5f90b2-744x1039.png?accountingTag=RB&auto=format&fit=fill&q=80&w=744",
  "Lee Sin": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-257/full-desktop-2x.avif",
  "Leona": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-261/full-desktop-2x.avif",
  "Lillia": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/5099aa2938091dfcc54277877e320a7f83aeeec1-744x1039.png?accountingTag=RB&auto=format&fit=fill&q=80&w=744",
  "Lucian": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/eb2a5262da6044c041ba87becae1dc71d58b2bf7-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Lux": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGS/cards/OGS-021/full-desktop-2x.avif",
  "Master Yi": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/557e41d84ac36ffa2bf805deda159f45e0a815f9-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Master Yi, Wuju Master": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/557e41d84ac36ffa2bf805deda159f45e0a815f9-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Master Yi, Wuju Bladesman": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGS/cards/OGS-019/full-desktop-2x.avif",
  "Mel": riftAtlasCardImageUrl("VEN-151"),
  "Miss Fortune": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-267/full-desktop-2x.avif",
  "Nasus": riftAtlasCardImageUrl("VEN-145"),
  "Ornn": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/883dab66da8ed5ab39d968ed7fcaebd5ebaf3d43-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Poppy": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/41321ddb3b1c63492285d1c3d067ee42ade502e4-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Pyke": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/b4095d98aff998fda5a08d4c32e97a2a66ccf1e6-744x1039.png?accountingTag=RB&auto=format&fit=fill&q=80&w=744",
  "Rek'Sai": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/968eb5c484a25bbebd162f31736024b4ff3b0d07-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Renata Glasc": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/5df25d5a1351d0a97e103ef8e155991297b86ca9-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Renekton": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/7620595b36b40a0c3d05c4c5469b016d1c18c6f2-744x1039.png?accountingTag=RB&auto=format&fit=fill&q=80&w=444",
  "Rengar": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/1f80a016015ebc77bd3d23ce471e364d70698279-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Rumble": riftAtlasCardImageUrl("SFD-181"),
  "Sett": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-269/full-desktop-2x.avif",
  "Shen": riftAtlasCardImageUrl("VEN-147"),
  "Sivir": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/743887bce0027f549b85bf023475c3587a005581-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Teemo": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-263/full-desktop-2x.avif",
  "Vex": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/d044ea46fa38cff80c39fdb0b890dd7226c22b89-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Vi": "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/08c48ad82381bb5830a0b413d7a2f25dd2b20d76-744x1039.png?auto=format&fit=fill&q=80&w=744",
  "Viktor": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-265/full-desktop-2x.avif",
  "Volibear": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-249/full-desktop-2x.avif",
  "Yasuo": "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-259/full-desktop-2x.avif",
  "Zed": riftAtlasCardImageUrl("VEN-143")
};

const LEGEND_CARD_CODE_MAP: Record<string, string> = {
  "RAD-143": "Mordekaiser",
  "RAD-168": "Ekko",
  "RAD-168*": "Ekko",
  "RAD-170": "Mordekaiser",
  "RAD-139": "Ekko",
  "RAD-141": "Ziggs",
  "RAD-145": "Orianna",
  "RAD-147": "K'Sante",
  "RAD-151": "Seraphine",
  "RAD-155": "Jarvan IV",
  "RAD-169": "Ziggs",
  "RAD-169*": "Ziggs",
  "RAD-171": "Orianna",
  "RAD-171*": "Orianna",
  "RAD-172": "K'Sante",
  "RAD-174": "Seraphine",
  "RAD-174*": "Seraphine",
  "RAD-176": "Jarvan IV",
  "SFD-181": "Rumble",
  "SFD-240": "Rumble",
  "VEN-139": "Akali",
  "VEN-189": "Akali",
  "VEN-141": "Renekton",
  "VEN-190": "Renekton",
  "VEN-143": "Zed",
  "VEN-191": "Zed",
  "VEN-145": "Nasus",
  "VEN-192": "Nasus",
  "VEN-147": "Shen",
  "VEN-193": "Shen",
  "VEN-149": "Jayce",
  "VEN-194": "Jayce",
  "VEN-151": "Mel",
  "VEN-195": "Mel",
  "VEN-153": "Ambessa",
  "VEN-196": "Ambessa",
  "VEN-155": "Kennen",
  "VEN-197": "Kennen"
};

export function legendImageUrl(legend: string): string {
  return LEGEND_IMAGE_URLS[legend] ?? LEGEND_IMAGE_URLS[legend.split(",")[0]?.trim() ?? ""] ?? "";
}

const standardPrints = new Map<string, string>();
for (const [printId, name, urls, hashes] of LEGEND_PRINTS) {
  const legend = canonicalLegendName(name);
  const art = legendImageUrl(legend).split(/[?#]/)[0];
  if (cardCodes(art)[0] === printId || urls.some(url => url.split(/[?#]/)[0] === art) || hashes.includes(imageHash(art))) {
    standardPrints.set(legend, printId);
  }
}

/** Use the usual gameplay printing when a deck or replay supplied only a legend name. */
export function standardLegendPrintId(name: string): string {
  return standardPrints.get(canonicalLegendName(name)) ?? "";
}

export function legendFromImageUrl(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return "";
  }
  const decoded = decodeLoose(raw);
  const exactImage = decoded.split(/[?#]/)[0];
  if (LEGEND_BY_IMAGE.has(exactImage)) return LEGEND_BY_IMAGE.get(exactImage) ?? "";
  const directHash = imageHash(decoded);
  if (directHash && LEGEND_BY_HASH.has(directHash)) return LEGEND_BY_HASH.get(directHash) ?? "";
  const directCodes = cardCodes(decoded);
  for (const code of directCodes) {
    if (LEGEND_BY_PRINT.has(code)) return LEGEND_BY_PRINT.get(code) ?? "";
  }
  const mappedLegend = directCodes.map((code) => LEGEND_CARD_CODE_MAP[code]).find(Boolean) ?? "";
  if (mappedLegend) {
    return mappedLegend;
  }
  for (const [legend, url] of Object.entries(LEGEND_IMAGE_URLS)) {
    const candidate = decodeLoose(url);
    if (decoded.split(/[?#]/)[0] === candidate.split(/[?#]/)[0]) {
      return legend;
    }
    const candidateCodes = cardCodes(candidate);
    if (directCodes.some((code) => candidateCodes.includes(code))) {
      return legend;
    }
    if (directHash && imageHash(candidate) === directHash) {
      return legend;
    }
  }
  return "";
}

function cardCodes(value: string): string[] {
  return riftboundCardCodeAliases(value);
}

function imageHash(value: string): string {
  return value.match(/\b([a-f0-9]{40})\b/i)?.[1]?.toLowerCase() ?? "";
}

function decodeLoose(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
