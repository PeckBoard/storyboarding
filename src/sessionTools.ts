// The tools a run's own sessions report through (PLAN.md, MCP Tools):
//
//   sbr_set_panes      orchestrator          register panes, ingest images
//   sbr_phase          orchestrator          progress text; starts round 1
//   sbr_submit_change  any session, page     record a change → change review
//   sbr_brief          reviewers             everything a reviewer needs
//   sbr_pane_start     reviewers             the pane it is on
//   sbr_pane_done      reviewers             that pane's result
//   sbr_finding        reviewers             one problem
//   sbr_report         reviewers             the role's view data
//   sbr_ledger_update  findings reviewer (never the orchestrator)
//
// The calling session is resolved through `session_index`, which core's
// verified tool context gives us, so a role cannot claim to be another. Every
// accepted call also ticks the run's clock, which is how a batch window that
// closed is acted on without a timer (flow.ts).
// `sbr_env_get` / `sbr_env_upsert` / `sbr_env_commit` / `sbr_geo_checks` are
// in `envTools.ts`, and the two places they reach into this card's code are
// `envScope` in flow.ts (scope persistence from the model) and `geoBrief`
// below (the computed results a brief carries).

import { storyLines } from "./story";
import { objectsBrief } from "./objects";
import { exampleAnswer, exampleArg, exampleOp, saveExample } from "./examples";
import { EXAMPLE_SCHEMA } from "./exampleSchema";
import { findTicket } from "./fixdesk";
import { guidePicture, nearSides } from "./guides";
import { geoBlock, geoForReview, rolesWithGeo } from "./geo";
import { readFileBase64 } from "./host";
import { contentId, imageSize, mimeOf } from "./image";
import { LOCK_MS, isBusyError, runLocked } from "./lock";
import {
  type ChangeInput,
  type FindingInput,
  activeReview,
  bumpRoleProgress,
  bumpRunProgress,
  createReview,
  confirmComputed,
  finishReviewIfDone,
  recordComputedFindings,
  recordFinding,
  settleRole,
  submitChange,
  tick,
} from "./flow";
import {
  ROLE_BRIEFS,
  findingsReviewerInstructions,
  SHOT_PLAN_ROLES,
  FRAMING_PLAN_ROLES,
  reportShape,
  reviewerInstructions,
  spawnMessage,
  writeModeReviewerLines,
} from "./prompt";
import { allPanes, matchLedger, openCount, sceneOf } from "./rules";
import { findingsLite, getLedgerEntry, ledgerLite, ledgerLiteMap } from "./records";
import { assertMayReraise, originatorOf, requestLedgerStatus, settledRationales } from "./room";
import type { LedgerLite } from "./types";
import { assertRelPath } from "./validate";
import { correctFix, noteTriaged } from "./fixdesk";
import { fixTexts } from "./rounds";
import { fixImageSha, noteLooked } from "./arbiter";
import { noteSignLook, signsAs } from "./signoff";
import { takeTriageBatch } from "./autopilot";
import { similarFinder } from "./similar";
import { type SweepItem, owedText, planSweep, startSweep, sweepAsk, sweepsOwed } from "./sweep";
import { validateReport } from "./schemas";
import { assertLooksForReview, characterLookLines, looksForPanes } from "./looks";
import {
  appendActivity,
  clip,
  getImageMeta,
  getPanes,
  getReport,
  getReview,
  getShotPlan,
  getChange,
  listReviews,
  listRuns,
  nowIso,
  putImage,
  readImage,
  clearSessionIdle,
  putPanes,
  putReport,
  putReview,
  putRun,
  putSessionIndex,
  getSessionIndex,
  requireRun,
} from "./store";
import {
  type Pane,
  type Review,
  type ReviewerRole,
  type Role,
  type RoleState,
  type Run,
  type SessionIndex,
  LEDGER_SETTABLE,
  LIMITS,
  PANE_RESULTS,
  PHASES,
  REVIEWER_ROLES,
  SEVERITIES,
  WRITE_PHASES,
  isRoleDone,
  roleName,
  decider,
  isAutonomous,
  runMode,
} from "./types";
import {
  argsOf,
  boxArg,
  idList,
  intArg,
  intList,
  isObj,
  onlyKeys,
  optBool,
  optString,
  paneArg,
  pointArg,
  reqEnum,
  reqString,
  str,
} from "./validate";

// ── Caller resolution ───────────────────────────────────────────────────────

/// The verified calling session id core puts in the tool context.
export function callerSessionId(context: any): string {
  return str(context?.sessionId) || str(context?.session_id);
}

export function callerOf(context: any): { sid: string; entry: ReturnType<typeof getSessionIndex> } {
  const sid = callerSessionId(context);
  if (!sid) {
    throw new Error(
      "this call has no session context, so the plugin cannot tell which run session you are; " +
        "call it from the session the orchestrator spawned for this role",
    );
  }
  return { sid, entry: getSessionIndex(sid) };
}

/// The run of a session with a `session_index` entry, refusing any other
/// caller by name.
export function runOfSession(context: any, allowed: Role[], action: string): { run: Run; sid: string; role: Role } {
  const { sid, entry } = callerOf(context);
  if (!entry) {
    throw new Error(
      `only a storyboarding run's own sessions can ${action}; this session is not one of them. ` +
        "The orchestrator spawns a session per role and each one registers itself on its first call.",
    );
  }
  if (!allowed.includes(entry.role)) {
    throw new Error(
      `this session is the ${entry.role} of run ${entry.run_id} and cannot ${action}; ` +
        `that is for: ${allowed.join(", ")}`,
    );
  }
  const run = requireRun(entry.run_id);
  tick(run);
  return { run: requireRun(run.id), sid, role: entry.role };
}

/// The run a review belongs to. A reviewer's first call has no
/// `session_index` entry yet, so the review is looked up through the runs.
function findRunByReview(reviewId: string): Run {
  const id = str(reviewId);
  if (!id) throw new Error("review_id is required");
  const run = listRuns().find((r) => (r.review_ids ?? []).includes(id));
  if (!run) {
    throw new Error(
      `review ${id} is not a storyboarding review; use the review_id from the prompt the ` +
        "orchestrator spawned you with",
    );
  }
  return run;
}

function requireReview(run: Run, reviewId: string): Review {
  const review = getReview(run.id, reviewId);
  if (!review) throw new Error(`review ${reviewId} is not a review of run ${run.id}`);
  return review;
}

function requireRunningReview(run: Run, review: Review): Review {
  if (review.status === "batching") {
    const left = Math.max(0, Math.round(((review.batch_deadline ?? 0) - Date.now()) / 1000));
    throw new Error(
      `${review.label} has not started yet: it is still batching changes for about ${left}s. ` +
        "End your turn; the orchestrator spawns the reviewers when it starts.",
    );
  }
  if (review.status !== "running") {
    throw new Error(
      `${review.label} is ${review.status}; stop work on it and end your turn` +
        (review.superseded_by ? ` (it was superseded by ${review.superseded_by})` : ""),
    );
  }
  return review;
}

/// The reviewer role state of the calling session inside its review.
export function reviewerContext(
  context: any,
  action: string,
): { run: Run; review: Review; role: RoleState; sid: string } {
  const { sid, entry } = callerOf(context);
  if (!entry || !entry.review_id || !(REVIEWER_ROLES as readonly string[]).includes(entry.role)) {
    throw new Error(
      `only a reviewer session can ${action}; call sbr_brief({ review_id, role }) first — that is ` +
        "what registers you as a reviewer of a review",
    );
  }
  const run = requireRun(entry.run_id);
  tick(run);
  const fresh = requireRun(run.id);
  const review = requireRunningReview(fresh, requireReview(fresh, entry.review_id));
  const role = review.roles[entry.role];
  if (!role) throw new Error(`${entry.role} is not a reviewer of ${review.label}`);
  // A role that has reported is finished for the page's purposes, but its
  // review is still running and the LEDGER is only shown to it after that
  // first report (PLAN.md, Flow Rules): refusing it here would make "report
  // one again only if you can still see it" impossible, which is what the
  // card 5 run hit. Only a role the watchdog failed, or one a supersede
  // stopped, is really over.
  if (role.status === "failed" || role.status === "stopped") {
    throw new Error(
      `your part of ${review.label} is ${role.status}; end your turn. A new round gets a fresh ` +
        "session.",
    );
  }
  if (Number(role.replaced) > 0 && role.session_id && role.session_id !== sid) {
    throw new Error(`a fresh session took over your part of ${review.label}; end your turn`);
  }
  return { run: fresh, review, role, sid };
}

/// Write the review and settle the role and the review if they are finished.
export function afterReviewerCall(run: Run, review: Review, role: RoleState): void {
  bumpRoleProgress(role);
  settleRole(review, role);
  putReview(review);
  finishReviewIfDone(run, review);
}

function paneLabels(run: Run, review: Review, indexes: number[]): string[] {
  const panes = getPanes(run.id, review.sb_rev);
  return indexes.map((i) => panes[i]?.label ?? `pane ${i}`);
}

