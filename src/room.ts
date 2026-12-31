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

import { storeDelete, storeGetFresh, storeList } from "./host";
import { tick, writeLedgerStatus } from "./flow";
import { sheetChangedSince } from "./objects";
import { triagePending } from "./autopilot";
import { type Op, batchDigests, commitOrdered, findingsLite, getLedgerEntry, ledgerLite, resolveUid, saveLedgerEntry } from "./records";
import { callerOf } from "./sessionTools";
import {
  SESSION_INDEX,
  appendActivity,
  clearSessionIdle,
  clip,
  getDoc,
  getEnv,
  getPanes,
  getReview,
  getRun,
  getSessionIndex,
  listReviews,
  nowIso,
  putDoc,
  putRun,
  requireRun,
} from "./store";
import {
  type EvidenceFingerprint,
  type LedgerEntry,
  type LedgerLite,
  type LedgerStatus,
  type Originator,
  type PendingResolution,
  type Review,
  type RoomPostKind,
  type Run,
  LIMITS,
  REVIEWER_ROLES,
  decider,
  isAutonomous,
  ROOM_LIMITS,
  ROOM_POST_KINDS,
  ROOM_PROPOSABLE,
  isLedgerSettled,
  isLive,
  roleName,
} from "./types";
import { argsOf, intArg, isObj, onlyKeys, optString, reqEnum, reqString, str } from "./validate";
import { errMsg } from "./verdict";
import { noteAnswered, roomWake, sendSummary, takeHeld, takeTurn } from "./wake";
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
  /// Channel key → its newest post that was deleted (`clearRoom`): numbers go
  /// on from there, so nobody's read mark is wrong.
  cleared?: Record<string, number>;
  next_pr: number;
}

const mediator = (run: Run): string =>
  "the orchestrator mediates: it may post notes (questions, summaries, invitations by mention) but never proposes " +
  "a resolution, agrees, disagrees, votes or rules — only a finding's originating reviewer (by agreeing) or " +
  (isAutonomous(run) ? "the arbiter" : "the owner (on the page)") + " resolves it";
const HIDDEN =
  "the room is shown to you after your first sbr_report, so your first look at the panes in your scope is your own " +
  "(as with the ledger). Report first, then read the room";

// ── Store ───────────────────────────────────────────────────────────────────────────
function asIndex(v: any): RoomIndex {
  return v && typeof v === "object" && isObj(v.counts) ? (v as RoomIndex) : { counts: {}, next_pr: 1 };
}

function roomIndex(runId: string): RoomIndex {
  return asIndex(getDoc(ROOM, runId));
}
/// The store key of a channel: `general`, or its entry's uid.
export function chanKey(runId: string, channel: string): string {
  if (channel === GENERAL) return GENERAL;
  return resolveUid(runId, channel) ?? channel;
}

function countOf(idx: RoomIndex, runId: string, channel: string): number {
  return leftIn(idx, chanKey(runId, channel));
}

/// Posts of a channel that were not deleted.
function leftIn(idx: RoomIndex, key: string): number {
  return Math.max(0, (Number(idx.counts[key]) || 0) - (Number(idx.cleared?.[key]) || 0));
}

/// Empty the room of what was said until now (1.23.0): a new round starts, or
/// the run closed (`all`). What was decided stays with its finding (`settled`,
/// `ruling`) and in the report; the talk is noise to whoever comes next.
export function clearRoomFrom(run: Run, all: boolean): void {
  run.room_clear = { before: nowIso(), all };
  putRun(run);
}

/// Delete up to `max` channels of it; the next tick goes on. A finding whose
/// resolution is still argued keeps its channel until that is over.
export function clearRoom(run: Run, max = 60): void {
  const job = run.room_clear;
  if (!job) return;
  const idx = asIndex(storeGetFresh(ROOM, run.id));
  const busy = new Set(
    job.all ? [] : ledgerLite(run.id).filter((e) => e.pending_resolution || e.status === "needs-decision").flatMap((e) => [e.uid ?? e.id, e.id]),
  );
  const cleared = { ...(idx.cleared ?? {}) };
  const due = Object.keys(idx.counts).filter((k) => !busy.has(k) && leftIn(idx, k) > 0);
  let n = 0;
  let more = false;
  for (const key of due) {
    if (n >= max) {
      more = true;
      break;
    }
    const doc = storeGetFresh(ROOM, `${run.id}:${key}`);
    const posts: RoomPost[] = doc && Array.isArray(doc.posts) ? doc.posts : [];
    const kept = posts.filter((p) => p.at > job.before);
    const upTo = kept.length ? kept[0].n - 1 : Number(idx.counts[key]) || 0;
    if (upTo <= (Number(cleared[key]) || 0)) continue;
    if (kept.length) putDoc(ROOM, `${run.id}:${key}`, { posts: kept });
    else storeDelete(ROOM, `${run.id}:${key}`);
    cleared[key] = upTo;
    n++;
  }
  if (n) putDoc(ROOM, run.id, { ...idx, cleared });
  if (more) return;
  run.room_clear = null;
  putRun(run);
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
  // Another call may be posting too: start from what the store holds now.
  const idx = asIndex(storeGetFresh(ROOM, run.id));
  const ops: Op[] = [];
  const post = writePost(run, channel, p, idx, (k, d) => ops.push({ op: "put", c: ROOM, k, d }));
  // The post and the count that shows it, together or not at all.
  commitOrdered(run.id, `post ${channel}`, [...ops, { op: "put", c: ROOM, k: run.id, d: idx }]);
  // One's own post is never unread: with nothing unread before it, the
  // author's read mark moves past it.
  const author = p.author_session ?? (p.author_role === OWNER ? OWNER : null);
  if (author && (Number(seenOf(run.id, author)[chanKey(run.id, channel)]) || 0) === post.n - 1) markSeen(run.id, author, channel, post.n);
  return post;
}

