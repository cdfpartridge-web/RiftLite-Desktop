import { useMemo, useRef } from "react";
import { Columns3, ChevronDown, CornerDownRight } from "lucide-react";
import type { AtlasGameLogGame } from "../shared/atlasGameLog";
import type { BreakdownAnchor } from "../shared/atlasGameBreakdown";
import { compareAtlasOpenings, type ComparedOpening } from "../shared/atlasOpeningComparison";
import type { OverviewMatch } from "./AtlasReviewOverview";
import "./styles/atlas-opening-comparison.css";

interface Props {
  games: AtlasGameLogGame[];
  match?: OverviewMatch;
  onJump: (game: AtlasGameLogGame, anchor: BreakdownAnchor, label: string) => void;
}

export function AtlasOpeningComparison({ games, match, onJump }: Props) {
  const columns = useMemo(() => compareAtlasOpenings(games, match), [games, match]);
  const disclosure = useRef<HTMLDetailsElement>(null);
  if (!columns.length) return null;
  const recorded = columns.filter(col => !col.missing);

  function fact(column: ComparedOpening, value: ComparedOpening["starter"], label: string) {
    if (!value) return <span className="opening-unknown">Not recorded</span>;
    const entry = value.entry;
    const anchor = entry ? {logId: entry.id, turn: entry.turn, at: entry.at}
      : value.turnContext ? {turn: value.turnContext} : undefined;
    const game = column.game;
    if (!game || !anchor) return <span>{value.text}</span>;
    const destination = entry ? "Open game log" : "Open turn " + value.turnContext;
    return <button type="button" className="opening-log-link" title={destination}
      aria-label={`Game ${column.number}, ${label}, ${value.text}. ${destination}`}
      onClick={() => {
        const details = disclosure.current;
        if (details) {
          details.open = false;
          details.querySelector("summary")?.focus({preventScroll: true});
        }
        onJump(game, anchor, "Game " + column.number + " · " + label);
      }}>
      {value.text}<CornerDownRight size={12} aria-hidden="true" />
    </button>;
  }
  return <details className="atlas-opening-comparison" ref={disclosure} data-games={columns.length}>
    <summary><Columns3 size={16} aria-hidden="true" /><strong>Compare openings</strong>
      <span className="opening-range">Turns 1–2 and first points</span><span className="opening-scroll-hint">Scroll across for more games</span><ChevronDown size={15} aria-hidden="true" /></summary>
    <div className="opening-table-scroll" role="region" aria-label="Opening comparison by game" tabIndex={0}>
      <table>
        <thead><tr><th scope="col">Opening</th>{columns.map(col => <th scope="col" key={col.number}>Game {col.number}
          {col.result && <small>{col.result}</small>}</th>)}</tr></thead>
        <tbody>
          <tr><th scope="row">Went first</th>{columns.map(col => col.missing
            ? <td key={col.number} rowSpan={5} className="opening-missing">{col.missing}</td>
            : <td key={col.number}>{fact(col, col.starter, "Starting player")}</td>)}</tr>
          <tr><th scope="row">Cards you kept</th>{recorded.map(col =>
            <td key={col.number}>{fact(col, col.kept, "Your mulligan")}</td>)}</tr>
          {([0, 1] as const).map(i => <tr key={i}><th scope="row">Turn {i + 1}</th>
            {recorded.map(col => <td key={col.number}>
              <div className="opening-cell-pair"><small>{col.turns[i].movedOnly ? "First card move" : "First card play"}</small>{fact(col, col.turns[i].play, "Turn " + (i + 1) + " card action")}</div>
              <div className="opening-cell-pair"><small>First spend</small>{fact(col, col.turns[i].spend, "Turn " + (i + 1) + " spend")}</div>
            </td>)}</tr>)}
          <tr><th scope="row">First recorded points</th>{recorded.map(col => <td key={col.number}>
            {col.firstPoints.map(({player, fact: point}, side) => <div className="opening-cell-pair" key={side}>
              <small>{player}</small>{fact(col, point, player + "’s first recorded point")}
            </div>)}
          </td>)}</tr>
        </tbody>
      </table>
    </div>
  </details>;
}

