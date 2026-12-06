import type { DeckSnapshot } from "./types.js";
import { riftboundCardCodeFromValue, riftboundCompatiblePrintCode } from "./cardIdentity.js";

export interface ChecklistPrint { code: string; names: string[]; set: string; rarity: string; domains: string[]; images: string[]; legend: boolean }
export interface ChecklistRow { key: string; section: string; name: string; qty: number; prints: ChecklistPrint[]; selected: string; supplied: string }

const colours: Record<string,string> = { Fury:"Red", Calm:"Green", Mind:"Blue", Body:"Orange", Chaos:"Purple", Order:"Yellow" };
export function checklistDomains(domains: string[]) {
  return domains.map(domain => colours[domain] ? colours[domain] + " · " + domain : domain).join(" / ") || "Colourless";
}
function normal(name: string) { return name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, ""); }
export function deckChecklistRows(deck: DeckSnapshot, catalog: ChecklistPrint[]): ChecklistRow[] {
  const legend = deck.legendEntry ?? (deck.legend ? { qty: 1, name: deck.legend } : undefined);
  const groups = [
    ["Legend", legend ? [legend] : []], ["Main deck", deck.mainDeck], ["Runes", deck.runes],
    ["Battlefields", deck.battlefields], ["Sideboard", deck.sideboard]
  ] as const;
  return groups.flatMap(([section, entries]) => entries.map((entry,index) => {
    const supplied = riftboundCardCodeFromValue(entry.cardId || "") || riftboundCardCodeFromValue(entry.imageUrl || "");
    const exact = catalog.find(card => card.code === supplied || (!!entry.imageUrl && card.images.some(hash => entry.imageUrl!.includes(hash))))
      ?? catalog.find(card => !!supplied && card.code === riftboundCompatiblePrintCode(supplied));
    const prints = catalog.filter(card => (card === exact || (section !== "Legend" || card.legend) && card.names.some(name => normal(name) === normal(entry.name))));
    const selected = exact?.code ?? (!supplied && prints.length === 1 ? prints[0].code : "");
    return { key: section + "-" + index, section, name: entry.name, qty: entry.qty, prints, selected, supplied };
  }));
}
function text(value: string | number) { return String(value).replace(/[&<>"']/g,c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[c]!); }
export function deckChecklistHtml(title: string, rows: ChecklistRow[], choices: Record<string,string>) {
  const sections = [...new Set(rows.map(row => row.section))];
  const tables = sections.map(section => {
    const entries = rows.filter(row => row.section === section);
    const body = entries.map(row => {
      const choice = Object.hasOwn(choices,row.key) ? choices[row.key] : row.selected;
      const print = row.prints.find(card => card.code === choice);
      return "<tr>" + [row.qty,row.name,print ? checklistDomains(print.domains) : "Unverified",print?.rarity ?? "Unverified",print?.set ?? "Unverified",print?.code ?? (row.supplied || "—")].map(cell => "<td>"+text(cell)+"</td>").join("") + "</tr>";
    }).join("");
    const columns = [6, 28, 24, 14, 14, 14].map(width => '<col style="width:'+width+'%">').join("");
    return '<table><colgroup>'+columns+'</colgroup><thead><tr><th class="section" colspan="6">'+text(section)+' · '+entries.reduce((n,r)=>n+r.qty,0)+'</th></tr><tr>'+["Qty","Card","Colour and domain","Rarity","Set","Print"].map(label=>"<th>"+label+"</th>").join("")+"</tr></thead><tbody>"+body+"</tbody></table>";
  });
  return '<!doctype html><html lang="en-GB"><meta charset="utf-8"><title>'+text(title)+' · deck checklist</title><style>*{box-sizing:border-box}body{font:10pt/1.3 Segoe UI,Arial,sans-serif;color:#152d36;margin:5mm}h1{font-size:19pt;margin:.25em 0}p{margin:.2em 0 .8em}table{width:100%;border-collapse:collapse;margin-bottom:3mm;table-layout:fixed}thead{display:table-header-group}tr{break-inside:avoid}th,td{text-align:left;border-bottom:1px solid #bfccce;padding:1mm;overflow-wrap:anywhere}th{font-size:8pt;color:#334c52}.section{font-size:11pt;background:#e1efeb;color:#174b43}</style><h1>'+text(title)+'</h1><p>RiftLite deck checklist</p>'+tables.join("")+"</html>";
}
