import { useId, useMemo, useState, type FocusEvent, type MouseEvent } from "react";
import { Check, ChevronDown, Flag, Swords, Timer } from "lucide-react";
import type { AtlasGameLogEntry, AtlasGameLogGame } from "../shared/atlasGameLog";
import type { BreakdownAnchor } from "../shared/atlasGameBreakdown";
import type { BreakdownSpell } from "../shared/atlasBreakdownCards";
import type { AtlasShowdown } from "../shared/atlasShowdowns";
import type { TurnChapter } from "../shared/atlasTurnChapters";
import { atlasGameLogActor } from "../shared/atlasMatchGameLog";
import { INSIGHT_CARD_CATALOG } from "./insightCardCatalog";
import "./styles/atlas-turn-chapters.css";

const filters = {
  all: "All plays",
  points: "Scoring plays",
  showdowns: "Showdowns",
  markers: "My notes",
} as const;
export type ChapterFilter = keyof typeof filters;
type Jump = (anchor: BreakdownAnchor, label: string) => void;
const normalise = (name: string) => name.trim().toLowerCase().replace(/[‘’]/g, "'");
const catalog = new Map<string, (typeof INSIGHT_CARD_CATALOG)[number]>();
for (const card of INSIGHT_CARD_CATALOG)
  if (!catalog.has(normalise(card.name))) catalog.set(normalise(card.name), card);

function ReadCard({ name }: { name: string }) {
  const card = catalog.get(normalise(name));
  const [position, setPosition] = useState<{ left: number; top: number; width: number } | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const id = useId();
  if (!card) return <span>{name}</span>;
  function open(event: MouseEvent<HTMLButtonElement> | FocusEvent<HTMLButtonElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const width = Math.min(250, innerWidth - 24, (innerHeight - 80) * 0.69);
    const left = box.right + width + 14 < innerWidth ? box.right + 8 : Math.max(8, box.left - width - 8);
    const top = Math.max(8, Math.min(box.top, innerHeight - width * 1.44 - 60));
    setPosition({ left, top, width });
  }
  return (
    <span className="chapter-card-read" onMouseLeave={() => setPosition(null)}>
      <button
        type="button"
        onMouseEnter={open}
        onFocus={open}
        onClick={open}
        onBlur={() => setPosition(null)}
        aria-describedby={position ? id : undefined}
        onKeyDown={(event) => {
          if (position && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setPosition(null);
          }
        }}
      >
        {name}
      </button>
      {position && (
        <span id={id} className="chapter-card-reader" role="tooltip" style={position}>
          {!imageFailed && (
            <img src={card.imageUrl} alt={card.name + " card face"} onError={() => setImageFailed(true)} />
          )}
          <strong>{card.name}</strong>
          <small>
            {card.type}
            {card.costEnergy != null && " · " + card.costEnergy + " Energy"}
            {card.costPower != null && card.costPower > 0 && " · " + card.costPower + " Power"}
          </small>
          {imageFailed && <small>Card image unavailable.</small>}
        </span>
      )}
    </span>
  );
}

export function ChapterFilters({
  value,
  onChange,
}: {
  value: ChapterFilter;
  onChange: (key: ChapterFilter) => void;
}) {
  return (
    <div className="chapter-filters" role="group" aria-label="Filter turn chapters">
      {(Object.keys(filters) as ChapterFilter[]).map((key) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {filters[key]}
        </button>
      ))}
    </div>
  );
}
function shortTime(ms: number) {
  if (ms > 0 && ms < 1000) return "<1s";
  const sec = Math.round(ms / 1000);
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
}

function OriginalRows({ entries }: { entries: AtlasGameLogEntry[] }) {
  const [count, setCount] = useState(100);
  return (
    <>
      <ol className="chapter-original-rows">
        {entries.slice(0, count).map((entry) => (
          <li key={entry.id}>
            <time>{entry.time}</time>
            <span>
              {atlasGameLogActor(entry) && <strong>{entry.actor} · </strong>}
              {entry.text}
            </span>
          </li>
        ))}
      </ol>
      {count < entries.length && (
        <button type="button" className="chapter-more" onClick={() => setCount((n) => n + 100)}>
          Show more entries
        </button>
      )}
    </>
  );
}

