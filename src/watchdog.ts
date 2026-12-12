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

import { orchestrateSend } from "./host";
import { failRun } from "./runs";
import { finishReviewIfDone, failRole, tick } from "./flow";
import { nudgeMessage, roleNudgeMessage } from "./prompt";
import {
  appendActivity,
  getReview,
  getRun,
  getSessionIndex,
  listReviews,
  nowIso,
  putReview,
  putRun,
  putSessionIndex,
} from "./store";
import { type Review, type Run, LIMITS, isLive } from "./types";
import { errMsg } from "./verdict";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function howEnded(payload: any): string {
  const outcome = str(payload?.outcome) || "completed";
  const reason = str(payload?.reason);
  return `${outcome}${reason ? `: ${reason}` : ""}`;
}

/// Is the orchestrator's move the one the run is waiting for? While a review
/// batches or runs it is the reviewers' move, not its.
export function orchestratorHasWork(run: Run, reviews: Review[]): boolean {
  if (!isLive(run)) return false;
  if (reviews.some((r) => r.status === "batching" || r.status === "running")) return false;
  return true;
}

/// `session.agent.ended`. Never throws: the host ignores the verdict, and a
/// watchdog that threw would leave the run without one.
export function onAgentEnded(payload: any): Record<string, unknown> {
  const sid = str(payload?.session_id);
  if (!sid) return { ok: true };
  const entry = getSessionIndex(sid);
  if (!entry) return { ok: true };
  const run = getRun(entry.run_id);
  if (!run) return { ok: true, run: entry.run_id, missing: true };

  tick(run);
  const fresh = getRun(run.id);
  if (!fresh) return { ok: true };

  if (entry.role === "orchestrator") return orchestratorEnded(fresh, sid, payload);
  if (entry.review_id && entry.role !== "environment_builder" && entry.role !== "findings_reviewer") {
    return reviewerEnded(fresh, sid, entry.review_id, entry.role, payload);
  }
  return helperEnded(fresh, sid, entry.role, payload);
}

// ── The orchestrator ────────────────────────────────────────────────────────

function orchestratorEnded(run: Run, sid: string, payload: any): Record<string, unknown> {
  if (run.session_id !== sid) return { ok: true };
  const seq = Number(run.progress_seq) || 0;
  const last = Number(run.seq_at_last_end) || 0;
  const reviews = listReviews(run);

  if (!isLive(run)) {
    if (seq !== last) {
      run.seq_at_last_end = seq;
      putRun(run);
    }
    return { ok: true, live: false };
  }
  if (seq !== last) {
    run.seq_at_last_end = seq;
    run.idle_ends = 0;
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
    failRun(run, `the orchestrator stopped and could not be resumed: ${errMsg(e)}`);
    return { ok: true, failed: true };
  }
  return { ok: true, nudged: true };
}

// ── A reviewer ──────────────────────────────────────────────────────────────

function reviewerEnded(
  run: Run,
  sid: string,
  reviewId: string,
  roleId: string,
  payload: any,
): Record<string, unknown> {
  const review = getReview(run.id, reviewId);
  if (!review || review.status !== "running") return { ok: true, review: reviewId, live: false };
  const role = review.roles[roleId];
  if (!role || role.session_id !== sid) return { ok: true };
  if (role.status !== "queued" && role.status !== "live") return { ok: true, status: role.status };

  const seq = Number(role.progress_seq) || 0;
  const last = Number(role.seq_at_last_end) || 0;
  if (seq !== last) {
    role.seq_at_last_end = seq;
    role.idle_ends = 0;
    putReview(review);
    return { ok: true, progress: true };
  }

  role.idle_ends = (Number(role.idle_ends) || 0) + 1;
  const how = howEnded(payload);
  if (role.idle_ends >= LIMITS.idleEnds) {
    failRole(
      run,
      review,
      role,
      `its session ended ${role.idle_ends} turns in a row without calling an sbr_* tool (last turn ${how})`,
    );
    // A failed role must not hold the review open; its ledger entries are
    // simply not called fixed by this review (rules.ts, reconcile).
    finishReviewIfDone(run, review);
    return { ok: true, failed: true };
  }
  role.activity = "Nudged: its turn ended without a report";
  putReview(review);
  appendActivity(run.id, `Watchdog: ${roleId} ended a turn (${how}) without progress; nudged it`, "info");
  try {
    orchestrateSend(sid, roleNudgeMessage(review, roleId));
  } catch (e) {
    failRole(run, review, role, `its session could not be resumed: ${errMsg(e)}`);
    finishReviewIfDone(run, review);
    return { ok: true, failed: true };
  }
  return { ok: true, nudged: true };
}

// ── The environment builder and the findings reviewer ───────────────────────
// Neither holds a review open, so a silent turn is nudged once and then left
// alone: the orchestrator is told through the activity log and can spawn a
// fresh one. The count lives on the session's own index entry.

function helperEnded(run: Run, sid: string, roleId: string, payload: any): Record<string, unknown> {
  const entry = getSessionIndex(sid);
  if (!entry) return { ok: true };
  const idle = (Number((entry as { idle_ends?: number }).idle_ends) || 0) + 1;
  putSessionIndex(sid, { ...entry, idle_ends: idle });
  const how = howEnded(payload);
  if (idle > LIMITS.idleEnds) return { ok: true, given_up: true };
  if (idle >= LIMITS.idleEnds) {
    appendActivity(
      run.id,
      `Watchdog: the ${roleId} session stopped (${how}) without finishing; spawn a fresh one`,
      "failed",
    );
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
