// The `session.agent.ended` watchdog (PLAN.md, Sessions): one nudge after a
// turn that ended without an accepted tool call, then fail. It also ticks the
// run's clock, so a batch window that closed while the orchestrator was
// thinking is acted on the moment its turn ends.
//
// The orchestrator ENDS ITS TURNS ON PURPOSE while the reviewers work, so a
// silent turn only counts against it when there is something for it to do:
// no panes yet, or a review finished and the findings or fixes are its move.
// While a review is batching or running it is meant to be waiting, and the
// counter is reset instead.

import { targetEnded } from "./target";
import { signSessions, signerEnded } from "./signoff";
import { objectSessions, objectsEnded } from "./objects";
import { orchestrateSend } from "./host";
import { failRun, pauseForOwner, resumeFromPause } from "./runs";
import {
  finishReviewIfDone,
  failRole,
  finishWithReport,
  panesWithoutResult,
  releaseChecking,
  settleRole,
  tick,
} from "./flow";
import { artistNudgeMessage, nudgeMessage, roleNudgeMessage } from "./prompt";
import {
  appendActivity,
  getDrawing,
  getPanes,
  getReview,
  getRun,
  getSessionIndex,
  listReviews,
  nowIso,
  putReview,
  putRun,
  putSessionIndex,
} from "./store";
import { type Review, type RoleState, type RoleStatus, type Run, LIMITS, isAutonomous, isLive, roleName } from "./types";
import { arbiterBusy, arbiterEnded } from "./arbiter";
import { REPLACE_MAX, advance, approvalHold, failUnreplaced, liftLimit, mayReplace, triagerEnded } from "./autopilot";
import { AUTONOMOUS_LINE } from "./prompt";
import { freshArtist, freshEnvBuilder, freshOrchestrator, freshReviewer } from "./resume";
import { planJobEnded } from "./rounds";
import { abandonThread, threadsAwaitingCommit } from "./threads";
import { errMsg } from "./verdict";
import { artistBusy, artistNextMessage, artistPending } from "./writeTools";
import { isFrozen } from "./legacy";
import { fixDeskBusy, fixDeskEnded, maybeAutoFixDesk } from "./fixdesk";
import { owedText, sweepsOwed } from "./sweep";
import { threadsBusy, threadsEnded } from "./threads";
import { roomBusy, roomEnded, wakeAfterPause } from "./room";
import { healLedgerDigest } from "./records";

