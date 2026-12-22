// Restore a missing origin finding (docs/WRITER.md, Restoring a Missing
// Origin). The owner's page route (`POST restore-origin`), and the repair tool
// `sbr_restore_origin` (repairTools.ts), never a session of a run.
//
// Three shapes, looked for in this order:
//   - `reindexed`: the finding's record is stored and only its row in the
//     review's index is gone (two calls wrote the index at once, before
//     1.10.0). It gets its row back; the record is not changed.
//   - `bound`: no record, but the ledger entry it opened is there (lost.ts,
//     `ownEntry`). The finding is recreated and bound to it: no new entry.
//     An entry that lost its own index row gets it back, and a new display id
//     only when another entry has its old one.
//   - `restored`: neither is there. The rest of this comment.
//
// The shape the restore repairs: a reviewer's finding whose write failed (the
// record and its ledger entry were never stored) while the issue sweep it
// opened WAS stored. The sweep item still names the finding as its origin and carries
// the display id the finding was allocated; a later entry of another role may
// have legitimately taken that id. The role then owes sweep panes for a
// finding that does not exist, and the sweep is bound to someone else's
// entry, so the resume guard (resume.ts, `sweepBindingProblems`) refuses.
//
// The restore takes the origin pane, role, severity, message, fix and time
// VERBATIM from the sweep item (the owner supplies the box and the evidence,
// which a sweep item does not keep), and:
//   - recreates the finding record under its ORIGINAL id, with the role's
//     session in that review as its reviewer and `provenance: restored`;
//   - opens a NEW ledger entry for it (a new uid, the ledger's next display
//     id, never a reused one); the label the finding was allocated is kept
//     as `unsaved_label` metadata, NOT an alias, because another entry owns it;
//   - indexes both, rebinds the sweep item(s) to the new entry (answers and
//     owed panes kept; the sweep is NOT answered), and posts a system note on
//     the new entry's room channel.
//
// `dry_run: true` (the default) answers exactly what would be written and
// writes nothing. A real run backs the touched documents up to
// `backup/<run>/restore-<ts>`, applies every write as ONE intent
// (records.ts), then verifies: the label's owner entry is byte-identical, the
// finding audits as bound_to_own_entry, the sweep items point at the new uid
// with their answers unchanged, the ledger holds one more entry and the
// review one more finding, and the resume guard has nothing left to say about
// this finding. On any mismatch every backed-up document is put back and every
// new one removed. Applying again once restored is a no-op.

import { audit } from "./audit";
import { LEGACY_MESSAGE, isLegacyRun } from "./legacy";
import { type Lost, entryOf, entryRowOps, ownEntry } from "./lost";
import { BACKUP, BACKUP_PART_CHARS, readBackupDoc } from "./migrate";
import {
  LAYOUT,
  type Op,
  INTENT,
  commitOrdered,
  commitWrites,
  findingKey,
  findingOps,
  findingRows,
  isObj,
  ledgerEntryKey,
  ledgerEntryPut,
  ledgerNext,
  ledgerRows,
  pendingIntents,
  readShards,
  repairIntents,
  readSweepItem,
  sweepFids,
  resolveUid,
  rget,
  rput,
  shardKey,
  shortHash,
  sweepItemOps,
  sweepItemKey,
} from "./records";
import { sweepBindingProblems } from "./resume";
import { evidenceOf } from "./room";
import { isRepairBy } from "./provenance";
import { isBusyError } from "./lock";
import { fingerprint, ledgerId } from "./rules";
import { allOwed, type SweepItem } from "./sweep";
import { clip, getReview, nowIso, requireRun } from "./store";
import { type Finding, type LedgerEntry, type RestoredProvenance, type Run, LIMITS } from "./types";
import { argsOf, boxArg, optString, reqString } from "./validate";

/// The owner's `source` note, kept verbatim up to this many characters.
export const RESTORE_SOURCE_MAX = 400;
const FINDING_ID_MAX = 120;

/// Test seam: runs after the writes and before the verification (a test
/// corrupts a document here to prove the rollback). Never set in production.
export const restoreTesting: { afterApply: ((runId: string) => void) | null } = { afterApply: null };

