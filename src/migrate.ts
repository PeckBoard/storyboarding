// The 1.8.0 storage migration (docs/WRITER.md, Storage and Identity): a run
// stored in the old layout — ONE `ledger/<run>` document, one
// `findings/<run>:<review>` and one `sweep/<run>:<review>` document per review,
// one `fixdesk/<run>:<review>` document per fix desk round, room channels
// keyed by display id — moves to per-item records with permanent uids
// (records.ts, fixdesk.ts).
//
// NEVER AUTOMATIC. A legacy run is read-only (legacy.ts) until the owner runs
// `POST migrate {id, dry_run}`: first a dry run (a report; writes nothing),
// then the real migration. The real one goes IN STEPS, so no call needs more
// than one host call's time: each call does at most `maxItems` store writes
// or verification reads (about 150) or `maxMs` (about 8 s), records where it
// got to in `migration/<run>` and answers `{report, done, progress}`; the
// caller calls again until `done`. A crash between (or inside) steps resumes
// from the cursor: every write is idempotent and the plan is deterministic
// (uids and timestamps derive from the run and the migration's start), so a
// step that is repeated writes the same documents.
//
//   migration/<run>                  marker { state, cursor, stamp, backup,
//                                    tally, … }
//                                    state: backup → write → verify →
//                                    migrated | (restore → rolled_back);
//                                    an owner abort: backup (no header yet)
//                                    → discard → marker removed, else
//                                    restore → rolled_back
//   migration/<run>:report:<n>       { part, parts, collisions, orphans,
//                                    renames, ambiguous }: the report's full
//                                    lists, each part under 150 KB
//   backup/<run>/<stamp>             { run_id, at, docs: { c, k }[] }
//   backup/<run>/<stamp>/<c>/<k>     { c, k, parts, bytes }: one old document
//   backup/<run>/<stamp>/<c>/<k>#<n> { data }: part n of its JSON text
//   quarantine/<run>                 { run_id, count, parts }: links the
//                                    migration could not resolve
//                                    unambiguously, for the owner
//   quarantine/<run>:part:<n>        { run_id, part, parts, items }: under
//                                    150 KB each
//
// Phases. BACKUP copies every old document the migration will overwrite or
// delete, in parts, before anything else is written. WRITE writes the report
// parts, the new records, then their index shards, then overwrites the old
// heads (the moment the run switches layout), then deletes the moved room
// channels; from the first WRITE step on, the plan is read from the backup,
// never from the half-changed store. VERIFY checks the result against the
// plan in steps too: one read per record and per index, running tallies in
// the marker, and the last step compares them with the plan; a mismatch
// RESTOREs every old document byte for byte and removes every new one, then
// marks the run `rolled_back` (still read-only, still legacy). The run's own
// status is never written.
//
// ABORT. `POST migrate {id, abort: true}` (the owner's) forces RESTORE from
// backup, write or verify, in steps like the rest, and ends `rolled_back`.
// Before the backup header exists nothing but backup parts has been written:
// the abort DISCARDs them and removes the marker. A `migrated` run is never
// aborted.
//
// REPORT. An answer's collisions, orphans, renames and ambiguous lists hold at
// most 200 items each (`truncated` counts what was left out);
// `GET migrate-report?id=&part=` serves the full lists.
//
// Display-id collisions (the same `SB-Fnnn` claimed by more than one finding
// or entry) and orphan findings (a finding whose ledger write failed, so its
// id was never saved and was later reused) are resolved WITHOUT losing data:
// the entry the ledger actually holds keeps its id, and each orphan or
// colliding finding group becomes an entry of its own under a NEW display id,
// keeping the old one as an alias.

import {
  LAYOUT,
  type LedgerRow,
  findingKey,
  findingsHeadKey,
  getFindings,
  getLedger,
  isObj,
  ledgerEntryKey,
  packRows,
  pendingIntents,
  rdel,
  readShards,
  readSweepItems,
  repairIntents,
  rget,
  rput,
  rputRaw,
  shardKey,
  shortHash,
  sweepHeadKey,
  sweepItemKey,
} from "./records";
import {
  IN_PROGRESS,
  LEGACY_MESSAGE,
  MIGRATION,
  isFrozen,
  isLegacyHead,
  isLegacyRound,
  isLegacyRun,
  legacyChannelKey,
  migrationMarker,
  seenDocs,
  withMigrationWrites,
} from "./legacy";
import { fingerprint, ledgerId } from "./rules";
import { repairLine } from "./provenance";
import { isBusyError } from "./lock";
import { StorageError, appendActivity, clip, docBytes, getReview, getRun, nowIso, putRun } from "./store";
import { type Finding, type LedgerEntry, type Run, LIMITS, isLive } from "./types";
import type { SweepItem } from "./sweep";

export { MIGRATION };

// Literals, not other modules' constants: fixdesk.ts and room.ts sit in an
// import cycle with this module's importers.
const LEDGER = "ledger";
const FINDINGS = "findings";
const SWEEP = "sweep";
const FIXDESK = "fixdesk";
const ROOM = "room";
const ROOM_SEEN = "room_seen";
export const BACKUP = "backup";
export const QUARANTINE = "quarantine";

/// Store writes one step may make, and the time it may take.
export const STEP_ITEMS = 150;
export const STEP_MS = 8000;
/// Characters of an old document's JSON per backup part (at most 3 bytes a
/// character once stored as a JSON string: far under the document budget).
export const BACKUP_PART_CHARS = 60000;
/// Items per report list in an answer; the full lists go in report parts of
/// at most REPORT_PART_BYTES each (migration/<run>:report:<n>).
export const REPORT_LIST_CAP = 200;
export const REPORT_PART_BYTES = 150_000;
/// Problem texts verification keeps (the rest are counted).
const VERIFY_PROBLEMS = 50;
/// Bytes per quarantine part (quarantine/<run>:part:<n>).
export const QUARANTINE_PART_BYTES = 150_000;

export interface MigrationCounts {
  entries: number;
  findings: number;
  sweeps: number;
  tickets: number;
  channels: number;
  proposals: number;
  seen: number;
}

export interface Claim {
  kind: "entry" | "finding";
  role: string;
  pane: number;
  uid?: string;
  finding_id?: string;
  review_id?: string;
}

export interface MigrationReport {
  run_id: string;
  dry_run: boolean;
  /// `legacy`: a dry run of a run still in the old layout; `current`: already
  /// migrated (nothing to do); `migrating`: a real migration is under way
  /// (call again); `migrated`: done and verified; `rolled_back`: verification
  /// failed and every old document was restored.
  state: "legacy" | "current" | "migrating" | "migrated" | "rolled_back";
  /// What the old layout holds, and what the new one will hold.
  counts: MigrationCounts;
  after: MigrationCounts;
  references: { resolved: number; unresolved: number };
  /// Display ids claimed by more than one entry or finding group.
  collisions: { display_id: string; claims: Claim[] }[];
  /// Findings whose ledger id has no entry at all.
  orphans: { finding_id: string; review_id: string; ledger_id: string; role: string; pane: number }[];
  /// The new entries an orphan or colliding finding group got.
  renames: { old_id: string; new_id: string; uid: string; reason: "orphan" | "collision"; finding_ids: string[] }[];
  /// Links put in quarantine/<run> for the owner.
  ambiguous: { kind: string; ref: string; review_id?: string; finding_id?: string; why: string }[];
  backup: string | null;
  verified: boolean | null;
  error: string | null;
  /// Items each list above left out (an answer holds at most 200 per list);
  /// the full lists are in `report_parts` parts (GET migrate-report).
  truncated: { collisions: number; orphans: number; renames: number; ambiguous: number };
  report_parts: number;
}

export interface MigrationProgress {
  /// backup | write | verify | restore | migrated | rolled_back
  phase: string;
  /// Position in the current phase's list of store operations, and its length.
  cursor: number;
  total: number;
  backed_up: number;
  written: number;
  /// Verification checks done (verify phase).
  checked: number;
  restored: number;
  calls: number;
}

export interface MigrationStep {
  report: MigrationReport;
  /// False while a real migration needs another call.
  done: boolean;
  progress: MigrationProgress | null;
}

interface PlannedRound {
  review_id: string;
  fields: Record<string, unknown>;
  tickets: any[];
}