/// The session the run waited for works again: the run goes on, and every
/// session that owes something hears of it once.
function unpause(run: Run, sid: string): void {
  if (resumeFromPause(run, sid)) wakeAfterPause(run, [sid]);
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function howEnded(payload: any): string {
  const outcome = str(payload?.outcome) || "completed";
  const reason = str(payload?.reason);
  return `${outcome}${reason ? `: ${reason}` : ""}`;
}

/// A turn that crashed on a usage, rate or quota limit. Nudging it would only
/// crash again (and count towards failing the run), so the run waits for the
/// owner instead. The host gives only the outcome and a free-text reason.
export function limitReason(payload: any): string | null {
  if (str(payload?.outcome) !== "crashed") return null;
  const reason = str(payload?.reason);
  // "rate" only as a word (rate limit, rate_limit_error, 429 Rate exceeded),
  // never inside one ("could not generate the image").
  return /limit|quota|usage|\brate\b|\brate[_-]/i.test(reason) ? reason : null;
}

/// Pause the run for a session's usage limit (it resumes when that session
/// makes progress again); a run that is not live is left as it is.
function pauseForLimit(run: Run, sid: string, role: string, reason: string): Record<string, unknown> {
  const paused = pauseForOwner(
    run,
    { kind: "usage_limit", role, session_id: sid },
    `${roleName(role)} hit a usage limit: ${reason}`,
  );
  return { ok: true, usage_limit: true, paused };
}
/// Is the orchestrator's move the one the run is waiting for? While a review
/// batches or runs it is the reviewers' move, and while the write-mode artist
/// draws (or redraws) it is the artist's, not its.
export function orchestratorHasWork(run: Run, reviews: Review[]): boolean {
  if (!isLive(run)) return false;
  if (reviews.some((r) => r.status === "batching" || r.status === "running")) return false;
  if (artistBusy(run)) return false;
  if (run.object_job) return false;
  // The fix desk is painting: its proposals are the next move.
  if (fixDeskBusy(run)) return false;
  // An issue thread is debating or its decision is being applied.
  if (threadsBusy(run)) return false;
  // An originator is answering a pending resolution (room.ts).
  if (roomBusy(run)) return false;
  // From round 1 on an autonomous run is moved on by the plugin itself, which
  // also starts the sessions nobody spawned (autopilot.ts).
  if (isAutonomous(run) && (arbiterBusy(run) || reviews.some((r) => r.kind === "full" && r.status === "done"))) return false;
  return true;
}

/// `session.agent.ended`. Never throws: the host ignores the verdict, and a
/// watchdog that threw would leave the run without one.
export function onAgentEnded(payload: any): Record<string, unknown> {
  // The owner's chat has no part in the run (ask.ts).
  if (getSessionIndex(str(payload?.session_id))?.role === "guide") return { ok: true, guide: true };
  const out = agentEnded(payload);
  // What this turn settled may be what the run was waiting for.
  const entry = getSessionIndex(str(payload?.session_id));
  const run = entry && !isFrozen(entry.run_id) ? getRun(entry.run_id) : null;
  if (run) advance(run);
  return out;
}

function agentEnded(payload: any): Record<string, unknown> {
  const sid = str(payload?.session_id);
  if (!sid) return { ok: true };
  const entry = getSessionIndex(sid);
  if (!entry) return { ok: true };
  const run = getRun(entry.run_id);
  if (!run) return { ok: true, run: entry.run_id, missing: true };
  // A run in the old storage layout is on hold until the owner migrates it:
  // no tick, no nudge, no failing a role, nothing written (legacy.ts).
  if (isFrozen(run.id)) return { ok: true, run: run.id, legacy_storage: true };
  tick(run);
  const fresh = getRun(run.id);
  if (!fresh) return { ok: true };
  // Paused on a storage failure: the sessions' failed calls are not silence,
  // and no role is nudged or failed for them; the owner resumes the run.
  if (fresh.status === "needs-owner" && fresh.owner_pause?.kind === "storage") {
    return { ok: true, paused: "storage", reason: fresh.owner_reason ?? null };
  }

  healLedgerDigest(fresh.id);
  // The session a usage-limit pause waits for works again.
  if (!limitReason(payload)) liftLimit(fresh, sid);
  // A command that waits for a person's approval ends the turn silently:
  // nudging or replacing the session would not help.
  if (isLive(fresh) && approvalHold(fresh, sid, entry.role)) return { ok: true, approval: true };
  // A participant of an issue thread that owed a post: nudge once, then drop.
  threadsEnded(fresh, sid);
  // An originator that owed a pending resolution an answer: nudge, then the owner.
  roomEnded(getRun(fresh.id) ?? fresh, sid);
  // A session that makes object sheets (objects.ts).
  if (objectSessions(fresh).includes(sid)) {
    const limit = limitReason(payload);
    if (limit) return pauseForLimit(fresh, sid, entry.role, limit);
    return objectsEnded(getRun(fresh.id) ?? fresh, sid) ?? { ok: true };
  }
  if (signSessions(fresh).includes(sid)) {
    const limit = limitReason(payload);
    if (limit) return pauseForLimit(fresh, sid, entry.role, limit);
    return signerEnded(getRun(fresh.id) ?? fresh, sid) ?? { ok: true };
  }
  if (entry.role === "object_artist") return { ok: true };
  if (entry.role === "orchestrator") return orchestratorEnded(fresh, sid, payload);
  if (entry.role === "artist") return artistEnded(fresh, sid, payload);
  if (entry.role === "arbiter") return arbiterTurnEnded(fresh, sid, payload);
  if (entry.role === "fix_desk") {
    const limit = isAutonomous(fresh) ? limitReason(payload) : null;
    if (limit) return pauseForLimit(fresh, sid, "fix_desk", limit);
    return fixDeskEnded(fresh, sid, entry.review_id, howEnded(payload), isAutonomous(fresh) ? () => mayReplace(fresh.id, "fix_desk") : undefined);
  }
  if (entry.review_id && entry.role !== "environment_builder" && entry.role !== "findings_reviewer") {
    return reviewerEnded(fresh, sid, entry.review_id, entry.role, payload);
  }
  return helperEnded(fresh, sid, entry.role, payload);
}

/// The arbiter's turn ended: more cases, a nudge, or a fresh session.
function arbiterTurnEnded(run: Run, sid: string, payload: any): Record<string, unknown> {
  const entry = getSessionIndex(sid)!;
  const seq = Number(entry.progress_seq) || 0;
  const progressed = seq !== (Number(entry.seq_at_last_end) || 0);
  const limit = limitReason(payload);
  if (limit) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    return pauseForLimit(run, sid, "arbiter", limit);
  }
  if (!isLive(run)) return { ok: true, paused: true };
  const idle = progressed ? 0 : (Number(entry.idle_ends) || 0) + 1;
  putSessionIndex(sid, { ...entry, idle_ends: idle, seq_at_last_end: seq });
  return arbiterEnded(run, sid, progressed, idle, () => mayReplace(run.id, "arbiter"));
}

