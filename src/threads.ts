// Issue threads (docs/WRITER.md, Issue Threads): the run's sessions debate a
// disagreement about the environment, a character's placement, an object, a
// camera, a look or an art fix until it is decided what change should happen.
//
//   sbr_thread_open  any run session but the orchestrator   open a thread, invite roles
//   sbr_thread_post  participants (never the orchestrator)  propose / agree / object
//   sbr_thread_rule  the findings reviewer (not a participant) rules a split thread
//   sbr_thread_get   any run session                       read threads
//
// A ROUND ends when every active participant has posted since the last one
// ended. A thread is DECIDED when every active participant's latest stance is
// agree with (or propose of) the same proposal. After THREAD_ROUND_CAP rounds
// still split, or with fewer than two active participants, the findings
// reviewer RULES on evidence; when it is a participant itself, or rules that it
// cannot decide (proposal_id null), the linked ledger entries become
// needs-decision and the OWNER decides on the page (`POST thread/decide`).
// A participant silent at a turn end it owed a post is nudged once, then
// dropped from the vote.
//
// The outcome is routed by the plugin, with no orchestrator step: env,
// placement, object and camera changes go to the environment builder
// (sbr_env_upsert + sbr_env_commit), a look to it as well (sbr_look_upsert +
// sbr_look_commit); its commit records ONE change citing the thread and its
// ledger ids. An art decision redraws (write mode, the decided text appended
// verbatim) or replaces the fix desk ask (review mode).
//
//   threads/<run>          { ids }: the thread ids, oldest first
//   threads/<run>:<id>     Thread

import { extended } from "./rounds";
import { applyEnvPatch, ENV_PATCH_FIELDS } from "./env";
import { draftRev, paneCountOf } from "./envTools";
import { submitChange, tick } from "./flow";
import { arbiterApply, requestLedgerStatus, roomSystemPost } from "./room";
import { listRounds, putRound, ticketBrief } from "./fixdesk";
import { ledgerLiteMap } from "./records";
import { orchestrateSend, storeList } from "./host";
import { type LookState, getLooks, lookPaneCount, parseLookState } from "./looks";
import { callerOf } from "./sessionTools";
import {
  SESSION_INDEX,
  appendActivity,
  clearSessionIdle,
  clip,
  getDoc,
  getDrawing,
  getEnv,
  getPanes,
  getReview,
  listReviews,
  nowIso,
  putDoc,
  requireRun,
} from "./store";
import {
  type EnvModel,
  type ProposalKind,
  type Run,
  type ThreadStance,
  type ThreadTopic,
  LIMITS,
  PROPOSAL_KINDS,
  REVIEWER_ROLES,
  THREAD_LIMITS,
  THREAD_ROUND_CAP,
  THREAD_STANCES,
  THREAD_TOPICS,
  decider,
  isAutonomous,
  isLive,
  roleName,
  runMode,
} from "./types";
import { argsOf, idList, intArg, isObj, onlyKeys, reqEnum, reqString, str } from "./validate";
import { errMsg } from "./verdict";
import { redrawLedger } from "./writeTools";

/// Decided threads whose change waits for a commit (autopilot.ts).
export function threadsAwaitingCommit(runId: string): Thread[] {
  return listThreads(runId).filter((t) => (t.status === "decided" || t.status === "ruled") && !!t.apply && !t.apply.change_id && (t.apply.kind === "env" || t.apply.kind === "look"));
}

/// Nobody can apply a decided change: the thread ends without one, and its
/// findings stay open.
export function abandonThread(t: Thread, why: string): void {
  t.status = "closed";
  t.notes.push(`The decided change was not applied: ${why}`);
  if (t.apply) t.apply.note = why;
  putThread(t);
  appendActivity(t.run_id, clip(`Issue thread ${t.id}: the decided change was not applied (${why})`, 200), "failed");
}

export const THREADS = "threads";

export type ThreadStatus = "open" | "decided" | "ruled" | "owner" | "applied" | "closed";

export interface ThreadParticipant {
  session_id: string;
  role: string;
  /// False once dropped from the vote (silent after a nudge).
  active: boolean;
  /// Accepted posts, and their count when its last turn ended.
  posts: number;
  posts_at_end: number;
  /// Turn ends in a row it owed a post and did not post.
  silent: number;
  dropped: string | null;
}

export interface ThreadProposal {
  id: string;
  kind: ProposalKind;
  by_role: string;
  by_session: string;
  /// What the environment builder is sent: sbr_env_upsert fields (env,
  /// placement, object, camera), sbr_look_upsert's { character, state }
  /// (look), or the art fix { ledger_ids, text }.
  patch: Record<string, any>;
  /// The readable diff the page and the briefs show, one line each.
  lines: string[];
  /// Panes, item ids and set-state ids the change touches (the change scope).
  panes: number[];
  items: string[];
  set_states: string[];
  at: string;
}

export interface ThreadPost {
  n: number;
  session_id: string;
  role: string;
  stance: ThreadStance;
  text: string;
  evidence: string;
  proposal_id: string | null;
  round: number;
  at: string;
}

export interface ThreadApply {
  kind: "env" | "look" | "redraw" | "fix_desk";
  to: string | null;
  sent_at: string;
  change_id: string | null;
  note: string;
}

export interface Thread {
  id: string;
  run_id: string;
  topic: ThreadTopic;
  question: string;
  ledger_ids: string[];
  pane: number | null;
  opened_by: { session_id: string; role: string };
  participants: ThreadParticipant[];
  posts: ThreadPost[];
  proposals: ThreadProposal[];
  /// The round being debated, 1-based, and who has posted in it.
  round: number;
  round_posted: string[];
  status: ThreadStatus;
  /// Waiting for the findings reviewer's ruling: why and since when.
  ruling_requested: { why: string; session_id: string; at: string; ends?: number } | null;
  decided_proposal_id: string | null;
  decided_by: "consensus" | "findings_reviewer" | "owner" | "arbiter" | null;
  ruling: { by: string; proposal_id: string | null; reason: string; at: string } | null;
  owner_reason: string | null;
  apply: ThreadApply | null;
  /// What happened on the way, one line each (drops, routing).
  notes: string[];
  created_at: string;
  updated_at: string;
}

// ── Store ───────────────────────────────────────────────────────────────────

function threadIds(runId: string): string[] {
  const v = getDoc(THREADS, runId);
  return v && Array.isArray(v.ids) ? (v.ids as string[]) : [];
}

export function getThread(runId: string, id: string): Thread | null {
  const v = getDoc(THREADS, `${runId}:${id}`);
  return v && typeof v === "object" && Array.isArray(v.posts) ? (v as Thread) : null;
}

export function putThread(t: Thread): void {
  t.updated_at = nowIso();
  putDoc(THREADS, `${t.run_id}:${t.id}`, t);
  const ids = threadIds(t.run_id);
  if (!ids.includes(t.id)) putDoc(THREADS, t.run_id, { ids: [...ids, t.id] });
}

export function listThreads(runId: string): Thread[] {
  return threadIds(runId)
    .map((id) => getThread(runId, id))
    .filter((t): t is Thread => !!t);
}

function requireThread(runId: string, id: unknown): Thread {
  const tid = str(id);
  if (!tid) throw new Error("thread_id is required");
  const t = getThread(runId, tid);
  if (!t) {
    throw new Error(`thread ${tid} is not a thread of run ${runId}; threads: ${threadIds(runId).join(", ") || "none"}`);
  }
  return t;
}

/// Threads still debating or with a decision not applied yet: the orchestrator
/// is meant to wait while there are any.
export function threadsBusy(run: Run): boolean {
  // One thread at a time: a debate can be long.
  return threadIds(run.id).some((id) => {
    const t = getThread(run.id, id);
    if (t && isAutonomous(run) && t.apply?.kind === "redraw" && !t.apply.change_id && getDrawing(run.id)?.redraw?.thread_id !== t.id) return false;
    return !!t && (t.status === "open" || ((t.status === "decided" || t.status === "ruled") && !!t.apply));
  });
}

// ── Who is on the run ───────────────────────────────────────────────────────

