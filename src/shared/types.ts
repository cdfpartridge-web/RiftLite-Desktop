import type { AccountReplayLibraryResult } from "./accountReplayLibrary.js";
import type { CoachDirectory } from "./coachDirectory.js";
import type { CrashDiagnosticsStatus } from "./crashDiagnostics.js";

export interface RendererCrashFault {
  kind: "error" | "unhandled-rejection" | "react-error";
  message: string;
  stack?: string;
  source?: string;
  line?: number;
  column?: number;
}

export type GameProvider = "tcga" | "atlas";

export type GamePlatform = GameProvider | "sim";

export type MatchSource = "capture" | "scorepad" | "manual";

export type CaptureKind =
  | "capture-ready"
  | "network-fetch"
  | "network-xhr"
  | "network-websocket"
  | "dom-mutation"
  | "match-snapshot"
  | "match-start"
  | "match-update"
  | "match-end"
  | "debug";

export type CaptureHealthState =
  | "idle"
  | "loading"
  | "watching"
  | "match-detected"
  | "review-needed"
  | "saved"
  | "weaker-mode"
  | "error";

export interface CaptureEvent {
  id: string;
  platform: GamePlatform;
  kind: CaptureKind;
  capturedAt: string;
  url: string;
  payload: Record<string, unknown>;
}

export interface BattlefieldCandidate {
  side: "me" | "opponent" | "unknown";
  image: string;
  code: string;
  text: string;
  classes: string;
  hidden: boolean;
  capturedAt: string;
  listIndex?: number;
  index?: number;
  reversedIndex?: number;
  rect?: {
    top: number;
    left: number;
    width: number;
    height: number;
  };
}

/** Identifies a completed Atlas game without transferring its replay during play. */
export interface AtlasBreakdownReady {
  id: string;
  sessionStartedAt: string;
  gameNumber: number;
  myChampion: string;
  opponentChampion: string;
  /** Present once the whole match has a durable history row. */
  matchId?: string;
}

export interface AtlasBreakdownPreview {
  match: MatchDraft;
  replay: ReplayRecord;
  payload?: unknown;
}

export interface CaptureHealth {
  platform: GamePlatform | "none";
  state: CaptureHealthState;
  message: string;
  lastEventAt?: string;
  eventCount: number;
}

export interface MatchGame {
  gameNumber: number;
  result: "Win" | "Loss" | "Draw" | "Incomplete";
  myPoints?: number;
  oppPoints?: number;
  myBattlefield?: string;
  oppBattlefield?: string;
  myBattlefieldCode?: string;
  oppBattlefieldCode?: string;
  myBattlefieldImage?: string;
  oppBattlefieldImage?: string;
  extraBattlefields?: string[];
  wentFirst?: "1st" | "2nd" | "undecided" | "";
}

export type InsightDecisionFamily =
  | "scoring"
  | "resources"
  | "information"
  | "battlefield"
  | "combat"
  | "mulligan"
  | "sideboard"
  | "other";

export type InsightDecisionType =
  | "mulligan-keep"
  | "mulligan-redraw"
  | "mulligan"
  | "sideboard-in"
  | "sideboard-out"
  | "sideboard"
  | "battlefield-pick"
  | "resource-use"
  | "combat"
  | "sequencing"
  | "scoring"
  | "information"
  | "other";

export type InsightDecisionAssessment =
  | "intentional"
  | "forced"
  | "missed"
  | "unsure"
  | "capture-wrong"
  | "good-line";

export type InsightPlanOutcome = "followed" | "adapted" | "no-opportunity" | "unsure";

export interface InsightDecisionContext {
  id: string;
  gameNumber?: number;
  replayFlagId?: string;
  eventId?: string;
  capturedAt?: string;
  timeMs?: number;
  family: InsightDecisionFamily;
  decision?: InsightDecisionType;
  assessment?: InsightDecisionAssessment;
  subject?: {
    cardKey?: string;
    cardName?: string;
    cardId?: string;
    battlefieldName?: string;
  };
  initiative?: "1st" | "2nd";
  goalId?: string;
  intendedPlan?: string;
  constraint?: string;
  alternative?: string;
  note?: string;
  source: "live-flag" | "post-game" | "replay" | "coach-reflection";
  createdAt: string;
  updatedAt?: string;
}

/** Local player-owned context. This field is intentionally excluded from public match sync. */
export interface MatchInsightContext {
  version: 1;
  capturedWithEnhancedInsights: boolean;
  planOutcome?: InsightPlanOutcome;
  sideboardPlanOutcome?: InsightPlanOutcome;
  activeGoalIds: string[];
  decisions: InsightDecisionContext[];
  notebookSnapshot?: InsightNotebookSnapshot;
  postGamePromptCompletedAt?: string;
  updatedAt: string;
}

export interface InsightNotebookSnapshot {
  deckId: string;
  opponentLegend: string;
  guide: DeckMatchupGuide;
  guideSource: "default" | "matchup";
  goals: Array<{
    id: string;
    text: string;
    createdAt: string;
    updatedAt?: string;
  }>;
  capturedAt: string;
}

export interface MatchDraft {
  /** Pending local review ownership. Cleared atomically on confirmation. */
  importedPlayNotes?: import("./reviewPlayNotes.js").ImportedPlayNotes;
  /** A player explicitly finished a timed or conceded best-of-three on Scorepad. */
  scorepadFinishedEarly?: true;
  id: string;
  platform: GamePlatform;
  source?: MatchSource;
  deletedAt?: string;
  manualRepair?: boolean;
  combinedFromMatchIds?: string[];
  combinedAt?: string;
  combinedBy?: "user";
  mergedIntoMatchId?: string;
  hiddenFromStats?: boolean;
  hiddenFromHistory?: boolean;
  keepReplay?: boolean;
  /**
   * Durable first-party Web Replay association. This is stored on the match as
   * well as on an optional local ReplayRecord because TCGA capture can be
   * published when the user chose not to keep a local replay.
   */
  webReplayId?: string;
  webReplayAccountUid?: string;
  webReplayLocalReplayId?: string;
  testingSessionId?: string;
  testingSessionLabel?: string;
  insightContext?: MatchInsightContext;
  /** Account-private post-game decks, excluded from public/community match projections. */
  atlasHistory?: import("./atlasHistory.js").AtlasMatchHistory;
  atlasHistoryMarkers?: import("./atlasHistory.js").AtlasHistoryMarker[];
  status: "pending-review" | "saved" | "incomplete";
  capturedAt: string;
  updatedAt: string;
  result: "Win" | "Loss" | "Draw" | "Incomplete";
  format: "Bo1" | "Bo3" | "Auto";
  score: string;
  myName: string;
  opponentName: string;
  myChampion: string;
  opponentChampion: string;
  myBattlefield: string;
  opponentBattlefield: string;
  deckName: string;
  deckSourceId: string;
  deckSourceUrl?: string;
  deckSourceKey?: string;
  deckSnapshotJson?: string;
  flags: string;
  notes: string;
  games: MatchGame[];
  rawEvidence: CaptureEvent[];
  sync: {
    community: "disabled" | "pending" | "synced" | "failed";
    hubs: Record<string, "pending" | "synced" | "failed">;
    teams: Record<string, "pending" | "synced" | "failed">;
  };
}

export interface TestingSession {
  id: string;
  label: string;
  goal: string;
  deckId?: string;
  deckName?: string;
  startedAt: string;
  endedAt?: string;
  notes?: string;
}

export interface DeckEntry {
  qty: number;
  name: string;
  cardId?: string;
  imageUrl?: string;
  costEnergy?: number;
  costPower?: number;
}

export interface DeckSnapshot {
  title: string;
  legend: string;
  legendKey: string;
  legendEntry?: DeckEntry;
  sourceUrl: string;
  sourceKey: string;
  runes: DeckEntry[];
  battlefields: DeckEntry[];
  mainDeck: DeckEntry[];
  sideboard: DeckEntry[];
  tcgaMeta?: Record<string, unknown>;
}

export type DeckImportChoice = { mode: "update"; deckId: string } | { mode: "separate"; title: string };

export type DeckImportResult =
  | { status: "saved"; deck: SavedDeck }
  | { status: "duplicate"; decks: Pick<SavedDeck, "id" | "title">[]; suggestedTitle: string };

export interface SavedDeck {
  id: string;
  sourceUrl: string;
  sourceKey: string;
  title: string;
  legend: string;
  snapshotJson: string;
  lastImportedAt: string;
  lastRefreshStatus: string;
  lastRefreshError: string;
}

export type DeckTestingGoalStatus = "Active" | "Done" | "Paused";
export type DeckCardWatchStatus = "Testing" | "Overperforming" | "Underperforming" | "Cut candidate";
export type DeckGuideSource = "default" | "matchup" | "none";

export interface DeckTestingGoal {
  id: string;
  text: string;
  status: DeckTestingGoalStatus;
  createdAt: string;
  updatedAt?: string;
}

export interface DeckVersionEntry {
  id: string;
  snapshotHash: string;
  title: string;
  legend: string;
  sourceKey: string;
  sourceUrl: string;
  importedAt: string;
  summary: string;
}

export interface DeckCardWatchItem {
  id: string;
  cardKey: string;
  cardName: string;
  cardId?: string;
  imageUrl?: string;
  status: DeckCardWatchStatus;
  note: string;
  createdAt: string;
  updatedAt?: string;
}

export interface DeckGuideCardRef {
  id: string;
  cardKey: string;
  cardName: string;
  cardId?: string;
  imageUrl?: string;
  qty: number;
  note?: string;
  groupName?: string;
  groupTarget?: string;
  groupNote?: string;
  priority?: number;
}

export interface DeckGuideSection {
  cards: DeckGuideCardRef[];
  note: string;
}

export interface DeckGuideNote {
  id: string;
  text: string;
  createdAt: string;
  updatedAt?: string;
  source?: "deck" | "play";
}

export interface DeckGuideReviewBaseline {
  version: 1;
  snapshotHash: string;
  reviewedAt: string;
  cards: Array<{
    key: string;
    name: string;
    mainDeck: number;
    sideboard: number;
    battlefields: number;
  }>;
}

export interface DeckMatchupGuide {
  id: string;
  legend: string;
  legendKey: string;
  updatedAt: string;
  reviewBaseline?: DeckGuideReviewBaseline;
  mulligan: {
    keep: DeckGuideSection;
    consider: DeckGuideSection;
    avoid: DeckGuideSection;
  };
  sideboard: {
    in: DeckGuideSection;
    out: DeckGuideSection;
    note: string;
  };
  battlefields: {
    game1: DeckGuideSection;
    game1First: DeckGuideSection;
    game1Second: DeckGuideSection;
    note: string;
  };
  notes: DeckGuideNote[];
}

