import { useId, useMemo, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, Coins, Flag, Layers, MapPin, Swords, TrendingUp } from "lucide-react";
import type { AtlasGameBreakdown, BreakdownAnchor } from "../shared/atlasGameBreakdown";
import { atlasReviewHighlights, type AtlasReviewHighlight } from "../shared/atlasReviewHighlights";
import { ReviewCardThumbnail } from "./ReviewCardThumbnail";
import { ReviewLegendPortrait } from "./ReviewLegendPortrait";
import { AtlasReviewTiming } from "./AtlasReviewTiming";
import type { MatchDraft, MatchGame } from "../shared/types";
import "./styles/atlas-review-overview.css";

export type OverviewMatch = Pick<MatchDraft, "games" | "myChampion" | "opponentChampion" | "myName" | "opponentName">;
type Moment = (anchor: BreakdownAnchor, label: string) => void;

function Player({ name, side, label }: { name: string; side: number; label: string }) {
  const [champion, variant] = name.split(/, (.+)/);
  return <div className="review-score-player" data-side={side}>
    <ReviewLegendPortrait name={name} />
    <div className="review-score-player-name"><small>{label}</small><strong>{champion}</strong>{variant && <span>{variant}</span>}</div>
  </div>;
}

export function ReviewScoreboard({ breakdown, gameNumber, match }: {
  breakdown: AtlasGameBreakdown; gameNumber: number; match?: OverviewMatch;
}) {
  const saved: MatchGame | undefined = match?.games?.find(game => game.gameNumber === gameNumber);
  const hasSavedScore = saved && Number.isFinite(saved.myPoints) && Number.isFinite(saved.oppPoints);
  const score = hasSavedScore ? [saved.myPoints!, saved.oppPoints!] : breakdown.scores.at(-1)?.values;
  const names = hasSavedScore && match
    ? [match.myChampion || match.myName || "You", match.opponentChampion || match.opponentName || "Opponent"]
    : breakdown.players;
  const result = saved && saved.result !== "Incomplete" ? saved.result : undefined;
  return <div className="breakdown-scoreboard" role="group" aria-label={`Game ${gameNumber} scoreboard`}>
    <Player name={names[0] || "Player 1"} side={0} label={hasSavedScore ? "You" : "Player 1"} />
    <div className="review-score-result">
      <span>Game {gameNumber}{result && <> · <em data-result={result}>{result}</em></>}</span>
      {score ? <strong aria-label={`${names[0]} ${score[0]}, ${names[1]} ${score[1]}`}>{score[0]}<i>–</i>{score[1]}</strong> : <strong className="review-score-vs">vs</strong>}
      {score && <small>{hasSavedScore ? "Recorded result" : "Last recorded score"}</small>}
    </div>
    <Player name={names[1] || "Player 2"} side={1} label={hasSavedScore ? "Opponent" : "Player 2"} />
  </div>;
}

const subjects = {
  score: { Icon: TrendingUp, label: "Score swing" },
  decision: { Icon: Flag, label: "Your decision" },
  hand: { Icon: Layers, label: "Time in hand" },
  exchange: { Icon: Swords, label: "Spell exchange" },
  runes: { Icon: Coins, label: "Runes" },
};

function HighlightCard({ highlight, onMoment }: { highlight: AtlasReviewHighlight; onMoment: Moment }) {
  const descriptionId = useId();
  const { kind, title, detail, question, anchor, scoreChange, turnRange, cardNames } = highlight;
  const { Icon, label } = subjects[kind];
  return <button type="button" className="breakdown-highlight" data-kind={kind}
    aria-label={`Show ${title}${anchor.turn ? `, turn ${anchor.turn}` : ""} in game log`}
    aria-describedby={descriptionId}
    onClick={() => onMoment(anchor, title)}>
    <span className="review-highlight-meta"><Icon size={16} aria-hidden="true" />{label}
      {anchor.turn != null && <span>{anchor.turn ? `Turn ${anchor.turn}` : "Setup"}</span>}
    </span>
    {scoreChange && <span className="review-score-shift" aria-hidden="true">
      <span>{scoreChange.before.join("–")}</span><ArrowRight size={19} /><strong>{scoreChange.after.join("–")}</strong>
    </span>}
    {!!cardNames?.length && <span className="review-highlight-art" aria-hidden="true">
      {cardNames.slice(0, 3).map(name => <ReviewCardThumbnail name={name} key={name} className="review-highlight-thumb" />)}
    </span>}
    <strong className="review-highlight-title">{title}</strong>
    {turnRange && <span className="review-hand-range" aria-hidden="true"><span>{turnRange.from ? `T${turnRange.from}` : "Setup"}</span>
      <i /><span>T{turnRange.to}</span></span>}
    <span className="review-highlight-detail" id={descriptionId}>{detail}</span>
    {question && <span className="review-highlight-question">{question}</span>}
    <span className="review-highlight-action">View moment <ArrowUpRight size={14} aria-hidden="true" /></span>
  </button>;
}