/// An autonomous run's orchestrator stopped: a fresh one gets the resume
/// brief, at most REPLACE_MAX times a round; then the run fails.
function replaceOrchestrator(run: Run, why: string): Record<string, unknown> {
  while (mayReplace(run.id, "orchestrator")) {
    try {
      freshOrchestrator(getRun(run.id)!, why);
      return { ok: true, replaced: true };
    } catch (e) {
      appendActivity(run.id, `A fresh orchestrator could not be started: ${errMsg(e)}`, "failed");
    }
  }
  return failUnreplaced(run, "orchestrator", why);
}

function replaceArtist(run: Run, why: string): Record<string, unknown> {
  while (mayReplace(run.id, "artist")) {
    try {
      freshArtist(getRun(run.id)!);
      return { ok: true, replaced: true };
    } catch (e) {
      appendActivity(run.id, `A fresh artist could not be started: ${errMsg(e)}`, "failed");
    }
  }
  return failUnreplaced(run, "artist", why);
}

/// A reviewer that stopped: a fresh one takes the panes it still owes, at
/// most REPLACE_MAX times in this review; then the role is marked failed.
function replaceReviewer(run: Run, review: Review, role: RoleState, why: string): Record<string, unknown> {
  while (isAutonomous(run) && (Number(role.replaced) || 0) < REPLACE_MAX) {
    role.replaced = (Number(role.replaced) || 0) + 1;
    putReview(review);
    try {
      freshReviewer(run, review, role);
      appendActivity(run.id, `${role.role} stopped (${why}); a fresh reviewer took over (${role.replaced} of ${REPLACE_MAX})`, "info");
      return { ok: true, replaced: true };
    } catch (e) {
      appendActivity(run.id, `A fresh ${role.role} reviewer could not be started: ${errMsg(e)}`, "failed");
    }
  }
  failRole(run, review, role, why);
  finishReviewIfDone(run, review);
  return { ok: true, failed: true };
}

// ── The orchestrator ────────────────────────────────────────────────────────

