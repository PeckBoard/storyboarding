// More fix rounds for a run that closed (or stopped) with open findings
// (docs/WRITER.md, More Fix Rounds): `sbr_resume` with `more_rounds`. Each
// round, once the triage and the arbiter are done:
//
//   1. PLAN OR DRAWING. A pane whose camera or placement findings are open is
//      one arbiter case (`plan`): is the drawing wrong, or the set plan? What
//      the plan has wrong goes to an environment builder in one job, and no
//      image is made for it.
//   2. ONE TICKET PER PANE with everything open on it, whichever review found
//      it. A pane with a RESTAGE, a finding with no box, a computed one or
//      more than AREA_ASKS asks is redrawn whole; the rest get area fixes.
//   3. The arbiter judges each image and names the asks it does not fix.
//   4. The change review of the changed panes.
//
// It ends when nothing is open, after the rounds allowed, or when a round
// brought the open findings down by less than a tenth.
//
//   arbiter/<run>:sides:<review>   { rows: { [pane]: Side }, planned }

import { startClosing, triagePending } from "./autopilot";
import { type FixAsk, type FixTicket, editOfCurrent, editsOnly, fixSeveritiesOf, getRound, isRestage, learned, listRounds, markRouted, paddedRect, startFixDesk, supplementRound } from "./fixdesk";
import { coreOnly, workable } from "./core";
import { objectLines, objectsIn } from "./objects";
import { submitChange } from "./flow";
import { assertShotPlanFraming } from "./framing";
import { orchestrateCreateSession, orchestrateSend, orchestrateTerminate } from "./host";
import { isLimbAsk, nearSides, paneCamera } from "./guides";
import { insideShare } from "./image";
import { lookLine } from "./looks";
import { arbiterApply } from "./room";
import { pointLines, settledTarget } from "./target";
import { storyLines } from "./story";
import { AUTONOMOUS_LINE, onModelLine, paneRowLines } from "./prompt";
import { findingsById, findingsLite, getLedgerEntry, ledgerLite, shortHash } from "./records";
import { ARBITER } from "./report";
import { ownerPauseReason } from "./rules";
import { appendActivity, clip, getChange, getDoc, getDrawing, getEnv, getImageMeta, getPanes, getShotPlan, listReviews, nowIso, putDoc, putDrawing, putRun, putSessionIndex, putShotPlan, requireRun } from "./store";
import { canonical, decidedArtFix } from "./threads";
import { type EnvModel, type Finding, type LedgerLite, type Review, type Run, type Severity, LIMITS, drawingModel, isAutonomous, isLedgerSettled } from "./types";
import { errMsg } from "./verdict";
import { type Restage, applyRestage, currentShotPlan, firstDrawnByCast, placedPlan, restageFromFinding } from "./writeTools";
/// Asks a pane may have and still get an area fix.
export const AREA_ASKS = 4;
/// Asks one ticket carries; the rest wait for the next round.
export const TICKET_ASKS = 24;
/// A round must bring the open findings down to this share of the last one.
export const PROGRESS_SHARE = 0.9;
/// Turn ends an environment builder gets for one plan job, and silent ones.
const PLAN_ENDS = 8;

/// The run was given more fix rounds and is working on them.
export function extended(run: Run): boolean {
  return isAutonomous(run) && !!run.extension && !run.closing;
}

/// Why the run must stop making fixes now, or null (rules.ts
/// `ownerPauseReason`). In extra rounds only their number counts: one entry
/// that keeps coming back does not end them.
export function capReason(run: Run, entries: LedgerLite[], changesDone: number): string | null {
  const x = run.extension;
  if (!x || !isAutonomous(run)) return ownerPauseReason(entries, changesDone, run.settings.roundCap);
  const open = entries.filter((e) => !isLedgerSettled(e.status)).length;
  // Rounds are the times everything open went to the fix desk. A review in
  // between, of what an issue thread changed, is none.
  const last = [...listReviews(run)].reverse().find((r) => r.status === "done");
  const used = x.routed.length >= x.rounds && !!last && !x.routed.includes(last.id);
  return open && used ? `all ${x.rounds} extra fix round${x.rounds === 1 ? "" : "s"} have run and ${open} finding${open === 1 ? " is" : "s are"} still open` : null;
}

/// The finished review the round works on; null while one runs.
export function workReview(run: Run): Review | null {
  const reviews = listReviews(run);
  if (reviews.some((r) => r.status === "running")) return null;
  return [...reviews].reverse().find((r) => r.status === "done") ?? null;
}

function openEntries(rows: LedgerLite[]): LedgerLite[] {
  return rows.filter((e) => e.status === "open" && !e.pending_resolution);
}

// ── Plan or drawing ─────────────────────────────────────────────────────────

export interface Side {
  decision: "drawing" | "plan";
  must_change: string;
  ledger_ids: string[];
  by_session: string;
  at: string;
  /// What the pane and its plan were when it was decided (`paneStates`).
  key?: string;
}

interface SidesDoc {
  rows: Record<string, Side>;
  /// The plan job of this review was made (or none was needed).
  planned: boolean;
  /// Panes whose dialogue and coverage findings were looked at: words or drawing.
  words?: Record<string, { decision: "words" | "drawing"; key: string }>;
}

