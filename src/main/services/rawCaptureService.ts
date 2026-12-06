import { app } from "electron";
import { GameplayMaintenanceDeferredError } from "./gameplayMaintenanceScheduler.js";
import { fetchBufferedResponse, type BufferedHttpResponse } from "./httpDeadline.js";
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type {
  GamePlatform,
  RawCaptureAppendFramePayload,
  RawCaptureFrame,
  RawCaptureProcessingStatus,
  RawCaptureReplayMetadata,
  RawCaptureStatus,
  RawCaptureVisibility,
  ReplayRecord,
  RiftLiteReplayDiscordShareResult,
  RiftLiteReplayUploadResult,
  UserSettings,
  WebReplayDeliveryErrorClass,
  WebReplayDeliveryStage,
  WebReplayRecommendedAction,
  WebReplayUploadDiagnostics,
  WebReplayUploadFailureDiagnostic,
  WebReplayUploadLaneDiagnostics,
  WebReplayUploadQueueItem
} from "../../shared/types.js";
import { canonicalLegendName } from "../../shared/legendNames.js";
import { piltoverDeckId, piltoverDeckUrl } from "../../shared/piltoverDeckUrl.js";
import { hasVerifiedRiftLiteAccount } from "../../shared/accountIdentity.js";
import { isAtlasConnectionOrLobbyCapture, isAtlasConnectionOrLobbySession } from "../../shared/atlasCaptureRecovery.js";
import { webReplayActivityItemVisible } from "../../shared/webReplayActivity.js";
import type { RiftLiteStore } from "./store.js";
import { normalizeAtlasHistoryMarkers, normalizeAtlasMatchHistory, type AtlasMatchHistory, type AtlasHistoryMarker } from "../../shared/atlasHistory.js";
import { isDiscardedRawCapturePresence, mergeRawCaptureLoss, normalizedRawCaptureLoss, type RawCaptureLoss, type RawCaptureIngressLoss } from "../../shared/rawCaptureLoss.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const replayDeliveryCheckpoint = new AsyncLocalStorage<(() => void) | undefined>();
function checkpointReplayDelivery(): void { replayDeliveryCheckpoint.getStore()?.(); }
type ReplayUploadOptions = { automatic?: boolean; allowIncomplete?: boolean; forceRetry?: boolean; checkpoint?: () => void };

type RawCapturePayload = {
  schema: "riftreplay-raw-capture";
  version: 1;
  exportedAt: string;
  capture: {
    captureSessionId: string;
    loss?: RawCaptureLoss;
    match?: RawCaptureMatchSummary;
    identity: {
      roomCode: string | null;
      roomCodes?: string[];
      seriesId?: string | null;
      matchId?: string | null;
      matchIds?: string[];
      replayId?: string | null;
      replayIds?: string[];
      firstSeenAt: number;
      lastSeenAt: number;
    };
    lifecycle: {
      lastPhase: string | null;
      lastGameNumber: number | null;
      boundaries: Array<{ at: number; reason: string }>;
      phases: RawCapturePhaseSegment[];
      games: RawCaptureGameSegment[];
    };
  };
  script: {
    name: string;
    version: string;
  };
  browser: {
    userAgent: string;
  };
  sockets: RawCaptureSocket[];
  filter: RawCaptureFilterStats;
  messages: RawCaptureFrame[];
  diagnostics: RawCaptureDiagnostic[];
};

type RawCaptureMatchResult = "win" | "loss" | "draw" | "incomplete";

export type RawCaptureMatchSummary = {
  format: "bo1" | "bo3";
  result: RawCaptureMatchResult;
  score: {
    perspective: number;
    opponent: number;
  };
  games: Array<{
    gameNumber: number;
    result: RawCaptureMatchResult;
    perspectivePoints?: number;
    opponentPoints?: number;
  }>;
};

export type RawCaptureDiscordActiveDeck = {
  title?: string;
  legend: string;
  sourceUrl: string;
};

function rawCaptureMetadataValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  }
  return false;
}

const RAW_CAPTURE_UPLOAD_LANE_FIELDS = [
  "uploadStatus",
  "uploadUrl",
  "uploadId",
  "statusEndpoint",
  "uploadedAt",
  "processingStatus",
  "pendingVisibility",
  "checksumSha256",
  "compressedBytes",
  "error",
  "lastUploadAttemptAt",
  "processingUpdatedAt",
  "deliveryStage",
  "attemptCount",
  "nextRetryAt",
  "lastHttpStatus",
  "lastErrorCode",
  "lastErrorClass",
  "remoteStatusCheckedAt",
  "partialWarnings",
  "uploadQueueRemoval"
] as const satisfies ReadonlyArray<keyof RawCaptureReplayMetadata>;

const RAW_CAPTURE_DISCORD_LANE_FIELDS = [
  "webReplayAutoUploadEligible",
  "webReplayAutoUploadAccountUid",
  "webReplayDiscordShareEligible",
  "webReplayDiscordShareAccountUid",
  "webReplayDiscordShareHubIds",
  "discordShareStatus",
  "discordSharedHubIds",
  "discordShareError",
  "discordResultReviewRequired",
  "discordShareStoppedAt",
  "discordManualShareAt",
  "discordShareBlockedReason",
  "discordShareBlockedResult",
  "discordLastAttemptAt",
  "discordSharedAt"
] as const satisfies ReadonlyArray<keyof RawCaptureReplayMetadata>;

const RAW_CAPTURE_RESULT_LANE_FIELDS = [
  "resultStatus",
  "resultFinalizedAt"
] as const satisfies ReadonlyArray<keyof RawCaptureReplayMetadata>;

type RawCaptureMetadataRecord = Record<string, unknown>;
type RawCaptureLaneRevision = readonly [attempt: number, completion: number, rank: number];

function rawCaptureMetadataFieldChanged(
  base: RawCaptureMetadataRecord,
  next: RawCaptureMetadataRecord,
  key: keyof RawCaptureReplayMetadata
): boolean {
  const baseHasKey = Object.prototype.hasOwnProperty.call(base, key);
  const nextHasKey = Object.prototype.hasOwnProperty.call(next, key);
  return baseHasKey !== nextHasKey || !rawCaptureMetadataValuesEqual(base[key], next[key]);
}

function rawCaptureLaneChanged(
  base: RawCaptureMetadataRecord,
  next: RawCaptureMetadataRecord,
  fields: ReadonlyArray<keyof RawCaptureReplayMetadata>
): boolean {
  return fields.some((key) => rawCaptureMetadataFieldChanged(base, next, key));
}

function rawCaptureMetadataTimestamp(value: string | undefined): number {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareRawCaptureLaneRevision(left: RawCaptureLaneRevision, right: RawCaptureLaneRevision): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] - right[index];
    }
  }
  return 0;
}

function rawCaptureUploadRevision(metadata: RawCaptureReplayMetadata): RawCaptureLaneRevision {
  const processingRank: Record<NonNullable<RawCaptureReplayMetadata["processingStatus"]>, number> = {
    pending: 1,
    uploading: 2,
    processing: 3,
    failed: 4,
    ready: 5
  };
  const uploadRank: Record<RawCaptureReplayMetadata["uploadStatus"], number> = {
    disabled: 1,
    "not-uploaded": 2,
    failed: 3,
    "too-large": 4,
    uploaded: 5
  };
  const attempt = rawCaptureMetadataTimestamp(metadata.lastUploadAttemptAt) ||
    rawCaptureMetadataTimestamp(metadata.uploadedAt) ||
    rawCaptureMetadataTimestamp(metadata.processingUpdatedAt) ||
    rawCaptureMetadataTimestamp(metadata.captureCompletedAt);
  const completion = Math.max(
    rawCaptureMetadataTimestamp(metadata.uploadedAt),
    rawCaptureMetadataTimestamp(metadata.processingUpdatedAt)
  );
  return [
    attempt,
    completion,
    uploadRank[metadata.uploadStatus] * 10 + (metadata.processingStatus ? processingRank[metadata.processingStatus] : 0)
  ];
}

function rawCaptureDiscordRevision(metadata: RawCaptureReplayMetadata): RawCaptureLaneRevision {
  const statusRank: Record<NonNullable<RawCaptureReplayMetadata["discordShareStatus"]>, number> = {
    pending: 1,
    failed: 2,
    partial: 3,
    shared: 4
  };
  const attempt = Math.max(
    rawCaptureMetadataTimestamp(metadata.discordShareStoppedAt),
    rawCaptureMetadataTimestamp(metadata.discordManualShareAt),
    rawCaptureMetadataTimestamp(metadata.discordLastAttemptAt),
    rawCaptureMetadataTimestamp(metadata.discordSharedAt),
    rawCaptureMetadataTimestamp(metadata.captureCompletedAt)
  );
  return [
    attempt,
    rawCaptureMetadataTimestamp(metadata.discordSharedAt),
    metadata.discordShareStatus ? statusRank[metadata.discordShareStatus] : 0
  ];
}

function rawCaptureUploadUpdateWins(
  current: RawCaptureReplayMetadata,
  incoming: RawCaptureReplayMetadata
): boolean {
  const currentUploaded = current.uploadStatus === "uploaded";
  const incomingUploaded = incoming.uploadStatus === "uploaded";
  if (currentUploaded !== incomingUploaded) {
    // Once a remote replay exists, a failed retry cannot make it cease to exist.
    return incomingUploaded;
  }
  return compareRawCaptureLaneRevision(
    rawCaptureUploadRevision(incoming),
    rawCaptureUploadRevision(current)
  ) > 0;
}

function rawCaptureDiscordUpdateWins(
  current: RawCaptureReplayMetadata,
  incoming: RawCaptureReplayMetadata
): boolean {
  return compareRawCaptureLaneRevision(
    rawCaptureDiscordRevision(incoming),
    rawCaptureDiscordRevision(current)
  ) > 0;
}

/**
 * Applies only the raw-capture fields changed by an operation. Upload, result
 * and Discord work can finish out of order, so replacing a complete metadata
 * snapshot would let an older operation roll unrelated newer state backwards.
 */
export function mergeRawCaptureReplayMetadata(
  current: RawCaptureReplayMetadata | undefined,
  operationBase: RawCaptureReplayMetadata | undefined,
  incoming: RawCaptureReplayMetadata
): RawCaptureReplayMetadata {
  if (
    current?.captureSessionId &&
    incoming.captureSessionId &&
    current.captureSessionId !== incoming.captureSessionId
  ) {
    return current;
  }
  const merged = { ...(current ?? incoming) } as Record<string, unknown>;
  const currentRecord = (current ?? {}) as unknown as RawCaptureMetadataRecord;
  const baseRecord = (operationBase ?? {}) as unknown as RawCaptureMetadataRecord;
  const incomingRecord = incoming as unknown as RawCaptureMetadataRecord;

  // A first attachment that lost a race may fill in missing core metadata.
  // Delivery/result lanes still use their revisions below so a concurrent
  // successful operation is not discarded merely because its caller started
  // before the first database attachment completed.
  const racingFirstAttachment = !operationBase && Boolean(current);

  const incomingUploadChanged = rawCaptureLaneChanged(baseRecord, incomingRecord, RAW_CAPTURE_UPLOAD_LANE_FIELDS);
  const currentUploadChanged = rawCaptureLaneChanged(baseRecord, currentRecord, RAW_CAPTURE_UPLOAD_LANE_FIELDS);
  const keepCurrentUpload = Boolean(
    current && incomingUploadChanged && currentUploadChanged && !rawCaptureUploadUpdateWins(current, incoming)
  );
  const incomingDiscordChanged = rawCaptureLaneChanged(baseRecord, incomingRecord, RAW_CAPTURE_DISCORD_LANE_FIELDS);
  const currentDiscordChanged = rawCaptureLaneChanged(baseRecord, currentRecord, RAW_CAPTURE_DISCORD_LANE_FIELDS);
  const keepCurrentDiscord = Boolean(
    current && incomingDiscordChanged && currentDiscordChanged && !rawCaptureDiscordUpdateWins(current, incoming)
  );
  const incomingResultChanged = rawCaptureLaneChanged(baseRecord, incomingRecord, RAW_CAPTURE_RESULT_LANE_FIELDS);
  const currentResultChanged = rawCaptureLaneChanged(baseRecord, currentRecord, RAW_CAPTURE_RESULT_LANE_FIELDS);
  const keepCurrentResult = Boolean(
    current &&
    incomingResultChanged &&
    currentResultChanged &&
    (
      (current.resultStatus === "resolved" && incoming.resultStatus !== "resolved") ||
      (
        current.resultStatus === incoming.resultStatus &&
        rawCaptureMetadataTimestamp(current.resultFinalizedAt) >= rawCaptureMetadataTimestamp(incoming.resultFinalizedAt)
      )
    )
  );

  const changedKeys = new Set([...Object.keys(baseRecord), ...Object.keys(incomingRecord)]);
  for (const key of changedKeys) {
    const currentHasKey = Object.prototype.hasOwnProperty.call(currentRecord, key);
    const uploadLaneKey = RAW_CAPTURE_UPLOAD_LANE_FIELDS.includes(key as typeof RAW_CAPTURE_UPLOAD_LANE_FIELDS[number]);
    const discordLaneKey = RAW_CAPTURE_DISCORD_LANE_FIELDS.includes(key as typeof RAW_CAPTURE_DISCORD_LANE_FIELDS[number]);
    const resultLaneKey = RAW_CAPTURE_RESULT_LANE_FIELDS.includes(key as typeof RAW_CAPTURE_RESULT_LANE_FIELDS[number]);
    if (keepCurrentUpload && uploadLaneKey && (!racingFirstAttachment || currentHasKey)) {
      continue;
    }
    if (keepCurrentDiscord && discordLaneKey && (!racingFirstAttachment || currentHasKey)) {
      continue;
    }
    if (keepCurrentResult && resultLaneKey && (!racingFirstAttachment || currentHasKey)) {
      continue;
    }
    if (racingFirstAttachment && !uploadLaneKey && !discordLaneKey && !resultLaneKey && currentHasKey) {
      continue;
    }
    const baseHasKey = Object.prototype.hasOwnProperty.call(baseRecord, key);
    const incomingHasKey = Object.prototype.hasOwnProperty.call(incomingRecord, key);
    if (
      baseHasKey === incomingHasKey &&
      rawCaptureMetadataValuesEqual(baseRecord[key], incomingRecord[key])
    ) {
      continue;
    }
    const value = incomingRecord[key];
    if (!incomingHasKey || value === undefined) {
      delete merged[key];
    } else {
      merged[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return merged as unknown as RawCaptureReplayMetadata;
}

type RawCaptureSourceRange = {
  fromSeq: number;
  toSeq: number;
};

type RawCapturePhaseSegment = {
  phase: string;
  normalizedPhase: string;
  gameNumber: number | null;
  roomCode: string | null;
  startedAt: number;
  endedAt: number;
  source: RawCaptureSourceRange;
};

type RawCaptureGameSegment = {
  gameNumber: number;
  startedAt: number;
  endedAt: number;
  roomCodes: string[];
  matchIds: string[];
  source: RawCaptureSourceRange;
  phases: RawCapturePhaseSegment[];
};

type RawCaptureSocket = {
  socketId: string;
  url: string;
  openedAt: number | null;
  closedAt: number | null;
  close: { code: number | null; reason: string; wasClean: boolean | null };
};

type RawCaptureFilterStats = {
  policyVersion: number;
  keptCount: number;
  droppedCount: number;
  droppedBytes: number;
  byType: Record<string, { kept: number; dropped: number }>;
};

type RawCaptureDiagnostic = {
  ts: number;
  severity: "info" | "warn" | "error";
  code: string;
  message: string;
  context?: Record<string, unknown> | null;
};

const RAW_CAPTURE_INGRESS_LOSS_WARNING = "Replay capture lost Atlas frames during capture safety checks. Its game history is incomplete.";

function updateCaptureLossDiagnostic(session: ActiveRawCaptureSession): void {
  if (!session.captureLoss) return;
  session.diagnostics = session.diagnostics.filter((diagnostic) => diagnostic.code !== "capture_ingress_loss");
  session.diagnostics.push({ ts: session.captureLoss.lastAt, severity: "error", code: "capture_ingress_loss",
    message: RAW_CAPTURE_INGRESS_LOSS_WARNING, context: { ...session.captureLoss, reasons: [...session.captureLoss.reasons] } });
}

type ActiveRawCaptureSession = {
  captureSessionId: string;
  captureLoss?: RawCaptureLoss;
  platform: GamePlatform;
  requestUrl: string;
  frames: RawCaptureFrame[];
  sockets: Record<string, RawCaptureSocket>;
  boundaries: Array<{ at: number; reason: string }>;
  diagnostics: RawCaptureDiagnostic[];
  nextSeq: number;
  byteSize: number;
  capped: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
  roomCode: string;
  roomCodes: string[];
  seriesId: string;
  matchId: string;
  matchIds: string[];
  replayId: string;
  replayIds: string[];
  sourceCaptureSessionIds: string[];
  matchFormat: string;
  webReplayAutoUploadAccountUid: string;
  webReplayDiscordShareAccountUid: string;
  webReplayDiscordShareHubIds: string[];
  provisional: boolean;
  continuationSessionId?: string;
  lastPhase: string;
  lastGameNumber?: number;
  phases: RawCapturePhaseSegment[];
  games: RawCaptureGameSegment[];
  keptCount: number;
  droppedCount: number;
  droppedBytes: number;
  lastFrameType: string;
  lastError: string;
};

type RawCaptureJournalConsent = {
  webReplayAutoUploadAccountUid: string;
  webReplayDiscordShareAccountUid: string;
  webReplayDiscordShareHubIds: string[];
  provisional: boolean;
};

type RawCaptureJournalFrameEntry = {
  schema: "riftlite-active-raw-capture-journal";
  version: 1;
  kind: "frame";
  captureSessionId: string;
  requestUrl: string;
  frame: RawCaptureFrame;
  consent: RawCaptureJournalConsent;
  captureLoss?: RawCaptureLoss;
};

type RawCaptureJournalLossEntry = {
  schema: "riftlite-active-raw-capture-journal";
  version: 1;
  kind: "loss";
  captureSessionId: string;
  loss: RawCaptureLoss;
};

type RawCaptureJournalCheckpointEntry = {
  schema: "riftlite-active-raw-capture-journal";
  version: 1;
  kind: "checkpoint";
  captureSessionId: string;
  session: ActiveRawCaptureSession;
};

type RawCaptureJournalEntry = RawCaptureJournalFrameEntry | RawCaptureJournalCheckpointEntry | RawCaptureJournalLossEntry;

type PersistedRawCaptureJournal = {
  path: string;
  session: ActiveRawCaptureSession;
};

type RawCaptureRuntimeSettings = UserSettings["rawCapture"] & {
  uploadEnabled?: boolean;
};

export type LinkedAccountIdTokenProvider = (expectedAccountUid: string) => Promise<string | null>;
export type WebReplayPublishedHandler = (
  localMatchId: string,
  webReplayId: string,
  expectedAccountUid: string
) => Promise<void> | void;
export type ReplayUpdatedHandler = (replay: ReplayRecord) => Promise<void> | void;

export type RawCaptureFinishIdentity = {
  platform?: GamePlatform;
  atlasHistoryMarkers?: AtlasHistoryMarker[];
  captureSessionId?: string;
  roomCode?: string;
  roomCodes?: string[];
  seriesId?: string;
  matchId?: string;
  matchIds?: string[];
  replayId?: string;
  replayIds?: string[];
  localMatchId?: string;
  localReplayId?: string;
  title?: string;
  capturedAt?: string;
  completedAt?: string;
  match?: RawCaptureMatchSummary;
};

export type PreparedTcgaWebReplayCapture = {
  platform: "tcga";
  captureSessionId: string;
  localPath: string;
  artifactEncoding: "gzip";
  messageCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  expectedAccountUid: string;
  discordShareHubIds?: string[];
};

export type AutomaticAtlasPostgameCapture = {
  captureSessionId: string;
  remoteReplayId: string;
  accountUid: string;
  completedAt: number;
};

type RawCaptureReplayIdentity = {
  localMatchId?: string;
  localReplayId?: string;
  captureSessionIds: string[];
  playedMarkers: AtlasHistoryMarker[] | null;
  roomCodes: string[];
  seriesIds: string[];
  matchIds: string[];
  replayIds: string[];
};

type PersistedRawCaptureManifest = {
  schema: "riftlite-raw-capture-index";
  version: 1;
  updatedAt: string;
  platform: "atlas" | "tcga";
  artifactEncoding?: "json" | "gzip";
  localPath: string;
  indexPath: string;
  /** Whether deletion/purge of a real local ReplayRecord is authoritative. */
  requiresLocalReplayParent?: boolean;
  /** Present when an active JSONL journal was promoted without a local replay parent. */
  recoveredFromJournalAt?: string;
  recoveryDisposition?: "replay" | "local-diagnostic";
  localReplayId?: string;
  localMatchId?: string;
  title?: string;
  match?: RawCaptureMatchSummary;
  identity: RawCaptureFinishIdentity;
  metadata: RawCaptureReplayMetadata;
};

type WebReplayDiagnosticEntry = {
  localMatchId?: string;
  platform: "atlas" | "tcga";
  captureSessionId: string;
  localReplayId?: string;
  title: string;
  capturedAt: string;
  metadata: RawCaptureReplayMetadata;
};

type ReplayDeliveryError = Error & {
  status?: number;
  code?: string;
  errorClass?: WebReplayDeliveryErrorClass;
  retryable?: boolean;
  recommendedAction?: WebReplayRecommendedAction;
  retryAfterMs?: number;
};

type ReplayRemoteStatus = {
  processingStatus: RawCaptureProcessingStatus;
  deliveryStage: WebReplayDeliveryStage;
  retryable: boolean;
  recommendedAction: WebReplayRecommendedAction;
  retryAfterMs?: number;
  statusEndpoint?: string;
  playerPath?: string;
  visibility?: RawCaptureVisibility;
  failureMessage?: string;
  failureCode?: string;
  failureClass?: WebReplayDeliveryErrorClass;
  warnings: string[];
};

const RAW_CAPTURE_MAX_BYTES = 10 * 1024 * 1024;
const RAW_CAPTURE_MAX_MESSAGES = 12000;
const RAW_CAPTURE_MAX_ACTIVE_SESSIONS = 16;
const RAW_CAPTURE_MAX_ACTIVE_BYTES = 32 * 1024 * 1024;
const RAW_CAPTURE_MAX_PENDING_FRAMES = 512;
const RAW_CAPTURE_SESSION_IDLE_MS = 6 * 60 * 60 * 1000;
const RAW_CAPTURE_FILTER_POLICY_VERSION = 2;
const RAW_CAPTURE_DROP_TYPES: Record<string, string> = {
  presence_update: "drop_type:presence_update"
};
const LEGACY_RIFTREPLAY_UPLOAD_ENDPOINT = "https://riftreplay.com/api/v1/replays";
const RIFTLITE_REPLAY_ORIGIN = "https://www.riftlite.com";
const RIFTLITE_REPLAY_V2_INIT_ENDPOINT = `${RIFTLITE_REPLAY_ORIGIN}/api/v2/replays/init`;
const RIFTLITE_REPLAY_V2_MAX_GZIP_BYTES = 4 * 1024 * 1024;
const RIFTLITE_REPLAY_V2_MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const RAW_CAPTURE_INDEX_SUFFIX = ".riftlite-index.json";
const ATLAS_POSTGAME_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const RAW_CAPTURE_JOURNAL_SUFFIX = ".riftlite-active.jsonl";
const RAW_CAPTURE_MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const RAW_CAPTURE_JOURNAL_HANDLE_IDLE_MS = 250;
const RAW_CAPTURE_RECOVERY_WARNING = "Recovered after an unexpected desktop shutdown. The final moments of this replay may be missing.";
const RAW_CAPTURE_RETENTION_WARNING = "Retained locally before RiftLite released an inactive capture session whose replay association had not completed.";
const FIREBASE_API_KEY = "AIzaSyBNqEY-i_CggjhDKVltoPQFrSOEfHF7fBA";
const RAW_CAPTURE_TEMPORAL_MAX_PRELUDE_MS = 15 * 60 * 1000;
const RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS = 3 * 60 * 1000;
const RAW_CAPTURE_TEMPORAL_MAX_MATCH_MS = 6 * 60 * 60 * 1000;
const RAW_CAPTURE_MAX_DATE_MS = 8_640_000_000_000_000;
const RAW_CAPTURE_AUTO_UPLOAD_RETRY_COOLDOWN_MS = 2 * 60 * 1000;
const RAW_CAPTURE_MAX_AUTO_UPLOAD_RETRY_DELAY_MS = 30 * 60 * 1000;
const RAW_CAPTURE_STALE_PROCESSING_MS = 10 * 60 * 1000;
const RIFTLITE_REPLAY_REQUEST_TIMEOUT_MS = 30_000;
const RIFTLITE_REPLAY_UPLOAD_REQUEST_TIMEOUT_MS = 60_000;
const RIFTLITE_REPLAY_AUTH_TIMEOUT_MS = 30_000;
const RIFTLITE_REPLAY_MAX_IN_CALL_RETRY_DELAY_MS = 1_000;

class RawCaptureParentInactiveError extends Error {
  constructor() {
    super("The local replay or match was removed while its Web Replay operation was running.");
    this.name = "RawCaptureParentInactiveError";
  }
}

class RawCaptureDiscordResultChangedError extends Error {}

class RawCaptureDiscordConsentChangedError extends Error {
  constructor() {
    super("Automatic Discord replay sharing was cancelled because its destination consent changed.");
    this.name = "RawCaptureDiscordConsentChangedError";
  }
}

type RawCaptureTemporalWindow = {
  startedAt: number;
  completedAt: number;
};

type UnassociatedRawCaptureLoss = {
  receipt: RawCaptureIngressLoss;
  candidateSessionIds: string[];
  expiresAt: number;
};

export class RawCaptureService {
  private readonly postgameIndex = new AtlasPostgameManifestIndex();
  private readonly sessions = new Map<string, ActiveRawCaptureSession>();
  private readonly sessionIdByTransport = new Map<string, string>();
  private readonly finalizingSessionIds = new Set<string>();
  private lastUploadUrl = "";
  private lastAssociationError = "";
  private pendingUploadPromise: Promise<number> | null = null;
  private pendingForcedUploadRequested = false;
  private pendingForcedUploadLimit = 0;
  private appendFrameTail: Promise<void> = Promise.resolve();
  private pendingFrameCount = 0;
  private pendingFrameBytes = 0;
  private readonly pendingFrameTransports = new Map<string, number>();
  private readonly pendingIngressLosses = new Map<string, RawCaptureIngressLoss>();
  private readonly unassociatedIngressLosses = new Map<string, UnassociatedRawCaptureLoss>();
  private ingressLossTimer: ReturnType<typeof setTimeout> | undefined;
  private timedIngressLossFlushPending = false;
  private readonly captureTaskTails = new Map<string, Promise<void>>();
  private readonly journalPathsBySessionId = new Map<string, string>();
  private readonly journalHandlesBySessionId = new Map<string, FileHandle>();
  private readonly journalHandleCloseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ownedJournalPaths = new Set<string>();
  private readonly journalRewriteSessionIds = new Set<string>();
  private readonly retiredJournalPathsBySessionId = new Map<string, Set<string>>();
  private readonly journalFallbackSessionIds = new Set<string>();
  private journalRecoveryPromise: Promise<void> | null = null;
  private journalRecoveryFailedSettings: UserSettings | null = null;
  private journalRecoveryRetryAfter = 0;
  private uploadDiagnosticsInFlight: { settings: UserSettings; promise: Promise<WebReplayUploadDiagnostics> } | null = null;

  constructor(
    private readonly store: RiftLiteStore,
    private readonly linkedAccountIdTokenProvider: LinkedAccountIdTokenProvider = (expectedAccountUid) => (
      firebaseIdTokenFromSettings(store, expectedAccountUid)
    ),
    private readonly webReplayPublishedHandler: WebReplayPublishedHandler = () => undefined,
    private readonly replayUpdatedHandler: ReplayUpdatedHandler = () => undefined,
    private readonly activeJournalDirectory?: string,
    private readonly automaticCheckpoint?: () => void
  ) {}

  async appendFrame(payload: RawCaptureAppendFramePayload): Promise<void> {
    if (payload.platform !== "atlas") return;
    const bytes = Buffer.byteLength(payload.frame.raw, "utf8");
    const retainedBytes = [...this.sessions.values()].reduce((sum, session) => sum + session.byteSize, 0);
    if (this.pendingFrameCount >= RAW_CAPTURE_MAX_PENDING_FRAMES ||
      retainedBytes + this.pendingFrameBytes + bytes > RAW_CAPTURE_MAX_ACTIVE_BYTES) {
      // Rejections aggregate behind already admitted work, even before the
      // first frame has resolved its session. Do not append a task per drop.
      if (isDiscardedRawCapturePresence(payload.frame.raw)) return;
      this.recordIngressLoss({ requestUrl: payload.requestUrl || "", socketId: payload.frame.socketId || "ws-1",
        loss: { version: 1, reasons: ["capture-buffer-limit"], droppedFrames: 1,
          firstAt: payload.frame.ts, lastAt: payload.frame.ts } });
      return;
    }
    // Keep rejected frames before the next admitted snapshot/session boundary.
    this.flushPendingIngressLosses();
    this.pendingFrameCount++;
    this.pendingFrameBytes += bytes;
    const transport = `${payload.requestUrl || ""}\u0000${payload.frame.socketId || "ws-1"}`;
    this.pendingFrameTransports.set(transport, (this.pendingFrameTransports.get(transport) ?? 0) + 1);
    let ownsBytes = true;
    const releaseBytes = () => {
      if (ownsBytes) { ownsBytes = false; this.pendingFrameBytes -= bytes; }
    };
    const operation = this.appendFrameTail.then(() => this.appendFrameNow(payload, releaseBytes)).finally(() => {
      releaseBytes();
      this.pendingFrameCount--;
      const remaining = (this.pendingFrameTransports.get(transport) ?? 1) - 1;
      if (remaining) this.pendingFrameTransports.set(transport, remaining);
      else this.pendingFrameTransports.delete(transport);
    });
    this.appendFrameTail = operation.catch(() => undefined);
    return operation;
  }

  recordIngressLoss(receipt: RawCaptureIngressLoss): void {
    this.pruneUnassociatedIngressLosses();
    const loss = normalizedRawCaptureLoss(receipt.loss);
    if (!loss || !receipt.requestUrl || receipt.requestUrl.length > 4096 || !receipt.socketId || receipt.socketId.length > 256) return;
    const key = `${receipt.requestUrl}\u0000${receipt.socketId}`;
    const routedId = this.sessionIdByTransport.get(key);
    const routedSession = routedId ? this.sessions.get(routedId) : undefined;
    if (routedSession && loss.lastAt < routedSession.firstSeenAt) return;
    const previous = this.pendingIngressLosses.get(key);
    // At most two transports per bounded active session. Rejections never
    // retain raw payloads or create a promise/disk write for every dropped frame.
    if (!previous && this.pendingIngressLosses.size >= RAW_CAPTURE_MAX_ACTIVE_SESSIONS * 2) {
      // Unassociated noise must not crowd out a transport already being saved.
      const unassociatedKey = routedSession || this.pendingFrameTransports.has(key) ? [...this.pendingIngressLosses.keys()].find((candidate) => {
        const candidateId = this.sessionIdByTransport.get(candidate);
        return (!candidateId || !this.sessions.has(candidateId)) && !this.pendingFrameTransports.has(candidate);
      }) : undefined;
      if (!unassociatedKey) return;
      this.pendingIngressLosses.delete(unassociatedKey);
    }
    this.pendingIngressLosses.set(key, { requestUrl: receipt.requestUrl, socketId: receipt.socketId,
      loss: mergeRawCaptureLoss(previous?.loss, loss) });
    this.scheduleIngressLossFlush();
  }

  private scheduleIngressLossFlush(): void {
    if (this.ingressLossTimer || this.timedIngressLossFlushPending || !this.pendingIngressLosses.size) return;
    this.ingressLossTimer = setTimeout(() => {
      this.ingressLossTimer = undefined;
      this.timedIngressLossFlushPending = true;
      this.flushPendingIngressLosses();
      void this.appendFrameTail.finally(() => {
        this.timedIngressLossFlushPending = false;
        this.scheduleIngressLossFlush();
      });
    }, 250);
    this.ingressLossTimer.unref?.();
  }

  private flushPendingIngressLosses(): void {
    if (this.ingressLossTimer) clearTimeout(this.ingressLossTimer);
    this.ingressLossTimer = undefined;
    if (!this.pendingIngressLosses.size) return;
    const receipts = [...this.pendingIngressLosses.entries()];
    this.pendingIngressLosses.clear();
    const operation = this.appendFrameTail.then(async () => {
      const settings = await this.store.getSettings();
      if (!settings.rawCapture.enabled) return;
      for (const [key, receipt] of receipts) {
        // Never use the socket-only fallback: another room may reuse that ID.
        const sessionId = this.sessionIdByTransport.get(key);
        const session = sessionId ? this.sessions.get(sessionId) : undefined;
        if (!session) { this.retainUnassociatedIngressLoss(key, receipt); continue; }
        if (this.finalizingSessionIds.has(session.captureSessionId) || receipt.loss.firstAt < session.firstSeenAt) continue;
        await this.applyIngressLoss(session, receipt.loss, settings);
      }
      // The enqueue cap must not prevent the existing idle-retention path from
      // ever running again. This bounded flush owns no rejected raw bodies.
      if (receipts.some(([, receipt]) => receipt.loss.reasons.includes("capture-buffer-limit")) &&
        [...this.sessions.values()].reduce((sum, session) => sum + session.byteSize, 0) > RAW_CAPTURE_MAX_ACTIVE_BYTES - 1_500_000) {
        const now = Math.max(...receipts.map(([, receipt]) => receipt.loss.lastAt));
        await this.pruneStaleSessions(now, settings);
        if ([...this.sessions.values()].reduce((sum, session) => sum + session.byteSize, 0) > RAW_CAPTURE_MAX_ACTIVE_BYTES - 1_500_000) {
          await this.retainOldestCompletedSession(settings, now);
        }
      }
    });
    this.appendFrameTail = operation.catch(() => undefined);
  }

  private pruneUnassociatedIngressLosses(): void {
    const now = Date.now();
    for (const [key, value] of this.unassociatedIngressLosses) {
      value.candidateSessionIds = value.candidateSessionIds.filter(id => this.sessions.has(id) && !this.finalizingSessionIds.has(id));
      if (value.expiresAt <= now || !value.candidateSessionIds.length) this.unassociatedIngressLosses.delete(key);
    }
  }

  private retainUnassociatedIngressLoss(key: string, receipt: RawCaptureIngressLoss): void {
    this.pruneUnassociatedIngressLosses();
    const candidates = [...this.sessions.values()].filter(session =>
      !this.finalizingSessionIds.has(session.captureSessionId) && receipt.loss.firstAt >= session.firstSeenAt
    ).map(session => session.captureSessionId);
    if (!candidates.length) return;
    const previous = this.unassociatedIngressLosses.get(key);
    // Connection query parameters may change on reconnect. The later accepted
    // frame must prove its exact notice URL/socket and an already-active capture
    // identity; the previous connection URL is not an identity proof.
    // A later capture must never become eligible for an earlier receipt merely
    // because it reused the same URL/socket. Merge only a shared frozen identity.
    const sharedCandidates = previous?.candidateSessionIds.filter(id => candidates.includes(id)) ?? [];
    if (!previous && this.unassociatedIngressLosses.size >= RAW_CAPTURE_MAX_ACTIVE_SESSIONS * 2) {
      const expendable = [...this.unassociatedIngressLosses.keys()].find(candidate => !this.pendingFrameTransports.has(candidate));
      if (!expendable) return;
      this.unassociatedIngressLosses.delete(expendable);
    }
    this.unassociatedIngressLosses.set(key, {
      receipt: { ...receipt, loss: sharedCandidates.length ? mergeRawCaptureLoss(previous!.receipt.loss, receipt.loss) : receipt.loss },
      candidateSessionIds: sharedCandidates.length ? sharedCandidates : candidates,
      expiresAt: sharedCandidates.length ? previous!.expiresAt : Date.now() + RAW_CAPTURE_SESSION_IDLE_MS
    });
    // Dormant notices own no timer/task. Only later admitted identity evidence,
    // normal ingress or session cleanup revisits this bounded map.
  }

  private async associateIngressLoss(
    session: ActiveRawCaptureSession, details: RawCaptureFrameDetails, requestUrl: string, socketId: string,
    ts: number, settings: UserSettings
  ): Promise<void> {
    this.pruneUnassociatedIngressLosses();
    const key = `${requestUrl}\u0000${socketId}`;
    const pending = this.unassociatedIngressLosses.get(key);
    if (!pending) return;
    if (details.type === "search") { this.unassociatedIngressLosses.delete(key); return; }
    const hasIdentity = Boolean(details.captureSessionId || details.roomCode || details.previousRoomCode || details.seriesId || details.matchId || details.replayId);
    if (!hasIdentity) return;
    this.unassociatedIngressLosses.delete(key);
    const identified = this.findSessionForFrameIdentity(details);
    if (identified !== session || hasRawCaptureIdentityConflict(session, details) ||
      !pending.candidateSessionIds.includes(session.captureSessionId) ||
      pending.receipt.loss.firstAt < session.firstSeenAt || pending.receipt.loss.lastAt > ts) return;
    await this.applyIngressLoss(session, pending.receipt.loss, settings);
  }

  private async applyIngressLoss(session: ActiveRawCaptureSession, loss: RawCaptureLoss, settings: UserSettings): Promise<void> {
    const previous = session.captureLoss;
    session.captureLoss = mergeRawCaptureLoss(previous, loss);
    updateCaptureLossDiagnostic(session);
    // Persist the first loss and every new reason (bounded small rows).
    // Subsequent retained frames checkpoint cumulative counts; final export
    // keeps all counts. A crash may lower counts, never erase known loss.
    if (!previous || loss.reasons.some(reason => !previous.reasons.includes(reason))) {
      await this.checkpointActiveSession(session, null, settings);
    }
  }

  private async appendFrameNow(payload: RawCaptureAppendFramePayload, releasePendingBytes: () => void): Promise<void> {
    if (payload.platform !== "atlas") {
      return;
    }
    const settings = await this.store.getSettings();
    await this.ensureInterruptedCaptureRecovery(settings, false);
    if (!settings.rawCapture.enabled) {
      await this.clearSessionsAndJournals();
      return;
    }
    const raw = payload.frame.raw;
    const details = extractRawCaptureDetails(raw);
    if (!shouldKeepRawFrame(raw, details.type)) {
      return;
    }
    const ts = Number.isFinite(payload.frame.ts) ? payload.frame.ts : Date.now();
    const requestUrl = payload.requestUrl || "";
    const socketId = payload.frame.socketId || "ws-1";
    await this.pruneStaleSessions(ts, settings);
    if (
      this.sessions.size >= RAW_CAPTURE_MAX_ACTIVE_SESSIONS &&
      this.frameNeedsNewSession(details, socketId, requestUrl)
    ) {
      await this.freeCaptureSlot(settings, ts);
    }
    const webReplayAutoUploadAccountUid = riftLiteWebReplayAutoUploadAccountUid(settings);
    const discordShareHubIds = riftLiteWebReplayDiscordShareHubIds(settings);
    const webReplayDiscordShareAccountUid = discordShareHubIds.length
      ? normalizeRiftLiteAccountUid(settings.accountUid)
      : "";
    const session = this.sessionForFrame(
      details,
      socketId,
      requestUrl,
      ts,
      webReplayAutoUploadAccountUid,
      webReplayDiscordShareAccountUid,
      discordShareHubIds
    );
    if (!session) return;
    await this.associateIngressLoss(session, details, requestUrl, socketId, ts, settings);
    if (session.capped) {
      return;
    }
    const frameBytes = Buffer.byteLength(raw, "utf8");
    const nextByteSize = session.byteSize + frameBytes;
    const nextAggregateByteSize = Array.from(this.sessions.values())
      .reduce((total, activeSession) => total + activeSession.byteSize, 0) + frameBytes;
    if (
      nextByteSize > RAW_CAPTURE_MAX_BYTES ||
      nextAggregateByteSize > RAW_CAPTURE_MAX_ACTIVE_BYTES ||
      session.frames.length >= RAW_CAPTURE_MAX_MESSAGES
    ) {
      session.capped = true;
      session.lastError = nextAggregateByteSize > RAW_CAPTURE_MAX_ACTIVE_BYTES
        ? "Raw capture memory limit reached. RiftLite stopped buffering additional replay data."
        : "Raw capture too large. RiftLite stopped buffering this replay.";
      return;
    }
    if (!session.sockets[socketId]) {
      session.sockets[socketId] = {
        socketId,
        url: requestUrl,
        openedAt: ts,
        closedAt: null,
        close: { code: null, reason: "", wasClean: null }
      };
    } else if (requestUrl && !session.sockets[socketId].url) {
      session.sockets[socketId].url = requestUrl;
    }
    this.updateLifecycle(session, details, ts, session.nextSeq);
    const dropReason = details.type ? RAW_CAPTURE_DROP_TYPES[details.type] || null : null;
    const frame: RawCaptureFrame = {
      seq: session.nextSeq,
      ts,
      dir: payload.frame.dir,
      socketId,
      type: details.type || null,
      raw,
      drop: Boolean(dropReason),
      dropReason
    };
    session.nextSeq += 1;
    session.frames.push(frame);
    session.byteSize = nextByteSize;
    releasePendingBytes();
    session.lastSeenAt = ts;
    session.requestUrl = requestUrl || session.requestUrl;
    session.roomCode = details.roomCode || session.roomCode;
    rememberRoomCode(session, details.roomCode);
    session.seriesId = details.seriesId || session.seriesId;
    session.matchId = details.matchId || session.matchId;
    rememberRawCaptureIdentity(session.matchIds, details.matchId);
    session.replayId = details.replayId || session.replayId;
    rememberRawCaptureIdentity(session.replayIds, details.replayId);
    rememberRawCaptureIdentity(session.sourceCaptureSessionIds, details.captureSessionId);
    session.matchFormat = details.matchFormat || session.matchFormat;
    if (session.provisional && isAuthoritativeRawCaptureFrame(details)) {
      session.webReplayAutoUploadAccountUid = webReplayAutoUploadAccountUid;
      session.webReplayDiscordShareAccountUid = webReplayDiscordShareAccountUid;
      session.webReplayDiscordShareHubIds = [...discordShareHubIds];
      session.provisional = false;
      session.continuationSessionId = undefined;
    }
    session.lastPhase = details.phase || session.lastPhase;
    session.lastGameNumber = details.gameNumber ?? session.lastGameNumber;
    session.lastFrameType = details.type || session.lastFrameType;
    if (dropReason) {
      session.droppedCount += 1;
      session.droppedBytes += Buffer.byteLength(raw, "utf8");
    } else {
      session.keptCount += 1;
    }
    await this.checkpointActiveSession(session, frame, settings);
  }

  private sessionForFrame(
    details: RawCaptureFrameDetails,
    socketId: string,
    requestUrl: string,
    ts: number,
    webReplayAutoUploadAccountUid: string,
    webReplayDiscordShareAccountUid: string,
    webReplayDiscordShareHubIds: string[]
  ): ActiveRawCaptureSession | null {
    const routedSessionId = rawCaptureTransportKeys(requestUrl, socketId)
      .map((key) => this.sessionIdByTransport.get(key))
      .find(Boolean);
    let routedSession = routedSessionId && !this.finalizingSessionIds.has(routedSessionId)
      ? this.sessions.get(routedSessionId)
      : undefined;
    const startsNewPrelude = details.type === "search" && Boolean(routedSession && !routedSession.provisional);
    let session = startsNewPrelude ? null : this.findSessionForFrameIdentity(details);
    if (session && hasRawCaptureIdentityConflict(session, details)) {
      session = null;
    }

    if (routedSession?.provisional && routedSession.continuationSessionId) {
      const continuation = this.sessions.get(routedSession.continuationSessionId);
      if (
        continuation &&
        !this.finalizingSessionIds.has(continuation.captureSessionId) &&
        canMergeProvisionalRawCaptureSession(continuation, routedSession, details)
      ) {
        this.mergeProvisionalSession(continuation, routedSession);
        routedSession = continuation;
        session = continuation;
      }
    }
    if (
      session &&
      routedSession &&
      session.captureSessionId !== routedSession.captureSessionId &&
      canMergeProvisionalRawCaptureSession(session, routedSession, details)
    ) {
      this.mergeProvisionalSession(session, routedSession);
      routedSession = session;
    }
    if (!session && !startsNewPrelude && routedSession && !hasRawCaptureIdentityConflict(routedSession, details)) {
      session = routedSession;
    }
    if (!session) {
      if (this.sessions.size >= RAW_CAPTURE_MAX_ACTIVE_SESSIONS) {
        // A new search or conflicting identity ended this transport's old
        // route. Later unlabelled packets cannot safely go to the old game.
        for (const key of rawCaptureTransportKeys(requestUrl, socketId)) this.sessionIdByTransport.delete(key);
        this.lastAssociationError = "All Atlas recording slots are in use. RiftLite could not start another recording.";
        return null;
      }
      session = this.createSession(
        requestUrl,
        ts,
        routedSession?.captureSessionId,
        webReplayAutoUploadAccountUid,
        webReplayDiscordShareAccountUid,
        webReplayDiscordShareHubIds
      );
    }
    if (
      details.roomCode &&
      session.roomCode &&
      !identityEquals(details.roomCode, session.roomCode) &&
      !session.roomCodes.some((roomCode) => identityEquals(roomCode, details.roomCode))
    ) {
      session.boundaries.push({
        at: ts,
        reason: `room-code-change:${session.roomCode}->${details.roomCode}`
      });
    }
    for (const key of rawCaptureTransportKeys(requestUrl, socketId)) {
      this.sessionIdByTransport.set(key, session.captureSessionId);
    }
    return session;
  }

  private findSessionForFrameIdentity(details: RawCaptureFrameDetails): ActiveRawCaptureSession | null {
    const availableSessions = Array.from(this.sessions.values())
      .filter((session) => !this.finalizingSessionIds.has(session.captureSessionId));
    const findUnique = (predicate: (session: ActiveRawCaptureSession) => boolean) => (
      uniqueRawCaptureSession(availableSessions.filter(predicate))
    );
    if (details.captureSessionId) {
      const matched = findUnique((session) => (
        identityEquals(session.captureSessionId, details.captureSessionId) ||
        session.sourceCaptureSessionIds.some((id) => identityEquals(id, details.captureSessionId))
      ));
      if (matched) {
        return matched;
      }
    }
    for (const [value, select] of [
      [details.seriesId, (session: ActiveRawCaptureSession) => session.seriesId],
      [details.matchId, (session: ActiveRawCaptureSession) => [session.matchId, ...session.matchIds]],
      [details.replayId, (session: ActiveRawCaptureSession) => [session.replayId, ...session.replayIds]]
    ] as const) {
      if (value) {
        const matched = findUnique((session) => {
          const selected = select(session);
          const candidates = Array.isArray(selected) ? selected : [selected];
          return candidates.some((candidate) => identityEquals(candidate, value));
        });
        if (matched) {
          return matched;
        }
      }
    }
    for (const roomCode of [details.previousRoomCode, details.roomCode]) {
      if (!roomCode) {
        continue;
      }
      const matched = findUnique((session) => (
        identityEquals(session.roomCode, roomCode) ||
        session.roomCodes.some((knownRoomCode) => identityEquals(knownRoomCode, roomCode))
      ));
      if (matched) {
        return matched;
      }
    }
    return null;
  }

  private createSession(
    requestUrl: string,
    ts: number,
    continuationSessionId: string | undefined,
    webReplayAutoUploadAccountUid: string,
    webReplayDiscordShareAccountUid: string,
    webReplayDiscordShareHubIds: string[]
  ): ActiveRawCaptureSession {
    const session: ActiveRawCaptureSession = {
      captureSessionId: randomUUID(),
      platform: "atlas",
      requestUrl,
      frames: [],
      sockets: {},
      boundaries: [{ at: ts, reason: "session-start" }],
      diagnostics: [],
      nextSeq: 0,
      byteSize: 0,
      capped: false,
      firstSeenAt: ts,
      lastSeenAt: ts,
      roomCode: "",
      roomCodes: [],
      seriesId: "",
      matchId: "",
      matchIds: [],
      replayId: "",
      replayIds: [],
      sourceCaptureSessionIds: [],
      matchFormat: "",
      webReplayAutoUploadAccountUid,
      webReplayDiscordShareAccountUid,
      webReplayDiscordShareHubIds: [...webReplayDiscordShareHubIds],
      provisional: true,
      continuationSessionId,
      lastPhase: "",
      phases: [],
      games: [],
      keptCount: 0,
      droppedCount: 0,
      droppedBytes: 0,
      lastFrameType: "",
      lastError: ""
    };
    this.sessions.set(session.captureSessionId, session);
    return session;
  }

  private async pruneStaleSessions(now: number, settings: UserSettings): Promise<void> {
    const staleSessions = [...this.sessions.values()].filter((session) => (
      !this.finalizingSessionIds.has(session.captureSessionId) &&
      now >= session.lastSeenAt &&
      now - session.lastSeenAt > RAW_CAPTURE_SESSION_IDLE_MS
    ));
    for (const session of staleSessions) {
      if (this.sessionHasDurableRetentionEvidence(session)) {
        await this.retainSessionDurably(session, settings, now, "idle-retention");
      } else {
        // Search/prelude-only journals are not match captures. Preserve the
        // existing bounded cleanup behavior for them instead of growing the
        // replay folder with unusable orphan artifacts.
        await this.discardSessionJournal(session.captureSessionId);
        this.forgetSessionInMemory(session.captureSessionId);
      }
    }
  }

  private sessionHasDurableRetentionEvidence(session: ActiveRawCaptureSession): boolean {
    if (session.provisional) {
      return false;
    }
    const hasGameplayPhase = [...session.phases, ...session.games.flatMap((game) => game.phases)]
      .some((phase) => [
        "matchup", "initiative", "mulligan", "battlefield", "in_game", "sideboarding", "game_end"
      ].includes(phase.normalizedPhase || normalizeAtlasReplayPhase(phase.phase)));
    return hasGameplayPhase ||
      session.lastFrameType === "room_shell_leave" ||
      session.boundaries.some((boundary) => boundary.reason === "end-of-match");
  }

  private frameNeedsNewSession(
    details: RawCaptureFrameDetails,
    socketId: string,
    requestUrl: string
  ): boolean {
    const routedSessionId = rawCaptureTransportKeys(requestUrl, socketId)
      .map((key) => this.sessionIdByTransport.get(key))
      .find(Boolean);
    const routedSession = routedSessionId && !this.finalizingSessionIds.has(routedSessionId)
      ? this.sessions.get(routedSessionId)
      : undefined;
    if (details.type === "search" && routedSession && !routedSession.provisional) {
      return true;
    }
    const identitySession = this.findSessionForFrameIdentity(details);
    if (identitySession && !hasRawCaptureIdentityConflict(identitySession, details)) {
      return false;
    }
    return !routedSession || hasRawCaptureIdentityConflict(routedSession, details);
  }

  private async freeCaptureSlot(settings: UserSettings, now: number): Promise<void> {
    // A busy evening can fill every slot with Atlas handshakes before the
    // six-hour idle sweep. Reuse the oldest connection-only slot first.
    const lobby = [...this.sessions.values()]
      .filter(session => !session.captureLoss && !session.capped && !this.finalizingSessionIds.has(session.captureSessionId))
      .sort((left, right) => left.lastSeenAt - right.lastSeenAt)
      .find(session => isAtlasConnectionOrLobbySession(session, session.frames));
    if (lobby) {
      this.forgetSessionInMemory(lobby.captureSessionId);
      await this.discardSessionJournal(lobby.captureSessionId);
      return;
    }
    await this.retainOldestCompletedSession(settings, now);
  }

  private async retainOldestCompletedSession(settings: UserSettings, now: number): Promise<boolean> {
    const candidate = [...this.sessions.values()]
      .filter((session) => !this.finalizingSessionIds.has(session.captureSessionId))
      .filter((session) => {
        const phase = normalizeAtlasReplayPhase(session.lastPhase);
        return phase === "game_end" ||
          session.lastFrameType === "room_shell_leave" ||
          session.boundaries.some((boundary) => boundary.reason === "end-of-match");
      })
      .sort((left, right) => left.lastSeenAt - right.lastSeenAt)[0];
    return candidate ? this.retainSessionDurably(candidate, settings, now, "capacity-retention") : false;
  }

  private async retainSessionDurably(
    session: ActiveRawCaptureSession,
    settings: UserSettings,
    retainedAt: number,
    reason: "idle-retention" | "capacity-retention"
  ): Promise<boolean> {
    if (this.finalizingSessionIds.has(session.captureSessionId)) {
      return false;
    }
    const safeRetainedAt = Number.isFinite(retainedAt) && Math.abs(retainedAt) <= RAW_CAPTURE_MAX_DATE_MS
      ? retainedAt
      : Date.now();
    const retainedAtIso = new Date(safeRetainedAt).toISOString();
    const retainedSession: ActiveRawCaptureSession = {
      ...session,
      boundaries: [...session.boundaries, { at: session.lastSeenAt, reason }],
      diagnostics: [...session.diagnostics, {
        ts: safeRetainedAt,
        severity: "warn",
        code: "active_session_retained_locally",
        message: RAW_CAPTURE_RETENTION_WARNING
      }]
    };
    this.finalizingSessionIds.add(session.captureSessionId);
    try {
      await this.persistSession(retainedSession, {
        platform: "atlas",
        title: "Retained Atlas capture",
        completedAt: retainedAtIso
      }, undefined, settings, {
        recoveredFromJournalAt: retainedAtIso,
        journalPromotionWarning: RAW_CAPTURE_RETENTION_WARNING
      });
      await this.discardSessionJournal(session.captureSessionId);
      this.forgetSessionInMemory(session.captureSessionId);
      this.lastAssociationError = "";
      return true;
    } catch (error) {
      this.lastAssociationError = `RiftLite kept an inactive Web Replay journal for a later recovery attempt: ${
        truncateForUi(error instanceof Error ? error.message : String(error), 220)
      }`;
      return false;
    } finally {
      this.finalizingSessionIds.delete(session.captureSessionId);
    }
  }

  private mergeProvisionalSession(
    target: ActiveRawCaptureSession,
    provisional: ActiveRawCaptureSession
  ): void {
    if (target.captureSessionId === provisional.captureSessionId) {
      return;
    }
    const previousRoomCode = target.roomCode;
    const provisionalRoomCode = provisional.roomCodes[0] || provisional.roomCode;
    const sourceOffset = target.frames.length;
    target.frames.push(...provisional.frames.map((frame, index) => ({
      ...frame,
      seq: sourceOffset + index
    })));
    target.nextSeq = target.frames.length;
    target.byteSize += provisional.byteSize;
    target.capped = target.capped || provisional.capped || target.byteSize > RAW_CAPTURE_MAX_BYTES;
    target.firstSeenAt = Math.min(target.firstSeenAt, provisional.firstSeenAt);
    if (provisional.lastSeenAt >= target.lastSeenAt) {
      target.lastSeenAt = provisional.lastSeenAt;
      target.requestUrl = provisional.requestUrl || target.requestUrl;
      target.roomCode = provisional.roomCode || target.roomCode;
      target.matchId = provisional.matchId || target.matchId;
      target.replayId = provisional.replayId || target.replayId;
      target.matchFormat = provisional.matchFormat || target.matchFormat;
      target.lastPhase = provisional.lastPhase || target.lastPhase;
      target.lastGameNumber = provisional.lastGameNumber ?? target.lastGameNumber;
      target.lastFrameType = provisional.lastFrameType || target.lastFrameType;
    }
    for (const roomCode of provisional.roomCodes) rememberRoomCode(target, roomCode);
    for (const matchId of provisional.matchIds) rememberRawCaptureIdentity(target.matchIds, matchId);
    for (const replayId of provisional.replayIds) rememberRawCaptureIdentity(target.replayIds, replayId);
    for (const captureId of [provisional.captureSessionId, ...provisional.sourceCaptureSessionIds]) {
      rememberRawCaptureIdentity(target.sourceCaptureSessionIds, captureId);
    }
    target.boundaries.push(
      ...provisional.boundaries
        .filter((boundary) => boundary.reason !== "session-start")
        .map((boundary) => ({ ...boundary })),
      ...(
        previousRoomCode &&
        provisionalRoomCode &&
        !identityEquals(previousRoomCode, provisionalRoomCode)
          ? [{
              at: provisional.firstSeenAt,
              reason: `room-code-change:${previousRoomCode}->${provisionalRoomCode}`
            }]
          : []
      ),
      { at: provisional.firstSeenAt, reason: "provisional-session-merged" }
    );
    target.boundaries.sort((left, right) => left.at - right.at);
    target.diagnostics.push(...provisional.diagnostics.map((diagnostic) => ({ ...diagnostic })));
    if (provisional.captureLoss) target.captureLoss = mergeRawCaptureLoss(target.captureLoss, provisional.captureLoss);
    updateCaptureLossDiagnostic(target);
    target.phases.push(...provisional.phases.map((phase) => shiftPhaseSegment(phase, sourceOffset)));
    target.games.push(...provisional.games.map((game) => shiftGameSegment(game, sourceOffset)));
    target.keptCount += provisional.keptCount;
    target.droppedCount += provisional.droppedCount;
    target.droppedBytes += provisional.droppedBytes;
    target.lastError = provisional.lastError || target.lastError;
    for (const [socketId, socket] of Object.entries(provisional.sockets)) {
      target.sockets[socketId] = mergeRawCaptureSocket(target.sockets[socketId], socket);
    }
    this.journalRewriteSessionIds.add(target.captureSessionId);
    const provisionalJournalPath = this.journalPathsBySessionId.get(provisional.captureSessionId);
    if (provisionalJournalPath) {
      this.retainSessionJournal(target.captureSessionId, provisionalJournalPath);
    }
    for (const path of this.retiredJournalPathsBySessionId.get(provisional.captureSessionId) ?? []) {
      this.retainSessionJournal(target.captureSessionId, path);
    }
    this.retiredJournalPathsBySessionId.delete(provisional.captureSessionId);
    this.sessions.delete(provisional.captureSessionId);
    for (const [key, sessionId] of this.sessionIdByTransport) {
      if (sessionId === provisional.captureSessionId) {
        this.sessionIdByTransport.set(key, target.captureSessionId);
      }
    }
  }

  async finishForReplay(
    replay: ReplayRecord,
    explicitIdentity: RawCaptureFinishIdentity = {}
  ): Promise<ReplayRecord> {
    return await this.finishCapture({
      ...explicitIdentity,
      platform: replay.platform,
      localReplayId: replay.id,
      localMatchId: replay.matchId,
      title: replay.title,
      capturedAt: replay.capturedAt,
      completedAt: explicitIdentity.completedAt || latestReplayEventTimestamp(replay)
    }, replay) ?? replay;
  }

  async finishCapture(
    explicitIdentity: RawCaptureFinishIdentity,
    replay?: ReplayRecord
  ): Promise<ReplayRecord | null> {
    await this.drainPendingFrames();
    const settings = await this.store.getSettings();
    await this.ensureInterruptedCaptureRecovery(settings);
    if (!settings.rawCapture.enabled) {
      await this.clearSessionsAndJournals();
      return replay ?? null;
    }
    const platform = explicitIdentity.platform ?? replay?.platform;
    if (platform !== "atlas" || replay?.rawCapture) {
      return replay ?? null;
    }

    const identity = replay
      ? rawCaptureReplayIdentity(replay, explicitIdentity)
      : rawCaptureFinishIdentityValues(explicitIdentity);
    const persistedTemporalWindow = rawCaptureTemporalWindow(explicitIdentity, replay);
    const temporalWindow = !identity.playedMarkers?.length && rawCaptureFinishHasRemoteIdentity(explicitIdentity, replay)
      ? null
      : persistedTemporalWindow;
    const timeOnly = temporalWindow && identity.playedMarkers?.length === 0;
    const selection = timeOnly
      ? await this.findCaptureByTimeWindow(identity, temporalWindow, settings)
      : { session: this.findSessionForIdentity(identity, temporalWindow), manifest: null };
    const session = selection.session;
    let manifest = selection.manifest;
    if (session?.frames.length) {
      this.lastAssociationError = "";
      session.matchId = explicitIdentity.matchId || session.matchId;
      rememberRawCaptureIdentity(session.matchIds, explicitIdentity.matchId || "");
      for (const matchId of explicitIdentity.matchIds ?? []) {
        rememberRawCaptureIdentity(session.matchIds, matchId);
      }
      session.replayId = explicitIdentity.replayId || session.replayId;
      rememberRawCaptureIdentity(session.replayIds, explicitIdentity.replayId || "");
      for (const replayId of explicitIdentity.replayIds ?? []) {
        rememberRawCaptureIdentity(session.replayIds, replayId);
      }
      this.finalizingSessionIds.add(session.captureSessionId);
      try {
        manifest = await this.persistSession(session, explicitIdentity, replay, settings);
        await this.discardSessionJournal(session.captureSessionId);
        this.removeSession(session.captureSessionId);
      } finally {
        this.finalizingSessionIds.delete(session.captureSessionId);
      }
    } else if (!timeOnly) {
      manifest = await this.findPersistedCapture(identity, settings, persistedTemporalWindow);
    }
    if (!manifest) {
      const gameTitle = truncateForUi((replay?.title || explicitIdentity.title || "this game").trim(), 100);
      this.lastAssociationError = `RiftLite couldn’t identify a single Atlas recording for ${gameTitle || "this game"}. Any available recordings have been kept.`;
      return replay ?? null;
    }
    this.lastAssociationError = "";
    return this.withCaptureTask(manifest.metadata.captureSessionId, () => (
      this.finishPersistedCaptureUnlocked(manifest!, explicitIdentity, replay, settings)
    ));
  }

  private async finishPersistedCaptureUnlocked(
    initialManifest: PersistedRawCaptureManifest,
    explicitIdentity: RawCaptureFinishIdentity,
    replay: ReplayRecord | undefined,
    settings: UserSettings
  ): Promise<ReplayRecord | null> {
    let manifest = await readRawCaptureManifest(initialManifest.indexPath) ?? initialManifest;
    // Another finalisation may have claimed this recovered source while we
    // waited for its lock. A shared Atlas room cannot override a local parent.
    const expectedMatchId = replay?.matchId || explicitIdentity.localMatchId;
    const expectedReplayId = replay?.id || explicitIdentity.localReplayId;
    const boundMatchId = manifest.localMatchId || manifest.identity.localMatchId;
    const boundReplayId = manifest.localReplayId || manifest.identity.localReplayId;
    if ((boundMatchId && expectedMatchId && !identityEquals(boundMatchId, expectedMatchId)) ||
        (boundReplayId && expectedReplayId && !identityEquals(boundReplayId, expectedReplayId))) {
      this.lastAssociationError = "This Web Replay capture already belongs to another local game.";
      return replay ?? null;
    }
    const projectedMatch = explicitIdentity.match ?? rawCaptureMatchSummaryFromDraft(replay?.matchSnapshot);
    const match = manifest.match ?? (
      manifest.metadata.uploadStatus === "uploaded" ? undefined : projectedMatch
    );
    if (match) {
      if (manifest.metadata.uploadStatus !== "uploaded") {
        await writeRawCaptureMatchSummary(manifest.localPath, match);
      }
      const resultUpdatedAt = new Date().toISOString();
      const resultResolved = rawCaptureMatchSummaryResolved(match);
      manifest = {
        ...manifest,
        match,
        metadata: {
          ...manifest.metadata,
          resultStatus: resultResolved ? "resolved" : "pending",
          resultFinalizedAt: resultResolved
            ? manifest.metadata.resultFinalizedAt || resultUpdatedAt
            : undefined
        }
      };
    }

    if (replay || (expectedMatchId && isParentlessRecoveredManifest(manifest))) {
      const persistedIdentity = rawCapturePersistedFinishIdentity(explicitIdentity);
      manifest = {
        ...manifest,
        updatedAt: new Date().toISOString(),
        requiresLocalReplayParent: Boolean(replay),
        localReplayId: expectedReplayId,
        localMatchId: expectedMatchId,
        title: replay?.title || explicitIdentity.title || manifest.title,
        identity: {
          ...manifest.identity,
          ...persistedIdentity,
          localReplayId: expectedReplayId,
          localMatchId: expectedMatchId,
          title: replay?.title || explicitIdentity.title || manifest.title
        }
      };
      await writeRawCaptureManifest(manifest);
    }
    let saved = replay
      ? await this.saveReplayRawCapture(replay, manifest.metadata)
      : null;

    const legacyAutoUploadEnabled = rawCaptureUploadEnabled(settings);
    const webReplayAutoUploadEnabled = riftLiteWebReplayAutoUploadEnabled(settings);
    const webReplayAutoUploadEligible = rawCaptureWebReplayAutoUploadEligible(manifest.metadata, settings);
    if (
      manifest.metadata.uploadStatus !== "too-large" &&
      (legacyAutoUploadEnabled || (webReplayAutoUploadEnabled && webReplayAutoUploadEligible))
    ) {
      let uploadedAnything = false;
      if (saved && legacyAutoUploadEnabled && settings.rawCapture.apiKey.trim()) {
        const replayId = saved.id;
        try {
          // The finaliser already holds this capture's delivery lock.
          saved = await replayDeliveryCheckpoint.run(this.automaticCheckpoint, () => this.uploadLegacyRawCapture(replayId, true)) ?? saved;
        } catch (error) {
          if (error instanceof GameplayMaintenanceDeferredError) return saved;
          throw error;
        }
        uploadedAnything = saved.rawCapture?.uploadStatus === "uploaded";
      }
      if (webReplayAutoUploadEnabled && webReplayAutoUploadEligible) {
        try {
          manifest = await this.uploadPersistedCaptureToRiftLiteUnlocked(
            manifest,
            rawCaptureVisibility(settings),
            settings,
            { automatic: true }
          );
          this.lastUploadUrl = manifest.metadata.uploadUrl || this.lastUploadUrl;
          uploadedAnything = true;
          if (saved) {
            saved = await this.saveReplayRawCapture(saved, manifest.metadata);
          } else {
            await this.publishManifestWithoutReplay(manifest);
          }
        } catch (error) {
          const persistedFailure = await readRawCaptureManifest(manifest.indexPath);
          if (persistedFailure?.metadata.uploadStatus === "too-large") {
            manifest = persistedFailure;
            if (saved) {
              saved = await this.saveReplayRawCapture(saved, manifest.metadata);
            }
          } else if (!uploadedAnything) {
            manifest = persistedFailure ?? await this.saveManifestUploadFailure(manifest, error);
            if (saved) {
              saved = await this.saveReplayRawCapture(saved, manifest.metadata);
            }
          }
        }
      }
    }
    return saved;
  }

  async captureDirectory(): Promise<string> {
    return rawCaptureDirectory(await this.store.getSettings());
  }

  async registerPreparedTcgaCapture(
    prepared: PreparedTcgaWebReplayCapture,
    explicitIdentity: RawCaptureFinishIdentity,
    replay?: ReplayRecord,
    options: { deferDelivery?: boolean } = {}
  ): Promise<ReplayRecord | null> {
    if (prepared.platform !== "tcga" || explicitIdentity.platform !== "tcga" || (replay && replay.platform !== "tcga")) {
      throw new Error("Prepared TCGA Web Replay provider does not match its completed match.");
    }
    if (replay?.rawCapture) {
      return replay;
    }
    const settings = await this.store.getSettings();
    const captureAccountUid = riftLiteTcgaWebReplayCaptureAccountUid(settings);
    if (
      !captureAccountUid ||
      !prepared.expectedAccountUid ||
      !riftLiteAccountUidEquals(prepared.expectedAccountUid, captureAccountUid)
    ) {
      throw new Error("TCGA Web Replay automatic upload was disabled or its consenting account changed.");
    }
    // Capture consent and upload authentication are deliberately separate. A
    // transiently missing/failed account verification must not destroy the
    // completed local TCGA artifact; it only defers delivery until account
    // verification recovers.
    const uploadAccountUid = riftLiteTcgaWebReplayAutoUploadAccountUid(settings);
    const webReplayUploadReady = Boolean(
      uploadAccountUid &&
      riftLiteAccountUidEquals(prepared.expectedAccountUid, uploadAccountUid)
    );
    // Keep the durable capture bound to the explicit consenting account. The
    // ordinary retry lane will remain closed while that account is unverified,
    // then automatically pick this artifact up after verification recovers.
    const webReplayAutoUploadEligible = riftLiteAccountUidEquals(
      prepared.expectedAccountUid,
      captureAccountUid
    );
    const match = explicitIdentity.match ?? rawCaptureMatchSummaryFromDraft(replay?.matchSnapshot);
    if (!rawCaptureMatchSummaryResolved(match)) {
      throw new Error("TCGA Web Replay requires a saved match result before upload.");
    }
    const directory = await rawCaptureDirectory(settings);
    if (!pathInsideDirectory(prepared.localPath, directory)) {
      throw new Error("Prepared TCGA Web Replay is outside the private raw-capture directory.");
    }
    const compressed = await readFile(prepared.localPath);
    await validatePreparedTcgaCapture(compressed, prepared);

    const persistedAt = new Date().toISOString();
    const title = explicitIdentity.title || replay?.title || explicitIdentity.localMatchId || prepared.captureSessionId;
    const currentDiscordHubIds = riftLiteWebReplayDiscordShareHubIds(settings);
    const discordShareHubIds = intersectStringSets(prepared.discordShareHubIds ?? [], currentDiscordHubIds);
    const webReplayDiscordShareEligible = Boolean(
      webReplayUploadReady &&
      discordShareHubIds.length &&
      riftLiteAccountUidEquals(prepared.expectedAccountUid, settings.accountUid)
    );
    const visibility = webReplayDiscordShareEligible
      ? "unlisted"
      : normalizeRawCaptureVisibility(settings.rawCapture.visibility);
    const metadata: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: prepared.captureSessionId,
      messageCount: prepared.messageCount,
      firstSeenAt: prepared.firstSeenAt,
      lastSeenAt: prepared.lastSeenAt,
      uploadStatus: "not-uploaded",
      processingStatus: "pending",
      deliveryStage: webReplayUploadReady ? "queued" : "captured",
      attemptCount: 0,
      captureCompletedAt: persistedAt,
      resultStatus: "resolved",
      resultFinalizedAt: persistedAt,
      processingUpdatedAt: persistedAt,
      localPath: prepared.localPath,
      visibility,
      webReplayAutoUploadEligible,
      webReplayAutoUploadAccountUid: captureAccountUid,
      webReplayDiscordShareEligible,
      webReplayDiscordShareAccountUid: webReplayDiscordShareEligible ? uploadAccountUid : undefined,
      webReplayDiscordShareHubIds: webReplayDiscordShareEligible ? discordShareHubIds : undefined,
      discordShareStatus: webReplayDiscordShareEligible ? "pending" : undefined
    };
    const indexPath = `${prepared.localPath}${RAW_CAPTURE_INDEX_SUFFIX}`;
    let manifest: PersistedRawCaptureManifest = {
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: persistedAt,
      platform: "tcga",
      artifactEncoding: "gzip",
      localPath: prepared.localPath,
      indexPath,
      requiresLocalReplayParent: Boolean(replay),
      localReplayId: replay?.id || explicitIdentity.localReplayId,
      localMatchId: replay?.matchId || explicitIdentity.localMatchId,
      title,
      match,
      identity: {
        ...rawCapturePersistedFinishIdentity(explicitIdentity),
        platform: "tcga",
        captureSessionId: prepared.captureSessionId,
        localReplayId: replay?.id || explicitIdentity.localReplayId,
        localMatchId: replay?.matchId || explicitIdentity.localMatchId,
        title
      },
      metadata
    };
    await writeRawCaptureManifest(manifest);
    let saved = replay ? await this.saveReplayRawCapture(replay, metadata) : null;
    if (options.deferDelivery || !webReplayUploadReady) {
      // The artifact, index, and optional replay association are now durable.
      // Upload/processing/Discord delivery can safely continue after the match
      // confirmation IPC returns, including via startup manifest recovery.
      return saved;
    }
    try {
      manifest = await this.uploadPersistedCaptureToRiftLite(
        manifest,
        visibility,
        settings,
        { automatic: true }
      );
      this.lastUploadUrl = manifest.metadata.uploadUrl || this.lastUploadUrl;
      if (saved) {
        saved = await this.saveReplayRawCapture(saved, manifest.metadata);
      } else {
        await this.publishManifestWithoutReplay(manifest);
      }
    } catch (error) {
      let failed = await readRawCaptureManifest(indexPath);
      if (failed && !failed.metadata.error) {
        failed = await this.saveManifestUploadFailure(failed, error);
      }
      if (failed && saved) {
        saved = await this.saveReplayRawCapture(saved, failed.metadata);
      }
    }
    return saved;
  }

  async deliverRegisteredTcgaCapture(localMatchId: string): Promise<ReplayRecord | null> {
    const settings = await this.store.getSettings();
    const replays = await this.store.getReplays();
    const replay = replays.find((candidate) => (
      candidate.platform === "tcga" &&
      candidate.matchId === localMatchId &&
      Boolean(candidate.rawCapture?.localPath)
    ));
    if (replay?.rawCapture) {
      await this.uploadRawCaptureToRiftLite(
        replay.id,
        normalizeRawCaptureVisibility(replay.rawCapture.visibility ?? rawCaptureVisibility(settings)),
        { automatic: true }
      );
      return this.loadReplay(replay.id);
    }

    const manifests = (await readRawCaptureManifests(settings)).filter((manifest) => (
      manifest.platform === "tcga" &&
      (
        manifest.localMatchId === localMatchId ||
        manifest.identity.localMatchId === localMatchId
      )
    ));
    if (manifests.length !== 1) {
      throw new Error(manifests.length
        ? "More than one registered TCGA Web Replay matched this local match."
        : "The registered TCGA Web Replay manifest was not found.");
    }
    const manifest = manifests[0];
    const uploaded = await this.uploadPersistedCaptureToRiftLite(
      manifest,
      normalizeRawCaptureVisibility(manifest.metadata.visibility ?? rawCaptureVisibility(settings)),
      settings,
      { automatic: true }
    );
    await this.publishManifestWithoutReplay(uploaded);
    return null;
  }

  async tcgaDeliveryStateForMatch(localMatchId: string): Promise<"none" | "pending" | "settled"> {
    const settings = await this.store.getSettings();
    const replay = (await this.store.getReplays()).find((candidate) => (
      candidate.platform === "tcga" &&
      candidate.matchId === localMatchId &&
      Boolean(candidate.rawCapture?.localPath)
    ));
    let metadata = replay?.rawCapture;
    if (!metadata) {
      const manifests = (await readRawCaptureManifests(settings)).filter((manifest) => (
        manifest.platform === "tcga" &&
        (
          manifest.localMatchId === localMatchId ||
          manifest.identity.localMatchId === localMatchId
        )
      ));
      if (!manifests.length) return "none";
      if (manifests.length !== 1) {
        throw new Error("More than one registered TCGA Web Replay matched this local match.");
      }
      metadata = manifests[0].metadata;
    }
    if (
      metadata.uploadStatus === "uploaded" ||
      metadata.uploadStatus === "too-large" ||
      !rawCaptureWebReplayAutoUploadEligibleForPlatform("tcga", metadata, settings)
    ) {
      return "settled";
    }
    return "pending";
  }

  async uploadRawCapture(replayId: string, checkpoint?: () => void, automatic = false): Promise<ReplayRecord | null> {
    const replay = await this.loadReplay(replayId);
    if (!replay?.rawCapture?.localPath) return replay;
    const upload = () => replayDeliveryCheckpoint.run(checkpoint, () => this.uploadLegacyRawCapture(replayId, automatic));
    return replay.rawCapture.captureSessionId ? this.withCaptureTask(replay.rawCapture.captureSessionId, upload) : upload();
  }

  private async uploadLegacyRawCapture(replayId: string, automatic: boolean): Promise<ReplayRecord | null> {
    // Legacy third-party RiftReplay API-key upload. First-party Replay V2 uses
    // uploadRawCaptureToRiftLite and never sends its Firebase token here.
    checkpointReplayDelivery();
    const settings = await this.store.getSettings();
    const replays = await this.store.getReplays();
    const replay = replays.find((item) => item.id === replayId);
    if (!replay?.rawCapture?.localPath) {
      return replay ?? null;
    }
    if (automatic && replay.rawCapture.uploadQueueRemoval) return replay;
    if (replay.platform !== "atlas") {
      return this.saveUploadFailure(replay, "Legacy RiftReplay upload is available for Atlas captures only.", "disabled");
    }
    if (!rawCaptureUploadEnabled(settings)) {
      return this.saveUploadFailure(replay, "Raw replay upload is disabled.", "disabled");
    }
    const apiKey = settings.rawCapture.apiKey.trim();
    if (!apiKey) {
      return this.saveUploadFailure(replay, "RiftReplay API key is missing.", "not-uploaded");
    }
    const uploadAttemptAt = new Date().toISOString();
    try {
      const raw = await readFile(replay.rawCapture.localPath, "utf8");
      const gzipped = await gzipAsync(Buffer.from(raw, "utf8"));
      const response = await postLegacyRiftReplayWithRetry(settings.rawCapture.endpoint || LEGACY_RIFTREPLAY_UPLOAD_ENDPOINT, apiKey, gzipped);
      const text = response.bodyText;
      const body = parseJsonObject(text);
      if (!response.ok) {
        throw new Error(`RiftReplay API ${response.status}: ${truncateForUi(text || response.statusText, 260)}`);
      }
      const uploadUrl = extractUploadUrl(body, response.headers.get("location") || "");
      const uploadId = extractUploadId(body, uploadUrl);
      const metadata: RawCaptureReplayMetadata = {
        ...replay.rawCapture,
        uploadStatus: "uploaded",
        uploadUrl,
        uploadId,
        uploadedAt: new Date().toISOString(),
        lastUploadAttemptAt: uploadAttemptAt,
        error: undefined
      };
      this.lastUploadUrl = uploadUrl || this.lastUploadUrl;
      return this.saveReplayRawCapture(replay, metadata);
    } catch (error) {
      if (error instanceof GameplayMaintenanceDeferredError) throw error;
      return this.saveUploadFailure(
        replay,
        error instanceof Error ? error.message : "RiftReplay upload failed.",
        "failed",
        uploadAttemptAt
      );
    }
  }

  async getStatus(): Promise<RawCaptureStatus> {
    const settings = await this.store.getSettings();
    await this.ensureInterruptedCaptureRecovery(settings);
    const active = settings.rawCapture.enabled ? this.currentSession() : null;
    return {
      enabled: settings.rawCapture.enabled,
      active: Boolean(active),
      platform: active?.platform,
      captureSessionId: active?.captureSessionId,
      messageCount: active?.frames.length ?? 0,
      byteSize: active?.byteSize ?? 0,
      capped: active?.capped ?? false,
      keptCount: active?.keptCount ?? 0,
      droppedCount: active?.droppedCount ?? 0,
      lastFrameType: active?.lastFrameType,
      lastError: active?.lastError || this.lastAssociationError || undefined,
      lastUploadUrl: this.lastUploadUrl
    };
  }

  async getWebReplayUploadDiagnostics(): Promise<WebReplayUploadDiagnostics> {
    const settings = await this.store.getSettings();
    if (this.uploadDiagnosticsInFlight?.settings === settings) {
      return this.uploadDiagnosticsInFlight.promise;
    }
    // Focus, polling and replay notifications can request the same disk-backed
    // activity snapshot together. Share only that active read, never a settled
    // result; the next refresh sees uploads, removals and changed preferences.
    const promise = this.buildWebReplayUploadDiagnostics(settings).finally(() => {
      if (this.uploadDiagnosticsInFlight?.promise === promise) this.uploadDiagnosticsInFlight = null;
    });
    this.uploadDiagnosticsInFlight = { settings, promise };
    return promise;
  }

  private async buildWebReplayUploadDiagnostics(settings: UserSettings): Promise<WebReplayUploadDiagnostics> {
    await this.ensureInterruptedCaptureRecovery(settings);
    const [replays, manifests, captureStatus] = await Promise.all([
      this.store.getReplays(),
      readRawCaptureManifests(settings),
      this.getStatus()
    ]);
    const entries = new Map<string, WebReplayDiagnosticEntry>();
    const remember = (entry: WebReplayDiagnosticEntry, fallbackKey: string) => {
      if (
        entry.metadata.provider !== "riftlite-v2" &&
        entry.metadata.webReplayAutoUploadEligible !== true &&
        !isRiftLiteReplayV2Url(entry.metadata.uploadUrl)
      ) {
        return;
      }
      const key = `${entry.platform}:${entry.captureSessionId || fallbackKey}`;
      const current = entries.get(key);
      if (!current || rawCaptureUploadUpdateWins(current.metadata, entry.metadata)) {
        entries.set(key, entry);
      }
    };

    for (const replay of replays) {
      if ((replay.platform !== "atlas" && replay.platform !== "tcga") || !replay.rawCapture) continue;
      remember({
        platform: replay.platform,
        captureSessionId: replay.rawCapture.captureSessionId,
        localReplayId: replay.id,
        localMatchId: replay.matchId,
        title: replay.title,
        capturedAt: replay.capturedAt,
        metadata: replay.rawCapture
      }, `replay:${replay.id}`);
    }
    const activeParents = await this.store.hasActiveRawCaptureParents(manifests.map((manifest) => ({
      replayId: manifest.requiresLocalReplayParent === false
        ? undefined
        : manifest.localReplayId || manifest.identity.localReplayId,
      matchId: manifest.localMatchId || manifest.identity.localMatchId
    })));
    for (const [index, manifest] of manifests.entries()) {
      if (!isParentlessRecoveredManifest(manifest) && !activeParents[index]) continue;
      remember({
        platform: manifest.platform,
        captureSessionId: manifest.metadata.captureSessionId,
        localReplayId: manifest.localReplayId || manifest.identity.localReplayId,
        localMatchId: manifest.localMatchId || manifest.identity.localMatchId,
        title: manifest.title || `${manifest.platform === "atlas" ? "Atlas" : "TCGA"} capture`,
        capturedAt: rawCaptureUploadCapturedAt(manifest) || manifest.updatedAt,
        metadata: manifest.metadata
      }, `manifest:${manifest.indexPath}`);
    }

    const records = [...entries.values()];
    const atlas = buildWebReplayUploadLaneDiagnostics("atlas", settings, records);
    const tcga = buildWebReplayUploadLaneDiagnostics("tcga", settings, records);
    const recentFailures = webReplayUploadFailureDiagnostics(records);
    const queue = buildWebReplayUploadQueue(records, (id) => this.captureTaskTails.has(id));
    const latestReadyReplayUrl = records
      .filter((entry) => entry.metadata.processingStatus === "ready" && isRiftLiteReplayV2Url(entry.metadata.uploadUrl))
      .sort((left, right) =>
        webReplayDiagnosticTimestamp(right.metadata.uploadedAt) -
        webReplayDiagnosticTimestamp(left.metadata.uploadedAt)
      )[0]?.metadata.uploadUrl || "";
    const accountLinked = Boolean(normalizeRiftLiteAccountUid(settings.accountUid));
    const accountVerified = hasVerifiedRiftLiteAccount(settings);
    const configuredLanes = [atlas, tcga].filter((lane) => lane.configured);
    const accountMismatch = configuredLanes.some((lane) => !lane.accountMatches);
    let state: WebReplayUploadDiagnostics["state"] = "healthy";
    let summary = "Web replay capture and upload settings look ready.";

    if (!settings.rawCapture.enabled) {
      state = "blocked";
      summary = "Web replay capture is disabled, so completed games cannot enter the upload queue.";
    } else if (!accountLinked) {
      state = "blocked";
      summary = "No RiftLite account is linked. Link and verify an account before enabling web replay upload.";
    } else if (!accountVerified) {
      state = "blocked";
      summary = "The linked RiftLite account is not currently verified. Check or reconnect the account, then retry pending uploads.";
    } else if (!configuredLanes.length) {
      state = "attention";
      summary = "Automatic web replay upload is off for both Atlas and TCGA.";
    } else if (accountMismatch) {
      state = "blocked";
      summary = "Replay upload consent belongs to a different account. Turn the affected platform off and on again to bind this account.";
    } else if (recentFailures.length || captureStatus.lastError) {
      state = "error";
      summary = recentFailures[0]?.error || captureStatus.lastError || "A web replay upload failed.";
    } else if (atlas.pending + atlas.inProgress + tcga.pending + tcga.inProgress > 0) {
      state = "attention";
      summary = "One or more web replays are waiting, uploading, or processing. Use Retry pending uploads if this does not clear.";
    } else if (configuredLanes.every((lane) => lane.captured === 0)) {
      state = "attention";
      summary = "Upload is enabled, but no completed web replay captures are currently recorded on this device.";
    }

    return {
      checkedAt: new Date().toISOString(),
      state,
      summary,
      captureEnabled: settings.rawCapture.enabled,
      accountLinked,
      accountVerified,
      retryInProgress: Boolean(this.pendingUploadPromise),
      activeCapture: captureStatus.active,
      captureError: captureStatus.lastError || "",
      lanes: { atlas, tcga },
      queue,
      latestReadyReplayUrl,
      recentFailures
    };
  }

  async uploadPendingRawCaptures(limit = 5, forceRetry = false, checkpoint?: () => void): Promise<number> {
    if (this.pendingUploadPromise) {
      if (forceRetry) {
        // Do not let a foreground retry disappear into an already-running
        // automatic pass whose cooldown rules may have selected nothing.
        this.pendingForcedUploadRequested = true;
        this.pendingForcedUploadLimit = Math.max(this.pendingForcedUploadLimit, Math.max(1, limit));
      }
      return this.pendingUploadPromise;
    }
    this.pendingUploadPromise = this.runPendingUploadPasses(limit, forceRetry, checkpoint)
      .finally(() => {
        this.pendingUploadPromise = null;
      });
    return this.pendingUploadPromise;
  }

  private async runPendingUploadPasses(limit: number, forceRetry: boolean, checkpoint?: () => void): Promise<number> {
    let completed = 0;
    try {
      completed = await this.uploadPendingRawCapturesNow(limit, forceRetry, checkpoint);
    } catch (error) {
      // A foreground retry joining a paused background pass still owns a full
      // forced pass. Do not lose it behind the automatic gameplay checkpoint.
      if (!(error instanceof GameplayMaintenanceDeferredError) || !this.pendingForcedUploadRequested) throw error;
    }
    while (this.pendingForcedUploadRequested) {
      const forcedLimit = Math.max(1, this.pendingForcedUploadLimit || limit);
      this.pendingForcedUploadRequested = false;
      this.pendingForcedUploadLimit = 0;
      completed += await this.uploadPendingRawCapturesNow(forcedLimit, true);
    }
    return completed;
  }

  async uploadIncompleteWebReplay(captureSessionId: string): Promise<RiftLiteReplayUploadResult> {
    const normalizedCaptureSessionId = normalizeDiagnosticCaptureSessionId(captureSessionId);
    const settings = await this.store.getSettings();
    const replays = await this.store.getReplays();
    const matchingReplays = replays.filter((replay) => (
      replay.rawCapture?.captureSessionId === normalizedCaptureSessionId
    ));
    if (matchingReplays.length > 1) {
      throw new Error("More than one local replay matched this capture. Refresh diagnostics and try again.");
    }
    const replay = matchingReplays[0];
    const matchingManifests = (await readRawCaptureManifests(settings)).filter((manifest) => (
      manifest.metadata.captureSessionId === normalizedCaptureSessionId ||
      manifest.identity.captureSessionId === normalizedCaptureSessionId
    ));
    if (matchingManifests.length > 1) {
      throw new Error("More than one Web Replay source matched this capture. Refresh diagnostics and try again.");
    }
    let manifest = replay
      ? await this.manifestForReplay(replay, settings)
      : matchingManifests[0];
    if (!manifest) {
      throw new Error("The failed Web Replay source is no longer available on this device.");
    }
    if (
      manifest.metadata.lastErrorCode !== "replay_capture_missing_mulligan" &&
      !webReplayIncompleteOverrideAllowed(manifest.metadata.error || "")
    ) {
      throw new Error("Upload anyway is available only when the opening mulligan is the capture's sole missing section.");
    }
    const visibility = normalizeRawCaptureVisibility(
      manifest.metadata.visibility ?? rawCaptureVisibility(settings)
    );
    manifest = await this.uploadPersistedCaptureToRiftLite(
      manifest,
      visibility,
      settings,
      { allowIncomplete: true }
    );
    if (replay) {
      await this.saveReplayRawCapture(replay, manifest.metadata);
    } else {
      await this.publishManifestWithoutReplay(manifest);
    }
    return {
      replayId: manifest.metadata.uploadId || "",
      url: manifest.metadata.uploadUrl || "",
      visibility,
      status: manifest.metadata.processingStatus
    };
  }

  async removeWebReplayUploadFromQueue(captureSessionId: string): Promise<void> {
    const normalizedCaptureSessionId = normalizeDiagnosticCaptureSessionId(captureSessionId);
    await this.withIdleCaptureTask(normalizedCaptureSessionId, async () => {
      const settings = await this.store.getSettings();
      const matchingReplays = (await this.store.getReplays()).filter((replay) => (
        replay.rawCapture?.captureSessionId === normalizedCaptureSessionId
      ));
      const matchingManifests = (await readRawCaptureManifests(settings)).filter((manifest) => (
        manifest.metadata.captureSessionId === normalizedCaptureSessionId ||
        manifest.identity.captureSessionId === normalizedCaptureSessionId
      ));
      if (!matchingReplays.length && !matchingManifests.length) {
        throw new Error("The Web Replay capture is no longer available on this device.");
      }

      const sourcePlatforms = new Set<string>([
        ...matchingReplays.map((replay) => replay.platform),
        ...matchingManifests.map((manifest) => manifest.platform)
      ]);
      const sourceProviders = new Set<string>([
        ...matchingReplays.map((replay) => replay.rawCapture?.provider || ""),
        ...matchingManifests.map((manifest) => manifest.metadata.provider || "")
      ].filter(Boolean));
      const sourcePaths = new Set<string>([
        ...matchingReplays.map((replay) => rawCaptureSourcePathKey(replay.rawCapture?.localPath)),
        ...matchingManifests.map((manifest) => rawCaptureSourcePathKey(manifest.localPath))
      ].filter(Boolean));
      if (sourcePlatforms.size > 1 || sourceProviders.size > 1 || sourcePaths.size > 1) {
        throw new Error("More than one separate Web Replay capture uses this identifier. No local replay or capture was changed.");
      }

      const persistedManifests = (await Promise.all(matchingManifests.map(async (manifest) => (
        await readRawCaptureManifest(manifest.indexPath) ?? manifest
      )))).filter((manifest) => (
        manifest.metadata.captureSessionId === normalizedCaptureSessionId ||
        manifest.identity.captureSessionId === normalizedCaptureSessionId
      ));
      const sourceMetadata = [
        ...persistedManifests.map((manifest) => manifest.metadata),
        ...matchingReplays.map((replay) => replay.rawCapture)
      ].filter((metadata): metadata is RawCaptureReplayMetadata => Boolean(metadata));
      if (!sourceMetadata.length) {
        throw new Error("The Web Replay upload record is incomplete.");
      }
      if (sourceMetadata.some((metadata) => metadata.processingStatus === "ready")) {
        throw new Error("This Web Replay already exists online and cannot be removed through the local upload queue.");
      }

      const removedAt = new Date().toISOString();
      for (const manifest of persistedManifests) {
        const removedMetadata = rawCaptureMetadataRemovedFromUploadQueue(manifest.metadata, "user-kept-local", removedAt);
        await writeRawCaptureManifest({
          ...manifest,
          updatedAt: removedMetadata.processingUpdatedAt!,
          metadata: removedMetadata
        });
      }
      for (const replay of matchingReplays) {
        await this.saveReplayRawCapture(
          replay,
          rawCaptureMetadataRemovedFromUploadQueue(replay.rawCapture!, "user-kept-local", removedAt)
        );
      }
    });
  }

  async stopWebReplayDiscordRetries(captureSessionId: string): Promise<void> {
    const normalizedCaptureSessionId = normalizeDiagnosticCaptureSessionId(captureSessionId);
    await this.withIdleCaptureTask(normalizedCaptureSessionId, async () => {
      const settings = await this.store.getSettings();
      const replays = (await this.store.getReplays()).filter((replay) => (
        replay.rawCapture?.captureSessionId === normalizedCaptureSessionId
      ));
      const manifests = (await readRawCaptureManifests(settings)).filter((manifest) => (
        manifest.metadata.captureSessionId === normalizedCaptureSessionId ||
        manifest.identity.captureSessionId === normalizedCaptureSessionId
      ));
      if (!replays.length && !manifests.length) {
        throw new Error("The Web Replay capture is no longer available on this device.");
      }
      const platforms = new Set([...replays.map((replay) => replay.platform), ...manifests.map((manifest) => manifest.platform)]);
      const providers = new Set([
        ...replays.map((replay) => replay.rawCapture?.provider || ""),
        ...manifests.map((manifest) => manifest.metadata.provider || "")
      ].filter(Boolean));
      const paths = new Set([
        ...replays.map((replay) => rawCaptureSourcePathKey(replay.rawCapture?.localPath)),
        ...manifests.map((manifest) => rawCaptureSourcePathKey(manifest.localPath))
      ].filter(Boolean));
      const metadata = [...replays.map((replay) => replay.rawCapture!), ...manifests.map((manifest) => manifest.metadata)];
      const remoteIds = new Set(metadata.map((value) => value.uploadId).filter(Boolean));
      if (platforms.size > 1 || providers.size > 1 || paths.size > 1 || remoteIds.size > 1) {
        throw new Error("More than one separate Web Replay capture uses this identifier. No local replay or capture was changed.");
      }
      if (!metadata.some((value) => value.processingStatus === "ready" && value.uploadId && isRiftLiteReplayV2Url(value.uploadUrl))) {
        throw new Error("Stopping Discord retries is available after the Web Replay is ready online.");
      }
      if (!metadata.some((value) => value.discordResultReviewRequired || rawCaptureDiscordBlockedReason(value)
        || ["pending", "partial", "failed"].includes(value.discordShareStatus || ""))) {
        if (metadata.every((value) => value.discordShareStoppedAt && !value.webReplayDiscordShareEligible)) return;
        throw new Error("This Web Replay no longer has a Discord delivery to stop.");
      }
      const stoppedAt = new Date().toISOString();
      const stop = (value: RawCaptureReplayMetadata): RawCaptureReplayMetadata => ({
        ...value,
        webReplayDiscordShareEligible: false,
        webReplayDiscordShareHubIds: undefined,
        discordShareStatus: undefined,
        discordShareError: undefined,
        discordResultReviewRequired: undefined,
        discordShareStoppedAt: value.discordShareStoppedAt || stoppedAt,
        discordShareBlockedReason: undefined,
        discordShareBlockedResult: undefined
      });
      for (const manifest of manifests) {
        await writeRawCaptureManifest({ ...manifest, updatedAt: stoppedAt, metadata: stop(manifest.metadata) });
      }
      for (const replay of replays) {
        await this.saveReplayRawCapture(replay, stop(replay.rawCapture!), { notifyPublished: false });
      }
    });
  }

  private async uploadPendingRawCapturesNow(limit: number, forceRetry: boolean, checkpoint?: () => void): Promise<number> {
    checkpoint?.();
    const settings = await this.store.getSettings();
    checkpoint?.();
    await this.ensureInterruptedCaptureRecovery(settings);
    checkpoint?.();
    const legacyAutoUploadEnabled = rawCaptureUploadEnabled(settings);
    const atlasWebReplayAutoUploadEnabled = riftLiteWebReplayAutoUploadEnabled(settings);
    const tcgaWebReplayAutoUploadEnabled = Boolean(riftLiteTcgaWebReplayAutoUploadAccountUid(settings));
    if (!legacyAutoUploadEnabled && !atlasWebReplayAutoUploadEnabled && !tcgaWebReplayAutoUploadEnabled) {
      return 0;
    }
    const canUploadExternal = legacyAutoUploadEnabled && Boolean(settings.rawCapture.apiKey.trim());
    const canUploadRiftLite = atlasWebReplayAutoUploadEnabled || tcgaWebReplayAutoUploadEnabled;
    if (!canUploadExternal && !canUploadRiftLite) {
      return 0;
    }
    const replays = await this.store.getReplays();
    checkpoint?.();
    const reviewedResults = new Map((await this.store.getMatches())
      .filter((match) => !match.deletedAt && match.status === "saved" && rawCaptureMatchSummaryResolved(rawCaptureMatchSummaryFromDraft(match)))
      .map((match) => [match.id, rawCaptureMatchSummarySignature(rawCaptureMatchSummaryFromDraft(match))]));
    const pending = replays
      .filter((replay) => replay.platform === "atlas" || replay.platform === "tcga")
      .filter((replay) => replay.rawCapture?.localPath)
      .filter((replay) => !replay.rawCapture?.uploadQueueRemoval)
      .filter((replay) => {
        const status = replay.rawCapture?.uploadStatus || "not-uploaded";
        const hasRiftLiteUpload = isRiftLiteReplayV2Url(replay.rawCapture?.uploadUrl);
        const retryableStatus = status === "not-uploaded" || status === "failed" || status === "disabled";
        const canAutoUploadToRiftLite = canUploadRiftLite &&
          Boolean(replay.rawCapture) &&
          rawCaptureWebReplayAutoUploadEligibleForPlatform(replay.platform, replay.rawCapture!, settings) &&
          (forceRetry || rawCaptureAutoUploadRetryReady(replay.rawCapture!));
        if (status === "too-large") {
          return false;
        }
        return (replay.platform === "atlas" && canUploadExternal && retryableStatus) ||
          (canAutoUploadToRiftLite && (
            retryableStatus ||
            !hasRiftLiteUpload ||
            replay.rawCapture?.processingStatus === "failed" ||
            rawCaptureRemoteStatusCheckReady(replay.rawCapture!) ||
            rawCaptureStaleProcessingReady(replay.rawCapture!, forceRetry) ||
            rawCaptureReadyVisibilityNeedsReconciliation(replay.rawCapture!) ||
            (rawCaptureDiscordShareNeedsRetry(replay.rawCapture!, settings, forceRetry, reviewedResults.get(replay.matchId)) &&
              (!replay.rawCapture!.discordResultReviewRequired || reviewedResults.has(replay.matchId)))
          ));
      })
      .sort((a, b) => {
        const attemptDifference = rawCaptureUploadAttemptAt(a.rawCapture) -
          rawCaptureUploadAttemptAt(b.rawCapture);
        return attemptDifference || Date.parse(b.capturedAt) - Date.parse(a.capturedAt);
      })
      .slice(0, Math.max(1, limit));
    let uploaded = 0;
    const attemptedCaptureIds = new Set<string>();
    for (const replay of pending) {
      checkpoint?.();
      let saved: ReplayRecord | null = replay;
      if (replay.rawCapture?.captureSessionId) {
        attemptedCaptureIds.add(replay.rawCapture.captureSessionId);
      }
      if (
        canUploadExternal &&
        replay.platform === "atlas" &&
        replay.rawCapture &&
        ["not-uploaded", "failed", "disabled"].includes(replay.rawCapture.uploadStatus)
      ) {
        saved = await this.uploadRawCapture(replay.id, forceRetry ? undefined : checkpoint ?? this.automaticCheckpoint, true);
      }
      if (
        canUploadRiftLite &&
        replay.rawCapture &&
        rawCaptureWebReplayAutoUploadEligibleForPlatform(replay.platform, replay.rawCapture, settings) &&
        (forceRetry || rawCaptureAutoUploadRetryReady(replay.rawCapture))
      ) {
        checkpoint?.();
        try {
          await this.uploadRawCaptureToRiftLite(
            replay.id,
            rawCaptureVisibility(settings),
            { automatic: true, forceRetry, checkpoint: forceRetry ? undefined : checkpoint }
          );
          saved = await this.loadReplay(replay.id) ?? saved;
        } catch (error) {
          if (error instanceof GameplayMaintenanceDeferredError) throw error;
          // Keep pending uploads best-effort; the replay detail panel surfaces manual retry errors.
        }
      }
      if (saved?.rawCapture?.uploadStatus === "uploaded") {
        uploaded += 1;
      }
    }

    checkpoint?.();
    if (canUploadRiftLite && pending.length < Math.max(1, limit)) {
      const candidateManifests = (await readRawCaptureManifests(settings))
        .filter((manifest) => !attemptedCaptureIds.has(manifest.metadata.captureSessionId))
        .filter((manifest) => rawCaptureWebReplayAutoUploadEligibleForPlatform(manifest.platform, manifest.metadata, settings))
        .filter((manifest) => forceRetry || rawCaptureAutoUploadRetryReady(manifest.metadata))
        .filter((manifest) => manifest.metadata.uploadStatus !== "too-large")
        .filter((manifest) => (
          !isRiftLiteReplayV2Url(manifest.metadata.uploadUrl) ||
          manifest.metadata.processingStatus === "failed" ||
          rawCaptureRemoteStatusCheckReady(manifest.metadata) ||
          rawCaptureStaleProcessingReady(manifest.metadata, forceRetry) ||
          rawCaptureReadyVisibilityNeedsReconciliation(manifest.metadata) ||
          (!isParentlessRecoveredManifest(manifest) &&
            rawCaptureDiscordShareNeedsRetry(manifest.metadata, settings, forceRetry, reviewedResults.get(manifest.localMatchId || manifest.identity.localMatchId || "")) &&
            (!manifest.metadata.discordResultReviewRequired || reviewedResults.has(manifest.localMatchId || manifest.identity.localMatchId || "")))
        ))
        .sort((a, b) => {
          const attemptDifference = rawCaptureUploadAttemptAt(a.metadata) -
            rawCaptureUploadAttemptAt(b.metadata);
          return attemptDifference || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        });
      const manifests: PersistedRawCaptureManifest[] = [];
      const remaining = Math.max(0, Math.max(1, limit) - pending.length);
      for (const manifest of candidateManifests) {
        checkpoint?.();
        if (manifests.length >= remaining) {
          break;
        }
        if (await this.hasActiveManifestParent(manifest)) {
          manifests.push(manifest);
        }
      }
      for (const manifest of manifests) {
        checkpoint?.();
        try {
          const uploadedManifest = await this.uploadPersistedCaptureToRiftLite(
            manifest,
            rawCaptureVisibility(settings),
            settings,
            { automatic: true, forceRetry, checkpoint: forceRetry ? undefined : checkpoint }
          );
          await this.publishManifestWithoutReplay(uploadedManifest);
          uploaded += 1;
        } catch (error) {
          if (error instanceof GameplayMaintenanceDeferredError) throw error;
          // The per-capture manifest retains the failed status for a later retry.
        }
      }
    }
    checkpoint?.();
    if (canUploadRiftLite) {
      // Publication is deliberately isolated from upload status: a temporary
      // SQLite/private-hub failure must never turn an already-created remote
      // replay into a failed upload. Successful orphan manifests remain the
      // durable retry source until their active match records the association.
      await this.reconcilePublishedManifestAssociations(settings, limit, checkpoint).catch((error) => {
        if (error instanceof GameplayMaintenanceDeferredError) throw error;
      });
    }
    return uploaded;
  }

  private async reconcilePublishedManifestAssociations(settings: UserSettings, limit: number, checkpoint?: () => void): Promise<void> {
    checkpoint?.();
    const [matches, replays, manifests] = await Promise.all([
      this.store.getMatches(),
      this.store.getReplays(),
      readRawCaptureManifests(settings)
    ]);
    const matchesById = new Map(matches.filter((match) => !match.deletedAt).map((match) => [match.id, match]));
    const activeReplayIds = new Set(replays.filter((replay) => !replay.deletedAt).map((replay) => replay.id));
    const candidates = manifests
      .filter((manifest) => (
        manifest.metadata.provider === "riftlite-v2" &&
        manifest.metadata.uploadStatus === "uploaded" &&
        Boolean(manifest.metadata.uploadId) &&
        rawCaptureWebReplayAutoUploadEligibleForPlatform(manifest.platform, manifest.metadata, settings)
      ))
      .filter((manifest) => {
        const localMatchId = manifest.localMatchId || manifest.identity.localMatchId || "";
        const localReplayId = manifest.localReplayId || manifest.identity.localReplayId || "";
        const match = matchesById.get(localMatchId);
        if (!match || (localReplayId && activeReplayIds.has(localReplayId))) return false;
        // A conflicting association is fail-closed; an exact current-account
        // association means Firebase has already gained its durable retry key.
        return !match.webReplayId;
      })
      .sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
      .slice(0, Math.max(1, limit));

    for (const manifest of candidates) {
      checkpoint?.();
      if (!await this.hasActiveManifestParent(manifest)) continue;
      checkpoint?.();
      const localMatchId = manifest.localMatchId || manifest.identity.localMatchId || "";
      const replayId = manifest.metadata.uploadId || "";
      if (!localMatchId || !replayId) continue;
      await Promise.resolve(this.webReplayPublishedHandler(
        localMatchId,
        replayId,
        manifest.metadata.webReplayAutoUploadAccountUid || ""
      )).catch(() => undefined);
    }
  }

  async getRawCapturePayload(replayId: string): Promise<unknown | null> {
    const replays = [...await this.store.getReplays(), ...await this.store.getDeletedReplays()];
    const replay = replays.find((item) => item.id === replayId);
    if (!replay?.rawCapture?.localPath) {
      return null;
    }
    if (replay.platform !== "atlas") {
      return null;
    }
    const raw = await readFile(replay.rawCapture.localPath, "utf8");
    return JSON.parse(raw) as unknown;
  }

  /** Metadata-only queue discovery; never opens capture payloads during polling. */
  async listAutomaticAtlasPostgameCaptures(): Promise<AutomaticAtlasPostgameCapture[]> {
    const settings = await this.store.getSettings();
    if (!hasVerifiedRiftLiteAccount(settings) || !riftLiteWebReplayAutoUploadAccountUid(settings)) return [];
    const directory = await rawCaptureDirectory(settings);
    const { recent } = await this.postgameIndex.scan(directory);
    const result: AutomaticAtlasPostgameCapture[] = [];
    for (const candidate of recent) {
      if (candidate.completedAt < Date.now() - ATLAS_POSTGAME_MAX_AGE_MS) break;
      const manifest = await readRawCaptureManifest(candidate.path);
      if (!manifest || manifest.metadata.captureSessionId !== candidate.sessionId || !pathInsideDirectory(manifest.localPath, directory)) continue;
      const capture = this.automaticAtlasPostgameDescriptor(manifest, settings);
      if (capture && await this.hasActiveManifestParent(manifest)) result.push(capture);
      if (result.length >= 10) break;
    }
    return result;
  }

  private automaticAtlasPostgameDescriptor(manifest: PersistedRawCaptureManifest, settings: UserSettings): AutomaticAtlasPostgameCapture | null {
    const metadata = manifest.metadata;
    const completedAt = Date.parse(metadata.captureCompletedAt || manifest.identity?.completedAt || "");
    if (manifest.platform !== "atlas" || metadata.provider !== "riftlite-v2" ||
        metadata.uploadStatus !== "uploaded" || metadata.processingStatus !== "ready" ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(metadata.captureSessionId) || !/^rl2_[a-f0-9]{32}$/.test(metadata.uploadId ?? "") ||
        !Number.isFinite(completedAt) || completedAt < Date.now() - ATLAS_POSTGAME_MAX_AGE_MS || completedAt > Date.now() + 60_000 ||
        !hasVerifiedRiftLiteAccount(settings) || !rawCaptureWebReplayAutoUploadEligibleForPlatform("atlas", metadata, settings)) return null;
    return { captureSessionId: metadata.captureSessionId, remoteReplayId: metadata.uploadId!,
      accountUid: normalizeRiftLiteAccountUid(settings.accountUid), completedAt };
  }

  private async automaticAtlasPostgameManifest(captureSessionId: string): Promise<{
    manifest: PersistedRawCaptureManifest; capture: AutomaticAtlasPostgameCapture; settings: UserSettings;
  }> {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(captureSessionId)) throw new Error("Atlas post-game capture is unavailable.");
    const settings = await this.store.getSettings();
    const directory = await rawCaptureDirectory(settings);
    const { unique } = await this.postgameIndex.scan(directory, true);
    const path = unique.get(captureSessionId)?.path;
    const manifest = path ? await readRawCaptureManifest(path) : null;
    if (!manifest || manifest.metadata.captureSessionId !== captureSessionId || !pathInsideDirectory(manifest.localPath, directory)) {
      throw new Error("Atlas post-game capture is missing or ambiguous.");
    }
    const capture = this.automaticAtlasPostgameDescriptor(manifest, settings);
    if (!capture) throw new Error("Atlas post-game automatic import is no longer eligible.");
    await this.assertActiveManifestParent(manifest);
    return { manifest, capture, settings };
  }

  async readAutomaticAtlasPostgameCapture(captureSessionId: string, canContinue: () => boolean = () => true): Promise<unknown> {
    const assertQuiet = () => { if (!canContinue()) throw new Error("Atlas post-game import paused while gameplay is active."); };
    assertQuiet();
    const initial = await this.automaticAtlasPostgameManifest(captureSessionId);
    assertQuiet();
    const handle = await open(initial.manifest.localPath, "r");
    let bytes: Buffer;
    try {
      const info = await handle.stat();
      assertQuiet();
      const limit = initial.manifest.artifactEncoding === "gzip" ? RIFTLITE_REPLAY_V2_MAX_GZIP_BYTES : RIFTLITE_REPLAY_V2_MAX_EXPANDED_BYTES;
      if (!info.isFile() || info.size <= 0 || info.size > limit) throw new Error("Atlas capture exceeds the post-game read limit.");
      const buffer = Buffer.alloc(info.size + 1);
      let size = 0;
      while (size < buffer.length) {
        assertQuiet();
        const part = await handle.read(buffer, size, buffer.length - size, null);
        if (!part.bytesRead) break;
        size += part.bytesRead;
      }
      if (size !== info.size) throw new Error("Atlas capture changed during the post-game read.");
      bytes = buffer.subarray(0, size);
    } finally { await handle.close(); }
    assertQuiet();
    if (initial.manifest.artifactEncoding === "gzip") bytes = await gunzipAsync(bytes, { maxOutputLength: RIFTLITE_REPLAY_V2_MAX_EXPANDED_BYTES });
    assertQuiet();
    const payload: unknown = JSON.parse(bytes.toString("utf8"));
    const object = readObject(payload);
    if (object?.schema !== "riftreplay-raw-capture" || object.version !== 1 ||
        readObject(object.capture)?.captureSessionId !== captureSessionId) throw new Error("Atlas capture identity could not be verified.");
    const current = await this.automaticAtlasPostgameManifest(captureSessionId);
    assertQuiet();
    if (current.capture.remoteReplayId !== initial.capture.remoteReplayId || current.capture.accountUid !== initial.capture.accountUid ||
        rawCaptureSourcePathKey(current.manifest.localPath) !== rawCaptureSourcePathKey(initial.manifest.localPath)) {
      throw new Error("Atlas post-game capture changed during the read.");
    }
    return payload;
  }

  async sendAutomaticAtlasPostgame(captureSessionId: string, gameNumber: number, envelope: unknown, canContinue: () => boolean = () => true): Promise<"attached" | "exists"> {
    const assertQuiet = () => { if (!canContinue()) throw new Error("Atlas post-game import paused while gameplay is active."); };
    assertQuiet();
    const exported = readObject(envelope);
    if (!Number.isInteger(gameNumber) || gameNumber < 1 || gameNumber > 3 || exported?.format !== "riftatlas-replay" ||
        exported.version !== 2 || !Array.isArray(exported.nodes) || !readObject(exported.root)) {
      throw new Error("Atlas post-game export is invalid.");
    }
    const encoded = JSON.stringify(envelope);
    if (Buffer.byteLength(encoded, "utf8") > 3_900_000) throw new Error("Atlas post-game export exceeds the upload limit.");
    const initial = await this.automaticAtlasPostgameManifest(captureSessionId);
    assertQuiet();
    const auth = await this.canonicalReplayAuth(initial.settings, initial.manifest.metadata, true, "atlas");
    assertQuiet();
    const beforeAttempt = async () => {
      assertQuiet();
      const current = await this.automaticAtlasPostgameManifest(captureSessionId);
      assertQuiet();
      if (current.capture.remoteReplayId !== initial.capture.remoteReplayId || current.capture.accountUid !== initial.capture.accountUid ||
          rawCaptureSourcePathKey(current.manifest.localPath) !== rawCaptureSourcePathKey(initial.manifest.localPath)) {
        throw new Error("Atlas post-game replay or account changed before upload.");
      }
      await this.assertRiftLiteReplayUploadAccountCurrent(auth.settings, current.manifest.metadata, true, "atlas");
      assertQuiet();
    };
    const endpoint = `${RIFTLITE_REPLAY_ORIGIN}/api/v2/replays/${initial.capture.remoteReplayId}/atlas-postgame`;
    const headers = { Authorization: `Bearer ${auth.idToken}`, "Content-Type": "application/json" };
    const metadataResponse = await fetchRiftLiteReplayV2WithRetry(`${endpoint}?metadata=1`, { method: "GET", headers }, beforeAttempt);
    assertQuiet();
    const metadataText = metadataResponse.bodyText;
    assertQuiet();
    const metadata = parseJsonObject(metadataText);
    if (!metadataResponse.ok) throw replayV2ApiError("Atlas post-game metadata", metadataResponse, metadata, metadataText);
    if (metadata?.canManage !== true || typeof metadata.accountId !== "string" || !metadata.accountId ||
        metadata.accountId === "public" || metadata.accountId.length > 128 || !Array.isArray(metadata.games)) {
      throw new Error("The RiftLite account could not confirm ownership of the Atlas replay.");
    }
    await beforeAttempt();
    if (metadata.games.some(game => readObject(game)?.gameNumber === gameNumber)) return "exists";
    // Never replace another import or change its explicit sharing choice.
    const body = `{"replay":${encoded},"expectedAccountId":${JSON.stringify(metadata.accountId)},"expectedSha256":null}`;
    const response = await fetchRiftLiteReplayV2WithRetry(endpoint, { method: "PUT", headers, body }, beforeAttempt);
    assertQuiet();
    const responseText = response.bodyText;
    assertQuiet();
    const result = parseJsonObject(responseText);
    if (!response.ok) throw replayV2ApiError("Atlas post-game import", response, result, responseText);
    await beforeAttempt();
    if (result?.accountId !== metadata.accountId || result.canManage !== true || !Array.isArray(result.games) ||
        !result.games.some(game => readObject(game)?.gameNumber === gameNumber)) {
      throw new Error("The Atlas post-game import was not confirmed by the server.");
    }
    return "attached";
  }

  async sendAtlasHistoryToReplay(localReplayId:string, input:AtlasMatchHistory):Promise<void> {
    const history=normalizeAtlasMatchHistory(input);
    const replay=(await this.store.getReplays()).find(r=>r.id===localReplayId);
    const metadata=replay?.rawCapture;
    const replayId=metadata?.uploadId;
    if(!history?.games.length||!metadata||metadata.provider!=="riftlite-v2"||!replayId||!/^[A-Za-z0-9_-]{1,128}$/.test(replayId))throw new Error("Upload this match to RiftLite Web Replay before adding its decks.");
    const auth=await this.canonicalReplayAuth(await this.store.getSettings(),metadata,false);
    await this.assertRiftLiteReplayUploadAccountCurrent(auth.settings,metadata,false,"atlas");
    const response=await fetchRiftLiteReplayV2WithRetry(`${RIFTLITE_REPLAY_ORIGIN}/api/v2/replays/${encodeURIComponent(replayId)}/decks`,{
      method:"PUT",headers:{Authorization:`Bearer ${auth.idToken}`,"Content-Type":"application/json"},body:JSON.stringify({history,matchId:replay.matchId})
    },()=>this.assertRiftLiteReplayUploadAccountCurrent(auth.settings,metadata,false,"atlas"));
    if(!response.ok)throw new Error(response.status===404?"The Web Replay deck service is not available yet. Your match decks are saved locally.":"The Web Replay decks could not be saved. Your local match is unchanged.");
  }

  async uploadRawCaptureToRiftLite(
    replayId: string,
    visibility: RawCaptureVisibility = "private",
    options: ReplayUploadOptions = {}
  ): Promise<RiftLiteReplayUploadResult> {
    const settings = await this.store.getSettings();
    const replays = await this.store.getReplays();
    const replay = replays.find((item) => item.id === replayId);
    if (!replay?.rawCapture?.localPath) {
      throw new Error("No Web Replay source is attached to this replay.");
    }
    if (options.automatic && !settings.rawCapture.enabled) {
      throw new Error("Raw replay capture is disabled.");
    }
    if (options.automatic && replay.rawCapture.uploadQueueRemoval) {
      throw new Error("This capture was removed from automatic upload.");
    }
    visibility = normalizeRawCaptureVisibility(visibility);
    const manifest = await this.manifestForReplay(replay, settings);
    let uploaded: PersistedRawCaptureManifest;
    try {
      uploaded = await this.uploadPersistedCaptureToRiftLite(manifest, visibility, settings, options);
    } catch (error) {
      const failed = await readRawCaptureManifest(manifest.indexPath);
      if (failed && await this.hasActiveManifestParent(failed)) {
        await this.saveReplayRawCapture(replay, failed.metadata);
      }
      throw error;
    }
    await this.saveReplayRawCapture(replay, uploaded.metadata);
    return {
      replayId: uploaded.metadata.uploadId || "",
      url: uploaded.metadata.uploadUrl || "",
      visibility: normalizeRawCaptureVisibility(uploaded.metadata.visibility),
      status: uploaded.metadata.processingStatus
    };
  }

  async shareRawCaptureToDiscord(replayId: string, selectedHubIds?: string[]): Promise<RiftLiteReplayDiscordShareResult> {
    const settings = await this.store.getSettings();
    const requested = selectedHubIds ?? riftLiteWebReplayDiscordShareHubIds(settings);
    if (!Array.isArray(requested) || !requested.length || requested.length > 10 ||
      requested.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
      throw new Error("Choose one or more private hubs to share this replay with.");
    }
    const hubIds = [...new Set(requested)];
    const assertDestinations = (current: UserSettings) => {
      if (hubIds.some((id) => !current.activeHubs.some((hub) => hub.id === id))) {
        throw new Error("Join the selected private hub before sharing this replay.");
      }
    };
    assertDestinations(settings);
    const replay = (await this.store.getReplays()).find((item) => item.id === replayId && !item.deletedAt);
    if (!replay?.rawCapture?.localPath) throw new Error("No local Web Replay capture is attached to this replay.");
    if (replay.platform !== "atlas" && replay.platform !== "tcga") {
      throw new Error("Discord sharing is available only for Atlas and TCGA Web Replays.");
    }
    const replayPlatform = replay.platform;
    let manifest = await this.manifestForReplay(replay, settings);
    // Manual sharing is a separate, one-game consent. It never enables future uploads or posts.
    if (manifest.metadata.webReplayAutoUploadAccountUid &&
      !riftLiteAccountUidEquals(manifest.metadata.webReplayAutoUploadAccountUid, settings.accountUid)) {
      throw new Error("Reconnect the account that owns this replay before sharing it.");
    }
    manifest = await this.refreshPersistedMatchSummary(manifest);
    if (!await this.persistedDiscordMatchSummaryConfirmed(manifest)) {
      throw new Error("Review and save this match result before posting its replay to Discord.");
    }
    const replayAuth = await this.canonicalReplayAuth(settings, manifest.metadata, false, replayPlatform);
    const hasRemoteReplay = Boolean(manifest.metadata.uploadId && isRiftLiteReplayV2Url(manifest.metadata.uploadUrl));
    if (!hasRemoteReplay || manifest.metadata.processingStatus !== "ready") {
      // An explicit retry must refresh an asynchronous upload even when future
      // uploads are off. The shared upload path reconciles its status first.
      manifest = await this.uploadPersistedCaptureToRiftLite(
        manifest,
        hasRemoteReplay ? normalizeRawCaptureVisibility(manifest.metadata.visibility) : "private",
        replayAuth.settings
      );
      // Keep the library in sync before returning a still-processing response.
      await this.saveReplayRawCapture(replay, manifest.metadata);
    }
    const remoteReplayId = manifest.metadata.uploadId || "";
    if (!remoteReplayId || manifest.metadata.processingStatus !== "ready") {
      throw new Error("The web replay is not ready to share yet.");
    }
    const shared = await this.withCaptureTask(manifest.metadata.captureSessionId, async () => {
      const persisted = await readRawCaptureManifest(manifest.indexPath);
      manifest = persisted?.metadata.captureSessionId === manifest.metadata.captureSessionId ? persisted : manifest;
      await this.assertRiftLiteReplayUploadAccountCurrent(replayAuth.settings, manifest.metadata, false, replayPlatform);
      return this.sharePersistedReplayToDiscord(manifest, remoteReplayId, replayAuth.idToken, async () => {
        const current = await this.store.getSettings();
        assertDestinations(current);
        await this.assertRiftLiteReplayUploadAccountCurrent(replayAuth.settings, manifest.metadata, false, replayPlatform);
      }, hubIds);
    });
    await this.saveReplayRawCapture(replay, shared.metadata);
    const sharedHubIds = hubIds.filter((id) => shared.metadata.discordSharedHubIds?.includes(id));
    return {
      replayId: remoteReplayId,
      url: shared.metadata.uploadUrl || `${RIFTLITE_REPLAY_ORIGIN}/replays/${encodeURIComponent(remoteReplayId)}`,
      visibility: normalizeRawCaptureVisibility(shared.metadata.visibility),
      status: sharedHubIds.length === hubIds.length ? "shared" : sharedHubIds.length ? "partial" : "failed",
      sharedHubIds,
      error: shared.metadata.discordShareError
    };
  }

  private async findCaptureByTimeWindow(
    identity: RawCaptureReplayIdentity,
    window: RawCaptureTemporalWindow,
    settings: UserSettings
  ): Promise<{ session: ActiveRawCaptureSession | null; manifest: PersistedRawCaptureManifest | null }> {
    const manifests = (await readRawCaptureManifests(settings)).filter(manifest =>
      manifest.platform === "atlas" && rawCapturePersistedCandidateFitsContext(manifest, identity, null));
    const bound = manifests.filter(manifest => manifest.localMatchId || manifest.identity.localMatchId ||
      manifest.localReplayId || manifest.identity.localReplayId);
    if (bound.length) return { session: null, manifest: bound.length === 1 ? bound[0] : null };

    // A restart or idle retention can move a game to disk before its review
    // arrives. Count both stores together so a second overlapping game blocks
    // the fallback even when one source is still in memory.
    const saved = manifests.filter(manifest => isParentlessRecoveredManifest(manifest) &&
      manifest.recoveryDisposition !== "local-diagnostic" && rawCaptureManifestFitsTemporalWindow(manifest, window));
    const active = [...this.sessions.values()].filter(session =>
      rawCaptureSessionFitsTemporalWindow(session, window) && !isAtlasConnectionOrLobbySession(session, session.frames));
    if (saved.length + active.length !== 1) return { session: null, manifest: null };
    if (saved.length) {
      // Time alone cannot identify a late fragment, an unclassified recovery,
      // or a match with only one timestamp. Keep those sources unassociated.
      const candidate = saved[0];
      const firstSeenAt = rawCaptureTimestamp(candidate.metadata.firstSeenAt);
      const coversStart = firstSeenAt !== null && firstSeenAt <= window.startedAt + RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS;
      const fits = candidate.recoveryDisposition === "replay" && window.completedAt > window.startedAt && coversStart;
      return { session: null, manifest: fits ? candidate : null };
    }
    const session = active[0];
    return { session: this.finalizingSessionIds.has(session.captureSessionId) ? null : session, manifest: null };
  }

  private findSessionForIdentity(
    identity: RawCaptureReplayIdentity,
    temporalWindow: RawCaptureTemporalWindow | null = null
  ): ActiveRawCaptureSession | null {
    const { playedMarkers } = identity;
    if (!playedMarkers) return null;
    const sessions = Array.from(this.sessions.values()).filter(session => {
      if (this.finalizingSessionIds.has(session.captureSessionId)) return false;
      if ((playedMarkers.length || identity.roomCodes.length > 1) && isAtlasConnectionOrLobbySession(session, session.frames)) return false;
      return !playedMarkers.length || rawCaptureMatchesPlayedMarkers(
        playedMarkers, [session.roomCode, ...session.roomCodes], session.firstSeenAt, session.lastSeenAt, temporalWindow
      );
    });
    const findUnique = (predicate: (session: ActiveRawCaptureSession) => boolean) => (
      uniqueRawCaptureSession(sessions.filter(predicate))
    );
    const captureSession = findUnique((session) => (
      identity.captureSessionIds.some((id) => (
        identityEquals(session.captureSessionId, id) ||
        session.sourceCaptureSessionIds.some((sourceId) => identityEquals(sourceId, id))
      ))
    ));
    if (captureSession) {
      return captureSession;
    }
    // After the board closes, a manual review can contain observations from a
    // new lobby (with its own series ID). The recorded game starts identify
    // the played rooms; an overlapping source must cover all of those starts.
    if (playedMarkers.length) return uniqueRawCaptureSession(sessions);
    for (const [values, select] of [
      [identity.seriesIds, (session: ActiveRawCaptureSession) => session.seriesId],
      [identity.matchIds, (session: ActiveRawCaptureSession) => [session.matchId, ...session.matchIds]],
      [identity.replayIds, (session: ActiveRawCaptureSession) => [session.replayId, ...session.replayIds]]
    ] as const) {
      const matched = findUnique((session) => {
        const selected = select(session);
        const candidates = Array.isArray(selected) ? selected : [selected];
        return values.some((value) => candidates.some((candidate) => identityEquals(candidate, value)));
      });
      if (matched) {
        return matched;
      }
    }
    const roomMatches = sessions.filter((session) => identity.roomCodes.some((roomCode) => (
      identityEquals(session.roomCode, roomCode) ||
      session.roomCodes.some((knownRoomCode) => identityEquals(knownRoomCode, roomCode))
    )));
    return uniqueRawCaptureRoomMatch(roomMatches, session => isAtlasConnectionOrLobbySession(session, session.frames));
  }

  private async persistSession(
    session: ActiveRawCaptureSession,
    explicitIdentity: RawCaptureFinishIdentity,
    replay: ReplayRecord | undefined,
    settings: UserSettings,
    options: { recoveredFromJournalAt?: string; journalPromotionWarning?: string } = {}
  ): Promise<PersistedRawCaptureManifest> {
    const match = explicitIdentity.match ?? rawCaptureMatchSummaryFromDraft(replay?.matchSnapshot);
    const persistedAt = new Date().toISOString();
    const payload = this.buildPayload(session, match);
    const localDiagnostic = Boolean(options.recoveredFromJournalAt) && isAtlasConnectionOrLobbyCapture(payload);
    const directory = await rawCaptureDirectory(settings);
    const title = explicitIdentity.title || replay?.title || explicitIdentity.localMatchId || session.captureSessionId;
    const localPath = join(directory, `${safeFileComponent(title)}-${payload.capture.captureSessionId}.json`);
    await writeUtf8FileAtomically(localPath, JSON.stringify(payload));
    const completionAccountUid = riftLiteWebReplayAutoUploadAccountUid(settings);
    const webReplayAutoUploadEligible = Boolean(
      session.webReplayAutoUploadAccountUid &&
      riftLiteAccountUidEquals(session.webReplayAutoUploadAccountUid, completionAccountUid)
    );
    const completionDiscordHubIds = riftLiteWebReplayDiscordShareHubIds(settings);
    const webReplayDiscordShareHubIds = intersectStringSets(
      session.webReplayDiscordShareHubIds,
      completionDiscordHubIds
    );
    const webReplayDiscordShareEligible = Boolean(
      webReplayAutoUploadEligible &&
      session.webReplayDiscordShareAccountUid &&
      riftLiteAccountUidEquals(session.webReplayDiscordShareAccountUid, completionAccountUid) &&
      webReplayDiscordShareHubIds.length
    );
    const metadata: RawCaptureReplayMetadata = {
      provider: "riftlite-v2",
      captureSessionId: payload.capture.captureSessionId,
      messageCount: payload.filter.keptCount,
      captureLoss: normalizedRawCaptureLoss(session.captureLoss),
      firstSeenAt: payload.capture.identity.firstSeenAt,
      lastSeenAt: payload.capture.identity.lastSeenAt,
      roomCode: payload.capture.identity.roomCode || undefined,
      roomCodes: payload.capture.identity.roomCodes,
      seriesId: payload.capture.identity.seriesId || undefined,
      matchIds: session.matchIds.slice(),
      uploadStatus: session.capped ? "too-large" : "not-uploaded",
      processingStatus: session.capped ? "failed" : "pending",
      deliveryStage: session.capped ? "failed" : webReplayAutoUploadEligible ? "queued" : "captured",
      attemptCount: 0,
      captureCompletedAt: persistedAt,
      resultStatus: rawCaptureMatchSummaryResolved(match) ? "resolved" : "pending",
      resultFinalizedAt: rawCaptureMatchSummaryResolved(match) ? persistedAt : undefined,
      processingUpdatedAt: persistedAt,
      partialWarnings: options.recoveredFromJournalAt || session.captureLoss
        ? [
            ...(options.recoveredFromJournalAt ? [options.journalPromotionWarning ?? RAW_CAPTURE_RECOVERY_WARNING] : []),
            ...(session.captureLoss ? [RAW_CAPTURE_INGRESS_LOSS_WARNING] : [])
          ]
        : undefined,
      error: session.lastError || undefined,
      localPath,
      visibility: webReplayDiscordShareEligible ? "unlisted" : rawCaptureVisibility(settings),
      webReplayAutoUploadEligible,
      webReplayAutoUploadAccountUid: webReplayAutoUploadEligible
        ? session.webReplayAutoUploadAccountUid
        : undefined,
      webReplayDiscordShareEligible,
      webReplayDiscordShareAccountUid: webReplayDiscordShareEligible
        ? session.webReplayDiscordShareAccountUid
        : undefined,
      webReplayDiscordShareHubIds: webReplayDiscordShareEligible
        ? webReplayDiscordShareHubIds
        : undefined,
      discordShareStatus: webReplayDiscordShareEligible && (replay?.matchId || explicitIdentity.localMatchId) ? "pending" : undefined
    };
    const indexPath = `${localPath}${RAW_CAPTURE_INDEX_SUFFIX}`;
    const persistedIdentity = rawCapturePersistedFinishIdentity(explicitIdentity);
    const manifest: PersistedRawCaptureManifest = {
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: persistedAt,
      platform: "atlas",
      artifactEncoding: "json",
      localPath,
      indexPath,
      requiresLocalReplayParent: Boolean(replay),
      recoveredFromJournalAt: options.recoveredFromJournalAt,
      recoveryDisposition: options.recoveredFromJournalAt ? localDiagnostic ? "local-diagnostic" : "replay" : undefined,
      localReplayId: replay?.id || explicitIdentity.localReplayId,
      localMatchId: replay?.matchId || explicitIdentity.localMatchId,
      title,
      match,
      identity: {
        ...persistedIdentity,
        platform: "atlas",
        captureSessionId: payload.capture.captureSessionId,
        roomCode: payload.capture.identity.roomCode || undefined,
        roomCodes: payload.capture.identity.roomCodes,
        seriesId: payload.capture.identity.seriesId || undefined,
        matchId: payload.capture.identity.matchId || undefined,
        matchIds: session.matchIds.slice(),
        replayId: payload.capture.identity.replayId || undefined,
        replayIds: session.replayIds.slice(),
        localReplayId: replay?.id || explicitIdentity.localReplayId,
        localMatchId: replay?.matchId || explicitIdentity.localMatchId,
        title
      },
      metadata: localDiagnostic
        ? rawCaptureMetadataRemovedFromUploadQueue(metadata, "connection-or-lobby-only")
        : metadata
    };
    await writeRawCaptureManifest(manifest);
    return manifest;
  }

  private async findPersistedCapture(
    identity: RawCaptureReplayIdentity,
    settings: UserSettings,
    temporalWindow: RawCaptureTemporalWindow | null = null
  ): Promise<PersistedRawCaptureManifest | null> {
    const manifests = await readRawCaptureManifests(settings);
    const findUnique = (predicate: (manifest: PersistedRawCaptureManifest) => boolean) => {
      const matches = manifests.filter(predicate);
      return matches.length === 1 ? matches[0] : null;
    };
    const belongsToReplay = (manifest: PersistedRawCaptureManifest) => manifest.platform === "atlas" &&
      rawCapturePersistedCandidateFitsContext(manifest, identity, null);
    const bound = findUnique(manifest => belongsToReplay(manifest) && Boolean(manifest.localMatchId || manifest.identity.localMatchId ||
      manifest.localReplayId || manifest.identity.localReplayId));
    if (bound) return bound;

    const weakCandidate = (manifest: PersistedRawCaptureManifest): boolean => (
      manifest.platform === "atlas" && !(identity.roomCodes.length > 1 && manifest.recoveryDisposition === "local-diagnostic") &&
      rawCapturePersistedCandidateFitsContext(manifest, identity, temporalWindow)
    );
    const capturedRooms = (manifest: PersistedRawCaptureManifest) => [
      manifest.metadata.roomCode || manifest.identity.roomCode,
      ...(manifest.metadata.roomCodes ?? manifest.identity.roomCodes ?? [])
    ];
    const { playedMarkers } = identity;
    if (!playedMarkers) return null;
    const matchesPlayedGames = (manifest: PersistedRawCaptureManifest) => !playedMarkers.length || (
      manifest.recoveryDisposition !== "local-diagnostic" && rawCaptureMatchesPlayedMarkers(
        playedMarkers, capturedRooms(manifest),
        rawCaptureTimestamp(manifest.metadata.firstSeenAt ?? manifest.identity.capturedAt),
        rawCaptureTimestamp(manifest.metadata.lastSeenAt ?? manifest.identity.completedAt), temporalWindow
      )
    );
    const byCapture = findUnique(manifest => belongsToReplay(manifest) && matchesPlayedGames(manifest) &&
      !(identity.roomCodes.length > 1 && manifest.recoveryDisposition === "local-diagnostic") &&
      identity.captureSessionIds.some(value => identityEquals(value, manifest.metadata.captureSessionId) ||
        identityEquals(value, manifest.identity.captureSessionId || "")));
    if (byCapture) return byCapture;
    if (playedMarkers.length) {
      return findUnique(manifest => belongsToReplay(manifest) && matchesPlayedGames(manifest));
    }
    const bySeries = findUnique((manifest) => weakCandidate(manifest) && identity.seriesIds.some((value) => (
      identityEquals(value, manifest.identity.seriesId || manifest.metadata.seriesId || "")
    )));
    if (bySeries) {
      return bySeries;
    }
    const byMatch = findUnique((manifest) => weakCandidate(manifest) && identity.matchIds.some((value) => (
      identityEquals(value, manifest.identity.matchId || "") ||
      (manifest.identity.matchIds ?? []).some((matchId) => identityEquals(value, matchId))
    )));
    if (byMatch) {
      return byMatch;
    }
    const byReplay = findUnique((manifest) => weakCandidate(manifest) && identity.replayIds.some((value) => (
      identityEquals(value, manifest.identity.replayId || "") ||
      (manifest.identity.replayIds ?? []).some((replayId) => identityEquals(value, replayId))
    )));
    if (byReplay) {
      return byReplay;
    }
    const roomMatches = manifests.filter(manifest => weakCandidate(manifest) &&
      identity.roomCodes.some(room => capturedRooms(manifest).some(value => value && identityEquals(value, room))));
    return uniqueRawCaptureRoomMatch(roomMatches, manifest => manifest.recoveryDisposition === "local-diagnostic");
  }

  private async manifestForReplay(replay: ReplayRecord, settings: UserSettings): Promise<PersistedRawCaptureManifest> {
    const rawCapture = replay.rawCapture;
    if (!rawCapture?.localPath) {
      throw new Error("No Web Replay source is attached to this replay.");
    }
    const indexPath = `${rawCapture.localPath}${RAW_CAPTURE_INDEX_SUFFIX}`;
    const existing = await readRawCaptureManifest(indexPath);
    if (existing && existing.platform !== replay.platform) {
      throw new Error("Web Replay source provider does not match the local replay.");
    }
    if (!existing && replay.platform !== "atlas") {
      throw new Error("The TCGA Web Replay source manifest is missing.");
    }
    const artifactAlreadyUploaded = (existing?.metadata.uploadStatus ?? rawCapture.uploadStatus) === "uploaded";
    const match = existing?.match ?? (
      artifactAlreadyUploaded ? undefined : rawCaptureMatchSummaryFromDraft(replay.matchSnapshot)
    );
    if (match && !artifactAlreadyUploaded && replay.platform === "atlas") {
      await writeRawCaptureMatchSummary(rawCapture.localPath, match);
    }
    if (existing) {
      return {
        ...existing,
        updatedAt: new Date().toISOString(),
        requiresLocalReplayParent: true,
        localReplayId: replay.id,
        localMatchId: replay.matchId,
        title: replay.title,
        match,
        metadata: {
          ...existing.metadata,
          ...rawCapture,
          ...(match ? {
            resultStatus: rawCaptureMatchSummaryResolved(match) ? "resolved" as const : "pending" as const,
            resultFinalizedAt: rawCaptureMatchSummaryResolved(match)
              ? existing.metadata.resultFinalizedAt || new Date().toISOString()
              : undefined
          } : {})
        },
        identity: {
          ...existing.identity,
          platform: existing.platform,
          captureSessionId: rawCapture.captureSessionId,
          roomCode: rawCapture.roomCode,
          roomCodes: rawCapture.roomCodes,
          seriesId: rawCapture.seriesId,
          matchIds: rawCapture.matchIds,
          localReplayId: replay.id,
          localMatchId: replay.matchId,
          title: replay.title,
          capturedAt: existing.identity.capturedAt || replay.capturedAt
        }
      };
    }
    const manifest: PersistedRawCaptureManifest = {
      schema: "riftlite-raw-capture-index",
      version: 1,
      updatedAt: new Date().toISOString(),
      platform: "atlas",
      artifactEncoding: "json",
      localPath: rawCapture.localPath,
      indexPath,
      requiresLocalReplayParent: true,
      localReplayId: replay.id,
      localMatchId: replay.matchId,
      title: replay.title,
      match,
      identity: {
        platform: "atlas",
        captureSessionId: rawCapture.captureSessionId,
        roomCode: rawCapture.roomCode,
        roomCodes: rawCapture.roomCodes,
        seriesId: rawCapture.seriesId,
        matchIds: rawCapture.matchIds,
        localReplayId: replay.id,
        localMatchId: replay.matchId,
        title: replay.title,
        capturedAt: replay.capturedAt
      },
      metadata: {
        ...rawCapture,
        visibility: normalizeRawCaptureVisibility(rawCapture.visibility ?? settings.rawCapture.visibility),
        ...(match ? {
          resultStatus: rawCaptureMatchSummaryResolved(match) ? "resolved" as const : "pending" as const,
          resultFinalizedAt: rawCaptureMatchSummaryResolved(match)
            ? rawCapture.resultFinalizedAt || new Date().toISOString()
            : undefined
        } : {})
      }
    };
    await writeRawCaptureManifest(manifest);
    return manifest;
  }

  private async uploadPersistedCaptureToRiftLite(
    manifest: PersistedRawCaptureManifest,
    visibility: RawCaptureVisibility,
    settings: UserSettings,
    options: ReplayUploadOptions = {}
  ): Promise<PersistedRawCaptureManifest> {
    return this.withCaptureTask(manifest.metadata.captureSessionId, async () => {
      const persisted = await readRawCaptureManifest(manifest.indexPath);
      const current = persisted?.metadata.captureSessionId === manifest.metadata.captureSessionId
        ? persisted
        : manifest;
      return this.uploadPersistedCaptureToRiftLiteUnlocked(current, visibility, settings, options);
    });
  }

  private async uploadPersistedCaptureToRiftLiteUnlocked(
    manifest: PersistedRawCaptureManifest,
    visibility: RawCaptureVisibility,
    settings: UserSettings,
    options: ReplayUploadOptions = {}
  ): Promise<PersistedRawCaptureManifest> {
    const checkpoint = options.automatic && !options.forceRetry
      ? options.checkpoint ?? this.automaticCheckpoint : undefined;
    return replayDeliveryCheckpoint.run(checkpoint, async () => {
      try {
        checkpointReplayDelivery();
        return await this.uploadPersistedCaptureWithinContext(manifest, visibility, settings, options);
      } catch (error) {
        if (error instanceof GameplayMaintenanceDeferredError) {
          // A completed remote stage owns its durable recovery key. Pausing is
          // not a failed attempt and must be eligible as soon as play is idle.
          const durable = await readRawCaptureManifest(manifest.indexPath) ?? manifest;
          await this.assertActiveManifestParent(durable);
          await writeRawCaptureManifest({ ...durable, metadata: { ...durable.metadata,
            attemptCount: manifest.metadata.attemptCount,
            nextRetryAt: new Date().toISOString() } });
        }
        throw error;
      }
    });
  }

  private async uploadPersistedCaptureWithinContext(
    manifest: PersistedRawCaptureManifest,
    visibility: RawCaptureVisibility,
    settings: UserSettings,
    options: ReplayUploadOptions
  ): Promise<PersistedRawCaptureManifest> {
    await this.assertActiveManifestParent(manifest);
    if (options.automatic && manifest.metadata.uploadQueueRemoval) {
      // A retry pass may have selected this capture just before the user stopped it.
      throw new Error("This capture was removed from automatic upload.");
    }
    if (manifest.metadata.uploadId && manifest.metadata.processingStatus === "ready") {
      return this.finalizeReadyRemoteReplay(
        manifest,
        visibility,
        settings,
        options.automatic === true,
        undefined,
        options.forceRetry === true,
        true
      );
    }
    if (
      manifest.metadata.uploadId &&
      manifest.metadata.processingStatus !== "ready" &&
      (
        manifest.metadata.uploadStatus === "uploaded" ||
        Boolean(manifest.metadata.statusEndpoint) ||
        ["completing", "processing", "paused"].includes(manifest.metadata.deliveryStage || "")
      )
    ) {
      const completionRetryWasReady = manifest.metadata.deliveryStage === "completing" &&
        rawCaptureAutoUploadRetryReady(manifest.metadata);
      try {
        manifest = await this.reconcileRemoteReplayStatus(manifest, settings, options.automatic === true);
      } catch (error) {
        await this.saveManifestUploadFailure(manifest, error);
        throw error;
      }
      if (manifest.metadata.processingStatus === "ready") {
        return this.finalizeReadyRemoteReplay(
          manifest,
          visibility,
          settings,
          options.automatic === true,
          undefined,
          options.forceRetry === true
        );
      }
      const remoteNeedsSource = manifest.metadata.processingStatus === "uploading" ||
        ["initializing", "uploading"].includes(manifest.metadata.deliveryStage || "");
      const remoteNeedsCompletion = manifest.metadata.deliveryStage === "completing";
      const remoteRetryableFailure = manifest.metadata.processingStatus === "failed" &&
        Boolean(manifest.metadata.nextRetryAt);
      if (!remoteNeedsSource && !remoteNeedsCompletion && !remoteRetryableFailure) {
        return manifest;
      }
      if (
        options.automatic === true &&
        options.forceRetry !== true &&
        (
          (remoteNeedsCompletion && !completionRetryWasReady) ||
          (!remoteNeedsCompletion && remoteRetryableFailure)
        ) &&
        !rawCaptureAutoUploadRetryReady(manifest.metadata)
      ) {
        return manifest;
      }
      if (remoteNeedsCompletion) {
        try {
          return await this.retryRemoteReplayCompletion(
            manifest,
            visibility,
            settings,
            options
          );
        } catch (error) {
          const durable = await readRawCaptureManifest(manifest.indexPath);
          if (durable?.metadata.processingStatus === "ready") {
            return durable;
          }
          await this.saveManifestUploadFailure(manifest, error);
          throw error;
        }
      }
    }
    checkpointReplayDelivery();
    const gzipped = manifest.artifactEncoding === "gzip"
      ? await readFile(manifest.localPath)
      : await gzipAsync(Buffer.from(await readFile(manifest.localPath, "utf8"), "utf8"));
    await this.assertActiveManifestParent(manifest);
    const sha256 = createHash("sha256").update(gzipped).digest("hex");
    const bytes = gzipped.byteLength;
    checkpointReplayDelivery();
    if (bytes > RIFTLITE_REPLAY_V2_MAX_GZIP_BYTES) {
      const tooLarge: PersistedRawCaptureManifest = {
        ...manifest,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...manifest.metadata,
          visibility,
          uploadStatus: "too-large",
          processingStatus: "failed",
          processingUpdatedAt: new Date().toISOString(),
          checksumSha256: sha256,
          compressedBytes: bytes,
          error: `Compressed replay is larger than the ${RIFTLITE_REPLAY_V2_MAX_GZIP_BYTES / (1024 * 1024)} MiB website upload limit.`
        }
      };
      await writeRawCaptureManifest(tooLarge);
      throw new Error(tooLarge.metadata.error);
    }
    const uploadAttemptAt = new Date().toISOString();
    const uploading: PersistedRawCaptureManifest = {
      ...manifest,
      updatedAt: uploadAttemptAt,
      metadata: {
        ...manifest.metadata,
        visibility,
        processingStatus: "uploading",
        processingUpdatedAt: uploadAttemptAt,
        deliveryStage: "authenticating",
        attemptCount: Math.max(0, manifest.metadata.attemptCount ?? 0) + 1,
        nextRetryAt: undefined,
        checksumSha256: sha256,
        compressedBytes: bytes,
        lastUploadAttemptAt: uploadAttemptAt,
        error: undefined
      }
    };
    await this.assertActiveManifestParent(uploading);
    await writeRawCaptureManifest(uploading);
    let operationManifest = uploading;

    try {
      if (options.automatic === true) {
        await this.assertRiftLiteReplayUploadAccountCurrent(settings, uploading.metadata, true, manifest.platform);
      }
      await this.assertActiveManifestParent(uploading);
      const replayAuth = await this.canonicalReplayAuth(
        settings,
        uploading.metadata,
        options.automatic === true,
        manifest.platform
      );
      const idToken = replayAuth.idToken;
      const authenticatedSettings = replayAuth.settings;
      await this.assertActiveManifestParent(uploading);
      await this.assertRiftLiteReplayUploadAccountCurrent(
        authenticatedSettings,
        uploading.metadata,
        options.automatic === true,
        manifest.platform
      );
      await this.assertActiveManifestParent(uploading);
      const assertUploadStillAuthorized = async () => {
        await this.assertRiftLiteReplayUploadAccountCurrent(
          authenticatedSettings,
          uploading.metadata,
          options.automatic === true,
          manifest.platform
        );
        await this.assertActiveManifestParent(uploading);
      };
      await writeRawCaptureManifest({
        ...uploading,
        updatedAt: new Date().toISOString(),
        metadata: { ...uploading.metadata, deliveryStage: "initializing" }
      });
      const initResponse = await fetchRiftLiteReplayV2WithRetry(RIFTLITE_REPLAY_V2_INIT_ENDPOINT, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${idToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          captureId: manifest.metadata.captureSessionId,
          sha256,
          bytes,
          visibility,
          title: manifest.title,
          platform: manifest.platform,
          localReplayId: manifest.localReplayId,
          matchId: manifest.localMatchId || manifest.identity.matchId,
          seriesId: manifest.identity.seriesId,
          roomCode: manifest.metadata.roomCode,
          messageCount: manifest.metadata.messageCount,
          capturedAt: rawCaptureUploadCapturedAt(manifest)
        })
      }, assertUploadStillAuthorized);
      const initText = initResponse.bodyText;
      await this.assertActiveManifestParent(uploading);
      const initBody = parseJsonObject(initText);
      if (!initResponse.ok) {
        throw replayV2ApiError("init", initResponse, initBody, initText);
      }
      const initReplay = readObject(initBody?.replay);
      const replayId = readStringDeep(initReplay, ["replayId", "id"]);
      if (!replayId) {
        throw new Error("RiftLite replay init succeeded without a replay ID.");
      }
      const statusEndpoint = riftLiteReplayStatusEndpoint(
        readStringDeep(initBody, ["statusEndpoint"]),
        replayId
      );
      const initPlayerPath = readStringDeep(initBody, ["playerPath"])
        || `/replays/${encodeURIComponent(replayId)}`;
      let serverVisibility = rawCaptureVisibilityFromValue(initReplay?.visibility);
      const uploadRequired = initBody?.uploadRequired === true;
      // Persist the server recovery key before any visibility, raw-source, or
      // completion request. A crash or timeout after init can then reconcile
      // the exact remote shell instead of creating an opaque new attempt.
      operationManifest = {
        ...uploading,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...uploading.metadata,
          uploadId: replayId,
          uploadUrl: riftLiteReplayPlayerUrl(initPlayerPath, replayId),
          statusEndpoint,
          visibility: serverVisibility ?? visibility,
          processingStatus: uploadRequired ? "uploading" : "processing",
          processingUpdatedAt: new Date().toISOString(),
          deliveryStage: uploadRequired ? "uploading" : "completing"
        }
      };
      await this.assertActiveManifestParent(operationManifest);
      await writeRawCaptureManifest(operationManifest);
      if (serverVisibility !== visibility) {
        await this.assertRiftLiteReplayUploadAccountCurrent(authenticatedSettings, uploading.metadata, options.automatic === true, manifest.platform);
        await this.assertActiveManifestParent(uploading);
        serverVisibility = await updateRiftLiteReplayV2Visibility(
          replayId,
          visibility,
          idToken,
          assertUploadStillAuthorized
        );
        await this.assertActiveManifestParent(uploading);
        operationManifest = {
          ...operationManifest,
          updatedAt: new Date().toISOString(),
          metadata: { ...operationManifest.metadata, visibility: serverVisibility }
        };
        await writeRawCaptureManifest(operationManifest);
      }
      if (uploadRequired) {
        const upload = readObject(initBody?.upload);
        const uploadEndpoint = riftLiteReplayV2Endpoint(readStringDeep(upload, ["endpoint", "url"]));
        await this.assertRiftLiteReplayUploadAccountCurrent(authenticatedSettings, uploading.metadata, options.automatic === true, manifest.platform);
        await this.assertActiveManifestParent(uploading);
        operationManifest = {
          ...operationManifest,
          updatedAt: new Date().toISOString(),
          metadata: {
            ...operationManifest.metadata,
            processingStatus: "uploading",
            processingUpdatedAt: new Date().toISOString(),
            deliveryStage: "uploading"
          }
        };
        await writeRawCaptureManifest(operationManifest);
        const uploadResponse = await fetchRiftLiteReplayV2WithRetry(uploadEndpoint, {
          method: "PUT",
          headers: {
            "Authorization": `Bearer ${idToken}`,
            "Content-Type": "application/gzip",
            "X-Replay-SHA256": sha256,
            "X-Replay-Bytes": String(bytes)
          },
          body: gzipped as unknown as BodyInit
        }, assertUploadStillAuthorized);
        if (!uploadResponse.ok) {
          const uploadText = uploadResponse.bodyText;
          throw replayV2ApiError("raw upload", uploadResponse, parseJsonObject(uploadText), uploadText);
        }
        await this.assertActiveManifestParent(uploading);
      }

      const completeEndpoint = riftLiteReplayV2Endpoint(readStringDeep(initBody, ["completeEndpoint"]));
      await this.assertRiftLiteReplayUploadAccountCurrent(authenticatedSettings, uploading.metadata, options.automatic === true, manifest.platform);
      await this.assertActiveManifestParent(uploading);
      operationManifest = {
        ...operationManifest,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...operationManifest.metadata,
          uploadStatus: "uploaded",
          uploadedAt: operationManifest.metadata.uploadedAt || new Date().toISOString(),
          processingStatus: "processing",
          processingUpdatedAt: new Date().toISOString(),
          deliveryStage: "completing"
        }
      };
      await writeRawCaptureManifest(operationManifest);
      let allowIncompleteUsed = options.allowIncomplete === true;
      const completeRequest = (allowIncomplete: boolean) => fetchRiftLiteReplayV2WithRetry(completeEndpoint, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${idToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(allowIncomplete ? { allowIncomplete: true } : {})
      }, assertUploadStillAuthorized);
      let completeResponse = await completeRequest(allowIncompleteUsed);
      let completeText = completeResponse.bodyText;
      await assertUploadStillAuthorized();
      let completeBody = parseJsonObject(completeText);
      if (!completeResponse.ok && !allowIncompleteUsed) {
        const initialCompleteError = replayV2ApiError("complete", completeResponse, completeBody, completeText);
        if (replayV2MissingOpeningMulligan(completeBody, initialCompleteError.message)) {
          // The server still performs every essential capture validation. This
          // narrow second request only accepts an absent opening mulligan and
          // causes the published replay to retain its incomplete warning.
          await this.assertRiftLiteReplayUploadAccountCurrent(
            authenticatedSettings,
            uploading.metadata,
            options.automatic === true,
            manifest.platform
          );
          await this.assertActiveManifestParent(uploading);
          allowIncompleteUsed = true;
          completeResponse = await completeRequest(true);
          completeText = completeResponse.bodyText;
          await assertUploadStillAuthorized();
          completeBody = parseJsonObject(completeText);
        }
      }
      if (completeResponse.status === 425) {
        const processingError = replayV2ApiError("complete", completeResponse, completeBody, completeText);
        const processingRetryAt = new Date(
          Date.now() + Math.max(0, processingError.retryAfterMs ?? replayRetryAfterMs(completeResponse) ?? 5_000)
        ).toISOString();
        operationManifest = {
          ...operationManifest,
          updatedAt: new Date().toISOString(),
          metadata: {
            ...operationManifest.metadata,
            uploadStatus: "uploaded",
            processingStatus: "processing",
            processingUpdatedAt: new Date().toISOString(),
            deliveryStage: "processing",
            nextRetryAt: processingRetryAt,
            lastHttpStatus: processingError.status,
            lastErrorCode: processingError.code,
            lastErrorClass: processingError.errorClass,
            error: undefined
          }
        };
        await writeRawCaptureManifest(operationManifest);
        let reconciled = await this.reconcileRemoteReplayStatus(
          operationManifest,
          authenticatedSettings,
          options.automatic === true
        );
        if (reconciled.metadata.processingStatus === "ready") {
          return this.finalizeReadyRemoteReplay(
            reconciled,
            visibility,
            authenticatedSettings,
            options.automatic === true,
            replayAuth,
            options.forceRetry === true
          );
        }
        if (reconciled.metadata.processingStatus !== "failed") {
          return reconciled;
        }
      }
      if (!completeResponse.ok) {
        throw replayV2ApiError("complete", completeResponse, completeBody, completeText);
      }
      const completeReplay = readObject(completeBody?.replay) ?? initReplay;
      const completedVisibility = rawCaptureVisibilityFromValue(completeReplay?.visibility);
      if (completedVisibility !== visibility) {
        await this.assertRiftLiteReplayUploadAccountCurrent(authenticatedSettings, uploading.metadata, options.automatic === true, manifest.platform);
        await this.assertActiveManifestParent(uploading);
        serverVisibility = await updateRiftLiteReplayV2Visibility(
          replayId,
          visibility,
          idToken,
          assertUploadStillAuthorized
        );
        await assertUploadStillAuthorized();
      } else {
        serverVisibility = completedVisibility;
      }
      const status = normalizeRawCaptureProcessingStatus(readStringDeep(completeReplay, ["status"]));
      const completedStatusEndpoint = riftLiteReplayStatusEndpoint(
        readStringDeep(completeBody, ["statusEndpoint"]) || statusEndpoint,
        replayId
      );
      const playerPath = readStringDeep(completeBody, ["playerPath"])
        || readStringDeep(initBody, ["playerPath"])
        || `/replays/${encodeURIComponent(replayId)}`;
      const uploadUrl = riftLiteReplayPlayerUrl(playerPath, replayId);
      const serverWarnings = readReplayWarnings(completeBody);
      const incompleteFallbackWarning = "Opening mulligan was not captured; this replay starts at the first available game state.";
      const completed: PersistedRawCaptureManifest = {
        ...operationManifest,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...operationManifest.metadata,
          uploadStatus: "uploaded",
          uploadUrl,
          uploadId: replayId,
          statusEndpoint: completedStatusEndpoint,
          uploadedAt: new Date().toISOString(),
          processingStatus: status,
          processingUpdatedAt: new Date().toISOString(),
          visibility: serverVisibility,
          deliveryStage: status === "ready" ? "ready" : status === "failed" ? "failed" : "processing",
          remoteStatusCheckedAt: new Date().toISOString(),
          nextRetryAt: status === "processing" || status === "uploading" || status === "pending"
            ? new Date(Date.now() + 5_000).toISOString()
            : undefined,
          lastErrorCode: undefined,
          lastErrorClass: undefined,
          lastHttpStatus: undefined,
          partialWarnings: serverWarnings.length
            ? serverWarnings
            : allowIncompleteUsed
              ? [incompleteFallbackWarning]
              : operationManifest.metadata.partialWarnings,
          error: undefined
        }
      };
      await this.assertActiveManifestParent(completed);
      await writeRawCaptureManifest(completed);
      if (completed.metadata.processingStatus === "ready") {
        return this.finalizeReadyRemoteReplay(
          completed,
          visibility,
          authenticatedSettings,
          options.automatic === true,
          replayAuth,
          options.forceRetry === true
        );
      }
      return completed;
    } catch (error) {
      if (error instanceof GameplayMaintenanceDeferredError) throw error;
      if (!(error instanceof RawCaptureParentInactiveError)) {
        await this.assertActiveManifestParent(operationManifest);
        const durable = await readRawCaptureManifest(operationManifest.indexPath);
        if (durable?.metadata.processingStatus === "ready") {
          return durable;
        }
        await this.saveManifestUploadFailure(operationManifest, error);
      }
      throw error;
    }
  }

  private async retryRemoteReplayCompletion(
    manifest: PersistedRawCaptureManifest,
    requestedVisibility: RawCaptureVisibility,
    settings: UserSettings,
    options: ReplayUploadOptions
  ): Promise<PersistedRawCaptureManifest> {
    const replayId = manifest.metadata.uploadId || "";
    if (!replayId) return manifest;
    const automatic = options.automatic === true;
    const replayAuth = await this.canonicalReplayAuth(settings, manifest.metadata, automatic, manifest.platform);
    const assertStillAuthorized = async () => {
      await this.assertRiftLiteReplayUploadAccountCurrent(
        replayAuth.settings,
        manifest.metadata,
        automatic,
        manifest.platform
      );
      await this.assertActiveManifestParent(manifest);
    };
    await assertStillAuthorized();
    const completeEndpoint = riftLiteReplayV2Endpoint(
      `/api/v2/replays/${encodeURIComponent(replayId)}/complete`
    );
    const completeRequest = (allowIncomplete: boolean) => fetchRiftLiteReplayV2WithRetry(
      completeEndpoint,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${replayAuth.idToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(allowIncomplete ? { allowIncomplete: true } : {})
      },
      assertStillAuthorized
    );
    let allowIncompleteUsed = options.allowIncomplete === true;
    let response = await completeRequest(allowIncompleteUsed);
    let text = response.bodyText;
    await assertStillAuthorized();
    let body = parseJsonObject(text);
    if (!response.ok && !allowIncompleteUsed) {
      const initialError = replayV2ApiError("complete", response, body, text);
      if (replayV2MissingOpeningMulligan(body, initialError.message)) {
        allowIncompleteUsed = true;
        response = await completeRequest(true);
        text = response.bodyText;
        await assertStillAuthorized();
        body = parseJsonObject(text);
      }
    }
    if (response.status === 425) {
      const processingError = replayV2ApiError("complete", response, body, text);
      const updatedAt = new Date().toISOString();
      manifest = {
        ...manifest,
        updatedAt,
        metadata: {
          ...manifest.metadata,
          uploadStatus: "uploaded",
          processingStatus: "processing",
          processingUpdatedAt: updatedAt,
          deliveryStage: "processing",
          nextRetryAt: new Date(
            Date.now() + Math.max(0, processingError.retryAfterMs ?? replayRetryAfterMs(response) ?? 5_000)
          ).toISOString(),
          lastHttpStatus: processingError.status,
          lastErrorCode: processingError.code,
          lastErrorClass: processingError.errorClass,
          error: undefined
        }
      };
      await writeRawCaptureManifest(manifest);
      const reconciled = await this.reconcileRemoteReplayStatus(manifest, replayAuth.settings, automatic);
      return reconciled.metadata.processingStatus === "ready"
        ? this.finalizeReadyRemoteReplay(
            reconciled,
            requestedVisibility,
            replayAuth.settings,
            automatic,
            replayAuth,
            options.forceRetry === true
          )
        : reconciled;
    }
    if (!response.ok) {
      throw replayV2ApiError("complete", response, body, text);
    }
    const remoteReplay = readObject(body?.replay);
    const status = normalizeRawCaptureProcessingStatus(readStringDeep(remoteReplay, ["status"]));
    const statusEndpoint = riftLiteReplayStatusEndpoint(
      readStringDeep(body, ["statusEndpoint"]) || manifest.metadata.statusEndpoint,
      replayId
    );
    const uploadUrl = riftLiteReplayPlayerUrl(
      readStringDeep(body, ["playerPath"]) || manifest.metadata.uploadUrl || "",
      replayId
    );
    const warnings = readReplayWarnings(body);
    const updatedAt = new Date().toISOString();
    const incompleteFallbackWarning = "Opening mulligan was not captured; this replay starts at the first available game state.";
    manifest = {
      ...manifest,
      updatedAt,
      metadata: {
        ...manifest.metadata,
        uploadStatus: "uploaded",
        uploadId: replayId,
        uploadUrl,
        statusEndpoint,
        uploadedAt: manifest.metadata.uploadedAt || updatedAt,
        processingStatus: status,
        processingUpdatedAt: updatedAt,
        visibility: rawCaptureVisibilityFromValue(remoteReplay?.visibility) ?? manifest.metadata.visibility,
        deliveryStage: status === "ready" ? "ready" : status === "failed" ? "failed" : "processing",
        remoteStatusCheckedAt: updatedAt,
        nextRetryAt: ["pending", "uploading", "processing"].includes(status)
          ? new Date(Date.now() + 5_000).toISOString()
          : undefined,
        lastHttpStatus: undefined,
        lastErrorCode: undefined,
        lastErrorClass: undefined,
        partialWarnings: warnings.length
          ? warnings
          : allowIncompleteUsed
            ? [incompleteFallbackWarning]
            : manifest.metadata.partialWarnings,
        error: undefined
      }
    };
    await this.assertActiveManifestParent(manifest);
    await writeRawCaptureManifest(manifest);
    return status === "ready"
      ? this.finalizeReadyRemoteReplay(
          manifest,
          requestedVisibility,
          replayAuth.settings,
          automatic,
          replayAuth,
          options.forceRetry === true
        )
      : manifest;
  }

  private async finalizeReadyRemoteReplay(
    manifest: PersistedRawCaptureManifest,
    requestedVisibility: RawCaptureVisibility,
    settings: UserSettings,
    automatic: boolean,
    authenticatedReplayAuth?: { idToken: string; settings: UserSettings },
    retryDelivery = false,
    alreadyReady = false
  ): Promise<PersistedRawCaptureManifest> {
    const replayId = manifest.metadata.uploadId || "";
    if (!replayId || manifest.metadata.processingStatus !== "ready") {
      return manifest;
    }
    const currentSettings = automatic ? await this.store.getSettings() : settings;
    const discordEligible = automatic && !isParentlessRecoveredManifest(manifest) &&
      rawCaptureDiscordShareEligible(manifest.metadata, currentSettings);
    // Reopening or retrying a completed replay must not apply the setting for
    // future games. Only an unfinished visibility operation owns a retry target.
    const pendingVisibility = rawCapturePendingVisibility(manifest.metadata);
    const targetVisibility: RawCaptureVisibility = pendingVisibility ?? (alreadyReady
      ? normalizeRawCaptureVisibility(manifest.metadata.visibility)
      : automatic
        ? rawCaptureAutomaticTargetVisibility(manifest.metadata, currentSettings)
        : requestedVisibility);
    let replayAuth: { idToken: string; settings: UserSettings } | null = authenticatedReplayAuth ?? null;
    const authenticate = async () => {
      if (!replayAuth) {
        replayAuth = await this.canonicalReplayAuth(
          currentSettings,
          manifest.metadata,
          automatic,
          manifest.platform
        );
      }
      await this.assertRiftLiteReplayUploadAccountCurrent(
        replayAuth.settings,
        manifest.metadata,
        automatic,
        manifest.platform
      );
      await this.assertActiveManifestParent(manifest);
      return replayAuth;
    };

    if (pendingVisibility || normalizeRawCaptureVisibility(manifest.metadata.visibility) !== targetVisibility) {
      let confirmedVisibility = normalizeRawCaptureVisibility(manifest.metadata.visibility);
      if (confirmedVisibility !== targetVisibility) {
        try {
          const authenticated = await authenticate();
          confirmedVisibility = await updateRiftLiteReplayV2Visibility(
            replayId,
            targetVisibility,
            authenticated.idToken,
            async () => { await authenticate(); }
          );
        } catch (error) {
          await this.saveReadyVisibilityReconciliationFailure(manifest, targetVisibility, error);
          throw error;
        }
      }
      const updatedAt = new Date().toISOString();
      manifest = {
        ...manifest,
        updatedAt,
        metadata: {
          ...manifest.metadata,
          uploadStatus: "uploaded",
          processingStatus: "ready",
          processingUpdatedAt: updatedAt,
          deliveryStage: "ready",
          visibility: confirmedVisibility,
          pendingVisibility: undefined,
          nextRetryAt: undefined,
          lastHttpStatus: undefined,
          lastErrorCode: undefined,
          lastErrorClass: undefined,
          error: undefined
        }
      };
      await this.assertActiveManifestParent(manifest);
      await writeRawCaptureManifest(manifest);
    }

    if (discordEligible) manifest = await this.refreshPersistedMatchSummary(manifest);
    if (discordEligible && rawCaptureDiscordShareNeedsRetry(
      manifest.metadata, currentSettings, retryDelivery, rawCaptureMatchSummarySignature(manifest.match)
    )) {
      if (!await this.persistedDiscordMatchSummaryConfirmed(manifest)) {
        return this.persistDiscordReviewWait(manifest);
      }
      const authenticated = await authenticate();
      manifest = await this.sharePersistedReplayToDiscord(
        manifest,
        replayId,
        authenticated.idToken,
        async () => {
          const latest = await this.store.getSettings();
          if (!rawCaptureDiscordShareEligible(manifest.metadata, latest)) {
            throw new RawCaptureDiscordConsentChangedError();
          }
          await this.assertRiftLiteReplayUploadAccountCurrent(
            authenticated.settings,
            manifest.metadata,
            true,
            manifest.platform
          );
        },
        undefined,
        retryDelivery
      );
    }
    return manifest;
  }

  private async saveReadyVisibilityReconciliationFailure(
    manifest: PersistedRawCaptureManifest,
    targetVisibility: RawCaptureVisibility,
    error: unknown
  ): Promise<PersistedRawCaptureManifest> {
    if (error instanceof GameplayMaintenanceDeferredError) {
      await this.assertActiveManifestParent(manifest);
      await writeRawCaptureManifest({ ...manifest, metadata: { ...manifest.metadata,
        pendingVisibility: targetVisibility, nextRetryAt: new Date().toISOString() } });
      throw error;
    }
    const failure = replayDeliveryFailureDetails(error);
    const attemptCount = Math.max(1, manifest.metadata.attemptCount ?? 1);
    const retryDelayMs = failure.retryable
      ? failure.retryAfterMs !== undefined
        ? Math.min(RAW_CAPTURE_MAX_AUTO_UPLOAD_RETRY_DELAY_MS, Math.max(0, failure.retryAfterMs))
        : Math.min(
            RAW_CAPTURE_MAX_AUTO_UPLOAD_RETRY_DELAY_MS,
            RAW_CAPTURE_AUTO_UPLOAD_RETRY_COOLDOWN_MS * (2 ** Math.min(4, attemptCount - 1))
          )
      : undefined;
    const updatedAt = new Date().toISOString();
    const pending: PersistedRawCaptureManifest = {
      ...manifest,
      updatedAt,
      metadata: {
        ...manifest.metadata,
        uploadStatus: "uploaded",
        processingStatus: "ready",
        processingUpdatedAt: updatedAt,
        deliveryStage: "paused",
        pendingVisibility: targetVisibility,
        attemptCount,
        nextRetryAt: retryDelayMs !== undefined
          ? new Date(Date.now() + retryDelayMs).toISOString()
          : undefined,
        lastHttpStatus: failure.status,
        lastErrorCode: failure.code,
        lastErrorClass: failure.errorClass,
        error: truncateForUi(
          `Replay is online, but RiftLite could not set its visibility to ${targetVisibility}: ${failure.message}`,
          300
        )
      }
    };
    await this.assertActiveManifestParent(pending);
    await writeRawCaptureManifest(pending);
    return pending;
  }

  private async reconcileRemoteReplayStatus(
    manifest: PersistedRawCaptureManifest,
    settings: UserSettings,
    automatic: boolean
  ): Promise<PersistedRawCaptureManifest> {
    const replayId = manifest.metadata.uploadId || "";
    if (!replayId) {
      return manifest;
    }
    const statusEndpoint = riftLiteReplayStatusEndpoint(manifest.metadata.statusEndpoint, replayId);
    const replayAuth = await this.canonicalReplayAuth(settings, manifest.metadata, automatic, manifest.platform);
    await this.assertRiftLiteReplayUploadAccountCurrent(
      replayAuth.settings,
      manifest.metadata,
      automatic,
      manifest.platform
    );
    await this.assertActiveManifestParent(manifest);
    const response = await fetchRiftLiteReplayV2WithRetry(statusEndpoint, {
      method: "GET",
      headers: { "Authorization": `Bearer ${replayAuth.idToken}` }
    }, async () => {
      await this.assertRiftLiteReplayUploadAccountCurrent(
        replayAuth.settings,
        manifest.metadata,
        automatic,
        manifest.platform
      );
      await this.assertActiveManifestParent(manifest);
    });
    const text = response.bodyText;
    const body = parseJsonObject(text);
    if (!response.ok) {
      throw replayV2ApiError("status", response, body, text);
    }
    const remote = readReplayRemoteStatus(body, replayId, statusEndpoint);
    const checkedAt = new Date().toISOString();
    const uploadUrl = riftLiteReplayPlayerUrl(
      remote.playerPath || manifest.metadata.uploadUrl || "",
      replayId
    );
    const nextRetryAt = remote.retryable
      ? new Date(Date.now() + Math.max(0, remote.retryAfterMs ?? 5_000)).toISOString()
      : ["pending", "processing", "uploading"].includes(remote.processingStatus)
        ? new Date(Date.now() + 5_000).toISOString()
        : undefined;
    const updated: PersistedRawCaptureManifest = {
      ...manifest,
      updatedAt: checkedAt,
      metadata: {
        ...manifest.metadata,
        uploadStatus: remote.processingStatus === "uploading"
          ? manifest.metadata.uploadStatus
          : "uploaded",
        uploadId: replayId,
        uploadUrl,
        statusEndpoint: remote.statusEndpoint || statusEndpoint,
        uploadedAt: manifest.metadata.uploadedAt || (
          remote.processingStatus === "uploading" ? undefined : checkedAt
        ),
        processingStatus: remote.processingStatus,
        processingUpdatedAt: checkedAt,
        visibility: remote.visibility ?? manifest.metadata.visibility,
        deliveryStage: remote.deliveryStage,
        remoteStatusCheckedAt: checkedAt,
        nextRetryAt,
        lastHttpStatus: remote.processingStatus === "failed" ? manifest.metadata.lastHttpStatus : undefined,
        lastErrorCode: remote.failureCode,
        lastErrorClass: remote.failureClass,
        partialWarnings: remote.warnings.length ? remote.warnings : manifest.metadata.partialWarnings,
        error: remote.failureMessage
      }
    };
    await this.assertActiveManifestParent(updated);
    await writeRawCaptureManifest(updated);
    return updated;
  }

  private async assertRiftLiteReplayUploadAccountCurrent(
    settings: UserSettings,
    metadata: RawCaptureReplayMetadata,
    automatic: boolean,
    platform: "atlas" | "tcga" = "atlas"
  ): Promise<void> {
    const current = await this.store.getSettings();
    if (
      !normalizeRiftLiteAccountUid(settings.accountUid) ||
      !settings.firebaseRefreshToken ||
      !hasVerifiedRiftLiteAccount(settings) ||
      !riftLiteAccountUidEquals(current.accountUid, settings.accountUid) ||
      current.firebaseRefreshToken !== settings.firebaseRefreshToken ||
      !hasVerifiedRiftLiteAccount(current)
    ) {
      throw new Error("The linked RiftLite account changed during replay upload.");
    }
    if (automatic && !rawCaptureWebReplayAutoUploadEligibleForPlatform(platform, metadata, current)) {
      throw new Error("RiftLite Web Replay automatic upload was disabled or its consenting account changed.");
    }
  }

  private async canonicalReplayAuth(
    settings: UserSettings,
    metadata: RawCaptureReplayMetadata,
    automatic: boolean,
    platform: "atlas" | "tcga" = "atlas"
  ): Promise<{ idToken: string; settings: UserSettings }> {
    checkpointReplayDelivery();
    const expectedAccountUid = normalizeRiftLiteAccountUid(settings.accountUid);
    if (!expectedAccountUid || !settings.firebaseRefreshToken || !hasVerifiedRiftLiteAccount(settings)) {
      throw new Error("Verify or reconnect your RiftLite account from Account before uploading to RiftLite Web Replay. The local replay capture is safe.");
    }
    const idToken = await withReplayDeadline(
      Promise.resolve(this.linkedAccountIdTokenProvider(expectedAccountUid)),
      RIFTLITE_REPLAY_AUTH_TIMEOUT_MS,
      "RiftLite replay authentication"
    );
    if (!idToken) {
      throw new Error("Could not refresh the canonical RiftLite account token.");
    }
    // The canonical provider may repair an old alias credential and rotate the
    // stored refresh token. Adopt that repaired credential only when the pinned
    // account itself is unchanged; an account switch still fails closed.
    const authenticatedSettings = await this.store.getSettings();
    if (
      normalizeRiftLiteAccountUid(authenticatedSettings.accountUid) !== expectedAccountUid ||
      !authenticatedSettings.firebaseRefreshToken
    ) {
      throw new Error("The linked RiftLite account changed during replay authentication.");
    }
    if (automatic && !rawCaptureWebReplayAutoUploadEligibleForPlatform(platform, metadata, authenticatedSettings)) {
      throw new Error("RiftLite Web Replay automatic upload was disabled or its consenting account changed.");
    }
    return { idToken, settings: authenticatedSettings };
  }

  /**
   * A score-derived capture result is only provisional. Discord may use the
   * summary after the user has saved the match logger and the manifest matches
   * that reviewed local record.
   */
  private async persistedDiscordMatchSummaryConfirmed(
    manifest: PersistedRawCaptureManifest
  ): Promise<boolean> {
    const localMatchId = manifest.localMatchId || manifest.identity.localMatchId;
    if (!localMatchId) {
      return false;
    }
    const currentMatch = (await this.store.getMatches()).find((match) => match.id === localMatchId);
    if (currentMatch?.status !== "saved" || currentMatch.deletedAt) {
      return false;
    }
    const reviewedSummary = rawCaptureMatchSummaryFromDraft(currentMatch);
    return rawCaptureMatchSummaryResolved(reviewedSummary) &&
      Boolean(reviewedSummary && rawCaptureMatchSummariesEqual(manifest.match, reviewedSummary));
  }

  private async refreshPersistedMatchSummary(
    manifest: PersistedRawCaptureManifest
  ): Promise<PersistedRawCaptureManifest> {
    const localMatchId = manifest.localMatchId || manifest.identity.localMatchId;
    if (!localMatchId) {
      return manifest;
    }
    const currentMatch = (await this.store.getMatches()).find((match) => match.id === localMatchId);
    const summary = rawCaptureMatchSummaryFromDraft(currentMatch);
    if (
      !summary ||
      (rawCaptureMatchSummaryResolved(manifest.match) && !rawCaptureMatchSummaryResolved(summary)) ||
      rawCaptureMatchSummariesEqual(manifest.match, summary)
    ) {
      return manifest;
    }
    if (manifest.metadata.uploadStatus !== "uploaded") {
      await writeRawCaptureMatchSummary(manifest.localPath, summary);
    }
    const resultUpdatedAt = new Date().toISOString();
    const resultResolved = rawCaptureMatchSummaryResolved(summary);
    const updated: PersistedRawCaptureManifest = {
      ...manifest,
      updatedAt: resultUpdatedAt,
      match: summary,
      metadata: {
        ...manifest.metadata,
        resultStatus: resultResolved ? "resolved" : "pending",
        resultFinalizedAt: resultResolved
          ? manifest.metadata.resultFinalizedAt || resultUpdatedAt
          : undefined
      }
    };
    await writeRawCaptureManifest(updated);
    return updated;
  }

  private async persistDiscordReviewWait(manifest: PersistedRawCaptureManifest): Promise<PersistedRawCaptureManifest> {
    const pending: PersistedRawCaptureManifest = {
      ...manifest,
      updatedAt: new Date().toISOString(),
      metadata: { ...manifest.metadata, discordShareStatus: "pending", discordResultReviewRequired: true,
        discordLastAttemptAt: new Date().toISOString(),
        discordShareError: "Review and save the match result before posting to Discord." }
    };
    await this.assertActiveManifestParent(pending);
    await writeRawCaptureManifest(pending);
    return pending;
  }

  private async legacyDiscordResultMatchesUploadedCapture(manifest: PersistedRawCaptureManifest): Promise<boolean> {
    if (!manifest.match || !manifest.metadata.checksumSha256) return false;
    try {
      const file = await readFile(manifest.localPath);
      const compressed = manifest.artifactEncoding === "gzip" ? file : await gzipAsync(file);
      if (createHash("sha256").update(compressed).digest("hex") !== manifest.metadata.checksumSha256) return false;
      const raw = manifest.artifactEncoding === "gzip"
        ? await gunzipAsync(file, { maxOutputLength: RIFTLITE_REPLAY_V2_MAX_EXPANDED_BYTES })
        : file;
      const capture = readObject(parseJsonObject(raw.toString("utf8"))?.capture);
      return readStringDeep(capture, ["captureSessionId"]) === manifest.metadata.captureSessionId &&
        rawCaptureMatchSummariesEqual(readObject(capture?.match) as RawCaptureMatchSummary | undefined, manifest.match);
    } catch {
      return false;
    }
  }

  private async sharePersistedReplayToDiscord(
    manifest: PersistedRawCaptureManifest,
    replayId: string,
    idToken: string,
    beforeAttempt?: () => Promise<void>,
    selectedHubIds?: string[],
    retryDelivery = false
  ): Promise<PersistedRawCaptureManifest> {
    await this.assertActiveManifestParent(manifest);
    manifest = await this.refreshPersistedMatchSummary(manifest);
    if (!await this.persistedDiscordMatchSummaryConfirmed(manifest)) return this.persistDiscordReviewWait(manifest);
    const hubIds = selectedHubIds ?? manifest.metadata.webReplayDiscordShareHubIds ?? [];
    const previousDelivery = {
      discordShareStatus: manifest.metadata.discordShareStatus,
      discordLastAttemptAt: manifest.metadata.discordLastAttemptAt,
      discordShareError: manifest.metadata.discordShareError
    };
    const discordAttemptAt = new Date().toISOString();
    manifest = {
      ...manifest,
      updatedAt: discordAttemptAt,
      metadata: {
        ...manifest.metadata,
        discordShareStatus: "pending",
        discordResultReviewRequired: false,
        discordManualShareAt: selectedHubIds ? discordAttemptAt : manifest.metadata.discordManualShareAt,
        discordShareBlockedReason: undefined,
        discordShareBlockedResult: undefined,
        discordLastAttemptAt: discordAttemptAt,
        discordShareError: undefined
      }
    };
    await this.assertActiveManifestParent(manifest);
    await writeRawCaptureManifest(manifest);
    try {
      const endpoint = `${RIFTLITE_REPLAY_ORIGIN}/api/v2/replays/${encodeURIComponent(replayId)}/share-discord`;
      const activeDeck = await this.discordActiveDeckForManifest(manifest);
      await this.assertActiveManifestParent(manifest);
      const assertShareStillAuthorized = async () => {
        await this.assertActiveManifestParent(manifest);
        await beforeAttempt?.();
        if (!await this.persistedDiscordMatchSummaryConfirmed(manifest)) throw new RawCaptureDiscordResultChangedError();
      };
      const shareRequest = (extended: boolean) => fetchRiftLiteReplayV2WithRetry(endpoint, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${idToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          hubIds,
          ...(extended ? {
            ...(!selectedHubIds ? { automatic: true } : {}),
            ...(selectedHubIds || retryDelivery ? { retryDelivery: true } : {}),
            reviewedResult: { captureSessionId: manifest.metadata.captureSessionId, match: manifest.match }
          } : {}),
          ...(activeDeck ? { activeDeck } : {})
        })
      }, assertShareStillAuthorized);
      let response = await shareRequest(true);
      let text = response.bodyText;
      await this.assertActiveManifestParent(manifest);
      let body = parseJsonObject(text);
      const validationCode = readStringDeep(readObject(body?.error), ["code"]) || readStringDeep(body, ["code"]);
      if (response.status === 400 && validationCode === "invalid_hubs") {
        // A website predating the automatic-share guard cannot safely honor a
        // newer per-replay privacy choice. Never strip this safety discriminator.
        if (!selectedHubIds) throw replayV2ApiError("Discord replay share", response, body, text);
        // Older websites reject unknown fields before performing any delivery.
        // Retry their strict request shape once, only if its immutable source
        // already contains the result this user has reviewed and saved.
        if (!await this.legacyDiscordResultMatchesUploadedCapture(manifest)) {
          throw Object.assign(new Error("The replay is online, but this website version cannot accept its reviewed result for Discord yet. Retry after website support is updated."), {
            status: 409, code: "replay_result_pending", retryable: false
          });
        }
        response = await shareRequest(false);
        text = response.bodyText;
        await this.assertActiveManifestParent(manifest);
        body = parseJsonObject(text);
      }
      if (!response.ok) {
        throw replayV2ApiError("Discord replay share", response, body, text);
      }
      const results = Array.isArray(body?.results) ? body.results.filter((value): value is Record<string, unknown> => Boolean(value && typeof value === "object")) : [];
      const sharedHubIds = results
        .filter((result) => ["shared", "already-shared"].includes(readStringDeep(result, ["status"])))
        .map((result) => readStringDeep(result, ["hubId"]))
        .filter(Boolean);
      const allShared = hubIds.length > 0 && hubIds.every((hubId) => sharedHubIds.includes(hubId));
      const status: NonNullable<RawCaptureReplayMetadata["discordShareStatus"]> = allShared
        ? "shared"
        : sharedHubIds.length
          ? "partial"
          : "failed";
      const deliveryUpdatedAt = new Date().toISOString();
      const updated: PersistedRawCaptureManifest = {
        ...manifest,
        updatedAt: deliveryUpdatedAt,
        metadata: {
          ...manifest.metadata,
          visibility: normalizeRawCaptureVisibility(readStringDeep(body, ["visibility"]) || manifest.metadata.visibility),
          discordShareStatus: status,
          discordSharedHubIds: [...new Set([...(manifest.metadata.discordSharedHubIds ?? []), ...sharedHubIds])],
          discordSharedAt: allShared ? deliveryUpdatedAt : manifest.metadata.discordSharedAt,
          discordShareError: allShared ? undefined : "One or more selected hubs could not receive the replay. Check its Discord reports_channel setup."
        }
      };
      await this.assertActiveManifestParent(updated);
      await writeRawCaptureManifest(updated);
      return updated;
    } catch (error) {
      if (error instanceof GameplayMaintenanceDeferredError) {
        await this.assertActiveManifestParent(manifest);
        await writeRawCaptureManifest({ ...manifest, metadata: { ...manifest.metadata, ...previousDelivery } });
        throw error;
      }
      if (error instanceof RawCaptureParentInactiveError) {
        throw error;
      }
      if (error instanceof RawCaptureDiscordResultChangedError) return this.persistDiscordReviewWait(manifest);
      if (error instanceof RawCaptureDiscordConsentChangedError) {
        return manifest;
      }
      await this.assertActiveManifestParent(manifest);
      const failure = replayDeliveryFailureDetails(error);
      if (!selectedHubIds && failure.code === "replay_visibility_changed") {
        const stoppedAt = new Date().toISOString();
        const stopped: PersistedRawCaptureManifest = {
          ...manifest,
          updatedAt: stoppedAt,
          metadata: {
            ...manifest.metadata,
            visibility: "private",
            webReplayDiscordShareEligible: false,
            webReplayDiscordShareHubIds: undefined,
            discordShareStatus: undefined,
            discordShareError: undefined,
            discordResultReviewRequired: undefined,
            discordShareStoppedAt: stoppedAt,
            discordShareBlockedReason: undefined,
            discordShareBlockedResult: undefined
          }
        };
        await writeRawCaptureManifest(stopped);
        return stopped;
      }
      const blockedReason = discordShareFailureBlockedReason(failure.status, failure.code, failure.message);
      const updated: PersistedRawCaptureManifest = {
        ...manifest,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...manifest.metadata,
          visibility: manifest.metadata.visibility,
          discordShareStatus: "failed",
          discordShareError: truncateForUi(failure.message, 300),
          discordShareBlockedReason: blockedReason,
          discordShareBlockedResult: blockedReason === "result" ? rawCaptureMatchSummarySignature(manifest.match) : undefined
        }
      };
      await writeRawCaptureManifest(updated);
      return updated;
    }
  }

  private async saveManifestUploadFailure(
    manifest: PersistedRawCaptureManifest,
    error: unknown
  ): Promise<PersistedRawCaptureManifest> {
    if (error instanceof GameplayMaintenanceDeferredError) throw error;
    const failure = replayDeliveryFailureDetails(error);
    const attemptCount = Math.max(1, manifest.metadata.attemptCount ?? 1);
    const retryDelayMs = failure.retryable
      ? failure.retryAfterMs !== undefined
        ? Math.min(RAW_CAPTURE_MAX_AUTO_UPLOAD_RETRY_DELAY_MS, Math.max(0, failure.retryAfterMs))
        : Math.min(
            RAW_CAPTURE_MAX_AUTO_UPLOAD_RETRY_DELAY_MS,
            RAW_CAPTURE_AUTO_UPLOAD_RETRY_COOLDOWN_MS * (2 ** Math.min(4, attemptCount - 1))
          )
      : undefined;
    const remoteSourceExists = Boolean(
      manifest.metadata.uploadId &&
      (
        manifest.metadata.uploadStatus === "uploaded" ||
        ["completing", "processing", "ready"].includes(manifest.metadata.deliveryStage || "")
      )
    );
    const failed: PersistedRawCaptureManifest = {
      ...manifest,
      updatedAt: new Date().toISOString(),
      metadata: {
        ...manifest.metadata,
        uploadStatus: remoteSourceExists ? "uploaded" : "failed",
        processingStatus: "failed",
        processingUpdatedAt: new Date().toISOString(),
        deliveryStage: failure.retryable ? "paused" : "failed",
        attemptCount,
        nextRetryAt: retryDelayMs !== undefined
          ? new Date(Date.now() + retryDelayMs).toISOString()
          : undefined,
        lastHttpStatus: failure.status,
        lastErrorCode: failure.code,
        lastErrorClass: failure.errorClass,
        error: truncateForUi(failure.message, 300)
      }
    };
    await writeRawCaptureManifest(failed);
    return failed;
  }

  private ensureInterruptedCaptureRecovery(settings: UserSettings, allowRetry = true): Promise<void> {
    if (!this.journalRecoveryPromise) {
      if (this.journalRecoveryFailedSettings === settings &&
        (!allowRetry || Date.now() < this.journalRecoveryRetryAfter)) return Promise.resolve();
      this.journalRecoveryPromise = this.recoverInterruptedCaptureJournals(settings).then(() => {
        this.journalRecoveryFailedSettings = null;
        this.journalRecoveryRetryAfter = 0;
      }, (error) => {
        this.lastAssociationError = `RiftLite could not recover an interrupted Web Replay capture: ${
          truncateForUi(error instanceof Error ? error.message : String(error), 220)
        }`;
        // Keep transient recovery retryable, but never rescan the archive for
        // every incoming frame while a selected or staging volume is offline.
        // Status/diagnostics polls retry after 30s; changed settings retry now.
        this.journalRecoveryFailedSettings = settings;
        this.journalRecoveryRetryAfter = Date.now() + 30_000;
        this.journalRecoveryPromise = null;
      });
    }
    return this.journalRecoveryPromise;
  }

  private async recoverInterruptedCaptureJournals(settings: UserSettings): Promise<void> {
    let transientRecoveryFailure: Error | null = null;
    let retainedWarning = "";
    try {
      await this.classifyPreviouslyRecoveredCaptures(settings);
    } catch (error) {
      transientRecoveryFailure = error instanceof Error ? error : new Error(String(error));
    }
    const directories = new Set([
      this.activeJournalDirectory ? resolve(this.activeJournalDirectory) : await rawCaptureDirectory(settings),
      resolve(rawCaptureDirectoryPath(settings))
    ]);
    const journalPaths: string[] = [];
    for (const directory of directories) {
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") transientRecoveryFailure = error;
        return [];
      });
      journalPaths.push(...entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(RAW_CAPTURE_JOURNAL_SUFFIX))
        .map((entry) => join(directory, entry.name))
        .filter((journalPath) => !this.ownedJournalPaths.has(journalPath)));
    }
    if (!journalPaths.length) {
      if (transientRecoveryFailure) throw transientRecoveryFailure;
      if (retainedWarning) this.lastAssociationError = retainedWarning;
      return;
    }
    const existingCaptureSessionIds = new Set(
      (await readRawCaptureManifests(settings).catch((error) => {
        transientRecoveryFailure = error instanceof Error ? error : new Error(String(error));
        return [];
      })).map((manifest) => manifest.metadata.captureSessionId)
    );
    const recoveredJournals = await Promise.all(journalPaths.map(async (journalPath) => ({
      journalPath,
      journal: await this.readActiveCaptureJournal(journalPath)
    })));
    const groups = new Map<string, PersistedRawCaptureJournal[]>();
    for (const { journal } of recoveredJournals) {
      if (!journal) {
        retainedWarning = "RiftLite found an interrupted Web Replay journal, but it was incomplete or invalid and was left in place for diagnostics.";
        continue;
      }
      const group = groups.get(journal.session.captureSessionId) ?? [];
      group.push(journal);
      groups.set(journal.session.captureSessionId, group);
    }
    const candidates = new Map<string, PersistedRawCaptureJournal>();
    for (const [captureSessionId, group] of groups) {
      const longest = [...group].sort((left, right) =>
        right.session.frames.length - left.session.frames.length ||
        Number(left.session.provisional) - Number(right.session.provisional) ||
        right.session.sourceCaptureSessionIds.length - left.session.sourceCaptureSessionIds.length)[0];
      if (!group.every((entry) => rawCaptureJournalContains(longest.session, entry.session, true))) {
        retainedWarning = "RiftLite kept conflicting Web Replay recovery journals in place. No copy was overwritten or removed.";
        continue;
      }
      candidates.set(captureSessionId, longest);
    }
    const incorporatedJournalIds = new Set<string>();
    for (const journal of candidates.values()) {
      for (const sourceCaptureSessionId of journal.session.sourceCaptureSessionIds) {
        const source = candidates.get(sourceCaptureSessionId);
        if (source && sourceCaptureSessionId !== journal.session.captureSessionId &&
          rawCaptureJournalContains(journal.session, source.session, false)) {
          incorporatedJournalIds.add(sourceCaptureSessionId);
        }
      }
    }
    for (const journal of candidates.values()) {
      if (incorporatedJournalIds.has(journal.session.captureSessionId)) {
        // Do not discard a merged source until its containing capture has
        // actually reached a durable final raw file and manifest below.
        continue;
      }
      if (existingCaptureSessionIds.has(journal.session.captureSessionId)) {
        // A sidecar alone does not prove that it contains every journal frame.
        // Retain ambiguous crash leftovers instead of overwriting a published
        // capture or deleting the only complete recovery source.
        retainedWarning = "RiftLite kept an additional Web Replay journal alongside an existing saved capture for recovery checks.";
        continue;
      }
      const recoveredAt = Date.now();
      journal.session.boundaries.push({ at: journal.session.lastSeenAt, reason: "desktop-restart-recovery" });
      journal.session.diagnostics.push({
        ts: recoveredAt,
        severity: "warn",
        code: "recovered_after_unexpected_shutdown",
        message: RAW_CAPTURE_RECOVERY_WARNING
      });
      try {
        const recoveredAtIso = new Date(recoveredAt).toISOString();
        const manifest = await this.persistSession(journal.session, {
          platform: "atlas",
          title: "Recovered Atlas capture",
          completedAt: recoveredAtIso
        }, undefined, settings, { recoveredFromJournalAt: recoveredAtIso });
        existingCaptureSessionIds.add(manifest.metadata.captureSessionId);
        const incorporatedIds = journal.session.sourceCaptureSessionIds.filter((sourceId) => {
          const source = candidates.get(sourceId);
          return source && rawCaptureJournalContains(journal.session, source.session, false);
        });
        for (const id of [journal.session.captureSessionId, ...incorporatedIds]) {
          for (const copy of groups.get(id) ?? []) await unlink(copy.path).catch(() => undefined);
        }
      } catch (error) {
        transientRecoveryFailure = error instanceof Error ? error : new Error(String(error));
        this.lastAssociationError = `RiftLite kept an interrupted Web Replay journal for a later recovery attempt: ${
          truncateForUi(transientRecoveryFailure.message, 220)
        }`;
      }
    }
    if (transientRecoveryFailure) {
      throw transientRecoveryFailure;
    }
    this.lastAssociationError = retainedWarning;
  }

  private async classifyPreviouslyRecoveredCaptures(settings: UserSettings): Promise<void> {
    const attachedCaptureIds = new Set((await this.store.getReplays())
      .map((replay) => replay.rawCapture?.captureSessionId).filter(Boolean));
    const needsReview = (manifest: PersistedRawCaptureManifest) => (
      manifest.platform === "atlas" &&
      manifest.artifactEncoding === "json" &&
      Boolean(manifest.recoveredFromJournalAt) &&
      !manifest.recoveryDisposition &&
      manifest.requiresLocalReplayParent === false &&
      !manifest.localReplayId && !manifest.localMatchId &&
      !manifest.identity.localReplayId && !manifest.identity.localMatchId &&
      !attachedCaptureIds.has(manifest.metadata.captureSessionId) &&
      manifest.metadata.processingStatus !== "ready" &&
      !(manifest.metadata.uploadStatus === "disabled" && manifest.metadata.webReplayAutoUploadEligible !== true) &&
      (manifest.metadata.uploadStatus === "not-uploaded" || manifest.metadata.processingStatus === "failed")
    );
    for (const candidate of (await readRawCaptureManifests(settings)).filter(needsReview)) {
      await this.withCaptureTask(candidate.metadata.captureSessionId, async () => {
        const manifest = await readRawCaptureManifest(candidate.indexPath);
        if (!manifest || !needsReview(manifest) || manifest.localPath !== candidate.localPath) return;
        // A missing/unreadable source keeps its existing recovery actions. Only
        // a complete, recognized source may be removed from automatic delivery.
        const fileStat = await stat(manifest.localPath).catch(() => null);
        if (!fileStat?.isFile() || fileStat.size > RAW_CAPTURE_MAX_BYTES) return;
        const contents = await readFile(manifest.localPath, "utf8").catch(() => "");
        const payload = parseJsonObject(contents);
        if (readObject(payload?.capture)?.captureSessionId !== manifest.metadata.captureSessionId) return;
        const localDiagnostic = isAtlasConnectionOrLobbyCapture(payload);
        await writeRawCaptureManifest({
          ...manifest,
          updatedAt: new Date().toISOString(),
          recoveryDisposition: localDiagnostic ? "local-diagnostic" : "replay",
          metadata: localDiagnostic
            ? rawCaptureMetadataRemovedFromUploadQueue(manifest.metadata, "connection-or-lobby-only")
            : manifest.metadata
        });
      });
    }
  }

  private async readActiveCaptureJournal(journalPath: string): Promise<PersistedRawCaptureJournal | null> {
    const journalStat = await stat(journalPath).catch(() => null);
    if (!journalStat || !journalStat.isFile() || journalStat.size <= 0 || journalStat.size > RAW_CAPTURE_MAX_JOURNAL_BYTES) {
      return null;
    }
    const contents = await readFile(journalPath, "utf8").catch(() => "");
    let session: ActiveRawCaptureSession | null = null;
    for (const line of contents.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = parseRawCaptureJournalEntry(line);
      if (!entry) {
        // A process can stop between writing the final bytes of one JSONL row.
        // Earlier complete rows remain a valid recovery checkpoint.
        continue;
      }
      if (entry.kind === "checkpoint") {
        session = normalizeRecoveredRawCaptureSession(entry.session, entry.captureSessionId);
        continue;
      }
      if (session && session.captureSessionId !== entry.captureSessionId) {
        continue;
      }
      if (entry.kind === "loss") {
        if (session) {
          session.captureLoss = entry.loss;
          updateCaptureLossDiagnostic(session);
        }
        continue;
      }
      session = this.applyRecoveredJournalFrame(session, entry);
      if (entry.captureLoss) {
        session.captureLoss = entry.captureLoss;
        updateCaptureLossDiagnostic(session);
      }
    }
    if (!session?.frames.length) {
      return null;
    }
    updateCaptureLossDiagnostic(session);
    session.frames = session.frames.slice(0, RAW_CAPTURE_MAX_MESSAGES).map((frame, index) => ({
      ...frame,
      seq: index
    }));
    session.nextSeq = session.frames.length;
    session.byteSize = session.frames.reduce((total, frame) => total + Buffer.byteLength(frame.raw, "utf8"), 0);
    session.capped = session.capped ||
      session.frames.length >= RAW_CAPTURE_MAX_MESSAGES ||
      session.byteSize >= RAW_CAPTURE_MAX_BYTES;
    return { path: journalPath, session };
  }

  private applyRecoveredJournalFrame(
    current: ActiveRawCaptureSession | null,
    entry: RawCaptureJournalFrameEntry
  ): ActiveRawCaptureSession {
    const sourceFrame = entry.frame;
    const ts = sourceFrame.ts;
    const socketId = sourceFrame.socketId || "ws-1";
    const session = current ?? {
      captureSessionId: entry.captureSessionId,
      platform: "atlas",
      requestUrl: entry.requestUrl,
      frames: [],
      sockets: {},
      boundaries: [{ at: ts, reason: "session-start" }],
      diagnostics: [],
      nextSeq: 0,
      byteSize: 0,
      capped: false,
      firstSeenAt: ts,
      lastSeenAt: ts,
      roomCode: "",
      roomCodes: [],
      seriesId: "",
      matchId: "",
      matchIds: [],
      replayId: "",
      replayIds: [],
      sourceCaptureSessionIds: [],
      matchFormat: "",
      webReplayAutoUploadAccountUid: entry.consent.webReplayAutoUploadAccountUid,
      webReplayDiscordShareAccountUid: entry.consent.webReplayDiscordShareAccountUid,
      webReplayDiscordShareHubIds: [...entry.consent.webReplayDiscordShareHubIds],
      provisional: entry.consent.provisional,
      lastPhase: "",
      phases: [],
      games: [],
      keptCount: 0,
      droppedCount: 0,
      droppedBytes: 0,
      lastFrameType: "",
      lastError: ""
    };
    if (session.frames.length >= RAW_CAPTURE_MAX_MESSAGES || session.byteSize >= RAW_CAPTURE_MAX_BYTES) {
      session.capped = true;
      return session;
    }
    const details = extractRawCaptureDetails(sourceFrame.raw);
    if (
      details.roomCode &&
      session.roomCode &&
      !identityEquals(details.roomCode, session.roomCode) &&
      !session.roomCodes.some((roomCode) => identityEquals(roomCode, details.roomCode))
    ) {
      session.boundaries.push({
        at: ts,
        reason: `room-code-change:${session.roomCode}->${details.roomCode}`
      });
    }
    if (!session.sockets[socketId]) {
      session.sockets[socketId] = {
        socketId,
        url: entry.requestUrl,
        openedAt: ts,
        closedAt: null,
        close: { code: null, reason: "", wasClean: null }
      };
    }
    this.updateLifecycle(session, details, ts, session.nextSeq);
    const frame: RawCaptureFrame = {
      ...sourceFrame,
      seq: session.nextSeq,
      socketId,
      type: sourceFrame.type || details.type || null,
      drop: Boolean(sourceFrame.drop),
      dropReason: sourceFrame.dropReason || null
    };
    session.nextSeq += 1;
    session.frames.push(frame);
    const frameBytes = Buffer.byteLength(frame.raw, "utf8");
    session.byteSize += frameBytes;
    session.lastSeenAt = Math.max(session.lastSeenAt, ts);
    session.requestUrl = entry.requestUrl || session.requestUrl;
    session.roomCode = details.roomCode || session.roomCode;
    rememberRoomCode(session, details.roomCode);
    session.seriesId = details.seriesId || session.seriesId;
    session.matchId = details.matchId || session.matchId;
    rememberRawCaptureIdentity(session.matchIds, details.matchId);
    session.replayId = details.replayId || session.replayId;
    rememberRawCaptureIdentity(session.replayIds, details.replayId);
    rememberRawCaptureIdentity(session.sourceCaptureSessionIds, details.captureSessionId);
    session.matchFormat = details.matchFormat || session.matchFormat;
    session.webReplayAutoUploadAccountUid = entry.consent.webReplayAutoUploadAccountUid;
    session.webReplayDiscordShareAccountUid = entry.consent.webReplayDiscordShareAccountUid;
    session.webReplayDiscordShareHubIds = [...entry.consent.webReplayDiscordShareHubIds];
    session.provisional = entry.consent.provisional;
    session.lastPhase = details.phase || session.lastPhase;
    session.lastGameNumber = details.gameNumber ?? session.lastGameNumber;
    session.lastFrameType = details.type || session.lastFrameType;
    if (frame.drop) {
      session.droppedCount += 1;
      session.droppedBytes += frameBytes;
    } else {
      session.keptCount += 1;
    }
    return session;
  }

  private async checkpointActiveSession(
    session: ActiveRawCaptureSession,
    frame: RawCaptureFrame | null,
    settings: UserSettings
  ): Promise<void> {
    const captureSessionId = session.captureSessionId;
    try {
      let journalPath = this.journalPathsBySessionId.get(session.captureSessionId);
      const expectedJournalPath = join(
        this.activeJournalDirectory && !this.journalFallbackSessionIds.has(captureSessionId)
          ? this.activeJournalDirectory
          : rawCaptureDirectoryPath(settings),
        `${session.captureSessionId}${RAW_CAPTURE_JOURNAL_SUFFIX}`
      );
      if (journalPath && resolve(journalPath) !== resolve(expectedJournalPath)) {
        await this.closeSessionJournalHandle(session.captureSessionId);
        this.retainSessionJournal(captureSessionId, journalPath);
        journalPath = undefined;
        this.journalRewriteSessionIds.add(session.captureSessionId);
      }
      if (!journalPath) {
        journalPath = expectedJournalPath;
        await mkdir(dirname(journalPath), { recursive: true });
        this.journalPathsBySessionId.set(session.captureSessionId, journalPath);
      }
      this.ownedJournalPaths.add(journalPath);
      if (this.journalRewriteSessionIds.has(session.captureSessionId)) {
        await this.writeSessionJournalCheckpoint(session, journalPath);
        return;
      }
      const entry: RawCaptureJournalFrameEntry | RawCaptureJournalLossEntry = frame ? {
        schema: "riftlite-active-raw-capture-journal",
        version: 1,
        kind: "frame",
        captureSessionId: session.captureSessionId,
        requestUrl: session.requestUrl,
        frame,
        captureLoss: normalizedRawCaptureLoss(session.captureLoss),
        consent: {
          webReplayAutoUploadAccountUid: session.webReplayAutoUploadAccountUid,
          webReplayDiscordShareAccountUid: session.webReplayDiscordShareAccountUid,
          webReplayDiscordShareHubIds: [...session.webReplayDiscordShareHubIds],
          provisional: session.provisional
        }
      } : {
        schema: "riftlite-active-raw-capture-journal", version: 1, kind: "loss",
        captureSessionId, loss: session.captureLoss!
      };
      this.cancelSessionJournalHandleClose(session.captureSessionId);
      let journalHandle = this.journalHandlesBySessionId.get(session.captureSessionId);
      if (!journalHandle) {
        journalHandle = await open(journalPath, "a");
        this.journalHandlesBySessionId.set(session.captureSessionId, journalHandle);
      }
      await journalHandle.appendFile(`${JSON.stringify(entry)}\n`, "utf8");
      this.scheduleSessionJournalHandleClose(session.captureSessionId);
    } catch {
      await this.closeSessionJournalHandle(session.captureSessionId);
      // A failed append can leave a partial row. Rewrite all retained frames on
      // the next attempt rather than appending after it or losing this frame.
      this.journalRewriteSessionIds.add(captureSessionId);
      if (this.activeJournalDirectory && !this.journalFallbackSessionIds.has(captureSessionId)) {
        this.journalFallbackSessionIds.add(captureSessionId);
        const previousPath = this.journalPathsBySessionId.get(captureSessionId);
        if (previousPath) this.retainSessionJournal(captureSessionId, previousPath);
        this.journalPathsBySessionId.delete(captureSessionId);
        try {
          const fallbackPath = join(await rawCaptureDirectory(settings), `${captureSessionId}${RAW_CAPTURE_JOURNAL_SUFFIX}`);
          this.journalPathsBySessionId.set(captureSessionId, fallbackPath);
          this.ownedJournalPaths.add(fallbackPath);
          await this.writeSessionJournalCheckpoint(session, fallbackPath);
          return;
        } catch {
          // Retain both paths for recovery and retry a complete checkpoint next
          // frame. Failure of either disk must never discard in-memory capture.
        }
      }
      this.lastAssociationError = "RiftLite cannot save active Web Replay recovery data to disk. In-memory capture is continuing; keep RiftLite open until the replay is saved.";
      if (!session.diagnostics.some((diagnostic) => diagnostic.code === "active_journal_write_failed")) {
        session.diagnostics.push({
          ts: Date.now(),
          severity: "warn",
          code: "active_journal_write_failed",
          message: "RiftLite could not checkpoint this active Web Replay capture to disk. In-memory capture continued."
        });
      }
    }
  }

  private retainSessionJournal(captureSessionId: string, path: string): void {
    const paths = this.retiredJournalPathsBySessionId.get(captureSessionId) ?? new Set<string>();
    paths.add(path);
    this.retiredJournalPathsBySessionId.set(captureSessionId, paths);
    this.ownedJournalPaths.add(path);
  }

  private async writeSessionJournalCheckpoint(session: ActiveRawCaptureSession, journalPath: string): Promise<void> {
    await this.closeSessionJournalHandle(session.captureSessionId);
    const checkpoint: RawCaptureJournalCheckpointEntry = {
      schema: "riftlite-active-raw-capture-journal", version: 1, kind: "checkpoint",
      captureSessionId: session.captureSessionId, session
    };
    await writeUtf8FileAtomically(journalPath, `${JSON.stringify(checkpoint)}\n`);
    this.journalRewriteSessionIds.delete(session.captureSessionId);
    if (this.journalFallbackSessionIds.has(session.captureSessionId)) {
      this.lastAssociationError = "The local replay staging folder is unavailable. Active Web Replay recovery is using your selected replay folder for this game.";
      if (!session.diagnostics.some(diagnostic => diagnostic.code === "active_journal_staging_fallback")) {
        session.diagnostics.push({ ts: Date.now(), severity: "warn", code: "active_journal_staging_fallback",
          message: this.lastAssociationError });
      }
    }
    // Retired/merged journals remain recoverable until the final raw file AND
    // its manifest have both been written successfully.
    for (const path of this.retiredJournalPathsBySessionId.get(session.captureSessionId) ?? []) {
      for (const [otherId, otherPath] of this.journalPathsBySessionId) {
        if (otherId !== session.captureSessionId && otherPath === path) {
          await this.closeSessionJournalHandle(otherId);
        }
      }
    }
  }

  private async discardSessionJournal(captureSessionId: string): Promise<void> {
    const journalPath = this.journalPathsBySessionId.get(captureSessionId);
    const paths = new Set(this.retiredJournalPathsBySessionId.get(captureSessionId));
    if (journalPath) paths.add(journalPath);
    await this.closeSessionJournalHandle(captureSessionId);
    this.journalPathsBySessionId.delete(captureSessionId);
    this.journalRewriteSessionIds.delete(captureSessionId);
    this.retiredJournalPathsBySessionId.delete(captureSessionId);
    this.journalFallbackSessionIds.delete(captureSessionId);
    for (const path of paths) {
      for (const [otherId, otherPath] of this.journalPathsBySessionId) {
        if (otherPath === path) {
          await this.closeSessionJournalHandle(otherId);
          this.journalPathsBySessionId.delete(otherId);
        }
      }
      this.ownedJournalPaths.delete(path);
      await unlink(path).catch(() => undefined);
    }
  }

  private async closeSessionJournalHandle(captureSessionId: string): Promise<void> {
    this.cancelSessionJournalHandleClose(captureSessionId);
    const journalHandle = this.journalHandlesBySessionId.get(captureSessionId);
    this.journalHandlesBySessionId.delete(captureSessionId);
    await journalHandle?.close().catch(() => undefined);
  }

  private scheduleSessionJournalHandleClose(captureSessionId: string): void {
    this.cancelSessionJournalHandleClose(captureSessionId);
    const timer = setTimeout(() => {
      this.journalHandleCloseTimers.delete(captureSessionId);
      void this.closeSessionJournalHandle(captureSessionId);
    }, RAW_CAPTURE_JOURNAL_HANDLE_IDLE_MS);
    timer.unref?.();
    this.journalHandleCloseTimers.set(captureSessionId, timer);
  }

  private cancelSessionJournalHandleClose(captureSessionId: string): void {
    const timer = this.journalHandleCloseTimers.get(captureSessionId);
    if (timer) clearTimeout(timer);
    this.journalHandleCloseTimers.delete(captureSessionId);
  }

  private currentSession(): ActiveRawCaptureSession | null {
    return Array.from(this.sessions.values()).reduce<ActiveRawCaptureSession | null>((latest, session) => (
      !latest || session.lastSeenAt >= latest.lastSeenAt ? session : latest
    ), null);
  }

  private removeSession(captureSessionId: string): void {
    this.forgetSessionInMemory(captureSessionId);
    void this.discardSessionJournal(captureSessionId);
  }

  private forgetSessionInMemory(captureSessionId: string): void {
    this.sessions.delete(captureSessionId);
    for (const [key, routedSessionId] of this.sessionIdByTransport) {
      if (routedSessionId === captureSessionId) {
        this.sessionIdByTransport.delete(key);
      }
    }
    this.pruneUnassociatedIngressLosses();
  }

  private clearSessions(): void {
    if (this.ingressLossTimer) clearTimeout(this.ingressLossTimer);
    this.ingressLossTimer = undefined;
    this.pendingIngressLosses.clear();
    this.unassociatedIngressLosses.clear();
    this.sessions.clear();
    this.sessionIdByTransport.clear();
  }

  private async clearSessionsAndJournals(): Promise<void> {
    const captureSessionIds = [...this.sessions.keys()];
    this.clearSessions();
    await Promise.all(captureSessionIds.map((captureSessionId) => this.discardSessionJournal(captureSessionId)));
    this.journalRewriteSessionIds.clear();
    this.retiredJournalPathsBySessionId.clear();
    this.journalFallbackSessionIds.clear();
  }

  private async drainPendingFrames(): Promise<void> {
    // Frame ingress is fire-and-forget in the Electron IPC bridge. Follow the
    // tail until it stops changing so match finalization cannot overtake an
    // earlier frame that was still waiting on the async settings lookup.
    while (true) {
      this.flushPendingIngressLosses();
      const tail = this.appendFrameTail;
      await tail;
      if (tail === this.appendFrameTail && !this.pendingIngressLosses.size) {
        return;
      }
    }
  }

  private withIdleCaptureTask(captureSessionId: string, operation: () => Promise<void>): Promise<void> {
    // Recheck the renderer snapshot before taking the lock, including queued delivery work.
    if (this.captureTaskTails.has(captureSessionId)) {
      throw new Error("This Web Replay is busy. Try again once its current delivery finishes.");
    }
    return this.withCaptureTask(captureSessionId, operation);
  }

  private async withCaptureTask<T>(captureSessionId: string, operation: () => Promise<T>): Promise<T> {
    const key = normalizeDiagnosticCaptureSessionId(captureSessionId);
    const previous = this.captureTaskTails.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.captureTaskTails.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.captureTaskTails.get(key) === tail) {
        this.captureTaskTails.delete(key);
      }
    }
  }

  private buildPayload(
    session: ActiveRawCaptureSession,
    match?: RawCaptureMatchSummary
  ): RawCapturePayload {
    const messages = session.frames.map((frame, index) => ({
      ...frame,
      seq: index,
      socketId: frame.socketId || null,
      type: frame.type || null,
      drop: Boolean(frame.drop),
      dropReason: frame.dropReason || null
    }));
    return {
      schema: "riftreplay-raw-capture",
      version: 1,
      exportedAt: new Date().toISOString(),
      capture: {
        captureSessionId: session.captureSessionId,
        ...(session.captureLoss ? { loss: normalizedRawCaptureLoss(session.captureLoss) } : {}),
        ...(match ? { match } : {}),
        identity: {
          roomCode: session.roomCodes[0] || session.roomCode || null,
          roomCodes: session.roomCodes.slice(),
          seriesId: session.seriesId || null,
          matchId: session.matchId || null,
          matchIds: session.matchIds.slice(),
          replayId: session.replayId || null,
          replayIds: session.replayIds.slice(),
          firstSeenAt: session.firstSeenAt,
          lastSeenAt: session.lastSeenAt
        },
        lifecycle: {
          lastPhase: session.lastPhase || null,
          lastGameNumber: typeof session.lastGameNumber === "number" ? session.lastGameNumber : null,
          boundaries: session.boundaries.slice(),
          phases: session.phases.map(clonePhaseSegment),
          games: session.games.map((game) => ({
            ...game,
            roomCodes: game.roomCodes.slice(),
            matchIds: game.matchIds.slice(),
            source: { ...game.source },
            phases: game.phases.map(clonePhaseSegment)
          }))
        }
      },
      script: { name: "RiftLite Raw Capture", version: appVersion() },
      browser: { userAgent: `RiftLite/${appVersion()} Electron` },
      sockets: Object.values(session.sockets),
      filter: buildFilterStats(messages),
      messages,
      diagnostics: session.diagnostics
    };
  }

  private updateLifecycle(
    session: ActiveRawCaptureSession,
    details: RawCaptureFrameDetails,
    ts: number,
    sourceSeq: number
  ): void {
    const previousGameNumber = session.lastGameNumber;
    const gameNumber = details.gameNumber ?? previousGameNumber;
    const previousGame = session.games.at(-1);
    let activeGame = previousGame;
    if (typeof gameNumber === "number") {
      if (!activeGame || activeGame.gameNumber !== gameNumber) {
        activeGame = {
          gameNumber,
          startedAt: ts,
          endedAt: ts,
          roomCodes: [],
          matchIds: [],
          source: { fromSeq: sourceSeq, toSeq: sourceSeq },
          phases: []
        };
        session.games.push(activeGame);
      } else {
        activeGame.endedAt = ts;
        activeGame.source.toSeq = sourceSeq;
      }
      rememberRawCaptureIdentity(activeGame.roomCodes, details.roomCode);
      rememberRawCaptureIdentity(activeGame.matchIds, details.matchId);
    }

    const exactPhase = details.type === "room_shell_leave" ? "lobby" : details.phase;
    const extendPhase = (phases: RawCapturePhaseSegment[]) => {
      const current = phases.at(-1);
      if (!exactPhase) {
        if (current) {
          current.endedAt = ts;
          current.source.toSeq = sourceSeq;
        }
        return;
      }
      if (current && current.phase === exactPhase && current.gameNumber === (gameNumber ?? null)) {
        current.endedAt = ts;
        current.source.toSeq = sourceSeq;
        if (!current.roomCode && details.roomCode) {
          current.roomCode = details.roomCode;
        }
        return;
      }
      phases.push({
        phase: exactPhase,
        normalizedPhase: normalizeAtlasReplayPhase(exactPhase),
        gameNumber: gameNumber ?? null,
        roomCode: details.roomCode || null,
        startedAt: ts,
        endedAt: ts,
        source: { fromSeq: sourceSeq, toSeq: sourceSeq }
      });
    };
    extendPhase(session.phases);
    if (activeGame) {
      extendPhase(activeGame.phases);
    }

    if (details.type === "room_shell_leave") {
      session.boundaries.push({ at: ts, reason: "end-of-match" });
      session.lastPhase = "lobby";
      return;
    }
    if (details.type !== "room_shell_sync") {
      return;
    }
    if (session.lastPhase === "in_game" && details.phase === "lobby") {
      session.boundaries.push({ at: ts, reason: "end-of-match" });
    }
    if (
      typeof details.gameNumber === "number" &&
      typeof previousGameNumber === "number" &&
      details.gameNumber > previousGameNumber
    ) {
      session.boundaries.push({ at: ts, reason: "game-boundary" });
    }
    if (details.phase) {
      session.lastPhase = details.phase;
    }
  }

  private async saveUploadFailure(
    replay: ReplayRecord,
    error: string,
    uploadStatus: RawCaptureReplayMetadata["uploadStatus"],
    attemptedAt = new Date().toISOString()
  ): Promise<ReplayRecord> {
    return this.saveReplayRawCapture(replay, {
      ...replay.rawCapture!,
      uploadStatus,
      processingStatus: "failed",
      lastUploadAttemptAt: attemptedAt,
      processingUpdatedAt: new Date().toISOString(),
      error: truncateForUi(error, 300)
    });
  }

  private async saveReplayRawCapture(
    replay: ReplayRecord,
    rawCapture: RawCaptureReplayMetadata,
    options: { notifyPublished?: boolean } = {}
  ): Promise<ReplayRecord> {
    const updated = await this.store.updateActiveReplay(replay.id, (current) => ({
      ...current,
      rawCapture: mergeRawCaptureReplayMetadata(current.rawCapture, replay.rawCapture, rawCapture)
    }));
    const saved = updated ?? await this.store.saveReplayIfMatchActive({ ...replay, rawCapture });
    if (!saved) {
      throw new Error("Replay was removed while its Web Replay data was being saved.");
    }
    try {
      await this.replayUpdatedHandler(saved);
    } catch {
      // Renderer delivery is best effort; persisted replay state remains authoritative.
    }
    if (
      options.notifyPublished !== false &&
      !saved.deletedAt &&
      saved.rawCapture?.provider === "riftlite-v2" &&
      saved.rawCapture.uploadStatus === "uploaded" &&
      saved.rawCapture.uploadId
    ) {
      await Promise.resolve(
        this.webReplayPublishedHandler(
          saved.matchId,
          saved.rawCapture.uploadId,
          saved.rawCapture.webReplayAutoUploadAccountUid || ""
        )
      ).catch(() => undefined);
    }
    return saved;
  }

  private async publishManifestWithoutReplay(manifest: PersistedRawCaptureManifest): Promise<void> {
    const localReplayId = manifest.localReplayId || manifest.identity.localReplayId || "";
    const localMatchId = manifest.localMatchId || manifest.identity.localMatchId || "";
    const replayId = manifest.metadata.uploadId || "";
    if (!localMatchId || !replayId || manifest.metadata.uploadStatus !== "uploaded") {
      return;
    }
    if (!await this.hasActiveManifestParent(manifest)) {
      return;
    }
    const replays = await this.store.getReplays();
    const linkedReplay = replays.find((candidate) => (
      (localReplayId && candidate.id === localReplayId) ||
      candidate.matchId === localMatchId
    ));
    if (linkedReplay) {
      await this.saveReplayRawCapture(linkedReplay, manifest.metadata);
      return;
    }
    const match = (await this.store.getMatches()).find((candidate) => candidate.id === localMatchId);
    if (!match || match.deletedAt) {
      return;
    }
    if (!await this.hasActiveManifestParent(manifest)) {
      return;
    }
    await Promise.resolve(this.webReplayPublishedHandler(
      localMatchId,
      replayId,
      manifest.metadata.webReplayAutoUploadAccountUid || ""
    )).catch(() => undefined);
  }

  private async loadReplay(replayId: string): Promise<ReplayRecord | null> {
    const replays = await this.store.getReplays();
    return replays.find((item) => item.id === replayId) ?? null;
  }

  private hasActiveManifestParent(manifest: PersistedRawCaptureManifest): Promise<boolean> {
    const localMatchId = manifest.localMatchId || manifest.identity.localMatchId;
    if (isParentlessRecoveredManifest(manifest)) {
      // Crash-recovered journals can predate the local match row. Their
      // capture-time account consent remains authoritative, and the upload
      // centre provides the explicit Keep local only removal action.
      return Promise.resolve(true);
    }
    return this.store.hasActiveRawCaptureParent(
      manifest.requiresLocalReplayParent === false
        ? undefined
        : manifest.localReplayId || manifest.identity.localReplayId,
      localMatchId
    );
  }

  private async assertActiveManifestParent(manifest: PersistedRawCaptureManifest): Promise<void> {
    if (!await this.hasActiveManifestParent(manifest)) {
      throw new RawCaptureParentInactiveError();
    }
  }

  private async discordActiveDeckForManifest(
    manifest: PersistedRawCaptureManifest
  ): Promise<RawCaptureDiscordActiveDeck | undefined> {
    const localReplayId = manifest.localReplayId || manifest.identity.localReplayId;
    const replay = localReplayId ? await this.loadReplay(localReplayId) : null;
    let match = replay?.matchSnapshot;
    const localMatchId = manifest.localMatchId || manifest.identity.localMatchId;
    if (!match && localMatchId) {
      const matches = await this.store.getMatches();
      match = matches.find((candidate) => candidate.id === localMatchId);
    }
    return rawCaptureDiscordActiveDeckFromMatch(match);
  }
}

function clonePhaseSegment(segment: RawCapturePhaseSegment): RawCapturePhaseSegment {
  return { ...segment, source: { ...segment.source } };
}

function rawCapturePersistedFinishIdentity(
  identity: RawCaptureFinishIdentity
): RawCaptureFinishIdentity {
  const persisted = { ...identity };
  delete persisted.match;
  delete persisted.atlasHistoryMarkers;
  return persisted;
}

export function rawCaptureMatchSummaryFromDraft(
  match: ReplayRecord["matchSnapshot"] | undefined
): RawCaptureMatchSummary | undefined {
  if (!match) {
    return undefined;
  }
  const games = (Array.isArray(match.games) ? match.games : [])
    .map((game, index) => {
      const gameNumber = normalizedRawCaptureWholeNumber(game?.gameNumber, 1, 3) ?? index + 1;
      const perspectivePoints = normalizedRawCaptureWholeNumber(game?.myPoints, 0, 99);
      const opponentPoints = normalizedRawCaptureWholeNumber(game?.oppPoints, 0, 99);
      return {
        gameNumber,
        result: rawCaptureMatchResult(game?.result),
        ...(perspectivePoints === undefined ? {} : { perspectivePoints }),
        ...(opponentPoints === undefined ? {} : { opponentPoints })
      };
    })
    .slice(0, 3);
  const format = match.format === "Bo3" || (match.format === "Auto" && games.length > 1) ? "bo3" : "bo1";
  return {
    format,
    result: rawCaptureMatchResult(match.result),
    score: rawCaptureMatchScore(match.score, games, format),
    games
  };
}

export function rawCaptureDiscordActiveDeckFromMatch(
  match: ReplayRecord["matchSnapshot"] | undefined
): RawCaptureDiscordActiveDeck | undefined {
  if (!match?.deckSnapshotJson?.trim()) return undefined;
  const snapshot = parseJsonObject(match.deckSnapshotJson);
  if (!snapshot) return undefined;
  const legendEntry = readObject(snapshot.legend_entry) ?? readObject(snapshot.legendEntry);
  const rawDeckLegend = [snapshot.legend, snapshot.legend_key, snapshot.legendKey, legendEntry?.name]
    .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
  const capturedLegend = canonicalLegendName(match.myChampion);
  const deckLegend = canonicalLegendName(rawDeckLegend);
  const sourceUrl = rawCaptureVerifiedPiltoverDeckUrl(match.deckSourceUrl);
  if (!capturedLegend || !deckLegend || capturedLegend !== deckLegend || !sourceUrl) return undefined;
  const snapshotTitle = typeof snapshot.title === "string" ? snapshot.title : "";
  const title = (match.deckName || snapshotTitle).replace(/\s+/g, " ").trim().slice(0, 120);
  return {
    ...(title ? { title } : {}),
    legend: deckLegend,
    sourceUrl
  };
}

function rawCaptureVerifiedPiltoverDeckUrl(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^https:\/\//i.test(raw) || raw.length > 500) return "";
  const id = piltoverDeckId(raw);
  return id ? piltoverDeckUrl(id) : "";
}

function rawCaptureMatchResult(value: unknown): RawCaptureMatchResult {
  const result = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (result === "win" || result === "loss" || result === "draw") {
    return result;
  }
  return "incomplete";
}

function rawCaptureMatchScore(
  value: unknown,
  games: RawCaptureMatchSummary["games"],
  format: RawCaptureMatchSummary["format"]
): RawCaptureMatchSummary["score"] {
  const maximumWins = format === "bo3" ? 2 : 1;
  const scoreMatch = typeof value === "string"
    ? value.trim().match(/^(\d+)\s*[-:\u2013]\s*(\d+)$/)
    : null;
  const perspective = normalizedRawCaptureWholeNumber(scoreMatch?.[1], 0, maximumWins);
  const opponent = normalizedRawCaptureWholeNumber(scoreMatch?.[2], 0, maximumWins);
  if (perspective !== undefined && opponent !== undefined) {
    return { perspective, opponent };
  }
  return {
    perspective: Math.min(maximumWins, games.filter((game) => game.result === "win").length),
    opponent: Math.min(maximumWins, games.filter((game) => game.result === "loss").length)
  };
}

function normalizedRawCaptureWholeNumber(
  value: unknown,
  minimum: number,
  maximum: number
): number | undefined {
  const number = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(number) && number >= minimum && number <= maximum
    ? number
    : undefined;
}

function shiftPhaseSegment(segment: RawCapturePhaseSegment, offset: number): RawCapturePhaseSegment {
  return {
    ...clonePhaseSegment(segment),
    source: {
      fromSeq: segment.source.fromSeq + offset,
      toSeq: segment.source.toSeq + offset
    }
  };
}

function shiftGameSegment(segment: RawCaptureGameSegment, offset: number): RawCaptureGameSegment {
  return {
    ...segment,
    roomCodes: segment.roomCodes.slice(),
    matchIds: segment.matchIds.slice(),
    source: {
      fromSeq: segment.source.fromSeq + offset,
      toSeq: segment.source.toSeq + offset
    },
    phases: segment.phases.map((phase) => shiftPhaseSegment(phase, offset))
  };
}

function mergeRawCaptureSocket(
  current: RawCaptureSocket | undefined,
  incoming: RawCaptureSocket
): RawCaptureSocket {
  if (!current) {
    return {
      ...incoming,
      close: { ...incoming.close }
    };
  }
  const openedAt = [current.openedAt, incoming.openedAt]
    .filter((value): value is number => typeof value === "number")
    .sort((left, right) => left - right)[0] ?? null;
  const closedAt = [current.closedAt, incoming.closedAt]
    .filter((value): value is number => typeof value === "number")
    .sort((left, right) => right - left)[0] ?? null;
  return {
    socketId: current.socketId,
    url: incoming.url || current.url,
    openedAt,
    closedAt,
    close: incoming.closedAt !== null ? { ...incoming.close } : { ...current.close }
  };
}

function normalizeAtlasReplayPhase(value: string): string {
  const phase = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (/sideboard/.test(phase)) return "sideboarding";
  if (/mulligan/.test(phase)) return "mulligan";
  if (/battlefield/.test(phase)) return "battlefield";
  if (/initiative|roll/.test(phase)) return "initiative";
  if (/matchup|versus|opponent/.test(phase)) return "matchup";
  if (/result|complete|game_end|finished/.test(phase)) return "game_end";
  if (/in_game|playing|gameplay|active/.test(phase)) return "in_game";
  if (/lobby|room|waiting/.test(phase)) return "lobby";
  if (/setup|pregame|pre_game/.test(phase)) return "setup";
  return phase || "unknown";
}

async function writeRawCaptureManifest(manifest: PersistedRawCaptureManifest): Promise<void> {
  await writeUtf8FileAtomically(manifest.indexPath, JSON.stringify(manifest));
}

function parseRawCaptureJournalEntry(line: string): RawCaptureJournalEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  const object = readObject(parsed);
  const captureSessionId = boundedJournalString(object?.captureSessionId, 128);
  if (
    object?.schema !== "riftlite-active-raw-capture-journal" ||
    object.version !== 1 ||
    !captureSessionId
  ) {
    return null;
  }
  if (object.kind === "checkpoint") {
    const session = readObject(object.session);
    return session ? {
      schema: "riftlite-active-raw-capture-journal",
      version: 1,
      kind: "checkpoint",
      captureSessionId,
      session: session as unknown as ActiveRawCaptureSession
    } : null;
  }
  if (object.kind !== "frame") {
    const loss = object.kind === "loss" ? normalizedRawCaptureLoss(object.loss) : undefined;
    return loss ? { schema: "riftlite-active-raw-capture-journal", version: 1, kind: "loss", captureSessionId, loss } : null;
  }
  const frame = normalizeRawCaptureJournalFrame(object.frame);
  const consent = readObject(object.consent);
  if (!frame || !consent) {
    return null;
  }
  return {
    schema: "riftlite-active-raw-capture-journal",
    version: 1,
    kind: "frame",
    captureSessionId,
    requestUrl: boundedJournalString(object.requestUrl, 4096),
    frame,
    captureLoss: normalizedRawCaptureLoss(object.captureLoss),
    consent: {
      webReplayAutoUploadAccountUid: boundedJournalString(consent.webReplayAutoUploadAccountUid, 256),
      webReplayDiscordShareAccountUid: boundedJournalString(consent.webReplayDiscordShareAccountUid, 256),
      webReplayDiscordShareHubIds: normalizedJournalStrings(consent.webReplayDiscordShareHubIds, 10, 256),
      provisional: consent.provisional === true
    }
  };
}

function normalizeRawCaptureJournalFrame(value: unknown): RawCaptureFrame | null {
  const object = readObject(value);
  if (
    !object ||
    (object.dir !== "in" && object.dir !== "out") ||
    typeof object.raw !== "string" ||
    Buffer.byteLength(object.raw, "utf8") > 1_500_000 ||
    !Number.isFinite(Number(object.ts)) ||
    Math.abs(Number(object.ts)) > RAW_CAPTURE_MAX_DATE_MS
  ) {
    return null;
  }
  return {
    seq: Number.isFinite(Number(object.seq)) ? Math.max(0, Math.trunc(Number(object.seq))) : 0,
    ts: Number(object.ts),
    dir: object.dir,
    socketId: boundedJournalString(object.socketId, 256) || null,
    type: boundedJournalString(object.type, 256) || null,
    raw: object.raw,
    drop: object.drop === true,
    dropReason: boundedJournalString(object.dropReason, 256) || null
  };
}

function normalizeRecoveredRawCaptureSession(
  value: unknown,
  expectedCaptureSessionId: string
): ActiveRawCaptureSession | null {
  const object = readObject(value);
  const captureSessionId = boundedJournalString(object?.captureSessionId, 128);
  if (!object || object.platform !== "atlas" || captureSessionId !== expectedCaptureSessionId) {
    return null;
  }
  const sourceFrames = Array.isArray(object.frames) ? object.frames.slice(0, RAW_CAPTURE_MAX_MESSAGES) : [];
  const frames: RawCaptureFrame[] = [];
  let byteSize = 0;
  for (const sourceFrame of sourceFrames) {
    const frame = normalizeRawCaptureJournalFrame(sourceFrame);
    if (!frame) return null;
    const frameBytes = Buffer.byteLength(frame.raw, "utf8");
    if (byteSize + frameBytes > RAW_CAPTURE_MAX_BYTES) break;
    frames.push({ ...frame, seq: frames.length });
    byteSize += frameBytes;
  }
  if (!frames.length) {
    return null;
  }
  const firstSeenAt = normalizedJournalTimestamp(object.firstSeenAt, frames[0].ts);
  const lastSeenAt = normalizedJournalTimestamp(object.lastSeenAt, frames.at(-1)?.ts ?? firstSeenAt);
  const sockets: Record<string, RawCaptureSocket> = {};
  for (const [key, candidate] of Object.entries(readObject(object.sockets) ?? {})) {
    const socket = readObject(candidate);
    const socketId = boundedJournalString(socket?.socketId, 256) || boundedJournalString(key, 256);
    if (!socket || !socketId) continue;
    const close = readObject(socket.close);
    sockets[socketId] = {
      socketId,
      url: boundedJournalString(socket.url, 4096),
      openedAt: normalizedNullableJournalTimestamp(socket.openedAt),
      closedAt: normalizedNullableJournalTimestamp(socket.closedAt),
      close: {
        code: Number.isFinite(Number(close?.code)) ? Math.trunc(Number(close?.code)) : null,
        reason: boundedJournalString(close?.reason, 512),
        wasClean: typeof close?.wasClean === "boolean" ? close.wasClean : null
      }
    };
  }
  const phases = normalizedRecoveredPhaseSegments(object.phases);
  const games = normalizedRecoveredGameSegments(object.games);
  const boundaries = (Array.isArray(object.boundaries) ? object.boundaries : [])
    .map((value) => {
      const boundary = readObject(value);
      const reason = boundedJournalString(boundary?.reason, 512);
      return boundary && reason
        ? { at: normalizedJournalTimestamp(boundary.at, firstSeenAt), reason }
        : null;
    })
    .filter((value): value is { at: number; reason: string } => Boolean(value));
  const diagnostics = (Array.isArray(object.diagnostics) ? object.diagnostics : [])
    .slice(-200)
    .map((value): RawCaptureDiagnostic | null => {
      const diagnostic = readObject(value);
      const severity = diagnostic?.severity;
      const code = boundedJournalString(diagnostic?.code, 256);
      const message = boundedJournalString(diagnostic?.message, 1000);
      return diagnostic && (severity === "info" || severity === "warn" || severity === "error") && code && message
        ? {
            ts: normalizedJournalTimestamp(diagnostic.ts, lastSeenAt),
            severity,
            code,
            message,
            context: readObject(diagnostic.context)
          }
        : null;
    })
    .filter((value): value is RawCaptureDiagnostic => value !== null);
  const droppedCount = frames.filter((frame) => frame.drop).length;
  const droppedBytes = frames.reduce((total, frame) => total + (frame.drop ? Buffer.byteLength(frame.raw, "utf8") : 0), 0);
  return {
    captureSessionId,
    platform: "atlas",
    requestUrl: boundedJournalString(object.requestUrl, 4096),
    frames,
    sockets,
    boundaries: boundaries.length ? boundaries : [{ at: firstSeenAt, reason: "session-start" }],
    diagnostics,
    captureLoss: normalizedRawCaptureLoss(object.captureLoss),
    nextSeq: frames.length,
    byteSize,
    capped: object.capped === true || frames.length >= RAW_CAPTURE_MAX_MESSAGES || byteSize >= RAW_CAPTURE_MAX_BYTES,
    firstSeenAt,
    lastSeenAt,
    roomCode: boundedJournalString(object.roomCode, 512),
    roomCodes: normalizedJournalStrings(object.roomCodes, 32, 512),
    seriesId: boundedJournalString(object.seriesId, 512),
    matchId: boundedJournalString(object.matchId, 512),
    matchIds: normalizedJournalStrings(object.matchIds, 64, 512),
    replayId: boundedJournalString(object.replayId, 512),
    replayIds: normalizedJournalStrings(object.replayIds, 64, 512),
    sourceCaptureSessionIds: normalizedJournalStrings(object.sourceCaptureSessionIds, 64, 512),
    matchFormat: boundedJournalString(object.matchFormat, 64),
    webReplayAutoUploadAccountUid: boundedJournalString(object.webReplayAutoUploadAccountUid, 256),
    webReplayDiscordShareAccountUid: boundedJournalString(object.webReplayDiscordShareAccountUid, 256),
    webReplayDiscordShareHubIds: normalizedJournalStrings(object.webReplayDiscordShareHubIds, 10, 256),
    provisional: object.provisional === true,
    continuationSessionId: boundedJournalString(object.continuationSessionId, 128) || undefined,
    lastPhase: boundedJournalString(object.lastPhase, 256),
    lastGameNumber: Number.isFinite(Number(object.lastGameNumber)) ? Math.trunc(Number(object.lastGameNumber)) : undefined,
    phases,
    games,
    keptCount: frames.length - droppedCount,
    droppedCount,
    droppedBytes,
    lastFrameType: boundedJournalString(object.lastFrameType, 256),
    lastError: boundedJournalString(object.lastError, 1000)
  };
}

function normalizedRecoveredPhaseSegments(value: unknown): RawCapturePhaseSegment[] {
  return (Array.isArray(value) ? value : []).slice(-500).map((candidate) => {
    const phase = readObject(candidate);
    const source = readObject(phase?.source);
    if (!phase || !source) return null;
    const exactPhase = boundedJournalString(phase.phase, 256);
    if (!exactPhase) return null;
    return {
      phase: exactPhase,
      normalizedPhase: boundedJournalString(phase.normalizedPhase, 256) || normalizeAtlasReplayPhase(exactPhase),
      gameNumber: Number.isFinite(Number(phase.gameNumber)) ? Math.trunc(Number(phase.gameNumber)) : null,
      roomCode: boundedJournalString(phase.roomCode, 512) || null,
      startedAt: normalizedJournalTimestamp(phase.startedAt, 0),
      endedAt: normalizedJournalTimestamp(phase.endedAt, 0),
      source: {
        fromSeq: Math.max(0, Math.trunc(Number(source.fromSeq) || 0)),
        toSeq: Math.max(0, Math.trunc(Number(source.toSeq) || 0))
      }
    } satisfies RawCapturePhaseSegment;
  }).filter((candidate): candidate is RawCapturePhaseSegment => Boolean(candidate));
}

function normalizedRecoveredGameSegments(value: unknown): RawCaptureGameSegment[] {
  return (Array.isArray(value) ? value : []).slice(-100).map((candidate) => {
    const game = readObject(candidate);
    const source = readObject(game?.source);
    if (!game || !source || !Number.isFinite(Number(game.gameNumber))) return null;
    return {
      gameNumber: Math.trunc(Number(game.gameNumber)),
      startedAt: normalizedJournalTimestamp(game.startedAt, 0),
      endedAt: normalizedJournalTimestamp(game.endedAt, 0),
      roomCodes: normalizedJournalStrings(game.roomCodes, 32, 512),
      matchIds: normalizedJournalStrings(game.matchIds, 64, 512),
      source: {
        fromSeq: Math.max(0, Math.trunc(Number(source.fromSeq) || 0)),
        toSeq: Math.max(0, Math.trunc(Number(source.toSeq) || 0))
      },
      phases: normalizedRecoveredPhaseSegments(game.phases)
    } satisfies RawCaptureGameSegment;
  }).filter((candidate): candidate is RawCaptureGameSegment => Boolean(candidate));
}

function normalizedJournalStrings(value: unknown, limit: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map((item) => boundedJournalString(item, maxLength)).filter(Boolean))).slice(0, limit);
}

function boundedJournalString(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function normalizedJournalTimestamp(value: unknown, fallback: number): number {
  const candidate = Number(value);
  return Number.isFinite(candidate) && Math.abs(candidate) <= RAW_CAPTURE_MAX_DATE_MS ? candidate : fallback;
}

function normalizedNullableJournalTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const candidate = Number(value);
  return Number.isFinite(candidate) && Math.abs(candidate) <= RAW_CAPTURE_MAX_DATE_MS ? candidate : null;
}

async function validatePreparedTcgaCapture(
  compressed: Buffer,
  prepared: PreparedTcgaWebReplayCapture
): Promise<void> {
  if (!compressed.length || compressed.length > RIFTLITE_REPLAY_V2_MAX_GZIP_BYTES) {
    throw new Error(`Prepared TCGA Web Replay exceeds the ${RIFTLITE_REPLAY_V2_MAX_GZIP_BYTES / (1024 * 1024)} MiB upload limit.`);
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = parseJsonObject((await gunzipAsync(compressed, {
      maxOutputLength: RIFTLITE_REPLAY_V2_MAX_EXPANDED_BYTES
    })).toString("utf8"));
  } catch {
    throw new Error("Prepared TCGA Web Replay is not a valid bounded gzip JSON artifact.");
  }
  const capture = readObject(parsed?.capture);
  const identity = readObject(capture?.identity);
  const source = readObject(capture?.source);
  const match = readObject(capture?.match);
  const transport = readObject(parsed?.transport);
  const issueCounts = readObject(transport?.issueCounts);
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  const firstSeenAt = Number(identity?.firstSeenAt);
  const lastSeenAt = Number(identity?.lastSeenAt);
  const transportClean = Number(transport?.incompleteChunkGroups) === 0 &&
    Number(transport?.incompleteChunkCount) === 0 &&
    Object.values(issueCounts ?? {}).every((value) => Number(value) === 0);
  if (
    parsed?.schema !== "riftlite-tcga-raw-capture" ||
    parsed.version !== 1 ||
    capture?.captureSessionId !== prepared.captureSessionId ||
    source?.schema !== "riftlite-tcga-web-replay" ||
    source.version !== 1 ||
    !["win", "loss", "draw"].includes(String(match?.result ?? "")) ||
    !identity?.perspectivePlayerId ||
    firstSeenAt !== prepared.firstSeenAt ||
    lastSeenAt !== prepared.lastSeenAt ||
    messages.length !== prepared.messageCount ||
    !transportClean
  ) {
    throw new Error("Prepared TCGA Web Replay failed its provider integrity checks.");
  }
}

async function writeRawCaptureMatchSummary(
  localPath: string,
  match: RawCaptureMatchSummary
): Promise<void> {
  const payload = parseJsonObject(await readFile(localPath, "utf8"));
  const capture = readObject(payload?.capture);
  if (payload?.schema !== "riftreplay-raw-capture" || !capture) {
    throw new Error("Raw capture payload is invalid.");
  }
  if (JSON.stringify(capture.match) === JSON.stringify(match)) {
    return;
  }
  await writeUtf8FileAtomically(localPath, JSON.stringify({
    ...payload,
    capture: {
      ...capture,
      match
    }
  }));
}

export async function writeUtf8FileAtomically(destinationPath: string, contents: string): Promise<void> {
  const temporaryPath = `${destinationPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, contents, "utf8");
  try {
    await rename(temporaryPath, destinationPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "EPERM") {
      throw error;
    }
    // Windows file scanners can briefly hold a sharing lock. Retry the
    // replacement after a short wait, keeping the previous file at its path.
    await delay(100);
    await rename(temporaryPath, destinationPath);
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

async function readRawCaptureManifest(indexPath: string): Promise<PersistedRawCaptureManifest | null> {
  try {
    const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
    const object = readObject(parsed);
    const metadata = readObject(object?.metadata);
    if (
      object?.schema !== "riftlite-raw-capture-index" ||
      object.version !== 1 ||
      (object.platform !== "atlas" && object.platform !== "tcga") ||
      (object.artifactEncoding !== undefined && object.artifactEncoding !== "json" && object.artifactEncoding !== "gzip") ||
      typeof object.localPath !== "string" ||
      typeof object.indexPath !== "string" ||
      typeof metadata?.captureSessionId !== "string"
    ) {
      return null;
    }
    const manifest = parsed as PersistedRawCaptureManifest;
    // Earlier builds queued a result review for recovered games without a
    // match logger entry. Keep consent for a later attachment, with no pending
    // Discord action until there is a local result the player can review.
    const waitingWithoutMatch = isParentlessRecoveredManifest(manifest) &&
      manifest.metadata.discordShareStatus === "pending" &&
      (manifest.metadata.discordResultReviewRequired || !manifest.metadata.discordShareError);
    return {
      ...manifest,
      artifactEncoding: manifest.artifactEncoding ?? "json",
      indexPath,
      metadata: {
        ...manifest.metadata,
        localPath: manifest.localPath,
        ...(waitingWithoutMatch ? {
          discordShareStatus: undefined, discordResultReviewRequired: undefined, discordShareError: undefined
        } : {})
      }
    };
  } catch {
    return null;
  }
}

function isParentlessRecoveredManifest(manifest: PersistedRawCaptureManifest): boolean {
  return manifest.requiresLocalReplayParent === false && Boolean(manifest.recoveredFromJournalAt)
    && !(manifest.localMatchId || manifest.identity.localMatchId);
}

async function readRawCaptureManifests(settings: UserSettings): Promise<PersistedRawCaptureManifest[]> {
  const directory = await rawCaptureDirectory(settings);
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const manifests = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(RAW_CAPTURE_INDEX_SUFFIX))
    .map((entry) => readRawCaptureManifest(join(directory, entry.name))));
  return manifests.filter((manifest): manifest is PersistedRawCaptureManifest => (
    manifest !== null && pathInsideDirectory(manifest.localPath, directory)
  ));
}

type IndexedCapture = { path: string; stamp: string; sessionId: string; completedAt: number };
type AtlasManifestSnapshot = {
  directory: string;
  directoryStamp: string;
  scannedAt: number;
  files: Map<string, IndexedCapture>;
  unique: Map<string, IndexedCapture | null>;
  recent: IndexedCapture[];
};

/** Cache discovery information only. Mutations replace manifests by rename.
 * Reconcile in-place edits periodically and before every capture read or delivery. */
class AtlasPostgameManifestIndex {
  private snapshot?: AtlasManifestSnapshot;

  async scan(directory: string, verifyFiles = false): Promise<AtlasManifestSnapshot> {
    const previous = this.snapshot?.directory === directory ? this.snapshot : undefined;
    const directoryStamp = (await stat(directory, { bigint: true })).mtimeNs.toString();
    const now = Date.now();
    if (!verifyFiles && previous?.directoryStamp === directoryStamp &&
        now >= previous.scannedAt && now - previous.scannedAt < 60_000) return previous;

    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith(RAW_CAPTURE_INDEX_SUFFIX));
    const files = new Map<string, IndexedCapture>();
    const unique = new Map<string, IndexedCapture | null>();
    // Bound cold-start file opens even for libraries with thousands of recordings.
    for (let offset = 0; offset < entries.length; offset += 32) {
      await Promise.all(entries.slice(offset, offset + 32).map(async entry => {
        const path = join(directory, entry.name);
        const info = await stat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!info) return;
        const stamp = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
        let indexed = previous?.files.get(path);
        if (!indexed || indexed.stamp !== stamp) {
          const manifest = await readRawCaptureManifest(path);
          if (!manifest || !pathInsideDirectory(manifest.localPath, directory)) return;
          const completedAt = manifest.platform === "atlas"
            ? Date.parse(manifest.metadata.captureCompletedAt || manifest.identity?.completedAt || "") : NaN;
          indexed = { path, stamp, sessionId: manifest.metadata.captureSessionId, completedAt };
        }
        files.set(path, indexed);
        unique.set(indexed.sessionId, unique.has(indexed.sessionId) ? null : indexed);
      }));
    }
    const recent = [...unique.values()].filter((entry): entry is IndexedCapture =>
      entry !== null && entry.completedAt >= now - ATLAS_POSTGAME_MAX_AGE_MS)
      .sort((a, b) => b.completedAt - a.completedAt || a.path.localeCompare(b.path));
    return this.snapshot = { directory, directoryStamp, scannedAt: now, files, unique, recent };
  }
}

function pathInsideDirectory(childPath: string, rootPath: string): boolean {
  const pathBetween = relative(resolve(rootPath), resolve(childPath));
  return pathBetween === "" || Boolean(pathBetween && !pathBetween.startsWith("..") && !isAbsolute(pathBetween));
}

function rawCaptureSourcePathKey(value: string | undefined): string {
  const sourcePath = typeof value === "string" ? value.trim() : "";
  if (!sourcePath) return "";
  const normalized = resolve(sourcePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function hasLinkedRiftLiteReplayAccount(settings: UserSettings): boolean {
  return hasVerifiedRiftLiteAccount(settings);
}

async function withReplayDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    timeout.unref?.();
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function fetchWithReplayDeadline(
  endpoint: string,
  init: RequestInit,
  timeoutMs: number,
  label: string
): Promise<BufferedHttpResponse> {
  return fetchBufferedResponse(endpoint, init, {
    timeoutMs, bodyTimeoutMs: RIFTLITE_REPLAY_REQUEST_TIMEOUT_MS, label
  });
}

async function firebaseIdTokenFromSettings(store: RiftLiteStore, expectedAccountUid: string): Promise<string> {
  const settings = await store.getSettings();
  if (!hasLinkedRiftLiteReplayAccount(settings)) {
    throw new Error("Link your RiftLite account before uploading to RiftLite Web Replay.");
  }
  if (!riftLiteAccountUidEquals(settings.accountUid, expectedAccountUid)) {
    throw new Error("The linked RiftLite account changed during replay authentication.");
  }
  const response = await fetchWithReplayDeadline(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: settings.firebaseRefreshToken })
  }, RIFTLITE_REPLAY_AUTH_TIMEOUT_MS, "RiftLite account token refresh");
  const text = response.bodyText;
  const payload = parseJsonObject(text);
  if (!response.ok) {
    throw new Error(`Could not refresh RiftLite account token: ${truncateForUi(text || response.statusText, 220)}`);
  }
  const idToken = readStringDeep(payload, ["id_token", "idToken"]);
  const uid = readStringDeep(payload, ["user_id", "userId", "localId"]);
  if (!idToken || !uid || !riftLiteAccountUidEquals(uid, settings.accountUid)) {
    throw new Error("Could not refresh RiftLite account token.");
  }
  return idToken;
}

async function postLegacyRiftReplayWithRetry(endpoint: string, apiKey: string, body: Buffer): Promise<BufferedHttpResponse> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    checkpointReplayDelivery();
    try {
      return await fetchWithReplayDeadline(endpoint, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Content-Encoding": "gzip"
        },
        body: body as unknown as BodyInit
      }, RIFTLITE_REPLAY_UPLOAD_REQUEST_TIMEOUT_MS, "RiftReplay upload");
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await delay(700 * attempt);
      }
    }
  }
  throw new Error(`RiftReplay network error after 3 attempts: ${describeFetchError(lastError)}`);
}

async function fetchRiftLiteReplayV2WithRetry(
  endpoint: string,
  init: RequestInit,
  beforeAttempt?: () => Promise<void>
): Promise<BufferedHttpResponse> {
  let lastError: unknown;
  const trustedEndpoint = riftLiteReplayV2Endpoint(endpoint);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let retryDelayMs = 250 * attempt;
    checkpointReplayDelivery();
    await beforeAttempt?.();
    checkpointReplayDelivery();
    try {
      const requestTimeoutMs = init.method === "PUT"
        ? RIFTLITE_REPLAY_UPLOAD_REQUEST_TIMEOUT_MS
        : RIFTLITE_REPLAY_REQUEST_TIMEOUT_MS;
      const response = await fetchWithReplayDeadline(
        trustedEndpoint,
        { ...init, redirect: "error" },
        requestTimeoutMs,
        "RiftLite replay request"
      );
      if (response.redirected) {
        throw new Error("RiftLite replay API unexpectedly redirected the request.");
      }
      if (response.url && new URL(response.url).origin !== RIFTLITE_REPLAY_ORIGIN) {
        throw new Error("RiftLite replay API returned a response from an untrusted origin.");
      }
      if (!isRetryableReplayV2Status(response.status) || attempt === 3) {
        return response;
      }
      retryDelayMs = replayRetryAfterMs(response) ?? retryDelayMs;
      // The complete body has already been consumed within the request deadline.
    } catch (error) {
      lastError = error;
      if (attempt === 3) {
        break;
      }
    }
    // Long server backoffs belong in durable nextRetryAt metadata. Holding the
    // shared desktop queue here would block every replay and a foreground Retry.
    await delay(Math.min(RIFTLITE_REPLAY_MAX_IN_CALL_RETRY_DELAY_MS, Math.max(0, retryDelayMs)));
  }
  throw new Error(`RiftLite replay network error after 3 attempts: ${describeFetchError(lastError)}`);
}

async function updateRiftLiteReplayV2Visibility(
  replayId: string,
  visibility: RawCaptureVisibility,
  idToken: string,
  beforeAttempt?: () => Promise<void>
): Promise<RawCaptureVisibility> {
  const endpoint = riftLiteReplayV2Endpoint(`/api/v2/replays/${encodeURIComponent(replayId)}`);
  const response = await fetchRiftLiteReplayV2WithRetry(endpoint, {
    method: "PATCH",
    headers: {
      "Authorization": `Bearer ${idToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ visibility })
  }, beforeAttempt);
  const text = response.bodyText;
  const body = parseJsonObject(text);
  if (!response.ok) {
    throw replayV2ApiError("visibility update", response, body, text);
  }
  const confirmed = rawCaptureVisibilityFromValue(readObject(body?.replay)?.visibility);
  if (confirmed !== visibility) {
    throw new Error("RiftLite replay visibility update was not confirmed by the server.");
  }
  return confirmed;
}

function isRetryableReplayV2Status(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function replayRetryAfterMs(response: BufferedHttpResponse): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

function riftLiteReplayV2Endpoint(value: string): string {
  if (!value) {
    throw new Error("RiftLite replay API did not return a required endpoint.");
  }
  const url = new URL(value, RIFTLITE_REPLAY_ORIGIN);
  if (url.origin !== RIFTLITE_REPLAY_ORIGIN) {
    throw new Error("RiftLite replay API returned an untrusted upload origin.");
  }
  return url.toString();
}

function riftLiteReplayPlayerUrl(playerPath: string, replayId: string): string {
  const fallback = `/replays/${encodeURIComponent(replayId)}`;
  const url = new URL(playerPath || fallback, RIFTLITE_REPLAY_ORIGIN);
  if (url.origin !== RIFTLITE_REPLAY_ORIGIN || !url.pathname.startsWith("/replays/")) {
    return new URL(fallback, RIFTLITE_REPLAY_ORIGIN).toString();
  }
  return url.toString();
}

function isRiftLiteReplayV2Url(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.origin === RIFTLITE_REPLAY_ORIGIN && url.pathname.startsWith("/replays/");
  } catch {
    return false;
  }
}

function riftLiteReplayStatusEndpoint(value: string | undefined, replayId: string): string {
  const fallback = `/api/v2/replays/${encodeURIComponent(replayId)}/status`;
  const endpoint = riftLiteReplayV2Endpoint(value || fallback);
  const url = new URL(endpoint);
  if (
    url.origin !== RIFTLITE_REPLAY_ORIGIN ||
    url.username ||
    url.password ||
    url.pathname !== fallback ||
    url.search ||
    url.hash
  ) {
    throw new Error("RiftLite replay API returned an untrusted status endpoint.");
  }
  return url.toString();
}

function readReplayWarnings(value: unknown): string[] {
  const object = readObject(value);
  const replay = readObject(object?.replay);
  const candidates = [object?.warnings, replay?.warnings, object?.partialWarnings, replay?.partialWarnings];
  const warnings: string[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    for (const warning of candidate) {
      const text = typeof warning === "string"
        ? warning.trim()
        : readStringDeep(warning, ["message", "detail", "code"]);
      if (text && !warnings.includes(text)) warnings.push(truncateForUi(text, 300));
    }
  }
  return warnings.slice(0, 12);
}

function readReplayRemoteStatus(
  body: Record<string, unknown> | null,
  replayId: string,
  fallbackStatusEndpoint: string
): ReplayRemoteStatus {
  const replay = readObject(body?.replay) ?? body;
  const failure = readObject(replay?.failure) ?? readObject(body?.failure) ?? readObject(body?.error);
  const rawStatus = String(replay?.status ?? body?.status ?? "").trim().toLowerCase();
  const rawStage = String(replay?.stage ?? body?.stage ?? "").trim().toLowerCase();
  const rawAction = String(
    failure?.recommendedAction ?? replay?.recommendedAction ?? body?.recommendedAction ?? ""
  ).trim().toLowerCase();
  let processingStatus = normalizeRawCaptureProcessingStatus(rawStatus);
  if (/upload|source/.test(rawStage) || rawAction === "upload-source") {
    processingStatus = "uploading";
  } else if (/process|complete/.test(rawStage) && processingStatus === "pending") {
    processingStatus = "processing";
  }
  const failureCode = readStringDeep(failure, ["code"])
    || readStringDeep(body, ["errorCode", "failureCode"]);
  const failureMessage = readStringDeep(failure, ["message", "detail"])
    || (typeof body?.error === "string" ? body.error.trim() : "");
  const suppliedClass = readStringDeep(failure, ["errorClass", "class"])
    || readStringDeep(body, ["errorClass"]);
  const failureClass = failureMessage || failureCode
    ? normalizeReplayDeliveryErrorClass(suppliedClass) || (
      ["replay_processing", "processing_superseded"].includes(failureCode)
        ? "server"
        : replayDeliveryErrorClass(0, failureCode, failureMessage)
    )
    : undefined;
  const retryableValue = failure?.retryable ?? replay?.retryable ?? body?.retryable;
  const retryable = typeof retryableValue === "boolean"
    ? retryableValue
    : processingStatus === "processing" || processingStatus === "uploading" || (
      processingStatus === "failed" && replayDeliveryErrorRetryable(422, failureClass || "unknown", failureCode)
    );
  const recommendedAction = normalizeReplayRecommendedAction(rawAction)
    || (processingStatus === "ready"
      ? "open-replay"
      : processingStatus === "processing" || processingStatus === "uploading"
        ? "wait"
        : replayDeliveryRecommendedAction(failureClass || "unknown", failureCode, retryable));
  const retryAfterValue = Number(failure?.retryAfterMs ?? replay?.retryAfterMs ?? body?.retryAfterMs);
  const retryAfterMs = Number.isFinite(retryAfterValue) && retryAfterValue >= 0
    ? retryAfterValue
    : undefined;
  const statusEndpointValue = readStringDeep(body, ["statusEndpoint"]);
  const visibility = rawCaptureVisibilityFromValue(replay?.visibility);
  const retryProcessing = rawAction === "retry-processing" || /processing-required/.test(rawStage);
  const deliveryStage: WebReplayDeliveryStage = processingStatus === "ready"
    ? "ready"
    : retryProcessing
      ? "completing"
    : processingStatus === "failed"
      ? retryable ? "paused" : "failed"
      : processingStatus === "uploading"
        ? "uploading"
        : "processing";
  return {
    processingStatus,
    deliveryStage,
    retryable,
    recommendedAction,
    retryAfterMs,
    statusEndpoint: riftLiteReplayStatusEndpoint(statusEndpointValue || fallbackStatusEndpoint, replayId),
    playerPath: readStringDeep(body, ["playerPath"]),
    visibility: visibility ?? undefined,
    failureMessage: failureMessage || undefined,
    failureCode: failureCode || undefined,
    failureClass,
    warnings: readReplayWarnings(body)
  };
}

function normalizeRawCaptureProcessingStatus(value: string): RawCaptureProcessingStatus {
  const status = value.trim().toLowerCase();
  if (status === "ready") return "ready";
  if (status === "failed" || status === "error") return "failed";
  if (status === "processing") return "processing";
  if (status === "uploading" || status === "upload-required") return "uploading";
  return "pending";
}

function replayV2ApiError(
  operation: string,
  response: BufferedHttpResponse,
  body: Record<string, unknown> | null,
  rawText: string
): ReplayDeliveryError {
  const errorObject = readObject(body?.error);
  const message = readStringDeep(errorObject, ["message"])
    || (typeof body?.error === "string" ? body.error.trim() : "")
    || readStringDeep(body, ["message"])
    || rawText
    || response.statusText;
  const code = readStringDeep(errorObject, ["code"]) || readStringDeep(body, ["code"]);
  const suppliedClass = readStringDeep(errorObject, ["errorClass"]) || readStringDeep(body, ["errorClass"]);
  const errorClass = normalizeReplayDeliveryErrorClass(suppliedClass) || replayDeliveryErrorClass(response.status, code, message);
  const retryableValue = errorObject?.retryable ?? body?.retryable;
  const retryable = typeof retryableValue === "boolean"
    ? retryableValue
    : replayDeliveryErrorRetryable(response.status, errorClass, code);
  const recommendedAction = normalizeReplayRecommendedAction(
    readStringDeep(errorObject, ["recommendedAction"]) || readStringDeep(body, ["recommendedAction"])
  ) || replayDeliveryRecommendedAction(errorClass, code, retryable);
  const suppliedRetryAfterMs = Number(errorObject?.retryAfterMs ?? body?.retryAfterMs);
  const retryAfterMs = Number.isFinite(suppliedRetryAfterMs) && suppliedRetryAfterMs >= 0
    ? suppliedRetryAfterMs
    : replayRetryAfterMs(response);
  const actionableMessage = response.status === 401 && code === "authentication_required"
    ? "Your linked RiftLite account was not accepted. Open Account, finish verification or reconnect the same account, then retry. The local replay capture is safe."
    : message;
  return Object.assign(
    new Error(`RiftLite replay ${operation} ${response.status}: ${truncateForUi(actionableMessage, 260)}`),
    {
      status: response.status,
      code: code || undefined,
      errorClass,
      retryable,
      recommendedAction,
      retryAfterMs
    }
  );
}

function normalizeReplayDeliveryErrorClass(value: unknown): WebReplayDeliveryErrorClass | undefined {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["network", "authentication", "server", "capture", "validation", "storage", "unknown"].includes(normalized)) {
    return normalized as WebReplayDeliveryErrorClass;
  }
  if (["processing", "service", "upload", "rate-limit", "rate_limit"].includes(normalized)) return "server";
  if (["auth", "permission", "account"].includes(normalized)) return "authentication";
  if (["source", "incomplete", "replay-capture"].includes(normalized)) return "capture";
  if (["request", "schema", "input"].includes(normalized)) return "validation";
  return undefined;
}

function normalizeReplayRecommendedAction(value: unknown): WebReplayRecommendedAction | undefined {
  const normalized = String(value ?? "").trim().toLowerCase();
  if ([
    "none", "wait", "retry", "link-account", "verify-account", "reconnect-account",
    "upload-incomplete", "remove-from-queue", "open-replay"
  ].includes(normalized)) return normalized as WebReplayRecommendedAction;
  if (["retry-processing", "retry-later", "upload-source"].includes(normalized)) return "retry";
  if (normalized === "check-permission") return "verify-account";
  if (normalized === "contact-support") return "none";
  return undefined;
}

function replayDeliveryFailureDetails(error: unknown): {
  message: string;
  status?: number;
  code?: string;
  errorClass: WebReplayDeliveryErrorClass;
  retryable: boolean;
  recommendedAction: WebReplayRecommendedAction;
  retryAfterMs?: number;
} {
  const candidate = error instanceof Error ? error as ReplayDeliveryError : null;
  const message = candidate?.message || String(error || "RiftLite replay upload failed.");
  const parsedStatus = Number(message.match(/RiftLite replay \S+(?: \S+)* (\d{3}):/i)?.[1]);
  const status = Number.isFinite(candidate?.status) ? candidate?.status
    : Number.isFinite(parsedStatus) ? parsedStatus : undefined;
  const code = candidate?.code;
  const errorClass = candidate?.errorClass || (
    /timed out|network error|fetch failed|econn|enotfound|dns/i.test(message)
      ? "network"
      : /auth|account|token|sign.?in|reconnect/i.test(message)
        ? "authentication"
        : /capture|mulligan|gameplay/i.test(message)
          ? "capture"
          : /enoent|file|directory|storage/i.test(message)
            ? "storage"
            : status
              ? replayDeliveryErrorClass(status, code || "", message)
              : "unknown"
  );
  const retryable = typeof candidate?.retryable === "boolean"
    ? candidate.retryable
    : status
      ? replayDeliveryErrorRetryable(status, errorClass, code || "")
      : errorClass === "network" || errorClass === "authentication" || errorClass === "server" || errorClass === "unknown";
  const recommendedAction = candidate?.recommendedAction || replayDeliveryRecommendedAction(errorClass, code || "", retryable);
  return {
    message,
    status,
    code,
    errorClass,
    retryable,
    recommendedAction,
    retryAfterMs: candidate?.retryAfterMs
  };
}

function replayDeliveryErrorClass(status: number, code: string, message: string): WebReplayDeliveryErrorClass {
  if (status === 401 || /auth|account|token/i.test(`${code} ${message}`)) return "authentication";
  if (status === 422 || /capture|mulligan|gameplay/i.test(`${code} ${message}`)) return "capture";
  if (status >= 500 || status === 425 || status === 429) return "server";
  if (status >= 400) return "validation";
  return "unknown";
}

function replayDeliveryErrorRetryable(
  status: number,
  errorClass: WebReplayDeliveryErrorClass,
  code: string
): boolean {
  if ([408, 425, 429].includes(status) || status >= 500) return true;
  if (["replay_processing", "processing_superseded"].includes(code)) return true;
  return errorClass === "network" || errorClass === "authentication" || errorClass === "server";
}

function replayDeliveryRecommendedAction(
  errorClass: WebReplayDeliveryErrorClass,
  code: string,
  retryable: boolean
): WebReplayRecommendedAction {
  if (code === "replay_capture_missing_mulligan") return "upload-incomplete";
  if (errorClass === "authentication") return "reconnect-account";
  return retryable ? "retry" : "remove-from-queue";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return "fetch failed";
}

function shouldKeepRawFrame(raw: string, type: string): boolean {
  if (!raw || raw.length > 1_500_000) {
    return false;
  }
  return Boolean(type);
}

type RawCaptureFrameDetails = {
  captureSessionId: string;
  roomCode: string;
  previousRoomCode: string;
  seriesId: string;
  matchId: string;
  replayId: string;
  phase: string;
  gameNumber?: number;
  matchFormat: string;
  type: string;
};

function extractRawCaptureDetails(raw: string): RawCaptureFrameDetails {
  const parsed = parseJsonObject(raw);
  if (!parsed) {
    return {
      captureSessionId: "",
      roomCode: "",
      previousRoomCode: "",
      seriesId: "",
      matchId: "",
      replayId: "",
      phase: "",
      matchFormat: "",
      type: ""
    };
  }
  const sessionDoc = readObject(parsed.sessionDoc) ?? readObject(parsed.payload)?.sessionDoc ?? parsed;
  return {
    type: typeof parsed.type === "string" ? parsed.type : "",
    captureSessionId: readStringDeep(sessionDoc, ["captureSessionId", "capture_session_id"]),
    roomCode: readStringDeep(parsed, ["roomCode", "room_code", "gameInstanceId"]) || readStringDeep(sessionDoc, ["roomCode", "room_code", "gameInstanceId"]),
    previousRoomCode: readStringDeep(sessionDoc, ["previousRoomCode", "previous_room_code", "previousGameInstanceId"]),
    seriesId: readStringDeep(sessionDoc, ["seriesId", "series_id", "matchSeriesId"]),
    matchId: readStringDeep(sessionDoc, ["matchId", "match_id"]),
    replayId: readStringDeep(sessionDoc, ["replayId", "replay_id"]),
    phase: readStringDeep(sessionDoc, ["phase", "state", "status"]),
    matchFormat: readStringDeep(sessionDoc, ["matchFormat", "format", "queueType", "queue"]),
    gameNumber: readNumberDeep(sessionDoc, ["gameNumber", "game_number", "game"])
  };
}

function isAuthoritativeRawCaptureFrame(details: RawCaptureFrameDetails): boolean {
  return details.type === "room_shell_sync" || Boolean(
    details.seriesId || details.matchId || details.replayId || details.captureSessionId
  );
}

function canMergeProvisionalRawCaptureSession(
  target: ActiveRawCaptureSession,
  provisional: ActiveRawCaptureSession,
  details: RawCaptureFrameDetails
): boolean {
  if (!provisional.provisional || provisional.captureSessionId === target.captureSessionId) {
    return false;
  }
  if (startsNewAtlasRawCaptureSeries(target, details)) return false;
  if (
    normalizeRiftLiteAccountUid(target.webReplayAutoUploadAccountUid) !==
    normalizeRiftLiteAccountUid(provisional.webReplayAutoUploadAccountUid)
  ) {
    return false;
  }
  if (
    normalizeRiftLiteAccountUid(target.webReplayDiscordShareAccountUid) !==
      normalizeRiftLiteAccountUid(provisional.webReplayDiscordShareAccountUid) ||
    !sameStringSet(target.webReplayDiscordShareHubIds, provisional.webReplayDiscordShareHubIds)
  ) {
    return false;
  }
  if (
    details.seriesId &&
    target.seriesId &&
    identityEquals(details.seriesId, target.seriesId)
  ) {
    return true;
  }
  if (
    details.previousRoomCode &&
    (
      identityEquals(details.previousRoomCode, target.roomCode) ||
      target.roomCodes.some((roomCode) => identityEquals(roomCode, details.previousRoomCode))
    )
  ) {
    return true;
  }
  if (
    details.matchId &&
    [target.matchId, ...target.matchIds].some((matchId) => identityEquals(matchId, details.matchId))
  ) {
    return true;
  }
  if (
    details.replayId &&
    [target.replayId, ...target.replayIds].some((replayId) => identityEquals(replayId, details.replayId))
  ) {
    return true;
  }
  return Boolean(
    details.type === "room_shell_sync" &&
    typeof details.gameNumber === "number" &&
    details.gameNumber > 1 &&
    /bo3|best.?of.?3/i.test(details.matchFormat || provisional.matchFormat) &&
    /bo3|best.?of.?3/i.test(target.matchFormat) &&
    (
      typeof target.lastGameNumber !== "number" ||
      details.gameNumber > target.lastGameNumber
    )
  );
}

function isSameAtlasRawCaptureSession(session: ActiveRawCaptureSession, details: RawCaptureFrameDetails): boolean {
  if (
    details.captureSessionId &&
    (
      identityEquals(details.captureSessionId, session.captureSessionId) ||
      session.sourceCaptureSessionIds.some((id) => identityEquals(id, details.captureSessionId))
    )
  ) {
    return true;
  }
  if (details.seriesId && session.seriesId && identityEquals(details.seriesId, session.seriesId)) {
    return true;
  }
  if (
    details.matchId &&
    [session.matchId, ...session.matchIds].some((matchId) => identityEquals(details.matchId, matchId))
  ) {
    return true;
  }
  if (
    details.replayId &&
    [session.replayId, ...session.replayIds].some((replayId) => identityEquals(details.replayId, replayId))
  ) {
    return true;
  }
  if (
    details.previousRoomCode &&
    (
      identityEquals(details.previousRoomCode, session.roomCode) ||
      session.roomCodes.some((roomCode) => identityEquals(roomCode, details.previousRoomCode))
    )
  ) {
    return true;
  }
  const looksLikeBo3Continuation = /bo3|best.?of.?3/i.test(details.matchFormat)
    || (typeof details.gameNumber === "number" && details.gameNumber > 1)
    || session.roomCodes.length > 1;
  return Boolean(
    looksLikeBo3Continuation &&
    details.seriesId &&
    (!session.seriesId || identityEquals(details.seriesId, session.seriesId))
  );
}

function startsNewAtlasRawCaptureSeries(
  session: ActiveRawCaptureSession,
  details: RawCaptureFrameDetails
): boolean {
  // previousRoomCode can be a return-to-lobby link, not a BO3 continuation.
  // A fresh Game 1 in a different room must not adopt an unnumbered old snapshot.
  return details.type === "room_shell_sync" && details.gameNumber === 1 &&
    Boolean(details.seriesId && details.roomCode && session.roomCode) &&
    !identityEquals(details.seriesId, session.seriesId) &&
    !identityEquals(details.roomCode, session.roomCode) &&
    !session.roomCodes.some((roomCode) => identityEquals(roomCode, details.roomCode));
}

function hasRawCaptureIdentityConflict(
  session: ActiveRawCaptureSession,
  details: RawCaptureFrameDetails
): boolean {
  if (startsNewAtlasRawCaptureSeries(session, details)) return true;
  if (details.seriesId && session.seriesId && !identityEquals(details.seriesId, session.seriesId)) {
    return true;
  }
  // Atlas allocates per-game match/room/capture IDs inside a BO3. Once both sides
  // agree on the series ID, that series identity is authoritative.
  if (details.seriesId && session.seriesId && identityEquals(details.seriesId, session.seriesId)) {
    return false;
  }
  if (
    details.matchId &&
    session.matchIds.length &&
    !session.matchIds.some((matchId) => identityEquals(details.matchId, matchId))
  ) {
    return true;
  }
  if (
    details.replayId &&
    session.replayIds.length &&
    !session.replayIds.some((replayId) => identityEquals(details.replayId, replayId))
  ) {
    return true;
  }
  if (
    details.captureSessionId &&
    session.sourceCaptureSessionIds.length &&
    !session.sourceCaptureSessionIds.some((id) => identityEquals(id, details.captureSessionId))
  ) {
    return true;
  }
  if (
    details.roomCode &&
    session.roomCode &&
    !identityEquals(details.roomCode, session.roomCode) &&
    !session.roomCodes.some((roomCode) => identityEquals(roomCode, details.roomCode)) &&
    !isSameAtlasRawCaptureSession(session, details)
  ) {
    return true;
  }
  return false;
}

function rememberRoomCode(session: ActiveRawCaptureSession, roomCode: string): void {
  if (!roomCode || session.roomCodes.some((knownRoomCode) => identityEquals(knownRoomCode, roomCode))) {
    return;
  }
  session.roomCodes.push(roomCode);
}

function rememberRawCaptureIdentity(values: string[], value: string): void {
  if (!value || values.some((knownValue) => identityEquals(knownValue, value))) {
    return;
  }
  values.push(value);
}

function rawCaptureUploadEnabled(settings: UserSettings): boolean {
  return settings.rawCapture.enabled === true &&
    (settings.rawCapture as RawCaptureRuntimeSettings).uploadEnabled === true;
}

function riftLiteWebReplayAutoUploadEnabled(settings: UserSettings): boolean {
  return Boolean(riftLiteWebReplayAutoUploadAccountUid(settings));
}

function riftLiteWebReplayAutoUploadAccountUid(settings: UserSettings): string {
  return riftLiteWebReplayConsentedAccountUid(settings, "atlas");
}

function riftLiteWebReplayConsentedAccountUid(
  settings: UserSettings,
  platform: "atlas" | "tcga"
): string {
  const captureAccountUid = riftLiteWebReplayCaptureAccountUid(settings, platform);
  return captureAccountUid &&
    Boolean(String(settings.firebaseRefreshToken ?? "").trim()) &&
    Boolean(String(settings.accountLastVerifiedAt ?? "").trim())
    ? captureAccountUid
    : "";
}

function riftLiteWebReplayCaptureAccountUid(
  settings: UserSettings,
  platform: "atlas" | "tcga"
): string {
  const enabled = platform === "tcga"
    ? settings.rawCapture.tcgaWebReplayAutoUploadEnabled === true
    : settings.rawCapture.webReplayAutoUploadEnabled === true;
  const consentUid = normalizeRiftLiteAccountUid(settings.rawCapture.webReplayAutoUploadAccountUid);
  const platformConsentUid = normalizeRiftLiteAccountUid(platform === "tcga"
    ? settings.rawCapture.tcgaWebReplayAutoUploadAccountUid
    : consentUid);
  const accountUid = normalizeRiftLiteAccountUid(settings.accountUid);
  return settings.rawCapture.enabled === true &&
    enabled &&
    Boolean(platformConsentUid) &&
    platformConsentUid === accountUid
    ? platformConsentUid
    : "";
}

export function riftLiteTcgaWebReplayCaptureAccountUid(settings: UserSettings): string {
  return riftLiteWebReplayCaptureAccountUid(settings, "tcga");
}

export function riftLiteTcgaWebReplayAutoUploadAccountUid(settings: UserSettings): string {
  return riftLiteWebReplayConsentedAccountUid(settings, "tcga");
}

function rawCaptureWebReplayAutoUploadEligible(
  metadata: RawCaptureReplayMetadata,
  settings: UserSettings
): boolean {
  const currentAccountUid = riftLiteWebReplayAutoUploadAccountUid(settings);
  return metadata.webReplayAutoUploadEligible === true &&
    Boolean(metadata.webReplayAutoUploadAccountUid) &&
    riftLiteAccountUidEquals(metadata.webReplayAutoUploadAccountUid, currentAccountUid);
}

function rawCaptureWebReplayAutoUploadEligibleForPlatform(
  platform: GamePlatform,
  metadata: RawCaptureReplayMetadata,
  settings: UserSettings
): boolean {
  const currentAccountUid = platform === "tcga"
    ? riftLiteTcgaWebReplayAutoUploadAccountUid(settings)
    : platform === "atlas"
      ? riftLiteWebReplayAutoUploadAccountUid(settings)
      : "";
  return metadata.webReplayAutoUploadEligible === true &&
    Boolean(metadata.webReplayAutoUploadAccountUid) &&
    riftLiteAccountUidEquals(metadata.webReplayAutoUploadAccountUid, currentAccountUid);
}

function riftLiteWebReplayDiscordShareHubIds(settings: UserSettings): string[] {
  const currentAccountUid = normalizeRiftLiteAccountUid(settings.accountUid);
  const atlasAccountUid = riftLiteWebReplayAutoUploadAccountUid(settings);
  const tcgaAccountUid = riftLiteTcgaWebReplayAutoUploadAccountUid(settings);
  const accountUid = [atlasAccountUid, tcgaAccountUid]
    .find((uid) => riftLiteAccountUidEquals(uid, currentAccountUid)) || "";
  const consentUid = normalizeRiftLiteAccountUid(settings.rawCapture.webReplayDiscordShareAccountUid);
  if (
    settings.rawCapture.webReplayDiscordShareEnabled !== true ||
    !accountUid ||
    consentUid !== accountUid
  ) {
    return [];
  }
  const activeHubIds = new Set((settings.activeHubs ?? []).map((hub) => hub.id));
  return Array.from(new Set(settings.rawCapture.webReplayDiscordShareHubIds.map((hubId) => String(hubId ?? "").trim())))
    .filter((hubId) => hubId && activeHubIds.has(hubId))
    .slice(0, 10)
    .sort();
}

function rawCaptureDiscordShareEligible(
  metadata: RawCaptureReplayMetadata,
  settings: UserSettings
): boolean {
  const currentHubIds = riftLiteWebReplayDiscordShareHubIds(settings);
  const intendedHubIds = metadata.webReplayDiscordShareHubIds ?? [];
  return metadata.webReplayDiscordShareEligible === true &&
    riftLiteAccountUidEquals(metadata.webReplayDiscordShareAccountUid, settings.accountUid) &&
    intendedHubIds.length > 0 &&
    intendedHubIds.every((hubId) => currentHubIds.includes(hubId));
}

function discordShareFailureBlockedReason(status: number | undefined, code: string | undefined, message: string): "setup" | "result" | undefined {
  if (code === "replay_result_pending" || (status === 409 && /completed match result|replay_result_pending/i.test(message))) return "result";
  if (status === 400 || status === 403) return "setup";
  return undefined;
}

function rawCaptureDiscordBlockedReason(metadata: RawCaptureReplayMetadata): "setup" | "result" | undefined {
  if (metadata.discordShareBlockedReason) return metadata.discordShareBlockedReason;
  // Older desktop builds stored only the error text. Honor their terminal
  // receipt after restart without hammering the same endpoint every two minutes.
  const message = metadata.discordShareError || "";
  const status = Number(message.match(/Discord replay share (\d{3}):/i)?.[1]);
  return discordShareFailureBlockedReason(Number.isFinite(status) ? status : undefined, undefined, message);
}

function rawCaptureMatchSummarySignature(summary: RawCaptureMatchSummary | undefined): string {
  return summary ? createHash("sha256").update(JSON.stringify(summary)).digest("hex") : "";
}

function rawCaptureDiscordShareNeedsRetry(
  metadata: RawCaptureReplayMetadata,
  settings: UserSettings,
  explicitRetry = false,
  reviewedResultSignature?: string
): boolean {
  const blockedReason = rawCaptureDiscordBlockedReason(metadata);
  if (!explicitRetry && blockedReason) {
    const reviewedResultChanged = blockedReason === "result" && metadata.discordShareBlockedResult &&
      reviewedResultSignature && metadata.discordShareBlockedResult !== reviewedResultSignature;
    if (!reviewedResultChanged) return false;
  }
  return rawCaptureDiscordShareEligible(metadata, settings) && (
    metadata.discordShareStatus !== "shared" ||
    (metadata.webReplayDiscordShareHubIds ?? []).some((hubId) => !metadata.discordSharedHubIds?.includes(hubId))
  );
}

function rawCaptureAutomaticTargetVisibility(
  metadata: RawCaptureReplayMetadata,
  settings: UserSettings
): RawCaptureVisibility {
  // Stopping this capture's Discord retries must not also change its online privacy.
  if (metadata.discordShareStoppedAt || metadata.discordManualShareAt) return normalizeRawCaptureVisibility(metadata.visibility);
  return rawCaptureDiscordShareEligible(metadata, settings)
    ? "unlisted"
    : normalizeRawCaptureVisibility(settings.rawCapture.visibility);
}

function rawCapturePendingVisibility(metadata: RawCaptureReplayMetadata): RawCaptureVisibility | undefined {
  const pending = rawCaptureVisibilityFromValue(metadata.pendingVisibility);
  if (pending) return pending;
  // Older builds persisted the failed target in this exact diagnostic message.
  // Preserve that operation after restart without treating any new default as
  // consent to change a healthy, already-uploaded replay.
  const legacyTarget = metadata.deliveryStage === "paused"
    ? metadata.error?.match(/^Replay is online, but RiftLite could not set its visibility to (private|unlisted|public): /)?.[1]
    : undefined;
  return rawCaptureVisibilityFromValue(legacyTarget) ?? undefined;
}

function rawCaptureReadyVisibilityNeedsReconciliation(metadata: RawCaptureReplayMetadata): boolean {
  return metadata.provider === "riftlite-v2" &&
    metadata.processingStatus === "ready" &&
    Boolean(metadata.uploadId) &&
    Boolean(rawCapturePendingVisibility(metadata));
}

function normalizeRiftLiteAccountUid(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function riftLiteAccountUidEquals(left: unknown, right: unknown): boolean {
  const normalizedLeft = normalizeRiftLiteAccountUid(left);
  const normalizedRight = normalizeRiftLiteAccountUid(right);
  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
}

function rawCaptureVisibility(settings: UserSettings): RawCaptureVisibility {
  return riftLiteWebReplayDiscordShareHubIds(settings).length
    ? "unlisted"
    : normalizeRawCaptureVisibility(settings.rawCapture.visibility);
}

function sameStringSet(left: string[], right: string[]): boolean {
  const normalize = (values: string[]) => Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return normalizedLeft.length === normalizedRight.length && normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function intersectStringSets(left: string[], right: string[]): string[] {
  const rightValues = new Set(right.map((value) => value.trim()).filter(Boolean));
  return Array.from(new Set(left.map((value) => value.trim()).filter((value) => value && rightValues.has(value)))).sort();
}

function normalizeRawCaptureVisibility(value: unknown): RawCaptureVisibility {
  return value === "public" || value === "unlisted" ? value : "private";
}

function rawCaptureVisibilityFromValue(value: unknown): RawCaptureVisibility | null {
  return value === "private" || value === "public" || value === "unlisted" ? value : null;
}

function uniqueRawCaptureSession(
  sessions: ActiveRawCaptureSession[]
): ActiveRawCaptureSession | null {
  return sessions.length === 1 ? sessions[0] : null;
}

function uniqueRawCaptureRoomMatch<T>(matches: T[], lobbyOnly: (candidate: T) => boolean): T | null {
  if (matches.length < 2) return matches[0] ?? null;
  const playing = matches.filter(candidate => !lobbyOnly(candidate));
  return playing.length === 1 ? playing[0] : null;
}

function rawCaptureFinishHasRemoteIdentity(
  identity: RawCaptureFinishIdentity,
  replay?: ReplayRecord
): boolean {
  if (
    identity.captureSessionId ||
    identity.roomCode ||
    identity.roomCodes?.length ||
    identity.seriesId ||
    identity.matchId ||
    identity.matchIds?.length ||
    identity.replayId ||
    identity.replayIds?.length
  ) {
    return true;
  }
  if (!replay) {
    return false;
  }
  return collectStringValuesDeep([replay.events, replay.matchSnapshot], [
    "captureSessionId",
    "capture_session_id",
    "roomCode",
    "room_code",
    "gameInstanceId",
    "previousRoomCode",
    "previous_room_code",
    "previousGameInstanceId",
    "seriesId",
    "series_id",
    "matchSeriesId",
    "matchId",
    "match_id",
    "replayId",
    "replay_id"
  ]).length > 0;
}

function rawCaptureTemporalWindow(
  identity: RawCaptureFinishIdentity,
  replay?: ReplayRecord
): RawCaptureTemporalWindow | null {
  const startedAt = rawCaptureTimestamp(identity.capturedAt || replay?.capturedAt);
  const completedAt = rawCaptureTimestamp(
    identity.completedAt || (replay ? latestReplayEventTimestamp(replay) : undefined)
  );
  if (
    startedAt === null ||
    completedAt === null ||
    completedAt < startedAt ||
    completedAt - startedAt > RAW_CAPTURE_TEMPORAL_MAX_MATCH_MS
  ) {
    return null;
  }
  return { startedAt, completedAt };
}

function rawCaptureSessionFitsTemporalWindow(
  session: ActiveRawCaptureSession,
  window: RawCaptureTemporalWindow
): boolean {
  return session.frames.length > 0 &&
    Number.isFinite(session.firstSeenAt) &&
    Number.isFinite(session.lastSeenAt) &&
    session.firstSeenAt >= window.startedAt - RAW_CAPTURE_TEMPORAL_MAX_PRELUDE_MS &&
    session.firstSeenAt <= window.completedAt &&
    session.lastSeenAt >= window.startedAt &&
    session.lastSeenAt <= window.completedAt + RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS &&
    window.completedAt - session.lastSeenAt <= RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS;
}

function rawCaptureManifestFitsTemporalWindow(
  manifest: PersistedRawCaptureManifest,
  window: RawCaptureTemporalWindow
): boolean {
  const firstSeenAt = rawCaptureTimestamp(manifest.metadata.firstSeenAt ?? manifest.identity.capturedAt);
  const lastSeenAt = rawCaptureTimestamp(manifest.metadata.lastSeenAt ?? manifest.identity.completedAt);
  if (firstSeenAt === null || lastSeenAt === null) {
    return false;
  }
  return firstSeenAt >= window.startedAt - RAW_CAPTURE_TEMPORAL_MAX_PRELUDE_MS &&
    firstSeenAt <= window.completedAt &&
    lastSeenAt >= window.startedAt &&
    lastSeenAt <= window.completedAt + RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS &&
    window.completedAt - lastSeenAt <= RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS;
}

function rawCapturePersistedCandidateFitsContext(
  manifest: PersistedRawCaptureManifest,
  identity: RawCaptureReplayIdentity,
  temporalWindow: RawCaptureTemporalWindow | null
): boolean {
  const localReplayId = manifest.localReplayId || manifest.identity.localReplayId || "";
  const localMatchId = manifest.localMatchId || manifest.identity.localMatchId || "";
  if (
    (localReplayId && !identityEquals(identity.localReplayId || "", localReplayId)) ||
    (localMatchId && !identityEquals(identity.localMatchId || "", localMatchId))
  ) {
    // A persisted source already owned by another local replay must not be
    // reparented merely because later DOM evidence repeats a stale Atlas room.
    return false;
  }
  return !temporalWindow || rawCaptureManifestFitsTemporalWindow(manifest, temporalWindow);
}

function latestReplayEventTimestamp(replay: ReplayRecord): string | undefined {
  const latest = [replay.capturedAt, ...replay.events.map((event) => event.capturedAt)]
    .map((value) => ({ value, timestamp: rawCaptureTimestamp(value) }))
    .filter((item): item is { value: string; timestamp: number } => item.timestamp !== null)
    .sort((left, right) => right.timestamp - left.timestamp)[0];
  return latest?.value;
}

function rawCaptureUploadCapturedAt(manifest: PersistedRawCaptureManifest): string | undefined {
  const identityTimestamp = normalizedRawCaptureTimestamp(manifest.identity.capturedAt);
  if (identityTimestamp) {
    return identityTimestamp;
  }
  return normalizedRawCaptureTimestamp(manifest.metadata.firstSeenAt);
}

function webReplayDiagnosticTimestamp(value: string | undefined): number {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function webReplayDiagnosticAttemptAt(entry: WebReplayDiagnosticEntry): string {
  return entry.metadata.lastUploadAttemptAt ||
    entry.metadata.processingUpdatedAt ||
    entry.metadata.uploadedAt ||
    entry.metadata.captureCompletedAt ||
    entry.capturedAt ||
    "";
}

function buildWebReplayUploadLaneDiagnostics(
  platform: "atlas" | "tcga",
  settings: UserSettings,
  entries: WebReplayDiagnosticEntry[]
): WebReplayUploadLaneDiagnostics {
  const configured = platform === "tcga"
    ? settings.rawCapture.tcgaWebReplayAutoUploadEnabled === true
    : settings.rawCapture.webReplayAutoUploadEnabled === true;
  const consentUid = normalizeRiftLiteAccountUid(platform === "tcga"
    ? settings.rawCapture.tcgaWebReplayAutoUploadAccountUid
    : settings.rawCapture.webReplayAutoUploadAccountUid);
  const accountUid = normalizeRiftLiteAccountUid(settings.accountUid);
  const accountMatches = Boolean(
    configured &&
    accountUid &&
    consentUid &&
    riftLiteAccountUidEquals(consentUid, accountUid)
  );
  const enabled = Boolean(settings.rawCapture.enabled && accountMatches);
  const records = entries.filter((entry) => entry.platform === platform);
  const eligibleRecords = records.filter((entry) =>
    entry.metadata.webReplayAutoUploadEligible === true &&
    riftLiteAccountUidEquals(entry.metadata.webReplayAutoUploadAccountUid, consentUid)
  );
  const failedRecords = records.filter((entry) =>
    entry.metadata.uploadStatus === "failed" ||
    entry.metadata.processingStatus === "failed" ||
    entry.metadata.deliveryStage === "paused" ||
    Boolean(entry.metadata.error)
  );
  const latestError = failedRecords
    .filter((entry) => Boolean(entry.metadata.error))
    .sort((left, right) =>
      webReplayDiagnosticTimestamp(webReplayDiagnosticAttemptAt(right)) -
      webReplayDiagnosticTimestamp(webReplayDiagnosticAttemptAt(left))
    )[0];
  const latestAttemptAt = records
    .map(webReplayDiagnosticAttemptAt)
    .filter(Boolean)
    .sort((left, right) => webReplayDiagnosticTimestamp(right) - webReplayDiagnosticTimestamp(left))[0] || "";
  const latestUploadedAt = records
    .map((entry) => entry.metadata.uploadedAt || "")
    .filter(Boolean)
    .sort((left, right) => webReplayDiagnosticTimestamp(right) - webReplayDiagnosticTimestamp(left))[0] || "";

  return {
    platform,
    configured,
    enabled,
    accountMatches,
    captured: records.length,
    eligible: eligibleRecords.length,
    pending: eligibleRecords.filter((entry) =>
      (entry.metadata.uploadStatus === "not-uploaded" || entry.metadata.uploadStatus === "disabled") &&
      entry.metadata.processingStatus !== "failed"
    ).length,
    inProgress: records.filter((entry) =>
      entry.metadata.processingStatus === "uploading" || entry.metadata.processingStatus === "processing"
    ).length,
    uploaded: records.filter((entry) => entry.metadata.uploadStatus === "uploaded").length,
    failed: failedRecords.length,
    tooLarge: records.filter((entry) => entry.metadata.uploadStatus === "too-large").length,
    latestAttemptAt,
    latestUploadedAt,
    lastError: latestError?.metadata.error || ""
  };
}

function webReplayUploadFailureDiagnostics(
  entries: WebReplayDiagnosticEntry[]
): WebReplayUploadFailureDiagnostic[] {
  return entries
    .filter((entry) =>
      entry.metadata.uploadStatus === "failed" ||
      entry.metadata.uploadStatus === "too-large" ||
      entry.metadata.processingStatus === "failed" ||
      Boolean(entry.metadata.error)
    )
    .sort((left, right) =>
      webReplayDiagnosticTimestamp(webReplayDiagnosticAttemptAt(right)) -
      webReplayDiagnosticTimestamp(webReplayDiagnosticAttemptAt(left))
    )
    .slice(0, 6)
    .map((entry) => ({
      platform: entry.platform,
      captureSessionId: entry.captureSessionId,
      title: entry.title,
      capturedAt: entry.capturedAt,
      attemptedAt: webReplayDiagnosticAttemptAt(entry),
      status: entry.metadata.uploadStatus,
      processingStatus: entry.metadata.processingStatus,
      error: entry.metadata.error || (entry.metadata.uploadStatus === "too-large"
        ? "The captured replay exceeded the Web Replay upload limit."
        : "Web replay processing failed without an additional server message."),
      canUploadAnyway: entry.metadata.lastErrorCode === "replay_capture_missing_mulligan" ||
        webReplayIncompleteOverrideAllowed(entry.metadata.error || ""),
      lastHttpStatus: entry.metadata.lastHttpStatus,
      errorCode: entry.metadata.lastErrorCode,
      errorClass: entry.metadata.lastErrorClass,
      recommendedAction: webReplayRecommendedAction(entry.metadata),
      nextRetryAt: entry.metadata.nextRetryAt
    }));
}

function buildWebReplayUploadQueue(
  entries: WebReplayDiagnosticEntry[],
  captureInProgress: (captureSessionId: string) => boolean
): WebReplayUploadQueueItem[] {
  const stagePriority: Record<WebReplayDeliveryStage, number> = {
    failed: 0,
    paused: 1,
    authenticating: 2,
    initializing: 2,
    uploading: 2,
    completing: 2,
    processing: 3,
    queued: 4,
    captured: 5,
    ready: 6
  };
  return entries
    .filter((entry) => {
      const metadata = entry.metadata;
      if (metadata.uploadStatus === "disabled" && metadata.webReplayAutoUploadEligible !== true) {
        return false;
      }
      return metadata.webReplayAutoUploadEligible === true ||
        Boolean(metadata.uploadId || metadata.uploadUrl || metadata.lastUploadAttemptAt || metadata.error) ||
        metadata.uploadStatus === "uploaded" ||
        metadata.uploadStatus === "failed" ||
        metadata.uploadStatus === "too-large" ||
        metadata.processingStatus === "uploading" ||
        metadata.processingStatus === "processing" ||
        metadata.processingStatus === "failed";
    })
    .map((entry): WebReplayUploadQueueItem => {
      const stage = webReplayDeliveryStage(entry.metadata);
      return {
        platform: entry.platform,
        captureSessionId: entry.captureSessionId,
        localReplayId: entry.localReplayId,
        localMatchId: entry.localMatchId,
        operationInProgress: captureInProgress(entry.captureSessionId),
        discordShareStatus: entry.metadata.discordShareStatus,
        discordShareBlockedReason: rawCaptureDiscordBlockedReason(entry.metadata),
        discordShareError: webReplayDiscordDiagnosticError(entry.metadata),
        title: entry.title,
        capturedAt: entry.capturedAt,
        stage,
        uploadStatus: entry.metadata.uploadStatus,
        processingStatus: entry.metadata.processingStatus,
        visibility: normalizeRawCaptureVisibility(entry.metadata.visibility),
        uploadUrl: isRiftLiteReplayV2Url(entry.metadata.uploadUrl) ? entry.metadata.uploadUrl : undefined,
        locallyAvailable: Boolean(entry.localReplayId || entry.metadata.localPath),
        attemptCount: Math.max(0, entry.metadata.attemptCount ?? (entry.metadata.lastUploadAttemptAt ? 1 : 0)),
        nextRetryAt: entry.metadata.nextRetryAt,
        lastAttemptAt: webReplayDiagnosticAttemptAt(entry) || undefined,
        error: entry.metadata.error,
        lastHttpStatus: entry.metadata.lastHttpStatus,
        errorCode: entry.metadata.lastErrorCode,
        errorClass: entry.metadata.lastErrorClass,
        recommendedAction: webReplayRecommendedAction(entry.metadata),
        canUploadAnyway: entry.metadata.lastErrorCode === "replay_capture_missing_mulligan" ||
          webReplayIncompleteOverrideAllowed(entry.metadata.error || ""),
        partialWarnings: entry.metadata.partialWarnings
      };
    })
    .sort((left, right) => {
      const stageDifference = stagePriority[left.stage] - stagePriority[right.stage];
      if (stageDifference) return stageDifference;
      return webReplayDiagnosticTimestamp(right.lastAttemptAt || right.capturedAt) -
        webReplayDiagnosticTimestamp(left.lastAttemptAt || left.capturedAt);
    })
    // Keep the recent history preview bounded, and expose every outstanding action to bulk controls.
    .filter((item, index) => index < 100 || webReplayActivityItemVisible(item));
}

function webReplayDiscordDiagnosticError(metadata: RawCaptureReplayMetadata): string | undefined {
  const reason = rawCaptureDiscordBlockedReason(metadata);
  if (reason === "result" && !metadata.discordResultReviewRequired) {
    return "The replay is online, but the website has not accepted its reviewed result for Discord. Automatic retries are paused; retry after the result or website issue is corrected, or stop Discord retries.";
  }
  if (reason === "setup") {
    return "The replay is online, but the website rejected the Discord sharing request. Automatic retries are paused; check sharing setup, then retry, or stop Discord retries.";
  }
  return metadata.discordShareError;
}

function webReplayDeliveryStage(metadata: RawCaptureReplayMetadata): WebReplayDeliveryStage {
  if (metadata.deliveryStage) return metadata.deliveryStage;
  if (metadata.processingStatus === "ready") return "ready";
  if (metadata.processingStatus === "failed" || metadata.uploadStatus === "too-large") return "failed";
  if (metadata.processingStatus === "processing") return "processing";
  if (metadata.processingStatus === "uploading") return "uploading";
  if (metadata.webReplayAutoUploadEligible === true) return "queued";
  return "captured";
}

function webReplayRecommendedAction(metadata: RawCaptureReplayMetadata): WebReplayRecommendedAction {
  if (metadata.discordResultReviewRequired) return "review-result";
  if (rawCaptureDiscordBlockedReason(metadata)) return "retry";
  if (
    metadata.lastErrorCode === "replay_capture_missing_mulligan" ||
    webReplayIncompleteOverrideAllowed(metadata.error || "")
  ) {
    return "upload-incomplete";
  }
  if (metadata.lastErrorClass === "authentication") return "reconnect-account";
  if (
    metadata.deliveryStage === "paused" &&
    (Boolean(metadata.nextRetryAt) || Boolean(metadata.error))
  ) {
    return "retry";
  }
  if (metadata.processingStatus === "ready" && isRiftLiteReplayV2Url(metadata.uploadUrl)) {
    return "open-replay";
  }
  if (
    metadata.deliveryStage === "completing" &&
    metadata.processingStatus === "processing" &&
    metadata.nextRetryAt
  ) {
    return "retry";
  }
  if (["authenticating", "initializing", "uploading", "completing", "processing"].includes(
    webReplayDeliveryStage(metadata)
  )) {
    return "wait";
  }
  if (metadata.nextRetryAt || ["network", "server", "unknown"].includes(metadata.lastErrorClass || "")) {
    return "retry";
  }
  if (metadata.processingStatus === "failed" || metadata.uploadStatus === "failed" || metadata.uploadStatus === "too-large") {
    return "remove-from-queue";
  }
  return metadata.webReplayAutoUploadEligible === true ? "wait" : "none";
}

export function webReplayIncompleteOverrideAllowed(error: string): boolean {
  const normalized = error.trim().replace(/\s+/g, " ");
  return /^RiftLite replay complete 422: Replay capture is incomplete: The replay did not capture the opening mulligan\.$/i
    .test(normalized);
}

function replayV2MissingOpeningMulligan(body: Record<string, unknown> | null, fallbackMessage: string): boolean {
  const errorObject = readObject(body?.error);
  const code = readStringDeep(errorObject, ["code"]) || readStringDeep(body, ["code"]);
  return code === "replay_capture_missing_mulligan" || webReplayIncompleteOverrideAllowed(fallbackMessage);
}

function normalizeDiagnosticCaptureSessionId(value: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized.length > 160 || /[\u0000-\u001f\u007f/\\]/.test(normalized)) {
    throw new Error("The Web Replay capture identifier is invalid.");
  }
  return normalized;
}

function rawCaptureMetadataRemovedFromUploadQueue(
  metadata: RawCaptureReplayMetadata,
  reason: NonNullable<RawCaptureReplayMetadata["uploadQueueRemoval"]>["reason"] = "user-kept-local",
  updatedAt = new Date().toISOString()
): RawCaptureReplayMetadata {
  if (
    metadata.uploadStatus === "disabled" && metadata.webReplayAutoUploadEligible !== true &&
    metadata.webReplayDiscordShareEligible !== true && metadata.processingStatus === "pending" &&
    !metadata.error && metadata.uploadQueueRemoval
  ) return metadata;
  return {
    ...metadata,
    uploadQueueRemoval: {
      removedAt: updatedAt,
      reason,
      uploadStatus: metadata.uploadStatus,
      processingStatus: metadata.processingStatus,
      attemptCount: metadata.attemptCount,
      lastUploadAttemptAt: metadata.lastUploadAttemptAt,
      lastHttpStatus: metadata.lastHttpStatus,
      lastErrorCode: metadata.lastErrorCode,
      lastErrorClass: metadata.lastErrorClass,
      error: metadata.error,
      uploadId: metadata.uploadId,
      uploadUrl: metadata.uploadUrl,
      partialWarnings: metadata.partialWarnings?.slice()
    },
    uploadStatus: "disabled",
    uploadUrl: undefined,
    uploadId: undefined,
    statusEndpoint: undefined,
    uploadedAt: undefined,
    processingStatus: "pending",
    processingUpdatedAt: updatedAt,
    deliveryStage: "captured",
    attemptCount: 0,
    lastUploadAttemptAt: undefined,
    nextRetryAt: undefined,
    lastHttpStatus: undefined,
    lastErrorCode: undefined,
    lastErrorClass: undefined,
    remoteStatusCheckedAt: undefined,
    partialWarnings: undefined,
    error: undefined,
    webReplayAutoUploadEligible: false,
    webReplayDiscordShareEligible: false,
    webReplayDiscordShareHubIds: undefined,
    discordShareStatus: undefined,
    discordShareError: undefined
  };
}

function rawCaptureUploadAttemptAt(metadata: RawCaptureReplayMetadata | undefined): number {
  // Ready replays can keep retrying Discord long after their original upload.
  // Rotate by the latest work on any delivery lane so they cannot starve a
  // newer capture that still needs its first upload or completion request.
  return Math.max(
    rawCaptureTimestamp(metadata?.lastUploadAttemptAt) ?? 0,
    rawCaptureTimestamp(metadata?.remoteStatusCheckedAt) ?? 0,
    rawCaptureTimestamp(metadata?.discordLastAttemptAt) ?? 0
  );
}

function rawCaptureAutoUploadRetryReady(metadata: RawCaptureReplayMetadata): boolean {
  const nextRetryAt = rawCaptureTimestamp(metadata.nextRetryAt);
  if (nextRetryAt !== null) {
    return Date.now() >= nextRetryAt;
  }
  if (["capture", "validation", "storage"].includes(metadata.lastErrorClass || "")) {
    return false;
  }
  // Discord delivery has its own retry clock. Reviewing a result can release
  // an already-ready replay without waiting for the old upload cooldown.
  if (metadata.processingStatus === "ready" && metadata.discordShareStatus && metadata.discordShareStatus !== "shared") {
    if (metadata.discordResultReviewRequired || rawCaptureDiscordBlockedReason(metadata) === "result") return true;
    const discordAttempt = rawCaptureTimestamp(metadata.discordLastAttemptAt);
    return discordAttempt === null || Date.now() - discordAttempt >= RAW_CAPTURE_AUTO_UPLOAD_RETRY_COOLDOWN_MS;
  }
  const lastAttemptAt = rawCaptureTimestamp(metadata.lastUploadAttemptAt);
  return lastAttemptAt === null ||
    Date.now() - lastAttemptAt >= RAW_CAPTURE_AUTO_UPLOAD_RETRY_COOLDOWN_MS;
}

function rawCaptureRemoteStatusCheckReady(metadata: RawCaptureReplayMetadata): boolean {
  if (!metadata.uploadId || !["pending", "uploading", "processing"].includes(metadata.processingStatus || "")) {
    return false;
  }
  const nextRetryAt = rawCaptureTimestamp(metadata.nextRetryAt);
  return nextRetryAt !== null && Date.now() >= nextRetryAt;
}

function rawCaptureStaleProcessingReady(metadata: RawCaptureReplayMetadata, forceRetry: boolean): boolean {
  if (!metadata.processingStatus || !["uploading", "processing", "pending"].includes(metadata.processingStatus)) {
    return false;
  }
  if (forceRetry) return true;
  const updatedAt = rawCaptureTimestamp(metadata.processingUpdatedAt) ?? rawCaptureTimestamp(metadata.lastUploadAttemptAt);
  return updatedAt !== null && Date.now() - updatedAt >= RAW_CAPTURE_STALE_PROCESSING_MS;
}

function rawCaptureMatchSummaryResolved(summary: RawCaptureMatchSummary | undefined): boolean {
  return Boolean(summary && summary.result !== "incomplete");
}

function rawCaptureMatchSummariesEqual(
  left: RawCaptureMatchSummary | undefined,
  right: RawCaptureMatchSummary
): boolean {
  return Boolean(left && JSON.stringify(left) === JSON.stringify(right));
}

function normalizedRawCaptureTimestamp(value: unknown): string | undefined {
  const timestamp = rawCaptureTimestamp(value);
  return timestamp === null ? undefined : new Date(timestamp).toISOString();
}

function rawCaptureTimestamp(value: unknown): number | null {
  const timestamp = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Date.parse(value)
      : Number.NaN;
  return Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= RAW_CAPTURE_MAX_DATE_MS
    ? timestamp
    : null;
}

function identityEquals(left: string, right: string): boolean {
  return Boolean(left && right && left.trim().toLowerCase() === right.trim().toLowerCase());
}

function rawCaptureTransportKeys(requestUrl: string, socketId: string): string[] {
  const keys = requestUrl ? [`${requestUrl}\u0000${socketId}`] : [];
  keys.push(`socket\u0000${socketId}`);
  return keys;
}

function rawCaptureReplayIdentity(
  replay: ReplayRecord,
  explicitIdentity: RawCaptureFinishIdentity
): RawCaptureReplayIdentity {
  const evidence: unknown[] = [replay.events, replay.matchSnapshot];
  const rawCapture = replay.rawCapture;
  return {
    localMatchId: replay.matchId,
    localReplayId: replay.id,
    playedMarkers: atlasPlayedMarkers(replay.matchSnapshot?.atlasHistoryMarkers ?? explicitIdentity.atlasHistoryMarkers,
      replay.matchSnapshot?.games ?? explicitIdentity.match?.games),
    captureSessionIds: uniqueIdentityValues([
      explicitIdentity.captureSessionId,
      rawCapture?.captureSessionId,
      ...collectStringValuesDeep(evidence, ["captureSessionId", "capture_session_id"])
    ]),
    roomCodes: uniqueIdentityValues([
      explicitIdentity.roomCode,
      ...(explicitIdentity.roomCodes ?? []),
      rawCapture?.roomCode,
      ...(rawCapture?.roomCodes ?? []),
      ...collectStringValuesDeep(evidence, [
        "roomCode",
        "room_code",
        "gameInstanceId",
        "previousRoomCode",
        "previous_room_code",
        "previousGameInstanceId"
      ])
    ]),
    seriesIds: uniqueIdentityValues([
      explicitIdentity.seriesId,
      rawCapture?.seriesId,
      ...collectStringValuesDeep(evidence, ["seriesId", "series_id", "matchSeriesId"])
    ]),
    matchIds: uniqueIdentityValues([
      explicitIdentity.matchId,
      ...(explicitIdentity.matchIds ?? []),
      explicitIdentity.localMatchId,
      replay.matchId,
      ...collectStringValuesDeep(evidence, ["matchId", "match_id"])
    ]),
    replayIds: uniqueIdentityValues([
      explicitIdentity.replayId,
      ...(explicitIdentity.replayIds ?? []),
      explicitIdentity.localReplayId,
      replay.id,
      ...collectStringValuesDeep(evidence, ["replayId", "replay_id"])
    ])
  };
}

function rawCaptureFinishIdentityValues(identity: RawCaptureFinishIdentity): RawCaptureReplayIdentity {
  return {
    localMatchId: identity.localMatchId,
    localReplayId: identity.localReplayId,
    playedMarkers: atlasPlayedMarkers(identity.atlasHistoryMarkers, identity.match?.games),
    captureSessionIds: uniqueIdentityValues([identity.captureSessionId]),
    roomCodes: uniqueIdentityValues([identity.roomCode, ...(identity.roomCodes ?? [])]),
    seriesIds: uniqueIdentityValues([identity.seriesId]),
    matchIds: uniqueIdentityValues([
      identity.matchId,
      ...(identity.matchIds ?? []),
      identity.localMatchId
    ]),
    replayIds: uniqueIdentityValues([
      identity.replayId,
      ...(identity.replayIds ?? []),
      identity.localReplayId
    ])
  };
}

function atlasPlayedMarkers(markers: AtlasHistoryMarker[] | undefined, games: { gameNumber: number }[] | undefined): AtlasHistoryMarker[] | null {
  if (!markers?.length) return [];
  if (!Array.isArray(markers) || markers.length > 6) return null;
  const played = new Map<number, AtlasHistoryMarker>();
  for (const value of markers) {
    const [marker] = normalizeAtlasHistoryMarkers([value]);
    if (!marker || (games?.length && !games.some(game => game.gameNumber === marker.gameNumber))) return null;
    if (!marker.roomCode) continue;
    const previous = played.get(marker.gameNumber);
    if (previous && (previous.startedAt !== marker.startedAt || !identityEquals(previous.roomCode, marker.roomCode))) return null;
    played.set(marker.gameNumber, marker);
  }
  const ordered = [...played.values()].sort((left, right) => left.gameNumber - right.gameNumber);
  if (ordered.some((marker, index) => index > 0 && ordered[index - 1].startedAt >= marker.startedAt)) return null;
  return ordered;
}

function rawCaptureMatchesPlayedMarkers(
  markers: AtlasHistoryMarker[], rooms: (string | undefined)[], firstSeenAt: number | null, lastSeenAt: number | null,
  window: RawCaptureTemporalWindow | null
): boolean {
  if (firstSeenAt === null || lastSeenAt === null) return false;
  return markers.every(({ startedAt, roomCode }) =>
    rooms.some(room => room && identityEquals(room, roomCode)) &&
    startedAt >= firstSeenAt - RAW_CAPTURE_TEMPORAL_MAX_PRELUDE_MS && startedAt <= lastSeenAt + RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS &&
    (!window || (startedAt >= window.startedAt - RAW_CAPTURE_TEMPORAL_MAX_PRELUDE_MS && startedAt <= window.completedAt + RAW_CAPTURE_TEMPORAL_MAX_END_GAP_MS))
  );
}

function collectStringValuesDeep(value: unknown, keys: string[], depth = 0): string[] {
  if (depth > 7 || value === null || typeof value !== "object") {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectStringValuesDeep(item, keys, depth + 1));
  }
  const object = value as Record<string, unknown>;
  const results: string[] = [];
  for (const [key, nested] of Object.entries(object)) {
    if (keys.includes(key) && typeof nested === "string" && nested.trim()) {
      results.push(nested.trim());
    }
    if (nested && typeof nested === "object") {
      results.push(...collectStringValuesDeep(nested, keys, depth + 1));
    }
  }
  return results;
}

function uniqueIdentityValues(values: Array<string | undefined>): string[] {
  const unique: string[] = [];
  for (const value of values) {
    if (value) {
      rememberRawCaptureIdentity(unique, value);
    }
  }
  return unique;
}

function buildFilterStats(messages: RawCaptureFrame[]): RawCaptureFilterStats {
  const stats: RawCaptureFilterStats = {
    policyVersion: RAW_CAPTURE_FILTER_POLICY_VERSION,
    keptCount: 0,
    droppedCount: 0,
    droppedBytes: 0,
    byType: {}
  };
  for (const message of messages) {
    const type = message.type || "unknown";
    stats.byType[type] ??= { kept: 0, dropped: 0 };
    if (message.drop) {
      stats.byType[type].dropped += 1;
      stats.droppedCount += 1;
      stats.droppedBytes += Buffer.byteLength(message.raw || "", "utf8");
    } else {
      stats.byType[type].kept += 1;
      stats.keptCount += 1;
    }
  }
  return stats;
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return readObject(parsed);
  } catch {
    return null;
  }
}

function readObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readStringDeep(value: unknown, keys: string[], depth = 0): string {
  const object = readObject(value);
  if (!object || depth > 4) {
    return "";
  }
  for (const key of keys) {
    const direct = object[key];
    if (typeof direct === "string" && direct.trim()) {
      return direct.trim();
    }
  }
  for (const nested of Object.values(object)) {
    const found = readStringDeep(nested, keys, depth + 1);
    if (found) {
      return found;
    }
  }
  return "";
}

function readNumberDeep(value: unknown, keys: string[], depth = 0): number | undefined {
  const object = readObject(value);
  if (!object || depth > 4) {
    return undefined;
  }
  for (const key of keys) {
    const direct = object[key];
    if (typeof direct === "number" && Number.isFinite(direct)) {
      return direct;
    }
    if (typeof direct === "string" && direct.trim() && Number.isFinite(Number(direct))) {
      return Number(direct);
    }
  }
  for (const nested of Object.values(object)) {
    const found = readNumberDeep(nested, keys, depth + 1);
    if (typeof found === "number") {
      return found;
    }
  }
  return undefined;
}

function extractUploadUrl(body: Record<string, unknown> | null, location: string): string {
  const candidates = [
    location,
    readStringDeep(body, ["url", "replayUrl", "link", "href", "location"])
  ];
  return candidates.find((candidate) => /^https?:\/\//i.test(candidate)) ?? "";
}

function extractUploadId(body: Record<string, unknown> | null, uploadUrl: string): string {
  const id = readStringDeep(body, ["id", "replayId", "slug"]);
  if (id) {
    return id;
  }
  return uploadUrl.split("/").filter(Boolean).at(-1) ?? "";
}

function rawCaptureJournalContains(
  complete: ActiveRawCaptureSession,
  candidate: ActiveRawCaptureSession,
  sameCapture: boolean
): boolean {
  const fingerprint = (frame: RawCaptureFrame): string => JSON.stringify([
    frame.ts, frame.dir, frame.socketId ?? null, frame.type ?? null, frame.raw,
    frame.drop ?? false, frame.dropReason ?? null
  ]);
  if (normalizeRiftLiteAccountUid(complete.webReplayAutoUploadAccountUid) !==
      normalizeRiftLiteAccountUid(candidate.webReplayAutoUploadAccountUid) ||
    normalizeRiftLiteAccountUid(complete.webReplayDiscordShareAccountUid) !==
      normalizeRiftLiteAccountUid(candidate.webReplayDiscordShareAccountUid) ||
    !sameStringSet(complete.webReplayDiscordShareHubIds, candidate.webReplayDiscordShareHubIds)) return false;
  if (sameCapture) {
    // Different capture-time owners/consent are never reconciled from whichever
    // file happens to be longest. The original sharing boundary must survive.
    if (complete.captureSessionId !== candidate.captureSessionId ||
      (complete.provisional && !candidate.provisional) ||
      candidate.sourceCaptureSessionIds.some((id) => !complete.sourceCaptureSessionIds.includes(id))) return false;
    return candidate.frames.every((frame, index) => complete.frames[index] &&
      fingerprint(frame) === fingerprint(complete.frames[index]));
  }
  // Merging renumbers seq and can interleave sockets. Compare a multiset of
  // original frames, retaining real repeated actions as separate occurrences.
  const remaining = new Map<string, number>();
  for (const frame of complete.frames) {
    const key = fingerprint(frame);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  for (const frame of candidate.frames) {
    const key = fingerprint(frame);
    const count = remaining.get(key) ?? 0;
    if (!count) return false;
    remaining.set(key, count - 1);
  }
  return true;
}

async function rawCaptureDirectory(settings: UserSettings): Promise<string> {
  const directory = rawCaptureDirectoryPath(settings);
  await mkdir(directory, { recursive: true });
  return directory;
}

function rawCaptureDirectoryPath(settings: UserSettings): string {
  const base = settings.replayDirectory || join(app.getPath("documents"), "RiftLite", "Replay Bundles");
  return join(base, "Raw Capture");
}

function safeFileComponent(value: string): string {
  return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/\s+/g, "-").slice(0, 80) || "raw-capture";
}

function truncateForUi(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function appVersion(): string {
  try {
    return app?.getVersion?.() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}
