// What carries an AUTONOMOUS run from start to finish with nobody watching
// (docs/WRITER.md, Autonomous Runs). Four things the manual run left to the
// owner:
//
//   advance        what comes next once everybody is done: the arbiter's
//                  queue, the fixes, the last review, the close
//   mayReplace     a silent or lost session is replaced, at most
//                  REPLACE_MAX times per role and round
//   liftLimit      a usage-limit pause ends once the session works again,
//                  and the plugin tries it every PROBE_MS
//   checkSessions  a session the run waits for that went quiet, or is gone
//
// `advance` runs at the end of every tick (flow.ts), so every tool call, page
// poll, turn end and core's `timer.tick` (every ~30 s) moves the run on.
//
// NO LOOP: a run has at most `reviewBound` + 2 reviews (flow.ts refuses to
// create more), a closing run starts one review at most, an entry goes to
// the arbiter at most twice on the same evidence, and a session is replaced
// at most twice per role and round.

import { arbiterBusy, arbiterDoc, pumpArbiter, roundOf } from "./arbiter";
import { fixDeskBusy, getRound, routeOpen, untriaged } from "./fixdesk";
import { changesDone, laterPanes, staged } from "./core";
import { createReview, newId, startObjectReview, startOthers, supersede, tick } from "./flow";
import { objectSessions, objectsBusy } from "./objects";
import { listSessionsBrief, orchestrateSend, sessionEvents, storeDelete, storeGetFresh, storeList, storePut } from "./host";
import { LOCK_MS, isBusyError, runLocked } from "./lock";
import { isFrozen } from "./legacy";
import { AUTONOMOUS_LINE, spawnMessage } from "./prompt";
import { findingRows, ledgerLite } from "./records";
import { writeReport } from "./report";
import { freshFindingsReviewer, freshReviewer } from "./resume";
import { askOriginators, clearRoom, clearRoomFrom, escalateUnowned, owedBy, wakeAfterPause } from "./room";
import { capReason, extended, planBusy, roundWaits, routeRound } from "./rounds";
import { allPanes, closingReasons } from "./rules";
import { targetsBusy } from "./target";
import { pumpSigners, signBusy, signSessions } from "./signoff";
import { failRun, resumeFromPause } from "./runs";
import { latestSeq, tailState } from "./sessionsView";
import { appendActivity, clip, getRun, getSessionIndex, isStorageError, listReviews, listRuns, nowIso, putReview, putRun, requireRun } from "./store";
import { listThreads, settleCommitted, threadsAwaitingCommit, threadsBusy } from "./threads";
import { type Review, type Run, type RunOutcome, LIMITS, drawingModel, isAutonomous, isLedgerSettled, isLive, roleName } from "./types";
import { errMsg } from "./verdict";
import { sendProbe } from "./wake";
import { onAgentEnded, orchestratorHasWork } from "./watchdog";
import { artistBusy } from "./writeTools";

export const REPLACE_MAX = 2;
export const AUTO_MS = {
  /// Reviewers (or the findings reviewer) the orchestrator was asked to spawn
  /// and that never showed up: the plugin starts them itself after this.
  spawn: 5 * 60_000,
  /// Between two tries of a session that hit a usage limit.
  probe: 15 * 60_000,
  /// Between two looks at the sessions the run waits for.
  check: 2 * 60_000,
  /// A session with no turn running and no activity for this long, or with a
  /// turn that shows none for `stuck`, is treated as one more silent turn.
  quiet: 20 * 60_000,
  stuck: 60 * 60_000,
  /// What one timer call may spend.
  timer: 8_000,
} as const;

/// Reviews after which a run goes on to close, whatever is still open.
export function reviewBound(run: Run): number {
  const x = run.extension;
  // Two kinds of reviewer, each with the cap, and a review of the others a round.
  const [base, each] = staged(run) ? [6, 6] : [4, 2];
  return Math.max(base + each * Math.max(1, Number(run.settings.roundCap) || 1), Number(run.review_base) || 0, x ? x.reviews + 4 * x.rounds + 1 : 0);
}

// ── Replacing sessions ──────────────────────────────────────────────────────

