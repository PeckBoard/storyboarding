// Resume a stopped run (docs/WRITER.md, Resuming a Run): the owner picks a
// run that is `needs-owner`, `failed` or `cancelled` back up from where it
// stopped. The plugin takes stock of what is finished and what is still owed,
// resumes each unfinished session with only what it still owes (or spawns a
// fresh one for the same job when its session is gone), and briefs the
// orchestrator. The ledger is never written: every finding keeps its status,
// byte for byte. The page's route (owner only, like room/decide), and the
// repair tool `sbr_resume` (repairTools.ts): a session of a run can never
// resume one.

import { retireArbiter } from "./arbiter";
import { orchestrateCreateSession, orchestrateSend, orchestrateTerminate, requireFolder } from "./host";
import { AUTONOMOUS_LINE, capsOf, artistPrompt, briefPrompt, systemPrompt } from "./prompt";
import { threadsAwaitingCommit } from "./threads";
import { reviewBound, startClosing } from "./autopilot";
import { ENV_TOOL_NAMES } from "./envTools";
import { SESSION_TOOL_NAMES } from "./sessionTools";
import { chooseModel, failRun, safeModels } from "./runs";
import { finishReviewIfDone, panesWithoutResult, releaseChecking, settleRole, tick } from "./flow";
import {
  SESSION_INDEX,
  appendActivity,
  clip,
  getDrawing,
  getEnv,
  getPanesDoc,
  getSessionIndex,
  listReviews,
  nowIso,
  putReview,
  putRun,
  putSessionIndex,
  requireRun,
} from "./store";
import { storeList } from "./host";
import {
  type Phase,
  type ResumeRecord,
  type Review,
  type RoleState,
  type Run,
  type RunStatus,
  drawingModel,
  REVIEWER_ROLES,
  LIMITS,
  isAutonomous,
  isLedgerSettled,
  isLive,
  roleName,
} from "./types";
import { artistNextMessage, artistPending } from "./writeTools";
import { type FixRound, type FixTicket, fixDeskNudge, listRounds, putRound, startFixDesk, ticketBrief, untriaged } from "./fixdesk";
import { errMsg } from "./verdict";
import { storageProblems } from "./migrate";
import { migrationMarker } from "./legacy";
import { audit } from "./audit";
import { findingKey, findingRows, findingsLite, isObj, ledgerEntryKey, ledgerLite, readSweepItem, resolveUid, rget, sweepFids, sweepsLite, withoutDigestWrites } from "./records";
import { wakeAfterPause } from "./room";
import { isRepairBy, lastResumeBy, resumedText, resumerOf } from "./provenance";
import { allOwed, type SweepItem } from "./sweep";

/// Repair required before a failed role is put back to work: each of its
/// findings in the current review must be bound to its OWN ledger entry. A
/// finding left unbound, or bound to another role's entry (the pre-1.8.4
/// migration bound a `still` finding to whatever entry held its display id),
/// would make the original reviewer's owed sweep land on the wrong entry.
/// Also (any role, failed or not): every sweep item of the current review
/// must have its origin finding record, and its origin binding must be the
/// item's own entry (`sweepBindingProblems`).
export function bindingProblems(run: Run): string[] {
  if (!run.active_review_id) return [];
  const roles = failedRoles(run);
  const out: string[] = [];
  for (const f of roles.length ? findingsLite(run.id, run.active_review_id) : []) {
    if (!roles.includes(f.role)) continue;
    let verdict = "unknown";
    try {
      const m = (audit({ run_id: run.id, finding_id: f.id, review_id: run.active_review_id }, { backup: false }) as any).mapping;
      verdict = String(m?.verdict ?? "unknown");
    } catch (e) {
      verdict = `unreadable (${errMsg(e)})`;
    }
    if (verdict !== "bound_to_own_entry") out.push(`${f.role} finding ${f.id} (pane ${f.pane}) is ${verdict}`);
  }
  out.push(...sweepBindingProblems(run.id, run.active_review_id));
  return out;
}

/// Whether `uid` (or, without one, the display id `label`) names an entry of
/// this role and pane; the reason it does not otherwise.
function ownEntryProblem(runId: string, uid: string | null | undefined, label: string, role: string, pane: number): string | null {
  const ref = uid || resolveUid(runId, label);
  if (!ref) return `no ledger entry has ${uid ? `uid ${uid}` : label || "its label"}`;
  const e = rget("ledger", ledgerEntryKey(runId, ref));
  if (!isObj(e)) return `its ledger entry (uid ${ref}) is missing`;
  if (e.role !== role || e.pane !== pane) return `it is bound to ${e.id} (uid ${ref}), ${e.role} pane ${e.pane}'s entry, not its own`;
  return null;
}

/// One sweep item whose origin is broken (`sweepBindingIssues`): `text` is
/// the resume guard's sentence; the rest is what the page's Repair banner
/// shows. `missing_origin`: the origin finding has no record (restore it with
/// the owner's `POST restore-origin`); `mis_bound`: the item (or its finding)
/// is bound to an entry that is not the origin's own; `unreadable`: the
/// review's sweep items cannot be read.
export interface SweepBindingIssue {
  text: string;
  kind: "missing_origin" | "mis_bound" | "unreadable";
  review_id: string;
  finding_id: string;
  role: string;
  /// The origin pane, the stored index as-is.
  pane: number | null;
  /// The display id the sweep item carries.
  label: string;
  /// The entry that holds that display id now, if any.
  label_owner: { id: string; role: string | null; pane: number | null } | null;
  /// Sweep panes the role still owes for it.
  owed: number[];
}

function labelOwner(runId: string, label: string): SweepBindingIssue["label_owner"] {
  const uid = label ? resolveUid(runId, label) : null;
  if (!uid) return null;
  const e = rget("ledger", ledgerEntryKey(runId, uid));
  if (!isObj(e)) return { id: label, role: null, pane: null };
  return { id: String(e.id ?? label), role: typeof e.role === "string" ? e.role : null, pane: typeof e.pane === "number" ? e.pane : null };
}

/// What is wrong with ONE sweep item's origin, or null. `fids` are the
/// review's indexed findings. A few keyed reads (repairTools.ts checks a
/// bounded number of items this way).
export function sweepItemIssue(runId: string, reviewId: string, item: Record<string, any>, fids: ReadonlySet<string>): SweepBindingIssue | null {
  const fid = String(item.finding_id ?? "");
  const label = String(item.ledger_id ?? "");
  const where = `${item.role} sweep of finding ${fid} (origin pane ${item.origin}, label ${label || "none"})`;
  const issue = (kind: SweepBindingIssue["kind"], text: string): SweepBindingIssue => {
    let owed: number[] = [];
    try {
      owed = allOwed(item as unknown as SweepItem);
    } catch (_e) {
      owed = [];
    }
    const pane = Number(item.origin);
    return { text, kind, review_id: reviewId, finding_id: fid, role: String(item.role ?? ""), pane: Number.isInteger(pane) ? pane : null, label, label_owner: labelOwner(runId, label), owed };
  };
  const record = fid ? rget("findings", findingKey(runId, fid)) : null;
  if (!isObj(record) || !fids.has(fid)) {
    const why = isObj(record) ? "is stored, but has lost its row in the review's index" : "has no finding record";
    return issue("missing_origin", `${where} ${why}; restore it with the owner's restore-origin action`);
  }
  const own = ownEntryProblem(runId, item.ledger_uid, label, String(item.role), Number(item.origin));
  if (own) return issue("mis_bound", `${where}: ${own}`);
  const rec = ownEntryProblem(runId, record.ledger_uid, String(record.ledger_id ?? ""), String(record.role), Number(record.pane));
  return rec ? issue("mis_bound", `${where}: its finding record: ${rec}`) : null;
}

