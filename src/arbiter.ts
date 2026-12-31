// The arbiter (docs/WRITER.md, Autonomous Runs): one fresh session, created
// by the plugin, that decides what the run's own sessions could not settle.
//
//   sbr_arbiter_next    the next case, with both sides and the evidence
//   sbr_arbiter_decide  its decision on that case
//
// THE QUEUE is not stored: it is read off the run (`openCases`) — the ledger's
// digest rows, the issue threads and the fix desk's tickets — so it can never
// disagree with them, and a case somebody else settles is simply gone. One
// case is offered at a time, with an evidence id made of everything the case
// rests on; a decision on an id that no longer matches is refused and the
// case is offered again.
//
//   finding    a needs-decision entry: disputed, unanswered, its originator
//              gone, or sent here by the findings reviewer
//   thread     an issue thread nobody could rule
//   conflict   asks of one fix ticket that contradict each other
//   fix_image  a proposed fix image
//
// INDEPENDENCE is checked on every call (`arbiterCaller`, `assertOutside`),
// not only when the session is created. The arbiter cannot waive, cannot
// touch a severity, and can only decide the case it was offered.
//
//   arbiter/<run>        ArbiterDoc
//   arbiter/<run>:d:<n>  { rows: ArbiterDecision[] } (report.ts)

import { exampleOf } from "./examples";
import { type FixTicket, acceptTicket, getRound, listRounds, noteTriaged, putRound, rejectTicket, showsPatch } from "./fixdesk";
import { newId } from "./flow";
import { geoForRevision } from "./geo";
import { orchestrateCreateSession, orchestrateSend, orchestrateTerminate, requireFolder, storeGetFresh } from "./host";
import { looksForPanes } from "./looks";
import { AUTONOMOUS_LINE } from "./prompt";
import { getLedgerEntry, ledgerLite, shortHash } from "./records";
import { type ArbiterDecision, ARBITER, putDecision } from "./report";
import { checksOf, paneCamera } from "./guides";
import { decideSide, decideWords, planCases, wordCases } from "./rounds";
import { decideTarget, targetCase, targetCases, targetEvidence } from "./target";
import { similarFinder } from "./similar";
import { STORY_LINES, fileFlaw, storyLines } from "./story";
import { statesAt } from "./objects";
import { forArbiter } from "./signoff";
import { arbiterApply, channelPosts, excuseRefused, originatorOf, sameEvidence } from "./room";
import { failRun, pickDefaultModel, safeModels } from "./runs";
import { callerOf } from "./sessionTools";
import {
  appendActivity,
  clearSessionIdle,
  clip,
  getDoc,
  getEnv,
  getPanes,
  getReport,
  getReview,
  getShotPlan,
  isStorageError,
  listReviews,
  nowIso,
  putDoc,
  putSessionIndex,
  requireRun,
} from "./store";
import { type Thread, arbiterThread, listThreads, getThread } from "./threads";
import {
  type EvidenceFingerprint,
  type LedgerLite,
  type Pane,
  type Run,
  LIMITS,
  drawingModel,
  isAutonomous,
  isLive,
  roleName,
} from "./types";
import { argsOf, optString, reqEnum, reqString, str } from "./validate";
import { errMsg } from "./verdict";
import { latestFinding } from "./writeTools";

export const ARBITER_LIMITS = {
  /// Findings given together when they share a view or a problem, and the
  /// panes such a group may span.
  group: 8,
  panes: 3,
  /// Groups worked in one turn, and by one session before a fresh one goes on.
  batch: 4,
  session: 12,
  /// Decisions on one finding on the same evidence.
  perEvidence: 2,
  /// Posts of a finding's channel (or a thread) shown with a case.
  posts: 12,
  /// Posts per finding when several are shown together.
  groupPosts: 4,
  reason: 20,
} as const;

export interface CaseRef {
  id: string;
  kind: ArbiterDecision["kind"];
  /// The ledger entry, the thread, or the ticket (and conflict) it is about.
  ledger_ids: string[];
  ref: string;
  round?: string;
  index?: number;
}

interface ArbiterDoc {
  run_id: string;
  session_id: string | null;
  model: string | null;
  status: "idle" | "working";
  /// The round (its review) the session was started for.
  round: string;
  /// Groups of cases it worked, and those since its last turn end.
  handled: number;
  batch: number;
  sessions: number;
  decisions: number;
  /// What it was given and has not decided yet; `counted`: this group is in
  /// `handled` already.
  current: { offers: { case_id: string; evidence: string }[]; at: string; looked: string[]; counted: boolean } | null;
  given_up: { round: string; why: string } | null;
}

export function arbiterDoc(runId: string): ArbiterDoc {
  const v = getDoc(ARBITER, runId);
  if (v && typeof v === "object" && typeof v.decisions === "number") return v as ArbiterDoc;
  return { run_id: runId, session_id: null, model: null, status: "idle", round: "", handled: 0, batch: 0, sessions: 0, decisions: 0, current: null, given_up: null };
}

function putArbiter(doc: ArbiterDoc): void {
  putDoc(ARBITER, doc.run_id, doc);
}

/// The round a session is counted against: the newest review.
export function roundOf(run: Run): string {
  const ids = run.review_ids ?? [];
  return ids.length ? ids[ids.length - 1] : "intake";
}

// ── The queue ───────────────────────────────────────────────────────────────

function fingerprintOf(run: Run, panes: Pane[], pane: number): EvidenceFingerprint {
  return { sb_rev: Number(run.sb_rev) || 0, env_rev: Number(run.env_rev) || 0, looks_rev: Number(run.looks_rev) || 0, pane_sha: panes[pane]?.image ?? null };
}

/// Decided as often as the arbiter may on this evidence: it stays unsettled
/// and is reported.
export function isExhausted(e: LedgerLite, fp: EvidenceFingerprint): boolean {
  return !!e.arbitrated && e.arbitrated.n >= ARBITER_LIMITS.perEvidence && sameEvidence(e.arbitrated.fp, fp);
}

/// Every case waiting now, in the order they are decided. Digest rows, thread
/// heads and tickets only: no ledger record is read.
export function openCases(run: Run): CaseRef[] {
  if (!isAutonomous(run)) return [];
  const out: CaseRef[] = [];
  const rows = ledgerLite(run.id);
  const byId = new Map(rows.map((e) => [e.id, e]));
  const taken = new Set<string>();
  const reviewing = listReviews(run).some((r) => r.status === "running");
  const images: CaseRef[] = [];
  for (const round of listRounds(run.id)) {
    for (const t of round.tickets) {
      t.conflicts.forEach((c, i) => {
        if (c.decided) return;
        const ids = c.ledger_ids.filter((id) => byId.get(id)?.status === "needs-decision");
        if (ids.length < 2) return;
        ids.forEach((id) => taken.add(id));
        out.push({ id: `conflict:${t.id}:${i}`, kind: "conflict", ledger_ids: ids, ref: t.id, round: round.review_id, index: i });
      });
      // Judged when no review runs, so accepted images join ONE change.
      // The reviewers sign an image off themselves (signoff.ts); what they
      // could not is judged here.
      if (t.status === "proposed" && !reviewing && forArbiter(run, t)) {
        images.push({ id: `fix:${t.id}`, kind: "fix_image", ledger_ids: t.asks.map((a) => a.ledger_id), ref: t.id, round: round.review_id });
      }
    }
  }
  for (const t of listThreads(run.id)) {
    if (t.status !== "owner") continue;
    t.ledger_ids.forEach((id) => taken.add(id));
    out.push({ id: `thread:${t.id}`, kind: "thread", ledger_ids: t.ledger_ids, ref: t.id });
  }
  const panes = getPanes(run.id, run.sb_rev);
  for (const e of rows) {
    if (e.status !== "needs-decision" || taken.has(e.id) || isExhausted(e, fingerprintOf(run, panes, e.pane))) continue;
    out.push({ id: `finding:${e.uid ?? e.id}`, kind: "finding", ledger_ids: [e.id], ref: e.id });
  }
  for (const p of wordCases(run)) out.push({ id: `words:${p.pane}`, kind: "words", ledger_ids: p.ledger_ids, ref: String(p.pane) });
  for (const p of planCases(run)) out.push({ id: `plan:${p.pane}`, kind: "plan", ledger_ids: p.ledger_ids, ref: String(p.pane) });
  for (const p of targetCases(run)) out.push({ id: `target:${p.pane}`, kind: "target", ledger_ids: p.ledger_ids, ref: String(p.pane) });
  return [...out, ...images];
}