/// Write one post on its channel and count it in `idx`, which the caller
/// writes.
function writePost(run: Run, channel: string, p: NewPost, idx: RoomIndex, put = (key: string, doc: unknown): unknown => putDoc(ROOM, key, doc)): RoomPost {
  const key = chanKey(run.id, channel);
  const doc = storeGetFresh(ROOM, `${run.id}:${key}`);
  const posts: RoomPost[] = doc && Array.isArray(doc.posts) ? doc.posts : [];
  const system = p.kind === "system" || p.kind === "decision";
  // `general` never fills up: its oldest posts go (nobody decides anything there).
  if (posts.length >= ROOM_LIMITS.posts && !system && channel !== GENERAL) {
    throw new Error(`channel ${channel} already holds ${ROOM_LIMITS.posts} posts, the limit${isAutonomous(run) ? "; the arbiter decides it" : "; ask the owner to decide it"}`);
  }
  const n = Math.max(Number(idx.counts[key]) || 0, posts.length ? posts[posts.length - 1].n : 0) + 1;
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
    fingerprint: p.fingerprint ?? evidenceOf(run, channel === GENERAL ? null : (getLedgerEntry(run.id, channel)?.pane ?? null)),
    at: nowIso(),
  };
  const next = [...posts, post];
  put(`${run.id}:${key}`, { posts: next.length > ROOM_LIMITS.posts ? next.slice(next.length - ROOM_LIMITS.posts) : next });
  idx.counts[key] = n;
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
export function roomMembers(run: Run, all = false): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const { key, value } of storeList(SESSION_INDEX)) {
      if (value && value.run_id === run.id && (all || (value.role !== "cold_read" && value.role !== "arbiter"))) out[key] = String(value.role);
    }
  } catch (_e) {
    // the orchestrator below is still a member
  }
  if (run.session_id) out[run.session_id] = "orchestrator";
  return out;
}

