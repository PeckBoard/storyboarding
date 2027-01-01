// The target picture of a pane (docs/WRITER.md, Target Pictures): before a fix
// round paints anything, the reviewers agree on ONE picture of what the new
// image must show. It is drawn by the plugin from the set plan, to scale, with
// the characters posed in it as mannequins and a short list of points; no image
// is generated for it. Each reviewer with a finding on the pane, and the scale
// reviewer, looks at it and either agrees or changes it (a new version, with
// its reason). The fix desk paints over the version all of them agreed to;
// what is still split after two passes the arbiter settles.
//
//   guide/<run>:tg:<pane>   Target
//   run.target_job          who is asked, and in which pass
//
// Only in extra fix rounds that asked for it (`sbr_resume` with `targets`).
// Nothing here waits for ever: a pass ends when everybody asked has answered,
// when their turns ended twice without it, or after TARGET_LIMITS.passMs.

import { arbiterBusy, noteLooked } from "./arbiter";
import { listRounds } from "./fixdesk";
import { GUIDE, blockOut, nearSides, paneCamera, poseArgs, setMockOf } from "./guides";
import { orchestrateCreateSession, orchestrateSend } from "./host";
import { LOCK_MS, runLocked } from "./lock";
import type { Pose } from "./mannequin";
import { AUTONOMOUS_LINE } from "./prompt";
import { ledgerLite } from "./records";
import { storyLines } from "./story";
import { type Side, decidedSince, roundPanes } from "./rounds";
import { callerOf } from "./sessionTools";
import type { MockObject } from "./setMock";
import { appendActivity, clearSessionIdle, clip, getDoc, getEnv, getPanes, nowIso, putDoc, putRun, putSessionIndex, requireRun } from "./store";
import { askable } from "./core";
import { type LedgerLite, type Review, type Run, LIMITS, REVIEWER_ROLES, TEXT_ONLY_ROLES, drawingModel, isLive, roleName } from "./types";
import { argsOf, boxArg, intArg, isObj, onlyKeys, optString, paneArg, reqString, str } from "./validate";

export const TARGET_LIMITS = {
  /// Points a target carries, and the characters of each.
  points: 8,
  point: 200,
  /// Versions of one target; past that the arbiter settles it.
  versions: 12,
  /// A pass ends after this long, whoever has not answered.
  passMs: 25 * 60_000,
  /// Unless the anatomy reviewer is at work and somebody is not posed yet: then
  /// after this long. Fifteen panes to pose took longer than a pass (1.25.3).
  poseMs: 120 * 60_000,
  /// Somebody who has not answered is reminded once after this long.
  nudgeMs: 8 * 60_000,
  /// More than this off against each other is a scale finding.
  offPct: 15,
} as const;

export interface TargetVersion {
  v: number;
  /// A reviewer role, `plugin` (the first version) or `arbiter`.
  by: string;
  by_session: string;
  at: string;
  why: string;
  figures: Pose[];
  absent: string[];
  points: string[];
}

export interface Target {
  pane: number;
  label: string;
  review_id: string;
  /// The drawing and the set plan it is for.
  sha: string | null;
  env_rev: number;
  versions: TargetVersion[];
  /// Who is asked, the version each agreed to, the one each was last shown,
  /// and the pass each last answered in.
  asked: string[];
  agreed: Record<string, { v: number; at: string }>;
  shown: Record<string, number>;
  answered: Record<string, number>;
  /// Who said nothing in the first pass and is not waited for in the second.
  left?: string[];
  settled: { v: number; by: "all" | "arbiter" | "nobody"; why: string; at: string } | null;
}

const keyOf = (runId: string, pane: number) => `${runId}:tg:${pane}`;

export function getTarget(runId: string, pane: number): Target | null {
  const v = getDoc(GUIDE, keyOf(runId, pane));
  return v && typeof v === "object" && Array.isArray(v.versions) && v.versions.length ? (v as Target) : null;
}

function putTarget(runId: string, t: Target): void {
  putDoc(GUIDE, keyOf(runId, t.pane), t);
}

const latest = (t: Target): TargetVersion => t.versions[t.versions.length - 1];

/// The agreed target of a pane, when it is for the drawing and the set plan
/// that are there now.
export function settledTarget(run: Run, pane: number, sha: string | null): { target: Target; version: TargetVersion } | null {
  if (!run.extension?.targets) return null;
  const t = getTarget(run.id, pane);
  if (!t?.settled || t.sha !== sha || t.env_rev !== (Number(run.env_rev) || 0)) return null;
  const version = t.versions.find((x) => x.v === t.settled!.v);
  return version ? { target: t, version } : null;
}

/// The points as the fix desk's brief carries them.
export function pointLines(v: TargetVersion): string {
  return v.points.map((p) => `- ${p}`).join("\n");
}

// ── The picture ─────────────────────────────────────────────────────────────

interface Drawn {
  base64: string;
  problems: string[];
  objects: MockObject[];
}

/// A version as a picture: the set as blocks, and whoever is posed as a
/// mannequin; the others stand in as blocks.
function draw(run: Run, t: Pick<Target, "pane" | "env_rev">, v: Pick<TargetVersion, "figures" | "absent">): Drawn {
  const rev = getEnv(run.id, t.env_rev) ? t.env_rev : Number(run.env_rev) || 0;
  const at = { ...run, env_rev: rev };
  if (!v.figures.length && !v.absent.length) {
    const m = setMockOf(at, t.pane, rev);
    return { base64: m.canvas.png(), problems: [], objects: m.objects };
  }
  const b = blockOut(at, t.pane, { figures: v.figures, cover: [], move: null, absent: v.absent });
  return { base64: b.mock.canvas.png(), problems: b.problems, objects: b.mock.objects };
}

