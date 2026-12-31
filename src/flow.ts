// The flow engine (PLAN.md, Reviews and Changes): reviews and their rounds,
// the batching window, superseding, the findings ledger, the round cap and the
// closing rules. The pure rules live in `rules.ts`; this module reads and
// writes the documents and talks to the orchestrator session.
//
// There is no timer inside a wasm plugin, so the batch window is a DEADLINE
// on the review document: `tick` compares it with the clock and is called from
// every MCP tool call, every page route and the `session.agent.ended` hook.
// A deadline that passed while nothing happened is therefore acted on by the
// next thing that happens, whatever that is.

import { REVIEWER_ROLES, drawingModel } from "./types";
import { changesDone, coreApproved, isLastLook, laterChanges, laterPanes, noteSeen, rolesFor, staged, stageFor } from "./core";
import { computedFindings, geoForReview } from "./geo";
import { orchestrateSend, orchestrateTerminate } from "./host";
import { noteRun, onDemand, unlocked } from "./lock";
import { changeMessage, findingsReviewerMessage, reviewDoneMessage, spawnMessage } from "./prompt";
import {
  type EnvScope,
  allPanes,
  closingReasons,
  computeScope,
  fingerprint,
  matchLedger,
  openCount,
  reconcile,
  reviewLabel,
  rolesFinished,
  rolesWithResult,
  scopesOverlap,
  unionScope,
} from "./rules";
import {
  type Op,
  batchDigests,
  commitWrites,
  findingByRk,
  findingOps,
  findingRows,
  findingsLite,
  getLedgerEntry,
  ledgerEntryPut,
  ledgerLite,
  repairIntents,
  reservationKey,
  reserveLedgerRow,
  resolveUid,
  saveLedgerEntry,
} from "./records";
import { isFrozen } from "./legacy";
import { takeFreshPanes } from "./objects";
import {
  REVIEWS,
  RUNS,
  reviewKey,
  appendActivity,
  clip,
  getEnv,
  getLedger,
  getPanes,
  getReview,
  getRun,
  isStorageError,
  listReviews,
  nowIso,
  putChange,
  putReview,
  putRun,
} from "./store";
import {
  type Change,
  type Finding,
  type LedgerEntry,
  type LedgerStatus,
  type Review,
  type ReviewKind,
  type ReviewerRole,
  type RoleState,
  type Run,
  type Severity,
  LIMITS,
  isAutonomous,
  isLedgerSettled,
  isLive,
} from "./types";
import { artistBusy } from "./writeTools";
import { seenPanes, signedPanes } from "./signoff";
import { advance, finishRun, holdsBatch, reviewBound, startClosing } from "./autopilot";
import { capReason, unchangedSince } from "./rounds";
import { clearRoom, clearRoomFrom, requestLedgerStatus, roomSystemPost, wakeAfterPause } from "./room";

// ── Ids and small helpers ───────────────────────────────────────────────────

/// A short unique id with a kind prefix (`rv`, `ch`, `fd`).
export function newId(prefix: string): string {
  const rand = Math.floor(Math.random() * 0x100000000)
    .toString(36)
    .padStart(7, "0");
  return `${prefix}${Date.now().toString(36)}${rand}`;
}

export function nowMs(): number {
  return Date.now();
}

function touchRun(run: Run): void {
  run.updated_at = nowIso();
  putRun(run);
}

/// Tell the orchestrator something. A missing or dead session is not an
/// error: the page and the activity log still show what happened.
function tell(run: Run, text: string): boolean {
  if (!run.session_id) return false;
  try {
    orchestrateSend(run.session_id, text);
    return true;
  } catch (_e) {
    return false;
  }
}

/// Count an accepted tool call from the orchestrator, so the watchdog can
/// tell a working turn from a silent one.
export function bumpRunProgress(run: Run): void {
  run.progress_seq = (Number(run.progress_seq) || 0) + 1;
  run.idle_ends = 0;
}

export function bumpRoleProgress(role: RoleState): void {
  role.progress_seq = (Number(role.progress_seq) || 0) + 1;
  role.idle_ends = 0;
}

// ── Reviews ─────────────────────────────────────────────────────────────────

/// The review that is batching or running (there is at most one), else the
/// newest review, else null.
export function activeReview(run: Run): Review | null {
  const reviews = listReviews(run);
  const live = reviews.find((r) => r.status === "batching" || r.status === "running");
  return live ?? (reviews.length ? reviews[reviews.length - 1] : null);
}

export function freshRoleState(run: Run, role: ReviewerRole, scope: number[]): RoleState {
  const panes: Record<string, string> = {};
  const inScope = new Set(scope);
  for (let i = 0; i < run.pane_count; i++) panes[String(i)] = inScope.has(i) ? "pending" : "n/a";
  return {
    role,
    model: run.settings.models[role] ?? run.model,
    session_id: null,
    status: "queued",
    current_pane: null,
    activity: "Queued",
    panes: panes as RoleState["panes"],
    findings: 0,
    reports: 0,
    progress_seq: 0,
    seq_at_last_end: 0,
    idle_ends: 0,
    briefed_at: null,
    finished_at: null,
  };
}

