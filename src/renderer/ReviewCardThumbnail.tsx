import sheets from "./assets/review-card-thumbs/index.json";
import "./styles/review-card-thumbnail.css";

const assets = import.meta.glob<string>("./assets/review-card-thumbs/*.webp", {
  eager: true, import: "default", query: "?url&no-inline",
});
interface Tile { src: string; x: number; y: number }
const exact = new Map<string, Tile>();
const punctuated = new Map<string, Tile | null>();

function lookupKey(name: string) {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

for (const [sheet, names] of Object.entries(sheets)) {
  const src = assets[`./assets/review-card-thumbs/${sheet}.webp`];
  if (!src) continue;
  for (const [i, name] of names.entries()) {
    const tile = { src, x: i % 8, y: Math.floor(i / 8) };
    exact.set(name.toLowerCase(), tile);
    const key = lookupKey(name);
    // Prefer exact titles when punctuation is all that distinguishes two cards.
    punctuated.set(key, punctuated.has(key) ? null : tile);
  }
}

/** Decorative art from a registered printing. The card name stays visible beside it. */
export function ReviewCardThumbnail({ name, className = "" }: { name: string; className?: string }) {
  const tile = exact.get(name.trim().toLowerCase()) ?? punctuated.get(lookupKey(name));
  if (!tile) return null;
  return (
    <span aria-hidden="true" className={`review-card-thumbnail ${className}`.trim()}>
      <span className="review-card-thumbnail-plane">
        <img src={tile.src} alt="" loading="lazy" decoding="async" draggable={false}
          style={{ left: `-${tile.x * 100}%`, top: `-${tile.y * 100}%` }} />
      </span>
    </span>
  );
}