function orchestratorEnded(run: Run, sid: string, payload: any): Record<string, unknown> {
  if (run.session_id !== sid) return { ok: true };
  const seq = Number(run.progress_seq) || 0;
  const last = Number(run.seq_at_last_end) || 0;
  const reviews = listReviews(run);

  if (seq !== last) unpause(run, sid);
  const limit = limitReason(payload);
  if (limit) {
    run.seq_at_last_end = seq;
    run.idle_ends = 0;
    putRun(run);
    return pauseForLimit(run, sid, "orchestrator", limit);
  }

  if (!isLive(run)) {
    if (seq !== last) {
      run.seq_at_last_end = seq;
      putRun(run);
    }
    return { ok: true, live: false };
  }
  if (seq !== last) {
    // Progress whose last step was a note-only sbr_phase, while the run is
    // waiting on the orchestrator, is how it gives up ("say so with sbr_phase
    // and stop"): nobody else will move the run, so it must not count as work.
    const stalled = Number(run.note_seq) === seq && orchestratorHasWork(run, reviews);
    run.seq_at_last_end = seq;
    run.idle_ends = 0;
    if (stalled) return orchestratorStalled(run, sid, howEnded(payload));
    run.stall_ends = 0;
    putRun(run);
    return { ok: true, progress: true };
  }
  if (!orchestratorHasWork(run, reviews)) {
    // It is waiting for the reviewers, which is what it is told to do.
    run.idle_ends = 0;
    putRun(run);
    return { ok: true, waiting: true };
  }

  run.idle_ends = (Number(run.idle_ends) || 0) + 1;
  const how = howEnded(payload);
  if (run.idle_ends >= LIMITS.idleEnds && isAutonomous(run)) {
    putRun(run);
    return replaceOrchestrator(run, `it ended ${run.idle_ends} turns in a row without calling an sbr_* tool while the run waited for it`);
  }
  if (run.idle_ends >= LIMITS.idleEnds) {
    failRun(
      run,
      `the orchestrator ended ${run.idle_ends} turns in a row without calling an sbr_* tool while the ` +
        `run was waiting for it (last turn ${how})`,
    );
    return { ok: true, failed: true };
  }
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Watchdog: the orchestrator's turn ended (${how}) without progress; nudged it`, "info");
  try {
    orchestrateSend(sid, nudgeMessage(run));
  } catch (e) {
    if (isAutonomous(run)) return replaceOrchestrator(run, `it stopped and could not be resumed: ${errMsg(e)}`);
    failRun(run, `the orchestrator stopped and could not be resumed: ${errMsg(e)}`);
    return { ok: true, failed: true };
  }
  return { ok: true, nudged: true };
}

/// The orchestrator ended a turn whose only progress was a note while the run
/// waits on it. One nudge; at the next such turn the run pauses for the owner
/// with the orchestrator's note as the reason (it resumes when the
/// orchestrator makes real progress again), so a run never idles in
/// `reviewing` with nothing live.
function orchestratorStalled(run: Run, sid: string, how: string): Record<string, unknown> {
  run.stall_ends = (Number(run.stall_ends) || 0) + 1;
  if (run.stall_ends >= LIMITS.idleEnds) {
    run.stall_ends = 0;
    putRun(run);
    if (isAutonomous(run)) return replaceOrchestrator(run, `it stopped with the run waiting on it: ${run.now || "no reason given"}`);
    const paused = pauseForOwner(
      run,
      { kind: "orchestrator_stopped", role: "orchestrator", session_id: sid },
      `the orchestrator stopped with the run waiting on it: ${run.now || "no reason given"}`,
    );
    return { ok: true, stopped: true, paused };
  }
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Watchdog: the orchestrator's turn ended (${how}) with only a note while the run waits on it; nudged it`, "info");
  try {
    orchestrateSend(sid, nudgeMessage(run));
  } catch (_e) {
    if (isAutonomous(run)) return replaceOrchestrator(run, "it stopped and could not be resumed");
    pauseForOwner(
      run,
      { kind: "orchestrator_stopped", role: "orchestrator", session_id: sid },
      `the orchestrator stopped and could not be resumed: ${run.now || "no reason given"}`,
    );
    return { ok: true, stopped: true, paused: true };
  }
  return { ok: true, nudged: true, stalled: true };
}
// ── A reviewer ────────────────────────────────────────────────────────────────────────
// A reviewer's turn end is the moment to look at its AUTHORITATIVE state,
// because nothing else will wake it (card 5d): a role that stayed `live`
// after its session ended its turn held two reviews open on the released
// plugin. So, in order:
//   1. it is not looking at anything now: release `checking` panes
//      (`releaseChecking`) and settle it — a role whose only gap was a stale
//      `checking` pane finishes here;
//   2. a role that has filed its report finishes with what it reported
//      (`finishWithReport`), its unchecked panes proving nothing;
//   3. otherwise it is unfinished: a turn with no accepted call is a silent
//      turn (one nudge, then fail); a turn that did make progress gets a
//      nudge naming what is missing, at most LIMITS.roleNudges times.