/// Count one replacement of a role's session in this round; false when it
/// already had REPLACE_MAX.
export function mayReplace(runId: string, role: string): boolean {
  const run = requireRun(runId);
  const round = roundOf(run);
  const cur = run.replacements?.round === round ? run.replacements : { round, n: {} };
  const n = Number(cur.n[role]) || 0;
  if (n >= REPLACE_MAX) return false;
  run.replacements = { round, n: { ...cur.n, [role]: n + 1 } };
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `The ${roleName(role).toLowerCase()} session stopped; replacing it with a fresh one (${n + 1} of ${REPLACE_MAX})`, "info");
  return true;
}

// ── What core shows of a session ────────────────────────────────────────────

/// The newest events of a session, or null when core will not say.
function tail(sid: string): ReturnType<typeof sessionEvents>["events"] | null {
  try {
    const last = latestSeq(sid);
    return last > 0 ? sessionEvents(sid, Math.max(0, last - 60), 60).events : [];
  } catch (_e) {
    return null;
  }
}

/// Does the session wait for a person to approve a COMMAND? Its newest
/// question is unanswered, and it was not the session's own `ask_user` (core
/// shows both as a `question` event; the tool called just before it tells
/// them apart). Nobody answers an ask_user in an autonomous run, so that is
/// ordinary silence.
export function waitsForApproval(sid: string): boolean {
  const events = tail(sid);
  if (!events || !tailState(events)?.approval_pending) return false;
  const at = events.map((e) => e.kind).lastIndexOf("question");
  const tool = [...events.slice(0, at + 1)].reverse().find((e) => e.kind.startsWith("agent-tool") && e.name);
  return !/ask_?user/i.test(tool?.name ?? "");
}

/// Record (once) that the run waits for a command approval; the caller then
/// neither counts the turn nor replaces the session.
export function approvalHold(run: Run, sid: string, role: string): boolean {
  if (!isAutonomous(run)) return false;
  if (!waitsForApproval(sid)) {
    if (run.approval_wait?.session_id === sid) {
      run.approval_wait = null;
      putRun(run);
    }
    return false;
  }
  if (run.approval_wait?.session_id !== sid) {
    run.approval_wait = { session_id: sid, role, at: nowIso() };
    run.updated_at = nowIso();
    putRun(run);
    appendActivity(run.id, `The ${roleName(role).toLowerCase()} session has a command waiting for approval in Peckboard; its silence is not counted`, "failed");
  }
  return true;
}

// ── Triage ──────────────────────────────────────────────────────────────────

/// The finished review whose findings the findings reviewer still has to
/// set, or null: none, all set, given up on with the model it would get now,
/// or the run is in its last review (whose findings are reported, not worked).
export function triagePending(run: Run): { review: Review; left: string[] } | null {
  if (!isAutonomous(run) || run.closing?.final_review_id || run.closing?.others_review_id) return null;
  const review = [...listReviews(run)].reverse().find((r) => r.status === "done");
  if (!review || !findingRows(run.id, review.id).length) return null;
  if (run.triage?.review_id === review.id && run.triage.given_up && run.triage.model === (drawingModel(run) ?? run.model)) return null;
  if (getRound(run.id, review.id)) return null;
  const left = untriaged(run, review);
  return left.length ? { review, left } : null;
}

/// Entries one findings reviewer triages; the next batch gets a fresh session.
export const TRIAGE_BATCH = 40;

/// The batch of the findings reviewer that asks for its brief: what is left of
/// the one it has, else the next TRIAGE_BATCH entries, pane by pane. Null in a
/// run the owner drives, or when this review has nothing to triage.
export function takeTriageBatch(runId: string, reviewId: string, sid: string): { ids: string[]; waiting: number } | null {
  const run = requireRun(runId);
  if (!isAutonomous(run)) return null;
  const t = triagePending(run);
  if (!t || t.review.id !== reviewId) return null;
  const mine = run.triage?.review_id === reviewId && run.triage.session_id === sid ? run.triage : null;
  const left = new Set(t.left);
  const kept = (mine?.batch ?? []).filter((id) => left.has(id));
  if (kept.length) return { ids: kept, waiting: t.left.length - kept.length };
  const pane = new Map(ledgerLite(runId).map((e) => [e.id, e.pane]));
  const ids = [...t.left].sort((a, b) => (pane.get(a) ?? 0) - (pane.get(b) ?? 0)).slice(0, TRIAGE_BATCH);
  const batches = (run.triage?.review_id === reviewId ? Number(run.triage.batches) || 0 : 0) + 1;
  run.triage = { review_id: reviewId, session_id: sid, batch: ids, batches, left: ids.length, ends: 0, given_up: false };
  putRun(run);
  return { ids, waiting: t.left.length - ids.length };
}