/// The first case with those worth deciding in the same look: findings that
/// are likely the same problem, then those on the same pane and the next ones.
export function groupOf(run: Run, cases: CaseRef[]): CaseRef[] {
  const first = cases[0];
  if (first?.kind !== "finding") return cases.slice(0, 1);
  const rows = ledgerLite(run.id);
  const byId = new Map(rows.map((e) => [e.id, e]));
  const seed = byId.get(first.ref)!;
  const waiting = new Map(cases.filter((c) => c.kind === "finding").map((c) => [c.ref, c]));
  const out = [first];
  const panes = new Set([seed.pane]);
  const add = (id: string) => {
    const c = waiting.get(id);
    const e = byId.get(id);
    if (!c || !e || out.includes(c) || out.length >= ARBITER_LIMITS.group) return;
    if (!panes.has(e.pane) && panes.size >= ARBITER_LIMITS.panes) return;
    panes.add(e.pane);
    out.push(c);
  };
  for (const s of similarFinder(rows)(seed)) add(s.ledger_id);
  for (let d = 0; d < ARBITER_LIMITS.panes; d++) for (const id of waiting.keys()) if (byId.get(id)!.pane === seed.pane + d) add(id);
  return out;
}

function givenUp(run: Run, doc: ArbiterDoc): boolean {
  return !!doc.given_up && doc.given_up.round === roundOf(run);
}

/// Cases are waiting and somebody will decide them.
export function arbiterBusy(run: Run): boolean {
  return isAutonomous(run) && !givenUp(run, arbiterDoc(run.id)) && openCases(run).length > 0;
}

/// Everything a case rests on, as one short id.
function evidenceId(run: Run, c: CaseRef): string {
  const panes = getPanes(run.id, run.sb_rev);
  const entries = c.ledger_ids.map((id) => {
    const e = getLedgerEntry(run.id, id);
    if (!e) return [id];
    const p = e.pending_resolution;
    return [id, e.status, e.severity, e.message, p?.id ?? null, p?.disputed ?? null, p?.counter ?? null, e.last_review, e.settled?.at ?? null, panes[e.pane]?.image ?? null];
  });
  const extra: unknown[] = [run.env_rev, run.looks_rev ?? 0];
  if (c.kind === "target") extra.push(targetEvidence(run.id, Number(c.ref)));
  if (c.kind === "thread") {
    const t = getThread(run.id, c.ref);
    extra.push(t?.status, t?.posts.length, t?.proposals.length);
  } else if (c.round) {
    const t = getRound(run.id, c.round)?.tickets.find((x) => x.id === c.ref);
    extra.push(t?.status, t?.orig_sha, t?.proposal?.sha ?? null, panes.find((p) => p.label === t?.label)?.image ?? null, t?.asks.map((a) => a.ledger_id));
  }
  return `ev_${shortHash(JSON.stringify([c.id, entries, extra]))}`;
}

// ── The session ─────────────────────────────────────────────────────────────

/// The arbiter's model: its own setting, else the first reviewer role that
/// reads drawings, else the run's. Never Fable.
export function arbiterModel(run: Run): string {
  const own = run.settings.arbiter_model;
  return (own && !/fable/i.test(own) ? own : drawingModel(run)) ?? pickDefaultModel(safeModels());
}

