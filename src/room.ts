// The run chat room (docs/WRITER.md, Run Chat Room) and the originating-
// reviewer agreement gate (docs/WRITER.md, Originating-Reviewer Agreement).
//
// One persistent room per run: a `general` channel plus one channel per
// ledger entry (`SB-F010`, …). Every run session is a member except the cold
// reader; the orchestrator is the MEDIATOR (notes only: questions, summaries,
// invitations by mention — never a proposal, an agreement or a ruling).
//
//   sbr_room_post  run sessions   note | proposal | counter | evidence | agree | disagree
//   sbr_room_read  run sessions   the channel list with unread counts, or one channel
//
// THE GATE. Every path that would move a ledger entry out of `open` (or out
// of `needs-decision`) goes through `requestLedgerStatus`. It applies a status
// only when the OWNER decides (page routes), when the entry's ORIGINATOR (the
// session that filed it) asks for it itself, or when an entry escalates from
// open to needs-decision (still unresolved). Everything else — the findings
// reviewer, a change review that no longer finds it, a thread decision, the
// fix desk, a sweep — becomes a PENDING RESOLUTION on the entry's channel; the
// originator is messaged, and only its explicit `agree` applies it. Silence
// is not consent: after `LIMITS.idleEnds` turn ends without an answer, or
// when it cannot be reached at all, the entry escalates to needs-decision.
// A `disagree` from the originator DISPUTES the proposal: it stays open for
// the proposer's reply (a new proposal or a withdrawal); after
// `LIMITS.idleEnds` turn ends of the proposer or the originator without one
// — or at once when the proposer is the plugin or cannot be reached — the
// entry escalates to needs-decision ("PR-n disputed: <counter>").
//
//   room/<run>             { counts: channel key → posts, next_pr }
//   room/<run>:<key>       { posts: RoomPost[] }
//   room_seen/<run>:<who>  { seen: channel key → last read post n } (who = session id or "owner")
//
// A finding channel is NAMED by its display id (`SB-F010`, what sessions and
// the page see) but STORED under the entry's permanent uid (`le_…`), so a
// display id can never point a channel at another entry. `chanKey` maps one
// to the other through the ledger index; a migrated run's old `SB-F` channel
// documents were moved to their uid keys (migrate.ts).

import { orchestrateSend, prefetchCollection, storeList } from "./host";
import { tick, writeLedgerStatus } from "./flow";
import { PREFETCH_AT, getLedgerEntry, resolveUid } from "./records";
import { callerOf } from "./sessionTools";
import {
  SESSION_INDEX,
  appendActivity,
  clearSessionIdle,
  clip,
  getDoc,
  getLedger,
  getPanes,
  getReview,
  getSessionIndex,
  nowIso,
  putDoc,
  putLedger,
  requireRun,
} from "./store";
import {
  type EvidenceFingerprint,
  type LedgerEntry,
  type LedgerStatus,
  type Originator,
  type PendingResolution,
  type RoomPostKind,
  type Run,
  LIMITS,
  REVIEWER_ROLES,
  ROOM_LIMITS,
  ROOM_POST_KINDS,
  ROOM_PROPOSABLE,
  isLedgerSettled,
  roleName,
} from "./types";
import { argsOf, intArg, isObj, onlyKeys, optString, reqEnum, reqString, str } from "./validate";
import { errMsg } from "./verdict";

export const ROOM = "room";
export const ROOM_SEEN = "room_seen";
export const GENERAL = "general";
export const OWNER = "owner";

export interface RoomPost {
  n: number;
  channel: string;
  /// A session's kind, `decision` (the owner's) or `system` (the plugin's).
  kind: RoomPostKind | "decision" | "system";
  /// Role id, `owner`, or `plugin`.
  author_role: string;
  author_session: string | null;
  text: string;
  evidence: string;
  mentions: string[];
  /// proposal: the pending resolution it created; agree / disagree: the one
  /// it answers.
  proposal_id: string | null;
  proposed_status: LedgerStatus | null;
  fingerprint: EvidenceFingerprint;
  at: string;
}

interface RoomIndex {
  counts: Record<string, number>;
  next_pr: number;
}

const MEDIATOR =
  "the orchestrator mediates: it may post notes (questions, summaries, invitations by mention) but never proposes " +
  "a resolution, agrees, disagrees, votes or rules — only a finding's originating reviewer (by agreeing) or the owner " +
  "(on the page) resolves it";
const HIDDEN =
  "the room is shown to you after your first sbr_report, so your first look at the panes in your scope is your own " +
  "(as with the ledger). Report first, then read the room";

// ── Store ───────────────────────────────────────────────────────────────────────────
function roomIndex(runId: string): RoomIndex {
  const v = getDoc(ROOM, runId);
  return v && typeof v === "object" && isObj(v.counts) ? (v as RoomIndex) : { counts: {}, next_pr: 1 };
}

/// The store key of a channel: `general`, or its entry's uid.
export function chanKey(runId: string, channel: string): string {
  if (channel === GENERAL) return GENERAL;
  return resolveUid(runId, channel) ?? channel;
}

function countOf(idx: RoomIndex, runId: string, channel: string): number {
  return Number(idx.counts[chanKey(runId, channel)]) || 0;
}

export function channelPosts(runId: string, channel: string): RoomPost[] {
  const v = getDoc(ROOM, `${runId}:${chanKey(runId, channel)}`);
  return v && Array.isArray(v.posts) ? (v.posts as RoomPost[]) : [];
}

function seenOf(runId: string, who: string): Record<string, number> {
  const v = getDoc(ROOM_SEEN, `${runId}:${who}`);
  return v && isObj(v.seen) ? (v.seen as Record<string, number>) : {};
}

function markSeen(runId: string, who: string, channel: string, n: number): void {
  const seen = seenOf(runId, who);
  const key = chanKey(runId, channel);
  if ((Number(seen[key]) || 0) >= n) return;
  seen[key] = n;
  putDoc(ROOM_SEEN, `${runId}:${who}`, { seen });
}

/// The revisions and the pane image a post or a decision refers to.
export function evidenceOf(run: Run, pane: number | null): EvidenceFingerprint {
  const panes = pane === null ? [] : getPanes(run.id, run.sb_rev);
  return {
    sb_rev: Number(run.sb_rev) || 0,
    env_rev: Number(run.env_rev) || 0,
    looks_rev: Number(run.looks_rev) || 0,
    pane_sha: pane === null ? null : (panes[pane]?.image ?? null),
  };
}