/// The roles a thread can invite: role → session id. The environment builder,
/// the artist, the fix desk of the newest round, the findings reviewer, and the
/// reviewers of the current (else latest) review.
export function runRoleSessions(run: Run): Record<string, string> {
  const out: Record<string, string> = {};
  const reviews = listReviews(run);
  const current = (run.active_review_id ? getReview(run.id, run.active_review_id) : null) ?? reviews[reviews.length - 1] ?? null;
  if (current) {
    for (const [role, state] of Object.entries(current.roles)) if (state.session_id) out[role] = state.session_id;
  }
  if (run.env_session_id) out.environment_builder = run.env_session_id;
  if (run.artist_session_id) out.artist = run.artist_session_id;
  const rounds = listRounds(run.id).filter((r) => r.session_id);
  if (rounds.length) out.fix_desk = rounds[rounds.length - 1].session_id!;
  const fr = findingsReviewerSid(run);
  if (fr) out.findings_reviewer = fr;
  return out;
}

/// The run's findings reviewer session (the newest registered one), or null.
export function findingsReviewerSid(run: Run): string | null {
  let sid: string | null = null;
  try {
    for (const { key, value } of storeList(SESSION_INDEX)) {
      if (value && value.run_id === run.id && value.role === "findings_reviewer") sid = key;
    }
  } catch (_e) {
    return null;
  }
  return sid;
}

// ── Callers ─────────────────────────────────────────────────────────────────

const ORCHESTRATOR_REFUSED =
  "the orchestrator orchestrates, it does not decide: it may read threads (sbr_thread_get) but never opens, " +
  "posts in, votes on or rules a thread";

function threadCaller(a: Record<string, any>, context: any, action: string): { run: Run; sid: string; role: string } {
  const { sid, entry } = callerOf(context);
  if (!entry) {
    throw new Error(`only a storyboarding run's own sessions can ${action}; this session is not one of them`);
  }
  if (entry.role === "guide" && !action.startsWith("read")) throw new Error("the storyboard guide takes no part in the run's discussions; report what the owner saw with sbr_owner_finding");
  const named = str(a.run_id);
  if (named && named !== entry.run_id) {
    throw new Error(`this session belongs to run ${entry.run_id} and cannot ${action} on run ${named}`);
  }
  const first = requireRun(entry.run_id);
  tick(first);
  return { run: requireRun(first.id), sid, role: entry.role as string };
}
/// An accepted thread call is progress for a helper session (environment
/// builder, findings reviewer), so the watchdog does not call its turn silent.
function noteProgress(sid: string, role: string): void {
  if (role === "environment_builder" || role === "findings_reviewer") clearSessionIdle(sid);
}

function refuseOrchestrator(role: string, action: string): void {
  if (role === "orchestrator") throw new Error(`the orchestrator cannot ${action}: ${ORCHESTRATOR_REFUSED}`);
}