export function arbiterPrompt(run: Run): string {
  return [
    `You are the ARBITER of Peckboard storyboarding run ${run.id} (${run.title}). The run's reviewers,`,
    "findings reviewer and fix desk settle what they can among themselves; what they cannot comes to you,",
    "one case at a time. You took no part in any of it. You decide on the evidence alone: what the pane,",
    "the manuscript, the references, the looks and the environment model show, never who argued better.",
    "",
    AUTONOMOUS_LINE,
    "",
    "How to work:",
    "- sbr_arbiter_next({}) answers the next case: the finding, both sides' arguments, the proposal on it,",
    "  the panes to look at, and the look and environment facts. `evidence` names what the case rests on.",
    "- LOOK at the pane and its neighbours with sbr_pane_image({ pane }); no file tool can open an image. For a",
    "  fix image look at BOTH: the pane as it is now, and sbr_pane_image({ pane, fix: \"<ticket>\" }). Read the",
    "  manuscript and the reference text files with your own file tools when the case turns on them.",
    "- `same_view` holds more cases on the same or the next panes, or likely the same problem: look once and",
    "  decide them all in ONE call, sbr_arbiter_decide({ decisions: [{ case_id, decision, reason, evidence, … }] }).",
    "  `likely_duplicates` points at entries that may be the same problem under another id. Each finding still",
    "  gets its own decision on what the pane shows; nothing is merged, and a duplicate is no reason to settle one.",
    "- Decide with sbr_arbiter_decide({ case_id, decision, reason, evidence, … }), giving the case's `evidence`",
    "  back as it is. `reason` says what you SAW that settles it. If something changed meanwhile the call is",
    "  refused: ask for the next case again.",
    "  finding: \"fixed\" (the problem is gone from the pane), \"resolved-by-evidence\" (it was never one), or",
    "    \"open\" with must_change: what exactly has to change (it then goes to the redraw or the fix desk);",
    "  thread: \"choose\" with proposal_id, or \"no-change\";",
    "  conflict: \"choose\" with keep: the ledger ids to do; the others are settled by your reason;",
    "  fix_image: \"accept\" when it is better than the pane now and breaks nothing, naming in keep every ask",
    "    it does NOT fix (those stay open for the next fix), or \"reject\" saying what is off: it is painted once more;",
    "    BETTER IS NOT FIXED: an ask that is only closer goes in keep. When the case has `expected`, look at that",
    "    picture too and answer every one of its `checks` with { ok, saw }. A reject may not ask for",
    "    anything the expected picture contradicts: the image is made from it. When the figure in it is posed wrong, start",
    "    the reason with POSE: and say how it must be posed. When the layout of a rejected whole-pane image is right and only a",
    "    few things in it are wrong, add nearly_right: true (with the layout checks): the next try EDITS that image and changes only",
    "    what your reason names, so name every wrong thing and nothing else;",
    "    HOW EXACT: an image model does not place things to the percent. A thing is where the expected picture has it when it is",
    "    within about 8% of the frame, and as large when it is within about 15%, on the right side, in the right order and",
    "    in front of the right things. Never reject for less than that. What is NOT to be rounded: bodies, hands, faces, what",
    "    touches what, which way a thing faces, which side and which order.",
    "    BETTER REPLACES WORSE: judge the new image against the pane AS IT IS NOW too. When the whole-pane image has the figures",
    "    right and is clearly the better drawing, but something of the set is still off, ACCEPT it: say ok: false on that check and",
    "    name in keep every ask it does not fix. They stay open and the next fix starts from the better drawing. A reject throws",
    "    the image away and keeps the old drawing with all its faults;",
    "    NOTHING GOOD IS LOST: a size put right is not worth a doubled rail, another chair or missing lamps. Put the pane as it is",
    "    now beside the image: when something that matters and was right there is gone or has become another thing, say ok: false on",
    "    `kept` and reject, naming what has to come back;",
    "    BUT WEIGH IT: an image that puts right one or more MAJOR faults and lost only something SMALL (a canister on a counter, one lamp of",
    "    several, a reflection), or has one part too many or too few of something the pane now has worse, is ACCEPTED: checks: { kept: { ok: false,",
    "    saw: \"<what is missing, added or changed, and where>\" } } and keep with every ask it does not fix (none, when it fixes them all). What",
    "    you name is put right with the next image of the pane. THE ASKS DECIDE: an image that fixes what it was asked is not rejected for",
    "    a small point nobody filed (a gap, a shard, a lamp); name it in kept. Ask yourself which of the two drawings you would show; a reject keeps the old one with all its faults;",
    "    ONE ASK, MOST OF IT DONE (three of four bolts gone, nothing spoiled): accept with keep naming it and partly: true; do not reject it;",
    "  words: the finding needs only the shot row's words, not the drawing: \"words\" with must_change, the WHOLE new",
    "    action text of the row, and keep for the findings that do need the drawing; else \"drawing\";",
    "  plan: \"drawing\" or \"plan\", whichever is wrong for that pane; LOOK at sbr_set_mock({ pane }) next to the",
    "    drawing first: it is what the plan's camera sees, and a redraw is made to match it. \"plan\" with must_change:",
    "    what the set plan must say instead, with numbers (sbr_set_mock tries a camera or position out). \"drawing\" with",
    "    must_change: at most five short points the new image has to get right. The artist gets them INSTEAD of the",
    "    findings, so what the findings want against the plan must be settled by you, one way or the other;",
    "  target: the reviewers could not agree on what the next image of a pane must show. LOOK at each version with",
    "    sbr_target({ pane, version }) next to the drawing, then \"choose\" with version: the one the new image is painted",
    "    from. must_change may add points of your own to it, one per line;",
    ...STORY_LINES,
    "  A case that turns on such a question: record the decision FIRST, then decide the case by it.",
    "- Every object with a sheet looks as on that sheet: sbr_object({ id }) shows it. The sheet is right, whatever other panes show.",
    "  But it shows the object at rest: what a screen shows, what is lit or open in a pane is the state of the set there (`states` of a",
    "  fix image). An image with a prompt, an alarm or an open door that this pane does not have yet is wrong, also when the sheet shows it.",
    "  Only when the sheet itself was corrected after an objects finding was filed may that finding be called no problem.",
    "- An ANATOMY, ENVIRONMENT, GEOSPATIAL or OBJECTS finding is never excused: not \"resolved-by-evidence\", and not \"fixed\" on the",
    "  drawing it was found on (both are refused). It is \"open\" with must_change until a new image no longer has it. When the",
    "  SET PLAN is what is wrong for an environment or geospatial one, say so in must_change: correcting the plan settles it too.",
    "- When in doubt keep a finding open: a wrong \"fixed\" hides a problem for good.",
    `- You cannot waive a finding, change its severity or decide anything that is not the case you were given.`,
    `- Work up to ${ARBITER_LIMITS.batch} such groups in a turn, then end it; you are messaged while more wait.`,
  ].join("\n");
}

function batchMessage(run: Run, waiting: number, fresh: boolean): string {
  return (
    `Storyboarding run ${run.id}: ${waiting} case${waiting === 1 ? " waits" : "s wait"} for your decision. ` +
    `${fresh ? "Start" : "Go on"} with sbr_arbiter_next({}), LOOK at the panes it names, decide with sbr_arbiter_decide, ` +
    `with its \`same_view\` cases in the same call, and take the next, up to ${ARBITER_LIMITS.batch} groups in this turn. Then end your turn. ${AUTONOMOUS_LINE}`
  );
}

function stop(sid: string | null): void {
  if (!sid) return;
  try {
    orchestrateTerminate(sid);
  } catch (_e) {
    // already stopped
  }
}

/// Create a fresh arbiter session and give it the queue. False when it could
/// not be started. Two calls at once: only the one whose claim is stored last
/// goes on.
export function startArbiter(run: Run, waiting: number): boolean {
  const doc = arbiterDoc(run.id);
  const claim = newId("ac");
  putDoc(ARBITER, run.id, { ...doc, claim });
  if (storeGetFresh(ARBITER, run.id)?.claim !== claim) return true;
  const model = arbiterModel(run);
  let sid: string;
  try {
    sid = orchestrateCreateSession({
      folder_id: run.folder_id,
      name: clip(`Storyboard arbiter: ${run.title}`, 200),
      model,
      system_prompt: arbiterPrompt(run),
    });
  } catch (e) {
    try {
      requireFolder(run.folder_id);
    } catch (_e) {
      failRun(requireRun(run.id), `the run's folder ${run.folder_id} is no longer a Peckboard folder`);
      return false;
    }
    appendActivity(run.id, `The arbiter session could not be created (${model}): ${errMsg(e)}`, "failed");
    return false;
  }
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "arbiter", progress_seq: 0 });
  const old = doc.session_id;
  putArbiter({ ...doc, session_id: sid, model, status: "working", round: roundOf(run), handled: 0, batch: 0, sessions: doc.sessions + 1, current: null, given_up: null });
  if (old && old !== sid) stop(old);
  appendActivity(run.id, `Arbiter session started (${model}): ${waiting} case${waiting === 1 ? "" : "s"}`, "info");
  return sendArbiter(run, sid, batchMessage(run, waiting, true));
}

/// The next case goes to a fresh session: one that was started before an
/// update of the plugin does not know the tools and case kinds that came with it.
export function retireArbiter(runId: string): void {
  const doc = arbiterDoc(runId);
  if (!doc.session_id) return;
  stop(doc.session_id);
  putArbiter({ ...doc, session_id: null, status: "idle", handled: 0, batch: 0, current: null, given_up: null });
}

function sendArbiter(run: Run, sid: string, text: string): boolean {
  try {
    orchestrateSend(sid, text);
    return true;
  } catch (e) {
    appendActivity(run.id, `The arbiter session could not be reached: ${errMsg(e)}`, "failed");
    return false;
  }
}

/// Is a case waiting? Then the arbiter works on it: its session of this round
/// goes on, or a fresh one starts. `replace` is asked before a session that
/// could not be started or reached is tried again (autopilot.ts).
export function pumpArbiter(run: Run, replace: () => boolean): void {
  if (!isAutonomous(run) || !isLive(run)) return;
  const doc = arbiterDoc(run.id);
  if (givenUp(run, doc)) return;
  if (doc.session_id && doc.status === "working") return;
  const n = openCases(run).length;
  if (!n) return;
  if (doc.session_id && doc.round === roundOf(run) && doc.handled < ARBITER_LIMITS.session) {
    putArbiter({ ...doc, status: "working", batch: 0, current: null });
    if (sendArbiter(run, doc.session_id, batchMessage(run, n, false))) return;
  }
  while (!startArbiter(run, n)) {
    if (!isLive(requireRun(run.id))) return;
    if (!replace()) {
      giveUp(run, "no arbiter session could be started");
      return;
    }
  }
}

