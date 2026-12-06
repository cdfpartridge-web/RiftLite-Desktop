import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Clipboard, Flag, X } from "lucide-react";
import type { AtlasGameBreakdown } from "../shared/atlasGameBreakdown";
import type { PracticeCard, PracticePosition } from "../shared/atlasDecisionPractice";
import { ReviewCardThumbnail } from "./ReviewCardThumbnail";
import "./styles/atlas-decision-practice.css";

type Marker = AtlasGameBreakdown["markers"][number];

function cardText(card: PracticeCard) { return card.name + (card.exhausted ? " (exhausted)" : ""); }

function positionText(position: PracticePosition, game: number, question: string, includeHand: boolean) {
  const lines = [`RiftLite · Game ${game}${position.turn ? ` · Turn ${position.turn}` : ""}`];
  if (position.active) lines.push(`Active player: ${position.active}`);
  for (const [index, seat] of position.seats.entries()) {
    lines.push(index === 0 ? "Player" : "Opponent");
    if (seat.score !== undefined) lines.push(`Score: ${seat.score}`);
    if (seat.readyRunes !== undefined) lines.push(`Ready runes: ${seat.readyRunes}`);
    for (const area of seat.areas) if (area.cards.length) lines.push(`${area.label}: ${area.cards.map(cardText).join(", ")}`);
  }
  if (position.chain?.length) lines.push(`Chain: ${position.chain.join(", ")}`);
  const hand=position.seats[0].hand;
  if (includeHand && hand) lines.push(`Player’s hand: ${hand.length ? hand.map(cardText).join(", ") : "Empty"}`);
  lines.push(question.trim() || "What would you do here, and why?");
  return lines.join("\n");
}

function Cards({ cards }: { cards: PracticeCard[] }) {
  return <ul className="decision-practice-cards">{cards.map((card,index)=><li key={index}>
    <ReviewCardThumbnail name={card.name}/><span>{card.name}{card.exhausted && <small>Exhausted</small>}</span>
  </li>)}</ul>;
}

function Position({ position }: { position: PracticePosition }) {
  return <section className="decision-practice-position" aria-label="Position before the marker">
    <div className="decision-practice-seats">{position.seats.map((seat,index)=><section key={index} aria-label={index===0?"Your board":"Opponent’s board"}>
      <h3>{index===0?"You":"Opponent"}</h3>
      <p className="decision-practice-stats">{seat.score!==undefined && <span><b>{seat.score}</b> points</span>}
        {seat.readyRunes!==undefined && <span><b>{seat.readyRunes}</b> ready {seat.readyRunes===1?"rune":"runes"}</span>}</p>
      {seat.areas.filter(area=>area.cards.length).map(area=><div key={area.label}><h4>{area.label}</h4><Cards cards={area.cards}/></div>)}
      {!seat.areas.some(area=>area.cards.length) && <p>{seat.areas.length ? "No cards in the recorded board areas." : "Board areas unavailable."}</p>}
    </section>)}</div>
    {position.chain?.length ? <p><strong>Chain</strong> {position.chain.join(" → ")}</p> : null}
    <section className="decision-practice-hand"><h3>Your hand</h3>{position.seats[0].hand?.length
      ? <Cards cards={position.seats[0].hand}/> : <p>{position.seats[0].hand ? "Your hand was empty." : "Your hand wasn’t captured here."}</p>}</section>
  </section>;
}