function sidesOf(runId: string, reviewId: string): SidesDoc {
  const v = getDoc(ARBITER, `${runId}:sides:${reviewId}`);
  return v && typeof v === "object" && v.rows ? (v as SidesDoc) : { rows: {}, planned: false };
}

function putSides(runId: string, reviewId: string, doc: SidesDoc): void {
  putDoc(ARBITER, `${runId}:sides:${reviewId}`, doc);
}

/// What a pane shows and what the set plan says of it at two revisions, as one
/// key: its image, its camera, who stands where, and the set itself.
/// `around`: the panes next to it too.
export function paneStates(run: Run): (sbRev: number, envRev: number, pane: number, around?: boolean) => string {
  const images = new Map<number, (string | null)[]>();
  const envs = new Map<number, { set: string; env: EnvModel | null }>();
  return (sbRev, envRev, pane, around = false) => {
    if (!images.has(sbRev)) images.set(sbRev, getPanes(run.id, sbRev).map((p) => p.image ?? p.page_image ?? null));
    if (!envs.has(envRev)) {
      const env = envRev > 0 ? getEnv(run.id, envRev) : null;
      envs.set(envRev, { env, set: env ? shortHash(canonical([env.rooms, env.walls, env.doors, env.items, env.characters, env.setStates])) : "" });
    }
    const img = images.get(sbRev)!;
    const { env, set } = envs.get(envRev)!;
    const at = String(pane);
    return shortHash(canonical([around ? [img[pane - 1] ?? null, img[pane] ?? null, img[pane + 1] ?? null] : (img[pane] ?? null), set, env?.cameras[at] ?? null, env?.positions[at] ?? null]));
  };
}

/// Was a story decision on this pane filed after `at`, and is it still open? What
/// was agreed or ruled for the pane before may say the opposite (1.25.9): the
/// settled target of S1-04 called the near arm the right one.
export function decidedSince(entries: LedgerLite[], pane: number, at: string): boolean {
  return entries.some((e) => e.pane === pane && e.status === "open" && e.message.startsWith("Story decision SD-") && e.updated_at > at);
}

/// The decisions of this review, with those of the reviews before it on panes
/// that are still as they were then: the same question is not asked twice. A
/// decision without a key (1.11.2 and before) was made on what its review froze.
function carrySides(run: Run, review: Review): SidesDoc {
  const doc = sidesOf(run.id, review.id);
  if (doc.planned) return doc;
  const state = paneStates(run);
  const now = (pane: number) => state(Number(run.sb_rev) || 0, Number(run.env_rev) || 0, pane);
  const rows = { ...doc.rows };
  const ledger = ledgerLite(run.id);
  for (const r of [...listReviews(run)].reverse()) {
    if (r.id === review.id) continue;
    for (const [pane, side] of Object.entries(sidesOf(run.id, r.id).rows)) {
      if (rows[pane] || decidedSince(ledger, Number(pane), side.at)) continue;
      const key = side.key ?? state(r.sb_rev, r.env_rev, Number(pane));
      if (key === now(Number(pane))) rows[pane] = { ...side, key };
    }
  }
  return { ...doc, rows };
}

/// A finished review whose findings have not gone to the fix desk yet: the next
/// review waits for that, or the round would never get to its fixes.
export function roundWaits(run: Run): boolean {
  if (!extended(run)) return false;
  const review = workReview(run);
  return !!review && !run.extension!.routed.includes(review.id);
}