/// Create a review document and record it on the run. `deadline` is null for
/// the full and final reviews (they start at once) and the batch window's end
/// for a change review.
export function createReview(
  run: Run,
  kind: ReviewKind,
  scope: number[],
  changeIds: string[],
  deadline: number | null,
  stage?: "rest" | "objects",
): Review {
  const reviews = listReviews(run);
  if (reviews.length >= LIMITS.reviews) {
    throw new Error(`run ${run.id} already has ${reviews.length} reviews, the limit for one run`);
  }
  // THE HARD BOUND of an autonomous run: past `reviewBound` it is closing
  // (autopilot.ts), which takes one waiting change review and one last review.
  if (isAutonomous(run) && reviews.length >= reviewBound(run) + 2) {
    throw new Error(`run ${run.id} already has ${reviews.length} reviews, the most an autonomous run with this round cap may have`);
  }
  // A run that is given more rounds with target pictures (1.16.0) takes the
  // reviewers that came after it was started: its next review has them.
  if (run.extension?.targets) {
    const add = (["scale", "emotion", "objects"] as const).filter((r) => !run.settings.roles.includes(r));
    if (add.length) {
      const on = new Set<string>([...run.settings.roles, ...add]);
      run.settings.roles = REVIEWER_ROLES.filter((r) => on.has(r));
      for (const r of add) run.settings.models = { ...run.settings.models, [r]: drawingModel(run) ?? run.model };
      putRun(run);
    }
  }
  const round = kind === "change" ? reviews.filter((r) => r.kind === "change").length + 1 : 0;
  const review: Review = {
    id: newId("rv"),
    run_id: run.id,
    kind,
    label: reviewLabel(kind, round),
    scope: [...scope],
    change_ids: [...changeIds],
    status: deadline === null ? "running" : "batching",
    sb_rev: 0,
    env_rev: 0,
    batch_deadline: deadline,
    round,
    roles: {},
    tally: { fixed: 0, still: 0, new: 0 },
    superseded_by: null,
    created_at: nowIso(),
    started_at: null,
    finished_at: null,
    ...(stage ? { stage, label: `${reviewLabel(kind, round)} · ${stage === "rest" ? "the other reviewers" : "objects against their sheets"}` } : {}),
  };
  // A batching review has no frozen revisions and no role state yet: the
  // scope can still widen, so the per-role pane lists would be wrong.
  if (deadline === null) freezeAndStaff(run, review);
  putReview(review);
  run.review_ids = [...(run.review_ids ?? []), review.id];
  run.active_review_id = review.id;
  touchRun(run);
  // A review that starts at once (the full and final reviews) gets its
  // computed findings here, before any reviewer is briefed.
  if (deadline === null) recordComputedFindings(run, review);
  return review;
}

/// Freeze the revisions the review runs against and build its per-role state
/// (PLAN.md: "freezes the storyboard and environment revisions").
function freezeAndStaff(run: Run, review: Review): void {
  review.examples = true;
  review.sb_rev = run.sb_rev;
  review.env_rev = run.env_rev;
  if (isAutonomous(run)) review.looks_rev = Number(run.looks_rev) || 0;
  review.roles = {};
  if (review.stage !== "rest" && review.stage !== "objects") {
    const stage = stageFor(run, review.kind);
    if (stage) review.stage = stage;
    // A new round: what was said in the last one is noise by now.
    clearRoomFrom(run, false);
  }
  // Who signed off a new image has looked at it, next to the same panes: not again.
  const signed = review.kind === "change" && review.stage !== "objects" ? signedPanes(run, review.scope) : {};
  for (const role of rolesFor(run, review.stage)) {
    const state = freshRoleState(run, role, review.scope);
    const mine = review.kind === "change" && review.stage !== "objects" ? [...new Set([...(signed[role] ?? []), ...seenPanes(run, review, role)])].sort((a, b) => a - b) : [];
    if (mine.length) {
      state.signed = mine;
      for (const p of mine) state.panes[String(p)] = "clear";
      if (mine.length === review.scope.length) Object.assign(state, { status: "clear", reports: 1, finished_at: nowIso(), activity: "Has seen all of these as they are now" });
    }
    review.roles[role] = state;
  }
  review.status = "running";
  review.started_at = nowIso();
  review.batch_deadline = null;
}

/// The batch window closed: freeze, staff and ask the orchestrator to spawn
/// one fresh reviewer session per role.
export function startReview(run: Run, review: Review): Review {
  if (review.status !== "batching") return review;
  freezeAndStaff(run, review);
  putReview(review);
  run.status = "reviewing";
  // A batch window only exists because a change was recorded, which is what
  // picks a run back up from `needs-owner`: its reason must not linger.
  run.owner_reason = null;
  run.owner_pause = null;
  run.phase = "review";
  run.active_review_id = review.id;
  run.now = clip(
    `${review.label}: ${review.scope.length} pane${review.scope.length === 1 ? "" : "s"}, ${
      Object.keys(review.roles).length
    } reviewers`,
    LIMITS.activityLine,
  );
  touchRun(run);
  appendActivity(run.id, `${review.label} started on ${review.scope.length} panes`, "info");
  recordComputedFindings(run, review);
  tell(run, spawnMessage(run, review));
  return review;
}

/// A new change touches panes a running review is still checking: that review
/// is superseded, its sessions are told to stop, and its scope joins the new
/// batch (PLAN.md, Superseding).
export function supersede(run: Run, review: Review, bySupersedingId: string): void {
  review.status = "superseded";
  review.superseded_by = bySupersedingId;
  review.finished_at = nowIso();
  for (const role of Object.values(review.roles)) {
    if (role.status === "queued" || role.status === "live") {
      role.status = "stopped";
      role.activity = "Stopped: the change it was checking moved on";
      role.current_pane = null;
      role.finished_at = nowIso();
      if (role.session_id) {
        try {
          orchestrateTerminate(role.session_id);
        } catch (_e) {
          // the session already ended
        }
      }
    }
  }
  putReview(review);
  appendActivity(run.id, `${review.label} superseded by a new change`, "info");
  if (isAutonomous(run)) tell(run, `Storyboarding run ${run.id}: ${review.label} (${review.id}) was replaced by the next change review (${bySupersedingId}), because something it was checking changed. The plugin stopped its reviewers; do not resume or replace them. What they filed stays, and what they looked at counts. The next review is announced to you when it starts. End your turn.`);
}

// ── Findings and the ledger ─────────────────────────────────────────────────

export interface FindingInput {
  role: ReviewerRole;
  pane: number;
  severity: Severity;
  message: string;
  evidence?: string;
  fix?: string;
  box?: [number, number, number, number] | null;
  map_pin?: [number, number] | null;
  object_id?: string | null;
  wall_id?: string | null;
  computed?: boolean;
  /// Reported by the owner (ask.ts): no reviewer's work, and no session of the
  /// run is its originator.
  owner?: boolean;
  /// Filed by the plugin for a story decision that changes a pane (story.ts): no
  /// reviewer's work either, but any session may settle it the usual way.
  decision?: boolean;
  /// The geometry engine's stable id for the fact behind a computed finding,
  /// so one fact is recorded once per review.
  computed_id?: string | null;
  ledger_id?: string | null;
  /// Issue sweep: the ledger id of the finding whose sweep found this one.
  sweep_of?: string | null;
  sweep_of_uid?: string | null;
}