interface Plan {
  report: MigrationReport;
  /// The ledger is (re)written in the new layout.
  ledgerRewrite: boolean;
  entries: LedgerEntry[];
  next: number;
  findings: Map<string, Finding[]>;
  sweeps: Map<string, SweepItem[]>;
  rounds: PlannedRound[];
  roomIndex: { key: string; doc: any } | null;
  channelMoves: { from: string; to: string; doc: any }[];
  seen: { key: string; doc: any }[];
  quarantine: { head: Record<string, unknown>; parts: Record<string, unknown>[] } | null;
  /// Every old document the migration will overwrite or delete.
  old: { c: string; k: string; d: any }[];
}

/// Where the plan reads the OLD documents: the store itself before anything
/// is written, the backup afterwards.
interface Source {
  get(c: string, k: string): any;
  seen(): { key: string; value: any }[];
}

function emptyCounts(): MigrationCounts {
  return { entries: 0, findings: 0, sweeps: 0, tickets: 0, channels: 0, proposals: 0, seen: 0 };
}

function numOf(id: unknown): number {
  const m = /^SB-F(\d+)$/.exec(String(id ?? ""));
  return m ? Number(m[1]) : 0;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/// The finding a ledger entry holds under this id really belongs to it:
/// the same fingerprint, or (a `still` finding, or a full review's finding)
/// the same role and pane. A `still` finding of another role or pane names an
/// id that is not its own (before 1.8.4 it was bound to whatever entry held
/// the id): a collision. A `new` finding, or a sweep hit (it always opens an
/// entry of its own), with another fingerprint opened an entry whose ledger
/// write failed: a collision. So is a full review's finding of ANOTHER role.
/// A full review's finding of the same role on another pane is ambiguous (a
/// reviewer may have named the id itself): kept apart and quarantined.
function belongs(f: Finding, e: LedgerEntry): { yes: boolean; ambiguous: boolean } {
  if (fingerprint(f.role, f.pane, f.message) === e.fingerprint) return { yes: true, ambiguous: false };
  if (f.kind === "still") return { yes: f.role === e.role && f.pane === e.pane, ambiguous: false };
  if (f.kind === "new" || f.sweep_of) return { yes: false, ambiguous: false };
  if (f.role !== e.role) return { yes: false, ambiguous: false };
  if (f.pane === e.pane) return { yes: true, ambiguous: false };
  return { yes: false, ambiguous: true };
}

// ── The plan (pure reads, deterministic) ────────────────────────────────────

function planUids(runId: string): (salt: string) => string {
  const used = new Set<string>();
  return (salt: string) => {
    let s = salt;
    for (;;) {
      const uid = `le_${shortHash(`${runId}|${s}`).slice(0, 12)}`;
      if (!used.has(uid)) {
        used.add(uid);
        return uid;
      }
      s += "'";
    }
  };
}

function plan(run: Run, dryRun: boolean, src: Source, now: string): Plan {
  const runId = run.id;
  const report: MigrationReport = {
    run_id: runId,
    dry_run: dryRun,
    state: "legacy",
    counts: emptyCounts(),
    after: emptyCounts(),
    references: { resolved: 0, unresolved: 0 },
    collisions: [],
    orphans: [],
    renames: [],
    ambiguous: [],
    backup: null,
    verified: null,
    error: null,
    truncated: { collisions: 0, orphans: 0, renames: 0, ambiguous: 0 },
    report_parts: 0,
  };
  const old: Plan["old"] = [];
  const uidFor = planUids(runId);

  // The ledger.
  const ledgerDoc = src.get(LEDGER, runId);
  const ledgerLegacy = ledgerDoc === null || isLegacyHead(ledgerDoc);
  let entries: LedgerEntry[];
  let next: number;
  if (isLegacyHead(ledgerDoc)) {
    old.push({ c: LEDGER, k: runId, d: ledgerDoc });
    entries = Object.entries(ledgerDoc.entries as Record<string, LedgerEntry>)
      .sort(([a], [b]) => numOf(a) - numOf(b) || a.localeCompare(b))
      .map(([id, e]) => ({ ...e, id, uid: e.uid || uidFor(`entry|${id}`) }));
    next = Number(ledgerDoc.next) || 1;
  } else if (ledgerDoc === null) {
    entries = [];
    next = 1;
  } else {
    const cur = getLedger(runId);
    entries = Object.values(cur.entries);
    next = cur.next;
  }
  report.counts.entries = entries.length;
  report.counts.proposals = entries.filter((e) => e.pending_resolution).length;
  const byId = new Map(entries.map((e) => [e.id, e]));

  // Findings, per review.
  const findings = new Map<string, Finding[]>();
  const legacyFindings = new Set<string>();
  for (const rv of run.review_ids ?? []) {
    const head = src.get(FINDINGS, findingsHeadKey(runId, rv));
    if (isLegacyHead(head)) {
      old.push({ c: FINDINGS, k: findingsHeadKey(runId, rv), d: head });
      findings.set(rv, (head.items as Finding[]).map((f) => ({ ...f })));
      legacyFindings.add(rv);
    } else {
      findings.set(rv, getFindings(runId, rv));
    }
  }
  if (!ledgerLegacy && legacyFindings.size) {
    throw new Error(
      `run ${runId} mixes a new-layout ledger with old-layout findings; it cannot be migrated automatically, the owner must look at it`,
    );
  }
  for (const list of findings.values()) report.counts.findings += list.length;
  for (const list of findings.values()) for (const f of list) next = Math.max(next, numOf(f.ledger_id) + 1);
  for (const e of entries) next = Math.max(next, numOf(e.id) + 1);

  // Classify every finding of a legacy review against the entry its id names.
  const oldLid = new Map<string, string>();
  const groups = new Map<string, { old: string; reason: "orphan" | "collision"; items: { f: Finding; rv: string }[] }>();
  const claims = new Map<string, Claim[]>();
  const claim = (id: string, c: Claim) => claims.set(id, [...(claims.get(id) ?? []), c]);
  for (const e of entries) claim(e.id, { kind: "entry", role: e.role, pane: e.pane, uid: e.uid });
  for (const rv of legacyFindings) {
    for (const f of findings.get(rv) ?? []) {
      oldLid.set(f.id, f.ledger_id);
      const e = byId.get(f.ledger_id);
      if (e) {
        const b = belongs(f, e);
        if (b.yes) {
          f.ledger_uid = e.uid;
          report.references.resolved++;
          continue;
        }
        if (b.ambiguous) {
          report.ambiguous.push({
            kind: "finding",
            ref: f.ledger_id,
            review_id: rv,
            finding_id: f.id,
            why: `a full-review finding names ${f.ledger_id} but matches neither its fingerprint nor its role and pane; kept apart under a new id`,
          });
        }
      } else {
        report.orphans.push({ finding_id: f.id, review_id: rv, ledger_id: f.ledger_id, role: f.role, pane: f.pane });
      }
      const key = `${f.ledger_id}|${f.role}|${fingerprint(f.role, f.pane, f.message)}`;
      const g = groups.get(key) ?? { old: f.ledger_id, reason: e ? "collision" : "orphan", items: [] };
      g.items.push({ f, rv });
      groups.set(key, g);
    }
  }
  for (const g of groups.values()) {
    const first = g.items[0];
    claim(g.old, { kind: "finding", role: first.f.role, pane: first.f.pane, finding_id: first.f.id, review_id: first.rv });
  }
  for (const [id, cs] of claims) if (cs.length > 1) report.collisions.push({ display_id: id, claims: cs });
  const colliding = new Set(report.collisions.map((c) => c.display_id));

  // Each orphan or colliding group becomes an entry under a NEW display id.
  for (const [gkey, g] of groups) {
    const items = g.items;
    const first = items[0].f;
    const last = items[items.length - 1].f;
    const uid = uidFor(`group|${gkey}|${first.id}`);
    const id = ledgerId(next++);
    const firstReview = items[0].rv;
    const session = first.computed ? null : (getReview(runId, firstReview)?.roles[first.role]?.session_id ?? null);
    const entry: LedgerEntry = {
      id,
      uid,
      aliases: [g.old],
      status: "open",
      role: first.role,
      pane: first.pane,
      severity: last.severity,
      message: clip(first.message, LIMITS.message),
      fingerprint: fingerprint(first.role, first.pane, first.message),
      first_review: firstReview,
      last_review: items[items.length - 1].rv,
      regressions: 0,
      waiver: null,
      note: clip(
        `Recovered by the storage migration: this finding carried ${g.old}, ` +
          (g.reason === "orphan" ? "an id its ledger write never saved." : "which the ledger holds for another finding."),
        LIMITS.note,
      ),
      updated_at: now,
      provenance: first.computed ? "computed" : "reviewer",
      originator: { role: first.role, session_id: session, review_id: firstReview },
      pending_resolution: null,
      settled: null,
    };
    entries.push(entry);
    byId.set(id, entry);
    for (const { f } of items) {
      f.ledger_alias = g.old;
      f.ledger_id = id;
      f.ledger_uid = uid;
      report.references.resolved++;
    }
    report.renames.push({ old_id: g.old, new_id: id, uid, reason: g.reason, finding_ids: items.map((x) => x.f.id) });
  }
  // A legacy entry without provenance: computed when the finding that opened
  // it was the geometry engine's.
  for (const e of entries) {
    if (e.provenance) continue;
    const opener = (findings.get(e.first_review) ?? []).find((f) => f.ledger_uid === e.uid);
    e.provenance = opener?.computed ? "computed" : "reviewer";
  }
  const uidOfUnique = (id: string): string | null => (colliding.has(id) ? null : (byId.get(id)?.uid ?? null));

  // Sweeps, per review.
  const sweeps = new Map<string, SweepItem[]>();
  for (const rv of run.review_ids ?? []) {
    const head = src.get(SWEEP, sweepHeadKey(runId, rv));
    if (!isLegacyHead(head)) {
      const cur = readSweepItems(runId, rv).items as SweepItem[];
      report.counts.sweeps += cur.length;
      continue;
    }
    old.push({ c: SWEEP, k: sweepHeadKey(runId, rv), d: head });
    const items = (head.items as SweepItem[]).map((i) => JSON.parse(JSON.stringify(i)) as SweepItem);
    report.counts.sweeps += items.length;
    const list = findings.get(rv) ?? [];
    for (const item of items) {
      const oldItemLid = item.ledger_id;
      const origin = list.find((f) => f.id === item.finding_id);
      if (origin?.ledger_uid) {
        item.ledger_id = origin.ledger_id;
        item.ledger_uid = origin.ledger_uid;
        report.references.resolved++;
      } else if (uidOfUnique(oldItemLid)) {
        item.ledger_uid = uidOfUnique(oldItemLid)!;
        report.references.resolved++;
      } else {
        report.references.unresolved++;
        report.ambiguous.push({ kind: "sweep", ref: oldItemLid, review_id: rv, finding_id: item.finding_id, why: "the sweep's origin finding is gone and its id is claimed twice" });
      }
      for (const [pane, ans] of Object.entries(item.answers ?? {})) {
        if (!ans?.linked) continue;
        const hit = list.filter(
          (f) => f.pane === Number(pane) && f.role === item.role && (f.sweep_of === oldItemLid || oldLid.get(f.id) === ans.linked),
        );
        if (hit.length === 1 && hit[0].ledger_uid) {
          (ans as any).linked_uid = hit[0].ledger_uid;
          ans.linked = hit[0].ledger_id;
          report.references.resolved++;
        } else if (uidOfUnique(ans.linked)) {
          (ans as any).linked_uid = uidOfUnique(ans.linked);
          report.references.resolved++;
        } else {
          report.references.unresolved++;
          report.ambiguous.push({ kind: "sweep_answer", ref: ans.linked, review_id: rv, finding_id: item.finding_id, why: `pane ${pane}'s linked finding cannot be told apart` });
        }
      }
      (item as any).__old = oldItemLid;
    }
    sweeps.set(rv, items);
  }
  // A linked (sweep) finding's origin.
  for (const rv of legacyFindings) {
    const items = sweeps.get(rv) ?? [];
    for (const f of findings.get(rv) ?? []) {
      if (!f.sweep_of) continue;
      const was = oldLid.get(f.id);
      const origin = items.filter(
        (i) => (i as any).__old === f.sweep_of && i.role === f.role && i.answers?.[String(f.pane)]?.linked !== undefined &&
          ((i.answers[String(f.pane)] as any).linked_uid === f.ledger_uid || i.answers[String(f.pane)].linked === was),
      );
      if (origin.length === 1 && origin[0].ledger_uid) {
        f.sweep_of = origin[0].ledger_id;
        f.sweep_of_uid = origin[0].ledger_uid;
        report.references.resolved++;
      } else if (uidOfUnique(f.sweep_of)) {
        f.sweep_of_uid = uidOfUnique(f.sweep_of);
        report.references.resolved++;
      } else {
        report.references.unresolved++;
        report.ambiguous.push({ kind: "sweep_of", ref: f.sweep_of, review_id: rv, finding_id: f.id, why: "the finding's sweep origin id is claimed twice" });
      }
    }
  }
  for (const items of sweeps.values()) for (const i of items) delete (i as any).__old;

  // Fix desk rounds: one document per round becomes a head plus one record
  // per ticket.
  const rounds: PlannedRound[] = [];
  const desk = src.get(FIXDESK, runId);
  for (const rv of isObj(desk) && Array.isArray(desk.review_ids) ? (desk.review_ids as string[]) : []) {
    const head = src.get(FIXDESK, `${runId}:${rv}`);
    if (!isLegacyRound(head)) continue;
    old.push({ c: FIXDESK, k: `${runId}:${rv}`, d: head });
    const { tickets, ...fields } = head;
    const seenIds = new Set<string>();
    const list = (tickets as any[]).filter(isObj).map((t) => {
      const copy = JSON.parse(JSON.stringify(t));
      let id = String(copy.id ?? "");
      if (!id || seenIds.has(id) || /[/:]/.test(id)) {
        const was = id;
        let n = 2;
        const stem = (id || "ticket").replace(/[/:]/g, "-");
        id = stem;
        while (seenIds.has(id)) id = `${stem}-${n++}`;
        report.ambiguous.push({ kind: "ticket", ref: was, review_id: rv, why: `a fix ticket id that is empty, repeated or not key-safe; stored as ${id}` });
        copy.id = id;
      }
      seenIds.add(id);
      return copy;
    });
    report.counts.tickets += list.length;
    rounds.push({ review_id: rv, fields, tickets: list });
  }

  // Room channels: their documents move from the display id to the uid.
  let roomIndex: Plan["roomIndex"] = null;
  const channelMoves: Plan["channelMoves"] = [];
  const room = src.get(ROOM, runId);
  if (isObj(room) && isObj(room.counts) && Object.keys(room.counts).some(legacyChannelKey)) {
    old.push({ c: ROOM, k: runId, d: room });
    const counts: Record<string, number> = {};
    for (const [k, n] of Object.entries(room.counts as Record<string, number>)) {
      if (!legacyChannelKey(k)) {
        counts[k] = n;
        continue;
      }
      report.counts.channels++;
      const e = byId.get(k);
      const doc = src.get(ROOM, `${runId}:${k}`);
      if (!e?.uid) {
        counts[k] = n;
        report.references.unresolved++;
        report.ambiguous.push({ kind: "channel", ref: k, why: "a channel whose ledger id is not in the ledger; left where it is" });
        continue;
      }
      counts[e.uid] = n;
      report.references.resolved++;
      if (doc !== null) {
        old.push({ c: ROOM, k: `${runId}:${k}`, d: doc });
        channelMoves.push({ from: `${runId}:${k}`, to: `${runId}:${e.uid}`, doc });
      }
    }
    roomIndex = { key: runId, doc: { ...room, counts } };
  }
  const seen: Plan["seen"] = [];
  for (const s of src.seen()) {
    if (!isObj(s.value?.seen) || !Object.keys(s.value.seen).some(legacyChannelKey)) continue;
    report.counts.seen++;
    old.push({ c: ROOM_SEEN, k: s.key, d: s.value });
    const map: Record<string, number> = {};
    for (const [k, n] of Object.entries(s.value.seen as Record<string, number>)) {
      const uid = legacyChannelKey(k) ? byId.get(k)?.uid : null;
      map[uid ?? k] = Math.max(Number(map[uid ?? k]) || 0, Number(n) || 0);
    }
    seen.push({ key: s.key, doc: { ...s.value, seen: map } });
  }

  // Links for the owner to look at, added to any earlier quarantine (one old
  // `{ items }` document, or a head and its parts).
  let quarantine: Plan["quarantine"] = null;
  if (report.ambiguous.length) {
    const q = src.get(QUARANTINE, runId);
    const earlier: any[] = [];
    if (q !== null) old.push({ c: QUARANTINE, k: runId, d: q });
    if (isObj(q) && Array.isArray(q.items)) earlier.push(...q.items);
    else if (isObj(q) && Number.isInteger(q.parts)) {
      for (let n = 0; n < q.parts; n++) {
        const part = src.get(QUARANTINE, quarantinePartKey(runId, n));
        if (part === null) continue;
        old.push({ c: QUARANTINE, k: quarantinePartKey(runId, n), d: part });
        if (isObj(part) && Array.isArray(part.items)) earlier.push(...part.items);
      }
    }
    quarantine = quarantineDocs(runId, [...earlier, ...report.ambiguous.map((a) => ({ ...a, at: now }))]);
  }

  report.after = {
    entries: entries.length,
    findings: report.counts.findings,
    sweeps: report.counts.sweeps,
    tickets: report.counts.tickets,
    channels: report.counts.channels,
    proposals: entries.filter((e) => e.pending_resolution).length,
    seen: report.counts.seen,
  };
  const legacyOnly = new Map([...findings].filter(([rv]) => legacyFindings.has(rv)));
  return {
    report,
    ledgerRewrite: ledgerLegacy && (ledgerDoc !== null || entries.length > 0),
    entries,
    next,
    findings: legacyOnly,
    sweeps,
    rounds,
    roomIndex,
    channelMoves,
    seen,
    quarantine,
    old,
  };
}

function hashOld(old: Plan["old"]): string {
  return shortHash(JSON.stringify(old.map((o) => [o.c, o.k, o.d])));
}

// ── Sources: the live store, or the backup ──────────────────────────────────

function liveSource(runId: string): Source {
  return { get: (c, k) => rget(c, k), seen: () => seenDocs(runId) };
}

function backupBase(runId: string, stamp: string): string {
  return `${runId}/${stamp}`;
}

function backupDocKey(runId: string, stamp: string, c: string, k: string): string {
  return `${backupBase(runId, stamp)}/${c}/${k}`;
}

/// One old document out of a backup, exactly as it was (null if missing).
export function readBackupDoc(runId: string, stamp: string, c: string, k: string): any {
  const key = backupDocKey(runId, stamp, c, k);
  const head = rget(BACKUP, key);
  if (!isObj(head) || typeof head.parts !== "number") return null;
  let text = "";
  for (let n = 0; n < head.parts; n++) {
    const part = rget(BACKUP, `${key}#${n}`);
    if (!isObj(part) || typeof part.data !== "string") throw new StorageError(`backup ${BACKUP}/${key} is missing part ${n}`);
    text += part.data;
  }
  return JSON.parse(text);
}

function backupSource(runId: string, stamp: string): Source {
  const header = rget(BACKUP, backupBase(runId, stamp));
  if (!isObj(header) || !Array.isArray(header.docs)) throw new StorageError(`the backup ${BACKUP}/${backupBase(runId, stamp)} is missing`);
  const listed = header.docs as { c: string; k: string }[];
  const has = new Set(listed.map((d) => `${d.c}\u0001${d.k}`));
  return {
    get: (c, k) => {
      if (has.has(`${c}\u0001${k}`)) return readBackupDoc(runId, stamp, c, k);
      // The round list is never changed by the migration; every other
      // document the plan reads was absent (or not old) when it started.
      if (c === FIXDESK && k === runId) return rget(c, k);
      return null;
    },
    seen: () => listed.filter((d) => d.c === ROOM_SEEN).map((d) => ({ key: d.k, value: readBackupDoc(runId, stamp, d.c, d.k) })),
  };
}

// ── Store operations of each phase (deterministic lists) ────────────────────

type StoreOp = { op: "put"; c: string; k: string; d: unknown; raw?: boolean } | { op: "del"; c: string; k: string };

function backupOps(runId: string, stamp: string, p: Plan): StoreOp[] {
  const ops: StoreOp[] = [];
  for (const o of p.old) {
    const key = backupDocKey(runId, stamp, o.c, o.k);
    const text = JSON.stringify(o.d);
    const parts = Math.max(1, Math.ceil(text.length / BACKUP_PART_CHARS));
    for (let n = 0; n < parts; n++) {
      ops.push({ op: "put", c: BACKUP, k: `${key}#${n}`, d: { data: text.slice(n * BACKUP_PART_CHARS, (n + 1) * BACKUP_PART_CHARS) } });
    }
    ops.push({ op: "put", c: BACKUP, k: key, d: { c: o.c, k: o.k, parts, bytes: text.length } });
  }
  // The header last: a backup is complete when it is there.
  ops.push({ op: "put", c: BACKUP, k: backupBase(runId, stamp), d: { run_id: runId, at: nowIso(), docs: p.old.map((o) => ({ c: o.c, k: o.k })) } });
  return ops;
}

function indexOps(c: string, base: string, rows: any[]): { ops: StoreOp[]; shards: number } {
  const packed = packRows(rows);
  return { ops: packed.map((r, n) => ({ op: "put" as const, c, k: shardKey(base, n), d: { rows: r } })), shards: packed.length };
}

/// New records, then their index shards, then the heads (the old documents
/// are overwritten only here), then the moved channels' old documents go.
function writeOps(runId: string, p: Plan): StoreOp[] {
  const records: StoreOp[] = [];
  const shards: StoreOp[] = [];
  const heads: StoreOp[] = [];
  if (p.ledgerRewrite) {
    for (const e of p.entries) records.push({ op: "put", c: LEDGER, k: ledgerEntryKey(runId, e.uid!), d: e });
    const rows: LedgerRow[] = p.entries.map((e) => ({ uid: e.uid!, id: e.id, ...(e.aliases?.length ? { aliases: e.aliases } : {}) }));
    const ix = indexOps(LEDGER, runId, rows);
    shards.push(...ix.ops);
    heads.push({ op: "put", c: LEDGER, k: runId, d: { run_id: runId, next: p.next, layout: LAYOUT, shards: ix.shards } });
  }
  for (const [rv, list] of p.findings) {
    for (const f of list) records.push({ op: "put", c: FINDINGS, k: findingKey(runId, f.id), d: f });
    const ix = indexOps(FINDINGS, findingsHeadKey(runId, rv), list.map((f) => ({ fid: f.id, ...(f.ledger_uid ? { lid: f.ledger_uid } : {}) })));
    shards.push(...ix.ops);
    heads.push({ op: "put", c: FINDINGS, k: findingsHeadKey(runId, rv), d: { run_id: runId, review_id: rv, layout: LAYOUT, shards: ix.shards } });
  }
  for (const [rv, items] of p.sweeps) {
    for (const i of items) records.push({ op: "put", c: SWEEP, k: sweepItemKey(runId, rv, i.finding_id), d: i });
    const ix = indexOps(SWEEP, sweepHeadKey(runId, rv), items.map((i) => ({ fid: i.finding_id })));
    shards.push(...ix.ops);
    heads.push({ op: "put", c: SWEEP, k: sweepHeadKey(runId, rv), d: { run_id: runId, review_id: rv, layout: LAYOUT, shards: ix.shards } });
  }
  for (const r of p.rounds) {
    const base = `${runId}:${r.review_id}`;
    for (const t of r.tickets) records.push({ op: "put", c: FIXDESK, k: `${base}/${t.id}`, d: t });
    const ix = indexOps(FIXDESK, base, r.tickets.map((t) => ({ tid: t.id })));
    shards.push(...ix.ops);
    heads.push({ op: "put", c: FIXDESK, k: base, d: { ...r.fields, layout: LAYOUT, shards: ix.shards } });
  }
  for (const m of p.channelMoves) records.push({ op: "put", c: ROOM, k: m.to, d: m.doc });
  if (p.roomIndex) heads.push({ op: "put", c: ROOM, k: p.roomIndex.key, d: p.roomIndex.doc });
  for (const s of p.seen) heads.push({ op: "put", c: ROOM_SEEN, k: s.key, d: s.doc });
  if (p.quarantine) {
    p.quarantine.parts.forEach((d, n) => shards.push({ op: "put", c: QUARANTINE, k: quarantinePartKey(runId, n), d }));
    heads.push({ op: "put", c: QUARANTINE, k: runId, d: p.quarantine.head });
  }
  const drops: StoreOp[] = p.channelMoves.map((m) => ({ op: "del", c: ROOM, k: m.from }));
  return [...reportPartOps(runId, p.report), ...records, ...shards, ...heads, ...drops];
}

// ── The report: capped answers, full lists in parts ─────────────────────────

function reportPartKey(runId: string, n: number): string {
  return `${runId}:report:${n}`;
}

// ── The quarantine: a head and its parts ────────────────────────────────────

function quarantinePartKey(runId: string, n: number): string {
  return `${runId}:part:${n}`;
}

/// The quarantine's items split into parts under QUARANTINE_PART_BYTES
/// (deterministic), and a head that counts them.
function quarantineDocs(runId: string, items: unknown[]): NonNullable<Plan["quarantine"]> {
  const lists: unknown[][] = [];
  let cur: unknown[] = [];
  let bytes = 0;
  for (const item of items) {
    const b = docBytes(item) + 1;
    if (cur.length && bytes + b > QUARANTINE_PART_BYTES - 2000) {
      lists.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(item);
    bytes += b;
  }
  if (cur.length) lists.push(cur);
  return {
    head: { run_id: runId, layout: LAYOUT, count: items.length, parts: lists.length },
    parts: lists.map((l, n) => ({ run_id: runId, part: n, parts: lists.length, items: l })),
  };
}

/// Every quarantined link of a run, in order (an old single document or a
/// head and its parts); empty when there is none.
export function readQuarantine(runId: string): any[] {
  const q = rget(QUARANTINE, runId);
  if (isObj(q) && Array.isArray(q.items)) return q.items;
  if (!isObj(q) || !Number.isInteger(q.parts)) return [];
  const out: any[] = [];
  for (let n = 0; n < q.parts; n++) {
    const part = rget(QUARANTINE, quarantinePartKey(runId, n));
    if (isObj(part) && Array.isArray(part.items)) out.push(...part.items);
  }
  return out;
}

const REPORT_LISTS = ["collisions", "orphans", "renames", "ambiguous"] as const;

/// The report's full lists split into documents under REPORT_PART_BYTES
/// (deterministic: the same report, the same parts). Always at least one.
function reportPartDocs(r: MigrationReport): Record<string, unknown>[] {
  const blank = (): Record<(typeof REPORT_LISTS)[number], unknown[]> => ({ collisions: [], orphans: [], renames: [], ambiguous: [] });
  const parts: ReturnType<typeof blank>[] = [];
  let cur = blank();
  let bytes = 0;
  for (const name of REPORT_LISTS) {
    for (const item of r[name] as unknown[]) {
      const b = docBytes(item) + 1;
      if (bytes > 0 && bytes + b > REPORT_PART_BYTES - 2000) {
        parts.push(cur);
        cur = blank();
        bytes = 0;
      }
      cur[name].push(item);
      bytes += b;
    }
  }
  parts.push(cur);
  return parts.map((lists, n) => ({ run_id: r.run_id, part: n, parts: parts.length, ...lists }));
}

function reportPartOps(runId: string, r: MigrationReport): StoreOp[] {
  return reportPartDocs(r).map((d, n) => ({ op: "put" as const, c: MIGRATION, k: reportPartKey(runId, n), d }));
}

/// An answer's report: each list capped at REPORT_LIST_CAP items, with what
/// was left out counted.
function capReport(r: MigrationReport): MigrationReport {
  const cut = (n: number) => Math.max(0, n - REPORT_LIST_CAP);
  return {
    ...r,
    collisions: r.collisions.slice(0, REPORT_LIST_CAP),
    orphans: r.orphans.slice(0, REPORT_LIST_CAP),
    renames: r.renames.slice(0, REPORT_LIST_CAP),
    ambiguous: r.ambiguous.slice(0, REPORT_LIST_CAP),
    truncated: {
      collisions: cut(r.collisions.length),
      orphans: cut(r.orphans.length),
      renames: cut(r.renames.length),
      ambiguous: cut(r.ambiguous.length),
    },
    report_parts: reportPartDocs(r).length,
  };
}
/// Every old document back first (the run reads as before at once), then
/// every new document removed.
function restoreOps(runId: string, p: Plan): StoreOp[] {
  const oldKeys = new Set(p.old.map((o) => `${o.c}\u0001${o.k}`));
  const ops: StoreOp[] = p.old.map((o) => ({ op: "put", c: o.c, k: o.k, d: o.d, raw: true }));
  const gone = new Set<string>();
  for (const w of writeOps(runId, p)) {
    const id = `${w.c}\u0001${w.k}`;
    // The report parts stay: the owner's record of what was found.
    if (w.op !== "put" || w.c === MIGRATION || oldKeys.has(id) || gone.has(id)) continue;
    gone.add(id);
    ops.push({ op: "del", c: w.c, k: w.k });
  }
  return ops;
}

function applyStoreOp(o: StoreOp): void {
  if (o.op === "del") rdel(o.c, o.k);
  else if (o.raw) rputRaw(o.c, o.k, o.d);
  else rput(o.c, o.k, o.d);
}

// ── Verifying (in chunks, like the writes) ──────────────────────────────────

/// What verification has seen so far (kept in the marker between steps).
interface VerifyTally {
  entries: number;
  findings: number;
  sweeps: number;
  tickets: number;
  channels: number;
  proposals: number;
  problems: string[];
  /// Problems past VERIFY_PROBLEMS, counted only.
  more: number;
}

function emptyTally(): VerifyTally {
  return { entries: 0, findings: 0, sweeps: 0, tickets: 0, channels: 0, proposals: 0, problems: [], more: 0 };
}

function problem(t: VerifyTally, text: string): void {
  if (t.problems.length < VERIFY_PROBLEMS) t.problems.push(clip(text, 300));
  else t.more++;
}

/// A store read for verification: a failure stops the step (it resumes from
/// the cursor); it is not a mismatch.
function verifyRead<T>(what: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof StorageError) throw e;
    throw new StorageError(`verification could not read ${what}: ${errText(e)}`);
  }
}

