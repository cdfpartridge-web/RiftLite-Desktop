import { RIFTLITE_LOCAL_REPLAY_TEST_URL } from "../../shared/embeddedContentSecurity.js";
import { isCardArtMirror } from "../../shared/cardImageSources.js";
import { piltoverDeckId, piltoverDeckUrl } from "../../shared/piltoverDeckUrl.js";
import { LOCAL_ACCOUNT_PROVIDERS_URL } from "./discordSignInAvailability.js";
import { LOCAL_COACHES_URL } from "./coachDirectory.js";
import { riftLiteSmokeNetworkRequestAllowed, type RiftLiteSmokePaths } from "./smokeIsolation.js";

/** Local preview opt-in must never silently fall back to the user's profile. */
export function isolatedTestRuntimeEnabled(
  requested: string | undefined,
  smokeMode: boolean,
  smokePaths: RiftLiteSmokePaths | null
): boolean {
  if (requested !== "1") return false;
  if (!smokeMode || !smokePaths) {
    throw new Error("Local testing requires --riftlite-smoke-test and an explicit isolated RIFTLITE_SMOKE_ROOT_PATH.");
  }
  return true;
}

const CARD_IMAGE_PATHS: ReadonlyArray<[string, string]> = [
  ["https://cdn.piltoverarchive.com", "/cards/"],
  ["https://assets.riftatlas-workers.com", "/riftbound/cards/"],
  ["https://cmsassets.rgpub.io", "/sanity/images/dsfx7636/game_data_live/"],
  ["https://piltoverarchive.b-cdn.net", "/temporary/"],
  ["https://play.riftatlas.com", "/tokens/"]
];

/** Separate from normal replay/provider policy; external traffic is image-only. */
export function localReplayTestRequestAllowed(rawUrl: string, resourceType = "", method = "GET"): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return false;
    if (rawUrl.startsWith(RIFTLITE_LOCAL_REPLAY_TEST_URL) && url.origin === "http://127.0.0.1:4227") return true;
    if (resourceType !== "image" || method !== "GET") return false;
    return isCardArtMirror(url) || CARD_IMAGE_PATHS.some(([origin, prefix]) =>
      url.origin === origin && url.pathname.startsWith(prefix));
  } catch { return false; }
}

/** The isolated desktop keeps its local assets and can display the same card art as its replay viewer. */
export function localTestDesktopRequestAllowed(rawUrl: string, resourceType: string, method: string): boolean {
  return riftLiteSmokeNetworkRequestAllowed(rawUrl)
    || (resourceType === "image" && localReplayTestRequestAllowed(rawUrl, resourceType, method));
}

/** Smoke Electron filters do not cover main-process fetch/anonymous sign-in. */
export function localReplayTestFetch(fetchImplementation: typeof fetch, allowPublicDeckImports = false): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (allowPublicDeckImports && method.toUpperCase() === "GET") {
      const deckId = piltoverDeckId(url);
      if (deckId && url === piltoverDeckUrl(deckId)) {
        return fetchImplementation(url, {
          headers: { Accept: "text/html,application/xhtml+xml" },
          redirect: "error", credentials: "omit",
          signal: init?.signal ?? (input instanceof Request ? input.signal : undefined)
        });
      }
    }
    const localRead = method.toUpperCase() === "GET" && (url === LOCAL_ACCOUNT_PROVIDERS_URL || url === LOCAL_COACHES_URL);
    if (!localRead && !localReplayTestRequestAllowed(url)) return Promise.reject(new Error("External network requests are disabled in this isolated local replay test."));
    return fetchImplementation(input, { ...init, redirect: "error" });
  };
}
