import { useId, useState } from "react";
import { Bookmark } from "lucide-react";
import { matchingPracticeMoments, savePracticeMoment, type PracticeMoment } from "./savedPracticeMoments";

type Target = Omit<PracticeMoment, "savedAt" | "question">;
export function SavePracticeMoment({ target, initialQuestion = "" }: { target: Target; initialQuestion?: string }) {
  const fieldId = useId();
  const [editing, setEditing] = useState(false);
  const [question, setQuestion] = useState(initialQuestion);
  const [message, setMessage] = useState("");
  function open() {
    setMessage("");
    try {
      const [existing] = matchingPracticeMoments(target, localStorage);
      setQuestion(existing?.question ?? initialQuestion);
    } catch { setQuestion(initialQuestion); }
    setEditing(true);
  }
  function save() {
    try {
      savePracticeMoment({ ...target, question: question.trim(), savedAt: Date.now() });
      setMessage("Saved for practice on Home.");
      setEditing(false);
    } catch { setMessage("Couldn’t save on this device. Your question is still here."); }
  }
  return <div className="practice-save">
    {editing ? <div className="practice-save-editor">
      <label htmlFor={fieldId}>What would you like to practise?</label>
      <input autoFocus id={fieldId} maxLength={320} value={question} placeholder="Could I have left two runes open?"
        onChange={event => setQuestion(event.target.value)} onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); save(); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setEditing(false); }
        }} />
      <div className="row-actions"><button type="button" className="primary" onClick={save}>Save for practice</button>
        <button type="button" className="secondary" onClick={() => setEditing(false)}>Cancel</button></div>
    </div> : <button type="button" className="secondary" onClick={open}><Bookmark size={14} aria-hidden />Save this moment for practice</button>}
    {message && <small role="status">{message}</small>}
  </div>;
}