/// The findings reviewer's turn ended in an autonomous run. Its batch is done:
/// a fresh session takes the next one (no replacement). Else what it left is
/// asked for, a turn that set none of it counts, and a session that stops is
/// replaced; past that the triage is over and the rest counts as open, so the
/// arbiter, the fixes, the last review and the report go ahead without it.
export function triagerEnded(run: Run, sid: string): Record<string, unknown> | null {
  const t = triagePending(run);
  if (!t || (run.triage?.review_id === t.review.id && (run.triage.given_up || (run.triage.session_id && run.triage.session_id !== sid)))) return null;
  const was = run.triage?.review_id === t.review.id ? run.triage : { review_id: t.review.id, session_id: sid, left: 0, ends: 0, given_up: false };
  const open = new Set(t.left);
  const mine = (was.batch ?? []).filter((id) => open.has(id));
  if (was.batch?.length && !mine.length) return { ok: true, ...startTriager(run.id, t.review, false), next_batch: true };
  const ends = mine.length && mine.length < was.left ? 0 : was.ends + 1;
  run.triage = { ...was, session_id: sid, left: mine.length, ends };
  putRun(run);
  const ask = mine.length ? mine : t.left.slice(0, TRIAGE_BATCH);
  if (ends < LIMITS.idleEnds) {
    try {
      orchestrateSend(
        sid,
        `Storyboarding run ${run.id}: ${ask.length} entr${ask.length === 1 ? "y" : "ies"} of your batch ${ask.length === 1 ? "is" : "are"} not set yet ` +
          `(${ask.join(", ")}). Set each with sbr_ledger_update ` +
          `(sbr_brief({ review_id: "${t.review.id}", role: "findings_reviewer" }) lists them again), then end your turn. ${AUTONOMOUS_LINE}`,
      );
      return { ok: true, nudged: true };
    } catch (_e) {
      // gone: replaced below
    }
  }
  return { ok: true, ...startTriager(run.id, t.review, true) };
}

function startTriager(runId: string, review: Review, counted: boolean): Record<string, unknown> {
  while (!counted || mayReplace(runId, "findings_reviewer")) {
    counted = true;
    try {
      freshFindingsReviewer(requireRun(runId), review);
      return { replaced: true };
    } catch (e) {
      appendActivity(runId, `A findings reviewer could not be started: ${errMsg(e)}`, "failed");
    }
  }
  const run = requireRun(runId);
  run.triage = { review_id: review.id, session_id: null, left: 0, ends: 0, given_up: true, model: drawingModel(run) ?? run.model };
  putRun(run);
  appendActivity(runId, `${review.label}: no findings reviewer finished the triage; the entries not triaged count as open`, "failed");
  return { given_up: true };
}

/// The orchestrator was asked to spawn sessions that never showed up: the
/// plugin starts them itself.
function spawnMissing(run: Run): void {
  const now = Date.now();
  const review = listReviews(run).find((r) => r.status === "running");
  if (review) {
    if (!review.started_at || now - Date.parse(review.started_at) < AUTO_MS.spawn) return;
    for (const role of Object.values(review.roles)) {
      if (role.session_id || role.status !== "queued") continue;
      try {
        freshReviewer(run, review, role);
        appendActivity(run.id, `No ${role.role} reviewer had started; the plugin started one`, "info");
      } catch (e) {
        role.activity = clip(`Could not be started: ${errMsg(e)}`, LIMITS.activityLine);
        role.status = "failed";
        role.finished_at = nowIso();
        putReview(review);
      }
    }
    return;
  }
  const t = triagePending(run);
  if (!t || (run.triage?.review_id === t.review.id && run.triage.session_id)) return;
  // Right after a resume nobody else was asked for one.
  const resumed = run.resumes?.length ? Date.parse(run.resumes[run.resumes.length - 1].at) : 0;
  const finished = Date.parse(t.review.finished_at ?? "");
  if (!(resumed > finished) && now - finished < AUTO_MS.spawn) return;
  if (run.triage?.review_id === t.review.id && run.triage.given_up) {
    // Given up on another model: a new try, with its own replacements.
    if (run.replacements) delete run.replacements.n.findings_reviewer;
    putRun(run);
    appendActivity(run.id, `${t.review.label}: the triage starts again on ${drawingModel(run) ?? run.model}; ${t.left.length} entries wait`, "info");
  }
  startTriager(run.id, t.review, false);
}

