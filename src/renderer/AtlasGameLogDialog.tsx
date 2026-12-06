import { memo, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowLeft, Copy, Search, X } from "lucide-react";
import type { AtlasGameLog, AtlasGameLogEntry } from "../shared/atlasGameLog";
import type { BreakdownAnchor } from "../shared/atlasGameBreakdown";
import type { PracticeMoment, PracticeSource } from "./savedPracticeMoments";
import { SavePracticeMoment } from "./SavePracticeMoment";
import { AtlasGameBreakdownPanel } from "./AtlasGameBreakdown";
import { atlasTurnChapters } from "../shared/atlasTurnChapters";
import { AtlasTurnChapterRows, ChapterFilters, type ChapterFilter } from "./AtlasTurnChapters";
import { AtlasOpeningComparison } from "./AtlasOpeningComparison";
import type { OverviewMatch } from "./AtlasReviewOverview";
import { atlasGameLogActor, atlasGameLogText, type AtlasGameLogSegment } from "../shared/atlasMatchGameLog";
import type { AtlasReviewInput } from "../shared/atlasReview";
import { analyseAtlasReview, loadAtlasReview, onlyAtlasPreviewGame, sameAtlasReviewSource, type AtlasReviewSource } from "./loadAtlasReview";
import type { MatchDraft, RiftLiteApi } from "../shared/types";
import "./styles/atlas-game-log.css";

const EMPTY_LOG: AtlasGameLog = { games: [], source: "none", partial: false };
const PAGE_SIZE = 200;

export async function copyAtlasGameLog(log: AtlasGameLog, bridge: Pick<RiftLiteApi, "writeClipboardText">, gameId = "", search = ""): Promise<boolean> {
  try {
    return await bridge.writeClipboardText(atlasGameLogText(log, gameId, search));
  } catch {
    return false;
  }
}

type ReviewView = "log" | "breakdown";
type SeekMoment = (gameNumber: number, anchor: BreakdownAnchor) => void;
type CanSeek = (gameNumber: number, anchor: BreakdownAnchor) => boolean;

interface DialogProps {
  match: MatchDraft;
  segments: AtlasGameLogSegment[];
  reviewId?: string;
  initialPractice?: PracticeMoment;
  onClose: () => void;
  returnToMatchReview?: boolean;
  initialView?: ReviewView;
  initialGameNumber?: number;
  previewInput?: AtlasReviewInput;
  onSeek?: SeekMoment;
  canSeek?: CanSeek;
}

interface ReviewRead {
  log?: AtlasGameLog;
  segmentIds: string[];
  preview: boolean;
  failed: boolean;
}
type ReaderProps = AtlasReviewSource & { attempt: number; setRead: Dispatch<SetStateAction<ReviewRead>> };
const ReviewLoader = memo(function ReviewLoader({match, segments, previewInput, attempt, setRead}: ReaderProps) {
  useEffect(() => {
    const controller = new AbortController();
    setRead(previous => previous.failed ? { ...previous, failed: false } : previous);
    const task = match.deletedAt ? Promise.resolve(EMPTY_LOG) : previewInput && match.keepReplay !== false
      ? analyseAtlasReview(previewInput, controller.signal)
      : loadAtlasReview(match, segments, id => window.riftlite.getRawCapturePayload(id), controller.signal);
    void task.then(log => {
      if (!controller.signal.aborted) setRead({log, preview: !!previewInput, failed: false,
        segmentIds: segments.filter(({replay}) => !replay.deletedAt && replay.matchSnapshot?.keepReplay !== false).map(({replay}) => replay.id)});
    }).catch(() => {
      if (!controller.signal.aborted) setRead(previous => ({...previous, failed: true}));
    });
    return () => controller.abort();
  }, [match, segments, previewInput, attempt, setRead]);
  return null;
}, (a, b) => a.attempt === b.attempt && a.setRead === b.setRead && sameAtlasReviewSource(a, b));

export function AtlasGameLogDialog(props: DialogProps) {
  // A preview receives its saved match ID at the end of a series. Its originating
  // review stays mounted, while a different match or a retention change starts fresh.
  const key = JSON.stringify([props.reviewId ?? props.match.id, props.initialGameNumber, !!props.match.deletedAt, props.match.keepReplay === false]);
  return <ReviewDialog key={key} {...props} />;
}

