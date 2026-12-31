// The final report of an autonomous run (docs/WRITER.md, Autonomous Runs):
// what is still unsettled and why, what the arbiter decided, the counts, the
// revisions and the models. Written when the run closes, and (as a partial
// report) when it fails.
//
//   report/<run>       ReportHead
//   report/<run>:<n>   { rows: ReportRow[] }, REPORT_ROWS to a part
//   arbiter/<run>:d:<n> { rows: ArbiterDecision[] } (arbiter.ts)
//
// BOUNDED: it is built from the ledger's digest rows, never from the
// records, and each part holds at most REPORT_ROWS short rows.

import { type FixRound, listRounds } from "./fixdesk";
import { findingRows, ledgerLite } from "./records";
import { countByStatus } from "./rules";
import { appendActivity, getDoc, getPanes, listReviews, nowIso, putDoc } from "./store";
import {
  type EvidenceFingerprint,
  type LedgerLite,
  type LedgerStatus,
  type Run,
  type RunOutcome,
  type Severity,
  SEVERITIES,
  isLedgerSettled,
} from "./types";
import { errMsg } from "./verdict";

export const REPORT = "report";
export const ARBITER = "arbiter";
/// Rows in one report part, and arbiter decisions in one shard.
export const REPORT_ROWS = 100;
export const DECISION_ROWS = 50;

export interface ArbiterDecision {
  n: number;
  case_id: string;
  kind: "finding" | "thread" | "conflict" | "fix_image" | "plan" | "words" | "target";
  /// What it was about: ledger ids, the thread or the ticket.
  ledger_ids: string[];
  ref: string;
  decision: string;
  reason: string;
  /// The evidence id the decision was made on, and its fingerprint.
  evidence: string;
  fingerprint: EvidenceFingerprint | null;
  by_session: string;
  at: string;
}

export interface ReportRow {
  id: string;
  uid: string | null;
  role: string;
  pane: number;
  label: string;
  severity: Severity;
  status: LedgerStatus;
  message: string;
  why_open: string;
}

export interface ReportHead {
  run_id: string;
  at: string;
  /// Null in the partial report of a run that failed.
  outcome: RunOutcome | null;
  partial: boolean;
  reason: string;
  parts: number;
  unsettled: number;
  counts: { status: Record<LedgerStatus, number>; unsettled_by_severity: Record<Severity, number>; settled_by: { agree: number; owner: number; arbiter: number } };
  decisions: { total: number; parts: number };
  revisions: { storyboard: number; environment: number; looks: number };
  models: Record<string, string>;
  reviews: { id: string; label: string; kind: string; status: string; findings: number; failed_roles: string[] }[];
  /// Reviewer roles that could not be kept running, per review.
  failed_roles: { review: string; role: string; why: string }[];
}

/// The run's arbiter session, if it has one.
export function arbiterSid(runId: string): string | null {
  const v = getDoc(ARBITER, runId);
  return v && typeof v.session_id === "string" ? v.session_id : null;
}

export function decisionCount(runId: string): number {
  const v = getDoc(ARBITER, runId);
  return v ? Number(v.decisions) || 0 : 0;
}

function decisionShard(runId: string, n: number): ArbiterDecision[] {
  const v = getDoc(ARBITER, `${runId}:d:${n}`);
  return v && Array.isArray(v.rows) ? (v.rows as ArbiterDecision[]) : [];
}

export function putDecision(runId: string, d: ArbiterDecision): void {
  const shard = Math.floor((d.n - 1) / DECISION_ROWS);
  const rows = decisionShard(runId, shard).filter((x) => x.n !== d.n);
  putDoc(ARBITER, `${runId}:d:${shard}`, { rows: [...rows, d] });
}

/// A page of the decisions, oldest first; `from` is a position.
export function decisionsFrom(runId: string, from: number): ArbiterDecision[] {
  const shard = Math.floor(from / DECISION_ROWS);
  return decisionShard(runId, shard).slice(from % DECISION_ROWS);
}

/// The rounds of the fix desk whose tickets explain an open finding.
function ticketNotes(rounds: FixRound[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rounds) {
    for (const t of r.tickets) {
      const note =
        t.status === "rejected"
          ? `its fix image was rejected${t.decided?.note ? `: ${t.decided.note.slice(0, 160)}` : ""}`
          : t.status === "queued" || t.status === "briefed"
            ? "the fix desk could not be kept running, so no fix image was made"
            : t.status === "proposed"
              ? "its fix image was never decided"
              : "";
      if (note) for (const a of t.asks) out.set(a.ledger_id, note);
    }
  }
  return out;
}

/// `unseen`: the run's last review looked for it (its role finished) and did
/// not find it; nobody confirmed that it is gone.
function whyOpen(e: LedgerLite, lastReview: string | null, unseen: boolean, tickets: Map<string, string>): string {
  const why = whyItself(e, lastReview, tickets);
  return unseen ? `not seen again in the last review, but nobody confirmed it is gone; ${why}` : why;
}