function refuseClosedRun(run: Run, action: string): void {
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; cannot ${action}`);
  }
}

// ── Messages ────────────────────────────────────────────────────────────────

function send(sid: string | null, text: string): boolean {
  if (!sid) return false;
  try {
    orchestrateSend(sid, text);
    return true;
  } catch (_e) {
    return false;
  }
}

/// A value as text with its keys in order: core hands stored documents back
/// with their keys sorted, so the same camera must not compare as another one.
export function canonical(v: unknown): string {
  return (
    JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x)) ?? "undefined"
  );
}

/// A thread event on the run room's finding channels (docs/WRITER.md, Run
/// Chat Room): the threads are the change debates, the channels the record
/// of everything said about a finding. A pane-only thread posts on general.
function mirror(run: Run, t: Thread, text: string): void {
  const ids = t.ledger_ids.length ? t.ledger_ids : ["general"];
  for (const id of ids) roomSystemPost(run, id, clip(`Issue thread ${t.id}: ${text}`, 600));
}

const ENV_SECTIONS = ["rooms", "walls", "doors", "items", "characters", "positions", "cameras", "setStates", "required"] as const;

/// Does the committed model (or look timeline) contain the decided patch?
/// Applying the patch again to the commit must change nothing; null when it
/// does, else what differs.
export function commitMismatch(run: Run, p: ThreadProposal, kind: "env" | "look"): string | null {
  if (kind === "look") {
    const ch = str(p.patch.character);
    const raw = (isObj(p.patch.state) ? p.patch.state : {}) as Record<string, unknown>;
    const states = getLooks(run.id)?.committed?.[ch] ?? [];
    const st = states.find((s) => s.from_pane === raw.from_pane) as Record<string, unknown> | undefined;
    if (!st) return `the committed look timeline has no ${ch} state from pane ${String(raw.from_pane)}`;
    const norm = (v: unknown) => (typeof v === "string" ? v.trim() : (v ?? null));
    const bad = Object.keys(raw).filter((k) => canonical(norm(st[k])) !== canonical(norm(raw[k])));
    return bad.length ? `look ${ch} from pane ${String(raw.from_pane)}: ${bad.join(", ")} differ from the decision` : null;
  }
  const committed = Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null;
  if (!committed) return "no environment revision is committed";
  let again: EnvModel;
  try {
    again = applyEnvPatch(committed, p.patch, { paneCount: paneCountOf(run), fields: ENV_PATCH_FIELDS }).model;
  } catch (e) {
    return `the decided patch does not apply to the commit: ${errMsg(e)}`;
  }
  const diff = ENV_SECTIONS.filter((k) => canonical((committed as any)[k]) !== canonical((again as any)[k]));
  if (!diff.length) return null;
  return `the committed model still differs from the decision in ${diff.join(", ")} (${envLines(committed, again, p.patch).join("; ")})`;
}
function linkedLines(run: Run, t: Thread): string[] {
  const ledger = ledgerLiteMap(run.id);
  const panes = getPanes(run.id, run.sb_rev);
  const out = t.ledger_ids.map((id) => {
    const e = ledger[id];
    return e ? `- ${id} (pane ${e.pane}, ${e.role}, ${e.severity}, ${e.status}): ${e.message}` : `- ${id}`;
  });
  if (t.pane !== null) out.push(`- pane ${t.pane}${panes[t.pane] ? ` (${panes[t.pane].label})` : ""}`);
  return out;
}

const HOW_TO_POST = [
  "How: read the thread with sbr_thread_get({ thread_id }); LOOK at the panes (sbr_pane_image) and the",
  "environment (sbr_env_get) or looks (sbr_look_get), then post with sbr_thread_post({ thread_id, stance, text,",
  "evidence, proposal?, proposal_id? }): stance \"propose\" with a concrete proposal, \"agree\" or \"object\" with",
  "a proposal_id. Argue on evidence only (what a pane, the manuscript, a reference or the model shows).",
  `Post once per round. It is decided when every active participant agrees on ONE proposal; after`,
  `${THREAD_ROUND_CAP} rounds still split the findings reviewer rules. A participant that ends a turn owing a`,
  "post is nudged once, then dropped from the vote. Never apply the change yourself: the plugin routes it.",
];

function inviteMessage(run: Run, t: Thread, role: string): string {
  return [
    `Storyboarding run ${run.id}: the ${roleName(t.opened_by.role).toLowerCase()} opened issue thread ${t.id} ` +
      `(${t.topic}) and invites you, the ${roleName(role).toLowerCase()}, to settle it.`,
    `Question: ${t.question}`,
    "Linked:",
    ...linkedLines(run, t),
    `Participants: ${t.participants.map((p) => roleName(p.role)).join(", ")}.`,
    ...HOW_TO_POST,
  ].join("\n");
}

function postLine(t: Thread, p: ThreadPost): string {
  const prop = p.proposal_id ? t.proposals.find((x) => x.id === p.proposal_id) : null;
  return (
    `${roleName(p.role)} ${p.stance}${p.proposal_id ? ` ${p.proposal_id}` : ""}: ${p.text}` +
    (p.stance === "propose" && prop ? ` [${prop.lines.join("; ")}]` : "")
  );
}

function threadText(t: Thread): string[] {
  return [
    `Question: ${t.question}`,
    ...t.proposals.map((p) => `Proposal ${p.id} (${p.kind}, by ${roleName(p.by_role)}): ${p.lines.join("; ")}`),
    ...t.posts.map((p) => `- r${p.round} ${postLine(t, p)} | evidence: ${p.evidence}`),
  ];
}

// ── Proposals ───────────────────────────────────────────────────────────────

/// The environment model a proposal is checked against: the draft when there
/// is one, else the last committed revision.
function baseModel(run: Run): EnvModel | null {
  return getEnv(run.id, draftRev(run)) ?? (Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null);
}

const ROW_KINDS: Record<string, "rooms" | "doors" | "items" | "characters" | "setStates" | "required"> = {
  rooms: "rooms",
  doors: "doors",
  items: "items",
  characters: "characters",
  set_states: "setStates",
  required: "required",
};

/// Every id the patch names must already be in the model: a thread settles a
/// disagreement about what is there, it does not invent new entries.
function assertKnownIds(model: EnvModel, patch: Record<string, any>, where: string): void {
  const known = (kind: string): Set<string> =>
    kind === "walls" ? new Set(model.walls.map((w) => w.id)) : new Set((model as any)[ROW_KINDS[kind]].map((e: any) => e.id));
  for (const kind of [...Object.keys(ROW_KINDS), "walls"]) {
    const rows = patch[kind];
    if (!Array.isArray(rows)) continue;
    const ids = known(kind);
    rows.forEach((r: any, i: number) => {
      const id = isObj(r) ? str(r.id) : "";
      if (!ids.has(id)) {
        throw new Error(
          `${where}.${kind}[${i}].id '${id}' is not in the environment model; a proposal changes what is there ` +
            `(${kind}: ${[...ids].slice(0, 20).join(", ") || "none"})`,
        );
      }
    });
  }
  if (isObj(patch.remove)) {
    for (const [kind, ids] of Object.entries(patch.remove)) {
      if (!Array.isArray(ids) || !(kind in ROW_KINDS || kind === "walls")) continue;
      const have = known(kind);
      ids.forEach((id: unknown, i: number) => {
        if (!have.has(str(id))) throw new Error(`${where}.remove.${kind}[${i}] '${str(id)}' is not in the environment model`);
      });
    }
  }
  const chars = new Set(model.characters.map((c) => c.id));
  if (isObj(patch.positions)) {
    for (const [pane, cast] of Object.entries(patch.positions)) {
      if (!isObj(cast)) continue;
      for (const id of Object.keys(cast)) {
        if (!chars.has(id)) {
          throw new Error(
            `${where}.positions[${pane}] names character '${id}', which is not in the environment model ` +
              `(characters: ${[...chars].slice(0, 20).join(", ") || "none"})`,
          );
        }
      }
    }
  }
}

function fmt(v: unknown): string {
  if (typeof v === "number") return String(Math.round(v * 1000) / 1000);
  if (typeof v === "string") return `'${v}'`;
  return JSON.stringify(v);
}

function fieldDiff(before: Record<string, any> | undefined, after: Record<string, any>, skip: string[] = []): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(after)) {
    if (skip.includes(k)) continue;
    const old = before?.[k];
    if (JSON.stringify(old) !== JSON.stringify(v)) parts.push(`${k} ${old === undefined ? "—" : fmt(old)} → ${fmt(v)}`);
  }
  return parts.join(", ") || "no change";
}

/// A readable diff of an env patch against the model: one line per entry.
function envLines(base: EnvModel, next: EnvModel, patch: Record<string, any>): string[] {
  const lines: string[] = [];
  for (const [kind, key] of Object.entries(ROW_KINDS)) {
    const rows = patch[kind];
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const id = str(r?.id);
      const before = (base as any)[key].find((e: any) => e.id === id);
      const after = (next as any)[key].find((e: any) => e.id === id);
      if (after) lines.push(`${kind} ${id}: ${fieldDiff(before, after, ["id"])}`);
    }
  }
  if (Array.isArray(patch.walls)) lines.push(`walls ${[...new Set(patch.walls.map((w: any) => str(w?.id)))].join(", ")}: segments replaced`);
  for (const [pane, cast] of Object.entries(isObj(patch.positions) ? patch.positions : {})) {
    for (const id of Object.keys(cast as object)) {
      lines.push(`pane ${pane} · ${id}: ${fieldDiff(base.positions[pane]?.[id], next.positions[pane][id])}`);
    }
  }
  for (const pane of Object.keys(isObj(patch.cameras) ? patch.cameras : {})) {
    lines.push(`pane ${pane} camera: ${fieldDiff(base.cameras[pane] as any, next.cameras[pane] as any)}`);
  }
  if (isObj(patch.remove)) {
    for (const [kind, ids] of Object.entries(patch.remove)) if (Array.isArray(ids) && ids.length) lines.push(`remove ${kind} ${ids.join(", ")}`);
  }
  return lines.length ? lines : ["no change"];
}

/// Check an env patch exactly as sbr_env_upsert would (with unknown ids
/// refused) and describe it.
function envProposal(run: Run, patch: Record<string, any>, where: string, allowNewItem = false): Omit<ThreadProposal, "id" | "kind" | "by_role" | "by_session" | "at"> {
  const base = baseModel(run);
  if (!base) throw new Error("there is no environment model yet (no draft, nothing committed), so an environment change cannot be proposed");
  onlyKeys(patch, ENV_PATCH_FIELDS as unknown as string[], where);
  if (!Object.keys(patch).length) throw new Error(`${where} is empty: name the change`);
  if (allowNewItem) {
    const { items, ...rest } = patch;
    assertKnownIds(base, rest, where);
  } else {
    assertKnownIds(base, patch, where);
  }
  let applied;
  try {
    applied = applyEnvPatch(base, patch, { paneCount: paneCountOf(run), fields: ENV_PATCH_FIELDS });
  } catch (e) {
    throw new Error(`${where}: ${errMsg(e)}`);
  }
  return {
    patch,
    lines: envLines(base, applied.model, patch),
    panes: applied.panes,
    items: [...(applied.touched.items ?? []), ...(applied.touched.removed_items ?? [])],
    set_states: [...(applied.touched.set_states ?? []), ...(applied.touched.removed_set_states ?? [])],
  };
}

const CAMERA_FIELDS = ["x", "y", "z", "yawDeg", "pitchDeg", "fovDeg", "aspect"];

/// Validate a proposal object and turn it into what is sent and shown.
export function parseProposal(run: Run, raw: unknown, ledgerIds: string[]): Omit<ThreadProposal, "id" | "by_role" | "by_session" | "at"> {
  if (!isObj(raw)) throw new Error("proposal must be an object with a kind: env, placement, object, camera, look or art");
  const kind = reqEnum(raw, "kind", PROPOSAL_KINDS, "proposal");
  const paneMax = Math.max(0, paneCountOf(run) - 1);
  if (kind === "env") {
    onlyKeys(raw, ["kind", "patch"], "proposal");
    if (!isObj(raw.patch)) throw new Error("proposal.patch must be an object of sbr_env_upsert fields (rooms, items, positions, cameras, …)");
    return { kind, ...envProposal(run, raw.patch, "proposal.patch") };
  }
  if (kind === "placement") {
    onlyKeys(raw, ["kind", "pane", "character", "x", "y", "facingDeg", "z", "posture"], "proposal");
    const pane = intArg(raw, "pane", 0, paneMax, "proposal");
    if (pane === null) throw new Error("proposal.pane is required");
    const character = reqString(raw, "character", LIMITS.envId, "proposal");
    const pos: Record<string, unknown> = {};
    for (const k of ["x", "y", "facingDeg", "z", "posture"]) if (raw[k] !== undefined) pos[k] = raw[k];
    if (!Object.keys(pos).length) throw new Error("proposal needs at least one of x, y, facingDeg, z, posture");
    const out = envProposal(run, { positions: { [String(pane)]: { [character]: pos } } }, "proposal");
    return { kind, ...out };
  }
  if (kind === "object") {
    const { kind: _k, item, ...fields } = raw;
    const id = str(item);
    if (!id) throw new Error("proposal.item is required: the environment item id");
    const out = envProposal(run, { items: [{ id, ...fields }] }, "proposal", true);
    return { kind, ...out };
  }
  if (kind === "camera") {
    onlyKeys(raw, ["kind", "pane", ...CAMERA_FIELDS], "proposal");
    const pane = intArg(raw, "pane", 0, paneMax, "proposal");
    if (pane === null) throw new Error("proposal.pane is required");
    const cam: Record<string, unknown> = {};
    for (const k of CAMERA_FIELDS) if (raw[k] !== undefined) cam[k] = raw[k];
    if (!Object.keys(cam).length) throw new Error(`proposal needs at least one camera field: ${CAMERA_FIELDS.join(", ")}`);
    return { kind, ...envProposal(run, { cameras: { [String(pane)]: cam } }, "proposal") };
  }
  if (kind === "look") {
    onlyKeys(raw, ["kind", "character", "state"], "proposal");
    const character = reqString(raw, "character", LIMITS.envId, "proposal");
    const doc = getLooks(run.id);
    const env = baseModel(run);
    const knownChars = new Set([...Object.keys(doc?.draft ?? {}), ...(env?.characters ?? []).map((c) => c.id)]);
    if (!knownChars.has(character)) {
      throw new Error(`proposal.character '${character}' has no look timeline and is not in the environment model (${[...knownChars].join(", ") || "none"})`);
    }
    if (!isObj(raw.state) || !str(raw.state.cite)) {
      throw new Error(
        "proposal.state.cite is required: a look change must cite the manuscript line, character span or quote " +
          "that CAUSES it (as in the look timeline)",
      );
    }
    const states = doc?.draft[character] ?? [];
    const prev = states.find((s) => s.from_pane === raw.state.from_pane) ?? null;
    const state: LookState = parseLookState(raw.state, lookPaneCount(run), "proposal.state", prev);
    const diff = fieldDiff(prev ?? undefined, state as any, ["from_pane"]);
    return {
      kind,
      patch: { character, state: raw.state },
      lines: [`look ${character} from pane ${state.from_pane}${prev ? "" : " (new state)"}: ${diff}`],
      panes: [state.from_pane],
      items: [],
      set_states: [],
    };
  }
  // art
  onlyKeys(raw, ["kind", "ledger_ids", "text"], "proposal");
  const ids = idList(raw, "ledger_ids", 40, 40, "proposal");
  const use = ids.length ? ids : ledgerIds;
  if (!use.length) throw new Error("proposal.ledger_ids is required: the ledger entries the art fix addresses");
  const ledger = ledgerLiteMap(run.id);
  for (const id of use) if (!ledger[id]) throw new Error(`proposal.ledger_ids names '${id}', which is not in run ${run.id}'s ledger`);
  const text = reqString(raw, "text", LIMITS.fix, "proposal");
  return {
    kind,
    patch: { ledger_ids: use, text },
    lines: [`art ${use.join(", ")}: ${text}`],
    panes: [...new Set(use.map((id) => ledger[id].pane))],
    items: [],
    set_states: [],
  };
}