/// Has nothing changed on an entry's pane, the panes next to it, their camera,
/// the set or the looks since it was last looked at (for a finding about its own
/// drawing alone: on that drawing and in the looks)? Then a reviewer that did
/// not file it again says nothing about it: it is not proposed as fixed.
/// Autonomous runs only; a change that names the pane counts as one.
export function unchangedSince(run: Run, review: Review): (e: LedgerLite) => boolean {
  if (!isAutonomous(run)) return () => false;
  const reviews = new Map(listReviews(run).map((r) => [r.id, r]));
  const state = paneStates(run);
  const touched = new Set(review.change_ids.flatMap((id) => getChange(run.id, id)?.panes ?? []).flatMap((p) => [p - 1, p, p + 1]));
  const looks = Number(review.looks_rev ?? run.looks_rev) || 0;
  const images = getPanes(run.id, review.sb_rev);
  const shown = new Map<number, (string | null)[]>();
  const imageAt = (rev: number, pane: number): string | null => {
    if (!shown.has(rev)) shown.set(rev, getPanes(run.id, rev).map((p) => p.image ?? null));
    return shown.get(rev)![pane] ?? null;
  };
  const planned = new Set(review.change_ids.map((id) => getChange(run.id, id)).flatMap((c) => (c?.env_touched ? c.panes : [])));
  const view = (envRev: number, pane: number): string => {
    const env = envRev > 0 ? getEnv(run.id, envRev) : null;
    return canonical([env?.cameras[String(pane)] ?? null, env?.positions[String(pane)] ?? null]);
  };
  // "Not fixed", said by the one who filed it or by the arbiter, holds for that
  // very drawing: asking again brings the same answer. A finding about the set
  // is asked again when the plan changed for its pane, one that compares with
  // another pane when a pane next to it changed (below).
  const refused = (e: LedgerLite): boolean => {
    const fp = e.refused ?? (e.ruling ? e.arbitrated?.fp : null);
    if (!fp?.pane_sha || fp.pane_sha !== images[e.pane]?.image || (Number(fp.looks_rev) || 0) !== looks) return false;
    if (isGeo(e) || SET_ROLES.includes(e.role)) return !planned.has(e.pane) && view(fp.env_rev, e.pane) === view(review.env_rev, e.pane);
    return !comparesPanes(e.message, images[e.pane]?.label ?? "");
  };
  return (e) => {
    if (refused(e)) return true;
    const r = reviews.get(e.last_review);
    const fp = e.arbitrated?.fp;
    const seen = fp && (!r || fp.sb_rev > r.sb_rev || (fp.sb_rev === r.sb_rev && fp.env_rev >= r.env_rev)) ? fp : r;
    if (!seen || !(seen.sb_rev > 0) || (Number(seen.looks_rev) || 0) !== looks) return false;
    // About this drawing alone, and the drawing is the same: a new image of the
    // pane next to it, or a change that names this one, has not fixed it.
    const alone = !isGeo(e) && !SET_ROLES.includes(e.role) && !comparesPanes(e.message.replace(/^SB-F\d+:\s*/, ""), images[e.pane]?.label ?? "");
    if (alone && imageAt(seen.sb_rev, e.pane) !== null && imageAt(seen.sb_rev, e.pane) === (images[e.pane]?.image ?? null)) return true;
    // About the set or the camera of this pane, comparing it with no other pane
    // (1.19.2): its own drawing and what the plan says of ITS pane decide. A new
    // image of the pane next to it, or a change that merely names it, fixed nothing:
    // S3-01 got four "fixed?" proposals on an unchanged drawing that way.
    if (!comparesPanes(e.message.replace(/^SB-F\d+:\s*/, ""), images[e.pane]?.label ?? "")) {
      return state(seen.sb_rev, seen.env_rev, e.pane) === state(review.sb_rev, review.env_rev, e.pane);
    }
    if (touched.has(e.pane)) return false;
    return state(seen.sb_rev, seen.env_rev, e.pane, true) === state(review.sb_rev, review.env_rev, e.pane, true);
  };
}

/// Does a finding compare its pane with another one?
export function comparesPanes(message: string, own: string): boolean {
  if (/\b(previous|next|neighbou?r(ing)?|adjacent|earlier|later|other|surrounding|preceding|following)\s+(panes?|shots?|frames?|panels?)\b|\bcontinuity\b/i.test(message)) return true;
  return (message.match(/\bS\d+-\d+\b|\bpanes?\s+\d+/gi) ?? []).some((m) => m.toLowerCase() !== own.toLowerCase());
}

/// Findings that measure the drawing against the set plan.
function isGeo(e: LedgerLite): boolean {
  return e.role === "geospatial" || e.role === "framing" || e.provenance === "computed";
}

/// A trial works on its panes only.
function inTrial(run: Run, pane: number): boolean {
  return !run.trial || run.trial.panes.includes(pane);
}

/// Findings on what is said, heard or told, which a picture may not show.
const WORD_ROLES = ["dialogue", "coverage"];

function wordKey(run: Run, pane: number): string {
  const label = getPanes(run.id, run.sb_rev)[pane]?.label;
  const row = getShotPlan(run.id, Number(run.shot_plan_rev) || 0)?.find((p) => p.id === label);
  return shortHash(canonical([paneStates(run)(Number(run.sb_rev) || 0, 0, pane), row?.action ?? null, row?.dialogue ?? null]));
}

/// WORDS OR DRAWING: the panes with open dialogue or coverage findings the
/// arbiter has not looked at as they are now. What needs words only changes the
/// shot row and makes no image.
export function wordCases(run: Run): { pane: number; ledger_ids: string[] }[] {
  if (!extended(run) || run.mode !== "write" || !(Number(run.shot_plan_rev) > 0)) return [];
  const review = workReview(run);
  if (!review || run.extension!.routed.includes(review.id) || triagePending(run)) return [];
  const byPane = new Map<number, string[]>();
  for (const e of openEntries(workable(run, ledgerLite(run.id)))) if (inTrial(run, e.pane) && WORD_ROLES.includes(e.role)) byPane.set(e.pane, [...(byPane.get(e.pane) ?? []), e.id]);
  if (!byPane.size) return [];
  const said = listReviews(run).map((r) => sidesOf(run.id, r.id).words ?? {});
  return [...byPane]
    .filter(([pane]) => said.every((w) => !w[String(pane)] || w[String(pane)].key !== wordKey(run, pane)))
    .sort((a, b) => a[0] - b[0])
    .map(([pane, ledger_ids]) => ({ pane, ledger_ids }));
}