/// One check and its store reads: an index's head, shards and the probe past
/// the last one; one read for a record.
interface VerifyUnit {
  cost: number;
  run: (t: VerifyTally) => void;
}

function rowsOf(sh: { rows: any[][] }, field: string): any[] {
  return sh.rows.flat().filter((r) => isObj(r) && typeof r[field] === "string");
}

/// Every check of the result against the plan, in a deterministic order.
function verifyUnits(runId: string, p: Plan): VerifyUnit[] {
  const shardsOf = new Map<string, number>();
  for (const o of writeOps(runId, p)) {
    const hit = o.op === "put" ? /^(.*):idx:\d+$/.exec(o.k) : null;
    if (hit) shardsOf.set(`${o.c}\u0001${hit[1]}`, (shardsOf.get(`${o.c}\u0001${hit[1]}`) ?? 0) + 1);
  }
  const indexCost = (c: string, base: string) => 2 + (shardsOf.get(`${c}\u0001${base}`) ?? 0);
  const index = (c: string, base: string) => verifyRead(`${c}/${base}`, () => readShards(c, base));
  const read = (c: string, k: string) => verifyRead(`${c}/${k}`, () => rget(c, k));
  const uids = new Set(p.entries.map((e) => e.uid));
  const units: VerifyUnit[] = [];

  units.push({
    cost: indexCost(LEDGER, runId),
    run: (t) => {
      const sh = index(LEDGER, runId);
      if (isLegacyHead(sh.head)) return problem(t, "the ledger is still in the old layout");
      const rows = rowsOf(sh, "uid") as LedgerRow[];
      const ids = rows.map((r) => r.id);
      if (new Set(ids).size !== ids.length) problem(t, "two ledger entries share a display id");
      const idOf = new Map(rows.map((r) => [r.uid, r.id]));
      const lost = p.entries.filter((e) => idOf.get(e.uid!) !== e.id).length;
      if (lost) problem(t, `${lost} ledger entr${lost === 1 ? "y is" : "ies are"} missing from the ledger index`);
    },
  });
  for (const e of p.entries) {
    units.push({
      cost: 1,
      run: (t) => {
        const v = read(LEDGER, ledgerEntryKey(runId, e.uid!));
        if (!isObj(v) || (v.id !== undefined && v.id !== e.id)) return problem(t, `ledger entry ${e.id} was not written`);
        t.entries++;
        if (v.pending_resolution) t.proposals++;
      },
    });
  }
  for (const [rv, list] of p.findings) {
    const base = findingsHeadKey(runId, rv);
    units.push({
      cost: indexCost(FINDINGS, base),
      run: (t) => {
        const sh = index(FINDINGS, base);
        if (isLegacyHead(sh.head)) return problem(t, `review ${rv}'s findings were not converted`);
        const fids = rowsOf(sh, "fid").map((r) => r.fid as string);
        if (fids.length !== list.length) problem(t, `review ${rv} indexes ${fids.length} findings, the plan ${list.length}`);
        else if (fids.some((f, i) => f !== list[i].id)) problem(t, `review ${rv}'s findings are out of order`);
      },
    });
    for (const f of list) {
      units.push({
        cost: 1,
        run: (t) => {
          const v = read(FINDINGS, findingKey(runId, f.id));
          if (!isObj(v)) return problem(t, `finding ${f.id} was not written`);
          if (!v.ledger_uid || !uids.has(v.ledger_uid)) problem(t, `finding ${f.id} links to no entry`);
          t.findings++;
        },
      });
    }
  }
  for (const [rv, items] of p.sweeps) {
    const base = sweepHeadKey(runId, rv);
    units.push({
      cost: indexCost(SWEEP, base),
      run: (t) => {
        const sh = index(SWEEP, base);
        if (isLegacyHead(sh.head)) return problem(t, `review ${rv}'s sweeps were not converted`);
        const n = rowsOf(sh, "fid").length;
        if (n !== items.length) problem(t, `review ${rv} indexes ${n} sweeps, the plan ${items.length}`);
      },
    });
    for (const i of items) {
      units.push({
        cost: 1,
        run: (t) => {
          const v = read(SWEEP, sweepItemKey(runId, rv, i.finding_id));
          if (!isObj(v)) return problem(t, `sweep ${i.finding_id} was not written`);
          if (v.ledger_uid && !uids.has(v.ledger_uid)) problem(t, `sweep ${i.finding_id} links to no entry`);
          t.sweeps++;
        },
      });
    }
  }
  for (const r of p.rounds) {
    const base = `${runId}:${r.review_id}`;
    units.push({
      cost: indexCost(FIXDESK, base),
      run: (t) => {
        const sh = index(FIXDESK, base);
        if (!isObj(sh.head) || Number(sh.head.layout) !== LAYOUT) return problem(t, `fix desk round ${r.review_id} was not converted`);
        const n = rowsOf(sh, "tid").length;
        if (n !== r.tickets.length) problem(t, `fix desk round ${r.review_id} indexes ${n} tickets, the plan ${r.tickets.length}`);
      },
    });
    for (const tk of r.tickets) {
      units.push({
        cost: 1,
        run: (t) => {
          if (!isObj(read(FIXDESK, `${base}/${tk.id}`))) return problem(t, `fix ticket ${tk.id} of round ${r.review_id} was not written`);
          t.tickets++;
        },
      });
    }
  }
  for (const mv of p.channelMoves) {
    units.push({
      cost: 1,
      run: (t) => {
        const moved = read(ROOM, mv.to);
        const want = Array.isArray(mv.doc?.posts) ? mv.doc.posts.length : 0;
        if (!isObj(moved) || (Array.isArray(moved.posts) ? moved.posts.length : 0) !== want) return problem(t, `channel ${mv.from} was not moved`);
        t.channels++;
      },
    });
  }
  return units;
}