/// The operation that writes a review (part of an intent).
export function reviewPut(review: Review): Op {
  return { op: "put", c: REVIEWS, k: reviewKey(review.run_id, review.id), d: review };
}

/// Record a finding: write it and open or reopen its ledger entry. In a
/// change or final review the finding is `still` when it matches an entry the
/// ledger already holds and `new` otherwise.
///
/// Storage (records.ts): a NEW entry's uid and display id are reserved first,
/// by one index write keyed by (review, role, fingerprint); then the finding,
/// its index row, the entry and whatever `extra` adds (a sweep item) are
/// written as ONE intent. A retry of the same finding in the same review
/// returns the finding already recorded: no second row, no new id.
export function recordFinding(
  run: Run,
  review: Review,
  input: FindingInput,
  extra?: (finding: Finding) => Op[],
): Finding {
  // A write an earlier call left half-done is finished first, so the retry
  // below sees it.
  repairIntents(run.id);
  const fp = fingerprint(input.role, input.pane, input.message);
  const rk = reservationKey(review.id, input.role, fp, input.computed_id ?? null);
  const prior = findingByRk(run.id, review.id, rk);
  if (prior) return prior;

  const count = findingRows(run.id, review.id).length;
  if (count >= LIMITS.findings) {
    throw new Error(
      `review ${review.id} already holds ${count} findings, the limit for one review; ` +
        "report the rest after this one is triaged",
    );
  }
  const known = matchLedger(ledgerLite(run.id), {
    role: input.role,
    pane: input.pane,
    message: input.message,
    ledger_id: input.ledger_id ?? null,
  });
  // The digest finds the entry; its record is what is changed.
  const existing = known ? getLedgerEntry(run.id, known.id) : null;
  if (input.ledger_id && !existing) {
    throw new Error(
      `ledger_id '${input.ledger_id}' is not in this run's ledger; leave it out and the plugin ` +
        "matches the finding itself, or name an id from your brief",
    );
  }

  const ts = nowIso();
  let entry: LedgerEntry;
  let kind: "new" | "still" | null = null;
  let withdrawn: string | null = null;
  if (existing) {
    entry = existing;
    kind = review.kind === "full" ? null : "still";
    // A WAIVED entry is the owner's decision and a session cannot undo it
    // (PLAN.md, Flow Rules): the finding is recorded against the entry, but
    // the entry stays waived and settled.
    if (existing.status === "waived") {
      existing.last_review = review.id;
      existing.updated_at = ts;
    } else {
      // A finding that comes back after it was called fixed is a regression;
      // two of those pause the run for the owner.
      if (existing.status === "fixed" || existing.status === "resolved-by-evidence") {
        existing.regressions = (Number(existing.regressions) || 0) + 1;
      }
      // A needs-decision entry stays the owner's (or its originator's) to
      // settle: a finding filed against it does not reopen it.
      if (existing.status !== "needs-decision") existing.status = "open";
      // Found again: a resolution proposed before is stale.
      if (existing.pending_resolution && !input.computed) {
        withdrawn = existing.pending_resolution.id;
        existing.pending_resolution = null;
      }
      existing.severity = input.severity;
      existing.message = clip(input.message, LIMITS.message);
      existing.last_review = review.id;
      existing.found_review = review.id;
      existing.updated_at = ts;
    }
    if (!existing.uid) existing.uid = resolveUid(run.id, existing.id) ?? undefined;
  } else {
    // ALLOCATE FIRST: one index write reserves the uid and the display id.
    const { row } = reserveLedgerRow(run.id, rk);
    kind = review.kind === "full" ? null : "new";
    entry = {
      id: row.id,
      uid: row.uid,
      status: "open",
      role: input.role,
      pane: input.pane,
      severity: input.severity,
      message: clip(input.message, LIMITS.message),
      fingerprint: fp,
      first_review: review.id,
      last_review: review.id,
      found_review: review.id,
      regressions: 0,
      waiver: null,
      note: "",
      updated_at: ts,
      provenance: input.owner ? "owner" : input.computed ? "computed" : "reviewer",
      // A computed entry has NO originator session until its reviewer
      // confirms it in sbr_report (confirmComputed): it routes to the owner
      // meanwhile. Never assigned by role name.
      originator: {
        role: input.role,
        session_id: input.computed || input.owner || input.decision ? null : (review.roles[input.role]?.session_id ?? null),
        review_id: review.id,
      },
      pending_resolution: null,
      settled: null,
    };
  }
  const lid = entry.id;

  const finding: Finding = {
    id: newId("fd"),
    ledger_id: lid,
    ...(entry.uid ? { ledger_uid: entry.uid } : {}),
    role: input.role,
    pane: input.pane,
    box: input.box ?? null,
    map_pin: input.map_pin ?? null,
    object_id: input.object_id ?? null,
    wall_id: input.wall_id ?? null,
    severity: input.severity,
    message: clip(input.message, LIMITS.message),
    evidence: clip(input.evidence ?? "", LIMITS.evidence),
    fix: clip(input.fix ?? "", LIMITS.fix),
    computed: input.computed === true,
    computed_id: input.computed_id ?? null,
    ...(input.sweep_of ? { sweep_of: input.sweep_of } : {}),
    ...(input.sweep_of_uid ? { sweep_of_uid: input.sweep_of_uid } : {}),
    kind,
    created_at: ts,
  };

  const ops: Op[] = [...findingOps(run.id, review.id, finding, rk), ledgerEntryPut(run.id, entry)];
  if (extra) ops.push(...extra(finding));
  const role = review.roles[input.role];
  if (role && !input.owner && !input.decision) {
    role.findings = (Number(role.findings) || 0) + 1;
    // A COMPUTED finding is not a pane RESULT: the engine records it before
    // the reviewer has looked at the pane, and a pane that already had a
    // result would let the role finish without checking it (`settleRole`).
    if (!finding.computed) role.panes[String(input.pane)] = "finding";
  }
  if (kind === "new") review.tally.new = (Number(review.tally.new) || 0) + 1;
  // The review's and the run's counts are part of the same write: a call
  // killed half-way leaves an intent that finishes all of it.
  run.open_findings = openCount([...ledgerLite(run.id).filter((e) => e.uid !== entry.uid), entry]);
  run.now = clip(`${input.severity} on pane ${input.pane}: ${input.message}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  ops.push(reviewPut(review), { op: "put", c: RUNS, k: run.id, d: run });
  commitWrites(run.id, `finding ${lid}`, ops);
  if (withdrawn) {
    roomSystemPost(run, lid, `${review.label} found ${lid} again, so the pending resolution ${withdrawn} is withdrawn.`);
  }

  appendActivity(
    run.id,
    `${input.severity} · pane ${input.pane} · ${input.role}${kind ? ` (${kind})` : ""}: ${input.message}`,
    "finding",
  );
  return finding;
}

/// A reviewer confirms computed findings of its own role in `sbr_report`
/// (`confirmed`: ledger ids, uids or aliases). Each confirmed entry gets that
/// reviewer's session as its originator and `confirmed_by`, so a later
/// resolution is asked of THAT session. Only the role that owns the entry,
/// and only its own session, can confirm; never assigned by role name alone.
export function confirmComputed(
  run: Run,
  review: Review,
  role: string,
  sid: string,
  refs: string[],
): { confirmed: string[]; refused: { ref: string; why: string }[] } {
  const confirmed: string[] = [];
  const refused: { ref: string; why: string }[] = [];
  const state = review.roles[role];
  if (!state || !sid || state.session_id !== sid) {
    return { confirmed, refused: refs.map((ref) => ({ ref, why: `this session is not ${review.label}'s ${role} reviewer` })) };
  }
  const entries = ledgerLite(run.id);
  const mine = findingsLite(run.id, review.id).filter((f) => f.computed && f.computed_id);
  const changed: LedgerEntry[] = [];
  for (const ref of refs) {
    // A ledger id (or uid, or alias), or the engine's id of the check (what
    // the brief's geo block shows before the ledger is shown).
    const byCheck = mine.find((f) => f.computed_id === ref);
    const hit = matchLedger(entries, { role, pane: 0, message: "", ledger_id: byCheck ? (byCheck.ledger_uid ?? byCheck.ledger_id) : ref });
    const e = hit ? (changed.find((c) => c.id === hit.id) ?? getLedgerEntry(run.id, hit.id)) : null;
    if (!e) {
      refused.push({ ref, why: "not in this run's ledger" });
      continue;
    }
    if (e.provenance !== "computed") {
      refused.push({ ref, why: `${e.id} is not a computed finding; it already has its originator` });
      continue;
    }
    if (e.role !== role) {
      refused.push({ ref, why: `${e.id} is the ${e.role} reviewer's to confirm, not yours` });
      continue;
    }
    if (e.originator?.session_id) {
      if (e.originator.session_id !== sid) refused.push({ ref, why: `${e.id} was already confirmed by another session` });
      else confirmed.push(e.id);
      continue;
    }
    const at = nowIso();
    e.originator = { role, session_id: sid, review_id: e.originator?.review_id ?? e.first_review };
    e.confirmed_by = { session_id: sid, role, review_id: review.id, at };
    e.updated_at = at;
    changed.push(e);
    confirmed.push(e.id);
  }
  if (confirmed.length) {
    batchDigests(() => changed.forEach((e) => saveLedgerEntry(run.id, e)));
    appendActivity(run.id, clip(`${role} confirmed computed ${confirmed.join(", ")}`, LIMITS.activityLine), "info");
  }
  return { confirmed, refused };
}