function requireInScope(review: Review, pane: number): void {
  if (!review.scope.includes(pane)) {
    throw new Error(
      `pane ${pane} is not in ${review.label}'s scope; the panes in scope are ` +
        `${review.scope.join(", ") || "none"}`,
    );
  }
}

// ── sbr_set_panes ───────────────────────────────────────────────────────────

const PANE_FIELDS = ["label", "page", "box", "image", "page_image", "sha", "page_sha"];

function shaArg(entry: Record<string, any>, field: string, where: string): string {
  const v = optString(entry, field, 128, where);
  if (!v) return "";
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(v)) {
    throw new Error(`${where}.${field} must be a content hash (8–128 letters, digits, '-' or '_')`);
  }
  return v;
}

/// Read one folder file and store it as an `img/` chunk set, once per content
/// hash. Returns the sha the pane refers to.
export function ingest(
  path: string,
  wantSha: string,
  where: string,
  cache: Map<string, string>,
  counts: { stored: number; reused: number },
): string {
  const seen = cache.get(path);
  if (seen) return seen;
  // The file type is checked before the read: the page shows these bytes as a
  // `data:` URL, so a file it cannot show is refused without reading a
  // megabyte first.
  const mime = mimeOf(path);
  let bytes;
  try {
    bytes = readFileBase64(path);
  } catch (e) {
    throw new Error(
      `${where}: '${path}' could not be read from the run's folder: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!bytes.base64) throw new Error(`${where}: '${path}' is empty`);
  if (bytes.truncated || bytes.size > LIMITS.imageBytes) {
    throw new Error(
      `${where}: '${path}' is ${bytes.size} bytes, over the ${LIMITS.imageBytes}-byte limit for one ` +
        "image; shrink it (a 1600 px wide PNG is plenty) and register it again",
    );
  }
  const sha = wantSha || contentId(bytes.base64);
  cache.set(path, sha);
  if (getImageMeta(sha)) {
    counts.reused++;
    return sha;
  }
  const size = imageSize(bytes.base64);
  putImage(sha, { mime, width: size.width, height: size.height }, bytes.base64);
  counts.stored++;
  return sha;
}

export function toolSetPanes(args: any, context: any): unknown {
  const { run } = runOfSession(context, ["orchestrator"], "register panes");
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; panes cannot be registered`);
  }
  if (runMode(run) === "write") {
    throw new Error(
      "this is a write-mode run: the plugin registers the panes itself from the artist's drawings " +
        "(sbr_pane_drawn), so do not call sbr_set_panes",
    );
  }
  const a = argsOf(args, ["panes", "note"]);
  return registerPanes(run, a.panes, optString(a, "note", LIMITS.summary));
}

/// Register a storyboard revision from `sbr_set_panes`-shaped pane entries:
/// validate, ingest each image, write the revision. Write mode's ingest of
/// the drawn panes goes through here too (writeTools.ts), with `seed`
/// mapping each pane file to the image sha it was already stored under, so
/// no file is read twice.
export function registerPanes(
  run: Run,
  rawPanes: unknown,
  note: string,
  seed?: Map<string, string>,
): {
  sb_rev: number;
  pane_count: number;
  images: { stored: number; reused: number };
  panes: { index: number; label: string; page: number; scene: string }[];
  next: string;
} {
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; panes cannot be registered`);
  }
  const panesIn = rawPanes;
  if (!Array.isArray(panesIn) || panesIn.length === 0) {
    throw new Error("panes is required: one entry per pane, in the storyboard's order");
  }
  if (panesIn.length > LIMITS.panes) {
    throw new Error(`panes has ${panesIn.length} entries, over the limit of ${LIMITS.panes}`);
  }

  const cache = new Map<string, string>(seed ?? []);
  const counts = { stored: 0, reused: 0 };
  const items: Pane[] = [];
  const labels = new Set<string>();
  for (const [i, raw] of (panesIn as unknown[]).entries()) {
    const where = `panes[${i}]`;
    if (!isObj(raw)) throw new Error(`${where} must be an object`);
    onlyKeys(raw, PANE_FIELDS, where);
    const label = reqString(raw, "label", LIMITS.paneLabel, where);
    if (labels.has(label)) throw new Error(`${where}.label '${label}' is used by an earlier pane`);
    labels.add(label);
    const page = intArg(raw, "page", 0, 10000, where) ?? 0;
    const box = boxArg(raw, "box", where);
    const imagePath = raw.image === undefined || raw.image === null || raw.image === ""
      ? ""
      : assertRelPath(`${where}.image`, raw.image);
    const pagePath = raw.page_image === undefined || raw.page_image === null || raw.page_image === ""
      ? ""
      : assertRelPath(`${where}.page_image`, raw.page_image);
    if (!imagePath && !pagePath) {
      throw new Error(
        `${where} needs image (the pane's own file) or page_image (the page it is drawn on)`,
      );
    }
    if (!imagePath && pagePath && !box) {
      throw new Error(`${where}.box is required when the pane is cut out of a page image`);
    }
    const image = imagePath
      ? ingest(imagePath, shaArg(raw, "sha", where), where, cache, counts)
      : null;
    const pageImage = pagePath
      ? ingest(pagePath, shaArg(raw, "page_sha", where), where, cache, counts)
      : null;
    items.push({
      index: i,
      label,
      page,
      box,
      image,
      page_image: pageImage,
      image_path: imagePath || null,
      page_image_path: pagePath || null,
      scene: sceneOf(label),
    });
  }

  const sbRev = (Number(run.sb_rev) || 0) + 1;
  putPanes(run.id, sbRev, items);
  run.sb_rev = sbRev;
  run.pane_count = items.length;
  if (run.phase === "intake") run.phase = "environment";
  run.now = clip(note || `Storyboard r${sbRev}: ${items.length} panes registered`, LIMITS.activityLine);
  bumpRunProgress(run);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(
    run.id,
    `Storyboard r${sbRev}: ${items.length} panes registered (${counts.stored} images stored, ${counts.reused} reused)`,
    "info",
  );
  return {
    sb_rev: sbRev,
    pane_count: items.length,
    images: counts,
    panes: items.map((p) => ({ index: p.index, label: p.label, page: p.page, scene: p.scene })),
    next:
      run.phase === "environment"
        ? "Call sbr_phase({ phase: \"review\" }) when the panes (and the environment, if this build " +
          "has the environment tools) are in place: that freezes the revisions and creates round 1."
        : "A new storyboard revision is registered. Record what changed with sbr_submit_change so the " +
          "right panes are re-reviewed.",
  };
}

// ── sbr_phase ───────────────────────────────────────────────────────────────

/// Words that judge a finding. The orchestrator's notes are progress text
/// only: while a review or a ledger entry is open, a note with one of these
/// is refused (case-insensitive, whole words; inflections like "waived",
/// "ignoring" count).
export const ORCHESTRATOR_JUDGEMENT_TERMS = [
  "false positive",
  "not a real issue",
  "acceptable",
  "intentional",
  "waive",
  "ignore",
  "dismiss",
  "justified",
  "by design",
] as const;

const JUDGEMENT_RE = new RegExp(
  `\\b(?:${ORCHESTRATOR_JUDGEMENT_TERMS.map((t) => {
    const base = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    const stem = /e$/.test(t) && !/\s/.test(t) ? `|${base.slice(0, -1)}ing` : "";
    return `${base}(?:s|d|ed|ing|ly)?${stem}`;
  }).join("|")})\\b`,
  "i",
);

/// The judgement term in `note`, or null.
export function judgementIn(note: string): string | null {
  const m = JUDGEMENT_RE.exec(note ?? "");
  return m ? m[0] : null;
}

/// A review still at work, or a ledger entry still open or waiting on the owner.
function findingsOpen(run: Run): boolean {
  if (listReviews(run).some((r) => r.status === "running" || r.status === "batching")) return true;
  return ledgerLite(run.id).some((e) => unsettled(e.status));
}