// ── The way to the end ──────────────────────────────────────────────────────

/// No more change reviews: from here the arbiter clears its queue, one last
/// review runs if anything changed since the last full one, and the run
/// closes.
export function startClosing(run: Run, reason: string): void {
  if (run.closing) return;
  run.closing = { reason: clip(reason, LIMITS.activityLine), at: nowIso(), final_review_id: null };
  run.now = clip(`Closing: ${reason}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, run.now, "info");
}

/// Did anything change since the last review of every pane?
function changedSinceFull(run: Run, reviews: Review[]): boolean {
  if (reviews.some((r) => r.status === "batching")) return true;
  // In extra rounds a change review of every pane counts too: its findings are
  // as fresh as a last review's would be.
  const full = [...reviews].reverse().find((r) => r.status === "done" && (r.kind === "full" || r.kind === "final" || (!!run.extension && !r.stage && r.scope.length >= run.pane_count)));
  if (!full) return true;
  return full.sb_rev !== run.sb_rev || full.env_rev !== run.env_rev || (full.looks_rev !== undefined && full.looks_rev !== (Number(run.looks_rev) || 0));
}

function startLastReview(run: Run, reviews: Review[]): boolean {
  let review: Review;
  const waiting = reviews.filter((r) => r.status === "batching");
  try {
    review = createReview(run, "final", allPanes(run.pane_count), waiting.flatMap((r) => r.change_ids), null);
  } catch (e) {
    if (isStorageError(e)) throw e;
    appendActivity(run.id, `The last review could not start: ${errMsg(e)}`, "failed");
    return false;
  }
  for (const r of waiting) supersede(run, r, review.id);
  run.closing!.final_review_id = review.id;
  run.phase = "review";
  run.active_review_id = review.id;
  run.now = clip(`Last review on every pane (storyboard r${run.sb_rev}, environment r${run.env_rev})`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Last review started on all ${run.pane_count} panes: ${run.closing!.reason}`, "info");
  try {
    if (run.session_id) orchestrateSend(run.session_id, spawnMessage(run, review));
  } catch (_e) {
    // the plugin starts the reviewers itself (spawnMissing)
  }
  return true;
}

function closeRun(run: Run, reviews: Review[], reason: string): void {
  const last = [...reviews].reverse().find((r) => r.status === "done" && (r.kind === "final" || r.kind === "full")) ?? null;
  const open = ledgerLite(run.id).filter((e) => !isLedgerSettled(e.status)).length;
  // `clear` is the closing rules' word; a last review that filed something
  // since settled is clear too, one whose reviewer failed is not.
  const failed = last ? Object.values(last.roles).filter((r) => r.status === "failed").length : 0;
  const strict = last && last.kind === "final" ? closingReasons(last, Object.values(last.roles), []).length === 0 : false;
  const outcome: RunOutcome = !open && (strict || !failed) ? "clear" : "closed_with_open_findings";
  finishRun(run, outcome, reason, open);
}