/// Who filed the entry first. Entries written before 2.0.0 have no
/// `originator`: it is the role's session of the review that first found it.
export function originatorOf(run: Run, e: LedgerLite): Originator {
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

/// The one thing a cold reader does in the room (1.19.2): agree or disagree with
/// a proposal on a finding IT filed. It was told of that proposal anyway, and
/// nobody else may answer for it; it still reads nothing.
function coldAnswer(runId: string, sid: string, a: Record<string, any>, action: string): boolean {
  if (!action.startsWith("post") || (a.kind !== "agree" && a.kind !== "disagree")) return false;
  const run = requireRun(runId);
  const e = getLedgerEntry(run.id, str(a.channel));
  return !!e && originatorOf(run, e).session_id === sid;
}

function roomCaller(a: Record<string, any>, context: any, action: string): { run: Run; sid: string; role: string } {
  const { sid, entry } = callerOf(context);
  if (!entry) throw new Error(`only a storyboarding run's own sessions can ${action}; this session is not one of them`);
  if (entry.role === "cold_read" && !coldAnswer(entry.run_id, sid, a, action)) {
    throw new Error("the cold reader never reads or posts in the run room: its read must stay cold (no earlier findings, no discussion). It may only answer a proposal on a finding of its own: kind agree or disagree on that finding's channel");
  }
  if (entry.role === "arbiter" && action.startsWith("post")) {
    throw new Error("the arbiter takes no part in a discussion: it decides the case it was given with sbr_arbiter_decide, and the plugin posts the decision");
  }
  if (entry.role === "guide" && !action.startsWith("read")) throw new Error("the storyboard guide takes no part in the run's discussions; report what the owner saw with sbr_owner_finding");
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
      const e = channel === GENERAL ? null : getLedgerEntry(run.id, channel);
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

/// Who owes the next move on a finding: the originator of a pending
/// resolution, or the proposer of a disputed one. Nobody once it is the
/// owner's (needs-decision, or the pending resolution escalated).
export function owedBy(run: Run, e: LedgerLite): string | null {
  const p = e.pending_resolution;
  if (!p || p.escalated || e.status === "needs-decision" || isLedgerSettled(e.status)) return null;
  return p.disputed ? p.proposer.session_id : originatorOf(run, e).session_id;
}

function words(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/// The same thing said again: most of the words are the same.
export function sameSaid(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return x.size === y.size;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}

function sameFingerprint(a: EvidenceFingerprint | null | undefined, b: EvidenceFingerprint): boolean {
  return !!a && sameEvidence(a, b) && a.sb_rev === b.sb_rev && a.looks_rev === b.looks_rev;
}

/// Does the post only repeat its author's last one on this channel: the same
/// kind, about the same proposal, on the same pane image and revisions? A
/// question that is worded differently is a new one.
function repeatsItself(run: Run, post: RoomPost): boolean {
  const mine = channelPosts(run.id, post.channel).filter((p) => p.n < post.n && p.author_session === post.author_session && p.author_role === post.author_role);
  const last = mine.length ? mine[mine.length - 1] : null;
  if (!last || last.kind !== post.kind || last.proposal_id !== post.proposal_id || !sameFingerprint(last.fingerprint, post.fingerprint)) return false;
  return !post.text.includes("?") || sameSaid(last.text, post.text);
}

/// Wake who a post asks something of (docs/WRITER.md, Waking Sessions): a
/// session it mentions with a question, and on a finding channel the one who
/// owes the next move there. The OWNER's own note goes to who it mentions
/// and to the finding's originator. Never earlier posters in general, never
/// the author, never a session the content is hidden from, nobody on a
/// channel that is the owner's to decide, and nobody for a post that repeats
/// its author's last one on unchanged evidence.
function wake(run: Run, post: RoomPost, mentioned: string[], skip: string[] = []): string[] {
  const e = post.channel === GENERAL ? null : getLedgerEntry(run.id, post.channel);
  if (e && (e.status === "needs-decision" || e.pending_resolution?.escalated)) return [];
  const owner = post.author_role === OWNER;
  if (!owner && repeatsItself(run, post)) return [];
  const targets = new Set<string>(owner || post.text.includes("?") ? mentioned : []);
  if (e) {
    const o = owner ? originatorOf(run, e).session_id : owedBy(run, e);
    if (o) targets.add(o);
  }
  const woken: string[] = [];
  for (const sid of targets) {
    if (sid === post.author_session || skip.includes(sid)) continue;
    if (hiddenFor(roomHidden(run, sid), e ? e.pane : null)) continue;
    const text =
      `Storyboarding run ${run.id}, room channel ${post.channel}: ${who(post.author_role)} posted ` +
      `${post.kind}${post.proposal_id ? ` (${post.proposal_id})` : ""}: "${post.text}". ${readHint(run, post.channel)}`;
    // The owner is never kept waiting behind another wake.
    const r = owner ? sendSummary(run.id, sid, text) : roomWake(run, sid, chanKey(run.id, post.channel), post.fingerprint, text, post.channel);
    if (r === "sent") woken.push(sid);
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

/// Change one entry's record, starting from what the store holds now.
function saveEntry(runId: string, id: string, mutate: (e: LedgerEntry) => void): LedgerEntry {
  const uid = resolveUid(runId, id);
  const v = uid ? storeGetFresh("ledger", `${runId}/${uid}`) : null;
  if (!isObj(v)) throw new Error(`ledger entry ${id} of run ${runId} is not stored`);
  const e = v as LedgerEntry;
  mutate(e);
  saveLedgerEntry(runId, e);
  return e;
}
/// THE ONE GATE every ledger status change goes through (docs/WRITER.md,
/// Originating-Reviewer Agreement). Applies `status` now only for the owner,
/// for the entry's originating session itself, or for an escalation from open
/// to needs-decision; otherwise records a PENDING RESOLUTION on the entry's
/// channel and messages the originator. Waived stays the owner's (waive route).
/// AN ANATOMY FINDING IS NEVER EXCUSED (1.19.0): nobody argues it away, calls
/// it no problem, or calls it fixed on the very drawing it was found on. It is
/// settled by an image of the pane that no longer has it, and by nothing else.
/// Why `status` is refused for this entry, or null. The owner's own decision on
/// the page is not a session's and stays theirs.
/// The same holds for ENVIRONMENT and GEOSPATIAL findings (1.21.0), with one more
/// way to settle them: the set plan of their pane was corrected. What the
/// geometry engine computed is a reviewer's finding only once its reviewer
/// confirmed it on the drawing.
const NEVER_EXCUSED: Record<string, string> = { anatomy: "an anatomy finding", environment: "an environment finding", geospatial: "a geospatial finding", objects: "an objects finding" };

/// What the set plan says of one pane: its camera, who stands where, the set.
function planOf(run: Run, envRev: number, pane: number): string {
  const env = envRev > 0 ? getEnv(run.id, envRev) : null;
  return env ? JSON.stringify([env.cameras[String(pane)] ?? null, env.positions[String(pane)] ?? null, env.rooms, env.walls, env.doors, env.items]) : "";
}

/// The review that last FILED a finding. A later one that looked at a new image
/// and no longer found it moved `last_review` on: measured against that one, no
/// finding could ever be settled by the image that fixed it (1.19.0 to 1.20.2).
function filedIn(run: Run, entry: LedgerEntry): Review | null {
  if (entry.found_review) return getReview(run.id, entry.found_review);
  if (entry.last_review === entry.first_review) return getReview(run.id, entry.first_review);
  for (const r of [...listReviews(run)].reverse()) if (findingsLite(run.id, r.id).some((f) => f.ledger_id === entry.id)) return r;
  return getReview(run.id, entry.first_review);
}

export function excuseRefused(run: Run, entry: LedgerEntry, status: string): string | null {
  // What the owner reported themselves (1.19.1) is no session's to excuse either.
  const owners = entry.provenance === "owner";
  const unconfirmed = entry.provenance === "computed" && !entry.confirmed_by;
  if (!owners && (!NEVER_EXCUSED[entry.role] || unconfirmed)) return null;
  if (!owners && entry.role === "objects") {
    const filed = filedIn(run, entry);
    if (sheetChangedSince(run, entry.message, filed?.started_at ?? filed?.created_at ?? null)) return null;
  }
  const what = owners ? "the owner's own finding" : NEVER_EXCUSED[entry.role];
  const bySet = !owners && entry.role !== "anatomy" && entry.role !== "objects";
  if (status === "resolved-by-evidence") {
    return `${entry.id} is ${what}: it cannot be excused, argued away or called no problem. It stays open until a new image of the pane no longer has it${bySet ? ", or the set plan of the pane is corrected" : ""}`;
  }
  if (status !== "fixed") return null;
  const seen = filedIn(run, entry);
  const then = seen && seen.sb_rev > 0 ? (getPanes(run.id, seen.sb_rev)[entry.pane]?.image ?? null) : null;
  const now = getPanes(run.id, run.sb_rev)[entry.pane]?.image ?? null;
  const plan = bySet ? planOf(run, Number(run.env_rev) || 0, entry.pane) : "";
  const samePlan = (rev: number | null | undefined): boolean => !bySet || planOf(run, Number(rev) || 0, entry.pane) === plan;
  // Its originator or the arbiter already said of this very drawing that it is not fixed.
  const no = entry.refused;
  if (now && no?.pane_sha === now && samePlan(no.env_rev)) return `${entry.id} is ${what}, and it was already found NOT to be fixed on the very drawing pane ${entry.pane} has now: it is fixed by a new image, never by a second look`;
  if (seen && !samePlan(seen.env_rev)) return null;
  return then && now && then === now ? `${entry.id} is ${what}, and pane ${entry.pane} still has the very drawing it was found on: it is fixed by a new image, never by a second look` : null;
}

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
    const ids = ledgerLite(run.id).map((e) => e.id);
    throw new Error(`ledger_id '${ref}' is not in run ${run.id}'s ledger; ids: ${ids.slice(0, 20).join(", ") || "none"}`);
  }
  const id = entry.id;
  if (actor.kind === "session" && actor.role === "orchestrator") throw new Error(`the orchestrator cannot change ${id}: ${mediator(run)}`);
  if (entry.status === "waived" && status !== "waived") throw new Error(`${id} was waived by the owner; only the owner can change that`);
  if (status === "waived") throw new Error("only the owner waives, and only a MINOR finding, on the Storyboards page");
  const fp = evidenceOf(run, entry.pane);
  if (actor.kind === "owner") return ownerApply(run, entry, status, actor.by, rationale, fp);
  const excuse = excuseRefused(run, entry, status);
  if (excuse) {
    // The plugin's own proposal (a review that no longer reports it) is dropped.
    if (actor.kind === "plugin") return { entry, applied: false, pending: entry.pending_resolution ?? null };
    throw new Error(excuse);
  }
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
    // An escalation: still unresolved, the owner's (or the arbiter's) to decide.
    const e = writeLedgerStatus(run, id, "needs-decision", actorName(actor), rationale);
    roomSystemPost(run, id, `${actorName(actor)} sent ${id} to ${decider(run)} (needs-decision): ${rationale || "no reason given"}`);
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
  const prev = entry.pending_resolution ?? null;
  // The same resolution again on the same evidence is not a new question:
  // the one that is pending stands (its originator, or the owner, answers it).
  if (prev && prev.status === status && sameFingerprint(prev.evidence, fp)) {
    if (!prev.disputed || prev.escalated) return { entry, applied: false, pending: prev };
    if (actor.kind === "session" && sameSaid(prev.rationale, rationale || "")) {
      throw new Error(
        `${prev.id} already proposed ${status} for this reason on the same pane image and revisions, and the originator ` +
          `disagreed: "${prev.counter ?? ""}". Meet that counterargument, withdraw the proposal, or leave it to ${decider(run)}`,
      );
    }
  }
  const idx = asIndex(storeGetFresh(ROOM, run.id));
  const pid = `PR-${Number(idx.next_pr) || 1}`;
  idx.next_pr = (Number(idx.next_pr) || 1) + 1;
  putDoc(ROOM, run.id, idx);
  // An entry the owner is deciding stays the owner's: the proposal is
  // recorded for them (the originator may still agree), and wakes nobody.
  const owners = entry.status === "needs-decision";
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
    escalated: owners ? (prev?.escalated ?? `the finding is with ${decider(run)}`) : null,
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
    clip(
      `${entry.id}: ${actorName(actor)} proposes ${status} (${pid}); ` +
        (owners ? `it is ${decider(run)}'s to decide` : `waits for the originating ${roleName(orig.role).toLowerCase()}'s agreement`),
      LIMITS.activityLine,
    ),
    "info",
  );
  if (!owners) {
    const known = !!orig.session_id && !!getSessionIndex(orig.session_id);
    const later = known && triagePending(run) !== null;
    if (later && !run.asks_due) {
      run.asks_due = true;
      putRun(run);
    }
    const r = later
      ? "waiting"
      : orig.session_id && known
      ? roomWake(run, orig.session_id, chanKey(run.id, entry.id), fp, proposalMessage(run, entry, pending))
      : "gone";
    if (r === "sent") {
      saveEntry(run.id, entry.id, (x) => {
        if (x.pending_resolution?.id === pid) x.pending_resolution.notified = true;
      });
    } else if (r === "gone") {
      escalate(
        run,
        entry.id,
        orig.session_id
          ? "the originating session cannot be reached"
          : entry.provenance === "computed"
            ? "no authorised originator: the computed finding was not confirmed by its reviewer (sbr_report confirmed)"
            : "the originating session is not known",
      );
    } else if (r === "capped") {
      escalate(run, entry.id, `${pid} is one proposal too many on the same evidence: the reviewers do not agree`);
    }
    // held: asked when the run goes on (wakeAfterPause); waiting: asked at
    // the end of the turn it is in (roomEnded). It stays unanswered till then.
  }
  const after = getLedgerEntry(run.id, entry.id)!;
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
    `If you end ${LIMITS.idleEnds} turns without answering, ${e.id} goes to ${decider(run)} as needs-decision (still unresolved).`,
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
  const excuse = excuseRefused(run, entry, status);
  if (excuse) throw new Error(excuse);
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
    if (isAutonomous(run)) x.ruling = status === "open" ? { text: clip(rationale, LIMITS.fix), at: nowIso(), routed: false } : null;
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
  return { entry: e, applied: true, pending: null };
}

/// The arbiter's decision on one of its cases (arbiter.ts checks that it is
/// one, and that nothing changed since it was shown). `fixed` and
/// `resolved-by-evidence` settle the entry with kind `arbiter`; `open` keeps
/// it unsettled with what must change (`ruling`). It never waives and never
/// touches a severity; the owner may overturn it any time (`ownerApply`).
/// `counted` false: a side effect of another case (a thread, a fix image).
export function arbiterApply(run: Run, id: string, status: "fixed" | "resolved-by-evidence" | "open", sid: string, rationale: string, ruling: string | null, counted = true, signer: string | null = null): LedgerEntry {
  // `signer`: the reviewer who signed the new image off, not the arbiter.
  const who = signer ? `the ${roleName(signer).toLowerCase()} reviewer` : "the arbiter";
  const entry = getLedgerEntry(run.id, id);
  if (!entry) throw new Error(`ledger entry ${id} is not in run ${run.id}'s ledger`);
  if (entry.status === "waived") throw new Error(`${id} was waived by the owner; only the owner can change that`);
  const excuse = excuseRefused(run, entry, status);
  if (excuse) throw new Error(`${excuse}. Decide it "open" with must_change`);
  const fp = evidenceOf(run, entry.pane);
  const p = entry.pending_resolution ?? null;
  if (status !== entry.status) writeLedgerStatus(run, entry.id, status, who, rationale);
  const e = saveEntry(run.id, entry.id, (x) => {
    x.pending_resolution = null;
    if (counted) x.arbitrated = { n: x.arbitrated && sameEvidence(x.arbitrated.fp, fp) ? x.arbitrated.n + 1 : 1, fp };
    x.refused = status === "open" ? fp : null;
    if (status === "open") x.ruling = ruling ? { text: clip(ruling, LIMITS.fix), at: nowIso(), routed: false } : (x.ruling ?? null);
    else {
      x.ruling = null;
      x.settled = { status, kind: signer ? "agree" : "arbiter", rationale: clip(rationale, LIMITS.note), evidence: fp, by_role: signer ?? "arbiter", by_session: sid, at: nowIso() };
    }
  });
  appendPost(run, entry.id, {
    kind: "decision",
    author_role: signer ?? "arbiter",
    author_session: sid,
    text: `${who[0].toUpperCase()}${who.slice(1)} decided ${entry.id}: ${status}${p ? ` (pending ${p.id} ${p.status} closed)` : ""}. ${rationale}${status === "open" && ruling ? ` Must change: ${ruling}` : ""}`,
    proposal_id: p?.id ?? null,
    proposed_status: status,
    fingerprint: fp,
  });
  return e;
}

function ownerText(run: Run, id: string, why: string): string {
  if (isAutonomous(run)) return `${id} goes to the arbiter (needs-decision): ${why}. Nothing was resolved — the arbiter decides, or the originator can still agree.`;
  return `${id} goes to the owner (needs-decision): ${why}. Nothing was resolved — the owner decides on the page, or the originator can still agree.`;
}

/// Silence, an unreachable originator, or a watchdog give-up: the entry goes
/// to the owner as needs-decision. Nothing is resolved.
export function escalate(run: Run, id: string, why: string): void {
  const e = getLedgerEntry(run.id, id);
  if (!e || isLedgerSettled(e.status)) return;
  if (e.pending_resolution) saveEntry(run.id, id, (x) => x.pending_resolution && (x.pending_resolution.escalated = why));
  if (e.status !== "needs-decision") writeLedgerStatus(requireRun(run.id), id, "needs-decision", "the room", clip(`needs ${decider(run)}: ${why}`, LIMITS.note));
  roomSystemPost(
    run,
    id,
    ownerText(run, id, why),
  );
  appendActivity(run.id, clip(`${id} needs ${decider(run)}'s decision: ${why}`, LIMITS.activityLine), "info");
}

/// The owner's waiver (the page's waive route) recorded on the channel.
export function recordOwnerWaiver(run: Run, id: string, by: string, note: string): void {
  const e = getLedgerEntry(run.id, id);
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
  if (!ps || !getSessionIndex(ps)) {
    escalate(requireRun(run.id), id, why);
    return;
  }
  const text = [
    `Storyboarding run ${run.id}: the originator disagrees with your ${p.id} (${p.status}) on ${id}: "${counter}".`,
    "Answer on its channel with a NEW proposal that meets the counterargument (sbr_room_post kind \"proposal\", " +
      `proposal: { status }), or withdraw it (sbr_room_post({ run_id: "${run.id}", channel: "${id}", kind: "proposal", proposal: { withdraw: true }, text })).`,
    `If ${LIMITS.idleEnds} turn ends (yours or the originator's) pass without either, ${id} goes to ${decider(run)} as needs-decision. Nothing resolves on its own.`,
  ].join("\n");
  const r = roomWake(run, ps, chanKey(run.id, id), p.evidence, text);
  if (r === "gone" || r === "capped") escalate(requireRun(run.id), id, why);
}

/// Entries of a session listed in one message; the rest are counted.
const OWED_LISTED = 40;

/// What a session owes, in ONE message however many findings it is about.
function owedMessage(run: Run, sid: string, owed: LedgerLite[], asked: string[], silent: boolean): string {
  const lines: string[] = [];
  const one = owed.length === 1 && !owed[0].pending_resolution!.disputed ? getLedgerEntry(run.id, owed[0].id) : null;
  if (one?.pending_resolution) {
    if (silent) {
      lines.push(
        `Storyboarding run ${run.id}: your turn ended and ${one.pending_resolution.id} on ${one.id} still needs YOUR answer (agree or disagree). ` +
          `Silence is not consent: one more turn without an answer sends ${one.id} to ${decider(run)}.`,
      );
    }
    lines.push(proposalMessage(run, one, one.pending_resolution));
  } else if (owed.length) {
    const panes = getPanes(run.id, run.sb_rev);
    lines.push(
      `Storyboarding run ${run.id}: ${owed.length} finding${owed.length === 1 ? "" : "s"} still need${owed.length === 1 ? "s" : ""} YOUR answer. ` +
        `Silence is not consent: ${LIMITS.idleEnds} turns without any answer send them to ${decider(run)}.`,
      ...owed.slice(0, OWED_LISTED).map((e) => {
        const p = e.pending_resolution!;
        const pane = panes[e.pane]?.label ?? `pane ${e.pane}`;
        return p.disputed
          ? `- ${e.id} (${pane}): the originator disagrees with your ${p.id} (${p.status}). Post a new proposal that meets it, or withdraw it.`
          : `- ${e.id} (${pane}): ${p.proposer.via} proposes ${p.status} (${p.id}). Agree or disagree.`;
      }),
      ...(owed.length > OWED_LISTED ? [`- and ${owed.length - OWED_LISTED} more: sbr_room_read({ run_id: "${run.id}" }) lists yours first.`] : []),
      `Read each channel (sbr_room_read({ run_id: "${run.id}", channel })), LOOK at its pane (sbr_pane_image), and answer there: ` +
        `sbr_room_post({ run_id: "${run.id}", channel, kind: "agree" | "disagree", proposal: "<PR id>", text }). Answer as many as you can in this turn.`,
    );
  }
  const others = asked;
  if (others.length) lines.push(`Storyboarding run ${run.id}: you were asked something in ${others.join(", ")} meanwhile. ${readHint(run, others[0])}`);
  void sid;
  return lines.join("\n");
}

/// The originators were sent these proposals (their one message lists them).
function markNotified(run: Run, owed: LedgerLite[]): void {
  batchDigests(() => {
    for (const e of owed) {
      const p = e.pending_resolution!;
      if (p.disputed || p.notified) continue;
      saveEntry(run.id, e.id, (x) => {
        if (x.pending_resolution?.id === p.id) x.pending_resolution.notified = true;
      });
    }
  });
}

/// `session.agent.ended` for any run session: an originator that ends a turn
/// without answering a pending resolution it was sent is nudged; after
/// `LIMITS.idleEnds` such turn ends the entry escalates to needs-decision. A
/// disputed resolution counts the turn ends of its proposer and originator
/// instead. A turn that answered something counts against nothing. Whatever
/// the session still owes, and what was held back while it worked, reaches it
/// in ONE message. While the run is paused or over, nothing is counted and
/// nothing is sent. Never throws.
export function roomEnded(run: Run, sid: string): void {
  try {
    const turn = takeTurn(run.id, sid);
    if (!isLive(run)) return;
    const owed: LedgerLite[] = [];
    let silent = false;
    for (const e of ledgerLite(run.id)) {
      const p = e.pending_resolution;
      if (!p || p.escalated || e.status === "needs-decision" || isLedgerSettled(e.status)) continue;
      const orig = originatorOf(run, e).session_id;
      if (p.disputed) {
        const ps = p.proposer.session_id;
        if (sid !== ps && sid !== orig) continue;
        if (p.dispute_skip === sid) {
          saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.dispute_skip = null));
          continue;
        }
        const ends = (Number(p.dispute_ends) || 0) + 1;
        const cur = saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.dispute_ends = ends));
        if (ends >= LIMITS.idleEnds) {
          escalate(requireRun(run.id), e.id, disputeReason(cur.pending_resolution ?? (p as PendingResolution)));
          continue;
        }
        roomSystemPost(run, e.id, `${p.id} is still disputed after a turn end; one more without a new proposal or a withdrawal sends ${e.id} to ${decider(run)}.`);
        if (sid === ps) owed.push(e);
        else if (ps) {
          const text =
            `Storyboarding run ${run.id}: ${p.id} on ${e.id} is still disputed ("${cur.pending_resolution?.counter ?? ""}"). Post a new proposal or withdraw it; ` +
            `one more turn end without either sends ${e.id} to ${decider(run)}.`;
          const r = roomWake(run, ps, chanKey(run.id, e.id), evidenceOf(run, e.pane), text);
          if (r === "gone") escalate(requireRun(run.id), e.id, disputeReason(cur.pending_resolution ?? (p as PendingResolution)));
        }
        continue;
      }
      if (orig !== sid) continue;
      if (!p.notified || turn.answered) {
        owed.push(e);
        continue;
      }
      if (channelPosts(run.id, e.id).some((x) => x.author_session === sid && x.at >= p.at)) {
        // It answered on the channel (a question, evidence): the discussion goes on.
        // In an autonomous run that lets ONE turn pass, and it is asked again:
        // a note never decided would hold the run for good.
        if (isAutonomous(run) && !p.excused) {
          saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.excused = true));
          owed.push(e);
          continue;
        }
        if (!isAutonomous(run) && p.nudges) saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.nudges = 0));
        if (!isAutonomous(run)) continue;
      }
      const nudges = p.nudges + 1;
      saveEntry(run.id, e.id, (x) => x.pending_resolution && (x.pending_resolution.nudges = nudges));
      if (nudges >= LIMITS.idleEnds) {
        escalate(requireRun(run.id), e.id, `the originating ${roleName(e.role).toLowerCase()} ended ${nudges} turns without agreeing or disagreeing with ${p.id}`);
        continue;
      }
      roomSystemPost(run, e.id, `The originator ended a turn without answering ${p.id}; nudged it.`);
      silent = true;
      owed.push(e);
    }
    if (!owed.length && !turn.asked.length) return;
    if (tellOwed(run, sid, owed, turn.asked, silent) === "gone") escalateGone(run, owed);
  } catch (err) {
    appendActivity(run.id, `Room watchdog: ${errMsg(err)}`, "failed");
  }
}