/// Run the geometry engine on the revisions a review froze and record every
/// problem it finds as a COMPUTED finding (PLAN.md, Geometry Engine). Called
/// when a review starts and on every environment commit.
///
/// IDEMPOTENT: a fact already recorded in this review is skipped by its
/// `computed_id`, so running it again never opens a second ledger id for the
/// same computed fact.
export function recordComputedFindings(run: Run, review: Review): Finding[] {
  if (review.status !== "running") return [];
  const out = geoForReview(run, review);
  const have = new Set(
    findingsLite(run.id, review.id)
      .map((f) => f.computed_id)
      .filter((id): id is string => !!id),
  );
  const written: Finding[] = [];
  // A computed fact somebody LOOKED at and found to be no problem says the same
  // thing again in every review (1.21.0): word for word the same (it names the
  // distance, the lens and the shot size), it is not opened again.
  const settled = new Set(
    ledgerLite(run.id)
      .filter((e) => e.provenance === "computed" && e.status === "resolved-by-evidence")
      .map((e) => `${e.role}:${e.pane}:${e.message}`),
  );
  for (const input of computedFindings(out, Object.keys(review.roles))) {
    if (have.has(input.computed_id)) continue;
    if (settled.has(`${input.role}:${input.pane}:${clip(input.message, LIMITS.message)}`)) continue;
    have.add(input.computed_id);
    try {
      written.push(recordFinding(run, review, input));
    } catch (e) {
      // A storage failure is loud (the run pauses for the owner).
      if (isStorageError(e)) throw e;
      // The findings limit for one review: the rest wait for the next round
      // rather than failing the call that started the review.
      break;
    }
  }
  if (written.length) {
    appendActivity(
      run.id,
      `Geometry engine: ${written.length} computed finding${written.length === 1 ? "" : "s"} in ` +
        `${review.label} (environment r${review.env_rev})`,
      "finding",
    );
  }
  return written;
}


