import React, { useState } from "react";
import { NEW_PLAYER_COURSE_VERSION } from "../../shared/newPlayerProgress";
import type { TutorialLesson, TutorialState, TutorialStep } from "../../shared/newPlayerTutorial";
import "./CourseTools.css";

export function LessonReport({ lesson, step, state, copy, openDiscord, pause }: {
  lesson: TutorialLesson; step: TutorialStep; state: TutorialState; copy: (text: string) => Promise<void>; openDiscord?: () => void; pause: () => void;
}) {
  const [detail, setDetail] = useState("");
  const [status, setStatus] = useState("");
  const summary = [`Learn Riftbound · course v${NEW_PLAYER_COURSE_VERSION}`, lesson.title + " (" + lesson.id + ")", `Step ${state.stepIndex + 1} · ${step.title} (${step.id})`, "Expected action: " + step.label, "Input: " + (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches ? "touch" : "mouse or keyboard")].join("\n");
  const report = [summary, detail.trim()].filter(Boolean).join("\n\n");
  return <details className="nph-course-tools" onToggle={event => { if (event.currentTarget.open) pause(); }}><summary>Report this step</summary>
    <p>Your report includes this lesson and the move you were trying to make.</p><pre style={{whiteSpace:"pre-wrap",font:"inherit"}}>{summary}</pre>
    <label>What happened?<textarea rows={2} maxLength={1500} value={detail} onChange={e => { setDetail(e.target.value); setStatus(""); }} /></label>
    <div className="nph-report-actions"><button type="button" className="nph-secondary" onClick={async () => { try { await copy(report); setStatus("Report copied. You can paste it into RiftLite Discord."); } catch { setStatus("Select the report text above and copy your description with it."); } }}>Copy report</button>
    {openDiscord && <button type="button" className="nph-text-button" onClick={openDiscord}>Open RiftLite Discord</button>}</div>
    {status && <p role="status">{status}</p>}</details>;
}
