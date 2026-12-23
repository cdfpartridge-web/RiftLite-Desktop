import { describe, expect, it, vi } from "vitest";
import { CaptureCoordinator, shouldOpenMatchCapturePopup } from "../src/main/services/captureCoordinator";
import type { AtlasAuthoritativeGameResult, AtlasAuthoritativeMatchSignal } from "../src/shared/atlasAuthoritativeMatch";
import { atlasGameResultCaptureEvent } from "../src/shared/atlasGameResultCapture";
import type { AtlasBreakdownReady, CaptureEvent, GamePlatform, MatchDraft, UserSettings } from "../src/shared/types";

vi.mock("electron", () => {
  class MockNotification {
    static isSupported(): boolean {
      return false;
    }

    on(): MockNotification {
      return this;
    }

    show(): void {
      // no-op
    }
  }

  return {
    BrowserWindow: class MockBrowserWindow {},
    Notification: MockNotification
  };
});

const settings = {
  username: "BMU",
  firstRunComplete: true,
  syncMode: "community-and-hubs",
  communitySyncEnabled: true,
  firebaseUid: "",
  firebaseRefreshToken: "",
  debugMode: false,
  confirmationEnabled: true,
  replayCaptureEnabled: false,
  replayKeyframesEnabled: true,
  autoSaveAfterSeconds: 45,
  overlaySessionStartedAt: "",
  overlayDisplay: {
    profile: "grind",
    showBranding: true,
    showWebsite: true,
    showSession: true,
    showLatestMatch: true,
    showResult: true,
    showOpponentName: true,
    showScore: true,
    showPlatform: true,
    showDeck: true,
    showLegendWinRate: true,
    showMatchupWinRate: true,
    showActiveDeckStats: true,
    showDeckSessionStats: true,
    showDeckMatchups: true,
    showFooter: true
  },
  screenshotDirectory: "",
  screenshotHotkey: "F9",
  screenshotHotkeyEnabled: true,
  activeDeckId: "",
  activeHubs: []
} as UserSettings;

function event(
  kind: CaptureEvent["kind"],
  payload: Record<string, unknown>,
  capturedAt: string,
  platform: GamePlatform = "tcga",
  url?: string
): CaptureEvent {
  return {
    id: `${kind}-${capturedAt}`,
    platform,
    kind,
    capturedAt,
    url: url ?? (platform === "atlas"
      ? "https://play.riftatlas.com/game"
      : kind === "match-end" ? "https://tcg-arena.fr/" : "https://tcg-arena.fr/play"),
    payload
  };
}

function atlasMatchComplete(payload: Record<string, unknown>, capturedAt: string): CaptureEvent {
  return event("match-end", {
    ...payload,
    active: false,
    reason: "result-text-detected",
    atlasResultKind: "match-terminal",
    endText: "Match Complete"
  }, capturedAt, "atlas");
}

function draft(overrides: Partial<MatchDraft> = {}): MatchDraft {
  const capturedAt = overrides.capturedAt ?? "2026-05-20T10:00:00.000Z";
  return {
    id: "test-match",
    platform: "tcga",
    status: "pending-review",
    capturedAt,
    updatedAt: capturedAt,
    result: "Win",
    format: "Bo1",
    score: "1-0",
    myName: "BMU",
    opponentName: "Opponent",
    myChampion: "Diana",
    opponentChampion: "Draven",
    myBattlefield: "Zaun Warrens",
    opponentBattlefield: "Dusk Rose Lab",
    deckName: "",
    deckSourceId: "",
    flags: "",
    notes: "",
    games: [],
    rawEvidence: [],
    sync: {
      community: "pending",
      hubs: {},
      teams: {}
    },
    ...overrides
  };
}

function coordinatorHarness(options: {
  failSave?: boolean;
  failSaveCount?: number;
  replayCaptureEnabled?: boolean;
  enhancedInsightsEnabled?: boolean;
  finalizeRawCaptureForMatch?: ReturnType<typeof vi.fn>;
  getSettingsGate?: Promise<void>;
} = {}): {
  coordinator: CaptureCoordinator;
  saved: MatchDraft[];
  savedReplays: Array<Record<string, unknown>>;
  sent: Array<{ channel: string; payload: unknown }>;
  syncService: { syncMatch: ReturnType<typeof vi.fn> };
  diagnostics: { record: ReturnType<typeof vi.fn> };
  resolver: {
    resolveLegend: ReturnType<typeof vi.fn>;
    resolveBattlefield: ReturnType<typeof vi.fn>;
    resolveCard: ReturnType<typeof vi.fn>;
  };
  store: {
    getMatches: ReturnType<typeof vi.fn>;
    saveReplayIfMatchActive: ReturnType<typeof vi.fn>;
  };
} {
  const saved: MatchDraft[] = [];
  const savedReplays: Array<Record<string, unknown>> = [];
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let remainingSaveFailures = options.failSave ? Number.POSITIVE_INFINITY : options.failSaveCount ?? 0;
  const store = {
    getSettings: vi.fn(async () => {
      await options.getSettingsGate;
      return {
        ...settings,
        replayCaptureEnabled: options.replayCaptureEnabled ?? settings.replayCaptureEnabled,
        enhancedInsightsEnabled: options.enhancedInsightsEnabled ?? settings.enhancedInsightsEnabled
      };
    }),
    getMatches: vi.fn(async () => saved),
    saveMatch: vi.fn(async (draft: MatchDraft) => {
      if (remainingSaveFailures > 0) {
        remainingSaveFailures -= 1;
        throw new Error("database disk image is malformed");
      }
      const index = saved.findIndex((item) => item.id === draft.id);
      if (index >= 0) {
        saved[index] = draft;
      } else {
        saved.unshift(draft);
      }
      return draft;
    }),
    saveReplay: vi.fn(async () => undefined),
    saveReplayIfMatchActive: vi.fn(async (replay: Record<string, unknown>) => {
      savedReplays.push(replay);
      return replay;
    }),
    deleteReplayByMatch: vi.fn(async () => undefined),
    getSavedDecks: vi.fn(async () => [])
  };
  const resolver = {
    resolveLegend: vi.fn(async () => ""),
    resolveBattlefield: vi.fn(async () => ""),
    resolveCard: vi.fn(async () => "")
  };
  const syncService = {
    syncMatch: vi.fn(async (draft: MatchDraft) => draft)
  };
  const diagnostics = {
    record: vi.fn(async () => undefined)
  };
  const win = {
    webContents: {
      send: vi.fn((channel: string, payload: unknown) => sent.push({ channel, payload }))
    }
  };

  return {
    coordinator: new CaptureCoordinator(
      store as never,
      () => win as never,
      resolver as never,
      syncService as never,
      diagnostics as never,
      undefined,
      undefined,
      options.finalizeRawCaptureForMatch as never
    ),
    saved,
    savedReplays,
    sent,
    syncService,
    diagnostics,
    resolver,
    store
  };
}