/// Write a ledger entry's status. RAW: the one caller is the agreement gate
/// (`requestLedgerStatus`, room.ts), which decides whether a status may be
/// applied now (the owner, the originator's agreement, an escalation to
/// needs-decision) or only proposed. Never call it from anywhere else.
export function writeLedgerStatus(
  run: Run,
  id: string,
  status: LedgerStatus,
  by: string,
  note: string,
): LedgerEntry {
  const entry = getLedgerEntry(run.id, id);
  if (!entry) {
    const ids = ledgerLite(run.id).map((e) => e.id);
    throw new Error(
      `ledger_id '${id}' is not in run ${run.id}'s ledger; ids: ${ids.slice(0, 20).join(", ") || "none"}`,
    );
  }
  if (entry.status === "waived" && status !== "waived") {
    throw new Error(`${id} was waived by the owner; only the owner can change that`);
  }
  entry.status = status;
  entry.note = clip(note, LIMITS.note);
  entry.updated_at = nowIso();
  saveLedgerEntry(run.id, entry);
  run.open_findings = openCount(ledgerLite(run.id));
  touchRun(run);
  appendActivity(run.id, `${id} → ${status} (${by})${note ? `: ${note}` : ""}`, "info");
  return entry;
}

/// Waive a MINOR finding. Only the user may waive, and only a MINOR
/// (PLAN.md, Closing). Not an MCP tool: the page's POST waive route.
export function waiveLedgerEntry(run: Run, id: string, by: string, note: string): LedgerEntry {
  const entry = getLedgerEntry(run.id, id);
  if (!entry) throw new Error(`ledger_id '${id}' is not in run ${run.id}'s ledger`);
  if (entry.severity !== "MINOR") {
    throw new Error(
      `${id} is a ${entry.severity}; only a MINOR finding can be waived. Fix it, or have the ` +
        "findings reviewer resolve it by evidence.",
    );
  }
  entry.status = "waived";
  entry.waiver = { by, at: nowIso(), note: clip(note, LIMITS.note) };
  entry.note = clip(note, LIMITS.note);
  entry.updated_at = nowIso();
  saveLedgerEntry(run.id, entry);
  run.open_findings = openCount(ledgerLite(run.id));
  touchRun(run);
  appendActivity(run.id, `${id} waived by ${by}${note ? `: ${note}` : ""}`, "info");
  return entry;
}

// ── Role and review completion ──────────────────────────────────────────────

/// A role is finished when every pane in scope has a result AND it has sent
/// its report at least once. Its status is then derived, never set by the
/// agent: `findings` when it reported any, else `clear`. It is derived AGAIN
/// on every later call, because a reviewer may file a finding after its first
/// report — that is when the ledger is shown to it (PLAN.md, Flow Rules) — and
/// a role that has just reported one must not still read `clear`.
export function settleRole(review: Review, role: RoleState): void {
  if (role.status === "failed" || role.status === "stopped") return;
  // Only the panes in scope decide it: a pane outside the scope is never this
  // review's work, whatever state an older plugin left on it. A role that has
  // already finished (the watchdog may finish one at its turn end with panes
  // unchecked, `finishWithReport`) is only re-derived.
  const finished = role.status === "clear" || role.status === "findings";
  // A role that still owes issue-sweep panes is not finished, even after its
  // report: a finding filed after it opens a sweep that holds the review open
  // again until it is answered (or the watchdog fails the role).
  if ((Number(role.sweep_owed) || 0) > 0) {
    if (finished) {
      role.status = "live";
      role.finished_at = null;
    }
    return;
  }
  if (!finished && (panesWithoutResult(review, role).length || role.reports < 1)) return;
  role.status = role.findings > 0 ? "findings" : "clear";
  role.current_pane = null;
  role.finished_at = role.finished_at ?? nowIso();
  role.activity =
    role.findings > 0
      ? `Reported ${role.findings} finding${role.findings === 1 ? "" : "s"}`
      : review.kind === "full"
        ? "Clear on all panes"
        : "Clear on the panes in scope";
}

/// The panes in the review's scope this role has not given a result yet.
export function panesWithoutResult(review: Review, role: RoleState): number[] {
  return review.scope.filter((i) => {
    const st = role.panes[String(i)];
    return st === undefined || st === "pending" || st === "checking";
  });
}

/// The role's session has ended its turn, so it is not looking at anything
/// now. A pane outside the scope goes back to `n/a` (the released plugin let
/// an image read mark one `checking`, which held the role open for good), a
/// pane in scope still `checking` goes back to `pending` (started, never
/// given a result), and the role has no current pane.
export function releaseChecking(review: Review, role: RoleState): void {
  const scope = new Set(review.scope);
  for (const [key, st] of Object.entries(role.panes)) {
    if (!scope.has(Number(key))) {
      if (st !== "n/a") role.panes[key] = "n/a";
    } else if (st === "checking") {
      role.panes[key] = "pending";
    }
  }
  role.current_pane = null;
}

/// A role whose session has ended its turn AFTER filing its report finishes
/// with what it reported. Panes in scope it left without a result stay
/// `pending`, and `finishReviewIfDone` never calls an entry on one of those
/// panes fixed on this role's word (`reconcile`, `unchecked`).
export function finishWithReport(review: Review, role: RoleState): number[] {
  const missing = panesWithoutResult(review, role);
  role.status = role.findings > 0 ? "findings" : "clear";
  role.current_pane = null;
  role.finished_at = nowIso();
  role.activity = clip(
    (role.findings > 0
      ? `Reported ${role.findings} finding${role.findings === 1 ? "" : "s"}`
      : "Reported no findings") +
      (missing.length ? `; ended its turn with ${missing.length} pane${missing.length === 1 ? "" : "s"} unchecked` : ""),
    LIMITS.activityLine,
  );
  return missing;
}
/// Mark a role failed (the watchdog gave up on it). Its result is not trusted,
/// so its ledger entries are never called fixed by this review.
export function failRole(run: Run, review: Review, role: RoleState, why: string): void {
  role.status = "failed";
  role.current_pane = null;
  role.finished_at = nowIso();
  role.activity = clip(`Failed: ${why}`, LIMITS.activityLine);
  putReview(review);
  appendActivity(run.id, `${role.role} failed in ${review.label}: ${why}`, "failed");
}

