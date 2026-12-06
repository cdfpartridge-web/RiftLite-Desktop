/** Give every matching coach each directory position once per UTC-day cycle. */
export function coachesInDailyOrder<T extends { slug: string }>(coaches: readonly T[], now = Date.now()): T[] {
  const sorted = [...coaches].sort((a, b) => a.slug.localeCompare(b.slug, "en"));
  if (sorted.length < 2) return sorted;
  const day = Math.floor(now / 86_400_000);
  const first = ((day % sorted.length) + sorted.length) % sorted.length;
  return [...sorted.slice(first), ...sorted.slice(0, first)];
}