// ── The vote ────────────────────────────────────────────────────────────────

function activeOf(t: Thread): ThreadParticipant[] {
  return t.participants.filter((p) => p.active);
}

function participantOf(t: Thread, sid: string): ThreadParticipant | null {
  return t.participants.find((p) => p.session_id === sid) ?? null;
}

/// The proposal every active participant's latest stance agrees with (or
/// proposed), or null.
export function consensus(t: Thread): string | null {
  const act = activeOf(t);
  if (act.length < 2) return null;
  let pid: string | null = null;
  for (const p of act) {
    const last = [...t.posts].reverse().find((x) => x.session_id === p.session_id && x.proposal_id);
    if (!last || last.stance === "object") return null;
    if (pid && pid !== last.proposal_id) return null;
    pid = last.proposal_id;
  }
  return pid;
}

/// After a post or a drop: decided, round over, or on to the ruling.
function evaluate(run: Run, t: Thread): void {
  if (t.status !== "open" || t.ruling_requested) return;
  if (activeOf(t).length < 2) {
    escalate(run, t, "fewer than two active participants are left");
    return;
  }
  const pid = consensus(t);
  if (pid) {
    decide(run, t, pid, "consensus", "every active participant agrees");
    return;
  }
  const act = activeOf(t);
  if (act.every((p) => t.round_posted.includes(p.session_id))) {
    if (t.round >= THREAD_ROUND_CAP) {
      escalate(run, t, `still split after ${THREAD_ROUND_CAP} rounds`);
      return;
    }
    t.round += 1;
    t.round_posted = [];
    for (const p of act) {
      send(
        p.session_id,
        `Storyboarding run ${run.id}: issue thread ${t.id} round ${t.round} of ${THREAD_ROUND_CAP} begins; still split. ` +
          `Latest: ${act.map((x) => latestStance(t, x)).join(" | ")}. Post your stance for this round with ` +
          `sbr_thread_post({ thread_id: "${t.id}", … }) on evidence.`,
      );
    }
  }
}

function latestStance(t: Thread, p: ThreadParticipant): string {
  const last = [...t.posts].reverse().find((x) => x.session_id === p.session_id);
  return `${roleName(p.role)}: ${last ? `${last.stance}${last.proposal_id ? ` ${last.proposal_id}` : ""}` : "no post yet"}`;
}

/// Split at the cap, or too few left: the findings reviewer rules, unless it
/// is a participant itself or there is none — then the owner decides.
function escalate(run: Run, t: Thread, why: string): void {
  const fr = findingsReviewerSid(run);
  const isParticipant = !!fr && t.participants.some((p) => p.session_id === fr || p.role === "findings_reviewer");
  if (!fr || isParticipant) {
    toOwner(run, t, `${why}; ${fr ? "the findings reviewer is a participant" : "there is no findings reviewer"}, so ${decider(run)} decides`);
    return;
  }
  t.ruling_requested = { why, session_id: fr, at: nowIso() };
  t.notes.push(`To the findings reviewer to rule: ${why}`);
  appendActivity(run.id, `Issue thread ${t.id}: ${why}; the findings reviewer rules`, "info");
  const asked = send(
    fr,
    [
      `Storyboarding run ${run.id}: issue thread ${t.id} (${t.topic}) is ${why}. You RULE on the evidence alone.`,
      ...threadText(t),
      "Linked:",
      ...linkedLines(run, t),
      `Rule with sbr_thread_rule({ thread_id: "${t.id}", proposal_id, reason }) — the proposal the evidence supports,`,
      `or proposal_id null when only ${decider(run)} can decide. LOOK at the panes first (sbr_pane_image).`,
    ].join("\n"),
  );
  if (!asked && isAutonomous(run)) toOwner(run, t, `${why}; the findings reviewer cannot be reached`);
}

/// The owner decides: the linked ledger entries become needs-decision.
function toOwner(run: Run, t: Thread, why: string): void {
  t.status = "owner";
  t.ruling_requested = null;
  t.owner_reason = why;
  t.notes.push(`To ${decider(run)}: ${why}`);
  const ledger = ledgerLiteMap(run.id);
  for (const id of t.ledger_ids) {
    const e = ledger[id];
    if (!e || e.status === "waived" || e.status === "needs-decision") continue;
    try {
      // An escalation through the agreement gate: still unresolved.
      requestLedgerStatus(
        requireRun(run.id),
        id,
        "needs-decision",
        { kind: "plugin", role: "thread", via: `issue thread ${t.id}` },
        clip(`issue thread ${t.id}: ${why}`, LIMITS.note),
      );
    } catch (_e) {
      // the thread note is the record
    }
  }
  appendActivity(run.id, clip(`Issue thread ${t.id} goes to ${decider(run)}: ${why}`, 200), "info");
  for (const p of t.participants) {
    if (p.active) send(p.session_id, `Storyboarding run ${run.id}: issue thread ${t.id} goes to ${decider(run)} (${why}). Stop posting in it.`);
  }
}

