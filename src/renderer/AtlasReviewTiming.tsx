import { ArrowUpRight, Timer } from "lucide-react";
import type { AtlasGameBreakdown, BreakdownAnchor } from "../shared/atlasGameBreakdown";

function clockTime(ms: number) {
  if (ms > 0 && ms < 1000) return "<1s";
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

export function AtlasReviewTiming({ breakdown, onMoment }: {
  breakdown: AtlasGameBreakdown;
  onMoment: (anchor: BreakdownAnchor, label: string) => void;
}) {
  const timing = breakdown.timing;
  if (!timing) return <p className="review-timing-absent"><Timer size={15} aria-hidden="true" />Atlas clock times weren’t recorded for this game.</p>;
  const { totalsMs, turns, localFirst } = timing;
  const names = localFirst ? ["You", "Opponent"] : [0, 1].map(i =>
    breakdown.players[i] && breakdown.players[0] !== breakdown.players[1] ? breakdown.players[i] : `Player ${i + 1}`
  );
  const combined = totalsMs[0] + totalsMs[1];
  const timed = turns.reduce(([a, b], turn) => [a + turn.actionMs[0], b + turn.actionMs[1]], [0, 0]);
  const remainder = totalsMs.map((ms, side) => ms - timed[side]);
  const showRemainder = remainder.every(ms => ms >= 0) && remainder.some(ms => ms > 0);
  const longest = localFirst && turns.length > 1
    ? turns.reduce((best, turn) => turn.actionMs[0] > best.actionMs[0] ? turn : best)
    : undefined;
  const lastRecorded = timing.source === "last-recorded";
  return <section className="review-timing" aria-label="Atlas action time">
    <h4><Timer size={17} aria-hidden="true" />Time on the clock</h4>
    {timing.gameDurationMs !== undefined && <p><strong>Game duration {clockTime(timing.gameDurationMs)}</strong>
      {timing.beforePlayMs !== undefined && <span> · {clockTime(timing.beforePlayMs)} before play began</span>}</p>}
    <p>{lastRecorded ? "These were the last clock readings captured. " : ""}Atlas counts the time each player has to act, including responses on the other player’s turn.</p>
    <dl className="review-timing-totals">
      {totalsMs.map((time, side) => <div key={side} data-side={side}>
        <dt>{names[side]}</dt><dd>{clockTime(time)}</dd>
      </div>)}
    </dl>
    {combined > 0 && <div className="review-timing-bar" aria-hidden="true">
      <span style={{width: `${100 * totalsMs[0] / combined}%`}} /><span style={{width: `${100 * totalsMs[1] / combined}%`}} />
    </div>}
    {longest && longest.actionMs[0] > 0 && <button type="button" className="review-timing-longest"
      aria-label={`Show turn ${longest.turn}, your longest recorded action time, in the game log`}
      onClick={() => onMoment(longest, `Turn ${longest.turn} · ${clockTime(longest.actionMs[0])} on your clock`)}>
      <span>Most time you used in a recorded turn</span>
      <strong>Turn {longest.turn} · {clockTime(longest.actionMs[0])} <ArrowUpRight size={14} aria-hidden="true" /></strong>
    </button>}
    {turns.length ? <details className="review-timing-turns">
      <summary>Time per turn <span>({turns.length} {turns.length === 1 ? "recorded turn" : "recorded turns"})</span></summary>
      <p>Each row uses the clock readings at the start and end of that turn. Times are rounded to the nearest second.</p>
      <table>
        <thead><tr><th scope="col">Turn</th><th scope="col">Active player</th><th scope="col">{names[0]}</th><th scope="col">{names[1]}</th></tr></thead>
        <tbody>{turns.map(turn => <tr key={turn.turn}>
          <th scope="row"><button type="button" aria-label={`Show turn ${turn.turn} in the game log`}
            onClick={() => onMoment(turn, `Turn ${turn.turn} · action time`)}>
            {turn.turn} <ArrowUpRight size={12} aria-hidden="true" /></button></th>
          <td>{names[turn.activeSide]}</td><td>{clockTime(turn.actionMs[0])}</td><td>{clockTime(turn.actionMs[1])}</td>
        </tr>)}</tbody>
        {showRemainder && <tfoot><tr><th scope="row" colSpan={2}>Time outside recorded turns</th>
          <td>{clockTime(remainder[0])}</td><td>{clockTime(remainder[1])}</td>
        </tr></tfoot>}
      </table>
    </details> : <p>There are no complete turn timings in this capture.</p>}
  </section>;
}