/// Same evidence for the re-raise rule: the pane image and the environment.
export function sameEvidence(a: EvidenceFingerprint | null | undefined, b: EvidenceFingerprint): boolean {
  return !!a && a.pane_sha === b.pane_sha && a.env_rev === b.env_rev;
}

type NewPost = Omit<RoomPost, "n" | "channel" | "at" | "fingerprint" | "mentions" | "proposal_id" | "proposed_status" | "evidence"> &
  Partial<Pick<RoomPost, "mentions" | "proposal_id" | "proposed_status" | "evidence" | "fingerprint">>;

function appendPost(run: Run, channel: string, p: NewPost): RoomPost {
  const posts = channelPosts(run.id, channel);
  const system = p.kind === "system" || p.kind === "decision";
  if (posts.length >= ROOM_LIMITS.posts && !system) {
    throw new Error(`channel ${channel} already holds ${ROOM_LIMITS.posts} posts, the limit; ask the owner to decide it`);
  }
  const idx = roomIndex(run.id);
  const key = chanKey(run.id, channel);
  const n = (Number(idx.counts[key]) || 0) + 1;
  const pane = channel === GENERAL ? null : (getLedger(run.id).entries[channel]?.pane ?? null);
  const post: RoomPost = {
    n,
    channel,
    kind: p.kind,
    author_role: p.author_role,
    author_session: p.author_session,
    text: clip(p.text, ROOM_LIMITS.text),
    evidence: clip(p.evidence ?? "", ROOM_LIMITS.evidence),
    mentions: p.mentions ?? [],
    proposal_id: p.proposal_id ?? null,
    proposed_status: p.proposed_status ?? null,
    fingerprint: p.fingerprint ?? evidenceOf(run, pane),
    at: nowIso(),
  };
  const next = [...posts, post];
  putDoc(ROOM, `${run.id}:${key}`, { posts: next.length > ROOM_LIMITS.posts ? next.slice(next.length - ROOM_LIMITS.posts) : next });
  idx.counts[key] = n;
  putDoc(ROOM, run.id, idx);
  return post;
}

/// A plugin note on a channel (escalations, withdrawals, thread mirroring).
/// Never throws: the channel post is the record, not the action.
export function roomSystemPost(run: Run, channel: string, text: string): RoomPost | null {
  try {
    return appendPost(run, channel, { kind: "system", author_role: "plugin", author_session: null, text });
  } catch (_e) {
    return null;
  }
}

// ── Members, originators, visibility ────────────────────────────────────────

/// Every session of the run (session id → role); the cold reader is never a
/// member, the orchestrator always is (as mediator).
export function roomMembers(run: Run): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const { key, value } of storeList(SESSION_INDEX)) {
      if (value && value.run_id === run.id && value.role !== "cold_read") out[key] = String(value.role);
    }
  } catch (_e) {
    // the orchestrator below is still a member
  }
  if (run.session_id) out[run.session_id] = "orchestrator";
  return out;
}

/// Who filed the entry first. Entries written before 2.0.0 have no
/// `originator`: it is the role's session of the review that first found it.
export function originatorOf(run: Run, e: LedgerEntry): Originator {
  if (e.originator) return e.originator;
  const review = getReview(run.id, e.first_review);
  return { role: e.role, session_id: review?.roles[e.role]?.session_id ?? null, review_id: e.first_review };
}

/// What room content a session may not see yet: everything for the cold
/// reader; for a reviewer of a batching or running review before its first
/// sbr_report, the channels of the panes in its scope and `general`.
export function roomHidden(run: Run, sid: string): { all: boolean; panes: Set<number> } {
  const none = { all: false, panes: new Set<number>() };
  const e = getSessionIndex(sid);
  if (!e) return none;
  if (e.role === "cold_read") return { all: true, panes: new Set() };
  if (!e.review_id || !(REVIEWER_ROLES as readonly string[]).includes(e.role)) return none;
  const review = getReview(run.id, e.review_id);
  if (!review || (review.status !== "running" && review.status !== "batching")) return none;
  const st = review.roles[e.role];
  if (!st || (Number(st.reports) || 0) >= 1 || st.status === "failed" || st.status === "stopped") return none;
  return { all: false, panes: new Set(review.scope) };
}

function hiddenFor(h: { all: boolean; panes: Set<number> }, pane: number | null): boolean {
  if (h.all) return true;
  if (!h.panes.size) return false;
  return pane === null || h.panes.has(pane);
}

function send(sid: string | null, text: string): boolean {
  if (!sid) return false;
  try {
    orchestrateSend(sid, text);
    return true;
  } catch (_e) {
    return false;
  }
}

function requireChannel(run: Run, raw: unknown): string {
  const ch = str(raw);
  if (!ch) throw new Error(`channel is required: "${GENERAL}" or a ledger id (SB-F010, …)`);
  if (ch === GENERAL) return ch;
  // A display id, a uid or an old display id (alias): always answered with
  // the entry's current display id.
  const e = getLedgerEntry(run.id, ch);
  if (!e) {
    throw new Error(`channel '${ch}' is not "${GENERAL}" or a ledger id of run ${run.id}`);
  }
  return e.id;
}

function roomCaller(a: Record<string, any>, context: any, action: string): { run: Run; sid: string; role: string } {
  const { sid, entry } = callerOf(context);
  if (!entry) throw new Error(`only a storyboarding run's own sessions can ${action}; this session is not one of them`);
  if (entry.role === "cold_read") {
    throw new Error("the cold reader never reads or posts in the run room: its read must stay cold (no earlier findings, no discussion)");
  }
  const named = str(a.run_id);
  if (named && named !== entry.run_id) throw new Error(`this session belongs to run ${entry.run_id} and cannot ${action} on run ${named}`);
  const first = requireRun(entry.run_id);
  tick(first);
  return { run: requireRun(first.id), sid, role: String(entry.role) };
}

function parseMentions(run: Run, raw: unknown, channel: string): { names: string[]; sids: string[] } {
  if (raw === undefined || raw === null) return { names: [], sids: [] };
  if (!Array.isArray(raw)) throw new Error("mentions must be a list of roles, session ids, \"originator\" or \"owner\"");
  if (raw.length > ROOM_LIMITS.mentions) throw new Error(`mentions has ${raw.length} entries, over the limit of ${ROOM_LIMITS.mentions}`);
  const members = roomMembers(run);
  const names: string[] = [];
  const sids: string[] = [];
  raw.forEach((v, i) => {
    const m = str(v);
    if (!m) throw new Error(`mentions[${i}] must be a non-empty string`);
    names.push(m);
    if (m === OWNER) return;
    if (m === "originator") {
      const e = channel === GENERAL ? null : getLedger(run.id).entries[channel];
      if (!e) throw new Error(`mentions[${i}]: "originator" names the originator of a finding channel; ${channel} has none`);
      const o = originatorOf(run, e).session_id;
      if (o) sids.push(o);
      return;
    }
    if (members[m]) {
      sids.push(m);
      return;
    }
    const byRole = Object.entries(members).filter(([, r]) => r === m).map(([s]) => s);
    if (!byRole.length) {
      const roles = [...new Set(Object.values(members))];
      throw new Error(`mentions[${i}] '${m}' is not a member of run ${run.id}'s room; members: ${roles.join(", ")}, originator, owner`);
    }
    sids.push(byRole[byRole.length - 1]);
  });
  return { names, sids: [...new Set(sids)] };
}

