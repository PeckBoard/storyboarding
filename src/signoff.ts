// Sign-off of a new image (1.25.0; docs/WRITER.md, Sign-Off). A fix image goes
// into the storyboard when EVERY reviewer who had something wrong with the pane
// says it is good to go, and the anatomy reviewer too when somebody is in the
// shot. One "no" and it is painted again, with everything that was named. The
// arbiter judges an image only when nobody could be asked or somebody stayed
// silent.
//
//   ticket.signoff    who is asked about this very image, and what each said
//   run.sign_job      the session of each role, and whether it is at work
//   guide/<run>:signed  who approved which image of which pane, so that the next
//                       change review does not ask them to look at it again
//
// The reviewers look while the fix desk paints the next pane: each role has one
// session, gets what is waiting when its turn begins and what came meanwhile in
// its answers, and is replaced after SIGN_LIMITS.images.

import { fileFlaw } from "./story";
import { type FixTicket, type FixRound, acceptTicket, findTicket, listRounds, putRound, rejectTicket } from "./fixdesk";
import { GUIDE, checksOf, nearSides } from "./guides";
import { hasGuide } from "./arbiter";
import { orchestrateCreateSession, orchestrateSend, orchestrateTerminate } from "./host";
import { statesAt } from "./objects";
import { AUTONOMOUS_LINE, HAND_RULE } from "./prompt";
import { shortHash } from "./records";
import { canonical } from "./threads";
import { callerOf } from "./sessionTools";
import { storyLines } from "./story";
import { appendActivity, clearSessionIdle, clip, getChange, getDoc, getEnv, getPanes, listReviews, nowIso, putDoc, putRun, putSessionIndex, requireRun } from "./store";
import { type Review, type ReviewerRole, type Run, LIMITS, REVIEWER_ROLES, drawingModel, isAutonomous, isLive, roleName } from "./types";
import { argsOf, optString, reqString, str } from "./validate";

export const SIGN_LIMITS = {
  /// Images one session looks at before a fresh one goes on.
  images: 10,
  /// Turns in a row without a word before the session is replaced, once, and
  /// then left out.
  silent: 2,
  saw: 20,
} as const;

export interface SignVote {
  ok: boolean;
  saw: string;
  /// Its own asks the image does not fix although it is good to go.
  still: string[];
  /// Something small the image lost or added.
  left: string;
  /// With no: what has to change.
  change: string;
  nearly: boolean;
  by_session: string;
  at: string;
}

export interface SignOff {
  /// The image it is about.
  sha: string;
  asked: string[];
  votes: Record<string, SignVote>;
  looked: Record<string, string[]>;
  silent: string[];
  at: string;
}

export interface SignSession {
  sid: string;
  working: boolean;
  /// Images it was given, answers since it was last asked, silent turns, and
  /// whether it replaced a silent one.
  given: string[];
  said: number;
  ends: number;
  replaced?: boolean;
}

export type SignJob = { sessions: Record<string, SignSession> };

export function signs(run: Run): boolean {
  return isAutonomous(run) && run.settings.sign_off !== false;
}

/// Who has to agree to the image of a ticket.
export function signersOf(run: Run, t: FixTicket): string[] {
  const on = run.settings.roles as string[];
  const want = new Set<string>(t.asks.map((a) => a.role).filter((r) => on.includes(r)));
  const placed = Object.keys(getEnv(run.id, Number(run.env_rev) || 0)?.positions[String(t.pane)] ?? {}).length > 0;
  if ((placed || !!t.pose?.figures.length) && on.includes("anatomy")) want.add("anatomy");
  return REVIEWER_ROLES.filter((r) => want.has(r));
}

const current = (t: FixTicket): SignOff | null => (t.signoff && t.signoff.sha === t.proposal?.sha ? t.signoff : null);

/// The roles an image still waits for.
function owes(t: FixTicket): string[] {
  const s = current(t);
  return s && t.status === "proposed" ? s.asked.filter((r) => !s.votes[r] && !s.silent.includes(r)) : [];
}

