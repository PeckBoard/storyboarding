// What a run lost when two calls wrote one index at the same time (before
// 1.10.0; docs/WRITER.md, Calls at Once). A record is a document of its own
// and was never lost; its ROW in the shared index was, and with it the
// display id: the next entry got the same one. So everything is found again
// by key, from what still names it:
//
//   a ledger entry   from the findings' rows (their entry's uid), the sweep
//                    items, the room's channels (keyed by uid) and the
//                    digests (rows by uid)
//   a finding        from the sweep it opened (same id) and the digests
//   a sweep item     from the finding that opened it (same id)
//
// Records whose rows were ALL lost (a finding, its sweep and its entry) are
// named by nothing any more. The repair (`full`) therefore also asks the
// store for the KEYS of the three collections (host.ts, `storeKeys`); the
// check, which may run at any time, does not. READS ONLY, except that
// `entryRowOps` answers operations for the caller to commit (restore.ts,
// repairTools.ts).

import {
  LAYOUT,
  type Op,
  DIGEST,
  findingKey,
  findingRows,
  findingsLite,
  isObj,
  ledgerEntryKey,
  ledgerEntryPut,
  ledgerLite,
  ledgerNext,
  ledgerRows,
  readSweepItem,
  rget,
  sweepFids,
  sweepItemKey,
  withoutDigestWrites,
} from "./records";
import { storeKeys } from "./host";
import { ledgerId } from "./rules";
import { clip, getReview } from "./store";
import type { SweepItem } from "./sweep";
import { type LedgerEntry, type Run, LIMITS } from "./types";

export function entryOf(runId: string, uid: string | null | undefined): LedgerEntry | null {
  const v = uid ? rget("ledger", ledgerEntryKey(runId, uid)) : null;
  return isObj(v) ? (v as LedgerEntry) : null;
}

/// The entry a finding opened, for a finding with no record of its own: the
/// one its sweep item is bound to, when that is an entry of its role and
/// pane; else the one with the same role, pane, message and originator
/// session. Null when there is none (its write never got that far).
export function ownEntry(run: Run, reviewId: string, item: SweepItem, also: LedgerEntry[] = []): LedgerEntry | null {
  const bound = entryOf(run.id, item.ledger_uid);
  if (bound && bound.role === item.role && bound.pane === item.origin) return bound;
  const sid = getReview(run.id, reviewId)?.roles[item.role]?.session_id ?? null;
  const message = clip(String(item.message ?? ""), LIMITS.message);
  const same = (e: { role: string; pane: number; message: string; originator?: LedgerEntry["originator"] }) =>
    e.role === item.role && e.pane === item.origin && e.message === message && !!sid && e.originator?.session_id === sid;
  const hit = withoutDigestWrites(() => ledgerLite(run.id)).find(same) ?? also.find(same);
  // The digest finds it; its record decides.
  const e = entryOf(run.id, hit?.uid);
  return e && same(e) ? e : null;
}

/// Give an entry its index row back. It keeps its uid and its record; when
/// its display id is another entry's by now, it gets the next one, the old id
/// is kept as `unsaved_label`, and what is bound to it is relabelled: its
/// findings (but `skip`, which the caller writes) and the sweeps they opened.
/// No operations when it has its row.
export function entryRowOps(run: Run, e: LedgerEntry, now: string, skip = ""): { entry: LedgerEntry; ops: Op[]; was: string | null } {
  const uid = e.uid!;
  const rows = ledgerRows(run.id);
  if (rows.some((r) => r.uid === uid)) return { entry: e, ops: [], was: null };
  const taken = rows.some((r) => r.id === e.id || (r.aliases ?? []).includes(e.id));
  const id = taken ? ledgerId(ledgerNext(run.id)) : e.id;
  const entry: LedgerEntry = taken ? { ...e, id, unsaved_label: e.id, updated_at: now } : e;
  const row = { uid, id, ...(e.aliases?.length ? { aliases: e.aliases } : {}) };
  const ops: Op[] = [
    ...(taken ? [ledgerEntryPut(run.id, entry)] : []),
    { op: "append", c: "ledger", base: run.id, field: "uid", row, head: { run_id: run.id, layout: LAYOUT, next: 1, shards: 0 } },
  ];
  if (!taken) return { entry, ops, was: null };
  const puts = new Map<string, Op>();
  const put = (c: string, k: string, d: unknown) => puts.set(`${c}/${k}`, { op: "put", c, k, d });
  for (const rv of run.review_ids ?? []) {
    const frows = findingRows(run.id, rv);
    for (const r of frows) {
      if (r.lid !== uid || r.fid === skip) continue;
      const f = rget("findings", findingKey(run.id, r.fid));
      if (!isObj(f)) continue;
      put("findings", findingKey(run.id, r.fid), { ...f, ledger_id: id });
      const item = readSweepItem(run.id, rv, r.fid);
      if (isObj(item) && item.ledger_uid === uid) put("sweep", sweepItemKey(run.id, rv, r.fid), { ...item, ledger_id: id });
    }
  }
  return { entry, ops: [...ops, ...puts.values()], was: e.id };
}

