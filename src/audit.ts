// `sbr_audit` (tools.ts): what the storage migration did with one finding or
// one ledger entry, for the owner's own chat session (docs/WRITER.md,
// Auditing a Finding). STRICTLY READ-ONLY: every read here is a raw store
// read (`rget`) or a pure reader; nothing is written, no tick, no repair, no
// feed record (lib.ts lists the tool in NO_WRITE_TOOLS).
//
// The answer is `{ current, backup, mapping, role }`:
//   current  the raw finding record(s), the ledger entry they point at, the
//            ledger index rows naming them, their sweep items, the room channel
//   backup   the same, reconstructed from the migration's backup documents
//            (the old findings, ledger, sweep and room documents), raw
//   mapping  a computed verdict: bound_to_own_entry, bound_to_other_role_entry,
//            unbound or orphan_label_only, with the display id's real owner;
//            missing_origin when the finding has no record but sweep items
//            (current or backup) still name it as their origin
//   role     the review role's state (default: the run's active review)
// Every list is capped; `cut` says what was left out. The answer stays under
// AUDIT_MAX_BYTES.

import { findingKey, findingRows, findingsById, findingsLite, isObj, ledgerEntryKey, ledgerRows, readSweepItem, rget, sweepFids, sweepsLite, withoutDigestWrites, type LedgerRow } from "./records";
import { BACKUP, readBackupDoc } from "./migrate";
import { isLegacyRun, migrationMarker } from "./legacy";
import { allOwed } from "./sweep";
import { ownEntry } from "./lost";
import { getReport, getReview, getRun } from "./store";
import type { Finding, LedgerEntry, Review, Run } from "./types";

export const AUDIT_MAX_BYTES = 150_000;
/// List caps.
export const AUDIT_CAPS = { findings: 20, sweeps: 20, rows: 20, answers: 120 } as const;

/// `missing_origin`: no finding record exists in any review, but sweep items
/// (current or in the backup) still name the finding as their origin: its
/// write failed after its sweep was stored (restore.ts restores it).
/// `lost_index_row`: the finding is bound to its own entry, but it or the
/// entry has no row in its index, so no list, count or brief shows it
/// (restore.ts and sbr_repair_findings put the row back).
export type Verdict = "lost_index_row" | "bound_to_own_entry" | "bound_to_other_role_entry" | "unbound" | "orphan_label_only" | "missing_origin";

export interface AuditArgs {
  run_id: string;
  finding_id?: string;
  display_id?: string;
  uid?: string;
  role?: string;
  review_id?: string;
}

interface Located {
  review_id: string;
  f: Finding;
}

function entryView(e: LedgerEntry | null): Record<string, unknown> | null {
  if (!e) return null;
  return {
    uid: e.uid ?? null,
    id: e.id,
    aliases: e.aliases ?? [],
    role: e.role,
    pane: e.pane,
    status: e.status,
    severity: e.severity,
    message: e.message,
    fingerprint: e.fingerprint,
    first_review: e.first_review,
    note: e.note,
    originator: e.originator ?? null,
    provenance: e.provenance ?? null,
  };
}

// ── Current reads ───────────────────────────────────────────────────────────

/// The ledger, read without a write: the index rows, and one entry by uid.
interface LedgerReader {
  legacy: boolean;
  rows: LedgerRow[];
  entry(uid: string): LedgerEntry | null;
  /// The row the ledger gives a display id to (its id first, then an alias).
  owner(displayId: string): { row: LedgerRow; via: "id" | "alias" } | null;
}

