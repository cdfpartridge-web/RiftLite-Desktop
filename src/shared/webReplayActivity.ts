import type { WebReplayUploadQueueItem } from "./types.js";
import { webReplayQueueItemCanBeKeptLocalOnly } from "./replayDelivery.js";

interface WebReplayStopCandidate extends Pick<WebReplayUploadQueueItem, "captureSessionId" | "platform" | "title"> {
  delivery: "upload" | "discord";
}

function webReplayHasOutstandingDiscord(item: WebReplayUploadQueueItem): boolean {
  return item.recommendedAction === "review-result" || Boolean(item.discordShareBlockedReason)
    || ["pending", "failed", "partial"].includes(item.discordShareStatus || "");
}

export function webReplayDiscordCanBeStopped(item: WebReplayUploadQueueItem): boolean {
  return (item.stage === "ready" || item.processingStatus === "ready")
    && !item.operationInProgress && webReplayHasOutstandingDiscord(item);
}

export function webReplayStopCandidates(queue: readonly WebReplayUploadQueueItem[]): WebReplayStopCandidate[] {
  const candidates = new Map<string, WebReplayStopCandidate>();
  const excluded = new Set<string>();
  for (const item of queue) {
    const keepLocal = (item.operationInProgress === false || ["captured", "queued", "failed", "paused"].includes(item.stage))
      && webReplayQueueItemCanBeKeptLocalOnly(item);
    const delivery = keepLocal ? "upload" : webReplayDiscordCanBeStopped(item) ? "discord" : null;
    const previous = candidates.get(item.captureSessionId);
    if (!delivery || (previous && (previous.delivery !== delivery || previous.platform !== item.platform))) {
      excluded.add(item.captureSessionId);
      continue;
    }
    candidates.set(item.captureSessionId, { captureSessionId: item.captureSessionId, platform: item.platform, title: item.title, delivery });
  }
  // The queue API addresses captures by ID, including any duplicate aliases.
  return [...candidates.values()].filter((item) => !excluded.has(item.captureSessionId));
}

export async function stopWebReplayDeliveries(
  candidates: readonly WebReplayStopCandidate[],
  stop: (item: WebReplayStopCandidate) => Promise<void>,
  onProgress?: (completed: number, total: number) => void
): Promise<{ stoppedCount: number; failures: Array<WebReplayStopCandidate & { error: string }> }> {
  // Freeze the confirmed selection before awaiting; later captures are not included.
  const snapshot = [...new Map(candidates.map((item) => [item.captureSessionId, { ...item }])).values()];
  const failures: Array<WebReplayStopCandidate & { error: string }> = [];
  let stoppedCount = 0;
  for (const item of snapshot) {
    try {
      // Keep the existing service's capture lock and online-replay protection.
      await stop(item);
      stoppedCount += 1;
    } catch (error) {
      failures.push({ ...item, error: error instanceof Error ? error.message : "The delivery could not be stopped." });
    }
    onProgress?.(stoppedCount + failures.length, snapshot.length);
  }
  return { stoppedCount, failures };
}

export const WEB_REPLAY_WARNING_DISMISSALS_STORAGE_KEY = "riftlite-web-replay-warning-dismissals-v1";
const MAX_WEB_REPLAY_WARNING_DISMISSALS = 200;
const MAX_WEB_REPLAY_WARNING_KEY_LENGTH = 2_048;
const MAX_WEB_REPLAY_WARNING_COUNT = 6;
const MAX_WEB_REPLAY_WARNING_LENGTH = 240;

export function webReplayReadyWarningDismissalKey(
  item: Pick<WebReplayUploadQueueItem, "platform" | "captureSessionId" | "stage" | "partialWarnings">
): string {
  if (item.stage !== "ready") return "";
  const warnings = [...new Set((item.partialWarnings ?? [])
    .map((warning) => warning.trim().replace(/\s+/g, " ").slice(0, MAX_WEB_REPLAY_WARNING_LENGTH))
    .filter(Boolean))]
    .slice(0, MAX_WEB_REPLAY_WARNING_COUNT);
  if (!warnings.length) return "";
  return JSON.stringify([item.platform, item.captureSessionId, warnings]);
}

export function parseWebReplayWarningDismissals(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed
      .filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= MAX_WEB_REPLAY_WARNING_KEY_LENGTH))];
  } catch {
    return [];
  }
}

export function addWebReplayWarningDismissals(current: readonly string[], keys: readonly string[], currentQueue: readonly WebReplayUploadQueueItem[]): string[] {
  const added = new Set(keys.filter((key) => key.length > 0 && key.length <= MAX_WEB_REPLAY_WARNING_KEY_LENGTH));
  const merged = [...current.filter((key) => !added.has(key)), ...added];
  if (merged.length <= MAX_WEB_REPLAY_WARNING_DISMISSALS) return merged;
  const retained = new Set(currentQueue.map(webReplayReadyWarningDismissalKey));
  for (const key of merged.slice(-MAX_WEB_REPLAY_WARNING_DISMISSALS)) retained.add(key);
  return merged.filter((key) => retained.has(key));
}

export function webReplayReadyWarningIsDismissed(
  item: Pick<WebReplayUploadQueueItem, "platform" | "captureSessionId" | "stage" | "partialWarnings">,
  dismissedKeys: readonly string[]
): boolean {
  const key = webReplayReadyWarningDismissalKey(item);
  return Boolean(key && dismissedKeys.includes(key));
}

/** Replay readiness and Discord delivery are independent; a dismissed board warning must not hide a sharing problem. */
export function webReplayActivityItemVisible(item: WebReplayUploadQueueItem, dismissedKeys: readonly string[] = []): boolean {
  if (item.stage !== "ready" || item.operationInProgress || webReplayHasOutstandingDiscord(item)) return true;
  return Boolean(item.partialWarnings?.length) && !webReplayReadyWarningIsDismissed(item, dismissedKeys);
}

export function webReplayActivityNeedsAttention(item: WebReplayUploadQueueItem): boolean {
  return item.stage === "failed" || item.stage === "paused" || item.recommendedAction === "review-result"
    || Boolean(item.discordShareBlockedReason) || item.discordShareStatus === "failed" || item.discordShareStatus === "partial";
}

export function webReplayCanClearActivity(item: WebReplayUploadQueueItem): boolean {
  return item.stage === "ready" && !item.operationInProgress && !webReplayHasOutstandingDiscord(item)
    && Boolean(webReplayReadyWarningDismissalKey(item));
}
