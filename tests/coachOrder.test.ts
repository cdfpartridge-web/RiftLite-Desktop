import { describe, expect, it } from "vitest";
import { coachesInDailyOrder } from "../src/shared/coachOrder";

describe("coach listing order", () => {
  const roster = [{ slug: "three" }, { slug: "one" }, { slug: "two" }];
  const day = 86_400_000;
  const midnight = Date.UTC(2026, 10, 27);
  it("gives each coach each position, independently of the incoming order", () => {
    const days = roster.map((_, i) => coachesInDailyOrder(roster, midnight + day * i));
    for (let i = 0; i < roster.length; i++) {
      expect(new Set(days.map(result => result[i].slug))).toEqual(new Set(roster.map(coach => coach.slug)));
    }
    expect(days[0]).toEqual(coachesInDailyOrder([...roster].reverse(), midnight + day - 1));
    expect(roster.map(coach => coach.slug)).toEqual(["three", "one", "two"]);
  });
  it("shares the first position equally within a filtered set and accepts zero or one match", () => {
    const matches = roster.slice(1);
    expect(coachesInDailyOrder(matches, midnight + day)).toEqual(coachesInDailyOrder(matches, midnight).reverse());
    expect(coachesInDailyOrder([], midnight)).toEqual([]);
    expect(coachesInDailyOrder(matches.slice(0, 1), midnight)).toEqual([matches[0]]);
  });
});