/// The sweep items whose origin is sound going by the digests alone: the
/// finding is there, and it and the item are bound to an entry of their role
/// and pane.
function soundSweeps(runId: string, reviewId: string): Set<string> {
  const entries = new Map(ledgerLite(runId).map((e) => [e.uid ?? e.id, e]));
  const findings = new Map(findingsLite(runId, reviewId).map((f) => [f.id, f]));
  const own = (uid: string | undefined, label: string, role: string, pane: number) => {
    const e = entries.get(uid || resolveUid(runId, label) || "");
    return !!e && e.role === role && e.pane === pane;
  };
  const out = new Set<string>();
  for (const i of sweepsLite(runId, reviewId)) {
    const f = findings.get(i.finding_id);
    if (f && own(i.ledger_uid, i.ledger_id, i.role, i.origin) && own(f.ledger_uid, f.ledger_id, f.role, f.pane)) out.add(i.finding_id);
  }
  return out;
}

/// The sweep items of one review whose origin is broken: the origin finding
/// has no record (its write failed; restore it with the owner's
/// `POST restore-origin`), or the item (or its finding) is bound to an entry
/// that is not the origin's own. Reads only. With `onlyFid`, only the items
/// of that finding (restore.ts: a few reads instead of two per sweep item).
/// `quick` (the page's banner, asked every few seconds): an item whose
/// digest rows all agree is passed without reading its records; the resume
/// guard always reads them.
export function sweepBindingIssues(runId: string, reviewId: string, onlyFid?: string, quick = false): SweepBindingIssue[] {
  const out: SweepBindingIssue[] = [];
  let items: any[] = [];
  try {
    const sound = quick ? soundSweeps(runId, reviewId) : null;
    items = sweepFids(runId, reviewId)
      .filter((id) => (onlyFid === undefined || id === onlyFid) && !sound?.has(id))
      .map((id) => readSweepItem(runId, reviewId, id));
  } catch (e) {
    const text = `the sweep items of review ${reviewId} are unreadable (${errMsg(e)})`;
    return [{ text, kind: "unreadable", review_id: reviewId, finding_id: "", role: "", pane: null, label: "", label_owner: null, owed: [] }];
  }
  const fids = new Set(findingRows(runId, reviewId).map((r) => r.fid));
  for (const item of items) {
    if (!isObj(item)) continue;
    if (onlyFid !== undefined && String(item.finding_id ?? "") !== onlyFid) continue;
    const issue = sweepItemIssue(runId, reviewId, item, fids);
    if (issue) out.push(issue);
  }
  return out;
}

/// The resume guard's sentences for `sweepBindingIssues`.
export function sweepBindingProblems(runId: string, reviewId: string, onlyFid?: string): string[] {
  return sweepBindingIssues(runId, reviewId, onlyFid).map((i) => i.text);
}

/// What the run page's Repair banner lists (GET run `repair_needed`): the
/// same check the resume guard makes on the run's active review. Reads only;
/// a run without an active review has none (state.ts skips a legacy run,
/// read-only until migrated).
export function repairNeeded(run: Run): Omit<SweepBindingIssue, "text">[] {
  if (!run.active_review_id) return [];
  return sweepBindingIssues(run.id, run.active_review_id, undefined, true).map(({ text: _t, ...rest }) => rest);
}
/// The statuses a run can be resumed from. `closed` never is: the closing
/// rules were met.
export const RESUMABLE: readonly RunStatus[] = ["needs-owner", "failed", "cancelled"];
/// The owner's note, kept verbatim up to this many characters.
export const RESUME_NOTE_MAX = 2000;
/// Resume history entries kept on the run (newest last).
export const RESUMES_KEPT = 30;

/// Phases in which a run has no review of its own yet: it goes back to
/// `intake`; any later phase goes back to `reviewing`.
const INTAKE_PHASES: readonly Phase[] = ["ingest", "shot_plan", "intake", "environment", "drawing", "freeze"];

export function isResumable(run: Pick<Run, "status">): boolean {
  return RESUMABLE.includes(run.status);
}