/// The arbiter's word on them. `keep`: the findings that need the drawing.
export function decideWords(run: Run, pane: number, ledger_ids: string[], decision: "words" | "drawing", action: string, keep: string[], reason: string, sid: string): Record<string, unknown> {
  const review = workReview(run);
  if (!review) throw new Error("a review is running; nothing is decided now");
  const done = decision === "words" ? ledger_ids.filter((id) => !keep.includes(id)) : [];
  if (done.length) {
    const label = getPanes(run.id, run.sb_rev)[pane]?.label;
    const plan = currentShotPlan(run);
    if (!plan.some((p) => p.id === label)) throw new Error(`pane ${pane} has no row in the shot plan`);
    const next = plan.map((p) => (p.id === label ? { ...p, action } : p));
    assertShotPlanFraming(next, "the reworded shot plan");
    const rev = Number(run.shot_plan_rev) + 1;
    putShotPlan(run.id, rev, next);
    run.shot_plan_rev = rev;
    putRun(run);
    const drawing = getDrawing(run.id);
    if (drawing) putDrawing({ ...drawing, shot_plan_rev: rev });
    for (const id of done) arbiterApply(requireRun(run.id), id, "fixed", sid, `the shot row's words were changed: ${reason}`, null, false);
    appendActivity(run.id, clip(`The arbiter changed the words of ${label}: ${action}`, LIMITS.activityLine), "info");
  }
  const now = requireRun(run.id);
  const doc = sidesOf(now.id, review.id);
  putSides(now.id, review.id, { ...doc, words: { ...(doc.words ?? {}), [String(pane)]: { decision, key: wordKey(now, pane) } } });
  return { pane, decision, settled: done, ...(keep.length ? { still_open: keep } : {}) };
}

/// The panes the arbiter still has to say it for, with their findings.
export function planCases(run: Run): { pane: number; ledger_ids: string[] }[] {
  if (!extended(run) || !(Number(run.env_rev) > 0)) return [];
  const review = workReview(run);
  if (!review || run.extension!.routed.includes(review.id) || triagePending(run)) return [];
  const doc = carrySides(run, review);
  if (doc.planned) return [];
  const byPane = new Map<number, string[]>();
  for (const e of openEntries(workable(run, ledgerLite(run.id)))) {
    // "The drawing" without its points was said before 1.13.1: asked again.
    const said = doc.rows[String(e.pane)];
    if (inTrial(run, e.pane) && (isGeo(e) || (SET_ROLES.includes(e.role) && !!paneCamera(run, e.pane))) && !(said && (said.decision === "plan" || said.must_change))) byPane.set(e.pane, [...(byPane.get(e.pane) ?? []), e.id]);
  }
  return [...byPane].sort((a, b) => a[0] - b[0]).map(([pane, ledger_ids]) => ({ pane, ledger_ids }));
}

/// The arbiter's word on one pane.
export function decideSide(run: Run, pane: number, ledger_ids: string[], decision: "drawing" | "plan", must_change: string, sid: string): Record<string, unknown> {
  const review = workReview(run);
  if (!review) throw new Error("a review is running; nothing is decided now");
  const doc = sidesOf(run.id, review.id);
  const key = paneStates(run)(Number(run.sb_rev) || 0, Number(run.env_rev) || 0, pane);
  doc.rows[String(pane)] = { decision, must_change: clip(must_change, LIMITS.fix), ledger_ids, by_session: sid, at: nowIso(), key };
  putSides(run.id, review.id, doc);
  return { pane, wrong: decision };
}

/// Is the set plan being corrected? Starts the job when the arbiter found
/// something wrong with it.
export function planBusy(run: Run): boolean {
  if (run.plan_job) return true;
  const review = workReview(run);
  if (!review || run.extension!.routed.includes(review.id)) return false;
  const doc = carrySides(run, review);
  if (doc.planned) return false;
  putSides(run.id, review.id, { ...doc, planned: true });
  const wrong = Object.entries(doc.rows).filter(([, s]) => s.decision === "plan");
  if (!wrong.length || !(Number(run.env_rev) > 0)) return false;
  const panes = getPanes(run.id, run.sb_rev);
  const text = [
    `Storyboarding run ${run.id}: the arbiter looked at ${wrong.length} pane${wrong.length === 1 ? "" : "s"} and found the SET PLAN wrong there, not the drawing.`,
    "Correct the environment model exactly as it says, and nothing else:",
    ...wrong.map(([p, s]) => `- pane ${p} (${panes[Number(p)]?.label ?? `pane ${p}`}): ${s.must_change}`),
    "",
    `1. sbr_env_get({ run_id: "${run.id}" }) shows the model: a pane's camera is cameras["<pane>"], who stands where is positions["<pane>"].`,
    "2. Change them with sbr_env_upsert, in as many calls as you need. A wall, door or item that moves must stay right for every other pane.",
    "3. LOOK at sbr_set_mock({ pane }) for every pane above: it shows what the camera of your draft sees. Compare it with what was asked and",
    "   with the pane's drawing (sbr_pane_image), and correct the numbers until it is right: the pane is redrawn from this picture.",
    `4. When every pane above is done, call sbr_env_commit({ run_id: "${run.id}", summary }) ONCE and end your turn. The plugin has the panes reviewed again.`,
  ].join("\n");
  const old = run.env_session_id;
  try {
    const sid = orchestrateCreateSession({
      folder_id: run.folder_id,
      name: clip(`Storyboard environment: ${run.title}`, 200),
      model: drawingModel(run) ?? run.model,
      system_prompt: `You are the environment builder of storyboarding run ${run.id}. You are not a reviewer. ${AUTONOMOUS_LINE}`,
    });
    putSessionIndex(sid, { run_id: run.id, review_id: null, role: "environment_builder", progress_seq: 0 });
    run.env_session_id = sid;
    run.plan_job = { session_id: sid, panes: wrong.map(([p]) => Number(p)), ledger_ids: [...new Set(wrong.flatMap(([, s]) => s.ledger_ids))], ends: 0, silent: 0, at: nowIso() };
    putRun(run);
    orchestrateSend(sid, `${text}\n${AUTONOMOUS_LINE}`);
  } catch (e) {
    run.plan_job = null;
    putRun(run);
    appendActivity(run.id, `The set plan could not be corrected: ${errMsg(e)}`, "failed");
    return false;
  }
  if (old) {
    try {
      orchestrateTerminate(old);
    } catch (_e) {
      // already stopped
    }
  }
  appendActivity(run.id, clip(`The set plan is being corrected for panes ${wrong.map(([p]) => p).join(", ")}`, LIMITS.activityLine), "info");
  return true;
}