export function toolPhase(args: any, context: any): unknown {
  const { run } = runOfSession(context, ["orchestrator"], "report the phase");
  const a = argsOf(args, ["phase", "note"]);
  const phase = reqEnum(a, "phase", PHASES);
  const note = optString(a, "note", LIMITS.summary);
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; there is no phase to report`);
  }
  const judged = note ? judgementIn(note) : null;
  if (judged && findingsOpen(run)) {
    throw new Error(
      `the orchestrator does not judge findings; the findings reviewer or ${decider(run)} decides. The note says ` +
        `"${judged}": an sbr_phase note is progress text only (what you are doing), never a view on a finding`,
    );
  }
  if ((WRITE_PHASES as readonly string[]).includes(phase)) {
    if (runMode(run) !== "write") {
      throw new Error(`phase ${phase} belongs to write mode; this run reviews an existing storyboard`);
    }
    if (phase !== run.phase) {
      throw new Error(
        `phase ${phase} is set by its own tool (sbr_manuscript_set → shot_plan, sbr_shot_plan_set → ` +
          `environment, sbr_draw_start → drawing); the run is in ${run.phase}`,
      );
    }
  }
  if (phase === "review" && runMode(run) === "write" && !listReviews(run).some((r) => r.kind === "full")) {
    throw new Error(
      `in write mode round 1 starts by itself once the artist has drawn every pane ` +
        `(${Number(run.drawn) || 0} drawn so far); do not call sbr_phase review — call sbr_draw_start ` +
        "if drawing has not started, then wait",
    );
  }

  let review: Review | null = null;
  let started = false;
  if (phase === "review") {
    const reviews = listReviews(run);
    const full = reviews.find((r) => r.kind === "full");
    if (!full) {
      if (run.pane_count <= 0) {
        throw new Error(
          "no panes are registered yet, so there is nothing to review; call sbr_set_panes first",
        );
      }
      assertLooksForReview(run);
      review = createReview(run, "full", allPanes(run.pane_count), [], null);
      started = true;
      run.status = "reviewing";
    } else {
      review = full;
    }
  }

  // A note in the phase the run is already in moves nothing on: the watchdog
  // tells that apart from real progress (`note_seq`), so an orchestrator that
  // gives up with a note while the run waits on it pauses the run for the
  // owner instead of leaving it idle.
  const noteOnly = phase === run.phase && phase !== "review";
  run.phase = phase;
  run.now = clip(note || `Phase: ${phase}`, LIMITS.activityLine);
  bumpRunProgress(run);
  if (noteOnly) run.note_seq = run.progress_seq;
  run.updated_at = nowIso();
  putRun(run);
  if (note) appendActivity(run.id, note, "info");
  else appendActivity(run.id, `Phase: ${phase}`, "info");

  if (started && review) {
    appendActivity(run.id, `${review.label} started on all ${run.pane_count} panes`, "info");
    return {
      run: { id: run.id, status: run.status, phase: run.phase, sb_rev: run.sb_rev, env_rev: run.env_rev },
      review: {
        id: review.id,
        kind: review.kind,
        label: review.label,
        scope: review.scope,
        sb_rev: review.sb_rev,
        env_rev: review.env_rev,
      },
      spawn: Object.values(review.roles).map((r) => ({
        role: r.role,
        model: r.model,
        prompt: `Call sbr_brief({ review_id: "${review!.id}", role: "${r.role}" }) and do exactly what it says.`,
      })),
      next: spawnMessage(run, review),
    };
  }
  return {
    run: { id: run.id, status: run.status, phase: run.phase, sb_rev: run.sb_rev, env_rev: run.env_rev },
    review: review ? { id: review.id, label: review.label, status: review.status } : null,
    next:
      phase === "review" && review
        ? `${review.label} already exists (${review.status}); wait for the plugin to tell you what to do next.`
        : "Noted. Carry on with your system prompt.",
  };
}

// ── sbr_submit_change ───────────────────────────────────────────────────────

/// Ledger statuses still waiting on work or on a decision.
function unsettled(status: string): boolean {
  return status === "open" || status === "needs-decision";
}

export function toolSubmitChange(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "summary", "panes", "env_touched", "items", "set_states", "ledger_ids"]);
  const { sid, entry } = callerOf(context);
  if (entry?.role === "arbiter") throw new Error("the arbiter records no change: it decides the case it was given with sbr_arbiter_decide");
  const runId = str(a.run_id) || entry?.run_id || "";
  if (!runId) {
    throw new Error("run_id is required: this session does not belong to a storyboarding run");
  }
  if (entry && a.run_id && str(a.run_id) !== entry.run_id) {
    throw new Error(`this session belongs to run ${entry.run_id} and cannot record a change on ${str(a.run_id)}`);
  }
  const run = requireRun(runId);
  const input: ChangeInput = {
    summary: reqString(a, "summary", LIMITS.summary),
    panes: intList(a, "panes", 0, Math.max(0, run.pane_count - 1), LIMITS.panes),
    env_touched: optBool(a, "env_touched", false),
    items: idList(a, "items", 200),
    set_states: idList(a, "set_states", 200),
    ledger_ids: idList(a, "ledger_ids", LIMITS.findings),
  };
  if (!input.panes.length && !input.env_touched && !input.items.length && !input.set_states.length) {
    throw new Error(
      "a change must say what it touched: panes (the pane indexes you redrew), env_touched, or the " +
        "items / set_states you moved. Nothing named means nothing would be re-reviewed.",
    );
  }
  // The orchestrator records the owner's fixes; it never decides what they
  // settle. A change on panes with unsettled entries must cite the ones it
  // addresses, and a citation is recorded only: the change review decides.
  const ledger = ledgerLiteMap(run.id);
  input.ledger_ids!.forEach((id, i) => {
    const e = ledger[id];
    if (!e) throw new Error(`ledger_ids[${i}] '${id}' is not in run ${run.id}'s ledger`);
    if (!unsettled(e.status)) {
      throw new Error(`ledger_ids[${i}] '${id}' is ${e.status}; a change can only address an open or needs-decision entry`);
    }
    if (input.panes.length && !input.panes.includes(e.pane)) {
      throw new Error(`ledger_ids[${i}] '${id}' is on pane ${e.pane}, which this change does not name in panes`);
    }
  });
  if (entry?.role === "orchestrator" && !input.ledger_ids!.length) {
    const onPanes = Object.values(ledger).filter((e) => unsettled(e.status) && input.panes.includes(e.pane));
    if (onPanes.length) {
      throw new Error(
        "ledger_ids is required: the panes you name have open ledger entries " +
          `(${onPanes.slice(0, 12).map((e) => `${e.id} on pane ${e.pane}`).join(", ")}). Cite the ones the ${isAutonomous(run) ? "" : "owner's "}` +
          "fix addresses; the summary is free text and never changes a status — the change review and the " +
          `findings reviewer or ${decider(run)} decide`,
      );
    }
  }
  const out = submitChange(run, input, sid ? `session:${sid}` : "session");
  const after = requireRun(run.id);
  if (entry?.role === "orchestrator") {
    bumpRunProgress(after);
    after.updated_at = nowIso();
    putRun(after);
  }
  return {
    change: out.change,
    review: {
      id: out.review.id,
      label: out.review.label,
      status: out.review.status,
      scope: out.review.scope,
      change_ids: out.review.change_ids,
      batch_deadline: out.review.batch_deadline,
      seconds_left: out.review.batch_deadline
        ? Math.max(0, Math.round((out.review.batch_deadline - Date.now()) / 1000))
        : 0,
    },
    joined: out.joined,
    superseded: out.superseded,
    next: out.joined
      ? "It joined the review already batching and widened its scope. Record the rest of your fixes now."
      : `A change review is batching for ${run.settings.batchWindowSec}s; changes recorded before it ` +
        "closes join the same review. Do not spawn reviewers until the plugin asks.",
  };
}

// ── sbr_brief ───────────────────────────────────────────────────────────────

/// The computed geometry results a brief carries for the role (PLAN.md,
/// Geometry Engine). The geospatial and framing reviewers get the results
/// their own findings are filed under; the shot-grammar reviewer gets the
/// 180° line and the expected shot size as ADVICE, because its cut cards are
/// computed from the same model.
///
/// With no environment model committed, the block says so and names what is
/// missing, so a reviewer does not wait for results that cannot come.
export function geoBrief(run: Run, review: Review, role: ReviewerRole): Record<string, unknown> | null {
  if (!rolesWithGeo().includes(role)) return null;
  if (review.env_rev <= 0) {
    return {
      available: false,
      env_rev: 0,
      note:
        "No environment model has been committed for this run, so there are no computed results to " +
        "confirm. Check what the drawings themselves show and report only what you can see.",
    };
  }
  return geoBlock(geoForReview(run, review), role, { advisory: role === "shot_grammar" });
}

/// The roles `sbr_brief` registers: every reviewer role, plus the findings
/// reviewer the orchestrator spawns after a review with findings.
export const BRIEF_ROLES = [...REVIEWER_ROLES, "findings_reviewer"] as const;