/// Roles the watchdog failed in the run's current review (a `reviewing` run
/// with one can be resumed: the role is put back to work).
export function failedRoles(run: Run): string[] {
  const review = currentReview(run, listReviews(run));
  if (!review || review.status !== "running") return [];
  return Object.values(review.roles)
    .filter((r) => r.status === "failed")
    .map((r) => r.role);
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

// ── Taking stock ────────────────────────────────────────────────────────────

export interface Stock {
  phase: Phase;
  /// The review the run stopped in (batching, running, or cancelled with the
  /// run), else the newest one; null before the first review.
  review: { id: string; label: string; kind: string; status: string } | null;
  /// Reviewer roles that finished the current review (clear or findings).
  finished: string[];
  /// Unfinished role → the pane indexes it still owes.
  owed: Record<string, number[]>;
  /// Unfinished role → issue-sweep panes it still owes.
  sweeps: Record<string, number>;
  /// Ledger ids with a resolution waiting for the originator, disputed, or
  /// escalated to the owner.
  pending: string[];
  disputed: string[];
  escalated: string[];
  /// Write mode: pane ids the artist still owes, and whether it is a redraw.
  artist: { panes: string[]; redraw: boolean } | null;
  /// Fix desk rounds with tickets still to paint.
  fix_desk: { review_id: string; review_label: string; tickets: string[] }[];
  /// The review whose findings are still being triaged, if any.
  triage: { review_id: string; label: string; untriaged: string[] } | null;
}

/// The review a resume works on: one still batching or running, else one the
/// cancel stopped (the newest cancelled review when the run was cancelled),
/// else the newest.
function currentReview(run: Run, reviews: Review[]): Review | null {
  const live = reviews.find((r) => r.status === "batching" || r.status === "running");
  if (live) return live;
  const newest = reviews.length ? reviews[reviews.length - 1] : null;
  if (run.status === "cancelled" && newest?.status === "cancelled") return newest;
  return newest;
}

function isFinished(role: RoleState): boolean {
  return role.status === "clear" || role.status === "findings";
}

/// Is a round older than the newest finished review? That review looked at the
/// drawings since, and the next round is made from what it found.
function overtaken(round: FixRound, newest: string | null): boolean {
  return !!newest && round.review_id !== newest;
}

function openTickets(round: FixRound): FixTicket[] {
  return round.tickets.filter((t) => t.status === "queued" || t.status === "briefed");
}

/// What is finished and what is still owed. Pure reads.
export function takeStock(run: Run): Stock {
  const reviews = listReviews(run);
  const review = currentReview(run, reviews);
  const finished: string[] = [];
  const owed: Record<string, number[]> = {};
  const sweeps: Record<string, number> = {};
  const workable = review && (review.status === "running" || review.status === "cancelled");
  if (review && workable) {
    for (const role of Object.values(review.roles)) {
      if (isFinished(role) && !(Number(role.sweep_owed) > 0)) {
        finished.push(role.role);
        continue;
      }
      owed[role.role] = panesWithoutResult(review, role);
      if (Number(role.sweep_owed) > 0) sweeps[role.role] = Number(role.sweep_owed);
    }
  } else if (review) {
    for (const role of Object.values(review.roles)) if (isFinished(role)) finished.push(role.role);
  }

  const pending: string[] = [];
  const disputed: string[] = [];
  const escalated: string[] = [];
  for (const e of ledgerLite(run.id)) {
    const p = e.pending_resolution;
    if (e.status === "needs-decision" || p?.escalated) escalated.push(e.id);
    else if (p?.disputed) disputed.push(e.id);
    else if (p && !isLedgerSettled(e.status)) pending.push(e.id);
  }

  let artist: Stock["artist"] = null;
  if (run.mode === "write") {
    const doc = getDrawing(run.id);
    const panes = artistPending(doc);
    if (panes.length) artist = { panes, redraw: !!doc?.redraw };
  }

  const newest = [...reviews].reverse().find((r) => r.status === "done")?.id ?? null;
  const fix_desk = listRounds(run.id)
    .filter((r) => (r.status === "working" || r.status === "stalled") && !overtaken(r, newest) && openTickets(r).length)
    .map((r) => ({ review_id: r.review_id, review_label: r.review_label, tickets: openTickets(r).map((t) => t.id) }));

  let triage: Stock["triage"] = null;
  if (run.phase === "findings") {
    const done = [...reviews].reverse().find((r) => r.status === "done");
    const left = done ? untriaged(run, done) : [];
    if (done && left.length) triage = { review_id: done.id, label: done.label, untriaged: left };
  }

  return {
    phase: run.phase,
    review: review ? { id: review.id, label: review.label, kind: review.kind, status: review.status } : null,
    finished,
    owed,
    sweeps,
    pending,
    disputed,
    escalated,
    artist,
    fix_desk,
    triage,
  };
}

// ── Checks ──────────────────────────────────────────────────────────────────

/// Refuse a run that cannot be picked back up, with a reason the owner can
/// act on: closed or still live, its folder gone, or a frozen revision gone.
/// `rounds`: more fix rounds are allowed, which reopens a closed run too.
export function assertResumable(run: Run, rounds = false): void {
  const reopen = rounds && run.status === "closed" && Number(run.open_findings) > 0;
  if (run.status === "closed" && !reopen) {
    throw new Error(
      Number(run.open_findings) > 0
        ? `run ${run.id} is closed with ${run.open_findings} open findings; only more_rounds reopens it`
        : `run ${run.id} is closed: the closing rules were met, so there is nothing to resume`,
    );
  }
  if (!reopen && !isResumable(run) && !(run.status === "reviewing" && failedRoles(run).length)) {
    throw new Error(
      `run ${run.id} is ${run.status}, not stopped; only a needs-owner, failed or cancelled run (or a reviewing run with a failed role) can be resumed`,
    );
  }
  // Storage first: a run still in the old layout is migrated (with backup and
  // verification), and a half-done write is finished, before any session —
  // an original one included — is put back to work. Otherwise refuse.
  const storage = storageProblems(run.id);
  if (storage.length) {
    throw new Error(`run ${run.id} cannot be resumed until its storage is sound: ${storage.join("; ")}`);
  }
  // A run that went through the migration resumes only once it is verified
  // (`migrated`); a run created in the new layout has no marker at all.
  const marker = migrationMarker(run.id);
  if (marker && marker.state !== "migrated") {
    throw new Error(
      `run ${run.id} cannot be resumed: its storage migration is ${String(marker.state)}, not migrated; finish (or re-run) the migration on the Storyboards page first`,
    );
  }
  // A repair the owner must make first (set by storage repairs).
  const repair = run.repair_required;
  if (repair && typeof repair === "object") {
    const why = typeof repair.reason === "string" && repair.reason.trim() ? repair.reason.trim() : "no reason recorded";
    throw new Error(`run ${run.id} cannot be resumed until a repair is made: ${why}`);
  }
  const binding = bindingProblems(run);
  if (binding.length) {
    throw new Error(
      `run ${run.id} cannot be resumed until a repair is made: ${binding.slice(0, 5).join("; ")}${binding.length > 5 ? ` (+${binding.length - 5} more)` : ""}. Run the audit (sbr_audit) and the owner's restore action first.`,
    );
  }
  try {
    requireFolder(run.folder_id);
  } catch (_e) {
    throw new Error(
      `run ${run.id} cannot be resumed: its folder ${run.folder_id} is no longer a Peckboard folder`,
    );
  }
  const missing: string[] = [];
  if (run.sb_rev > 0 && !getPanesDoc(run.id, run.sb_rev)) missing.push(`storyboard r${run.sb_rev}`);
  if (run.env_rev > 0 && !getEnv(run.id, run.env_rev)) missing.push(`environment r${run.env_rev}`);
  const review = currentReview(run, listReviews(run));
  if (review && review.sb_rev > 0 && !getPanesDoc(run.id, review.sb_rev)) {
    missing.push(`storyboard r${review.sb_rev} frozen by ${review.label}`);
  }
  if (review && review.env_rev > 0 && !getEnv(run.id, review.env_rev)) {
    missing.push(`environment r${review.env_rev} frozen by ${review.label}`);
  }
  if (missing.length) {
    throw new Error(
      `run ${run.id} cannot be resumed: ${[...new Set(missing)].join(", ")} ${missing.length === 1 ? "is" : "are"} missing`,
    );
  }
}

// ── Messages ────────────────────────────────────────────────────────────────

export interface SessionAction {
  role: string;
  session_id: string;
  action: "resumed" | "replaced";
  review_id?: string;
}

/// The orchestrator's "Resumed by owner" brief (or "Resumed (repair by session
/// …)"): where the run stands, what the plugin resumed itself, and the note
/// verbatim. A session's note is never presented as the owner's.
/// `opening`: a fresh orchestrator that replaces a stopped one (no resume).
export function resumeBrief(run: Run, stock: Stock, from: RunStatus, reason: string, note: string, actions: SessionAction[], opening = ""): string {
  const auto = isAutonomous(run);
  const list = (ids: string[]) => (auto && ids.length > 40 ? `${ids.slice(0, 40).join(", ")} and ${ids.length - 40} more` : ids.length ? ids.join(", ") : "none");
  const lines = [
    opening ||
      `${resumedText(lastResumeBy(run))}. Storyboarding run ${run.id} (${run.title}) was ${auto && from === "needs-owner" ? "paused" : from}` +
        (reason && !auto ? `: ${reason}` : "") +
        `. It is ${run.status} again, in phase ${stock.phase}.`,
    "",
    "Where things stand:",
    stock.review
      ? `- Current review: ${stock.review.label} (${stock.review.id}, ${stock.review.kind}).`
      : "- No review has started yet.",
    `- Finished roles (do not respawn them): ${list(stock.finished)}.`,
  ];
  const owedRoles = Object.keys(stock.owed);
  if (owedRoles.length) {
    lines.push(
      `- Unfinished roles and the panes each still owes: ${owedRoles
        .map((r) => `${r} [${stock.owed[r].join(", ") || "report only"}]${stock.sweeps[r] ? ` +${stock.sweeps[r]} sweep` : ""}`)
        .join("; ")}.`,
    );
  }
  lines.push(
    `- Ledger: pending resolutions ${list(stock.pending)}; disputed ${list(stock.disputed)}; ${auto ? "with the arbiter" : "escalated to the owner"} ${list(stock.escalated)}. No status was changed.`,
  );
  if (stock.artist) lines.push(`- Artist${stock.artist.redraw ? " (redraw)" : ""} still owes: ${stock.artist.panes.join(", ")}.`);
  for (const f of stock.fix_desk) lines.push(`- Fix desk for ${f.review_label}: tickets ${f.tickets.join(", ")} still to paint.`);
  if (stock.triage && auto) lines.push(`- Findings triage of ${stock.triage.label}: ${stock.triage.untriaged.length} entries not triaged yet. The plugin starts the findings reviewers for it itself; do not spawn one.`);
  else if (stock.triage) lines.push(`- Findings triage of ${stock.triage.label}: ${stock.triage.untriaged.join(", ")} not triaged yet.`);
  if (actions.length) {
    lines.push(
      "",
      "The plugin has already resumed these sessions itself (do NOT spawn them again):",
      ...actions.map((a) => `- ${a.role}: ${a.action === "resumed" ? "resumed" : "replaced by a fresh session"} ${a.session_id}`),
    );
  }
  if (!opening) {
    lines.push(
      "",
      isRepairBy(lastResumeBy(run)) ? `Note from ${resumerOf(run)}, not the owner (verbatim):` : "Owner's note (verbatim):",
      note ? note : "(none)",
    );
  }
  if (auto) lines.push("", AUTONOMOUS_LINE);
  lines.push(
    "",
    "Carry on from where the run stopped, following your system prompt: do not redo finished work and do " +
      "not spawn a session for a job listed above. Report with sbr_phase as you go. You orchestrate; you never decide.",
  );
  return lines.join("\n");
}

const STOPPED = "the session before you stopped without finishing";

function reviewerMessage(run: Run, review: Review, role: RoleState, owed: number[], fresh: boolean, opening = `${resumerOf(run)} resumed this run`): string {
  const panes = getPanesDoc(run.id, review.sb_rev)?.items ?? [];
  const labels = owed.map((i) => `${i} (${panes[i]?.label ?? `pane ${i}`})`);
  const sweep = Number(role.sweep_owed) > 0 ? ` You also owe ${role.sweep_owed} issue-sweep pane(s); answer them with sbr_sweep.` : "";
  return (
    `Storyboarding review ${review.id}: ${opening}. ` +
    (fresh
      ? `You are a fresh ${role.role} reviewer taking over the panes the previous session left unchecked. `
      : "Carry on with your part. ") +
    `Call sbr_brief({ review_id: "${review.id}", role: "${role.role}" }) and check ONLY these panes: ` +
    `${labels.join(", ") || "none (only your report is missing)"}.${sweep} ` +
    "Panes that already have a result are done; do not check them again. Finish with sbr_report." +
    (isAutonomous(run) ? ` ${AUTONOMOUS_LINE}` : "")
  );
}

// ── Sessions ────────────────────────────────────────────────────────────────

/// Send `text` to `sid`; false when there is no session or it is gone.
function trySend(sid: string | null | undefined, text: string): boolean {
  if (!sid) return false;
  try {
    orchestrateSend(sid, text);
    return true;
  } catch (_e) {
    return false;
  }
}

function newSession(run: Run, name: string, model: string, prompt: string): string {
  return orchestrateCreateSession({ folder_id: run.folder_id, name: clip(name, 200), model, system_prompt: prompt });
}

/// Every session of the run: restart its silence counters (the watchdog's
/// idle and progress marks) from 0. Statuses are untouched.
function resetSessionCounters(run: Run): void {
  let items: { key: string; value: any }[] = [];
  try {
    items = storeList(SESSION_INDEX);
  } catch (_e) {
    return;
  }
  for (const { key, value } of items) {
    if (!value || value.run_id !== run.id) continue;
    const entry = getSessionIndex(key);
    if (!entry) continue;
    putSessionIndex(key, { ...entry, idle_ends: 0, seq_at_last_end: Number(entry.progress_seq) || 0 });
  }
}

/// Reopen the review the cancel stopped, and put every unfinished role of the
/// current review back to work (counters from 0). Returns the review being
/// worked on and each unfinished role's owed panes.
function reopenReview(run: Run, from: RunStatus, by: string): { review: Review; owed: Map<string, number[]> } | null {
  const review = currentReview(run, listReviews(run));
  if (!review) return null;
  if (review.status === "cancelled" && from === "cancelled") {
    if (!Object.keys(review.roles).length) {
      // It was still batching: the window closes at once and the next tick
      // starts it (the orchestrator is asked to spawn its reviewers).
      review.status = "batching";
      review.batch_deadline = Date.now();
    } else {
      review.status = "running";
    }
    review.finished_at = null;
  }
  if (review.status !== "running") {
    putReview(review);
    return review.status === "batching" ? { review, owed: new Map() } : null;
  }
  const owed = new Map<string, number[]>();
  for (const role of Object.values(review.roles)) {
    if (isFinished(role) && !(Number(role.sweep_owed) > 0)) continue;
    releaseChecking(review, role);
    role.status = role.briefed_at ? "live" : "queued";
    role.finished_at = null;
    role.idle_ends = 0;
    role.nudges = 0;
    role.seq_at_last_end = Number(role.progress_seq) || 0;
    settleRole(review, role);
    if (isFinished(role)) continue;
    const panes = panesWithoutResult(review, role);
    role.activity = clip(
      `${resumedText(by)}: ${panes.length} pane${panes.length === 1 ? "" : "s"} owed`,
      LIMITS.activityLine,
    );
    owed.set(role.role, panes);
  }
  putReview(review);
  return { review, owed };
}

/// A fresh session for a reviewer role of a running review, on the panes it
/// still owes; the one before it, if any, is stopped. Throws when no session
/// can be created. (autopilot.ts, watchdog.ts)
export function freshReviewer(run: Run, review: Review, role: RoleState): string {
  releaseChecking(review, role);
  const panes = panesWithoutResult(review, role);
  const old = role.session_id;
  const sid = newSession(run, `Storyboard reviewer · ${roleName(role.role)}: ${run.title} · ${review.label}`, role.model, briefPrompt(review.id, role.role));
  putSessionIndex(sid, { run_id: run.id, review_id: review.id, role: role.role });
  role.session_id = sid;
  role.status = "queued";
  role.briefed_at = null;
  role.idle_ends = 0;
  role.nudges = 0;
  role.seq_at_last_end = Number(role.progress_seq) || 0;
  role.activity = clip(`Started in a fresh session: ${panes.length} pane${panes.length === 1 ? "" : "s"} owed`, LIMITS.activityLine);
  putReview(review);
  if (old) stopSession(old);
  orchestrateSend(sid, old ? reviewerMessage(run, review, role, panes, true, STOPPED) : briefPrompt(review.id, role.role));
  return sid;
}

function stopSession(sid: string): void {
  try {
    orchestrateTerminate(sid);
  } catch (_e) {
    // already stopped
  }
}

/// A fresh artist for the panes still owed (the first pass or a redraw).
export function freshArtist(run: Run): string {
  const doc = getDrawing(run.id);
  const pending = artistPending(doc);
  if (!doc || !run.artist_model) throw new Error(`run ${run.id} has no drawing to go on with`);
  const old = run.artist_session_id;
  const sid = newSession(run, `Storyboard artist: ${run.title}`, run.artist_model, artistPrompt(run));
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "artist" });
  run.artist_session_id = sid;
  putRun(run);
  if (old) stopSession(old);
  const redraw = doc.redraw ? `Review notes of the redraw: ${doc.redraw.notes}\n\n` : "";
  if (pending.length) orchestrateSend(sid, `Storyboarding run ${run.id}: ${STOPPED}. Still owed: ${pending.join(", ")}.\n\n${redraw}${artistNextMessage(run, doc, pending).text}`);
  return sid;
}