interface Origin {
  review_id: string;
  item: SweepItem;
}

export type RestoreAction = "restored" | "bound" | "reindexed";

interface Planned {
  action: RestoreAction;
  run: Run;
  fid: string;
  review_id: string;
  role: string;
  session_id: string;
  label: string;
  label_owner: { uid: string; id: string; role: string | null; pane: number | null } | null;
  uid: string;
  display_id: string;
  next_after: number;
  finding: Finding;
  entry: LedgerEntry;
  origins: Origin[];
  rebound: SweepItem[];
  note: string | null;
  ops: Op[];
  touched: { c: string; k: string }[];
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/// Every sweep item (all reviews of the run) whose origin is `fid`.
function originsOf(run: Run, fid: string): Origin[] {
  const out: Origin[] = [];
  for (const rv of run.review_ids ?? []) {
    // The index says whether this review sweeps it; the record is read by key.
    if (!sweepFids(run.id, rv).includes(fid)) continue;
    const item = readSweepItem(run.id, rv, fid);
    if (isObj(item)) out.push({ review_id: rv, item: item as SweepItem });
  }
  return out;
}

/// The deterministic uid of a restored finding's entry: a retry (or a crash
/// repaired by `repairIntents`) names the same one.
function restoredUid(runId: string, fid: string): string {
  return `le_${shortHash(`${runId}|restore-origin|${fid}`).slice(0, 12)}`;
}

/// Every document the operations touch (an append touches its head, its last
/// shard and the next one).
function touchedDocs(ops: Op[]): { c: string; k: string }[] {
  const seen = new Set<string>();
  const out: { c: string; k: string }[] = [];
  const add = (c: string, k: string) => {
    const key = `${c}\u0001${k}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ c, k });
  };
  for (const o of ops) {
    if (o.op === "append") {
      const n = readShards(o.c, o.base).rows.length;
      add(o.c, o.base);
      if (n > 0) add(o.c, shardKey(o.base, n - 1));
      add(o.c, shardKey(o.base, n));
    } else add(o.c, o.k);
  }
  return out;
}

function restoredText(by: string): string {
  return isRepairBy(by) ? `Restored (${by})` : "Restored by the owner";
}

/// What a confirm token of the restore is bound to (repairTools.ts): the ids
/// it would give and every document it would touch, as they are now.
function planState(p: Planned): string {
  return JSON.stringify([p.uid, p.display_id, p.touched.map((d) => [d.c, d.k, rget(d.c, d.k)])]);
}

function plan(run: Run, fid: string, origins: Origin[], box: Finding["box"], evidence: string, source: string, by: string, now: string): Planned {
  // The finding's own review is the first one (in run order) holding a sweep
  // item for it; every item must agree on the origin.
  const first = origins[0];
  const item = first.item;
  for (const o of origins) {
    if (o.item.role !== item.role || o.item.origin !== item.origin) {
      throw new Error(
        `the sweep items naming finding ${fid} disagree on its origin (${item.role} pane ${item.origin} in ${first.review_id}, ` +
          `${o.item.role} pane ${o.item.origin} in ${o.review_id}); nothing restored`,
      );
    }
  }
  const role = String(item.role);
  const pane = Number(item.origin);
  if (!Number.isInteger(pane) || pane < 0) throw new Error(`the sweep item of finding ${fid} has no valid origin pane`);
  if (!str(item.message)) throw new Error(`the sweep item of finding ${fid} has no message to restore`);
  const review = getReview(run.id, first.review_id);
  if (!review) throw new Error(`review ${first.review_id} of the sweep item is not stored`);
  const session_id = str(review.roles?.[role]?.session_id);
  if (!session_id) {
    throw new Error(`role ${role} has no session in ${review.label} (${review.id}): the original reviewer is unknown, so the finding cannot be restored`);
  }

  const label = str(item.ledger_id);
  const ownerUid = label ? resolveUid(run.id, label) : null;
  const ownerEntry = ownerUid ? rget("ledger", ledgerEntryKey(run.id, ownerUid)) : null;
  const label_owner = ownerUid
    ? { uid: ownerUid, id: isObj(ownerEntry) ? String(ownerEntry.id) : label, role: isObj(ownerEntry) ? ownerEntry.role : null, pane: isObj(ownerEntry) ? ownerEntry.pane : null }
    : null;

  const own = ownEntry(run, first.review_id, item);
  const back = own ? entryRowOps(run, own, now, fid) : null;
  const uid = own?.uid ?? restoredUid(run.id, fid);
  const existingRow = ledgerRows(run.id).find((r) => r.uid === uid);
  const next = ledgerNext(run.id);
  const display_id = back ? back.entry.id : existingRow ? existingRow.id : ledgerId(next);
  const next_after = back ? (back.was ? next + 1 : next) : existingRow ? next : next + 1;
  const missing = [...(box ? [] : ["box" as const]), ...(evidence ? [] : ["evidence" as const])];
  const provenance: RestoredProvenance = { kind: "restored", source, from: "sweep item", by, at: now, ...(missing.length ? { missing } : {}) };
  const severity = item.severity;
  const message = item.message;
  const fix = typeof item.fix === "string" ? item.fix : "";

  const finding: Finding = {
    id: fid,
    ledger_id: display_id,
    ledger_uid: uid,
    role: role as Finding["role"],
    pane,
    box,
    map_pin: null,
    object_id: null,
    wall_id: null,
    severity,
    message,
    evidence,
    fix,
    computed: false,
    computed_id: null,
    kind: null,
    created_at: typeof item.created_at === "string" && item.created_at ? item.created_at : now,
    session_id,
    review_id: first.review_id,
    provenance,
    unsaved_label: label !== display_id ? label || null : null,
  };
  const ownerText = label_owner ? `${label_owner.role ?? "another"} pane ${label_owner.pane ?? "?"}'s entry` : "no entry";
  const entry: LedgerEntry = back?.entry ?? {
    id: display_id,
    uid,
    aliases: [],
    status: "open",
    role: role as LedgerEntry["role"],
    pane,
    severity,
    message: clip(message, LIMITS.message),
    fingerprint: fingerprint(role, pane, message),
    first_review: first.review_id,
    last_review: first.review_id,
    regressions: 0,
    waiver: null,
    note: clip(
      `${restoredText(by)} from the sweep item of finding ${fid}` +
        (source ? ` (${source})` : "") +
        `: its write failed, so it was never saved under ${label || "its id"}` +
        (label ? `, which is ${ownerText}` : "") +
        ".",
      LIMITS.note,
    ),
    updated_at: now,
    provenance: "restored",
    restored: provenance,
    unsaved_label: label || null,
    originator: { role, session_id, review_id: first.review_id },
    pending_resolution: null,
    settled: null,
  };
  const rebound = origins.map((o) => ({ ...o.item, ledger_id: display_id, ledger_uid: uid }) as SweepItem);

  // The writes: the entry before its index row, the finding before its row.
  const head = rget("ledger", run.id);
  const headNext = Math.max(isObj(head) ? Number(head.next) || 1 : 1, next_after);
  const ops: Op[] = back ? [...back.ops, ...findingOps(run.id, first.review_id, finding, null)] : [
    { op: "put", c: "ledger", k: run.id, d: { ...(isObj(head) ? head : {}), run_id: run.id, layout: LAYOUT, next: headNext, shards: isObj(head) ? Number(head.shards) || 0 : 0 } },
    ledgerEntryPut(run.id, entry),
    { op: "append", c: "ledger", base: run.id, field: "uid", row: { uid, id: display_id }, head: { run_id: run.id, layout: LAYOUT, next: headNext, shards: 0 } },
    ...findingOps(run.id, first.review_id, finding, null),
  ];
  origins.forEach((o, i) => ops.push(...sweepItemOps(run.id, o.review_id, rebound[i], false)));

  // A system note on the new entry's channel (a fresh channel: post 1).
  let note: string | null = null;
  const roomIdx = rget("room", run.id);
  const counts = isObj(roomIdx) && isObj(roomIdx.counts) ? (roomIdx.counts as Record<string, number>) : {};
  if (!back && !(Number(counts[uid]) > 0) && rget("room", `${run.id}:${uid}`) === null) {
    note = clip(
      `${restoredText(by)} from the sweep item of finding ${fid}` + (source ? ` (${source})` : "") +
        `: ${role} pane ${pane}, ${severity}. It was allocated ${label || "an id"} but never saved; ${display_id} is its own entry.`,
      600,
    );
    const post = {
      n: 1,
      channel: display_id,
      kind: "system",
      author_role: "plugin",
      author_session: null,
      text: note,
      evidence: "",
      mentions: [],
      proposal_id: null,
      proposed_status: null,
      fingerprint: evidenceOf(run, pane),
      at: now,
    };
    ops.push({ op: "put", c: "room", k: `${run.id}:${uid}`, d: { posts: [post] } });
    ops.push({
      op: "put",
      c: "room",
      k: run.id,
      d: { ...(isObj(roomIdx) ? roomIdx : { next_pr: 1 }), counts: { ...counts, [uid]: 1 } },
    });
  }
  return {
    action: back ? "bound" : "restored",
    run,
    fid,
    review_id: first.review_id,
    role,
    session_id,
    label,
    label_owner,
    uid,
    display_id,
    next_after,
    finding,
    entry,
    origins,
    rebound,
    note,
    ops,
    touched: touchedDocs(ops),
  };
}

/// The plan for a finding whose record is stored but in no review's index.
function planReindex(run: Run, fid: string, record: Finding, reviewId: string, origins: Origin[], now: string): Planned {
  const e = entryOf(run.id, record.ledger_uid);
  if (!e) throw new Error(`finding ${fid} is stored, but its ledger entry (uid ${record.ledger_uid ?? "none"}) is not; no tool repairs that`);
  const back = entryRowOps(run, e, now, fid);
  // The entry may have got its new id in an earlier step.
  const was = record.ledger_id !== back.entry.id ? record.ledger_id : null;
  const finding: Finding = was ? { ...record, ledger_id: back.entry.id, unsaved_label: was } : record;
  const rebound = origins.map((o) => (o.item.ledger_uid === e.uid ? ({ ...o.item, ledger_id: back.entry.id } as SweepItem) : o.item));
  const [put, append] = findingOps(run.id, reviewId, finding, null);
  const ops: Op[] = [...back.ops, ...(was ? [put] : []), append];
  rebound.forEach((item, i) => {
    if (item.ledger_id !== origins[i].item.ledger_id) ops.push(...sweepItemOps(run.id, origins[i].review_id, item, false));
  });
  const next = ledgerNext(run.id);
  return {
    action: "reindexed",
    run,
    fid,
    review_id: reviewId,
    role: String(record.role),
    session_id: str(getReview(run.id, reviewId)?.roles?.[record.role]?.session_id),
    label: was ?? "",
    label_owner: was ? labelOwnerOf(run.id, was) : null,
    uid: e.uid!,
    display_id: back.entry.id,
    next_after: back.was ? next + 1 : next,
    finding,
    entry: back.entry,
    origins,
    rebound,
    note: null,
    ops,
    touched: touchedDocs(ops),
  };
}

function labelOwnerOf(runId: string, label: string): Planned["label_owner"] {
  const uid = resolveUid(runId, label);
  const e = entryOf(runId, uid);
  return uid ? { uid, id: e?.id ?? label, role: e?.role ?? null, pane: e?.pane ?? null } : null;
}

const CHECKS_OF: Record<RestoreAction, string[]> = {
  restored: [],
  bound: [
    "the finding is bound to the entry it opened; no entry was added",
    "the restored finding audits as bound_to_own_entry",
    "every rebound sweep item points at that entry, its answers and window unchanged",
    "the review holds exactly one more finding",
    "the resume guard reports nothing for this finding",
  ],
  reindexed: [
    "the finding's record is as it was (but for a display id another entry has by now)",
    "the finding is in its review's index once, and its entry in the ledger's",
    "the finding audits as bound_to_own_entry",
    "the resume guard reports nothing for this finding",
  ],
};

const CHECKS = [
  "the label's owner entry (and its index row) is byte-identical before and after",
  "the restored finding audits as bound_to_own_entry",
  "every rebound sweep item points at the new uid and display id, its answers and window unchanged",
  "the ledger holds exactly one more entry and the review exactly one more finding",
  "the resume guard reports nothing for this finding",
];

// ── Backup and rollback ─────────────────────────────────────────────────────

function stampOf(now: string, what = ""): string {
  // Several repairs may share a millisecond (sbr_repair_findings).
  return `restore-${now.replace(/[:.]/g, "-")}${what ? `-${shortHash(what).slice(0, 6)}` : ""}`;
}

/// What a backup and its rollback need of a repair.
type Touching = Pick<Planned, "run" | "fid" | "touched">;

function backupKey(runId: string, stamp: string, c: string, k: string): string {
  return `${runId}/${stamp}/${c}/${k}`;
}

/// Copy every touched document (the same part layout as the migration's
/// backup, so `readBackupDoc` reads it); the header last. Absent documents
/// are listed so a rollback removes them.
function backUp(p: Touching, stamp: string): { present: { c: string; k: string }[]; absent: { c: string; k: string }[] } {
  const present: { c: string; k: string }[] = [];
  const absent: { c: string; k: string }[] = [];
  for (const d of p.touched) {
    const v = rget(d.c, d.k);
    if (v === null) {
      absent.push(d);
      continue;
    }
    const key = backupKey(p.run.id, stamp, d.c, d.k);
    const text = JSON.stringify(v);
    const parts = Math.max(1, Math.ceil(text.length / BACKUP_PART_CHARS));
    for (let n = 0; n < parts; n++) rput(BACKUP, `${key}#${n}`, { data: text.slice(n * BACKUP_PART_CHARS, (n + 1) * BACKUP_PART_CHARS) });
    rput(BACKUP, key, { c: d.c, k: d.k, parts, bytes: text.length });
    present.push(d);
  }
  rput(BACKUP, `${p.run.id}/${stamp}`, {
    run_id: p.run.id,
    at: nowIso(),
    kind: "restore-origin",
    finding_id: p.fid,
    docs: present,
    absent,
  });
  return { present, absent };
}

/// Put every backed-up document back byte for byte, remove every document
/// that did not exist, and drop the restore's intent if one is left. Done as
/// ONE intent of its own, so a rollback cut off part-way is finished by
/// `repairIntents` (which runs a leftover forward intent first, by key order,
/// then this one), never left half-done.
function rollBack(p: Touching, stamp: string, saved: { present: { c: string; k: string }[]; absent: { c: string; k: string }[] }): void {
  const ops: Op[] = [];
  for (const it of pendingIntents(p.run.id)) {
    if (isObj(it.value) && it.value.label === intentLabel(p.fid)) ops.push({ op: "del", c: INTENT, k: it.key });
  }
  for (const d of saved.present) ops.push({ op: "put", c: d.c, k: d.k, d: readBackupDoc(p.run.id, stamp, d.c, d.k) });
  for (const d of saved.absent) ops.push({ op: "del", c: d.c, k: d.k });
  commitOrdered(p.run.id, `restore-origin rollback ${p.fid}`, ops);
}

function intentLabel(fid: string): string {
  return `restore-origin ${fid}`;
}

// ── Verification ────────────────────────────────────────────────────────────

interface Before {
  owner: string | null;
  ownerRow: string | null;
  boundTo: Map<string, string | null>;
  entries: number;
  /// The restored entry's index row was already there (an attempt cut short).
  hadRow: boolean;
  findings: number;
  sweeps: Map<string, string>;
}

function rowJson(runId: string, uid: string | null): string | null {
  if (!uid) return null;
  const r = ledgerRows(runId).find((x) => x.uid === uid);
  return r ? JSON.stringify(r) : null;
}

function snapshot(p: Planned): Before {
  const runId = p.run.id;
  const ownerUid = p.label_owner?.uid ?? null;
  const boundTo = new Map<string, string | null>();
  for (const o of p.origins) {
    const u = str(o.item.ledger_uid);
    if (u && u !== ownerUid && u !== p.uid) boundTo.set(u, JSON.stringify(rget("ledger", ledgerEntryKey(runId, u))));
  }
  return {
    owner: ownerUid ? JSON.stringify(rget("ledger", ledgerEntryKey(runId, ownerUid))) : null,
    ownerRow: rowJson(runId, ownerUid),
    boundTo,
    entries: ledgerRows(runId).length,
    hadRow: rowJson(runId, p.uid) !== null,
    findings: findingRows(runId, p.review_id).length,
    sweeps: new Map(p.origins.map((o) => [`${o.review_id}/${o.item.finding_id}`, JSON.stringify({ a: o.item.answers, l: o.item.left, r: o.item.right })])),
  };
}

/// The finding audits as bound to its own entry (the current records alone).
function boundProblems(runId: string, fid: string, reviewId: string): string[] {
  let verdict = "unknown";
  try {
    verdict = String((audit({ run_id: runId, finding_id: fid, review_id: reviewId }, { backup: false }) as any).mapping?.verdict ?? "unknown");
  } catch (e) {
    verdict = `unreadable (${e instanceof Error ? e.message : String(e)})`;
  }
  return verdict === "bound_to_own_entry" ? [] : [`the restored finding audits as ${verdict}`];
}

function verify(p: Planned, before: Before): string[] {
  const runId = p.run.id;
  const out: string[] = [];
  const ownerUid = p.label_owner?.uid ?? null;
  if (ownerUid) {
    const now = JSON.stringify(rget("ledger", ledgerEntryKey(runId, ownerUid)));
    if (now !== before.owner) out.push(`${p.label}'s entry (uid ${ownerUid}) changed`);
    if (rowJson(runId, ownerUid) !== before.ownerRow) out.push(`${p.label}'s index row changed`);
  }
  for (const [u, json] of before.boundTo) {
    if (JSON.stringify(rget("ledger", ledgerEntryKey(runId, u))) !== json) out.push(`entry ${u} the sweep was bound to changed`);
  }
  out.push(...boundProblems(runId, p.fid, p.review_id));
  for (const o of p.origins) {
    const cur = readSweepItem(runId, o.review_id, p.fid);
    if (!cur) {
      out.push(`the sweep item in ${o.review_id} is gone`);
      continue;
    }
    if (cur.ledger_uid !== p.uid || cur.ledger_id !== p.display_id) out.push(`the sweep item in ${o.review_id} points at ${cur.ledger_id} (uid ${cur.ledger_uid}), not ${p.display_id} (uid ${p.uid})`);
    if (JSON.stringify({ a: cur.answers, l: cur.left, r: cur.right }) !== before.sweeps.get(`${o.review_id}/${p.fid}`)) {
      out.push(`the sweep item in ${o.review_id} changed its answers or window`);
    }
  }
  const entries = ledgerRows(runId).length;
  const want = before.entries + (before.hadRow ? 0 : 1);
  if (entries !== want) out.push(`the ledger holds ${entries} entries, expected ${want}`);
  const findings = findingRows(runId, p.review_id).length;
  if (findings !== before.findings + 1) out.push(`the review holds ${findings} findings, expected ${before.findings + 1}`);
  for (const rv of new Set(p.origins.map((o) => o.review_id))) {
    for (const problem of sweepBindingProblems(runId, rv, p.fid)) out.push(`resume guard: ${problem}`);
  }
  return out;
}

// ── The route ───────────────────────────────────────────────────────────────

function answerOf(p: Planned, dryRun: boolean): Record<string, unknown> {
  return {
    run_id: p.run.id,
    finding_id: p.fid,
    dry_run: dryRun,
    review_id: p.review_id,
    role: p.role,
    session_id: p.session_id,
    display_id: p.display_id,
    uid: p.uid,
    next_after: p.next_after,
    finding: p.finding,
    ledger_entry: p.entry,
    ledger_index_row: { uid: p.uid, id: p.display_id },
    finding_index_row: { fid: p.fid, lid: p.uid },
    label: p.label
      ? { display_id: p.label, owner: p.label_owner, untouched: true, recorded_as: "unsaved_label" }
      : null,
    sweep_rebinding: p.origins.map((o) => ({
      review_id: o.review_id,
      finding_id: o.item.finding_id,
      from: { ledger_id: o.item.ledger_id ?? null, ledger_uid: o.item.ledger_uid ?? null },
      to: { ledger_id: p.display_id, ledger_uid: p.uid },
      owed: allOwed(o.item),
      answers_kept: Object.keys(o.item.answers ?? {}).length,
    })),
    room_note: p.note,
    touched: p.touched,
    action: p.action,
    checks: p.action === "restored" ? CHECKS : CHECKS_OF[p.action],
  };
}

/// `POST restore-origin {id, finding_id, dry_run?, box?, evidence?, source?}`
/// (owner only; http.ts). `dry_run` defaults to true. `onPlan` sees the state
/// the plan was made from, before any of its writes. `review`: the review of a
/// stored finding that no index and no sweep names (lost.ts).
export function restoreOriginRoute(body: any, by: string, onPlan?: (state: string) => void, review: string | null = null): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "finding_id", "dry_run", "box", "evidence", "source"]);
  const run = requireRun(a.id);
  if (isLegacyRun(run.id)) throw new Error(LEGACY_MESSAGE);
  const fid = reqString(a, "finding_id", FINDING_ID_MAX);
  if (a.dry_run !== undefined && typeof a.dry_run !== "boolean") throw new Error("dry_run must be true or false");
  const dryRun = a.dry_run !== false;
  const box = boxArg(a, "box");
  const evidence = optString(a, "evidence", LIMITS.evidence);
  const source = optString(a, "source", RESTORE_SOURCE_MAX);

  // An earlier apply cut short between its writes (the call's time ran out)
  // left its intent: finish it before looking, never on a dry run.
  if (!dryRun) repairIntents(run.id);

  const origins = originsOf(run, fid);
  const record = rget("findings", findingKey(run.id, fid));
  const indexedIn = (run.review_ids ?? []).filter((rv) => findingRows(run.id, rv).some((r) => r.fid === fid));
  const inReview = origins[0]?.review_id ?? (isObj(record) ? str(record.review_id) || (review ?? "") : "");
  const lostRow = isObj(record) && !indexedIn.length && !!inReview;
  if (!lostRow && (isObj(record) || indexedIn.length)) {
    const restored = isObj(record) && isObj(record.provenance) && record.provenance.kind === "restored";
    if (restored && origins.every((o) => o.item.ledger_uid === record.ledger_uid)) {
      // The call that wrote it may have ended before its own checks: say it is
      // restored only when it is bound right.
      const wrong = boundProblems(run.id, fid, String(record.review_id || indexedIn[0] || ""));
      for (const rv of new Set(origins.map((o) => o.review_id))) wrong.push(...sweepBindingProblems(run.id, rv, fid));
      if (wrong.length) throw new Error(`finding ${fid} was restored as ${record.ledger_id}, but its records are not sound: ${wrong.join("; ")}`);
      return {
        run_id: run.id,
        finding_id: fid,
        dry_run: dryRun,
        applied: false,
        already_restored: true,
        display_id: record.ledger_id,
        uid: record.ledger_uid,
        finding: record,
        ledger_entry: rget("ledger", ledgerEntryKey(run.id, String(record.ledger_uid))),
        note: `finding ${fid} was already restored as ${record.ledger_id}; nothing to do`,
      };
    }
    throw new Error(`finding ${fid} already has a finding record${indexedIn.length ? ` (in ${indexedIn.join(", ")})` : ""}; there is nothing to restore`);
  }
  if (!lostRow && !origins.length) throw new Error(`no sweep item of run ${run.id} names finding ${fid} as its origin; there is nothing to restore it from`);

  const now = nowIso();
  const p = lostRow ? planReindex(run, fid, record as Finding, inReview, origins, now) : plan(run, fid, origins, box, evidence, source, by, now);
  onPlan?.(planState(p));
  if (dryRun) return { ...answerOf(p, true), writes: 0, backup: `${BACKUP}/${run.id}/${stampOf(now, fid)} (on apply)` };

  const before = snapshot(p);
  const backup = transact(p, `restoring finding ${fid}`, stampOf(now, fid), p.ops, () => verify(p, before));
  return { ...answerOf(p, false), applied: true, verified: true, backup };
}