function giveUp(run: Run, why: string): void {
  putArbiter({ ...arbiterDoc(run.id), status: "idle", current: null, given_up: { round: roundOf(run), why } });
  appendActivity(run.id, clip(`The arbiter gave up for this round: ${why}; what it did not decide stays open`, LIMITS.activityLine), "failed");
}

/// Its turn ended. Progress is a DECISION: a turn that only asked for cases
/// is a silent one.
export function arbiterEnded(run: Run, sid: string, progressed: boolean, idle: number, replace: () => boolean): Record<string, unknown> {
  const doc = arbiterDoc(run.id);
  if (doc.session_id !== sid) return { ok: true };
  const n = openCases(run).length;
  if (!n) {
    putArbiter({ ...doc, status: "idle", batch: 0, current: null });
    return { ok: true, idle: true };
  }
  if (progressed) {
    putArbiter({ ...doc, batch: 0, current: null });
    if (doc.handled < ARBITER_LIMITS.session && sendArbiter(run, sid, batchMessage(run, n, false))) return { ok: true, progress: true };
    // Near a sensible size (or gone): a fresh session takes the rest.
    if (startArbiter(run, n)) return { ok: true, progress: true, fresh: true };
  } else if (idle < LIMITS.idleEnds) {
    putArbiter({ ...doc, batch: 0 });
    if (sendArbiter(run, sid, `Your last turn ended without a decision. ${batchMessage(run, n, false)}`)) return { ok: true, nudged: true };
  }
  while (isLive(requireRun(run.id)) && replace()) {
    if (startArbiter(run, n)) return { ok: true, replaced: true };
  }
  giveUp(run, "its sessions ended their turns without deciding");
  return { ok: true, given_up: true };
}

// ── Who may call ────────────────────────────────────────────────────────────

/// The run's own arbiter session, and nobody else.
function arbiterCaller(a: Record<string, any>, context: any, action: string): { run: Run; sid: string; doc: ArbiterDoc } {
  const { sid, entry } = callerOf(context);
  if (!entry) throw new Error(`only a run's arbiter can ${action}; the plugin creates that session itself, and this is not it`);
  if (entry.role !== "arbiter") {
    throw new Error(`the ${roleName(entry.role).toLowerCase()} cannot ${action}: only the run's arbiter does, a session that has no other part in the run`);
  }
  const named = str(a.run_id);
  if (named && named !== entry.run_id) throw new Error(`this session is the arbiter of run ${entry.run_id}, not of ${named}`);
  const run = requireRun(entry.run_id);
  const doc = arbiterDoc(run.id);
  if (doc.session_id !== sid) throw new Error("another arbiter session took over; end your turn");
  if (!isLive(run)) throw new Error(`run ${run.id} is ${run.status === "needs-owner" ? "paused" : run.status}; nothing is decided now. End your turn`);
  const has = otherRole(run, sid);
  if (has) throw new Error(`this session is also run ${run.id}'s ${has}, so it cannot be its arbiter`);
  return { run, sid, doc };
}

/// Any other part the session has in the run, by the run's own records.
function otherRole(run: Run, sid: string): string | null {
  if (run.session_id === sid) return "orchestrator";
  if (run.env_session_id === sid) return "environment builder";
  if (run.artist_session_id === sid) return "artist";
  for (const id of run.review_ids ?? []) {
    const hit = Object.values(getReview(run.id, id)?.roles ?? {}).find((r) => r.session_id === sid);
    if (hit) return `${roleName(hit.role)} reviewer`;
  }
  return listRounds(run.id).some((r) => r.session_id === sid) ? "fix desk" : null;
}

/// The arbiter took no part in what it decides.
function assertOutside(run: Run, sid: string, c: CaseRef): void {
  const parties = new Set<string | null | undefined>();
  for (const id of c.ledger_ids) {
    const e = getLedgerEntry(run.id, id);
    if (!e) continue;
    parties.add(originatorOf(run, e).session_id);
    parties.add(e.pending_resolution?.proposer.session_id);
    for (const p of channelPosts(run.id, id)) if (p.author_role !== "arbiter") parties.add(p.author_session);
  }
  if (c.kind === "thread") for (const p of getThread(run.id, c.ref)?.participants ?? []) parties.add(p.session_id);
  if (parties.has(sid)) throw new Error(`you took part in ${c.id}, so you cannot decide it`);
}

// ── The case ────────────────────────────────────────────────────────────────

function neighbours(panes: Pane[], pane: number): { pane: number; label: string }[] {
  return [pane - 1, pane + 1].filter((i) => panes[i]).map((i) => ({ pane: i, label: panes[i].label }));
}

/// What the manuscript has on these panes: the shot-plan rows of a write run,
/// else the lines the dialogue reviewer mapped to them.
function manuscriptLines(run: Run, panes: Pane[], at: number[]): unknown {
  if (run.mode === "write") {
    const plan = getShotPlan(run.id, Number(run.shot_plan_rev) || 0) ?? [];
    return at.map((i) => plan.find((p) => p.id === panes[i]?.label)).filter(Boolean).map((p) => ({ pane: p!.id, beat: p!.beat, action: p!.action, dialogue: p!.dialogue, shot: p!.shot, motivation: p!.motivation ?? null }));
  }
  for (const id of [...(run.review_ids ?? [])].reverse()) {
    const lines = getReport(run.id, id, "dialogue")?.data?.lines;
    if (Array.isArray(lines)) return lines.filter((l: any) => at.includes(Number(l?.pane))).slice(0, 12);
  }
  return [];
}

function environmentFacts(run: Run, pane: number): Record<string, unknown> | null {
  const rev = Number(run.env_rev) || 0;
  const env = rev > 0 ? getEnv(run.id, rev) : null;
  if (!env) return null;
  let checks: unknown[] = [];
  try {
    checks = geoForRevision(run, rev, [pane]).facts.filter((f) => f.pane === pane).slice(0, 12);
  } catch (_e) {
    // the model alone, then
  }
  return { env_rev: rev, camera: env.cameras[String(pane)] ?? null, positions: env.positions[String(pane)] ?? null, computed_checks: checks };
}

function findingBlock(run: Run, panes: Pane[], id: string, posts: number = ARBITER_LIMITS.posts): Record<string, unknown> {
  const e = getLedgerEntry(run.id, id)!;
  const f = latestFinding(run, id);
  const p = e.pending_resolution ?? null;
  return {
    ledger_id: e.id,
    pane: e.pane,
    label: panes[e.pane]?.label ?? `pane ${e.pane}`,
    severity: e.severity,
    status: e.status,
    filed_by: roleName(e.role),
    message: e.message,
    evidence: f?.evidence ?? "",
    fix: f?.fix ?? "",
    box: f?.box ?? null,
    ...(exampleOf(run, e) ? { example: `sbr_example({ ledger_id: "${e.id}" })` } : {}),
    computed: f?.computed === true,
    came_back: e.regressions,
    why_here: p?.escalated || e.note || "the findings reviewer could not settle it",
    proposal: p ? { id: p.id, status: p.status, by: p.proposer.via, rationale: p.rationale, disputed: p.disputed, counter: p.counter ?? null, made_on: p.evidence } : null,
    discussion: channelPosts(run.id, id)
      .filter((x) => x.kind !== "system")
      .slice(-posts)
      .map((x) => ({ by: roleName(x.author_role), kind: x.kind, text: x.text, evidence: x.evidence })),
    earlier_decision: e.settled ? { status: e.settled.status, by: e.settled.kind, rationale: e.settled.rationale } : null,
  };
}