/// `sbr_env_commit` by the plan job's session: one change, so the review of
/// this round checks those panes against the corrected plan.
export function planCommitted(runId: string, sid: string): string | null {
  const run = requireRun(runId);
  const job = run.plan_job;
  if (!job || job.session_id !== sid) return null;
  run.plan_job = null;
  putRun(run);
  const out = submitChange(
    requireRun(runId),
    { summary: `Set plan corrected for ${job.panes.length} pane${job.panes.length === 1 ? "" : "s"}, as the arbiter ruled`, panes: job.panes, env_touched: true, items: [], set_states: [], ledger_ids: job.ledger_ids },
    "the arbiter's ruling on the set plan",
  );
  return out.change.id;
}

/// The plan job's session ended a turn without committing: asked to go on, a
/// bounded number of times; then the round goes on without the correction.
export function planJobEnded(run: Run, sid: string, progressed: boolean): Record<string, unknown> | null {
  const job = run.plan_job;
  if (!job || job.session_id !== sid) return null;
  job.ends++;
  job.silent = progressed ? 0 : job.silent + 1;
  if (job.ends < PLAN_ENDS && job.silent <= LIMITS.idleEnds) {
    putRun(run);
    try {
      orchestrateSend(sid, `Storyboarding run ${run.id}: the corrected set plan is not committed yet. Finish the panes you were given with sbr_env_upsert, then call sbr_env_commit once. ${AUTONOMOUS_LINE}`);
      return { ok: true, nudged: true };
    } catch (_e) {
      // gone: given up below
    }
  }
  run.plan_job = null;
  putRun(run);
  appendActivity(run.id, "The set plan was not corrected: its session stopped. The round goes on without it", "failed");
  return { ok: true, given_up: true };
}

// ── One ticket per pane ─────────────────────────────────────────────────────

/// The newest finding filed under each entry.
function newestFindings(run: Run, ids: string[]): Map<string, Finding> {
  const out = new Map<string, Finding>();
  const want = new Set(ids);
  for (const r of [...listReviews(run)].reverse()) {
    if (!want.size) break;
    const hit = new Map<string, string>();
    for (const f of findingsLite(run.id, r.id)) if (want.has(f.ledger_id)) hit.set(f.ledger_id, f.id);
    if (!hit.size) continue;
    for (const f of findingsById(run.id, r.id, [...hit.values()])) out.set(f.ledger_id, f);
    for (const id of hit.keys()) want.delete(id);
  }
  return out;
}

/// What the painter would be told for each entry, for the one who triages it
/// (1.24.8): it cannot correct a text it never sees.
export function fixTexts(run: Run, rows: LedgerLite[]): Map<string, string> {
  const found = newestFindings(run, rows.map((e) => e.id));
  return new Map(rows.map((e) => [e.id, (e.ruling ? getLedgerEntry(run.id, e.id)?.ruling?.text : null) || decidedArtFix(run.id, e.id) || found.get(e.id)?.fix || ""]));
}

const RANK: Record<Severity, number> = { BLOCKER: 0, MAJOR: 1, MINOR: 2 };
const FULL: [number, number, number, number] = [0, 0, 1, 1];

/// Roles whose findings are about the set, besides the measured ones.
const SET_ROLES = ["environment", "inventory", "scale"];
/// Share of the pane up to which a set finding is a fixture, not the layout.
const SMALL_BOX = 0.12;

/// The panes this round paints, with what is open on each (target.ts). Null
/// while a review runs, or once this review's findings went to the fix desk.
export function roundPanes(run: Run): { review: Review; panes: Map<number, LedgerLite[]>; sides: Record<string, Side> } | null {
  if (!extended(run)) return null;
  const review = workReview(run);
  if (!review || run.extension!.routed.includes(review.id)) return null;
  const severities = fixSeveritiesOf(run);
  const panes = new Map<number, LedgerLite[]>();
  for (const e of openEntries(workable(run, ledgerLite(run.id)))) {
    if (!severities.includes(e.severity) || !inTrial(run, e.pane)) continue;
    panes.set(e.pane, [...(panes.get(e.pane) ?? []), e]);
  }
  return { review, panes, sides: carrySides(run, review).rows };
}