/// Does the arbiter judge this image after all?
export function forArbiter(run: Run, t: FixTicket): boolean {
  if (!signs(run)) return true;
  const s = current(t);
  return !!s && (!s.asked.length || (s.silent.length > 0 && !owes(t).length));
}

const waitingTickets = (run: Run): { round: FixRound; t: FixTicket }[] =>
  listRounds(run.id).flatMap((round) => round.tickets.filter((t) => t.status === "proposed" && !!t.proposal).map((t) => ({ round, t })));

/// Images wait for a reviewer's word, or for what everybody said to be done:
/// accepting one ticks the run first, which must not find it with nothing to do.
export function signBusy(run: Run): boolean {
  return signs(run) && waitingTickets(run).some(({ t }) => !forArbiter(run, t));
}

/// Sessions that are looking at an image now (autopilot.ts watches them).
export function signSessions(run: Run): string[] {
  return Object.values(run.sign_job?.sessions ?? {}).filter((s) => s.working).map((s) => s.sid);
}

const jobOf = (run: Run): SignJob => run.sign_job ?? { sessions: {} };

function signPrompt(run: Run, role: string): string {
  return [
    `You are the ${roleName(role)} reviewer of Peckboard storyboarding run ${run.id} (${run.title}). Panes with findings are being painted`,
    "again. A new image goes into the storyboard only when EVERY reviewer who had something wrong with its pane says it is good to go.",
    `You speak for your own subject. You look with sbr_pane_image, sbr_target, sbr_object and sbr_set_mock, never with a file tool, and generate no image.`,
    AUTONOMOUS_LINE,
    "",
    "For each image (sbr_signoff({}) lists what waits for you):",
    "1. LOOK at the pane as it is now, at the new image, at what it was painted from (`expected`, when there is one), and at the panes just",
    "   before and after it. Judge them IN ORDER, as one movement: a hand that holds something, a thing on one side of a door, a person facing",
    "   one way must carry on from the pane before and into the next.",
    "2. Is what YOU filed right now? Is anything else of your subject wrong in it? Is everything that was right in the old pane still there?",
    '3. Good to go: sbr_signoff({ ticket_id, ok: true, saw: "<what you see that settles it>" }).',
    '   Not good: sbr_signoff({ ticket_id, ok: false, saw, change: "<everything of your subject that has to change, and how>" }). It is painted again',
    "   from what you all name, so name ALL of it now. nearly: true when the layout is right and only what you name is wrong: that image is edited.",
    "LOOK AT WHAT IS NEW in the image (legs, a sleeve, a post that was not there) as if it were a first drawing: clothing, boots, lettering, number of parts.",
    "LOOK AT EVERY FACE in it enlarged, next to the old image and the character's sheet: skin as clean as it was? A patch, a smudge, lines like scratches that",
    "   nobody asked for are a no, nearly: the face comes back from the old image.",
    "WEIGH IT. Which of the two would you put in front of the reader? A no throws the new image away and keeps the old one with all its faults. An image",
    "   that is clearly better and has only a small thing left is good to go: say ok: true and name it, in still (your own findings it does not",
    "   fix; they stay open) or in left (something small it lost or added: a lamp, a canister). Both are put right with the next image.",
    "   Within about 8% of the frame, or about 15% in size, a thing is where and as large as it should be. Never no for less.",
    "NOT SMALL, ever: a body, a hand or a face that is wrong; a hand that holds the wrong thing or cannot be held like that; somebody or something",
    "   that faces the wrong way or stands on the wrong side; another design or number of an object's MAIN parts (a rail's posts, a chair's pads, screens).",
    "ALWAYS SMALL, never a no by itself: one fitting, bolt, hole, slot, lamp, key or stroke too many or too few, a seam or a tab. Say ok: true and name it in",
    "   still or left. Only when such a thing was ALL the image was made for and it is unchanged is that a no.",
    "The one exception on MAIN parts: ONE too many or too few in the background (six pads for five) is small when the image puts right the worst fault of the",
    "   pane, a hand or a body above all: ok: true, and name it in still or left.",
    "A pane that is not taken after its last try keeps its OLD drawing. Look at that one once more before you say no.",
    ...(role === "anatomy"
      ? [
          "AS THE ANATOMY REVIEWER judge the WHOLE BODY first, then the hands: which way do chest and head face, and does the set plan have them face that way?",
          "   Could a person stand or float like this and reach BOTH things at once, without an arm behind the back or a wrist bent past what a wrist can? Try the",
          "   grip yourself: a closed hand runs ACROSS the bar it holds, never along it. Is the arm nearest to us the right one for the way they face (a side's",
          "   markings show it)? Four right fingers on an impossible arm is a no.",
          ...HAND_RULE,
          "MEASURE when an arm or a leg reaches farther than before or holds something new: shoulder to elbow and elbow to wrist in pixels, in the old pane and in",
          "   the new image, against a leg that did not change. More than 10% longer is a no (move the body, not the wrist). Give the numbers in saw.",
        ]
      : []),
    "Take the next one until none waits, then end your turn. You are messaged when more come.",
  ].join("\n");
}