/// Close with an outcome and the report.
export function finishRun(run: Run, outcome: RunOutcome, reason: string, open: number): void {
  run.status = "closed";
  run.phase = "close";
  run.outcome = outcome;
  run.owner_reason = null;
  run.owner_pause = null;
  run.approval_wait = null;
  run.open_findings = open;
  run.now = clip(outcome === "clear" ? `Closed, all clear: ${reason}` : `Closed with ${open} open finding${open === 1 ? "" : "s"}: ${reason}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, run.now, "done");
  const owed = staged(run) ? laterPanes(run).length : 0;
  if (owed) appendActivity(run.id, `The other reviewers did not see ${owed} pane${owed === 1 ? "" : "s"} as they are now: the core reviewers still had findings open`, "info");
  writeReport(run, { outcome, reason });
  // The room was for getting here; the ledger and the report keep what was decided.
  clearRoomFrom(run, true);
  clearRoom(run, 400);
}

/// Is any proposal still waiting for its originator (or a dispute for its
/// proposer)?
function roomWaits(run: Run): boolean {
  return ledgerLite(run.id).some((e) => e.pending_resolution && !e.pending_resolution.escalated && e.status !== "needs-decision" && !isLedgerSettled(e.status));
}

/// Keep a change review's window open while more changes for it are being
/// made: the fix desk paints, the arbiter judges images, the artist redraws.
export function holdsBatch(run: Run): boolean {
  if (!isAutonomous(run)) return false;
  return !!run.closing || !!run.plan_job || !!run.target_job || !!run.object_job || roundWaits(run) || fixDeskBusy(run) || artistBusy(run) || signBusy(run) || arbiterBusy(run) || planThreadOpen(run);
}

/// A thread that may change the set plan: its commit would stop a review that
/// starts now (1.25.1). Threads end by themselves, so this does too.
function planThreadOpen(run: Run): boolean {
  return run.settings.sign_off !== false && threadsBusy(run);
}

let advancing = false;

/// The next step of an autonomous run, if it is the plugin's to take.
export function advance(given: Run): void {
  if (advancing || !isAutonomous(given) || !isLive(given) || isFrozen(given.id)) return;
  advancing = true;
  try {
    step(requireRun(given.id));
  } finally {
    advancing = false;
    const now = getRun(given.id);
    if (now) {
      for (const k of Object.keys(given)) if (!(k in now)) delete (given as any)[k];
      Object.assign(given, now);
    }
  }
}

function step(first: Run): void {
  let run = first;
  pumpSigners(run);
  run = requireRun(run.id);
  pumpArbiter(run, () => mayReplace(run.id, "arbiter"));
  run = requireRun(run.id);
  if (run.status !== "reviewing") return;
  spawnMissing(run);
  run = requireRun(run.id);
  let reviews = listReviews(run);
  // The hard bound holds whatever is under way: a change that keeps
  // superseding the last one never lets a review finish.
  if (!run.closing && reviews.length >= reviewBound(run)) startClosing(run, `${reviews.length} reviews have run, the most this run may have`);
  if (reviews.some((r) => r.status === "running")) return;
  if (!reviews.some((r) => r.kind === "full" && r.status === "done")) return;

  // The round cap or an entry that came back twice: also for a run resumed
  // past either.
  if (!run.closing) {
    const why = capReason(run, ledgerLite(run.id), changesDone(run));
    if (why) startClosing(run, why);
  }
  // A decided change that is committed but was never recorded.
  if (settleCommitted(run.id)) {
    run = requireRun(run.id);
    reviews = listReviews(run);
  }
  if (triagePending(run)) return;
  if (run.asks_due) {
    askOriginators(run);
    run = requireRun(run.id);
  }
  // Proposals nobody can answer go to the arbiter, which starts at once.
  if (escalateUnowned(run)) {
    run = requireRun(run.id);
    pumpArbiter(run, () => mayReplace(run.id, "arbiter"));
    run = requireRun(run.id);
  }
  if (signBusy(run) || arbiterBusy(run) || roomWaits(run) || threadsBusy(run) || artistBusy(run) || fixDeskBusy(run)) return;

  if (!run.closing && startOthers(run)) return;
  if (!run.closing) {
    // Before a waiting change review starts, so its fixes join it.
    if (objectsBusy(run)) return;
    run = requireRun(run.id);
    if (extended(run)) {
      if (startObjectReview(run)) return;
      run = requireRun(run.id);
      if (planBusy(run)) return;
      run = requireRun(run.id);
      // One agreed picture per pane before any of them is painted (target.ts).
      if (targetsBusy(run)) return;
      run = requireRun(run.id);
      if (routeRound(run)) return;
    } else if (routeOpen(run)) return;
    run = requireRun(run.id);
    reviews = listReviews(run);
  }
  if (!run.closing) {
    if (reviews.some((r) => r.status === "batching")) return;
    const open = ledgerLite(run.id).filter((e) => !isLedgerSettled(e.status)).length;
    if (!open) {
      // The final review starts by itself (flow.ts); one that already ran on
      // these revisions and did not close the run ends it here.
      if (!reviews.some((r) => r.kind === "final" && r.status === "done" && r.sb_rev === run.sb_rev && r.env_rev === run.env_rev)) return;
      startClosing(run, "the final review is done and every finding is settled");
    } else {
      startClosing(run, `no more fixes can be made for the ${open} open finding${open === 1 ? "" : "s"}`);
    }
  }
  const closing = run.closing!;
  if (!closing.final_review_id && changedSinceFull(run, reviews) && startLastReview(run, reviews)) return;
  // Core findings are left, but the others look once at what changed (1.24.9).
  run = requireRun(run.id);
  if (!run.closing!.others_review_id && startOthers(run, true)) return;
  closeRun(requireRun(run.id), listReviews(run), closing.reason);
}

// ── Usage limits ────────────────────────────────────────────────────────────

/// The session a usage-limit pause waits for ended a turn that was not
/// another limit: it works again. The run goes on, and every other session
/// that hit a limit meanwhile is told to.
export function liftLimit(run: Run, sid: string): boolean {
  const pause = run.owner_pause;
  if (!pause?.auto || pause.kind !== "usage_limit" || pause.session_id !== sid) return false;
  const also = (pause.also ?? []).filter((s) => s !== sid);
  if (!resumeFromPause(run, sid)) return false;
  wakeAfterPause(run, [sid]);
  for (const s of also) {
    try {
      orchestrateSend(s, `Storyboarding run ${run.id} goes on. Your last turn stopped on a usage limit: carry on where you were and finish your part. ${AUTONOMOUS_LINE}`);
    } catch (_e) {
      // checkSessions finds it gone
    }
  }
  return true;
}

function probeLimit(run: Run): void {
  const pause = run.owner_pause;
  if (!pause?.auto || pause.kind !== "usage_limit") return;
  const last = Date.parse(pause.probed_at ?? run.updated_at);
  if (Date.now() - last < AUTO_MS.probe) return;
  run.owner_pause = { ...pause, probed_at: nowIso() };
  putRun(run);
  try {
    sendProbe(pause.session_id, `Storyboarding run ${run.id}: your last turn stopped on a usage limit. If you can work again, carry on where you were and finish your part. ${AUTONOMOUS_LINE}`);
  } catch (_e) {
    // Gone: the run goes on, and the session is replaced as a lost one.
    liftLimit(run, pause.session_id);
    onAgentEnded({ session_id: pause.session_id, outcome: "completed", reason: "the session no longer exists" });
  }
}

// ── Lost and quiet sessions ─────────────────────────────────────────────────

/// Every session the run waits for right now.
function awaited(run: Run): Set<string> {
  const out = new Set<string>();
  const add = (s: string | null | undefined) => {
    if (s) out.add(s);
  };
  const reviews = listReviews(run);
  if (orchestratorHasWork(run, reviews)) add(run.session_id);
  const review = reviews.find((r) => r.status === "running");
  for (const r of Object.values(review?.roles ?? {})) if (r.status === "queued" || r.status === "live") add(r.session_id);
  if (artistBusy(run)) add(run.artist_session_id);
  const desk = [...reviews].reverse().map((r) => getRound(run.id, r.id)).find((r) => r?.status === "working");
  add(desk?.session_id);
  if (triagePending(run)) add(run.triage?.session_id);
  const doc = arbiterDoc(run.id);
  if (doc.status === "working") add(doc.session_id);
  if (threadsAwaitingCommit(run.id).length || (run.phase === "environment" && !run.env_rev)) add(run.env_session_id);
  add(run.plan_job?.session_id);
  for (const s of objectSessions(run)) add(s);
  for (const s of signSessions(run)) add(s);
  for (const e of ledgerLite(run.id)) add(owedBy(run, e));
  for (const t of listThreads(run.id)) {
    if (t.status !== "open") continue;
    if (t.ruling_requested) add(t.ruling_requested.session_id);
    else for (const p of t.participants) if (p.active && !t.round_posted.includes(p.session_id)) add(p.session_id);
  }
  return out;
}

function msOf(v: unknown): number {
  if (typeof v !== "string" || !v) return NaN;
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(" ", "T")}Z`);
}

