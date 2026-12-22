// The duplicate finder (similar.ts) runs while a run is locked, so it looks
// names up instead of comparing every pair. It must answer what the plain
// pairwise comparison did.

import { describe, expect, it } from "vitest";
import { SIMILAR_LISTED, SIMILAR_PANES, SIMILAR_SHARE, similarFinder } from "../src/similar";
import type { LedgerLite } from "../src/types";

function plain(rows: LedgerLite[]): (e: LedgerLite) => { ledger_id: string; why: string }[] {
  const words = (m: string) => new Set(m.toLowerCase().replace(/sb-f\d+/g, " ").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
  const named = (m: string) => new Set((m.match(/SB-F\d+/gi) ?? []).map((x) => x.toUpperCase()));
  const names = (a: LedgerLite, b: LedgerLite) => [b.id, ...(b.aliases ?? [])].some((id) => named(a.message).has(id));
  const share = (a: Set<string>, b: Set<string>) => {
    if (!a.size || !b.size) return 0;
    const both = [...a].filter((w) => b.has(w)).length;
    return both / (a.size + b.size - both);
  };
  return (e) => {
    const refs: { ledger_id: string; why: string }[] = [];
    const near: { id: string; s: number }[] = [];
    for (const o of rows) {
      if (o.id === e.id) continue;
      if (names(e, o) || names(o, e)) refs.push({ ledger_id: o.id, why: "names it" });
      else if (Math.abs(o.pane - e.pane) <= SIMILAR_PANES) {
        const s = share(words(e.message), words(o.message));
        if (s >= SIMILAR_SHARE) near.push({ id: o.id, s });
      }
    }
    near.sort((a, b) => b.s - a.s);
    return [...refs, ...near.map((x) => ({ ledger_id: x.id, why: "same words nearby" }))].slice(0, SIMILAR_LISTED);
  };
}

describe("similarFinder", () => {
  it("answers what comparing every pair answers", () => {
    const vocabulary = "glove hand jacket red blue scanner arm missing drawn left right Müller naïve 日本 pane sheet".split(" ");
    let seed = 7;
    const rnd = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
    const id = (n: number) => `SB-F${String(n).padStart(3, "0")}`;
    const rows = Array.from({ length: 160 }, (_, i) => {
      const text = Array.from({ length: 4 + rnd(4) }, () => vocabulary[rnd(vocabulary.length)]).join(rnd(3) ? " " : ", ");
      const names = rnd(6) === 0 ? ` see ${rnd(2) ? id(1 + rnd(160)) : id(1 + rnd(160)).toLowerCase()}` : "";
      return { id: id(i + 1), uid: `le_${i}`, pane: rnd(12), message: text + names, ...(rnd(9) === 0 ? { aliases: [id(1 + rnd(200))] } : {}) } as unknown as LedgerLite;
    });
    const [a, b] = [similarFinder(rows), plain(rows)];
    for (const e of rows) expect(a(e), e.id).toEqual(b(e));
  });
});