export function toolBrief(args: any, context: any): unknown {
  const a = argsOf(args, ["review_id", "role"]);
  const reviewId = reqString(a, "review_id", 80);
  const wanted = reqEnum(a, "role", BRIEF_ROLES);
  const { sid, entry } = callerOf(context);
  if (wanted === "findings_reviewer") return findingsBrief(reviewId, sid, entry);
  const role = wanted as ReviewerRole;

  if (entry && entry.role !== role) {
    throw new Error(
      `this session is already the ${entry.role} of review ${entry.review_id ?? entry.run_id}; ` +
        "one session reviews one role. Ask the orchestrator for a fresh session.",
    );
  }
  const run = entry ? requireRun(entry.run_id) : findRunByReview(reviewId);
  tick(run);
  const fresh = requireRun(run.id);
  const review = requireRunningReview(fresh, requireReview(fresh, reviewId));
  const state = review.roles[role];
  if (!state) {
    throw new Error(
      `${role} is not an enabled reviewer of ${review.label}; its reviewers are ` +
        `${Object.keys(review.roles).join(", ")}`,
    );
  }
  if (state.session_id && state.session_id !== sid) {
    throw new Error(
      `${role} is already being reviewed by session ${state.session_id} in ${review.label}; ` +
        "one fresh session per role per review",
    );
  }

  // Registering the session is what makes it a run session: it is from here
  // on refused the run-control tools.
  putSessionIndex(sid, { run_id: fresh.id, review_id: review.id, role });
  const firstBrief = !state.session_id;
  state.session_id = sid;
  if (state.status === "queued") state.status = "live";
  state.briefed_at = state.briefed_at ?? nowIso();
  state.activity = state.reports > 0 ? "Re-read its brief" : "Reading its brief";
  bumpRoleProgress(state);
  putReview(review);
  if (firstBrief) appendActivity(fresh.id, `${role} started on ${review.label}`, "info");

  const panes = getPanes(fresh.id, review.sb_rev);
  // Write mode: the words live in the shot plan, not in the drawings, so the
  // roles that check them get each pane's row (matched by label = pane id).
  const write = runMode(fresh) === "write";
  const wordsRole = (SHOT_PLAN_ROLES as string[]).includes(role);
  const framingRole = (FRAMING_PLAN_ROLES as string[]).includes(role);
  const planRows =
    write && (wordsRole || framingRole)
      ? new Map((getShotPlan(fresh.id, Number(fresh.shot_plan_rev) || 0) ?? []).map((p) => [p.id, p]))
      : null;
  // What it signed off already is not looked at again.
  const todo = state.signed?.length ? review.scope.filter((p) => !state.signed!.includes(p)) : review.scope;
  const inScope = todo.map((i) => {
    const p = panes[i];
    const row = planRows && p ? planRows.get(p.label) : undefined;
    return {
      pane: i,
      label: p?.label ?? `pane ${i}`,
      page: p?.page ?? 0,
      scene: p?.scene ?? "",
      box: p?.box ?? null,
      image_path: p?.image_path ?? null,
      page_image_path: p?.page_image_path ?? null,
      status: state.panes[String(i)] ?? "pending",
      ...(row && wordsRole ? { shot_plan: { beat: row.beat, action: row.action, dialogue: row.dialogue } } : {}),
      ...(row && framingRole ? { shot_plan: { shot: row.shot, motivation: row.motivation ?? null } } : {}),
    };
  });
  // A change review after a redraw: the panes the changes touched, so the
  // framing roles judge the cuts into and out of each one.
  const redrawn =
    write && framingRole && review.kind === "change"
      ? [
          ...new Set(
            review.change_ids
              .flatMap((id) => getChange(fresh.id, id)?.panes ?? [])
              .map((i) => panes[i]?.label)
              .filter((l): l is string => !!l),
          ),
        ]
      : [];

  // The cold read never sees the manuscript, the references or the ledger —
  // that is the whole point of the role (PLAN.md, Roles).
  const cold = role === "cold_read";
  const showLedger = !cold && review.kind !== "full" && state.reports >= 1;
  const scopeSet = new Set(review.scope);
  const mine = ledgerLite(fresh.id).filter(
    (e) => e.status !== "fixed" && e.status !== "waived" && e.status !== "resolved-by-evidence",
  );
  const open = mine.filter((e) => scopeSet.has(e.pane) && e.role === role);

  return {
    review: {
      id: review.id,
      kind: review.kind,
      label: review.label,
      round: review.round,
      sb_rev: review.sb_rev,
      env_rev: review.env_rev,
      scope: todo,
      ...(state.signed?.length ? { signed_off: state.signed } : {}),
      changes: review.change_ids,
    },
    role,
    run: {
      id: fresh.id,
      title: fresh.title,
      pane_count: fresh.pane_count,
      manuscript: cold ? null : fresh.manuscript,
      references: cold ? [] : fresh.references,
    },
    instructions: [
      ...ROLE_BRIEFS[role],
      "",
      ...reviewerInstructions(review, role, paneLabels(fresh, review, todo), showLedger, isAutonomous(fresh)),
      ...(write ? writeModeReviewerLines(role, redrawn) : []),
      ...(role === "character"
        ? characterLookLines(fresh, review.scope, (i) => panes[i]?.label ?? `pane ${i}`)
        : []),
    ].join("\n"),
    panes: inScope,
    geo: geoBrief(fresh, review, role),
    // Which side of each body is toward us, computed (guides.ts).
    ...(role === "anatomy" ? { sides: Object.fromEntries(todo.map((i) => [String(i), nearSides(fresh, i)] as [string, string[]]).filter(([, s]) => s.length > 0)) } : {}),
    ...(role === "objects" ? objectsBrief(fresh, review.scope) : {}),
    ...(role === "character" ? { looks: looksForPanes(fresh, review.scope) } : {}),
    report_shape: reportShape(role),
    ledger: showLedger
      ? open.map((e) => ({
          ledger_id: e.id,
          pane: e.pane,
          severity: e.severity,
          status: e.status,
          message: e.message,
          regressions: e.regressions,
        }))
      : [],
    // Rationale memory (docs/WRITER.md, Run Chat Room): what earlier rounds
    // agreed or the owner decided about the findings on these panes, shown
    // late like the ledger so the first look stays this reviewer's own.
    settled_rationales: !cold && state.reports >= 1 ? settledRationales(fresh, review.scope) : [],
    // What the run decided where the sources were silent (story.ts): not findings.
    ...(cold || !storyLines(fresh, review.scope).length ? {} : { story_decisions: storyLines(fresh, review.scope, 40) }),
    ledger_note: cold
      ? "A cold reader is never shown earlier findings."
      : showLedger
        ? "Report one of these again only if you can still see it, naming its ledger_id."
        : review.kind === "full"
          ? "This is round 1: there is nothing earlier to show."
          : "Earlier findings are shown after your first sbr_report, so your first look is your own.",
    limits: {
      message: LIMITS.message,
      evidence: LIMITS.evidence,
      fix: LIMITS.fix,
      findings_per_review: LIMITS.findings,
    },
  };
}

/// `sbr_brief` for the findings reviewer. It registers the session the way a
/// reviewer's brief does, so its FIRST call can be a look at a pane: before,
/// it registered only on its first `sbr_ledger_update`, while its prompt sent
/// it to `sbr_pane_image` first, which refuses an unregistered session — a
/// deadlock the write-mode confirmation run hit. The review it triages is
/// finished by then, so unlike a reviewer's brief this one does not need it
/// running. It keeps `review_id: null`, like the environment builder: it is
/// a helper of the run, not a role of the review, and sees the latest panes.
/// Entries one findings reviewer's brief lists.
export const BRIEF_LEDGER_MAX = 150;

function findingsBrief(reviewId: string, sid: string, entry: ReturnType<typeof getSessionIndex>): unknown {
  if (entry && entry.role !== "findings_reviewer") {
    throw new Error(
      `this session is already the ${entry.role} of run ${entry.run_id}; the findings reviewer must ` +
        "be a fresh session. Ask the orchestrator to spawn one.",
    );
  }
  const run = entry ? requireRun(entry.run_id) : findRunByReview(reviewId);
  if (!(run.review_ids ?? []).includes(reviewId)) {
    throw new Error(`review ${reviewId} is not a review of run ${run.id}`);
  }
  tick(run);
  const fresh = requireRun(run.id);
  if (fresh.status === "closed" || fresh.status === "cancelled" || fresh.status === "failed") {
    throw new Error(`run ${fresh.id} is ${fresh.status}; there are no findings to triage. End your turn.`);
  }
  const review = requireReview(fresh, reviewId);
  if (!entry) {
    putSessionIndex(sid, { run_id: fresh.id, review_id: null, role: "findings_reviewer", progress_seq: 1 });
    appendActivity(fresh.id, `A findings reviewer started on ${review.label}`, "info");
  } else {
    clearSessionIdle(sid);
  }
  // An autonomous run hands out bounded batches, one fresh session each.
  const batch = takeTriageBatch(fresh.id, review.id, sid);
  const panes = getPanes(fresh.id, fresh.sb_rev);
  // What this review found and nobody has set yet comes first; entries that
  // already wait for their originator or the owner come last. A big ledger is
  // cut: the rest comes with the next sbr_brief.
  const unresolved = ledgerLite(fresh.id).filter((e) => unsettled(e.status));
  const found = new Set(findingsLite(fresh.id, review.id).map((f) => f.ledger_id));
  const done = new Set(review.triaged ?? []);
  const rank = (e: LedgerLite) => (e.status !== "open" || e.pending_resolution || done.has(e.id) ? 2 : found.has(e.id) ? 0 : 1);
  const mine = batch ? new Set(batch.ids) : null;
  const similar = batch ? similarFinder(ledgerLite(fresh.id)) : null;
  const shown = mine
    ? unresolved.filter((e) => mine.has(e.id)).sort((x, y) => x.pane - y.pane)
    : unresolved.length > BRIEF_LEDGER_MAX
      ? unresolved.map((e, i) => ({ e, i })).sort((x, y) => rank(x.e) - rank(y.e) || x.i - y.i).slice(0, BRIEF_LEDGER_MAX).map((x) => x.e)
      : unresolved;
  // A batch is small; a whole ledger's texts would not fit one answer.
  const fixes = batch ? fixTexts(fresh, shown) : null;
  return {
    review: { id: review.id, kind: review.kind, label: review.label, status: review.status },
    role: "findings_reviewer",
    run: {
      id: fresh.id,
      title: fresh.title,
      status: fresh.status,
      pane_count: fresh.pane_count,
      manuscript: fresh.manuscript,
      references: fresh.references,
    },
    panes: panes.map((p) => ({ pane: p.index, label: p.label, scene: p.scene })),
    // The entries to triage, so it does not depend on sbr_get (which answers
    // with the run summary, not the ledger).
    ledger: shown.map((e) => ({
        ledger_id: e.id,
        pane: e.pane,
        label: panes[e.pane]?.label ?? `pane ${e.pane}`,
        role: e.role,
        severity: e.severity,
        status: e.status,
        message: e.message,
        ...(fixes ? { fix: fixes.get(e.id) ?? "" } : {}),
        originator_role: e.originator?.role ?? e.role,
        pending_resolution: e.pending_resolution
          ? { id: e.pending_resolution.id, status: e.pending_resolution.status, disputed: e.pending_resolution.disputed }
          : null,
        // The same problem under another id, perhaps: only pointed at.
        ...(similar ? { likely_duplicates: similar(e) } : {}),
      })),
    ledger_total: unresolved.length,
    ...(batch
      ? { batch: { entries: batch.ids.length, waiting: batch.waiting, note: "This is your whole part: set every entry in `ledger`, then end your turn. Fresh sessions take the rest." } }
      : shown.length < unresolved.length
      ? { ledger_cut: `${unresolved.length - shown.length} more unresolved entries are not listed; set these, then call sbr_brief again for the rest` }
      : {}),
    instructions: findingsReviewerInstructions(fresh, review, runMode(fresh) === "write").join("\n"),
    next:
      "Take the entries in `ledger` in turn: LOOK at each one's pane with sbr_pane_image, then set it. A resolution you " +
      "set is a PROPOSAL to the reviewer that filed it; only its agreement (or " + decider(fresh) + ") applies it.",
  };
}