/// The last verify step: the problems seen, and the tallies against the plan.
function tallyProblems(p: Plan, t: VerifyTally): string[] {
  const sum = (m: Map<string, unknown[]>) => [...m.values()].reduce((n, l) => n + l.length, 0);
  const want: [string, number, number][] = [
    ["ledger entries", t.entries, p.entries.length],
    ["findings", t.findings, sum(p.findings)],
    ["sweeps", t.sweeps, sum(p.sweeps)],
    ["fix tickets", t.tickets, p.rounds.reduce((n, r) => n + r.tickets.length, 0)],
    ["moved channels", t.channels, p.channelMoves.length],
    ["pending proposals", t.proposals, p.report.after.proposals],
  ];
  const out = [...(t.problems ?? [])];
  if (t.more) out.push(`and ${t.more} more problem(s)`);
  for (const [what, got, need] of want) if (got !== need) out.push(`${got} ${what} verified, the plan ${need}`);
  return out;
}

// ── Running it ──────────────────────────────────────────────────────────────

export interface MigrateOptions {
  dry_run?: boolean;
  /// The owner's abort: roll back (or, before the backup is complete,
  /// discard) a migration under way.
  abort?: boolean;
  /// Store writes or verification reads per step (default STEP_ITEMS) and
  /// time per step (STEP_MS).
  maxItems?: number;
  maxMs?: number;
  /// Tests only: change what verification sees, to force a mismatch.
  verifyHook?: (problems: string[]) => string[];
  /// The repair tool's call (repairTools.ts): `repair by session <id>`,
  /// recorded on the marker and in the activity. Absent: the owner's page.
  by?: string;
  /// Sees the state this call starts from before anything is written; throws
  /// to refuse it (a stale confirm token).
  guard?: (state: string) => void;
}