/// How far from its pane a set reference may be.
const ANCHOR_REACH = 12;

/// For each pane, an ACCEPTED drawing of the same room, the nearest one: what
/// the set looks like is taken from it. Panes of one room were redrawn side by
/// side, each from its own blocks, and rejected for not matching each other.
function anchorFinder(run: Run, rounds: ReturnType<typeof listRounds>): (pane: number) => { pane: number; label: string; path: string } | null {
  const panes = getPanes(run.id, run.sb_rev);
  const plan = getShotPlan(run.id, Number(run.shot_plan_rev) || 0) ?? [];
  const roomOf = new Map(plan.map((r) => [r.id, r.room_id ?? null]));
  const good = new Set(rounds.flatMap((r) => r.tickets).filter((t) => t.status === "accepted" && t.whole && t.mock && t.proposal).map((t) => t.proposal!.sha));
  // Not one whose set is still found wrong.
  const bad = new Set(openEntries(ledgerLite(run.id)).filter((e) => isGeo(e) || SET_ROLES.includes(e.role)).map((e) => e.pane));
  const usable = panes.map((p, i) => ({ p, i })).filter(({ p, i }) => !!p.image && !!p.image_path && good.has(p.image) && !bad.has(i) && !!roomOf.get(p.label));
  return (pane) => {
    const room = roomOf.get(panes[pane]?.label ?? "");
    if (!room) return null;
    const near = usable.filter((x) => x.i !== pane && Math.abs(x.i - pane) <= ANCHOR_REACH && roomOf.get(x.p.label) === room).sort((a, b) => Math.abs(a.i - pane) - Math.abs(b.i - pane) || a.i - b.i)[0];
    return near ? { pane: near.i, label: near.p.label, path: near.p.image_path! } : null;
  };
}