/// A fresh environment builder: a decided change waiting for its commit, or
/// the model itself.
export function freshEnvBuilder(run: Run): string {
  const old = run.env_session_id;
  const thread = threadsAwaitingCommit(run.id)[0];
  const job = thread
    ? `Issue thread ${thread.id} is decided and its change waits: call sbr_thread_get({ thread_id: "${thread.id}" }) and apply it exactly as its \`apply_instructions\` say, nothing else.`
    : `Call sbr_env_get({ run_id: "${run.id}" }) and build the environment model with sbr_env_upsert, then sbr_env_commit; then the character looks with sbr_look_upsert and sbr_look_commit.`;
  const sid = newSession(run, `Storyboard environment: ${run.title}`, run.model, `You are the environment builder of storyboarding run ${run.id}. You are not a reviewer. ${AUTONOMOUS_LINE}`);
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "environment_builder", progress_seq: 0 });
  run.env_session_id = sid;
  putRun(run);
  if (old) stopSession(old);
  orchestrateSend(sid, `Storyboarding run ${run.id}: ${STOPPED}. ${job}`);
  return sid;
}

/// A fresh findings reviewer for a finished review's triage. It judges the
/// drawings, so it runs on the reviewers' model, not the orchestrator's.
export function freshFindingsReviewer(run: Run, review: Review): string {
  const old = run.triage?.review_id === review.id ? run.triage.session_id : null;
  const sid = newSession(run, `Storyboard findings reviewer: ${run.title} · ${review.label}`, drawingModel(run) ?? run.model, briefPrompt(review.id, "findings_reviewer"));
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "findings_reviewer", progress_seq: 0 });
  const batches = run.triage?.review_id === review.id ? Number(run.triage.batches) || 0 : 0;
  run.triage = { review_id: review.id, session_id: sid, batch: [], batches, left: 0, ends: 0, given_up: false };
  putRun(run);
  if (old) stopSession(old);
  orchestrateSend(sid, `${briefPrompt(review.id, "findings_reviewer")} Set every entry of the batch it gives you, then end your turn. ${AUTONOMOUS_LINE}`);
  return sid;
}

