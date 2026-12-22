// Issue sweep (docs/WRITER.md, Issue Sweep). A problem a reviewer finds on
// pane N usually repeats on the panes around it, so every finding (except the
// cold reader's and the geometry engine's) opens a SWEEP: the reviewer is
// asked about panes N-3…N-1 and N+1…N+3 (inside the run) and answers each one
// with `sbr_sweep({ review_id, finding_id, pane, same })`.
//
// The plugin keeps a frontier per direction. A `same: true` at pane M
// extends that direction's window to M ± 3; a direction ends when every pane
// of its window is answered with no new hit (three clean panes past the last
// hit) or at the run's edge. Each hit becomes a LINKED finding on pane M (same
// role and severity, message prefixed with the origin's ledger id, `sweep_of`)
// so it enters the ledger and is fixed like any other. Sweep panes may lie
// outside a change review's scope. A role that still owes sweep panes is not
// finished (`syncSweepOwed` → `RoleState.sweep_owed` → `settleRole`), even
// after its report or for a finding filed after it: it holds its review open
// until it answers them or the watchdog fails it, and `sbr_report` is refused
// meanwhile.
//
//   sweep/<run>:<review>               index head (records.ts)
//   sweep/<run>:<review>/<finding_id>  one SweepItem

import { type FindingInput, recordFinding, reviewPut } from "./flow";
import { type Op, type SweepLite, changedSweepOps, commitWrites, readSweepItem, readSweepItems, resolveUid, sweepsLite } from "./records";
import { afterReviewerCall, reviewerContext } from "./sessionTools";
import { clip, getPanes, nowIso } from "./store";
import {
  type Finding,
  type Review,
  type ReviewerRole,
  type Run,
  type Severity,
  LIMITS,
} from "./types";
import { argsOf, boxArg, optString, reqString, str } from "./validate";

export const SWEEP = "sweep";
/// Panes asked on each side of a finding, and past each hit.
export const SWEEP_REACH = 3;

/// One direction of a sweep: the furthest pane its window reaches (inclusive)
/// and the hits found in it.
export interface SweepSide {
  limit: number;
  hits: number[];
}

export interface SweepAnswer {
  same: boolean;
  note: string;
  /// The linked finding's ledger id, for a hit.
  linked: string | null;
  at: string;
}
export interface SweepItem {
  finding_id: string;
  /// The origin entry's display id, and its permanent uid.
  ledger_id: string;
  ledger_uid?: string;
  role: ReviewerRole;
  origin: number;
  severity: Severity;
  message: string;
  fix: string;
  left: SweepSide;
  right: SweepSide;
  /// Pane index (as a string key) → the reviewer's answer.
  answers: Record<string, SweepAnswer>;
  created_at: string;
}

export interface SweepDoc {
  run_id: string;
  review_id: string;
  items: SweepItem[];
}

const SWEEP_BASE = Symbol("sweep.base");

/// A review's sweeps, one record per item (records.ts); the same shape as the
/// single document it used to be.
export function getSweeps(runId: string, reviewId: string): SweepDoc {
  const { items, base } = readSweepItems(runId, reviewId);
  const doc: SweepDoc = { run_id: runId, review_id: reviewId, items: items as SweepItem[] };
  Object.defineProperty(doc, SWEEP_BASE, { value: base, enumerable: false });
  return doc;
}

/// One sweep of the review (or none yet), in the shape `getSweeps` answers:
/// a call works on one sweep, and the rest are only counted (`sweepsLite`).
function oneSweep(runId: string, reviewId: string, fid: string | null): SweepDoc {
  const item = fid ? readSweepItem(runId, reviewId, fid) : null;
  const doc: SweepDoc = { run_id: runId, review_id: reviewId, items: item ? [item as SweepItem] : [] };
  const base = new Map<string, string>(item ? [[item.finding_id, JSON.stringify(item)]] : []);
  Object.defineProperty(doc, SWEEP_BASE, { value: base, enumerable: false });
  return doc;
}

/// The writes for every item that changed since `getSweeps` read it.
function sweepOps(doc: SweepDoc): Op[] {
  const base: Map<string, string> = (doc as any)[SWEEP_BASE] ?? new Map();
  return changedSweepOps(doc.run_id, doc.review_id, doc.items, base);
}