/// Every open entry of the run as one ticket per pane.
export function buildPaneTickets(run: Run, review: Review): { tickets: FixTicket[]; notes: string[] } {
  const severities = fixSeveritiesOf(run);
  const sides = carrySides(run, review).rows;
  const panes = getPanes(run.id, run.sb_rev);
  const notes: string[] = [];
  const plan: string[] = [];
  const entries = openEntries(workable(run, ledgerLite(run.id))).filter((e) => {
    if (!severities.includes(e.severity) || !inTrial(run, e.pane)) return false;
    if (isGeo(e) && sides[String(e.pane)]?.decision === "plan") {
      plan.push(e.id);
      return false;
    }
    return true;
  });
  const found = newestFindings(run, entries.map((e) => e.id));
  const byPane = new Map<number, LedgerLite[]>();
  for (const e of entries) byPane.set(e.pane, [...(byPane.get(e.pane) ?? []), e]);
  const tickets: FixTicket[] = [];
  const rounds = listRounds(run.id);
  const anchorOf = anchorFinder(run, rounds);
  const later: string[] = [];
  const unsized: string[] = [];
  for (const [index, all] of [...byPane].sort((a, b) => a[0] - b[0])) {
    const pane = panes[index];
    const meta = pane?.image && pane.image_path ? getImageMeta(pane.image) : null;
    if (!pane?.image || !pane.image_path || !meta || !(meta.width > 0) || !(meta.height > 0)) {
      unsized.push(pane?.label ?? `pane ${index}`);
      continue;
    }
    // What the last review still saw first, then the most serious.
    all.sort((a, b) => Number(b.last_review === review.id) - Number(a.last_review === review.id) || RANK[a.severity] - RANK[b.severity]);
    const mine = all.slice(0, TICKET_ASKS);
    later.push(...all.slice(TICKET_ASKS).map((e) => e.id));
    // What the reviewers agreed the new image must show (target.ts): painted
    // whole, over that picture, with its points and its pose.
    const tg = settledTarget(run, index, pane.image);
    const points = tg?.version.points.length ? pointLines(tg.version) : sides[String(index)]?.decision === "drawing" ? sides[String(index)].must_change : "";
    const asks = mine.map((e): FixAsk => {
      const f = found.get(e.id);
      const ruling = e.ruling ? getLedgerEntry(run.id, e.id)?.ruling?.text : null;
      return { ledger_id: e.id, role: e.role as FixAsk["role"], severity: e.severity, message: f?.message || e.message, fix: ruling || decidedArtFix(run.id, e.id) || f?.fix || "", box: f?.box ?? FULL };
    });
    // A hand or a limb is painted alone, over a mannequin (guides.ts); after
    // the rest of the pane when that needs an image too.
    const limb = new Set(tg ? [] : mine.filter((e, i) => !!found.get(e.id)?.box && !isRestage(e.message) && isLimbAsk(asks[i])).map((e) => e.id));
    const others = mine.filter((e) => !limb.has(e.id));
    // A wrong layout is painted anew over the set plan; a small fixture is not.
    const layout = !!paneCamera(run, index) && others.some((e) => isGeo(e) || (SET_ROLES.includes(e.role) && insideShare(found.get(e.id)?.box) > SMALL_BOX));
    const whole = !!tg || layout || mine.length > AREA_ASKS || others.some((e) => !found.get(e.id)?.box || found.get(e.id)!.computed || isRestage(e.message) || isRestage(found.get(e.id)!.message));
    const rest = whole || !others.length ? [] : asks.filter((a) => limb.has(a.ledger_id));
    const own = asks.filter((a) => !rest.includes(a));
    const mock = whole && (!!tg || others.some((e) => isGeo(e) || SET_ROLES.includes(e.role))) && !!paneCamera(run, index);
    const tries = learned(run, rounds, pane.label, index, pane.image, !whole && !others.length);
    const past = { ...tries, ...(whole && (mock || editsOnly(own)) && !tries.start ? editOfCurrent(run, rounds, pane.label, index, { sha: pane.image, path: pane.image_path }, own) : {}) };
    const anchor = mock ? anchorOf(index) : null;
    const restore = rounds.flatMap((r) => r.tickets).find((t) => t.status === "accepted" && !!t.lost && t.proposal?.sha === pane.image)?.lost;
    const objects = whole ? objectsIn(run, index).map((o) => ({ id: o.id, name: o.name })) : [];
    tickets.push({
      id: `FX-${review.id.slice(-6)}-${index}`,
      pane: index,
      label: pane.label,
      sb_rev: run.sb_rev,
      orig_sha: pane.image,
      orig_path: pane.image_path,
      width: meta.width,
      height: meta.height,
      asks: own,
      rects: own.map((a) => (whole ? [0, 0, meta.width, meta.height] : paddedRect(a.box, meta.width, meta.height))),
      ...(whole ? { whole: true } : {}),
      ...(mock ? { mock: true } : {}),
      ...(anchor ? { anchor } : {}),
      ...(objects.length ? { objects } : {}),
      ...(restore ? { restore } : {}),
      ...(run.extension ? { ext: run.extension.at } : {}),
      ...(whole && points ? { points } : {}),
      ...(whole || others.length ? {} : { kind: "limb" as const }),
      ...(rest.length ? { rest } : {}),
      ...past,
      ...(tg ? { target: tg.version.v, ...(tg.version.figures.length && !past.start ? { hint: { figures: tg.version.figures, cover: [], move: null } } : {}), ...(tg.version.absent.length && !past.start ? { absent: tg.version.absent } : {}) } : {}),
      status: "queued",
      proposal: null,
      conflicts: [],
      decided: null,
    });
  }
  const n = tickets.filter((t) => t.whole).length;
  const limbs = tickets.filter((t) => t.kind === "limb" || t.rest?.length).length;
  if (limbs) notes.push(`${limbs} pane${limbs === 1 ? " gets" : "s get"} only a body part painted again`);
  if (n) notes.push(`${n} pane${n === 1 ? " is" : "s are"} redrawn whole`);
  if (plan.length) notes.push(`${plan.length} finding${plan.length === 1 ? "" : "s"} settled in the set plan, not drawn`);
  if (later.length) notes.push(`${later.length} finding${later.length === 1 ? "" : "s"} beyond ${TICKET_ASKS} on one pane wait for the next round`);
  if (unsized.length) notes.push(`no pane file or unknown pixel size: ${unsized.join(", ")}`);
  return { tickets, notes };
}

/// What a whole-pane ticket names besides its asks: the shot row, the cast's
/// sheets and first panes, and their looks.
export function paneFacts(run: Run, label: string): string[] {
  const plan = run.mode === "write" ? getShotPlan(run.id, Number(run.shot_plan_rev) || 0) : null;
  const i = plan?.findIndex((p) => p.id === label) ?? -1;
  if (!plan || i < 0) {
    const pane = getPanes(run.id, run.sb_rev).findIndex((p) => p.label === label);
    return [...(run.references.length ? [`- References: ${run.references.join(", ")}`] : []), ...(pane >= 0 ? objectLines(run, pane) : [])];
  }
  const row = placedPlan(run, plan)[i];
  const onModel = onModelLine(run, row.cast, firstDrawnByCast(plan, getDrawing(run.id), label));
  const look = lookLine(run, i, row.cast);
  const at = getPanes(run.id, run.sb_rev).findIndex((p) => p.label === label);
  return ["", "The shot row:", ...paneRowLines(row), ...(onModel ? [onModel] : []), ...(look ? [look] : []), ...(run.references.length ? [`- References: ${run.references.join(", ")}`] : []), ...(at >= 0 ? [...nearSides(run, at).map((s) => `- LEFT AND RIGHT here, by the set plan: ${s}`), ...storyLines(run, [at]), ...objectLines(run, at)] : [])];
}
/// RESTAGE findings change their pane's row in the shot plan too, in the
/// reviewer's own words, as a redraw does (writeTools.ts `redrawLedger`).
function restagePlan(run: Run, tickets: FixTicket[]): void {
  if (run.mode !== "write" || !(Number(run.shot_plan_rev) > 0)) return;
  const map: Record<string, Restage> = {};
  for (const t of tickets) {
    for (const a of t.asks) {
      if (!isRestage(a.message)) continue;
      const r = restageFromFinding(a.message, a.fix);
      const prev = map[t.label];
      map[t.label] = prev ? { ...(prev.shot || r.shot ? { shot: prev.shot ?? r.shot } : {}), camera_note: clip(`${prev.camera_note}; ${r.camera_note}`, LIMITS.message) } : r;
    }
  }
  if (!Object.keys(map).length) return;
  try {
    const next = applyRestage(currentShotPlan(run), map);
    assertShotPlanFraming(next, "the restaged shot plan");
    const rev = Number(run.shot_plan_rev) + 1;
    putShotPlan(run.id, rev, next);
    putRun(run);
    const doc = getDrawing(run.id);
    if (doc) putDrawing({ ...doc, shot_plan_rev: rev });
    putRun(run);
  } catch (e) {
    appendActivity(run.id, clip(`The shot plan keeps its rows; the restaged panes are redrawn as their findings ask: ${errMsg(e)}`, LIMITS.activityLine), "info");
  }
}

