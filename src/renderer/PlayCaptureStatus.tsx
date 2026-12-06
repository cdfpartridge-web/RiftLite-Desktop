import React from "react";
import { Cloud, Film, Mic } from "lucide-react";
import { playCaptureReadiness, type PlayCaptureReadinessInput, type PlayCaptureReadinessItem } from "../shared/playCaptureReadiness";
import "./GameReplayAssets.css";

export function PlayCaptureStatus({ onOpenSetup, ...input }: PlayCaptureReadinessInput & { onOpenSetup: (kind: PlayCaptureReadinessItem["kind"]) => void }) {
  return <div className="play-capture-status" aria-label="Recording status">
    {playCaptureReadiness(input).map((item) => {
      const Icon = item.kind === "web" ? Cloud : item.kind === "video" ? Film : Mic;
      const compactStatus = item.status === "Next recording" ? "Next" : item.status;
      if (item.kind === "video" && input.videoEnabled && !input.videoArmed && !input.videoRecording) {
        return <span key={item.kind} role="status" className="play-arm-video" title={item.detail}><Film size={13} aria-hidden="true" />{item.status}</span>;
      }
      return <button key={item.kind} type="button" onClick={() => onOpenSetup(item.kind)} data-recording={item.recording} aria-label={`${item.label}: ${item.status}. ${item.detail} Open Recording & sharing.`} title={`${item.label}: ${item.status}. ${item.detail} Open Recording & sharing.`}>
        <Icon size={13} aria-hidden="true" /><span className="play-capture-full" aria-hidden="true">{item.label}: <strong>{item.status}</strong></span><strong className="play-capture-compact" aria-hidden="true">{compactStatus}</strong>
      </button>;
    })}
  </div>;
}
