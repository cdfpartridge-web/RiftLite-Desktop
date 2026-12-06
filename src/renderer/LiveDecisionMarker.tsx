import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Bookmark, Check, GripVertical } from "lucide-react";
import { useOwnedPointerGesture } from "./useOwnedPointerGesture";
import { DEFAULT_MARKER_POSITION, LIVE_DECISION_MARKER_POSITION_KEY, markerPixels, markerPositionAt, parseMarkerPosition, type MarkerBounds, type MarkerPosition } from "./liveDecisionMarkerPosition";

type LiveDecisionMarkerProps = {
  onMark: () => string | null;
  onNoteChange: (bookmarkId: string, note: string) => void;
  onSavePractice?: (bookmarkId: string, note: string) => boolean;
  onReturnToGame: () => void;
};

export function LiveDecisionMarker({ onMark, onNoteChange, onSavePractice, onReturnToGame }: LiveDecisionMarkerProps) {
  const [saveError, setSaveError] = useState(false);
  const [note, setNote] = useState<{ id: string; text: string } | null>(null);
  const noteId = note?.id;
  const editorId = useId();
  const editor = useRef<HTMLDivElement>(null);
  const [hotkey, setHotkey] = useState("");
  useEffect(() => {
    let current = true;
    const unsubscribe = window.riftlite.onDecisionShortcutChanged(label => { current = false; setHotkey(label); });
    void window.riftlite.getDecisionShortcutLabel().then(label => { if (current) setHotkey(label); }).catch(() => undefined);
    return () => { current = false; unsubscribe(); };
  }, []);
  const button = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<MarkerPosition>(() => {
    try { return parseMarkerPosition(window.localStorage.getItem(LIVE_DECISION_MARKER_POSITION_KEY)); }
    catch { return { ...DEFAULT_MARKER_POSITION }; }
  });
  const positionRef = useRef(position);
  const [bounds, setBounds] = useState<MarkerBounds | null>(null);
  const boundsRef = useRef(bounds);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; origin: MarkerPosition; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const { start, cancel } = useOwnedPointerGesture();

  function update(next: MarkerPosition, persist = false) {
    positionRef.current = next;
    setPosition(next);
    if (persist) {
      try { window.localStorage.setItem(LIVE_DECISION_MARKER_POSITION_KEY, JSON.stringify(next)); }
      catch { /* Positioning still works when local preferences cannot be written. */ }
    }
  }

  useLayoutEffect(() => {
    const element = button.current, frame = element?.parentElement;
    if (!element || !frame) return;
    const measure = () => {
      if (!frame.clientWidth || !frame.clientHeight) return;
      const next = { width: frame.clientWidth, height: frame.clientHeight, buttonWidth: element.offsetWidth, buttonHeight: element.offsetHeight };
      boundsRef.current = next;
      setBounds(next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    window.addEventListener("blur", cancel);
    return () => { window.removeEventListener("blur", cancel); cancel(); };
  }, [cancel]);

  useEffect(() => {
    if (!noteId) return;
    const dismiss = () => setNote(null);
    const dismissOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !editor.current?.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("blur", dismiss);
    };
  }, [noteId]);

  function finishNote() {
    setNote(null);
    onReturnToGame();
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary || !boundsRef.current) return;
    cancel();
    event.stopPropagation();
    suppressClick.current = false;
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: positionRef.current, moved: false };
    const cancelDrag = () => {
      const current = drag.current;
      drag.current = null;
      suppressClick.current = true;
      setDragging(false);
      if (current) update(current.origin);
    };
    start({ target: event.currentTarget, pointerId: event.pointerId,
      onMove: (move) => {
        const current = drag.current, area = boundsRef.current;
        if (!current || !area) return;
        const dx = move.clientX - current.startX, dy = move.clientY - current.startY;
        if (!current.moved && Math.hypot(dx, dy) < 6) return;
        current.moved = true;
        suppressClick.current = true;
        move.preventDefault();
        setDragging(true);
        const origin = markerPixels(current.origin, area);
        update(markerPositionAt({ x: origin.x + dx, y: origin.y + dy }, area));
      },
      onEnd: (end) => {
        if (end.type === "pointercancel") { cancelDrag(); return; }
        const current = drag.current;
        drag.current = null;
        setDragging(false);
        if (current?.moved) update(positionRef.current, true);
      },
      onCancel: cancelDrag
    });
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape" && drag.current) { event.preventDefault(); event.stopPropagation(); cancel(); return; }
    const area = boundsRef.current;
    if (!area || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
    if (event.key === "Home") { update({ ...DEFAULT_MARKER_POSITION }, true); return; }
    const pixels = markerPixels(positionRef.current, area), distance = event.shiftKey ? 40 : 10;
    update(markerPositionAt({ x: pixels.x + (event.key === "ArrowLeft" ? -distance : event.key === "ArrowRight" ? distance : 0), y: pixels.y + (event.key === "ArrowUp" ? -distance : event.key === "ArrowDown" ? distance : 0) }, area), true);
  }

  const pixels = bounds ? markerPixels(position, bounds) : null;
  const editorWidth = Math.min(232, bounds?.width ?? 232);
  const editorLeft = bounds && pixels ? Math.max(0, Math.min(pixels.x, bounds.width - editorWidth - 8)) : undefined;
  const editorAbove = bounds && pixels && pixels.y + bounds.buttonHeight + 44 > bounds.height;
  return <>
    {dragging && <div className="enhanced-insights-marker-drag-shield" aria-hidden="true" />}
    <button ref={button} type="button" className="enhanced-insights-live-marker" data-dragging={dragging}
      style={pixels ? { left: pixels.x, top: pixels.y, right: "auto" } : undefined}
      onPointerDown={startDrag} onKeyDown={moveWithKeyboard}
      onClick={(event) => {
        if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; event.preventDefault(); event.stopPropagation(); return; }
        setSaveError(false);
        const id = onMark();
        setNote(id ? { id, text: "" } : null);
      }}
      title={`Bookmark this play and add an optional note.${hotkey ? ` Use ${hotkey} for a quick bookmark.` : ""} Drag to move.`}
      aria-label="Bookmark play" aria-expanded={Boolean(note)} aria-controls={note ? editorId : undefined}
      aria-description="Saves this moment and opens an optional note. Use the arrow keys to move the button or Home to reset its position.">
      <GripVertical size={13} className="enhanced-insights-marker-grip" aria-hidden="true" />
      <Bookmark size={15} aria-hidden="true" />Bookmark play
    </button>
    {note && <div key={note.id} ref={editor} id={editorId} role="group" aria-label="Play bookmarked" className="live-bookmark-note"
      style={{ width: editorWidth, left: editorLeft, right: pixels ? undefined : 8,
        ...(editorAbove && bounds && pixels ? { bottom: bounds.height - pixels.y + 4 } : { top: pixels && bounds ? pixels.y + bounds.buttonHeight + 4 : 52 }) }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setNote(null); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || (event.key !== "Escape" && event.key !== "Enter") || (event.key === "Enter" && event.target instanceof HTMLButtonElement)) return;
        event.preventDefault();
        event.stopPropagation();
        finishNote();
      }}>
      <input autoFocus autoComplete="off" type="text" aria-label="Bookmark note" placeholder="Add a note…"
        aria-description="Saved as you type. Press Enter or Escape to return to the game." value={note.text}
        onChange={event => {
          const text = event.target.value;
          onNoteChange(note.id, text);
          setNote({ id: note.id, text });
        }} />
      {onSavePractice && <button type="button" aria-label="Save this moment for practice" title="Save this moment for practice" onClick={() => {
        if (onSavePractice(note.id, note.text)) finishNote(); else setSaveError(true);
      }}><Bookmark size={16} aria-hidden="true" /><span>Practise later</span></button>}
      {saveError && <small role="alert">Couldn’t save for practice.</small>}
      <button type="button" aria-label="Close note" title="Done" onClick={finishNote}><Check size={16} aria-hidden="true" /></button>
    </div>}
  </>;
}