function reviewerEnded(
  run: Run,
  sid: string,
  reviewId: string,
  roleId: string,
  payload: any,
): Record<string, unknown> {
  const review = getReview(run.id, reviewId);
  if (!review || review.status !== "running") return targetEnded(run, sid) ?? { ok: true, review: reviewId, live: false };
  const role = review.roles[roleId];
  if (!role || role.session_id !== sid) return { ok: true };
  if (role.status !== "queued" && role.status !== "live") return { ok: true, status: role.status };

  const seq = Number(role.progress_seq) || 0;
  const progressed = seq !== (Number(role.seq_at_last_end) || 0);
  role.seq_at_last_end = seq;
  const how = howEnded(payload);
  if (progressed) unpause(run, sid);
  const limit = limitReason(payload);
  if (limit) {
    // Nudging a limited session only crashes it again: no nudge, no idle
    // count; the run waits for the owner.
    role.activity = "Paused: its session hit a usage limit";
    putReview(review);
    return pauseForLimit(run, sid, roleId, limit);
  }

  releaseChecking(review, role);
  settleRole(review, role);
  // settleRole may move the status on; re-read it past TS's narrowing above.
  const settled = role.status as RoleStatus;
  if (settled === "clear" || settled === "findings") {
    putReview(review);
    finishReviewIfDone(run, review);
    return { ok: true, finished: role.status };
  }
  // A role that still owes issue-sweep panes is unfinished even after its
  // report (settleRole kept it live): it is nudged with what it owes, and
  // fails like any other unfinished role.
  const owedSweeps = sweepsOwed(run, review, roleId);
  if (role.reports >= 1 && !owedSweeps.length) {
    const missing = finishWithReport(review, role);
    putReview(review);
    if (missing.length) {
      appendActivity(
        run.id,
        `${roleId} ended its turn after its report with ${missing.length} pane` +
          `${missing.length === 1 ? "" : "s"} in scope unchecked; it finished with what it reported`,
        "info",
      );
    }
    finishReviewIfDone(run, review);
    return { ok: true, finished: role.status, unchecked: missing };
  }
  if (!isLive(run)) {
    // The run waits for the owner: an unfinished role is neither counted nor
    // failed for it. It is told to go on when the run does.
    role.activity = isAutonomous(run) ? "Waiting: the run is paused" : "Waiting: the run is paused for the owner";
    putReview(review);
    holdMessage(sid, roleNudgeMessage(review, roleId, { panes: paneLabelsOf(run, review, panesWithoutResult(review, role)), reported: role.reports >= 1, sweeps: owedSweeps.length ? owedText(owedSweeps) : undefined, progressed: true }));
    return { ok: true, paused: true };
  }
  const missingPanes = paneLabelsOf(run, review, panesWithoutResult(review, role));
  const missing = {
    panes: missingPanes,
    reported: role.reports >= 1,
    sweeps: owedSweeps.length ? owedText(owedSweeps) : undefined,
  };
  if (progressed) {
    role.idle_ends = 0;
    role.nudges = (Number(role.nudges) || 0) + 1;
    if (role.nudges > LIMITS.roleNudges) {
      return replaceReviewer(run, review, role, `its session ended ${role.nudges} turns without finishing its part or sending sbr_report (last turn ${how})`);
    }
    return nudgeRole(run, review, role, how, { ...missing, progressed: true });
  }

  role.idle_ends = (Number(role.idle_ends) || 0) + 1;
  if (role.idle_ends >= LIMITS.idleEnds) {
    // A failed role must not hold the review open; its ledger entries are
    // simply not called fixed by this review (rules.ts, reconcile).
    return replaceReviewer(run, review, role, `its session ended ${role.idle_ends} turns in a row without calling an sbr_* tool (last turn ${how})`);
  }
  return nudgeRole(
    run,
    review,
    role,
    how,
    role.briefed_at || missing.sweeps ? { ...missing, progressed: false } : undefined,
  );
}

/// Send through the guard while the run is paused: it is held (wake.ts).
function holdMessage(sid: string, text: string): void {
  try {
    orchestrateSend(sid, text);
  } catch (_e) {
    // nothing was sent, and nothing had to be
  }
}

function paneLabelsOf(run: Run, review: Review, indexes: number[]): string[] {
  const panes = getPanes(run.id, review.sb_rev);
  return indexes.map((i) => `${i} (${panes[i]?.label ?? `pane ${i}`})`);
}