/// Entries that may be the same problem, with how they stand.
function duplicatesOf(run: Run, ids: string[]): Record<string, unknown>[] {
  const rows = ledgerLite(run.id);
  const byId = new Map(rows.map((e) => [e.id, e]));
  const find = similarFinder(rows);
  return ids.map((id) => ({
    ledger_id: id,
    entries: find(byId.get(id)!).map((s) => {
      const e = byId.get(s.ledger_id)!;
      return { ledger_id: e.id, why: s.why, pane: e.pane, filed_by: roleName(e.role), severity: e.severity, status: e.status, message: e.message.slice(0, 200) };
    }),
  }));
}

/// `more`: the other findings given with it.
function describe(run: Run, c: CaseRef, more: CaseRef[] = []): Record<string, unknown> {
  const panes = getPanes(run.id, run.sb_rev);
  const at = [...new Set([c, ...more].flatMap((x) => x.ledger_ids).map((id) => getLedgerEntry(run.id, id)?.pane).filter((x): x is number => typeof x === "number"))];
  const base: Record<string, unknown> = {
    // Many at once (a whole pane's): their asks matter, not each discussion.
    findings: c.ledger_ids.slice(0, 12).map((id) => findingBlock(run, panes, id, c.ledger_ids.length > 4 ? 1 : more.length ? ARBITER_LIMITS.groupPosts : ARBITER_LIMITS.posts)),
    ...(c.kind === "finding" ? { likely_duplicates: duplicatesOf(run, [c, ...more].map((x) => x.ref)) } : {}),
    look_at: at.map((i) => ({ pane: i, label: panes[i]?.label ?? `pane ${i}`, page_only: !panes[i]?.image, neighbours: neighbours(panes, i) })),
    manuscript: { path: run.manuscript, lines: manuscriptLines(run, panes, at) },
    references: run.references,
    looks: looksForPanes(run, at),
    environment: at.slice(0, 3).map((i) => ({ pane: i, facts: environmentFacts(run, i) })),
    ...(storyLines(run, at).length ? { story_decisions: storyLines(run, at) } : {}),
  };
  if (c.kind === "words") {
    base.question =
      `Do these findings on pane ${c.ref} need the DRAWING changed, or only the WORDS of its shot row (manuscript.lines: action)? ` +
      "A sound, a line, a cue or a note that a picture cannot show is words.";
  }
  if (c.kind === "plan") {
    base.open_on_pane = ledgerLite(run.id)
      .filter((e) => e.pane === Number(c.ref) && e.status === "open" && !c.ledger_ids.slice(0, 12).includes(e.id))
      .slice(0, 30)
      .map((e) => `${e.id} · ${roleName(e.role)}: ${e.message.slice(0, 160)}`);
    if (paneCamera(run, Number(c.ref))) base.expected = `sbr_set_mock({ pane: ${c.ref} })`;
    base.question =
      `These findings measure pane ${c.ref} (${panes[Number(c.ref)]?.label ?? ""}) against the set plan (environment.facts: camera, positions). ` +
      "Which one is wrong? Judge by the manuscript, the shot row and the panes around it, not by which is easier to change. " +
      "Do the findings want something the plan does not have (a rail that ends earlier, another camera)? Then settle that here: when they are right the PLAN is wrong. " +
      "When it is the drawing, must_change is the artist's whole brief on the layout: at most five short points, no finding ids, nothing the set plan contradicts, nothing said twice.";
  }
  if (c.kind === "target") {
    const pane = Number(c.ref);
    if (!at.includes(pane)) (base.look_at as unknown[]).push({ pane, label: panes[pane]?.label ?? `pane ${pane}`, page_only: false, neighbours: neighbours(panes, pane) });
    base.target = targetCase(run, pane);
    base.question =
      `The reviewers looked at the target picture of pane ${pane} twice and are still split (target.agreed: the version each agreed to). ` +
      "Which version shows what the next image must show? Judge by the manuscript, the shot row, the set plan and the panes around it, not by how many agreed.";
  }
  if (c.kind === "thread") {
    const t = getThread(run.id, c.ref) as Thread;
    if (t.pane !== null && !at.includes(t.pane)) {
      (base.look_at as unknown[]).push({ pane: t.pane, label: panes[t.pane]?.label ?? `pane ${t.pane}`, page_only: false, neighbours: neighbours(panes, t.pane) });
    }
    base.thread = {
      id: t.id,
      topic: t.topic,
      question: t.question,
      why_here: t.owner_reason,
      proposals: t.proposals.map((p) => ({ proposal_id: p.id, kind: p.kind, by: roleName(p.by_role), change: p.lines })),
      posts: t.posts.slice(-ARBITER_LIMITS.posts).map((p) => ({ by: roleName(p.role), stance: p.stance, proposal_id: p.proposal_id, text: p.text, evidence: p.evidence })),
    };
  } else if (c.round) {
    const t = getRound(run.id, c.round)!.tickets.find((x) => x.id === c.ref)!;
    if (c.kind === "conflict") base.conflict = { ticket: t.id, note: t.conflicts[c.index!].note, asks: c.ledger_ids };
    else {
      const now = panes.find((p) => p.label === t.label);
      base.fix_image = {
        ticket: t.id,
        pane: now?.index ?? t.pane,
        label: t.label,
        asks: t.asks.map((a) => ({ ledger_id: a.ledger_id, message: a.message, fix: a.fix, box: a.box })),
        before: `sbr_pane_image({ pane: ${now?.index ?? t.pane} })`,
        after: `sbr_pane_image({ pane: ${now?.index ?? t.pane}, fix: "${t.id}" })`,
        ...(hasGuide(run, t) ? { expected: `sbr_pane_image({ pane: ${now?.index ?? t.pane}, guide: "${t.id}" })`, checks: checksOf(t) } : {}),
        ...(t.whole && hasGuide(run, t) ? { how_exact: "Within about 8% of the frame, and within about 15% in size, counts as where the expected picture has it. Clearly better than the pane now, figures right, but the set not all right yet or something small lost: accept, with ok: false on that check and keep naming what is not fixed." } : {}),
        ...(statesAt(getEnv(run.id, Number(run.env_rev) || 0), now?.index ?? t.pane).length ? { states: statesAt(getEnv(run.id, Number(run.env_rev) || 0), now?.index ?? t.pane) } : {}),
        ...(t.anchor ? { set_reference: `The set in it was to look like pane ${t.anchor.pane} (${t.anchor.label}), an accepted drawing of the same room. A pane next to it that still has open findings on the set is no measure: where the two differ, the set plan and this reference decide.` } : {}),
        ...(showsPatch(t) ? { taken_whole: "this image was not patched in: LOOK at the whole pane, and reject it when anything the asks do not name has changed or moved" } : {}),
        ...(t.start ? { edit_of: t.start.current ? `an edit of the pane's own drawing, to change only this: ${t.start.why}` : `an edit of the nearly right image ${t.start.ticket}, to change only this: ${t.start.why}` } : {}),
        ...(now?.image !== t.orig_sha ? { stale: "the pane was redrawn since this image was made: reject it" } : {}),
      };
    }
  }
  return base;
}

/// Checks on the set alone: one of them may be off in an accepted image when the
/// asks about it are kept open.
const SET_CHECKS: readonly string[] = ["sides", "depth", "set", "target", "objects", "kept"];

/// Was the image made from a picture of what is expected?
export function hasGuide(run: Run, t: FixTicket): boolean {
  return t.kind === "limb" ? !!t.pose : !!t.mock && !!paneCamera(run, t.pane);
}