function who(role: string): string {
  return role === OWNER ? "the owner" : role === "plugin" ? "the plugin" : `the ${roleName(role).toLowerCase()}`;
}

function readHint(run: Run, channel: string): string {
  return `Read it with sbr_room_read({ run_id: "${run.id}", channel: "${channel}" }); answer with sbr_room_post({ run_id: "${run.id}", channel: "${channel}", kind, text, … }).`;
}

/// Wake the members a post concerns: those it mentions and, on a finding
/// channel, its originator, the pending proposer and everyone who posted
/// there. Never the author, never a session the content is hidden from.
function wake(run: Run, post: RoomPost, mentioned: string[], skip: string[] = []): string[] {
  const targets = new Set<string>(mentioned);
  if (post.channel !== GENERAL) {
    const e = getLedger(run.id).entries[post.channel];
    if (e) {
      const o = originatorOf(run, e).session_id;
      if (o) targets.add(o);
      const p = e.pending_resolution?.proposer.session_id;
      if (p) targets.add(p);
      for (const x of channelPosts(run.id, post.channel)) if (x.author_session) targets.add(x.author_session);
    }
  }
  const pane = post.channel === GENERAL ? null : (getLedger(run.id).entries[post.channel]?.pane ?? null);
  const woken: string[] = [];
  for (const sid of targets) {
    if (sid === post.author_session || skip.includes(sid)) continue;
    // The orchestrator is woken only when mentioned: it mediates, it is not a party.
    if (sid === run.session_id && !mentioned.includes(sid)) continue;
    if (hiddenFor(roomHidden(run, sid), pane)) continue;
    const text =
      `Storyboarding run ${run.id}, room channel ${post.channel}: ${who(post.author_role)} posted ` +
      `${post.kind}${post.proposal_id ? ` (${post.proposal_id})` : ""}: "${post.text}". ${readHint(run, post.channel)}`;
    if (send(sid, text)) woken.push(sid);
  }
  return woken;
}

// ── The agreement gate ──────────────────────────────────────────────────────

export type Actor =
  | { kind: "owner"; by: string }
  | { kind: "session"; role: string; session_id: string; via?: string }
  | { kind: "plugin"; role: string; via: string };

export interface GateResult {
  entry: LedgerEntry;
  applied: boolean;
  pending: PendingResolution | null;
}

function actorName(a: Actor): string {
  if (a.kind === "owner") return `the owner (${a.by})`;
  if (a.kind === "plugin") return a.via;
  return `the ${roleName(a.role).toLowerCase()}`;
}

function saveEntry(runId: string, id: string, mutate: (e: LedgerEntry) => void): LedgerEntry {
  const ledger = getLedger(runId);
  const e = ledger.entries[id];
  mutate(e);
  ledger.entries[id] = e;
  putLedger(ledger);
  return e;
}

/// THE ONE GATE every ledger status change goes through (docs/WRITER.md,
/// Originating-Reviewer Agreement). Applies `status` now only for the owner,
/// for the entry's originating session itself, or for an escalation from open
/// to needs-decision; otherwise records a PENDING RESOLUTION on the entry's
/// channel and messages the originator. Waived stays the owner's (waive route).
export function requestLedgerStatus(
  run: Run,
  ref: string,
  status: LedgerStatus,
  actor: Actor,
  rationale: string,
  evidenceText = "",
): GateResult {
  // A display id, a uid or an alias names the entry; its display id is used
  // from here on.
  const entry = getLedgerEntry(run.id, ref);
  if (!entry) {
    const ids = Object.keys(getLedger(run.id).entries);
    throw new Error(`ledger_id '${ref}' is not in run ${run.id}'s ledger; ids: ${ids.slice(0, 20).join(", ") || "none"}`);
  }
  const id = entry.id;
  if (actor.kind === "session" && actor.role === "orchestrator") throw new Error(`the orchestrator cannot change ${id}: ${MEDIATOR}`);
  if (entry.status === "waived" && status !== "waived") throw new Error(`${id} was waived by the owner; only the owner can change that`);
  if (status === "waived") throw new Error("only the owner waives, and only a MINOR finding, on the Storyboards page");
  const fp = evidenceOf(run, entry.pane);
  if (actor.kind === "owner") return ownerApply(run, entry, status, actor.by, rationale, fp);
  if (status === entry.status) {
    // The same status again; from the pending proposer it withdraws its proposal.
    const p = entry.pending_resolution;
    if (p && actor.kind === "session" && p.proposer.session_id === actor.session_id) {
      const e = saveEntry(run.id, id, (x) => (x.pending_resolution = null));
      roomSystemPost(run, id, `${actorName(actor)} withdrew ${p.id} (${p.status}) and keeps ${id} ${status}.`);
      return { entry: e, applied: false, pending: null };
    }
    return { entry, applied: false, pending: p ?? null };
  }
  if (status === "needs-decision" && entry.status === "open") {
    // An escalation: still unresolved, the owner's to decide.
    const e = writeLedgerStatus(run, id, "needs-decision", actorName(actor), rationale);
    roomSystemPost(run, id, `${actorName(actor)} sent ${id} to the owner (needs-decision): ${rationale || "no reason given"}`);
    return { entry: e, applied: true, pending: e.pending_resolution ?? null };
  }
  const orig = originatorOf(run, entry);
  if (actor.kind === "session" && orig.session_id && actor.session_id === orig.session_id) {
    // The originator itself asks for it: that IS its explicit agreement.
    const e = applyAgreed(run, entry, status, actor.role, actor.session_id, rationale, fp, null);
    return { entry: e, applied: true, pending: null };
  }
  return propose(run, entry, status, actor, rationale, evidenceText, fp, orig);
}