export function AtlasDecisionPracticeDialog({marker, game, savedQuestion, onClose}: {marker:Marker;game:number;savedQuestion?:string;onClose:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null);
  const title=useRef<HTMLHeadingElement>(null);
  const response=useRef<HTMLTextAreaElement>(null);
  const practice=marker.practice, position=practice?.position;
  const storageKey=practice?.matchId ? "riftlite.decision-practice.v1."+JSON.stringify([practice.matchId,marker.id]) : undefined;
  const [answer,setAnswer]=useState(()=>{try{return (storageKey && localStorage.getItem(storageKey)) || "";}catch{return "";}});
  const [saveMessage,setSaveMessage]=useState("");
  const [revealed,setRevealed]=useState(false);
  const [includeHand,setIncludeHand]=useState(false);
  const [question,setQuestion]=useState("");
  const [copyMessage,setCopyMessage]=useState("");
  const revealHeading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    const d=ref.current, opener=document.activeElement instanceof HTMLElement ? document.activeElement : null;
    d?.showModal();title.current?.focus();
    return ()=>{d?.close();if(opener?.isConnected)opener.focus({preventScroll:true});};
  },[]);
  useEffect(()=>{if(revealed)revealHeading.current?.focus();},[revealed]);

  function reveal(){
    const line=answer.trim();if(!line) return;
    let saved=false;
    if(storageKey)try{localStorage.setItem(storageKey,line);saved=true;}catch{/* Keep the response in this exercise if storage is full. */}
    setSaveMessage(saved?"Saved on this device.":"Your answer is available until you close this exercise.");
    setRevealed(true);
  }
  function clearAnswer(){
    if(storageKey)try{localStorage.removeItem(storageKey);}catch{setSaveMessage("Couldn’t clear the saved answer. Try again.");return;}
    setAnswer("");setRevealed(false);setSaveMessage("Answer cleared.");
    requestAnimationFrame(()=>response.current?.focus());
  }
  async function copy(){
    if(!position) return;
    try {
      const ok=await window.riftlite.writeClipboardText(positionText(position,game,question,includeHand));
      setCopyMessage(ok?"Position copied.":"Couldn’t copy the position. Try again.");
    } catch {setCopyMessage("Couldn’t copy the position. Try again.");}
  }
  const turn=position?.turn ?? marker.turn;
  return createPortal(<dialog ref={ref} className="decision-practice-dialog" aria-labelledby="decision-practice-title"
    onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}
    onCancel={e=>{e.preventDefault();e.stopPropagation();onClose();}}>
    <header><div><p><Flag size={13} aria-hidden/> Game {game}{turn ? ` · Turn ${turn}` : ""}{position?.active ? ` · ${position.active==="You"?"Your turn":"Opponent’s turn"}` : ""}</p>
      <h2 id="decision-practice-title" ref={title} tabIndex={-1}>What would you do here?</h2></div>
      <button type="button" className="secondary" onClick={onClose} aria-label="Close practice"><X size={16} aria-hidden/> Close</button></header>
    <div className="decision-practice-body">
      {savedQuestion && <p><strong>Your practice question</strong><br/>{savedQuestion}</p>}
      {position ? <Position position={position}/> : <p className="decision-practice-unavailable">The board at this marker wasn’t captured clearly enough to reconstruct. You can still write down what you remember and compare it with your note.</p>}
      {!revealed ? <form onSubmit={e=>{e.preventDefault();reveal();}} className="decision-practice-answer">
        <label htmlFor="decision-practice-line">Your play and why</label>
        <textarea id="decision-practice-line" ref={response} maxLength={2000} rows={3} value={answer}
          placeholder="Would you contest now, or keep your runes open? What are you playing around?"
          onChange={e=>{setAnswer(e.target.value);setSaveMessage("");}}/>
        <div><button type="submit" className="primary" disabled={!answer.trim()}>Reveal the recorded play <ArrowRight size={15} aria-hidden/></button></div>
      </form> : <section className="decision-practice-reveal" aria-label="Recorded play">
        <h3 ref={revealHeading} tabIndex={-1}>Your play and why</h3><p>{answer.trim()}</p>
        <h3>Your original note</h3><p>{marker.note || "You didn’t write a note with this marker."}</p>
        {!marker.note && marker.label && !/^(?:decision|replay) marker$/i.test(marker.label) && <p>{marker.label}</p>}
        <h3>What happened next</h3>{practice?.following.length ? <ol>{practice.following.map((text,i)=><li key={i}>{text}</li>)}</ol>
          : <p>No later plays were retained at this marker.</p>}
        <div><button className="secondary" type="button" onClick={()=>{setRevealed(false);requestAnimationFrame(()=>response.current?.focus());}}>Edit answer</button>
          <button type="button" className="secondary" onClick={clearAnswer}>Clear answer</button></div>
      </section>}
      {saveMessage && <p className="decision-practice-status" role="status">{saveMessage}</p>}
      {position && <details className="decision-practice-share"><summary>Share this position</summary>
        <label>Question for your coach<input maxLength={320} value={question} onChange={e=>{setQuestion(e.target.value);setCopyMessage("");}} placeholder="What would you do here, and why?"/></label>
        {position.seats[0].hand && <label className="decision-practice-opt"><input type="checkbox" checked={includeHand} onChange={e=>{setIncludeHand(e.target.checked);setCopyMessage("");}}/>Include my hand</label>}
        <button type="button" className="secondary" onClick={()=>void copy()}><Clipboard size={14} aria-hidden/> Copy position for a coach</button>
        <span role="status">{copyMessage}</span>
      </details>}
    </div>
  </dialog>,document.body);
}