function nudgeRole(
  run: Run,
  review: Review,
  role: RoleState,
  how: string,
  missing?: { panes: string[]; progressed: boolean; reported?: boolean; sweeps?: string },
): Record<string, unknown> {
  role.activity = missing?.progressed
    ? "Nudged: its turn ended before its part was finished"
    : "Nudged: its turn ended without a report";
  putReview(review);
  appendActivity(
    run.id,
    `Watchdog: ${role.role} ended a turn (${how}) ` +
      (missing?.progressed ? "with its part unfinished" : "without progress") +
      "; nudged it",
    "info",
  );
  try {
    orchestrateSend(role.session_id ?? "", roleNudgeMessage(review, role.role, missing) + (isAutonomous(run) ? ` ${AUTONOMOUS_LINE}` : ""));
  } catch (e) {
    return replaceReviewer(run, review, role, `its session could not be resumed: ${errMsg(e)}`);
  }
  return { ok: true, nudged: true };
}

// ── The environment builder and the findings reviewer ───────────────────────
// Neither holds a review open, so a turn that made progress (an accepted
// sbr_* call since its last turn end) is taken as the job done and left
// alone, and a SILENT turn is nudged once and then left alone: the
// orchestrator is told through the activity log and can spawn a fresh one.
// The counters live on the session's own index entry. (Card 5c: the findings
// reviewer was told it "stopped without finishing" right after writing its
// ledger updates, because every turn end counted as silent.)

/// The environment builder committed a decided change and more wait: it goes on
/// at once, not when it has been quiet for a while. Only while the number that
/// waits goes down, so a session that commits nothing is not sent round.
function nextDecision(run: Run, sid: string): Record<string, unknown> | null {
  const entry = getSessionIndex(sid);
  if (!entry || run.env_session_id !== sid) return null;
  const waiting = threadsAwaitingCommit(run.id);
  const before = typeof entry.waited === "number" ? entry.waited : Infinity;
  if (waiting.length === entry.waited) return null;
  putSessionIndex(sid, { ...entry, waited: waiting.length });
  if (!waiting.length || waiting.length > before) return null;
  try {
    orchestrateSend(
      sid,
      `Storyboarding run ${run.id}: ${waiting.length} decided change${waiting.length === 1 ? "" : "s"} still wait${waiting.length === 1 ? "s" : ""} for your commit: ` +
        `issue thread${waiting.length === 1 ? "" : "s"} ${waiting.map((t) => t.id).join(", ")}. Apply them one after another in this turn: for each, sbr_thread_get shows its ` +
        `\`apply_instructions\`; run its upsert and its commit, then take the next. ${AUTONOMOUS_LINE}`,
    );
    return { ok: true, continued: waiting.length };
  } catch (_e) {
    return null; // gone: checkSessions finds it
  }
}
function helperEnded(run: Run, sid: string, roleId: string, payload: any): Record<string, unknown> {
  const entry = getSessionIndex(sid);
  if (!entry) return { ok: true };
  const seq = Number(entry.progress_seq) || 0;
  const progressed = seq !== (Number(entry.seq_at_last_end) || 0);
  if (progressed) unpause(run, sid);
  const limit = limitReason(payload);
  if (limit) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    return pauseForLimit(run, sid, roleId, limit);
  }
  // Correcting the set plan (rounds.ts): done only when it is committed.
  if (isLive(run) && run.plan_job?.session_id === sid) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    return planJobEnded(getRun(run.id) ?? run, sid, progressed) ?? { ok: true };
  }
  if (progressed) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    // The findings reviewer has set the ledger: the fix desk can start.
    if (roleId === "findings_reviewer") maybeAutoFixDesk(getRun(run.id) ?? run);
    const more = roleId === "findings_reviewer" && isAutonomous(run) && isLive(run) ? triagerEnded(getRun(run.id) ?? run, sid) : null;
    if (roleId === "environment_builder" && isAutonomous(run) && isLive(run)) return nextDecision(getRun(run.id) ?? run, sid) ?? { ok: true, progress: true };
    return more ?? { ok: true, progress: true };
  }
  // A helper of a paused run is not silent: there is nothing for it to do.
  if (!isLive(run)) return { ok: true, paused: true };
  if (isAutonomous(run)) return helperSilent(getRun(run.id) ?? run, sid, roleId, howEnded(payload));
  const idle = (Number(entry.idle_ends) || 0) + 1;
  putSessionIndex(sid, { ...entry, idle_ends: idle });
  const how = howEnded(payload);
  if (idle > LIMITS.idleEnds) return { ok: true, given_up: true };
  if (idle >= LIMITS.idleEnds) {
    appendActivity(
      run.id,
      `Watchdog: the ${roleId} session stopped (${how}) without finishing; spawn a fresh one`,
      "failed",
    );
    // Nothing else wakes the orchestrator, which ended its turn waiting for this
    // session: tell it, so it spawns a fresh one or gives up (and a give-up
    // pauses the run for the owner, `orchestratorStalled`).
    if (isLive(run) && run.session_id) {
      try {
        orchestrateSend(
          run.session_id,
          `Storyboarding run ${run.id}: the ${roleName(roleId).toLowerCase()} session stopped without ` +
            "finishing. Spawn a fresh one for the same job now, or, if the run cannot go on, say why with " +
            "sbr_phase (note) and stop.",
        );
      } catch (_e) {
        // The activity line above is the record.
      }
    }
    return { ok: true, given_up: true };
  }
  appendActivity(run.id, `Watchdog: the ${roleId} session ended a turn (${how}) without progress; nudged it`, "info");
  try {
    orchestrateSend(
      sid,
      `Storyboarding run ${run.id}: your last turn ended without calling any sbr_* tool. Finish what ` +
        "you were asked to do and report it, or say in one short message that you cannot.",
    );
  } catch (_e) {
    appendActivity(run.id, `The ${roleId} session could not be resumed`, "failed");
  }
  return { ok: true, nudged: true };
}