function askText(run: Run, role: string, list: FixTicket[]): string {
  return (
    `Storyboarding run ${run.id}: ${list.length} new image${list.length === 1 ? " waits" : "s wait"} for your word as the ${roleName(role)} reviewer: ` +
    `${list.map((t) => `${t.id} (pane ${t.pane}, ${t.label})`).join(", ")}. sbr_signoff({}) shows what each was to fix. LOOK, then say of each whether it is good to go, and end your turn. ${AUTONOMOUS_LINE}`
  );
}

function stop(sid: string): void {
  try {
    orchestrateTerminate(sid);
  } catch (_e) {
    // gone already
  }
}

/// Give a role what waits for it: its session when it has one with room, else a
/// fresh one. False when no session can be had.
function ask(run: Run, job: SignJob, role: string, list: { round: FixRound; t: FixTicket }[]): boolean {
  const text = askText(run, role, list.map((x) => x.t));
  const ids = list.map((x) => x.t.id);
  const old = job.sessions[role];
  if (old && old.given.length < SIGN_LIMITS.images) {
    try {
      if (orchestrateSend(old.sid, text)) {
        job.sessions[role] = { ...old, working: true, said: 0, given: [...new Set([...old.given, ...ids])] };
        return true;
      }
    } catch (_e) {
      // gone: a fresh one below
    }
  }
  try {
    const sid = orchestrateCreateSession({
      folder_id: run.folder_id,
      name: clip(`Storyboard sign-off · ${roleName(role)}: ${run.title}`, 200),
      model: (run.settings.models as Record<string, string>)[role] ?? drawingModel(run) ?? run.model,
      system_prompt: signPrompt(run, role),
    });
    putSessionIndex(sid, { run_id: run.id, review_id: list[0].round.review_id, role: role as ReviewerRole, progress_seq: 0 });
    orchestrateSend(sid, text);
    if (old) stop(old.sid);
    job.sessions[role] = { sid, working: true, given: ids, said: 0, ends: 0, ...(old?.replaced ? { replaced: true } : {}) };
    return true;
  } catch (e) {
    appendActivity(run.id, clip(`No ${roleName(role).toLowerCase()} reviewer could be asked about the new images: ${e instanceof Error ? e.message : String(e)}`, LIMITS.activityLine), "failed");
    return false;
  }
}

/// A role that cannot be asked, or says nothing: the arbiter decides its images
/// once everybody else has spoken.
function leaveOut(runId: string, role: string): void {
  for (const round of listRounds(runId)) {
    const mine = round.tickets.filter((t) => owes(t).includes(role));
    if (!mine.length) continue;
    for (const t of mine) t.signoff!.silent.push(role);
    putRound(round);
    for (const t of mine) settle(requireRun(runId), t.id);
  }
}