const HOW: Record<CaseRef["kind"], string> = {
  words: 'decision "words" (with must_change: the whole new action text of the row; keep: the findings that need the drawing) | "drawing"',
  finding: 'decision "fixed" | "resolved-by-evidence" | "open" (with must_change)',
  thread: 'decision "choose" (with proposal_id) | "no-change"',
  conflict: 'decision "choose" (with keep: the ledger ids to do)',
  fix_image: 'decision "accept" (with keep: the asks it does NOT fix, if any; with checks when the case has them) | "reject" (with nearly_right: true when the layout is right and the next try should edit this image), after looking at every image it names',
  plan: 'decision "drawing" (it must be redrawn to match the set plan; with must_change: at most five short points for the artist) | "plan" (the drawing tells the story right; with must_change: what the set plan must say instead)',
  target: 'decision "choose" (with version: the version of the target picture to paint from, after looking at it with sbr_target; must_change may add points, one per line)',
};

export function toolArbiterNext(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id"]);
  const { run, sid, doc } = arbiterCaller(a, context, "take a case");
  const cases = openCases(run);
  if (!cases.length) return { case: null, waiting: 0, next: "No case is waiting. End your turn." };
  if (doc.batch >= ARBITER_LIMITS.batch) {
    return { case: null, waiting: cases.length, next: `You worked ${doc.batch} groups of cases in this turn. End it now; you are messaged for the rest.` };
  }
  const group = groupOf(run, cases);
  for (const c of group) assertOutside(run, sid, c);
  const offers = group.map((c) => ({ case_id: c.id, evidence: evidenceId(run, c) }));
  // Asked again with nothing changed: what it looked at still counts.
  const same = !!doc.current && offers.every((o) => doc.current!.offers.some((x) => x.case_id === o.case_id && x.evidence === o.evidence));
  putArbiter({ ...doc, current: { offers, at: nowIso(), looked: same ? doc.current!.looked : [], counted: same ? doc.current!.counted : false } });
  const [c, ...more] = group;
  const evidence = offers[0].evidence;
  const panes = getPanes(run.id, run.sb_rev);
  return {
    case: { case_id: c.id, kind: c.kind, evidence, ...describe(run, c, more) },
    ...(more.length
      ? { same_view: more.map((x, i) => ({ case_id: x.id, evidence: offers[i + 1].evidence, finding: findingBlock(run, panes, x.ref, ARBITER_LIMITS.groupPosts) })) }
      : {}),
    waiting: cases.length,
    next: `LOOK first, then sbr_arbiter_decide({ case_id: "${c.id}", evidence: "${evidence}", reason, … }): ${HOW[c.kind]}.${more.length ? " Decide the same_view cases in the same call, as decisions: [ … ]." : ""}`,
  };
}

/// The arbiter opened an image (sessionTools.ts, sbr_pane_image): `pane:<n>`
/// or `fix:<ticket>`.
export function noteLooked(runId: string, sid: string, what: string): void {
  const doc = arbiterDoc(runId);
  if (doc.session_id !== sid || !doc.current || doc.current.looked.includes(what)) return;
  putArbiter({ ...doc, current: { ...doc.current, looked: [...doc.current.looked, what].slice(-20) } });
}

/// The proposed fix image of a ticket, for the arbiter's look at it.
export function fixImageSha(runId: string, ticketId: string): string | null {
  for (const r of listRounds(runId)) {
    const t = r.tickets.find((x) => x.id === ticketId);
    if (t) return t.proposal?.sha ?? null;
  }
  return null;
}

export const ARBITER_DECISIONS = ["fixed", "resolved-by-evidence", "open", "choose", "no-change", "accept", "reject", "drawing", "plan", "words"] as const;
const ALLOWED: Record<CaseRef["kind"], readonly string[]> = {
  finding: ["fixed", "resolved-by-evidence", "open"],
  thread: ["choose", "no-change"],
  conflict: ["choose"],
  fix_image: ["accept", "reject"],
  plan: ["drawing", "plan"],
  words: ["words", "drawing"],
  target: ["choose"],
};

export function toolArbiterDecide(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "decisions", ...DECIDE_FIELDS]);
  const { run, sid } = arbiterCaller(a, context, "decide a case");
  if (a.decisions === undefined || a.decisions === null) {
    const out = decideOne(run, sid, a);
    return { ...out, ...after(run.id) };
  }
  if (!Array.isArray(a.decisions) || !a.decisions.length || a.decisions.length > ARBITER_LIMITS.group) {
    throw new Error(`decisions must be a list of 1 to ${ARBITER_LIMITS.group} decisions, one per case you were given`);
  }
  const extra = DECIDE_FIELDS.find((k) => a[k] !== undefined);
  if (extra) throw new Error(`${extra} belongs inside each entry of decisions`);
  // One by one: a case that is refused does not hold up the others.
  const results = (a.decisions as unknown[]).map((raw, i) => {
    try {
      return decideOne(requireRun(run.id), sid, argsOf(raw, DECIDE_FIELDS));
    } catch (e) {
      if (isStorageError(e)) throw e;
      const id = raw && typeof raw === "object" ? str((raw as Record<string, unknown>).case_id) : "";
      return { case_id: id || `decisions[${i}]`, refused: errMsg(e) };
    }
  });
  return { decided: results.filter((r) => !("refused" in r)).length, results, ...after(run.id) };
}

const DECIDE_FIELDS = ["case_id", "decision", "reason", "evidence", "must_change", "proposal_id", "keep", "checks", "nearly_right", "partly", "version"];

/// What waits after a call, and what to do next.
function after(runId: string): { waiting: number; next: string } {
  const doc = arbiterDoc(runId);
  const waiting = openCases(requireRun(runId)).length;
  return {
    waiting,
    next: !waiting
      ? "No case is waiting. End your turn."
      : doc.current?.offers.length
        ? `Still to decide of what you were given: ${doc.current.offers.map((o) => o.case_id).join(", ")}.`
        : doc.batch >= ARBITER_LIMITS.batch
          ? "End your turn now; you are messaged for the rest."
          : "Take the next with sbr_arbiter_next({}).",
  };
}

function decideOne(run: Run, sid: string, a: Record<string, any>): Record<string, unknown> {
  const doc = arbiterDoc(run.id);
  const caseId = reqString(a, "case_id", 120);
  const decision = reqEnum(a, "decision", ARBITER_DECISIONS);
  const reason = reqString(a, "reason", LIMITS.note);
  if (reason.length < ARBITER_LIMITS.reason) throw new Error("reason must say what the evidence shows that settles the case, in a sentence");
  const given = reqString(a, "evidence", 80);
  const c = openCases(run).find((x) => x.id === caseId);
  if (!c) throw new Error(`${caseId} is not a case waiting for you: you decide only what sbr_arbiter_next gives you. It may have been settled meanwhile; ask for the next case`);
  const offer = doc.current?.offers.find((o) => o.case_id === c.id);
  if (!doc.current || !offer) throw new Error(`${caseId} is not the case you were given; ask for it with sbr_arbiter_next`);
  const now = evidenceId(run, c);
  if (given !== now || offer.evidence !== now) {
    putArbiter({ ...doc, current: { ...doc.current, offers: doc.current.offers.filter((o) => o !== offer) } });
    throw new Error(`the evidence of ${caseId} changed since you were given it (or the evidence id is not its own), so nothing was decided. Call sbr_arbiter_next: it is offered again as it stands now`);
  }
  if (!ALLOWED[c.kind].includes(decision)) throw new Error(`a ${c.kind} case takes ${HOW[c.kind]}`);
  assertOutside(run, sid, c);
  const looked = doc.current.looked;
  const outcome = apply(run, sid, c, decision, reason, a, looked);

  const n = doc.decisions + 1;
  const panes = getPanes(run.id, run.sb_rev);
  const first = c.ledger_ids.length ? getLedgerEntry(run.id, c.ledger_ids[0]) : null;
  putDecision(run.id, {
    n,
    case_id: c.id,
    kind: c.kind,
    ledger_ids: c.ledger_ids,
    ref: c.ref,
    decision,
    reason,
    evidence: now,
    fingerprint: first ? fingerprintOf(run, panes, first.pane) : null,
    by_session: sid,
    at: nowIso(),
  });
  // What the arbiter looked at needs no triage any more.
  for (const id of c.ledger_ids) noteTriaged(requireRun(run.id), id);
  const step = doc.current.counted ? 0 : 1;
  putArbiter({ ...arbiterDoc(run.id), handled: doc.handled + step, batch: doc.batch + step, decisions: n, current: { ...doc.current, counted: true, offers: doc.current.offers.filter((o) => o !== offer) } });
  clearSessionIdle(sid);
  appendActivity(run.id, clip(`Arbiter: ${c.ledger_ids.slice(0, 3).join(", ") || c.ref} → ${decision}: ${reason}`, LIMITS.activityLine), "info");
  return { case_id: c.id, decision, ...outcome };
}

