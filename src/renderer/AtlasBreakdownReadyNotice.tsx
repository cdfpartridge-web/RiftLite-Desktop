import { useEffect, useId, useRef, useState } from "react";
import { ArrowRight, ChartNoAxesCombined } from "lucide-react";
import "./styles/atlas-breakdown-ready.css";

interface AtlasBreakdownReadyNoticeProps {
  gameNumber: number;
  matchup?: string;
  preview?: boolean;
  opening?: boolean;
  onOpen: () => void;
  onSave?: () => void;
  onDismiss: () => void;
}

export function AtlasBreakdownReadyNotice({ gameNumber, matchup, preview = false, opening = false, onOpen, onSave, onDismiss }: AtlasBreakdownReadyNoticeProps) {
  const titleId = useId();
  const previousFocus = useRef<HTMLElement | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const title = `Game ${gameNumber} finished`;

  useEffect(() => {
    setAnnouncement(`${title}. ${matchup ? matchup + ". " : ""}Your game breakdown is ready.`);
  }, [title, matchup]);

  function dismiss() {
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    onDismiss();
  }

  return (
    <aside className="atlas-breakdown-ready" aria-labelledby={titleId}
      onFocus={event => {
        const origin = event.relatedTarget;
        if (origin instanceof HTMLElement && !event.currentTarget.contains(origin)) previousFocus.current = origin;
      }}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }}>
      <ChartNoAxesCombined size={20} aria-hidden="true" className="atlas-breakdown-ready-icon" />
      <div>
        <h2 id={titleId}>{title}</h2>
        {(matchup || preview) && <p>{[matchup, preview ? "Series in progress" : ""].filter(Boolean).join(" · ")}</p>}
        <div className="atlas-breakdown-ready-actions">
          <button type="button" className="atlas-breakdown-ready-open" disabled={opening} aria-busy={opening || undefined} onClick={onOpen}>
            {opening ? "Opening breakdown…" : "View game breakdown"} <ArrowRight size={15} aria-hidden="true" />
          </button>
          {onSave && <button type="button" className="atlas-breakdown-ready-later" onClick={onSave}>Save for practice</button>}
          <button type="button" className="atlas-breakdown-ready-later" onClick={dismiss}>Later</button>
        </div>
      </div>
      <span className="atlas-breakdown-ready-announcement" role="status" aria-atomic="true">{announcement}</span>
    </aside>
  );
}