function propose(
  run: Run,
  entry: LedgerEntry,
  status: LedgerStatus,
  actor: Exclude<Actor, { kind: "owner" }>,
  rationale: string,
  evidenceText: string,
  fp: EvidenceFingerprint,
  orig: Originator,
): GateResult {
  const idx = roomIndex(run.id);
  const pid = `PR-${Number(idx.next_pr) || 1}`;
  idx.next_pr = (Number(idx.next_pr) || 1) + 1;
  putDoc(ROOM, run.id, idx);
  const prev = entry.pending_resolution ?? null;
  const pending: PendingResolution = {
    id: pid,
    status,
    rationale: clip(rationale || "(no rationale given)", LIMITS.note),
    evidence: fp,
    proposer: {
      role: actor.role,
      session_id: actor.kind === "session" ? actor.session_id : null,
      via: actor.kind === "plugin" ? actor.via : (actor.via ?? roleName(actor.role)),
    },
    at: nowIso(),
    notified: false,
    nudges: 0,
    disputed: false,
    escalated: null,
  };
  saveEntry(run.id, entry.id, (x) => (x.pending_resolution = pending));
  if (prev) roomSystemPost(run, entry.id, `${pid} replaces the pending ${prev.id} (${prev.status}).`);
  appendPost(run, entry.id, {
    kind: "proposal",
    author_role: actor.kind === "plugin" ? "plugin" : actor.role,
    author_session: actor.kind === "session" ? actor.session_id : null,
    text: `${actorName(actor)} proposes ${status} (${pid}): ${pending.rationale}`,
    evidence: evidenceText,
    proposal_id: pid,
    proposed_status: status,
    fingerprint: fp,
  });
  appendActivity(
    run.id,
    clip(`${entry.id}: ${actorName(actor)} proposes ${status} (${pid}); waits for the originating ${roleName(orig.role).toLowerCase()}'s agreement`, LIMITS.activityLine),
    "info",
  );
  const reached = !!orig.session_id && !!getSessionIndex(orig.session_id) && send(orig.session_id, proposalMessage(run, entry, pending));
  if (!reached) {
    escalate(
      run,
      entry.id,
      orig.session_id
        ? "the originating session cannot be reached"
        : entry.provenance === "computed"
          ? "no authorised originator: the computed finding was not confirmed by its reviewer (sbr_report confirmed)"
          : "the originating session is not known",
    );
  } else {
    saveEntry(run.id, entry.id, (x) => {
      if (x.pending_resolution?.id === pid) x.pending_resolution.notified = true;
    });
  }
  const after = getLedger(run.id).entries[entry.id];
  return { entry: after, applied: false, pending: after.pending_resolution ?? null };
}

function fpLine(fp: EvidenceFingerprint): string {
  return `storyboard r${fp.sb_rev}, environment r${fp.env_rev}, looks r${fp.looks_rev}, pane image ${fp.pane_sha ? fp.pane_sha.slice(0, 12) : "none"}`;
}

export function proposalMessage(run: Run, e: LedgerEntry, p: PendingResolution): string {
  const panes = getPanes(run.id, run.sb_rev);
  return [
    `Storyboarding run ${run.id}: you filed ${e.id} (pane ${panes[e.pane]?.label ?? e.pane}, ${e.severity}): ${e.message}`,
    `${p.proposer.via} proposes to set it ${p.status} (${p.id}). Rationale: ${p.rationale}`,
    `Evidence: ${fpLine(p.evidence)}.`,
    "ONLY your explicit answer resolves it — silence is not consent, and nobody else (not the orchestrator, not the",
    "findings reviewer) can agree for you. LOOK at the pane (sbr_pane_image) and answer on its channel:",
    `- agree: sbr_room_post({ run_id: "${run.id}", channel: "${e.id}", kind: "agree", proposal: "${p.id}", text: "<why, on the evidence>" })`,
    `- disagree: sbr_room_post({ run_id: "${run.id}", channel: "${e.id}", kind: "disagree", proposal: "${p.id}", text: "<your counterargument>", evidence })`,
    `If you end ${LIMITS.idleEnds} turns without answering, ${e.id} goes to the owner as needs-decision (still unresolved).`,
  ].join("\n");
}

function applyAgreed(
  run: Run,
  entry: LedgerEntry,
  status: LedgerStatus,
  role: string,
  sid: string,
  rationale: string,
  fp: EvidenceFingerprint,
  pending: PendingResolution | null,
): LedgerEntry {
  writeLedgerStatus(run, entry.id, status, `the originating ${roleName(role).toLowerCase()} agreed${pending ? ` (${pending.id})` : ""}`, rationale);
  const e = saveEntry(run.id, entry.id, (x) => {
    x.pending_resolution = null;
    if (isLedgerSettled(status)) {
      x.settled = { status, kind: "agree", rationale: clip(rationale, LIMITS.note), evidence: fp, by_role: role, by_session: sid, at: nowIso() };
    }
  });
  if (!pending) {
    appendPost(run, entry.id, {
      kind: "agree",
      author_role: role,
      author_session: sid,
      text: `The originator sets ${entry.id} ${status}: ${rationale}`,
      proposed_status: status,
      fingerprint: fp,
    });
  }
  if (pending?.proposer.session_id) {
    send(pending.proposer.session_id, `Storyboarding run ${run.id}: the originator agreed with ${pending.id}; ${entry.id} is ${status}. No answer needed.`);
  }
  return e;
}

function ownerApply(run: Run, entry: LedgerEntry, status: LedgerStatus, by: string, rationale: string, fp: EvidenceFingerprint): GateResult {
  if (status === entry.status && !entry.pending_resolution) {
    appendPost(run, entry.id, { kind: "decision", author_role: OWNER, author_session: null, text: `The owner keeps ${entry.id} ${status}: ${rationale}`, proposed_status: status, fingerprint: fp });
    return { entry, applied: false, pending: null };
  }
  const p = entry.pending_resolution ?? null;
  if (status !== entry.status) writeLedgerStatus(run, entry.id, status, `the owner (${by})`, rationale);
  const e = saveEntry(run.id, entry.id, (x) => {
    x.pending_resolution = null;
    if (isLedgerSettled(status)) {
      x.settled = { status, kind: "owner", rationale: clip(rationale, LIMITS.note), evidence: fp, by_role: OWNER, by_session: null, at: nowIso() };
    }
  });
  appendPost(run, entry.id, {
    kind: "decision",
    author_role: OWNER,
    author_session: null,
    text: `The owner decided ${entry.id}: ${status}${p ? ` (pending ${p.id} ${p.status} closed)` : ""}. ${rationale}`,
    proposal_id: p?.id ?? null,
    proposed_status: status,
    fingerprint: fp,
  });
  const told = new Set<string>();
  const o = originatorOf(run, e).session_id;
  for (const sid of [o, p?.proposer.session_id ?? null]) {
    if (!sid || told.has(sid)) continue;
    told.add(sid);
    send(sid, `Storyboarding run ${run.id}: the owner decided ${e.id} (${status}): ${rationale}. No answer needed.`);
  }
  return { entry: e, applied: true, pending: null };
}

