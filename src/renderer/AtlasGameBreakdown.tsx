import { useState, type ReactNode } from "react";
import { ArrowUpRight, ChartNoAxesCombined, Coins, Flag, Layers, PanelsTopLeft, Swords } from "lucide-react";
import type { AtlasGameBreakdown, BreakdownAnchor } from "../shared/atlasGameBreakdown";
import "./styles/atlas-game-breakdown.css";
import { BattlefieldPoints, ReviewOverview, ReviewScoreboard, type OverviewMatch } from "./AtlasReviewOverview";
import "./styles/atlas-breakdown-detail-visuals.css";
import { ReviewCardThumbnail } from "./ReviewCardThumbnail";
import { AtlasDecisionPracticeDialog } from "./AtlasDecisionPracticeDialog";
import { SavePracticeMoment } from "./SavePracticeMoment";
import type { PracticeMoment, PracticeSource } from "./savedPracticeMoments";

type Moment = (anchor: BreakdownAnchor, label: string) => void;
type ReviewSection = "Overview" | "Score" | "Hand" | "Spells" | "Runes" | "Decisions";
type Score = AtlasGameBreakdown["scores"][number];
type Hand = AtlasGameBreakdown["hand"][number];
type Resource = AtlasGameBreakdown["resources"][number];

const sections = [
  { label: "Overview", Icon: PanelsTopLeft },
  { label: "Score", Icon: ChartNoAxesCombined },
  { label: "Hand", Icon: Layers },
  { label: "Spells", Icon: Swords },
  { label: "Runes", Icon: Coins },
  { label: "Decisions", Icon: Flag },
] as const;
const number = (value: number) => value.toLocaleString("en-GB");
const turnLabel = (at: BreakdownAnchor) => (at.turn != null && at.turn > 0 ? `Turn ${at.turn}` : "Setup");
const hasAnchor = (item: BreakdownAnchor) => item.turn != null || item.at != null || !!item.logId;

function MomentLink({
  anchor,
  label,
  onMoment,
  children,
}: {
  anchor: BreakdownAnchor;
  label: string;
  onMoment: Moment;
  children?: ReactNode;
}) {
  if (!hasAnchor(anchor)) return <span className="breakdown-when">{children ?? "Time unavailable"}</span>;
  return (
    <button
      className="breakdown-moment"
      type="button"
      aria-label={`Show ${label} in game log`}
      onClick={() => onMoment(anchor, label)}
    >
      {children ?? (anchor.turn != null ? turnLabel(anchor) : "Show in log")} <ArrowUpRight size={13} aria-hidden />
    </button>
  );
}

function BoundedRows<T>({
  rows,
  rowKey,
  render,
  empty,
}: {
  rows: T[];
  rowKey: (row: T, i: number) => string;
  render: (row: T, i: number) => ReactNode;
  empty: string;
}) {
  const [limit, setLimit] = useState(10);
  if (!rows.length) return <p className="breakdown-empty">{empty}</p>;
  return (
    <>
      <ul className="breakdown-rows">
        {rows.slice(0, limit).map((item, i) => (
          <li key={rowKey(item, i)}>{render(item, i)}</li>
        ))}
      </ul>
      {rows.length > limit && (
        <button type="button" className="breakdown-more" onClick={() => setLimit((n) => n + 20)}>
          Show {Math.min(20, rows.length - limit)} more <span>({number(rows.length)} recorded)</span>
        </button>
      )}
    </>
  );
}

function Filter<T extends string>({
  label,
  choices,
  value,
  onChange,
}: {
  label: string;
  choices: readonly T[];
  value: T;
  onChange: (option: T) => void;
}) {
  return (
    <div className="breakdown-filters" role="group" aria-label={label}>
      {choices.map((option) => (
        <button key={option} type="button" aria-pressed={option === value} onClick={() => onChange(option)}>
          {option}
        </button>
      ))}
    </div>
  );
}

function scorePath(rows: Score[], side: 0 | 1, x: (turn: number) => number, y: (value: number) => number) {
  return rows
    .map((row, i) =>
      i && !row.gapBefore && row.turn === rows[i - 1].turn + 1
        ? `H ${x(row.turn)} V ${y(row.values[side])}`
        : `M ${x(row.turn)} ${y(row.values[side])}`,
    )
    .join(" ");
}