interface Marker {
  version: number;
  state: string;
  started_at: string;
  at: string;
  stamp: string;
  backup: string;
  old_hash: string;
  cursor: number;
  total: number;
  backed_up: number;
  written: number;
  checked?: number;
  restored: number;
  calls: number;
  error: string | null;
  /// Verification's running tallies (verify phase).
  tally?: VerifyTally;
  /// The owner aborted it.
  aborted?: boolean;
  /// The repair tool that last drove it (`repair by session <id>`).
  by?: string;
  /// Parts of the full report stored at migration/<run>:report:<n>.
  report_parts?: number;
  summary?: Record<string, unknown>;
}

function progressOf(m: Marker | null): MigrationProgress | null {
  if (!m) return null;
  return {
    phase: m.state,
    cursor: Number(m.cursor) || 0,
    total: Number(m.total) || 0,
    backed_up: Number(m.backed_up) || 0,
    written: Number(m.written) || 0,
    checked: Number(m.checked) || 0,
    restored: Number(m.restored) || 0,
    calls: Number(m.calls) || 0,
  };
}

function saveMarker(runId: string, m: Marker): void {
  m.at = nowIso();
  rput(MIGRATION, runId, m);
}

function currentReport(run: Run, dryRun: boolean): MigrationReport {
  const p = plan(run, dryRun, liveSource(run.id), nowIso());
  const m = migrationMarker(run.id);
  return { ...p.report, state: "current", verified: dryRun ? null : true, backup: typeof m?.backup === "string" ? m.backup : null };
}