/// Silence, an unreachable originator, or a watchdog give-up: the entry goes
/// to the owner as needs-decision. Nothing is resolved.
export function escalate(run: Run, id: string, why: string): void {
  const e = getLedger(run.id).entries[id];
  if (!e || isLedgerSettled(e.status)) return;
  if (e.pending_resolution) saveEntry(run.id, id, (x) => x.pending_resolution && (x.pending_resolution.escalated = why));
  if (e.status !== "needs-decision") writeLedgerStatus(requireRun(run.id), id, "needs-decision", "the room", clip(`needs the owner: ${why}`, LIMITS.note));
  roomSystemPost(
    run,
    id,
    `${id} goes to the owner (needs-decision): ${why}. Nothing was resolved — the owner decides on the page, or the originator can still agree.`,
  );
  appendActivity(run.id, clip(`${id} needs the owner's decision: ${why}`, LIMITS.activityLine), "info");
}

/// The owner's waiver (the page's waive route) recorded on the channel.
export function recordOwnerWaiver(run: Run, id: string, by: string, note: string): void {
  const e = getLedger(run.id).entries[id];
  if (!e) return;
  const fp = evidenceOf(run, e.pane);
  const p = e.pending_resolution ?? null;
  saveEntry(run.id, id, (x) => {
    x.pending_resolution = null;
    x.settled = { status: "waived", kind: "owner", rationale: clip(note || "waived", LIMITS.note), evidence: fp, by_role: OWNER, by_session: null, at: nowIso() };
  });
  appendPost(run, id, {
    kind: "decision",
    author_role: OWNER,
    author_session: null,
    text: `The owner (${by}) waived ${id}${p ? ` (pending ${p.id} closed)` : ""}${note ? `: ${note}` : ""}`,
    proposed_status: "waived",
    fingerprint: fp,
  });
}

// ── The watchdog ────────────────────────────────────────────────────────────

function disputeReason(p: PendingResolution): string {
  return `${p.id} disputed: ${p.counter || "(no counterargument recorded)"}`;
}

/// The originator disagreed with `p`. The dispute stays open for the
/// proposer's reply — a new proposal (from any non-orchestrator session) or a
/// withdrawal. A proposer that is the plugin itself (a change review, a
/// sweep) or cannot be reached cannot reply: the entry escalates at once.
function disputeOpened(run: Run, id: string, p: PendingResolution, counter: string): void {
  const ps = p.proposer.session_id;
  const why = disputeReason({ ...p, counter });
  if (!ps) {
    escalate(requireRun(run.id), id, why);
    return;
  }
  const reached =
    !!getSessionIndex(ps) &&
    send(
      ps,
      [
        `Storyboarding run ${run.id}: the originator disagrees with your ${p.id} (${p.status}) on ${id}: "${counter}".`,
        "Answer on its channel with a NEW proposal that meets the counterargument (sbr_room_post kind \"proposal\", " +
          `proposal: { status }), or withdraw it (sbr_room_post({ run_id: "${run.id}", channel: "${id}", kind: "proposal", proposal: { withdraw: true }, text })).`,
        `If ${LIMITS.idleEnds} turn ends (yours or the originator's) pass without either, ${id} goes to the owner as needs-decision. Nothing resolves on its own.`,
      ].join("\n"),
    );
  if (!reached) escalate(requireRun(run.id), id, why);
}

/// A turn end of the proposer or the originator while `p` is disputed and
/// unchanged: counted; at `LIMITS.idleEnds` the entry escalates.
function disputeEnded(run: Run, e: LedgerEntry, p: PendingResolution, sid: string): void {
  const ps = p.proposer.session_id;
  if (sid !== ps && sid !== originatorOf(run, e).session_id) return;
  if (p.dispute_skip === sid) {
    saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.dispute_skip = null));
    return;
  }
  const ends = (Number(p.dispute_ends) || 0) + 1;
  saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.dispute_ends = ends));
  if (ends >= LIMITS.idleEnds) {
    escalate(requireRun(run.id), e.id, disputeReason(p));
    return;
  }
  roomSystemPost(run, e.id, `${p.id} is still disputed after a turn end; one more without a new proposal or a withdrawal sends ${e.id} to the owner.`);
  if (sid !== ps && ps) {
    const ok = send(
      ps,
      `Storyboarding run ${run.id}: ${p.id} on ${e.id} is still disputed ("${p.counter ?? ""}"). Post a new proposal or withdraw it; ` +
        `one more turn end without either sends ${e.id} to the owner.`,
    );
    if (!ok) escalate(requireRun(run.id), e.id, disputeReason(p));
  }
}

/// `session.agent.ended` for any run session: an originator that ends a turn
/// without answering the pending resolution it was sent is nudged; after
/// `LIMITS.idleEnds` such turn ends the entry escalates to needs-decision.
/// A disputed resolution counts the turn ends of its proposer and originator
/// instead (disputeEnded). Never throws.
export function roomEnded(run: Run, sid: string): void {
  try {
    for (const e of Object.values(getLedger(run.id).entries)) {
      const p = e.pending_resolution;
      if (!p || p.escalated) continue;
      if (p.disputed) {
        disputeEnded(run, e, p, sid);
        continue;
      }
      if (!p.notified) continue;
      if (originatorOf(run, e).session_id !== sid) continue;
      if (channelPosts(run.id, e.id).some((x) => x.author_session === sid && x.at >= p.at)) {
        // It answered on the channel (a question, evidence): the discussion goes on.
        if (p.nudges) saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.nudges = 0));
        continue;
      }
      const nudges = p.nudges + 1;
      saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.nudges = nudges));
      if (nudges >= LIMITS.idleEnds) {
        escalate(requireRun(run.id), e.id, `the originating ${roleName(e.role).toLowerCase()} ended ${nudges} turns without agreeing or disagreeing with ${p.id}`);
        continue;
      }
      roomSystemPost(run, e.id, `The originator ended a turn without answering ${p.id}; nudged it.`);
      const ok = send(
        sid,
        `Storyboarding run ${run.id}: your turn ended and ${p.id} on ${e.id} still needs YOUR answer (agree or disagree). ` +
          `Silence is not consent: one more turn without an answer sends ${e.id} to the owner.\n${proposalMessage(requireRun(run.id), e, p)}`,
      );
      if (!ok) escalate(requireRun(run.id), e.id, "the originating session cannot be reached");
    }
  } catch (err) {
    appendActivity(run.id, `Room watchdog: ${errMsg(err)}`, "failed");
  }
}