function ScoreChart({
  breakdown,
  onMoment,
  selectedTurn,
}: {
  breakdown: AtlasGameBreakdown;
  onMoment: Moment;
  selectedTurn?: number;
}) {
  const { scores, players, markers } = breakdown;
  if (!scores.length) return <p className="breakdown-empty">Atlas didn’t retain a score timeline for this game.</p>;
  const first = scores[0].turn,
    last = scores[scores.length - 1].turn;
  const max = scores.reduce((highest, row) => Math.max(highest, row.values[0], row.values[1]), 8);
  const summary = scores[scores.length - 1];
  const selected = scores.find((row) => row.turn === selectedTurn);
  const x = (turn: number) => (first === last ? 50 : ((turn - first) / (last - first)) * 100);
  const y = (score: number) => 98 - (score / max) * 93;
  const middle = Math.floor((first + last) / 2);
  const ticks = [...new Set([first, middle, last])];
  function selectScore(row: Score) {
    onMoment(row, `Turn ${row.turn} · ${row.values[0]}–${row.values[1]}`);
  }
  const markerTurns = new Map<number, typeof markers>();
  for (const marker of markers) {
    if (marker.turn == null || marker.turn < first || marker.turn > last) continue;
    const group = markerTurns.get(marker.turn) ?? [];
    group.push(marker);
    markerTurns.set(marker.turn, group);
  }
  // Log markers remain all accessible in Decisions, even when several fall on the same turn.
  return (
    <div className="breakdown-chart">
      <div className="breakdown-score-legend" aria-label="Last recorded score">
        {([0, 1] as const).map((side) => (
          <span key={side}>
            <i data-side={side} />
            {players[side]} <b>{summary.values[side]}</b>
          </span>
        ))}
      </div>
      <div className="breakdown-graph" aria-label="Score by Atlas turn">
        <div className="breakdown-yaxis" aria-hidden>
          {[max, Math.floor(max / 2), 0].map((t) => (
            <span key={t}>{t}</span>
          ))}
        </div>
        <div
          className="breakdown-plot"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("button")) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            if (!bounds.width) return;
            const turn = first + ((last - first) * (event.clientX - bounds.left)) / bounds.width;
            selectScore(
              scores.reduce((closest, row) => (Math.abs(closest.turn - turn) <= Math.abs(row.turn - turn) ? closest : row)),
            );
          }}
        >
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label={`Last recorded score by turn. ${players[0]} ${summary.values[0]}, ${players[1]} ${summary.values[1]} after turn ${last}.`}
          >
            {[0, Math.floor(max / 2), max].map((v) => (
              <line
                className="breakdown-gridline"
                key={v}
                x1="0"
                x2="100"
                y1={y(v)}
                y2={y(v)}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {scores.slice(1).map((point, i) => {
              const previous = scores[i];
              if (point.gapBefore || point.turn !== previous.turn + 1 || previous.values[0] === previous.values[1]) return null;
              const [a, b] = previous.values;
              return <rect key={point.turn} className="review-score-margin" data-side={a > b ? 0 : 1}
                x={x(previous.turn)} width={x(point.turn) - x(previous.turn)}
                y={y(Math.max(a,b))} height={Math.abs(y(a) - y(b))} />;
            })}
            {selected && (
              <line
                className="breakdown-focusline"
                x1={x(selected.turn)}
                x2={x(selected.turn)}
                y1="0"
                y2="100"
                vectorEffect="non-scaling-stroke"
              />
            )}
            {([0, 1] as const).map((side) => (
              <path
                key={side}
                className={`breakdown-score-line side-${side}`}
                d={scorePath(scores, side, x, y)}
                fill="none"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
          {scores.map((row) => (
            <span
              key={row.turn}
              aria-hidden
              className="breakdown-opposing-dot"
              style={{ left: `${x(row.turn)}%`, top: `${y(row.values[1])}%` }}
            />
          ))}
          {scores.map((p) => (
            <button
              type="button"
              className="breakdown-score-hit"
              key={p.turn}
              style={{ left: `${x(p.turn)}%`, top: `${y(p.values[0])}%` }}
              data-selected={p.turn === selectedTurn || undefined}
              title={`Turn ${p.turn} · ${players[0]} ${p.values[0]}, ${players[1]} ${p.values[1]}`}
              aria-label={`Show turn ${p.turn}, score ${p.values[0]} to ${p.values[1]}, in game log`}
              onClick={() => selectScore(p)}
            >
              <span aria-hidden />
            </button>
          ))}
        </div>
        <div className="breakdown-xaxis" aria-hidden>
          {ticks.map((t) => (
            <span key={t} style={{ left: `${x(t)}%` }}>
              T{t}
            </span>
          ))}
        </div>
        {markerTurns.size > 0 && (
          <div className="breakdown-pins" aria-label="Decisions on the score timeline">
            {[...markerTurns].map(([turn, items]) => (
              <button
                type="button"
                key={turn}
                style={{ left: `${x(turn)}%` }}
                title={items.map((m) => m.label).join(" · ")}
                aria-label={`Show decision on turn ${turn}: ${items[0].label}`}
                onClick={() => onMoment(items[0], items[0].label)}
              >
                <Flag size={13} aria-hidden />
                {items.length > 1 ? items.length : ""}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="breakdown-caption">
        Last recorded score on each Atlas turn{markerTurns.size ? " · Flags mark your decisions" : ""}
      </p>
    </div>
  );
}

function ScoreEvents({ breakdown, onMoment }: { breakdown: AtlasGameBreakdown; onMoment: Moment }) {
  return (
    <>
      <h4>Scoring plays</h4>
      <BoundedRows
        rows={breakdown.points}
        rowKey={(_, i) => String(i)}
        empty="No individual score changes were retained."
        render={(p) => (
          <>
            <div>
              <strong>
                {p.kind === "conquer"
                  ? "Conquer"
                  : p.kind === "hold"
                    ? "Hold"
                    : p.kind === "adjustment"
                      ? "Score adjustment"
                      : "Score change"}
                {p.battlefield ? ` · ${p.battlefield}` : ""}
              </strong>
              <small>
                {breakdown.players[p.side]} · {p.amount > 0 ? "+" : ""}
                {p.amount} {Math.abs(p.amount) === 1 ? "point" : "points"}
              </small>
            </div>
            <MomentLink anchor={p} label={`${breakdown.players[p.side]} score change`} onMoment={onMoment} />
          </>
        )}
      />
    </>
  );
}

const handFilters = ["All cards", "Opening hand", "Played", "Still in hand"] as const;
const openings = {
  kept: "Opening hand · kept",
  returned: "Mulligan · returned",
  replacement: "Mulligan · replacement",
  dealt: "Opening hand · dealt",
};
const openingGroups = [
  { type: "kept", label: "Kept" },
  { type: "returned", label: "Sent back" },
  { type: "replacement", label: "Mulligan replacements" },
  { type: "dealt", label: "Dealt · keep unconfirmed" },
] as const;

function cardOutcome(card: Hand) {
  if (card.opening === "returned" && card.outcome === "returned") return "Returned in mulligan";
  return card.outcome.charAt(0).toUpperCase() + card.outcome.slice(1);
}

function OpeningHand({ cards, onMoment }: { cards: Hand[]; onMoment: Moment }) {
  if (!cards.length) return <p className="breakdown-empty">No matching opening-hand cards were recorded.</p>;
  return (
    <div className="breakdown-opening">
      {openingGroups.map(group => {
        const members = cards.filter(card => card.opening === group.type);
        if (!members.length) return null;
        return <section className="breakdown-opening-group" data-opening={group.type} key={group.type}>
          <h5>{group.label} <span>{members.length}</span></h5>
          <ul>
            {members.map(card => <li key={card.id}>
              <ReviewCardThumbnail name={card.name} className="breakdown-opening-thumbnail" />
              <strong>{card.name}</strong>
              <span>{cardOutcome(card)}{card.exited?.turn ? ` · T${card.exited.turn}` : ""}</span>
              <div className="breakdown-hand-anchors">
                {hasAnchor(card.entered) && <MomentLink anchor={card.entered} label={`${card.name} entered hand`} onMoment={onMoment}>Into hand</MomentLink>}
                {card.exited && hasAnchor(card.exited) && <MomentLink anchor={card.exited} label={`${card.name} ${card.outcome}`} onMoment={onMoment}>
                  {card.outcome === "last seen" ? "Last seen" : card.outcome === "still in hand" ? "At finish" : "View exit"}
                </MomentLink>}
              </div>
            </li>)}
          </ul>
        </section>;
      })}
    </div>
  );
}

export function HandView({ breakdown, onMoment }: { breakdown: AtlasGameBreakdown; onMoment: Moment }) {
  const [filter, setFilter] = useState<(typeof handFilters)[number]>(
    breakdown.hand.some((card) => card.opening) ? "Opening hand" : "All cards",
  );
  const [query, setQuery] = useState("");
  const [longestFirst, setLongestFirst] = useState(false);
  const rows = breakdown.hand.filter(
    (item) =>
      (filter === "All cards" ||
        (filter === "Opening hand" && item.opening) ||
        (filter === "Played" && item.outcome === "played") ||
        (filter === "Still in hand" && item.outcome === "still in hand")) &&
      item.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  if (longestFirst && filter !== "Opening hand") rows.sort((a, b) => (b.turns ?? -1) - (a.turns ?? -1));
  const lastTurn = breakdown.hand.reduce((highest, card) =>
    Math.max(highest, card.exited?.turn ?? card.entered.turn ?? 1), breakdown.scores.at(-1)?.turn ?? 1);
  return (
    <>
      <h4>Your hand</h4>
      <p className="breakdown-caption">
        {filter === "Opening hand"
          ? "See what you kept, what you sent back and when those cards left your hand."
          : "Use the bars to compare how long each copy was visible in your hand. Both players’ turns count."}
        {!breakdown.handComplete ? " Part of the hand history is unavailable." : ""}
      </p>
      <Filter label="Hand cards" choices={handFilters} value={filter} onChange={setFilter} />
      {breakdown.hand.length > 0 && (
        <div className="breakdown-hand-tools">
          <label className="breakdown-query">
            <span>Find a card</span>
            <input type="search" value={query} placeholder="Card name" onChange={(e) => setQuery(e.currentTarget.value)} />
          </label>
          {filter !== "Opening hand" && <label className="breakdown-order">
            <span>Order</span>
            <select
              value={longestFirst ? "duration" : "entry"}
              onChange={(e) => setLongestFirst(e.target.value === "duration")}
            >
              <option value="entry">Entry order</option>
              <option value="duration">Longest in hand</option>
            </select>
          </label>}
        </div>
      )}
      {filter === "Opening hand" ? <OpeningHand cards={rows} onMoment={onMoment} /> : <BoundedRows
        key={filter + query}
        rows={rows}
        rowKey={(item) => item.id}
        empty="No matching cards were recorded."
        render={(item) => (
          <>
            <div className="breakdown-hand-card">
              <div className="breakdown-card-line">
              <ReviewCardThumbnail name={item.name} />
              <div>
              <strong>{item.name}</strong>
              <small>
                {item.opening
                  ? openings[item.opening]
                  : item.entry === "observed"
                    ? "First seen in hand"
                    : item.entry === "returned"
                      ? "Returned to hand"
                      : "Drawn"}{" "}
                · {cardOutcome(item)}
              </small>
              </div>
              </div>
              <HandSpan card={item} lastTurn={lastTurn} complete={breakdown.handComplete} />
              <div className="breakdown-hand-anchors">
                {hasAnchor(item.entered) && (
                  <MomentLink anchor={item.entered} label={`${item.name} entered hand`} onMoment={onMoment}>
                    {item.entered.turn ? `In · T${item.entered.turn}` : item.opening ? "In · setup" : "Into hand"}
                  </MomentLink>
                )}
                {item.exited && (
                  <MomentLink anchor={item.exited} label={`${item.name} ${item.outcome}`} onMoment={onMoment}>
                    {item.outcome === "last seen" ? "Last seen" : item.outcome === "still in hand" ? "At finish" : "Out of hand"}
                    {item.exited.turn ? ` · T${item.exited.turn}` : ""}
                  </MomentLink>
                )}
              </div>
            </div>
            {item.turns != null && (
              <span className="breakdown-duration">
                {item.lowerBound ? "At least " : ""}
                {item.turns === 0
                  ? item.lowerBound
                    ? "0 turn changes"
                    : "Same turn"
                  : `${item.turns} turn ${item.turns === 1 ? "change" : "changes"}`}
              </span>
            )}
          </>
        )}
      />}
    </>
  );
}

function HandSpan({ card, lastTurn, complete }: { card: Hand; lastTurn: number; complete: boolean }) {
  const start = card.entered.turn ?? (card.opening ? 1 : undefined);
  const end = card.exited?.turn ?? (complete && card.outcome === "still in hand" ? lastTurn : undefined);
  if (start == null || end == null) return null;
  const first = Math.max(1, start);
  const last = Math.max(first, end);
  return (
    <div className="breakdown-hand-span" aria-hidden>
      <span style={{ left: `${((first - 1) / lastTurn) * 100}%`, width: `${((last - first + 1) / lastTurn) * 100}%` }} />
    </div>
  );
}

const spellFilters = ["All spells", "Played onto a chain", "Showdowns", "Combat tricks"] as const;
type Spell = AtlasGameBreakdown["spells"][number];

function SpellTiming({ spells, selected, onSelect }: {
  spells: Spell[]; selected?: number; onSelect: (turn?: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const turns = new Map<number, number>();
  for (const play of spells) {
    if (play.turn != null) turns.set(play.turn, (turns.get(play.turn) ?? 0) + 1);
  }
  const groups = [...turns].sort(([a], [b]) => a - b);
  if (!groups.length) return null;
  const largest = groups.reduce((max, [, count]) => Math.max(max, count), 1);
  return <section className="breakdown-spell-timing" aria-label="Spell plays by turn">
    <div className="breakdown-visual-heading">
      <h5>Spell plays by turn</h5>
      {selected != null && <button type="button" className="breakdown-more" onClick={() => onSelect(undefined)}>Clear turn</button>}
    </div>
    <div className="breakdown-spell-bars">
      {(expanded ? groups : groups.slice(0, 24)).map(([turn, count]) => (
        <button type="button" key={turn} aria-pressed={turn === selected}
          aria-label={`Turn ${turn}, ${count} recorded spell ${count === 1 ? "play" : "plays"}`}
          onClick={() => onSelect(turn === selected ? undefined : turn)}>
          <b>{count}</b>
          <span className="breakdown-spell-column" aria-hidden><i style={{ height: `${100 * count / largest}%` }} /></span>
          <span>{turn === 0 ? "Setup" : `T${turn}`}</span>
        </button>
      ))}
    </div>
    {!expanded && groups.length > 24 && <button type="button" className="breakdown-more" onClick={() => setExpanded(true)}>Show all {groups.length} turns with spells</button>}
  </section>;
}

export function SpellView({ breakdown, onMoment }: { breakdown: AtlasGameBreakdown; onMoment: Moment }) {
  const [filter, setFilter] = useState<(typeof spellFilters)[number]>("All spells");
  const [query, setQuery] = useState("");
  const [turn, setTurn] = useState<number>();
  const filtered = breakdown.spells.filter(
    (s) =>
      (filter === "All spells" ||
      (filter === "Played onto a chain" && s.pending.length > 0) ||
      (filter === "Showdowns" && s.showdown) ||
      (filter === "Combat tricks" && s.combatTrick)) &&
      s.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const rows = turn == null ? filtered : filtered.filter(play => play.turn === turn);
  return (
    <>
      <h4>When were spells played?</h4>
      <p className="breakdown-caption">
        {filter === "Combat tricks" ? "These spells have recognised combat effects, such as a change in Might or Stun."
          : filter === "Showdowns" ? "These spells were played during a recorded Showdown."
          : "Pick a turn to see who played each spell and what was on the chain at the time."}
        {!breakdown.spellsComplete ? " The capture covers part of the spell history." : ""}
      </p>
      <Filter label="Spell plays" choices={spellFilters} value={filter} onChange={value => { setFilter(value); setTurn(undefined); }} />
      {breakdown.spells.length > 0 && <label className="breakdown-query">
        <span>Find a spell</span>
        <input type="search" placeholder="Spell name" value={query} onChange={e => { setQuery(e.currentTarget.value); setTurn(undefined); }} />
      </label>}
      <SpellTiming spells={filtered} selected={turn} onSelect={setTurn} />
      <p className="breakdown-count">{number(rows.length)} recorded {rows.length === 1 ? "play" : "plays"}{turn != null ? ` · Turn ${turn}` : ""}</p>
      <BoundedRows
        key={filter + query + String(turn)}
        rows={rows}
        rowKey={(s) => s.id}
        empty="No matching spell plays were recorded."
        render={(s) => (
          <>
            <div className="breakdown-spell-play">
              {s.pending.length > 0 && <div className="breakdown-chain-context">
                <span>Already on the chain</span>
                <ul>{s.pending.map((name, i) => <li key={i}><ReviewCardThumbnail name={name} />{name}</li>)}</ul>
              </div>}
              <div className="breakdown-card-line">
                <ReviewCardThumbnail name={s.name} />
                <div>
                  <strong>{s.name}</strong>
                  <small>
                    {s.actor}
                    {s.showdown ? ` · Showdown at ${s.showdown}` : ""}
                    {s.resolved ? " · Resolution recorded" : ""}
                  </small>
                </div>
              </div>
              {(s.target || s.pending.length > 0) && (
                <small>{s.target ? `Recorded target · ${s.target}` : "Target unrecorded"}</small>
              )}
            </div>
            <MomentLink anchor={s} label={`${s.name} played`} onMoment={onMoment} />
          </>
        )}
      />
    </>
  );
}

type PaymentKey = "energy" | "power" | "exhausted" | "recycled";
function paymentAmount(rows: Resource[], key: PaymentKey) {
  const values = rows.flatMap((row) => (row[key] == null ? [] : [row[key]]));
  return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
}

function sumRecorded(rows: Resource[], key: PaymentKey) {
  const amount = paymentAmount(rows, key);
  return amount == null ? "—" : number(amount);
}

function ResourceBar({ amount, max }: { amount: number | undefined; max: number }) {
  if (amount == null) return null;
  return <div className="breakdown-resource-bar" aria-hidden><span style={{ width: `${100 * amount / Math.max(max, 1)}%` }} /></div>;
}

function EndTurnRunes({ resources, onMoment }: { resources: Resource[]; onMoment: Moment }) {
  const ends = resources.filter(r => r.kind === "turn-end");
  const max = ends.reduce((value, r) => Math.max(value, r.ready ?? 0), 1);
  const replies = new Map<number, Resource[]>();
  for (const r of resources) {
    if (!r.onOpponentTurn || r.turn == null || r.kind === "turn-end") continue;
    const items = replies.get(r.turn);
    if (items) items.push(r); else replies.set(r.turn, [r]);
  }
  return <div className="breakdown-rune-ends">
    <p className="breakdown-caption">Compare the runes left ready at the end of each turn with the payments recorded on the opponent’s next turn.</p>
    <BoundedRows rows={ends} rowKey={(r, i) => r.logId ?? String(i)} empty="No end-of-turn rune state was retained for this player." render={r => {
      const nextTurn = r.turn == null ? undefined : r.turn + 1;
      const activity = nextTurn == null ? [] : replies.get(nextTurn) ?? [];
      const energy = paymentAmount(activity, "energy");
      const power = paymentAmount(activity, "power");
      const payment = [energy == null ? "" : `${energy} Energy`, power == null ? "" : `${power} Power`].filter(Boolean).join(" and ");
      return <div className="breakdown-rune-pair">
        <div className="breakdown-rune-end">
          <span>{r.turn == null ? "Turn end" : `End of T${r.turn}`}</span>
          <strong>{r.ready == null ? "Ready count unknown" : `${r.ready} ${r.ready === 1 ? "rune" : "runes"} ready`}</strong>
          <ResourceBar amount={r.ready} max={max} />
          <MomentLink anchor={r} label="Turn-end resources" onMoment={onMoment}>View turn end</MomentLink>
        </div>
        {nextTurn != null && <div className="breakdown-rune-reply">
          <span>{activity.length ? "Opponent’s turn" : "Following turn"} · T{nextTurn}</span>
          {payment ? <strong>Paid {payment}</strong> : activity.length ? <strong>Rune activity recorded</strong> : <small>No follow-up payment recorded</small>}
          {activity[0] && <MomentLink anchor={activity[0]} label="First action on the opponent’s turn" onMoment={onMoment}>First rune action</MomentLink>}
        </div>}
      </div>;
    }}/>
  </div>;
}

export function Resources({ breakdown, onMoment }: { breakdown: AtlasGameBreakdown; onMoment: Moment }) {
  const [side, setSide] = useState<0 | 1>(0);
  const [chosenView, setView] = useState<"By turn" | "Payments & runes" | "Turn ends">();
  const resources = breakdown.resources.filter((r) => r.side === side);
  const payments = resources.filter((r) => r.kind !== "turn-end");
  const view = chosenView ?? (resources.some(r => r.kind === "turn-end") ? "Turn ends" : "By turn");
  const groups = new Map<number | undefined, Resource[]>();
  const domains = new Map<string, number>();
  for (const row of payments) {
    const group = groups.get(row.turn);
    if (group) group.push(row); else groups.set(row.turn, [row]);
    for (const [domain, count] of Object.entries(row.recycledByDomain ?? {}))
      domains.set(domain, (domains.get(domain) ?? 0) + count);
  }
  const byTurn = [...groups].sort(([a], [b]) => (a ?? Infinity) - (b ?? Infinity));
  const barKey = (["energy", "exhausted", "power", "recycled"] as const).find(key => payments.some(r => r[key] != null));
  const max = barKey ? byTurn.reduce((highest, [, items]) => Math.max(highest, paymentAmount(items, barKey) ?? 0), 1) : 1;
  const barLabel = barKey && { energy: "Energy paid", exhausted: "Rune exhausts", power: "Power paid", recycled: "Runes recycled" }[barKey];
  return (
    <>
      <h4>How were the runes used?</h4>
      <div className="breakdown-filters" role="group" aria-label="Resource player">
        {([0, 1] as const).map((n) => (
          <button type="button" key={n} aria-pressed={side === n} onClick={() => { setSide(n); setView(undefined); }}>
            {breakdown.players[n]}
          </button>
        ))}
      </div>
      <dl className="breakdown-totals">
        {(
          [
            ["exhausted", "Rune exhausts"],
            ["recycled", "Runes recycled"],
            ["energy", "Energy paid"],
            ["power", "Power paid"],
          ] as const
        ).map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>{sumRecorded(payments, key)}</dd>
          </div>
        ))}
      </dl>
      {domains.size > 0 && (
        <p className="breakdown-count">
          Recorded recycles · {[...domains].map(([domain, value]) => `${value} ${domain}`).join(" · ")}
        </p>
      )}
      <p className="breakdown-caption">
        A rune can be exhausted more than once. Energy and Power totals use explicit payments. A dash means no amount was
        recorded.
      </p>
      <Filter
        label="Resource activity"
        choices={["By turn", "Payments & runes", "Turn ends"] as const}
        value={view}
        onChange={setView}
      />
      {view === "Turn ends" ? <EndTurnRunes key={side} resources={resources} onMoment={onMoment}/> : view === "By turn" ? (
        <div className="breakdown-rune-turns">
        {barLabel && <h5>{barLabel} by turn</h5>}
        <BoundedRows
          key={side + view}
          rows={byTurn}
          rowKey={([turn]) => String(turn)}
          empty="No rune activity was retained for this player."
          render={([turn, items]) => (
            <>
              <div className="breakdown-turn-payments">
                <strong>{turn != null ? `Turn ${turn}` : "Turn unrecorded"}</strong>
                {barKey && <ResourceBar amount={paymentAmount(items, barKey)} max={max}/>}
                <small>
                  {sumRecorded(items, "exhausted")} exhausts · {sumRecorded(items, "recycled")} recycled ·{" "}
                  {sumRecorded(items, "energy")} Energy · {sumRecorded(items, "power")} Power
                </small>
              </div>
              <MomentLink anchor={items[0]} label="First rune activity this turn" onMoment={onMoment}>
                First action
              </MomentLink>
            </>
          )}
        /></div>
      ) : (
        <BoundedRows
          key={side + view}
          rows={payments}
          rowKey={(_, i) => String(i)}
          empty="No payments or rune actions were retained for this player."
          render={(r) => (
              <>
                <div>
                  <strong>{r.text}</strong>
                  {r.onOpponentTurn && <small>During the opponent’s turn</small>}
                </div>
                <MomentLink
                  anchor={r}
                  label="Rune activity"
                  onMoment={onMoment}
                />
              </>
            )}
        />
      )}
    </>
  );
}

function Decisions({ breakdown, onMoment, gameNumber, gameId, source, initialPractice }: { breakdown: AtlasGameBreakdown; onMoment: Moment; gameNumber: number; gameId?: string; source?: PracticeSource; initialPractice?: PracticeMoment }) {
  const [practiceId,setPracticeId] = useState<string | undefined>(initialPractice?.markerId);
  const [openError, setOpenError] = useState("");
  const marker=practiceId ? breakdown.markers.find(m=>m.id===practiceId) : undefined;
  return (
    <>
      <h4>Your decision markers</h4>
      <BoundedRows
        rows={breakdown.markers}
        rowKey={(m) => m.id}
        empty="No decision markers were saved for this game."
        render={(m,i) => (
          <>
            <div>
              <strong>Decision {i+1}{m.turn ? ` · Turn ${m.turn}` : ""}</strong>
              <details><summary>Original note</summary><small className="breakdown-note-text">{m.note || m.label}</small></details>
            </div>
            <button type="button" className="secondary decision-practice-open" onClick={()=>setPracticeId(m.id)}>What would you do here?</button>
            {m.practice?.replayPositionUrl && <button type="button" className="secondary" onClick={async () => {
              setOpenError("");
              try { await window.riftlite.openExternalResource(m.practice!.replayPositionUrl!); }
              catch { setOpenError("Couldn’t open the replay. Try again from this decision."); }
            }}>Try a different play</button>}
            {source && <SavePracticeMoment target={{ ...source, gameNumber, gameId, markerId: m.id, anchor: { at:m.at, turn:m.turn, logId:m.logId }, label:m.label }} initialQuestion={m.note} />}
            <MomentLink anchor={m} label={m.label} onMoment={onMoment} />
          </>
        )}
      />
      {marker && <AtlasDecisionPracticeDialog key={marker.id} marker={marker} game={gameNumber} savedQuestion={initialPractice?.markerId === marker.id ? initialPractice.question : undefined} onClose={()=>setPracticeId(undefined)}/>}
      {openError && <p role="alert">{openError}</p>}
    </>
  );
}

export function AtlasGameBreakdownPanel({
  breakdown,
  gameNumber,
  onMoment,
  selectedTurn,
  match,
  source,
  gameId,
  initialPractice,
}: {
  breakdown: AtlasGameBreakdown;
  gameNumber: number;
  onMoment: Moment;
  selectedTurn?: number;
  match?: OverviewMatch;
  source?: PracticeSource;
  gameId?: string;
  initialPractice?: PracticeMoment;
}) {
  const [section, setSection] = useState<ReviewSection>(initialPractice?.markerId ? "Decisions" : "Overview");
  const chart = <ScoreChart breakdown={breakdown} onMoment={onMoment} selectedTurn={selectedTurn} />;
  return (
    <div className="atlas-breakdown">
      <ReviewScoreboard breakdown={breakdown} gameNumber={gameNumber} match={match} />
      <nav className="breakdown-sections" aria-label="Game breakdown sections">
        {sections.map(({ label, Icon }) => (
          <button key={label} type="button" aria-pressed={section === label} onClick={() => setSection(label)}>
            <Icon size={15} aria-hidden />
            {label}
          </button>
        ))}
      </nav>
      <div className="breakdown-details" aria-label={section}>
        {section === "Overview" && <ReviewOverview breakdown={breakdown} chart={chart} onMoment={onMoment} />}
        {section === "Score" && <><div className="review-chart-card"><h4>Score by turn</h4>{chart}</div>
          <BattlefieldPoints breakdown={breakdown} onMoment={onMoment} />
          <ScoreEvents breakdown={breakdown} onMoment={onMoment} /></>}
        {section === "Hand" && <HandView breakdown={breakdown} onMoment={onMoment} />}
        {section === "Spells" && <SpellView breakdown={breakdown} onMoment={onMoment} />}
        {section === "Runes" && <Resources breakdown={breakdown} onMoment={onMoment} />}
        {section === "Decisions" && <Decisions breakdown={breakdown} onMoment={onMoment} gameNumber={gameNumber} gameId={gameId} source={source} initialPractice={initialPractice}/>}
      </div>
      {breakdown.partial && <p className="breakdown-coverage">Partial capture · Some plays may be missing.</p>}
    </div>
  );
}