function markWritten(doc: SweepDoc): void {
  const base: Map<string, string> | undefined = (doc as any)[SWEEP_BASE];
  if (base) for (const i of doc.items) base.set(i.finding_id, JSON.stringify(i));
}

/// An answer and what the role still owes after it, in one write.
function putAnswer(doc: SweepDoc, review: Review, all: SweepLite[]): void {
  syncSweepOwed(review, all);
  commitWrites(doc.run_id, `sweep ${doc.review_id}`, [...sweepOps(doc), reviewPut(review)]);
  markWritten(doc);
}

// ── The frontier (pure) ─────────────────────────────────────────────────────

/// A fresh sweep around `origin` in a run of `paneCount` panes.
export function newSides(origin: number, paneCount: number): { left: SweepSide; right: SweepSide } {
  return {
    left: { limit: Math.max(0, origin - SWEEP_REACH), hits: [] },
    right: { limit: Math.min(paneCount - 1, origin + SWEEP_REACH), hits: [] },
  };
}

/// The panes the sweep still owes, nearest first per side: left side, then right.
export function owedPanes(item: Pick<SweepLite, "origin" | "left" | "right"> & { answers: Record<string, unknown> }): {
  left: number[];
  right: number[];
} {
  const left: number[] = [];
  for (let p = item.origin - 1; p >= item.left.limit; p--) if (!item.answers[String(p)]) left.push(p);
  const right: number[] = [];
  for (let p = item.origin + 1; p <= item.right.limit; p++) if (!item.answers[String(p)]) right.push(p);
  return { left, right };
}

export function allOwed(item: Pick<SweepLite, "origin" | "left" | "right"> & { answers: Record<string, unknown> }): number[] {
  const o = owedPanes(item);
  return [...o.left, ...o.right].sort((a, b) => a - b);
}

/// Record one answer on the frontier: a hit pushes its side's window to
/// M ± SWEEP_REACH (bounded by the run). Throws when the pane is not owed.
export function applyAnswer(
  item: Pick<SweepItem, "origin" | "left" | "right" | "answers">,
  pane: number,
  same: boolean,
  paneCount: number,
  answer: Omit<SweepAnswer, "same">,
): void {
  const owed = allOwed(item);
  if (!owed.includes(pane)) {
    const done = item.answers[String(pane)];
    throw new Error(
      done
        ? `pane ${pane} is already answered for this sweep (same: ${done.same})`
        : `pane ${pane} is not asked by this sweep; ` +
          (owed.length ? `the panes still owed are ${owed.join(", ")}` : "it owes no panes: it is finished"),
    );
  }
  item.answers[String(pane)] = { ...answer, same };
  if (!same) return;
  if (pane < item.origin) {
    item.left.hits.push(pane);
    item.left.limit = Math.min(item.left.limit, Math.max(0, pane - SWEEP_REACH));
  } else {
    item.right.hits.push(pane);
    item.right.limit = Math.max(item.right.limit, Math.min(paneCount - 1, pane + SWEEP_REACH));
  }
}

// ── Flow ────────────────────────────────────────────────────────────────────

function paneCountOf(run: Run, review: Review): number {
  return Math.max(getPanes(run.id, review.sb_rev).length, 0) || run.pane_count;
}

/// Open the sweep a reviewer's finding asks for. None for the cold reader, a
/// computed finding or a linked (sweep) finding; one per ledger id per review.
export function startSweep(run: Run, review: Review, finding: Finding): SweepItem | null {
  const planned = planSweep(run, review, finding);
  if (!planned) return null;
  if (planned.ops.length) {
    commitWrites(run.id, `sweep ${review.id}`, planned.ops);
    markWritten(planned.doc);
  }
  return planned.item;
}