function whyItself(e: LedgerLite, lastReview: string | null, tickets: Map<string, string>): string {
  const p = e.pending_resolution;
  if (e.status === "needs-decision") {
    const n = Number(e.arbitrated?.n) || 0;
    return n >= 2 ? "the arbiter decided it twice on the same evidence and it was raised again" : `nobody could settle it${p?.escalated ? `: ${p.escalated.slice(0, 200)}` : ""}`;
  }
  if (p) return `${p.id} (${p.status}) was proposed and its originator has not agreed`;
  const t = tickets.get(e.id);
  if (t) return t;
  if (lastReview && e.last_review === lastReview) return e.first_review === lastReview ? "found in the last review" : "still there in the last review";
  if (e.ruling) return `the arbiter keeps it open; must change: ${e.ruling.text}`;
  return "no fix was made for it in this run";
}

/// Write the report. Never throws: a run ends with or without it.
export function writeReport(run: Run, end: { outcome: RunOutcome | null; reason: string }): void {
  try {
    const reviews = listReviews(run);
    const rows = ledgerLite(run.id);
    const panes = getPanes(run.id, run.sb_rev);
    const last = run.closing?.final_review_id ?? ([...reviews].reverse().find((r) => r.kind === "final" && r.status === "done")?.id ?? null);
    const looked = new Set(Object.values(reviews.find((r) => r.id === last)?.roles ?? {}).filter((r) => r.status === "clear" || r.status === "findings").map((r) => r.role as string));
    // The other reviewers' last look, when they had one of their own (core.ts).
    const theirs = reviews.find((r) => r.id === run.closing?.others_review_id) ?? null;
    for (const r of Object.values(theirs?.roles ?? {})) if (r.status === "clear" || r.status === "findings") looked.add(r.role as string);
    const lastOf = (e: LedgerLite) => (theirs?.roles[e.role] ? theirs.id : last);
    const sawPane = (e: LedgerLite) => !theirs?.roles[e.role] || theirs.scope.includes(e.pane);
    let tickets = new Map<string, string>();
    try {
      tickets = ticketNotes(listRounds(run.id));
    } catch (_e) {
      // the reasons are less exact without them
    }
    const open = rows.filter((e) => !isLedgerSettled(e.status));
    const by = Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((e) => e.severity === s).length])) as Record<Severity, number>;
    const settled = { agree: 0, owner: 0, arbiter: 0 };
    for (const e of rows) if (isLedgerSettled(e.status) && e.settled) settled[e.settled.kind]++;
    const parts = Math.ceil(open.length / REPORT_ROWS);
    for (let n = 0; n < parts; n++) {
      putDoc(REPORT, `${run.id}:${n}`, {
        rows: open.slice(n * REPORT_ROWS, (n + 1) * REPORT_ROWS).map(
          (e): ReportRow => ({
            id: e.id,
            uid: e.uid ?? null,
            role: e.role,
            pane: e.pane,
            label: panes[e.pane]?.label ?? `pane ${e.pane}`,
            severity: e.severity,
            status: e.status,
            message: e.message,
            why_open: whyOpen(e, lastOf(e), looked.has(e.role) && sawPane(e) && e.last_review !== lastOf(e), tickets),
          }),
        ),
      });
    }
    const total = decisionCount(run.id);
    const head: ReportHead = {
      run_id: run.id,
      at: nowIso(),
      outcome: end.outcome,
      partial: end.outcome === null,
      reason: end.reason,
      parts,
      unsettled: open.length,
      counts: { status: countByStatus(rows), unsettled_by_severity: by, settled_by: settled },
      decisions: { total, parts: Math.ceil(total / DECISION_ROWS) },
      revisions: { storyboard: Number(run.sb_rev) || 0, environment: Number(run.env_rev) || 0, looks: Number(run.looks_rev) || 0 },
      models: {
        orchestrator: run.model,
        ...run.settings.models,
        ...(run.artist_model ? { artist: run.artist_model } : {}),
        ...(run.settings.fix_model ? { fix_desk: run.settings.fix_model } : {}),
        ...(typeof getDoc(ARBITER, run.id)?.model === "string" ? { arbiter: getDoc(ARBITER, run.id).model } : {}),
      },
      reviews: reviews.map((r) => ({
        id: r.id,
        label: r.label,
        kind: r.kind,
        status: r.status,
        findings: findingRows(run.id, r.id).length,
        failed_roles: Object.values(r.roles).filter((x) => x.status === "failed").map((x) => x.role),
      })),
      failed_roles: reviews
        .flatMap((r) => Object.values(r.roles).filter((x) => x.status === "failed").map((x) => ({ review: r.label, role: x.role as string, why: x.activity })))
        .slice(-200),
    };
    putDoc(REPORT, run.id, head);
  } catch (e) {
    try {
      appendActivity(run.id, `The final report could not be written: ${errMsg(e)}`, "failed");
    } catch (_e) {
      // the run document carries how it ended
    }
  }
}

export function getReportHead(runId: string): ReportHead | null {
  const v = getDoc(REPORT, runId);
  return v && typeof v === "object" && typeof v.parts === "number" ? (v as ReportHead) : null;
}

/// A page of the unsettled findings; `from` is a position.
export function reportRows(runId: string, from: number): ReportRow[] {
  const v = getDoc(REPORT, `${runId}:${Math.floor(from / REPORT_ROWS)}`);
  return v && Array.isArray(v.rows) ? (v.rows as ReportRow[]).slice(from % REPORT_ROWS) : [];
}