/// New images are put to their reviewers, and a session whose turn is over gets
/// what came meanwhile (autopilot.ts, every step). Not while a review runs: what
/// is accepted then joins ONE change, as with the arbiter.
export function pumpSigners(given: Run): void {
  if (!signs(given) || !isLive(given) || listReviews(given).some((r) => r.status === "running")) return;
  for (const round of listRounds(given.id)) {
    const fresh = round.tickets.filter((t) => t.status === "proposed" && !!t.proposal && !current(t));
    if (!fresh.length) continue;
    for (const t of fresh) t.signoff = { sha: t.proposal!.sha, asked: signersOf(given, t), votes: {}, looked: {}, silent: [], at: nowIso() };
    putRound(round);
  }
  // Everybody spoke, but the call that would have acted on it was cut off.
  if (!settling) for (const { t } of waitingTickets(given)) if (!owes(t).length && !forArbiter(given, t)) settle(requireRun(given.id), t.id);
  const waiting = waitingTickets(requireRun(given.id));
  if (!waiting.length) return;
  const run = requireRun(given.id);
  const job = jobOf(run);
  const failed: string[] = [];
  let changed = false;
  for (const role of REVIEWER_ROLES) {
    if (job.sessions[role]?.working) continue;
    const mine = waiting.filter(({ t }) => owes(t).includes(role));
    if (!mine.length) continue;
    changed = true;
    if (!ask(run, job, role, mine)) failed.push(role);
  }
  if (changed) {
    run.sign_job = job;
    run.updated_at = nowIso();
    putRun(run);
  }
  for (const role of failed) leaveOut(run.id, role);
}

/// The turn of a session that signs off images ended (watchdog.ts). Null when it
/// is none. What still waits for it is asked again by the next `pumpSigners`.
export function signerEnded(given: Run, sid: string): Record<string, unknown> | null {
  const role = Object.keys(given.sign_job?.sessions ?? {}).find((r) => given.sign_job!.sessions[r].sid === sid);
  if (!role) return null;
  const run = requireRun(given.id);
  const job = jobOf(run);
  const s = job.sessions[role];
  const left = waitingTickets(run).filter(({ t }) => owes(t).includes(role));
  s.working = false;
  s.ends = !left.length || s.said ? 0 : s.ends + 1;
  let out = false;
  if (s.ends >= SIGN_LIMITS.silent) {
    if (s.replaced) out = true;
    // Full: the next pump starts a fresh one.
    else job.sessions[role] = { ...s, given: Array.from({ length: SIGN_LIMITS.images }, () => ""), ends: 0, replaced: true };
    if (out) delete job.sessions[role];
  }
  run.sign_job = job;
  putRun(run);
  if (out) {
    stop(sid);
    appendActivity(run.id, `The ${roleName(role).toLowerCase()} reviewer says nothing about the new images; the arbiter decides them`, "failed");
    leaveOut(run.id, role);
  }
  return { ok: true, signoff: left.length ? "waiting" : "done" };
}

// ── What they said ──────────────────────────────────────────────────────────

let settling = false;

/// Everybody asked has spoken: the image goes in, or is painted again.
function settle(run: Run, ticketId: string): Record<string, unknown> | null {
  settling = true;
  try {
    return settleNow(run, ticketId);
  } finally {
    settling = false;
  }
}