// ── sbr_pane_start / sbr_pane_done ──────────────────────────────────────────

export function toolPaneStart(args: any, context: any): unknown {
  const { run, review, role } = reviewerContext(context, "report the pane it is on");
  const a = argsOf(args, ["pane", "note"]);
  const pane = paneArg(a, "pane", run.pane_count);
  requireInScope(review, pane);
  const note = optString(a, "note", LIMITS.summary);
  role.current_pane = pane;
  if (role.panes[String(pane)] !== "finding") role.panes[String(pane)] = "checking";
  role.activity = clip(note || `Checking ${paneLabels(run, review, [pane])[0]}`, LIMITS.activityLine);
  bumpRoleProgress(role);
  putReview(review);
  return {
    pane,
    label: paneLabels(run, review, [pane])[0],
    next: "Report what you find with sbr_finding, then sbr_pane_done({ pane, result }).",
  };
}

export function toolPaneDone(args: any, context: any): unknown {
  const { run, review, role } = reviewerContext(context, "report a pane result");
  const a = argsOf(args, ["pane", "result", "note"]);
  const pane = paneArg(a, "pane", run.pane_count);
  requireInScope(review, pane);
  const result = reqEnum(a, "result", PANE_RESULTS);
  const note = optString(a, "note", LIMITS.summary);
  role.panes[String(pane)] = result;
  if (role.current_pane === pane) role.current_pane = null;
  role.activity = clip(note || `${paneLabels(run, review, [pane])[0]}: ${result}`, LIMITS.activityLine);
  afterReviewerCall(run, review, role);
  const left = review.scope.filter((i) => {
    const st = role.panes[String(i)];
    return st === "pending" || st === "checking";
  });
  const owed = sweepsOwed(run, review, role.role);
  return {
    pane,
    result,
    panes_left: left,
    status: role.status,
    // A sweep is answered with sbr_sweep only; this is a reminder of what it owes.
    sweep_owed: owed,
    next: left.length
      ? `Next pane in scope: ${left[0]}.`
      : owed.length
        ? `Every pane in scope has a result, but your issue sweep still owes: ${owedText(owed)}. ` +
          "Answer them with sbr_sweep: your part of this review is not done until you do."
        : role.reports > 0
          ? "Every pane in scope has a result and your report is in: your part of this review is done."
          : "Every pane in scope has a result. Send sbr_report to finish.",
  };
}

// ── sbr_finding ─────────────────────────────────────────────────────────────

const FINDING_FIELDS = [
  "pane",
  "severity",
  "message",
  "evidence",
  "fix",
  "box",
  "map_pin",
  "object_id",
  "wall_id",
  "ledger_id",
  "example",
];

export function toolFinding(args: any, context: any): unknown {
  const { run, review, role, sid } = reviewerContext(context, "report a finding");
  const a = argsOf(args, FINDING_FIELDS);
  const pane = paneArg(a, "pane", run.pane_count);
  // A pane a story decision names may be reported on from any review: what was
  // decided has to reach its drawing, wherever this review looks (1.20.1).
  if (role.role === "cold_read" || !storyLines(run, [pane]).length) requireInScope(review, pane);
  const input: FindingInput = {
    role: role.role,
    pane,
    severity: reqEnum(a, "severity", SEVERITIES),
    message: reqString(a, "message", LIMITS.message),
    evidence: optString(a, "evidence", LIMITS.evidence),
    fix: optString(a, "fix", LIMITS.fix),
    box: boxArg(a, "box"),
    map_pin: pointArg(a, "map_pin"),
    object_id: optString(a, "object_id", 80) || null,
    wall_id: optString(a, "wall_id", 80) || null,
    ledger_id: optString(a, "ledger_id", 40) || null,
    computed: false,
  };
  const example = exampleArg(run, role.role, pane, review.sb_rev, a.example, sid, review.examples === true);
  // Rationale memory: a finding settled on THIS evidence (same pane image,
  // same environment) is raised again only after a counter to its stored
  // rationale (room.ts, assertMayReraise). Changed evidence is a fresh look.
  const hit = matchLedger(ledgerLite(run.id), input);
  const known = hit ? getLedgerEntry(run.id, hit.id) : null;
  if (known) {
    const pane0 = getPanes(run.id, review.sb_rev)[pane];
    assertMayReraise(run, known, sid, {
      sb_rev: review.sb_rev,
      env_rev: review.env_rev,
      looks_rev: Number(run.looks_rev) || 0,
      pane_sha: pane0?.image ?? null,
    });
  }
  // The finding, its ledger entry and the issue sweep it opens (not for the
  // cold reader) are written together, as one intent (records.ts).
  let sweepItem: SweepItem | null = null;
  let planned = false;
  const finding = recordFinding(run, review, input, (f) => {
    planned = true;
    const p = planSweep(run, review, f);
    sweepItem = p?.item ?? null;
    return [...(p?.ops ?? []), ...(example ? [exampleOp(run.id, f.ledger_id, example)] : [])];
  });
  // Filed again with another picture: that one counts.
  if (example && !planned) saveExample(run.id, finding.ledger_id, example);
  const fresh = requireRun(run.id);
  // What the artist will get: a drawn picture is shown to whoever gave it.
  const entry = example && (example.kind === "set" || example.kind === "pose") ? getLedgerEntry(run.id, finding.ledger_id) : null;
  const shown = entry ? exampleAnswer(fresh, entry) : null;
  // A retry that returned the finding already recorded: its sweep (if any).
  if (!planned) sweepItem = startSweep(fresh, review, finding);
  afterReviewerCall(fresh, review, role);
  return {
    finding: {
      id: finding.id,
      ledger_id: finding.ledger_id,
      kind: finding.kind,
      pane: finding.pane,
      severity: finding.severity,
    },
    role_findings: role.findings,
    sweep: sweepAsk(review, sweepItem),
    next:
      (finding.kind === "still"
        ? `Recorded against ${finding.ledger_id}, which earlier rounds also found.`
        : "Recorded. Call sbr_pane_done for this pane when you are finished with it.") +
      (sweepItem ? " Then SWEEP its neighbours as `sweep.next` says." : ""),
    ...(shown?._image_base64 ? { example: "The picture is your example, as the artist gets it.", _image_base64: shown._image_base64, _image_mime: shown._image_mime } : {}),
  };
}

// ── sbr_report ──────────────────────────────────────────────────────────────