/// A fresh orchestrator with the resume brief of where the run stands.
export function freshOrchestrator(run: Run, why: string): string {
  const old = run.session_id;
  const sid = newSession(
    run,
    `${run.mode === "write" ? "Storyboard writer" : "Storyboard review"}: ${run.title}`,
    run.model,
    systemPrompt(run, capsOf([...SESSION_TOOL_NAMES, ...ENV_TOOL_NAMES])),
  );
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "orchestrator" });
  run.session_id = sid;
  run.idle_ends = 0;
  run.stall_ends = 0;
  run.seq_at_last_end = Number(run.progress_seq) || 0;
  delete run.note_seq;
  run.updated_at = nowIso();
  putRun(run);
  if (old) stopSession(old);
  orchestrateSend(sid, resumeBrief(run, takeStock(run), run.status, "", "", [], `You take over as orchestrator: the one before you stopped (${why}). Storyboarding run ${run.id} (${run.title}) is in phase ${run.phase}.`));
  return sid;
}

function resumeReviewers(run: Run, review: Review, owed: Map<string, number[]>, actions: SessionAction[]): void {
  for (const [roleId, panes] of owed) {
    const role = review.roles[roleId];
    if (!role) continue;
    if (trySend(role.session_id, reviewerMessage(run, review, role, panes, false))) {
      actions.push({ role: roleId, session_id: role.session_id!, action: "resumed", review_id: review.id });
      continue;
    }
    // Its session is gone: a fresh session for the same role, on the panes it
    // owes. It is told nothing about any other reviewer's findings.
    const sid = newSession(
      run,
      `Storyboard reviewer · ${roleName(roleId)}: ${run.title} · ${review.label}`,
      role.model,
      briefPrompt(review.id, roleId),
    );
    putSessionIndex(sid, { run_id: run.id, review_id: review.id, role: role.role });
    role.session_id = sid;
    role.status = "queued";
    role.activity = clip(`${resumedText(lastResumeBy(run))} in a fresh session: ${panes.length} pane${panes.length === 1 ? "" : "s"} owed`, LIMITS.activityLine);
    putReview(review);
    trySend(sid, reviewerMessage(run, review, role, panes, true));
    actions.push({ role: roleId, session_id: sid, action: "replaced", review_id: review.id });
  }
}

