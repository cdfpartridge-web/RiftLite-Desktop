import React, { useEffect, useState } from "react";
import { checklistDomains, type ChecklistRow } from "../shared/deckChecklist";

export function DeckChecklist({ deckId }: { deckId: string }) {
  const [rows, setRows] = useState<ChecklistRow[] | null>(null);
  const [choices, setChoices] = useState<Record<string,string>>({});
  const [message, setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const [open,setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    window.riftlite.getDeckChecklist(deckId).then(result => { if (active) setRows(result); }).catch(() => { if (active) setMessage("Couldn’t read this deck. Close the checklist and try again."); });
    return () => { active = false; };
  },[deckId,open]);
  async function save() {
    setBusy(true);
    try { const path = await window.riftlite.exportDeckPrepPdf(deckId, undefined, choices); setMessage(path ? "Deck checklist PDF saved." : ""); }
    catch { setMessage("Couldn’t save the checklist. Choose a writable folder and try again."); }
    finally { setBusy(false); }
  }
  return <details className="deck-checklist" onToggle={e => setOpen(e.currentTarget.open)}><summary>Print deck checklist</summary>
    {open && <><p>Check the printing for each card before exporting your PDF. A card with no confirmed printing will be labelled unverified.</p>
      {!rows && !message && <p role="status">Reading deck…</p>}
      {rows && <><div className="deck-checklist-rows">{rows.map(row => {
        const code = choices[row.key] ?? row.selected;
        const card = row.prints.find(print => print.code === code);
        return <label key={row.key}><span><strong>{row.qty} × {row.name}</strong><small>{row.section}{card ? " · "+checklistDomains(card.domains) : ""}</small></span>
        {row.prints.length ? <select aria-label={row.section + " printing for " + row.name} value={code} onChange={e => setChoices({...choices,[row.key]:e.target.value})}><option value="">Choose a printing</option>{row.prints.map(print=><option key={print.code} value={print.code}>{print.code} · {print.set} · {print.rarity}</option>)}</select> : <small>Unverified{row.supplied ? " · " + row.supplied : ""}</small>}</label>;
      })}</div><button type="button" className="secondary" disabled={busy || !rows.length} onClick={save}>Save checklist PDF</button></>}
      {message && <p role="status">{message}</p>}</>}
  </details>;
}
