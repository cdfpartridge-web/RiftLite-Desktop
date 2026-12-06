import { app } from "electron";
import { notebookAfterReviewSave } from "../../shared/reviewPlayNotes.js";
import type { ReplayLibraryMetadataPatch } from "../../shared/types.js";
import { copyFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import initSqlJs, { type Database, type SqlJsStatic } from "sql.js";
import { deckNotebookWithCurrentVersion, deckSnapshotHash, emptyDeckNotebook, normalizeDeckNotebook, enrichDeckNotebookForDeck } from "../../shared/deckNotebook.js";
import { normalizeLegendName } from "../../shared/legendNames.js";
import { deckContentFingerprint, deckImportSnapshot, deckSourceUrlKey } from "../../shared/deckImport.js";
import type { DeckImportChoice, DeckImportResult } from "../../shared/types.js";
import { atlasHistoryForMatch, normalizeAtlasMatchHistory, normalizeAtlasHistoryMarkers, type AtlasMatchHistory, type AtlasHistoryMarker } from "../../shared/atlasHistory.js";
import { buildCombinedBo3Match, buildMatchCombinePreview, markOriginalAsCombined, restoreCombinedOriginal, type MatchCombinePreview, type MatchCombineSavePayload } from "../../shared/matchCombine.js";
import { createDefaultSettings, DEFAULT_RAW_CAPTURE_ENDPOINT } from "../../shared/settingsDefaults.js";
import { replayWithIntelligence } from "../../shared/replayIntelligence.js";
import type { CaptureEvent, DeckNotebook, ImportSummary, MatchDraft, ReplayFolder, ReplayRecord, RiftLiteBackupFile, RiftLiteBackupOptions, SavedDeck, UserSettings } from "../../shared/types.js";
import { sanitizeBackupFile } from "./backupSanitizer.js";
import { redactCorruptSettingsText, redactSensitiveSettings, sensitiveCredentialPatch, stripLegacyHubSecrets, type ProtectedSettingsResult, type SecureCredentialVault } from "./secureCredentialVault.js";
import {
  ReplayPayloadStore,
  assertReplayPayloadAvailable,
  replayPayloadFieldsShareIdentity,
  replayPayloadReference,
  storedReplayWithReference,
  withoutReplayPayloadReference,
  type StoredReplayRecord
} from "./replayPayloadStore.js";

interface PersistedState {
  settings?: Partial<UserSettings>;
  matches?: MatchDraft[];
}

interface AtomicDatabaseMutationOptions<T> {
  recordCloudEdit?: boolean;
  invalidateMatches?: boolean;
  invalidateReplays?: boolean;
  onCommitted?: (result: T) => void;
  skipPrewriteBackup?: boolean;
  operationName?: string;
}

const pendingCloudEditKey = (accountUid: string) => `account-cloud-pending-edit-v1:${accountUid}`;

function recordPendingCloudEdit(db: Database, settings: UserSettings): void {
  db.run("INSERT OR REPLACE INTO store_metadata (key, value, updated_at) VALUES (?, ?, ?)",
    [pendingCloudEditKey(settings.accountUid), randomUUID(), Date.now()]);
}

export interface StorePerformanceEvent {
  operation: string;
  durationMs: number;
  databaseBytes: number;
  candidateBytes: number;
}

const require = createRequire(import.meta.url);
const DATABASE_BACKUP_RETENTION = 10;
const DATABASE_BACKUP_MIN_INTERVAL_MS = 5 * 60 * 1000;
const REPLAY_PAYLOAD_FILE_PATTERN = /^[a-f0-9]{20}-[a-f0-9]{64}\.json\.gz$/;
const ENHANCED_INSIGHTS_CLEAR_CUTOFF_METADATA_KEY = "enhanced-insights-clear-cutoff-v1";
const UUID_FILE_PART_PATTERN = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const LEGACY_IMPORT_METADATA_KEY = "legacy-import-fingerprint-v1";
const CLOUD_PUBLICATION_KEY = "pending-account-cloud-publication-v1";
const STORED_PAYLOAD_MIGRATION_METADATA_KEY = "stored-payload-migration-version";
const STORED_PAYLOAD_MIGRATION_VERSION = "1";
const OLD_RAW_CAPTURE_ENDPOINT = "https://test.riftreplay.com/api/v1/replays";
const PRIVATE_HUB_WEB_REPLAY_GRANT_RETRY_LIMIT = 2_000;

function normalizeReplayVideoMode(_value: unknown): UserSettings["replayVideoMode"] {
  return "game-frame";
}

function normalizeDefaultGamePlatform(value: unknown): UserSettings["defaultGamePlatform"] {
  return value === "atlas" ? "atlas" : "tcga";
}

function normalizeHomeDeckThemeEnabled(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeReplayFramePreset(value: unknown): UserSettings["replayFramePreset"] {
  return value === "light" || value === "detailed" ? value : "standard";
}

function normalizePrivateHubWebReplayGrantRetries(
  value: unknown
): NonNullable<UserSettings["privateHubWebReplayGrantRetries"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value)
    .map(([key, candidate]) => {
      if (!key || !candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
      const retry = candidate as Record<string, unknown>;
      const attempts = Math.max(1, Math.min(6, Math.trunc(Number(retry.attempts)) || 1));
      const nextAttemptAt = typeof retry.nextAttemptAt === "string" && Number.isFinite(Date.parse(retry.nextAttemptAt))
        ? retry.nextAttemptAt
        : "";
      const updatedAt = typeof retry.updatedAt === "string" && Number.isFinite(Date.parse(retry.updatedAt))
        ? retry.updatedAt
        : nextAttemptAt;
      if (!nextAttemptAt || !updatedAt) return null;
      const status = Number(retry.status);
      return [key, {
        attempts,
        nextAttemptAt,
        terminal: retry.terminal === true,
        ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
        ...(typeof retry.code === "string" && retry.code.trim()
          ? { code: retry.code.trim().slice(0, 80) }
          : {}),
        updatedAt
      }] as const;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((left, right) => Date.parse(left[1].updatedAt) - Date.parse(right[1].updatedAt))
    .slice(-PRIVATE_HUB_WEB_REPLAY_GRANT_RETRY_LIMIT);
  return Object.fromEntries(entries);
}

function uniqueReplayCustomFlagTypes(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const label = String(item ?? "").trim().replace(/\s+/g, " ");
    const key = label.toLowerCase();
    if (!label || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(label.slice(0, 48));
  }
  return result.slice(0, 24);
}

function normalizeReplayFolders(value: unknown): ReplayFolder[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  const normalized: ReplayFolder[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    const folder = candidate as Partial<ReplayFolder>;
    const id = typeof folder.id === "string" ? folder.id.trim().slice(0, 120) : "";
    const name = typeof folder.name === "string" ? folder.name.trim().replace(/\s+/g, " ").slice(0, 64) : "";
    const nameKey = name.toLocaleLowerCase();
    if (!id || !name || ids.has(id) || names.has(nameKey)) {
      continue;
    }
    const createdAt = typeof folder.createdAt === "string" && Number.isFinite(Date.parse(folder.createdAt))
      ? folder.createdAt
      : new Date().toISOString();
    const updatedAt = typeof folder.updatedAt === "string" && Number.isFinite(Date.parse(folder.updatedAt))
      ? folder.updatedAt
      : createdAt;
    ids.add(id);
    names.add(nameKey);
    normalized.push({ id, name, createdAt, updatedAt });
    if (normalized.length >= 100) {
      break;
    }
  }
  return normalized;
}

function normalizeRawCaptureSettings(value: unknown, fallback = createDefaultSettings().rawCapture): UserSettings["rawCapture"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return fallback;
  }
  const raw = value as Partial<UserSettings["rawCapture"]>;
  const endpointValue = typeof raw.endpoint === "string" && raw.endpoint.trim()
    ? raw.endpoint.trim()
    : DEFAULT_RAW_CAPTURE_ENDPOINT;
  const endpoint = endpointValue === OLD_RAW_CAPTURE_ENDPOINT ? DEFAULT_RAW_CAPTURE_ENDPOINT : endpointValue;
  const storedVisibility = (raw as Record<string, unknown>).visibility;
  const rawVisibility = typeof storedVisibility === "string" ? storedVisibility : "";
  const hasSeparateUploadConsent = typeof raw.uploadEnabled === "boolean";
  const hasWebReplayUploadConsent = typeof raw.webReplayAutoUploadEnabled === "boolean";
  const webReplayAutoUploadAccountUid = hasWebReplayUploadConsent && typeof raw.webReplayAutoUploadAccountUid === "string"
    ? raw.webReplayAutoUploadAccountUid.trim()
    : "";
  const hasTcgaWebReplayUploadConsent = typeof raw.tcgaWebReplayAutoUploadEnabled === "boolean";
  const tcgaWebReplayAutoUploadAccountUid = hasTcgaWebReplayUploadConsent && typeof raw.tcgaWebReplayAutoUploadAccountUid === "string"
    ? raw.tcgaWebReplayAutoUploadAccountUid.trim()
    : "";
  const hasDiscordShareConsent = typeof raw.webReplayDiscordShareEnabled === "boolean";
  const webReplayDiscordShareAccountUid = hasDiscordShareConsent && typeof raw.webReplayDiscordShareAccountUid === "string"
    ? raw.webReplayDiscordShareAccountUid.trim()
    : "";
  const webReplayDiscordShareHubIds = hasDiscordShareConsent && Array.isArray(raw.webReplayDiscordShareHubIds)
    ? Array.from(new Set(raw.webReplayDiscordShareHubIds.map((value) => String(value ?? "").trim()).filter(Boolean))).slice(0, 10)
    : [];
  const visibility = hasSeparateUploadConsent && rawVisibility === "public"
    ? "public"
    : hasSeparateUploadConsent && (rawVisibility === "unlisted" || rawVisibility === "friends")
      ? "unlisted"
      : "private";
  return {
    // Legacy raw-capture settings predate separate capture/upload consent and
    // lived behind hidden UI. Treat them as opted out during normalization.
    enabled: hasSeparateUploadConsent && raw.enabled === true,
    webReplayAutoUploadEnabled: hasWebReplayUploadConsent && raw.webReplayAutoUploadEnabled === true,
    webReplayAutoUploadAccountUid,
    tcgaWebReplayAutoUploadEnabled: hasTcgaWebReplayUploadConsent && raw.tcgaWebReplayAutoUploadEnabled === true,
    tcgaWebReplayAutoUploadAccountUid,
    webReplayDiscordShareEnabled: hasDiscordShareConsent && raw.webReplayDiscordShareEnabled === true,
    webReplayDiscordShareAccountUid,
    webReplayDiscordShareHubIds,
    uploadEnabled: hasSeparateUploadConsent && raw.uploadEnabled === true,
    endpoint,
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
    visibility
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseJsonToken<T>(token: string): T | undefined {
  try {
    return JSON.parse(token) as T;
  } catch {
    return undefined;
  }
}

function recoverSettingsFromCorruptJson(value: string): Partial<UserSettings> {
  const recovered: Record<string, unknown> = {};
  const keys = Object.keys(createDefaultSettings()) as Array<keyof UserSettings>;
  for (const key of keys) {
    if (key === "overlayDisplay" || key === "activeHubs" || key === "activeTeams") {
      continue;
    }
    const pattern = new RegExp(
      `"${escapeRegExp(String(key))}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|true|false|null|-?\\d+(?:\\.\\d+)?)`
    );
    const match = value.match(pattern);
    if (!match) {
      continue;
    }
    const parsed = parseJsonToken<unknown>(match[1]);
    if (parsed !== undefined) {
      recovered[key] = parsed;
    }
  }

  const activeHubsMatch = value.match(/"activeHubs"\s*:\s*(\[[^\]]*\])/);
  if (activeHubsMatch) {
    const parsed = parseJsonToken<unknown>(activeHubsMatch[1]);
    if (Array.isArray(parsed)) {
      recovered.activeHubs = parsed;
    }
  }

  const activeTeamsMatch = value.match(/"activeTeams"\s*:\s*(\[[^\]]*\])/);
  if (activeTeamsMatch) {
    const parsed = parseJsonToken<unknown>(activeTeamsMatch[1]);
    if (Array.isArray(parsed)) {
      recovered.activeTeams = parsed;
    }
  }

  const overlayMatch = value.match(/"overlayDisplay"\s*:\s*(\{[^{}]*\})/);
  if (overlayMatch) {
    const parsed = parseJsonToken<unknown>(overlayMatch[1]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      recovered.overlayDisplay = parsed;
    }
  }

  return recovered as Partial<UserSettings>;
}

export class RiftLiteStore {
  private readonly dbPath: string;
  private readonly legacyJsonPath: string;
  private sql: SqlJsStatic | null = null;
  private db: Database | null = null;
  private loadPromise: Promise<void> | null = null;
  private settingsCache: UserSettings | null = null;
  private matchesCache: MatchDraft[] | null = null;
  private matchesLoadPromise: Promise<MatchDraft[]> | null = null;
  private replaysCache: ReplayRecord[] | null = null;
  private replaysLoadPromise: Promise<ReplayRecord[]> | null = null;
  private replaysCacheGeneration = 0;
  private lastDatabaseBackupAt = 0;
  private persistQueue: Promise<void> = Promise.resolve();
  private databaseOperationQueue: Promise<void> = Promise.resolve();
  private databaseMutationVersion = 0;
  private restoreInProgress = false;
  private readonly activeDatabaseStagingPaths = new Set<string>();
  private settingsMutationQueue: Promise<void> = Promise.resolve();
  private legacyJsonPendingFinalization = false;
  private readonly replayPayloadStore: ReplayPayloadStore;
  private performanceReporter: ((event: StorePerformanceEvent) => void) | null = null;

  constructor(
    dbPath = join(app.getPath("userData"), "riftlite-v06.sqlite"),
    legacyJsonPath = join(app.getPath("userData"), "riftlite-v06-store.json"),
    private readonly credentialVault?: SecureCredentialVault,
    private readonly legacyImportEnabled = false,
    private readonly legacyDatabasePath = join(homedir(), ".riftlite", "riftlite.db")
  ) {
    this.dbPath = dbPath;
    this.legacyJsonPath = legacyJsonPath;
    this.replayPayloadStore = new ReplayPayloadStore(join(dirname(dbPath), "replay-payloads"));
  }

  async load(): Promise<void> {
    if (this.db) {
      return;
    }
    if (!this.loadPromise) {
      this.loadPromise = this.open();
    }
    await this.loadPromise;
  }

  async getSettings(): Promise<UserSettings> {
    if (this.settingsCache) {
      return this.settingsCache;
    }
    const db = await this.database();
    const row = db.exec("SELECT value_json FROM settings WHERE key='settings'")[0]?.values[0]?.[0];
    let parsed: Partial<UserSettings> = {};
    let repairedCorruptSettings = false;
    if (typeof row === "string") {
      try {
        parsed = JSON.parse(row) as Partial<UserSettings>;
      } catch (error) {
        repairedCorruptSettings = true;
        parsed = recoverSettingsFromCorruptJson(row);
        console.warn("RiftLite settings JSON was corrupt and has been repaired", error);
        await this.backupCorruptSettings(row);
      }
    }
    const legacyHubSecretWasPresent = Array.isArray(parsed.activeHubs) &&
      parsed.activeHubs.some((hub) => Boolean(hub?.passwordHash));
    const normalized = this.normalizeSettings(parsed, typeof row !== "string");
    const protectedSettings = this.credentialVault
      ? await this.credentialVault.reconcile(normalized)
      : {
          runtimeSettings: normalized,
          persistedSettings: normalized,
          protected: false,
          storageChanged: legacyHubSecretWasPresent
        };
    protectedSettings.storageChanged = protectedSettings.storageChanged || legacyHubSecretWasPresent;
    this.settingsCache = protectedSettings.runtimeSettings;
    if (repairedCorruptSettings || protectedSettings.storageChanged) {
      db.run("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
        "settings",
        JSON.stringify(protectedSettings.persistedSettings),
        Date.now()
      ]);
      await this.persist({ skipPrewriteBackup: protectedSettings.protected && protectedSettings.storageChanged });
    }
    return this.settingsCache;
  }

  private normalizeSettings(parsed: Partial<UserSettings>, newProfile = false): UserSettings {
    const defaults = createDefaultSettings();
    // Fresh devices prefer local interactive capture. Older profiles without
    // these settings keep their former capture/video behaviour and privacy;
    // changing the fresh defaults must not silently opt an existing user in.
    const rawCaptureFallback: UserSettings["rawCapture"] = {
      ...defaults.rawCapture,
      enabled: newProfile ? defaults.rawCapture.enabled : false,
      visibility: newProfile ? defaults.rawCapture.visibility : "private"
    };
    return {
      ...defaults,
      ...parsed,
      defaultGamePlatform: normalizeDefaultGamePlatform((parsed as { defaultGamePlatform?: unknown }).defaultGamePlatform),
      homeDeckThemeEnabled: normalizeHomeDeckThemeEnabled((parsed as { homeDeckThemeEnabled?: unknown }).homeDeckThemeEnabled),
      showPlayToolbarInFullscreen: parsed.showPlayToolbarInFullscreen === true,
      replayKeyframesEnabled: typeof parsed.replayKeyframesEnabled === "boolean"
        ? parsed.replayKeyframesEnabled
        : newProfile ? defaults.replayKeyframesEnabled : true,
      replayVideoEnabled: typeof parsed.replayVideoEnabled === "boolean"
        ? parsed.replayVideoEnabled
        : newProfile ? defaults.replayVideoEnabled : true,
      replayVideoMode: normalizeReplayVideoMode((parsed as { replayVideoMode?: unknown }).replayVideoMode),
      replayFramePreset: normalizeReplayFramePreset((parsed as { replayFramePreset?: unknown }).replayFramePreset),
      overlayDisplay: { ...defaults.overlayDisplay, ...parsed.overlayDisplay },
      replayCustomFlagTypes: Array.isArray(parsed.replayCustomFlagTypes)
        ? uniqueReplayCustomFlagTypes(parsed.replayCustomFlagTypes)
        : defaults.replayCustomFlagTypes,
      replayFolders: normalizeReplayFolders(parsed.replayFolders),
      rawCapture: normalizeRawCaptureSettings((parsed as { rawCapture?: unknown }).rawCapture, rawCaptureFallback),
      deckTrackerPinnedCards: parsed.deckTrackerPinnedCards && typeof parsed.deckTrackerPinnedCards === "object" && !Array.isArray(parsed.deckTrackerPinnedCards)
        ? parsed.deckTrackerPinnedCards
        : {},
      activeHubs: stripLegacyHubSecrets({
        ...defaults,
        ...parsed,
        rawCapture: normalizeRawCaptureSettings((parsed as { rawCapture?: unknown }).rawCapture, rawCaptureFallback),
        activeHubs: Array.isArray(parsed.activeHubs) ? parsed.activeHubs : [],
        activeTeams: Array.isArray(parsed.activeTeams) ? parsed.activeTeams : []
      }).activeHubs,
      privateHubWebReplayGrantKeys: Array.isArray(parsed.privateHubWebReplayGrantKeys)
        ? [...new Set(parsed.privateHubWebReplayGrantKeys.filter((value): value is string => typeof value === "string" && value.length > 0))].slice(-10_000)
        : [],
      privateHubWebReplayGrantRetries: normalizePrivateHubWebReplayGrantRetries(parsed.privateHubWebReplayGrantRetries),
      activeTeams: Array.isArray(parsed.activeTeams) ? parsed.activeTeams : []
    };
  }

  private async backupCorruptSettings(value: string): Promise<void> {
    const backupPath = join(dirname(this.dbPath), `riftlite-settings-corrupt-${Date.now()}.json`);
    await writeFile(backupPath, redactCorruptSettingsText(value), "utf8").catch(() => undefined);
  }

  async saveSettings(patch: Partial<UserSettings>, options: { recordCloudEdit?: boolean } = {}): Promise<UserSettings> {
    return this.enqueueSettingsMutation(() => patch, options.recordCloudEdit);
  }

  private onAccountCloudEdit?: () => void;

  async observeAccountCloudEdits(listener: () => void): Promise<void> {
    this.onAccountCloudEdit = listener;
    const settings = await this.getSettings();
    if (settings.accountCloudSyncEnabled && settings.accountUid && await this.getPendingAccountCloudRevision(settings.accountUid)) listener();
  }

  async getPendingAccountCloudRevision(accountUid: string): Promise<string | null> {
    return this.enqueueDatabaseRead("read-pending-cloud-edit", db => {
      const value = db.exec("SELECT value FROM store_metadata WHERE key=?", [pendingCloudEditKey(accountUid)])[0]?.values[0]?.[0];
      return typeof value === "string" ? value : null;
    });
  }

  async acknowledgeAccountCloudRevision(accountUid: string, revision: string): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("acknowledge-cloud-edit", db => {
      db.run("DELETE FROM store_metadata WHERE key=? AND value=?", [pendingCloudEditKey(accountUid), revision]);
    });
  }

  async readCloudPublicationReceipt(): Promise<string> {
    return this.enqueueDatabaseRead("read-cloud-publication", db =>
      String(db.exec("SELECT value FROM store_metadata WHERE key=?", [CLOUD_PUBLICATION_KEY])[0]?.values[0]?.[0] ?? ""));
  }

  /** Local to this installation. Backup exports and renderer settings omit store_metadata. */
  async writeCloudPublicationReceipt(value: string, guard: () => boolean): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("record-cloud-publication", db => {
      if (!guard()) throw new Error("The linked account changed before recording the cloud upload.");
      db.run("INSERT OR REPLACE INTO store_metadata (key,value,updated_at) VALUES (?,?,?)",
        [CLOUD_PUBLICATION_KEY, value, Date.now()]);
    });
  }

  async discardCloudPublicationReceipt(value: string): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("discard-cloud-publication", db => {
      db.run("DELETE FROM store_metadata WHERE key=? AND value=?", [CLOUD_PUBLICATION_KEY, value]);
    });
  }

  setPerformanceReporter(reporter: ((event: StorePerformanceEvent) => void) | null): void {
    this.performanceReporter = reporter;
  }

  async updateSettings(
    mutation: (current: Readonly<UserSettings>) => Partial<UserSettings>,
    options: { recordCloudEdit?: boolean } = {}
  ): Promise<UserSettings> {
    return this.enqueueSettingsMutation(mutation, options.recordCloudEdit);
  }

  private enqueueSettingsMutation(
    mutation: (current: Readonly<UserSettings>) => Partial<UserSettings>,
    recordCloudEdit = false
  ): Promise<UserSettings> {
    const operation = this.settingsMutationQueue.then(() => this.enqueueDatabaseOperation(async () => {
      const current = await this.getSettings();
      return this.withDatabaseRepair("save-settings", () => (
        this.saveSettingsUnlocked(mutation(current), current, recordCloudEdit)
      ));
    }));
    this.settingsMutationQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  private async saveSettingsUnlocked(
    patch: Partial<UserSettings>,
    current: UserSettings,
    recordCloudEdit: boolean
  ): Promise<UserSettings> {
    const protectedSettings = await this.prepareSettingsForSave(patch, current);
    const nextSettings = protectedSettings.runtimeSettings;
    const removedFolders = new Set(patch.replayFolders
      ? (current.replayFolders ?? []).filter(folder => !nextSettings.replayFolders?.some(next => next.id === folder.id)).map(folder => folder.id)
      : []);
    const sameAccount = current.accountUid === nextSettings.accountUid;
    const cloudEdit = recordCloudEdit && sameAccount && Boolean(current.accountUid && current.accountCloudSyncEnabled && nextSettings.accountCloudSyncEnabled);
    let databaseCommitted = false;
    try {
      return await this.runAtomicDatabaseMutation(
        async (db) => {
          if (current.accountUid && (!sameAccount || !nextSettings.accountCloudSyncEnabled)) {
            db.run("DELETE FROM store_metadata WHERE key=?", [pendingCloudEditKey(current.accountUid)]);
          }
          if (cloudEdit) recordPendingCloudEdit(db, nextSettings);
          if (removedFolders.size) {
            // Unfile current members, including recycled recordings, in the
            // same transaction as removing the folder from Settings.
            const rows = db.exec("SELECT id, data_json FROM replays")[0]?.values ?? [];
            for (const [id, raw] of rows) {
              const stored = this.parseStoredReplayMetadata(raw);
              if (!stored?.folderId || !removedFolders.has(stored.folderId)) continue;
              delete stored.folderId;
              db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(stored), id]);
            }
          }
          const next = protectedSettings.runtimeSettings;
          if (next.accountUid !== current.accountUid || next.accountCloudSyncDeviceId !== current.accountCloudSyncDeviceId ||
              next.accountCloudSyncRemoteGenerationId !== current.accountCloudSyncRemoteGenerationId ||
              (current.firebaseRefreshToken && !next.firebaseRefreshToken)) {
            db.run("DELETE FROM store_metadata WHERE key=?", [CLOUD_PUBLICATION_KEY]);
          }
          db.run("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
            "settings",
            JSON.stringify(protectedSettings.persistedSettings),
            Date.now()
          ]);
          return protectedSettings.runtimeSettings;
        },
        {
          invalidateReplays: removedFolders.size > 0,
          onCommitted: (runtimeSettings) => {
            databaseCommitted = true;
            this.settingsCache = runtimeSettings;
            if (cloudEdit) this.onAccountCloudEdit?.();
          }
        }
      );
    } catch (error) {
      if (!databaseCommitted && protectedSettings.rollbackVaultChange) {
        try {
          await protectedSettings.rollbackVaultChange();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "RiftLite could not save settings or restore the previous secure credential state. Reconnect the account before retrying."
          );
        }
      }
      throw error;
    }
  }

  private async prepareSettingsForSave(
    patch: Partial<UserSettings>,
    current: UserSettings
  ): Promise<ProtectedSettingsResult> {
    const defaultGamePlatform = Object.prototype.hasOwnProperty.call(patch, "defaultGamePlatform")
      ? normalizeDefaultGamePlatform((patch as { defaultGamePlatform?: unknown }).defaultGamePlatform)
      : current.defaultGamePlatform;
    const homeDeckThemeEnabled = Object.prototype.hasOwnProperty.call(patch, "homeDeckThemeEnabled")
      ? normalizeHomeDeckThemeEnabled((patch as { homeDeckThemeEnabled?: unknown }).homeDeckThemeEnabled, current.homeDeckThemeEnabled)
      : current.homeDeckThemeEnabled;
    const replayVideoMode = Object.prototype.hasOwnProperty.call(patch, "replayVideoMode")
      ? normalizeReplayVideoMode((patch as { replayVideoMode?: unknown }).replayVideoMode)
      : current.replayVideoMode;
    const replayFramePreset = Object.prototype.hasOwnProperty.call(patch, "replayFramePreset")
      ? normalizeReplayFramePreset((patch as { replayFramePreset?: unknown }).replayFramePreset)
      : current.replayFramePreset;
    const next: UserSettings = {
      ...current,
      ...patch,
      // The secure credential vault owns this transaction marker. Renderer or
      // restore patches cannot manufacture a credential/identity pairing.
      firebaseCredentialGeneration: current.firebaseCredentialGeneration,
      defaultGamePlatform,
      homeDeckThemeEnabled,
      showPlayToolbarInFullscreen: typeof patch.showPlayToolbarInFullscreen === "boolean"
        ? patch.showPlayToolbarInFullscreen
        : current.showPlayToolbarInFullscreen,
      replayVideoMode,
      replayFramePreset,
      replayCustomFlagTypes: Object.prototype.hasOwnProperty.call(patch, "replayCustomFlagTypes")
        ? uniqueReplayCustomFlagTypes(patch.replayCustomFlagTypes)
        : current.replayCustomFlagTypes,
      replayFolders: Object.prototype.hasOwnProperty.call(patch, "replayFolders")
        ? normalizeReplayFolders(patch.replayFolders)
        : current.replayFolders ?? [],
      rawCapture: Object.prototype.hasOwnProperty.call(patch, "rawCapture")
        ? normalizeRawCaptureSettings((patch as { rawCapture?: unknown }).rawCapture, current.rawCapture)
        : current.rawCapture,
      activeHubs: patch.activeHubs ? [...patch.activeHubs] : current.activeHubs,
      privateHubWebReplayGrantKeys: Object.prototype.hasOwnProperty.call(patch, "privateHubWebReplayGrantKeys")
        ? [...new Set((patch.privateHubWebReplayGrantKeys ?? []).filter((value) => typeof value === "string" && value.length > 0))].slice(-10_000)
        : current.privateHubWebReplayGrantKeys,
      privateHubWebReplayGrantRetries: Object.prototype.hasOwnProperty.call(patch, "privateHubWebReplayGrantRetries")
        ? normalizePrivateHubWebReplayGrantRetries(patch.privateHubWebReplayGrantRetries)
        : normalizePrivateHubWebReplayGrantRetries(current.privateHubWebReplayGrantRetries),
      activeTeams: patch.activeTeams ? [...patch.activeTeams] : current.activeTeams
    };
    const sanitizedNext = stripLegacyHubSecrets(next);
    return this.credentialVault
      ? await this.credentialVault.protectForSave(sanitizedNext, sensitiveCredentialPatch(patch))
      : {
          runtimeSettings: sanitizedNext,
          persistedSettings: sanitizedNext,
          protected: false,
          storageChanged: false
        };
  }

  async getMatches(): Promise<MatchDraft[]> {
    return (await this.readAllMatches()).filter((match) => !match.deletedAt);
  }

  async getDeletedMatches(): Promise<MatchDraft[]> {
    return [...(await this.readAllMatches())]
      .filter((match) => Boolean(match.deletedAt))
      .sort((a, b) => Date.parse(b.updatedAt || b.capturedAt) - Date.parse(a.updatedAt || a.capturedAt));
  }

  async saveMatch(draft: MatchDraft, confirmPlayNotes = false): Promise<MatchDraft> {
    const result = await this.writeMatch(draft, confirmPlayNotes ? "confirm" : "save");
    return result.match;
  }

  async importPhoneScorepadMatch(draft: MatchDraft): Promise<boolean> {
    if (draft.source !== "scorepad" || draft.status !== "pending-review" || !/^scorepad-phone-[a-z0-9-]{1,80}$/i.test(draft.id)) {
      throw new Error("Invalid phone Scorepad entry.");
    }
    const result = await this.writeMatch(draft, "phone-import");
    return result.created;
  }

  private writeMatch(draft: MatchDraft, mode: "save" | "confirm" | "phone-import"): Promise<{ match: MatchDraft; created: boolean }> {
    const now = new Date().toISOString();
    return this.enqueueAccountDataMutation("save-match", (db) => {
      const current = this.parseStoredMatch(db.exec("SELECT data_json FROM matches WHERE id=?", [draft.id])[0]?.values[0]?.[0]);
      // A phone may redeliver after a lost acknowledgement, including after
      // the player has edited, reviewed or deleted their local match.
      if (mode === "phone-import" && current) return { match: current, created: false };
      const candidate = { ...draft };
      if (mode === "confirm" && draft.status === "saved" && draft.importedPlayNotes) {
        const deckId = draft.importedPlayNotes.deckId;
        const deck = this.readSavedDeckFromDatabase(db, deckId);
        if (deck && current?.status !== "saved") {
          const notebook = this.readDeckNotebook(db, deckId);
          const cleaned = notebookAfterReviewSave(draft, notebook, deck);
          if (cleaned !== notebook) this.writeDeckNotebook(db, deckId, cleaned);
        }
        delete candidate.importedPlayNotes;
      }
      const next = compactMatchForStorage(applyEnhancedInsightsClearCutoffToMatch(
        db,
        normalizeStoredMatch({ ...candidate, atlasHistory: current?.atlasHistory ?? draft.atlasHistory, atlasHistoryMarkers: current?.atlasHistoryMarkers ?? draft.atlasHistoryMarkers, updatedAt: now })
      ));
      db.run(
        `INSERT OR REPLACE INTO matches
         (id, platform, status, result, captured_at, updated_at, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [next.id, next.platform, next.status, next.result, next.capturedAt, next.updatedAt, JSON.stringify(next)]
      );
      return { match: next, created: !current };
    }, { invalidateMatches: true });
  }

  async previewCombinedMatches(matchIds: string[]): Promise<MatchCombinePreview> {
    const matches = await this.getMatchesByIds(matchIds);
    return buildMatchCombinePreview(matches);
  }

  async combineMatches(payload: MatchCombineSavePayload): Promise<MatchDraft> {
    const orderedMatchIds = payload.orderedMatchIds.filter(Boolean).slice(0, 3);
    return this.enqueueAccountDataMutation("combine-matches", (db) => {
      const matches = this.getMatchesByIdsFromDatabase(db, orderedMatchIds);
      const preview = buildMatchCombinePreview(matches);
      if (!preview.canSave) {
        const error = preview.warnings.find((warning) => warning.severity === "error")?.message ?? "Those matches cannot be combined.";
        throw new Error(error);
      }
      const now = new Date().toISOString();
      const combined = compactMatchForStorage(normalizeStoredMatch(buildCombinedBo3Match(matches, randomUUID(), now)));
      const originals = matches.map((match) => compactMatchForStorage(normalizeStoredMatch(markOriginalAsCombined(match, combined.id, now))));
      db.run(
        `INSERT OR REPLACE INTO matches
         (id, platform, status, result, captured_at, updated_at, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [combined.id, combined.platform, combined.status, combined.result, combined.capturedAt, combined.updatedAt, JSON.stringify(combined)]
      );
      for (const original of originals) {
        db.run(
          "UPDATE matches SET updated_at=?, data_json=? WHERE id=?",
          [original.updatedAt, JSON.stringify(original), original.id]
        );
      }
      return combined;
    }, { invalidateMatches: true });
  }

  async attachAtlasHistory(id: string, input: AtlasMatchHistory, markers: AtlasHistoryMarker[]): Promise<MatchDraft> {
    const history = normalizeAtlasMatchHistory(input);
    if (!history?.games.length) throw new Error("Atlas returned an invalid deck history.");
    return this.enqueueAccountDataMutation("attach-atlas-history", (db) => {
      const current = this.parseStoredMatch(db.exec("SELECT data_json FROM matches WHERE id=?", [id])[0]?.values[0]?.[0]);
      if (!current || current.deletedAt || current.platform !== "atlas") throw new Error("This match is no longer available.");
      for (const h of history.games) {
        const game=current.games.find(g=>g.gameNumber===h.gameNumber);
        if (!game || current.myName.trim().toLowerCase()!==h.myName.toLowerCase() || current.opponentName.trim().toLowerCase()!==h.opponentName.toLowerCase() || game.myPoints!==h.myPoints || game.oppPoints!==h.opponentPoints) throw new Error("Match details changed during refresh. No decks were attached.");
      }
      const next = {...current, atlasHistory:history, atlasHistoryMarkers:normalizeAtlasHistoryMarkers(markers), updatedAt:new Date().toISOString()};
      db.run("UPDATE matches SET updated_at=?, data_json=? WHERE id=?",[next.updatedAt,JSON.stringify(next),id]);
      return next;
    }, {invalidateMatches:true});
  }

  /**
   * Durably parks an open match review without allowing a stale renderer draft
   * to undo a confirmation or overwrite newer delivery state. Capture is
   * deliberately allowed to open a review when its first database write
   * fails, so Review later must also be able to create the missing pending row.
   */
  async deferMatchReview(draft: MatchDraft): Promise<MatchDraft> {
    return this.enqueueAccountDataMutation("defer-match-review", (db) => {
      const result = db.exec("SELECT data_json FROM matches WHERE id=?", [draft.id]);
      const hasStoredRow = Boolean(result[0]?.values.length);
      const row = result[0]?.values[0]?.[0];
      const current = this.parseStoredMatch(row);
      if (hasStoredRow && !current) {
        throw new Error("This match's local database row is unreadable. RiftLite left it untouched for recovery.");
      }
      if (current?.deletedAt) {
        throw new Error("This captured match was deleted while its review was open. It was not restored.");
      }
      if (!current && draft.status === "saved") {
        throw new Error("This saved match is no longer in local history. It was not recreated.");
      }
      // Any saved row is authoritative. A stale pending renderer draft can
      // race a TCGA confirmation that committed locally before replay
      // finalization failed; changing that saved row here could leave remote
      // destinations marked synced with different local match data.
      if (current?.status === "saved") {
        return current;
      }

      const now = new Date().toISOString();
      const next = compactMatchForStorage(applyEnhancedInsightsClearCutoffToMatch(
        db,
        normalizeStoredMatch(current
          ? mergeDeferredReviewFields(current, draft, now)
          : { ...draft, updatedAt: now })
      ));
      db.run(
        `INSERT OR REPLACE INTO matches
         (id, platform, status, result, captured_at, updated_at, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [next.id, next.platform, next.status, next.result, next.capturedAt, next.updatedAt, JSON.stringify(next)]
      );
      return next;
    }, { invalidateMatches: true });
  }

  async undoCombinedMatch(
    combinedMatchId: string,
    guard: (combined: Readonly<MatchDraft>) => boolean = () => true
  ): Promise<MatchDraft[]> {
    return this.enqueueAccountDataMutation("undo-combined-match", (db) => {
      const row = db.exec("SELECT data_json FROM matches WHERE id=?", [combinedMatchId])[0]?.values[0]?.[0];
      if (typeof row !== "string") {
        throw new Error("Combined match was not found.");
      }
      const combined = normalizeStoredMatch(JSON.parse(row) as MatchDraft);
      if (combined.deletedAt) {
        throw new Error("Combined match is no longer active.");
      }
      if (!combined.manualRepair || !combined.combinedFromMatchIds?.length) {
        throw new Error("That match is not a combined Bo3 repair.");
      }
      if (!guard(combined)) {
        throw new Error("The combined match or linked account changed while undo was running. Nothing was changed locally.");
      }
      const now = new Date().toISOString();
      const restored: MatchDraft[] = [];
      const deletedCombined = normalizeStoredMatch({ ...combined, deletedAt: now, updatedAt: now });
      db.run(
        "UPDATE matches SET updated_at=?, data_json=? WHERE id=?",
        [deletedCombined.updatedAt, JSON.stringify(deletedCombined), deletedCombined.id]
      );
      for (const originalId of combined.combinedFromMatchIds ?? []) {
        const originalRow = db.exec("SELECT data_json FROM matches WHERE id=?", [originalId])[0]?.values[0]?.[0];
        if (typeof originalRow !== "string") {
          continue;
        }
        const original = normalizeStoredMatch(JSON.parse(originalRow) as MatchDraft);
        const next = compactMatchForStorage(normalizeStoredMatch(restoreCombinedOriginal(original, now)));
        db.run("UPDATE matches SET updated_at=?, data_json=? WHERE id=?", [next.updatedAt, JSON.stringify(next), next.id]);
        restored.push(next);
      }
      return restored;
    }, { invalidateMatches: true });
  }

  private async getMatchesByIds(matchIds: string[]): Promise<MatchDraft[]> {
    const cached = this.matchesCache ?? null;
    if (cached) {
      const matches = new Map(cached.filter((match) => !match.deletedAt).map((match) => [match.id, match]));
      return matchIds.map((id) => matches.get(id)).filter((match): match is MatchDraft => Boolean(match));
    }
    return this.getMatchesByIdsFromDatabase(await this.database(), matchIds);
  }

  private getMatchesByIdsFromDatabase(db: Database, matchIds: string[]): MatchDraft[] {
    const matches = new Map<string, MatchDraft>();
    for (const id of new Set(matchIds.filter(Boolean))) {
      const row = db.exec("SELECT data_json FROM matches WHERE id=?", [id])[0]?.values[0]?.[0];
      const match = this.parseStoredMatch(row);
      if (match && !match.deletedAt) {
        matches.set(id, match);
      }
    }
    return matchIds.map((id) => matches.get(id)).filter((match): match is MatchDraft => Boolean(match));
  }

  private async readAllMatches(): Promise<MatchDraft[]> {
    if (this.matchesCache) {
      return this.matchesCache;
    }
    if (this.matchesLoadPromise) {
      return this.matchesLoadPromise;
    }
    this.matchesLoadPromise = (async () => {
      const db = await this.database();
      const result = db.exec("SELECT data_json FROM matches ORDER BY captured_at DESC");
      const matches = (result[0]?.values ?? [])
        .map((row) => this.parseStoredMatch(row[0]))
        .filter((match): match is MatchDraft => Boolean(match));
      this.matchesCache = matches;
      return matches;
    })();
    try {
      return await this.matchesLoadPromise;
    } finally {
      this.matchesLoadPromise = null;
    }
  }

  private invalidateMatchCache(): void {
    this.matchesCache = null;
    this.matchesLoadPromise = null;
  }

  async deleteMatch(id: string, fallbackDraft?: MatchDraft): Promise<void> {
    if (fallbackDraft && fallbackDraft.id !== id) {
      throw new Error("The captured match did not match the requested deletion.");
    }
    await this.enqueueAccountDataMutation("delete-match", (db) => {
      const result = db.exec("SELECT data_json FROM matches WHERE id=?", [id]);
      const hasStoredRow = Boolean(result[0]?.values.length);
      const row = result[0]?.values[0]?.[0];
      const current = this.parseStoredMatch(row);
      if (hasStoredRow && !current && !fallbackDraft) {
        throw new Error("This match's local database row is unreadable. Open its review and try Delete capture again.");
      }
      if (!current && !fallbackDraft) {
        return;
      }
      const now = new Date().toISOString();
      const match = compactMatchForStorage(applyEnhancedInsightsClearCutoffToMatch(
        db,
        normalizeStoredMatch({
          ...(current ?? fallbackDraft!),
          deletedAt: now,
          updatedAt: now
        })
      ));
      // Capture deliberately opens a review even when its first local write
      // fails. INSERT OR REPLACE lets an explicit Delete capture action create
      // the recycle-bin tombstone from that in-memory review, and safely
      // replaces an unreadable row without allowing it to block deletion.
      db.run(
        `INSERT OR REPLACE INTO matches
         (id, platform, status, result, captured_at, updated_at, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [match.id, match.platform, match.status, match.result, match.capturedAt, match.updatedAt, JSON.stringify(match)]
      );
      this.markReplaysDeletedByMatchInDatabase(db, id, now);
    }, { invalidateMatches: true, invalidateReplays: true });
  }

  async restoreMatch(id: string): Promise<MatchDraft | null> {
    return this.enqueueAccountDataMutation("restore-match", (db) => {
      const row = db.exec("SELECT data_json FROM matches WHERE id=?", [id])[0]?.values[0]?.[0];
      if (typeof row !== "string") {
        return null;
      }
      const now = new Date().toISOString();
      const match = normalizeStoredMatch({ ...JSON.parse(row) as MatchDraft, deletedAt: undefined, updatedAt: now });
      delete match.deletedAt;
      db.run("UPDATE matches SET updated_at=?, data_json=? WHERE id=?", [match.updatedAt, JSON.stringify(match), id]);
      this.restoreReplaysByMatchInDatabase(db, id);
      return match;
    }, { invalidateMatches: true, invalidateReplays: true });
  }

  async purgeMatch(id: string): Promise<void> {
    await this.enqueueAccountDataMutation("purge-match", (db) => {
      const replayIds = db.exec("SELECT id FROM replays WHERE match_id=?", [id])[0]?.values ?? [];
      const purgedAt = new Date().toISOString();
      for (const row of replayIds) {
        db.run(
          "INSERT OR REPLACE INTO replay_purge_tombstones (replay_id, purged_at) VALUES (?, ?)",
          [String(row[0]), purgedAt]
        );
      }
      db.run("DELETE FROM matches WHERE id=?", [id]);
      db.run("DELETE FROM replays WHERE match_id=?", [id]);
    }, { invalidateMatches: true, invalidateReplays: true });
  }

  async getSavedDecks(): Promise<SavedDeck[]> {
    return this.enqueueDatabaseRead("get-saved-decks", (db) => this.readSavedDecksFromDatabase(db));
  }

  private readSavedDecksFromDatabase(db: Database): SavedDeck[] {
      const result = db.exec(
        `SELECT id, source_url, source_key, title, legend, snapshot_json,
                last_imported_at, last_refresh_status, last_refresh_error
         FROM saved_decks
         ORDER BY title COLLATE NOCASE ASC, last_imported_at DESC`
      );
      return (result[0]?.values ?? []).map(savedDeckFromRow);
  }

  async getSavedDeck(id: string): Promise<SavedDeck | null> {
    return this.enqueueDatabaseRead("get-saved-deck", (db) => this.readSavedDeckFromDatabase(db, id));
  }

  private readSavedDeckFromDatabase(db: Database, id: string): SavedDeck | null {
    const result = db.exec(
      `SELECT id, source_url, source_key, title, legend, snapshot_json,
              last_imported_at, last_refresh_status, last_refresh_error
       FROM saved_decks
       WHERE id=?`,
      [id]
    );
    const row = result[0]?.values[0];
    return row ? savedDeckFromRow(row) : null;
  }

  async getSavedDeckBySourceKey(sourceKey: string): Promise<SavedDeck | null> {
    const key = sourceKey.trim();
    if (!key) {
      return null;
    }
    return this.enqueueDatabaseRead(
      "get-saved-deck-by-source-key",
      (db) => this.readSavedDeckBySourceKeyFromDatabase(db, key)
    );
  }

  private readSavedDeckBySourceKeyFromDatabase(db: Database, sourceKey: string): SavedDeck | null {
    const result = db.exec(
      `SELECT id, source_url, source_key, title, legend, snapshot_json,
              last_imported_at, last_refresh_status, last_refresh_error
       FROM saved_decks
       WHERE source_key=?`,
      [sourceKey]
    );
    const row = result[0]?.values[0];
    return row ? savedDeckFromRow(row) : null;
  }

  async upsertSavedDeck(deck: Partial<SavedDeck> & Pick<SavedDeck, "title" | "legend" | "snapshotJson">): Promise<SavedDeck> {
    return this.enqueueAccountDataMutation("upsert-saved-deck", (db) => this.upsertSavedDeckInDatabase(db, deck));
  }

  async finishDeckRefresh(original: SavedDeck, result:
    | { status: "ok"; sourceUrl: string; legend: string; snapshot: Record<string, unknown> }
    | { status: "failed"; error: string }
  ): Promise<SavedDeck> {
    return this.enqueueAccountDataMutation("refresh-saved-deck", db => {
      const current = this.readSavedDeckFromDatabase(db, original.id);
      if (!current) throw new Error("This deck was removed while refreshing.");
      if (current.sourceKey !== original.sourceKey || current.sourceUrl !== original.sourceUrl || current.snapshotJson !== original.snapshotJson) {
        throw new Error("This deck changed while refreshing. Refresh again to check the latest list.");
      }
      if (result.status === "failed") {
        return this.upsertSavedDeckInDatabase(db, { ...current, lastRefreshStatus: "failed", lastRefreshError: result.error });
      }
      const snapshot = { ...result.snapshot, title: current.title, sourceKey: current.sourceKey, source_key: current.sourceKey };
      return this.upsertSavedDeckInDatabase(db, {
        ...current, sourceUrl: result.sourceUrl, legend: result.legend, snapshotJson: JSON.stringify(snapshot),
        lastRefreshStatus: "ok", lastRefreshError: ""
      });
    });
  }

  /** The duplicate check and the chosen write share one queue/transaction. */
  async importSavedDeck(deck: Omit<SavedDeck, "id" | "lastImportedAt">, choice?: DeckImportChoice): Promise<DeckImportResult> {
    return this.enqueueAccountDataMutation("import-saved-deck", (db): DeckImportResult => {
      const decks = this.readSavedDecksFromDatabase(db);
      const snapshot = deckImportSnapshot(deck.snapshotJson);
      const fingerprint = deckContentFingerprint(snapshot);
      const sourceUrl = deck.sourceUrl.startsWith("http") ? deckSourceUrlKey(deck.sourceUrl) : "";
      const matches = decks.filter(existing => existing.sourceKey === deck.sourceKey ||
        (sourceUrl && deckSourceUrlKey(existing.sourceUrl) === sourceUrl) ||
        deckContentFingerprint(deckImportSnapshot(existing.snapshotJson)) === fingerprint);
      const duplicate = (): DeckImportResult => ({ status: "duplicate", decks: matches.map(({ id, title }) => ({ id, title })), suggestedTitle: deck.title });
      if (!choice && matches.length) return duplicate();
      if (choice && choice.mode !== "update" && choice.mode !== "separate") throw new Error("Choose how to import this deck.");
      if (choice?.mode === "update") {
        const existing = matches.find(item => item.id === choice.deckId);
        if (!existing) throw new Error("That matching deck is no longer available. Cancel and import again.");
        // Keep the selected entry's identity, name, source and notebook/history.
        Object.assign(snapshot, { title: existing.title, sourceKey: existing.sourceKey, source_key: existing.sourceKey, sourceUrl: existing.sourceUrl, source_url: existing.sourceUrl });
        return { status: "saved", deck: this.upsertSavedDeckInDatabase(db, { ...deck, id: existing.id, title: existing.title, sourceKey: existing.sourceKey, sourceUrl: existing.sourceUrl, snapshotJson: JSON.stringify(snapshot) }) };
      }
      if (choice?.mode === "separate") {
        const title = typeof choice.title === "string" ? choice.title.trim() : "";
        if (!title || title.length > 120) throw new Error("Enter a deck name of 1â€“120 characters.");
        if (decks.some(existing => existing.title.trim().toLowerCase() === title.toLowerCase())) throw new Error("Choose a different name for your separate deck.");
        const sourceKey = `copy:${randomUUID()}`;
        Object.assign(snapshot, { title, sourceKey, source_key: sourceKey });
        return { status: "saved", deck: this.upsertSavedDeckInDatabase(db, { ...deck, title, sourceKey, snapshotJson: JSON.stringify(snapshot) }) };
      }
      return { status: "saved", deck: this.upsertSavedDeckInDatabase(db, deck) };
    });
  }

  private upsertSavedDeckInDatabase(db: Database, deck: Partial<SavedDeck> & Pick<SavedDeck, "title" | "legend" | "snapshotJson">): SavedDeck {
      const now = new Date().toISOString();
      const existing = deck.sourceKey
        ? this.readSavedDeckBySourceKeyFromDatabase(db, deck.sourceKey.trim())
        : deck.id
          ? this.readSavedDeckFromDatabase(db, deck.id)
          : null;
      const next: SavedDeck = {
        id: existing?.id || deck.id || randomUUID(),
        sourceUrl: deck.sourceUrl ?? existing?.sourceUrl ?? "",
        sourceKey: deck.sourceKey ?? existing?.sourceKey ?? "",
        title: deck.title.trim() || existing?.title || "Untitled deck",
        legend: normalizeLegendName(deck.legend || existing?.legend || ""),
        snapshotJson: deck.snapshotJson || existing?.snapshotJson || "",
        lastImportedAt: now,
        lastRefreshStatus: deck.lastRefreshStatus ?? "ok",
        lastRefreshError: deck.lastRefreshError ?? ""
      };
      db.run(
        `INSERT OR REPLACE INTO saved_decks
         (id, source_url, source_key, title, legend, snapshot_json, last_imported_at, last_refresh_status, last_refresh_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          next.id,
          next.sourceUrl,
          next.sourceKey,
          next.title,
          next.legend,
          next.snapshotJson,
          next.lastImportedAt,
          next.lastRefreshStatus,
          next.lastRefreshError
        ]
      );
      this.ensureDeckNotebookCurrentVersion(db, next);
      return next;
  }

  async renameSavedDeck(id: string, title: string): Promise<SavedDeck> {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new Error("Deck name is required.");
    }
    return this.enqueueAccountDataMutation("rename-saved-deck", (db) => {
      const existing = this.readSavedDeckFromDatabase(db, id);
      if (!existing) {
        throw new Error("Deck not found.");
      }
      const next: SavedDeck = { ...existing, title: cleanTitle };
      db.run("UPDATE saved_decks SET title=? WHERE id=?", [next.title, next.id]);

      const notebook = this.readDeckNotebook(db, next.id);
      const currentHash = deckSnapshotHash(next.snapshotJson);
      if (currentHash && notebook.versions.some((version) => version.snapshotHash === currentHash && version.title !== cleanTitle)) {
        this.writeDeckNotebook(db, next.id, {
          ...notebook,
          versions: notebook.versions.map((version) => (
            version.snapshotHash === currentHash ? { ...version, title: cleanTitle } : version
          )),
          updatedAt: new Date().toISOString()
        });
      }
      return next;
    });
  }

  async deleteSavedDeck(id: string): Promise<void> {
    await this.enqueueAccountDataMutation("delete-saved-deck", async (db) => {
      // Hydrate device-bound credentials before deriving the replacement
      // runtime cache. The SQLite row is intentionally redacted by the secure
      // vault and must never become the live settings object on a cold cache.
      const runtimeSettings = await this.getSettings();
      db.run("DELETE FROM saved_decks WHERE id=?", [id]);
      db.run("DELETE FROM deck_notebooks WHERE deck_id=?", [id]);
      const raw = db.exec("SELECT value_json FROM settings WHERE key='settings'")[0]?.values[0]?.[0];
      let persistedSettings: Partial<UserSettings> = {};
      if (typeof raw === "string") {
        try {
          persistedSettings = JSON.parse(raw) as Partial<UserSettings>;
        } catch {
          persistedSettings = {};
        }
      }
      const activeDeckId = runtimeSettings.activeDeckId;
      if (activeDeckId !== id) {
        return null;
      }
      db.run("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
        "settings",
        JSON.stringify({ ...persistedSettings, activeDeckId: "" }),
        Date.now()
      ]);
      return { ...runtimeSettings, activeDeckId: "" };
    }, {
      onCommitted: (nextSettings) => {
        if (nextSettings) {
          this.settingsCache = nextSettings;
        }
      }
    });
  }

  async getDeckNotebook(deckId: string): Promise<DeckNotebook> {
    return this.enqueueAtomicDatabaseMutation("get-deck-notebook", (db) => {
      const deck = this.readSavedDeckFromDatabase(db, deckId);
      const notebook = this.readDeckNotebook(db, deckId);
      if (!deck) {
        return notebook;
      }
      const next = deckNotebookWithCurrentVersion(notebook, deck);
      if (JSON.stringify(next) !== JSON.stringify(notebook)) {
        this.writeDeckNotebook(db, deckId, next);
      }
      return next;
    });
  }

  async saveDeckNotebook(deckId: string, notebook: DeckNotebook): Promise<DeckNotebook> {
    return this.enqueueAccountDataMutation("save-deck-notebook", (db) => {
      const deck = this.readSavedDeckFromDatabase(db, deckId);
      let next = normalizeDeckNotebook(deckId, notebook);
      if (deck) {
        next = enrichDeckNotebookForDeck(deckNotebookWithCurrentVersion(next, deck), deck);
      }
      next = { ...next, updatedAt: new Date().toISOString() };
      this.writeDeckNotebook(db, deckId, next);
      return next;
    });
  }

  async getDeckNotebooks(): Promise<DeckNotebook[]> {
    const db = await this.database();
    const result = db.exec("SELECT deck_id, data_json FROM deck_notebooks ORDER BY updated_at DESC");
    return (result[0]?.values ?? []).map((row) => {
      const deckId = readString(row[0]);
      try {
        return normalizeDeckNotebook(deckId, JSON.parse(String(row[1])) as DeckNotebook);
      } catch {
        return emptyDeckNotebook(deckId);
      }
    }).filter((notebook) => notebook.deckId);
  }

  async getReplays(): Promise<ReplayRecord[]> {
    return (await this.readAllReplays()).filter((replay) => !replay.deletedAt);
  }

  async getDeletedReplays(): Promise<ReplayRecord[]> {
    return (await this.readAllReplays()).filter((replay) => Boolean(replay.deletedAt));
  }

  async updateReplayLibraryMetadata(id: string, patch: ReplayLibraryMetadataPatch): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("update-replay-library-metadata", async (db) => {
      const row = db.exec("SELECT data_json FROM replays WHERE id=?", [id])[0]?.values[0]?.[0];
      const stored = this.parseStoredReplayMetadata(row);
      if (!stored || stored.deletedAt) throw new Error("This replay is no longer in the library.");
      // Update only the requested fields in the current record. Its payload
      // reference survives even when the recording is temporarily unavailable.
      if (typeof patch.title === "string" && patch.title.trim()) stored.title = patch.title.trim().slice(0, 160);
      if (typeof patch.favourite === "boolean") stored.favourite = patch.favourite;
      if (patch.folderId === null) delete stored.folderId;
      else if (typeof patch.folderId === "string") {
        const settings = await this.getSettings();
        if (!settings.replayFolders?.some(folder => folder.id === patch.folderId)) throw new Error("This replay folder no longer exists.");
        stored.folderId = patch.folderId;
      }
      db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(stored), id]);
    }, { invalidateReplays: true });
  }

  async saveReplay(replay: ReplayRecord): Promise<ReplayRecord> {
    const committed = await this.enqueueAtomicDatabaseMutation("save-replay", async (db) => {
      const next = compactReplayForStorage(replayWithIntelligence(
        applyEnhancedInsightsClearCutoffToReplay(db, replay)
      ));
      const prepared = await this.replayPayloadStore.prepare(next);
      const previousRaw = db.exec("SELECT data_json FROM replays WHERE id=?", [next.id])[0]?.values[0]?.[0];
      const previousStored = this.parseStoredReplayMetadata(previousRaw);
      const previousReference = previousStored ? replayPayloadReference(previousStored) : null;
      db.run(
        `INSERT OR REPLACE INTO replays
         (id, match_id, platform, captured_at, data_json)
         VALUES (?, ?, ?, ?, ?)`,
        [next.id, next.matchId, next.platform, next.capturedAt, JSON.stringify(prepared.stored)]
      );
      return { replay: next, previousReference, reference: prepared.reference };
    }, { invalidateReplays: true });
    if (committed.previousReference && committed.previousReference.fileName !== committed.reference.fileName) {
      await this.replayPayloadStore.remove(committed.previousReference);
    }
    return committed.replay;
  }

  async clearEnhancedInsightsData(): Promise<{ matchesUpdated: number; replaysUpdated: number }> {
    const matches = await this.readAllMatches();
    const replays = await this.readAllReplays();
    replays.forEach(assertReplayPayloadAvailable);
    const enhancedMatchIds = new Set(matches.filter((match) => Boolean(match.insightContext)).map((match) => match.id));
    let matchesUpdated = 0;
    let replaysUpdated = 0;

    for (const match of matches) {
      if (!match.insightContext) {
        continue;
      }
      await this.saveMatch(withoutEnhancedInsightsMatchData(match));
      matchesUpdated += 1;
    }

    for (const replay of replays) {
      if (!replayHasEnhancedInsightsData(replay) && !enhancedMatchIds.has(replay.matchId)) {
        continue;
      }
      const clearedReplay = withoutEnhancedInsightsReplayData(replay);
      try {
        await this.saveReplay(clearedReplay);
      } catch (error) {
        // saveReplay commits the replacement before unlinking its old immutable
        // payload. If that unlink alone fails, keep clearing the remaining rows;
        // the unreferenced-payload sweep below retries it from durable state.
        const persisted = (await this.readAllReplays()).find((candidate) => candidate.id === replay.id);
        if (!persisted || persisted.payloadUnavailable || !enhancedReplayDataIsCleared(persisted)) {
          throw error;
        }
      }
      replaysUpdated += 1;
    }

    const clearedAt = new Date().toISOString();
    await this.enqueueAtomicDatabaseMutation("record-enhanced-insights-clear-cutoff", (db) => {
      const previous = enhancedInsightsClearCutoff(db);
      const next = Math.max(previous, Date.parse(clearedAt));
      db.run(
        "INSERT OR REPLACE INTO store_metadata (key, value, updated_at) VALUES (?, ?, ?)",
        [ENHANCED_INSIGHTS_CLEAR_CUTOFF_METADATA_KEY, new Date(next).toISOString(), Date.now()]
      );
    });
    await this.replaceRecoveryBackupsAfterEnhancedInsightsClear();
    return { matchesUpdated, replaysUpdated };
  }

  /** Saves sync state only while the latest persisted match is still active. */
  async saveMatchIf(draft: MatchDraft, guard: () => boolean): Promise<MatchDraft | null> {
    return this.enqueueAccountDataMutation("save-match-if-current", (db) => {
      const row = db.exec("SELECT data_json FROM matches WHERE id=?", [draft.id])[0]?.values[0]?.[0];
      const current = this.parseStoredMatch(row);
      if (!current || current.deletedAt) {
        return null;
      }
      const requestedHubs = draft.sync?.hubs ?? {};
      const requestedTeams = draft.sync?.teams ?? {};
      const next = compactMatchForStorage(normalizeStoredMatch({
        ...current,
        updatedAt: new Date().toISOString(),
        sync: {
          community: current.sync.community === "disabled"
            ? "disabled"
            : draft.sync?.community ?? current.sync.community,
          hubs: Object.fromEntries(Object.entries(current.sync.hubs).map(([hubId, state]) => [
            hubId,
            Object.prototype.hasOwnProperty.call(requestedHubs, hubId) ? requestedHubs[hubId] : state
          ])),
          teams: Object.fromEntries(Object.entries(current.sync.teams ?? {}).map(([teamId, state]) => [
            teamId,
            Object.prototype.hasOwnProperty.call(requestedTeams, teamId) ? requestedTeams[teamId] : state
          ]))
        }
      }));
      if (!guard()) {
        return null;
      }
      db.run(
        `UPDATE matches
         SET platform=?, status=?, result=?, captured_at=?, updated_at=?, data_json=?
         WHERE id=?`,
        [next.platform, next.status, next.result, next.capturedAt, next.updatedAt, JSON.stringify(next), next.id]
      );
      return next;
    }, { invalidateMatches: true });
  }

  /**
   * Atomically records the remote replay identity without replacing newer
   * match edits or sync state. The account/replay checks are supplied by the
   * caller and are evaluated in the same serialized database mutation as the
   * active-match check.
   */
  async attachWebReplayToActiveMatch(
    matchId: string,
    webReplayId: string,
    accountUid: string,
    localReplayId: string,
    guard: () => boolean
  ): Promise<MatchDraft | null> {
    return this.enqueueAccountDataMutation("attach-web-replay-to-active-match", (db) => {
      const row = db.exec("SELECT data_json FROM matches WHERE id=?", [matchId])[0]?.values[0]?.[0];
      const current = this.parseStoredMatch(row);
      if (!current || current.deletedAt || !guard()) {
        return null;
      }
      const currentReplayId = current.webReplayId?.trim() ?? "";
      const currentAccountUid = current.webReplayAccountUid?.trim() ?? "";
      if (
        currentReplayId &&
        (currentReplayId !== webReplayId || (currentAccountUid && currentAccountUid !== accountUid))
      ) {
        return null;
      }
      const next = compactMatchForStorage(normalizeStoredMatch({
        ...current,
        webReplayId,
        webReplayAccountUid: accountUid,
        webReplayLocalReplayId: localReplayId || current.webReplayLocalReplayId || undefined
      }));
      db.run("UPDATE matches SET data_json=? WHERE id=?", [JSON.stringify(next), matchId]);
      return next;
    }, { invalidateMatches: true });
  }

  /**
   * Saves a newly-finalized replay only while its parent match still exists and
   * has not been deleted. The match check and replay insert intentionally have
   * no await between them: sql.js executes both against the same in-memory
   * database turn, so a concurrent delete/purge cannot slip into the gap and
   * leave an orphaned replay behind.
   */
  async saveReplayIfMatchActive(replay: ReplayRecord): Promise<ReplayRecord | null> {
    return this.enqueueAtomicDatabaseMutation("save-replay-if-match-active", async (db) => {
      const next = compactReplayForStorage(replayWithIntelligence(
        applyEnhancedInsightsClearCutoffToReplay(db, replay)
      ));
      const purged = db.exec("SELECT 1 FROM replay_purge_tombstones WHERE replay_id=?", [next.id])[0]?.values[0]?.[0];
      if (purged) {
        return null;
      }
      const existingRow = db.exec("SELECT data_json FROM replays WHERE id=?", [next.id])[0]?.values[0]?.[0];
      const existing = this.parseStoredReplayMetadata(existingRow);
      if (existing?.deletedAt) {
        return null;
      }
      const matchRow = db.exec("SELECT data_json FROM matches WHERE id=?", [next.matchId])[0]?.values[0]?.[0];
      const match = this.parseStoredMatch(matchRow);
      if (!match || match.deletedAt) {
        return null;
      }
      const prepared = await this.replayPayloadStore.prepare(next);
      db.run(
        `INSERT OR REPLACE INTO replays
         (id, match_id, platform, captured_at, data_json)
         VALUES (?, ?, ?, ?, ?)`,
        [next.id, next.matchId, next.platform, next.capturedAt, JSON.stringify(prepared.stored)]
      );
      return next;
    }, { invalidateReplays: true });
  }

  /**
   * Returns whether a persisted raw-capture manifest still belongs to live
   * local data. A named replay is authoritative: deleting or purging that
   * replay must not fall back to its still-live match and restart an upload.
   * A missing replay may fall back to an active match for crash recovery when
   * the manifest was written before the replay row was finalized.
   */
  async hasActiveRawCaptureParent(replayId?: string, matchId?: string): Promise<boolean> {
    const db = await this.database();
    const normalizedReplayId = replayId?.trim() ?? "";
    const normalizedMatchId = matchId?.trim() ?? "";
    if (normalizedReplayId) {
      const purged = db.exec(
        "SELECT 1 FROM replay_purge_tombstones WHERE replay_id=?",
        [normalizedReplayId]
      )[0]?.values[0]?.[0];
      if (purged) {
        return false;
      }
      const replayRow = db.exec(
        "SELECT data_json FROM replays WHERE id=?",
        [normalizedReplayId]
      )[0]?.values[0]?.[0];
      const replay = this.parseStoredReplayMetadata(replayRow);
      if (replay) {
        if (replay.deletedAt || (normalizedMatchId && replay.matchId !== normalizedMatchId)) {
          return false;
        }
        const parentRow = db.exec(
          "SELECT data_json FROM matches WHERE id=?",
          [replay.matchId]
        )[0]?.values[0]?.[0];
        const parent = this.parseStoredMatch(parentRow);
        return Boolean(parent && !parent.deletedAt);
      }
    }
    if (!normalizedMatchId) {
      return false;
    }
    const matchRow = db.exec(
      "SELECT data_json FROM matches WHERE id=?",
      [normalizedMatchId]
    )[0]?.values[0]?.[0];
    const match = this.parseStoredMatch(matchRow);
    return Boolean(match && !match.deletedAt);
  }

  /**
   * One read-only snapshot for the upload activity list. Reuse hydrated library
   * caches instead of parsing the same match/replay JSON for every manifest.
   * Build synchronously after database() so a committed mutation cannot split
   * the snapshot. Uploads must still use the live single-parent check above.
   */
  async hasActiveRawCaptureParents(
    parents: ReadonlyArray<{ replayId?: string; matchId?: string }>
  ): Promise<boolean[]> {
    if (!parents.length) return [];
    const db = await this.database();
    const matches = this.matchesCache ??= (db.exec("SELECT data_json FROM matches ORDER BY captured_at DESC")[0]?.values ?? [])
      .map((row) => this.parseStoredMatch(row[0]))
      .filter((match): match is MatchDraft => Boolean(match));
    const replays = this.replaysCache ?? (db.exec("SELECT data_json FROM replays")[0]?.values ?? [])
      .map((row) => this.parseStoredReplayMetadata(row[0]))
      .filter((replay): replay is StoredReplayRecord => Boolean(replay));
    const activeMatches = new Set(matches.filter((match) => !match.deletedAt).map((match) => match.id));
    const replayParents = new Map(replays.map((replay) => [replay.id, replay]));
    const purgedReplays = new Set((db.exec("SELECT replay_id FROM replay_purge_tombstones")[0]?.values ?? [])
      .map((row) => String(row[0])));
    return parents.map(({ replayId, matchId }) => {
      const normalizedReplayId = replayId?.trim() ?? "";
      const normalizedMatchId = matchId?.trim() ?? "";
      if (normalizedReplayId) {
        if (purgedReplays.has(normalizedReplayId)) return false;
        const replay = replayParents.get(normalizedReplayId);
        if (replay) {
          return !replay.deletedAt
            && (!normalizedMatchId || replay.matchId === normalizedMatchId)
            && activeMatches.has(replay.matchId);
        }
      }
      return Boolean(normalizedMatchId && activeMatches.has(normalizedMatchId));
    });
  }

  /** Atomically applies delayed replay metadata only while the replay is live. */
  async updateActiveReplay(
    id: string,
    update: (current: ReplayRecord) => ReplayRecord
  ): Promise<ReplayRecord | null> {
    return this.enqueueAtomicDatabaseMutation("update-active-replay", async (db) => {
      const purged = db.exec("SELECT 1 FROM replay_purge_tombstones WHERE replay_id=?", [id])[0]?.values[0]?.[0];
      if (purged) {
        return null;
      }
      const row = db.exec("SELECT data_json FROM replays WHERE id=?", [id])[0]?.values[0]?.[0];
      const stored = this.parseStoredReplayMetadata(row);
      if (!stored || stored.deletedAt) {
        return null;
      }
      const current = await this.hydrateStoredReplay(stored);
      const parentRow = db.exec(
        "SELECT data_json FROM matches WHERE id=?",
        [current.matchId]
      )[0]?.values[0]?.[0];
      const parent = this.parseStoredMatch(parentRow);
      if (!parent || parent.deletedAt) {
        return null;
      }
      const candidate = applyEnhancedInsightsClearCutoffToReplay(db, update(current));
      const payloadUnchanged = replayPayloadFieldsShareIdentity(current, candidate);
      const next = compactReplayForStorage(replayWithIntelligence({
        ...candidate,
        id: current.id,
        matchId: current.matchId,
        platform: current.platform,
        capturedAt: current.capturedAt,
        deletedAt: undefined
      }));
      const persisted = await this.prepareStoredReplayUpdate(stored, next, payloadUnchanged);
      db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(persisted), id]);
      return next;
    }, { onCommitted: (replay) => this.replaceCachedReplay(replay) });
  }

  async updateReplay(
    id: string,
    update: (current: ReplayRecord) => ReplayRecord | Promise<ReplayRecord>,
    options: { requireKeptMatch?: boolean } = {}
  ): Promise<ReplayRecord | null> {
    return this.enqueueAtomicDatabaseMutation("update-replay", async (db) => {
      const row = db.exec("SELECT data_json FROM replays WHERE id=?", [id])[0]?.values[0]?.[0];
      const stored = this.parseStoredReplayMetadata(row);
      if (!stored || (options.requireKeptMatch && stored.deletedAt)) {
        return null;
      }
      if (options.requireKeptMatch) {
        const matchRow = db.exec("SELECT data_json FROM matches WHERE id=?", [stored.matchId])[0]?.values[0]?.[0];
        const match = this.parseStoredMatch(matchRow);
        if (!match || match.deletedAt || match.keepReplay === false) return null;
      }
      const current = await this.hydrateStoredReplay(stored);
      const candidate = applyEnhancedInsightsClearCutoffToReplay(db, await update(current));
      const payloadUnchanged = replayPayloadFieldsShareIdentity(current, candidate);
      const next = compactReplayForStorage(replayWithIntelligence({
        ...candidate,
        id: current.id,
        matchId: current.matchId,
        platform: current.platform,
        capturedAt: current.capturedAt
      }));
      const persisted = await this.prepareStoredReplayUpdate(stored, next, payloadUnchanged);
      db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(persisted), id]);
      return next;
    }, { onCommitted: (replay) => this.replaceCachedReplay(replay) });
  }

  async deleteReplay(id: string): Promise<void> {
    await this.deleteReplays([id]);
  }

  async deleteReplays(ids: string[]): Promise<void> {
    const replayIds = [...new Set((Array.isArray(ids) ? ids : [])
      .filter((id): id is string => typeof id === "string")
      .map((id) => id.trim())
      .filter(Boolean))].slice(0, 10_000);
    if (!replayIds.length) {
      return;
    }
    await this.enqueueAtomicDatabaseMutation("delete-replays", (db) => {
      const deletedAt = new Date().toISOString();
      for (const id of replayIds) {
        const row = db.exec("SELECT data_json FROM replays WHERE id=?", [id])[0]?.values[0]?.[0];
        if (typeof row !== "string") {
          continue;
        }
        const replay = { ...JSON.parse(row) as StoredReplayRecord, deletedAt };
        db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(replay), id]);
      }
    }, { invalidateReplays: true });
  }

  async restoreReplay(id: string): Promise<ReplayRecord | null> {
    return this.enqueueAtomicDatabaseMutation("restore-replay", async (db) => {
      const row = db.exec("SELECT data_json FROM replays WHERE id=?", [id])[0]?.values[0]?.[0];
      if (typeof row !== "string") {
        return null;
      }
      const replay = { ...JSON.parse(row) as StoredReplayRecord, deletedAt: undefined };
      delete replay.deletedAt;
      db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(replay), id]);
      return this.hydrateStoredReplay(replay);
    }, { invalidateReplays: true });
  }

  async purgeReplay(id: string): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("purge-replay", (db) => {
      db.run(
        "INSERT OR REPLACE INTO replay_purge_tombstones (replay_id, purged_at) VALUES (?, ?)",
        [id, new Date().toISOString()]
      );
      db.run("DELETE FROM replays WHERE id=?", [id]);
    }, { invalidateReplays: true });
  }

  async deleteReplayByMatch(matchId: string, deletedAt = new Date().toISOString()): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("delete-replays-by-match", (db) => {
      this.markReplaysDeletedByMatchInDatabase(db, matchId, deletedAt);
    }, { invalidateReplays: true });
  }

  private markReplaysDeletedByMatchInDatabase(db: Database, matchId: string, deletedAt: string): void {
    const result = db.exec("SELECT id, data_json FROM replays WHERE match_id=?", [matchId]);
    for (const row of result[0]?.values ?? []) {
      const stored = this.parseStoredReplayMetadata(row[1]);
      if (!stored) {
        // Normal replay reads already preserve and skip unreadable metadata.
        // Do the same here so one damaged replay cannot permanently prevent
        // its parent match from being deleted. The deleted parent also fences
        // this orphan from later replay finalization or upload.
        continue;
      }
      const replay = { ...stored, deletedAt };
      db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(replay), String(row[0])]);
    }
  }

  async restoreReplayByMatch(matchId: string): Promise<void> {
    await this.enqueueAtomicDatabaseMutation("restore-replays-by-match", (db) => {
      this.restoreReplaysByMatchInDatabase(db, matchId);
    }, { invalidateReplays: true });
  }

  private restoreReplaysByMatchInDatabase(db: Database, matchId: string): void {
    const result = db.exec("SELECT id, data_json FROM replays WHERE match_id=?", [matchId]);
    for (const row of result[0]?.values ?? []) {
      const replay = { ...JSON.parse(String(row[1])) as StoredReplayRecord, deletedAt: undefined };
      delete replay.deletedAt;
      db.run("UPDATE replays SET data_json=? WHERE id=?", [JSON.stringify(replay), String(row[0])]);
    }
  }

  private async readAllReplays(): Promise<ReplayRecord[]> {
    const cached = this.replaysCache;
    if (cached && !cached.some(replay => replay.payloadUnavailable)) return cached;
    if (this.replaysLoadPromise) {
      return this.replaysLoadPromise;
    }
    const generation = this.replaysCacheGeneration;
    const loadPromise = (async () => {
      const db = await this.database();
      // Snapshot the metadata before awaiting any file IO. On retry, only the
      // unreadable entries need a database lookup and another payload read.
      const rows = cached
        ? cached.filter(replay => replay.payloadUnavailable)
            .flatMap(replay => db.exec("SELECT data_json FROM replays WHERE id=?", [replay.id])[0]?.values ?? [])
        : db.exec("SELECT data_json FROM replays ORDER BY captured_at DESC")[0]?.values ?? [];
      const storedReplays = rows.map(row => this.parseStoredReplayMetadata(row[0]))
        .filter((replay): replay is StoredReplayRecord => Boolean(replay));
      let replays = await mapWithConcurrency(storedReplays, 4, stored => this.hydrateStoredReplay(stored, true));
      if (cached) {
        const retried = new Map(replays.map(replay => [replay.id, replay]));
        replays = cached.map(replay => retried.get(replay.id) ?? replay);
      }
      // A save or restore may commit while payload files are being hydrated.
      // Its invalidation must outlive this older snapshot's completion.
      if (generation === this.replaysCacheGeneration) {
        this.replaysCache = replays;
      }
      return replays;
    })();
    this.replaysLoadPromise = loadPromise;
    try {
      return await loadPromise;
    } finally {
      if (this.replaysLoadPromise === loadPromise) {
        this.replaysLoadPromise = null;
      }
    }
  }

  private invalidateReplayCache(): void {
    this.replaysCacheGeneration += 1;
    this.replaysCache = null;
    this.replaysLoadPromise = null;
  }

  /** Existing-row updates preserve id/date ordering and all unrelated payloads.
   * Publish only after the database commit, fencing off any older loader. */
  private replaceCachedReplay(replay: ReplayRecord | null): void {
    if (!replay) return;
    const cached = this.replaysCache;
    this.invalidateReplayCache();
    if (cached?.some((current) => current.id === replay.id)) {
      this.replaysCache = cached.map((current) => current.id === replay.id ? replay : current);
    }
  }

  async exportBackupData(
    options: Partial<RiftLiteBackupOptions> & { includeReplays?: boolean } = {}
  ): Promise<RiftLiteBackupFile> {
    const includeRecycleBin = options.includeRecycleBin !== false;
    const includeReplays = options.includeReplays !== false;
    const replays = includeReplays ? await this.getReplays() : [];
    const deletedReplays = includeReplays && includeRecycleBin ? await this.getDeletedReplays() : [];
    replays.forEach(assertReplayPayloadAvailable);
    deletedReplays.forEach(assertReplayPayloadAvailable);
    return sanitizeBackupFile({
      format: "riftlite.backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      settings: redactSensitiveSettings(await this.getSettings()),
      matches: await this.getMatches(),
      deletedMatches: includeRecycleBin ? await this.getDeletedMatches() : [],
      decks: await this.getSavedDecks(),
      notebooks: await this.getDeckNotebooks(),
      replays,
      deletedReplays
    });
  }

  async restoreBackupData(backup: RiftLiteBackupFile, options: { preserveAccount?: boolean; preserveReplays?: boolean; fromAccountCloud?: boolean } = {}): Promise<void> {
    if (this.restoreInProgress) {
      throw new Error("A RiftLite data restore is already in progress.");
    }
    if (backup.format !== "riftlite.backup" || backup.version !== 1) {
      throw new Error("That backup file is not a supported RiftLite backup.");
    }
    this.restoreInProgress = true;
    try {
    // Take the starting snapshot while holding the same operation queue as all
    // logical writers. Candidate construction remains off-lock so normal saves
    // can continue; the final fenced swap reacquires the queue below.
    const restoreStart = await this.enqueueDatabaseOperation(async () => {
      const currentSettings = await this.getSettings();
      const activeDb = await this.database();
      await this.persist();
      await this.createLastKnownGoodBackup("pre-restore", true);
      return {
        currentSettings,
        activeDb,
        mutationVersion: this.databaseMutationVersion,
        databaseBytes: activeDb.export()
      };
    });
    const currentSettings = restoreStart.currentSettings;
    const activeDb = restoreStart.activeDb;
    const restoreStartMutationVersion = restoreStart.mutationVersion;
    const restoreStartDatabaseBytes = restoreStart.databaseBytes;
    if (!this.sql) {
      throw new Error("RiftLite database did not initialize");
    }
    let candidateDb: Database | null = new this.sql.Database(restoreStartDatabaseBytes);

    try {
      candidateDb.run("DELETE FROM matches");
      candidateDb.run("DELETE FROM store_metadata WHERE key=?", [CLOUD_PUBLICATION_KEY]);
      if (!options.preserveReplays) {
        candidateDb.run("DELETE FROM replays");
        candidateDb.run("DELETE FROM replay_purge_tombstones");
      }
      candidateDb.run("DELETE FROM saved_decks");
      candidateDb.run("DELETE FROM deck_notebooks");

      const restoredSettings = this.normalizeSettings(backup.settings ?? {});
      // Secure credentials are device-bound and intentionally absent from
      // backup files. Keep their matching account/Scorepad/config identity on
      // any secure-vault restore so an imported backup cannot pair the current
      // token or device secret with another device's public identifiers.
      const preserveDeviceIdentity = options.preserveAccount || Boolean(this.credentialVault);
      const settings = preserveDeviceIdentity
        ? this.normalizeSettings({
            ...restoredSettings,
            firebaseUid: currentSettings.firebaseUid,
            firebaseRefreshToken: currentSettings.firebaseRefreshToken,
            firebaseCredentialGeneration: currentSettings.firebaseCredentialGeneration,
            accountUid: currentSettings.accountUid,
            accountEmail: currentSettings.accountEmail,
            accountHandle: currentSettings.accountHandle,
            accountDisplayName: currentSettings.accountDisplayName,
            accountProfilePublic: currentSettings.accountProfilePublic,
            accountLastVerifiedAt: currentSettings.accountLastVerifiedAt,
            accountLastVerificationError: currentSettings.accountLastVerificationError,
            accountCloudSyncEnabled: currentSettings.accountCloudSyncEnabled,
            accountCloudSyncLastSyncedAt: currentSettings.accountCloudSyncLastSyncedAt,
            accountCloudSyncLastRestoredAt: currentSettings.accountCloudSyncLastRestoredAt,
            accountCloudSyncDeviceId: currentSettings.accountCloudSyncDeviceId,
            accountCloudSyncDeviceName: currentSettings.accountCloudSyncDeviceName,
            accountCloudSyncRemoteGenerationId: currentSettings.accountCloudSyncRemoteGenerationId,
            accountCloudSyncLastError: currentSettings.accountCloudSyncLastError,
            activeHubs: currentSettings.activeHubs,
            activeTeams: currentSettings.activeTeams,
            privateHubWebReplayGrantKeys: currentSettings.privateHubWebReplayGrantKeys,
            privateHubWebReplayGrantRetries: currentSettings.privateHubWebReplayGrantRetries,
            rawCapture: currentSettings.rawCapture,
            scorepadDeviceId: currentSettings.scorepadDeviceId,
            scorepadDeviceSecret: currentSettings.scorepadDeviceSecret,
            scorepadLinkedAt: currentSettings.scorepadLinkedAt,
            screenshotDirectory: currentSettings.screenshotDirectory,
            replayDirectory: currentSettings.replayDirectory
          })
        : restoredSettings;
      candidateDb.run("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
        "settings",
        JSON.stringify(redactSensitiveSettings(settings)),
        Date.now()
      ]);
      // The old intent belongs to the replaced snapshot. Include the new
      // revision only for a local import into the same opted-in account.
      if (currentSettings.accountUid) {
        candidateDb.run("DELETE FROM store_metadata WHERE key=?", [pendingCloudEditKey(currentSettings.accountUid)]);
      }
      const cloudEdit = !options.fromAccountCloud && currentSettings.accountCloudSyncEnabled &&
        settings.accountCloudSyncEnabled && Boolean(settings.accountUid) && settings.accountUid === currentSettings.accountUid;
      if (cloudEdit) recordPendingCloudEdit(candidateDb, settings);

      const matches = [...(backup.matches ?? []), ...(backup.deletedMatches ?? [])];
      for (const match of matches) {
        const next = compactMatchForStorage(applyEnhancedInsightsClearCutoffToMatch(
          candidateDb,
          normalizeStoredMatch(match)
        ));
        candidateDb.run(
          `INSERT OR REPLACE INTO matches
           (id, platform, status, result, captured_at, updated_at, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            next.id,
            next.platform,
            next.status,
            next.result,
            next.capturedAt,
            next.updatedAt,
            JSON.stringify(next)
          ]
        );
      }

      for (const deck of backup.decks ?? []) {
        const next = normalizeStoredDeck(deck);
        candidateDb.run(
          `INSERT OR REPLACE INTO saved_decks
           (id, source_url, source_key, title, legend, snapshot_json, last_imported_at, last_refresh_status, last_refresh_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            next.id,
            next.sourceUrl,
            next.sourceKey,
            next.title,
            next.legend,
            next.snapshotJson,
            next.lastImportedAt,
            next.lastRefreshStatus,
            next.lastRefreshError
          ]
        );
      }

      for (const notebook of backup.notebooks ?? []) {
        if (notebook.deckId) {
          this.writeDeckNotebook(candidateDb, notebook.deckId, notebook);
        }
      }

      for (const deck of backup.decks ?? []) {
        const normalizedDeck = normalizeStoredDeck(deck);
        this.ensureDeckNotebookCurrentVersion(candidateDb, normalizedDeck);
      }

      if (!options.preserveReplays) {
        const replays = [...(backup.replays ?? []), ...(backup.deletedReplays ?? [])];
        for (const replay of replays) {
          const next = compactReplayForStorage(replayWithIntelligence(
            applyEnhancedInsightsClearCutoffToReplay(candidateDb, replay)
          ));
          const prepared = await this.replayPayloadStore.prepare(next);
          candidateDb.run(
            `INSERT OR REPLACE INTO replays
             (id, match_id, platform, captured_at, data_json)
             VALUES (?, ?, ?, ?, ?)`,
            [next.id, next.matchId, next.platform, next.capturedAt, JSON.stringify(prepared.stored)]
          );
        }
      }

      const integrityIssue = this.databaseIntegrityIssue(candidateDb);
      if (integrityIssue) {
        throw new Error(`Restored RiftLite backup failed validation: ${integrityIssue}`);
      }

      // Stage the replacement beside the live database without touching the
      // canonical file. While that asynchronous write is in progress, normal
      // saves are free to continue and will advance databaseMutationVersion.
      const stagedDatabase = candidateDb;
      let stagedCandidatePath = await this.stageDatabaseFile(stagedDatabase);
      const stagedCandidateOriginalPath = stagedCandidatePath;
      try {
        await this.enqueueDatabaseOperation(async () => {
          // Drain every disk write queued while the candidate was built. The
          // shared operation queue then prevents a candidate commit from
          // overlapping this byte/version fence and synchronous replacement.
          await this.persistQueue.catch(() => undefined);
          const activeDatabaseChanged = this.db !== activeDb
            || this.databaseMutationVersion !== restoreStartMutationVersion
            || !Buffer.from(activeDb.export()).equals(Buffer.from(restoreStartDatabaseBytes));
          if (activeDatabaseChanged) {
            throw new Error("RiftLite data changed while the restore was running. Nothing was replaced; please try the restore again.");
          }
          renameSync(stagedCandidatePath, this.dbPath);
          stagedCandidatePath = "";
          this.db = stagedDatabase;
          candidateDb = null;
          this.databaseMutationVersion += 1;
          try {
            activeDb.close();
          } catch {
            // The validated replacement is already active and safely persisted.
          }
          this.invalidateMatchCache();
          this.invalidateReplayCache();
          // `settings` was normalized from the candidate while preserving this
          // device's credential-vault identity. Keeping it hot avoids a
          // post-restore read that would reconcile/self-heal the active DB
          // outside the serialized restore swap.
          this.settingsCache = settings;
          if (cloudEdit) this.onAccountCloudEdit?.();
        });
      } finally {
        if (stagedCandidatePath) {
          await unlink(stagedCandidatePath).catch(() => undefined);
        }
        this.activeDatabaseStagingPaths.delete(stagedCandidateOriginalPath);
      }
    } catch (error) {
      candidateDb?.close();
      throw error;
    }
    } finally {
      this.restoreInProgress = false;
    }
  }

  async importLegacyData(
    sourcePath = this.legacyDatabasePath,
    options: { skipIfUnchanged?: boolean } = {}
  ): Promise<ImportSummary> {
    await this.database();
    const emptySummary: ImportSummary = { importedMatches: 0, importedHubs: 0, importedSettings: 0, sourcePath };
    const sourceFingerprint = await this.legacyDatabaseFingerprint(sourcePath);
    if (!this.sql || !sourceFingerprint) {
      return emptySummary;
    }
    if (options.skipIfUnchanged && this.readStoreMetadata(LEGACY_IMPORT_METADATA_KEY) === sourceFingerprint) {
      return emptySummary;
    }

    const legacy = new this.sql.Database(await readFile(sourcePath));
    try {
      // Hydrate secure credentials before entering the serialized import. Once
      // cached, the current settings are refreshed by any earlier queued
      // settings mutation before this candidate action runs.
      await this.getSettings();
      const imported = await this.enqueueAccountDataMutation("import-legacy-data", async (db) => {
        const summary: ImportSummary = { ...emptySummary };
        const legacySettings = readLegacySettings(legacy);
        const current = await this.getSettings();
        const joinedHubs = parseLegacyHubs(legacySettings.joined_hubs);
        const settingsPatch: Partial<UserSettings> = {
          username: legacySettings.username || current.username,
          firebaseUid: legacySettings.firebase_uid || current.firebaseUid,
          firebaseRefreshToken: legacySettings.firebase_refresh_token || current.firebaseRefreshToken,
          communitySyncEnabled: legacySettings.auto_sync_enabled === "1" || current.communitySyncEnabled,
          firstRunComplete: current.firstRunComplete || Boolean(legacySettings.username),
          activeHubs: mergeHubs(current.activeHubs, joinedHubs)
        };
        const protectedSettings = await this.prepareSettingsForSave(settingsPatch, current);
        db.run("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
          "settings",
          JSON.stringify(protectedSettings.persistedSettings),
          Date.now()
        ]);
        summary.importedSettings = Object.keys(legacySettings).length;
        summary.importedHubs = joinedHubs.length;

        const rows = legacy.exec("SELECT * FROM matches ORDER BY id ASC")[0];
        const columns = rows?.columns ?? [];
        for (const values of rows?.values ?? []) {
          const row = Object.fromEntries(columns.map((column, index) => [column, values[index]]));
          const match = legacyRowToMatch(row, protectedSettings.runtimeSettings);
          const exists = db.exec("SELECT id FROM matches WHERE id=?", [match.id])[0]?.values.length;
          const normalizedMatch = normalizeImportedMatch(match);
          db.run(
            `INSERT OR IGNORE INTO matches
             (id, platform, status, result, captured_at, updated_at, data_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              normalizedMatch.id,
              normalizedMatch.platform,
              normalizedMatch.status,
              normalizedMatch.result,
              normalizedMatch.capturedAt,
              normalizedMatch.updatedAt,
              JSON.stringify(normalizedMatch)
            ]
          );
          if (!exists) summary.importedMatches += 1;
        }
        db.run(
          "INSERT OR REPLACE INTO store_metadata (key, value, updated_at) VALUES (?, ?, ?)",
          [LEGACY_IMPORT_METADATA_KEY, sourceFingerprint, Date.now()]
        );
        return { summary, runtimeSettings: protectedSettings.runtimeSettings };
      }, {
        invalidateMatches: true,
        onCommitted: ({ runtimeSettings }) => {
          this.settingsCache = runtimeSettings;
        }
      });
      return imported.summary;
    } finally {
      legacy.close();
    }
  }

  private async legacyDatabaseFingerprint(sourcePath: string): Promise<string | null> {
    const info = await stat(sourcePath).catch(() => null);
    if (!info?.isFile()) {
      return null;
    }
    return JSON.stringify({
      version: 1,
      sourcePath: resolve(sourcePath),
      size: info.size,
      modifiedAtMs: Math.trunc(info.mtimeMs)
    });
  }

  private async open(): Promise<void> {
    await mkdir(dirname(this.dbPath), { recursive: true });
    this.sql = await this.initializeSqlJs();
    const bytes = existsSync(this.dbPath) ? await readFile(this.dbPath) : null;
    try {
      this.db = bytes?.length ? new this.sql.Database(bytes) : new this.sql.Database();
      await this.repairDatabaseIfNeeded("startup-integrity-check");
      this.migrateSchema();
      await this.migrateLegacyJson();
      if (this.legacyImportEnabled) {
        await this.importLegacyData(this.legacyDatabasePath, { skipIfUnchanged: true }).catch(() => undefined);
      }
      await this.migrateStoredPayloadsIfNeeded();
      await this.repairDatabaseIfNeeded("post-migration-integrity-check");
      // Hydrate/migrate credentials before taking the startup snapshot so a
      // newly-created recovery backup does not preserve legacy plaintext.
      await this.getSettings();
      await this.persist();
      await this.finalizeLegacyJsonMigration();
      await this.createLastKnownGoodBackup("startup-ok", true).catch(() => undefined);
    } catch (error) {
      try {
        await this.recoverFromStartupOpenFailure(error);
      } catch (recoveryError) {
        // A partially opened database must not bypass the rejected load
        // promise on a later call after recovery failed to preserve it.
        this.db?.close();
        this.db = null;
        this.settingsCache = null;
        this.invalidateMatchCache();
        this.invalidateReplayCache();
        throw recoveryError;
      }
    }
  }

  private async database(): Promise<Database> {
    await this.load();
    if (!this.db) {
      throw new Error("RiftLite database did not initialize");
    }
    return this.db;
  }

  private migrateSchema(): void {
    const db = this.db;
    if (!db) return;
    // Ensure replaced settings pages are zeroed instead of leaving deleted
    // plaintext credential bytes in SQLite free pages.
    db.run("PRAGMA secure_delete=ON");
    db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS store_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_matches_captured_at ON matches(captured_at DESC);
      CREATE TABLE IF NOT EXISTS replays (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_replays_match_id ON replays(match_id);
      CREATE TABLE IF NOT EXISTS replay_purge_tombstones (
        replay_id TEXT PRIMARY KEY,
        purged_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS saved_decks (
        id TEXT PRIMARY KEY,
        source_url TEXT NOT NULL,
        source_key TEXT NOT NULL,
        title TEXT NOT NULL,
        legend TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        last_imported_at TEXT NOT NULL,
        last_refresh_status TEXT NOT NULL,
        last_refresh_error TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_decks_source_key ON saved_decks(source_key) WHERE source_key <> '';
      CREATE TABLE IF NOT EXISTS deck_notebooks (
        deck_id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const existing = db.exec("SELECT value_json FROM settings WHERE key='settings'")[0]?.values[0]?.[0];
    if (!existing) {
      db.run("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
        "settings",
        JSON.stringify(createDefaultSettings()),
        Date.now()
      ]);
    }
  }

  private async migrateLegacyJson(): Promise<void> {
    const db = this.db;
    const migratedPath = `${this.legacyJsonPath}.migrated`;
    if (!db) {
      return;
    }
    if (existsSync(migratedPath)) {
      await this.scrubLegacySettingsJson(migratedPath);
      if (existsSync(this.legacyJsonPath)) {
        await this.scrubLegacySettingsJson(this.legacyJsonPath);
      }
      return;
    }
    if (!existsSync(this.legacyJsonPath)) {
      return;
    }
    try {
      const raw = await readFile(this.legacyJsonPath, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed.settings) {
        const migratedSettings = this.normalizeSettings(parsed.settings);
        db.run("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
          "settings",
          JSON.stringify(migratedSettings),
          Date.now()
        ]);
        // Force the normal settings loader to migrate any legacy credentials
        // into the secure vault before these values are exposed or backed up.
        this.settingsCache = null;
      }
      for (const match of parsed.matches ?? []) {
        db.run(
          `INSERT OR IGNORE INTO matches
           (id, platform, status, result, captured_at, updated_at, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [match.id, match.platform, match.status, match.result, match.capturedAt, match.updatedAt, JSON.stringify(match)]
        );
      }
      // The source stays intact until the vault and SQLite export are durable.
      // finalizeLegacyJsonMigration then retains a sanitized archive.
      this.legacyJsonPendingFinalization = true;
      this.invalidateMatchCache();
    } catch {
      return;
    }
  }

  private async initializeSqlJs(freshRuntime = false): Promise<SqlJsStatic> {
    const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
    if (!freshRuntime) {
      return initSqlJs({ locateFile: () => wasmPath });
    }

    // sql.js memoizes its WASM module in module scope. Evicting this CommonJS
    // wrapper is required to obtain a genuinely fresh WASM heap after a
    // runtime memory fault; calling the imported initializer again would
    // return the poisoned singleton.
    const initializerPath = require.resolve("sql.js/dist/sql-wasm.js");
    delete require.cache[initializerPath];
    const freshInitializer = require(initializerPath) as typeof initSqlJs;
    return freshInitializer({ locateFile: () => wasmPath });
  }

  private async finalizeLegacyJsonMigration(): Promise<void> {
    if (!this.legacyJsonPendingFinalization || !existsSync(this.legacyJsonPath)) {
      return;
    }
    const migratedPath = `${this.legacyJsonPath}.migrated`;
    await this.scrubLegacySettingsJson(this.legacyJsonPath);
    await rename(this.legacyJsonPath, migratedPath);
    this.legacyJsonPendingFinalization = false;
  }

  private async scrubLegacySettingsJson(path: string): Promise<void> {
    let raw = "";
    try {
      raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      if (!parsed.settings) {
        return;
      }
      parsed.settings = redactSensitiveSettings(this.normalizeSettings(parsed.settings));
      await writeFile(path, JSON.stringify(parsed), { encoding: "utf8", mode: 0o600 });
    } catch {
      if (raw) {
        await writeFile(path, redactCorruptSettingsText(raw), { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
      }
    }
  }

  private readStoreMetadata(key: string): string {
    if (!this.db) {
      return "";
    }
    const value = this.db.exec("SELECT value FROM store_metadata WHERE key=?", [key])[0]?.values[0]?.[0];
    return typeof value === "string" ? value : "";
  }

  private async migrateStoredPayloadsIfNeeded(): Promise<void> {
    if (this.readStoreMetadata(STORED_PAYLOAD_MIGRATION_METADATA_KEY) === STORED_PAYLOAD_MIGRATION_VERSION) {
      return;
    }
    await this.migrateStoredPayloads();
    this.db?.run(
      "INSERT OR REPLACE INTO store_metadata (key, value, updated_at) VALUES (?, ?, ?)",
      [STORED_PAYLOAD_MIGRATION_METADATA_KEY, STORED_PAYLOAD_MIGRATION_VERSION, Date.now()]
    );
  }

  private async migrateStoredPayloads(): Promise<void> {
    const db = this.db;
    if (!db) return;
    let changed = false;
    for (const row of db.exec("SELECT id, data_json FROM matches")[0]?.values ?? []) {
      const id = String(row[0]);
      const raw = String(row[1] ?? "");
      try {
        const match = compactMatchForStorage(normalizeStoredMatch(JSON.parse(raw) as MatchDraft));
        const next = JSON.stringify(match);
        if (next !== raw) {
          db.run("UPDATE matches SET data_json=? WHERE id=?", [next, id]);
          changed = true;
        }
      } catch {
        continue;
      }
    }
    for (const row of db.exec("SELECT id, data_json FROM replays")[0]?.values ?? []) {
      const id = String(row[0]);
      const raw = String(row[1] ?? "");
      try {
        const stored = JSON.parse(raw) as StoredReplayRecord;
        const reference = replayPayloadReference(stored);
        const replay = compactReplayForStorage(stored);
        const nextStored = reference
          ? storedReplayWithReference(replay, reference)
          : (await this.replayPayloadStore.prepare(replay)).stored;
        const next = JSON.stringify(nextStored);
        if (next !== raw) {
          db.run("UPDATE replays SET data_json=? WHERE id=?", [next, id]);
          changed = true;
        }
      } catch {
        continue;
      }
    }
    const freePages = Number(db.exec("PRAGMA freelist_count")[0]?.values?.[0]?.[0] ?? 0);
    if (changed || freePages > 100) {
      db.run("VACUUM");
    }
  }

  private readDeckNotebook(db: Database, deckId: string): DeckNotebook {
    const raw = db.exec("SELECT data_json FROM deck_notebooks WHERE deck_id=?", [deckId])[0]?.values[0]?.[0];
    if (typeof raw !== "string") {
      return emptyDeckNotebook(deckId);
    }
    try {
      return normalizeDeckNotebook(deckId, JSON.parse(raw) as DeckNotebook);
    } catch {
      return emptyDeckNotebook(deckId);
    }
  }

  private parseStoredMatch(raw: unknown): MatchDraft | null {
    if (typeof raw !== "string") {
      return null;
    }
    try {
      return normalizeStoredMatch(JSON.parse(raw) as MatchDraft);
    } catch (error) {
      console.warn("Skipping unreadable stored match row", error);
      return null;
    }
  }

  private parseStoredReplayMetadata(raw: unknown): StoredReplayRecord | null {
    if (typeof raw !== "string") {
      return null;
    }
    try {
      return JSON.parse(raw) as StoredReplayRecord;
    } catch (error) {
      console.warn("Skipping unreadable stored replay row", error);
      return null;
    }
  }

  private async hydrateStoredReplay(stored: StoredReplayRecord, allowMetadataOnly = false): Promise<ReplayRecord> {
    try {
      return compactReplayForStorage(await this.replayPayloadStore.hydrate(stored));
    } catch (error) {
      if (!allowMetadataOnly) throw error;
      console.warn(`Replay payload for ${stored.id} could not be loaded`, error);
      return compactReplayForStorage({
        ...withoutReplayPayloadReference(stored),
        payloadUnavailable: true,
        events: [],
        structuredEvents: [],
        visualFrames: [],
        deckTrackerSnapshots: []
      });
    }
  }

  private async prepareStoredReplayUpdate(
    previous: StoredReplayRecord,
    next: ReplayRecord,
    payloadUnchanged: boolean
  ): Promise<StoredReplayRecord> {
    const reference = replayPayloadReference(previous);
    if (payloadUnchanged && reference) {
      return storedReplayWithReference(next, reference);
    }
    return (await this.replayPayloadStore.prepare(next)).stored;
  }

  private writeDeckNotebook(db: Database, deckId: string, notebook: DeckNotebook): void {
    const next = normalizeDeckNotebook(deckId, notebook);
    const updatedAt = next.updatedAt || new Date().toISOString();
    db.run(
      "INSERT OR REPLACE INTO deck_notebooks (deck_id, data_json, updated_at) VALUES (?, ?, ?)",
      [deckId, JSON.stringify({ ...next, updatedAt }), updatedAt]
    );
  }

  private ensureDeckNotebookCurrentVersion(db: Database, deck: SavedDeck): void {
    const current = this.readDeckNotebook(db, deck.id);
    const next = deckNotebookWithCurrentVersion(current, deck);
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      this.writeDeckNotebook(db, deck.id, next);
    }
  }

  /**
   * Serializes complete logical database operations, not merely their final
   * disk writes. This keeps every read-modify-write mutation based on the most
   * recently committed database and prevents two callers from swapping clones
   * derived from the same stale snapshot.
   */
  private enqueueDatabaseOperation<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.databaseOperationQueue
      .catch(() => undefined)
      .then(action);
    this.databaseOperationQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  private enqueueDatabaseRead<T>(
    context: string,
    action: (database: Database) => T | Promise<T>
  ): Promise<T> {
    return this.enqueueDatabaseOperation(() => this.withDatabaseRepair(
      context,
      async () => action(await this.database())
    ));
  }

  private enqueueAtomicDatabaseMutation<T>(
    context: string,
    action: (database: Database) => T | Promise<T>,
    options: AtomicDatabaseMutationOptions<T> = {}
  ): Promise<T> {
    return this.enqueueDatabaseOperation(() => this.withDatabaseRepair(
      context,
      () => this.runAtomicDatabaseMutation(action, { ...options, operationName: context })
    ));
  }

  /** Persist the change and its upload revision in one SQLite commit. */
  private enqueueAccountDataMutation<T>(
    context: string,
    action: (database: Database) => T | Promise<T>,
    options: AtomicDatabaseMutationOptions<T> = {}
  ): Promise<T> {
    return this.enqueueAtomicDatabaseMutation(context, action, { ...options, recordCloudEdit: true });
  }

  /**
   * Runs while databaseOperationQueue is held. Mutations are made against an
   * isolated sql.js clone and only become visible after the staged file rename
   * succeeds. A failed export/write/rename therefore leaves both the active
   * in-memory database and the canonical file at the previous commit.
   */
  private async runAtomicDatabaseMutation<T>(
    action: (database: Database) => T | Promise<T>,
    options: AtomicDatabaseMutationOptions<T> = {}
  ): Promise<T> {
    const startedAt = performance.now();
    const activeDb = await this.database();
    if (!this.sql) {
      throw new Error("RiftLite database did not initialize");
    }
    const account = options.recordCloudEdit ? await this.getSettings() : undefined;
    const startingMutationVersion = this.databaseMutationVersion;
    const activeBytes = activeDb.export();
    let candidateDb: Database | null = new this.sql.Database(activeBytes);
    try {
      const result = await action(candidateDb);
      // Each candidate is a fresh sql.js connection. A duplicate import or
      // rejected guard performs no row writes and must not create a revision.
      const cloudEdit = account?.accountUid && account.accountCloudSyncEnabled &&
        Number(candidateDb.exec("SELECT total_changes()")[0]?.values[0][0]) > 0;
      if (cloudEdit) recordPendingCloudEdit(candidateDb, account);
      const candidateBytes = candidateDb.export();
      if (Buffer.compare(candidateBytes, activeBytes) === 0) {
        candidateDb.close();
        candidateDb = null;
        options.onCommitted?.(result);
        return result;
      }

      if (this.db !== activeDb || this.databaseMutationVersion !== startingMutationVersion) {
        throw new Error("RiftLite data changed while a database operation was running. Nothing was saved; please try again.");
      }

      // Advance the restore fence before the asynchronous disk commit. A
      // failed write may conservatively invalidate a concurrent restore, but it
      // can never allow that restore to discard an attempted live mutation.
      this.databaseMutationVersion += 1;
      const commitMutationVersion = this.databaseMutationVersion;
      const committedDb = candidateDb;
      const persistAfterPrevious = this.persistQueue
        .catch(() => undefined)
        .then(async () => {
          if (this.db !== activeDb || this.databaseMutationVersion !== commitMutationVersion) {
            throw new Error("RiftLite data changed before a database operation could be committed. Nothing was saved; please try again.");
          }
          if (!options.skipPrewriteBackup) {
            await this.createLastKnownGoodBackup("prewrite").catch(() => undefined);
          }
          await this.writeDatabaseFile(committedDb, candidateBytes);
          this.db = committedDb;
          candidateDb = null;
          try {
            activeDb.close();
          } catch {
            // The replacement is already durable and active.
          }
          if (options.invalidateMatches) {
            this.invalidateMatchCache();
          }
          if (options.invalidateReplays) {
            this.invalidateReplayCache();
          }
          options.onCommitted?.(result);
          if (cloudEdit) this.onAccountCloudEdit?.();
        });
      this.persistQueue = persistAfterPrevious;
      await persistAfterPrevious;
      const durationMs = performance.now() - startedAt;
      if (durationMs >= 75) {
        this.performanceReporter?.({
          operation: options.operationName || "database-mutation",
          durationMs: Math.round(durationMs),
          databaseBytes: activeBytes.byteLength,
          candidateBytes: candidateBytes.byteLength
        });
      }
      return result;
    } finally {
      candidateDb?.close();
    }
  }

  private async persist(options: { skipPrewriteBackup?: boolean } = {}): Promise<void> {
    this.databaseMutationVersion += 1;
    const persistAfterPrevious = this.persistQueue
      .catch(() => undefined)
      .then(async () => {
        if (!this.db) {
          return;
        }
        if (!options.skipPrewriteBackup) {
          await this.createLastKnownGoodBackup("prewrite").catch(() => undefined);
        }
        await this.writeDatabaseFile(this.db);
      });
    this.persistQueue = persistAfterPrevious;
    await persistAfterPrevious;
  }

  private async writeDatabaseFile(database: Database, exportedBytes?: Uint8Array): Promise<void> {
    return this.writeDatabaseBytes(exportedBytes ?? database.export());
  }

  private async writeDatabaseBytes(bytes: Uint8Array): Promise<void> {
    const tempPath = await this.stageDatabaseBytes(bytes);
    try {
      await rename(tempPath, this.dbPath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    } finally {
      this.activeDatabaseStagingPaths.delete(tempPath);
    }
  }

  private async stageDatabaseFile(database: Database): Promise<string> {
    return this.stageDatabaseBytes(database.export());
  }

  private async stageDatabaseBytes(bytes: Uint8Array): Promise<string> {
    await mkdir(dirname(this.dbPath), { recursive: true });
    const tempPath = `${this.dbPath}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`;
    this.activeDatabaseStagingPaths.add(tempPath);
    try {
      await writeFile(tempPath, bytes);
      return tempPath;
    } catch (error) {
      this.activeDatabaseStagingPaths.delete(tempPath);
      throw error;
    }
  }

  private async withDatabaseRepair<T>(context: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isSqlJsRuntimeFailure(error)) {
        await this.reopenCanonicalDatabaseAfterRuntimeFailure(context);
        // Deliberately retry only once. If the fresh sql.js Database also
        // fails, leave the canonical file untouched and require an app restart.
        return action();
      }
      if (isDatabaseMalformedError(error)) {
        await this.repairDatabase(context);
        return action();
      }
      // A poisoned WASM heap can surface arbitrary bytes as the first error
      // message. Probe the active database before trusting an unrecognized
      // exception; a failed SELECT 1 proves the runtime itself must be reopened.
      if (this.databaseRuntimeProbeFailure()) {
        await this.reopenCanonicalDatabaseAfterRuntimeFailure(context);
        return action();
      }
      throw error;
    }
  }

  private databaseRuntimeProbeFailure(): unknown | null {
    if (!this.db) {
      return null;
    }
    try {
      this.db.exec("SELECT 1");
      return null;
    } catch (error) {
      return error;
    }
  }

  /**
   * A sql.js WebAssembly runtime failure poisons the active Database object;
   * VACUUMing that same object cannot repair it. Reopen the last durably
   * committed SQLite file instead. This runs while
   * databaseOperationQueue is held, so no other mutation can race the swap.
   */
  private async reopenCanonicalDatabaseAfterRuntimeFailure(context: string): Promise<void> {
    if (!this.sql) {
      throw new Error("RiftLite database did not initialize");
    }
    await this.persistQueue.catch(() => undefined);
    if (!existsSync(this.dbPath)) {
      throw new Error("RiftLite could not reopen its database after a sql.js runtime failure because no durable database file exists.");
    }

    await this.createLastKnownGoodBackup(`runtime-reopen-${context}`, true).catch(() => undefined);
    const bytes = await readFile(this.dbPath);
    const freshSql = await this.initializeSqlJs(true);
    let reopened: Database | null = null;
    try {
      reopened = new freshSql.Database(bytes);
      const issue = this.databaseIntegrityIssue(reopened);
      if (issue) {
        throw new Error(`RiftLite could not reopen its database after a sql.js runtime failure: ${issue}`);
      }

      const previous = this.db;
      this.sql = freshSql;
      this.db = reopened;
      reopened = null;
      this.databaseMutationVersion += 1;
      this.settingsCache = null;
      this.invalidateMatchCache();
      this.invalidateReplayCache();
      try {
        previous?.close();
      } catch {
        // The replacement is already validated and active.
      }
    } finally {
      try {
        reopened?.close();
      } catch {
        // Preserve the original reopen error.
      }
    }
  }

  private async repairDatabaseIfNeeded(context: string): Promise<void> {
    const issue = this.databaseIntegrityIssue();
    if (issue) {
      await this.repairDatabase(context, issue);
    }
  }

  private databaseIntegrityIssue(database = this.db): string {
    if (!database) {
      return "";
    }
    try {
      const value = String(database.exec("PRAGMA integrity_check")[0]?.values?.[0]?.[0] ?? "");
      return value && value.toLowerCase() !== "ok" ? value : "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private async repairDatabase(context: string, knownIssue = ""): Promise<void> {
    if (!this.db) {
      return;
    }
    await this.backupDatabase(context);
    this.db.run("VACUUM");
    const issue = this.databaseIntegrityIssue();
    if (issue) {
      throw new Error(`RiftLite database repair failed: ${knownIssue || issue}`);
    }
    await mkdir(dirname(this.dbPath), { recursive: true });
    await this.persist();
  }

  private async recoverFromStartupOpenFailure(error: unknown): Promise<void> {
    const preservedPath = await this.backupDatabase("startup-open-failed");
    const failurePath = join(dirname(this.dbPath), `riftlite-startup-open-failed-${Date.now()}.log`);
    const errorText = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
    await writeFile(
      failurePath,
      errorText,
      "utf8"
    ).catch(() => undefined);
    if (!this.sql) {
      throw error;
    }
    if (await this.restoreLatestUsableDatabaseBackup("startup-open-failed")) {
      return;
    }
    this.db?.close();
    this.db = new this.sql.Database();
    this.settingsCache = null;
    this.matchesCache = null;
    this.invalidateReplayCache();
    this.migrateSchema();
    await this.migrateLegacyJson().catch(() => undefined);
    await this.migrateStoredPayloadsIfNeeded().catch(() => undefined);
    if (this.legacyImportEnabled) {
      await this.importLegacyData(this.legacyDatabasePath, { skipIfUnchanged: true }).catch(() => undefined);
    }
    await this.getSettings();
    await this.persist();
    await this.finalizeLegacyJsonMigration().catch(() => undefined);
    await this.createLastKnownGoodBackup("startup-fresh-after-corrupt-db", true).catch(() => undefined);
    await writeFile(
      failurePath,
      `${errorText}\n\nNo usable automatic database backup was found. RiftLite preserved the unreadable database at ${preservedPath || this.dbPath} and started with a fresh local database.`,
      "utf8"
    ).catch(() => undefined);
  }

  private async backupDatabase(context: string): Promise<string> {
    if (!existsSync(this.dbPath)) {
      return "";
    }
    const safeContext = context.replace(/[^a-z0-9-]+/gi, "-").slice(0, 40) || "repair";
    const backupPath = join(dirname(this.dbPath), `riftlite-v06-${safeContext}-backup-${Date.now()}.sqlite`);
    const temporaryPath = `${backupPath}.${randomUUID()}.tmp`;
    try {
      await copyFile(this.dbPath, temporaryPath);
      await rename(temporaryPath, backupPath);
    } catch (error) {
      throw new Error("RiftLite could not preserve the existing database. Recovery stopped before replacing it.", { cause: error });
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
    return backupPath;
  }

  private databaseBackupDirectory(): string {
    return join(dirname(this.dbPath), "database-backups");
  }

  private async createLastKnownGoodBackup(context: string, force = false): Promise<string> {
    if (!existsSync(this.dbPath)) {
      return "";
    }
    const now = Date.now();
    if (!force && now - this.lastDatabaseBackupAt < DATABASE_BACKUP_MIN_INTERVAL_MS) {
      return "";
    }
    const directory = this.databaseBackupDirectory();
    await mkdir(directory, { recursive: true });
    const safeContext = context.replace(/[^a-z0-9-]+/gi, "-").slice(0, 32) || "snapshot";
    const backupPath = join(directory, `riftlite-v06-auto-${safeContext}-${now}.sqlite`);
    await copyFile(this.dbPath, backupPath);
    this.lastDatabaseBackupAt = now;
    await this.pruneLastKnownGoodBackups();
    return backupPath;
  }

  private async pruneLastKnownGoodBackups(): Promise<void> {
    const files = await this.listAutoBackupFiles();
    for (const file of files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(DATABASE_BACKUP_RETENTION)) {
      await unlink(file.path).catch(() => undefined);
    }
  }

  private async replaceRecoveryBackupsAfterEnhancedInsightsClear(): Promise<void> {
    for (const file of await this.listRecoveryBackupCandidates()) {
      await unlink(file.path);
    }
    await this.removeUnreferencedReplayPayloads();
    await this.replayPayloadStore.removeTemporaryFiles();
    await this.removeDatabaseStagingTemporaryFiles();
    this.lastDatabaseBackupAt = 0;
    await this.createLastKnownGoodBackup("post-insights-clear", true);
  }

  private async removeDatabaseStagingTemporaryFiles(): Promise<void> {
    const directory = dirname(this.dbPath);
    if (!existsSync(directory)) {
      return;
    }
    const filePattern = new RegExp(
      `^${escapeRegularExpression(basename(this.dbPath))}\\.tmp-\\d+-\\d+-${UUID_FILE_PART_PATTERN}$`
    );
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isFile() && filePattern.test(entry.name) && !this.activeDatabaseStagingPaths.has(path)) {
        await unlink(path);
      }
    }
  }

  private async removeUnreferencedReplayPayloads(): Promise<void> {
    const referencedFiles = await this.enqueueDatabaseRead("list-replay-payload-references", (db) => {
      const rows = db.exec("SELECT data_json FROM replays")[0]?.values ?? [];
      return new Set(rows.flatMap((row) => {
        const stored = this.parseStoredReplayMetadata(row[0]);
        const reference = stored ? replayPayloadReference(stored) : null;
        return reference ? [reference.fileName] : [];
      }));
    });
    const directory = join(dirname(this.dbPath), "replay-payloads");
    if (!existsSync(directory)) {
      return;
    }
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isFile()
        && REPLAY_PAYLOAD_FILE_PATTERN.test(entry.name)
        && !referencedFiles.has(entry.name)
      ) {
        await unlink(join(directory, entry.name));
      }
    }
  }

  private async listAutoBackupFiles(): Promise<Array<{ path: string; mtimeMs: number }>> {
    const directory = this.databaseBackupDirectory();
    if (!existsSync(directory)) {
      return [];
    }
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const files: Array<{ path: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^riftlite-v06-auto-.*\.sqlite$/i.test(entry.name)) {
        continue;
      }
      const path = join(directory, entry.name);
      const info = await stat(path).catch(() => null);
      if (info) {
        files.push({ path, mtimeMs: info.mtimeMs });
      }
    }
    return files;
  }

  private async listRecoveryBackupCandidates(): Promise<Array<{ path: string; mtimeMs: number }>> {
    const directories = [this.databaseBackupDirectory(), dirname(this.dbPath)];
    const seen = new Set<string>();
    const files: Array<{ path: string; mtimeMs: number }> = [];
    for (const directory of directories) {
      if (!existsSync(directory)) {
        continue;
      }
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const isCandidate =
          /^riftlite-v06-auto-.*\.sqlite$/i.test(entry.name) ||
          /^riftlite-v06-.*-backup-\d+\.sqlite$/i.test(entry.name);
        if (!isCandidate) {
          continue;
        }
        const path = join(directory, entry.name);
        if (seen.has(path) || path === this.dbPath) {
          continue;
        }
        seen.add(path);
        const info = await stat(path).catch(() => null);
        if (info) {
          files.push({ path, mtimeMs: info.mtimeMs });
        }
      }
    }
    return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  private async restoreLatestUsableDatabaseBackup(context: string): Promise<boolean> {
    if (!this.sql) {
      return false;
    }
    const candidates = await this.listRecoveryBackupCandidates();
    for (const candidate of candidates) {
      let candidateDb: Database | null = null;
      try {
        const bytes = await readFile(candidate.path);
        if (!bytes.length) {
          continue;
        }
        candidateDb = new this.sql.Database(bytes);
        const issue = this.databaseIntegrityIssue(candidateDb);
        if (issue) {
          candidateDb.close();
          candidateDb = null;
          continue;
        }
        await copyFile(candidate.path, this.dbPath);
        this.db?.close();
        this.db = candidateDb;
        candidateDb = null;
        this.settingsCache = null;
        this.migrateSchema();
        await this.migrateLegacyJson().catch(() => undefined);
        await this.migrateStoredPayloadsIfNeeded().catch(() => undefined);
        await this.getSettings();
        await this.repairDatabaseIfNeeded(`restore-${context}`);
        await this.persist();
        await this.finalizeLegacyJsonMigration().catch(() => undefined);
        await this.createLastKnownGoodBackup(`restored-${context}`, true).catch(() => undefined);
        return true;
      } catch {
        candidateDb?.close();
      }
    }
    return false;
  }
}

function readLegacySettings(db: Database): Record<string, string> {
  const result = db.exec("SELECT key, value FROM settings")[0];
  return Object.fromEntries((result?.values ?? []).map((row) => [String(row[0]), String(row[1] ?? "")]));
}

function parseLegacyHubs(raw: string | undefined): UserSettings["activeHubs"] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    return parsed.map((hub) => ({
      id: String(hub.id ?? ""),
      name: String(hub.name ?? hub.id ?? ""),
      sync: hub.sync !== false,
      role: "member" as const,
      joinedAt: new Date().toISOString()
    })).filter((hub) => hub.id && hub.name);
  } catch {
    return [];
  }
}

function mergeHubs(current: UserSettings["activeHubs"], imported: UserSettings["activeHubs"]): UserSettings["activeHubs"] {
  const byId = new Map<string, UserSettings["activeHubs"][number]>();
  for (const hub of [...imported, ...current]) {
    byId.set(hub.id, { ...byId.get(hub.id), ...hub });
  }
  return [...byId.values()];
}

function legacyRowToMatch(row: Record<string, unknown>, settings: UserSettings): MatchDraft {
  const id = `legacy-${readString(row.id)}`;
  const capturedAt = normalizeLegacyDate(readString(row.date));
  const games = parseGames(readString(row.games_json), row);
  const syncCommunity = readString(row.synced) === "1" ? "synced" : settings.communitySyncEnabled ? "pending" : "disabled";
  return {
    id,
    platform: "tcga",
    status: "saved",
    capturedAt,
    updatedAt: capturedAt,
    result: readResult(row.result),
    format: readFormat(row.format),
    score: readString(row.score),
    myName: settings.username,
    opponentName: readString(row.opp_name),
    myChampion: normalizeLegendName(row.my_champion),
    opponentChampion: normalizeLegendName(row.opp_champion),
    myBattlefield: readString(row.my_battlefield),
    opponentBattlefield: readString(row.opp_battlefield),
    deckName: readString(row.deck_name),
    deckSourceId: readString(row.deck_source_key) || readString(row.deck_id),
    deckSourceUrl: readString(row.deck_source_url),
    deckSourceKey: readString(row.deck_source_key),
    deckSnapshotJson: readString(row.deck_snapshot_json),
    flags: readString(row.flags),
    notes: readString(row.notes),
    games,
    rawEvidence: [],
    sync: {
      community: syncCommunity,
      hubs: Object.fromEntries(settings.activeHubs.filter((hub) => hub.sync).map((hub) => [hub.id, "pending"])),
      teams: Object.fromEntries((settings.activeTeams ?? []).filter((team) => team.sync).map((team) => [team.id, "pending"]))
    }
  };
}

function normalizeImportedMatch(match: MatchDraft): MatchDraft {
  return normalizeStoredMatch(match);
}

function mergeDeferredReviewFields(current: MatchDraft, draft: MatchDraft, updatedAt: string): MatchDraft {
  return {
    ...current,
    // These are the fields the review modal can correct. System-owned capture,
    // replay association, deletion, and sync fields remain on `current`.
    result: draft.result,
    format: draft.format,
    score: draft.score,
    myName: draft.myName,
    opponentName: draft.opponentName,
    myChampion: draft.myChampion,
    opponentChampion: draft.opponentChampion,
    myBattlefield: draft.myBattlefield,
    opponentBattlefield: draft.opponentBattlefield,
    deckName: draft.deckName,
    deckSourceId: draft.deckSourceId,
    deckSourceUrl: draft.deckSourceUrl,
    deckSourceKey: draft.deckSourceKey,
    deckSnapshotJson: draft.deckSnapshotJson,
    flags: draft.flags,
    notes: draft.notes,
    importedPlayNotes: draft.importedPlayNotes ?? current.importedPlayNotes,
    insightContext: draft.insightContext ?? current.insightContext,
    games: draft.games,
    keepReplay: draft.keepReplay,
    testingSessionId: draft.testingSessionId ?? current.testingSessionId,
    testingSessionLabel: draft.testingSessionLabel ?? current.testingSessionLabel,
    rawEvidence: mergeDeferredReviewEvidence(current.rawEvidence, draft.rawEvidence),
    status: draft.status,
    updatedAt,
    sync: current.sync
  };
}

function mergeDeferredReviewEvidence(
  current: MatchDraft["rawEvidence"] | undefined,
  draft: MatchDraft["rawEvidence"] | undefined
): MatchDraft["rawEvidence"] {
  const merged = new Map<string, MatchDraft["rawEvidence"][number]>();
  for (const event of [...(current ?? []), ...(draft ?? [])]) {
    const key = event.id || `${event.platform}|${event.kind}|${event.capturedAt}|${event.url}`;
    merged.set(key, event);
  }
  return [...merged.values()];
}

function normalizeStoredMatch(match: MatchDraft): MatchDraft {
  const deckSourceKey = match.deckSourceKey || match.deckSourceId || "";
  return {
    ...match,
    atlasHistory: atlasHistoryForMatch(match.atlasHistory, match),
    atlasHistoryMarkers: normalizeAtlasHistoryMarkers(match.atlasHistoryMarkers),
    source: match.source ?? "capture",
    myChampion: normalizeLegendName(match.myChampion),
    opponentChampion: normalizeLegendName(match.opponentChampion),
    deckSourceId: deckSourceKey,
    deckSourceKey,
    deckSourceUrl: match.deckSourceUrl ?? "",
    deckSnapshotJson: match.deckSnapshotJson ?? "",
    sync: {
      community: match.sync?.community ?? "disabled",
      hubs: match.sync?.hubs ?? {},
      teams: match.sync?.teams ?? {}
    }
  };
}

function compactMatchForStorage(match: MatchDraft): MatchDraft {
  const shouldKeepEvidence = match.status !== "saved" || match.result === "Incomplete";
  return {
    ...match,
    rawEvidence: shouldKeepEvidence ? compactCaptureEvents(match.rawEvidence, 60) : []
  };
}

function compactReplayForStorage(replay: ReplayRecord): ReplayRecord {
  return {
    ...replay,
    events: compactCaptureEvents(replay.events ?? [], 24),
    // MatchSessionTracker caps this stream at 420. Retain the whole stream so
    // Replay Intelligence never loses the opening turns of a long match.
    structuredEvents: replay.structuredEvents?.slice(-600),
    visualFrames: replay.visualFrames ?? [],
    video: compactReplayVideoAsset(replay.video),
    matchSnapshot: replay.matchSnapshot ? compactMatchForStorage(replay.matchSnapshot) : undefined
  };
}

function enhancedInsightsClearCutoff(db: Database): number {
  const raw = db.exec(
    "SELECT value FROM store_metadata WHERE key=?",
    [ENHANCED_INSIGHTS_CLEAR_CUTOFF_METADATA_KEY]
  )[0]?.values[0]?.[0];
  const parsed = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function capturedAfterEnhancedInsightsClear(capturedAt: string, cutoff: number): boolean {
  const captured = Date.parse(capturedAt);
  return Number.isFinite(captured) && captured > cutoff;
}

function withoutEnhancedInsightsMatchData(match: MatchDraft): MatchDraft {
  const { insightContext: _insightContext, ...withoutInsightContext } = match;
  return { ...withoutInsightContext, rawEvidence: [] } as MatchDraft;
}

function applyEnhancedInsightsClearCutoffToMatch(db: Database, match: MatchDraft): MatchDraft {
  const cutoff = enhancedInsightsClearCutoff(db);
  if (!cutoff || !match.insightContext || capturedAfterEnhancedInsightsClear(match.capturedAt, cutoff)) {
    return match;
  }
  return withoutEnhancedInsightsMatchData(match);
}

function replayHasEnhancedInsightsData(replay: ReplayRecord): boolean {
  return Boolean(
    replay.enhancedInsights
    || replay.matchSnapshot?.insightContext
    || (replay.flags ?? []).some((flag) => flag.id.startsWith("enhanced-insight-"))
  );
}

function withoutEnhancedInsightsReplayData(replay: ReplayRecord): ReplayRecord {
  const {
    enhancedInsights: _enhancedInsights,
    intelligence: _enhancedIntelligence,
    ...withoutEnhancedMarker
  } = replay;
  const matchSnapshot = withoutEnhancedMarker.matchSnapshot
    ? withoutEnhancedInsightsMatchData(withoutEnhancedMarker.matchSnapshot)
    : undefined;
  return {
    ...withoutEnhancedMarker,
    ...(matchSnapshot ? { matchSnapshot } : {}),
    events: [],
    structuredEvents: [],
    flags: (withoutEnhancedMarker.flags ?? []).filter((flag) => !flag.id.startsWith("enhanced-insight-"))
  };
}

function applyEnhancedInsightsClearCutoffToReplay(db: Database, replay: ReplayRecord): ReplayRecord {
  const cutoff = enhancedInsightsClearCutoff(db);
  if (!cutoff || !replayHasEnhancedInsightsData(replay) || capturedAfterEnhancedInsightsClear(replay.capturedAt, cutoff)) {
    return replay;
  }
  return withoutEnhancedInsightsReplayData(replay);
}

function enhancedReplayDataIsCleared(replay: ReplayRecord): boolean {
  return !replay.enhancedInsights
    && !replay.matchSnapshot?.insightContext
    && !(replay.matchSnapshot?.rawEvidence?.length)
    && !(replay.events?.length)
    && !(replay.structuredEvents?.length)
    && !(replay.flags ?? []).some((flag) => flag.id.startsWith("enhanced-insight-"))
    && !(replay.intelligence?.corrections.length)
    && !(replay.intelligence?.moments.length);
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compactReplayVideoAsset(video: ReplayRecord["video"]): ReplayRecord["video"] {
  if (!video) {
    return undefined;
  }
  const clean: Record<string, unknown> = { ...video };
  delete clean.data;
  delete clean.asset;
  delete clean.sourcePath;
  delete clean.sourceUrl;
  return clean as unknown as ReplayRecord["video"];
}

async function mapWithConcurrency<T, R>(
  values: T[],
  limit: number,
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(values[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function compactCaptureEvents(events: CaptureEvent[], limit: number): CaptureEvent[] {
  return [...events]
    .slice(-limit)
    .map((event) => ({
      ...event,
      payload: compactCapturePayload(event.payload)
    }));
}

function compactCapturePayload(payload: Record<string, unknown> = {}): Record<string, unknown> {
  const keys = [
    "reason",
    "active",
    "format",
    "atlasResultKind",
    "atlasLocalPlayerSeat",
    "atlasLocalBattlefieldZone",
    "atlasOpponentBattlefieldZone",
    "endText",
    "configuredUsername",
    "localPlayerName",
    "myName",
    "opponentName",
    "myChampion",
    "opponentChampion",
    "myChampionCode",
    "opponentChampionCode",
    "myChampionImage",
    "opponentChampionImage",
    "myBattlefield",
    "opponentBattlefield",
    "myBattlefieldCode",
    "opponentBattlefieldCode",
    "myBattlefieldImage",
    "opponentBattlefieldImage",
    "roomCode",
    "phase",
    "turnText",
    "wentFirst",
    "deckName",
    "deckSourceId",
    "score",
    "scoreSource"
  ];
  const compact: Record<string, unknown> = {};
  for (const key of keys) {
    if (payload[key] !== undefined) {
      compact[key] = compactUnknown(payload[key]);
    }
  }
  compact.payloadKeys = Array.isArray(payload.payloadKeys)
    ? payload.payloadKeys.filter((value): value is string => typeof value === "string").slice(0, 80)
    : Object.keys(payload).filter((key) => key !== "payloadKeys").sort();
  if (Array.isArray(payload.counterPlayers)) {
    compact.counterPlayers = payload.counterPlayers.slice(0, 4).map(compactUnknown);
  }
  if (Array.isArray(payload.battlefieldCandidates)) {
    compact.battlefieldCandidates = payload.battlefieldCandidates.slice(0, 10).map(compactBattlefieldCandidate);
  }
  if (Array.isArray(payload.atlasScoreCandidates)) {
    compact.atlasScoreCandidates = payload.atlasScoreCandidates.slice(0, 8).map(compactUnknown);
  }
  if (Array.isArray(payload.rows)) {
    compact.rows = payload.rows.slice(-12).map((row) => {
      const record = row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : {};
      const observedAt = compactStoredObservedAt(record.observedAt);
      return {
        key: truncateStoredValue(record.key, 80),
        text: truncateStoredValue(record.text, 200),
        ...(observedAt ? { observedAt } : {})
      };
    });
  }
  return compact;
}

function compactBattlefieldCandidate(value: unknown): Record<string, unknown> {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    side: truncateStoredValue(record.side, 20),
    text: truncateStoredValue(record.text, 140),
    code: truncateStoredValue(record.code, 40),
    image: truncateStoredValue(record.image, 300),
    hidden: record.hidden === true,
    capturedAt: truncateStoredValue(record.capturedAt, 40)
  };
}

function compactUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return truncateStoredValue(value, 320);
  }
  if (typeof value === "number" || typeof value === "boolean" || value == null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 12).map(compactUnknown);
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 20)
        .map(([key, nested]) => [key, compactUnknown(nested)])
    );
  }
  return "";
}

function truncateStoredValue(value: unknown, limit: number): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function isDatabaseMalformedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database disk image is malformed|database corruption|malformed database|file is not a database/i.test(message);
}

function compactStoredObservedAt(value: unknown): string {
  if (typeof value !== "string" || value.length > 64) {
    return "";
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 40) : "";
}

function isSqlJsRuntimeFailure(error: unknown): boolean {
  if (typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  return name === "RuntimeError" ||
    /memory access out of bounds|null function or function signature mismatch|table index is out of bounds|bad parameter or other api misuse/i.test(message);
}

function savedDeckFromRow(row: unknown[]): SavedDeck {
  return {
    id: readString(row[0]),
    sourceUrl: readString(row[1]),
    sourceKey: readString(row[2]),
    title: readString(row[3]),
    legend: normalizeLegendName(row[4]),
    snapshotJson: readString(row[5]),
    lastImportedAt: readString(row[6]),
    lastRefreshStatus: readString(row[7]),
    lastRefreshError: readString(row[8])
  };
}

function normalizeStoredDeck(deck: SavedDeck): SavedDeck {
  const importedAt = deck.lastImportedAt || new Date().toISOString();
  return {
    id: deck.id || randomUUID(),
    sourceUrl: deck.sourceUrl ?? "",
    sourceKey: deck.sourceKey ?? "",
    title: deck.title?.trim() || "Untitled deck",
    legend: normalizeLegendName(deck.legend),
    snapshotJson: deck.snapshotJson ?? "",
    lastImportedAt: importedAt,
    lastRefreshStatus: deck.lastRefreshStatus || "ok",
    lastRefreshError: deck.lastRefreshError ?? ""
  };
}

function parseGames(raw: string, row: Record<string, unknown>): MatchDraft["games"] {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
      const games = parsed.map((game, index) => ({
        gameNumber: index + 1,
        result: readResult(game.result),
        myPoints: readNumber(game.my_points ?? game.myPoints),
        oppPoints: readNumber(game.opp_points ?? game.oppPoints),
        myBattlefield: readString(game.my_bf ?? game.myBattlefield),
        oppBattlefield: readString(game.opp_bf ?? game.oppBattlefield),
        extraBattlefields: readStringArray(game.extraBattlefields ?? game.extra_battlefields ?? game.specialBattlefields),
        wentFirst: readWentFirst(game.went_first ?? game.wentFirst)
      }));
      if (games.length) return games;
    } catch {
      // Fall through to single-game fallback.
    }
  }
  return [{
    gameNumber: 1,
    result: readResult(row.result),
    myBattlefield: readString(row.my_battlefield),
    oppBattlefield: readString(row.opp_battlefield),
    extraBattlefields: [],
    wentFirst: readWentFirst(row.went_first)
  }];
}

function normalizeLegacyDate(value: string): string {
  if (!value) return new Date().toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

function readFormat(value: unknown): MatchDraft["format"] {
  const raw = readString(value).toLowerCase().replace(/\s+/g, "");
  if (raw === "bo3" || raw === "bestof3") return "Bo3";
  if (raw === "auto") return "Auto";
  return "Bo1";
}

function readResult(value: unknown): MatchDraft["result"] {
  const raw = readString(value);
  if (raw === "Win" || raw === "Loss" || raw === "Draw" || raw === "Incomplete") return raw;
  return "Incomplete";
}

function readWentFirst(value: unknown): "1st" | "2nd" | "" {
  const raw = readString(value);
  return raw === "1st" || raw === "2nd" ? raw : "";
}

function readNumber(value: unknown): number | undefined {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function readStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(readString).filter(Boolean);
  }
  const raw = readString(value);
  return raw ? raw.split(/[,|]/).map(readString).filter(Boolean) : [];
}

function readString(value: unknown): string {
  return String(value ?? "").trim();
}