/// A turn end that never came (the session was deleted, its process died, or
/// Peckboard restarted under it): the watchdog is told as if it had, which
/// nudges, counts and replaces as for any silent session.
export function checkSessions(run: Run, seen: Map<string, unknown>): string[] {
  const told: string[] = [];
  if (!seen.size) return told;
  for (const sid of awaited(run)) {
    const now = getRun(run.id);
    if (!now || !isLive(now)) break;
    if (!getSessionIndex(sid)) continue;
    let reason = "";
    if (!seen.has(sid)) reason = "the session no longer exists";
    else {
      const idle = Date.now() - msOf(seen.get(sid));
      if (!(idle > AUTO_MS.quiet)) continue;
      const open = tailState(tail(sid))?.turn_open;
      if (open && idle < AUTO_MS.stuck) continue;
      reason = `no activity for ${Math.round(idle / 60000)} minutes`;
    }
    told.push(sid);
    onAgentEnded({ session_id: sid, outcome: "completed", reason });
  }
  return told;
}

/// `missed_end/<id>`: a session's turn end whose run stayed busy (lib.ts). Kept
/// under a key of its own, which needs no lock, and told on the next timer.
export const MISSED_END = "missed_end";

export function keepMissedEnd(runId: string, payload: any): void {
  storePut(MISSED_END, newId("me"), { run_id: runId, payload: { session_id: payload?.session_id, outcome: payload?.outcome, reason: payload?.reason }, at: nowIso() });
}