/// Finish the review when every role has: reconcile against the ledger, write
/// the tally, then apply the round cap and the closing rules.
export function finishReviewIfDone(run: Run, review: Review): boolean {
  if (review.status !== "running") return false;
  const roles = Object.values(review.roles);
  if (!rolesFinished(roles)) return false;

  const entries = ledgerLite(run.id);
  const found = findingsLite(run.id, review.id).map((f) => f.ledger_id);
  const done = rolesWithResult(roles);
  // Panes a finished role never gave a result (it ended its turn after its
  // report, `finishWithReport`): its word proves nothing about those.
  const unchecked: Record<string, number[]> = {};
  for (const r of roles) {
    if (!done.includes(r.role)) continue;
    // Nor a pane it signed off before and did not look at again.
    const missing = [...panesWithoutResult(review, r), ...(r.signed ?? [])];
    if (missing.length) unchecked[r.role] = missing;
  }

  if (review.kind !== "full") {
    const { fixed: unseen, still } = reconcile({
      entries,
      found,
      scope: review.scope,
      rolesDone: done,
      unchecked,
      reviewId: review.id,
    });
    // A change review that no longer finds an entry does NOT fix it: it
    // proposes `fixed` to the entry's originator, who alone (or the owner)
    // can agree (room.ts, requestLedgerStatus).
    // The last review of a closing run is reported, not worked: what it no
    // longer saw is said in the report, and nobody is asked again.
    const last = isLastLook(run, review.id);
    // Not filed again on a pane where nothing changed is no sign of a fix.
    const rows = new Map(entries.map((e) => [e.id, e]));
    const same = unchangedSince(run, review);
    const fixed = last ? unseen : unseen.filter((id) => !same(rows.get(id)!));
    if (unseen.length > fixed.length) {
      const n = unseen.length - fixed.length;
      appendActivity(run.id, `${review.label}: ${n} finding${n === 1 ? "" : "s"} not filed again on panes where nothing changed; ${n === 1 ? "it stays" : "they stay"} open`, "info");
    }
    if (!last) batchDigests(() => {
      for (const id of fixed) {
        const e = getLedgerEntry(run.id, id);
        if (!e || isLedgerSettled(e.status)) continue;
        e.last_review = review.id;
        e.updated_at = nowIso();
        saveLedgerEntry(run.id, e);
      }
    });
    review.tally = { fixed: fixed.length, still: still.length, new: Number(review.tally.new) || 0 };
    for (const id of last ? [] : fixed) {
      const e = getLedgerEntry(run.id, id);
      if (!e || isLedgerSettled(e.status) || e.pending_resolution) continue;
      try {
        requestLedgerStatus(
          run,
          id,
          "fixed",
          { kind: "plugin", role: "change_review", via: review.label },
          `${review.label}: the ${e.role} reviewer checked pane ${e.pane} and did not find it again`,
        );
      } catch (_e) {
        // the entry stays open
      }
    }
  } else {
    review.tally = { fixed: 0, still: 0, new: Number(review.tally.new) || 0 };
  }

  review.status = "done";
  review.finished_at = nowIso();
  putReview(review);
  noteSeen(run, review);

  const after = ledgerLite(run.id);
  run.open_findings = openCount(after);
  const findingCount = findingRows(run.id, review.id).length;
  const failed = roles.filter((r) => r.status === "failed").map((r) => r.role);

  appendActivity(
    run.id,
    `${review.label} done: ${findingCount} finding${findingCount === 1 ? "" : "s"}` +
      (review.kind === "full"
        ? ""
        : `, ${review.tally.fixed} fixed / ${review.tally.still} still / ${review.tally.new} new`) +
      (failed.length ? `, ${failed.join(", ")} failed` : ""),
    findingCount ? "finding" : "done",
  );

  // The round cap and a twice-regressed entry pause the run for the owner.
  const pause = capReason(run, after, changesDone(run));
  // An autonomous run never pauses for it: it goes on to its end, and what
  // its last review found is recorded and reported, not sent round again.
  if (isAutonomous(run) && (run.closing || pause)) {
    run.phase = "findings";
    if (run.closing) {
      run.now = clip(`${review.label} done: ${findingCount} finding${findingCount === 1 ? "" : "s"}; closing`, LIMITS.activityLine);
      touchRun(run);
    } else {
      touchRun(run);
      startClosing(run, pause!);
      if (findingCount > 0) tell(run, findingsReviewerMessage(run, review, findingCount));
    }
    return true;
  }
  if (pause) {
    run.status = "needs-owner";
    run.owner_reason = clip(pause, LIMITS.activityLine);
    run.phase = "findings";
    run.now = clip(`Paused for the owner: ${pause}`, LIMITS.activityLine);
    touchRun(run);
    appendActivity(run.id, `Paused for the owner: ${pause}`, "failed");
    tell(run, reviewDoneMessage(run, review, findingCount, pause));
    return true;
  }

  if (findingCount > 0) {
    // A review with findings gets a fresh findings-reviewer session.
    run.phase = "findings";
    run.now = clip(
      `${review.label}: ${findingCount} finding${findingCount === 1 ? "" : "s"} to triage`,
      LIMITS.activityLine,
    );
    touchRun(run);
    tell(run, findingsReviewerMessage(run, review, findingCount));
    return true;
  }

  run.phase = review.kind === "final" ? "close" : "re_review";
  run.now = clip(`${review.label}: no findings`, LIMITS.activityLine);
  touchRun(run);
  // Close first, so the message the orchestrator reads names the status the
  // closing rules actually produced.
  closeIfDone(run, review);
  tell(run, reviewDoneMessage(run, review, 0, null));
  return true;
}

/// The closing rules (PLAN.md): a `final` review in which every enabled
/// reviewer reported clear, and a ledger with nothing left to do.
export function closeIfDone(run: Run, review: Review): boolean {
  if (review.kind !== "final" || review.status !== "done") return false;
  // The others have not looked yet.
  if (staged(run) && laterPanes(run).length) return false;
  const roles = Object.values(review.roles);
  if (closingReasons(review, roles, ledgerLite(run.id)).length) return false;
  // The digest says so: the records themselves decide.
  if (closingReasons(review, roles, Object.values(getLedger(run.id).entries)).length) return false;
  if (isAutonomous(run)) {
    finishRun(run, "clear", "every reviewer clear on the final review and the ledger settled", 0);
    return true;
  }
  run.status = "closed";
  run.phase = "close";
  run.now = "Closed: every reviewer clear on the final review and the ledger settled";
  run.owner_reason = null;
  touchRun(run);
  appendActivity(run.id, "Run closed: final review clear and every ledger entry settled", "done");
  return true;
}