function tellOwed(run: Run, sid: string, owed: LedgerLite[], asked: string[], silent: boolean, more: string[] = []): "sent" | "held" | "gone" {
  const text = [...(owed.length || asked.length ? [owedMessage(run, sid, owed, asked, silent)] : []), ...more].join("\n\n");
  const r = sendSummary(run.id, sid, text);
  if (r === "sent") markNotified(run, owed);
  return r;
}

/// `escalate` for every entry of a session that cannot be reached: one
/// record and one channel post each, and ONE line in the activity log, so a
/// session that owed hundreds of answers does not cost a write of the run,
/// the log and the room's counts for each. Nothing is resolved by it.
function escalateGone(run: Run, owed: LedgerLite[]): void {
  const why = "the originating session cannot be reached";
  if (owed.length === 1) {
    escalate(requireRun(run.id), owed[0].id, why);
    return;
  }
  const ids: string[] = [];
  const idx = asIndex(storeGetFresh(ROOM, run.id));
  const panes = getPanes(run.id, run.sb_rev);
  const base = evidenceOf(run, null);
  batchDigests(() => {
    for (const { id } of owed) {
      const e = saveEntry(run.id, id, (x) => {
        if (isLedgerSettled(x.status)) return;
        if (x.pending_resolution) x.pending_resolution.escalated = why;
        if (x.status === "needs-decision") return;
        x.status = "needs-decision";
        x.note = clip(`needs ${decider(run)}: ${why}`, LIMITS.note);
        x.updated_at = nowIso();
      });
      if (e.status !== "needs-decision") continue;
      ids.push(id);
      writePost(run, id, { kind: "system", author_role: "plugin", author_session: null, text: ownerText(run, id, why), fingerprint: { ...base, pane_sha: panes[e.pane]?.image ?? null } }, idx);
    }
  });
  putDoc(ROOM, run.id, idx);
  appendActivity(run.id, clip(`${ids.length} findings need ${decider(run)}'s decision (${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ", …" : ""}): ${why}`, LIMITS.activityLine), "info");
}

