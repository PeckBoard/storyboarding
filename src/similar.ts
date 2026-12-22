// Likely duplicates in the ledger (docs/WRITER.md, Autonomous Runs). The
// ledger links a finding to an entry only by a named id or by the exact
// fingerprint (role, pane, first twelve words: rules.ts `matchLedger`), so
// the same problem filed by another role, on the next pane or in other words
// gets an id of its own. This only POINTS at such entries, for the findings
// reviewer and the arbiter to see together: nothing is merged, linked or
// hidden. Pure: digest rows in, ids out.

import type { LedgerLite } from "./types";

/// Panes apart two entries may be to count as the same view by their words.
export const SIMILAR_PANES = 3;
export const SIMILAR_SHARE = 0.6;
export const SIMILAR_LISTED = 5;

export interface Similar {
  ledger_id: string;
  why: "names it" | "same words nearby";
}

function wordsOf(message: string): Set<string> {
  const text = message.toLowerCase().replace(/sb-f\d+/g, " ");
  // `match`, not `split`: the component's engine starts a split's pattern
  // again at every character (seconds for a big ledger), and this runs while
  // the run is locked.
  const parts = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(parts.filter((w) => w.length > 2));
}

function namedIn(message: string): string[] {
  if (!message.toUpperCase().includes("SB-F")) return [];
  return (message.match(/SB-F\d+/gi) ?? []).map((x) => x.toUpperCase());
}

function share(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

/// A finder over one ledger; the words of each entry are split once, and who
/// names whom is looked up instead of compared pair by pair.
export function similarFinder(rows: LedgerLite[]): (e: LedgerLite) => Similar[] {
  const words = new Map<string, Set<string>>();
  const w = (e: LedgerLite) => {
    let set = words.get(e.id);
    if (!set) words.set(e.id, (set = wordsOf(e.message)));
    return set;
  };
  /// Display id or alias → the rows that answer to it; id → the rows naming it.
  const answers = new Map<string, number[]>();
  const naming = new Map<string, number[]>();
  const add = (m: Map<string, number[]>, k: string, i: number) => m.set(k, [...(m.get(k) ?? []), i]);
  const near = new Map<number, number[]>();
  const names = rows.map((e) => namedIn(e.message));
  rows.forEach((e, i) => {
    for (const id of [e.id, ...(e.aliases ?? [])]) add(answers, id, i);
    for (const id of new Set(names[i])) add(naming, id, i);
    const at = near.get(e.pane);
    if (at) at.push(i);
    else near.set(e.pane, [i]);
  });
  return (e) => {
    const linked = new Set<number>();
    for (const id of namedIn(e.message)) for (const i of answers.get(id) ?? []) linked.add(i);
    for (const id of [e.id, ...(e.aliases ?? [])]) for (const i of naming.get(id) ?? []) linked.add(i);
    const refs = [...linked].sort((a, b) => a - b).filter((i) => rows[i].id !== e.id);
    const close: number[] = [];
    for (let p = e.pane - SIMILAR_PANES; p <= e.pane + SIMILAR_PANES; p++) close.push(...(near.get(p) ?? []));
    const same = close
      .sort((a, b) => a - b)
      .filter((i) => rows[i].id !== e.id && !linked.has(i))
      .map((i) => ({ id: rows[i].id, s: share(w(e), w(rows[i])) }))
      .filter((x) => x.s >= SIMILAR_SHARE)
      .sort((a, b) => b.s - a.s);
    return [
      ...refs.map((i): Similar => ({ ledger_id: rows[i].id, why: "names it" })),
      ...same.map((x): Similar => ({ ledger_id: x.id, why: "same words nearby" })),
    ].slice(0, SIMILAR_LISTED);
  };
}