function settleNow(run: Run, ticketId: string): Record<string, unknown> | null {
  const { round, ticket: t } = findTicket(run.id, ticketId);
  const s = current(t);
  if (!s || t.status !== "proposed" || owes(t).length || !Object.keys(s.votes).length) return null;
  const spoke = s.asked.filter((r) => !!s.votes[r]);
  const no = spoke.filter((r) => !s.votes[r].ok);
  const names = (list: string[]) => list.map(roleName).join(", ");
  const panes = getPanes(run.id, run.sb_rev);
  const pane = panes.find((p) => p.label === t.label);
  if (pane?.image !== t.orig_sha) return rejectTicket(run.id, t.id, "the plugin", "The pane was redrawn since this image was made.");
  if (no.length) {
    // What a pose has to be comes first: the painter reads it as such.
    const say = [...no].sort((a, b) => Number(/^POSE:/i.test(s.votes[b].change)) - Number(/^POSE:/i.test(s.votes[a].change)));
    const note = say.map((r) => (/^POSE:/i.test(s.votes[r].change) ? s.votes[r].change : `${roleName(r)}: ${s.votes[r].change}`)).join(" · ");
    return rejectTicket(run.id, t.id, `the reviewers (no from ${names(no)})`, note, !!t.whole && no.every((r) => s.votes[r].nearly));
  }
  // Somebody did not answer: the arbiter's (`forArbiter`).
  if (s.silent.length) return null;
  const keep = [...new Set(spoke.flatMap((r) => s.votes[r].still))];
  const left = spoke.map((r) => s.votes[r].left).filter(Boolean).join("; ");
  const reason = clip(spoke.map((r) => `${roleName(r)}: ${s.votes[r].saw}`).join(" · "), LIMITS.note);
  if (left) {
    t.lost = clip(left, LIMITS.note);
    putRound(round);
  }
  const out = acceptTicket(run.id, t.id, `the reviewers (${names(spoke)})`, {
    sid: s.votes[spoke[0]].by_session,
    reason,
    keep,
    signers: Object.fromEntries(spoke.map((r) => [r, { sid: s.votes[r].by_session, saw: s.votes[r].saw }])),
  });
  noteSigned(requireRun(run.id), t, spoke);
  const filed = left && !keep.length && pane ? fileFlaw(run.id, pane.index, clip(left, LIMITS.note)) : null;
  return { ...out, ...(filed ? { filed } : {}) };
}

// ── Not looked at twice ─────────────────────────────────────────────────────

interface Signed {
  sha: string;
  /// The panes next to it when it was approved: judged together with them.
  near: (string | null)[];
  env: number;
  looks: number;
}

const signedKey = (runId: string) => `${runId}:signed`;
const nearOf = (panes: { image: string | null }[], pane: number) => [panes[pane - 1]?.image ?? null, panes[pane + 1]?.image ?? null];

function noteSigned(run: Run, t: FixTicket, roles: string[]): void {
  const all = (getDoc(GUIDE, signedKey(run.id)) ?? {}) as Record<string, Record<string, Signed>>;
  const entry: Signed = { sha: t.proposal!.sha, near: nearOf(getPanes(run.id, run.sb_rev), t.pane), env: Number(run.env_rev) || 0, looks: Number(run.looks_rev) || 0 };
  for (const r of roles) all[r] = { ...(all[r] ?? {}), [String(t.pane)]: entry };
  putDoc(GUIDE, signedKey(run.id), all);
}

/// The value a set state (or an item's place) has at a pane: the last one given.
function valueAt(values: Record<string, unknown> | null | undefined, pane: number): unknown {
  const at = Object.keys(values ?? {}).map(Number).filter((k) => Number.isInteger(k) && k <= pane);
  return at.length ? values![String(Math.max(...at))] : null;
}

/// Everything a reviewer of a pane goes by, at two revisions, as one key: its
/// drawing and those beside it, their cameras and people, and the set as it is
/// THERE. A text that changed for another pane changes nothing here.
function viewKeys(run: Run): (sbRev: number, envRev: number, pane: number) => string {
  const images = new Map<number, (string | null)[]>();
  const envs = new Map<number, { env: ReturnType<typeof getEnv>; set: string }>();
  return (sbRev, envRev, pane) => {
    if (!images.has(sbRev)) images.set(sbRev, getPanes(run.id, sbRev).map((p) => p.image ?? p.page_image ?? null));
    if (!envs.has(envRev)) {
      const env = envRev > 0 ? getEnv(run.id, envRev) : null;
      envs.set(envRev, { env, set: env ? shortHash(canonical([env.rooms, env.walls, env.doors, env.characters, env.items.map((i) => ({ ...i, positionsByPane: null }))])) : "" });
    }
    const img = images.get(sbRev)!;
    const { env, set } = envs.get(envRev)!;
    const near = [pane - 1, pane, pane + 1];
    return shortHash(
      canonical([
        near.map((p) => [img[p] ?? null, env?.cameras[String(p)] ?? null, env?.positions[String(p)] ?? null]),
        set,
        (env?.setStates ?? []).map((s) => [s.id, valueAt(s.valuesByPane, pane)]),
        (env?.items ?? []).map((i) => valueAt(i.positionsByPane as Record<string, unknown> | null, pane)),
      ]),
    );
  };
}

