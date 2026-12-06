import { useId } from "react";
import { ArrowRight, ChartNoAxesColumnIncreasing } from "lucide-react";
import { ReviewLegendPortrait } from "./ReviewLegendPortrait";

export function AtlasReviewBreakdownButton({ myChampion, opponentChampion, gameNumber, disabled, onOpen }: {
  myChampion: string;
  opponentChampion: string;
  gameNumber?: number;
  disabled: boolean;
  onOpen: () => void;
}) {
  const titleId = useId();
  const contextId = useId();
  const detailId = useId();
  const mine = myChampion.split(",")[0].trim();
  const theirs = opponentChampion.split(",")[0].trim();
  const context = [gameNumber && `Game ${gameNumber}`, mine && theirs && `${mine} vs ${theirs}`].filter(Boolean).join(" · ");
  return <button type="button" className="review-breakdown-button" disabled={disabled} onClick={onOpen}
    aria-haspopup="dialog" aria-labelledby={titleId} aria-describedby={context ? `${contextId} ${detailId}` : detailId}>
    <span className="review-breakdown-art" aria-hidden="true">
      <ReviewLegendPortrait name={myChampion} />
      <ReviewLegendPortrait name={opponentChampion} />
      <ChartNoAxesColumnIncreasing size={28} />
    </span>
    <span className="review-breakdown-copy">
      {context && <span id={contextId} className="review-breakdown-context">{context}</span>}
      <strong id={titleId}>View game breakdown</strong>
      <span id={detailId} className="review-breakdown-detail">Revisit the turns where the score changed and see what led up to them.</span>
    </span>
    <ArrowRight className="review-breakdown-arrow" size={19} aria-hidden="true" />
  </button>;
}