// ── Who is asked ────────────────────────────────────────────────────────────

/// Roles that judge a drawing; the cold reader is never shown the set plan.
const VISUAL: readonly string[] = REVIEWER_ROLES.filter((r) => !(TEXT_ONLY_ROLES as string[]).includes(r) && r !== "cold_read" && r !== "objects");

function votersOf(run: Run, pane: number, entries: LedgerLite[]): string[] {
  const on = askable(run) as string[];
  const want = new Set(entries.map((e) => e.role).filter((r) => VISUAL.includes(r) && on.includes(r)));
  if (on.includes("scale")) want.add("scale");
  // Whoever is in the shot is posed by the anatomy reviewer, finding or not.
  const placed = Object.keys(getEnv(run.id, Number(run.env_rev) || 0)?.positions[String(pane)] ?? {}).length > 0;
  if (placed && on.includes("anatomy")) want.add("anatomy");
  return REVIEWER_ROLES.filter((r) => want.has(r));
}

function splitPoints(text: string): string[] {
  return text
    .split(/\n+/)
    .map((l) => l.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, "").trim())
    .filter(Boolean)
    .map((l) => clip(l, TARGET_LIMITS.point))
    .slice(0, TARGET_LIMITS.points);
}

/// The pose of the newest image tried on this very drawing.
function lastPose(run: Run, label: string, sha: string): { figures: Pose[]; absent: string[] } | null {
  const tries = listRounds(run.id)
    .flatMap((r) => r.tickets)
    .filter((t) => t.label === label && t.orig_sha === sha && t.kind !== "limb" && !!t.pose && !!t.proposal)
    .sort((a, b) => (a.proposal!.at < b.proposal!.at ? 1 : -1));
  return tries.length ? { figures: tries[0].pose!.figures, absent: tries[0].absent ?? [] } : null;
}

function firstVersion(run: Run, review: Review, pane: number, label: string, sha: string, entries: LedgerLite[], side: Side | undefined): Target {
  const env_rev = Number(run.env_rev) || 0;
  const prev = getTarget(run.id, pane);
  // Nor is anything carried over from before a decision that changes the pane.
  const stale = !!prev && decidedSince(ledgerLite(run.id), pane, prev.settled?.at ?? latest(prev).at);
  const kept = prev && prev.sha === sha && !stale ? (prev.versions.find((x) => x.v === prev.settled?.v) ?? latest(prev)) : null;
  const past = kept || stale ? null : lastPose(run, label, sha);
  const ruled = side?.decision === "drawing" ? splitPoints(side.must_change) : [];
  let figures = kept?.figures ?? past?.figures ?? [];
  let absent = kept?.absent ?? past?.absent ?? [];
  // A pose made for another set plan may not fit this one.
  try {
    if (figures.length && draw(run, { pane, env_rev }, { figures, absent }).problems.length) figures = [];
  } catch (_e) {
    figures = [];
    absent = [];
  }
  const first: TargetVersion = {
    v: 1,
    by: "plugin",
    by_session: "",
    at: nowIso(),
    why: kept
      ? "Carried over from the last round: the pane still has the same drawing."
      : past
        ? "The set plan as this pane's camera sees it, with the pose of the last image tried."
        : "The set plan as this pane's camera sees it. Nobody is posed yet.",
    figures,
    absent,
    points: ruled.length ? ruled : (kept?.points ?? []),
  };
  return { pane, label, review_id: review.id, sha, env_rev, versions: [first], asked: votersOf(run, pane, entries), agreed: {}, shown: {}, answered: {}, settled: null };
}

// ── The messages ────────────────────────────────────────────────────────────

function targetPrompt(run: Run, role: string): string {
  return [
    `You are the ${roleName(role)} reviewer of Peckboard storyboarding run ${run.id} (${run.title}). The review is over; your part now is to`,
    "agree with the other reviewers on the TARGET PICTURE of each pane you are asked about: what the next image of it must show.",
    "You look at pictures with sbr_target, sbr_pane_image and sbr_set_mock, never with a file tool. You generate no image yourself.",
    AUTONOMOUS_LINE,
  ].join("\n");
}

const ROLE_LINE: Record<string, string> = {
  scale: "As the scale reviewer: is everything at the SIZE the set plan gives it, against the people and against the panes before and after? Measure the drawing with sbr_measure({ pane, marks }) and put what is off into the points, with numbers.",
  anatomy: "As the anatomy reviewer YOU pose whoever is in the shot: nobody stays a stand-in block. Chest and head face the way the set plan has them; the body rests ON what carries it; each hand is on what it holds, with an arm that gets there in front of the body and a wrist that can close across the thing. Carry the pose on from the pane before. Pose with change.figures; you cannot agree before that.",
  character: "As the character reviewer: do the points say what each character wears and carries in this pane, where that was wrong?",
};