export interface DeckNotebook {
  deckId: string;
  updatedAt: string;
  goals: DeckTestingGoal[];
  versions: DeckVersionEntry[];
  watchlist: DeckCardWatchItem[];
  defaultGuide: DeckMatchupGuide;
  matchupGuides: DeckMatchupGuide[];
}

export interface DeckNotebookExport {
  format: "riftlite.deck-notebook";
  version: 1;
  exportedAt: string;
  deck: SavedDeck;
  notebook: DeckNotebook;
}

export interface DeckPackageExport {
  format: "riftlite.deck-package";
  version: 1;
  exportedAt: string;
  deck: SavedDeck;
  notebook: DeckNotebook;
}

export interface DeckPackageImportResult {
  deck: SavedDeck;
  notebook: DeckNotebook;
}

export interface ActiveDeckPrep {
  deck: SavedDeck | null;
  notebook: DeckNotebook | null;
  guide: DeckMatchupGuide | null;
  opponentLegend: string;
  source: DeckGuideSource;
}

export type DeckTrackerZone = "hand" | "board" | "base" | "stack" | "trash" | "discard" | "unknown";
export type DeckTrackerConfidence = "tracked" | "estimated";
export type DeckTrackerObservationSource = "dom" | "vision" | "manual" | "event";
export type VisionDeckTrackerState = "disabled" | "waiting-for-deck" | "calibrating" | "active" | "low-confidence" | "paused" | "error";
export type DeckTrackerPerformanceMode = "light" | "balanced" | "responsive";