function resumeArtist(run: Run, actions: SessionAction[]): void {
  if (run.mode !== "write" || !run.artist_model) return;
  const doc = getDrawing(run.id);
  const pending = artistPending(doc);
  if (!doc || !pending.length) return;
  const next = artistNextMessage(run, doc, pending);
  const intro = `Storyboarding run ${run.id}: ${resumerOf(run)} resumed this run. You still owe ${pending.join(", ")}.\n\n`;
  if (trySend(run.artist_session_id, intro + next.text)) {
    actions.push({ role: "artist", session_id: run.artist_session_id!, action: "resumed" });
    return;
  }
  const sid = newSession(run, `Storyboard artist: ${run.title}`, run.artist_model, artistPrompt(run));
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "artist" });
  run.artist_session_id = sid;
  putRun(run);
  trySend(sid, intro + next.text);
  actions.push({ role: "artist", session_id: sid, action: "replaced" });
}

function resumeFixDesk(run: Run, actions: SessionAction[]): void {
  const newest = [...listReviews(run)].reverse().find((r) => r.status === "done")?.id ?? null;
  for (const round of listRounds(run.id)) {
    if (round.status !== "working" && round.status !== "stalled") continue;
    const open = openTickets(round);
    if (!open.length) continue;
    if (overtaken(round, newest)) {
      for (const t of open) {
        t.status = "rejected";
        t.decided = { by: "the plugin", at: nowIso(), note: "never painted: a newer review has looked at the drawings since" };
      }
      round.current = null;
      round.status = "done";
      putRound(round);
      appendActivity(run.id, `${open.length} fix ticket${open.length === 1 ? "" : "s"} of ${round.review_label} never painted; the newest review's findings count instead`, "info");
      continue;
    }
    const current = round.tickets.find((t) => t.id === round.current && (t.status === "queued" || t.status === "briefed")) ?? open[0];
    const text = current.status === "briefed" ? fixDeskNudge(run, current) : ticketBrief(run, current);
    if (trySend(round.session_id, `Storyboarding run ${run.id}: ${resumerOf(run)} resumed this run.\n\n${text}`)) {
      current.status = "briefed";
      round.current = current.id;
      round.status = "working";
      putRound(round);
      actions.push({ role: "fix_desk", session_id: round.session_id!, action: "resumed", review_id: round.review_id });
      continue;
    }
    // Gone: a stalled round restarts in a fresh session (fixdesk.ts).
    round.status = "stalled";
    putRound(round);
    const review = listReviews(run).find((r) => r.id === round.review_id);
    if (!review) continue;
    const started = startFixDesk(run, review, false);
    if (started.round?.session_id && started.round.session_id !== round.session_id) {
      actions.push({ role: "fix_desk", session_id: started.round.session_id, action: "replaced", review_id: round.review_id });
    }
  }
}

function resumeEnvBuilder(run: Run, actions: SessionAction[]): void {
  if (run.phase !== "environment" || !run.env_session_id) return;
  const text =
    `Storyboarding run ${run.id}: ${resumerOf(run)} resumed this run. Carry on building the environment model: ` +
    `sbr_env_get({ run_id: "${run.id}" }), then sbr_env_upsert / sbr_env_commit.`;
  if (trySend(run.env_session_id, text)) {
    actions.push({ role: "environment_builder", session_id: run.env_session_id, action: "resumed" });
    return;
  }
  const sid = newSession(
    run,
    `Storyboard environment: ${run.title}`,
    run.model,
    `You are the environment builder of storyboarding run ${run.id}. Call sbr_env_get({ run_id: "${run.id}" }) ` +
      "and build the environment model with sbr_env_upsert / sbr_env_commit. You are not a reviewer.",
  );
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "environment_builder", progress_seq: 0 });
  run.env_session_id = sid;
  putRun(run);
  trySend(sid, text);
  actions.push({ role: "environment_builder", session_id: sid, action: "replaced" });
}

function resumeFindingsReviewer(run: Run, stock: Stock, actions: SessionAction[]): void {
  if (!stock.triage) return;
  const { review_id: reviewId, label } = stock.triage;
  const text =
    `Storyboarding run ${run.id}: ${resumerOf(run)} resumed this run. Carry on triaging ${label}: call ` +
    `sbr_brief({ review_id: "${reviewId}", role: "findings_reviewer" }) and finish the entries not triaged yet.`;
  let current: string | null = null;
  try {
    for (const { key, value } of storeList(SESSION_INDEX)) {
      if (value?.run_id === run.id && value?.role === "findings_reviewer") current = key;
    }
  } catch (_e) {
    // none known
  }
  if (trySend(current, text)) {
    actions.push({ role: "findings_reviewer", session_id: current!, action: "resumed", review_id: reviewId });
    return;
  }
  const sid = newSession(run, `Storyboard findings reviewer: ${run.title} · ${label}`, drawingModel(run) ?? run.model, briefPrompt(reviewId, "findings_reviewer"));
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "findings_reviewer", progress_seq: 0 });
  trySend(sid, text);
  actions.push({ role: "findings_reviewer", session_id: sid, action: "replaced", review_id: reviewId });
}

/// The orchestrator's session cannot be resumed: none, or the run failed
/// because it could not be created, started or resumed.
function orchestratorGone(run: Run, from: RunStatus): boolean {
  if (!run.session_id) return true;
  const err = str(run.error);
  return from === "failed" && /orchestrator/i.test(err) && /could not/i.test(err);
}

// ── The route ───────────────────────────────────────────────────────────────

export interface ResumeInput {
  id?: unknown;
  note?: unknown;
  model?: unknown;
  /// Allow this many more fix rounds, also for a run that closed with open
  /// findings (rounds.ts).
  more_rounds?: unknown;
  /// Try the next fix round on these panes only, then pause (rounds.ts).
  trial_panes?: unknown;
  /// Fix these panes only, then the last review and the close, with nobody
  /// waited for; and the same without any fix.
  only_panes?: unknown;
  finish?: unknown;
  /// With more_rounds: the reviewers agree on a target picture per pane before
  /// it is painted, and a scale reviewer joins the run (target.ts).
  targets?: unknown;
}

export const MORE_ROUNDS_MAX = 10;
const RESUME_FIELDS = ["id", "note", "model", "more_rounds", "trial_panes", "only_panes", "finish", "targets"];
/// Panes a trial may have, and a round on chosen panes.
export const TRIAL_MAX = 12;
export const ONLY_MAX = 40;

interface PreparedResume {
  run: Run;
  note: string;
  model: string | null;
  from: RunStatus;
  reason: string;
  freshOrchestrator: boolean;
  stock: Stock;
  rounds: number | null;
  trial: number[] | null;
  only: number[] | null;
  finish: boolean;
  targets: boolean;
}

/// Every check of a resume and what it starts from. With no half-done write
/// pending it only reads (assertResumable finishes one first).
function prepareResume(body: ResumeInput): PreparedResume {
  // A refusal or a preview writes nothing, not even a digest it had to build.
  return withoutDigestWrites(() => prepare(body));
}