function ReviewDialog({ match, segments, onClose, initialView = "log", initialGameNumber, initialPractice, previewInput, onSeek, canSeek, returnToMatchReview }: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [read, setRead] = useState<ReviewRead>({ segmentIds: [], preview: !!previewInput, failed: false });
  const retained = read.segmentIds.every(id => segments.some(({replay}) => replay.id === id && !replay.deletedAt && replay.matchSnapshot?.keepReplay !== false));
  const log = retained ? read.log : undefined;
  const [attempt, setAttempt] = useState(0);
  const previewMatch = previewInput?.match;
  const previewGame = previewMatch?.games.find(game => game.gameNumber === initialGameNumber);
  const previewScore = previewMatch && previewGame && Number.isFinite(previewGame.myPoints) && Number.isFinite(previewGame.oppPoints)
    ? `Game ${previewGame.gameNumber} · ${previewMatch.myChampion || previewMatch.myName || "You"} ${previewGame.myPoints}–${previewGame.oppPoints} ${previewMatch.opponentChampion || previewMatch.opponentName || "Opponent"}`
    : undefined;
  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  const retry = previewInput ? undefined : () => setAttempt(value => value + 1);
  return (
    <dialog
      ref={dialogRef}
      className="atlas-game-log-dialog"
      aria-labelledby="atlas-game-log-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'
        )).filter((element) => element.getClientRects().length > 0);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}
    >
      <header className="atlas-game-log-heading">
        <div>
          <span>ATLAS · MATCH HISTORY</span>
          <h2 id="atlas-game-log-title">Post-game review</h2>
          <p>{previewScore ? <strong>{previewScore}</strong> : `${match.myChampion || "You"} vs ${match.opponentChampion || "Opponent"}`} · {new Date(match.capturedAt).toLocaleDateString()}</p>
        </div>
        <button type="button" className="secondary" onClick={onClose} aria-label={returnToMatchReview ? "Back to match review" : "Close game log"}>
          {returnToMatchReview ? <><ArrowLeft size={16} aria-hidden="true" /> Back to match review</> : <><X size={16} aria-hidden="true" /> Close</>}
        </button>
      </header>
      <ReviewLoader match={match} segments={segments} previewInput={previewInput} attempt={attempt} setRead={setRead} />
      {log && read.failed && <div className="atlas-game-log-note"><span role="status">The latest capture update couldn’t be read. Your previous review is still open.</span>
        {retry && <button type="button" className="secondary" onClick={retry}>Try again</button>}</div>}
      <AtlasGameLogContent match={match} log={log ?? EMPTY_LOG} loading={!log && !read.failed} failed={!log && read.failed} initialView={initialView}
        practiceSource={{ matchId: previewInput ? undefined : match.id, capturedAt: match.capturedAt }} initialPractice={initialPractice}
        preview={read.preview} initialGameNumber={initialGameNumber} onRetry={retry} onSeek={onSeek} canSeek={canSeek} />
    </dialog>
  );
}

// Keep the jump inside this game's retained transcript. A missing exact row can
// still lead to the same turn or a nearby timestamp, labelled accordingly.
export function findBreakdownLogEntry(entries: AtlasGameLogEntry[], anchor: BreakdownAnchor) {
  const exact = anchor.logId && entries.find(entry => entry.nativeId === anchor.logId || entry.id === anchor.logId);
  if (exact) return { entry: exact, exact: true };
  const sameTurn = anchor.turn == null ? [] : entries.filter(entry => entry.turn === anchor.turn);
  const candidates = sameTurn.length ? sameTurn : entries;
  if (anchor.at != null) {
    let nearest: AtlasGameLogEntry | undefined;
    let distance = Infinity;
    for (const entry of candidates) {
      if (entry.at == null) continue;
      const delta = Math.abs(entry.at - anchor.at);
      if (delta < distance) { distance = delta; nearest = entry; }
    }
    if (nearest && (sameTurn.length || distance <= 15_000)) return { entry: nearest, exact: false };
  }
  return sameTurn.length ? { entry: sameTurn[0], exact: false } : undefined;
}