/// A silent turn of a helper in an autonomous run. It counts only while the
/// run waits for that session: a findings reviewer with entries left, an
/// environment builder with a model or a decided change to commit.
function helperSilent(run: Run, sid: string, roleId: string, how: string): Record<string, unknown> {
  if (roleId === "findings_reviewer") return triagerEnded(run, sid) ?? { ok: true, idle: true };
  const waiting = threadsAwaitingCommit(run.id);
  if (roleId !== "environment_builder" || run.env_session_id !== sid || (Number(run.env_rev) > 0 && !waiting.length)) return { ok: true, idle: true };
  const entry = getSessionIndex(sid)!;
  const idle = (Number(entry.idle_ends) || 0) + 1;
  putSessionIndex(sid, { ...entry, idle_ends: idle });
  if (idle < LIMITS.idleEnds) {
    appendActivity(run.id, `Watchdog: the ${roleId} session ended a turn (${how}) without progress; nudged it`, "info");
    try {
      orchestrateSend(
        sid,
        `Storyboarding run ${run.id}: your last turn ended without calling any sbr_* tool. Finish what you were asked to do: ` +
          `${waiting.length ? `apply the decided change of issue thread ${waiting[0].id} (sbr_thread_get shows it) and commit it` : "build the environment model with sbr_env_upsert and commit it with sbr_env_commit"}. ${AUTONOMOUS_LINE}`,
      );
      return { ok: true, nudged: true };
    } catch (_e) {
      // gone: replaced below
    }
  }
  while (mayReplace(run.id, "environment_builder")) {
    try {
      freshEnvBuilder(getRun(run.id)!);
      return { ok: true, replaced: true };
    } catch (e) {
      appendActivity(run.id, `A fresh environment builder could not be started: ${errMsg(e)}`, "failed");
    }
  }
  // With a model committed the run can go on without the change; with none
  // there is nothing to review against.
  if (waiting.length) {
    for (const t of waiting) abandonThread(t, "no environment builder could be kept running");
    return { ok: true, given_up: true };
  }
  return failUnreplaced(run, "environment_builder", "no environment model was committed");
}

