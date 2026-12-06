import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CoachesComingSoon } from "../src/renderer/CoachesComingSoon";
import { CoachesView } from "../src/renderer/CoachesView";
import roster from "../src/shared/coaches.json";

describe("desktop coaching directory", () => {
  it("shows prospective coaches a single email link on the public placeholder", () => {
    const page = renderToStaticMarkup(<CoachesComingSoon />);
    expect(page).toContain('id="coaches-coming-soon-title">Coming soon</h2>');
    expect(page).toContain("considered as a RiftLite coach");
    expect(page.match(/href="[^"]+"/g)).toEqual(['href="mailto:BMUCasts@gmail.com"']);
    expect(page).toContain("BMUCasts@gmail.com</a>");
    for (const coach of roster) expect(page).not.toContain(coach.name);
  });

  it("gives each listed coach a full card, legend artwork, profile and available examples", () => {
    const page = renderToStaticMarkup(<CoachesView onCopyText={async () => {}} />);
    const cards = page.match(/<article\b[\s\S]*?<\/article>/g) ?? [];
    expect(cards).toHaveLength(roster.length);
    for (const coach of roster) {
      const card = cards.find(markup => markup.includes(`data-coach-id="${coach.slug}"`));
      expect(card).toContain('class="coach-directory-card"');
      expect(card).toContain('class="coach-card-cover"');
      expect(card).toContain(`id="coach-name-${coach.slug}"`);
      expect(card).toContain(coach.headline);
      expect(card).toContain(`aria-label="View ${coach.name}’s profile"`);
      for (const name of coach.legends) expect(card).toContain(name);
      if (coach.example.title) expect(card).toContain(`data-directory-entry="${coach.slug}-example"`);
      if (coach.decks.length) expect(card).toContain(coach.decks[0].url.replace(/&/g, "&amp;"));
    }
  });
});