function ledgerReader(runId: string, legacyDoc: any | null): LedgerReader {
  const legacy = isObj(legacyDoc) && isObj(legacyDoc.entries);
  const rows: LedgerRow[] = legacy
    ? Object.entries(legacyDoc.entries as Record<string, LedgerEntry>).map(([id, e]) => ({
        uid: isObj(e) && typeof e.uid === "string" && e.uid ? e.uid : id,
        id,
        ...(isObj(e) && Array.isArray(e.aliases) && e.aliases.length ? { aliases: e.aliases as string[] } : {}),
      }))
    : ledgerRows(runId);
  return {
    legacy,
    rows,
    entry(uid) {
      if (legacy) {
        const row = rows.find((r) => r.uid === uid);
        const e = row ? legacyDoc.entries[row.id] : null;
        return isObj(e) ? ({ ...(e as LedgerEntry), id: row!.id } as LedgerEntry) : null;
      }
      const v = rget("ledger", ledgerEntryKey(runId, uid));
      return isObj(v) ? (v as LedgerEntry) : null;
    },
    owner(displayId) {
      const byId = rows.find((r) => r.id === displayId);
      if (byId) return { row: byId, via: "id" };
      const byAlias = rows.find((r) => (r.aliases ?? []).includes(displayId));
      return byAlias ? { row: byAlias, via: "alias" } : null;
    },
  };
}

/// The uid a legacy finding is bound by: none (old findings carry a label).
function uidOf(f: Finding): string | null {
  return typeof f.ledger_uid === "string" && f.ledger_uid ? f.ledger_uid : null;
}

/// Who the ledger gives a display id to (its id first, then an alias).
function ownerView(L: LedgerReader, label: string | null | undefined): Record<string, unknown> | null {
  if (!label) return null;
  const own = L.owner(label);
  if (!own) return null;
  const e = L.entry(own.row.uid);
  return { display_id: label, uid: own.row.uid, id: own.row.id, via: own.via, role: e?.role ?? null, pane: e?.pane ?? null, status: e?.status ?? null };
}

function verdictOf(f: Finding, L: LedgerReader): {
  verdict: Verdict;
  entry: LedgerEntry | null;
  display_id_owner: Record<string, unknown> | null;
  explanation: string;
} {
  const label = f.ledger_id;
  const own = label ? L.owner(label) : null;
  const ownerEntry = own ? L.entry(own.row.uid) : null;
  const display_id_owner = ownerView(L, label);
  const where = `${f.role} pane ${f.pane}`;
  const uid = uidOf(f);
  if (uid) {
    const e = L.entry(uid);
    if (!e) {
      return {
        verdict: "unbound",
        entry: null,
        display_id_owner,
        explanation: `finding ${f.id} (${where}) points to uid ${uid}, but the ledger holds no entry with that uid`,
      };
    }
    if (e.role === f.role && e.pane === f.pane) {
      return {
        verdict: "bound_to_own_entry",
        entry: e,
        display_id_owner,
        explanation:
          `finding ${f.id} (${where}) is bound to ${e.id} (uid ${uid}), an entry of the same role and pane` +
          (f.ledger_alias ? `; it carried ${f.ledger_alias} before the migration` : ""),
      };
    }
    return {
      verdict: "bound_to_other_role_entry",
      entry: e,
      display_id_owner,
      explanation:
        `finding ${f.id} (${where}) is bound to ${e.id} (uid ${uid}), which is ${e.role} pane ${e.pane}'s entry, not its own: ` +
        "a resolution of that entry would be read as this finding's",
    };
  }
  if (own && ownerEntry && !(ownerEntry.role === f.role && ownerEntry.pane === f.pane)) {
    return {
      verdict: "orphan_label_only",
      entry: null,
      display_id_owner,
      explanation:
        `finding ${f.id} (${where}) carries ${label} but no uid; the ledger gives ${label} to ${ownerEntry.role} pane ${ownerEntry.pane} (uid ${own.row.uid})`,
    };
  }
  if (own && ownerEntry && L.legacy) {
    return {
      verdict: "bound_to_own_entry",
      entry: ownerEntry,
      display_id_owner,
      explanation: `finding ${f.id} (${where}) is bound to ${label} by its display id only (old storage: no uids yet), an entry of the same role and pane`,
    };
  }
  return {
    verdict: "unbound",
    entry: null,
    display_id_owner,
    explanation: own
      ? `finding ${f.id} (${where}) carries ${label} but no uid; ${label}'s entry record is missing`
      : `finding ${f.id} (${where}) carries ${label || "no display id"} and no uid; no ledger entry has that id`,
  };
}