export function ReviewOverview({ breakdown, onMoment, chart }: {
  breakdown: AtlasGameBreakdown; onMoment: Moment; chart: ReactNode;
}) {
  const highlights = useMemo(() => atlasReviewHighlights(breakdown), [breakdown]);
  const [first, ...rest] = highlights;
  return <div className="review-overview">
    <section className="review-overview-moments" aria-label="Moments to revisit">
    <h4>Moments to revisit</h4>
    <div className="review-overview-lead" data-pair={!!(first && breakdown.scores.length)}>
      {first && <HighlightCard highlight={first} onMoment={onMoment} />}
      {breakdown.scores.length > 0 && <div className="review-chart-card"><h4>Score by turn</h4>{chart}</div>}
    </div>
    {rest.length > 0 && <div className="review-overview-more">
      {rest.map(item => <HighlightCard key={item.kind} highlight={item} onMoment={onMoment} />)}
    </div>}
    {!first && <p className="review-sparse"><MapPin size={17} aria-hidden="true" />This capture has too little detail to pick out a specific play.</p>}
    </section>
    <AtlasReviewTiming breakdown={breakdown} onMoment={onMoment} />
    <BattlefieldPoints breakdown={breakdown} onMoment={onMoment} />
  </div>;
}

type Point = AtlasGameBreakdown["points"][number];
type BattlefieldScore = { name: string; sides: [Point[], Point[]] };
const sumPoints = (events: Point[]) => events.reduce((sum, event) => sum + event.amount, 0);

export function BattlefieldPoints({ breakdown, onMoment }: { breakdown: AtlasGameBreakdown; onMoment: Moment }) {
  const fields = new Map<string, BattlefieldScore>();
  const unnamed: BattlefieldScore = { name: "Battlefield unrecorded", sides: [[], []] };
  for (const play of breakdown.points) {
    if (play.amount <= 0 || play.kind === "adjustment") continue;
    const name = play.battlefield?.trim();
    if (!name) { unnamed.sides[play.side].push(play); continue; }
    const field: BattlefieldScore = fields.get(name) ?? { name, sides: [[], []] };
    field.sides[play.side].push(play);
    fields.set(name, field);
  }
  if (!fields.size) return null;
  const totalFor = (field: BattlefieldScore) => sumPoints(field.sides[0]) + sumPoints(field.sides[1]);
  const ranked = [...fields.values()].sort((a, b) => totalFor(b) - totalFor(a));
  if (totalFor(unnamed)) ranked.push(unnamed);
  const max = ranked.reduce((largest, field) => Math.max(largest, ...field.sides.map(sumPoints)), 1);
  const players = breakdown.players.map((name, side) => breakdown.players[0] === breakdown.players[1] ? `${name} · Player ${side + 1}` : name);
  function row(field: BattlefieldScore) {
    return <div className="review-field-row" key={field.name} data-unnamed={field === unnamed || undefined}>
      <span>{field.name}</span>
      {field.sides.map((plays, side) => {
        const amount = sumPoints(plays);
        const mark = plays.at(-1);
        const label = `${players[side]} · ${amount} recorded ${amount === 1 ? "point" : "points"} · ${field.name}`;
        const bar = <><i aria-hidden="true"><span style={{width:`${100 * amount / max}%`}} /></i><b>{amount}</b></>;
        return mark && (mark.logId || mark.at != null || mark.turn != null)
          ? <button type="button" className="review-field-total" data-side={side} key={side} aria-label={`Show last scoring play: ${label}`}
            onClick={() => onMoment(mark, label)}>{bar}</button>
          : <span className="review-field-total" data-side={side} key={side} aria-label={label}>{bar}</span>;
      })}
    </div>;
  }
  return <section className="review-field-scoring" aria-label="Points by battlefield">
    <h4>Points by battlefield</h4>
    <div className="review-field-head"><span>Battlefield</span>{players.slice(0,2).map((player, i) => <span key={i}>{player}</span>)}</div>
    {ranked.slice(0, 4).map(row)}
    {ranked.length > 4 && <details><summary>{ranked.length - 4} more</summary>{ranked.slice(4).map(row)}</details>}
  </section>;
}