/// The sweep item a finding opens and the writes that store it, without
/// writing: `sbr_finding` folds them into the finding's own intent, so the
/// finding and its sweep are stored together or not at all.
export function planSweep(run: Run, review: Review, finding: Finding): { item: SweepItem; ops: Op[]; doc: SweepDoc } | null {
  if (finding.role === "cold_read" || finding.computed || finding.sweep_of) return null;
  const all = sweepsLite(run.id, review.id);
  const same = all.find(
    (i) => (finding.ledger_uid && i.ledger_uid ? i.ledger_uid === finding.ledger_uid : i.ledger_id === finding.ledger_id) && i.role === finding.role,
  );
  if (same) {
    const doc = oneSweep(run.id, review.id, same.finding_id);
    return { item: doc.items[0], ops: [], doc };
  }
  const doc = oneSweep(run.id, review.id, null);
  const item: SweepItem = {
    finding_id: finding.id,
    ledger_id: finding.ledger_id,
    ...(finding.ledger_uid ? { ledger_uid: finding.ledger_uid } : {}),
    role: finding.role,
    origin: finding.pane,
    severity: finding.severity,
    message: finding.message,
    fix: finding.fix,
    ...newSides(finding.pane, paneCountOf(run, review)),
    answers: {},
    created_at: nowIso(),
  };
  doc.items.push(item);
  syncSweepOwed(review, [...all, item]);
  return { item, ops: sweepOps(doc), doc };
}
/// Keep every role's `sweep_owed` (the panes it still owes) in step with the
/// sweep doc. A role with panes owed is not finished (`settleRole`), so it
/// holds its review open. The caller writes the review.
export function syncSweepOwed(review: Review, items: (SweepLite | SweepItem)[]): void {
  for (const role of Object.values(review.roles)) {
    role.sweep_owed = items
      .filter((i) => i.role === role.role)
      .reduce((n, i) => n + allOwed(i).length, 0);
  }
}

/// The sweeps a role still owes panes on, for `sbr_report`'s refusal.
export function sweepsOwed(run: Run, review: Review, role: string): { finding_id: string; ledger_id: string; panes: number[] }[] {
  return sweepsLite(run.id, review.id)
    .filter((i) => i.role === role)
    .map((i) => ({ finding_id: i.finding_id, ledger_id: i.ledger_id, panes: allOwed(i) }))
    .filter((o) => o.panes.length > 0);
}

/// The text a refused report (or a reminder) shows.
export function owedText(owed: { finding_id: string; ledger_id: string; panes: number[] }[]): string {
  return owed.map((o) => `${o.ledger_id} (finding_id ${o.finding_id}): panes ${o.panes.join(", ")}`).join("; ");
}

/// What `sbr_finding`'s answer says about the sweep it opened.
export function sweepAsk(review: Review, item: SweepItem | null): Record<string, unknown> | null {
  if (!item) return null;
  const panes = allOwed(item);
  return {
    finding_id: item.finding_id,
    ledger_id: item.ledger_id,
    panes,
    next: panes.length
      ? `SWEEP: look at panes ${panes.join(", ")} (sbr_pane_image) for the SAME problem and answer each with ` +
        `sbr_sweep({ review_id: "${review.id}", finding_id: "${item.finding_id}", pane, same }). Panes outside your ` +
        "scope are allowed; sbr_pane_done does not answer a sweep, and sbr_report is refused until it is done."
      : "No neighbouring panes to sweep (the run has none).",
  };
}

// ── sbr_sweep ───────────────────────────────────────────────────────────────