/// The origin a sweep item of a missing finding still carries (verbatim).
function originOf(item: any): Record<string, unknown> {
  return {
    verdict: "missing_origin" as Verdict,
    severity: item?.severity ?? null,
    message: item?.message ?? null,
    fix: item?.fix ?? null,
    created_at: item?.created_at ?? null,
  };
}

/// Every sweep item (per review) whose origin is the finding `fid`.
function sweepsNaming(reviews: string[], fid: string, read: (rv: string) => any[]): { review_id: string; item: any }[] {
  const out: { review_id: string; item: any }[] = [];
  for (const rv of reviews) for (const item of read(rv)) if (isObj(item) && item.finding_id === fid) out.push({ review_id: rv, item });
  return out;
}
function sweepView(reviewId: string, item: any): Record<string, unknown> {
  const answers = Object.entries(isObj(item.answers) ? item.answers : {}).map(([pane, a]: [string, any]) => ({
    pane: Number(pane),
    answered: true,
    same: !!a?.same,
    linked: a?.linked ?? null,
    linked_uid: a?.linked_uid ?? null,
  }));
  let owed: number[] = [];
  try {
    owed = allOwed(item);
  } catch (_e) {
    owed = [];
  }
  return {
    review_id: reviewId,
    finding_id: item.finding_id,
    ledger_id: item.ledger_id ?? null,
    ledger_uid: item.ledger_uid ?? null,
    role: item.role,
    origin: item.origin,
    window: { left: item.left?.limit ?? null, right: item.right?.limit ?? null },
    answers: answers.slice(0, AUDIT_CAPS.answers),
    answers_cut: Math.max(0, answers.length - AUDIT_CAPS.answers),
    owed: owed.slice(0, AUDIT_CAPS.answers),
    owed_cut: Math.max(0, owed.length - AUDIT_CAPS.answers),
  };
}

/// A review's sweeps from its digest, which an audit reads but never stores.
function sweepRows(runId: string, rv: string): ReturnType<typeof sweepsLite> {
  return withoutDigestWrites(() => sweepsLite(runId, rv));
}

/// The stored sweep items of the findings `want` names.
function sweepsOf(runId: string, rv: string, want: (fid: string) => boolean): any[] {
  return sweepFids(runId, rv).filter(want).map((id) => readSweepItem(runId, rv, id)).filter(isObj);
}

function channelView(runId: string, key: string | null, counts: Record<string, number> | null, readDoc: (k: string) => any): Record<string, unknown> | null {
  if (!key) return null;
  const doc = readDoc(`${runId}:${key}`);
  return {
    key: `${runId}:${key}`,
    channel: key,
    count: counts ? (Number(counts[key]) || 0) : 0,
    stored: isObj(doc),
    posts: isObj(doc) && Array.isArray(doc.posts) ? doc.posts.length : 0,
  };
}

// ── The finding(s) the call is about ────────────────────────────────────────

function locateFinding(run: Run, fid: string): Located | null {
  for (const rv of run.review_ids ?? []) {
    const rows = findingRows(run.id, rv);
    if (!rows.some((r) => r.fid === fid)) continue;
    const head = rget("findings", `${run.id}:${rv}`);
    if (isObj(head) && Array.isArray(head.items)) {
      const f = (head.items as Finding[]).find((x) => x.id === fid);
      if (f) return { review_id: rv, f };
    }
    const v = rget("findings", findingKey(run.id, fid));
    if (isObj(v)) return { review_id: rv, f: v as Finding };
  }
  // In no index: the record itself, by its key.
  const v = rget("findings", findingKey(run.id, fid));
  if (!isObj(v)) return null;
  const rv = (run.review_ids ?? []).find((r) => sweepFids(run.id, r).includes(fid)) ?? v.review_id ?? run.active_review_id;
  return { review_id: String(rv ?? ""), f: v as Finding };
}