function askText(run: Run, role: string, panes: { pane: number; label: string }[], again: string[] = []): string {
  return [
    `Storyboarding run ${run.id}: before anything is painted in this fix round, the reviewers agree on ONE TARGET PICTURE per pane: what the new image`,
    `must show. You are asked as the ${roleName(role)} reviewer about ${panes.length} pane${panes.length === 1 ? "" : "s"}: ${panes.map((p) => `${p.pane} (${p.label})`).join(", ")}.`,
    ...(again.length ? ["Since you last looked, another reviewer changed these:", ...again] : []),
    "For each pane, in order:",
    "1. sbr_target({ pane }) shows the target as it stands: the set plan as blocks, to scale, with the figures posed in it; the points the image must",
    "   get right; who changed what and why; and the findings open on the pane. LOOK at it next to the drawing (sbr_pane_image({ pane })).",
    "2. Right for your subject? sbr_target({ pane, agree: true }).",
    "   Wrong, or something of yours is missing? Change it: sbr_target({ pane, change: { why, points?, figures?, absent? } }).",
    `   points is the WHOLE new list, at most ${TARGET_LIMITS.points} short ones: keep the others' points unless one is wrong, and say in why what you dropped.`,
    "   figures poses the characters as sbr_pose takes them (joints as [x, y] on the pane; the set plan gives the height); a pose a body cannot take is refused.",
    "   The answer shows your new version: LOOK at it. Everybody else is then asked about it again.",
    "   The set itself (a wall, the size of an item, the camera) is not changed here: that is the set plan's, and was decided before this.",
    ...(ROLE_LINE[role] ? [ROLE_LINE[role]] : []),
    `Agree only to what you looked at. When you are through all of them, end your turn. ${AUTONOMOUS_LINE}`,
  ].join("\n");
}

/// Ask a role: the session it was asked in before in this job, else a FRESH
/// one. The role's session of the review is not used: one that was started
/// before an update of the plugin does not know these tools. Null when no
/// session can be had.
function ask(run: Run, review: Review, role: string, text: string, known?: string): string | null {
  const old = known;
  if (old) {
    try {
      if (orchestrateSend(old, text)) return old;
    } catch (_e) {
      // gone: a fresh one below
    }
  }
  try {
    const sid = orchestrateCreateSession({
      folder_id: run.folder_id,
      name: clip(`Storyboard target · ${roleName(role)}: ${run.title}`, 200),
      model: (run.settings.models as Record<string, string>)[role] ?? drawingModel(run) ?? run.model,
      system_prompt: targetPrompt(run, role),
    });
    putSessionIndex(sid, { run_id: run.id, review_id: review.id, role: role as any, progress_seq: 0 });
    orchestrateSend(sid, text);
    return sid;
  } catch (e) {
    appendActivity(run.id, clip(`No ${roleName(role).toLowerCase()} reviewer could be asked about the target pictures: ${e instanceof Error ? e.message : String(e)}`, LIMITS.activityLine), "failed");
    return null;
  }
}

// ── The job ─────────────────────────────────────────────────────────────────

type Job = NonNullable<Run["target_job"]> & { silent?: string[]; given?: Record<string, number> };

function targetsOf(run: Run, job: Job): Target[] {
  return job.panes.map((p) => getTarget(run.id, p)).filter((t): t is Target => !!t && t.review_id === job.review_id);
}

/// The roles a target still waits for in this pass.
function owes(t: Target, job: Job): string[] {
  if (t.settled) return [];
  const out = (job.silent ?? []).filter((x) => x.startsWith(`${job.pass}:`)).map((x) => x.slice(String(job.pass).length + 1));
  return t.asked.filter((r) => !!job.sessions[r] && t.answered[r] !== job.pass && !out.includes(r) && !(t.left ?? []).includes(r));
}

function finish(run: Run, job: Job, targets: Target[]): void {
  const x = run.extension!;
  x.targeted = [...(x.targeted ?? []), job.review_id];
  run.target_job = null;
  run.updated_at = nowIso();
  putRun(run);
  const by = (k: string) => targets.filter((t) => t.settled?.by === k).length;
  appendActivity(run.id, clip(`Target pictures settled for ${targets.length} pane${targets.length === 1 ? "" : "s"}: ${by("all")} agreed by the reviewers, ${by("arbiter")} by the arbiter, ${by("nobody")} with nobody answering`, LIMITS.activityLine), "info");
}

function settle(run: Run, t: Target, by: "all" | "arbiter" | "nobody", why: string, v = latest(t).v): void {
  t.settled = { v, by, why: clip(why, LIMITS.note), at: nowIso() };
  putTarget(run.id, t);
}

