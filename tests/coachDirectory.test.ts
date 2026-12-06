import { describe, expect, it, vi } from "vitest";
import roster from "../src/shared/coaches.json";
import { coachCalendarUrl, coachContactActions, coachDirectoryResponse } from "../src/shared/coachDirectory";
import { LOCAL_COACHES_URL, readCoachDirectory } from "../src/main/services/coachDirectory";
import { localReplayTestFetch } from "../src/main/services/localReplayTestIsolation";

const current = { coaches: roster, source: "store" };
const person = coachDirectoryResponse.parse(current).coaches[0];

describe("public coaching directory", () => {
  it("opens the selected coach's calendar with the chosen legend and accepts older directory responses", () => {
    expect(person.calendarEnabled).toBeUndefined();
    const enabled = coachDirectoryResponse.parse({ ...current, coaches: [{ ...person, calendarEnabled: true }] }).coaches[0];
    expect(enabled.calendarEnabled).toBe(true);
    expect(coachCalendarUrl(enabled, "Rengar")).toBe("https://www.riftlite.com/coaches/icrazyfool?legend=Rengar#calendar");
    expect(coachCalendarUrl(person, "unknown")).toBe("https://www.riftlite.com/coaches/icrazyfool#calendar");
  });
  it("accepts separate Metafy coaching and guide links and suppresses a duplicate contact action", () => {
    const account = "https://metafy.gg/@example";
    const fields = {...person, bookingProvider:"metafy", metafyCoachingUrl:account, metafyGuidesUrl:account+"/guides", contact:{label:"Contact",url:account}};
    const parsed = coachDirectoryResponse.parse({...current,coaches:[fields]}).coaches[0];
    expect(parsed.metafyGuidesUrl).toBe(account+"/guides");
    expect(coachContactActions(parsed,"","")).toEqual([]);
    expect(coachDirectoryResponse.safeParse({...current,coaches:[{...fields,metafyCoachingUrl:"https://example.com/metafy.gg"}]}).success).toBe(false);
  });
  it("reads the selected server without credentials or redirects", async () => {
    const request = vi.fn(async () => Response.json(current));
    expect((await readCoachDirectory(true, request)).coaches).toEqual(roster);
    expect(request).toHaveBeenCalledWith(LOCAL_COACHES_URL, expect.objectContaining({ cache: "no-store", credentials: "omit", redirect: "error" }));
    await readCoachDirectory(false, request);
    expect(request).toHaveBeenLastCalledWith("https://www.riftlite.com/api/coaches", expect.anything());
  });
  it("accepts an explicitly unavailable contact and rejects a malformed listing", async () => {
    const result = { source: "fallback", coaches: [{ ...person, availability: "ask", contact: null }] };
    expect(await readCoachDirectory(true, async () => Response.json(result))).toEqual(result);
    expect(coachDirectoryResponse.safeParse({ ...current, coaches: [person, person] }).success).toBe(false);
    for (const change of [
      { photo: "../.env" }, { availability: "no" },
      { contact: { label: "Contact", url: "file:///C:/a" } },
      { contact: { label: "Contact", url: "mailto:coach@example.com?cc=other@example.com" } },
      { links: [{ label: "Deck", url: "https://riftlite.com@somewhere.example" }] }
    ]) {
      expect(coachDirectoryResponse.safeParse({ ...current, coaches: [{ ...person, ...change }] }).success).toBe(false);
    }
  });
  it("restricts the isolated coach endpoint to GET", async () => {
    const request = vi.fn(async () => Response.json(current));
    const isolated = localReplayTestFetch(request);
    await isolated(LOCAL_COACHES_URL);
    await expect(isolated(LOCAL_COACHES_URL, { method: "PUT" })).rejects.toThrow();
    await expect(isolated("https://www.riftlite.com/api/coaches")).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("opens the preferred channel and carries the exact draft into the email composer", () => {
    expect(coachContactActions(person, "Rengar", "Hello")[0]?.label).toBe(person.contact?.label);
    const address = { ...person, contact: { label: "Email", url: "mailto:coaching@example.com" } };
    const [action] = coachContactActions(address, "Rumble", "Hello! Rumble & Kai’Sa?");
    if (action.kind !== "external") throw new Error("Expected an email link");
    const url = new URL(action.url);
    expect(action.label).toBe("Email");
    expect(url.pathname).toBe("coaching@example.com");
    expect(url.searchParams.get("subject")).toBe("Rumble coaching enquiry");
    expect(url.searchParams.get("body")).toBe("Hello! Rumble & Kai’Sa?");
    expect(action.url).not.toContain("+");
    expect(coachContactActions({ ...person, availability: "full" }, "", "")).toEqual([]);
    expect(coachContactActions({ ...person, contact: null }, "", "")).toEqual([]);
  });
  it("prefers the ordered contacts, keeps Discord usernames out of external links and skips duplicates", () => {
    const discord = { label: "Discord", url: "discord:coach.example" };
    const metafy = { label: "Coaching", url: "https://metafy.gg/@example" };
    const methods = [metafy, discord, { ...discord, label: "Again" }, { label: "Email", url: "mailto:coach@example.com" }];
    const coach = coachDirectoryResponse.parse({ ...current, coaches: [{ ...person, contactMethods: methods, bookingProvider: "metafy", metafyCoachingUrl: metafy.url + "/" }] }).coaches[0];
    expect(coachContactActions(coach, "Rumble", "Hi")).toEqual([
      { kind: "discord", label: "Discord", username: "coach.example" },
      { kind: "external", label: "Email", url: "mailto:coach@example.com?subject=Rumble%20coaching%20enquiry&body=Hi" },
    ]);
    expect(coachContactActions({ ...coach, availability: "full" }, "", "")).toEqual([]);
    expect(coachContactActions({ ...coach, contactMethods: [] }, "", "")).toEqual([]);
  });
  it("rejects invalid Discord handles and unsupported protocols in the public feed", () => {
    for (const url of ["discord://invite", "discord:a", "discord:test..coach", "discord:name?x=1", "javascript:alert(1)"]) {
      const listing = { ...person, contactMethods: [{ label: "Contact", url }] };
      expect(coachDirectoryResponse.safeParse({ ...current, coaches: [listing] }).success).toBe(false);
    }
  });
});