/// The run goes on after a pause (the owner resumed it, a change was
/// recorded, or the session it waited for works again): every session that
/// owes an answer in the room, or was not sent something meanwhile, gets ONE
/// message with all of it. `briefed` were just told what to do: of what was
/// held for them only the room part is still sent.
export function wakeAfterPause(run: Run, briefed: string[] = []): string[] {
  if (!isLive(run)) return [];
  const bySid = new Map<string, LedgerLite[]>();
  // An autonomous run with a triage under way asks its originators when that
  // is done, once for everything (`askOriginators`).
  const later = triagePending(run) !== null;
  if (later && !run.asks_due) {
    run.asks_due = true;
    putRun(run);
  }
  for (const e of later ? [] : ledgerLite(run.id)) {
    const sid = owedBy(run, e);
    if (sid) bySid.set(sid, [...(bySid.get(sid) ?? []), e]);
  }
  const woken: string[] = [];
  for (const sid of new Set([...Object.keys(roomMembers(run, true)), ...bySid.keys()])) {
    const held = takeHeld(run.id, sid);
    const more = briefed.includes(sid) ? [] : held;
    const owed = bySid.get(sid) ?? [];
    if (!owed.length && !more.length) continue;
    const r = tellOwed(run, sid, owed, [], false, more);
    if (r === "sent") woken.push(sid);
    else if (r === "gone" && owed.length) escalateGone(run, owed);
  }
  return woken;
}