function start(run: Run, rp: NonNullable<ReturnType<typeof roundPanes>>): boolean {
  const { review } = rp;
  const panes = getPanes(run.id, run.sb_rev);
  const made: Target[] = [];
  for (const [index, entries] of [...rp.panes].sort((a, b) => a[0] - b[0])) {
    const p = panes[index];
    if (!p?.image || !paneCamera(run, index) || !entries.some((e) => VISUAL.includes(e.role))) continue;
    const t = firstVersion(run, review, index, p.label, p.image, entries, rp.sides[String(index)]);
    putTarget(run.id, t);
    made.push(t);
  }
  const job: Job = { review_id: review.id, panes: made.map((t) => t.pane), pass: 1, at: nowIso(), sessions: {} };
  const roles = REVIEWER_ROLES.filter((r) => made.some((t) => t.asked.includes(r)));
  for (const role of roles) {
    const mine = made.filter((t) => t.asked.includes(role));
    const sid = ask(run, review, role, askText(run, role, mine));
    if (sid) job.sessions[role] = sid;
  }
  run.target_job = job;
  run.now = clip(`The reviewers agree on the target pictures of ${made.length} pane${made.length === 1 ? "" : "s"}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  if (!made.length) {
    finish(run, job, []);
    return false;
  }
  appendActivity(run.id, clip(`Target pictures: ${Object.keys(job.sessions).map(roleName).join(", ") || "nobody"} asked about ${made.length} pane${made.length === 1 ? "" : "s"} before anything is painted`, LIMITS.activityLine), "info");
  return true;
}

/// A pass is over: settle what everybody agreed to, ask again about what
/// changed, or hand what is still split to the arbiter.
function endPass(run: Run, review: Review, job: Job, targets: Target[]): void {
  const again = new Map<string, Target[]>();
  for (const t of targets) {
    if (t.settled) continue;
    const L = latest(t).v;
    const spoke = t.asked.filter((r) => t.answered[r] !== undefined);
    const silent = t.asked.filter((r) => t.answered[r] === undefined);
    const note = silent.length ? ` ${silent.map(roleName).join(", ")} did not answer.` : "";
    if (!spoke.length) {
      settle(run, t, "nobody", "No reviewer answered; the first version is used.");
      continue;
    }
    const split = spoke.filter((r) => t.agreed[r]?.v !== L);
    if (!split.length) {
      settle(run, t, "all", `Agreed by ${spoke.map(roleName).join(", ")}.${note}`);
      continue;
    }
    if (job.pass === 1) for (const r of split) again.set(r, [...(again.get(r) ?? []), t]);
  }
  const open = targets.filter((t) => !t.settled);
  if (!open.length) return finish(run, job, targets);
  if (job.pass === 1) {
    job.pass = 2;
    job.at = nowIso();
    for (const [role, list] of again) {
      const lines = list.map((t) => `- pane ${t.pane} (${t.label}): version ${latest(t).v} by ${roleName(latest(t).by)}: ${latest(t).why}`);
      const sid = ask(run, review, role, askText(run, role, list, lines), job.sessions[role]);
      if (sid) job.sessions[role] = sid;
      else delete job.sessions[role];
    }
    // Who is not asked again has answered this pass already.
    for (const t of open) {
      for (const r of t.asked) if (!(again.get(r) ?? []).includes(t) && t.answered[r] !== undefined) t.answered[r] = 2;
      t.left = t.asked.filter((r) => t.answered[r] === undefined);
      putTarget(run.id, t);
    }
    run.target_job = job;
    putRun(run);
    appendActivity(run.id, clip(`Target pictures: ${open.length} pane${open.length === 1 ? " was" : "s were"} changed; the reviewers who had not agreed to the newest version are asked once more`, LIMITS.activityLine), "info");
    return;
  }
  job.pass = 3;
  job.at = nowIso();
  run.target_job = job;
  putRun(run);
  appendActivity(run.id, clip(`Target pictures: the reviewers are still split on ${open.map((t) => t.label).join(", ")} after two passes; the arbiter settles them`, LIMITS.activityLine), "info");
}

/// Is the round still agreeing on its target pictures? Starts that once per
/// finished review (autopilot.ts, after the set plan is corrected).
export function targetsBusy(run: Run): boolean {
  if (!run.extension?.targets || !(Number(run.env_rev) > 0)) return false;
  const rp = roundPanes(run);
  if (!rp || (run.extension.targeted ?? []).includes(rp.review.id)) return false;
  const job = run.target_job as Job | null | undefined;
  if (!job || job.review_id !== rp.review.id) return start(run, rp);
  const targets = targetsOf(run, job);
  if (job.pass >= 3) {
    const open = targets.filter((t) => !t.settled);
    // Nobody will decide them (the arbiter gave up for this round).
    if (open.length && !arbiterBusy(run)) for (const t of open) settle(run, t, "nobody", "The reviewers were split and the arbiter did not decide; the newest version is used.");
    if (open.length && arbiterBusy(run)) return true;
    finish(run, job, targets);
    return false;
  }
  const waiting = targets.filter((t) => owes(t, job).length);
  const age = Date.now() - Date.parse(job.at);
  const posing = targets.some((t) => t.shown.anatomy !== undefined) && waiting.some((t) => owes(t, job).includes("anatomy") && !latest(t).figures.length && !latest(t).absent.length);
  if (waiting.length && age < (posing ? TARGET_LIMITS.poseMs : TARGET_LIMITS.passMs)) {
    if (age >= TARGET_LIMITS.nudgeMs) remind(run, job, waiting);
    return true;
  }
  endPass(run, rp.review, job, targets);
  return !!requireRun(run.id).target_job;
}

function remind(run: Run, job: Job, waiting: Target[], only?: string): void {
  const done = new Set(job.nudged ?? []);
  let sent = false;
  for (const role of Object.keys(job.sessions)) {
    if ((only && role !== only) || done.has(`${job.pass}:${role}`)) continue;
    const mine = waiting.filter((t) => owes(t, job).includes(role));
    if (!mine.length) continue;
    done.add(`${job.pass}:${role}`);
    sent = true;
    try {
      orchestrateSend(job.sessions[role], `Storyboarding run ${run.id}: the target picture${mine.length === 1 ? "" : "s"} of pane${mine.length === 1 ? "" : "s"} ${mine.map((t) => t.pane).join(", ")} still wait${mine.length === 1 ? "s" : ""} for you: sbr_target({ pane }), LOOK, then agree or change it. Then end your turn. ${AUTONOMOUS_LINE}`);
    } catch (_e) {
      job.silent = [...(job.silent ?? []), `${job.pass}:${role}`];
    }
  }
  if (!sent) return;
  job.nudged = [...done];
  run.target_job = job;
  putRun(run);
}

/// The turn of a session that is asked ended (watchdog.ts): reminded once of
/// what it left, then counted as silent for this pass.
export function targetEnded(run: Run, sid: string): Record<string, unknown> | null {
  const job = run.target_job as Job | null | undefined;
  if (!job || job.pass >= 3 || !isLive(run)) return null;
  const role = Object.keys(job.sessions).find((r) => job.sessions[r] === sid);
  if (!role) return null;
  const waiting = targetsOf(run, job).filter((t) => owes(t, job).includes(role));
  if (!waiting.length) return { ok: true, target: "answered" };
  // A turn that answered some of a long list is no silent one (1.25.3).
  const given = targetsOf(run, job).filter((t) => t.answered[role] === job.pass).length;
  if (given > (job.given?.[`${job.pass}:${role}`] ?? 0)) {
    job.given = { ...(job.given ?? {}), [`${job.pass}:${role}`]: given };
    job.nudged = (job.nudged ?? []).filter((x) => x !== `${job.pass}:${role}`);
  }
  if (!(job.nudged ?? []).includes(`${job.pass}:${role}`)) {
    remind(run, job, waiting, role);
    return { ok: true, target: "reminded" };
  }
  job.silent = [...(job.silent ?? []), `${job.pass}:${role}`];
  run.target_job = job;
  putRun(run);
  return { ok: true, target: "silent" };
}

// ── The arbiter ─────────────────────────────────────────────────────────────

/// The panes whose target the reviewers could not agree on.
export function targetCases(run: Run): { pane: number; ledger_ids: string[] }[] {
  const job = run.target_job;
  if (!job || job.pass < 3 || !run.extension?.targets) return [];
  const rows = ledgerLite(run.id);
  return targetsOf(run, job)
    .filter((t) => !t.settled)
    .map((t) => ({ pane: t.pane, ledger_ids: rows.filter((e) => e.pane === t.pane && e.status === "open" && !e.pending_resolution).slice(0, 12).map((e) => e.id) }));
}

/// What a target case rests on.
export function targetEvidence(runId: string, pane: number): unknown {
  const t = getTarget(runId, pane);
  return t ? [t.versions.length, t.agreed, t.settled?.v ?? null] : null;
}

export function targetCase(run: Run, pane: number): Record<string, unknown> {
  const t = getTarget(run.id, pane)!;
  return {
    pane,
    label: t.label,
    versions: t.versions.map((v) => ({ version: v.v, by: roleName(v.by), why: v.why, points: v.points, figures_posed: v.figures.length, look: `sbr_target({ pane: ${pane}, version: ${v.v} })` })),
    agreed: Object.fromEntries(t.asked.map((r) => [roleName(r), t.agreed[r]?.v ?? "did not answer"])),
  };
}

/// The arbiter's word: one version, with points of its own if it has any.
export function decideTarget(run: Run, pane: number, version: unknown, extra: string, reason: string, sid: string, looked: string[]): Record<string, unknown> {
  const t = getTarget(run.id, pane);
  if (!t || t.settled) throw new Error(`the target picture of pane ${pane} is settled already; ask for the next case`);
  const chosen = t.versions.find((x) => x.v === version);
  if (!chosen) throw new Error(`version is required with "choose": one of ${t.versions.map((x) => x.v).join(", ")}`);
  if (!looked.includes(`target:${pane}:${chosen.v}`)) throw new Error(`LOOK at it first: sbr_target({ pane: ${pane}, version: ${chosen.v} })`);
  const more = splitPoints(extra);
  let v = chosen.v;
  if (more.length) {
    v = latest(t).v + 1;
    t.versions.push({ ...chosen, v, by: "arbiter", by_session: sid, at: nowIso(), why: clip(reason, 300), points: [...chosen.points, ...more].slice(0, TARGET_LIMITS.points) });
  }
  settle(run, t, "arbiter", reason, v);
  return { pane, target_version: v };
}

// ── The page and the history ────────────────────────────────────────────────

export interface TargetView {
  review_id: string;
  current: boolean;
  versions: { v: number; by: string; at: string; why: string; points: string[]; figures: number }[];
  asked: { role: string; agreed: number | null }[];
  settled: Target["settled"];
  /// Being agreed on right now, and who has not answered.
  pass: number | null;
  waiting: string[];
}

export function targetView(run: Run, pane: number, sha: string | null): TargetView | null {
  const t = getTarget(run.id, pane);
  if (!t) return null;
  const job = run.target_job as Job | null | undefined;
  const live = !!job && job.review_id === t.review_id && job.panes.includes(pane) && !t.settled;
  return {
    review_id: t.review_id,
    current: t.sha === sha,
    versions: t.versions.map((v) => ({ v: v.v, by: roleName(v.by === "plugin" ? "From the set plan" : v.by), at: v.at, why: v.why, points: v.points, figures: v.figures.length })),
    asked: t.asked.map((r) => ({ role: roleName(r), agreed: t.agreed[r]?.v ?? null })),
    settled: t.settled,
    pass: live ? job!.pass : null,
    waiting: live && job!.pass < 3 ? owes(t, job!).map(roleName) : live ? ["Arbiter"] : [],
  };
}

/// One version as a picture, for the page (history.ts `guideRoute`).
export function targetPicture(run: Run, pane: number, version: number | null): { base64: string; note: string } {
  const t = getTarget(run.id, pane);
  if (!t) throw new Error(`pane ${pane} has no target picture`);
  const v = version === null ? latest(t) : t.versions.find((x) => x.v === version);
  if (!v) throw new Error(`the target picture of pane ${pane} has versions 1 to ${t.versions.length}`);
  return { base64: draw(run, t, v).base64, note: `Target picture, version ${v.v}: the set plan to scale${v.figures.length ? ", with the figures posed in it" : ""}.` };
}

// ── sbr_target ──────────────────────────────────────────────────────────────

function reader(a: Record<string, any>, context: any): { run: Run; sid: string; role: string | null } {
  const { sid, entry } = callerOf(context);
  const named = optString(a, "run_id", 80);
  if (entry && named && named !== entry.run_id) throw new Error(`this session belongs to run ${entry.run_id}, not to ${named}`);
  const run = requireRun(entry?.run_id ?? reqString(a, "run_id", 80));
  if (entry?.role === "cold_read") throw new Error("the cold reader judges the boards only");
  return { run, sid, role: entry?.role ?? null };
}

function answer(run: Run, t: Target, v: TargetVersion, next: string): Record<string, unknown> {
  const pic = draw(run, t, v);
  const open = ledgerLite(run.id).filter((e) => e.pane === t.pane && e.status === "open");
  return {
    pane: t.pane,
    label: t.label,
    version: v.v,
    newest: latest(t).v,
    points: v.points,
    figures: v.figures,
    absent: v.absent,
    versions: t.versions.map((x) => ({ version: x.v, by: roleName(x.by === "plugin" ? "the set plan" : x.by), why: x.why })),
    agreed: Object.fromEntries(t.asked.map((r) => [roleName(r), t.agreed[r]?.v ?? null])),
    settled: t.settled,
    findings: open.slice(0, 20).map((e) => ({ ledger_id: e.id, by: roleName(e.role), severity: e.severity, message: e.message.slice(0, 220) })),
    ...(storyLines(run, [t.pane]).length ? { story_decisions: storyLines(run, [t.pane]) } : {}),
    ...(pic.problems.length ? { problems: pic.problems } : {}),
    left_to_right: pic.objects,
    ...(nearSides(run, t.pane).length ? { sides: nearSides(run, t.pane) } : {}),
    note:
      "The set plan as this pane's camera sees it, to scale: blocks for place, size and order. A posed figure is a mannequin (RED its own RIGHT, BLUE its LEFT); " +
      "a character nobody posed is a plain stand-in. The points say what a block cannot show: cover, costume, light, what a hand holds.",
    next,
    _image_base64: pic.base64,
    _image_mime: "image/png",
  };
}

function pointsArg(c: Record<string, any>): string[] | null {
  if (c.points === undefined || c.points === null) return null;
  if (!Array.isArray(c.points) || c.points.length > TARGET_LIMITS.points) throw new Error(`change.points must be the whole list, at most ${TARGET_LIMITS.points} points`);
  return c.points.map((p: unknown, i: number) => {
    const s = str(p);
    if (!s) throw new Error(`change.points[${i}] must be a sentence`);
    if (s.length > TARGET_LIMITS.point) throw new Error(`change.points[${i}] is ${s.length} characters, over the limit of ${TARGET_LIMITS.point}`);
    return s;
  });
}

export function toolTarget(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "pane", "version", "agree", "change"]);
  const { run, sid, role } = reader(a, context);
  const pane = paneArg(a, "pane", Math.max(1, run.pane_count, getPanes(run.id, run.sb_rev).length));
  const t = getTarget(run.id, pane);
  if (!t) return { pane, target: null, next: "This pane has no target picture: one is made when a fix round begins, for a pane with open findings and a camera in the set plan." };
  const L = latest(t);
  const writes = a.agree !== undefined || a.change !== undefined;
  const want = intArg(a, "version", 1, 1000);
  if (!writes) {
    const v = want === null ? L : t.versions.find((x) => x.v === want);
    if (!v) throw new Error(`version must be from 1 to ${L.v}`);
    const job = run.target_job as Job | null | undefined;
    const mine = !!role && !t.settled && !!job && job.sessions[role] === sid && t.asked.includes(role);
    // A look takes the run's lock only for the line it writes, never while the
    // picture is drawn: a dozen reviewers look at once (lib.ts UNLOCKED_TOOLS).
    if ((mine && v === L && t.shown[role!] !== L.v) || role === "arbiter") {
      runLocked(run.id, LOCK_MS.call, () => {
        const f = getTarget(run.id, pane);
        if (f && mine && v === L && f.shown[role!] !== L.v) {
          f.shown[role!] = L.v;
          putTarget(run.id, f);
        }
        if (role === "arbiter") noteLooked(run.id, sid, `target:${pane}:${v.v}`);
      });
    }
    return answer(
      run,
      t,
      v,
      t.settled
        ? `Settled: version ${t.settled.v} is what the new image is painted from (${t.settled.why})`
        : mine
          ? v === L
            ? `LOOK at it next to the drawing. Right for your subject: sbr_target({ pane: ${pane}, agree: true }). Not right: sbr_target({ pane: ${pane}, change: { why, points?, figures?, absent? } }).`
            : `This is an earlier version; the newest is ${L.v}.`
          : "Reads only.",
    );
  }
  return runLocked(run.id, LOCK_MS.call, () => writeTarget(run.id, pane, a, sid, role, want));
}

/// Agree to a target, or change it: with the run's lock, on what is stored now.
function writeTarget(runId: string, pane: number, a: Record<string, any>, sid: string, role: string | null, want: number | null): unknown {
  const run = requireRun(runId);
  const t = getTarget(run.id, pane);
  if (!t) throw new Error(`pane ${pane} has no target picture`);
  const L = latest(t);
  const job = run.target_job as Job | null | undefined;
  if (!role || !t.asked.includes(role)) throw new Error(`only the reviewers asked about pane ${pane}'s target can agree to it or change it: ${t.asked.map(roleName).join(", ") || "nobody"}`);
  if (!isLive(run)) throw new Error(`run ${run.id} is not working now; nothing is agreed. End your turn`);
  if (t.settled) throw new Error(`the target picture of pane ${pane} is settled (version ${t.settled.v}); end your turn`);
  if (!job || job.review_id !== t.review_id || job.pass >= 3) throw new Error(`the reviewers' passes on pane ${pane} are over: the arbiter settles it. End your turn`);
  if (job.sessions[role] !== sid) throw new Error(`another session answers for the ${roleName(role).toLowerCase()} reviewer now; end your turn`);
  if (a.agree !== undefined && a.change !== undefined) throw new Error("agree or change, not both: a change is your agreement to your own version");
  if (a.agree !== undefined) {
    if (a.agree !== true) throw new Error("agree must be true; to object, change the target and say why");
    if (want !== null && want !== L.v) throw new Error(`version ${want} is not the newest any more: look at version ${L.v} with sbr_target({ pane: ${pane} })`);
    if (t.shown[role] !== L.v) throw new Error(`LOOK at version ${L.v} first: sbr_target({ pane: ${pane} }). You agree to what you saw`);
    // Nobody can say of a stand-in block that a body can do this (1.25.0).
    if (role === "anatomy") {
      const off = blockOut(run, pane, { figures: L.figures, cover: [], move: null, absent: L.absent }).problems;
      if (off.length) throw new Error(`the figures are yours to pose before you agree, with both hands on what they hold: sbr_target({ pane: ${pane}, change: { why, figures, absent? } }). ${off.join("; ")}`);
    }
    t.agreed[role] = { v: L.v, at: nowIso() };
    t.answered[role] = job.pass;
    putTarget(run.id, t);
    clearSessionIdle(sid);
    return { pane, agreed: L.v, next: "Recorded. Take the next pane you were asked about, or end your turn." };
  }
  const c = a.change;
  if (!isObj(c)) throw new Error("change must be an object: { why, points?, figures?, absent? }");
  onlyKeys(c, ["why", "points", "figures", "absent"], "change");
  if (t.versions.length >= TARGET_LIMITS.versions) throw new Error(`this target has ${t.versions.length} versions already; the arbiter settles it. Agree to the newest or end your turn`);
  const why = reqString(c, "why", 300, "change");
  const points = pointsArg(c);
  const figures = c.figures === undefined || c.figures === null ? null : poseArgs({ figures: c.figures }, true).figures;
  let absent: string[] | null = null;
  if (c.absent !== undefined && c.absent !== null) {
    if (!Array.isArray(c.absent) || c.absent.length > 6) throw new Error("change.absent must be a list of at most 6 character ids");
    absent = c.absent.map(str).filter(Boolean);
  }
  if (!points && !figures && !absent) throw new Error("a change gives points, figures or absent; to accept the target as it is, agree");
  const next: TargetVersion = { v: L.v + 1, by: role, by_session: sid, at: nowIso(), why, figures: figures ?? L.figures, absent: absent ?? L.absent, points: points ?? L.points };
  const pic = draw(run, t, next);
  if ((figures || absent) && pic.problems.length) throw new Error(`nothing was saved, the pose cannot be drawn like this: ${pic.problems.join("; ")}`);
  t.versions.push(next);
  t.agreed[role] = { v: next.v, at: next.at };
  t.shown[role] = next.v;
  t.answered[role] = job.pass;
  putTarget(run.id, t);
  clearSessionIdle(sid);
  appendActivity(run.id, clip(`Target picture of ${t.label}: version ${next.v} by ${roleName(role)}: ${why}`, LIMITS.activityLine), "info");
  return answer(run, t, next, `Saved as version ${next.v}. LOOK at it: if it does not show what you mean, change it again. The other reviewers are asked about it.`);
}

// ── sbr_measure ─────────────────────────────────────────────────────────────

const EDGE = 0.004;
const cut = (x0: number, y0: number, x1: number, y1: number) => x0 <= EDGE || y0 <= EDGE || x1 >= 1 - EDGE || y1 >= 1 - EDGE;
const pct = (drawn: number, plan: number) => Math.round((drawn / plan - 1) * 100);

/// The size of things AS DRAWN against the set plan, and against each other.
export function toolMeasure(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "pane", "marks"]);
  const { run, sid } = reader(a, context);
  const pane = paneArg(a, "pane", Math.max(1, run.pane_count, getPanes(run.id, run.sb_rev).length));
  if (!Array.isArray(a.marks) || !a.marks.length || a.marks.length > 8) throw new Error("marks is required: 1 to 8 things, each { id, box } with the outline of what one sees of it in the DRAWING");
  const m = setMockOf(run, pane, Number(run.env_rev) || 0);
  const ids = Object.keys(m.extents);
  const things = (a.marks as unknown[]).map((raw, i) => {
    if (!isObj(raw)) throw new Error(`marks[${i}] must be an object: { id, box }`);
    onlyKeys(raw, ["id", "box"], `marks[${i}]`);
    const given = reqString(raw, "id", 80, `marks[${i}]`);
    const box = boxArg(raw, "box", `marks[${i}]`);
    if (!box) throw new Error(`marks[${i}].box is required: [x, y, w, h] in 0–1 of the pane`);
    const id = ids.find((k) => k.toLowerCase() === given.toLowerCase()) ?? m.objects.find((o) => o.name.toLowerCase() === given.toLowerCase())?.id;
    if (!id) throw new Error(`marks[${i}].id: '${given}' is not in this camera's view by the set plan. In view: ${ids.join(", ") || "nothing"}`);
    const [x0, y0, x1, y1] = m.extents[id];
    const plan = { w: x1 - x0, h: y1 - y0 };
    return {
      id,
      drawn: { w: box[2], h: box[3] },
      plan,
      width_off_pct: pct(box[2], plan.w),
      height_off_pct: pct(box[3], plan.h),
      cut_by_frame: cut(x0, y0, x1, y1) || cut(box[0], box[1], box[0] + box[2], box[1] + box[3]),
    };
  });
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const pairs: Record<string, unknown>[] = [];
  const off: string[] = [];
  for (let i = 0; i < things.length; i++) {
    for (let j = i + 1; j < things.length; j++) {
      const p = things[i];
      const q = things[j];
      if (p.id === q.id) continue;
      const h = pct(p.drawn.h / q.drawn.h, p.plan.h / q.plan.h);
      const w = pct(p.drawn.w / q.drawn.w, p.plan.w / q.plan.w);
      const unsure = p.cut_by_frame || q.cut_by_frame;
      pairs.push({ a: p.id, b: q.id, height_off_pct: h, width_off_pct: w, drawn_height_ratio: r2(p.drawn.h / q.drawn.h), plan_height_ratio: r2(p.plan.h / q.plan.h), ...(unsure ? { unsure: "one of them is cut by the frame" } : {}) });
      if (unsure) continue;
      if (Math.abs(h) > TARGET_LIMITS.offPct) off.push(`${p.id} is drawn ${Math.abs(h)}% too ${h > 0 ? "tall" : "low"} against ${q.id} (height ratio ${r2(p.drawn.h / q.drawn.h)} in the drawing, ${r2(p.plan.h / q.plan.h)} by the set plan)`);
      if (Math.abs(w) > TARGET_LIMITS.offPct) off.push(`${p.id} is drawn ${Math.abs(w)}% too ${w > 0 ? "wide" : "narrow"} against ${q.id} (width ratio ${r2(p.drawn.w / q.drawn.w)} in the drawing, ${r2(p.plan.w / q.plan.w)} by the set plan)`);
    }
  }
  // Nothing is written: no lock, however many measure at once.
  void sid;
  return {
    pane,
    env_rev: Number(run.env_rev) || 0,
    things: things.map((t) => ({ ...t, drawn: { w: r2(t.drawn.w), h: r2(t.drawn.h) }, plan: { w: r2(t.plan.w), h: r2(t.plan.h) } })),
    pairs,
    off,
    limit_pct: TARGET_LIMITS.offPct,
    note: "Sizes are shares of the frame. One thing alone may be off because the drawing is framed tighter or wider than the plan's camera: that is the framing reviewer's. What counts for scale is a PAIR.",
    next: off.length
      ? "Check your outlines once against the picture below. If they hold, file each with sbr_finding: these numbers in the evidence, a box around the thing of the wrong size, and the set plan as its example."
      : things.length < 2
        ? "Mark a second thing (somebody, or another large thing) to compare them."
        : "No pair is off by more than the limit. Nothing was saved.",
    _image_base64: m.canvas.png(),
    _image_mime: "image/png",
  };
}