export function toolReport(args: any, context: any): unknown {
  const a = argsOf(args, ["review_id", "role", "data", "run_id", "confirmed"]);
  const { sid, entry } = callerOf(context);
  const wantRole = optString(a, "role", 40);

  // A reviewer reports its own role; the findings reviewer may amend another
  // role's report (the cold-read comparison rows). The orchestrator may not:
  // it orchestrates, it does not decide.
  if (entry?.role === "orchestrator") {
    throw new Error(
      "the orchestrator cannot send or amend a role report: it orchestrates, it does not decide. " +
        `Each reviewer reports its own role, and the findings reviewer or ${decider(requireRun(entry.run_id))} decides the rest`,
    );
  }
  const amending = !!entry && entry.role === "findings_reviewer";
  if (!entry) {
    throw new Error(
      "only a run's own sessions can report; call sbr_brief({ review_id, role }) first if you are " +
        "a reviewer (the findings reviewer: role \"findings_reviewer\")",
    );
  }
  if (!amending && !(REVIEWER_ROLES as readonly string[]).includes(entry.role)) {
    throw new Error(`a ${entry.role} session cannot send a role report`);
  }
  if (!amending && wantRole && wantRole !== entry.role) {
    throw new Error(`this session reviews ${entry.role}, so it cannot report for ${wantRole}`);
  }
  const role = (amending ? wantRole : entry.role) as ReviewerRole;
  if (!(REVIEWER_ROLES as readonly string[]).includes(role)) {
    throw new Error(`role is required and must be one of ${REVIEWER_ROLES.join(", ")}`);
  }

  const run = requireRun(entry.run_id);
  tick(run);
  const fresh = requireRun(run.id);
  const reviewId = str(a.review_id) || entry.review_id || fresh.active_review_id || "";
  if (!reviewId) throw new Error("review_id is required");
  const review = requireReview(fresh, reviewId);
  if (!amending) requireRunningReview(fresh, review);
  const state = review.roles[role];
  if (!state) throw new Error(`${role} is not a reviewer of ${review.label}`);
  if (!amending) {
    const owed = sweepsOwed(fresh, review, role);
    if (owed.length) {
      throw new Error(
        "your issue sweep is not finished, so the report is refused. Answer these panes with " +
          `sbr_sweep({ review_id: "${review.id}", finding_id, pane, same }) first: ${owedText(owed)}`,
      );
    }
  }

  const paneCount = Math.max(getPanes(fresh.id, review.sb_rev).length, fresh.pane_count);
  const data = validateReport(role, a.data, { paneCount });
  const before = getReport(fresh.id, review.id, role)?.data ?? {};
  // Top-level keys are merged, so a role can report its lines first and its
  // comparison rows later without resending everything.
  const merged = { ...before, ...data };
  putReport({
    run_id: fresh.id,
    review_id: review.id,
    role,
    data: merged,
    reported_by: sid,
    updated_at: nowIso(),
  });

  let confirmation: ReturnType<typeof confirmComputed> | null = null;
  if (!amending) {
    state.reports = (Number(state.reports) || 0) + 1;
    state.activity = clip(
      (merged.headline as string) || `Reported ${Object.keys(merged).length} section(s)`,
      LIMITS.activityLine,
    );
    // Computed findings of this role the reviewer checked against the
    // drawing: it becomes their originator (confirmComputed).
    const refs = idList(a, "confirmed", LIMITS.ledger, 40);
    if (refs.length) confirmation = confirmComputed(requireRun(fresh.id), review, role, sid, refs);
    // The drawn shot size, angle, screen side and cast are the only facts
    // about a DRAWING the geometry engine can be given, and they arrive here.
    // Running the engine again now is what turns a drawn-vs-expected
    // mismatch into a computed finding; it is idempotent, so nothing earlier
    // is recorded twice.
    if (role === "framing" || role === "shot_grammar" || role === "character") {
      recordComputedFindings(requireRun(fresh.id), review);
    }
    afterReviewerCall(fresh, review, state);
  } else {
    clearSessionIdle(sid);
    bumpRunProgress(fresh);
    fresh.updated_at = nowIso();
    putRun(fresh);
    appendActivity(fresh.id, `${entry.role} amended the ${role} report of ${review.label}`, "info");
  }

  return {
    review_id: review.id,
    role,
    keys: Object.keys(merged),
    status: state.status,
    ...(confirmation ? { confirmed: confirmation.confirmed, not_confirmed: confirmation.refused } : {}),
    next: amending
      ? "Report amended."
      : state.status === "clear" || state.status === "findings"
        ? `Your part of ${review.label} is done (${state.status}). End your turn.`
        : "Report stored. Finish the panes still in scope.",
  };
}
// ── sbr_ledger_update ───────────────────────────────────────────────────────

export function toolLedgerUpdate(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "ledger_id", "status", "note", "fix"]);
  const { sid, entry } = callerOf(context);
  if (entry?.role === "orchestrator") {
    throw new Error(
      "the orchestrator cannot change the ledger: it orchestrates, it does not decide. The findings " +
        (isAutonomous(requireRun(entry.run_id))
          ? "reviewer triages a finding, and its originator or the arbiter decides it"
          : "reviewer or the owner decides a finding's status; relay the entry to them verbatim"),
    );
  }
  // The reviewer that filed it may correct what its own open finding asks for
  // (1.24.6); its status stays the findings reviewer's to triage.
  if (entry && entry.role !== "findings_reviewer" && str(a.fix) && str(a.status) === "open") {
    const own = requireRun(entry.run_id);
    if (str(a.run_id) && str(a.run_id) !== own.id) throw new Error(`this session works on run ${own.id} and cannot change run ${str(a.run_id)}`);
    const e = getLedgerEntry(own.id, reqString(a, "ledger_id", 40));
    if (!e) throw new Error(`ledger_id '${str(a.ledger_id)}' is not in run ${own.id}'s ledger`);
    if (originatorOf(own, e).session_id !== sid) throw new Error(`only the session that filed ${e.id}, or the findings reviewer, corrects what it asks for; post a note on its channel`);
    if (e.status !== "open") throw new Error(`${e.id} is ${e.status}, not open: its fix cannot be corrected now`);
    const tickets = correctFix(own, e.id, reqString(a, "fix", LIMITS.fix), `the ${roleName(entry.role).toLowerCase()} that filed it`);
    clearSessionIdle(sid);
    return { entry: { ledger_id: e.id, status: e.status, pane: e.pane }, fix_stored: true, tickets, next: "Stored: the painter and the arbiter get this text from now on." };
  }
  if (entry && entry.role !== "findings_reviewer") {
    throw new Error(
      `a ${entry.role} session cannot change the ledger; report what you see with sbr_finding and ` +
        "the findings reviewer decides",
    );
  }
  const runId = str(a.run_id) || entry?.run_id || "";
  if (!runId) {
    throw new Error(
      "run_id is required: pass the run id the orchestrator gave you (it is in sbr_get's answer)",
    );
  }
  if (entry && str(a.run_id) && str(a.run_id) !== entry.run_id) {
    throw new Error(`this session works on run ${entry.run_id} and cannot change run ${str(a.run_id)}`);
  }
  const run = requireRun(runId);
  tick(run);
  const fresh = requireRun(run.id);
  const ledgerId = reqString(a, "ledger_id", 40);
  const status = reqEnum(a, "status", LEDGER_SETTABLE);
  const note = optString(a, "note", LIMITS.note);
  const fix = optString(a, "fix", LIMITS.fix);
  if (fix && status !== "open") throw new Error("fix says what still has to change: it goes with status open");
  const same = status === getLedgerEntry(fresh.id, ledgerId)?.status;

  // A fresh findings reviewer registers itself here, so it is from now on
  // refused the run-control tools like every other run session.
  if (!entry) putSessionIndex(sid, { run_id: fresh.id, review_id: null, role: "findings_reviewer", progress_seq: 1 });
  else clearSessionIdle(sid);
  const by = entry ? `the ${roleName(entry.role).toLowerCase()}` : "the findings reviewer";
  // The findings reviewer never sets a final status: `fixed` and
  // `resolved-by-evidence` (and reopening a needs-decision entry) become a
  // PENDING RESOLUTION its originator must agree to (room.ts). Only
  // needs-decision, an escalation that resolves nothing, is applied now.
  const gate = requestLedgerStatus(fresh, ledgerId, status, { kind: "session", role: "findings_reviewer", session_id: sid, via: by }, note);
  const updated = gate.entry;
  // Before the triage counts as done: the fix desk may start on it at once.
  const tickets = fix ? correctFix(requireRun(fresh.id), updated.id, fix, by) : [];
  // The findings reviewer's triage of the finished review: the fix desk
  // starts by itself only once every open entry it found has been set.
  noteTriaged(requireRun(fresh.id), updated.id);
  const after = requireRun(fresh.id);
  bumpRunProgress(after);
  after.updated_at = nowIso();
  putRun(after);
  // A settled ledger with nothing pending starts the final review.
  tick(after);
  const entries = ledgerLite(after.id);
  const live = activeReview(requireRun(after.id));
  return {
    entry: {
      ledger_id: updated.id,
      status: updated.status,
      severity: updated.severity,
      pane: updated.pane,
      role: updated.role,
      pending_resolution: updated.pending_resolution ?? null,
    },
    applied: gate.applied,
    ...(fix ? { fix_stored: true, tickets } : {}),
    ...(same && note ? { note_stored: false } : {}),
    open_findings: openCount(entries),
    review: live ? { id: live.id, label: live.label, status: live.status } : null,
    next:
      (same && note && !fix ? `${updated.id} was ${status} already, so your note is NOT stored and the painter does not read it. If what it asks for is wrong, give the right text as fix. ` : "") +
      (gate.pending && !gate.applied
        ? `${updated.id} stays ${updated.status}: ${gate.pending.id} (${gate.pending.status}) waits for the agreement of the ` +
          `reviewer that filed it, who was messaged with your rationale; only its agree (or ${decider(after)}) resolves it. `
        : "") +
      (openCount(entries) === 0
        ? "Nothing is open. The plugin starts the final review by itself when nothing is pending."
        : `${openCount(entries)} ledger ${openCount(entries) === 1 ? "entry" : "entries"} still unresolved.`),
  };
}