export interface Lost {
  /// `entry`: a ledger entry with no index row; `finding`: a finding with no
  /// row (`record`: its record is stored) or never saved; `sweep`: a sweep
  /// item with no row.
  kind: "entry" | "finding" | "sweep";
  id: string;
  review_id: string | null;
  record: boolean;
  role: string;
  pane: number | null;
}

/// The rows of a digest as they are stored, wherever they came from: a row
/// whose record lost its place in the index is still in the bucket it had.
function digestIds(base: string): string[] {
  const out: string[] = [];
  for (let b = 0; ; b++) {
    const d = rget(DIGEST, `${base}:${b}`);
    if (!isObj(d)) return out;
    if (isObj(d.rows)) out.push(...Object.keys(d.rows));
  }
}

/// The review a finding was filed in, for one no index and no sweep names: one
/// review runs at a time, so its time says which.
function reviewAt(run: Run, f: Record<string, any>): string | null {
  if (typeof f.review_id === "string" && f.review_id) return f.review_id;
  const at = String(f.created_at ?? "");
  const all = (run.review_ids ?? []).map((id) => getReview(run.id, id)).filter((r) => !!r && !!r.started_at && String(r.started_at) <= at);
  return all.length ? all[all.length - 1]!.id : null;
}

/// Everything of the run that lost its row: entries, then sweeps, then
/// findings, the order they are repaired in.
export function findLost(run: Run, full: boolean): Lost[] {
  const runId = run.id;
  const known = new Set(ledgerRows(runId).map((r) => r.uid));
  const named = new Set<string>();
  const findings: Lost[] = [];
  const sweeps: Lost[] = [];
  const stored = full ? storeKeys("sweep", `${runId}:`).filter((k) => k.includes("/")) : [];
  const indexed = new Set<string>();
  const seen = new Set<string>();
  for (const rv of run.review_ids ?? []) {
    const frows = findingRows(runId, rv);
    const fids = new Set(frows.map((r) => r.fid));
    for (const r of frows) if (r.lid) named.add(r.lid);
    const swept = new Set(sweepFids(runId, rv));
    const maybeSwept = new Set(digestIds(`${runId}:sweep:${rv}`).filter((id) => !swept.has(id)));
    for (const id of fids) indexed.add(id);
    for (const k of stored) if (k.startsWith(`${runId}:${rv}/`)) maybeSwept.add(k.slice(k.indexOf("/") + 1));
    for (const id of swept) maybeSwept.delete(id);
    const lostFids = new Set([...swept, ...maybeSwept, ...digestIds(`${runId}:findings:${rv}`)].filter((id) => !fids.has(id)));
    for (const fid of lostFids) {
      seen.add(fid);
      const f = rget("findings", findingKey(runId, fid));
      const item = readSweepItem(runId, rv, fid);
      if (isObj(item) && item.ledger_uid) named.add(item.ledger_uid);
      if (isObj(f)) {
        if (f.ledger_uid) named.add(f.ledger_uid);
        findings.push({ kind: "finding", id: fid, review_id: rv, record: true, role: String(f.role), pane: f.pane });
      } else if (isObj(item)) {
        findings.push({ kind: "finding", id: fid, review_id: rv, record: false, role: String(item.role), pane: item.origin });
      }
    }
    for (const fid of maybeSwept) {
      const item = readSweepItem(runId, rv, fid);
      if (isObj(item)) sweeps.push({ kind: "sweep", id: fid, review_id: rv, record: true, role: String(item.role), pane: item.origin });
    }
  }
  if (full) {
    for (const k of storeKeys("findings", `${runId}/`)) {
      const fid = k.slice(runId.length + 1);
      if (indexed.has(fid) || seen.has(fid)) continue;
      const f = rget("findings", k);
      const rv = isObj(f) ? reviewAt(run, f) : null;
      if (!isObj(f) || !rv) continue;
      if (f.ledger_uid) named.add(f.ledger_uid);
      findings.push({ kind: "finding", id: fid, review_id: rv, record: true, role: String(f.role), pane: f.pane });
    }
    for (const k of storeKeys("ledger", `${runId}/`)) named.add(k.slice(runId.length + 1));
  }
  const room = rget("room", runId);
  for (const k of Object.keys(isObj(room) && isObj(room.counts) ? room.counts : {})) if (k.startsWith("le_")) named.add(k);
  for (const uid of digestIds(`${runId}:ledger`)) named.add(uid);
  const entries: Lost[] = [];
  for (const uid of named) {
    if (known.has(uid)) continue;
    const e = entryOf(runId, uid);
    if (e) entries.push({ kind: "entry", id: uid, review_id: null, record: true, role: e.role, pane: e.pane });
  }
  return [...entries, ...sweeps, ...findings];
}