/// Every finding bound to an entry (by uid), or naming one of its labels.
function findingsOf(run: Run, uid: string | null, labels: string[]): { list: Located[]; total: number } {
  const out: Located[] = [];
  let total = 0;
  for (const rv of run.review_ids ?? []) {
    // The digest finds them; nothing is stored by an audit.
    for (const f of withoutDigestWrites(() => findingsLite(run.id, rv))) {
      const u = f.ledger_uid || null;
      const hit = (uid && u === uid) || (!u && labels.includes(f.ledger_id)) || (f.ledger_alias && labels.includes(f.ledger_alias));
      if (!hit) continue;
      total++;
      if (out.length < AUDIT_CAPS.findings) out.push(...findingsById(run.id, rv, [f.id]).map((full) => ({ review_id: rv, f: full })));
    }
  }
  return { list: out, total };
}

// ── The backup ──────────────────────────────────────────────────────────────

interface BackupView {
  present: boolean;
  note: string;
  stamp?: string;
  marker_state?: string | null;
  docs?: { c: string; k: string }[];
  read(c: string, k: string): any;
}

function backupOf(runId: string): BackupView {
  const m = migrationMarker(runId);
  const none = (note: string): BackupView => ({ present: false, note, marker_state: m ? String(m.state) : null, read: () => null });
  if (!m) return none("no migration marker: this run was never migrated, so there is no backup");
  const stamp = typeof m.stamp === "string" ? m.stamp : "";
  const header = stamp ? rget(BACKUP, `${runId}/${stamp}`) : null;
  if (!isObj(header) || !Array.isArray(header.docs)) {
    return none(`the migration marker (state ${m.state}) names backup ${BACKUP}/${runId}/${stamp || "?"}, but its header is missing`);
  }
  const docs = header.docs as { c: string; k: string }[];
  const has = new Set(docs.map((d) => `${d.c}\u0001${d.k}`));
  return {
    present: true,
    note: `backup ${BACKUP}/${runId}/${stamp} (migration ${m.state})`,
    stamp,
    marker_state: String(m.state),
    docs,
    read: (c, k) => (has.has(`${c}\u0001${k}`) ? readBackupDoc(runId, stamp, c, k) : null),
  };
}

// ── The role ────────────────────────────────────────────────────────────────

function roleView(run: Run, reviewId: string | null, role: string | null): Record<string, unknown> | null {
  if (!reviewId || !role) return null;
  const review: Review | null = getReview(run.id, reviewId);
  if (!review) return { review_id: reviewId, role, error: `review ${reviewId} is not stored` };
  const rs = review.roles?.[role];
  if (!rs) return { review_id: reviewId, review_label: review.label, role, error: `role ${role} is not in ${review.label}` };
  const states = Object.values(rs.panes ?? {});
  const total = states.filter((s) => s !== "n/a").length;
  const done = states.filter((s) => s === "clear" || s === "finding").length;
  const owed: { finding_id: string; ledger_id: string; panes: number[] }[] = [];
  for (const item of sweepRows(run.id, reviewId)) {
    if (item?.role !== role) continue;
    const panes = allOwed(item);
    if (panes.length) owed.push({ finding_id: item.finding_id, ledger_id: item.ledger_id, panes: panes.slice(0, AUDIT_CAPS.answers) });
  }
  // A refused report shows in the Sessions feed of its session.
  let refused: { at: string; error: string } | null = null;
  if (rs.session_id) {
    const feed = rget("feed", rs.session_id);
    const items: any[] = isObj(feed) && Array.isArray(feed.items) ? feed.items : [];
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.tool === "sbr_report" && typeof items[i]?.error === "string" && items[i].error) {
        refused = { at: String(items[i].at ?? ""), error: items[i].error };
        break;
      }
    }
  }
  const failed = rs.status === "failed";
  const activity = String(rs.activity ?? "");
  return {
    review_id: review.id,
    review_label: review.label,
    review_status: review.status,
    role,
    state: rs.status,
    session_id: rs.session_id,
    panes_done: done,
    panes_total: total,
    findings: rs.findings,
    reports: rs.reports,
    sweep_owed: Number(rs.sweep_owed) || 0,
    owed_sweep_panes: owed.slice(0, AUDIT_CAPS.sweeps),
    report_refused: refused,
    failed_reason: failed ? activity.replace(/^Failed: /, "") || null : null,
    failed_at: failed ? (rs.finished_at ?? null) : null,
    has_report: !!getReport(run.id, review.id, role),
  };
}