/// Marker states whose plan is read from the live store (nothing but backup
/// parts has been written).
const LIVE_STATES: readonly string[] = ["backup", "discard"];

/// A dry run's plan of a legacy run (reads only).
function dryPlan(run: Run, marker: Marker | null): Plan {
  const inProgress = !!marker && IN_PROGRESS.includes(String(marker.state));
  const src = inProgress && !LIVE_STATES.includes(marker!.state) ? backupSource(run.id, marker!.stamp) : liveSource(run.id);
  const p = plan(run, true, src, inProgress ? marker!.started_at : nowIso());
  p.report.state = inProgress ? "migrating" : "legacy";
  p.report.backup = inProgress ? marker!.backup : null;
  return p;
}

function dryReport(run: Run, marker: Marker | null): MigrationReport {
  return dryPlan(run, marker).report;
}

/// The state a step starts from: the old documents, or where the marker is.
function startState(oldHash: string): string {
  return `start:${oldHash}`;
}

function markerState(m: Marker): string {
  return `${m.stamp}:${m.old_hash}:${m.state}:${m.cursor}:${m.calls}:${m.at}`;
}

function assertAbortable(runId: string, marker: Marker | null): void {
  if (marker?.state === "migrated") {
    throw new Error(`run ${runId} is already migrated (verified); a finished migration cannot be aborted`);
  }
  if (marker?.state === "rolled_back") throw new Error(`run ${runId}'s migration was already rolled back; there is nothing to abort`);
  if (!marker || !IN_PROGRESS.includes(String(marker.state))) throw new Error(`run ${runId} has no migration under way; there is nothing to abort`);
}