// ── Registry ────────────────────────────────────────────────────────────────

export const TARGET_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_target: toolTarget,
  sbr_measure: toolMeasure,
};

const RUN_ID = { type: "string", description: "The run (optional inside a run's own session)." };

export const TARGET_TOOL_SCHEMAS = [
  {
    name: "sbr_target",
    description:
      "The TARGET PICTURE of a pane: what its next image must show, as the reviewers agree on it before a fix round paints. The answer is the picture (the set plan to scale, " +
      "with the figures posed in it), its points, every version with who made it and why, who agreed, and the findings open on the pane. A reviewer that is asked agrees " +
      "(agree: true) or changes it (change: a new version with its reason); everybody else only reads. No image is generated.",
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        pane: { type: "integer", minimum: 0, description: "Pane index, 0-based." },
        version: { type: "integer", minimum: 1, description: "Show this version (default: the newest)." },
        agree: { type: "boolean", description: "true: the newest version is right for your subject. Look at it first." },
        change: {
          type: "object",
          description: "A new version. What you leave out stays as it is.",
          properties: {
            why: { type: "string", description: "What you changed and why, in one or two sentences (max 300 characters)." },
            points: { type: "array", maxItems: TARGET_LIMITS.points, items: { type: "string" }, description: `The WHOLE list of what the image must get right: at most ${TARGET_LIMITS.points} points of at most ${TARGET_LIMITS.point} characters.` },
            figures: { type: "array", maxItems: 3, items: { type: "object" }, description: "The characters posed in the set, as sbr_pose takes them: { name, joints, depth?, hands?, face?, parts }. The set plan gives their height." },
            absent: { type: "array", maxItems: 6, items: { type: "string" }, description: "Characters the shot leaves out of this pane." },
          },
          required: ["why"],
          additionalProperties: false,
        },
      },
      required: ["pane"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_measure",
    description:
      "Measure the SIZE of things as a pane is drawn against the set plan: mark the outline of each (an item or a character of the plan) on the drawing, and get back how far " +
      "each is off what the plan's camera sees, and how far each pair is off against each other (a bed 38% too tall beside whoever lies on it). Reads only; nothing is saved.",
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        pane: { type: "integer", minimum: 0, description: "Pane index, 0-based." },
        marks: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          description: "The things to measure, as DRAWN.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "The item or character, by its id in the set plan (sbr_set_mock lists what is in view)." },
              box: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "The outline of what one sees of it in the drawing: [x, y, w, h] in 0–1 of the pane." },
            },
            required: ["id", "box"],
            additionalProperties: false,
          },
        },
      },
      required: ["pane", "marks"],
      additionalProperties: false,
    },
  },
];
