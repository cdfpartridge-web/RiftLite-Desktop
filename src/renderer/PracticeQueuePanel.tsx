import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Bookmark, Check, Copy } from "lucide-react";
import { atlasBreakdownVideoMoment } from "../shared/atlasMatchGameLog";
import type { MatchDraft, ReplayRecord } from "../shared/types";
import { AtlasGameLogDialog } from "./AtlasGameLogDialog";
import { practiceMomentKey, practiceMomentsChanged, readPracticeMoments, removePracticeMoment, resolvePracticeMatch, type PracticeMoment } from "./savedPracticeMoments";
import "./styles/practice-queue.css";

function getMoments() {
  try { return readPracticeMoments(localStorage); } catch { return []; }
}

export function PracticeQueuePanel({ matches, replays, onOpenReplay }: {
  matches: MatchDraft[]; replays: ReplayRecord[]; onOpenReplay: (id: string, timeMs?: number) => void;
}) {
  const [moments, setMoments] = useState(getMoments);
  const [opened, setOpened] = useState<PracticeMoment>();
  const [message, setMessage] = useState("");
  useEffect(() => {
    const refresh = () => setMoments(getMoments());
    window.addEventListener(practiceMomentsChanged, refresh);
    window.addEventListener("storage", refresh);
    return () => { window.removeEventListener(practiceMomentsChanged, refresh); window.removeEventListener("storage", refresh); };
  }, []);
  const match = opened && resolvePracticeMatch(opened, matches);
  const segments = useMemo(() => {
    const ids = new Set(match?.combinedFromMatchIds?.length ? match.combinedFromMatchIds : [match?.id]);
    return replays.filter(replay => ids.has(replay.matchId) && !replay.deletedAt && replay.matchSnapshot?.keepReplay !== false)
      .map(replay => ({ matchId: replay.matchId, replay }));
  }, [match, replays]);

  async function copyQuestion(moment: PracticeMoment, source?: MatchDraft) {
    const context = [source && `${source.myChampion || "You"} vs ${source.opponentChampion || "Opponent"}`, `Game ${moment.gameNumber}`];
    if (moment.anchor?.turn) context.push(`Turn ${moment.anchor.turn}`);
    if (moment.anchor?.at != null) context.push(new Date(moment.anchor.at).toLocaleTimeString("en-GB"));
    const text = context.filter(Boolean).join(" · ") + "\n" + (moment.question || moment.label);
    try {
      setMessage(await window.riftlite.writeClipboardText(text) ? "Question and game position copied." : "Couldn’t copy the question. Try again.");
    } catch { setMessage("Couldn’t copy the question. Try again."); }
  }
  function remove(moment: PracticeMoment) {
    try { removePracticeMoment(moment); setMessage("Removed from your practice list."); }
    catch { setMessage("Couldn’t update the practice list on this device. Try again."); }
  }
  if (!moments.length && !message) return null;
  const next = moments.find(moment => resolvePracticeMatch(moment, matches));
  return <section className="modern-panel practice-queue" aria-label="Saved practice moments">
    <header className="modern-panel-header"><h2><Bookmark size={17} aria-hidden /> Saved for practice</h2>
      {next && <button type="button" className="secondary" onClick={() => setOpened(next)}>Review next <ArrowRight size={15} aria-hidden /></button>}</header>
    <ul>{moments.map(moment => {
      const source = resolvePracticeMatch(moment, matches);
      return <li key={practiceMomentKey(moment)}><div><strong>{moment.question || moment.label}</strong>
        <small>{source ? [source.myChampion || "You", source.opponentChampion || "Opponent"].join(" vs ") : moment.matchId ? "Original match unavailable" : "Waiting for the saved match"} · Game {moment.gameNumber}{moment.anchor?.turn ? ` · Turn ${moment.anchor.turn}` : ""}</small></div>
        {source && <button type="button" className="secondary" onClick={() => setOpened(moment)}>Open</button>}
        <button type="button" className="secondary" onClick={() => void copyQuestion(moment, source)}><Copy size={14} aria-hidden /> Copy question</button>
        <button type="button" className="secondary" onClick={() => remove(moment)} aria-label={`Remove ${moment.question || moment.label} from practice`}><Check size={14} aria-hidden/> Done</button></li>;
    })}</ul>
    {message && <p role="status">{message}</p>}
    {opened && match && <AtlasGameLogDialog key={practiceMomentKey(opened)} match={match} segments={segments} initialGameNumber={opened.gameNumber}
      initialPractice={opened} initialView={opened.anchor && !opened.markerId ? "log" : "breakdown"}
      canSeek={(n,a) => !!atlasBreakdownVideoMoment(match, segments, n, a.at)}
      onSeek={(n,a) => {const frame=atlasBreakdownVideoMoment(match, segments, n, a.at); if(frame){ setOpened(undefined); onOpenReplay(frame.replayId, frame.timeMs); }}}
      onClose={() => setOpened(undefined)} />}
  </section>;
}