/// The panes of a change review a role has nothing new to see on (1.25.1): it
/// gave a result for each before, in a review that is done or was superseded, and
/// all it goes by there is as it was. Not the panes the change itself names.
export function seenPanes(run: Run, review: Review, role: string): number[] {
  if (!signs(run)) return [];
  // A thread's plan change names every pane its patch lists, changed or not: what
  // the plan says at a pane decides (`viewKeys`), so those count for nothing here.
  const named = new Set(review.change_ids.map((id) => getChange(run.id, id)).flatMap((c) => (c && !(c.thread_id && c.env_touched) ? c.panes : [])));
  const key = viewKeys(run);
  const looks = Number(run.looks_rev) || 0;
  const past = listReviews(run)
    .filter((r) => r.id !== review.id && (r.status === "done" || r.status === "superseded") && r.sb_rev > 0 && !!r.roles[role] && r.stage !== "objects")
    .reverse();
  const gave = (r: Review, p: number) => r.scope.includes(p) && (r.roles[role].panes[String(p)] === "clear" || r.roles[role].panes[String(p)] === "finding");
  return review.scope.filter((p) => {
    if (named.has(p)) return false;
    const r = past.find((x) => gave(x, p));
    return !!r && (Number(r.looks_rev) || 0) === looks && key(r.sb_rev, r.env_rev, p) === key(Number(run.sb_rev) || 0, Number(run.env_rev) || 0, p);
  });
}

/// The panes of a scope a role approved exactly as they are now, with the same
/// panes beside them, the same set plan and the same looks.
export function signedPanes(run: Run, scope: number[]): Record<string, number[]> {
  if (!signs(run)) return {};
  const all = getDoc(GUIDE, signedKey(run.id)) as Record<string, Record<string, Signed>> | null;
  if (!all) return {};
  const panes = getPanes(run.id, run.sb_rev);
  const same = (x: Signed | undefined, p: number) =>
    !!x && x.sha === panes[p]?.image && x.env === (Number(run.env_rev) || 0) && x.looks === (Number(run.looks_rev) || 0) && JSON.stringify(x.near) === JSON.stringify(nearOf(panes, p));
  return Object.fromEntries(Object.entries(all).map(([role, mine]) => [role, scope.filter((p) => same(mine[String(p)], p))]));
}

// ── The looks and the tool ──────────────────────────────────────────────────

/// Which session signs for a role, if this one does.
export function signsAs(run: Run, sid: string, role: string): boolean {
  return run.sign_job?.sessions[role]?.sid === sid;
}

/// It opened an image (sessionTools.ts, under the run's lock).
export function noteSignLook(runId: string, sid: string, role: string, pane: number, what: string): void {
  if (!signsAs(requireRun(runId), sid, role)) return;
  for (const round of listRounds(runId)) {
    let changed = false;
    for (const t of round.tickets) {
      if (t.pane !== pane || !owes(t).includes(role)) continue;
      const mine = (t.signoff!.looked[role] ??= []);
      if (mine.includes(what)) continue;
      mine.push(what);
      changed = true;
    }
    if (changed) putRound(round);
  }
}

/// The checks of a ticket that are a role's own subject.
const SUBJECT: Record<string, readonly string[]> = {
  anatomy: ["fingers", "thumbs", "limbs", "joined", "figure", "rests"],
  environment: ["sides", "depth", "set", "boxes", "kept", "target"],
  geospatial: ["sides", "depth", "boxes", "rests", "target"],
  objects: ["objects", "kept"],
  scale: ["depth", "target"],
};

