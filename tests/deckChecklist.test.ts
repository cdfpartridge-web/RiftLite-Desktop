import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { deckChecklistHtml, deckChecklistRows } from "../src/shared/deckChecklist";
import type { DeckSnapshot } from "../src/shared/types";
const catalog = JSON.parse(readFileSync("resources/deck_checklist_prints.json","utf8"));
const deck: DeckSnapshot = {title:"Sett",legend:"Sett, The Boss",legendKey:"",sourceUrl:"",sourceKey:"",
  battlefields:[],runes:[],mainDeck:[{name:"Fury Rune",qty:3,cardId:"OGN-007a"}, {name:"Pillaged Armory",qty:2,cardId:"RAD-073"}],
  sideboard:[{name:"Test <card>",qty:1}]};
describe("printable card checklist",() => {
  it("retains sections and quantities, resolves an exact alternate and avoids choosing a printing on name alone",()=>{
    const rows=deckChecklistRows(deck,catalog);
    expect(rows.map(row=>[row.section,row.qty])).toEqual([["Legend",1],["Main deck",3],["Main deck",2],["Sideboard",1]]);
    expect(rows[0].prints.some(p=>p.code==="OGN-269")).toBe(true);
    expect(rows[0].selected).toBe("");
    expect(rows[1].selected).toBe("OGN-007A");
    const html=deckChecklistHtml(deck.title,rows,{[rows[0].key]:"OGN-269"});
    expect(html).toContain("Origins"); expect(html).toContain("Rare"); expect(html).toContain("Orange · Body");
    expect(html).toContain("Test &lt;card&gt;"); expect(html).toContain("Unverified");
    expect(html).toContain("Main deck · 5");
  });
});
