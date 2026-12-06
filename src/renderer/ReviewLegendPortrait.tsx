import { normalizeLegendName } from "../shared/legendNames";
import portraits from "./assets/review-legend-portraits.json";
import portraitSheet from "./assets/review-legend-portraits.webp";

const portraitTiles = new Map(Object.entries(portraits).map(([name, data]) => [name, data.tile]));
const columns = 8;
const rows = Math.ceil(portraitTiles.size / columns);

export function ReviewLegendPortrait({ name }: { name: string }) {
  const legend = normalizeLegendName(name);
  const tile = portraitTiles.get(legend === "Master Yi" ? "Master Yi, Wuju Master" : legend);
  if (tile === undefined) return null;
  return <span className="review-legend-portrait" aria-hidden="true" style={{
    backgroundImage: `url("${portraitSheet}")`, backgroundSize: `${columns * 100}% ${rows * 100}%`,
    backgroundPosition: `${(tile % columns) / (columns - 1) * 100}% ${Math.floor(tile / columns) / (rows - 1) * 100}%`,
  }} />;
}