/// An originator was sent a pending resolution and has not answered yet, or
/// a dispute waits for the proposer's reply: the orchestrator is meant to
/// wait (watchdog `orchestratorHasWork`). An escalated one is the owner's.
export function roomBusy(run: Run): boolean {
  return Object.values(getLedger(run.id).entries).some((e) => {
    const p = e.pending_resolution;
    return !!p && !p.escalated && (p.notified || p.disputed);
  });
}
// ── Views ───────────────────────────────────────────────────────────────────

export function channelHeader(run: Run, e: LedgerEntry): Record<string, unknown> {
  const panes = getPanes(run.id, run.sb_rev);
  return {
    ledger_id: e.id,
    role: e.role,
    pane: e.pane,
    label: panes[e.pane]?.label ?? `pane ${e.pane}`,
    severity: e.severity,
    status: e.status,
    message: e.message,
    originator: originatorOf(run, e),
    pending_resolution: e.pending_resolution ?? null,
    settled: e.settled ?? null,
  };
}

/// Unread posts per channel for one member (a session id or "owner"):
/// posts after the last one it read, not its own.
function unreadOf(run: Run, whoKey: string, channels: string[]): Record<string, number> {
  const idx = roomIndex(run.id);
  const seen = seenOf(run.id, whoKey);
  const out: Record<string, number> = {};
  for (const ch of channels) {
    const count = countOf(idx, run.id, ch);
    const last = Number(seen[chanKey(run.id, ch)]) || 0;
    if (count <= last) continue;
    const mine = (p: RoomPost) => (whoKey === OWNER ? p.author_role === OWNER : p.author_session === whoKey);
    const n = channelPosts(run.id, ch).filter((p) => p.n > last && !mine(p)).length;
    if (n) out[ch] = n;
  }
  return out;
}

/// The channels worth listing: general, every entry with posts or a pending
/// resolution, and every unresolved entry.
function listedChannels(run: Run): string[] {
  const idx = roomIndex(run.id);
  const entries = Object.values(getLedger(run.id).entries);
  return [
    GENERAL,
    ...entries
      .filter((e) => (Number(idx.counts[e.uid ?? e.id]) || Number(idx.counts[e.id]) || 0) > 0 || e.pending_resolution || !isLedgerSettled(e.status))
      .map((e) => e.id),
  ];
}

/// `GET run`'s `room`: the channel list with headers, the owner's unread
/// counts, and every member's unread total.
export function roomView(run: Run): Record<string, unknown> {
  const channels = listedChannels(run);
  // Unread counts read every channel with posts after a member's read mark:
  // for a big room, one listing of the room and read-mark collections instead
  // of a host read per channel.
  if (channels.length >= PREFETCH_AT) {
    prefetchCollection(ROOM);
    prefetchCollection(ROOM_SEEN);
  }
  const idx = roomIndex(run.id);
  const ledger = getLedger(run.id).entries;
  const ownerUnread = unreadOf(run, OWNER, channels);
  const members = roomMembers(run);
  return {
    channels: channels.map((ch) => ({
      id: ch,
      kind: ch === GENERAL ? "general" : "finding",
      count: countOf(idx, run.id, ch),
      unread: ownerUnread[ch] ?? 0,
      header: ch === GENERAL ? null : channelHeader(run, ledger[ch]),
    })),
    unread: Object.values(ownerUnread).reduce((s, n) => s + n, 0),
    pending: Object.values(ledger).filter((e) => e.pending_resolution).length,
    members: Object.entries(members).map(([sid, role]) => {
      const h = roomHidden(run, sid);
      const visible = channels.filter((ch) => !hiddenFor(h, ch === GENERAL ? null : (ledger[ch]?.pane ?? null)));
      const u = unreadOf(run, sid, visible);
      return { session_id: sid, role, unread: Object.values(u).reduce((s, n) => s + n, 0) };
    }),
  };
}

/// Prior settled rationales for the entries on these panes (a later
/// reviewer's brief, after its first report).
export function settledRationales(run: Run, panes: number[], role?: string): Record<string, unknown>[] {
  const set = new Set(panes);
  return Object.values(getLedger(run.id).entries)
    .filter((e) => e.settled && set.has(e.pane) && (!role || e.role === role))
    .map((e) => ({
      ledger_id: e.id,
      pane: e.pane,
      role: e.role,
      status: e.status,
      message: e.message,
      decided_by: e.settled!.kind === "owner" ? "owner" : `originating ${e.settled!.by_role}`,
      rationale: e.settled!.rationale,
      evidence: e.settled!.evidence,
      at: e.settled!.at,
    }));
}

/// The re-raise rule: a finding the originator agreed (or the owner decided)
/// settled may be filed again on UNCHANGED evidence only after the reviewer
/// posted a `counter` to the stored rationale on its channel.
export function assertMayReraise(run: Run, e: LedgerEntry, sid: string, fp: EvidenceFingerprint): void {
  if (!e.settled || !isLedgerSettled(e.status) || e.status === "waived") return;
  if (!sameEvidence(e.settled.evidence, fp)) return;
  const countered = channelPosts(run.id, e.id).some((p) => p.kind === "counter" && p.author_session === sid && p.at >= e.settled!.at);
  if (countered) return;
  throw new Error(
    `${e.id} was settled ${e.status} (${e.settled.kind === "owner" ? "the owner decided" : "its originator agreed"}) on this same ` +
      `evidence (pane image and environment unchanged): "${e.settled.rationale}". To raise it again, first reply to that ` +
      `rationale with sbr_room_post({ channel: "${e.id}", kind: "counter", text: "<what it misses>" }), then file it again. ` +
      "If the pane or the environment changed since, it is a fresh look and allowed.",
  );
}

// ── The tools ───────────────────────────────────────────────────────────────

function noteProgress(sid: string, role: string): void {
  if (role === "environment_builder" || role === "findings_reviewer") clearSessionIdle(sid);
}