function apply(run: Run, sid: string, c: CaseRef, decision: string, reason: string, a: Record<string, any>, looked: string[]): Record<string, unknown> {
  const by = `the arbiter (session:${sid})`;
  const panes = getPanes(run.id, run.sb_rev);
  if (c.kind === "finding") {
    const e = getLedgerEntry(run.id, c.ref)!;
    if (decision === "open") {
      const must = optString(a, "must_change", LIMITS.fix);
      if (!must) throw new Error("must_change is required with \"open\": what exactly has to change on the pane, the model or the look");
      const after = arbiterApply(run, e.id, "open", sid, reason, must);
      return { ledger_id: e.id, status: after.status };
    }
    // `fixed` and `resolved-by-evidence` are claims about the drawing.
    if ((panes[e.pane]?.image || panes[e.pane]?.page_image) && !looked.includes(`pane:${e.pane}`)) {
      throw new Error(`LOOK at pane ${e.pane} first (sbr_pane_image({ pane: ${e.pane} })): you say what it shows`);
    }
    const after = arbiterApply(run, e.id, decision as "fixed" | "resolved-by-evidence", sid, reason, null);
    return { ledger_id: e.id, status: after.status };
  }
  if (c.kind === "plan") {
    const pane = Number(c.ref);
    if (panes[pane]?.image && !looked.includes(`pane:${pane}`)) throw new Error(`LOOK at pane ${pane} first (sbr_pane_image({ pane: ${pane} }))`);
    if (paneCamera(run, pane) && !looked.includes(`mock:${pane}`)) throw new Error(`LOOK at what the plan's camera sees first (sbr_set_mock({ pane: ${pane} })): you say which of the two is wrong`);
    const must = optString(a, "must_change", LIMITS.fix);
    if (decision === "plan" && !must) throw new Error("must_change is required with \"plan\": exactly what the set plan must say instead (camera, position, wall or item, with numbers)");
    if (decision === "drawing" && !must) throw new Error("must_change is required with \"drawing\": at most five short points the new image has to get right, none against the set plan. The artist is given these instead of the findings");
    return decideSide(run, pane, c.ledger_ids, decision as "drawing" | "plan", must ?? "", sid);
  }
  if (c.kind === "target") return decideTarget(run, Number(c.ref), a.version, optString(a, "must_change", LIMITS.fix), reason, sid, looked);
  if (c.kind === "words") {
    const must = optString(a, "must_change", LIMITS.message);
    if (decision === "words" && !must) throw new Error("must_change is required with \"words\": the WHOLE new action text of the shot row");
    const keep = Array.isArray(a.keep) ? [...new Set((a.keep as unknown[]).map(str))].filter(Boolean) : [];
    const bad = keep.find((id) => !c.ledger_ids.includes(id));
    if (bad) throw new Error(`keep names the findings that need the drawing, from ${c.ledger_ids.join(", ")} ('${bad}' is not one)`);
    if (decision === "words" && keep.length === c.ledger_ids.length) throw new Error("when every finding needs the drawing the decision is \"drawing\"");
    return decideWords(run, Number(c.ref), c.ledger_ids, decision as "words" | "drawing", must, keep, reason, sid);
  }
  if (c.kind === "thread") {
    const pid = decision === "choose" ? reqString(a, "proposal_id", 40) : null;
    return arbiterThread(run, c.ref, pid, sid, reason);
  }
  if (c.kind === "conflict") {
    const keep = Array.isArray(a.keep) ? [...new Set((a.keep as unknown[]).map(str))] : [];
    const bad = keep.find((id) => !c.ledger_ids.includes(id));
    if (!keep.length || bad !== undefined) throw new Error(`keep is required: the ledger ids to do, from ${c.ledger_ids.join(", ")}${bad ? ` ('${bad}' is not one)` : ""}`);
    const stays: string[] = [];
    for (const id of c.ledger_ids) {
      // What is never excused is not settled by losing a conflict: it stays open.
      if (!keep.includes(id) && excuseRefused(run, getLedgerEntry(run.id, id)!, "resolved-by-evidence")) {
        stays.push(id);
        continue;
      }
      if (keep.includes(id)) arbiterApply(run, id, "open", sid, reason, `${latestFinding(run, id)?.fix || getLedgerEntry(run.id, id)!.message}`);
      else arbiterApply(run, id, "resolved-by-evidence", sid, `${reason} (it contradicts ${keep.join(", ")}, which is done instead)`, null);
    }
    const round = getRound(run.id, c.round!)!;
    round.tickets.find((t) => t.id === c.ref)!.conflicts[c.index!].decided = { by, keep, note: reason, at: nowIso() };
    putRound(round);
    return { keep, settled: c.ledger_ids.filter((id) => !keep.includes(id) && !stays.includes(id)), ...(stays.length ? { still_open: stays } : {}) };
  }
  const t = getRound(run.id, c.round!)!.tickets.find((x) => x.id === c.ref)!;
  const pane = panes.find((p) => p.label === t.label);
  const guided = hasGuide(run, t);
  if (guided && !looked.includes(`guide:${t.id}`)) throw new Error(`LOOK at what was expected first: sbr_pane_image({ pane: ${pane?.index ?? t.pane}, guide: "${t.id}" })`);
  const missing = [pane ? `pane:${pane.index}` : "", `fix:${t.id}`].filter((x) => x && !looked.includes(x));
  if (missing.length) {
    throw new Error(`LOOK at both images first: sbr_pane_image({ pane: ${pane?.index ?? t.pane} }) is the pane now, sbr_pane_image({ pane: ${pane?.index ?? t.pane}, fix: "${t.id}" }) the proposed fix`);
  }
  if (decision === "reject") {
    if (a.nearly_right !== undefined && a.nearly_right !== null && typeof a.nearly_right !== "boolean") throw new Error("nearly_right must be true or false");
    const near = a.nearly_right === true;
    if (near && !t.whole) throw new Error("nearly_right is for an image of the whole pane; this one repaints a part. Reject it without nearly_right");
    // The next image is an edit of this one: a wrong layout would stay.
    if (near && guided) {
      const given = a.checks && typeof a.checks === "object" ? (a.checks as Record<string, any>) : {};
      const off = checksOf(t).filter((q) => q.key !== "figure" && q.key !== "kept" && q.key !== "objects").find((q) => given[q.key]?.ok !== true || str(given[q.key]?.saw).length < 8);
      if (off) throw new Error(`nearly_right means the layout is right, so checks.${off.key} must be ok: true with what you saw. ${off.ask} If it is not, reject without nearly_right`);
    }
    return rejectTicket(run.id, t.id, by, reason, near);
  }
  if (guided) {
    const given = a.checks && typeof a.checks === "object" ? (a.checks as Record<string, any>) : {};
    for (const q of checksOf(t)) {
      const x = given[q.key];
      if (!x || typeof x.ok !== "boolean" || str(x.saw).length < 8) throw new Error(`checks.${q.key} is required to accept: { ok, saw }. ${q.ask}`);
      // A better drawing replaces a worse one although the set in it is not all
      // right yet, as long as what is off stays open (1.20.0). Bodies never pass so.
      const mayStay = !!t.whole && SET_CHECKS.includes(q.key);
      if (!x.ok && !(mayStay && (q.key === "kept" || (Array.isArray(a.keep) && a.keep.length)))) {
        throw new Error(`checks.${q.key} is not ok (${str(x.saw).slice(0, 120)}), so the image is a reject: better is not fixed${mayStay ? ". When it is clearly better than the pane as it is now, accept it and name in keep every ask it does not fix" : ""}`);
      }
    }
  }
  const asks = t.asks.map((x) => x.ledger_id);
  const keep = Array.isArray(a.keep) ? [...new Set((a.keep as unknown[]).map(str))].filter(Boolean) : [];
  const bad = keep.find((id) => !asks.includes(id));
  if (bad) throw new Error(`keep names the asks the image does not fix, from ${asks.join(", ")} ('${bad}' is not one)`);
  // One ask of which most is right (three bolts of four gone) is no reject
  // either (1.24.7): the better drawing stays, and the ask stays open for the rest.
  if (keep.length && keep.length === asks.length && a.partly !== true) throw new Error("an image that fixes none of its asks is a reject. When it fixes PART of an ask, is clearly better than the pane now and spoils nothing, accept it with partly: true and the same keep");
  const out = acceptTicket(run.id, t.id, by, { sid, reason, keep });
  // A small thing the better drawing lost comes back with the next one (1.24.2).
  const kept = a.checks && typeof a.checks === "object" ? (a.checks as Record<string, any>).kept : null;
  if (kept?.ok === false && str(kept.saw)) {
    const round = getRound(run.id, c.round!)!;
    const mine = round.tickets.find((x) => x.id === t.id);
    if (mine) {
      mine.lost = clip(str(kept.saw), LIMITS.note);
      putRound(round);
    }
    // Nothing is left open on it: the flaw itself has to bring the next image.
    if (!keep.length && pane) return { ...out, filed: fileFlaw(run.id, pane.index, clip(str(kept.saw), LIMITS.note)) };
  }
  return out;
}