export function AtlasGameLogContent({ log: inputLog, match, loading = false, failed = false, initialView = "log", initialGameNumber, initialPractice, practiceSource, preview = false, onRetry, onSeek, canSeek }: {
  initialPractice?: PracticeMoment;
  practiceSource?: PracticeSource;
  log: AtlasGameLog;
  match?: OverviewMatch;
  loading?: boolean;
  failed?: boolean;
  initialView?: ReviewView;
  initialGameNumber?: number;
  preview?: boolean;
  onRetry?: () => void;
  onSeek?: SeekMoment;
  canSeek?: CanSeek;
}) {
  const log = useMemo(() => preview ? onlyAtlasPreviewGame(inputLog, initialGameNumber) : inputLog, [inputLog, initialGameNumber, preview]);
  // A retained transcript and its final replay can use different IDs for the same game.
  const [chosenGame, setChosenGame] = useState<{ gameNumber: number; id: string } | "all">();
  const [view, setView] = useState<ReviewView>(initialView);
  const hasBreakdown = log.games.some(game => game.breakdown);
  const requestedGames = log.games.filter(game => game.gameNumber === initialGameNumber);
  const markerGame = initialPractice?.markerId && log.games.find(game => game.breakdown?.markers.some(marker => marker.id === initialPractice.markerId));
  const requestedGame = markerGame || requestedGames.find(game => game.id === initialPractice?.gameId)
    || (initialPractice && requestedGames.length > 1 ? undefined : requestedGames[0]);
  const defaultGameId = hasBreakdown || log.games.length===1 ? log.games[0]?.id ?? "" : "";
  const gameId = chosenGame === "all" ? "" : chosenGame
    ? (log.games.find(item => item.id === chosenGame.id) ?? log.games.find(item => item.gameNumber === chosenGame.gameNumber))?.id
    : initialGameNumber == null ? defaultGameId : requestedGame?.id;
  const missingGameNumber = chosenGame && chosenGame !== "all" ? chosenGame.gameNumber : initialGameNumber;
  const game = log.games.find(item => item.id === gameId);
  const gameKeys = useMemo(() => {
    const counts = new Map<number, number>();
    for (const item of log.games) counts.set(item.gameNumber, (counts.get(item.gameNumber) ?? 0) + 1);
    return new Map(log.games.map(item => [item.id, counts.get(item.gameNumber) === 1 ? `game-${item.gameNumber}` : item.id]));
  }, [log]);
  const gameKey = gameId && gameKeys.get(gameId);
  const [moment, setMoment] = useState<{ anchor: BreakdownAnchor; label: string }>();
  const linked = useMemo(() => game && moment ? findBreakdownLogEntry(game.entries, moment.anchor) : undefined, [game, moment]);
  const [search, setSearch] = useState("");
  const [logFormat,setLogFormat]=useState<"chapters"|"transcript">("chapters");
  const [chapterFilter,setChapterFilter]=useState<ChapterFilter>("all");
  const chapters=useMemo(()=>game ? atlasTurnChapters(game) : [],[game]);
  const canUseChapters=chapters.some(c=>c.turn || c.markers.length || c.showdowns.length);
  const [page, setPage] = useState(0);
  const [copyStatus, setCopyStatus] = useState("");
  const copyGeneration = useRef(0);
  const listRef = useRef<HTMLOListElement>(null);
  const allEntries = useMemo(() => log.games.flatMap((game) => game.entries.map((entry) => ({ ...entry, gameId: game.id, gameNumber: game.gameNumber }))), [log]);
  const query = search.trim().toLocaleLowerCase();
  const showChapters=canUseChapters && logFormat==="chapters" && !query && !!game?.entries.length;
  const entries = useMemo(() => allEntries.filter((entry) => (!gameId || entry.gameId === gameId)
    && (!query || `${entry.text} ${entry.actor ?? ""}`.toLocaleLowerCase().includes(query))), [allEntries, gameId, query]);
  const lastPage = Math.max(0, Math.ceil(entries.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * PAGE_SIZE;
  const visible = entries.slice(start, start + PAGE_SIZE);
  useEffect(() => {
    copyGeneration.current += 1;
    setCopyStatus("");
    listRef.current?.scrollTo({ top: 0 });
  }, [gameKey, query, currentPage]);
  const highlighted = useRef<HTMLLIElement>(null);
  const focusJump = useRef(false);
  useEffect(() => {
    if (moment) highlighted.current?.scrollIntoView({ block: "nearest" });
    if (moment && focusJump.current) {
      (highlighted.current ?? listRef.current)?.focus({preventScroll:true});
      focusJump.current=false;
    }
  }, [moment, view]);
  function selectGame(id: string) {
    const selected = log.games.find(item => item.id === id);
    setChosenGame(selected ? { gameNumber: selected.gameNumber, id: selected.id } : "all");
    setPage(0); setMoment(undefined);
    if (!id) setView("log");
  }
  function showMoment(anchor: BreakdownAnchor, label: string, target=game) {
    if (!target) return;
    const match = findBreakdownLogEntry(target.entries, anchor);
    setSearch(""); setView("log"); setLogFormat("transcript"); setChapterFilter("all");
    setPage(match ? Math.floor(target.entries.indexOf(match.entry) / PAGE_SIZE) : 0);
    setMoment({ anchor, label });
  }
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !initialPractice || !game || loading || failed) return;
    restored.current = true;
    if (initialPractice.anchor && !game.breakdown?.markers.some(marker => marker.id === initialPractice.markerId)) {
      showMoment(initialPractice.anchor, initialPractice.question || initialPractice.label);
    }
  }, [initialPractice, game, loading, failed]);
  async function copy() {
    const generation = ++copyGeneration.current;
    const copied = await copyAtlasGameLog(log, window.riftlite, gameId, search);
    if (copyGeneration.current === generation) setCopyStatus(copied
      ? "Copied to clipboard."
      : "Could not copy. You can select and copy the log text below.");
  }
  if (loading) return <p className="atlas-game-log-empty" role="status">{initialGameNumber == null ? "Loading captured game log…" : `Loading Game ${initialGameNumber}…`}</p>;
  if (failed) return <div className="atlas-game-log-empty"><p role="alert">The saved game log could not be opened.</p>
    {onRetry && <button type="button" className="secondary" onClick={onRetry}>Try again</button>}</div>;
  if (gameId === undefined && missingGameNumber != null) return <div className="atlas-review-pending">
    <p role="status">{preview
      ? `The capture hasn’t retained a log for Game ${missingGameNumber} yet. Check Review → Matches after the series.`
      : `Game ${missingGameNumber} isn’t available in the saved capture yet.`}</p>
    {onRetry && <button type="button" className="secondary" onClick={onRetry}>Check again</button>}
    {log.games.length > 0 && <div className="atlas-game-log-games" role="group" aria-label="Other captured games">
      {log.games.map(other => <button type="button" key={gameKeys.get(other.id)} onClick={() => selectGame(other.id)}>View Game {other.gameNumber}</button>)}
    </div>}
  </div>;
  if (!allEntries.length && !hasBreakdown) return <p className="atlas-game-log-empty">No game log was saved for this match. Logs are available when the Atlas replay capture has been kept.</p>;
  return (
    <div className="atlas-game-log-content" data-review={hasBreakdown || undefined}>
      {preview && <p className="atlas-game-log-note atlas-review-preview">The series is still being recorded. You can review the full capture after the match.</p>}
      {initialView === "breakdown" && game && !game.breakdown && <p className="atlas-game-log-note">Only the game log is available for Game {game.gameNumber}.</p>}
      {log.games.length > 1 ? (
        <div className="atlas-game-log-games" role="group" aria-label="Log game">
          <button type="button" aria-pressed={!gameId} onClick={() => selectGame("")}>All games</button>
          {log.games.map((game) => <button type="button" key={gameKeys.get(game.id)} aria-pressed={gameId === game.id} onClick={() => selectGame(game.id)}>Game {game.gameNumber}</button>)}
        </div>
      ) : null}
      {!preview && <AtlasOpeningComparison games={log.games} match={match} onJump={(target,anchor,label)=>{
        focusJump.current=true; selectGame(target.id); showMoment(anchor,label,target);
      }}/>}
      {hasBreakdown && !gameId ? <p className="atlas-game-log-note">Choose a game to see its breakdown beside the log.</p> : null}
      {game?.breakdown && <div className="atlas-review-switch" role="group" aria-label="Review view">
        <button type="button" aria-pressed={view === "breakdown"} onClick={() => setView("breakdown")}>Game breakdown</button>
        <button type="button" aria-pressed={view === "log"} onClick={() => setView("log")}>Game log</button>
      </div>}
      <div className="atlas-review-layout" data-split={!!game?.breakdown} data-view={view}>
      {game?.breakdown && <section className="atlas-review-insights" aria-label="Game breakdown"><AtlasGameBreakdownPanel key={gameKey} match={match} breakdown={game.breakdown} gameNumber={game.gameNumber} gameId={game.id} source={practiceSource} initialPractice={game === requestedGame && !chosenGame ? initialPractice : undefined} onMoment={showMoment} selectedTurn={moment?.anchor.turn} /></section>}
      <section className="atlas-review-log" aria-label="Game log">
      <h3 className="atlas-review-log-title">Game log</h3>
      {canUseChapters && !!game?.entries.length && <div className="chapter-format" role="group" aria-label="Game log format">
        <button type="button" aria-pressed={showChapters} onClick={()=>{setLogFormat("chapters");setSearch("");setMoment(undefined);}}>Turn chapters</button>
        <button type="button" aria-pressed={!showChapters} onClick={()=>setLogFormat("transcript")}>Original log</button>
      </div>}
      <div className="atlas-game-log-tools">
        <label className="atlas-game-log-search"><Search size={16} aria-hidden="true" /><input type="search" aria-label="Search game log" placeholder="Search cards, players or actions" value={search} onChange={(event) => { setSearch(event.target.value); setMoment(undefined); setPage(0); }} /></label>
        <button type="button" className="secondary" disabled={!entries.length} onClick={() => void copy()}><Copy size={15} /> {query ? "Copy results" : "Copy log"}</button>
      </div>
      {log.partial ? <p className="atlas-game-log-note">Only retained entries are available for this capture. Some parts of the game may be missing.</p> : null}
      {showChapters && <ChapterFilters value={chapterFilter} onChange={value=>{setChapterFilter(value);listRef.current?.scrollTo({top:0});}}/>}
      {moment && <div className="atlas-review-selection"><div role="status"><strong>{moment.label}</strong><small>{linked?.exact ? "Matching log entry" : linked ? "Nearby log entry" : "No matching entry was retained."}</small></div>
        {game && practiceSource && <SavePracticeMoment key={JSON.stringify([game.id,moment.anchor.logId,moment.anchor.at,moment.anchor.turn])} target={{...practiceSource, gameId:game.id, gameNumber:game.gameNumber, anchor:{turn:moment.anchor.turn, at:moment.anchor.at, logId:moment.anchor.logId}, label:moment.label}} />}
        {onSeek && game && (moment.anchor.at != null || moment.anchor.turn != null) && (!canSeek || canSeek(game.gameNumber, moment.anchor)) &&
          <button type="button" className="secondary" onClick={() => onSeek(game.gameNumber, moment.anchor)}>Open replay here</button>}
      </div>}
      <div className="atlas-game-log-summary"><span>{showChapters?`${chapters.filter(c=>c.turn).length} recorded turns · `:""}{entries.length.toLocaleString()} {query ? "matching " : ""}entries · oldest first</span><span role="status">{copyStatus}</span></div>
      <ol className="atlas-game-log-entries" ref={listRef} aria-label="Captured game log" tabIndex={0}>
        {showChapters && game ? <AtlasTurnChapterRows key={gameKey} chapters={chapters} game={game} filter={chapterFilter} onJump={(anchor,label)=>{focusJump.current=true;showMoment(anchor,label);}}/> : visible.map((entry, index) => (
          <li key={`${gameKeys.get(entry.gameId)}:${entry.id}`} ref={linked?.entry.id === entry.id ? highlighted : undefined} tabIndex={linked?.entry.id===entry.id ? -1 : undefined} data-highlighted={linked?.entry.id === entry.id || undefined} data-turn={/^(?:turn\s+\d+|.+['’]s turn\b)/i.test(entry.text)}>
            {log.games.length > 1 && (index === 0 || visible[index - 1].gameId !== entry.gameId) ? <div className="atlas-game-log-divider">Game {entry.gameNumber}</div> : null}
            <div className="atlas-game-log-line"><time>{entry.time || "—"}</time><p>{atlasGameLogActor(entry) ? <strong>{entry.actor} · </strong> : null}{entry.text}</p></div>
          </li>
        ))}
        {!entries.length ? <li className="atlas-game-log-empty">{query ? "No entries match your search." : "No log entries were retained for this game."}</li> : null}
      </ol>
      {!showChapters && entries.length > PAGE_SIZE ? <nav className="atlas-game-log-pages" aria-label="Game log pages">
        <button type="button" className="secondary" disabled={currentPage === 0} onClick={() => { setMoment(undefined); setPage(currentPage - 1); }}>Previous</button>
        <span>{start + 1}–{Math.min(start + PAGE_SIZE, entries.length)} of {entries.length.toLocaleString()}</span>
        <button type="button" className="secondary" disabled={currentPage === lastPage} onClick={() => { setMoment(undefined); setPage(currentPage + 1); }}>Next</button>
      </nav> : null}
      </section>
      </div>
    </div>
  );
}