/// A TRIAL (`sbr_resume` with trial_panes): the round on a few panes, then the
/// run waits for its owner. It counts as no round, and what it decided about
/// the set plan is asked again for the panes it did not touch. With `finish`
/// (`only_panes`) nobody is waited for: one last review, and the run closes.
function trialRound(run: Run, review: Review): boolean {
  const { panes, finish } = run.trial!;
  if (run.trial!.review_id !== review.id) {
    run.trial = { ...run.trial!, review_id: review.id };
    putRun(run);
    appendActivity(run.id, `${finish ? "Fixes on" : "Trial on"} panes ${panes.join(", ")}${finish ? " only" : ""}`, "info");
    const older = getRound(run.id, review.id);
    const working = older ? supplementRound(run, review, older) : startFixDesk(run, review, false).round?.status === "working";
    if (working) return true;
  }
  const now = requireRun(run.id);
  const doc = sidesOf(now.id, review.id);
  putSides(now.id, review.id, { ...doc, planned: false, rows: Object.fromEntries(Object.entries(doc.rows).filter(([, s]) => s.decision !== "plan")) });
  now.trial = null;
  if (finish) {
    startClosing(now, `the fixes on panes ${panes.join(", ")} are done`);
    return true;
  }
  now.status = "needs-owner";
  now.owner_pause = null;
  now.owner_reason = `The trial on panes ${panes.join(", ")} is done. Look at the new images; resume the run to do the same on every pane, or with finish to have its last review and close`;
  now.now = clip(now.owner_reason, LIMITS.activityLine);
  now.updated_at = nowIso();
  putRun(now);
  appendActivity(now.id, now.now, "info");
  return true;
}

function openRows(run: Run): LedgerLite[] {
  return workable(run, ledgerLite(run.id)).filter((e) => !isLedgerSettled(e.status));
}

/// Start this round's fixes, once per finished review. True when the fix desk
/// works now. Closes the run instead when the last round hardly helped.
export function routeRound(run: Run): boolean {
  const review = workReview(run);
  if (!review || run.extension!.routed.includes(review.id)) return false;
  const x = run.extension!;
  if (run.trial) return trialRound(run, review);
  const rows = openRows(run);
  const open = rows.length;
  // What the newest review filed for the first time says nothing about the
  // fixes before it: only what was open then and still is.
  const left = rows.filter((e) => e.first_review !== review.id).length;
  // Counted over other reviewers' findings, the last round says nothing here.
  const core = coreOnly(run);
  const before = x.core === undefined || x.core === core ? x.counts[x.counts.length - 1] : undefined;
  x.core = core;
  x.counts = [...x.counts, open];
  x.routed = [...x.routed, review.id];
  putRun(run);
  if (!open) return false;
  // A round whose fix desk broke off says nothing about whether fixing helps
  // (1.19.4): the live run closed with two rounds unused after one in which 32
  // of 45 tickets were never painted.
  const last = x.routed.length > 1 ? getRound(run.id, x.routed[x.routed.length - 2]) : null;
  const broke = !!last && last.tickets.length > 0 && last.tickets.filter((t) => !!t.proposal).length < last.tickets.length / 2;
  if (before !== undefined && left > before * PROGRESS_SHARE && !broke) {
    startClosing(run, `the last fix round hardly helped: ${before} findings were open before it, and ${left} of those or like them still are`);
    return false;
  }
  appendActivity(run.id, `Extra fix round ${x.counts.length} of ${x.rounds}: ${open} findings open`, "info");
  // A review the desk already worked before the run was reopened gets more
  // tickets; any other a round of its own.
  const older = getRound(run.id, review.id);
  const working = older ? supplementRound(run, review, older) : startFixDesk(run, review, false).round?.status === "working";
  const tickets = (getRound(run.id, review.id)?.tickets ?? []).filter((t) => t.status === "queued" || t.status === "briefed");
  if (tickets.length) {
    restagePlan(requireRun(run.id), tickets);
    const ruled = new Set(ledgerLite(run.id).filter((e) => e.ruling && !e.ruling.routed).map((e) => e.id));
    markRouted(run, tickets.flatMap((t) => t.asks.map((a) => a.ledger_id)).filter((id) => ruled.has(id)));
  }
  return working;
}