/// The state of a migration under way, for the next step's confirm token.
export function migrationState(runId: string): string | null {
  const m = migrationMarker(runId) as Marker | null;
  return m && IN_PROGRESS.includes(String(m.state)) ? markerState(m) : null;
}

/// The repair tool's dry run (READS ONLY): the capped report, the progress and
/// the state the next step would start from (null: nothing to do). With
/// `abort`, no report: only whether the migration can be aborted, and where it
/// stands.
export function migratePreview(runId: string, abort: boolean): { report: MigrationReport | null; progress: MigrationProgress | null; state: string | null } {
  const run = getRun(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  const marker = migrationMarker(runId) as Marker | null;
  if (abort) {
    assertAbortable(runId, marker);
    return { report: null, progress: progressOf(marker), state: markerState(marker!) };
  }
  if (!isLegacyRun(runId)) return { report: capReport(currentReport(run, true)), progress: progressOf(marker), state: null };
  const p = dryPlan(run, marker);
  return { report: capReport(p.report), progress: progressOf(marker), state: migrationState(runId) ?? startState(hashOld(p.old)) };
}

function answer(report: MigrationReport, done: boolean, m: Marker | null): MigrationStep {
  return { report: capReport(report), done, progress: progressOf(m) };
}

/// One step of a migration (or a dry run's report, or one step of an abort).
/// A real migration or an abort needs calls until `done`; each call does at
/// most `maxItems` writes or verification reads, or `maxMs`.
export function migrateStep(runId: string, opts: MigrateOptions = {}): MigrationStep {
  const run = getRun(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  const dryRun = opts.dry_run === true;
  const marker = migrationMarker(runId) as Marker | null;
  const inProgress = !!marker && IN_PROGRESS.includes(String(marker.state));

  if (opts.abort) {
    if (dryRun) throw new Error("abort cannot be a dry run");
    assertAbortable(runId, marker);
    return withMigrationWrites(runId, () => runSteps(run, marker!, opts));
  }

  if (dryRun) {
    // Reads only: the old documents are a handful of documents (one per
    // review and round, plus the room's), so one call reads them all.
    if (!isLegacyRun(runId)) return answer(currentReport(run, true), true, marker);
    return answer(dryReport(run, marker), true, marker);
  }

  // Re-running a finished migration is a no-op.
  if (!inProgress && !isLegacyRun(runId)) return answer(currentReport(run, false), true, marker);

  return withMigrationWrites(runId, () => runSteps(run, inProgress ? marker! : null, opts));
}

/// The owner's abort: RESTORE from backup, write or verify once the backup
/// is complete; before that (no header yet) DISCARD the backup parts.
function startAbort(runId: string, m: Marker, by: string | undefined): void {
  if (m.state === "restore" || m.state === "discard") return; // already under way
  if (!["backup", "write", "verify"].includes(m.state)) {
    throw new Error(`run ${runId}'s migration is in state ${m.state}; there is nothing to abort`);
  }
  const header = rget(BACKUP, backupBase(runId, m.stamp));
  if (!isObj(header) && m.state !== "backup") {
    throw new StorageError(`run ${runId}'s backup ${m.backup} is missing; its migration cannot be rolled back, the owner must look at it`);
  }
  m.aborted = true;
  m.cursor = 0;
  m.total = 0;
  if (isObj(header)) {
    m.state = "restore";
    m.error = `aborted ${by ? `(${by})` : "by the owner"}`;
  } else {
    m.state = "discard";
    m.error = `aborted ${by ? `(${by})` : "by the owner"} before the backup was complete; nothing but backup parts had been written`;
  }
}

function runSteps(run: Run, existing: Marker | null, opts: MigrateOptions): MigrationStep {
  const runId = run.id;
  const t0 = Date.now();
  const maxItems = Math.max(1, Math.floor(opts.maxItems ?? STEP_ITEMS));
  const maxMs = Math.max(1, opts.maxMs ?? STEP_MS);
  let used = 0;
  const spent = () => used >= maxItems || Date.now() - t0 >= maxMs;

  let m: Marker;
  let p: Plan | null = null;
  if (existing) {
    m = existing;
  } else {
    const now = nowIso();
    const stamp = now.replace(/[:.]/g, "-");
    p = plan(run, false, liveSource(runId), now);
    m = {
      version: LAYOUT,
      state: "backup",
      started_at: now,
      at: now,
      stamp,
      backup: `${BACKUP}/${backupBase(runId, stamp)}`,
      old_hash: hashOld(p.old),
      cursor: 0,
      total: 0,
      backed_up: 0,
      written: 0,
      checked: 0,
      restored: 0,
      calls: 0,
      error: null,
    };
  }
  opts.guard?.(existing ? markerState(existing) : startState(m.old_hash));
  if (opts.by) m.by = opts.by;
  m.calls = (Number(m.calls) || 0) + 1;
  if (opts.abort) startAbort(runId, m, opts.by);
  saveMarker(runId, m);

  /// A repair tool's outcome in the activity (the page logs only the finish).
  const noteRepair = (text: string): void => {
    if (!opts.by) return;
    try {
      appendActivity(runId, repairLine(opts.by, text), "info");
    } catch (_e) {
      // the marker, or the tool's answer, is the record
    }
  };

  // The plan, from the live store while backing up (nothing else is written
  // yet), from the backup once it is complete.
  const planFor = (): Plan => {
    const src = LIVE_STATES.includes(m.state) ? liveSource(runId) : backupSource(runId, m.stamp);
    const fresh = plan(run, false, src, m.started_at);
    if (hashOld(fresh.old) !== m.old_hash) {
      throw new StorageError(`run ${runId}'s old documents differ from when its migration started (${m.backup}); the owner must look at it`);
    }
    return fresh;
  };

  /// Apply `ops` from the cursor within the budget; true when finished.
  const chunk = (ops: StoreOp[], counter: "backed_up" | "written" | "restored"): boolean => {
    m.total = ops.length;
    const start = m.cursor;
    try {
      while (m.cursor < ops.length && !spent()) {
        applyStoreOp(ops[m.cursor]);
        m.cursor++;
        used++;
      }
    } finally {
      m[counter] = (Number(m[counter]) || 0) + (m.cursor - start);
      try {
        saveMarker(runId, m);
      } catch (_e) {
        // resumed from the last saved cursor: every operation is idempotent
      }
    }
    return m.cursor >= ops.length;
  };

  /// Run verification checks from the cursor within the same budget (each
  /// check's store reads count); the tallies live in the marker. A read that
  /// fails stops the step (resumable), it is not a mismatch.
  const checkChunk = (units: VerifyUnit[]): boolean => {
    m.total = units.length;
    const tally: VerifyTally = isObj(m.tally) ? (m.tally as VerifyTally) : emptyTally();
    const start = m.cursor;
    try {
      while (m.cursor < units.length && !spent()) {
        const u = units[m.cursor];
        if (used > 0 && used + u.cost > maxItems) break;
        const before = JSON.stringify(tally);
        try {
          u.run(tally);
        } catch (e) {
          Object.assign(tally, JSON.parse(before));
          if (e instanceof StorageError || isBusyError(e)) throw e;
          problem(tally, `verification failed: ${errText(e)}`);
        }
        m.cursor++;
        used += u.cost;
      }
    } finally {
      m.tally = tally;
      m.checked = (Number(m.checked) || 0) + (m.cursor - start);
      try {
        saveMarker(runId, m);
      } catch (_e) {
        // resumed from the last saved cursor: checks only read
      }
    }
    return m.cursor >= units.length;
  };

  const finish = (state: "migrating" | "migrated" | "rolled_back", done: boolean): MigrationStep => {
    const report = { ...(p ?? planFor()).report };
    report.state = state;
    report.backup = m.backup;
    report.verified = state === "migrated" ? true : state === "rolled_back" ? false : null;
    report.error = m.error;
    return answer(report, done, m);
  };

  try {
    for (;;) {
      if (m.state === "backup") {
        if (existing && m.cursor === 0) {
          // A backup that never wrote a part: start over from the store as it
          // is now (nothing has been changed yet).
          p = plan(run, false, liveSource(runId), m.started_at);
          m.old_hash = hashOld(p.old);
        }
        p = p ?? planFor();
        if (!chunk(backupOps(runId, m.stamp, p), "backed_up")) return finish("migrating", false);
        m.state = "write";
        m.cursor = 0;
        saveMarker(runId, m);
        p = planFor();
      } else if (m.state === "write") {
        p = p ?? planFor();
        m.report_parts = reportPartDocs(p.report).length;
        if (!chunk(writeOps(runId, p), "written")) return finish("migrating", false);
        m.state = "verify";
        m.cursor = 0;
        m.tally = emptyTally();
        saveMarker(runId, m);
      } else if (m.state === "verify") {
        p = p ?? planFor();
        if (!checkChunk(verifyUnits(runId, p))) return finish("migrating", false);
        let problems = tallyProblems(p, isObj(m.tally) ? (m.tally as VerifyTally) : emptyTally());
        if (opts.verifyHook) problems = opts.verifyHook(problems);
        if (problems.length) {
          m.state = "restore";
          m.cursor = 0;
          m.error = clip(problems.join("; "), 2000);
          saveMarker(runId, m);
          continue;
        }
        m.state = "migrated";
        m.cursor = 0;
        m.total = 0;
        m.summary = {
          counts: p.report.counts,
          after: p.report.after,
          renames: p.report.renames.length,
          collisions: p.report.collisions.length,
          ambiguous: p.report.ambiguous.length,
        };
        saveMarker(runId, m);
        try {
          appendActivity(
            runId,
            (m.by ? repairLine(m.by, "storage migrated") : "Storage migrated") +
              ` to per-item records: ${p.report.after.entries} ledger entries, ${p.report.after.findings} findings, ${p.report.after.tickets} fix tickets` +
              (p.report.renames.length ? `; ${p.report.renames.length} orphan/colliding finding group(s) got new ids` : "") +
              (p.report.ambiguous.length ? `; ${p.report.ambiguous.length} link(s) quarantined for you` : ""),
            "info",
          );
        } catch (_e) {
          // the marker is the record
        }
        return finish("migrated", true);
      } else if (m.state === "restore") {
        p = p ?? planFor();
        if (!chunk(restoreOps(runId, p), "restored")) return finish("migrating", false);
        m.state = "rolled_back";
        m.cursor = 0;
        saveMarker(runId, m);
        noteRepair(`the storage migration was rolled back: ${m.error ?? "no reason recorded"}`);
        return finish("rolled_back", true);
      } else if (m.state === "discard") {
        // An abort before the backup was complete: remove its parts, then the
        // marker. The run is a plain legacy run again.
        p = p ?? planFor();
        const ops: StoreOp[] = backupOps(runId, m.stamp, p).map((o) => ({ op: "del" as const, c: o.c, k: o.k }));
        if (!chunk(ops, "restored")) return finish("migrating", false);
        noteRepair("the storage migration was aborted before its backup was complete");
        rdel(MIGRATION, runId);
        const report: MigrationReport = { ...p.report, state: "legacy", backup: null, verified: null, error: m.error };
        return { report: capReport(report), done: true, progress: null };
      } else {
        throw new Error(`run ${runId}'s migration marker is in an unknown state ${m.state}`);
      }
    }
  } catch (e) {
    // The step stops; the marker keeps its cursor and the next call resumes.
    if (e instanceof StorageError) {
      throw new StorageError(`the storage migration of run ${runId} stopped in ${m.state} at ${m.cursor}/${m.total} (call again to resume): ${errText(e)}`);
    }
    throw e;
  }
}

/// Run a migration to the end (tests, and callers with no call limit): every
/// step in a row. A dry run is one step.
export function migrateRun(runId: string, opts: MigrateOptions = {}): MigrationReport {
  for (let i = 0; i < 100000; i++) {
    const step = migrateStep(runId, opts);
    if (step.done) return step.report;
  }
  throw new Error(`the migration of run ${runId} did not finish`);
}

/// Pause a live run for the owner on a storage problem (kind `storage`). A
/// run in the old layout is never written: it stays as it is.
export function pauseForStorage(runId: string, reason: string, sessionId = "", role = "plugin"): boolean {
  if (isFrozen(runId)) return false;
  const run = getRun(runId);
  if (!run) return false;
  const text = clip(reason.startsWith("storage:") ? reason : `storage: ${reason}`, LIMITS.activityLine);
  if (!isLive(run)) {
    if (run.status === "needs-owner" && !run.owner_reason) {
      run.owner_reason = text;
      putRun(run);
    }
    return false;
  }
  run.owner_pause = { kind: "storage", role, session_id: sessionId, resume_status: run.status === "reviewing" ? "reviewing" : "intake" };
  run.status = "needs-owner";
  run.owner_reason = text;
  run.now = clip(`Paused for you: ${text}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  try {
    appendActivity(run.id, run.now, "failed");
  } catch (_e) {
    // the run document carries the reason
  }
  return true;
}

/// `POST migrate` (owner only): a dry run's report, one step of the
/// migration, or (`abort: true`) one step of the owner's abort. Call again
/// while `done` is false.
export function migrateRoute(body: any): MigrationStep {
  if (!isObj(body)) throw new Error("the body must be an object");
  for (const k of Object.keys(body)) {
    if (k !== "id" && k !== "dry_run" && k !== "abort") throw new Error(`unknown field ${k}; migrate takes only: id, dry_run, abort`);
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) throw new Error("id is required");
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") throw new Error("dry_run must be true or false");
  if (body.abort !== undefined && typeof body.abort !== "boolean") throw new Error("abort must be true or false");
  if (body.abort === true && body.dry_run === true) throw new Error("abort cannot be a dry run");
  return migrateStep(id, { dry_run: body.dry_run === true, abort: body.abort === true });
}

/// `GET migrate-report?id=&part=` (owner only): one part of the migration
/// report's FULL collisions, orphans, renames and ambiguous lists (an answer
/// of `POST migrate` caps each at 200 items). The stored parts once the write
/// phase has begun; before that, computed from a dry run (nothing written).
export function migrateReportRoute(idRaw: unknown, partRaw: unknown): Record<string, unknown> {
  const id = typeof idRaw === "string" ? idRaw.trim() : "";
  if (!id) throw new Error("id is required");
  const run = getRun(id);
  if (!run) throw new Error(`run ${id} not found`);
  const n = partRaw === undefined || partRaw === null || partRaw === "" ? 0 : Number(partRaw);
  if (!Number.isInteger(n) || n < 0) throw new Error("part must be a whole number, 0 or more");
  const range = (parts: number) => `run ${id}'s migration report has ${parts} part(s): 0 to ${parts - 1}`;
  const m = migrationMarker(id) as Marker | null;
  const stored = m && typeof m.report_parts === "number" && !LIVE_STATES.includes(m.state) ? m.report_parts : 0;
  if (stored > 0) {
    if (n >= stored) throw new Error(range(stored));
    const doc = rget(MIGRATION, reportPartKey(id, n));
    if (isObj(doc)) return doc;
  }
  const parts = reportPartDocs(isLegacyRun(id) ? dryReport(run, m) : currentReport(run, true));
  if (n >= parts.length) throw new Error(range(parts.length));
  return parts[n];
}

/// `sbr_migrate_dry_run` (tools.ts): a dry run's capped answer, or (`part`)
/// one part of the report's full lists. READS ONLY: a dry run and the report
/// parts never write (no marker, no report part, no activity); the real
/// migration stays the owner's `POST migrate`.
export function migrateDryRun(runId: string, part: number | null): Record<string, unknown> {
  if (!getRun(runId)) throw new Error(`run ${runId} not found`);
  if (part !== null) return { run_id: runId, part: migrateReportRoute(runId, part) };
  const step = migrateStep(runId, { dry_run: true });
  return { run_id: runId, report: step.report, report_parts: step.report.report_parts, progress: step.progress };
}

/// Storage checks before a run is resumed: migrated (by the owner, never
/// here), no half-done write left.
export function storageProblems(runId: string): string[] {
  if (isLegacyRun(runId)) return [LEGACY_MESSAGE.replace(/^storage: /, "")];
  const out: string[] = [];
  try {
    repairIntents(runId);
  } catch (e) {
    out.push(`a half-done write could not be finished: ${errText(e)}`);
  }
  const left = pendingIntents(runId);
  if (left.length) out.push(`${left.length} half-done write(s) are still pending`);
  return out;
}