function decide(run: Run, t: Thread, pid: string, by: "consensus" | "findings_reviewer" | "owner" | "arbiter", why: string): void {
  t.status = by === "findings_reviewer" ? "ruled" : "decided";
  t.decided_proposal_id = pid;
  t.decided_by = by;
  t.ruling_requested = null;
  const p = t.proposals.find((x) => x.id === pid)!;
  t.notes.push(`${by === "consensus" ? "Decided" : by === "owner" ? "Owner decided" : by === "arbiter" ? "The arbiter decided" : "Ruled"}: ${pid} (${why})`);
  appendActivity(run.id, clip(`Issue thread ${t.id} ${t.status}: ${pid} — ${p.lines.join("; ")}`, 200), "info");
  for (const x of t.participants) {
    if (x.active) send(x.session_id, `Storyboarding run ${run.id}: issue thread ${t.id} is ${t.status} on ${pid} (${p.lines.join("; ")}). The plugin applies it; stop posting in it.`);
  }
  mirror(
    run,
    t,
    `${t.status} on ${pid} (${p.lines.join("; ")}). This decides the CHANGE, not the finding: the linked entries stay ` +
      `unresolved until their originating reviewer agrees (or ${decider(run)} decides).`,
  );
  applyDecision(requireRun(run.id), t, p);
}

// ── Applying the outcome ────────────────────────────────────────────────────

function applyMessage(run: Run, t: Thread, p: ThreadProposal): string {
  const look = p.kind === "look";
  const upsert = look
    ? `sbr_look_upsert(${JSON.stringify({ run_id: run.id, ...p.patch })})`
    : `sbr_env_upsert(${JSON.stringify({ run_id: run.id, ...p.patch, note: `issue thread ${t.id}` })})`;
  const commit = look
    ? `sbr_look_commit({ run_id: "${run.id}" })`
    : `sbr_env_commit({ run_id: "${run.id}", summary: "issue thread ${t.id}: ${p.lines.join("; ").replace(/"/g, "'").slice(0, 200)}" })`;
  return [
    `Storyboarding run ${run.id}: issue thread ${t.id} (${t.topic}) was ${t.status} on ${p.id}. Apply EXACTLY this`,
    `change, nothing else: ${p.lines.join("; ")}`,
    `1. ${upsert}`,
    `2. ${commit}`,
    "The plugin then records ONE change citing the thread and its ledger entries, and the change review",
    "re-checks the panes. Do not call sbr_submit_change; do not change anything else.",
  ].join("\n");
}

function applyDecision(run: Run, t: Thread, p: ThreadProposal): void {
  try {
    if (p.kind === "art") {
      applyArt(run, t, p);
      return;
    }
    const sid = run.env_session_id ?? null;
    t.apply = { kind: p.kind === "look" ? "look" : "env", to: sid, sent_at: nowIso(), change_id: null, note: "" };
    if (!send(sid, applyMessage(run, t, p))) {
      t.apply.note = "no environment builder session could be messaged";
      t.notes.push("No environment builder to apply it: the orchestrator is asked to spawn one");
      send(
        run.session_id,
        `Storyboarding run ${run.id}: issue thread ${t.id} is decided but there is no environment builder to apply it. ` +
          `Spawn one with exactly this prompt: "Call sbr_thread_get({ thread_id: \\"${t.id}\\" }) and apply its ` +
          "decided change exactly as its `apply` says.\" Add nothing; do not judge the thread.",
      );
    }
  } catch (e) {
    t.notes.push(`Could not route the decision: ${errMsg(e)}`);
    appendActivity(run.id, `Issue thread ${t.id} could not be applied: ${errMsg(e)}`, "failed");
  }
}

function applyArt(run: Run, t: Thread, p: ThreadProposal): void {
  const ids = p.patch.ledger_ids as string[];
  const text = p.patch.text as string;
  // In extra fix rounds the decided text goes on the pane's own ticket, which
  // is painted from a guide, judged against it and counted (rounds.ts); a
  // redraw of its own would be none of that, and would pass a trial's limit.
  if (runMode(run) === "write" && !extended(run)) {
    const ledger = ledgerLiteMap(run.id);
    const open = ids.filter((id) => ledger[id]?.status === "open");
    t.apply = { kind: "redraw", to: run.artist_session_id ?? null, sent_at: nowIso(), change_id: null, note: "" };
    if (!open.length) {
      t.apply.note = "none of the linked entries is open, so nothing was redrawn";
      t.notes.push(t.apply.note);
      return;
    }
    try {
      redrawLedger(run, open, undefined, `issue thread ${t.id}`, { thread_id: t.id, text });
    } catch (e) {
      t.apply.note = `the redraw could not start: ${errMsg(e)}`;
      t.notes.push(t.apply.note);
      appendActivity(run.id, `Issue thread ${t.id}: ${t.apply.note}`, "failed");
    }
    return;
  }
  // Review mode: the fix desk paints the decided text instead of the asks'
  // own fix — on the tickets not proposed yet, and on any built later
  // (decidedArtFix, read by buildTickets).
  const touched: string[] = [];
  for (const round of listRounds(run.id)) {
    let changed = false;
    for (const ticket of round.tickets) {
      if (ticket.status !== "queued" && ticket.status !== "briefed") continue;
      for (const ask of ticket.asks) {
        if (!ids.includes(ask.ledger_id)) continue;
        ask.fix = text;
        changed = true;
        touched.push(ticket.id);
      }
      if (changed && round.current === ticket.id && round.session_id && round.status === "working") {
        send(round.session_id, `The fix for ${ticket.id} was decided in issue thread ${t.id}; this brief replaces the last one.\n${ticketBrief(run, ticket)}`);
      }
    }
    if (changed) putRound(round);
  }
  t.apply = {
    kind: "fix_desk",
    to: null,
    sent_at: nowIso(),
    change_id: null,
    note: touched.length ? `fix desk tickets ${[...new Set(touched)].join(", ")} carry the decided text` : "the fix desk paints the decided text when it reaches these entries",
  };
  t.status = "applied";
  t.notes.push(t.apply.note);
  appendActivity(run.id, clip(`Issue thread ${t.id} applied: ${t.apply.note}`, 200), "info");
}

/// The decided art text for a ledger entry (review mode): the fix desk's ask
/// carries it instead of the reviewer's fix.
export function decidedArtFix(runId: string, ledgerId: string): string | null {
  let out: string | null = null;
  for (const t of listThreads(runId)) {
    if (!t.decided_proposal_id) continue;
    const p = t.proposals.find((x) => x.id === t.decided_proposal_id);
    if (p?.kind === "art" && (p.patch.ledger_ids as string[]).includes(ledgerId)) out = p.patch.text as string;
  }
  return out;
}

/// `sbr_env_commit` / `sbr_look_commit` succeeded: every decided thread
/// waiting for that commit records ONE change citing it and its ledger ids.
/// `summary` is the commit's own; `quiet` looks again without a commit
/// (`settleCommitted`): it records what is there and refuses nothing.
export function threadsAfterCommit(runId: string, kind: "env" | "look", opts: { summary?: string; quiet?: boolean } = {}): { thread_id: string; change_id: string | null; refused?: string }[] {
  const out: { thread_id: string; change_id: string | null; refused?: string }[] = [];
  // Recording a change ticks the run, which may look again (settleCommitted).
  if (recording) return out;
  recording = true;
  try {
    return recordCommitted(runId, kind, opts, out);
  } finally {
    recording = false;
  }
}

let recording = false;

/// Decided changes that are in the committed model already but were never
/// recorded (before 1.11.1 a stored camera compared as different from the same
/// camera): recorded now. True when there was one.
export function settleCommitted(runId: string): boolean {
  const waiting = threadsAwaitingCommit(runId);
  let n = 0;
  for (const kind of ["env", "look"] as const) if (waiting.some((t) => t.apply!.kind === kind)) n += threadsAfterCommit(runId, kind, { quiet: true }).length;
  return n > 0;
}