describe("CaptureCoordinator", () => {
  it.each([
    { result: "Loss", record: "1-2", winners: ["loss", "win", "loss"] },
    { result: "Win", record: "2-0", winners: ["win", "win"] }
  ] as const)("publishes one automatic review on the deciding Atlas receipt for a $record series", async ({ result, record, winners }) => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const scores = [[4, 0], [6, 1], [6, 4]];
    const battlefields = ["Rockfall Path", "Targon's Peak", "The Academy"];
    const seats = ["2nd", "1st", "2nd"];
    const series = "live-series";
    const received: AtlasAuthoritativeGameResult[] = [];
    const notices = () => sent.filter(item => item.channel === "match:draft");
    for (const [i, winner] of winners.entries()) {
      const gameNumber = i + 1;
      const roomCode = ["FIRST", "SECOND", "THIRD"][i];
      const time = (seconds: number) => new Date(Date.UTC(2026, 10, 26, 10, 10 * gameNumber, seconds)).toISOString();
      const [myPoints, opponentPoints] = scores[i];
      const score = { me: String(myPoints), opp: String(opponentPoints) };
      const board = {
        active: true, format: "Bo3", atlasSeriesId: series, roomCode, atlasHistoryGameNumber: gameNumber,
        atlasHistoryStartedAt: Date.parse(time(0)), myName: "BMU", opponentName: "Rival",
        myChampion: "Nasus", opponentChampion: "Jayce", myBattlefield: battlefields[i]
      };
      await coordinator.handleEvent(event("match-start", {
        ...board, reason: i === 1 ? "atlas-room-changed" : "mutation", score: { me: "0", opp: "0" }
      }, time(0), "atlas"));
      await coordinator.handleEvent(event("match-update", {
        ...board, reason: "atlas-websocket-seat", wentFirst: seats[i]
      }, time(1), "atlas"));
      await coordinator.handleEvent(event("match-snapshot", { ...board, score }, time(2), "atlas"));
      if (gameNumber === 2) {
        await coordinator.handleEvent(event("match-end", {
          ...board, score, reason: "result-text-detected", atlasResultKind: "game-result",
          atlasBo3GameNumber: 2, endText: "Confirm Game 2 Winner"
        }, time(3), "atlas"));
      }
      expect(saved).toHaveLength(0);
      expect(notices()).toHaveLength(0);
      received.push({ gameNumber, roomCode, result: winner, myPoints, opponentPoints });
      const signal: AtlasAuthoritativeMatchSignal = {
        frameType: "authoritative_snapshot", roomCode, gameInstanceId: roomCode, gameNumber,
        seriesId: series, format: "Bo3", myName: "BMU", opponentName: "Rival", score,
        gameHistoryStartedAt: Date.parse(time(0)), completedGames: [...received]
      };
      if (gameNumber === 2) {
        const foreign = atlasGameResultCaptureEvent({
          ...signal, seriesId: "another-series",
          completedGames: received.map(game => ({ ...game, result: "loss", opponentPoints: 8 }))
        }, time(4))!;
        await coordinator.handleEvent(foreign);
        expect(saved).toHaveLength(0);
      }
      const receipt = atlasGameResultCaptureEvent(signal, time(5))!;
      await coordinator.handleEvent(receipt);
      await coordinator.handleEvent({ ...receipt, id: `second-route-${receipt.id}`, capturedAt: time(6) });
      if (gameNumber < winners.length) {
        expect(saved).toHaveLength(0);
        expect(notices()).toHaveLength(0);
      } else {
        expect(notices()).toHaveLength(1);
        // A single Atlas snapshot supplies both the deciding receipt and firstPlayerId.
        // The seat signal arrives after the receipt has already closed the series.
        await coordinator.handleEvent(event("match-update", {
          active: true, reason: "atlas-websocket-seat", roomCode, atlasGameInstanceId: roomCode, wentFirst: seats[i]
        }, time(5), "atlas"));
        await coordinator.handleEvent(atlasMatchComplete({ ...board, score }, time(7)));
        await coordinator.handleEvent(event("match-snapshot", {
          ...board, active: false, score, atlasCompletedGames: [...received], reason: "interaction-settled"
        }, time(10), "atlas", "https://play.riftatlas.com/"));
        expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
        await coordinator.handleEvent(event("match-start", {
          active: true, format: "Bo3", atlasSeriesId: "fresh-series", roomCode: "NEXT",
          myName: "BMU", opponentName: "Next opponent", score: { me: "0", opp: "0" }
        }, time(3600), "atlas"));
        expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
      }
    }
    expect(saved).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(saved[0]).toMatchObject({ result, score: record, format: "Bo3" });
    expect(saved[0].games.map(game => [game.gameNumber, game.result, game.myPoints, game.oppPoints, game.myBattlefield, game.wentFirst])).toEqual(
      winners.map((winner, i) => [i + 1, winner === "win" ? "Win" : "Loss", ...scores[i], battlefields[i], seats[i]])
    );
    await coordinator.waitForAllReplayFinalizations();
  });

  it("does not create a review for an Atlas room closed before play at 0-0", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const board = {
      active: true, format: "Bo3", atlasSeriesId: "cancelled", roomCode: "EMPTY", atlasHistoryGameNumber: 1,
      myName: "BMU", opponentName: "Waiting rival", myChampionCode: "UNL-199", opponentChampionCode: "RAD-151",
      score: { me: "0", opp: "0", source: "atlas-authoritative-packet" }
    };
    const lobby = { ...board, active: false, rows: [{ text: "No messages yet." }] };
    const root = "https://play.riftatlas.com/";
    await coordinator.handleEvent(event("match-start", board, "2026-12-23T15:05:57.900Z", "atlas"));
    await coordinator.handleEvent(event("match-end", { ...lobby, reason: "inactive-debounce" }, "2026-12-23T15:06:01.748Z", "atlas", root));
    await coordinator.handleEvent(event("match-snapshot", lobby, "2026-12-23T15:06:16.072Z", "atlas", root));
    expect(saved).toHaveLength(0);
    expect(sent.filter(item => item.channel === "match:draft")).toHaveLength(0);
    expect(sent.filter(item => item.channel === "capture:event").map(item => item.payload as CaptureEvent)
      .filter(item => item.kind === "match-end").map(item => item.payload)).toEqual([expect.objectContaining({
        reason: "atlas-setup-cancelled", enhancedInsightsSessionStartedAt: "2026-12-23T15:05:57.900Z"
      })]);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
    expect(coordinator.getHealth().state).toBe("watching");
    await coordinator.handleEvent(event("match-start", {
      ...board, atlasSeriesId: "fresh", roomCode: "FRESH", opponentName: "New rival"
    }, "2026-12-23T15:06:35.699Z", "atlas"));
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
    expect(saved).toHaveLength(0);
  });

  it.each(["1st", "2nd"])("ignores a late seat and records a same-room rematch going %s", async (wentFirst) => {
    const { coordinator, saved } = coordinatorHarness();
    const board = { active: true, format: "Bo1", roomCode: "SAME", atlasGameInstanceId: "SAME",
      myName: "BMU", opponentName: "Rival", myChampion: "LeBlanc", opponentChampion: "Jayce" };
    const time = (seconds: number) => new Date(Date.UTC(2026, 11, 23, 11, 0, seconds)).toISOString();
    const start = (seconds: number) => event("match-start", { ...board, score: { me: "0", opp: "0" } }, time(seconds), "atlas");
    const finish = (seconds: number) => atlasMatchComplete({ ...board, score: { me: "8", opp: "3" } }, time(seconds));
    const seat = (seconds: number, order: string) => ({
      ...event("match-update", {
        active: true, roomCode: "SAME", atlasGameInstanceId: "SAME", reason: "atlas-websocket-seat", wentFirst: order
      }, time(seconds), "atlas"),
      id: `atlas-seat:SAME:${order}`
    });
    await coordinator.handleEvent(start(0));
    await coordinator.handleEvent(finish(90));
    await coordinator.handleEvent(seat(91, "1st"));
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
    await coordinator.handleEvent(start(100));
    await coordinator.handleEvent(seat(101, wentFirst));
    await coordinator.handleEvent(finish(200));
    expect(saved).toHaveLength(2);
    expect(saved.find(match => match.capturedAt === time(100))?.games[0].wentFirst).toBe(wentFirst);
    await coordinator.waitForAllReplayFinalizations();
  });

  it("retains real play at 0-0 even when Atlas clears the activity log on exit", async () => {
    const { coordinator, saved } = coordinatorHarness();
    const board = { active: true, format: "Bo1", roomCode: "ZERO", score: { me: "0", opp: "0" },
      myName: "BMU", opponentName: "Rival", myChampion: "LeBlanc", opponentChampion: "Jayce" };
    await coordinator.handleEvent(event("match-start", board, "2026-12-23T15:00:00Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...board, rows: [{ text: "Played Watchful Sentry from hand to base." }]
    }, "2026-12-23T15:00:45Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...board, active: false, reason: "inactive-debounce", rows: [{ text: "No messages yet." }]
    }, "2026-12-23T15:00:47Z", "atlas", "https://play.riftatlas.com/"));
    expect(saved).toHaveLength(1);
    await coordinator.waitForAllReplayFinalizations();
  });

  it("offers the saved Atlas breakdown even when no raw lifecycle game boundary was recorded", async () => {
    const {coordinator, sent, saved} = coordinatorHarness();
    const board = {active: true, format: "Bo1", myName: "BMU", myChampion: "Nasus", opponentChampion: "Master Yi",
      opponentName: "Rival", score: {me: "8", opp: "7", source: "atlas-score-track"}};
    const start = event("match-start", board, "2026-11-25T22:04:34.000Z", "atlas");
    const end = event("match-end", {...board, active: false, reason: "inactive-debounce"}, "2026-11-25T22:18:51.000Z", "atlas", "https://play.riftatlas.com/");
    await coordinator.handleEvent(start);
    await coordinator.handleEvent(end);
    await coordinator.handleEvent(end);
    const offers = sent.filter(item => item.channel === "atlas:game-breakdown-ready");
    expect(saved).toHaveLength(1);
    expect(offers).toHaveLength(1);
    expect(offers[0].payload).toMatchObject({matchId: saved[0].id, sessionStartedAt: start.capturedAt, gameNumber: 1});
    expect(sent.findIndex(item => item.channel === "match:draft")).toBeLessThan(sent.indexOf(offers[0]));
    await coordinator.waitForAllReplayFinalizations();
  });

  it("offers one read-only BO3 game preview and retires it when the next game starts", async () => {
    const {coordinator, sent, saved, savedReplays} = coordinatorHarness({enhancedInsightsEnabled: true});
    const board = {active: true, format: "Bo3", myName: "BMU", opponentName: "Rival", myChampion: "LeBlanc", opponentChampion: "Jax"};
    const start = event("match-start", {...board, score: {me: "0", opp: "0"}}, "2026-11-25T18:00:00.000Z", "atlas");
    await coordinator.handleEvent(start);
    const score = {me: "8", opp: "5"};
    await coordinator.handleEvent(event("match-snapshot", {...board, score, rows: [{key:"played",text:"18:03 BMU played Hidden Blade."}]}, "2026-11-25T18:03:00.000Z", "atlas"));
    const finished = event("match-end", {...board, score, atlasResultKind: "game-result", atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner"}, "2026-11-25T18:03:15.000Z", "atlas");
    await coordinator.handleEvent(finished);
    const offers = () => sent.filter(item => item.channel === "atlas:game-breakdown-ready").map(item => item.payload as AtlasBreakdownReady);
    expect(offers()).toHaveLength(1);
    const notice = offers()[0];
    expect(notice).toMatchObject({sessionStartedAt: start.capturedAt, gameNumber: 1});
    expect(notice.matchId).toBeUndefined();
    const preview = coordinator.getAtlasBreakdownPreview(notice.id);
    expect(preview?.match.games).toEqual([expect.objectContaining({gameNumber:1,myPoints:8,oppPoints:5})]);
    expect(preview?.replay.structuredEvents).toEqual(expect.arrayContaining([expect.objectContaining({gameNumber:1,text:"BMU played Hidden Blade."})]));
    expect(coordinator.getAtlasBreakdownPreview("unrelated")).toBeNull();
    await coordinator.handleEvent({...finished, id:"duplicated-result"});
    expect(offers()).toHaveLength(1);
    expect(saved).toHaveLength(0);
    expect(savedReplays).toHaveLength(0);
    await coordinator.handleEvent({...start, id:"next-game", capturedAt:"2026-11-25T18:04:00.000Z"});
    expect(coordinator.getAtlasBreakdownPreview(notice.id)).toBeNull();
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
    await coordinator.forceReview("atlas");
    expect(offers()).toHaveLength(1);
    await coordinator.waitForAllReplayFinalizations();
  });

  it("keeps a BO3 winner selection with no confirmed outcome quiet", async () => {
    const {coordinator, sent, saved} = coordinatorHarness();
    const board = {active: true, format: "Bo3", myName: "BMU", opponentName: "Rival", score: {me: "4", opp: "3"}};
    await coordinator.handleEvent(event("match-start", board, "2026-11-25T18:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {...board, atlasResultKind: "game-result", atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner"}, "2026-11-25T18:03:15.000Z", "atlas"));
    expect(sent.some(item => item.channel === "atlas:game-breakdown-ready")).toBe(false);
    expect(saved).toHaveLength(0);
    await coordinator.forceReview("atlas");
    await coordinator.waitForAllReplayFinalizations();
  });

  it("keeps a failed match save reviewable without offering a missing history row", async () => {
    const {coordinator, sent, saved} = coordinatorHarness({failSave:true});
    const board = {active: true, format: "Bo1", myName: "BMU", opponentName: "Rival", score: {me: "8", opp: "6"}};
    await coordinator.handleEvent(event("match-start", board, "2026-11-25T18:00:00.000Z", "atlas"));
    await coordinator.handleEvent(atlasMatchComplete(board, "2026-11-25T18:03:15.000Z"));
    expect(sent.some(item => item.channel === "match:draft")).toBe(true);
    expect(sent.some(item => item.channel === "atlas:game-breakdown-ready")).toBe(false);
    expect(saved).toHaveLength(0);
    await coordinator.waitForAllReplayFinalizations();
  });

  it("pins the main-process Enhanced Insights choice onto the renderer match-start event", async () => {
    const { coordinator, sent } = coordinatorHarness({ enhancedInsightsEnabled: true });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Opponent"
    }, "2026-09-01T18:00:00.000Z", "atlas"));

    const start = sent.find((item) => item.channel === "capture:event" && (item.payload as CaptureEvent).kind === "match-start");
    expect((start?.payload as CaptureEvent).payload.enhancedInsightsEnabledAtStart).toBe(true);
    expect((start?.payload as CaptureEvent).payload.enhancedInsightsSessionStartedAt).toBe("2026-09-01T18:00:00.000Z");
  });

  it("keeps a semantic-only local replay for Coach when Enhanced Insights is on and ordinary replay capture is off", async () => {
    const { coordinator, savedReplays } = coordinatorHarness({
      enhancedInsightsEnabled: true,
      replayCaptureEnabled: false
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Semantic Rival",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      seriesId: "enhanced-semantic-only",
      matchId: "enhanced-semantic-game",
      score: { me: "8", opp: "5", source: "atlas-score-track" }
    }, "2026-09-01T18:30:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review?.insightContext?.capturedWithEnhancedInsights).toBe(true);
    await coordinator.waitForAllReplayFinalizations();

    expect(savedReplays).toHaveLength(1);
    expect(savedReplays[0]).toMatchObject({
      matchId: review?.id,
      platform: "atlas",
      enhancedInsights: {
        captured: true,
        captureMode: "semantic-local"
      },
      visualFrames: []
    });
  });

  it("keeps Enhanced-only Atlas row text out of diagnostics unless the session opted in", async () => {
    const sourceRows = [{
      key: "resource-row",
      text: "Player spent two runes on a hidden response",
      observedAt: "2026-09-01T18:44:53.321Z",
      actor: "me",
      resourceDelta: -2
    }];
    const optedOut = coordinatorHarness({ enhancedInsightsEnabled: false });
    await optedOut.coordinator.handleEvent(event("match-start", {
      active: true,
      opponentName: "Private Rival",
      rows: sourceRows
    }, "2026-09-01T18:45:00.000Z", "atlas"));
    const optedOutDiagnostic = optedOut.diagnostics.record.mock.calls
      .map(([value]) => value as CaptureEvent)
      .find((value) => value.kind === "match-start");
    expect(optedOutDiagnostic?.payload.rows).toBeUndefined();
    expect(optedOutDiagnostic?.payload.payloadKeys).toEqual(expect.arrayContaining(["rows"]));
    const optedOutRendererEvent = optedOut.sent
      .filter((item) => item.channel === "capture:event")
      .map((item) => item.payload as CaptureEvent)
      .find((value) => value.kind === "match-start");
    expect(optedOutRendererEvent?.payload.rows).toEqual([{
      key: "resource-row",
      text: "Player spent two runes on a hidden response",
      observedAt: "2026-09-01T18:44:53.321Z"
    }]);

    const optedIn = coordinatorHarness({ enhancedInsightsEnabled: true });
    await optedIn.coordinator.handleEvent(event("match-start", {
      active: true,
      opponentName: "Private Rival",
      rows: sourceRows
    }, "2026-09-01T19:45:00.000Z", "atlas"));
    const optedInDiagnostic = optedIn.diagnostics.record.mock.calls
      .map(([value]) => value as CaptureEvent)
      .find((value) => value.kind === "match-start");
    expect(optedInDiagnostic?.payload.rows).toEqual([{
      key: "resource-row",
      text: "Player spent two runes on a hidden response",
      observedAt: "2026-09-01T18:44:53.321Z"
    }]);
  });

  it("deduplicates dual-route capture events before a slow processing queue", async () => {
    vi.useFakeTimers({ now: new Date("2026-08-26T11:17:00.000Z") });
    let releaseSettings: () => void = () => undefined;
    const getSettingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    try {
      const { coordinator, diagnostics } = coordinatorHarness({ getSettingsGate });
      const repeated = event("debug", {
        reason: "meaningful-dom-mutation",
        active: true,
        roomCode: "H8YTM"
      }, "2026-08-26T11:17:05.374Z", "atlas");

      const directRoute = coordinator.handleEvent(repeated);
      await Promise.resolve();
      const hostRoute = coordinator.handleEvent(repeated);
      vi.setSystemTime(new Date("2026-08-26T11:17:36.000Z"));
      releaseSettings();
      await Promise.all([directRoute, hostRoute]);

      expect(diagnostics.record).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps useful Atlas loading diagnostics while compacting raw page data", async () => {
    const { coordinator, diagnostics } = coordinatorHarness();

    await coordinator.handleEvent(event("debug", {
      reason: "atlas-resource-failure",
      routeKind: "sign-in",
      readyReason: "static-introduction",
      readyState: "loading",
      visibility: "visible",
      focused: false,
      interactiveCount: 4,
      gameSurfaceCount: 0,
      visibleTextLength: 180,
      bodyTextLength: 490,
      lobbyActionCount: 0,
      lobbyPlayActionCount: 0,
      lobbyPlaySurfaceCount: 0,
      authMarkerCount: 2,
      gameMarkerCount: 0,
      errorCode: -105,
      errorDescription: "net::ERR_NAME_NOT_RESOLVED",
      loadDurationMs: 8_200,
      resourceOrigin: "https://assets.riftatlas-workers.com",
      resourcePath: "/cards/OGN-001.webp",
      resourceType: "image",
      statusCode: 503,
      surface: "atlas-webview",
      targetOrigin: "https://accounts.riftatlas.com",
      trigger: "did-fail-load",
      state: "failed",
      checkCount: 4,
      failedCheckCount: 2,
      warningCount: 1,
      failedAuthCookieCount: 3,
      removedAuthCookieCount: 2,
      processReason: "crashed",
      exitCode: 9,
      visibleText: "Private text rendered by the Atlas page",
      documentHtml: "<html>private page content</html>",
      cookies: [{ name: "session", value: "private-cookie" }],
      accessToken: "private-access-token"
    }, "2026-08-03T09:00:00.000Z", "atlas", "https://play.riftatlas.com/"));

    const recorded = diagnostics.record.mock.calls
      .map(([entry]) => entry as CaptureEvent)
      .find((entry) => entry.payload.reason === "atlas-resource-failure");

    expect(recorded?.payload).toMatchObject({
      reason: "atlas-resource-failure",
      routeKind: "sign-in",
      readyReason: "static-introduction",
      readyState: "loading",
      visibility: "visible",
      focused: false,
      interactiveCount: 4,
      gameSurfaceCount: 0,
      visibleTextLength: 180,
      bodyTextLength: 490,
      lobbyPlayActionCount: 0,
      lobbyPlaySurfaceCount: 0,
      errorCode: -105,
      errorDescription: "net::ERR_NAME_NOT_RESOLVED",
      loadDurationMs: 8_200,
      resourceOrigin: "https://assets.riftatlas-workers.com",
      resourcePath: "/cards/OGN-001.webp",
      resourceType: "image",
      statusCode: 503,
      targetOrigin: "https://accounts.riftatlas.com",
      state: "failed",
      checkCount: 4,
      failedCheckCount: 2,
      failedAuthCookieCount: 3,
      removedAuthCookieCount: 2,
      processReason: "crashed",
      exitCode: 9
    });
    expect(recorded?.payload).not.toHaveProperty("visibleText");
    expect(recorded?.payload).not.toHaveProperty("documentHtml");
    expect(recorded?.payload).not.toHaveProperty("cookies");
    expect(recorded?.payload).not.toHaveProperty("accessToken");
    expect(recorded?.payload.payloadKeys).toEqual(expect.arrayContaining([
      "accessToken",
      "cookies",
      "documentHtml",
      "resourceOrigin",
      "visibleText"
    ]));
  });

  it("keeps BO3 popup decisions closed during sideboarding and in-progress games", () => {
    expect(shouldOpenMatchCapturePopup({
      format: "bo3",
      currentGameNumber: 1,
      playerGameWins: 1,
      opponentGameWins: 0,
      gameResults: ["Win"],
      lastDetectedGameWinner: "player",
      isSideboarding: true,
      isMatchComplete: false
    })).toEqual({
      shouldOpen: false,
      reason: "BO3_IN_PROGRESS_SIDEBOARDING"
    });

    expect(shouldOpenMatchCapturePopup({
      format: "bo3",
      currentGameNumber: 2,
      playerGameWins: 1,
      opponentGameWins: 1,
      gameResults: ["Win", "Loss"],
      lastDetectedGameWinner: "opponent",
      isSideboarding: false,
      isMatchComplete: false
    })).toEqual({
      shouldOpen: false,
      reason: "BO3_MATCH_NOT_COMPLETE"
    });

    expect(shouldOpenMatchCapturePopup({
      format: "bo3",
      currentGameNumber: 3,
      playerGameWins: 2,
      opponentGameWins: 1,
      gameResults: ["Win", "Loss", "Win"],
      lastDetectedGameWinner: "player",
      isSideboarding: false,
      isMatchComplete: true
    })).toEqual({
      shouldOpen: true,
      reason: "BO3_MATCH_COMPLETE"
    });

    expect(shouldOpenMatchCapturePopup({
      format: "bo1",
      currentGameNumber: 1,
      playerGameWins: 1,
      opponentGameWins: 0,
      gameResults: ["Win"],
      lastDetectedGameWinner: "player",
      isSideboarding: false,
      isMatchComplete: true
    })).toEqual({
      shouldOpen: true,
      reason: "BO1_GAME_COMPLETE"
    });
  });

  it("suppresses RiftAtlas child-game review and logs the BO3 popup decision", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "AtlasRival",
      myChampion: "Master Yi, Wuju Bladesman",
      opponentChampion: "LeBlanc"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-07T18:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: "Confirm Game 1 Winner",
      score: score("6", "7")
    }, "2026-06-07T18:08:00.000Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "capture-popup-decision",
        action: "hold",
        decision: "BO3_MATCH_NOT_COMPLETE",
        currentGameNumber: 1,
        playerGameWins: 0,
        opponentGameWins: 1,
        reasonCapturePopupSuppressed: "BO3_MATCH_NOT_COMPLETE"
      })
    }));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-07T18:08:04.000Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
  });

  it("defers remote sync until replay finalization and then syncs quietly", async () => {
    const { coordinator, saved, sent, syncService } = coordinatorHarness();
    const match = draft();

    const result = await coordinator.confirmMatch(match);

    expect(result.status).toBe("saved");
    expect(saved[0]?.status).toBe("saved");
    expect(syncService.syncMatch).not.toHaveBeenCalled();

    const synced = await coordinator.syncConfirmedMatch(result);

    expect(synced.id).toBe(match.id);
    expect(syncService.syncMatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: match.id, status: "saved" }),
      { quiet: true }
    );
    expect(sent.some((item) => item.channel === "match:draft")).toBe(false);
  });

  it("blocks provider switching during active capture but not for a durable pending review", async () => {
    const { coordinator } = coordinatorHarness();
    expect(coordinator.getGamePlatformSwitchStatus().allowed).toBe(true);
    expect(coordinator.hasGameplayInProgress()).toBe(false);

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Switch Guard",
      myChampion: "Akali",
      opponentChampion: "Kennen"
    }));
    expect(coordinator.getGamePlatformSwitchStatus()).toMatchObject({ allowed: false });
    expect(coordinator.hasGameplayInProgress()).toBe(true);

    await coordinator.forceReview("tcga");
    await coordinator.waitForAllReplayFinalizations();
    expect(coordinator.getHealth().state).toBe("review-needed");
    expect(coordinator.getGamePlatformSwitchStatus()).toMatchObject({ allowed: true });
    expect(coordinator.hasGameplayInProgress()).toBe(false);

    coordinator.dismissMatchReview();
    expect(coordinator.getGamePlatformSwitchStatus().allowed).toBe(true);
  });

  it("allows maintenance to repair failed finalization while keeping provider switching blocked", () => {
    const { coordinator } = coordinatorHarness();
    coordinator.markConfirmedReplayFinalizationPending("repairable-finalization", new Error("manifest write failed"));

    expect(coordinator.getGamePlatformSwitchStatus().allowed).toBe(false);
    expect(coordinator.hasActiveMatchCapture()).toBe(true);
    expect(coordinator.hasGameplayInProgress()).toBe(false);

    coordinator.markConfirmedReplayFinalizationQueued("repairable-finalization");
    expect(coordinator.hasGameplayInProgress()).toBe(false);
    coordinator.markConfirmedReplayFinalizationComplete("repairable-finalization");
    expect(coordinator.getGamePlatformSwitchStatus().allowed).toBe(true);
  });

  it("protects closing Atlas capture after its tracker clears until local finalization settles", async () => {
    let releaseFinalization!: () => void;
    const finalizeRawCaptureForMatch = vi.fn(() => new Promise<null>((resolve) => {
      releaseFinalization = () => resolve(null);
    }));
    const { coordinator, saved } = coordinatorHarness({ finalizeRawCaptureForMatch });
    const base = { active: true, format: "Auto", myName: "BMU", opponentName: "Closing Rival",
      myChampion: "Riven", opponentChampion: "Riven" };
    await coordinator.handleEvent(event("match-start", {
      ...base, score: { me: "0", opp: "0", source: "atlas-score-track" }
    }, "2026-10-26T13:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base, score: { me: "8", opp: "5", source: "atlas-score-track" }
    }, "2026-10-26T13:10:00.000Z", "atlas"));
    const landing = (at: string) => event("match-end", {
      active: false, reason: "inactive-debounce", format: "Auto", myName: "BMU",
      opponentName: "", score: { me: "", opp: "", source: "none" }
    }, at, "atlas", "https://play.riftatlas.com/");
    await coordinator.handleEvent(landing("2026-10-26T13:10:01.000Z"));
    expect(saved).toHaveLength(0);
    expect(coordinator.hasGameplayInProgress()).toBe(true);

    const closing = coordinator.handleEvent(landing("2026-10-26T13:10:31.000Z"));
    await vi.waitFor(() => expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce());
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
    expect(coordinator.hasGameplayInProgress()).toBe(true);
    releaseFinalization();
    await closing;
    expect(coordinator.hasGameplayInProgress()).toBe(false);
    expect(saved).toHaveLength(1);
  });

  it("holds new capture events during data maintenance and rejects maintenance once a match is active", async () => {
    const { coordinator } = coordinatorHarness();
    const releaseMaintenance = await coordinator.beginDataMaintenance();
    let handled = false;
    const pending = coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Maintenance Guard",
      myChampion: "Akali",
      opponentChampion: "Irelia"
    })).then(() => {
      handled = true;
    });

    await Promise.resolve();
    expect(handled).toBe(false);
    releaseMaintenance();
    await pending;
    expect(handled).toBe(true);
    await expect(coordinator.beginDataMaintenance()).rejects.toThrow("Finish the current match");
  });

  it("marks automatic TCGA replay finalization as awaiting user confirmation", async () => {
    let releaseFinalization!: () => void;
    const finalizeRawCaptureForMatch = vi.fn(() => new Promise<null>((resolve) => {
      releaseFinalization = () => resolve(null);
    }));
    const { coordinator, saved } = coordinatorHarness({ finalizeRawCaptureForMatch });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Arena Rival",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      score: { me: "0", opp: "0", source: "tcga-counter-paired" }
    }, "2026-07-21T10:00:00.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      myName: "BMU",
      opponentName: "Arena Rival",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      score: { me: "7", opp: "5", source: "tcga-counter-paired" }
    }, "2026-07-21T10:10:00.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" }
    }, "2026-07-21T10:10:05.000Z"));

    await vi.waitFor(() => expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce());
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "tcga",
        confirmedResult: false,
        match: expect.objectContaining({ result: "win" })
      }),
      undefined
    );
    let waitFinished = false;
    const pendingWait = coordinator.waitForReplayFinalization(saved[0]?.id ?? "").then(() => {
      waitFinished = true;
    });
    await Promise.resolve();
    expect(waitFinished).toBe(false);
    releaseFinalization();
    await pendingWait;
    expect(waitFinished).toBe(true);
  });

  it("ignores TCGA pre-game inactive blips before opponent and legend evidence exists", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "FynalBoss",
      localPlayerName: "FynalBoss",
      score: { me: "3", opp: "", source: "tcga-counter-player" },
      counterPlayers: [
        { name: "FynalBoss", score: "3" }
      ]
    }, "2026-05-20T10:00:00.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" },
      counterPlayers: []
    }, "2026-05-20T10:00:05.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.some((item) => item.channel === "match:draft")).toBe(false);

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "FynalBoss",
      opponentName: "ChickenBanana",
      myChampion: "Annie",
      opponentChampion: "Kai'Sa",
      score: { me: "0", opp: "0", source: "tcga-counter-paired" }
    }, "2026-05-20T10:00:12.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      myName: "FynalBoss",
      opponentName: "ChickenBanana",
      myChampion: "Annie",
      opponentChampion: "Kai'Sa",
      score: { me: "7", opp: "3", source: "tcga-counter-paired" }
    }, "2026-05-20T10:08:12.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-20T10:08:18.000Z"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "tcga",
      opponentName: "ChickenBanana",
      result: "Win",
      score: "1-0"
    });
  });

  it("resets a quick-disconnect TCGA lobby when a different opponent starts", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Disconnected Rival",
      myChampion: "Akali",
      opponentChampion: "Kennen",
      myBattlefield: "Zaun Warrens",
      opponentBattlefield: "Dusk Rose Lab",
      score: { me: "0", opp: "0", source: "tcga-counter-paired" }
    }, "2026-07-21T12:00:00.000Z"));

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Real Rival",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      score: { me: "0", opp: "0", source: "tcga-counter-paired" }
    }, "2026-07-21T12:02:00.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      myName: "BMU",
      opponentName: "Real Rival",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      score: { me: "7", opp: "5", source: "tcga-counter-paired" }
    }, "2026-07-21T12:12:00.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" }
    }, "2026-07-21T12:12:05.000Z"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      capturedAt: "2026-07-21T12:02:00.000Z",
      opponentName: "Real Rival",
      opponentChampion: "Irelia",
      result: "Win",
      score: "1-0"
    });
    expect(JSON.stringify(saved[0].rawEvidence)).not.toContain("Disconnected Rival");
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    const forwardedStarts = sent
      .filter((item) => item.channel === "capture:event")
      .map((item) => item.payload as CaptureEvent)
      .filter((item) => item.kind === "match-start");
    expect(forwardedStarts.map((item) => item.payload.enhancedInsightsSessionStartedAt)).toEqual([
      "2026-07-21T12:00:00.000Z",
      "2026-07-21T12:02:00.000Z"
    ]);
    expect(forwardedStarts[1]?.payload.gameNumber).toBe(1);
  });

  it("drops a named TCGA 0-0 disconnect without creating a blank report", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Lobby Rival",
      myChampion: "Akali",
      opponentChampion: "Kennen",
      myBattlefield: "Zaun Warrens",
      opponentBattlefield: "Dusk Rose Lab",
      score: { me: "0", opp: "0", source: "tcga-counter-paired" },
      counterPlayers: [
        { name: "BMU", score: "0" },
        { name: "Lobby Rival", score: "0" }
      ]
    }, "2026-07-21T13:00:00.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" },
      counterPlayers: []
    }, "2026-07-21T13:00:10.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(coordinator.hasActiveCaptureSession("tcga")).toBe(false);
  });

  it("opens a review from retained TCGA evidence when the final end event is empty", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Leman",
      myChampion: "Annie",
      opponentChampion: "Jinx",
      score: { me: "0", opp: "0", source: "tcga-counter-paired" }
    }, "2026-05-08T13:40:00.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      myName: "BMU",
      opponentName: "Leman",
      myChampion: "Annie",
      opponentChampion: "Jinx",
      score: { me: "8", opp: "6", source: "tcga-counter-paired" }
    }, "2026-05-08T13:45:40.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: false,
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-08T13:45:54.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-08T13:45:55.000Z"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "tcga",
      status: "pending-review",
      result: "Win",
      format: "Bo1",
      score: "1-0",
      myName: "BMU",
      opponentName: "Leman",
      myChampion: "Annie",
      opponentChampion: "Jinx"
    });
    expect(saved[0].games[0]).toMatchObject({
      result: "Win",
      myPoints: 8,
      oppPoints: 6
    });
    expect(sent.some((item) => item.channel === "match:draft")).toBe(true);
  });

  it("force review falls back to the latest active capture platform", async () => {
    const { coordinator, saved } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Leman",
      myChampion: "Annie",
      opponentChampion: "Jinx",
      score: { me: "8", opp: "6", source: "tcga-counter-paired" }
    }, "2026-05-08T13:40:00.000Z"));

    const draft = await coordinator.forceReview("atlas");

    expect(draft).not.toBeNull();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "tcga",
      opponentName: "Leman",
      score: "1-0"
    });
  });

  it("bounds manual force review when an earlier capture event is stuck", async () => {
    vi.useFakeTimers();
    let releaseQueue!: () => void;
    const blockedQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const { coordinator, diagnostics } = coordinatorHarness();
    const queues = (coordinator as unknown as {
      platformEventQueues: Map<GamePlatform, Promise<void>>;
    }).platformEventQueues;
    queues.set("atlas", blockedQueue);

    try {
      const forced = coordinator.forceReview("atlas");
      const rejection = expect(forced).rejects.toThrow(
        "Atlas capture cleanup is still finishing. The capture is preserved; try Stop again shortly."
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await rejection;
      expect(coordinator.getHealth()).toMatchObject({
        platform: "atlas",
        state: "watching",
        message: expect.stringContaining("capture is preserved")
      });
      expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
        platform: "atlas",
        kind: "debug",
        payload: expect.objectContaining({
          reason: "manual-force-review-queue-timeout",
          timeoutMs: 5_000
        })
      }));
    } finally {
      releaseQueue();
      vi.useRealTimers();
    }
  });

  it("finalizes the raw match when video replay capture is disabled", async () => {
    const finalizeRawCaptureForMatch = vi.fn(async () => null);
    const { coordinator } = coordinatorHarness({ finalizeRawCaptureForMatch });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Atlas Rival",
      myChampion: "Annie",
      opponentChampion: "Jinx",
      seriesId: "series-without-video",
      matchId: "atlas-game-1",
      roomCode: "RAWROOM",
      score: { me: "1", opp: "0", source: "atlas-score-track" }
    }, "2026-07-09T20:00:00.000Z", "atlas"));

    const captured = await coordinator.forceReview("atlas");
    expect(captured).not.toBeNull();
    await vi.waitFor(() => expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce());
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "atlas",
        seriesId: "series-without-video",
        matchId: "atlas-game-1",
        roomCodes: ["RAWROOM"],
        localMatchId: expect.any(String),
        capturedAt: "2026-07-09T20:00:00.000Z",
        completedAt: expect.any(String),
        match: {
          format: "bo1",
          result: "win",
          score: { perspective: 1, opponent: 0 },
          games: expect.any(Array)
        }
      }),
      undefined
    );
  });

  it("delivers the saved Atlas turn log to the open result form before the raw capture attaches", async () => {
    const atRawFinalisation = vi.fn();
    const { coordinator, sent } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch: vi.fn(async () => atRawFinalisation(sent.map(item => item.channel)))
    });
    await coordinator.handleEvent(event("match-start", {
      active: true, format: "Bo1", roomCode: "LOGROOM", myChampion: "Nasus", opponentChampion: "Jayce",
      score: { me: "8", opp: "5" }
    }, "2026-11-25T10:00:00Z", "atlas"));
    await coordinator.handleEvent(atlasMatchComplete({ format: "Bo1", roomCode: "LOGROOM" }, "2026-11-25T10:01:00Z"));
    await coordinator.waitForAllReplayFinalizations();
    const draft = sent.find(item => item.channel === "match:draft")?.payload as MatchDraft;
    expect(sent.find(item => item.channel === "replay:updated")?.payload).toMatchObject({ matchId: draft.id, platform: "atlas" });
    expect(atRawFinalisation).toHaveBeenCalledWith(expect.arrayContaining(["match:draft", "replay:updated"]));
  });

  it("still opens the review popup when local storage fails during capture", async () => {
    const { coordinator, sent } = coordinatorHarness({ failSave: true });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Spade",
      myChampion: "Viktor",
      opponentChampion: "LeBlanc",
      score: { me: "7", opp: "7", source: "tcga-counter-paired" }
    }, "2026-05-08T14:29:56.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-08T14:30:04.000Z"));

    const popup = sent.find((item) => item.channel === "match:draft")?.payload as MatchDraft | undefined;
    expect(popup).toMatchObject({
      platform: "tcga",
      opponentName: "Spade",
      result: "Incomplete",
      score: "",
      games: [
        expect.objectContaining({
          myPoints: 7,
          oppPoints: 7
        })
      ]
    });
  });

  it("retries Atlas replay and raw finalization after the review draft's first storage write fails", async () => {
    const finalizeRawCaptureForMatch = vi.fn(async () => null);
    const { coordinator, savedReplays } = coordinatorHarness({
      failSaveCount: 1,
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Storage Rival",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      seriesId: "atlas-storage-retry",
      matchId: "atlas-storage-game",
      roomCode: "RETRYROOM",
      score: { me: "8", opp: "5", source: "atlas-score-track" }
    }, "2026-07-21T15:00:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await coordinator.waitForAllReplayFinalizations();
    expect(savedReplays).toHaveLength(0);
    expect(finalizeRawCaptureForMatch).not.toHaveBeenCalled();

    const saved = await coordinator.confirmMatch(review!);
    await coordinator.waitForReplayFinalization(saved.id);

    expect(savedReplays).toHaveLength(1);
    expect(savedReplays[0]).toMatchObject({ matchId: saved.id, platform: "atlas" });
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce();
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "atlas",
        localMatchId: saved.id,
        match: expect.objectContaining({ result: "win" })
      }),
      expect.objectContaining({ matchId: saved.id, platform: "atlas" })
    );
  });

  it("does not let a backgrounded in-flight finalizer recreate work after a review is discarded", async () => {
    const finalizeRawCaptureForMatch = vi.fn(async () => null);
    const { coordinator, saved, savedReplays, store } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });
    const pending = draft({ id: "delete-finalization-race", platform: "atlas" });
    saved.push(pending);
    const prepared = {
      draft: pending,
      endEvent: event("match-end", { active: false }, "2026-07-21T15:10:00.000Z", "atlas"),
      resolvedReplayEvents: [],
      visualFrames: [],
      settings: { ...settings, replayCaptureEnabled: true },
      deckTrackerSnapshots: []
    };
    const internals = coordinator as unknown as {
      persistPreparedReplayFinalization(value: typeof prepared): Promise<void>;
    };
    let markParentReadStarted!: () => void;
    let releaseParentRead!: () => void;
    const parentReadStarted = new Promise<void>((resolve) => {
      markParentReadStarted = resolve;
    });
    const parentReadGate = new Promise<void>((resolve) => {
      releaseParentRead = resolve;
    });
    store.getMatches.mockImplementationOnce(async () => {
      markParentReadStarted();
      await parentReadGate;
      return saved;
    });

    const finalizing = internals.persistPreparedReplayFinalization(prepared);
    await parentReadStarted;
    coordinator.markDeferredReviewReplayFinalizationBackgrounded(pending.id);
    coordinator.discardMatchReview(pending.id);
    releaseParentRead();
    await finalizing;

    expect(savedReplays).toHaveLength(0);
    expect(finalizeRawCaptureForMatch).not.toHaveBeenCalled();
    await coordinator.waitForReplayFinalization(pending.id);
    expect(finalizeRawCaptureForMatch).not.toHaveBeenCalled();
    expect(coordinator.hasActiveMatchCapture()).toBe(false);
  });

  it("rechecks deferred Atlas finalization when confirmation races the first replay write failure", async () => {
    const finalizeRawCaptureForMatch = vi.fn(async () => null);
    const { coordinator, savedReplays, store } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });
    let markFirstReplayWriteStarted!: () => void;
    let releaseFirstReplayWrite!: () => void;
    const firstReplayWriteStarted = new Promise<void>((resolve) => {
      markFirstReplayWriteStarted = resolve;
    });
    const firstReplayWriteGate = new Promise<void>((resolve) => {
      releaseFirstReplayWrite = resolve;
    });
    store.saveReplayIfMatchActive.mockImplementationOnce(async () => {
      markFirstReplayWriteStarted();
      await firstReplayWriteGate;
      throw new Error("transient replay database write failure");
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Finalizer Race",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      seriesId: "atlas-finalizer-race",
      matchId: "atlas-finalizer-race-game",
      roomCode: "RACEROOM",
      score: { me: "8", opp: "6", source: "atlas-score-track" }
    }, "2026-07-21T15:30:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await firstReplayWriteStarted;

    // Confirmation completes its initial deferred check while the first replay
    // write is still in flight and therefore has not populated the map yet.
    const saved = await coordinator.confirmMatch(review!);
    const finalized = coordinator.waitForReplayFinalization(saved.id);
    releaseFirstReplayWrite();
    await finalized;

    expect(store.saveReplayIfMatchActive).toHaveBeenCalledTimes(2);
    expect(savedReplays).toHaveLength(1);
    expect(savedReplays[0]).toMatchObject({ matchId: saved.id, platform: "atlas" });
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce();
  });

  it("surfaces a repeated replay write failure instead of silently stranding confirmed work", async () => {
    const { coordinator, savedReplays, store } = coordinatorHarness({ replayCaptureEnabled: true });
    let markFirstReplayWriteStarted!: () => void;
    let releaseFirstReplayWrite!: () => void;
    const firstReplayWriteStarted = new Promise<void>((resolve) => {
      markFirstReplayWriteStarted = resolve;
    });
    const firstReplayWriteGate = new Promise<void>((resolve) => {
      releaseFirstReplayWrite = resolve;
    });
    store.saveReplayIfMatchActive
      .mockImplementationOnce(async () => {
        markFirstReplayWriteStarted();
        await firstReplayWriteGate;
        throw new Error("first transient replay write failure");
      })
      .mockRejectedValueOnce(new Error("second replay write failure"));

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Repeated Failure",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      seriesId: "atlas-repeated-failure",
      matchId: "atlas-repeated-failure-game",
      score: { me: "8", opp: "4", source: "atlas-score-track" }
    }, "2026-07-21T16:00:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await firstReplayWriteStarted;
    const saved = await coordinator.confirmMatch(review!);
    const finalized = coordinator.waitForReplayFinalization(saved.id);
    releaseFirstReplayWrite();

    await expect(finalized).rejects.toThrow("second replay write failure");
    expect(coordinator.hasActiveMatchCapture()).toBe(true);
    expect(coordinator.hasGameplayInProgress()).toBe(false);
    expect(savedReplays).toHaveLength(0);

    // The prepared material remains available for the next confirmation/retry.
    await coordinator.waitForReplayFinalization(saved.id);
    expect(savedReplays).toHaveLength(1);
  });

  it("retries a failed Atlas raw-manifest finalization when the review is confirmed", async () => {
    const finalizeRawCaptureForMatch = vi.fn()
      .mockRejectedValueOnce(new Error("raw manifest rename failed"))
      .mockResolvedValueOnce(null);
    const { coordinator } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Manifest Retry",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      matchId: "atlas-raw-retry",
      score: { me: "8", opp: "5", source: "atlas-score-track" }
    }, "2026-07-21T16:30:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await coordinator.waitForAllReplayFinalizations();
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce();
    expect(coordinator.hasActiveMatchCapture()).toBe(true);

    await expect(coordinator.confirmMatch(review!)).resolves.toMatchObject({ id: review!.id, status: "saved" });
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledTimes(2);
  });

  it("lets a local-first confirmation defer replay finalization until its background phase", async () => {
    const finalizeRawCaptureForMatch = vi.fn()
      .mockRejectedValueOnce(new Error("initial manifest failure"))
      .mockResolvedValueOnce(null);
    const { coordinator } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Deferred Delivery",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      matchId: "deferred-delivery",
      score: { me: "8", opp: "5", source: "atlas-score-track" }
    }, "2026-07-21T16:45:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await coordinator.waitForAllReplayFinalizations();
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce();

    await expect(coordinator.confirmMatch(review!, { deferReplayFinalization: true }))
      .resolves.toMatchObject({ id: review!.id, status: "saved" });
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledOnce();

    await coordinator.waitForReplayFinalization(review!.id);
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledTimes(2);
  });

  it("keeps failed deferred-review finalization nonblocking and retryable until confirmation re-arms it", async () => {
    const finalizeRawCaptureForMatch = vi.fn()
      .mockRejectedValueOnce(new Error("initial deferred manifest failure"))
      .mockRejectedValueOnce(new Error("background deferred manifest failure"))
      .mockResolvedValueOnce(null);
    const { coordinator } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Deferred Review Retry",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      matchId: "deferred-review-retry",
      score: { me: "8", opp: "4", source: "atlas-score-track" }
    }, "2026-07-21T16:47:00.000Z", "atlas"));
    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await coordinator.waitForAllReplayFinalizations();
    expect(coordinator.hasActiveMatchCapture()).toBe(true);

    coordinator.markDeferredReviewReplayFinalizationBackgrounded(review!.id);
    coordinator.dismissMatchReview();
    expect(coordinator.hasActiveMatchCapture()).toBe(false);

    await expect(coordinator.waitForReplayFinalization(review!.id))
      .rejects.toThrow("background deferred manifest failure");
    expect(coordinator.hasActiveMatchCapture()).toBe(false);

    await coordinator.confirmMatch(review!, { deferReplayFinalization: true });
    coordinator.markConfirmedReplayFinalizationQueued(review!.id);
    expect(coordinator.hasActiveMatchCapture()).toBe(true);
    await expect(coordinator.waitForReplayFinalization(review!.id)).resolves.toBeUndefined();
    coordinator.markConfirmedReplayFinalizationComplete(review!.id);
    expect(coordinator.hasActiveMatchCapture()).toBe(false);
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledTimes(3);
  });

  it("releases a confirmed capture when durable remote delivery is deferred", () => {
    const { coordinator } = coordinatorHarness({ replayCaptureEnabled: true });

    coordinator.markConfirmedReplayFinalizationQueued("background-delivery-failure");
    expect(coordinator.hasActiveMatchCapture()).toBe(true);

    coordinator.markConfirmedReplayDeliveryDeferred("background-delivery-failure");

    expect(coordinator.hasActiveMatchCapture()).toBe(false);
    expect(coordinator.getHealth().state).not.toBe("review-needed");
  });

  it("keeps a failed prepared replay retryable without blocking the confirmed match", async () => {
    const finalizeRawCaptureForMatch = vi.fn()
      .mockRejectedValueOnce(new Error("initial manifest failure"))
      .mockRejectedValueOnce(new Error("background manifest failure"))
      .mockResolvedValueOnce(null);
    const { coordinator } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Background Retry",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      matchId: "background-retry",
      score: { me: "8", opp: "4", source: "atlas-score-track" }
    }, "2026-07-21T16:50:00.000Z", "atlas"));
    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await coordinator.waitForAllReplayFinalizations();
    await coordinator.confirmMatch(review!, { deferReplayFinalization: true });

    coordinator.markConfirmedReplayFinalizationQueued(review!.id);
    await expect(coordinator.waitForReplayFinalization(review!.id))
      .rejects.toThrow("background manifest failure");
    coordinator.markConfirmedReplayDeliveryDeferred(review!.id);
    expect(coordinator.hasActiveMatchCapture()).toBe(false);

    coordinator.markConfirmedReplayFinalizationQueued(review!.id);
    await expect(coordinator.waitForReplayFinalization(review!.id)).resolves.toBeUndefined();
    coordinator.markConfirmedReplayFinalizationComplete(review!.id);
    expect(coordinator.hasActiveMatchCapture()).toBe(false);
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledTimes(3);
  });

  it("keeps the Atlas review retryable when raw-manifest finalization fails twice", async () => {
    const finalizeRawCaptureForMatch = vi.fn()
      .mockRejectedValueOnce(new Error("first raw manifest failure"))
      .mockRejectedValueOnce(new Error("second raw manifest failure"))
      .mockResolvedValueOnce(null);
    const { coordinator } = coordinatorHarness({
      replayCaptureEnabled: true,
      finalizeRawCaptureForMatch
    });

    await coordinator.handleEvent(event("match-start", {
      active: true,
      myName: "BMU",
      opponentName: "Manifest Failure",
      myChampion: "Akali",
      opponentChampion: "Irelia",
      matchId: "atlas-raw-repeat",
      score: { me: "8", opp: "3", source: "atlas-score-track" }
    }, "2026-07-21T17:00:00.000Z", "atlas"));

    const review = await coordinator.forceReview("atlas");
    expect(review).not.toBeNull();
    await coordinator.waitForAllReplayFinalizations();

    await expect(coordinator.confirmMatch(review!)).rejects.toThrow("second raw manifest failure");
    expect(coordinator.hasActiveMatchCapture()).toBe(true);
    await expect(coordinator.confirmMatch(review!)).resolves.toMatchObject({ id: review!.id, status: "saved" });
    expect(finalizeRawCaptureForMatch).toHaveBeenCalledTimes(3);
  });

  it("ignores RiftAtlas deck builder pages that expose card-like DOM as active", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Graham Cooper",
      score: { me: "", opp: "", source: "none" },
      atlasPlayerCandidates: [
        { name: "Graham Cooper", side: "opponent", source: "title", score: 4 },
        { name: "Sort Main", side: "opponent", source: "aria-label", score: 4 }
      ]
    }, "2026-05-23T15:02:13.734Z", "atlas", "https://riftatlas.com/decks/new"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: false,
      format: "Auto",
      myName: "BMU",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-23T15:02:27.355Z", "atlas", "https://riftatlas.com/decks/new"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Auto",
      myName: "BMU",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-23T15:02:29.160Z", "atlas", "https://riftatlas.com/decks/new"));

    expect(saved).toHaveLength(0);
    expect(sent.some((item) => item.channel === "match:draft")).toBe(false);
  });

  it("does not open rollover reviews when an Atlas deck search surfaces a card as the opponent", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const roomCode = "YE5LZ";
    const realOpponent = {
      name: "Tsaysana",
      side: "opponent",
      source: "identity-dom",
      score: 8
    };
    const deckSearchCard = {
      name: "Stacked",
      side: "opponent",
      source: "dom",
      score: 8
    };
    const base = {
      active: true,
      format: "Auto",
      roomCode,
      myName: "BMU",
      configuredUsername: "BMU",
      myChampionCode: "VEN-155",
      opponentChampionCode: "OGN-259",
      myBattlefieldCode: "OGN-298",
      opponentBattlefieldCode: "OGN-297",
      score: { me: "0", opp: "0", source: "atlas-score-track" }
    };

    await coordinator.handleEvent(event("match-start", {
      ...base,
      opponentName: "Tsaysana",
      atlasPlayerCandidates: [realOpponent],
      rows: [{ text: "Played Kennen, Storm of Shuriken from hand." }]
    }, "2026-08-05T21:58:19.552Z", "atlas"));

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "Stacked",
      atlasPlayerCandidates: [deckSearchCard, realOpponent]
    }, "2026-08-05T22:00:41.963Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "Tsaysana",
      atlasPlayerCandidates: [realOpponent, deckSearchCard]
    }, "2026-08-05T22:01:12.859Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "Stacked",
      atlasPlayerCandidates: [deckSearchCard, realOpponent]
    }, "2026-08-05T22:01:43.373Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);

    const review = await coordinator.forceReview("atlas");
    expect(review).toMatchObject({
      platform: "atlas",
      opponentName: "Tsaysana"
    });
    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
  });

  it("opens exactly one review when current RiftAtlas board labels rotate during a game", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const roomCode = "H8YTM";
    const stableOpponent = {
      name: "Omurice",
      side: "opponent",
      source: "aria-label",
      score: 8,
      top: 13,
      left: 1469
    };
    const base = {
      active: true,
      format: "Auto",
      roomCode,
      myName: "BMU",
      configuredUsername: "BMU",
      myChampionCode: "SFD-195",
      opponentChampionCode: "UNL-228",
      myBattlefieldCode: "UNL-205",
      opponentBattlefieldCode: "OGN-296",
      score: { me: "", opp: "", source: "none" },
      rows: [{ text: "12:19Played Pyke, Dockside Butcher from hand." }]
    };

    await coordinator.handleEvent(event("match-start", {
      ...base,
      opponentName: "Omurice",
      atlasPlayerCandidates: [stableOpponent]
    }, "2026-08-26T11:17:05.374Z", "atlas"));

    const noisySnapshots = [
      ["2/2010FloatingEnergy0Power0340", "player-dom", "2026-08-26T11:17:57.845Z"],
      ["Recycle 2 Fury runes.", "identity-dom", "2026-08-26T11:18:29.087Z"],
      ["Gold.", "identity-dom", "2026-08-26T11:18:59.760Z"],
      ["20Send", "identity-dom", "2026-08-26T11:19:30.550Z"]
    ] as const;
    for (const [opponentName, source, capturedAt] of noisySnapshots) {
      await coordinator.handleEvent(event("match-snapshot", {
        ...base,
        opponentName,
        atlasPlayerCandidates: [
          { name: opponentName, side: "opponent", source, score: 8, top: 5, left: 5 },
          stableOpponent
        ]
      }, capturedAt, "atlas"));
    }

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      opponentName: "Omurice",
      atlasPlayerCandidates: [stableOpponent],
      score: { me: "7", opp: "5", source: "atlas-score-track" }
    }, "2026-08-26T11:27:22.918Z"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      opponentName: "Omurice"
    });
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
  });

  it("keeps a two-game RiftAtlas BO3 sweep as two distinct games", async () => {
    const { coordinator, saved } = coordinatorHarness();

    await coordinator.handleEvent(event("match-start", {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Drekayr",
      score: { me: "0", opp: "0", source: "atlas-score-track" },
      myBattlefield: "The Arena's Greatest",
      opponentBattlefield: "Ornn's Forge",
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-298.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp"
    }, "2026-05-11T09:17:37.769Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Drekayr",
      score: { me: "7", opp: "5", source: "atlas-score-track" },
      myBattlefield: "The Arena's Greatest",
      opponentBattlefield: "Ornn's Forge",
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-298.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp"
    }, "2026-05-11T09:33:09.941Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      active: true,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: "Confirm Game 1 Winner",
      format: "Auto",
      myName: "BMU",
      opponentName: "Drekayr",
      score: { me: "7", opp: "5", source: "atlas-score-track" },
      myBattlefield: "The Arena's Greatest",
      opponentBattlefield: "Ornn's Forge",
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-298.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp"
    }, "2026-05-11T09:33:30.575Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: false,
      format: "Auto",
      myName: "BMU",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-11T09:33:34.747Z", "atlas"));
    await coordinator.handleEvent(event("match-start", {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Drekayr",
      score: { me: "0", opp: "0", source: "atlas-score-track" }
    }, "2026-05-11T09:33:35.751Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Drekayr",
      score: { me: "0", opp: "0", source: "atlas-score-track" },
      myBattlefield: "Ornn's Forge",
      opponentBattlefield: "Ripper's Bay",
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-215.webp"
    }, "2026-05-11T09:34:13.653Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Drekayr",
      score: { me: "7", opp: "3", source: "atlas-score-track" },
      myBattlefield: "Ornn's Forge",
      opponentBattlefield: "Ripper's Bay",
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-215.webp"
    }, "2026-05-11T09:49:47.054Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-11T09:51:21.196Z", "atlas", "https://play.riftatlas.com/"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-0"
    });
    expect(saved[0].games).toHaveLength(2);
    expect(saved[0].games[0]).toMatchObject({
      gameNumber: 1,
      result: "Win",
      myPoints: 7,
      oppPoints: 5,
      myBattlefield: "The Arena's Greatest",
      oppBattlefield: "Ornn's Forge"
    });
    expect(saved[0].games[1]).toMatchObject({
      gameNumber: 2,
      result: "Win",
      myPoints: 7,
      oppPoints: 3,
      myBattlefield: "Ornn's Forge",
      oppBattlefield: "Ripper's Bay"
    });
  });

  it("holds a RiftAtlas Confirm Game 1 Winner screen even when the next game starts immediately", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Panguin",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-193.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-248.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefieldImages = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages("UNL-207", "UNL-216")
    }, "2026-05-27T20:43:11.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "6"),
      ...battlefieldImages("UNL-207", "UNL-216")
    }, "2026-05-27T20:53:41.853Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: "Confirm Game 1 Winner",
      score: score("7", "6"),
      ...battlefieldImages("UNL-207", "UNL-216")
    }, "2026-05-27T20:54:45.911Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages("OGN-288", "OGN-298")
    }, "2026-05-27T20:54:51.249Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "4"),
      ...battlefieldImages("OGN-288", "OGN-298")
    }, "2026-05-27T21:05:43.488Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      score: { me: "", opp: "", source: "none" }
    }, "2026-05-27T21:05:54.845Z", "atlas", "https://play.riftatlas.com/"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-0"
    });
    expect(saved[0].games).toHaveLength(2);
    expect(saved[0].games.map((game) => [game.myPoints, game.oppPoints])).toEqual([
      [7, 6],
      [6, 4]
    ]);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
  });

  it("does not publish Game 1 when an Atlas BO3 room code is misread as the opponent", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const firstRoom = "UV9VG";
    const secondRoom = "Q4X2P";
    const roomPayload = (roomCode: string) => ({
      active: true,
      format: "Auto",
      roomCode,
      opponentName: roomCode
    });

    await coordinator.handleEvent(event("match-start", {
      ...roomPayload(firstRoom),
      score: score("0", "0")
    }, "2026-08-07T14:15:00.000Z", "atlas", "https://play.riftatlas.com/game"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...roomPayload(firstRoom),
      score: score("8", "3")
    }, "2026-08-07T14:26:25.136Z", "atlas", "https://play.riftatlas.com/game"));
    await coordinator.handleEvent(event("match-end", {
      ...roomPayload(firstRoom),
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: "Confirm Game 1 Winner",
      score: score("8", "3")
    }, "2026-08-07T14:26:26.328Z", "atlas", "https://play.riftatlas.com/game"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...roomPayload(secondRoom),
      score: score("0", "0")
    }, "2026-08-07T14:26:35.250Z", "atlas", "https://play.riftatlas.com/game"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
    expect(diagnostics.record).not.toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({
        guardReason: "FINAL_GUARD_ATLAS_AUTHORITATIVE_ROLLOVER"
      })
    }));
  });

  it("keeps a sparse RiftAtlas first-game end pending long enough for a delayed BO3 next game", async () => {
    vi.useFakeTimers();
    try {
      const { coordinator, saved, sent } = coordinatorHarness();
      const base = {
        active: true,
        format: "Auto",
        myName: "BMU",
        opponentName: "A1ex",
        myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-193.webp",
        opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/SFD-185.webp"
      };
      const score = (me: string, opp: string) => ({
        me,
        opp,
        source: "atlas-score-track",
        raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
      });
      const battlefields = (me: string, opp: string) => ({
        myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
        opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
      });
      const sparseLandingEnd = (at: string) => event("match-end", {
        active: false,
        reason: "inactive-debounce",
        format: "Auto",
        myName: "BMU",
        opponentName: "",
        score: { me: "", opp: "", source: "none" },
        endText: "",
        atlasResultKind: ""
      }, at, "atlas", "https://play.riftatlas.com/");

      await coordinator.handleEvent(event("match-start", {
        ...base,
        score: score("0", "0"),
        ...battlefields("OGN-289", "SFD-220")
      }, "2026-05-28T10:17:58.394Z", "atlas"));
      await coordinator.handleEvent(event("match-snapshot", {
        ...base,
        score: score("7", "4"),
        ...battlefields("OGN-289", "SFD-220")
      }, "2026-05-28T10:27:46.685Z", "atlas"));
      await coordinator.handleEvent(sparseLandingEnd("2026-05-28T10:28:13.515Z"));

      expect(saved).toHaveLength(0);
      expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
      expect(coordinator.hasGameplayInProgress()).toBe(true);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(saved).toHaveLength(0);
      expect(coordinator.hasGameplayInProgress()).toBe(true);

      await coordinator.handleEvent(event("match-start", {
        ...base,
        score: score("0", "0"),
        ...battlefields("UNL-215", "OGN-298")
      }, "2026-05-28T10:28:36.000Z", "atlas"));
      await coordinator.handleEvent(event("match-snapshot", {
        ...base,
        score: score("7", "5"),
        ...battlefields("UNL-215", "OGN-298")
      }, "2026-05-28T10:39:18.000Z", "atlas"));
      await coordinator.handleEvent(sparseLandingEnd("2026-05-28T10:39:31.000Z"));

      expect(saved).toHaveLength(1);
      expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        platform: "atlas",
        format: "Bo3",
        result: "Win",
        score: "2-0"
      });
      expect(saved[0].games.map((game) => [game.myPoints, game.oppPoints])).toEqual([
        [7, 4],
        [7, 5]
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not split a three-game RiftAtlas BO3 across confirm-game result screens", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "Sinister",
      opponentName: "KevinSS",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-203.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-235.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const withBattlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const result = (game: number, me: string, opp: string, mine: string, theirs: string) => ({
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...withBattlefields(mine, theirs)
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-05-26T06:53:57.188Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "7"),
      ...withBattlefields("UNL-215", "UNL-213")
    }, "2026-05-26T07:02:20.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", result(1, "6", "7", "UNL-215", "UNL-213"), "2026-05-26T07:02:31.835Z", "atlas"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-05-26T07:02:35.998Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("8", "8"),
      ...withBattlefields("OGN-276", "OGN-290")
    }, "2026-05-26T07:11:50.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...result(2, "8", "8", "OGN-276", "OGN-290"),
      atlasResultKind: ""
    }, "2026-05-26T07:11:59.929Z", "atlas"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-05-26T07:12:03.858Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "8"),
      ...withBattlefields("OGN-297", "OGN-298")
    }, "2026-05-26T07:23:20.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", result(3, "7", "8", "OGN-297", "OGN-298"), "2026-05-26T07:23:38.687Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "8")
    }, "2026-05-26T07:23:44.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3"
    });
    expect(saved[0].games).toHaveLength(3);
    expect(saved[0].games.map((game) => [game.myPoints, game.oppPoints])).toEqual([
      [6, 7],
      [8, 8],
      [7, 8]
    ]);
    expect(saved[0].games.map((game) => [game.myBattlefieldImage, game.oppBattlefieldImage])).toEqual([
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-213.webp"
      ],
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-276.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-290.webp"
      ],
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-297.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-298.webp"
      ]
    ]);
  });

  it("uses Atlas BO3 queue winner screens as between-game evidence", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "QueueFriend",
      myChampion: "Vex",
      opponentChampion: "Draven"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const queueResult = (game: number, me: string, opp: string, text: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3Queue: game < 3,
      atlasBo3GameNumber: game,
      pageText: `Best of 3 Queue ${text} Sideboarding Next game`,
      endText: text,
      score: score(me, opp)
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T18:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5")
    }, "2026-06-06T18:10:00.000Z", "atlas"));
    await coordinator.handleEvent(queueResult(1, "7", "5", "Choose the winner for Game 1", "2026-06-06T18:10:05.000Z"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-end", {
      ...base,
      active: false,
      reason: "inactive-debounce",
      atlasSideboarding: true,
      pageText: "Sideboarding - lock in sideboard - Best of 3",
      score: { me: "", opp: "", source: "none" }
    }, "2026-06-06T18:10:08.000Z", "atlas"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T18:11:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("3", "7")
    }, "2026-06-06T18:21:00.000Z", "atlas"));
    await coordinator.handleEvent(queueResult(2, "3", "7", "Select the winner for game 2", "2026-06-06T18:21:05.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T18:22:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("8", "6")
    }, "2026-06-06T18:32:00.000Z", "atlas"));
    await coordinator.handleEvent(queueResult(3, "8", "6", "Confirm Game 3 Winner", "2026-06-06T18:32:05.000Z"));

    // Atlas keeps the scored board active while the players confirm the winner.
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      reason: "snapshot-signature-changed",
      score: score("8", "6")
    }, "2026-06-06T18:32:05.120Z", "atlas"));
    expect(saved).toHaveLength(0);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
    await coordinator.handleEvent(queueResult(3, "8", "6", "Confirm Game 3 Winner", "2026-06-06T18:32:10.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    const terminal = atlasMatchComplete({
      ...base,
      score: score("8", "6")
    }, "2026-06-06T18:32:19.000Z");
    await coordinator.handleEvent({ ...terminal, payload: { ...terminal.payload, active: true } });

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-1"
    });
    expect(saved[0].games.map((game) => [game.result, game.myPoints, game.oppPoints])).toEqual([
      ["Win", 7, 5],
      ["Loss", 3, 7],
      ["Win", 8, 6]
    ]);
  });

  it("does not duplicate held Atlas BO3 games when result-screen echoes are followed by a fresh 0-0 next game", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Bregue",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-199.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-265.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirm = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");
    const confirmEcho = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-snapshot", {
      ...base,
      reason: "mutation",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");
    const nextGameStart = (at: string, mine: string, theirs: string, text: string) => event("match-start", {
      ...base,
      score: score("0", "0"),
      rows: [
        { text: "Both sideboards are locked. Each player should now choose one unused battlefield." },
        { text }
      ],
      ...battlefields(mine, theirs)
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-20T13:46:03.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "7"),
      ...battlefields("OGN-291", "UNL-215")
    }, "2026-06-20T14:04:50.000Z", "atlas"));
    await coordinator.handleEvent(confirm(1, "6", "7", "OGN-291", "UNL-215", "2026-06-20T14:04:52.000Z"));
    await coordinator.handleEvent(confirmEcho(1, "6", "7", "OGN-291", "UNL-215", "2026-06-20T14:04:52.500Z"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(nextGameStart("2026-06-20T14:05:01.000Z", "OGN-294", "OGN-297", "Locked in sideboarding."));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "5"),
      ...battlefields("OGN-294", "OGN-297")
    }, "2026-06-20T14:17:40.000Z", "atlas"));
    await coordinator.handleEvent(confirm(2, "6", "5", "OGN-294", "OGN-297", "2026-06-20T14:17:45.000Z"));
    await coordinator.handleEvent(confirmEcho(2, "6", "5", "OGN-294", "OGN-297", "2026-06-20T14:17:45.500Z"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(nextGameStart("2026-06-20T14:17:49.000Z", "OGN-290", "OGN-276", "Auto-selected the last remaining battlefield."));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "9"),
      ...battlefields("OGN-290", "OGN-276")
    }, "2026-06-20T14:33:09.000Z", "atlas"));
    await coordinator.handleEvent(confirm(3, "7", "9", "OGN-290", "OGN-276", "2026-06-20T14:33:12.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "9")
    }, "2026-06-20T14:33:18.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      score: "1-2",
      result: "Loss"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Loss", 6, 7],
      [2, "Win", 6, 5],
      [3, "Loss", 7, 9]
    ]);
    expect(saved[0].games.map((game) => [game.myBattlefieldImage, game.oppBattlefieldImage])).toEqual([
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-291.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp"
      ],
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-294.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-297.webp"
      ],
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-290.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-276.webp"
      ]
    ]);
  });

  it("keeps ambiguous Atlas game-result screens pending until sideboard or next game evidence arrives", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "AtlasFriend",
      myChampion: "Vex",
      opponentChampion: "Pyke",
      roomCode: "ABCD"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const ambiguousResult = (me: string, opp: string, text: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: text,
      score: score(me, opp)
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T20:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5")
    }, "2026-06-06T20:10:00.000Z", "atlas"));
    await coordinator.handleEvent(ambiguousResult("7", "5", "You win", "2026-06-06T20:10:05.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-end", {
      ...base,
      active: false,
      reason: "inactive-debounce",
      atlasSideboarding: true,
      pageText: "Sideboarding - Game 2 - lock in sideboard",
      score: { me: "", opp: "", source: "none" }
    }, "2026-06-06T20:10:08.000Z", "atlas"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      pageText: "Game 2",
      score: score("0", "0")
    }, "2026-06-06T20:11:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("4", "7")
    }, "2026-06-06T20:21:00.000Z", "atlas"));
    await coordinator.handleEvent(ambiguousResult("4", "7", "You lose", "2026-06-06T20:21:05.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      pageText: "Game 3",
      score: score("0", "0")
    }, "2026-06-06T20:22:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("8", "6")
    }, "2026-06-06T20:32:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "match-terminal",
      endText: "Match Complete",
      score: score("8", "6")
    }, "2026-06-06T20:32:05.000Z", "atlas"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-1"
    });
    expect(saved[0].games.map((game) => [game.result, game.myPoints, game.oppPoints])).toEqual([
      ["Win", 7, 5],
      ["Loss", 4, 7],
      ["Win", 8, 6]
    ]);
  });

  it("does not flush a pending Atlas BO3 review when the next screen reports sideboard text as the opponent", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Clowkllr",
      myChampion: "Rengar",
      opponentChampion: "Viktor"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T13:20:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "4")
    }, "2026-06-06T13:34:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "inactive-debounce",
      atlasSideboarding: true,
      pageText: "Best of 3 - sideboarding - waiting for both players to lock in sideboard",
      rows: [{ text: "Locked in sideboarding." }],
      score: { me: "", opp: "", source: "none" }
    }, "2026-06-06T13:34:05.000Z", "atlas"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      opponentName: "34Locked in a sideboard choice",
      pageText: "Best of 3 - Next game",
      score: score("0", "0")
    }, "2026-06-06T13:34:10.000Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5")
    }, "2026-06-06T13:45:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: "Confirm Game 2 Winner",
      atlasBo3Queue: true,
      atlasBo3GameNumber: 2,
      score: score("7", "5")
    }, "2026-06-06T13:45:05.000Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
  });

  it("keeps Atlas BO3 pending through a blank inactive game-two transition when game three starts", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Clowkllr",
      myChampion: "Rengar",
      opponentChampion: "Viktor"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T13:25:16.395Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "4")
    }, "2026-06-06T13:34:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3Queue: true,
      atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner",
      score: score("6", "4")
    }, "2026-06-06T13:34:06.275Z", "atlas"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-06T13:34:10.059Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "34Chose Clowkllr to take the first",
      score: score("0", "0")
    }, "2026-06-06T13:34:52.815Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "6")
    }, "2026-06-06T13:45:13.072Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Auto",
      myName: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none" }
    }, "2026-06-06T13:47:28.251Z", "atlas"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      opponentName: "38Locked in sideboarding",
      pageText: "Best of 3 - next game",
      score: score("0", "0")
    }, "2026-06-06T13:48:00.000Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
  });

  it("keeps RiftAtlas BO3 together when game two looks complete but the same opponent continues", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "Tao",
      myChampion: "Vex",
      opponentChampion: "Lillia",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-193.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-189.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirmGame = (game: number, me: string, opp: string, mine: string, theirs: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, `2026-05-30T20:${String(10 + game).padStart(2, "0")}:00.000Z`, "atlas");
    const sideboardEnd = (at: string) => event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Auto",
      myName: "BMU",
      opponentName: "Tao",
      myChampion: "Vex",
      opponentChampion: "Lillia",
      atlasSideboarding: true,
      rows: [{ text: "Locked in sideboarding." }],
      score: { me: "", opp: "", source: "none" }
    }, at, "atlas", "https://play.riftatlas.com/game");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-05-30T20:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "7"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-05-30T20:10:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "6", "7", "OGN-298", "SFD-219"));
    await coordinator.handleEvent(sideboardEnd("2026-05-30T20:11:02.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-05-30T20:12:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "7"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-05-30T20:22:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "6", "7", "UNL-215", "OGN-295"));
    await coordinator.handleEvent(sideboardEnd("2026-05-30T20:23:02.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-05-30T20:24:00.000Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "capture:event" && (item.payload as { kind?: string }).kind === "match-end")).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("4", "8"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-05-30T20:34:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(3, "4", "8", "SFD-218", "OGN-290"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("4", "8"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-05-30T20:34:08.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "capture:event" && (item.payload as { kind?: string }).kind === "match-end")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Loss",
      score: "0-3"
    });
    expect(saved[0].games).toHaveLength(3);
    expect(saved[0].games.map((game) => [game.myPoints, game.oppPoints])).toEqual([
      [6, 7],
      [6, 7],
      [4, 8]
    ]);
  });

  it("commits an ambiguous Atlas game two before a surprise game three", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Bo3",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "ViktorPilot",
      myChampionImage: "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/8bd4006c34aa020211e501e3cb7ee14ab5b4c41f-744x1039.png?auto=format&fit=fill&q=80&w=744",
      opponentChampion: "Viktor",
      opponentChampionImage: "https://cdn.rgpub.io/public/live/map/riftbound/latest/OGN/cards/OGN-265/full-desktop-2x.avif"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const explicitConfirm = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: game,
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");
    const ambiguousConfirm = (me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: "Confirm winner",
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-06-11T20:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-06-11T20:10:00.000Z", "atlas"));
    await coordinator.handleEvent(explicitConfirm(1, "7", "5", "OGN-298", "SFD-219", "2026-06-11T20:11:00.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-06-11T20:12:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-06-11T20:22:00.000Z", "atlas"));
    await coordinator.handleEvent(ambiguousConfirm("7", "5", "UNL-215", "OGN-295", "2026-06-11T20:23:00.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-11T20:24:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-11T20:34:00.000Z", "atlas"));
    await coordinator.handleEvent(explicitConfirm(3, "7", "5", "SFD-218", "OGN-290", "2026-06-11T20:35:00.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "5"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-11T20:35:06.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      myChampion: "Diana",
      opponentChampion: "Viktor"
    });
    expect(saved[0].games).toHaveLength(3);
    expect(saved[0].games.map((game) => [game.myPoints, game.oppPoints])).toEqual([
      [7, 5],
      [7, 5],
      [7, 5]
    ]);
    expect(saved[0].games.map((game) => [game.myBattlefieldImage, game.oppBattlefieldImage])).toEqual([
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-298.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-219.webp"
      ],
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-295.webp"
      ],
      [
        "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-218.webp",
        "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-290.webp"
      ]
    ]);
  });

  it("preserves image-only Atlas game three battlefields when a duplicate bridge row appears", async () => {
    const { coordinator, saved, sent, resolver } = coordinatorHarness();
    const battlefieldNames: Record<string, string> = {
      "SFD-210": "Hall of Legends",
      "UNL-215": "Star Spring",
      "SFD-213": "Ornn's Forge",
      "OGN-276": "Aspirant's Climb",
      "OGN-294": "Trifarian War Camp",
      "OGN-297": "Windswept Hillock"
    };
    resolver.resolveBattlefield.mockImplementation(async (value: unknown) => {
      const raw = String(value ?? "");
      const code = Object.keys(battlefieldNames).find((item) => raw.includes(item));
      return code ? battlefieldNames[code] : "";
    });
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Midnight",
      myChampion: "LeBlanc",
      opponentChampion: "Azir"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirmGame = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-210", "UNL-215")
    }, "2026-06-23T10:27:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "5"),
      ...battlefields("SFD-210", "UNL-215")
    }, "2026-06-23T10:38:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "6", "5", "SFD-210", "UNL-215", "2026-06-23T10:39:00.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-213", "OGN-276")
    }, "2026-06-23T10:41:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("2", "7"),
      ...battlefields("SFD-213", "OGN-276")
    }, "2026-06-23T10:52:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "2", "7", "SFD-213", "OGN-276", "2026-06-23T10:53:00.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-294", "OGN-297")
    }, "2026-06-23T10:55:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("5", "5"),
      ...battlefields("OGN-294", "OGN-297")
    }, "2026-06-23T11:12:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(3, "5", "5", "OGN-294", "OGN-297", "2026-06-23T11:13:00.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("5", "5"),
      ...battlefields("OGN-294", "OGN-297")
    }, "2026-06-23T11:13:05.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      myChampion: "LeBlanc",
      opponentChampion: "Azir"
    });
    expect(saved[0].games.map((game) => [
      game.myPoints,
      game.oppPoints,
      game.myBattlefield,
      game.oppBattlefield
    ])).toEqual([
      [6, 5, "Hall of Legends", "Star Spring"],
      [2, 7, "Ornn's Forge", "Aspirant's Climb"],
      [5, 5, "Trifarian War Camp", "Windswept Hillock"]
    ]);
  });

  it("emits one TCGA review with both original battlefields after a coded Ivern Brush replacement", async () => {
    const { coordinator, saved, sent, resolver } = coordinatorHarness();
    const battlefieldNames: Record<string, string> = {
      "UNL-210": "Forbidding Waste",
      "OGN-291": "The Candlelit Sanctum",
      "UNL-T03": "Brush"
    };
    resolver.resolveBattlefield.mockImplementation(async (value: unknown) => {
      const code = Object.keys(battlefieldNames).find((item) => String(value ?? "").includes(item));
      return code ? battlefieldNames[code] : "";
    });
    const base = {
      active: true,
      myName: "BMU",
      opponentName: "Ivern Rival",
      myChampion: "Ivern",
      opponentChampion: "Lillia"
    };
    const original = "https://cards.example/UNL-210.webp";
    const opponent = "https://cards.example/OGN-291.webp";
    const brush = "https://cdn.rgpub.io/public/live/map/riftbound/latest/UNL/cards/UNL-T03/full-desktop-2x.avif";

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: { me: "0", opp: "0", source: "tcga-counter-player" }
    }, "2026-09-07T16:04:52.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: { me: "3", opp: "3", source: "tcga-counter-player" },
      battlefieldCandidates: [
        { side: "me", text: "Tap", image: original, hidden: false },
        { side: "opponent", text: "Ping", image: opponent, hidden: false }
      ]
    }, "2026-09-07T16:12:00.000Z"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: { me: "7", opp: "5", source: "tcga-counter-player" },
      myBattlefieldImage: brush,
      opponentBattlefieldImage: opponent,
      battlefieldCandidates: [
        { side: "me", text: "Tap ▲▼", image: brush, code: "UNL-T03", hidden: false },
        { side: "me", text: "Tap", image: "https://cards.example/cardBack-black.png", hidden: true },
        { side: "opponent", text: "Ping", image: opponent, hidden: false }
      ]
    }, "2026-09-07T16:20:44.000Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce"
    }, "2026-09-07T16:20:47.000Z"));

    expect(saved).toHaveLength(1);
    const reviewEvents = sent.filter((item) => item.channel === "match:draft");
    expect(reviewEvents).toHaveLength(1);
    for (const draft of [saved[0], reviewEvents[0].payload as MatchDraft]) {
      expect(draft).toMatchObject({
        format: "Bo1",
        result: "Win",
        score: "1-0",
        myBattlefield: "Forbidding Waste",
        opponentBattlefield: "The Candlelit Sanctum"
      });
      expect(draft.games).toHaveLength(1);
      expect(draft.games[0]).toMatchObject({
        gameNumber: 1,
        myPoints: 7,
        oppPoints: 5,
        myBattlefield: "Forbidding Waste",
        oppBattlefield: "The Candlelit Sanctum",
        myBattlefieldImage: original,
        oppBattlefieldImage: opponent
      });
    }
  });

  it.each(["tcga", "atlas"] as const)("resolves each code-only %s BO3 battlefield pair code-first", async (platform) => {
    const { coordinator, saved, resolver } = coordinatorHarness();
    const battlefieldNames: Record<string, string> = {
      "VEN-157": "Dragon Roost",
      "UNL-218": "Valley of Idols",
      "VEN-158": "Heisho, Shell of the World",
      "UNL-217": "Trapping Grounds"
    };
    resolver.resolveBattlefield.mockImplementation(async (value: unknown) => battlefieldNames[String(value ?? "")] ?? "");
    const base = {
      active: true,
      format: "Bo3",
      myName: "BMU",
      opponentName: "Code Rival",
      myChampion: "Akali",
      opponentChampion: "Jayce"
    };
    const pair = (myBattlefieldCode: string, opponentBattlefieldCode: string) => ({
      myBattlefieldCode,
      opponentBattlefieldCode
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: { me: "0", opp: "0" },
      ...pair("VEN-157", "UNL-218")
    }, "2026-07-18T22:00:00.000Z", platform));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: { me: "7", opp: "4" },
      ...pair("VEN-157", "UNL-218")
    }, "2026-07-18T22:10:00.000Z", platform));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: { me: "0", opp: "0" },
      ...pair("VEN-158", "UNL-217")
    }, "2026-07-18T22:11:00.000Z", platform));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: { me: "4", opp: "7" },
      ...pair("VEN-158", "UNL-217")
    }, "2026-07-18T22:21:00.000Z", platform));

    const captured = await coordinator.forceReview(platform);

    expect(captured).not.toBeNull();
    expect(saved).toHaveLength(1);
    expect(saved[0].games.map((game) => [
      game.myBattlefieldCode,
      game.oppBattlefieldCode,
      game.myBattlefield,
      game.oppBattlefield
    ])).toEqual([
      ["VEN-157", "UNL-218", "Dragon Roost", "Valley of Idols"],
      ["VEN-158", "UNL-217", "Heisho, Shell of the World", "Trapping Grounds"]
    ]);
    expect(saved[0]).toMatchObject({
      myBattlefield: "Dragon Roost",
      opponentBattlefield: "Valley of Idols"
    });
    const resolvedValues = resolver.resolveBattlefield.mock.calls.map(([value]) => value);
    expect(resolvedValues).toEqual(expect.arrayContaining(Object.keys(battlefieldNames)));
  });

  it("suppresses duplicate Atlas Match Complete echoes after terminal BO3 review", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Zerigatoni",
      myChampion: "Diana",
      opponentChampion: "Viktor"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirmGame = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-06-11T15:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("4", "7"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-06-11T15:08:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "4", "7", "OGN-298", "SFD-219", "2026-06-11T15:08:10.373Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-06-11T15:08:13.215Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "4"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-06-11T15:18:40.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "7", "4", "UNL-215", "OGN-295", "2026-06-11T15:18:53.838Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-11T15:18:56.876Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-11T15:24:55.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(3, "7", "5", "SFD-218", "OGN-290", "2026-06-11T15:25:02.955Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "5"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-11T15:25:03.166Z"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-1",
      myChampion: "Diana",
      opponentChampion: "Viktor"
    });
    expect(saved[0].games.map((game) => `${game.myPoints}-${game.oppPoints}`)).toEqual(["4-7", "7-4", "7-5"]);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);

    await coordinator.handleEvent(event("match-end", {
      ...base,
      active: false,
      reason: "result-text-detected",
      atlasResultKind: "match-terminal",
      endText: "Match Complete",
      score: score("7", "5")
    }, "2026-06-11T15:25:13.166Z", "atlas"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "match-draft-final-guard",
        guardReason: "FINAL_GUARD_ATLAS_TERMINAL_OR_NO_BO3_HOLD",
        emittedToRenderer: true,
        draftScore: "2-1",
        draftGameCount: 3
      })
    }));
  });

  it("waits for Atlas to confirm a BO3 and ignores subsequent terminal echoes", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "Mika",
      configuredUsername: "Mika",
      opponentName: "First Rival",
      myChampionCode: "UNL-189",
      opponentChampionCode: "SFD-195"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const confirmGame = (
      gameNumber: number,
      me: string,
      opp: string,
      roomCode: string,
      capturedAt: string
    ) => event("match-end", {
      ...base,
      roomCode,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: gameNumber,
      endText: `Confirm Game ${gameNumber} Winner`,
      score: score(me, opp)
    }, capturedAt, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      roomCode: "ROOM1",
      score: score("0", "0")
    }, "2026-07-27T05:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      roomCode: "ROOM1",
      score: score("4", "7")
    }, "2026-07-27T05:08:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "4", "7", "ROOM1", "2026-07-27T05:08:05.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      roomCode: "ROOM2",
      score: score("0", "0")
    }, "2026-07-27T05:08:10.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      roomCode: "ROOM2",
      score: score("7", "4")
    }, "2026-07-27T05:16:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "7", "4", "ROOM2", "2026-07-27T05:16:05.000Z"));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      roomCode: "ROOM3",
      score: score("0", "0")
    }, "2026-07-27T05:16:10.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      roomCode: "ROOM3",
      score: score("7", "7")
    }, "2026-07-27T05:25:00.000Z", "atlas"));
    const gameThreeResult = confirmGame(
      3,
      "7",
      "7",
      "ROOM3",
      "2026-07-27T05:25:05.000Z"
    );
    await coordinator.handleEvent(gameThreeResult);

    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...gameThreeResult.payload,
      reason: "mutation"
    }, "2026-07-27T05:25:05.001Z", "atlas"));

    await vi.advanceTimersByTimeAsync(46_000);
    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);

    const terminalResult = {
      ...base,
      roomCode: "ROOM3",
      reason: "result-text-detected",
      atlasResultKind: "match-terminal",
      atlasBo3GameNumber: 0,
      endText: "Match Complete",
      score: score("7", "7")
    };
    await coordinator.handleEvent(event(
      "match-end",
      terminalResult,
      "2026-07-27T05:25:55.000Z",
      "atlas"
    ));
    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
    await coordinator.handleEvent(event("match-snapshot", {
      ...terminalResult,
      reason: "safety-heartbeat"
    }, "2026-07-27T05:25:55.001Z", "atlas"));

    await coordinator.handleEvent(event("match-start", {
      active: true,
      format: "Auto",
      myName: "Mika",
      configuredUsername: "Mika",
      opponentName: "Second Rival",
      myChampionCode: "UNL-189",
      opponentChampionCode: "VEN-196",
      roomCode: "NEXT1",
      score: score("0", "0")
    }, "2026-07-27T05:26:10.000Z", "atlas"));

    expect(saved).toHaveLength(1);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "atlas-finalized-result-echo-ignored",
        roomCode: "ROOM3",
        opponentName: "First Rival"
      })
    }));
  });

  it("keeps RiftAtlas BO3 together when Atlas blanks after game two before game three starts", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "ComboMAN",
      configuredUsername: "ComboMAN",
      opponentName: "Capitalism",
      myChampion: "Poppy",
      opponentChampion: "LeBlanc"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirmGame = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");
    const blankTransition = (at: string) => event("match-snapshot", {
      active: false,
      reason: "mutation",
      format: "Auto",
      configuredUsername: "ComboMAN",
      myName: "ComboMAN",
      opponentName: "",
      atlasResultKind: "",
      endText: "",
      score: { me: "", opp: "", source: "none", raw: [] }
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-298", "UNL-208")
    }, "2026-06-04T09:19:44.309Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("0", "5"),
      ...battlefields("OGN-298", "UNL-208")
    }, "2026-06-04T09:24:55.156Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "0", "5", "OGN-298", "UNL-208", "2026-06-04T09:31:22.384Z"));
    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("UNL-215", "OGN-290")
    }, "2026-06-04T09:31:26.468Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("1", "7"),
      ...battlefields("UNL-215", "OGN-290")
    }, "2026-06-04T09:41:21.565Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "1", "7", "UNL-215", "OGN-290", "2026-06-04T09:42:19.859Z"));
    await coordinator.handleEvent(blankTransition("2026-06-04T09:42:22.274Z"));
    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-218", "OGN-297")
    }, "2026-06-04T09:42:22.724Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "8"),
      ...battlefields("SFD-218", "OGN-297")
    }, "2026-06-04T10:05:53.930Z", "atlas"));
    await coordinator.handleEvent(confirmGame(3, "6", "8", "SFD-218", "OGN-297", "2026-06-04T10:10:19.544Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("6", "8"),
      ...battlefields("SFD-218", "OGN-297")
    }, "2026-06-04T10:10:25.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Loss",
      score: "0-3"
    });
    expect(saved[0].games.map((game) => `${game.myPoints}-${game.oppPoints}`)).toEqual(["0-5", "1-7", "6-8"]);
  });

  it("does not finalize RiftAtlas BO3 when a blank inactive page follows Confirm Game 2", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "LilliaTester",
      myChampion: "Vex",
      opponentChampion: "Lillia"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirmGame = (game: number, me: string, opp: string, mine: string, theirs: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    }, at, "atlas");
    const blankInactiveEnd = (at: string) => event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] }
    }, at, "atlas", "https://play.riftatlas.com/game");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-298", "SFD-219")
    }, "2026-06-05T20:00:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "6", "7", "OGN-298", "SFD-219", "2026-06-05T20:10:00.000Z"));
    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("UNL-215", "OGN-295")
    }, "2026-06-05T20:10:04.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "6", "7", "UNL-215", "OGN-295", "2026-06-05T20:21:00.000Z"));
    await coordinator.handleEvent(blankInactiveEnd("2026-06-05T20:21:02.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-05T20:21:05.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(3, "7", "4", "SFD-218", "OGN-290", "2026-06-05T20:31:00.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "4"),
      ...battlefields("SFD-218", "OGN-290")
    }, "2026-06-05T20:31:06.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3"
    });
    expect(saved[0].games.map((game) => `${game.myPoints}-${game.oppPoints}`)).toEqual(["6-7", "6-7", "7-4"]);
  });

  it("keeps RiftAtlas BO3 together through disconnect suffixes and setup text in opponent fields", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      opponentName: "xypo321",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-193.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-228.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const blankInactive = (at: string) => event("match-snapshot", {
      active: false,
      reason: "mutation",
      format: "Auto",
      atlasResultKind: "",
      endText: "",
      configuredUsername: "BMU",
      myName: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] }
    }, at, "atlas");
    const confirmGame = (game: number, me: string, opp: string, mine: string, theirs: string) => ({
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefields(mine, theirs)
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("OGN-288", "UNL-214")
    }, "2026-05-28T21:07:57.295Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "4"),
      ...battlefields("OGN-288", "UNL-214")
    }, "2026-05-28T21:21:11.889Z", "atlas"));
    await coordinator.handleEvent(event("match-end", confirmGame(1, "6", "4", "OGN-288", "UNL-214"), "2026-05-28T21:21:16.020Z", "atlas"));
    await coordinator.handleEvent(blankInactive("2026-05-28T21:21:18.224Z"));
    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-05-28T21:21:19.128Z", "atlas"));

    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "xypo321Disconnected11s",
      score: score("6", "4"),
      ...battlefields("UNL-207", "SFD-220")
    }, "2026-05-28T21:30:26.430Z", "atlas"));

    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "6"),
      ...battlefields("UNL-207", "SFD-220")
    }, "2026-05-28T21:31:01.519Z", "atlas"));
    await coordinator.handleEvent(event("match-end", confirmGame(2, "6", "6", "UNL-207", "SFD-220"), "2026-05-28T21:31:47.792Z", "atlas"));
    await coordinator.handleEvent(blankInactive("2026-05-28T21:31:51.644Z"));
    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-05-28T21:31:52.619Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "32Auto-selected the last remaining",
      score: score("0", "0"),
      ...battlefields("OGN-289", "SFD-210")
    }, "2026-05-28T21:32:13.296Z", "atlas"));

    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "4"),
      ...battlefields("OGN-289", "SFD-210")
    }, "2026-05-28T21:41:10.016Z", "atlas"));
    await coordinator.handleEvent(event("match-end", confirmGame(3, "7", "4", "OGN-289", "SFD-210"), "2026-05-28T21:41:15.030Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "4"),
      ...battlefields("OGN-289", "SFD-210")
    }, "2026-05-28T21:41:21.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-0",
      opponentName: "xypo321"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Win", 6, 4],
      [2, "Incomplete", 6, 6],
      [3, "Win", 7, 4]
    ]);
  });

  it("does not roll a held RiftAtlas game one into a review when the same Rengar mirror continues", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "MindGames",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-183.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-183.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefieldImages = {
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-207.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-207.webp"
    };

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages
    }, "2026-06-07T14:29:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("4", "8"),
      ...battlefieldImages
    }, "2026-06-07T14:34:01.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner",
      score: score("4", "8"),
      ...battlefieldImages
    }, "2026-06-07T14:34:02.015Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages
    }, "2026-06-07T14:34:04.818Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "capture:event" && (item.payload as { kind?: string }).kind === "match-end")).toHaveLength(0);
  });

  it("guards the actual renderer draft event when Atlas root landing follows BO3 game one", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "TigerClaw18",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-183.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/SFD-249.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefieldImages = (me: string, opp: string) => ({
      myBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${me}.webp`,
      opponentBattlefieldImage: `https://assets.riftatlas-workers.com/riftbound/cards/original/${opp}.webp`
    });
    const confirmGame = (game: number, me: string, opp: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: game,
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefieldImages("SFD-207", "SFD-220")
    }, at, "atlas");
    const rootLanding = (at: string) => event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] },
      endText: "",
      atlasResultKind: ""
    }, at, "atlas", "https://play.riftatlas.com/");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages("SFD-207", "SFD-220")
    }, "2026-06-07T21:20:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "2"),
      ...battlefieldImages("SFD-207", "SFD-220")
    }, "2026-06-07T21:25:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "6", "2", "2026-06-07T21:25:10.000Z"));
    await coordinator.handleEvent(rootLanding("2026-06-07T21:25:12.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "capture-popup-decision",
        action: "hold",
        decision: "BO3_MATCH_NOT_COMPLETE",
        reasonCapturePopupSuppressed: "BO3_MATCH_NOT_COMPLETE"
      })
    }));

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages("UNL-215", "SFD-207")
    }, "2026-06-07T21:25:30.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5"),
      ...battlefieldImages("UNL-215", "SFD-207")
    }, "2026-06-07T21:35:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "7", "5", "2026-06-07T21:35:10.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(rootLanding("2026-06-07T21:35:12.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-0"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Win", 6, 2],
      [2, "Win", 7, 5]
    ]);
  });

  it("uses each Atlas board's Legends when the lobby keeps displaying the first opponent", async () => {
    const { coordinator, resolver, saved, sent } = coordinatorHarness();
    const names: Record<string, string> = {
      "VEN-194S": "Jayce", "RAD-143": "Mordekaiser", "SFD-195": "Irelia", "UNL-185": "Pyke"
    };
    resolver.resolveLegend.mockImplementation(async (code: string) => names[code] ?? "");
    const games = [
      { code: "VEN-194S", expected: "Jayce" },
      { code: "RAD-143", expected: "Mordekaiser" },
      { code: "", expected: "" }
    ];
    for (const [index, game] of games.entries()) {
      const time = (minute: number, second = 0) => new Date(Date.UTC(2026, 11, 1, 6 + index, minute, second)).toISOString();
      const board = {
        active: true, format: "Bo1", roomCode: `ROOM${index}`, myName: "BMU", opponentName: `Rival ${index}`,
        myChampionCode: "SFD-195", opponentChampionCode: game.code
      };
      await coordinator.handleEvent(event("match-start", { ...board, score: { me: "0", opp: "0" } }, time(0), "atlas"));
      await coordinator.handleEvent(event("match-snapshot", { ...board, score: { me: "8", opp: "5" } }, time(20), "atlas"));
      const lobby = {
        active: false, format: "Bo1", myChampion: "Pyke", myChampionCode: "UNL-185",
        myChampionImage: "https://example.com/UNL-185.webp", opponentChampion: "Jayce",
        opponentChampionCode: "VEN-194S", opponentChampionImage: "https://example.com/VEN-194S.webp"
      };
      const url = "https://play.riftatlas.com/";
      await coordinator.handleEvent(event("match-snapshot", { ...lobby, reason: "mutation" }, time(20, 1), "atlas", url));
      await coordinator.handleEvent(event("match-end", { ...lobby, reason: "inactive-debounce" }, time(20, 3), "atlas", url));
      expect(saved).toHaveLength(index + 1);
      expect(saved[0]).toMatchObject({ myChampion: "Irelia", opponentChampion: game.expected });
      expect(sent.filter(item => item.channel === "match:draft").at(-1)?.payload)
        .toMatchObject({ myChampion: "Irelia", opponentChampion: game.expected });
      expect(saved[0].games[0]).toMatchObject({ myPoints: 8, oppPoints: 5 });
    }
    await coordinator.waitForAllReplayFinalizations();
  });

  it("accepts a Legend first seen on the Atlas game result screen", async () => {
    const { coordinator, saved } = coordinatorHarness();
    await coordinator.handleEvent(event("match-start", {
      active: true, format: "Bo1", myName: "BMU", opponentName: "Rival", score: { me: "1", opp: "4" }
    }, "2026-12-01T12:00:00Z", "atlas"));
    await coordinator.handleEvent(atlasMatchComplete({
      format: "Bo1", opponentChampion: "Jayce", score: { me: "1", opp: "8" }
    }, "2026-12-01T12:10:00Z"));
    expect(saved[0]).toMatchObject({ opponentChampion: "Jayce" });
    await coordinator.waitForAllReplayFinalizations();
  });

  it("opens an Atlas BO1 review promptly when a single game exits to the root landing page", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Trollkien",
      myChampion: "Diana",
      opponentChampion: "Pyke",
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-205.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-214.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const rootLanding = event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] },
      endText: "",
      atlasResultKind: ""
    }, "2026-06-10T16:38:49.623Z", "atlas", "https://play.riftatlas.com/");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-10T16:30:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "7")
    }, "2026-06-10T16:38:30.352Z", "atlas"));
    await coordinator.handleEvent(rootLanding);

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo1",
      result: "Incomplete",
      opponentName: "Trollkien"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Incomplete", 7, 7]
    ]);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "match-draft-final-guard",
        channel: "match:draft",
        guardReason: "FINAL_GUARD_ATLAS_NO_BO3_EVIDENCE",
        emittedToRenderer: true
      })
    }));
  });

  it("releases a held Atlas BO1 confirm when a settled root snapshot follows without duplicating the game", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Theta",
      myChampion: "Diana",
      opponentChampion: "Pyke"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-10T18:05:31.639Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "7")
    }, "2026-06-10T18:21:15.564Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner",
      score: score("7", "7")
    }, "2026-06-10T18:25:43.187Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      active: false,
      reason: "mutation",
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] },
      endText: "",
      atlasResultKind: ""
    }, "2026-06-10T18:26:02.299Z", "atlas", "https://play.riftatlas.com/"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo1",
      opponentName: "Theta"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Incomplete", 7, 7]
    ]);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "match-draft-final-guard",
        channel: "match:draft",
        guardReason: "FINAL_GUARD_ATLAS_FINAL_LANDING_RELEASE",
        emittedToRenderer: true
      })
    }));
  });

  it("suppresses the delayed Atlas Match Complete echo after a BO3 review is already emitted", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Lucian",
      myChampion: "Master Yi, Wuju Bladesman",
      opponentChampion: "Fiora"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-12T13:57:49.350Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "6")
    }, "2026-06-12T14:05:53.395Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner",
      score: score("7", "6")
    }, "2026-06-12T14:06:00.774Z", "atlas"));

    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-12T14:06:06.013Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("6", "7")
    }, "2026-06-12T14:15:20.930Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: 2,
      endText: "Confirm Game 2 Winner",
      score: score("6", "7")
    }, "2026-06-12T14:16:17.020Z", "atlas"));

    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0")
    }, "2026-06-12T14:16:20.504Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("7", "5")
    }, "2026-06-12T14:25:28.399Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: 3,
      endText: "Confirm Game 3 Winner",
      score: score("7", "5")
    }, "2026-06-12T14:25:58.928Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("7", "5")
    }, "2026-06-12T14:26:28.409Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-1",
      opponentName: "Lucian"
    });

    await coordinator.handleEvent(event("match-end", {
      ...base,
      opponentName: "LucianDisconnected17s",
      reason: "result-text-detected",
      atlasResultKind: "match-terminal",
      endText: "Match Complete",
      score: score("7", "5")
    }, "2026-06-12T14:26:38.409Z", "atlas"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(false);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "atlas-finalized-result-echo-ignored",
        atlasResultKind: "match-terminal",
        endText: "Match Complete"
      })
    }));
  });

  it("releases an incomplete RiftAtlas BO3 review quickly when the user exits to the landing page", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Fieric",
      myChampion: "Pyke",
      opponentChampion: "Vex"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefields = (me: string, opp: string) => ({
      myBattlefield: me,
      opponentBattlefield: opp
    });
    const rootLanding = (at: string) => event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] },
      endText: "",
      atlasResultKind: ""
    }, at, "atlas", "https://play.riftatlas.com/");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("Emperor's Dais", "Void Gate")
    }, "2026-06-07T21:26:08.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("3", "2"),
      ...battlefields("Emperor's Dais", "Void Gate")
    }, "2026-06-07T21:31:15.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner",
      score: score("3", "2"),
      ...battlefields("Emperor's Dais", "Void Gate")
    }, "2026-06-07T21:31:16.782Z", "atlas"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefields("The Arena's Greatest", "Ripper's Bay")
    }, "2026-06-07T21:31:19.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      score: score("4", "5"),
      ...battlefields("The Arena's Greatest", "Ripper's Bay")
    }, "2026-06-07T21:39:00.000Z", "atlas"));
    await coordinator.handleEvent(rootLanding("2026-06-07T21:40:13.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Incomplete",
      score: "1-1",
      opponentName: "Fieric"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Win", 3, 2],
      [2, "Loss", 4, 5]
    ]);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        reason: "match-draft-final-guard",
        channel: "match:draft",
        callSite: "atlas-final-landing",
        guardReason: "FINAL_GUARD_ATLAS_FINAL_LANDING_RELEASE",
        emittedToRenderer: true
      })
    }));
  });

  it("keeps Atlas BO3 sideboarding after a tied game two from emitting a renderer draft until game three", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "Explos1on",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-183.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/SFD-246.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefieldImages = {
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/OGN-290.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-218.webp"
    };
    const confirmGame = (game: number, me: string, opp: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: game,
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefieldImages
    }, at, "atlas");
    const sideboard = (at: string) => event("match-snapshot", {
      ...base,
      score: score("0", "0"),
      atlasSideboarding: true,
      rows: [
        { text: "Both sideboards are locked. Each player should now choose one unused battlefield." },
        { text: "Locked in sideboarding." }
      ],
      ...battlefieldImages
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", { ...base, score: score("0", "0"), ...battlefieldImages }, "2026-06-07T22:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", { ...base, score: score("7", "5"), ...battlefieldImages }, "2026-06-07T22:06:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "7", "5", "2026-06-07T22:06:05.000Z"));
    await coordinator.handleEvent(sideboard("2026-06-07T22:06:10.000Z"));
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", { ...base, score: score("0", "0"), ...battlefieldImages }, "2026-06-07T22:07:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", { ...base, score: score("4", "8"), ...battlefieldImages }, "2026-06-07T22:14:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(2, "4", "8", "2026-06-07T22:14:05.000Z"));
    await coordinator.handleEvent(sideboard("2026-06-07T22:14:10.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", { ...base, score: score("0", "0"), ...battlefieldImages }, "2026-06-07T22:15:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", { ...base, score: score("8", "6"), ...battlefieldImages }, "2026-06-07T22:22:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(3, "8", "6", "2026-06-07T22:22:05.000Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      score: score("8", "6"),
      ...battlefieldImages
    }, "2026-06-07T22:22:10.000Z"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-1"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Win", 7, 5],
      [2, "Loss", 4, 8],
      [3, "Win", 8, 6]
    ]);
  });

  it("keeps a noisy RiftAtlas BO3 together when Atlas reports scores as opponent names", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      myChampion: "",
      opponentChampion: ""
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefieldImages = {
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-210.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/UNL-215.webp"
    };
    const activeEvent = (
      kind: CaptureEvent["kind"],
      opponentName: string,
      me: string,
      opp: string,
      at: string
    ) => event(kind, {
      ...base,
      opponentName,
      score: score(me, opp),
      ...battlefieldImages
    }, at, "atlas");
    const confirmGame = (
      game: number,
      opponentName: string,
      me: string,
      opp: string,
      at: string
    ) => event("match-end", {
      ...base,
      opponentName,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefieldImages
    }, at, "atlas");

    await coordinator.handleEvent(activeEvent("match-start", "0/0", "0", "0", "2026-06-07T15:52:22.732Z"));
    await coordinator.handleEvent(activeEvent("match-snapshot", "6/7", "5", "6", "2026-06-07T15:59:17.000Z"));
    await coordinator.handleEvent(confirmGame(1, "6/7", "5", "6", "2026-06-07T15:59:18.362Z"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(activeEvent("match-start", "0/0", "0", "0", "2026-06-07T15:59:22.898Z"));
    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(activeEvent("match-snapshot", "1/4", "7", "5", "2026-06-07T16:07:09.000Z"));
    await coordinator.handleEvent(confirmGame(2, "1/4", "7", "5", "2026-06-07T16:07:10.559Z"));
    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(activeEvent("match-start", "0/0", "0", "0", "2026-06-07T16:07:15.657Z"));
    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(activeEvent("match-snapshot", "1/6", "8", "4", "2026-06-07T16:14:02.233Z"));
    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] }
    }, "2026-06-07T16:14:11.879Z", "atlas", "https://play.riftatlas.com/"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Win",
      score: "2-1"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Loss", 5, 6],
      [2, "Win", 7, 5],
      [3, "Win", 8, 4]
    ]);
  });

  it("does not open an Atlas review for same-room clock-prefixed setup labels", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const roomCode = "ELNHM";
    const base = {
      active: true,
      roomCode,
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      myChampion: "Akali",
      opponentChampion: "Irelia"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });

    await coordinator.handleEvent(event("match-start", {
      ...base,
      opponentName: "waffles",
      rows: [{ text: "BMU mulliganed 1 card" }],
      score: score("0", "0")
    }, "2026-07-22T09:22:30.000Z", "atlas"));

    const opponentSequence = [
      ["22Locked in a", "2026-07-22T09:22:32.000Z"],
      ["22Must", "2026-07-22T09:22:34.000Z"],
      ["22Chose waffles to take the first", "2026-07-22T09:22:36.000Z"],
      ["10Wins initiative (11 vs 1) and decides who plays first", "2026-07-22T09:22:38.000Z"],
      ["waffles", "2026-07-22T09:22:40.518Z"]
    ] as const;
    for (const [opponentName, capturedAt] of opponentSequence) {
      await coordinator.handleEvent(event("match-snapshot", {
        ...base,
        opponentName,
        score: score("0", "0")
      }, capturedAt, "atlas"));
    }

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-snapshot", {
      ...base,
      opponentName: "waffles",
      score: score("7", "5")
    }, "2026-07-22T09:35:00.000Z", "atlas"));
    await coordinator.handleEvent(atlasMatchComplete({
      ...base,
      opponentName: "waffles",
      score: score("7", "5")
    }, "2026-07-22T09:35:05.000Z"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      capturedAt: "2026-07-22T09:22:30.000Z",
      opponentName: "waffles",
      result: "Win"
    });
    expect(saved[0].rawEvidence.map((item) => item.payload.opponentName)).toEqual(expect.arrayContaining([
      "waffles",
      "22Locked in a",
      "22Must",
      "22Chose waffles to take the first",
      "10Wins initiative (11 vs 1) and decides who plays first"
    ]));
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
  });

  it("reviews a meaningful Atlas game before a real replacement opponent reuses the room", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const roomCode = "REUSED";
    const first = {
      active: true,
      roomCode,
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "First Rival",
      myChampion: "Akali",
      opponentChampion: "Kennen"
    };

    await coordinator.handleEvent(event("match-start", {
      ...first,
      score: { me: "0", opp: "0", source: "atlas-score-track" }
    }, "2026-07-22T10:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...first,
      score: { me: "4", opp: "2", source: "atlas-score-track" }
    }, "2026-07-22T10:04:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-start", {
      ...first,
      opponentName: "Replacement Rival",
      opponentChampion: "Irelia",
      score: { me: "0", opp: "0", source: "atlas-score-track" }
    }, "2026-07-22T10:05:00.000Z", "atlas"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ opponentName: "First Rival", score: "1-0" });
    expect(saved[0].games[0]).toMatchObject({ myPoints: 4, oppPoints: 2 });
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
  });

  it("keeps an incomplete Atlas BO3 for review before a different opponent starts", async () => {
    const { coordinator, saved, sent, diagnostics } = coordinatorHarness();
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const firstMatch = {
      active: true,
      format: "Bo3",
      myName: "BMU",
      configuredUsername: "BMU",
      roomCode: "FIRSTROOM",
      opponentName: "First Rival",
      myChampion: "Akali",
      opponentChampion: "Kennen"
    };

    await coordinator.handleEvent(event("match-start", {
      ...firstMatch,
      score: score("0", "0")
    }, "2026-07-21T11:00:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-snapshot", {
      ...firstMatch,
      score: score("7", "5")
    }, "2026-07-21T11:10:00.000Z", "atlas"));
    await coordinator.handleEvent(event("match-end", {
      ...firstMatch,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3Queue: true,
      atlasBo3GameNumber: 1,
      endText: "Confirm Game 1 Winner",
      score: score("7", "5")
    }, "2026-07-21T11:10:05.000Z", "atlas"));

    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(event("match-start", {
      active: true,
      format: "Bo1",
      myName: "BMU",
      configuredUsername: "BMU",
      roomCode: "SECONDROOM",
      opponentName: "Second Rival",
      myChampion: "Mel",
      opponentChampion: "Irelia",
      score: score("0", "0")
    }, "2026-07-21T11:12:30.000Z", "atlas"));

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Incomplete",
      score: "1-0",
      opponentName: "First Rival"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Win", 7, 5]
    ]);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(coordinator.hasActiveCaptureSession("atlas")).toBe(true);
    expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "debug",
      payload: expect.objectContaining({
        callSite: "rollover-before-new-session",
        guardReason: "FINAL_GUARD_ATLAS_AUTHORITATIVE_ROLLOVER",
        emittedToRenderer: true
      })
    }));
  });

  it("finalizes RiftAtlas game two as one Bo3 when the second confirm is followed by a real match exit", async () => {
    const { coordinator, saved, sent } = coordinatorHarness();
    const base = {
      active: true,
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "MindGames",
      myChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-183.webp",
      opponentChampionImage: "https://assets.riftatlas-workers.com/riftbound/cards/small-v2/UNL-183.webp"
    };
    const score = (me: string, opp: string) => ({
      me,
      opp,
      source: "atlas-score-track",
      raw: [`me:active:${me}:Set your score to ${me}`, `unknown:active:${opp}:${opp}`]
    });
    const battlefieldImages = {
      myBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-207.webp",
      opponentBattlefieldImage: "https://assets.riftatlas-workers.com/riftbound/cards/original/SFD-207.webp"
    };
    const confirmGame = (game: number, me: string, opp: string, at: string) => event("match-end", {
      ...base,
      reason: "result-text-detected",
      atlasResultKind: "game-result",
      atlasBo3GameNumber: game,
      endText: `Confirm Game ${game} Winner`,
      score: score(me, opp),
      ...battlefieldImages
    }, at, "atlas");

    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages
    }, "2026-06-07T14:29:00.000Z", "atlas"));
    await coordinator.handleEvent(confirmGame(1, "4", "8", "2026-06-07T14:34:02.015Z"));
    await coordinator.handleEvent(event("match-start", {
      ...base,
      score: score("0", "0"),
      ...battlefieldImages
    }, "2026-06-07T14:34:04.818Z", "atlas"));

    expect(saved).toHaveLength(0);

    await coordinator.handleEvent(confirmGame(2, "5", "8", "2026-06-07T14:46:02.015Z"));

    expect(saved).toHaveLength(0);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(0);

    await coordinator.handleEvent(event("match-end", {
      active: false,
      reason: "inactive-debounce",
      format: "Auto",
      myName: "BMU",
      configuredUsername: "BMU",
      opponentName: "",
      score: { me: "", opp: "", source: "none", raw: [] }
    }, "2026-06-07T14:46:07.923Z", "atlas", "https://play.riftatlas.com/"));

    expect(saved).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "match:draft")).toHaveLength(1);
    expect(sent.filter((item) => item.channel === "capture:event" && (item.payload as { kind?: string }).kind === "match-end")).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      platform: "atlas",
      format: "Bo3",
      result: "Loss",
      score: "0-2",
      opponentName: "MindGames"
    });
    expect(saved[0].games.map((game) => [game.gameNumber, game.result, game.myPoints, game.oppPoints])).toEqual([
      [1, "Loss", 4, 8],
      [2, "Loss", 5, 8]
    ]);
  });
});