function tellMissedEnds(): void {
  for (const { key, value } of storeList(MISSED_END)) {
    try {
      runLocked(String(value?.run_id), LOCK_MS.timer, () => {
        // Another timer call may have told it meanwhile.
        if (storeGetFresh(MISSED_END, key) === null) return;
        storeDelete(MISSED_END, key);
        onAgentEnded(value.payload);
      });
    } catch (e) {
      if (!isBusyError(e)) throw e;
    }
  }
}

const checked = new Map<string, number>();

/// Core's `timer.tick`: every live autonomous run moves on, and a usage-limit
/// pause is tried again. A run paused before 1.10.0 is left alone.
export function onTimer(): Record<string, unknown> {
  const started = Date.now();
  let seen: Map<string, unknown> | null = null;
  const out: string[] = [];
  tellMissedEnds();
  for (const listed of listRuns()) {
    if (Date.now() - started > AUTO_MS.timer) break;
    if (!isAutonomous(listed) || isFrozen(listed.id)) continue;
    if (listed.status !== "needs-owner" && !isLive(listed)) continue;
    const check = isLive(listed) && started - (checked.get(listed.id) ?? 0) >= AUTO_MS.check;
    if (check && !seen) {
      try {
        seen = new Map(listSessionsBrief().map((s) => [s.session_id, s.last_activity]));
      } catch (_e) {
        seen = new Map(); // unknown: nobody is called gone on a failed read
      }
    }
    // One run at a time, each under its own lock. A run that is busy is being
    // moved on by whoever has it.
    try {
      runLocked(listed.id, LOCK_MS.timer, () => {
        const run = getRun(listed.id);
        if (run?.status === "needs-owner") probeLimit(run);
        if (!run || !isLive(run)) return;
        out.push(run.id);
        tick(run);
        if (!check) return;
        checked.set(run.id, started);
        checkSessions(requireRun(run.id), seen!);
      });
    } catch (e) {
      if (!isBusyError(e)) throw e;
    }
  }
  return { ok: true, runs: out };
}

/// Tests: forget when each run was last looked at.
export function forgetChecks(): void {
  checked.clear();
}

/// End a run whose session cannot be kept running, with a partial report.
export function failUnreplaced(run: Run, role: string, why: string): Record<string, unknown> {
  failRun(requireRun(run.id), `the ${roleName(role).toLowerCase()} could not be kept running (${REPLACE_MAX} replacements): ${why}`);
  return { ok: true, failed: true };
}