function recordCommitted(
  runId: string,
  kind: "env" | "look",
  opts: { summary?: string; quiet?: boolean },
  out: { thread_id: string; change_id: string | null; refused?: string }[],
): { thread_id: string; change_id: string | null; refused?: string }[] {
  const named = new Set([...(opts.summary ?? "").matchAll(/\bissue thread (T-\d+)\b/gi)].map((m) => m[1].toUpperCase()));
  for (const t of listThreads(runId)) {
    if ((t.status !== "decided" && t.status !== "ruled") || t.apply?.kind !== kind || t.apply.change_id) continue;
    const run = requireRun(runId);
    const p = t.proposals.find((x) => x.id === t.decided_proposal_id)!;
    const ledger = ledgerLiteMap(runId);
    const ids = t.ledger_ids.filter((id) => ledger[id]);
    const paneCount = Number(run.pane_count) || 0;
    const panes = [...new Set([...p.panes, ...(t.pane !== null ? [t.pane] : []), ...ids.map((id) => ledger[id].pane)])]
      .filter((i) => i < paneCount)
      .sort((a, b) => a - b);
    // The builder's commit must actually contain the decided patch: a commit
    // that does not is refused as the thread's change (and said on the
    // finding channels), so a decision is never recorded as applied when it
    // was not.
    const mismatch = commitMismatch(run, p, kind);
    // Not this thread's commit: the builder applies one decision at a time,
    // and says which in the summary. The others go on waiting.
    if (mismatch && (opts.quiet || (named.size && !named.has(t.id)))) continue;
    if (mismatch) {
      const note = `the commit does not contain the decided change: ${mismatch}`;
      if (t.apply.note !== note) {
        t.apply.note = note;
        t.notes.push(`Commit refused as the thread's change: ${mismatch}`);
        mirror(run, t, `the environment builder's commit was NOT recorded as this thread's change: ${mismatch}. Apply exactly: ${p.lines.join("; ")}`);
        appendActivity(runId, clip(`Issue thread ${t.id}: ${note}`, 200), "failed");
        send(run.env_session_id ?? null, `Storyboarding run ${run.id}: your commit does not contain the decided change of issue thread ${t.id} (${mismatch}), so no change was recorded.\n${applyMessage(run, t, p)}`);
      }
      putThread(t);
      out.push({ thread_id: t.id, change_id: null, refused: mismatch });
      continue;
    }
    let changeId: string | null = null;
    try {
      if (paneCount > 0) {
        const change = submitChange(
          run,
          {
            summary: clip(`Issue thread ${t.id} (${t.topic}): ${p.lines.join("; ")}`, LIMITS.summary),
            panes,
            env_touched: kind === "env",
            items: p.items,
            set_states: p.set_states,
            ledger_ids: ids,
            thread_id: t.id,
          },
          `issue thread ${t.id}`,
        );
        changeId = change.change.id;
        t.apply.note = `change ${changeId} recorded`;
      } else {
        t.apply.note = "applied before any pane was registered: no change review";
      }
    } catch (e) {
      t.apply.note = `applied, but the change could not be recorded: ${errMsg(e)}`;
    }
    t.apply.change_id = changeId;
    t.status = "applied";
    t.notes.push(t.apply.note);
    putThread(t);
    appendActivity(runId, clip(`Issue thread ${t.id} applied: ${t.apply.note}`, 200), "info");
    out.push({ thread_id: t.id, change_id: changeId });
  }
  return out;
}

/// A redraw carrying a thread's decided text recorded its change.
export function markThreadApplied(runId: string, threadId: string, changeId: string): void {
  const t = getThread(runId, threadId);
  if (!t) return;
  t.status = "applied";
  if (t.apply) {
    t.apply.change_id = changeId;
    t.apply.note = `redrawn; change ${changeId} recorded`;
  }
  t.notes.push(`Redrawn; change ${changeId} recorded`);
  putThread(t);
}

// ── The tools ───────────────────────────────────────────────────────────────

export function toolThreadOpen(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "ledger_ids", "pane", "topic", "question", "invite"]);
  const { run, sid, role } = threadCaller(a, context, "open an issue thread");
  refuseOrchestrator(role, "open an issue thread");
  refuseClosedRun(run, "open an issue thread");
  if (role === "arbiter") throw new Error("the arbiter takes no part in a debate, so it cannot open an issue thread");
  if (run.closing) throw new Error(`run ${run.id} is closing (${run.closing.reason}): no new thread. Report what you see as a finding`);
  if (threadIds(run.id).length >= THREAD_LIMITS.perRun) throw new Error(`run ${run.id} already has ${THREAD_LIMITS.perRun} threads, the limit`);
  const topic = reqEnum(a, "topic", THREAD_TOPICS);
  const question = reqString(a, "question", THREAD_LIMITS.question);
  const ledgerIds = idList(a, "ledger_ids", 40, 40);
  const ledger = ledgerLiteMap(run.id);
  ledgerIds.forEach((id, i) => {
    if (!ledger[id]) throw new Error(`ledger_ids[${i}] '${id}' is not in run ${run.id}'s ledger; ids: ${Object.keys(ledger).slice(0, 20).join(", ") || "none"}`);
  });
  const paneCount = paneCountOf(run);
  const pane = intArg(a, "pane", 0, Math.max(0, paneCount - 1));
  if (!ledgerIds.length && pane === null) throw new Error("name what the thread is about: at least one ledger_id or a pane");
  if (!Array.isArray(a.invite) || !a.invite.length) throw new Error("invite is required: the roles that must settle it (e.g. [\"environment_builder\"])");
  const present = runRoleSessions(run);
  const invited: { role: string; sid: string }[] = [];
  (a.invite as unknown[]).forEach((v, i) => {
    const r = str(v);
    if (r === "orchestrator") throw new Error(`invite[${i}]: the orchestrator cannot be invited: ${ORCHESTRATOR_REFUSED}`);
    const s = present[r];
    if (!s) {
      throw new Error(
        `invite[${i}] '${r}' is not a role present on run ${run.id}; present: ${Object.keys(present).join(", ") || "none"}`,
      );
    }
    if (s !== sid && !invited.some((x) => x.sid === s)) invited.push({ role: r, sid: s });
  });
  if (!invited.length) throw new Error("invite names only your own session: invite at least one other role");
  const at = nowIso();
  const mk = (session_id: string, r: string): ThreadParticipant => ({
    session_id,
    role: r,
    active: true,
    posts: 0,
    posts_at_end: 0,
    silent: 0,
    dropped: null,
  });
  const t: Thread = {
    id: `T-${threadIds(run.id).length + 1}`,
    run_id: run.id,
    topic,
    question,
    ledger_ids: ledgerIds,
    pane,
    opened_by: { session_id: sid, role },
    participants: [mk(sid, role), ...invited.map((x) => mk(x.sid, x.role))],
    posts: [],
    proposals: [],
    round: 1,
    round_posted: [],
    status: "open",
    ruling_requested: null,
    decided_proposal_id: null,
    decided_by: null,
    ruling: null,
    owner_reason: null,
    apply: null,
    notes: [],
    created_at: at,
    updated_at: at,
  };
  putThread(t);
  noteProgress(sid, role);
  appendActivity(
    run.id,
    clip(`Issue thread ${t.id} (${topic}) opened by the ${roleName(role).toLowerCase()}: ${question}`, 200),
    "info",
  );
  const woken: string[] = [];
  for (const x of invited) if (send(x.sid, inviteMessage(run, t, x.role))) woken.push(x.role);
  return {
    thread_id: t.id,
    participants: t.participants.map((p) => p.role),
    invited: woken,
    next:
      `Post your own proposal now with sbr_thread_post({ thread_id: "${t.id}", stance: "propose", text, evidence, ` +
      "proposal }). The invited sessions were messaged; the debate is decided when every active participant agrees " +
      `on one proposal, else after ${THREAD_ROUND_CAP} rounds the findings reviewer rules.`,
  };
}

