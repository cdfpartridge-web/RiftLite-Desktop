import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AtlasBreakdownReadyNotice } from "../src/renderer/AtlasBreakdownReadyNotice";

describe("Atlas post-game breakdown notice", () => {
  it("identifies the finished game, permits dismissal, and leaves focus with the player", () => {
    const markup = renderToStaticMarkup(<AtlasBreakdownReadyNotice gameNumber={2} matchup="LeBlanc vs Jax" onOpen={() => {}} onDismiss={() => {}} />);
    expect(markup).toMatch(/<h2[^>]*>Game 2 finished<\/h2>/);
    expect(markup).toContain("LeBlanc vs Jax");
    expect(markup).toContain("View game breakdown");
    expect(markup).toContain(">Later</button>");
    expect(markup).toContain('role="status"');
    expect(markup).not.toMatch(/autofocus|aria-modal|role="alert"/i);
  });

  it("renders a game number without an unconfirmed matchup", () => {
    const markup = renderToStaticMarkup(<AtlasBreakdownReadyNotice gameNumber={1} onOpen={() => {}} onDismiss={() => {}} />);
    expect(markup).toContain("Game 1 finished");
    expect(markup).not.toContain("<p>");
  });

  it("keeps Later available while opening a between-games preview", () => {
    const markup = renderToStaticMarkup(<AtlasBreakdownReadyNotice gameNumber={2} preview opening onOpen={() => {}} onDismiss={() => {}} />);
    expect(markup).toContain("Series in progress");
    expect(markup).toMatch(/<button[^>]+disabled=""[^>]+aria-busy="true"[^>]*>Opening breakdown…/);
    expect(markup).toMatch(/<button type="button" class="atlas-breakdown-ready-later">Later/);
  });
});