function prepare(body: ResumeInput): PreparedResume {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("the body must be an object");
  for (const k of Object.keys(body)) {
    if (!RESUME_FIELDS.includes(k)) throw new Error(`unknown field ${k}; resume takes only: ${RESUME_FIELDS.join(", ")}`);
  }
  const run = requireRun(body.id);
  const more = body.more_rounds;
  if (more !== undefined && more !== null && !(Number.isInteger(more) && (more as number) >= 1 && (more as number) <= MORE_ROUNDS_MAX)) {
    throw new Error(`more_rounds must be a whole number from 1 to ${MORE_ROUNDS_MAX}`);
  }
  const rounds = (more as number | null | undefined) ?? null;
  if (rounds && !isAutonomous(run)) throw new Error(`run ${run.id} is not autonomous; more_rounds is for autonomous runs`);
  if (rounds && !listReviews(run).some((r) => r.kind === "full" && r.status === "done")) throw new Error(`run ${run.id} has not finished its first review; there is nothing to fix yet`);
  let trial: number[] | null = null;
  let only: number[] | null = null;
  if (body.only_panes !== undefined && body.only_panes !== null) {
    const list = body.only_panes;
    const count = Number(run.pane_count) || 0;
    if (!Array.isArray(list) || !list.length || list.length > ONLY_MAX || !list.every((p) => Number.isInteger(p) && p >= 0 && p < count)) throw new Error(`only_panes must be 1 to ${ONLY_MAX} pane indexes from 0 to ${count - 1}`);
    if (!rounds) throw new Error("only_panes needs more_rounds: 1, the one round on these panes");
    if (body.trial_panes !== undefined && body.trial_panes !== null) throw new Error("only_panes or trial_panes, not both: after a trial the run waits for its owner, after only_panes it finishes by itself");
    only = [...new Set(list as number[])].sort((a, b) => a - b);
  }
  if (body.finish !== undefined && body.finish !== null && typeof body.finish !== "boolean") throw new Error("finish must be true or false");
  const finish = body.finish === true;
  if (finish && !isAutonomous(run)) throw new Error(`run ${run.id} is not autonomous; finish is for autonomous runs`);
  if (finish && (rounds || (body.trial_panes !== undefined && body.trial_panes !== null))) throw new Error("finish makes no more fixes; leave out more_rounds and the panes");
  if (finish && !listReviews(run).some((r) => r.kind === "full" && r.status === "done")) throw new Error(`run ${run.id} has not finished its first review; there is nothing to close yet`);
  if (body.trial_panes !== undefined && body.trial_panes !== null) {
    const list = body.trial_panes;
    const count = Number(run.pane_count) || 0;
    if (!Array.isArray(list) || !list.length || list.length > TRIAL_MAX || !list.every((p) => Number.isInteger(p) && p >= 0 && p < count)) throw new Error(`trial_panes must be 1 to ${TRIAL_MAX} pane indexes from 0 to ${count - 1}`);
    if (!rounds && !run.extension) throw new Error("trial_panes needs more_rounds: it tries the next fix round on a few panes");
    trial = [...new Set(list as number[])].sort((a, b) => a - b);
  }
  if (body.targets !== undefined && body.targets !== null && typeof body.targets !== "boolean") throw new Error("targets must be true or false");
  const targets = body.targets === true;
  if (targets && !rounds) throw new Error("targets needs more_rounds: the target pictures are agreed on before a fix round paints");
  if (targets && !(Number(run.env_rev) > 0)) throw new Error(`run ${run.id} has no set plan; a target picture is drawn from one`);
  assertResumable(run, !!rounds);
  // Taken stock of as it will be: its last review is worked now.
  if (rounds) run.phase = "findings";
  if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
    throw new Error("note must be a string");
  }
  const note = str(body.note);
  if (note.length > RESUME_NOTE_MAX) {
    throw new Error(`note is ${note.length} characters, over the limit of ${RESUME_NOTE_MAX}`);
  }
  const wanted = str(body.model);
  const model = wanted ? chooseModel(wanted, safeModels(), "model") : null;

  const from = run.status;
  const reason = str(
    from === "failed"
      ? run.error
      : from === "needs-owner"
        ? run.owner_reason
        : from === "reviewing"
          ? `failed role(s): ${failedRoles(run).join(", ")}`
          : run.now,
  );
  return { run, note, model, from, reason, freshOrchestrator: !!model || orchestratorGone(run, from), stock: takeStock(run), rounds, trial, only, finish, targets };
}

/// What a confirm token of the resume is bound to (repairTools.ts): the run,
/// the review it works on and the stock taken.
function resumeState(p: PreparedResume): string {
  return JSON.stringify([p.run, currentReview(p.run, listReviews(p.run)), p.stock]);
}

export interface ResumePreview {
  from_status: RunStatus;
  to_status: RunStatus;
  reason: string;
  note: string;
  model: string | null;
  /// Fix rounds that would be allowed from here, and the only panes a trial
  /// would work before the run waits for its owner.
  more_rounds: number | null;
  trial_panes: number[] | null;
  only_panes?: number[];
  finish?: true;
  targets?: boolean;
  /// The sessions that would be sent what they still owe.
  sessions: { role: string; session_id: string | null; owes: string }[];
  stock: Stock;
  state: string;
}

/// What `resumeRun` would do with this body; every guard applies. Call it
/// only with no half-done write pending: then it writes nothing.
export function previewResume(body: ResumeInput): ResumePreview {
  return withoutDigestWrites(() => preview(body));
}

function preview(body: ResumeInput): ResumePreview {
  const p = prepareResume(body);
  const { run, stock, from } = p;
  const review = currentReview(run, listReviews(run));
  const reopens = !!review && (review.status === "running" || review.status === "batching" || (review.status === "cancelled" && from === "cancelled"));
  const sessions: ResumePreview["sessions"] = [];
  if (review && reopens && review.status !== "batching") {
    for (const [role, panes] of Object.entries(stock.owed)) {
      const sweep = stock.sweeps[role] ? ` and ${stock.sweeps[role]} sweep pane(s)` : "";
      sessions.push({ role, session_id: review.roles[role]?.session_id ?? null, owes: `${panes.length ? `panes ${panes.join(", ")}` : "its report"}${sweep}` });
    }
  }
  if (stock.artist && run.artist_model) sessions.push({ role: "artist", session_id: run.artist_session_id ?? null, owes: stock.artist.panes.join(", ") });
  for (const f of stock.fix_desk) {
    const round = listRounds(run.id).find((r) => r.review_id === f.review_id);
    sessions.push({ role: "fix_desk", session_id: round?.session_id ?? null, owes: `tickets ${f.tickets.join(", ")}` });
  }
  if (run.phase === "environment" && run.env_session_id) sessions.push({ role: "environment_builder", session_id: run.env_session_id, owes: "the environment model" });
  if (stock.triage) sessions.push({ role: "findings_reviewer", session_id: null, owes: `triage of ${stock.triage.untriaged.length} entries of ${stock.triage.label}` });
  sessions.push({ role: "orchestrator", session_id: p.freshOrchestrator ? null : run.session_id, owes: "the brief of where the run stands, with the note" });
  return {
    from_status: from,
    to_status: reopens || !INTAKE_PHASES.includes(run.phase) ? "reviewing" : "intake",
    reason: p.reason,
    note: p.note,
    model: p.model,
    more_rounds: p.rounds,
    trial_panes: p.trial,
    ...(p.only ? { only_panes: p.only } : {}),
    ...(p.finish ? { finish: true as const } : {}),
    ...(p.targets ? { targets: true } : {}),
    sessions,
    stock,
    state: resumeState(p),
  };
}