function Showdown({
  exchange,
  spells,
  entries,
}: {
  exchange: AtlasShowdown;
  spells: Map<string, BreakdownSpell>;
  entries: AtlasGameLogEntry[];
}) {
  const sequence = exchange.spellIds.map((id) => spells.get(id)).filter((s): s is BreakdownSpell => !!s);
  const events = [
    ...sequence.map((spell) => ({
      at: spell.at ?? exchange.at,
      key: spell.id,
      node: (
        <>
          <b>{spell.actor}</b>
          {" played "}
          <ReadCard name={spell.name} />
          {spell.target && (
            <span className="chapter-target">
              {" targeting "}
              <ReadCard name={spell.target} />
            </span>
          )}
          {!!spell.pending.length && <small>Already on the Chain · {spell.pending.join(", ")}</small>}
        </>
      ),
    })),
    ...entries
      .filter((e) => /\b(?:passed (?:focus|priority)|ended showdown responses)\b|^chain resolved:/i.test(e.text))
      .map((e) => ({ at: e.at ?? exchange.at, key: "log-" + e.id, node: <span>{e.text}</span> })),
    ...exchange.arrows.map((arrow, i) => ({
      at: arrow.at,
      key: "arrow-" + i,
      node: (
        <span className="chapter-arrow">
          Target arrow · <ReadCard name={arrow.source} />
          {" → "}
          <ReadCard name={arrow.target} />
        </span>
      ),
    })),
  ].sort((a, b) => a.at - b.at);
  return (
    <section className="chapter-showdown" aria-label={"Showdown at " + exchange.battlefield}>
      <h5>
        <Swords size={15} aria-hidden="true" /> Showdown at {exchange.battlefield}
      </h5>
      {Array.from(new Set(exchange.units.map((u) => u.player))).map((player) => (
        <p className="chapter-units" key={player}>
          <b>{player}</b>
          {" · "}
          {exchange.units
            .filter((u) => u.player === player)
            .map((unit, i) => (
              <span key={i}>
                {i > 0 ? ", " : ""}
                <ReadCard name={unit.name} />
              </span>
            ))}
        </p>
      ))}
      {!!events.length && (
        <ol className="chapter-chain" aria-label="Showdown plays and responses">
          {events.map((e) => (
            <li key={e.key}>{e.node}</li>
          ))}
        </ol>
      )}
      <p className="chapter-outcome">
        {exchange.outcome ? (
          <>
            <Check size={14} aria-hidden="true" />
            {exchange.outcome}
          </>
        ) : (
          "Control after this showdown wasn’t recorded."
        )}
      </p>
      {entries.length > 0 && (
        <details>
          <summary>Original exchange entries ({entries.length})</summary>
          <OriginalRows entries={entries} />
        </details>
      )}
    </section>
  );
}

function pointText(point: TurnChapter["points"][number], names: string[]) {
  const name = names[point.side] || "Player " + (point.side + 1);
  if (point.kind === "adjustment") return name + " · score corrected by " + point.amount;
  if (point.battlefield && (point.kind === "hold" || point.kind === "conquer"))
    return (
      name + " " + (point.kind === "hold" ? "held " : "conquered ") + point.battlefield + " · +" + point.amount
    );
  return (
    name +
    " · " +
    (point.amount >= 0 ? "+" : "") +
    point.amount +
    " " +
    (Math.abs(point.amount) === 1 ? "point" : "points")
  );
}
function ChapterBody({
  chapter,
  filter,
  spells,
  names,
  onJump,
}: {
  chapter: TurnChapter;
  filter: ChapterFilter;
  spells: Map<string, BreakdownSpell>;
  names: string[];
  onJump: Jump;
}) {
  const byNative = new Map(chapter.entries.map((e) => [e.nativeId ?? e.id, e]));
  const owned = new Set(chapter.showdowns.flatMap((s) => s.logIds));
  const rowSequence = chapter.entries.filter((e) => !owned.has(e.nativeId ?? e.id));
  // Use a single chronological stream, preserving the source order for equal timestamps.
  const events = [
    ...(filter === "all"
      ? rowSequence.map((entry) => ({
          at: entry.at ?? 0,
          key: "row-" + entry.id,
          node: (
            <div className="chapter-log-row">
              <time>{entry.time}</time>
              <span>
                {atlasGameLogActor(entry) && <b>{entry.actor} · </b>}
                {entry.text}
              </span>
            </div>
          ),
        }))
      : []),
    ...(filter === "all" || filter === "showdowns"
      ? chapter.showdowns.map((exchange) => ({
          at: exchange.at,
          key: exchange.id,
          node: (
            <Showdown
              exchange={exchange}
              spells={spells}
              entries={exchange.logIds.flatMap((id) => byNative.get(id) ?? [])}
            />
          ),
        }))
      : []),
    ...(filter === "points" || filter === "all"
      ? chapter.points
          .filter((p) => filter === "points" || !p.logId || !byNative.has(p.logId))
          .map((p, i) => ({
            at: p.at ?? 0,
            key: "point-" + i,
            node: (
              <button className="chapter-anchor" type="button" onClick={() => onJump(p, "Scoring play")}>
                {pointText(p, names)}
              </button>
            ),
          }))
      : []),
    ...(filter === "all" || filter === "markers"
      ? chapter.markers.map((m) => ({
          at: m.at ?? 0,
          key: "note-" + m.id,
          node: (
            <button type="button" className="chapter-note" onClick={() => onJump(m, m.label)}>
              <Flag size={13} aria-hidden="true" />
              <span>
                <b>{m.label}</b>
                {m.note && <small>{m.note}</small>}
              </span>
            </button>
          ),
        }))
      : []),
  ].sort((a, b) => a.at - b.at);
  const [limit, setLimit] = useState(100);
  return (
    <div className="chapter-body">
      {events.slice(0, limit).map((e) => (
        <div key={e.key}>{e.node}</div>
      ))}
      {limit < events.length && (
        <button type="button" className="chapter-more" onClick={() => setLimit((n) => n + 100)}>
          Show more plays
        </button>
      )}
      {!events.length && <p>No play-by-play entries were retained for this turn.</p>}
    </div>
  );
}