// ── sbr_pane_image ───────────────────────────────────────────────

/// The DRAWING itself, as an MCP image block. A Peckboard session has no file
/// tool that can read an image (`peckboard_read_file` is UTF-8 and the
/// managed browser only opens http(s) URLs), so without this a reviewer
/// cannot see the pane it is reviewing at all — found on the card 5 run,
/// where every vision role reported "no image-viewing tool".
///
/// Core turns `_image_base64` (+ `_image_mime`) in a tool result into an MCP
/// image content block and leaves the rest as text (`peckboard/src/routes/
/// mcp.rs`), which is how `browser_screenshot` shows pixels to a model.
/// The image is read WITHOUT the run's lock (it may be a megabyte, and it is
/// what a reviewer does most); only this note of the look takes it.
///
/// Reading a pane is NOT a pane result and never changes a pane's state: a
/// reviewer opens neighbouring, out-of-scope panes to compare, and the card
/// 5 runs showed an image read leaving such a pane `checking` holds the role
/// open for good. It only moves the page's live line, and only follows the
/// reviewer onto a pane in its scope. It is not progress for the watchdog
/// either: a turn that only looked is a silent turn.
function noteLook(runId: string, sid: string, entry: SessionIndex, pane: number, at: { looked: string; label: string; page: boolean }): void {
  // The arbiter may not decide what it has not looked at: that note counts.
  if (entry.role === "arbiter") {
    runLocked(runId, LOCK_MS.call, () => noteLooked(runId, sid, at.looked));
    return;
  }
  // Nor may a reviewer sign off an image it has not looked at.
  if (signsAs(requireRun(runId), sid, entry.role)) {
    runLocked(runId, LOCK_MS.call, () => noteSignLook(runId, sid, entry.role, pane, at.looked));
    return;
  }
  if (!entry.review_id) return;
  try {
    runLocked(runId, LOCK_MS.timer, () => {
      const review = getReview(runId, entry.review_id!);
      const state = review?.status === "running" ? review.roles[entry.role as ReviewerRole] : undefined;
      if (!review || !state || isRoleDone(state.status)) return;
      const inScope = review.scope.includes(pane);
      if (inScope) state.current_pane = pane;
      state.activity = clip(`${inScope ? "Looking at" : "Comparing with"} ${at.label}${at.page ? " (page image)" : ""}`, LIMITS.activityLine);
      putReview(review);
    });
  } catch (e) {
    if (!isBusyError(e)) throw e; // only the page's live line
  }
}

export function toolPaneImage(args: any, context: any): unknown {
  const a = argsOf(args, ["pane", "page", "fix", "guide"]);
  const { sid, entry } = callerOf(context);
  if (!entry) {
    throw new Error(
      "only a storyboarding run's own sessions can read a pane image; this session is not one of " +
        "them. Call sbr_brief({ review_id, role }) first — that is what registers you (the findings " +
        "reviewer: role \"findings_reviewer\").",
    );
  }
  const run = requireRun(entry.run_id);
  tick(run);
  const fresh = requireRun(run.id);
  // A reviewer sees the revision ITS review froze while that review runs; every
  // other run session, and a reviewer asked about a finding afterwards, sees
  // the panes as they are now, which is what a proposal is about.
  const review = entry.review_id ? getReview(fresh.id, entry.review_id) : null;
  const sbRev = review && review.status === "running" ? review.sb_rev : fresh.sb_rev;
  const panes = getPanes(fresh.id, sbRev);
  if (!panes.length) {
    throw new Error(`run ${fresh.id} has no panes at storyboard revision ${sbRev} yet`);
  }
  const pane = paneArg(a, "pane", panes.length);
  const wantPage = optBool(a, "page") ?? false;
  const p = panes[pane];
  const guide = optString(a, "guide", 80);
  const judge = entry.role === "arbiter" || signsAs(fresh, sid, entry.role);
  if (guide) {
    if (!judge || entry.role === "cold_read") throw new Error("guide is the arbiter's look at what a fix image was made from; leave it out");
    const pic = guidePicture(fresh, findTicket(fresh.id, guide).ticket);
    if (!pic) throw new Error(`ticket ${guide} has no guide picture`);
    noteLook(fresh.id, sid, entry, pane, { looked: `guide:${guide}`, label: p.label, page: false });
    const { base64, ...rest } = pic;
    return { pane, label: p.label, kind: "expected", ...rest, _image_base64: base64, _image_mime: "image/png" };
  }
  const ticket = optString(a, "fix", 80);
  if (ticket && !judge) throw new Error("fix is the arbiter's look at a proposed fix image; leave it out");
  const sha = ticket ? fixImageSha(fresh.id, ticket) : wantPage ? p.page_image : p.image;
  if (ticket && !sha) throw new Error(`ticket ${ticket} has no proposed fix image`);
  if (!sha) {
    throw new Error(
      `pane ${pane} (${p.label}) has no ${wantPage ? "page image" : "image of its own"}; ` +
        (wantPage
          ? "it was registered with its own image, so call sbr_pane_image({ pane }) without page"
          : "it was registered as a box on a page image, so call sbr_pane_image({ pane, page: true })"),
    );
  }
  const img = readImage(sha);
  if (!img) throw new Error(`image ${sha} of pane ${pane} (${p.label}) is not stored`);
  noteLook(fresh.id, sid, entry, pane, { looked: ticket ? `fix:${ticket}` : `pane:${pane}`, label: p.label, page: wantPage });
  return {
    pane,
    label: p.label,
    kind: ticket ? "proposed_fix" : wantPage ? "page" : "pane",
    sb_rev: sbRev,
    sha,
    // The file of this image. An accepted fix is a file of its own; the first
    // drawing stays where it was.
    ...(!ticket && !wantPage && p.image_path ? { file: p.image_path } : {}),
    mime: img.meta.mime,
    width: img.meta.width,
    height: img.meta.height,
    box: wantPage ? p.box : null,
    scene: p.scene,
    session: sid,
    note: ticket
      ? `The PROPOSED fix image of ${ticket}. sbr_pane_image({ pane: ${pane} }) is the pane as it is now.`
      : wantPage
      ? `The whole page this pane is drawn on. Its rectangle on the page is ${JSON.stringify(p.box)} in 0–1 coordinates.`
      : "The drawn pane itself. Report what you SEE in it.",
    _image_base64: img.base64,
    _image_mime: img.meta.mime,
  };
}

// ── Registry ────────────────────────────────────────────────────────────────

export const SESSION_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_set_panes: toolSetPanes,
  sbr_phase: toolPhase,
  sbr_submit_change: toolSubmitChange,
  sbr_brief: toolBrief,
  sbr_pane_image: toolPaneImage,
  sbr_pane_start: toolPaneStart,
  sbr_pane_done: toolPaneDone,
  sbr_finding: toolFinding,
  sbr_report: toolReport,
  sbr_ledger_update: toolLedgerUpdate,
};

export const SESSION_TOOL_NAMES = Object.keys(SESSION_TOOLS);

const RUN_SESSIONS_ONLY =
  " Only a storyboarding run's own sessions may call it; the plugin resolves which run and role you " +
  "are from the session you call it in.";

const PANE_INDEX = "Pane index, 0-based, as the brief lists it.";

const BOX_SCHEMA = {
  type: "array",
  description: "Rectangle on the pane as [x, y, w, h] in 0–1 coordinates (0,0 is the top left).",
  items: { type: "number" },
  minItems: 4,
  maxItems: 4,
};