export interface DeckTrackerObservation {
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  zone: DeckTrackerZone;
  count: number;
  platform: GamePlatform;
  confidence: DeckTrackerConfidence;
  capturedAt: string;
  source?: DeckTrackerObservationSource;
  confidenceScore?: number;
  frameId?: string;
  instanceId?: string;
  ownerPlayerId?: string;
  zoneRect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface VisionDeckTrackerSuggestion {
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  zone: DeckTrackerZone;
  platform: GamePlatform;
  confidenceScore: number;
  capturedAt: string;
  frameId: string;
  zoneRect?: DeckTrackerObservation["zoneRect"];
}

export interface VisionDeckTrackerStatus {
  state: VisionDeckTrackerState;
  enabled: boolean;
  active: boolean;
  platform: GamePlatform | "none";
  message: string;
  updatedAt: string;
  frameId: string;
  confidenceScore: number;
  processedFrames: number;
  skippedFrames: number;
  suggestions: VisionDeckTrackerSuggestion[];
}

export interface VisionRenderedCardObservation {
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  zone: DeckTrackerZone;
  platform: GamePlatform;
  confidenceScore: number;
  zoneRect?: DeckTrackerObservation["zoneRect"];
}

export interface VisionFrameCandidate {
  zone: DeckTrackerZone;
  platform: GamePlatform;
  confidenceScore: number;
  zoneRect: NonNullable<DeckTrackerObservation["zoneRect"]>;
  reason?: string;
}

export interface VisionFrameSample {
  dataUrl: string;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  capturedAt: string;
}

export interface DeckTrackerCorrection {
  cardKey: string;
  delta: number;
  capturedAt: string;
}

export type DeckTrackerCardRole = "main" | "sideboard" | "legend";
export type DeckTrackerSideboardDirection = "in" | "out";
export type DeckTrackerSideboardSource = "atlas" | "manual";

export interface DeckTrackerSideboardChange {
  id: string;
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  qty: number;
  direction: DeckTrackerSideboardDirection;
  source: DeckTrackerSideboardSource;
  gameNumber?: number;
  capturedAt: string;
}

export interface DeckTrackerSideboardCardOption {
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  qty: number;
  role: DeckTrackerCardRole;
}

export interface DeckTrackerSideboardState {
  gameNumber?: number;
  phase: string;
  autoDetected: boolean;
  hasManualChanges: boolean;
  changes: DeckTrackerSideboardChange[];
  mainOptions: DeckTrackerSideboardCardOption[];
  sideboardOptions: DeckTrackerSideboardCardOption[];
}

export interface DeckTrackerCardState {
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  role: DeckTrackerCardRole;
  deckCount: number;
  seenCount: number;
  manualDelta: number;
  copiesLeft: number;
  pinned: boolean;
  confidence: DeckTrackerConfidence;
  odds: {
    next1: number;
    next2: number;
    next3: number;
  };
}

export interface DeckTrackerOpponentCardState {
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  imageUrl: string;
  count: number;
  zones: DeckTrackerZone[];
  firstSeenAt: string;
  lastSeenAt: string;
  confidence: DeckTrackerConfidence;
}

export interface DeckTrackerOpponentState {
  totalSeen: number;
  totalKnown: number;
  updatedAt: string;
  knownCards: DeckTrackerOpponentCardState[];
  cards: DeckTrackerOpponentCardState[];
}

export interface DeckTrackerState {
  active: boolean;
  reason: string;
  deckId: string;
  deckTitle: string;
  deckLegend: string;
  opponentLegend: string;
  platform: GamePlatform | "none";
  confidence: DeckTrackerConfidence;
  deckSize: number;
  cardsLeft: number;
  seenCount: number;
  updatedAt: string;
  pinnedCards: string[];
  corrections: DeckTrackerCorrection[];
  cards: DeckTrackerCardState[];
  sideboard: DeckTrackerSideboardState;
  opponent: DeckTrackerOpponentState;
}

export interface DeckTrackerSnapshot {
  id: string;
  capturedAt: string;
  reason: string;
  state: DeckTrackerState;
}

export interface AtlasKnownOpponentHandCard {
  instanceId: string;
  cardKey: string;
  name: string;
  code: string;
  cardId: string;
  revealedAt: string;
}

export interface AtlasKnownOpponentHandState {
  roomCode: string;
  gameNumber?: number;
  opponentPlayerId: string;
  activeReveal: boolean;
  opponentHandCount: number | null;
  revealedAt: string;
  updatedAt: string;
  cards: AtlasKnownOpponentHandCard[];
}

export interface PrivateHub {
  id: string;
  name: string;
  sync: boolean;
  passwordHash?: string;
  joinedAt?: string;
  role?: "owner" | "admin" | "member";
  claimed?: boolean;
  imageDataUrl?: string;
  imageUpdatedAt?: string;
}

export interface HubActionResult {
  hub: PrivateHub;
  settings: UserSettings;
}

export interface PrivateHubSyncResult {
  matched: number;
  synced: number;
  failed: number;
  skipped: number;
  message: string;
}

export interface PrivateHubWebReplayGrantRetry {
  attempts: number;
  nextAttemptAt: string;
  terminal: boolean;
  status?: number;
  code?: string;
  updatedAt: string;
}

export type ReplayStructuredEventType =
  | "setup"
  | "mulligan"
  | "turn-start"
  | "turn-end"
  | "play"
  | "move"
  | "draw"
  | "score"
  | "combat"
  | "result"
  | "action"
  | "scoreboard"
  | "battlefield";

export interface ReplayStructuredEvent {
  id: string;
  sourceEventId: string;
  gameNumber: number;
  capturedAt: string;
  labelTime: string;
  type: ReplayStructuredEventType;
  side: "me" | "opponent" | "system" | "unknown";
  text: string;
  cardName: string;
  cardId?: string;
  cardCount?: number;
  destination: string;
  fromZone?: string;
  toZone?: string;
  visibility?: "public" | "private-local" | "private-opponent" | "hidden";
  actionId?: string;
  undoOf?: string;
  sequence?: number;
  turnNumber?: number;
  phase?: string;
  activeSide?: "me" | "opponent" | "system" | "unknown";
  evidence?: {
    source: ReplayIntelligenceSource;
    confidence: ReplayIntelligenceConfidence;
    complete?: boolean;
  };
  battlefield: string;
  pointsScored?: number;
  scoreReason?: "hold" | "conquer" | "manual" | "card-effect";
  mulligan?: {
    options?: ReplayStructuredCard[];
    kept?: ReplayStructuredCard[];
    redrawn?: ReplayStructuredCard[];
    redrawCount?: number;
  };
  resource?: {
    energy?: number;
    power?: number;
    xp?: number;
    runesReady?: number;
    runesExhausted?: number;
    runes?: string[];
    mode?: "gain" | "pay" | "set" | "ready-rune" | "exhaust-rune";
    before?: ReplayStructuredResourceState;
    after?: ReplayStructuredResourceState;
  };
  counter?: {
    name: string;
    delta: number;
    value?: number;
    targetCardId?: string;
  };
  token?: {
    name: string;
    type: string;
    might?: number;
  };
  combat?: {
    battlefield?: string;
    winner?: "me" | "opponent" | "draw" | "unresolved";
    attackers?: ReplayStructuredCard[];
    defenders?: ReplayStructuredCard[];
    survivors?: ReplayStructuredCard[];
    attackerMightBefore?: number;
    defenderMightBefore?: number;
    attackerMightAfter?: number;
    defenderMightAfter?: number;
  };
  interaction?: {
    chainId?: string;
    windowId?: string;
    targetCardIds?: string[];
    passed?: boolean;
    declinedResponse?: boolean;
  };
  battlefieldState?: Array<{
    name: string;
    code?: string;
    controller: "me" | "opponent" | "contested" | "uncontrolled" | "unknown";
    localUnits?: ReplayStructuredCard[];
    opponentUnits?: ReplayStructuredCard[];
    localMight?: number;
    opponentMight?: number;
  }>;
  snapshot?: ReplayStructuredSnapshot;
  score?: {
    me?: number;
    opponent?: number;
  };
  battlefields?: Array<{
    side: "me" | "opponent" | "unknown";
    name: string;
    code: string;
    image: string;
  }>;
  screenshot?: {
    path: string;
    url: string;
    label: string;
    capturedAt: string;
    source: string;
  };
}

export interface ReplayStructuredCard {
  id: string;
  name: string;
  code: string;
  type: string;
  imageUrl: string;
}

export interface ReplayStructuredResourceState {
  energy: number;
  power: number;
  xp: number;
  runesReady: number;
  runesExhausted: number;
}

export interface ReplayStructuredSnapshot {
  resources: {
    me: ReplayStructuredResourceState;
    opponent: ReplayStructuredResourceState;
  };
  zones: {
    me: Record<string, number>;
    opponent: Record<string, number>;
  };
  knownOpponentCards: ReplayStructuredCard[];
}

export interface RiftboundSimEvent {
  id: string;
  matchId: string;
  gameNumber: number;
  sequence: number;
  actionId: string;
  undoOf?: string;
  type:
    | "match-start"
    | "game-start"
    | "setup"
    | "mulligan-options"
    | "mulligan-choice"
    | "mulligan-redraw"
    | "draw"
    | "play"
    | "move"
    | "reveal"
    | "recycle"
    | "ready"
    | "exhaust"
    | "token-create"
    | "counter-change"
    | "resource-pay"
    | "resource-change"
    | "combat"
    | "score"
    | "turn-start"
    | "turn-end"
    | "undo"
    | "match-end"
    | "state-snapshot";
  emittedAt: string;
  actor: "me" | "opponent" | "system";
  visibility: "public" | "private-local" | "private-opponent" | "hidden";
  text: string;
  format: "Bo1" | "Bo3" | "Auto";
  players: {
    me: {
      name: string;
      legend: string;
      deckName: string;
    };
    opponent: {
      name: string;
      legend: string;
      deckName: string;
    };
  };
  card?: ReplayStructuredCard;
  cards?: ReplayStructuredCard[];
  cardCount?: number;
  fromZone?: string;
  toZone?: string;
  destination?: string;
  battlefield?: string;
  pointsScored?: number;
  scoreReason?: "hold" | "conquer" | "manual" | "card-effect";
  score?: {
    me: number;
    opponent: number;
  };
  mulligan?: {
    options?: ReplayStructuredCard[];
    kept?: ReplayStructuredCard[];
    redrawn?: ReplayStructuredCard[];
    redrawCount?: number;
  };
  resource?: {
    energy?: number;
    power?: number;
    xp?: number;
    runesReady?: number;
    runesExhausted?: number;
    runes?: string[];
    mode?: "gain" | "pay" | "set" | "ready-rune" | "exhaust-rune";
    after?: ReplayStructuredResourceState;
  };
  counter?: {
    name: string;
    delta: number;
    value?: number;
    targetCardId?: string;
  };
  token?: {
    name: string;
    type: string;
    might?: number;
  };
  combat?: {
    battlefield?: string;
    winner?: "me" | "opponent" | "draw" | "unresolved";
    attackers?: ReplayStructuredCard[];
    defenders?: ReplayStructuredCard[];
  };
  snapshot?: ReplayStructuredSnapshot;
  active: boolean;
  result?: MatchDraft["result"];
}

export type ReplayLibraryMetadataPatch = {
  title?: string;
  favourite?: boolean;
  /** null moves the replay to Unfiled. */
  folderId?: string | null;
};

export interface ReplayRecord {
  /** A library entry whose payload could not be read. Never persist as a full replay. */
  payloadUnavailable?: true;
  id: string;
  matchId: string;
  platform: GamePlatform;
  capturedAt: string;
  deletedAt?: string;
  folderId?: string;
  favourite?: boolean;
  schemaVersion?: 1 | 2 | 3 | 4 | 5;
  title: string;
  players: {
    me: string;
    opponent: string;
  };
  events: CaptureEvent[];
  structuredEvents?: ReplayStructuredEvent[];
  visualFrames?: ReplayScreenshotFrame[];
  video?: ReplayVideoAsset;
  trim?: ReplayTrimRange;
  layers?: ReplayTeachingLayer[];
  flags?: ReplayFlag[];
  annotations?: ReplayAnnotation[];
  voiceNotes?: ReplayVoiceNote[];
  deckTrackerSnapshots?: DeckTrackerSnapshot[];
  rawCapture?: RawCaptureReplayMetadata;
  coachingPack?: ReplayCoachingPackMetadata;
  enhancedInsights?: {
    version: 1;
    captured: boolean;
    capturedAt: string;
    captureMode: "semantic-local";
  };
  matchSnapshot?: MatchDraft;
  search?: ReplaySearchMetadata;
  intelligence?: ReplayIntelligenceSummary;
  importedAt?: string;
  importedFrom?: string;
}

export type ReplayIntelligenceConfidence = "confirmed" | "reconstructed" | "inferred" | "manual";

export type ReplayIntelligenceSource =
  | "game-data"
  | "game-log"
  | "state-diff"
  | "capture-snapshot"
  | "manual";

export interface ReplayIntelligenceCorrection {
  id: string;
  eventId: string;
  updatedAt: string;
  note?: string;
  dismissed?: boolean;
  capturedAt?: string;
  type?: ReplayStructuredEventType;
  side?: ReplayStructuredEvent["side"];
  text?: string;
  cardName?: string;
  cardId?: string;
  destination?: string;
  fromZone?: string;
  toZone?: string;
  battlefield?: string;
  pointsScored?: number;
}

export interface ReplayIntelligenceCoverage {
  grade: "high" | "medium" | "limited";
  totalEvents: number;
  confirmed: number;
  reconstructed: number;
  inferred: number;
  manual: number;
  cardEvents: number;
  scoreEvents: number;
  turnEvents: number;
  hasVideo: boolean;
}

export interface ReplayIntelligenceStats {
  games: number;
  turns: number;
  cardActions: number;
  draws: number;
  plays: number;
  moves: number;
  scoringEvents: number;
  combats: number;
  battlefieldChanges: number;
  mulligans: number;
}

export interface ReplayIntelligenceCardJourneyEvent {
  eventId: string;
  capturedAt: string;
  videoTimeMs?: number;
  type: ReplayStructuredEventType;
  fromZone?: string;
  toZone?: string;
  destination?: string;
  confidence: ReplayIntelligenceConfidence;
}

export interface ReplayIntelligenceCardJourney {
  id: string;
  gameNumber: number;
  side: ReplayStructuredEvent["side"];
  cardName: string;
  cardId?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  firstVideoTimeMs?: number;
  knownHandTimeMs?: number;
  outcomes: string[];
  confidence: ReplayIntelligenceConfidence;
  events: ReplayIntelligenceCardJourneyEvent[];
}

export interface ReplayIntelligenceMoment {
  id: string;
  kind: "decision" | "pattern" | "swing" | "data-gap";
  title: string;
  body: string;
  eventId?: string;
  capturedAt?: string;
  videoTimeMs?: number;
  side?: ReplayStructuredEvent["side"];
  confidence: ReplayIntelligenceConfidence;
}

export interface ReplayIntelligenceSummary {
  version: 1;
  generatedAt: string;
  sourceEventCount: number;
  corrections: ReplayIntelligenceCorrection[];
  coverage: ReplayIntelligenceCoverage;
  stats: ReplayIntelligenceStats;
  story: string[];
  moments: ReplayIntelligenceMoment[];
  cardJourneys: ReplayIntelligenceCardJourney[];
  limitations: string[];
}

export type ReplayLocalAssetKind = "video" | "raw-capture" | "replay-bundle" | "frame";

export interface ReplayFileRevealResult {
  kind: ReplayLocalAssetKind;
  filePath: string;
}

export interface ReplayFolder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReplayCoachingPackMetadata {
  title: string;
  author: string;
  summary: string;
  purpose: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ReplayTeachingLayer {
  id: string;
  name: string;
  author: string;
  color: string;
  createdAt: string;
}

export interface ReplayTrimRange {
  startCapturedAt: string;
  endCapturedAt: string;
  startFrameKey: string;
  endFrameKey: string;
  savedAt: string;
}

export interface ReplayFlag {
  id: string;
  targetType: "replay" | "turn" | "frame" | "video-time";
  targetId: string;
  targetLabel: string;
  type?: ReplayFlagType;
  customType?: string;
  layerId?: string;
  label: string;
  note: string;
  capturedAt: string;
  createdAt: string;
  updatedAt?: string;
  timeMs?: number;
  thumbnailPath?: string;
}

export type ReplayFlagType =
  | "key-turn"
  | "mistake"
  | "good-line"
  | "missed-lethal"
  | "battlefield-decision"
  | "rules-check"
  | "custom";

export type ReplayAnnotationTool = "pen" | "arrow" | "highlight" | "text";

export interface ReplayAnnotationPoint {
  x: number;
  y: number;
}

export interface ReplayAnnotation {
  id: string;
  targetType: "frame" | "video-time";
  targetId: string;
  targetLabel: string;
  capturedAt: string;
  timeMs?: number;
  tool: ReplayAnnotationTool;
  layerId?: string;
  clipId?: string;
  offsetMs?: number;
  color: string;
  width: number;
  points: ReplayAnnotationPoint[];
  text?: string;
  note?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ReplayVoiceNote {
  id: string;
  flagId: string;
  layerId?: string;
  mimeType: string;
  dataUrl: string;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
  updatedAt?: string;
}

export interface ReplayScreenshotFrame {
  path: string;
  url: string;
  label: string;
  capturedAt: string;
  source: "timed-replay" | "riftreplay" | "capture" | "replay-keyframe";
  hash?: string;
}

export type ReplayVideoQuality = "compact" | "balanced" | "sharp" | "sharp30" | "youtube";
export type ReplayVideoCaptureMode = "game-frame" | "system-window";
export type ReplayVideoMimeType = "video/webm" | "video/mp4";
export type ReplayFramePreset = "light" | "standard" | "detailed";

export interface ReplayVideoAsset {
  /** Playable native High VOD awaiting idle fixed-size conversion. */
  normalizeNativeHigh?: boolean;
  /** Input clips in concatenation order. Older and single-clip recordings omit this. */
  segments?: Array<{ startedAt: string; endedAt: string; durationMs: number }>;
  path: string;
  url: string;
  filename: string;
  directory: string;
  mimeType: ReplayVideoMimeType;
  source: "game-frame-direct" | "system-window-crop" | "webview-canvas" | "riftreplay";
  platform: GamePlatform;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  sizeBytes: number;
  width: number;
  height: number;
  fps: number;
  captureIntervalMs: number;
  bitrateKbps: number;
  actualBitrateKbps?: number;
  codec: string;
  quality: ReplayVideoQuality;
  hasAudio?: boolean;
  containerFinalized?: boolean;
}

export interface ReplayVideoSession {
  id: string;
  path: string;
  url: string;
  filename: string;
  directory: string;
  startedAt: string;
}

export interface ReplayVideoStartOptions {
  platform: GamePlatform;
  title: string;
  quality: ReplayVideoQuality;
  mimeType: ReplayVideoMimeType;
}

export interface ReplayVideoFinalizeOptions {
  normalizeNativeHigh?: boolean;
  platform: GamePlatform;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  captureIntervalMs: number;
  bitrateKbps: number;
  actualBitrateKbps?: number;
  codec: string;
  quality: ReplayVideoQuality;
  mimeType: ReplayVideoMimeType;
  source: "game-frame-direct" | "system-window-crop";
  hasAudio?: boolean;
}

export interface ReplayVideoMergeOptions {
  platform: GamePlatform;
  title: string;
  quality: ReplayVideoQuality;
}

export interface ReplayVideoKeyframeOptions {
  replayId: string;
  dataUrl: string;
  label: string;
  capturedAt: string;
}

export interface ReplayMp4ExportOptions {
  includeFlags: boolean;
  includeDrawings: boolean;
  includeVoiceNotes: boolean;
  voiceNoteVolume?: number;
  includeOriginalAudio: boolean;
  mode?: "full" | "clip";
  clipStartMs?: number;
  clipDurationMs?: number;
  watermark?: boolean;
  layout?: "landscape" | "vertical-center" | "vertical-custom";
  cropFocusX?: number;
  cropFocusY?: number;
  cropZoom?: number;
}

export interface ReplayPresentationRecordingPayload {
  data: ArrayBuffer;
  mimeType: string;
  durationMs: number;
}

export type ReplayMp4ExportStage = "preparing" | "encoding" | "validating" | "completed" | "failed";

export interface ReplayMp4ExportProgress {
  exportId: string;
  requestId: number;
  replayId: string;
  kind: "replay" | "presentation";
  stage: ReplayMp4ExportStage;
  percent?: number;
  message: string;
  outputPath?: string;
  error?: string;
}

export interface ReplayWindowCaptureSource {
  id: string;
  name: string;
}

export interface ReplaySearchMetadata {
  title: string;
  platform: GamePlatform;
  players: string[];
  legends: string[];
  battlefields: string[];
  format: MatchDraft["format"] | "";
  result: MatchDraft["result"] | "";
  score: string;
  capturedAt: string;
  deckName: string;
}

export interface ReplayBundleFrame {
  id: string;
  eventId: string;
  label: string;
  capturedAt: string;
  sourcePath: string;
  sourceUrl: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  data: string;
}

export interface ReplayBundleVideo {
  sourcePath: string;
  sourceUrl: string;
  mimeType: ReplayVideoMimeType;
  data: string;
  asset: ReplayVideoAsset;
}

export interface RiftReplayBundle {
  format: "riftlite.replay";
  version: 1 | 2 | 3 | 4 | 5;
  exportedAt: string;
  replay: ReplayRecord;
  match?: MatchDraft;
  search: ReplaySearchMetadata;
  frames: ReplayBundleFrame[];
  video?: ReplayBundleVideo;
  coachingPack?: ReplayCoachingPackMetadata;
}

export interface CommunityMatch {
  id: string;
  uid: string;
  username: string;
  date: string;
  result: string;
  myChampion: string;
  opponentChampion: string;
  opponentName: string;
  format: "Bo1" | "Bo3" | "Auto";
  score: string;
  wentFirst: string;
  myBattlefield: string;
  opponentBattlefield: string;
  flags: string;
  gamesJson: string;
  deckName: string;
  deckSourceUrl: string;
  deckSourceKey: string;
  deckSnapshotJson: string;
  createdAt: number;
  manualRepair?: boolean;
  combinedFromMatchIds?: string[];
  mergedIntoMatchId?: string;
  superseded?: boolean;
  supersededAt?: string;
  scope: "community" | "hub" | "team";
  hubId?: string;
  webReplayId?: string;
}

export interface GamePlatformSwitchStatus {
  allowed: boolean;
  message: string;
}

export interface GameWebviewFailure {
  platform: GamePlatform;
  reason: "load-failed" | "render-process-gone" | "unresponsive" | "authentication-reset" | "authentication-blocked" | "authentication-refreshed" | "lobby-layout";
  message: string;
  canAutoRemount: boolean;
}

export interface MatchHistoryCsvExportPayload {
  scope: "personal" | "hub";
  label?: string;
  matches: Array<MatchDraft | CommunityMatch>;
}

export interface BattlefieldOption {
  name: string;
  aliases: string[];
}

export interface ImportSummary {
  importedMatches: number;
  importedHubs: number;
  importedSettings: number;
  sourcePath: string;
}

export interface RiftLiteBackupOptions {
  includeRecycleBin: boolean;
}

export interface RiftLiteBackupFile {
  format: "riftlite.backup";
  version: 1;
  exportedAt: string;
  appVersion: string;
  settings: UserSettings;
  matches: MatchDraft[];
  deletedMatches: MatchDraft[];
  decks: SavedDeck[];
  notebooks: DeckNotebook[];
  replays: ReplayRecord[];
  deletedReplays: ReplayRecord[];
}

export interface RiftLiteBackupSummary {
  path: string;
  exportedAt: string;
  appVersion: string;
  matches: number;
  deletedMatches: number;
  decks: number;
  notebooks: number;
  replays: number;
  deletedReplays: number;
  settingsIncluded: boolean;
  preRestoreBackupPath?: string;
}

export interface AccountCloudSyncCounts {
  matches: number;
  decks: number;
  notebooks: number;
  replays: number;
}

export interface AccountCloudSyncStatus {
  enabled: boolean;
  signedIn: boolean;
  hasRemoteBackup: boolean;
  requiresUserChoice?: boolean;
  lastSyncedAt: string;
  lastRestoredAt: string;
  remoteUpdatedAt: string;
  remoteDeviceName: string;
  remoteAppVersion: string;
  remoteBytes: number;
  remoteCounts: AccountCloudSyncCounts;
  message: string;
}

export interface AccountCloudSyncBackupSummary {
  available: boolean;
  updatedAt: string;
  deviceName: string;
  appVersion: string;
  byteSize: number;
  counts: AccountCloudSyncCounts;
}

export interface AccountCloudSyncConflictSummary {
  id: string;
  status: "pending";
  currentFingerprint: string;
  legacyFingerprint: string;
  current: AccountCloudSyncBackupSummary;
  legacy: AccountCloudSyncBackupSummary;
}

export interface AccountCloudSyncConflictResolutionResult {
  conflictId: string;
  status: "resolved";
  choice: "keep-current" | "restore-legacy";
  resolvedAt: number;
}

export interface AccountConnectionStatus {
  connected: boolean;
  verified: boolean;
  uid: string;
  email: string;
  displayName: string;
  handle: string;
  profileComplete: boolean;
  replayLibraryReady: boolean;
  replayCount: number;
  replayAutoUploadEnabled: boolean;
  replayAutoUploadAccountMatches: boolean;
  migrationState: "ready" | "pending" | "attention";
  migrationMessage: string;
  checkedAt: string;
  message: string;
}

export type OverlayProfile = "compact" | "tournament" | "grind" | "deck-focused" | "privacy" | "caster";

export interface OverlayDisplayOptions {
  profile: OverlayProfile;
  showBranding: boolean;
  showWebsite: boolean;
  showSession: boolean;
  showLatestMatch: boolean;
  showResult: boolean;
  showOpponentName: boolean;
  showScore: boolean;
  showPlatform: boolean;
  showDeck: boolean;
  showLegendWinRate: boolean;
  showMatchupWinRate: boolean;
  showActiveDeckStats: boolean;
  showDeckSessionStats: boolean;
  showDeckMatchups: boolean;
  showFooter: boolean;
}

export type RawCaptureVisibility = "private" | "unlisted" | "public";
export type RawCaptureUploadStatus = "disabled" | "not-uploaded" | "uploaded" | "failed" | "too-large";
export type RawCaptureProcessingStatus = "pending" | "uploading" | "processing" | "ready" | "failed";
export type WebReplayDeliveryStage =
  | "captured"
  | "queued"
  | "authenticating"
  | "initializing"
  | "uploading"
  | "completing"
  | "processing"
  | "ready"
  | "paused"
  | "failed";
export type WebReplayDeliveryErrorClass =
  | "network"
  | "authentication"
  | "server"
  | "capture"
  | "validation"
  | "storage"
  | "unknown";
export type WebReplayRecommendedAction =
  | "none"
  | "wait"
  | "retry"
  | "link-account"
  | "verify-account"
  | "reconnect-account"
  | "upload-incomplete"
  | "remove-from-queue"
  | "open-replay"
  | "review-result";

export interface RawCaptureSettings {
  enabled: boolean;
  webReplayAutoUploadEnabled: boolean;
  webReplayAutoUploadAccountUid: string;
  tcgaWebReplayAutoUploadEnabled: boolean;
  tcgaWebReplayAutoUploadAccountUid: string;
  webReplayDiscordShareEnabled: boolean;
  webReplayDiscordShareAccountUid: string;
  webReplayDiscordShareHubIds: string[];
  uploadEnabled: boolean;
  endpoint: string;
  apiKey: string;
  visibility: RawCaptureVisibility;
}

export interface RawCaptureFrame {
  seq: number;
  ts: number;
  dir: "in" | "out";
  socketId?: string | null;
  type?: string | null;
  raw: string;
  drop?: boolean;
  dropReason?: string | null;
}

export interface RawCaptureAppendFramePayload {
  platform: GamePlatform;
  requestUrl?: string;
  frame: RawCaptureFrame;
}

export interface WebReplayQueueRemovalReceipt {
  removedAt: string;
  reason: "user-kept-local" | "connection-or-lobby-only";
  uploadStatus: RawCaptureUploadStatus;
  processingStatus?: RawCaptureProcessingStatus;
  attemptCount?: number;
  lastUploadAttemptAt?: string;
  lastHttpStatus?: number;
  lastErrorCode?: string;
  lastErrorClass?: WebReplayDeliveryErrorClass;
  error?: string;
  uploadId?: string;
  uploadUrl?: string;
  partialWarnings?: string[];
}

export interface RawCaptureReplayMetadata {
  provider: "riftlite-v2" | "riftreplay";
  captureLoss?: import("./rawCaptureLoss.js").RawCaptureLoss;
  captureSessionId: string;
  messageCount: number;
  firstSeenAt?: number;
  lastSeenAt?: number;
  roomCode?: string;
  roomCodes?: string[];
  seriesId?: string;
  matchIds?: string[];
  uploadStatus: RawCaptureUploadStatus;
  uploadUrl?: string;
  uploadId?: string;
  statusEndpoint?: string;
  uploadedAt?: string;
  processingStatus?: RawCaptureProcessingStatus;
  checksumSha256?: string;
  compressedBytes?: number;
  error?: string;
  localPath?: string;
  visibility?: RawCaptureVisibility;
  /** A failed visibility update still required to finish this upload; never a future-game default. */
  pendingVisibility?: RawCaptureVisibility;
  webReplayAutoUploadEligible?: boolean;
  webReplayAutoUploadAccountUid?: string;
  webReplayDiscordShareEligible?: boolean;
  webReplayDiscordShareAccountUid?: string;
  webReplayDiscordShareHubIds?: string[];
  discordShareStatus?: "pending" | "shared" | "partial" | "failed";
  discordSharedHubIds?: string[];
  discordShareError?: string;
  /** Explicitly stops this capture's automatic Discord delivery, preserving its online replay. */
  discordShareStoppedAt?: string;
  discordManualShareAt?: string;
  discordShareBlockedReason?: "setup" | "result";
  discordShareBlockedResult?: string;
  discordResultReviewRequired?: boolean;
  lastUploadAttemptAt?: string;
  captureCompletedAt?: string;
  resultStatus?: "pending" | "resolved";
  resultFinalizedAt?: string;
  processingUpdatedAt?: string;
  discordLastAttemptAt?: string;
  discordSharedAt?: string;
  deliveryStage?: WebReplayDeliveryStage;
  attemptCount?: number;
  nextRetryAt?: string;
  lastHttpStatus?: number;
  lastErrorCode?: string;
  lastErrorClass?: WebReplayDeliveryErrorClass;
  remoteStatusCheckedAt?: string;
  partialWarnings?: string[];
  /** Local diagnostic receipt; never used to reactivate delivery or sharing. */
  uploadQueueRemoval?: WebReplayQueueRemovalReceipt;
}

export interface RawCaptureStatus {
  enabled: boolean;
  active: boolean;
  platform?: GamePlatform;
  captureSessionId?: string;
  messageCount: number;
  byteSize: number;
  capped: boolean;
  keptCount?: number;
  droppedCount?: number;
  lastFrameType?: string;
  lastError?: string;
  lastUploadUrl?: string;
}

export type WebReplayUploadDiagnosticState = "healthy" | "attention" | "blocked" | "error";

export interface WebReplayUploadLaneDiagnostics {
  platform: "atlas" | "tcga";
  configured: boolean;
  enabled: boolean;
  accountMatches: boolean;
  captured: number;
  eligible: number;
  pending: number;
  inProgress: number;
  uploaded: number;
  failed: number;
  tooLarge: number;
  latestAttemptAt: string;
  latestUploadedAt: string;
  lastError: string;
}

export interface WebReplayUploadFailureDiagnostic {
  platform: "atlas" | "tcga";
  captureSessionId: string;
  title: string;
  capturedAt: string;
  attemptedAt: string;
  status: RawCaptureUploadStatus;
  processingStatus?: RawCaptureProcessingStatus;
  error: string;
  canUploadAnyway: boolean;
  lastHttpStatus?: number;
  errorCode?: string;
  errorClass?: WebReplayDeliveryErrorClass;
  recommendedAction?: WebReplayRecommendedAction;
  nextRetryAt?: string;
}

export interface WebReplayUploadQueueItem {
  /** Whether this capture has a live upload or sharing operation on this device. */
  operationInProgress?: boolean;
  localMatchId?: string;
  discordShareStatus?: RawCaptureReplayMetadata["discordShareStatus"];
  discordShareBlockedReason?: RawCaptureReplayMetadata["discordShareBlockedReason"];
  discordShareError?: string;
  platform: "atlas" | "tcga";
  captureSessionId: string;
  localReplayId?: string;
  title: string;
  capturedAt: string;
  stage: WebReplayDeliveryStage;
  uploadStatus: RawCaptureUploadStatus;
  processingStatus?: RawCaptureProcessingStatus;
  visibility: RawCaptureVisibility;
  uploadUrl?: string;
  locallyAvailable: boolean;
  attemptCount: number;
  nextRetryAt?: string;
  lastAttemptAt?: string;
  error?: string;
  lastHttpStatus?: number;
  errorCode?: string;
  errorClass?: WebReplayDeliveryErrorClass;
  recommendedAction: WebReplayRecommendedAction;
  canUploadAnyway: boolean;
  partialWarnings?: string[];
}

export interface WebReplayUploadDiagnostics {
  checkedAt: string;
  state: WebReplayUploadDiagnosticState;
  summary: string;
  captureEnabled: boolean;
  accountLinked: boolean;
  accountVerified: boolean;
  retryInProgress: boolean;
  activeCapture: boolean;
  captureError: string;
  lanes: {
    atlas: WebReplayUploadLaneDiagnostics;
    tcga: WebReplayUploadLaneDiagnostics;
  };
  queue: WebReplayUploadQueueItem[];
  latestReadyReplayUrl: string;
  recentFailures: WebReplayUploadFailureDiagnostic[];
}

export interface RiftLiteReplayUploadResult {
  replayId: string;
  url: string;
  visibility: RawCaptureVisibility;
  status?: RawCaptureProcessingStatus;
}

export interface RiftLiteReplayDiscordShareResult {
  replayId: string;
  url: string;
  visibility: RawCaptureVisibility;
  status: "shared" | "partial" | "failed";
  sharedHubIds: string[];
  error?: string;
}

export interface ReplayEmbedSessionResult {
  url: string;
  authenticated: boolean;
  error?: string;
}

export interface UserSettings {
  username: string;
  firstRunComplete: boolean;
  lastSeenVersion: string;
  defaultGamePlatform: GameProvider;
  homeDeckThemeEnabled: boolean;
  syncMode: "community-and-hubs" | "community-only" | "private-hubs-only" | "local-only" | "custom";
    communitySyncEnabled: boolean;
    firebaseUid: string;
    firebaseRefreshToken: string;
    firebaseCredentialGeneration: string;
    accountUid: string;
    accountEmail: string;
  accountHandle: string;
  accountDisplayName: string;
  accountProfilePublic: boolean;
  accountLastVerifiedAt: string;
  accountLastVerificationError: string;
  accountCloudSyncEnabled: boolean;
  accountCloudSyncLastSyncedAt: string;
  accountCloudSyncLastRestoredAt: string;
  accountCloudSyncDeviceId: string;
  accountCloudSyncDeviceName: string;
  accountCloudSyncRemoteGenerationId: string;
  accountCloudSyncLastError: string;
  anonymousDiagnosticsEnabled: boolean;
  anonymousInstallId: string;
  anonymousInstallCreatedAt: string;
  anonymousUsageLastHeartbeatAt: string;
  anonymousUsageLastHeartbeatVersion: string;
  enhancedInsightsEnabled?: boolean;
  enhancedInsightsIntroSeen?: boolean;
  enhancedInsightsPostGamePromptEnabled?: boolean;
    debugMode: boolean;
  confirmationEnabled: boolean;
  replayCaptureEnabled: boolean;
  replayKeyframesEnabled: boolean;
  replayFramePreset: ReplayFramePreset;
  replayVideoEnabled: boolean;
  replayVideoMode: ReplayVideoCaptureMode;
  replayVideoQuality: ReplayVideoQuality;
  replayMicAudioEnabled: boolean;
  replayCustomFlagTypes: string[];
  replayFolders?: ReplayFolder[];
  replayShadowClipEnabled: boolean;
  replayShadowClipSeconds: number;
  replayShadowClipHotkey: string;
  replayShadowClipHotkeyEnabled: boolean;
  replayQuickFlagHotkey: string;
  replayQuickFlagHotkeyEnabled: boolean;
  rawCapture: RawCaptureSettings;
  deckTrackerEnabled: boolean;
  deckTrackerAutoStart: boolean;
  deckTrackerSaveToReplay: boolean;
  deckTrackerPerformanceMode: DeckTrackerPerformanceMode;
  deckTrackerPinnedCards: Record<string, string[]>;
  matchupPrepWidgetEnabled: boolean;
  showPlayToolbarInFullscreen: boolean;
  microphoneDeviceId: string;
  gameZoomFactor: number;
  autoSaveAfterSeconds: number;
  overlaySessionStartedAt: string;
  overlayDisplay: OverlayDisplayOptions;
  screenshotDirectory: string;
  replayDirectory: string;
  screenshotHotkey: string;
  screenshotHotkeyEnabled: boolean;
  scorepadDeviceId: string;
  scorepadDeviceSecret: string;
  scorepadLinkedAt: string;
  activeDeckId: string;
  activeHubs: PrivateHub[];
  privateHubWebReplayGrantKeys: string[];
  privateHubWebReplayGrantRetries?: Record<string, PrivateHubWebReplayGrantRetry>;
  activeTeams: TeamSyncTarget[];
}

export interface TeamSyncTarget {
  id: string;
  slug: string;
  name: string;
  sync: boolean;
  role: SocialTeamRole | "";
  visibility: "public" | "private";
  joinedAt: string;
}

export interface BrowserInfo {
  name: "Chrome" | "Edge" | "Opera" | "Firefox";
  installed: boolean;
  path?: string;
}

export interface OverlayInfo {
  url: string;
  landscapeUrl: string;
  portraitUrl: string;
  port: number;
  simEventReceiverUrl?: string;
  simEventReceiverPort?: number;
  textDirectory: string;
  textFiles: Record<string, string>;
}

export interface CapturePlatformEvidence {
  platform: GamePlatform;
  lastEventAt: string;
  url: string;
  active: boolean;
  player: string;
  opponent: string;
  score: string;
  format: string;
  hasCards: boolean;
  cardCount: number;
  logRows: number;
  roomCode: string;
  endText: string;
  payloadKeys: string[];
}

export interface CaptureDiagnosticsSummary {
  path: string;
  totalEvents: number;
  lastEventAt: string;
  byKind: Record<string, number>;
  byPlatform: Record<GamePlatform, number>;
  latest: CapturePlatformEvidence[];
}

export type TcgaReplayDecoderFixtureAssessment = "usable" | "degraded" | "unusable";
export type TcgaReplayTimelineAssessment = "complete" | "partial" | "unusable";

export interface TcgaReplayResearchAnalysisReport {
  schema: "riftlite-tcga-research-analysis";
  version: 1;
  sourceIntegrity: {
    headerPresent: boolean;
    footerPresent: boolean;
    validJsonLines: number;
    invalidJsonLines: number;
    contiguousSequence: boolean;
    declaredRecordCountMatches: boolean;
    compressedSha256Matches: boolean | null;
    records: number;
    expandedBytes: number;
    compressedBytes: number;
    capped: boolean;
    droppedRecords: number;
  };
  transport: {
    frames: number;
    decodedFrames: number;
    truncatedFrames: number;
    unavailableFrames: number;
    chunkFrames: number;
    chunkGroups: number;
    completeChunkGroups: number;
    incompleteChunkGroups: number;
    incompleteChunkCount: number;
    duplicateChunks: number;
    logicalMessages: number;
    decodeFailures: number;
    directions: { in: number; out: number };
    issueCounts: Record<string, number>;
  };
  messageTypes: {
    gameData: number;
    playerData: number;
    newcomerGameData: number;
    gameDataRequest: number;
    ping: number;
    pong: number;
    other: number;
  };
  coverage: {
    initialState: boolean;
    playerState: boolean;
    setup: boolean;
    mulligan: boolean;
    turns: boolean;
    history: boolean;
    stack: boolean;
    reveal: boolean;
    terminal: boolean;
    perspectivePlayers: number;
    stateSnapshots: number;
    historyEvents: number;
    turnTransitions: number;
    maxTurnCount: number;
    stackUpdates: number;
    revealUpdates: number;
    decklists: number;
    domCheckpoints: number;
  };
  assessment: {
    decoderFixture: TcgaReplayDecoderFixtureAssessment;
    replayTimeline: TcgaReplayTimelineAssessment;
    reasonCodes: string[];
  };
  privacy: {
    rawInput: "SENSITIVE";
    hiddenCardIdentityObserved: boolean;
    safeAggregateOnly: true;
    includesDecodedPayloads: false;
    includesPlayerIdentifiers: false;
    includesCardIdentities: false;
  };
}

/**
 * Privacy-safe metadata for one local TCGA Web Replay source companion.
 * Decoded protocol payloads and player identifiers are deliberately excluded.
 */
export interface TcgaReplayResearchWebReplayExportSummary {
  ordinal: number;
  captureSessionId: string;
  status: "exported" | "skipped";
  exportPath: string;
  messageCount: number;
  frameCount: number;
  decodedFrameCount: number;
  logicalMessageCount: number;
  playerCount: number;
  perspectivePresent: boolean;
  endedByLeaving: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  rawJsonBytes: number;
  compressedBytes: number;
  sha256: string;
  reasonCodes: string[];
}

export interface TcgaReplayResearchStatus {
  active: boolean;
  directory: string;
  privacy: "SENSITIVE";
  sessionId: string;
  stopReason: string;
  workingPath: string;
  exportPath: string;
  summaryPath: string;
  analysisPath: string;
  analysis: TcgaReplayResearchAnalysisReport | null;
  webReplayExports: TcgaReplayResearchWebReplayExportSummary[];
  webReplayExportError: string;
  startedAt: string;
  stoppedAt: string;
  recordCount: number;
  recordKinds: Record<string, number>;
  transportState: "off" | "waiting" | "ready" | "error";
  transportError: string;
  droppedCount: number;
  byteCount: number;
  uncompressedBytes: number;
  compressedBytes: number;
  capped: boolean;
  capReason: string;
  sha256: string;
  lastError: string;
  deletedFiles: number;
}

export interface SpotlightClickPayload {
  spotlightId: string;
  linkId: string;
  appVersion: string;
  source: string;
}

export interface AccountProfile {
  uid: string;
  email: string;
  handle: string;
  handleLower: string;
  displayName: string;
  searchable: boolean;
  publicProfile: boolean;
  showStats: boolean;
  showMatches: boolean;
  showDecks: boolean;
  showHubBadges: boolean;
  marketingConsent: boolean;
  marketingConsentAt: number;
  marketingConsentUpdatedAt: number;
  marketingConsentVersion: string;
  marketingConsentSource: string;
  createdAt: number;
  updatedAt: number;
}

export interface AccountProfileBackfillResult {
  ok: boolean;
  skipped: boolean;
  message: string;
  totalMatches: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
}

export interface AccountLinkSession {
  sessionId: string;
  code: string;
  loginUrl: string;
  expiresAt: number;
}

export interface AccountLinkStatus {
  status: "pending" | "complete" | "expired" | "error";
  uid?: string;
  email?: string;
  displayName?: string;
  message?: string;
  adoptedAnonymousAccount?: boolean;
}

export type LiveTakeoverTelemetryEvent =
  | "impression"
  | "playing"
  | "checkpoint"
  | "paused"
  | "stopped"
  | "dismissed";

export interface LiveTakeoverTelemetryPayload {
  runId: string;
  token: string;
  sessionId: string;
  channelLogin: string;
  event: LiveTakeoverTelemetryEvent;
  hasPlayed: boolean;
  watchedSeconds: number;
  startedAt: string;
  occurredAt: string;
}

export interface AppNavigationRequest {
  view: "account" | "hubs";
  hubId?: string;
}

export interface PublicProfileSearchResult {
  uid: string;
  handle: string;
  displayName: string;
}

export interface HubMember {
  id: string;
  uid: string;
  handle: string;
  displayName: string;
  role: "owner" | "admin" | "member";
  joinedAt: number;
  updatedAt: number;
}

export type HubCapability =
  | "view"
  | "participate"
  | "manage_content"
  | "manage_invites"
  | "manage_members"
  | "manage_discord"
  | "manage_testing_goals"
  | "appoint_coowners"
  | "transfer_ownership";

export interface HubHealthDiscordGuild {
  guildId: string;
  verifiedRoleId: string;
  feedChannelId: string;
  reportsChannelId: string;
  verifiedRoleConfigured: boolean;
  feedChannelConfigured: boolean;
  reportsChannelConfigured: boolean;
  verifiedForAccount: boolean;
  discordUsername: string;
  updatedAt: number;
}

export interface HubHealthStatus {
  account: {
    uid: string;
    email: string;
    handle: string;
    displayName: string;
    profileComplete: boolean;
    identityUids: string[];
  };
  hub: {
    id: string;
    name: string;
    role: "owner" | "admin" | "member";
    capabilities: HubCapability[];
  };
  discord: {
    configured: boolean;
    verified: boolean;
    guilds: HubHealthDiscordGuild[];
  };
  replay: {
    latest: null | {
      replayId: string;
      title: string;
      status: string;
      visibility: string;
      capturedAt: string;
      createdAt: string;
      updatedAt: string;
      failure?: { code: string; message: string };
    };
    latestDiscordDelivery: null | {
      replayId: string;
      guildId: string;
      channelId: string;
      status: string;
      attempts: number;
      attemptedAt: number;
      postedAt: number;
      updatedAt: number;
      error: string;
    };
  };
}

export interface HubInvite {
  inviteId: string;
  hubId: string;
  hubName?: string;
  targetHandle: string;
  targetUid?: string;
  senderHandle?: string;
  senderDisplayName?: string;
  delivered?: boolean;
  inviteUrl: string;
  expiresAt: number;
}

export interface HubInboxItem {
  id: string;
  type: "hub-invite";
  inviteId: string;
  hubId: string;
  hubName: string;
  senderUid: string;
  senderHandle: string;
  senderDisplayName: string;
  targetHandle: string;
  status: "open" | "accepted" | "declined" | "expired";
  createdAt: number;
  expiresAt: number;
  readAt: number;
}

export interface HubMessage {
  id: string;
  uid: string;
  handle: string;
  displayName: string;
  text: string;
  mentions: string[];
  pinned: boolean;
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface LfgListing {
  id: string;
  uid: string;
  handle: string;
  displayName: string;
  platform: "tcga" | "atlas";
  roomCode: string;
  format: "Bo1" | "Bo3";
  myLegend: string;
  lookingForLegends: string[];
  allowAny: boolean;
  note: string;
  status: "active" | "matched" | "closed" | "expired";
  acceptedByUid: string;
  acceptedByHandle: string;
  acceptedByDisplayName: string;
  acceptedAt: number;
  createdAt: number;
  expiresAt: number;
  closedAt: number;
  discordVoiceChannelId: string;
  discordGuildId: string;
  discordChannelUrl: string;
  discordAppUrl: string;
  discordInviteUrl: string;
  discordVoiceExpiresAt: number;
  discordVoiceCreatedAt: number;
}

export interface LfgListingDraft {
  platform: "tcga" | "atlas";
  roomCode: string;
  format: "Bo1" | "Bo3";
  myLegend: string;
  lookingForLegends: string[];
  allowAny: boolean;
  note: string;
}

export interface DiscordVoiceJoinResult {
  ok: boolean;
  attempted: boolean;
  message: string;
  usedFallback: boolean;
}

export interface SocialTeamLinks {
  x: string;
  youtube: string;
  twitch: string;
  instagram: string;
  metafy: string;
}

export interface SocialTeamProfile {
  id: string;
  slug: string;
  name: string;
  description: string;
  region: string;
  locationMode: string;
  visibility: "public" | "private";
  purposes: string[];
  recruitmentStatus: string;
  logoUrl: string;
  bannerUrl: string;
  website: string;
  discord: string;
  socials: SocialTeamLinks;
  ownerUid: string;
  ownerHandle: string;
  ownerDisplayName: string;
  memberCount: number;
  applicationCount: number;
  createdAt: number;
  updatedAt: number;
}

export type TeamModerationAction = "hide" | "restore" | "clear-logo" | "clear-banner" | "clear-images";

export interface TeamModerationRecord extends SocialTeamProfile {
  hidden: boolean;
  moderationStatus: string;
  moderationReason: string;
  moderatedAt: number;
  moderatedBy: string;
}

export type SocialTeamRole = "owner" | "admin" | "member";

export interface SocialTeamMember {
  id: string;
  uid: string;
  handle: string;
  displayName: string;
  role: SocialTeamRole;
  joinedAt: number;
  updatedAt: number;
}

export interface SocialTeamApplication {
  id: string;
  teamId: string;
  uid: string;
  handle: string;
  displayName: string;
  message: string;
  region: string;
  preferredLegends: string[];
  availability: string;
  status: "pending" | "accepted" | "declined" | "withdrawn";
  createdAt: number;
  updatedAt: number;
  reviewedAt: number;
  reviewedBy: string;
}

export interface SocialTeamInvite {
  inviteId: string;
  teamId: string;
  teamName: string;
  senderName: string;
  targetHandle: string;
  status: "open" | "accepted" | "declined" | "revoked" | "expired";
  expiresAt: number;
  createdAt: number;
}

export interface SocialTeamInviteAcceptance {
  alreadyMember: boolean;
  team: { id: string; name: string; slug: string; role: SocialTeamRole };
}

export interface SocialTeamMessage {
  id: string;
  uid: string;
  handle: string;
  displayName: string;
  text: string;
  mentions: string[];
  pinned: boolean;
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SocialTeamDetail {
  team: SocialTeamProfile;
  members: SocialTeamMember[];
  myRole: SocialTeamRole | "";
}

export type SocialTeamDraft = Partial<Pick<
  SocialTeamProfile,
  "slug" | "name" | "description" | "region" | "locationMode" | "visibility" | "purposes" | "recruitmentStatus" | "logoUrl" | "bannerUrl" | "website" | "discord" | "socials"
>> & { expectedUpdatedAt?: number };

export interface SocialTeamApplicationDraft {
  message: string;
  region: string;
  preferredLegends: string[];
  availability: string;
}

export interface UpdateStatus {
  state: "idle" | "checking" | "available" | "not-available" | "downloading" | "downloaded" | "error";
  currentVersion: string;
  latestVersion?: string;
  message: string;
  progress?: number;
  manualInstallOnly?: boolean;
  downloadUrl?: string;
}

export interface ScreenshotResult {
  ok: boolean;
  path: string;
  url?: string;
  directory: string;
  filename: string;
  message: string;
  source: "manual" | "hotkey" | "replay-keyframe";
}

export interface CoachShareCardCaptureRequest {
  action: "copy" | "save";
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  label?: string;
}

export interface CoachShareCardCaptureResult {
  ok: boolean;
  action: CoachShareCardCaptureRequest["action"];
  cancelled?: boolean;
  path?: string;
  message: string;
}

export type AtlasWebviewRecoveryMode = "runtime" | "sign-in" | "site-data";

export interface AtlasWebviewRecoveryResult {
  ok: boolean;
  message: string;
  mode: AtlasWebviewRecoveryMode;
  warnings?: string[];
}

export interface AtlasConnectionCheck {
  id: "page" | "app-script" | "auth-script" | "assets";
  label: string;
  origin: string;
  ok: boolean;
  statusCode?: number;
  durationMs: number;
  error?: string;
}

export interface AtlasResourceFailureDiagnostic {
  capturedAt: string;
  reason: "network-error" | "http-error";
  origin: string;
  resourceType: string;
  statusCode?: number;
  error?: string;
}

export interface AtlasConnectionDiagnostics {
  state: "not-tested" | "ready" | "partial" | "failed";
  message: string;
  testedAt: string;
  checks: AtlasConnectionCheck[];
  recentFailures: AtlasResourceFailureDiagnostic[];
  guestAttached: boolean;
  guestUrl: string;
}

export interface RiftLiteApi {
  readonly localScorepadPreview?: boolean;
  getSettings(): Promise<UserSettings>;
  saveSettings(settings: Partial<UserSettings>): Promise<UserSettings>;
  clearEnhancedInsightsData(): Promise<{ matchesUpdated: number; replaysUpdated: number }>;
  updateRawCaptureSettings(settings: Partial<RawCaptureSettings>, expectedAccountUid?: string): Promise<UserSettings>;
  setWebReplayDiscordShareHub(hubId: string, selected: boolean): Promise<UserSettings>;
  getCaptureHealth(): Promise<CaptureHealth>;
  getGamePlatformSwitchStatus(): Promise<GamePlatformSwitchStatus>;
  forceCaptureReview(platform: GamePlatform): Promise<MatchDraft | null>;
  dismissMatchReview(): Promise<void>;
  getMatches(): Promise<MatchDraft[]>;
  refreshAtlasHistoryDecks(matchId: string): Promise<MatchDraft>;
  sendAtlasHistoryToReplay(matchId: string): Promise<void>;
  getDeletedMatches(): Promise<MatchDraft[]>;
  saveMatchDraft(draft: MatchDraft): Promise<MatchDraft>;
  importPhoneScorepadMatch(draft: MatchDraft): Promise<boolean>;
  deferMatchReview(draft: MatchDraft): Promise<MatchDraft>;
  confirmMatch(draft: MatchDraft): Promise<MatchDraft>;
  previewCombinedMatches(matchIds: string[]): Promise<import("./matchCombine.js").MatchCombinePreview>;
  saveCombinedMatches(payload: import("./matchCombine.js").MatchCombineSavePayload): Promise<MatchDraft>;
  undoCombinedMatch(combinedMatchId: string): Promise<MatchDraft[]>;
  deleteMatch(id: string, fallbackDraft?: MatchDraft): Promise<void>;
  restoreMatch(id: string): Promise<MatchDraft | null>;
  purgeMatch(id: string): Promise<void>;
  exportMatchHistoryCsv(payload: MatchHistoryCsvExportPayload): Promise<string>;
  getDecks(): Promise<SavedDeck[]>;
  importDeck(url: string, choice?: DeckImportChoice): Promise<DeckImportResult>;
  importDeckText(text: string, choice?: DeckImportChoice): Promise<DeckImportResult>;
  refreshDeck(id: string): Promise<SavedDeck>;
  renameDeck(id: string, title: string): Promise<SavedDeck>;
  deleteDeck(id: string): Promise<void>;
  setActiveDeck(id: string): Promise<UserSettings>;
  getDeckNotebook(deckId: string): Promise<DeckNotebook>;
  saveDeckNotebook(deckId: string, notebook: DeckNotebook): Promise<DeckNotebook>;
  exportDeckNotebook(deckId: string): Promise<string>;
  importDeckNotebook(): Promise<DeckNotebook | null>;
  exportDeckPackage(deckId: string, notebook?: DeckNotebook): Promise<string>;
  importDeckPackage(): Promise<DeckPackageImportResult | null>;
  exportDeckPackageText(deckId: string, notebook?: DeckNotebook): Promise<string>;
  importDeckPackageText(text: string): Promise<DeckPackageImportResult>;
  getDeckChecklist(deckId: string): Promise<import("./deckChecklist.js").ChecklistRow[]>;
  exportDeckPrepPdf(deckId: string, notebook?: DeckNotebook, checklistPrints?: Record<string, string>): Promise<string>;
  writeClipboardText(text: string): Promise<boolean>;
  getActiveDeckPrep(opponentLegend?: string): Promise<ActiveDeckPrep>;
  getDeckTrackerState(): Promise<DeckTrackerState>;
  setDeckTrackerPinnedCards(deckId: string, cardKeys: string[]): Promise<DeckTrackerState>;
  adjustDeckTrackerCard(cardKey: string, delta: number): Promise<DeckTrackerState>;
  adjustDeckTrackerSideboard(cardKey: string, direction: DeckTrackerSideboardDirection, delta: number): Promise<DeckTrackerState>;
  resetDeckTrackerSideboard(): Promise<DeckTrackerState>;
  resetDeckTrackerMatch(): Promise<DeckTrackerState>;
  openDeckTrackerWindow(): Promise<void>;
  getVisionDeckTrackerStatus(): Promise<VisionDeckTrackerStatus>;
  setVisionDeckTrackerEnabled(enabled: boolean): Promise<UserSettings>;
  calibrateVisionDeckTracker(platform: GamePlatform): Promise<VisionDeckTrackerStatus>;
  confirmVisionDeckTrackerSuggestion(cardKey: string): Promise<VisionDeckTrackerStatus>;
  rejectVisionDeckTrackerSuggestion(cardKey: string): Promise<VisionDeckTrackerStatus>;
  reportVisionDeckTrackerObservations(
    platform: GamePlatform,
    observations: DeckTrackerObservation[],
    status?: Partial<VisionDeckTrackerStatus>
  ): Promise<DeckTrackerState>;
  recordVisionDeckTrackerDebug(platform: GamePlatform, payload: Record<string, unknown>): Promise<void>;
  getAtlasKnownOpponentHand(): Promise<AtlasKnownOpponentHandState>;
  dismissAtlasKnownOpponentHandCard(instanceId: string): Promise<AtlasKnownOpponentHandState>;
  clearAtlasKnownOpponentHand(): Promise<AtlasKnownOpponentHandState>;
  getReplays(): Promise<ReplayRecord[]>;
  getDeletedReplays(): Promise<ReplayRecord[]>;
  saveReplay(replay: ReplayRecord): Promise<ReplayRecord>;
  updateReplayLibraryMetadata(id: string, patch: ReplayLibraryMetadataPatch): Promise<void>;
  deleteReplay(id: string): Promise<void>;
  deleteReplays(ids: string[]): Promise<void>;
  restoreReplay(id: string): Promise<ReplayRecord | null>;
  purgeReplay(id: string): Promise<void>;
  exportReplayBundle(replayId: string): Promise<string>;
  revealReplayFile(replayId: string, preferredKind?: ReplayLocalAssetKind): Promise<ReplayFileRevealResult>;
  exportReplayMp4(replayId: string, options: ReplayMp4ExportOptions, requestId: number): Promise<string>;
  exportReplayPresentationMp4(replayId: string, payload: ReplayPresentationRecordingPayload, requestId: number): Promise<string>;
  revealLastReplayMp4Export(): Promise<void>;
  exportReplayFlagsText(replayId: string): Promise<string>;
  uploadRawCapture(replayId: string): Promise<ReplayRecord | null>;
  getRawCaptureStatus(): Promise<RawCaptureStatus>;
  /** Automatic reads may return a current-account cache or null while gameplay defers maintenance. */
  getWebReplayUploadDiagnostics(automatic?: boolean): Promise<WebReplayUploadDiagnostics | null>;
  retryPendingWebReplayUploads(): Promise<number>;
  uploadIncompleteWebReplay(captureSessionId: string): Promise<RiftLiteReplayUploadResult>;
  removeWebReplayUploadFromQueue(captureSessionId: string): Promise<void>;
  stopWebReplayDiscordRetries(captureSessionId: string): Promise<void>;
  getRawCapturePayload(replayId: string): Promise<unknown | null>;
  uploadRawCaptureToRiftLite(replayId: string, visibility?: RawCaptureVisibility): Promise<RiftLiteReplayUploadResult>;
  getAccountReplayLibrary(): Promise<AccountReplayLibraryResult>;
  shareRawCaptureToDiscord(replayId: string, hubIds?: string[]): Promise<RiftLiteReplayDiscordShareResult>;
  prepareReplayEmbed(replayId: string): Promise<ReplayEmbedSessionResult>;
  prepareReplayLibraryEmbed(): Promise<ReplayEmbedSessionResult>;
  getLocalReplayTestCapability(): Promise<{ enabled: boolean }>;
  importReplayBundle(): Promise<ReplayRecord | null>;
  importReplayFolder(): Promise<ReplayRecord[]>;
  openReplayFolder(): Promise<void>;
  startReplayVideoCapture(options: ReplayVideoStartOptions): Promise<ReplayVideoSession>;
  prepareReplayVideoCaptureTarget(platform: GamePlatform, mode: ReplayVideoCaptureMode): Promise<void>;
  getReplayWindowCaptureSource(): Promise<ReplayWindowCaptureSource | null>;
  appendReplayVideoChunk(sessionId: string, chunk: ArrayBuffer): Promise<void>;
  finishReplayVideoCapture(sessionId: string, options: ReplayVideoFinalizeOptions): Promise<ReplayVideoAsset>;
  mergeReplayVideos(segments: ReplayVideoAsset[], options: ReplayVideoMergeOptions): Promise<ReplayVideoAsset>;
  attachReplayVideo(matchId: string, video: ReplayVideoAsset, flags?: ReplayFlag[]): Promise<ReplayRecord | null>;
  discardReplayVideo(video: ReplayVideoAsset): Promise<void>;
  deleteReplayVideoByMatch(matchId: string): Promise<void>;
  saveReplayVideoKeyframe(options: ReplayVideoKeyframeOptions): Promise<ReplayScreenshotFrame>;
  loadReplayVideo(video: ReplayVideoAsset): Promise<ArrayBuffer>;
  importLegacyData(): Promise<ImportSummary>;
  exportBackup(options?: Partial<RiftLiteBackupOptions>): Promise<RiftLiteBackupSummary | null>;
  restoreBackup(): Promise<RiftLiteBackupSummary | null>;
  getCommunityMatches(forceRefresh?: boolean): Promise<CommunityMatch[]>;
  getHubMatches(hubId: string, forceRefresh?: boolean): Promise<CommunityMatch[]>;
  getTeamMatches(teamId: string, forceRefresh?: boolean): Promise<CommunityMatch[]>;
  createHub(name: string, password: string): Promise<HubActionResult>;
  joinHub(name: string, password: string): Promise<HubActionResult>;
  refreshAccountHubs(): Promise<UserSettings>;
  leaveHub(hubId: string): Promise<UserSettings>;
  deleteHub(hubId: string, confirmation: string): Promise<UserSettings>;
  syncPrivateHubs(): Promise<PrivateHubSyncResult>;
  syncMatchesToHubs(matchIds: string[], hubIds: string[]): Promise<PrivateHubSyncResult>;
  deleteHubMatch(hubId: string, matchId: string): Promise<void>;
  syncTeams(): Promise<PrivateHubSyncResult>;
  syncMatchesToTeams(matchIds: string[], teamIds: string[]): Promise<PrivateHubSyncResult>;
  deleteTeamMatch(teamId: string, matchId: string): Promise<void>;
  getDiscordSignInAvailability(): Promise<"available" | "unconfigured" | "offline">;
  startAccountLink(): Promise<AccountLinkSession>;
  getAccountLinkStatus(sessionId: string): Promise<AccountLinkStatus>;
  getAccountConnectionStatus(): Promise<AccountConnectionStatus>;
  repairAccountConnection(): Promise<AccountConnectionStatus>;
  getAccountProfile(): Promise<AccountProfile | null>;
  saveAccountProfile(profile: Partial<AccountProfile>): Promise<AccountProfile>;
  refreshAccountProfileMatches(): Promise<AccountProfileBackfillResult>;
  exportAccountData(): Promise<string>;
  getAccountCloudSyncStatus(): Promise<AccountCloudSyncStatus>;
  setAccountCloudSyncEnabled(enabled: boolean): Promise<AccountCloudSyncStatus>;
  uploadAccountCloudSync(allowRemoteReplacement?: boolean): Promise<AccountCloudSyncStatus>;
  restoreAccountCloudSync(): Promise<AccountCloudSyncStatus>;
  getAccountCloudSyncConflicts(): Promise<AccountCloudSyncConflictSummary[]>;
  keepAccountCloudSyncConflictCurrent(conflictId: string): Promise<AccountCloudSyncConflictResolutionResult>;
  restoreAccountCloudSyncConflictLegacy(conflictId: string): Promise<AccountCloudSyncConflictResolutionResult>;
  unlinkAccount(): Promise<UserSettings>;
  searchPublicProfiles(query: string): Promise<PublicProfileSearchResult[]>;
  claimHub(hubId: string, password?: string): Promise<void>;
  getHubInbox(): Promise<HubInboxItem[]>;
  acceptHubInvite(inviteId: string): Promise<HubActionResult | null>;
  declineHubInvite(inviteId: string): Promise<void>;
  getHubMembers(hubId: string): Promise<HubMember[]>;
  getHubHealth(hubId: string): Promise<HubHealthStatus>;
  updateHubMemberRole(hubId: string, uid: string, role: "admin" | "member"): Promise<void>;
  removeHubMember(hubId: string, uid: string): Promise<void>;
  createHubInvite(hubId: string, targetHandle?: string): Promise<HubInvite>;
  getHubMessages(hubId: string): Promise<HubMessage[]>;
  postHubMessage(hubId: string, text: string): Promise<HubMessage>;
  deleteHubMessage(hubId: string, messageId: string): Promise<void>;
  getLfgListings(includeMine?: boolean): Promise<LfgListing[]>;
  createLfgListing(draft: LfgListingDraft): Promise<LfgListing>;
  acceptLfgListing(listingId: string): Promise<LfgListing>;
  closeLfgListing(listingId: string): Promise<LfgListing>;
  createLfgVoice(listingId: string): Promise<LfgListing>;
  joinDiscordVoice(listing: Pick<LfgListing, "discordVoiceChannelId" | "discordGuildId" | "discordChannelUrl" | "discordAppUrl" | "discordInviteUrl">): Promise<DiscordVoiceJoinResult>;
  getSocialTeams(options?: { mine?: boolean; query?: string }): Promise<SocialTeamProfile[]>;
  createSocialTeam(draft: SocialTeamDraft): Promise<SocialTeamProfile>;
  getSocialTeam(teamId: string): Promise<SocialTeamDetail>;
  updateSocialTeam(teamId: string, patch: SocialTeamDraft): Promise<SocialTeamProfile>;
  applyToSocialTeam(teamId: string, draft: SocialTeamApplicationDraft): Promise<SocialTeamApplication>;
  getSocialTeamApplications(teamId: string): Promise<SocialTeamApplication[]>;
  createSocialTeamInvite(teamId: string, targetHandle?: string): Promise<{ invite: SocialTeamInvite; inviteUrl: string }>;
  getSocialTeamInvites(teamId: string): Promise<SocialTeamInvite[]>;
  revokeSocialTeamInvite(teamId: string, inviteId: string): Promise<void>;
  getMySocialTeamInvites(): Promise<SocialTeamInvite[]>;
  acceptSocialTeamInvite(inviteId: string): Promise<SocialTeamInviteAcceptance>;
  declineSocialTeamInvite(inviteId: string): Promise<void>;
  reviewSocialTeamApplication(teamId: string, applicationId: string, status: "accepted" | "declined"): Promise<SocialTeamApplication>;
  getSocialTeamMessages(teamId: string): Promise<SocialTeamMessage[]>;
  postSocialTeamMessage(teamId: string, text: string): Promise<SocialTeamMessage>;
  deleteSocialTeamMessage(teamId: string, messageId: string): Promise<void>;
  updateSocialTeamMember(teamId: string, uid: string, role: "admin" | "member"): Promise<void>;
  removeSocialTeamMember(teamId: string, uid: string): Promise<void>;
  reportSocialTeam(payload: { teamId: string; targetType: "team" | "message"; targetId: string; reason: string }): Promise<void>;
  getModerationTeams(query?: string): Promise<{ isModerator: boolean; teams: TeamModerationRecord[] }>;
  moderateTeam(teamId: string, action: TeamModerationAction, reason?: string): Promise<TeamModerationRecord>;
  onAppNavigate(callback: (request: AppNavigationRequest) => void): () => void;
  getUpdateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<UpdateStatus>;
  downloadUpdate(): Promise<UpdateStatus>;
  installUpdate(): Promise<void>;
  recoverAtlasWebview(mode?: AtlasWebviewRecoveryMode): Promise<AtlasWebviewRecoveryResult>;
  getAtlasConnectionDiagnostics(): Promise<AtlasConnectionDiagnostics>;
  runAtlasConnectionDiagnostics(): Promise<AtlasConnectionDiagnostics>;
  focusGameWebview(platform: GamePlatform): Promise<boolean>;
  getGamePreloadUrl(platform: GamePlatform): Promise<string>;
  getAssetUrl(relativePath: string): Promise<string>;
  getBattlefields(): Promise<BattlefieldOption[]>;
  notifyMatchReady(draft: MatchDraft): Promise<void>;
  detectBrowsers(): Promise<BrowserInfo[]>;
  getOverlayInfo(): Promise<OverlayInfo>;
  openOverlayTextFolder(): Promise<void>;
  getDiagnosticsPath(): Promise<string>;
  getCrashDiagnosticsStatus(): Promise<CrashDiagnosticsStatus>;
  exportCrashDiagnostics(): Promise<string | null>;
  openCrashDiagnosticsFolder(): Promise<void>;
  reportRendererFault(fault: RendererCrashFault): void;
  getDiagnosticsSummary(): Promise<CaptureDiagnosticsSummary>;
  createDiagnosticsBundle(options?: {
    includeSensitiveData?: boolean;
  }): Promise<string | null>;
  openDiagnosticsFolder(): Promise<void>;
  getTcgaReplayResearchStatus(): Promise<TcgaReplayResearchStatus>;
  startTcgaReplayResearchCapture(): Promise<TcgaReplayResearchStatus>;
  stopTcgaReplayResearchCapture(): Promise<TcgaReplayResearchStatus>;
  openTcgaReplayResearchFolder(): Promise<void>;
  deleteTcgaReplayResearchCaptures(): Promise<TcgaReplayResearchStatus>;
  takeScreenshot(): Promise<ScreenshotResult>;
  captureCoachShareCard(request: CoachShareCardCaptureRequest): Promise<CoachShareCardCaptureResult>;
  chooseScreenshotDirectory(): Promise<UserSettings>;
  openScreenshotDirectory(): Promise<void>;
  chooseReplayDirectory(): Promise<UserSettings>;
  openReplayDirectory(): Promise<void>;
  openExternalResource(url: string): Promise<void>;
  getCoachDirectory(): Promise<CoachDirectory>;
  setWindowFullscreen(enabled: boolean): Promise<boolean>;
  getWindowFullscreen(): Promise<boolean>;
  onWindowFullscreenChanged(callback: (fullscreen: boolean) => void): () => void;
  trackSpotlightClick(payload: SpotlightClickPayload): Promise<void>;
  trackLiveTakeover(payload: LiveTakeoverTelemetryPayload): Promise<void>;
  onCaptureEvent(callback: (event: CaptureEvent) => void): () => void;
  onCaptureHealth(callback: (health: CaptureHealth) => void): () => void;
  onAtlasBreakdownReady(callback: (ready: AtlasBreakdownReady) => void): () => void;
  getAtlasBreakdownPreview(id: string): Promise<AtlasBreakdownPreview | null>;
  onGameWebviewFailure(callback: (failure: GameWebviewFailure) => void): () => void;
  onMatchDraft(callback: (draft: MatchDraft) => void): () => void;
  onMatchUpdated(callback: (match: MatchDraft) => void): () => void;
  onReplayUpdated(callback: (replay: ReplayRecord) => void): () => void;
  onScreenshotSaved(callback: (result: ScreenshotResult) => void): () => void;
  onReplayShadowClipHotkey(callback: () => void): () => void;
  getDecisionShortcutLabel(): Promise<string>;
  onDecisionShortcutChanged(callback: (label: string) => void): () => void;
  onReplayQuickFlagHotkey(callback: () => void): () => void;
  onReplayMp4ExportProgress(callback: (progress: ReplayMp4ExportProgress) => void): () => void;
  onAtlasKnownOpponentHandUpdated(callback: (state: AtlasKnownOpponentHandState) => void): () => void;
  onAtlasKnownOpponentHandShortcut(callback: () => void): () => void;
  onUpdateStatus(callback: (status: UpdateStatus) => void): () => void;
  reportRendererEvent(event: CaptureEvent): Promise<void>;
}
