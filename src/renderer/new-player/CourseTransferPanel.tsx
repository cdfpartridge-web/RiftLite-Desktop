import React, { useRef, useState } from "react";
import { decodeCourseTransfer, encodeCourseTransfer, type CourseTransfer } from "../../shared/newPlayerTransfer";
import { nextGuidedLesson } from "../../shared/newPlayerProgress";
import "./CourseTools.css";

export function CourseTransferPanel({ current, preview, accept, copy }: {
  current: CourseTransfer; preview: (data: CourseTransfer) => CourseTransfer; accept: (data: CourseTransfer) => void; copy: (text: string) => Promise<void>;
}) {
  const [incoming, setIncoming] = useState("");
  const [selection, setSelection] = useState<CourseTransfer | null>(null);
  const [outgoing, setOutgoing] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pasteVersion = useRef(0);
  const merged = selection ? preview(selection).course : null;
  const next = merged && nextGuidedLesson(merged);
  async function share() {
    setBusy(true);
    try {
      const code = await encodeCourseTransfer(current.course, current.quiz);
      setOutgoing(code);
      try { await copy(code); setMessage("Progress code copied. Paste it into Learn Riftbound on the other device."); }
      catch { setMessage("Select the progress code below and copy it."); }
    } catch { setMessage("Couldn’t create a code on this device. Your course progress is still here."); }
    finally { setBusy(false); }
  }
  async function inspect() {
    const revision = pasteVersion.current;
    setBusy(true);
    try { const data = await decodeCourseTransfer(incoming); if (revision === pasteVersion.current) { setSelection(data); setMessage(""); } }
    catch (e) { if (revision === pasteVersion.current) setMessage(e instanceof Error ? e.message : "That code could not be read."); }
    finally { setBusy(false); }
  }
  return <details className="nph-course-tools"><summary>Continue on another device</summary>
    <p>Copy your progress code to take your guided lessons, read topics and quiz answers with you. On the other device, open Your path and paste it here.</p>
    <button type="button" className="nph-secondary" disabled={busy} onClick={share}>Copy my progress code</button>
    {outgoing && <label>Your progress code<textarea aria-label="Your progress code" readOnly value={outgoing} rows={2} onFocus={e => e.target.select()} /></label>}
    <label>Code from another device<textarea aria-label="Code from another device" value={incoming} rows={2} maxLength={160000} spellCheck={false} onChange={e => { pasteVersion.current++; setIncoming(e.target.value); setSelection(null); setMessage(""); }} /></label>
    <button type="button" className="nph-secondary" disabled={busy || !incoming.trim()} onClick={inspect}>Preview progress</button>
    {merged && selection && <div><p>{merged.completedLessonIds.length} guided lessons completed · {merged.readTopicIds.length} topics read. {next ? `Continue with ${next.title}, step ${(merged.lessons[next.id]?.actions.length ?? 0) + 1}.` : "You’ve completed the guided lessons."}</p>
    <button type="button" className="nph-primary" onClick={() => { accept(selection); setSelection(null); setIncoming(""); setMessage("Progress imported. Your path is ready to continue."); }}>Use this progress</button></div>}
    {message && <p role="status">{message}</p>}
  </details>;
}