export const SESSION_TOOL_SCHEMAS = [
  {
    name: "sbr_set_panes",
    description:
      "Register the panes of a storyboard revision: one entry per pane, in the storyboard's order. " +
      "Each pane names its own image file, or the page image it is drawn on plus its rectangle on " +
      "that page. The images are read from the run's folder and stored in the plugin (at most 1 MiB " +
      "each, PNG, JPEG, WEBP or GIF), so the page and the reviewers see exactly what was reviewed. " +
      "Every call makes a NEW storyboard revision; a review that is already running keeps the one it " +
      "froze." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        panes: {
          type: "array",
          description: `The panes, in order (max ${LIMITS.panes}).`,
          items: {
            type: "object",
            properties: {
              label: {
                type: "string",
                description: `The storyboard's own label, e.g. "S4-01" (max ${LIMITS.paneLabel} characters). Unique within the revision.`,
              },
              page: { type: "integer", description: "1-based page number of the storyboard, 0 when it has no pages." },
              image: { type: "string", description: "Folder-relative path of the pane's own image file." },
              page_image: {
                type: "string",
                description: "Folder-relative path of the page image the pane is drawn on.",
              },
              box: {
                ...BOX_SCHEMA,
                description:
                  "The pane's rectangle on its page image as [x, y, w, h] in 0–1 page coordinates. " +
                  "Required when the pane has no image of its own.",
              },
              sha: {
                type: "string",
                description:
                  "Content hash of the pane image (e.g. from sha256sum), so an image registered twice " +
                  "is stored once. Optional: the plugin hashes the bytes itself when it is left out.",
              },
              page_sha: { type: "string", description: "Content hash of the page image." },
            },
            required: ["label"],
            additionalProperties: false,
          },
        },
        note: { type: "string", description: `One line for the page's live status (max ${LIMITS.summary} characters).` },
      },
      required: ["panes"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_phase",
    description:
      "Report which phase of the run you are in, with one line of what you are doing; the page shows " +
      'both. Phase "review" also FREEZES the storyboard and environment revisions and creates round 1, ' +
      "the full review over every pane: its answer lists the reviewer sessions to spawn, one per " +
      "enabled role, with the model and the one-line prompt for each." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        phase: { type: "string", enum: [...PHASES], description: "The phase you are in." },
        note: {
          type: "string",
          description:
            `What you are doing now: progress text only (max ${LIMITS.summary} characters). While findings are ` +
            "open, a note that judges one (false positive, acceptable, intentional, waive, ignore, …) is refused.",
        },
      },
      required: ["phase"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_submit_change",
    description:
      "Record a change to the storyboard or the environment. The change is reviewed: it joins the " +
      "change review that is still batching, or starts a new one whose window other changes can join. " +
      "The scope is the panes you name ± 1, plus every later pane where an item or set state you name " +
      "persists — so name what you touched or those panes are not re-checked. A change that touches " +
      "panes a running review is still checking supersedes that review. The summary is free text and " +
      "never changes a ledger status.",
    input_schema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description:
            "The run. Optional inside a run's own session (the plugin knows which run you are in).",
        },
        summary: { type: "string", description: `What changed, in one line (max ${LIMITS.summary} characters).` },
        panes: {
          type: "array",
          description: "Pane indexes that were redrawn or re-registered.",
          items: { type: "integer" },
        },
        env_touched: { type: "boolean", description: "True when the environment model changed." },
        items: {
          type: "array",
          description: "Ids of environment items you moved, added or removed.",
          items: { type: "string" },
        },
        set_states: {
          type: "array",
          description: "Ids of set states you changed (a hatch, a light, a valve).",
          items: { type: "string" },
        },
        ledger_ids: {
          type: "array",
          description:
            "The open (or needs-decision) ledger entries this change addresses, on the panes you name. " +
            "Required from the orchestrator when those panes have such entries. Recorded only: a change " +
            "never sets a status; the change review and the findings reviewer look at it afresh.",
          items: { type: "string" },
        },
      },
      required: ["summary"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_brief",
    description:
      "Everything you need to review one role of one review: your role instructions, the panes in " +
      "scope with the path of each pane image, the manuscript and reference paths, the computed " +
      "geometry results for your role, the shape your report must have, and — in a change review, " +
      "after your first report — the findings earlier rounds left open in your scope. Calling it " +
      "registers this session as that role's reviewer, so call it first and only for your own role. " +
      "A cold reader is never given the manuscript or any earlier finding.",
    input_schema: {
      type: "object",
      properties: {
        review_id: { type: "string", description: "The review id from the prompt you were spawned with." },
        role: {
          type: "string",
          enum: [...BRIEF_ROLES],
          description:
            "Your role, from that prompt. `findings_reviewer` is the session the orchestrator spawns to " +
            "triage a finished review's findings: its brief registers it, so it can look at panes " +
            "(sbr_pane_image), set ledger entries and add the cold-read comparison.",
        },
      },
      required: ["review_id", "role"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_pane_image",
    description:
      "LOOK at a pane: the answer carries the drawing itself as an image, so you see exactly what " +
      "was reviewed. This is the only way to see a pane — a Peckboard session has no file tool that " +
      "can read an image. Call it for each pane in your scope before you judge it. `page: true` " +
      "gives the whole storyboard page the pane is drawn on instead, with its rectangle on that " +
      "page." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        pane: { type: "integer", description: PANE_INDEX },
        page: {
          type: "boolean",
          description: "Answer with the whole page image the pane is drawn on (default false).",
        },
        fix: { type: "string", description: "Arbiter only: a fix ticket id, to see its proposed fix image of this pane." },
        guide: { type: "string", description: "Arbiter only: a fix ticket id, to see what its image was expected to look like (the mannequin or the set mock)." },
      },
      required: ["pane"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_pane_start",
    description:
      "Say which pane you are checking now, so the page can follow you. One pane at a time, in the " +
      "order the brief lists them." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        pane: { type: "integer", description: PANE_INDEX },
        note: { type: "string", description: `What you are checking in it (max ${LIMITS.summary} characters).` },
      },
      required: ["pane"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_pane_done",
    description:
      "Report the result for a pane: clear (nothing wrong), finding (you reported at least one with " +
      "sbr_finding) or n/a (your role has nothing to check in it). Your status is derived from these " +
      "calls, so a pane without one is a pane that still looks unchecked." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        pane: { type: "integer", description: PANE_INDEX },
        result: { type: "string", enum: [...PANE_RESULTS], description: "The result for this pane." },
        note: { type: "string", description: `One line for the page (max ${LIMITS.summary} characters).` },
      },
      required: ["pane", "result"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_finding",
    description:
      "Report one problem you found in one pane: what is wrong, the evidence you saw and the fix you " +
      "propose. The plugin gives it a stable ledger id and, in a change review, decides whether it is " +
      "new or a problem an earlier round already found. One call per problem, with an example picture of how it should be." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        pane: { type: "integer", description: PANE_INDEX },
        severity: {
          type: "string",
          enum: [...SEVERITIES],
          description:
            "BLOCKER: the storyboard cannot be drawn on as it is. MAJOR: it must change. MINOR: it " +
            "should change (only a MINOR can be waived by the owner).",
        },
        message: { type: "string", description: `What is wrong, in one or two sentences (max ${LIMITS.message} characters).` },
        evidence: { type: "string", description: `What you saw that shows it (max ${LIMITS.evidence} characters).` },
        fix: { type: "string", description: `The fix you propose (max ${LIMITS.fix} characters).` },
        box: BOX_SCHEMA,
        map_pin: {
          type: "array",
          description: "Where it is on the 2D plan, as [x, y] in metres.",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
        object_id: { type: "string", description: "Id of the environment item it is about." },
        wall_id: { type: "string", description: "Id of the wall it is about." },
        ledger_id: {
          type: "string",
          description:
            "The ledger id from your brief, when you can still see a problem an earlier round found. " +
            "Leave it out and the plugin matches the finding itself.",
        },
        example: EXAMPLE_SCHEMA,
      },
      required: ["pane", "severity", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_report",
    description:
      "Send your role's view data for this review — the table the page shows under your name. The " +
      "shape is in your brief (`report_shape`) and is checked strictly: an error names the exact " +
      "field. Top-level keys are merged with what you sent before, so you can report in parts. Your " +
      "part of a review is finished when every pane in scope has a result and your report is in." +
      RUN_SESSIONS_ONLY,
    input_schema: {
      type: "object",
      properties: {
        review_id: { type: "string", description: "The review. Optional: your own review is the default." },
        role: {
          type: "string",
          enum: [...REVIEWER_ROLES],
          description:
            "Whose report this is. A reviewer may only send its own; the findings reviewer may amend " +
            "another role's (the cold-read comparison rows). The orchestrator is refused.",
        },
        data: { type: "object", description: "The role's view data, in the shape your brief gave you." },
        confirmed: {
          type: "array",
          items: { type: "string" },
          description:
            "Ledger ids of COMPUTED findings of your own role that you checked against the drawing and confirm. " +
            "You become their originator: a later resolution of them needs your agreement.",
        },
      },
      required: ["data"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_ledger_update",
    description:
      "Triage one findings-ledger entry (findings reviewer only; the orchestrator is refused). fixed or " +
      "resolved-by-evidence (the drawing proves the finding wrong) — and open on a needs-decision entry — do NOT " +
      "resolve it: they become a PENDING RESOLUTION on its room channel that only the reviewer that filed it can agree " +
      "to (or the arbiter, or the owner, decides); the note is the rationale it is sent. needs-decision (the evidence cannot settle it) applies " +
      "at once. A waiver is the owner's alone, on the Storyboards page, and only for a MINOR.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run. Optional inside a run's own session." },
        ledger_id: { type: "string", description: 'The entry, e.g. "SB-F003" (from sbr_get or a brief).' },
        status: { type: "string", enum: [...LEDGER_SETTABLE], description: "The status to set." },
        fix: { type: "string", description: `With open: what has to change, when the finding words it wrong. It REPLACES the finding's fix for the painter and the arbiter (max ${LIMITS.fix} characters). The reviewer that filed it may give it too.` },
        note: { type: "string", description: `Your rationale, on the evidence (max ${LIMITS.note} characters).` },
      },
      required: ["ledger_id", "status"],
      additionalProperties: false,
    },
  },
];
