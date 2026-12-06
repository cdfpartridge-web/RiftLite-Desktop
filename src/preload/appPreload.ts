import { contextBridge, ipcRenderer } from "electron";
import type {
  AtlasBreakdownReady,
  AtlasKnownOpponentHandState,
  BrowserInfo,
  BattlefieldOption,
  CommunityMatch,
  CaptureDiagnosticsSummary,
  CaptureEvent,
  CaptureHealth,
  GameWebviewFailure,
  DeckNotebook,
  DeckTrackerState,
  GamePlatform,
  HubActionResult,
  ImportSummary,
  MatchDraft,
  OverlayInfo,
  PrivateHubSyncResult,
  ReplayVideoAsset,
  ReplayVideoFinalizeOptions,
  ReplayVideoKeyframeOptions,
  ReplayWindowCaptureSource,
  ReplayVideoSession,
  ReplayVideoStartOptions,
  ReplayRecord,
  ReplayMp4ExportProgress,
  ReplayScreenshotFrame,
  ReplayVideoCaptureMode,
  RiftLiteApi,
  SavedDeck,
  ScreenshotResult,
  UpdateStatus,
  UserSettings
} from "../shared/types.js";

const api: RiftLiteApi = {
  localScorepadPreview: process.argv.includes("--riftlite-scorepad-preview"),
  getSettings: () => ipcRenderer.invoke("settings:get") as Promise<UserSettings>,
  saveSettings: (settings) => ipcRenderer.invoke("settings:save", settings) as Promise<UserSettings>,
  clearEnhancedInsightsData: () => ipcRenderer.invoke("insights:clear-data") as ReturnType<RiftLiteApi["clearEnhancedInsightsData"]>,
  updateRawCaptureSettings: (settings, expectedAccountUid) => ipcRenderer.invoke("settings:raw-capture:update", settings, expectedAccountUid) as Promise<UserSettings>,
  setWebReplayDiscordShareHub: (hubId, selected) => ipcRenderer.invoke("settings:web-replay-discord-hub:set", hubId, selected) as Promise<UserSettings>,
  getCaptureHealth: () => ipcRenderer.invoke("capture:health:get") as Promise<CaptureHealth>,
  getAtlasBreakdownPreview: (id) => ipcRenderer.invoke("atlas:game-breakdown-preview", id),
  getGamePlatformSwitchStatus: () => ipcRenderer.invoke("capture:platform-switch-status"),
  forceCaptureReview: (platform) => ipcRenderer.invoke("capture:force-review", platform) as Promise<MatchDraft | null>,
  dismissMatchReview: () => ipcRenderer.invoke("capture:dismiss-review") as Promise<void>,
  getMatches: () => ipcRenderer.invoke("matches:get") as Promise<MatchDraft[]>,
  refreshAtlasHistoryDecks: (matchId) => ipcRenderer.invoke("matches:atlas-history", matchId),
  sendAtlasHistoryToReplay: (matchId) => ipcRenderer.invoke("matches:atlas-history:replay", matchId),
  getDeletedMatches: () => ipcRenderer.invoke("matches:deleted") as Promise<MatchDraft[]>,
  saveMatchDraft: (draft) => ipcRenderer.invoke("matches:save-draft", draft) as Promise<MatchDraft>,
  importPhoneScorepadMatch: (draft) => ipcRenderer.invoke("scorepad:import-phone-match", draft) as Promise<boolean>,
  deferMatchReview: (draft) => ipcRenderer.invoke("matches:defer-review", draft) as Promise<MatchDraft>,
  confirmMatch: (draft) => ipcRenderer.invoke("matches:confirm", draft) as Promise<MatchDraft>,
  previewCombinedMatches: (matchIds) => ipcRenderer.invoke("matches:combine-preview", matchIds) as ReturnType<RiftLiteApi["previewCombinedMatches"]>,
  saveCombinedMatches: (payload) => ipcRenderer.invoke("matches:combine-save", payload) as Promise<MatchDraft>,
  undoCombinedMatch: (combinedMatchId) => ipcRenderer.invoke("matches:combine-undo", combinedMatchId) as Promise<MatchDraft[]>,
  deleteMatch: (id, fallbackDraft) => ipcRenderer.invoke("matches:delete", id, fallbackDraft) as Promise<void>,
  restoreMatch: (id) => ipcRenderer.invoke("matches:restore", id) as Promise<MatchDraft | null>,
  purgeMatch: (id) => ipcRenderer.invoke("matches:purge", id) as Promise<void>,
  exportMatchHistoryCsv: (payload) => ipcRenderer.invoke("matches:export-csv", payload) as ReturnType<RiftLiteApi["exportMatchHistoryCsv"]>,
  getDecks: () => ipcRenderer.invoke("decks:get") as Promise<SavedDeck[]>,
  importDeck: (url, choice) => ipcRenderer.invoke("decks:import", url, choice) as ReturnType<RiftLiteApi["importDeck"]>,
  importDeckText: (text, choice) => ipcRenderer.invoke("decks:import-text", text, choice) as ReturnType<RiftLiteApi["importDeckText"]>,
  refreshDeck: (id) => ipcRenderer.invoke("decks:refresh", id) as Promise<SavedDeck>,
  renameDeck: (id, title) => ipcRenderer.invoke("decks:rename", id, title) as Promise<SavedDeck>,
  deleteDeck: (id) => ipcRenderer.invoke("decks:delete", id) as Promise<void>,
  setActiveDeck: (id) => ipcRenderer.invoke("decks:set-active", id) as Promise<UserSettings>,
  getDeckNotebook: (deckId) => ipcRenderer.invoke("decks:notebook:get", deckId) as Promise<DeckNotebook>,
  saveDeckNotebook: (deckId, notebook) => ipcRenderer.invoke("decks:notebook:save", deckId, notebook) as Promise<DeckNotebook>,
  exportDeckNotebook: (deckId) => ipcRenderer.invoke("decks:notebook:export", deckId) as Promise<string>,
  importDeckNotebook: () => ipcRenderer.invoke("decks:notebook:import") as Promise<DeckNotebook | null>,
  exportDeckPackage: (deckId, notebook) => ipcRenderer.invoke("decks:package:export", deckId, notebook) as ReturnType<RiftLiteApi["exportDeckPackage"]>,
  importDeckPackage: () => ipcRenderer.invoke("decks:package:import") as ReturnType<RiftLiteApi["importDeckPackage"]>,
  exportDeckPackageText: (deckId, notebook) => ipcRenderer.invoke("decks:package:export-text", deckId, notebook) as ReturnType<RiftLiteApi["exportDeckPackageText"]>,
  importDeckPackageText: (text) => ipcRenderer.invoke("decks:package:import-text", text) as ReturnType<RiftLiteApi["importDeckPackageText"]>,
  getDeckChecklist: deckId => ipcRenderer.invoke("decks:checklist", deckId) as ReturnType<RiftLiteApi["getDeckChecklist"]>,
  exportDeckPrepPdf: (deckId, notebook, checklistPrints) => ipcRenderer.invoke("decks:prep:export-pdf", deckId, notebook, checklistPrints) as ReturnType<RiftLiteApi["exportDeckPrepPdf"]>,
  writeClipboardText: (text) => ipcRenderer.invoke("clipboard:write-text", text) as ReturnType<RiftLiteApi["writeClipboardText"]>,
  getActiveDeckPrep: (opponentLegend) => ipcRenderer.invoke("decks:prep:get-active", opponentLegend) as ReturnType<RiftLiteApi["getActiveDeckPrep"]>,
  getDeckTrackerState: () => ipcRenderer.invoke("deck-tracker:get-state") as Promise<DeckTrackerState>,
  setDeckTrackerPinnedCards: (deckId, cardKeys) => ipcRenderer.invoke("deck-tracker:set-pinned", deckId, cardKeys) as Promise<DeckTrackerState>,
  adjustDeckTrackerCard: (cardKey, delta) => ipcRenderer.invoke("deck-tracker:adjust", cardKey, delta) as Promise<DeckTrackerState>,
  adjustDeckTrackerSideboard: (cardKey, direction, delta) => ipcRenderer.invoke("deck-tracker:sideboard-adjust", cardKey, direction, delta) as Promise<DeckTrackerState>,
  resetDeckTrackerSideboard: () => ipcRenderer.invoke("deck-tracker:sideboard-reset") as Promise<DeckTrackerState>,
  resetDeckTrackerMatch: () => ipcRenderer.invoke("deck-tracker:reset") as Promise<DeckTrackerState>,
  openDeckTrackerWindow: () => ipcRenderer.invoke("deck-tracker:open-window") as Promise<void>,
  getVisionDeckTrackerStatus: () => ipcRenderer.invoke("vision-deck-tracker:get-status") as ReturnType<RiftLiteApi["getVisionDeckTrackerStatus"]>,
  setVisionDeckTrackerEnabled: (enabled) => ipcRenderer.invoke("vision-deck-tracker:set-enabled", enabled) as Promise<UserSettings>,
  calibrateVisionDeckTracker: (platform) => ipcRenderer.invoke("vision-deck-tracker:calibrate", platform) as ReturnType<RiftLiteApi["calibrateVisionDeckTracker"]>,
  confirmVisionDeckTrackerSuggestion: (cardKey) => ipcRenderer.invoke("vision-deck-tracker:confirm-suggestion", cardKey) as ReturnType<RiftLiteApi["confirmVisionDeckTrackerSuggestion"]>,
  rejectVisionDeckTrackerSuggestion: (cardKey) => ipcRenderer.invoke("vision-deck-tracker:reject-suggestion", cardKey) as ReturnType<RiftLiteApi["rejectVisionDeckTrackerSuggestion"]>,
  reportVisionDeckTrackerObservations: (platform, observations, status) => ipcRenderer.invoke("vision-deck-tracker:observations", platform, observations, status) as Promise<DeckTrackerState>,
  recordVisionDeckTrackerDebug: (platform, payload) => ipcRenderer.invoke("vision-deck-tracker:debug", platform, payload) as Promise<void>,
  getAtlasKnownOpponentHand: () => ipcRenderer.invoke("atlas-known-hand:get") as Promise<AtlasKnownOpponentHandState>,
  dismissAtlasKnownOpponentHandCard: (instanceId) => ipcRenderer.invoke("atlas-known-hand:dismiss", instanceId) as Promise<AtlasKnownOpponentHandState>,
  clearAtlasKnownOpponentHand: () => ipcRenderer.invoke("atlas-known-hand:clear") as Promise<AtlasKnownOpponentHandState>,
  getReplays: () => ipcRenderer.invoke("replays:get") as Promise<ReplayRecord[]>,
  getDeletedReplays: () => ipcRenderer.invoke("replays:deleted") as Promise<ReplayRecord[]>,
  saveReplay: (replay) => ipcRenderer.invoke("replays:save", replay) as Promise<ReplayRecord>,
  updateReplayLibraryMetadata: (id, patch) => ipcRenderer.invoke("replays:update-library-metadata", id, patch),
  deleteReplay: (id) => ipcRenderer.invoke("replays:delete", id) as Promise<void>,
  deleteReplays: (ids) => ipcRenderer.invoke("replays:delete-many", ids) as Promise<void>,
  restoreReplay: (id) => ipcRenderer.invoke("replays:restore", id) as Promise<ReplayRecord | null>,
  purgeReplay: (id) => ipcRenderer.invoke("replays:purge", id) as Promise<void>,
  exportReplayBundle: (replayId) => ipcRenderer.invoke("replays:export", replayId) as Promise<string>,
  revealReplayFile: (replayId, preferredKind) => ipcRenderer.invoke("replays:reveal-file", replayId, preferredKind) as ReturnType<RiftLiteApi["revealReplayFile"]>,
  exportReplayMp4: (replayId, options, requestId) => ipcRenderer.invoke("replays:export-mp4", replayId, options, requestId) as ReturnType<RiftLiteApi["exportReplayMp4"]>,
  exportReplayPresentationMp4: (replayId, payload, requestId) => ipcRenderer.invoke("replays:export-presentation-mp4", replayId, payload, requestId) as ReturnType<RiftLiteApi["exportReplayPresentationMp4"]>,
  revealLastReplayMp4Export: () => ipcRenderer.invoke("replays:reveal-last-mp4-export") as Promise<void>,
  exportReplayFlagsText: (replayId) => ipcRenderer.invoke("replays:export-flags-text", replayId) as ReturnType<RiftLiteApi["exportReplayFlagsText"]>,
  uploadRawCapture: (replayId) => ipcRenderer.invoke("raw-capture:upload", replayId) as ReturnType<RiftLiteApi["uploadRawCapture"]>,
  getRawCaptureStatus: () => ipcRenderer.invoke("raw-capture:status") as ReturnType<RiftLiteApi["getRawCaptureStatus"]>,
  getWebReplayUploadDiagnostics: (automatic = false) => ipcRenderer.invoke("raw-capture:diagnostics", automatic === true) as ReturnType<RiftLiteApi["getWebReplayUploadDiagnostics"]>,
  retryPendingWebReplayUploads: () => ipcRenderer.invoke("raw-capture:retry-pending") as ReturnType<RiftLiteApi["retryPendingWebReplayUploads"]>,
  uploadIncompleteWebReplay: (captureSessionId) => ipcRenderer.invoke("raw-capture:upload-incomplete", captureSessionId) as ReturnType<RiftLiteApi["uploadIncompleteWebReplay"]>,
  removeWebReplayUploadFromQueue: (captureSessionId) => ipcRenderer.invoke("raw-capture:remove-from-queue", captureSessionId) as ReturnType<RiftLiteApi["removeWebReplayUploadFromQueue"]>,
  stopWebReplayDiscordRetries: (captureSessionId) => ipcRenderer.invoke("raw-capture:stop-discord-retries", captureSessionId) as ReturnType<RiftLiteApi["stopWebReplayDiscordRetries"]>,
  getRawCapturePayload: (replayId) => ipcRenderer.invoke("raw-capture:payload", replayId) as ReturnType<RiftLiteApi["getRawCapturePayload"]>,
  uploadRawCaptureToRiftLite: (replayId, visibility) => ipcRenderer.invoke("raw-capture:upload-riftlite", replayId, visibility) as ReturnType<RiftLiteApi["uploadRawCaptureToRiftLite"]>,
  getAccountReplayLibrary: () => ipcRenderer.invoke("replay:library:list-owned") as ReturnType<RiftLiteApi["getAccountReplayLibrary"]>,
  shareRawCaptureToDiscord: (replayId, hubIds) => ipcRenderer.invoke("raw-capture:share-discord", replayId, hubIds) as ReturnType<RiftLiteApi["shareRawCaptureToDiscord"]>,
  prepareReplayEmbed: (replayId) => ipcRenderer.invoke("replay:embed:prepare", replayId) as ReturnType<RiftLiteApi["prepareReplayEmbed"]>,
  prepareReplayLibraryEmbed: () => ipcRenderer.invoke("replay:embed:prepare-library") as ReturnType<RiftLiteApi["prepareReplayLibraryEmbed"]>,
  getLocalReplayTestCapability: () => ipcRenderer.invoke("replay:local-test:capability") as ReturnType<RiftLiteApi["getLocalReplayTestCapability"]>,
  importReplayBundle: () => ipcRenderer.invoke("replays:import") as Promise<ReplayRecord | null>,
  importReplayFolder: () => ipcRenderer.invoke("replays:import-folder") as Promise<ReplayRecord[]>,
  openReplayFolder: () => ipcRenderer.invoke("replays:open-folder") as Promise<void>,
  startReplayVideoCapture: (options: ReplayVideoStartOptions) => ipcRenderer.invoke("replays:video:start", options) as Promise<ReplayVideoSession>,
  prepareReplayVideoCaptureTarget: (platform: GamePlatform, mode: ReplayVideoCaptureMode) => ipcRenderer.invoke("replays:video:prepare-target", platform, mode) as Promise<void>,
  getReplayWindowCaptureSource: () => ipcRenderer.invoke("replays:video:window-source") as Promise<ReplayWindowCaptureSource | null>,
  appendReplayVideoChunk: (sessionId: string, chunk: ArrayBuffer) => ipcRenderer.invoke("replays:video:chunk", sessionId, chunk) as Promise<void>,
  finishReplayVideoCapture: (sessionId: string, options: ReplayVideoFinalizeOptions) => ipcRenderer.invoke("replays:video:finish", sessionId, options) as Promise<ReplayVideoAsset>,
  mergeReplayVideos: (segments, options) => ipcRenderer.invoke("replays:video:merge", segments, options) as ReturnType<RiftLiteApi["mergeReplayVideos"]>,
  attachReplayVideo: (matchId, video, flags) => ipcRenderer.invoke("replays:video:attach", matchId, video, flags) as Promise<ReplayRecord | null>,
  discardReplayVideo: (video: ReplayVideoAsset) => ipcRenderer.invoke("replays:video:discard", video) as Promise<void>,
  deleteReplayVideoByMatch: (matchId: string) => ipcRenderer.invoke("replays:video:delete-by-match", matchId) as Promise<void>,
  saveReplayVideoKeyframe: (options: ReplayVideoKeyframeOptions) => ipcRenderer.invoke("replays:video:keyframe", options) as Promise<ReplayScreenshotFrame>,
  loadReplayVideo: (video: ReplayVideoAsset) => ipcRenderer.invoke("replays:video:load", video) as Promise<ArrayBuffer>,
  importLegacyData: () => ipcRenderer.invoke("legacy:import") as Promise<ImportSummary>,
  exportBackup: (options) => ipcRenderer.invoke("backup:export", options) as ReturnType<RiftLiteApi["exportBackup"]>,
  restoreBackup: () => ipcRenderer.invoke("backup:restore") as ReturnType<RiftLiteApi["restoreBackup"]>,
  getCommunityMatches: (forceRefresh) => ipcRenderer.invoke("community:matches", forceRefresh) as Promise<CommunityMatch[]>,
  getHubMatches: (hubId, forceRefresh) => ipcRenderer.invoke("hubs:matches", hubId, forceRefresh) as Promise<CommunityMatch[]>,
  createHub: (name, password) => ipcRenderer.invoke("hubs:create", name, password) as Promise<HubActionResult>,
  joinHub: (name, password) => ipcRenderer.invoke("hubs:join", name, password) as Promise<HubActionResult>,
  refreshAccountHubs: () => ipcRenderer.invoke("hubs:refresh-account") as ReturnType<RiftLiteApi["refreshAccountHubs"]>,
  leaveHub: (hubId) => ipcRenderer.invoke("hubs:leave", hubId) as ReturnType<RiftLiteApi["leaveHub"]>,
  deleteHub: (hubId, confirmation) => ipcRenderer.invoke("hubs:delete", hubId, confirmation) as ReturnType<RiftLiteApi["deleteHub"]>,
  syncPrivateHubs: () => ipcRenderer.invoke("hubs:sync-private") as Promise<PrivateHubSyncResult>,
  syncMatchesToHubs: (matchIds, hubIds) => ipcRenderer.invoke("hubs:sync-selected", matchIds, hubIds) as Promise<PrivateHubSyncResult>,
  deleteHubMatch: (hubId, matchId) => ipcRenderer.invoke("hubs:delete-match", hubId, matchId) as Promise<void>,
  getTeamMatches: (teamId, forceRefresh) => ipcRenderer.invoke("teams:matches", teamId, forceRefresh) as Promise<CommunityMatch[]>,
  syncTeams: () => ipcRenderer.invoke("teams:sync-enabled") as Promise<PrivateHubSyncResult>,
  syncMatchesToTeams: (matchIds, teamIds) => ipcRenderer.invoke("teams:sync-selected", matchIds, teamIds) as Promise<PrivateHubSyncResult>,
  deleteTeamMatch: (teamId, matchId) => ipcRenderer.invoke("teams:delete-match", teamId, matchId) as Promise<void>,
  getDiscordSignInAvailability: () => ipcRenderer.invoke("account:discord-availability"),
  startAccountLink: () => ipcRenderer.invoke("account:link:start") as ReturnType<RiftLiteApi["startAccountLink"]>,
  getAccountLinkStatus: (sessionId) => ipcRenderer.invoke("account:link:status", sessionId) as ReturnType<RiftLiteApi["getAccountLinkStatus"]>,
  getAccountConnectionStatus: () => ipcRenderer.invoke("account:connection:status") as ReturnType<RiftLiteApi["getAccountConnectionStatus"]>,
  repairAccountConnection: () => ipcRenderer.invoke("account:connection:repair") as ReturnType<RiftLiteApi["repairAccountConnection"]>,
  getAccountProfile: () => ipcRenderer.invoke("account:profile:get") as ReturnType<RiftLiteApi["getAccountProfile"]>,
  saveAccountProfile: (profile) => ipcRenderer.invoke("account:profile:save", profile) as ReturnType<RiftLiteApi["saveAccountProfile"]>,
  refreshAccountProfileMatches: () => ipcRenderer.invoke("account:profile:backfill") as ReturnType<RiftLiteApi["refreshAccountProfileMatches"]>,
  exportAccountData: () => ipcRenderer.invoke("account:export") as ReturnType<RiftLiteApi["exportAccountData"]>,
  getAccountCloudSyncStatus: () => ipcRenderer.invoke("account:cloud-sync:status") as ReturnType<RiftLiteApi["getAccountCloudSyncStatus"]>,
  setAccountCloudSyncEnabled: (enabled) => ipcRenderer.invoke("account:cloud-sync:set-enabled", enabled) as ReturnType<RiftLiteApi["setAccountCloudSyncEnabled"]>,
  uploadAccountCloudSync: (allowRemoteReplacement) => ipcRenderer.invoke(
    "account:cloud-sync:upload",
    allowRemoteReplacement === true
  ) as ReturnType<RiftLiteApi["uploadAccountCloudSync"]>,
  restoreAccountCloudSync: () => ipcRenderer.invoke("account:cloud-sync:restore") as ReturnType<RiftLiteApi["restoreAccountCloudSync"]>,
  getAccountCloudSyncConflicts: () => ipcRenderer.invoke("account:cloud-sync:conflicts") as ReturnType<RiftLiteApi["getAccountCloudSyncConflicts"]>,
  keepAccountCloudSyncConflictCurrent: (conflictId) => ipcRenderer.invoke("account:cloud-sync:conflict:keep-current", conflictId) as ReturnType<RiftLiteApi["keepAccountCloudSyncConflictCurrent"]>,
  restoreAccountCloudSyncConflictLegacy: (conflictId) => ipcRenderer.invoke("account:cloud-sync:conflict:restore-legacy", conflictId) as ReturnType<RiftLiteApi["restoreAccountCloudSyncConflictLegacy"]>,
  unlinkAccount: () => ipcRenderer.invoke("account:unlink") as ReturnType<RiftLiteApi["unlinkAccount"]>,
  searchPublicProfiles: (query) => ipcRenderer.invoke("profiles:search", query) as ReturnType<RiftLiteApi["searchPublicProfiles"]>,
  claimHub: (hubId, password) => ipcRenderer.invoke("hubs:claim", hubId, password) as ReturnType<RiftLiteApi["claimHub"]>,
  getHubInbox: () => ipcRenderer.invoke("hubs:inbox") as ReturnType<RiftLiteApi["getHubInbox"]>,
  acceptHubInvite: (inviteId) => ipcRenderer.invoke("hubs:invite:accept", inviteId) as ReturnType<RiftLiteApi["acceptHubInvite"]>,
  declineHubInvite: (inviteId) => ipcRenderer.invoke("hubs:invite:decline", inviteId) as ReturnType<RiftLiteApi["declineHubInvite"]>,
  getHubMembers: (hubId) => ipcRenderer.invoke("hubs:members", hubId) as ReturnType<RiftLiteApi["getHubMembers"]>,
  getHubHealth: (hubId) => ipcRenderer.invoke("hubs:health", hubId) as ReturnType<RiftLiteApi["getHubHealth"]>,
  updateHubMemberRole: (hubId, uid, role) => ipcRenderer.invoke("hubs:member:update", hubId, uid, role) as ReturnType<RiftLiteApi["updateHubMemberRole"]>,
  removeHubMember: (hubId, uid) => ipcRenderer.invoke("hubs:member:remove", hubId, uid) as ReturnType<RiftLiteApi["removeHubMember"]>,
  createHubInvite: (hubId, targetHandle) => ipcRenderer.invoke("hubs:invite", hubId, targetHandle) as ReturnType<RiftLiteApi["createHubInvite"]>,
  getHubMessages: (hubId) => ipcRenderer.invoke("hubs:messages", hubId) as ReturnType<RiftLiteApi["getHubMessages"]>,
  postHubMessage: (hubId, text) => ipcRenderer.invoke("hubs:message:post", hubId, text) as ReturnType<RiftLiteApi["postHubMessage"]>,
  deleteHubMessage: (hubId, messageId) => ipcRenderer.invoke("hubs:message:delete", hubId, messageId) as ReturnType<RiftLiteApi["deleteHubMessage"]>,
  getLfgListings: (includeMine) => ipcRenderer.invoke("lfg:list", includeMine) as ReturnType<RiftLiteApi["getLfgListings"]>,
  createLfgListing: (draft) => ipcRenderer.invoke("lfg:create", draft) as ReturnType<RiftLiteApi["createLfgListing"]>,
  acceptLfgListing: (listingId) => ipcRenderer.invoke("lfg:accept", listingId) as ReturnType<RiftLiteApi["acceptLfgListing"]>,
  closeLfgListing: (listingId) => ipcRenderer.invoke("lfg:close", listingId) as ReturnType<RiftLiteApi["closeLfgListing"]>,
  createLfgVoice: (listingId) => ipcRenderer.invoke("lfg:voice:create", listingId) as ReturnType<RiftLiteApi["createLfgVoice"]>,
  joinDiscordVoice: (listing) => ipcRenderer.invoke("discord:voice:join", listing) as ReturnType<RiftLiteApi["joinDiscordVoice"]>,
  getSocialTeams: (options) => ipcRenderer.invoke("teams:list", options) as ReturnType<RiftLiteApi["getSocialTeams"]>,
  createSocialTeam: (draft) => ipcRenderer.invoke("teams:create", draft) as ReturnType<RiftLiteApi["createSocialTeam"]>,
  getSocialTeam: (teamId) => ipcRenderer.invoke("teams:get", teamId) as ReturnType<RiftLiteApi["getSocialTeam"]>,
  updateSocialTeam: (teamId, patch) => ipcRenderer.invoke("teams:update", teamId, patch) as ReturnType<RiftLiteApi["updateSocialTeam"]>,
  applyToSocialTeam: (teamId, draft) => ipcRenderer.invoke("teams:apply", teamId, draft) as ReturnType<RiftLiteApi["applyToSocialTeam"]>,
  getSocialTeamApplications: (teamId) => ipcRenderer.invoke("teams:applications", teamId) as ReturnType<RiftLiteApi["getSocialTeamApplications"]>,
  createSocialTeamInvite: (teamId, targetHandle) => ipcRenderer.invoke("teams:invite:create", teamId, targetHandle) as ReturnType<RiftLiteApi["createSocialTeamInvite"]>,
  getSocialTeamInvites: (teamId) => ipcRenderer.invoke("teams:invites", teamId) as ReturnType<RiftLiteApi["getSocialTeamInvites"]>,
  revokeSocialTeamInvite: (teamId, inviteId) => ipcRenderer.invoke("teams:invite:revoke", teamId, inviteId) as ReturnType<RiftLiteApi["revokeSocialTeamInvite"]>,
  getMySocialTeamInvites: () => ipcRenderer.invoke("teams:invites:mine") as ReturnType<RiftLiteApi["getMySocialTeamInvites"]>,
  acceptSocialTeamInvite: (inviteId) => ipcRenderer.invoke("teams:invite:accept", inviteId) as ReturnType<RiftLiteApi["acceptSocialTeamInvite"]>,
  declineSocialTeamInvite: (inviteId) => ipcRenderer.invoke("teams:invite:decline", inviteId) as ReturnType<RiftLiteApi["declineSocialTeamInvite"]>,
  reviewSocialTeamApplication: (teamId, applicationId, status) => ipcRenderer.invoke("teams:application:review", teamId, applicationId, status) as ReturnType<RiftLiteApi["reviewSocialTeamApplication"]>,
  getSocialTeamMessages: (teamId) => ipcRenderer.invoke("teams:messages", teamId) as ReturnType<RiftLiteApi["getSocialTeamMessages"]>,
  postSocialTeamMessage: (teamId, text) => ipcRenderer.invoke("teams:message:post", teamId, text) as ReturnType<RiftLiteApi["postSocialTeamMessage"]>,
  deleteSocialTeamMessage: (teamId, messageId) => ipcRenderer.invoke("teams:message:delete", teamId, messageId) as ReturnType<RiftLiteApi["deleteSocialTeamMessage"]>,
  updateSocialTeamMember: (teamId, uid, role) => ipcRenderer.invoke("teams:member:update", teamId, uid, role) as ReturnType<RiftLiteApi["updateSocialTeamMember"]>,
  removeSocialTeamMember: (teamId, uid) => ipcRenderer.invoke("teams:member:remove", teamId, uid) as ReturnType<RiftLiteApi["removeSocialTeamMember"]>,
  reportSocialTeam: (payload) => ipcRenderer.invoke("teams:report", payload) as ReturnType<RiftLiteApi["reportSocialTeam"]>,
  getModerationTeams: (query) => ipcRenderer.invoke("moderation:teams", query) as ReturnType<RiftLiteApi["getModerationTeams"]>,
  moderateTeam: (teamId, action, reason) => ipcRenderer.invoke("moderation:team:update", teamId, action, reason) as ReturnType<RiftLiteApi["moderateTeam"]>,
  onAppNavigate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
    ipcRenderer.on("app:navigate", listener);
    return () => ipcRenderer.removeListener("app:navigate", listener);
  },
  getUpdateStatus: () => ipcRenderer.invoke("updates:status") as Promise<UpdateStatus>,
  checkForUpdates: () => ipcRenderer.invoke("updates:check") as Promise<UpdateStatus>,
  downloadUpdate: () => ipcRenderer.invoke("updates:download") as Promise<UpdateStatus>,
  installUpdate: () => ipcRenderer.invoke("updates:install") as Promise<void>,
  recoverAtlasWebview: (mode) => ipcRenderer.invoke("atlas-webview:recover", mode) as ReturnType<RiftLiteApi["recoverAtlasWebview"]>,
  getAtlasConnectionDiagnostics: () => ipcRenderer.invoke("atlas-webview:diagnostics:get") as ReturnType<RiftLiteApi["getAtlasConnectionDiagnostics"]>,
  runAtlasConnectionDiagnostics: () => ipcRenderer.invoke("atlas-webview:diagnostics:run") as ReturnType<RiftLiteApi["runAtlasConnectionDiagnostics"]>,
  focusGameWebview: (platform) => ipcRenderer.invoke("game-webview:focus", platform) as Promise<boolean>,
  getGamePreloadUrl: (platform: GamePlatform) => ipcRenderer.invoke("game-preload:url", platform) as Promise<string>,
  getAssetUrl: (relativePath: string) => ipcRenderer.invoke("assets:url", relativePath) as Promise<string>,
  getBattlefields: () => ipcRenderer.invoke("battlefields:get") as Promise<BattlefieldOption[]>,
  notifyMatchReady: (draft) => ipcRenderer.invoke("notification:match-ready", draft) as Promise<void>,
  detectBrowsers: () => ipcRenderer.invoke("browsers:detect") as Promise<BrowserInfo[]>,
  getOverlayInfo: () => ipcRenderer.invoke("overlay:info") as Promise<OverlayInfo>,
  openOverlayTextFolder: () => ipcRenderer.invoke("overlay:open-text-folder") as Promise<void>,
  getDiagnosticsPath: () => ipcRenderer.invoke("diagnostics:path") as Promise<string>,
  getCrashDiagnosticsStatus: () => ipcRenderer.invoke("crash-diagnostics:status") as ReturnType<RiftLiteApi["getCrashDiagnosticsStatus"]>,
  exportCrashDiagnostics: () => ipcRenderer.invoke("crash-diagnostics:export") as ReturnType<RiftLiteApi["exportCrashDiagnostics"]>,
  openCrashDiagnosticsFolder: () => ipcRenderer.invoke("crash-diagnostics:open") as Promise<void>,
  reportRendererFault: (fault) => ipcRenderer.send("crash-diagnostics:renderer-fault", fault),
  getDiagnosticsSummary: () => ipcRenderer.invoke("diagnostics:summary") as Promise<CaptureDiagnosticsSummary>,
  createDiagnosticsBundle: (options) => ipcRenderer.invoke("diagnostics:bundle", options) as Promise<string | null>,
  openDiagnosticsFolder: () => ipcRenderer.invoke("diagnostics:open") as Promise<void>,
  getTcgaReplayResearchStatus: () => ipcRenderer.invoke("tcga-research:status") as ReturnType<RiftLiteApi["getTcgaReplayResearchStatus"]>,
  startTcgaReplayResearchCapture: () => ipcRenderer.invoke("tcga-research:start") as ReturnType<RiftLiteApi["startTcgaReplayResearchCapture"]>,
  stopTcgaReplayResearchCapture: () => ipcRenderer.invoke("tcga-research:stop") as ReturnType<RiftLiteApi["stopTcgaReplayResearchCapture"]>,
  openTcgaReplayResearchFolder: () => ipcRenderer.invoke("tcga-research:open") as Promise<void>,
  deleteTcgaReplayResearchCaptures: () => ipcRenderer.invoke("tcga-research:delete") as ReturnType<RiftLiteApi["deleteTcgaReplayResearchCaptures"]>,
  takeScreenshot: () => ipcRenderer.invoke("screenshot:take") as Promise<ScreenshotResult>,
  captureCoachShareCard: (request) => ipcRenderer.invoke("coach:share-card:capture", request) as ReturnType<RiftLiteApi["captureCoachShareCard"]>,
  chooseScreenshotDirectory: () => ipcRenderer.invoke("screenshot:choose-directory") as Promise<UserSettings>,
  openScreenshotDirectory: () => ipcRenderer.invoke("screenshot:open-directory") as Promise<void>,
  chooseReplayDirectory: () => ipcRenderer.invoke("replays:choose-directory") as Promise<UserSettings>,
  openReplayDirectory: () => ipcRenderer.invoke("replays:open-directory") as Promise<void>,
  openExternalResource: (url: string) => ipcRenderer.invoke("external:open", url) as Promise<void>,
  getCoachDirectory: () => ipcRenderer.invoke("coaches:directory"),
  setWindowFullscreen: (enabled) => ipcRenderer.invoke("window:fullscreen", enabled) as Promise<boolean>,
  getWindowFullscreen: () => ipcRenderer.invoke("window:fullscreen:get") as Promise<boolean>,
  onWindowFullscreenChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, fullscreen: boolean) => callback(fullscreen);
    ipcRenderer.on("window:fullscreen-changed", listener);
    return () => ipcRenderer.removeListener("window:fullscreen-changed", listener);
  },
  trackSpotlightClick: (payload) => ipcRenderer.invoke("analytics:spotlight-click", payload) as Promise<void>,
  trackLiveTakeover: (payload) => ipcRenderer.invoke("analytics:live-takeover", payload) as Promise<void>,
  reportRendererEvent: (event) => ipcRenderer.invoke("capture:renderer-event", event) as Promise<void>,
  onCaptureEvent: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: CaptureEvent) => callback(payload);
    ipcRenderer.on("capture:event", listener);
    return () => ipcRenderer.removeListener("capture:event", listener);
  },
  onCaptureHealth: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: CaptureHealth) => callback(payload);
    ipcRenderer.on("capture:health", listener);
    return () => ipcRenderer.removeListener("capture:health", listener);
  },
  onMatchDraft: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MatchDraft) => callback(payload);
    ipcRenderer.on("match:draft", listener);
    return () => ipcRenderer.removeListener("match:draft", listener);
  },
  onAtlasBreakdownReady: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, ready: AtlasBreakdownReady) => callback(ready);
    ipcRenderer.on("atlas:game-breakdown-ready", listener);
    return () => ipcRenderer.removeListener("atlas:game-breakdown-ready", listener);
  },
  onMatchUpdated: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MatchDraft) => callback(payload);
    ipcRenderer.on("match:updated", listener);
    return () => ipcRenderer.removeListener("match:updated", listener);
  },
  onGameWebviewFailure: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: GameWebviewFailure) => callback(payload);
    ipcRenderer.on("game-webview:failure", listener);
    return () => ipcRenderer.removeListener("game-webview:failure", listener);
  },
  onReplayUpdated: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ReplayRecord) => callback(payload);
    ipcRenderer.on("replay:updated", listener);
    return () => ipcRenderer.removeListener("replay:updated", listener);
  },
  onScreenshotSaved: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ScreenshotResult) => callback(payload);
    ipcRenderer.on("screenshot:saved", listener);
    return () => ipcRenderer.removeListener("screenshot:saved", listener);
  },
  onReplayShadowClipHotkey: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("replay:shadow-clip-hotkey", listener);
    return () => ipcRenderer.removeListener("replay:shadow-clip-hotkey", listener);
  },
  getDecisionShortcutLabel: () => ipcRenderer.invoke("replay:decision-shortcut:get"),
  onDecisionShortcutChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, label: string) => callback(label);
    ipcRenderer.on("replay:decision-shortcut:changed", listener);
    return () => ipcRenderer.removeListener("replay:decision-shortcut:changed", listener);
  },
  onReplayQuickFlagHotkey: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("replay:quick-flag-hotkey", listener);
    return () => ipcRenderer.removeListener("replay:quick-flag-hotkey", listener);
  },
  onReplayMp4ExportProgress: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: ReplayMp4ExportProgress) => callback(progress);
    ipcRenderer.on("replay:mp4-export-progress", listener);
    return () => ipcRenderer.removeListener("replay:mp4-export-progress", listener);
  },
  onAtlasKnownOpponentHandUpdated: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: AtlasKnownOpponentHandState) => callback(state);
    ipcRenderer.on("atlas-known-hand:updated", listener);
    return () => ipcRenderer.removeListener("atlas-known-hand:updated", listener);
  },
  onAtlasKnownOpponentHandShortcut: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("atlas-known-hand:shortcut", listener);
    return () => ipcRenderer.removeListener("atlas-known-hand:shortcut", listener);
  },
  onUpdateStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: UpdateStatus) => callback(payload);
    ipcRenderer.on("updates:status", listener);
    return () => ipcRenderer.removeListener("updates:status", listener);
  }
};

contextBridge.exposeInMainWorld("riftlite", api);