export function toolRoomPost(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "channel", "kind", "text", "evidence", "proposal", "mentions"]);
  const { run, sid, role } = roomCaller(a, context, "post in the run room");
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; its room is read-only`);
  }
  const kind = reqEnum(a, "kind", ROOM_POST_KINDS);
  if (role === "orchestrator" && kind !== "note") throw new Error(`the orchestrator cannot post ${kind}: ${MEDIATOR}`);
  const channel = requireChannel(run, a.channel);
  const entry = channel === GENERAL ? null : getLedger(run.id).entries[channel];
  if (hiddenFor(roomHidden(run, sid), entry ? entry.pane : null)) throw new Error(HIDDEN);
  const text = reqString(a, "text", ROOM_LIMITS.text);
  const evidence = optString(a, "evidence", ROOM_LIMITS.evidence);
  const mentions = parseMentions(run, a.mentions, channel);
  if (kind !== "note" && kind !== "evidence" && !entry) {
    throw new Error(`a ${kind} is about one finding: post it on that finding's channel (its ledger id, e.g. SB-F010), not on ${GENERAL}`);
  }
  const fp = evidenceOf(run, entry ? entry.pane : null);
  let post: RoomPost;
  let outcome: Record<string, unknown> = {};
  let disputeSkip: string[] = [];

  if (kind === "proposal") {
    const e = entry!;
    if (!isObj(a.proposal)) {
      throw new Error(`proposal is required: { status: ${ROOM_PROPOSABLE.map((s) => `"${s}"`).join(" | ")} } or { withdraw: true }`);
    }
    onlyKeys(a.proposal, ["status", "withdraw"], "proposal");
    if (a.proposal.withdraw === true) {
      const p = e.pending_resolution;
      if (!p || p.proposer.session_id !== sid) throw new Error(`${e.id} has no pending resolution of yours to withdraw`);
      saveEntry(run.id, e.id, (x) => (x.pending_resolution = null));
      post = appendPost(run, e.id, { kind: "proposal", author_role: role, author_session: sid, text: `Withdrew ${p.id}: ${text}`, evidence, proposal_id: p.id, fingerprint: fp });
      outcome = { withdrawn: p.id };
    } else {
      const status = reqEnum(a.proposal, "status", ROOM_PROPOSABLE, "proposal") as LedgerStatus;
      if (isLedgerSettled(e.status)) throw new Error(`${e.id} is already ${e.status}; there is nothing to resolve`);
      if (status === e.status) throw new Error(`${e.id} is already ${status}`);
      const r = requestLedgerStatus(run, e.id, status, { kind: "session", role, session_id: sid, via: `the ${roleName(role).toLowerCase()}` }, text, evidence);
      post = channelPosts(run.id, e.id).slice(-1)[0];
      outcome = { applied: r.applied, status: r.entry.status, pending_resolution: r.pending };
    }
  } else if (kind === "agree" || kind === "disagree") {
    const e = entry!;
    const p = e.pending_resolution;
    if (!p) throw new Error(`${e.id} has no pending resolution to ${kind} with; read the channel (sbr_room_read)`);
    if (str(a.proposal) !== p.id) throw new Error(`${kind} names the pending resolution it answers: proposal: "${p.id}"`);
    const orig = originatorOf(run, e);
    const isOrig = !!orig.session_id && orig.session_id === sid;
    if (kind === "agree") {
      if (!isOrig) {
        throw new Error(
          `only the session that filed ${e.id} (the originating ${roleName(orig.role).toLowerCase()}, session ${orig.session_id ?? "unknown"}) ` +
            "can agree to resolve it, or the owner on the page; post a note or evidence instead",
        );
      }
      post = appendPost(run, e.id, { kind: "agree", author_role: role, author_session: sid, text, evidence, mentions: mentions.names, proposal_id: p.id, proposed_status: p.status, fingerprint: fp });
      const after = applyAgreed(run, e, p.status, role, sid, text, fp, p);
      outcome = { applied: true, status: after.status };
    } else {
      if (text.replace(/\s+/g, " ").length < ROOM_LIMITS.counter) {
        throw new Error("a disagreement needs the counterargument: say what the pane, the manuscript or the model shows that the rationale misses");
      }
      post = appendPost(run, e.id, { kind: "disagree", author_role: role, author_session: sid, text, evidence, mentions: mentions.names, proposal_id: p.id, proposed_status: p.status, fingerprint: fp });
      if (isOrig) {
        const counter = clip(text.replace(/\s+/g, " ").trim(), 160);
        saveEntry(run.id, e.id, (x) => {
          if (!x.pending_resolution) return;
          x.pending_resolution.disputed = true;
          x.pending_resolution.counter = counter;
          x.pending_resolution.dispute_ends = x.pending_resolution.dispute_ends ?? 0;
          // The turn this disagree is posted in is not a silent one.
          x.pending_resolution.dispute_skip = sid;
        });
        appendActivity(run.id, clip(`${e.id}: the originator disagrees with ${p.id}: ${text}`, LIMITS.activityLine), "info");
        // Already with the owner (escalated): the owner decides; wake() tells the proposer.
        if (!p.escalated) {
          disputeOpened(run, e.id, p, counter);
          // disputeOpened told the proposer (or escalated); wake() need not.
          if (p.proposer.session_id) disputeSkip = [p.proposer.session_id];
        }
      }
      const after = getLedger(run.id).entries[e.id];
      outcome = { applied: false, status: after.status, disputed: isOrig, escalated: after.pending_resolution?.escalated ?? null };
    }
  } else if (kind === "counter") {
    const e = entry!;
    if (!e.settled) throw new Error(`a counter replies to a stored rationale, and ${e.id} has none yet (it was never agreed or decided)`);
    if (text.replace(/\s+/g, " ").length < ROOM_LIMITS.counter) throw new Error("a counter needs the argument against the stored rationale");
    post = appendPost(run, e.id, { kind: "counter", author_role: role, author_session: sid, text, evidence, mentions: mentions.names, fingerprint: fp });
    outcome = { replies_to: e.settled };
  } else {
    post = appendPost(run, channel, { kind, author_role: role, author_session: sid, text, evidence, mentions: mentions.names, fingerprint: fp });
  }
  // The originator was already messaged by the gate with the whole proposal.
  // An agreement already told the proposer (applyAgreed).
  const skip =
    kind === "proposal" && entry
      ? [originatorOf(run, entry).session_id ?? ""]
      : kind === "agree" && entry?.pending_resolution?.proposer.session_id
        ? [entry.pending_resolution.proposer.session_id]
        : disputeSkip;
  const woken = post ? wake(run, post, mentions.sids, skip) : [];
  if (post) markSeen(run.id, sid, channel, post.n);
  noteProgress(sid, role);
  // An agreement may have settled the ledger: the final review starts by itself.
  tick(requireRun(run.id));
  const fresh = entry ? getLedger(run.id).entries[entry.id] : null;
  return {
    channel,
    post: post ? post.n : null,
    kind,
    ...outcome,
    entry: fresh ? channelHeader(requireRun(run.id), fresh) : null,
    woken: woken.map((s) => roomMembers(run)[s] ?? s),
    next: "Posted. End your turn; you are messaged when someone answers.",
  };
}