/// Back up, write as one intent, verify; on a mismatch put everything back
/// and throw. Answers where the backup is.
function transact(t: Touching, doing: string, stamp: string, ops: Op[], check: () => string[]): string {
  const runId = t.run.id;
  const saved = backUp(t, stamp);
  let problems: string[];
  try {
    commitWrites(runId, intentLabel(t.fid), ops);
    restoreTesting.afterApply?.(runId);
    problems = check();
  } catch (e) {
    // The run's lock is gone: whoever has it finishes the write.
    if (isBusyError(e)) throw e;
    problems = [`the writes failed: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (problems.length) {
    rollBack(t, stamp, saved);
    throw new Error(`${doing} failed verification and was rolled back from ${BACKUP}/${runId}/${stamp}: ${problems.join("; ")}`);
  }
  return `${BACKUP}/${runId}/${stamp}`;
}

/// Rewrite documents (labels, after a repair) with a backup and a rollback.
export function rewriteDocs(run: Run, what: string, ops: Op[]): void {
  transact({ run, fid: what, touched: touchedDocs(ops) }, what, stampOf(nowIso(), what), ops, () =>
    ops.filter((o) => o.op === "put" && JSON.stringify(rget(o.c, o.k)) !== JSON.stringify(o.d)).map((o) => `${o.c}/${o.op === "put" ? o.k : ""} was not written`),
  );
}

/// Give a ledger entry or a sweep item its lost index row back
/// (repairTools.ts, sbr_repair_findings), with the same backup, verification
/// and rollback. Answers the entry's display id, or null for a sweep item.
export function reindexRow(run: Run, l: Lost): string | null {
  const now = nowIso();
  if (l.kind === "sweep") {
    const item = readSweepItem(run.id, l.review_id!, l.id);
    const ops = sweepItemOps(run.id, l.review_id!, item, true).filter((o) => o.op === "append");
    transact({ run, fid: l.id, touched: touchedDocs(ops) }, `indexing the sweep of finding ${l.id}`, stampOf(now, `sweep${l.id}`), ops, () => {
      const n = sweepFids(run.id, l.review_id!).filter((id) => id === l.id).length;
      const same = JSON.stringify(rget("sweep", sweepItemKey(run.id, l.review_id!, l.id))) === JSON.stringify(item);
      return n === 1 && same ? [] : [`the sweep has ${n} index rows`];
    });
    return null;
  }
  const e = entryOf(run.id, l.id)!;
  const { entry, ops } = entryRowOps(run, e, now);
  const before = ledgerRows(run.id);
  transact({ run, fid: l.id, touched: touchedDocs(ops) }, `indexing entry ${e.id} (uid ${l.id})`, stampOf(now, l.id), ops, () => {
    const rows = ledgerRows(run.id);
    const out: string[] = [];
    if (JSON.stringify(rows.slice(0, before.length)) !== JSON.stringify(before) || rows.length !== before.length + 1) out.push("other index rows changed");
    if (rows.filter((r) => r.id === entry.id).length !== 1) out.push(`${entry.id} has ${rows.filter((r) => r.id === entry.id).length} rows`);
    const { id: _a, unsaved_label: _b, updated_at: _c, ...was } = e;
    const { id: _d, unsaved_label: _e, updated_at: _f, ...is } = entryOf(run.id, l.id) ?? ({} as LedgerEntry);
    if (JSON.stringify(was) !== JSON.stringify(is)) out.push("the entry changed");
    return out;
  });
  return entry.id;
}