/// Pick a stopped run back up: `POST /resume` (the owner's), or `sbr_resume`
/// (repairTools.ts), whose `guard` sees the state and refuses a stale confirm
/// token before anything is written.
export function resumeRun(body: ResumeInput, by: string, guard?: (state: string) => void): { run: Run; stock: Stock; sessions: SessionAction[] } {
  const prepared = prepareResume(body);
  guard?.(resumeState(prepared));
  const { run, note, model, from, reason, freshOrchestrator, stock: stockBefore, rounds, trial, only, finish, targets } = prepared;

  // Status back by the phase; the reason moves into the history.
  const reopened = reopenReview(run, from, by);
  const reviewing =
    !!reopened ||
    listReviews(run).some((r) => r.status === "batching" || r.status === "running") ||
    !INTAKE_PHASES.includes(run.phase);
  const to: RunStatus = reviewing ? "reviewing" : "intake";
  const record: ResumeRecord = {
    at: nowIso(),
    from_status: from,
    to_status: to,
    note,
    model,
    by,
    ...(run.error ? { failed_reason: run.error } : {}),
    ...(run.owner_reason ? { owner_reason: run.owner_reason } : {}),
  };
  run.status = to;
  run.error = null;
  run.owner_reason = null;
  run.owner_pause = null;
  run.idle_ends = 0;
  run.stall_ends = 0;
  run.seq_at_last_end = Number(run.progress_seq) || 0;
  delete run.note_seq;
  run.resumes = [...(run.resumes ?? []), record].slice(-RESUMES_KEPT);
  run.approval_wait = null;
  run.replacements = null;
  if (isAutonomous(run)) {
    run.outcome = null;
    run.triage = null;
    const count = listReviews(run).length;
    if (count >= reviewBound(run)) run.review_base = count;
  }
  // More fix rounds (rounds.ts): the run is not on its way to its end any
  // more, and its last review is triaged and worked like any other.
  if (rounds) {
    const reviews = listReviews(run);
    run.phase = "findings";
    run.closing = null;
    run.plan_job = null;
    run.target_job = null;
    run.sign_job = null;
    run.object_job = null;
    delete run.object_round;
    run.extension = { rounds, changes: reviews.filter((r) => r.kind === "change" && r.status === "done").length, reviews: reviews.length, counts: [], routed: [], by, at: nowIso(), ...(targets ? { targets: true } : {}) };
    if (targets) retireArbiter(run.id);
    // Its reviews from here on have a scale and an objects reviewer.
    for (const role of targets ? (["scale", "objects"] as const) : []) {
      if (run.settings.roles.includes(role)) continue;
      run.settings.models = { ...run.settings.models, [role]: drawingModel(run) ?? run.model };
      run.settings.roles = REVIEWER_ROLES.filter((r) => r === role || run.settings.roles.includes(r));
    }
  }
  run.trial = trial ? { panes: trial, review_id: null } : only ? { panes: only, review_id: null, finish: true } : null;
  run.now = clip(`${resumedText(by)}${note ? `: ${note}` : ""}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `${resumedText(by)}${note ? `: ${note}` : ""}`, "info");
  resetSessionCounters(run);
  if (finish) startClosing(requireRun(run.id), "no more fixes are wanted");

  // The sessions that still owe work, each with only what it owes.
  const actions: SessionAction[] = [];
  try {
    if (reopened && reopened.review.status === "running") resumeReviewers(run, reopened.review, reopened.owed, actions);
    resumeArtist(requireRun(run.id), actions);
    resumeFixDesk(requireRun(run.id), actions);
    resumeEnvBuilder(requireRun(run.id), actions);
    // An autonomous run's triage goes on in fresh batches (autopilot.ts).
    if (!isAutonomous(run)) resumeFindingsReviewer(requireRun(run.id), stockBefore, actions);
  } catch (e) {
    const after = requireRun(run.id);
    failRun(after, `resume: a session could not be started: ${errMsg(e)}`);
    throw new Error(`the run was resumed but a session could not be started: ${errMsg(e)}`);
  }

  // The orchestrator: its own session, else a fresh one (on `model`).
  const fresh = requireRun(run.id);
  const stock = takeStock(fresh);
  const brief = resumeBrief(fresh, stock, from, reason, note, actions);
  if (!freshOrchestrator && trySend(fresh.session_id, brief)) {
    actions.push({ role: "orchestrator", session_id: fresh.session_id!, action: "resumed" });
  } else {
    const old = fresh.session_id;
    if (model) fresh.model = model;
    let sid: string;
    try {
      sid = newSession(
        fresh,
        `${fresh.mode === "write" ? "Storyboard writer" : "Storyboard review"}: ${fresh.title}`,
        fresh.model,
        systemPrompt(fresh, capsOf([...SESSION_TOOL_NAMES, ...ENV_TOOL_NAMES])),
      );
    } catch (e) {
      failRun(fresh, `resume: could not create the orchestrator session: ${errMsg(e)}`);
      throw new Error(`could not create the orchestrator session: ${errMsg(e)}`);
    }
    if (old) {
      try {
        orchestrateTerminate(old);
      } catch (_e) {
        // already stopped
      }
    }
    putSessionIndex(sid, { run_id: fresh.id, review_id: null, role: "orchestrator" });
    fresh.session_id = sid;
    fresh.updated_at = nowIso();
    putRun(fresh);
    appendActivity(fresh.id, `Resume: a fresh orchestrator session started (${fresh.model})`, "info");
    if (!trySend(sid, brief)) {
      failRun(fresh, "resume: the fresh orchestrator session could not be started");
      throw new Error("the fresh orchestrator session was created but could not be started");
    }
    actions.push({ role: "orchestrator", session_id: sid, action: "replaced" });
  }

  // One message to every other session that owes an answer in the room, or
  // was not sent something while the run was stopped (wake.ts).
  wakeAfterPause(requireRun(run.id), actions.map((a) => a.session_id));

  // A role that settled on resume may finish the review; a batch window that
  // reopened closes now.
  const last = requireRun(run.id);
  if (reopened?.review.status === "running") finishReviewIfDone(last, reopened.review);
  tick(requireRun(run.id));
  return { run: requireRun(run.id), stock, sessions: actions };
}