export function toolRoomRead(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "channel", "since"]);
  const { run, sid } = roomCaller(a, context, "read the run room");
  const hidden = roomHidden(run, sid);
  const ledger = getLedger(run.id).entries;
  if (str(a.channel)) {
    const channel = requireChannel(run, a.channel);
    const e = channel === GENERAL ? null : ledger[channel];
    if (hiddenFor(hidden, e ? e.pane : null)) throw new Error(HIDDEN);
    const since = intArg(a, "since", 0, 1_000_000_000) ?? 0;
    const posts = channelPosts(run.id, channel).filter((p) => p.n > since);
    const last = posts.length ? posts[posts.length - 1].n : 0;
    if (last) markSeen(run.id, sid, channel, last);
    return {
      channel,
      header: e ? channelHeader(run, e) : null,
      posts,
      next: e?.pending_resolution
        ? `${e.id} has a pending resolution ${e.pending_resolution.id} (${e.pending_resolution.status}); only its originator's agree (or the owner) applies it.`
        : "Post with sbr_room_post({ run_id, channel, kind, text, evidence?, proposal?, mentions? }).",
    };
  }
  const visible = listedChannels(run).filter((ch) => !hiddenFor(hidden, ch === GENERAL ? null : (ledger[ch]?.pane ?? null)));
  const unread = unreadOf(run, sid, visible);
  const idx = roomIndex(run.id);
  return {
    channels: visible.map((ch) => ({
      channel: ch,
      posts: countOf(idx, run.id, ch),
      unread: unread[ch] ?? 0,
      ...(ch === GENERAL ? {} : { header: channelHeader(run, ledger[ch]) }),
    })),
    hidden_until_first_report: hidden.panes.size ? [...hidden.panes].sort((x, y) => x - y) : [],
    next: "Read one channel with sbr_room_read({ run_id, channel }).",
  };
}

// ── The owner (page routes) ─────────────────────────────────────────────────

export function roomChannelRoute(query: { id: string; channel: string }): Record<string, unknown> {
  const run = requireRun(query.id);
  const channel = requireChannel(run, query.channel);
  const e = channel === GENERAL ? null : getLedger(run.id).entries[channel];
  return { channel, header: e ? channelHeader(run, e) : null, posts: channelPosts(run.id, channel) };
}

export function roomReadRoute(body: any): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "channel"]);
  const run = requireRun(reqString(a, "id", 80));
  const channel = requireChannel(run, a.channel);
  const n = countOf(roomIndex(run.id), run.id, channel);
  if (n) markSeen(run.id, OWNER, channel, n);
  return { channel, seen: n };
}

export function roomPostRoute(body: any, by: string): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "channel", "text", "mentions"]);
  const run = requireRun(reqString(a, "id", 80));
  const channel = requireChannel(run, a.channel);
  const text = reqString(a, "text", ROOM_LIMITS.text);
  const mentions = parseMentions(run, a.mentions, channel);
  const post = appendPost(run, channel, { kind: "note", author_role: OWNER, author_session: null, text: `${text}`, mentions: mentions.names });
  markSeen(run.id, OWNER, channel, post.n);
  const woken = wake(run, post, mentions.sids);
  appendActivity(run.id, clip(`The owner (${by}) posted in ${channel}: ${text}`, LIMITS.activityLine), "info");
  return { channel, post: post.n, woken: woken.length };
}

/// The owner decides a finding's status directly, with or without the
/// originator's agreement; recorded on its channel as an owner decision.
export function roomDecideRoute(body: any, by: string): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "ledger_id", "status", "note"]);
  const run = requireRun(reqString(a, "id", 80));
  const id = reqString(a, "ledger_id", 40);
  const status = reqEnum(a, "status", [...ROOM_PROPOSABLE, "needs-decision"] as const) as LedgerStatus;
  const note = reqString(a, "note", LIMITS.note);
  const r = requestLedgerStatus(run, id, status, { kind: "owner", by }, note);
  const after = requireRun(run.id);
  tick(after);
  const fresh = requireRun(after.id);
  return { entry: channelHeader(fresh, r.entry), run: { id: fresh.id, status: fresh.status, phase: fresh.phase } };
}

// ── Registry and schemas ────────────────────────────────────────────────────

export const ROOM_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_room_post: toolRoomPost,
  sbr_room_read: toolRoomRead,
};

export const ROOM_TOOL_SCHEMAS = [
  {
    name: "sbr_room_post",
    description:
      "Post in the run's chat room (every run session but the cold reader): channel \"general\" or a finding's ledger id " +
      "(SB-F010). kind note | evidence (anyone), proposal { status: fixed | resolved-by-evidence | open } or { withdraw: true }, " +
      "counter (a reply to a finding's stored rationale, required before re-raising it on unchanged evidence), agree / " +
      "disagree with a pending resolution (proposal: its PR id; disagree needs the counterargument). Only the finding's " +
      "ORIGINATING session's agree (or the owner) resolves it; silence never does. The orchestrator mediates: notes only.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run session)." },
        channel: { type: "string", description: "\"general\" or a ledger id (SB-F010)." },
        kind: { type: "string", enum: [...ROOM_POST_KINDS], description: "What the post is." },
        text: { type: "string", description: `The post (max ${ROOM_LIMITS.text} characters).` },
        evidence: { type: "string", description: `What it rests on: a pane, the manuscript, a reference, the model (max ${ROOM_LIMITS.evidence}).` },
        proposal: {
          type: ["object", "string"],
          description: "proposal: { status } or { withdraw: true }; agree / disagree: the pending resolution id (PR-3).",
        },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Roles, session ids, \"originator\" or \"owner\" to wake.",
        },
      },
      required: ["channel", "kind", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_room_read",
    description:
      "Read the run's chat room (every run session but the cold reader; a reviewer of a running review only after its " +
      "first sbr_report for the panes in its scope): without channel the channel list with unread counts and each " +
      "finding's header (status, originator, pending resolution, settled rationale); with channel its posts (since: " +
      "only posts after that number). Reading marks them read.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run session)." },
        channel: { type: "string", description: "\"general\" or a ledger id; omit for the list." },
        since: { type: "integer", minimum: 0, description: "Only posts after this post number." },
      },
      additionalProperties: false,
    },
  },
];