function describe(run: Run, t: FixTicket, role: string): Record<string, unknown> {
  const panes = getPanes(run.id, run.sb_rev);
  const guided = role !== "cold_read" && hasGuide(run, t);
  const mine = SUBJECT[role] ?? ["kept"];
  const states = statesAt(getEnv(run.id, Number(run.env_rev) || 0), t.pane);
  return {
    ticket_id: t.id,
    pane: t.pane,
    label: t.label,
    asks: t.asks.map((a) => ({ ledger_id: a.ledger_id, by: roleName(a.role), yours: a.role === role, message: a.message, fix: a.fix })),
    before: `sbr_pane_image({ pane: ${t.pane} })`,
    after: `sbr_pane_image({ pane: ${t.pane}, fix: "${t.id}" })`,
    ...(guided ? { expected: `sbr_pane_image({ pane: ${t.pane}, guide: "${t.id}" })` } : {}),
    beside: [t.pane - 1, t.pane + 1].filter((i) => panes[i]?.image).map((i) => `sbr_pane_image({ pane: ${i} })`),
    look_for: checksOf(t).filter((c) => mine.includes(c.key)).map((c) => c.ask),
    ...(t.points && guided ? { points: t.points } : {}),
    ...(role !== "cold_read" && nearSides(run, t.pane).length ? { sides: nearSides(run, t.pane) } : {}),
    ...(states.length && guided ? { states } : {}),
    ...(storyLines(run, [t.pane]).length && role !== "cold_read" ? { story_decisions: storyLines(run, [t.pane]) } : {}),
    also_asked: t.signoff!.asked.filter((r) => r !== role).map(roleName),
  };
}

export function toolSignoff(args: any, context: any): unknown {
  const a = argsOf(args, ["ticket_id", "ok", "saw", "still", "left", "change", "nearly"]);
  const { sid, entry } = callerOf(context);
  if (!entry) throw new Error("sbr_signoff is for the reviewers the plugin asks about a new image; this session is not one of them");
  const run = requireRun(entry.run_id);
  const role = String(entry.role);
  if (!signsAs(run, sid, role)) throw new Error("this session was not asked about new images (or another one took over); end your turn");
  if (!isLive(run)) throw new Error(`run ${run.id} is not working now; nothing is decided. End your turn`);
  const mine = () => waitingTickets(run).map((x) => x.t).filter((t) => owes(t).includes(role));
  const id = optString(a, "ticket_id", 80);
  if (!id) {
    const list = mine();
    return { waiting: list.length, images: list.slice(0, 5).map((t) => describe(run, t, role)), next: list.length ? "LOOK at the pane now, the new image, what it was painted from and the panes beside it; then sbr_signoff({ ticket_id, ok, saw, … })." : "Nothing waits for you. End your turn." };
  }
  const { round, ticket: t } = findTicket(run.id, id);
  if (!owes(t).includes(role)) throw new Error(`${id} does not wait for you: ${t.status !== "proposed" ? `it is ${t.status}` : t.signoff?.votes[role] ? "you answered already" : "you were not asked about it"}. sbr_signoff({}) lists what does`);
  if (typeof a.ok !== "boolean") throw new Error("ok is required: true when the image is good to go for your subject, else false");
  const saw = reqString(a, "saw", 400);
  if (saw.length < SIGN_LIMITS.saw) throw new Error("saw must say what you SEE in the new image that settles it, in a sentence");
  const looked = t.signoff!.looked[role] ?? [];
  const panes = getPanes(run.id, run.sb_rev);
  const need: [string, string][] = [
    [`pane:${t.pane}`, `sbr_pane_image({ pane: ${t.pane} })`],
    [`fix:${t.id}`, `sbr_pane_image({ pane: ${t.pane}, fix: "${t.id}" })`],
    ...(role !== "cold_read" && hasGuide(run, t) ? ([[`guide:${t.id}`, `sbr_pane_image({ pane: ${t.pane}, guide: "${t.id}" })`]] as [string, string][]) : []),
  ];
  const missing = need.filter(([k]) => !looked.includes(k)).map(([, how]) => how);
  if (missing.length && panes[t.pane]?.image) throw new Error(`LOOK first: ${missing.join(", ")}. You speak for what you saw`);
  const own = t.asks.filter((k) => k.role === role || !t.signoff!.asked.includes(k.role)).map((k) => k.ledger_id);
  const still = Array.isArray(a.still) ? [...new Set((a.still as unknown[]).map(str))].filter(Boolean) : [];
  const bad = still.find((x) => !own.includes(x));
  if (bad) throw new Error(`still names your own findings the image does not fix, from ${own.join(", ") || "none: you filed nothing on it"} ('${bad}' is not one)`);
  const left = optString(a, "left", 300);
  const change = optString(a, "change", 500);
  if (a.ok && change) throw new Error("change goes with ok: false. Something small that may wait goes in still or left");
  if (!a.ok && change.length < 10) throw new Error("change is required with ok: false: everything of your subject that has to change, and how");
  if (!a.ok && (still.length || left)) throw new Error("still and left go with ok: true; with a no, put all of it in change");
  if (left && role === "anatomy") throw new Error("a body, a hand or a face that is wrong is never small: ok: false with change");
  t.signoff!.votes[role] = { ok: a.ok, saw, still, left, change, nearly: a.nearly === true && !!t.whole, by_session: sid, at: nowIso() };
  putRound(round);
  const s = run.sign_job!.sessions[role];
  s.said += 1;
  s.ends = 0;
  putRun(run);
  clearSessionIdle(sid);
  appendActivity(run.id, clip(`${roleName(role)} on the new image of ${t.label}: ${a.ok ? `good to go${still.length || left ? `, still open: ${[...still, left].filter(Boolean).join(", ")}` : ""}` : `no, ${change}`}`, LIMITS.activityLine), "info");
  const out = settle(requireRun(run.id), t.id);
  const wait = owes(findTicket(run.id, t.id).ticket);
  const now = requireRun(run.id);
  const rest = waitingTickets(now).map((x) => x.t).filter((x) => owes(x).includes(role));
  // What came while it was looking is its to answer in this turn too.
  const mineNow = now.sign_job?.sessions[role];
  if (mineNow && rest.some((x) => !mineNow.given.includes(x.id))) {
    mineNow.given = [...new Set([...mineNow.given, ...rest.map((x) => x.id)])];
    putRun(now);
  }
  return {
    ticket_id: t.id,
    recorded: a.ok ? "good to go" : "no",
    image: out ? (out.status === "accepted" ? "accepted: everybody who was asked agrees" : out.next_ticket ? "painted again" : "not taken; the pane keeps its drawing for this round, and the next round goes on from what you named") : wait.length ? `waits for ${wait.map(roleName).join(", ")}` : "goes to the arbiter: somebody did not answer",
    waiting: rest.length,
    next: rest.length ? `Take the next: ${rest.slice(0, 5).map((x) => x.id).join(", ")} (sbr_signoff({}) shows them).` : "Nothing else waits for you. End your turn.",
  };
}