export function toolThreadPost(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "thread_id", "stance", "text", "evidence", "proposal", "proposal_id"]);
  const { run, sid, role } = threadCaller(a, context, "post in an issue thread");
  refuseOrchestrator(role, "post in an issue thread");
  const t = requireThread(run.id, a.thread_id);
  const me = participantOf(t, sid);
  if (!me) throw new Error(`this session is not a participant of thread ${t.id} (${t.participants.map((p) => p.role).join(", ")}); only participants post`);
  if (!me.active) throw new Error(`this session was dropped from thread ${t.id}'s vote: ${me.dropped ?? "silent"}`);
  if (t.status !== "open") throw new Error(`thread ${t.id} is ${t.status}; nothing more to post`);
  if (t.ruling_requested) throw new Error(`thread ${t.id} waits for the findings reviewer's ruling; no more posts`);
  if (t.posts.length >= THREAD_LIMITS.posts) throw new Error(`thread ${t.id} already has ${THREAD_LIMITS.posts} posts, the limit`);
  const stance = reqEnum(a, "stance", THREAD_STANCES);
  const text = reqString(a, "text", LIMITS.message);
  const evidence = reqString(a, "evidence", LIMITS.evidence);
  let proposalId: string;
  if (stance === "propose") {
    if (a.proposal_id !== undefined && a.proposal_id !== null) throw new Error("propose takes a proposal, not a proposal_id (agree or object name one)");
    if (t.proposals.length >= THREAD_LIMITS.proposals) throw new Error(`thread ${t.id} already has ${THREAD_LIMITS.proposals} proposals; agree with or object to one`);
    if (a.proposal === undefined || a.proposal === null) throw new Error("propose needs a proposal: the concrete change (kind env, placement, object, camera, look or art)");
    const parsed = parseProposal(run, a.proposal, t.ledger_ids);
    proposalId = `P${t.proposals.length + 1}`;
    t.proposals.push({ id: proposalId, by_role: role, by_session: sid, at: nowIso(), ...parsed });
  } else {
    if (a.proposal !== undefined && a.proposal !== null) throw new Error(`${stance} takes a proposal_id, not a new proposal`);
    proposalId = str(a.proposal_id);
    if (!proposalId) throw new Error(`${stance} needs a proposal_id (${t.proposals.map((p) => p.id).join(", ") || "none yet: propose one"})`);
    if (!t.proposals.some((p) => p.id === proposalId)) {
      throw new Error(`proposal_id '${proposalId}' is not a proposal of thread ${t.id}: ${t.proposals.map((p) => p.id).join(", ") || "none"}`);
    }
  }
  t.posts.push({ n: t.posts.length + 1, session_id: sid, role, stance, text, evidence, proposal_id: proposalId, round: t.round, at: nowIso() });
  mirror(run, t, postLine(t, t.posts[t.posts.length - 1]));
  me.posts += 1;
  me.silent = 0;
  if (!t.round_posted.includes(sid)) t.round_posted.push(sid);
  const post = t.posts[t.posts.length - 1];
  const round = t.round;
  evaluate(run, t);
  if (t.status === "open" && !t.ruling_requested && t.round === round) {
    // Wake the participants that still owe this round a post.
    for (const p of activeOf(t)) {
      if (p.session_id === sid || t.round_posted.includes(p.session_id)) continue;
      send(p.session_id, `Storyboarding run ${run.id}: issue thread ${t.id} round ${t.round}: ${postLine(t, post)}. Your move: sbr_thread_post({ thread_id: "${t.id}", … }).`);
    }
  }
  putThread(t);
  noteProgress(sid, role);
  return {
    thread_id: t.id,
    post: post.n,
    proposal_id: proposalId,
    round: t.round,
    status: t.status,
    decided_proposal_id: t.decided_proposal_id,
    waiting_for: t.status === "open" ? activeOf(t).filter((p) => !t.round_posted.includes(p.session_id)).map((p) => p.role) : [],
    next:
      t.status === "open"
        ? t.ruling_requested
          ? "The findings reviewer rules now. End your turn."
          : "End your turn; you are messaged when the others have posted."
        : `The thread is ${t.status}; the plugin routes the outcome. End your turn.`,
  };
}

export function toolThreadRule(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "thread_id", "proposal_id", "reason"]);
  const { run, sid, role } = threadCaller(a, context, "rule an issue thread");
  refuseOrchestrator(role, "rule an issue thread");
  if (role !== "findings_reviewer") throw new Error(`a ${role} session cannot rule a thread; only the findings reviewer rules`);
  const t = requireThread(run.id, a.thread_id);
  if (participantOf(t, sid)) throw new Error(`you are a participant of thread ${t.id}, so you cannot rule it; ${decider(run)} decides`);
  if (t.status !== "open" || !t.ruling_requested) {
    throw new Error(`thread ${t.id} is ${t.status}${t.status === "open" ? " and still debating" : ""}; only a thread sent to you for a ruling can be ruled`);
  }
  const reason = reqString(a, "reason", LIMITS.note);
  const pidRaw = a.proposal_id;
  if (pidRaw !== null && pidRaw !== undefined && typeof pidRaw !== "string") throw new Error(`proposal_id is a proposal id, or null when only ${decider(run)} can decide`);
  const pid = str(pidRaw);
  t.ruling = { by: `session:${sid}`, proposal_id: pid || null, reason, at: nowIso() };
  if (!pid) {
    toOwner(run, t, `the findings reviewer could not decide: ${reason}`);
  } else {
    if (!t.proposals.some((p) => p.id === pid)) {
      throw new Error(`proposal_id '${pid}' is not a proposal of thread ${t.id}: ${t.proposals.map((p) => p.id).join(", ")}`);
    }
    decide(run, t, pid, "findings_reviewer", reason);
  }
  putThread(t);
  noteProgress(sid, role);
  return { thread_id: t.id, status: t.status, decided_proposal_id: t.decided_proposal_id, next: "Ruled. End your turn." };
}

function threadAnswer(t: Thread): Record<string, unknown> {
  const p = t.decided_proposal_id ? t.proposals.find((x) => x.id === t.decided_proposal_id) : null;
  const run = requireRun(t.run_id);
  return {
    ...t,
    apply_instructions:
      p && (t.status === "decided" || t.status === "ruled") && p.kind !== "art" ? applyMessage(run, t, p) : null,
  };
}

export function toolThreadGet(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "thread_id"]);
  const { run } = threadCaller(a, context, "read issue threads");
  if (str(a.thread_id)) return { thread: threadAnswer(requireThread(run.id, a.thread_id)) };
  return {
    threads: listThreads(run.id).map((t) => ({
      id: t.id,
      topic: t.topic,
      question: t.question,
      status: t.status,
      round: t.round,
      participants: t.participants.map((p) => p.role),
      decided_proposal_id: t.decided_proposal_id,
    })),
  };
}

// ── The owner's decision (page) ─────────────────────────────────────────────

export function threadDecideRoute(body: any, by: string): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "thread_id", "proposal_id"]);
  const run = requireRun(reqString(a, "id", 80));
  const t = requireThread(run.id, a.thread_id);
  if (t.status !== "owner") throw new Error(`thread ${t.id} is ${t.status}; the owner decides only a thread sent to them`);
  const pid = reqString(a, "proposal_id", 40);
  if (pid === "none") {
    t.status = "closed";
    t.notes.push(`The owner (${by}) decided no change`);
    appendActivity(run.id, `Issue thread ${t.id}: the owner decided no change`, "info");
    putThread(t);
    return { thread_id: t.id, status: t.status };
  }
  if (!t.proposals.some((p) => p.id === pid)) {
    throw new Error(`proposal_id '${pid}' is not a proposal of thread ${t.id}: ${t.proposals.map((p) => p.id).join(", ") || "none"}, or "none"`);
  }
  // The owner settled what the thread sent them: its entries are open again,
  // so the decided change addresses them like any other fix.
  const ledger = ledgerLiteMap(run.id);
  for (const id of t.ledger_ids) {
    if (ledger[id]?.status !== "needs-decision") continue;
    try {
      requestLedgerStatus(requireRun(run.id), id, "open", { kind: "owner", by }, `owner decided issue thread ${t.id}: ${pid}`);
    } catch (_e) {
      // left as it is
    }
  }
  decide(requireRun(run.id), t, pid, "owner", `the owner (${by})`);
  putThread(t);
  return { thread_id: t.id, status: t.status, decided_proposal_id: pid };
}