// ── The answer ──────────────────────────────────────────────────────────────

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/// `backup: false` leaves the migration's backup documents and the role's
/// section (every sweep of its review) unread, for a
/// caller that only wants the verdict of a recorded finding (it comes from the
/// current records alone): the backup is many large parts.
export function audit(a: AuditArgs, opts: { backup?: boolean } = {}): Record<string, unknown> {
  const backupView = (id: string): BackupView =>
    opts.backup === false ? { present: false, note: "the backup was not read", marker_state: null, read: () => null } : backupOf(id);
  const runId = str(a.run_id);
  if (!runId) throw new Error("run_id is required; call sbr_list for run ids");
  const run = getRun(runId);
  if (!run) throw new Error(`run ${runId} not found; call sbr_list for run ids`);
  const fid = str(a.finding_id);
  const did = str(a.display_id);
  const uidArg = str(a.uid);
  if (!fid && !did && !uidArg) throw new Error("give finding_id, display_id or uid");
  const reviews = run.review_ids ?? [];
  const reviewId = str(a.review_id) || run.active_review_id || (reviews.length ? reviews[reviews.length - 1] : null);
  if (str(a.review_id) && !reviews.includes(str(a.review_id))) {
    throw new Error(`review ${str(a.review_id)} is not a review of run ${runId}`);
  }

  const legacy = isLegacyRun(runId);
  const ledgerHead = rget("ledger", runId);
  const L = ledgerReader(runId, isObj(ledgerHead) && isObj(ledgerHead.entries) ? ledgerHead : null);
  const roomIdx = rget("room", runId);
  const roomCounts = isObj(roomIdx) && isObj(roomIdx.counts) ? (roomIdx.counts as Record<string, number>) : null;
  const cut: string[] = [];

  // Which findings.
  let located: Located[] = [];
  let anchor: { uid: string | null; labels: string[] } = { uid: null, labels: [] };
  // A finding with no record whose sweep items survive (missing_origin).
  let missing: { review_id: string; item: any }[] = [];
  let missingBackup: { review_id: string; item: any }[] = [];
  if (fid) {
    const one = locateFinding(run, fid);
    if (one) located = [one];
    else {
      missing = sweepsNaming(reviews, fid, (rv) => sweepsOf(runId, rv, (id) => id === fid));
      const Bm = backupView(runId);
      if (Bm.present) missingBackup = sweepsNaming(reviews, fid, (rv) => {
        const sw = Bm.read("sweep", `${runId}:${rv}`);
        return isObj(sw) && Array.isArray(sw.items) ? sw.items : [];
      });
      if (!missing.length && !missingBackup.length) throw new Error(`finding ${fid} is not in any review of run ${runId}`);
    }
  } else {
    const ref = uidArg || did;
    const own = uidArg ? L.rows.find((r) => r.uid === uidArg) : L.owner(did);
    const row = own ? ("row" in own ? own.row : own) : null;
    const labels = row ? [row.id, ...(row.aliases ?? [])] : did ? [did] : [];
    if (did && !labels.includes(did)) labels.push(did);
    anchor = { uid: row?.uid ?? (uidArg || null), labels };
    const found = findingsOf(run, anchor.uid, labels);
    located = found.list;
    if (found.total > found.list.length) cut.push(`findings: ${found.total - found.list.length} more bound to ${ref} not shown (cap ${AUDIT_CAPS.findings})`);
  }

  // Current.
  const verdicts = located.map((x) => ({ x, v: verdictOf(x.f, L) }));
  const entries = new Map<string, LedgerEntry>();
  for (const { v } of verdicts) if (v.entry) entries.set(v.entry.uid ?? v.entry.id, v.entry);
  if (!fid && anchor.uid) {
    const e = L.entry(anchor.uid);
    if (e) entries.set(e.uid ?? e.id, e);
  }
  const wantLabels = new Set<string>(anchor.labels);
  const wantUids = new Set<string>(anchor.uid ? [anchor.uid] : []);
  for (const { x, v } of verdicts) {
    if (x.f.ledger_id) wantLabels.add(x.f.ledger_id);
    if (x.f.ledger_alias) wantLabels.add(x.f.ledger_alias);
    const u = uidOf(x.f);
    if (u) wantUids.add(u);
    if (v.entry?.uid) wantUids.add(v.entry.uid);
  }
  // A missing origin: the entry its sweep items point at, and their label.
  for (const m of [...missing, ...missingBackup]) if (m.item?.ledger_id) wantLabels.add(String(m.item.ledger_id));
  for (const m of missing) {
    const u = typeof m.item?.ledger_uid === "string" && m.item.ledger_uid ? (m.item.ledger_uid as string) : null;
    const e = u ? L.entry(u) : null;
    if (u) wantUids.add(u);
    if (e) entries.set(e.uid ?? e.id, e);
  }
  const allRows = L.rows.filter((r) => wantUids.has(r.uid) || wantLabels.has(r.id) || (r.aliases ?? []).some((al) => wantLabels.has(al)));
  if (allRows.length > AUDIT_CAPS.rows) cut.push(`ledger index rows: ${allRows.length - AUDIT_CAPS.rows} more not shown`);

  const fidSet = new Set(located.map((x) => x.f.id));
  if (fid) fidSet.add(fid);
  const sweeps: Record<string, unknown>[] = [];
  let sweepTotal = 0;
  const reviewSet = new Set([...located.map((x) => x.review_id), ...missing.map((m) => m.review_id)]);
  for (const rv of reviewSet) {
    for (const item of sweepsOf(runId, rv, (id) => fidSet.has(id))) {
      sweepTotal++;
      if (sweeps.length < AUDIT_CAPS.sweeps) sweeps.push(located.length ? sweepView(rv, item) : { ...sweepView(rv, item), ...originOf(item) });
    }
  }
  if (sweepTotal > sweeps.length) cut.push(`sweep items: ${sweepTotal - sweeps.length} more not shown`);

  const findingIndexRows = (rv: string, id: string) => findingRows(runId, rv).filter((r) => r.fid === id);
  const channelKeys = new Set<string>();
  for (const e of entries.values()) channelKeys.add(L.legacy ? e.id : (e.uid ?? e.id));
  for (const { x } of verdicts) if (!uidOf(x.f) && x.f.ledger_id) channelKeys.add(x.f.ledger_id);
  const current = {
    storage: legacy ? "legacy (old layout, read-only until migrated)" : "current (per-item records)",
    findings: verdicts.map(({ x }) => ({ review_id: x.review_id, record: x.f, index_rows: findingIndexRows(x.review_id, x.f.id) })),
    entries: [...entries.values()].map(entryView),
    entry: fid ? entryView(verdicts[0]?.v.entry ?? null) : undefined,
    ledger_index_rows: allRows.slice(0, AUDIT_CAPS.rows),
    sweeps,
    channels: [...channelKeys].map((k) => channelView(runId, k, roomCounts, (key) => rget("room", key))),
  };

  // Backup.
  const B = backupView(runId);
  let backup: Record<string, unknown>;
  if (!B.present) {
    backup = { present: false, note: B.note, marker_state: B.marker_state ?? null };
  } else {
    const oldLedger = B.read("ledger", runId);
    const oldEntries: Record<string, LedgerEntry> = isObj(oldLedger) && isObj(oldLedger.entries) ? oldLedger.entries : {};
    const oldFindings: { review_id: string; record: Finding }[] = [];
    const oldSweeps: Record<string, unknown>[] = [];
    const oldLabels = new Set<string>(anchor.labels);
    for (const rv of reviews) {
      const doc = B.read("findings", `${runId}:${rv}`);
      if (!isObj(doc) || !Array.isArray(doc.items)) continue;
      for (const f of doc.items as Finding[]) {
        const hit = fidSet.has(f.id) || (!fid && anchor.labels.includes(f.ledger_id));
        if (!hit || oldFindings.length >= AUDIT_CAPS.findings) continue;
        oldFindings.push({ review_id: rv, record: f });
        if (f.ledger_id) oldLabels.add(f.ledger_id);
      }
      const sw = B.read("sweep", `${runId}:${rv}`);
      if (isObj(sw) && Array.isArray(sw.items)) {
        for (const item of sw.items) {
          if (!fidSet.has(item?.finding_id) && !oldFindings.some((o) => o.record.id === item?.finding_id)) continue;
          if (oldSweeps.length < AUDIT_CAPS.sweeps) {
            oldSweeps.push({ ...sweepView(rv, item), raw_ledger_id: item.ledger_id, ...(fid && !located.length ? originOf(item) : {}) });
          }
        }
      }
    }
    const oldRoom = B.read("room", runId);
    const oldCounts = isObj(oldRoom) && isObj(oldRoom.counts) ? (oldRoom.counts as Record<string, number>) : null;
    backup = {
      present: true,
      note: B.note,
      marker_state: B.marker_state,
      ledger: isObj(oldLedger)
        ? {
            next: oldLedger.next ?? null,
            entries: [...oldLabels].map((id) => ({ display_id: id, entry: isObj(oldEntries[id]) ? { ...oldEntries[id], id } : null })),
          }
        : null,
      findings: oldFindings,
      sweeps: oldSweeps,
      channels: [...oldLabels].map((k) => channelView(runId, k, oldCounts, (key) => B.read("room", key))),
      documents: (B.docs ?? []).filter((d) => ["ledger", "findings", "sweep", "room"].includes(d.c)).slice(0, 50),
    };
    if (!oldFindings.length) (backup as any).findings_note = "no matching finding in the backup's old findings documents";
  }

  // Mapping.
  let mapping: Record<string, unknown>;
  if (fid && !located.length) {
    const first = (missing[0] ?? missingBackup[0]).item;
    const label = String(first.ledger_id ?? "");
    const uid = missing[0] && typeof first.ledger_uid === "string" && first.ledger_uid ? (first.ledger_uid as string) : null;
    const bound = uid ? L.entry(uid) : null;
    const owner = ownerView(L, label);
    const own = missing[0] && !L.legacy ? ownEntry(run, missing[0].review_id, missing[0].item) : null;
    mapping = {
      own_entry: own ? { ...entryView(own), indexed: L.rows.some((r) => r.uid === own.uid) } : null,
      finding_id: fid,
      verdict: "missing_origin",
      display_id_owner: owner,
      alias: null,
      alias_owner: null,
      origin: { role: first.role, pane: first.origin, ledger_id: label || null, ledger_uid: uid },
      sweep_bound_to: bound ? entryView(bound) : null,
      explanation:
        `finding ${fid} has no finding record in any review (its write failed), but ${missing.length} current and ` +
        `${missingBackup.length} backup sweep item(s) of ${first.role} name it as their origin (pane ${first.origin}, label ${label || "none"})` +
        (owner ? `; ${label} belongs to ${owner.role} pane ${owner.pane} (uid ${owner.uid})` : "") +
        (bound && (bound.role !== first.role || bound.pane !== first.origin) ? `; the sweep is bound to that entry, not its own` : "") +
        (own ? `. The entry it opened is there (${own.id}, uid ${own.uid}${L.rows.some((r) => r.uid === own.uid) ? "" : ", without its index row"})` : "") +
        `. The owner's restore-origin action ${own ? "binds it to that entry" : "restores it from the sweep item"}.`,
    };
  } else if (fid) {
    const v = verdicts[0].v;
    const f = verdicts[0].x.f;
    const lost = L.legacy
      ? []
      : [
          ...(findingIndexRows(verdicts[0].x.review_id, fid).length ? [] : ["the finding"]),
          ...(v.entry?.uid && !L.rows.some((r) => r.uid === v.entry!.uid) ? [`its entry ${v.entry.id}`] : []),
        ];
    if (lost.length && v.verdict === "bound_to_own_entry") {
      v.verdict = "lost_index_row";
      v.explanation += `; but ${lost.join(" and ")} lost the row in its index, so nothing shows it. sbr_repair_findings (or the owner's restore-origin action) puts it back`;
    }
    mapping = {
      finding_id: fid,
      verdict: v.verdict,
      display_id_owner: v.display_id_owner,
      // The display id the finding carried before the migration renamed it.
      alias: f.ledger_alias ?? null,
      alias_owner: ownerView(L, f.ledger_alias),
      explanation: v.explanation,
    };
  } else {
    const ref = did || anchor.labels[0] || "";
    const owner = ownerView(L, ref) ?? (uidArg ? ownerView(L, anchor.labels[0]) : null);
    mapping = {
      display_id_owner: owner,
      findings: verdicts.map(({ x, v }) => ({ finding_id: x.f.id, review_id: x.review_id, verdict: v.verdict, explanation: v.explanation })),
      explanation: owner
        ? `${did || uidArg} belongs to ${owner.role ?? "an entry"} pane ${owner.pane ?? "?"} (${owner.id}, uid ${owner.uid}); ${verdicts.length} finding(s) bound to it or carrying its label`
        : `${did || uidArg} is not in the ledger`,
    };
  }

  // Role.
  const missingRole = (missing[0] ?? missingBackup[0])?.item?.role ?? null;
  const roleName = str(a.role) || located[0]?.f.role || missingRole || (anchor.uid ? (L.entry(anchor.uid)?.role ?? null) : null);
  const role = opts.backup === false ? null : roleView(run, reviewId, roleName);

  const out: Record<string, unknown> = { run_id: runId, current, backup, mapping, role, cut };
  return fitAnswer(out);
}

/// Keep the answer under AUDIT_MAX_BYTES: drop the long lists first, saying so.
function fitAnswer(out: Record<string, any>): Record<string, unknown> {
  const size = () => JSON.stringify(out).length;
  if (size() <= AUDIT_MAX_BYTES) return out;
  const trims: [string, () => void][] = [
    ["backup documents list", () => { if (out.backup?.documents) out.backup.documents = []; }],
    ["sweep answers (owed panes kept)", () => {
      for (const s of [...(out.current.sweeps ?? []), ...(out.backup?.sweeps ?? [])]) { s.answers_cut += s.answers.length; s.answers = []; }
    }],
    ["backup findings beyond the first 3", () => { if (out.backup?.findings) out.backup.findings = out.backup.findings.slice(0, 3); }],
    ["current findings beyond the first 3", () => { out.current.findings = out.current.findings.slice(0, 3); }],
  ];
  for (const [what, fn] of trims) {
    fn();
    out.cut.push(`over ${AUDIT_MAX_BYTES} bytes: ${what} cut`);
    if (size() <= AUDIT_MAX_BYTES) return out;
  }
  return out;
}