export const SIGNOFF_TOOLS: Record<string, (args: any, context: any) => unknown> = { sbr_signoff: toolSignoff };

export const SIGNOFF_TOOL_SCHEMAS = [
  {
    name: "sbr_signoff",
    description:
      "For the reviewers the plugin asks about a NEW IMAGE of a pane they had findings on: without arguments, the images that wait for you with what each was to fix; " +
      "with ticket_id, your word on one after looking at it. It goes into the storyboard only when everybody asked says ok: true; one ok: false and it is painted again from what was named.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "The image's fix ticket. Leave it out to list what waits for you." },
        ok: { type: "boolean", description: "true: good to go for your subject. false: it is not, and change says why." },
        saw: { type: "string", description: "What you SEE in the new image that settles it (20 to 400 characters)." },
        still: { type: "array", items: { type: "string" }, description: "With ok: true: your own findings it does not fix yet; they stay open." },
        left: { type: "string", description: "With ok: true: something small it lost or added, put right with the next image. Never a body, a hand or a face." },
        change: { type: "string", description: "With ok: false: everything of your subject that has to change, and how (max 500 characters). Start with POSE: when a figure is posed wrong." },
        nearly: { type: "boolean", description: "With ok: false: the layout is right and only what change names is wrong, so this image is edited instead of painted anew." },
      },
      additionalProperties: false,
    },
  },
];