/// The triage is done: every session that owes an answer is asked now, in one
/// message each, however many batches the proposals came from.
export function askOriginators(run: Run): void {
  if (!run.asks_due || !isLive(run)) return;
  run.asks_due = false;
  putRun(run);
  wakeAfterPause(run);
}

/// A proposal nobody can answer: whoever owes it has no session, or one that
/// is not of this run (a computed finding its reviewer never confirmed, on
/// which a change review before 1.10.0 proposed "fixed"). No turn ever ends
/// for it, so it goes to the arbiter now instead of holding the run for good.
export function escalateUnowned(run: Run): boolean {
  if (!isAutonomous(run) || !isLive(run)) return false;
  const stuck = ledgerLite(run.id).filter((e) => {
    const p = e.pending_resolution;
    if (!p || p.escalated || e.status === "needs-decision" || isLedgerSettled(e.status)) return false;
    const sid = owedBy(run, e);
    return !sid || !getSessionIndex(sid);
  });
  if (stuck.length) escalateGone(run, stuck);
  return stuck.length > 0;
}

/// An originator was sent a pending resolution and has not answered yet, or
/// a dispute waits for the proposer's reply: the orchestrator is meant to
/// wait (watchdog `orchestratorHasWork`). An escalated one is the owner's.
export function roomBusy(run: Run): boolean {
  return ledgerLite(run.id).some((e) => {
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

/// Unread posts per channel for one member (a session id or "owner"): the
/// posts after the last one it read, from the room's post counts and its
/// read marks alone. Its own posts move the mark (appendPost).
function unreadOf(run: Run, whoKey: string, channels: string[]): Record<string, number> {
  const idx = roomIndex(run.id);
  const seen = seenOf(run.id, whoKey);
  const out: Record<string, number> = {};
  for (const ch of channels) {
    const key = chanKey(run.id, ch);
    const n = (Number(idx.counts[key]) || 0) - Math.max(Number(seen[key]) || 0, Number(idx.cleared?.[key]) || 0);
    if (n > 0) out[ch] = n;
  }
  return out;
}

/// The channels worth listing: general, every entry with posts or a pending
/// resolution, and every unresolved entry.
function listedChannels(run: Run): { id: string; e: LedgerLite | null }[] {
  const idx = roomIndex(run.id);
  return [
    { id: GENERAL, e: null },
    ...ledgerLite(run.id)
      .filter((e) => leftIn(idx, e.uid ?? e.id) > 0 || leftIn(idx, e.id) > 0 || e.pending_resolution || !isLedgerSettled(e.status))
      .map((e) => ({ id: e.id, e })),
  ];
}

/// A channel's row in a list: who, where and how it stands. The message, the
/// rationale and the posts come with the channel itself (`GET room`).
function slimHeader(run: Run, e: LedgerLite, label: string): Record<string, unknown> {
  const p = e.pending_resolution;
  return {
    ledger_id: e.id,
    role: e.role,
    pane: e.pane,
    label,
    severity: e.severity,
    status: e.status,
    originator: { role: originatorOf(run, e).role },
    pending_resolution: p ? { id: p.id, status: p.status, disputed: p.disputed, escalated: p.escalated ? true : null } : null,
  };
}

/// Channels in one answer (`GET run`; the page's "Load more" asks for the rest).
export const CHANNELS_PAGE = 200;

/// `GET run`'s `room`: a page of the channel list, with the owner's unread
/// and pending counts over ALL channels. Reads the ledger's digest, the
/// room's post counts and the owner's read marks; no channel, no post.
export function roomView(run: Run, from = 0): Record<string, unknown> {
  const all = listedChannels(run);
  const idx = roomIndex(run.id);
  const panes = getPanes(run.id, run.sb_rev);
  const unread = unreadOf(run, OWNER, all.map((c) => c.id));
  return {
    channels: all.slice(from, from + CHANNELS_PAGE).map(({ id, e }) => ({
      id,
      kind: e ? "finding" : "general",
      count: countOf(idx, run.id, id),
      unread: unread[id] ?? 0,
      header: e ? slimHeader(run, e, panes[e.pane]?.label ?? `pane ${e.pane}`) : null,
    })),
    channels_from: from,
    channels_total: all.length,
    unread: Object.values(unread).reduce((s, n) => s + n, 0),
    pending: all.filter((c) => c.e?.pending_resolution).length,
    members: Object.entries(roomMembers(run)).map(([sid, role]) => ({ session_id: sid, role })),
  };
}
/// Prior settled rationales for the entries on these panes (a later
/// reviewer's brief, after its first report).
export function settledRationales(run: Run, panes: number[], role?: string): Record<string, unknown>[] {
  const set = new Set(panes);
  return ledgerLite(run.id)
    .filter((e) => e.settled && set.has(e.pane) && (!role || e.role === role))
    .slice(-RATIONALES)
    .map((l) => getLedgerEntry(run.id, l.id))
    .filter((e): e is LedgerEntry => !!e?.settled)
    .map((e) => ({
      ledger_id: e.id,
      pane: e.pane,
      role: e.role,
      status: e.status,
      message: e.message,
      decided_by: e.settled!.kind !== "agree" ? e.settled!.kind : `originating ${e.settled!.by_role}`,
      rationale: e.settled!.rationale,
      evidence: e.settled!.evidence,
      at: e.settled!.at,
    }));
}

/// Settled rationales one brief carries (the newest).
const RATIONALES = 200;
/// The re-raise rule: a finding the originator agreed (or the owner decided)
/// settled may be filed again on UNCHANGED evidence only after the reviewer
/// posted a `counter` to the stored rationale on its channel.
export function assertMayReraise(run: Run, e: LedgerEntry, sid: string, fp: EvidenceFingerprint): void {
  if (!e.settled || !isLedgerSettled(e.status) || e.status === "waived") return;
  if (!sameEvidence(e.settled.evidence, fp)) return;
  const countered = channelPosts(run.id, e.id).some((p) => p.kind === "counter" && p.author_session === sid && p.at >= e.settled!.at);
  if (countered) return;
  throw new Error(
    `${e.id} was settled ${e.status} (${e.settled.kind === "owner" ? "the owner decided" : e.settled.kind === "arbiter" ? "the arbiter decided" : "its originator agreed"}) on this same ` +
      `evidence (pane image and environment unchanged): "${e.settled.rationale}". To raise it again, first reply to that ` +
      `rationale with sbr_room_post({ channel: "${e.id}", kind: "counter", text: "<what it misses>" }), then file it again. ` +
      "If the pane or the environment changed since, it is a fresh look and allowed.",
  );
}

// ── The tools ───────────────────────────────────────────────────────────────

function noteProgress(sid: string, role: string): void {
  if (role === "environment_builder" || role === "findings_reviewer") clearSessionIdle(sid);
}

/// The two sessions a pending resolution is between.
function partiesOf(run: Run, e: LedgerEntry): string[] {
  return [originatorOf(run, e).session_id, e.pending_resolution?.proposer.session_id].filter((s): s is string => !!s);
}

/// Channels one `sbr_room_read` list answers with.
export const ROOM_READ_MAX = 100;

export function toolRoomPost(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "channel", "kind", "text", "evidence", "proposal", "mentions"]);
  const { run, sid, role } = roomCaller(a, context, "post in the run room");
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; its room is read-only`);
  }
  const kind = reqEnum(a, "kind", ROOM_POST_KINDS);
  if (role === "orchestrator" && kind !== "note") throw new Error(`the orchestrator cannot post ${kind}: ${mediator(run)}`);
  const channel = requireChannel(run, a.channel);
  const entry = channel === GENERAL ? null : getLedgerEntry(run.id, channel);
  if (role !== "cold_read" && hiddenFor(roomHidden(run, sid), entry ? entry.pane : null)) throw new Error(HIDDEN);
  const text = reqString(a, "text", ROOM_LIMITS.text);
  const evidence = optString(a, "evidence", ROOM_LIMITS.evidence);
  const mentions = parseMentions(run, a.mentions, channel);
  if (kind !== "note" && kind !== "evidence" && !entry) {
    throw new Error(`a ${kind} is about one finding: post it on that finding's channel (its ledger id, e.g. SB-F010), not on ${GENERAL}`);
  }
  const fp = evidenceOf(run, entry ? entry.pane : null);
  let post: RoomPost | null;
  let outcome: Record<string, unknown> = {};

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
      const before = roomIndex(run.id).counts[chanKey(run.id, e.id)] ?? 0;
      const r = requestLedgerStatus(run, e.id, status, { kind: "session", role, session_id: sid, via: `the ${roleName(role).toLowerCase()}` }, text, evidence);
      const posts = channelPosts(run.id, e.id);
      // Nothing new was proposed when the same resolution is already pending.
      post = (roomIndex(run.id).counts[chanKey(run.id, e.id)] ?? 0) > before ? posts[posts.length - 1] : null;
      if (!post) outcome.already_pending = r.pending?.id ?? null;
      outcome = { ...outcome, applied: r.applied, status: r.entry.status, pending_resolution: r.pending };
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
            "can agree to resolve it, or " + (isAutonomous(run) ? "the arbiter decides it" : "the owner on the page") + "; post a note or evidence instead",
        );
      }
      post = appendPost(run, e.id, { kind: "agree", author_role: role, author_session: sid, text, evidence, mentions: mentions.names, proposal_id: p.id, proposed_status: p.status, fingerprint: fp });
      const after = applyAgreed(run, e, p.status, role, sid, text, fp, p);
      noteAnswered(run.id, sid);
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
          if (p.status === "fixed") x.refused = fp;
          x.pending_resolution.counter = counter;
          x.pending_resolution.dispute_ends = x.pending_resolution.dispute_ends ?? 0;
          // The turn this disagree is posted in is not a silent one.
          x.pending_resolution.dispute_skip = sid;
        });
        appendActivity(run.id, clip(`${e.id}: the originator disagrees with ${p.id}: ${text}`, LIMITS.activityLine), "info");
        noteAnswered(run.id, sid);
        // Already with the owner (escalated): the owner decides.
        if (!p.escalated && e.status !== "needs-decision") disputeOpened(run, e.id, p, counter);
      }
      const after = getLedgerEntry(run.id, e.id)!;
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
  // A proposal, an agreement and a disagreement were routed by the gate
  // above; any other post wakes only who it asks something of.
  const routed = kind === "proposal" || (kind === "agree") || (kind === "disagree" && outcome.disputed === true);
  const paused = !isLive(getRun(run.id) ?? run);
  const woken = post && !paused && (!routed || mentions.sids.length) ? wake(run, post, mentions.sids, routed && entry ? partiesOf(run, entry) : []) : [];
  if (post) markSeen(run.id, sid, channel, post.n);
  noteProgress(sid, role);
  // An agreement may have settled the ledger: the final review starts by itself.
  tick(requireRun(run.id));
  const fresh = entry ? getLedgerEntry(run.id, entry.id) : null;
  const owners = !!fresh && (fresh.status === "needs-decision" || !!fresh.pending_resolution?.escalated);
  return {
    channel,
    post: post ? post.n : null,
    kind,
    ...outcome,
    entry: fresh ? channelHeader(requireRun(run.id), fresh) : null,
    woken: woken.map((s) => roomMembers(run)[s] ?? s),
    next: paused
      ? `Stored. The run is ${isAutonomous(run) ? "paused" : `${(getRun(run.id) ?? run).status}: it waits for the owner`} and nobody is woken by a post. End your turn and do not post ` +
        "again; you are messaged when the run goes on, if you owe anything."
      : !post
        ? `${String(outcome.already_pending)} already proposes exactly this on the same evidence; nothing was added. End your turn.`
        : owners
          ? `Posted. ${channel} is ${decider(run)}'s to decide, so nobody is woken. End your turn.`
          : "Posted. End your turn; you are messaged when someone answers.",
  };
}