export function toolSweep(args: any, context: any): unknown {
  const { run, review, role } = reviewerContext(context, "answer a sweep");
  const a = argsOf(args, ["review_id", "finding_id", "pane", "same", "note", "box"]);
  const reviewId = str(a.review_id);
  if (reviewId && reviewId !== review.id) {
    throw new Error(`this session reviews ${review.label} (${review.id}), not ${reviewId}`);
  }
  if (role.role === "cold_read") throw new Error("the cold reader does not sweep");
  const wanted = reqString(a, "finding_id", 80);
  const all = sweepsLite(run.id, review.id);
  const hit = all.find((i) => i.finding_id === wanted || i.ledger_id === wanted || i.ledger_uid === wanted);
  const doc = oneSweep(run.id, review.id, hit?.finding_id ?? null);
  const item = doc.items[0];
  // Every sweep of the review, this one as it now is.
  const now = () => all.map((i) => (i.finding_id === item.finding_id ? item : i)) as SweepLite[];
  if (!item) {
    const mine = all.filter((i) => i.role === role.role).map((i) => i.finding_id);
    throw new Error(
      `finding '${wanted}' has no sweep in ${review.label}; your sweeps: ${mine.join(", ") || "none"}`,
    );
  }
  if (item.role !== role.role) throw new Error(`finding ${wanted} is the ${item.role} reviewer's, not yours`);
  const paneCount = paneCountOf(run, review);
  const pane = a.pane;
  if (typeof pane !== "number" || !Number.isInteger(pane) || pane < 0 || pane >= paneCount) {
    throw new Error(`pane must be a pane index from 0 to ${paneCount - 1}`);
  }
  if (typeof a.same !== "boolean") throw new Error("same is required: true when the pane shows the SAME problem");
  const note = optString(a, "note", LIMITS.evidence);
  const box = boxArg(a, "box");

  // Check first (throws without writing), then record the linked finding
  // and the answer TOGETHER (one intent): a hit can no longer leave a
  // finding whose sweep answer was never saved.
  const probe = JSON.parse(JSON.stringify(item)) as SweepItem;
  applyAnswer(probe, pane, a.same, paneCount, { note, linked: null, at: nowIso() });
  let linked: string | null = null;
  if (a.same) {
    const input: FindingInput = {
      role: item.role,
      pane,
      severity: item.severity,
      message: clip(`${item.ledger_id}: ${item.message}`, LIMITS.message),
      evidence: note || `Sweep of ${item.ledger_id} (pane ${item.origin}): the same problem.`,
      fix: item.fix,
      box,
      computed: false,
      sweep_of: item.ledger_id,
      sweep_of_uid: item.ledger_uid ?? resolveUid(run.id, item.ledger_id),
    };
    let folded = false;
    const f = recordFinding(run, review, input, (rec) => {
      folded = true;
      applyAnswer(item, pane, true, paneCount, { note, linked: rec.ledger_id, at: nowIso() });
      syncSweepOwed(review, now());
      return sweepOps(doc);
    });
    linked = f.ledger_id;
    if (folded) markWritten(doc);
    else {
      applyAnswer(item, pane, true, paneCount, { note, linked, at: nowIso() });
      putAnswer(doc, review, now());
    }
  } else {
    applyAnswer(item, pane, a.same, paneCount, { note, linked, at: nowIso() });
    putAnswer(doc, review, now());
  }
  afterReviewerCall(run, review, role);
  const left = owedPanes(item);
  const owed = allOwed(item);
  return {
    finding_id: item.finding_id,
    pane,
    same: a.same,
    linked_ledger_id: linked,
    left_done: left.left.length === 0,
    right_done: left.right.length === 0,
    panes_owed: owed,
    next: owed.length
      ? `Sweep of ${item.ledger_id}: still owed ${owed.join(", ")}.`
      : `The sweep of ${item.ledger_id} is finished.`,
  };
}

export const SWEEP_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_sweep: toolSweep,
};

export const SWEEP_TOOL_SCHEMAS = [
  {
    name: "sbr_sweep",
    description:
      "Answer one pane of an issue sweep: after sbr_finding on pane N the plugin asks you about the panes " +
      "around it (N-3…N+3) for the SAME problem. same: true records a linked finding on that pane (do not " +
      "file it again) and extends the sweep three panes past it; same: false clears the pane. A side ends " +
      "after three clean panes past its last hit or at the run's edge. sbr_report is refused while a sweep " +
      "still owes panes. Reviewers only (not the cold reader).",
    input_schema: {
      type: "object",
      properties: {
        review_id: { type: "string", description: "Your review (optional: your own is the default)." },
        finding_id: {
          type: "string",
          description: "The finding_id (or ledger_id) sbr_finding answered with for the origin finding.",
        },
        pane: { type: "integer", description: "The pane index you looked at (one the sweep asked for)." },
        same: { type: "boolean", description: "True when this pane shows the SAME problem." },
        note: { type: "string", description: `What you saw (max ${LIMITS.evidence} characters).` },
        box: {
          type: "array",
          description: "With same: true, where the problem is on THIS pane as [x, y, w, h] in 0–1 coordinates.",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
        },
      },
      required: ["finding_id", "pane", "same"],
      additionalProperties: false,
    },
  },
];