/// The labels that no longer say what they are bound to: a finding's or a
/// sweep's display id beside its entry's uid, and the id a sweep answer gives
/// the finding it filed (found again by its origin, role and pane). The uid
/// decides everywhere, so this changes only what is shown.
export function labelOps(run: Run): Op[] {
  const runId = run.id;
  const ids = new Map(ledgerRows(runId).map((r) => [r.uid, r.id]));
  const byId = new Map(ledgerRows(runId).flatMap((r) => [[r.id, r.uid] as const, ...(r.aliases ?? []).map((a) => [a, r.uid] as const)]));
  const ops: Op[] = [];
  for (const rv of run.review_ids ?? []) {
    const lites = withoutDigestWrites(() => findingsLite(runId, rv));
    for (const l of lites) {
      const f = l.ledger_uid && ids.has(l.ledger_uid) && ids.get(l.ledger_uid) !== l.ledger_id ? rget("findings", findingKey(runId, l.id)) : null;
      if (isObj(f)) ops.push({ op: "put", c: "findings", k: findingKey(runId, l.id), d: { ...f, ledger_id: ids.get(f.ledger_uid), unsaved_label: f.unsaved_label ?? f.ledger_id } });
    }
    for (const fid of sweepFids(runId, rv)) {
      const item = readSweepItem(runId, rv, fid);
      if (!isObj(item)) continue;
      const own = entryOf(runId, item.ledger_uid);
      const ledger_id = own && own.role === item.role && own.pane === item.origin ? (ids.get(own.uid!) ?? item.ledger_id) : item.ledger_id;
      const answers = { ...item.answers };
      for (const [pane, a] of Object.entries(answers as SweepItem["answers"])) {
        if (!a.same || !a.linked) continue;
        const e = entryOf(runId, byId.get(a.linked));
        if (e && e.role === item.role && e.pane === Number(pane)) continue;
        const f = lites
          .filter((l) => l.role === item.role && l.pane === Number(pane) && !!l.ledger_uid && ids.has(l.ledger_uid))
          .find((l) => rget("findings", findingKey(runId, l.id))?.sweep_of_uid === item.ledger_uid);
        if (f) answers[pane] = { ...a, linked: ids.get(f.ledger_uid!)! };
      }
      if (ledger_id !== item.ledger_id || JSON.stringify(answers) !== JSON.stringify(item.answers)) ops.push({ op: "put", c: "sweep", k: sweepItemKey(runId, rv, fid), d: { ...item, ledger_id, answers } });
    }
  }
  return ops;
}

/// Sweep hits whose linked finding is not there: the answer names only a
/// display id, and that id is another entry's (or nobody's). After a full
/// repair these are gone for good; the pane has to be looked at again.
export function lostLinks(run: Run): { review_id: string; role: string; pane: number; ledger_id: string }[] {
  const byId = new Map(ledgerRows(run.id).flatMap((r) => [[r.id, r.uid] as const, ...(r.aliases ?? []).map((a) => [a, r.uid] as const)]));
  const out: { review_id: string; role: string; pane: number; ledger_id: string }[] = [];
  for (const rv of run.review_ids ?? []) {
    for (const fid of sweepFids(run.id, rv)) {
      const item = readSweepItem(run.id, rv, fid);
      for (const [pane, a] of Object.entries(isObj(item) ? (item.answers as SweepItem["answers"]) : {})) {
        if (!a.same || !a.linked) continue;
        const e = entryOf(run.id, byId.get(a.linked));
        if (!e || e.role !== item.role || e.pane !== Number(pane)) out.push({ review_id: rv, role: String(item.role), pane: Number(pane), ledger_id: a.linked });
      }
    }
  }
  return out;
}