// ── Changes ─────────────────────────────────────────────────────────────────

export interface ChangeInput {
  summary: string;
  panes: number[];
  env_touched: boolean;
  items: string[];
  set_states: string[];
  /// The ledger entries the change addresses; recorded, never a status change.
  ledger_ids?: string[];
  /// The issue thread whose decision the change applies (threads.ts).
  thread_id?: string;
}

/// What the environment model contributes to the scope (PLAN.md, Scope when
/// there is no environment model yet). The set states are what narrows it: a
/// touched set state persists into each later pane UNTIL the pane that gives
/// it a new value, which the model now says. An item has no "appears in"
/// list, so it still persists to the end of the storyboard — too wide rather
/// than too narrow. With no model committed yet, both persist to the end.
export function envScope(run: Run): EnvScope | null {
  const model = getEnv(run.id, run.env_rev);
  if (!model) return null;
  return {
    setStates: model.setStates.map((s) => ({ id: s.id, valuesByPane: s.valuesByPane })),
    items: model.items.map((i) => ({ id: i.id, panes: null })),
  };
}

/// Record a change and put it in a change review (PLAN.md, Change review):
/// it joins the review that is still batching, or supersedes the running one
/// and starts a new batch.
export function submitChange(
  run: Run,
  input: ChangeInput,
  by: string,
): { change: Change; review: Review; joined: boolean; superseded: string | null } {
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; no change can be reviewed`);
  }
  if (run.closing?.final_review_id) {
    throw new Error(`run ${run.id} is in its last review and closes after it (${run.closing.reason}); no change can be reviewed`);
  }
  if (run.pane_count <= 0) {
    throw new Error(`run ${run.id} has no panes registered yet; call sbr_set_panes before recording a change`);
  }
  const existing = (run.change_ids ?? []).length;
  if (existing >= LIMITS.changes) {
    throw new Error(`run ${run.id} already holds ${existing} changes, the limit for one run`);
  }

  // A deadline that has passed is acted on before this change is placed, so a
  // late change starts its own batch instead of joining a closed window.
  tick(run);

  const scope = computeScope(
    { paneCount: run.pane_count, panes: input.panes, items: input.items, setStates: input.set_states },
    envScope(run),
  );

  const change: Change = {
    id: newId("ch"),
    run_id: run.id,
    summary: clip(input.summary, LIMITS.summary),
    panes: [...input.panes],
    env_touched: input.env_touched,
    items: [...input.items],
    set_states: [...input.set_states],
    ...(input.ledger_ids?.length ? { ledger_ids: [...input.ledger_ids] } : {}),
    ...(input.thread_id ? { thread_id: input.thread_id } : {}),
    sb_rev: run.sb_rev,
    env_rev: run.env_rev,
    submitted_by: by,
    review_id: null,
    at: nowIso(),
  };

  const reviews = listReviews(run);
  const batching = reviews.find((r) => r.status === "batching");
  let review: Review;
  let joined = false;
  let supersededId: string | null = null;

  if (batching) {
    // Inside the window: join it and widen its scope. The deadline does not
    // move, so a stream of changes cannot hold a review open for ever.
    batching.scope = unionScope(batching.scope, scope);
    batching.change_ids = [...batching.change_ids, change.id];
    putReview(batching);
    review = batching;
    joined = true;
  } else {
    const running = reviews.find((r) => r.status === "running");
    let carried: number[] = [];
    if (running && scopesOverlap(running.scope, input.panes.length ? input.panes : scope)) {
      // The others' panes stay owed to them (`later_panes`).
      carried = running.stage === "rest" ? [] : running.scope;
      supersededId = running.id;
    }
    const deadline = nowMs() + Math.max(1, run.settings.batchWindowSec) * 1000;
    review = createReview(run, "change", unionScope(scope, carried), [change.id], deadline);
    if (running && supersededId) supersede(run, running, review.id);
  }

  change.review_id = review.id;
  putChange(change);
  run.change_ids = [...(run.change_ids ?? []), change.id];
  // An autonomous run that is paused goes on by its own rules or by a resume;
  // only the owner's own change lifts it too.
  const paused = run.status === "needs-owner" && (!isAutonomous(run) || by.startsWith("user"));
  if (paused) {
    // The owner (or a session) has acted on what paused the run.
    run.status = "reviewing";
    run.owner_reason = null;
    run.owner_pause = null;
  }
  if (run.status === "intake") run.status = "reviewing";
  run.phase = "fixes";
  run.active_review_id = review.id;
  run.now = clip(`Change recorded: ${change.summary}`, LIMITS.activityLine);
  touchRun(run);
  appendActivity(
    run.id,
    `Change by ${by}: ${change.summary} (panes ${change.panes.join(", ") || "none"}${
      change.env_touched ? ", environment" : ""
    })`,
    "info",
  );
  // An autonomous run's changes are the plugin's own: the orchestrator has
  // nothing to add to them, and hears of the review when it starts.
  if (!isAutonomous(run)) tell(run, changeMessage(run, review, change, joined));
  // The run goes on: whoever owes something hears of it, once.
  if (paused) wakeAfterPause(run, run.session_id ? [run.session_id] : []);
  return { change, review, joined, superseded: supersededId };
}


// ── Tick ────────────────────────────────────────────────────────────────────

/// Act on everything the clock has made due for one run: a review whose roles
/// have all finished, a batch window that closed, and the final review when
/// the ledger is settled and nothing is pending. Called from every tool call,
/// every page route and the `session.agent.ended` hook. Safe to call
/// repeatedly.
///
/// ONE REVIEW AT A TIME: a batch window that closes while another review is
/// still running waits for it. Two reviews running at once would put two
/// sessions of the same role on the same panes, and the page shows one live
/// review.
///
/// A page poll (and a tool that only reads) does not hold the run's lock: it
/// looks whether anything is due, and only then takes the lock, for the tick
/// alone. When another call has it, that call's own tick does the work.
export function tick(run: Run): { started: string[]; closed: boolean } {
  if (!unlocked(run.id)) return tickNow(run);
  noteRun(run.id);
  const nothing = { started: [], closed: false };
  return onDemand(
    run.id,
    () => tickNow(JSON.parse(JSON.stringify(run))),
    () => {
      const now = getRun(run.id);
      return now ? tickNow(now) : nothing;
    },
    nothing,
  );
}

function tickNow(run: Run): { started: string[]; closed: boolean } {
  const started: string[] = [];
  // A run in the old storage layout is read-only until the owner migrates
  // it (legacy.ts): nothing is due, nothing is repaired.
  if (isFrozen(run.id)) return { started, closed: false };
  // A multi-record write an earlier call left half-done is finished first
  // (records.ts), so nothing below reads a torn state.
  repairIntents(run.id);
  if (run.room_clear) clearRoom(run);
  if (!isLive(run) && run.status !== "needs-owner") return { started, closed: false };

  // A review whose roles all finished while nothing else happened (the last
  // role's own call could not finish it from inside itself).
  for (const review of listReviews(run)) {
    if (review.status === "running") finishReviewIfDone(run, review);
  }
  const auto = isAutonomous(run);
  // A paused autonomous run starts nothing.
  if (auto && !isLive(run)) return { started, closed: run.status === "closed" };

  if (!listReviews(run).some((r) => r.status === "running") && !holdsBatch(run)) {
    const due = listReviews(run)
      .filter((r) => r.status === "batching" && (Number(r.batch_deadline) || 0) <= nowMs())
      .sort((a, b) => (Number(a.batch_deadline) || 0) - (Number(b.batch_deadline) || 0));
    if (due.length) {
      startReview(run, due[0]);
      started.push(due[0].id);
    }
  }

  if (run.status === "reviewing" && !run.closing) maybeStartFinalReview(run, started);
  if (auto) advance(run);
  return { started, closed: run.status === "closed" };
}

/// The final review runs by itself once nothing is pending and every ledger
/// entry is settled (PLAN.md, Closing). Status is derived, never asked for.
function maybeStartFinalReview(run: Run, started: string[]): void {
  if (run.pane_count <= 0) return;
  // The other reviewers come first (`startOthers`).
  if (staged(run) && laterPanes(run).length && coreApproved(run)) return;
  // A write run whose artist still owes panes (a first pass or a redraw) is
  // not finished: the redraw becomes a change review when it is handed in.
  if (artistBusy(run)) return;
  const reviews = listReviews(run);
  if (reviews.some((r) => r.status === "batching" || r.status === "running")) return;
  if (!reviews.some((r) => r.kind === "full" && r.status === "done")) return;
  // One final review per pair of revisions: a closed run or a final review
  // that already ran on these revisions must not start another.
  if (
    reviews.some(
      (r) => r.kind === "final" && r.sb_rev === run.sb_rev && r.env_rev === run.env_rev && r.status !== "superseded",
    )
  ) {
    return;
  }
  // Last, and on the records themselves once the digest finds nothing open.
  if (ledgerLite(run.id).some((e) => !isLedgerSettled(e.status))) return;
  if (Object.values(getLedger(run.id).entries).some((e) => !isLedgerSettled(e.status))) return;
  const review = createReview(run, "final", allPanes(run.pane_count), [], null);
  run.status = "reviewing";
  run.phase = "review";
  run.now = `Final review on every pane (storyboard r${run.sb_rev}, environment r${run.env_rev})`;
  touchRun(run);
  appendActivity(run.id, `Final review started on all ${run.pane_count} panes`, "info");
  tell(run, spawnMessage(run, review));
  started.push(review.id);
}

/// The core reviewers have nothing open on any pane: the others look now, at
/// every pane that changed since they last did (core.ts). `last`: the rounds are
/// used up and core findings are left: they look once before the run closes.
export function startOthers(run: Run, last = false): boolean {
  const scope = laterPanes(run).filter((p) => p < run.pane_count);
  if (!staged(run) || !scope.length || (!last && !coreApproved(run))) return false;
  const review = createReview(run, "change", scope, laterChanges(run), null, "rest");
  if (last) run.closing!.others_review_id = review.id;
  run.phase = "review";
  run.now = clip(`${review.label}: ${scope.length} pane${scope.length === 1 ? "" : "s"}, ${Object.keys(review.roles).length} reviewers`, LIMITS.activityLine);
  touchRun(run);
  appendActivity(run.id, `${last ? "No more fixes: the other reviewers look once before the run closes" : "The core reviewers have nothing open"}; ${review.label} started on ${scope.length} panes`, "info");
  tell(run, spawnMessage(run, review));
  return true;
}

/// New object sheets were made for drawings that exist: the objects reviewer
/// looks at every pane they are in before the round paints (objects.ts).
export function startObjectReview(run: Run): boolean {
  const scope = takeFreshPanes(run);
  if (!scope.length) return false;
  const review = createReview(run, "change", scope, [], null, "objects");
  run.phase = "review";
  run.now = clip(`${review.label}: ${scope.length} pane${scope.length === 1 ? "" : "s"}`, LIMITS.activityLine);
  touchRun(run);
  appendActivity(run.id, `${review.label} started on ${scope.length} panes`, "info");
  tell(run, spawnMessage(run, review));
  return true;
}

/// `tick` for a review the caller already holds, returning its current state.
export function reviewAfterTick(run: Run, reviewId: string): Review | null {
  tick(run);
  return getReview(run.id, reviewId);
}

// ── Panes ───────────────────────────────────────────────────────────────────

/// Pane statuses outside a review's scope stay `n/a`; this fills the pane map
/// of a review whose scope changed before it started.
export function panesOf(run: Run, sbRev: number): ReturnType<typeof getPanes> {
  return getPanes(run.id, sbRev);
}