export function AtlasTurnChapterRows({
  chapters,
  game,
  filter,
  onJump,
}: {
  chapters: TurnChapter[];
  game: AtlasGameLogGame;
  filter: ChapterFilter;
  onJump: Jump;
}) {
  const [opened, setOpened] = useState<number | null>(null);
  const spells = useMemo(() => new Map(game.breakdown?.spells.map((s) => [s.id, s])), [game.breakdown]);
  const id = useId();
  const names = game.breakdown?.players ?? [];
  const clockNames = game.breakdown?.timing?.localFirst ? ["You", "Opponent"] : names;
  const shown = chapters.filter((c) => filter === "all" || c[filter].length > 0);
  return (
    <>
      {shown.map((c) => {
        const key = c.turn ?? 0,
          open = opened === key;
        const title = c.turn ? "Turn " + c.turn : "Outside numbered turns";
        const activePlayer = c.time ? (clockNames[c.time.activeSide] || `Player ${c.time.activeSide + 1}`) : undefined;
        const ownerLabel = activePlayer === "You" ? "Your turn" : activePlayer ? activePlayer + "’s turn" : undefined;
        return (
          <li className="atlas-turn-chapter" key={key}>
            <button
              type="button"
              className="chapter-heading"
              aria-label={title}
              aria-describedby={[id + "-meta-" + key, ...(c.score ? [id + "-score-" + key] : [])].join(" ")}
              aria-expanded={open}
              aria-controls={open ? id + "-" + key : undefined}
              onClick={() => setOpened(open ? null : key)}
            >
              <span className="chapter-title">
                {title} {ownerLabel && <small>{ownerLabel}</small>}
              </span>
              {c.score && (
                <span id={id + "-score-" + key} className="chapter-score">
                  <span className="chapter-sr">Score </span>
                  {c.previousScore && c.previousScore.some((v, i) => v !== c.score![i]) && (
                    <small>{c.previousScore.join("–")} → </small>
                  )}
                  {c.score.join("–")}
                </span>
              )}
              <span id={id + "-meta-" + key} className="chapter-meta">
                {ownerLabel && <span className="chapter-sr">{ownerLabel}. </span>}
                {c.time && (
                  <span>
                    <Timer size={12} aria-hidden="true" /> {clockNames[0] || "Player 1"}{" "}
                    {shortTime(c.time.actionMs[0])} · {clockNames[1] || "Player 2"} {shortTime(c.time.actionMs[1])}
                  </span>
                )}
                {!!c.showdowns.length && (
                  <span>
                    <Swords size={12} aria-hidden="true" />
                    {c.showdowns.length} {c.showdowns.length === 1 ? "showdown" : "showdowns"}
                  </span>
                )}
                {!!c.markers.length && (
                  <span>
                    <Flag size={12} aria-hidden="true" />
                    {c.markers.length} {c.markers.length === 1 ? "note" : "notes"}
                  </span>
                )}
              </span>
              <ChevronDown className="chapter-chevron" size={15} aria-hidden="true" />
            </button>
            {open && (
              <div id={id + "-" + key}>
                <ChapterBody chapter={c} filter={filter} spells={spells} names={names} onJump={onJump} />
              </div>
            )}
          </li>
        );
      })}
      {!shown.length && (
        <li className="atlas-game-log-empty">No {filters[filter].toLowerCase()} were recorded in this game.</li>
      )}
    </>
  );
}