/// The arbiter's decision on a thread sent to it (arbiter.ts): one of its
/// proposals, or no change (its findings then come to it one by one).
export function arbiterThread(run: Run, id: string, pid: string | null, sid: string, reason: string): Record<string, unknown> {
  const t = requireThread(run.id, id);
  if (t.status !== "owner") throw new Error(`thread ${t.id} is ${t.status}; there is nothing to decide`);
  if (participantOf(t, sid)) throw new Error(`you took part in thread ${t.id}, so you cannot decide it`);
  if (pid !== null && !t.proposals.some((p) => p.id === pid)) {
    throw new Error(`proposal_id '${pid}' is not a proposal of thread ${t.id}: ${t.proposals.map((p) => p.id).join(", ") || "none, so decide no-change"}`);
  }
  t.ruling = { by: `session:${sid}`, proposal_id: pid, reason, at: nowIso() };
  if (pid === null) {
    t.status = "closed";
    t.notes.push(`The arbiter decided no change: ${reason}`);
    mirror(run, t, `the arbiter decided no change: ${reason}`);
    putThread(t);
    return { thread_id: t.id, status: t.status };
  }
  const ledger = ledgerLiteMap(run.id);
  for (const lid of t.ledger_ids) {
    if (ledger[lid]?.status === "needs-decision") arbiterApply(requireRun(run.id), lid, "open", sid, `issue thread ${t.id}: ${pid} (${reason})`, null, false);
  }
  decide(requireRun(run.id), t, pid, "arbiter", reason);
  putThread(t);
  return { thread_id: t.id, status: t.status, decided_proposal_id: pid };
}

// ── The watchdog ────────────────────────────────────────────────────────────

/// `session.agent.ended` for any run session: a participant that owed the
/// current round a post and did not post in that turn is nudged once, then
/// dropped from the vote. Never throws.
export function threadsEnded(run: Run, sid: string): void {
  try {
    // A paused run's debates wait with it: nobody is nudged or dropped.
    if (!isLive(run)) return;
    for (const t of listThreads(run.id)) {
      // A findings reviewer that does not rule: after two turn ends the
      // arbiter does (an autonomous run).
      if (t.status === "open" && t.ruling_requested?.session_id === sid && isAutonomous(run)) {
        t.ruling_requested.ends = (Number(t.ruling_requested.ends) || 0) + 1;
        if (t.ruling_requested.ends >= LIMITS.idleEnds) toOwner(run, t, `${t.ruling_requested.why}; the findings reviewer did not rule`);
        else send(sid, `Storyboarding run ${run.id}: issue thread ${t.id} still waits for your ruling. Rule it now with sbr_thread_rule({ thread_id: "${t.id}", proposal_id, reason }), or proposal_id null.`);
        putThread(t);
        continue;
      }
      if (t.status !== "open" || t.ruling_requested) continue;
      const me = participantOf(t, sid);
      if (!me || !me.active) continue;
      const postedThisTurn = me.posts !== me.posts_at_end;
      me.posts_at_end = me.posts;
      if (t.round_posted.includes(sid) || postedThisTurn) {
        me.silent = 0;
        putThread(t);
        continue;
      }
      me.silent += 1;
      if (me.silent === 1) {
        appendActivity(run.id, `Issue thread ${t.id}: the ${roleName(me.role).toLowerCase()} ended a turn without posting; nudged it`, "info");
        send(
          sid,
          `Storyboarding run ${run.id}: your turn ended and issue thread ${t.id} (round ${t.round}) still needs your post. ` +
            `Post now with sbr_thread_post({ thread_id: "${t.id}", stance, text, evidence, … }); if you end another turn ` +
            "without posting you are dropped from the vote.",
        );
      } else {
        me.active = false;
        me.dropped = `silent after a nudge in round ${t.round}`;
        t.notes.push(`${roleName(me.role)} dropped from the vote: silent after a nudge (round ${t.round})`);
        appendActivity(run.id, `Issue thread ${t.id}: the ${roleName(me.role).toLowerCase()} was dropped from the vote (silent)`, "info");
        evaluate(run, t);
      }
      putThread(t);
    }
  } catch (e) {
    appendActivity(run.id, `Issue threads watchdog: ${errMsg(e)}`, "failed");
  }
}

/// The page's view: every thread of the run.
export function threadsView(run: Run): Thread[] {
  return listThreads(run.id);
}

// ── Registry and schemas ────────────────────────────────────────────────────

export const THREAD_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_thread_open: toolThreadOpen,
  sbr_thread_post: toolThreadPost,
  sbr_thread_rule: toolThreadRule,
  sbr_thread_get: toolThreadGet,
};

const INVITABLE = ["environment_builder", "findings_reviewer", "fix_desk", "artist", ...REVIEWER_ROLES];

export const THREAD_TOOL_SCHEMAS = [
  {
    name: "sbr_thread_open",
    description:
      "Open an issue thread (any run session except the orchestrator): a debate with other sessions of the run " +
      "about the environment, a character's placement, an object, a camera, a look or an art fix, until it is " +
      "decided what change should happen. Name at least one ledger id or a pane, and invite the roles present " +
      `on the run that must settle it. Decided when every active participant agrees on one proposal; after ` +
      `${THREAD_ROUND_CAP} rounds the findings reviewer rules, or the arbiter (or the owner) decides. The plugin applies the outcome.`,
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run session)." },
        ledger_ids: { type: "array", items: { type: "string" }, description: "The ledger entries the thread is about." },
        pane: { type: "integer", minimum: 0, description: "The pane index the thread is about (when no ledger id)." },
        topic: { type: "string", enum: [...THREAD_TOPICS], description: "What it is about." },
        question: { type: "string", description: `The question to settle (max ${THREAD_LIMITS.question} characters).` },
        invite: {
          type: "array",
          items: { type: "string", enum: INVITABLE },
          description: "Roles present on the run to invite (never the orchestrator).",
        },
      },
      required: ["topic", "question", "invite"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_thread_post",
    description:
      "Post in an issue thread you take part in (never the orchestrator): propose a concrete change, or agree " +
      "with / object to a proposal by proposal_id — always with evidence (what a pane, the manuscript, a reference " +
      "or the model shows). Proposals: { kind: \"env\", patch } (sbr_env_upsert fields, existing ids only), " +
      "{ kind: \"placement\", pane, character, x, y, facingDeg, z, posture }, { kind: \"object\", item, …item fields }, " +
      "{ kind: \"camera\", pane, x, y, z, yawDeg, pitchDeg, fovDeg, aspect }, { kind: \"look\", character, state } " +
      "(state.cite required), { kind: \"art\", ledger_ids, text }.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run session)." },
        thread_id: { type: "string", description: "The thread id (T-1, …)." },
        stance: { type: "string", enum: [...THREAD_STANCES], description: "propose a change, or agree / object to one." },
        text: { type: "string", description: `Your argument (max ${LIMITS.message} characters).` },
        evidence: { type: "string", description: `The evidence it rests on (max ${LIMITS.evidence} characters).` },
        proposal: { type: "object", description: "propose only: the concrete change, with its kind." },
        proposal_id: { type: "string", description: "agree / object only: the proposal (P1, …)." },
      },
      required: ["thread_id", "stance", "text", "evidence"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_thread_rule",
    description:
      "Findings reviewer only, and only for a thread sent to it (split after the round cap, or too few active " +
      "participants) that it does not take part in: rule on the evidence for one proposal, or proposal_id null " +
      "when the evidence cannot settle it (the arbiter, or the owner, decides).",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run session)." },
        thread_id: { type: "string", description: "The thread id." },
        proposal_id: { type: ["string", "null"], description: "The proposal the evidence supports, or null when it cannot settle it." },
        reason: { type: "string", description: `Why, on the evidence (max ${LIMITS.note} characters).` },
      },
      required: ["thread_id", "proposal_id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_thread_get",
    description:
      "Read the run's issue threads (any run session, the orchestrator included — it reads only, it never posts, " +
      "votes or rules): without thread_id a list, with it the whole thread with its posts, proposals (as readable " +
      "diffs), status and, once decided, how it is applied.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run session)." },
        thread_id: { type: "string", description: "One thread; omit for the list." },
      },
      additionalProperties: false,
    },
  },
];
