import { z } from "zod";

export const COACH_STUDIO_URL = "https://www.riftlite.com/coaches/studio";

const text = z.string().max(5000);
const word = z.string().trim().min(1).max(220);
const asset = z.string().max(160).regex(/^[a-z\d_-]+\.(webp|jpe?g|png)$/i);
const https = z.string().max(2048).refine(raw => {
  try {
    const url = new URL(raw);
    return /^https:\/\//i.test(raw) && url.protocol === "https:" && Boolean(url.hostname)
      && !url.username && !url.password && !/[\u0000-\u0020\\]/.test(raw);
  } catch { return false; }
});
const mail = z.string().max(2048).refine(raw =>
  /^mailto:/i.test(raw) && !/[?#%,;\s]/.test(raw) && z.email().safeParse(raw.slice(7)).success);
const discordUsername = z.string().regex(/^discord:(?!.*\.\.)[a-z0-9._]{2,32}$/);
const contactMethod = z.object({ label: word, url: z.union([https, mail, discordUsername]) });
const metafyLink = https.refine(raw => {
  try {
    const url = new URL(raw);
    return ["metafy.gg","www.metafy.gg"].includes(url.hostname) && !url.port && url.pathname !== "/";
  } catch { return false; }
});
const link = z.object({ label: word, url: https });
const words = z.array(word).max(100);

const coach = z.object({
  slug: z.string().max(100).regex(/^[a-z\d]+(?:-[a-z\d]+)*$/), name: word, photo: asset,
  headline: text, bio: text, teaching: text, legends: words, goals: words,
  availability: z.enum(["open", "full", "ask"]),
  calendarEnabled: z.boolean().optional(),
  bookingProvider: z.enum(["riftlite","metafy"]).optional(), metafyCoachingUrl: metafyLink.optional(), metafyGuidesUrl: metafyLink.optional(),
  example: z.object({ title: text, text, url: https.nullish() }),
  decks: z.array(z.object({ name: word, legend: word, note: text, url: https })).max(100),
  results: z.array(z.object({ title: word, detail: text, url: https })).max(100),
  video: z.object({ title: word, url: https, image: asset }).optional(),
  links: z.array(link).max(100),
  contact: contactMethod.nullable(),
  contactMethods: z.array(contactMethod).max(100).optional()
});

export const coachDirectoryResponse = z.object({
  coaches: z.array(coach).max(500).refine(list => new Set(list.map(item => item.slug)).size === list.length),
  source: z.enum(["store", "fallback"])
});
export type Coach = z.infer<typeof coach>;
export type CoachLink = z.infer<typeof link>;
export type CoachDirectory = z.infer<typeof coachDirectoryResponse>;

export function coachCalendarUrl(coach: Coach, legend = "") {
  const url = new URL(`/coaches/${coach.slug}`, COACH_STUDIO_URL);
  if (legend && coach.legends.includes(legend)) url.searchParams.set("legend", legend);
  url.hash = "calendar";
  return url.href;
}

export type CoachContactAction = { kind: "external"; label: string; url: string } | { kind: "discord"; label: string; username: string };

export function coachContactActions(coach: Coach, legend: string, message: string): CoachContactAction[] {
  if (coach.availability === "full") return [];
  const methods = coach.contactMethods ?? (coach.contact ? [coach.contact] : []);
  const seen = new Set<string>();
  if (coach.bookingProvider === "metafy" && coach.metafyCoachingUrl) {
    seen.add(new URL(coach.metafyCoachingUrl).href.replace(/\/$/, ""));
  }
  const actions: CoachContactAction[] = [];
  for (const method of methods) {
    const url = new URL(method.url);
    const key = url.href.replace(/\/$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    if (url.protocol === "discord:") {
      actions.push({ kind: "discord", label: method.label, username: url.pathname });
      continue;
    }
    if (url.protocol === "mailto:") {
      url.searchParams.set("subject", `${legend || "Riftbound"} coaching enquiry`);
      url.searchParams.set("body", message);
      url.search = url.searchParams.toString().replace(/\+/g, "%20");
    }
    actions.push({ kind: "external", label: method.label, url: url.href });
  }
  return actions;
}