// ── The write-mode artist ─────────────────────────────────────────────────────
// The artist draws in two turns per pane: the image turn ENDS WITHOUT A TOOL
// CALL by design (Peckboard copies the generated image out when the turn
// ends), then the next turn converts it and calls sbr_pane_drawn. Every turn
// end without sbr_pane_drawn gets `artistNudgeMessage` (which says to hand
// the image in if it exists, else generate it): the first one after a brief
// is the normal image turn, the second a real nudge, and the third
// (LIMITS.artistIdleEnds) PAUSES the run for the owner (`needs-owner`): the
// artist is most likely waiting for a command approval (the converter), which
// the plugin cannot see. No more nudges then; its next sbr_pane_drawn picks
// the run back up (resumeFromPause). A turn that crashed on a usage limit
// pauses the same way. A turn that handed a
// pane in resets the count, and when a pane is still owed it is ALWAYS sent
// something: in the first pass the next pane's brief (never sent from inside
// sbr_pane_drawn — a per-turn provider gets queued messages in the tool
// result, would draw the next pane in that same turn and end with nothing
// left to wake it), in a redraw the continue message ("if you already
// generated <pane>, hand it in, else generate it now"). A send that fails
// fails the run. With nothing owed, its turn ends are left alone.

function artistEnded(run: Run, sid: string, payload: any): Record<string, unknown> {
  if (run.artist_session_id !== sid) return { ok: true };
  const entry = getSessionIndex(sid);
  if (!entry) return { ok: true };
  if (!isLive(run) && run.status !== "needs-owner") return { ok: true, live: false };
  const doc = getDrawing(run.id);
  const pending = artistPending(doc);
  const seq = Number(entry.progress_seq) || 0;
  const progressed = seq !== (Number(entry.seq_at_last_end) || 0);
  if (progressed) unpause(run, sid);
  const limit = limitReason(payload);
  if (limit && pending.length) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    return pauseForLimit(run, sid, "artist", limit);
  }
  if (!pending.length || progressed) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    if (progressed && pending.length && doc) {
      // A pane is still owed after a turn that handed one in: in the first
      // pass the next pane's brief (sent here, at the turn end), in a redraw
      // the continue message. Without it a per-turn provider that drew the
      // next pane in the same turn would be left waiting for ever.
      let next: { text: string; brief: boolean };
      try {
        next = artistNextMessage(run, doc, pending);
      } catch (e) {
        failRun(run, `the artist could not be briefed on ${pending[0]}: ${errMsg(e)}`);
        return { ok: true, failed: true };
      }
      return sendArtist(
        run,
        sid,
        next.text,
        next.brief ? { ok: true, progress: true, briefed: pending[0] } : { ok: true, progress: true, continued: true },
      );
    }
    return { ok: true, progress: progressed, idle: !pending.length };
  }
  if (!isLive(run)) {
    // The run waits for the owner (maybe on this artist): nudging would only
    // pile up. What it still owes reaches it when the run goes on.
    putSessionIndex(sid, { ...entry, seq_at_last_end: seq });
    if (run.owner_pause?.session_id !== sid) holdMessage(sid, artistNudgeMessage(run, pending[0]));
    return { ok: true, paused: true };
  }
  const idle = (Number(entry.idle_ends) || 0) + 1;
  putSessionIndex(sid, { ...entry, idle_ends: idle, seq_at_last_end: seq });
  const how = howEnded(payload);
  if (idle >= LIMITS.artistIdleEnds && isAutonomous(run)) return replaceArtist(run, `it ended ${idle} turns without handing in ${pending[0]}`);
  if (idle >= LIMITS.artistIdleEnds) {
    const paused = pauseForOwner(
      run,
      { kind: "artist_silent", role: "artist", session_id: sid },
      `The artist has not handed in ${pending[0]} — open its session: it may be waiting for a command ` +
        `approval (approve magick/ffmpeg 'always'), or stuck`,
    );
    return { ok: true, paused };
  }
  const first = idle === 1;
  appendActivity(
    run.id,
    first
      ? `The artist's image turn for ${pending[0]} ended; asked it to hand the pane in`
      : `Watchdog: the artist ended a turn (${how}) without handing in ${pending[0]}; nudged it`,
    "info",
  );
  return sendArtist(run, sid, artistNudgeMessage(run, pending[0]), { ok: true, nudged: true, image_turn: first });
}

function sendArtist(run: Run, sid: string, text: string, ok: Record<string, unknown>): Record<string, unknown> {
  try {
    orchestrateSend(sid, text);
  } catch (e) {
    if (isAutonomous(run)) return replaceArtist(run, `it could not be resumed: ${errMsg(e)}`);
    failRun(run, `the artist stopped and could not be resumed: ${errMsg(e)}`);
    return { ok: true, failed: true };
  }
  return ok;
}