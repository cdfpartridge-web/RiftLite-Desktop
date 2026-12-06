import type { AtlasAuthoritativeMatchSignal } from "./atlasAuthoritativeMatch.js";
import type { CaptureEvent } from "./types.js";

/** A server decision can arrive just before Atlas tears down the game page. */
export function atlasGameResultCaptureEvent(
  state: AtlasAuthoritativeMatchSignal,
  capturedAt: string
): CaptureEvent | null {
  const games = state.completedGames;
  if (state.format !== "Bo3" || !state.seriesId || !state.gameNumber || !games?.length) return null;
  const resultKey = games.map(game =>
    [game.gameNumber, game.result, game.myPoints, game.opponentPoints].join(".")
  ).join("/");
  return {
    id: `atlas-results:${state.roomCode}:${state.gameHistoryStartedAt ?? ""}:${resultKey}`,
    platform: "atlas", kind: "match-update", capturedAt, url: "https://play.riftatlas.com/game",
    payload: {
      reason: "atlas-confirmed-game-result",
      roomCode: state.roomCode, format: state.format, atlasSeriesId: state.seriesId,
      atlasGameInstanceId: state.gameInstanceId, atlasHistoryGameNumber: state.gameNumber,
      atlasHistoryStartedAt: state.gameHistoryStartedAt, atlasCompletedGames: games,
      myName: state.myName, opponentName: state.opponentName, score: state.score
    }
  };
}