export function toolRoomRead(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "channel", "since"]);
  const { run, sid } = roomCaller(a, context, "read the run room");
  const hidden = roomHidden(run, sid);
  if (str(a.channel)) {
    const channel = requireChannel(run, a.channel);
    const e = channel === GENERAL ? null : getLedgerEntry(run.id, channel);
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
        ? `${e.id} has a pending resolution ${e.pending_resolution.id} (${e.pending_resolution.status}); only its originator's agree (or ${decider(run)}) applies it.`
        : "Post with sbr_room_post({ run_id, channel, kind, text, evidence?, proposal?, mentions? }).",
    };
  }
  const visible = listedChannels(run).filter(({ e }) => !hiddenFor(hidden, e ? e.pane : null));
  const unread = unreadOf(run, sid, visible.map((c) => c.id));
  const idx = roomIndex(run.id);
  const panes = getPanes(run.id, run.sb_rev);
  // What this session owes first, then what it has not read; a big room is
  // cut, so the answer stays readable (and small).
  const owes = new Set(visible.filter(({ e }) => e && owedBy(run, e) === sid).map((c) => c.id));
  const rank = (id: string) => (id === GENERAL ? 0 : owes.has(id) ? 1 : unread[id] ? 2 : 3);
  const shown =
    visible.length > ROOM_READ_MAX ? visible.map((c, i) => ({ c, i })).sort((x, y) => rank(x.c.id) - rank(y.c.id) || x.i - y.i).slice(0, ROOM_READ_MAX).map((x) => x.c) : visible;
  return {
    channels: shown.map(({ id, e }) => ({
      channel: id,
      posts: countOf(idx, run.id, id),
      unread: unread[id] ?? 0,
      ...(owes.has(id) ? { you_owe_an_answer: true } : {}),
      ...(e ? { header: { ...slimHeader(run, e, panes[e.pane]?.label ?? `pane ${e.pane}`), message: e.message } } : {}),
    })),
    channels_total: visible.length,
    ...(shown.length < visible.length ? { cut: `${visible.length - shown.length} more channels are not listed; read one by its ledger id` } : {}),
    hidden_until_first_report: hidden.panes.size ? [...hidden.panes].sort((x, y) => x - y) : [],
    next: "Read one channel with sbr_room_read({ run_id, channel }).",
  };
}

// ── The owner (page routes) ─────────────────────────────────────────────────

export function roomChannelRoute(query: { id: string; channel: string }): Record<string, unknown> {
  const run = requireRun(query.id);
  const channel = requireChannel(run, query.channel);
  const e = channel === GENERAL ? null : getLedgerEntry(run.id, channel);
  return { channel, header: e ? channelHeader(run, e) : null, posts: channelPosts(run.id, channel) };
}

export function roomReadRoute(body: any): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "channel"]);
  const run = requireRun(reqString(a, "id", 80));
  const channel = requireChannel(run, a.channel);
  const n = Number(roomIndex(run.id).counts[chanKey(run.id, channel)]) || 0;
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
  const woken = isLive(run) ? wake(run, post, mentions.sids) : [];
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
      "ORIGINATING session's agree (or the arbiter, or the owner on the page) resolves it; silence never does. The orchestrator mediates: notes only.",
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