// ── The page ────────────────────────────────────────────────────────────────

/// `GET run`'s `autonomy.arbiter`: bounded, whatever the queue holds.
export function arbiterView(run: Run): Record<string, unknown> {
  const doc = arbiterDoc(run.id);
  const cases = openCases(run);
  const by = { finding: 0, thread: 0, conflict: 0, fix_image: 0, plan: 0, words: 0, target: 0 };
  for (const c of cases) by[c.kind]++;
  return {
    session_id: doc.session_id,
    model: doc.model,
    status: givenUp(run, doc) ? "given_up" : doc.status,
    waiting: cases.length,
    waiting_by_kind: by,
    /// Fix tickets the arbiter will judge: the page's Accept / Reject still work.
    current: doc.current?.offers.length ? { case_ids: doc.current.offers.map((o) => o.case_id), at: doc.current.at } : null,
    decided: doc.decisions,
    sessions: doc.sessions,
    given_up: doc.given_up?.why ?? null,
  };
}

export const ARBITER_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_arbiter_next: toolArbiterNext,
  sbr_arbiter_decide: toolArbiterDecide,
};

const PARTLY = { type: "boolean", description: "With accept when keep names every ask: true says the image fixes part of them, is clearly better than the pane now and spoils nothing." };

const CHECKS = {
  type: "object",
  description: "With accept on a fix image that has an expected picture: check key → { ok, saw }, one for each of the case's checks.",
  additionalProperties: {
    type: "object",
    properties: { ok: { type: "boolean" }, saw: { type: "string", description: "What you see in the new image." } },
    required: ["ok", "saw"],
    additionalProperties: false,
  },
};

const NEARLY = { type: "boolean", description: "With reject on an image of the whole pane: its layout is right and only what the reason names is wrong. The next try edits this image instead of starting over." };

export const ARBITER_TOOL_SCHEMAS = [
  {
    name: "sbr_arbiter_next",
    description:
      "Arbiter only (the session the plugin creates to decide what a run's sessions could not settle; every other session is " +
      "refused): the next case with the finding, both sides' arguments, the proposal, the panes to look at, the manuscript " +
      "lines, references, looks and environment facts, and the evidence id the decision must name. same_view: more cases on the " +
      "same view or likely the same problem, to decide in the same call; likely_duplicates only points at entries.",
    input_schema: {
      type: "object",
      properties: { run_id: { type: "string", description: "The run (optional: the arbiter's own)." } },
      additionalProperties: false,
    },
  },
  {
    name: "sbr_arbiter_decide",
    description:
      "Arbiter only: decide the case sbr_arbiter_next gave. finding: fixed, resolved-by-evidence, or open with must_change; " +
      "thread: choose a proposal_id, or no-change; conflict: choose with keep (the ledger ids to do); fix_image: accept (keep names " +
      "the asks it does not fix; checks answers what the case asks of its expected picture) or reject after looking at the pane before and after; " +
      "plan: drawing or plan, whichever is wrong; words: words when only the shot row's text has to change, or drawing. " +
      "It never waives, never changes a severity and decides nothing but " +
      "the case given. Refused when the evidence changed since. The owner can overturn any decision on the page.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional: the arbiter's own)." },
        case_id: { type: "string", description: "The case_id of the case you were given." },
        decision: { type: "string", enum: [...ARBITER_DECISIONS], description: "The decision, of those its kind takes." },
        reason: { type: "string", description: `What the evidence shows that settles it (${ARBITER_LIMITS.reason} to ${LIMITS.note} characters).` },
        evidence: { type: "string", description: "The case's evidence id, exactly as given." },
        must_change: { type: "string", description: `With open, plan or drawing: what exactly has to change (max ${LIMITS.fix} characters).` },
        proposal_id: { type: "string", description: "With choose on a thread: the proposal (P1, …)." },
        keep: { type: "array", items: { type: "string" }, description: "With choose on a conflict: the ledger ids to do. With accept on a fix image: the asks it does NOT fix, which stay open." },
        checks: CHECKS,
        nearly_right: NEARLY,
        partly: PARTLY,
        version: { type: "integer", minimum: 1, description: "With choose on a target: the version of the target picture to paint from." },
        decisions: {
          type: "array",
          description: `Instead of the fields above: up to ${ARBITER_LIMITS.group} decisions, each with its own case_id, decision, reason and evidence. Each is checked by itself.`,
          items: {
            type: "object",
            properties: {
              case_id: { type: "string" },
              decision: { type: "string", enum: [...ARBITER_DECISIONS] },
              reason: { type: "string" },
              evidence: { type: "string" },
              must_change: { type: "string" },
              proposal_id: { type: "string" },
              keep: { type: "array", items: { type: "string" } },
              checks: CHECKS,
              nearly_right: NEARLY,
              partly: PARTLY,
              version: { type: "integer", minimum: 1 },
            },
            required: ["case_id", "decision", "reason", "evidence"],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
];
