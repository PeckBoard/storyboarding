// The run's live Sessions view (docs/WRITER.md, Sessions View): one tile per
// session the run knows of — the orchestrator, every reviewer of the current
// review (earlier reviews' reviewers collapsed), the findings reviewer, the
// environment builder, the artist and the fix desk — with a derived status,
// a progress line, the last few compact events and links.
//
//   GET sessions?id=<run>[&full=<session>]   owner only (a page route)
//
// READ-ONLY. Building the answer never ticks the run, never writes a run
// document and never sends a session anything. Sources:
//   • the plugin's own state (run, reviews, ledger, drawing, fix rounds);
//   • core's slim event tail (`sessions-read`: seq, kind and tool name only,
//     never text or arguments) and the slim session list (a run session
//     missing from it was deleted: `gone`);
//   • `feed/<session>`, the arguments of the sbr_* calls each run session
//     made, which `recordToolCall` keeps (core's tail has no arguments), so a
//     tool line can read `→ sbr_pane_done({pane: 3, result: "clear"})`.
//
// Response size is bounded: SV_LIMITS caps the events per tile, the text of
// every line and the progress line.

import { type SlimEvent, listSessionsBrief, sessionEvents, storeList } from "./host";
import { listRounds } from "./fixdesk";
import { LOCK_MS, runLocked } from "./lock";
import { arbiterBusy, arbiterDoc, openCases } from "./arbiter";
import { findingsLite, ledgerLite } from "./records";
import { geoForRevision } from "./geo";
import { roomBusy } from "./room";
import { threadsBusy } from "./threads";
import { artistBusy } from "./writeTools";
import { callerSessionId } from "./sessionTools";
import {
  SESSION_INDEX,
  SHOTPLAN,
  clip,
  getDoc,
  getDrawing,
  getSessionIndex,
  listReviews,
  nowIso,
  putDoc,
  requireRun,
  shotPlanKey,
} from "./store";
import {
  type DrawingDoc,
  type LedgerLite,
  type Review,
  type RoleState,
  type Run,
  PHASES,
  PHASE_LABELS,
  REVIEWER_ROLES,
  ROLE_INFO,
  isLive,
  isRoleDone,
  roleName,
} from "./types";

export const FEED = "feed";

export const SV_LIMITS = {
  /// Compact events per tile, and for the one tile `full=` names.
  events: 8,
  fullEvents: 50,
  /// Characters of one event line, of a tool call's argument summary and of
  /// the progress line.
  text: 140,
  args: 90,
  progress: 120,
  /// sbr_* calls kept per session in `feed/<session>`.
  feed: 60,
} as const;

export const TILE_STATUSES = [
  "working",
  "waiting_originator",
  "awaiting_approval",
  "usage_limit",
  "idle_done",
  "failed",
  "gone",
] as const;
export type TileStatus = (typeof TILE_STATUSES)[number];

export const STATUS_LABELS: Record<TileStatus, string> = {
  working: "Working",
  waiting_originator: "Owes an answer",
  awaiting_approval: "Awaiting approval",
  usage_limit: "Usage limit",
  idle_done: "Idle",
  failed: "Failed",
  gone: "Gone",
};

/// The page's filter chips: Working, Waiting (on someone: an approval, the
/// originator's answer) and Stopped (not moving: a usage limit, failed,
/// deleted or idle).
export function statusGroup(s: TileStatus): "working" | "waiting" | "stopped" {
  if (s === "working") return "working";
  if (s === "awaiting_approval" || s === "waiting_originator") return "waiting";
  return "stopped";
}

/// Sort rank: what blocks the run first, then what is working, then what
/// waits on someone, then the idle.
export function statusRank(s: TileStatus): number {
  if (s === "usage_limit" || s === "awaiting_approval" || s === "failed" || s === "gone") return 0;
  if (s === "working") return 1;
  if (s === "waiting_originator") return 2;
  return 3;
}

export function isBlocked(s: TileStatus): boolean {
  return statusRank(s) === 0;
}

// ── Status ──────────────────────────────────────────────────────────────────

export interface StatusInput {
  /// The session still exists in Peckboard (false: it was deleted).
  exists: boolean;
  /// The run paused for this session's usage limit.
  usage_limit: boolean;
  /// A question (a command approval) the session asked is unanswered.
  approval_pending: boolean;
  /// The plugin gave up on it (a failed role, a failed run's orchestrator, a
  /// stalled fix desk).
  failed: boolean;
  /// Its turn is running.
  turn_open: boolean;
  /// The room waits on its answer to a pending resolution.
  owes_answer: boolean;
}

export function deriveStatus(i: StatusInput): TileStatus {
  if (!i.exists) return "gone";
  if (i.usage_limit) return "usage_limit";
  if (i.approval_pending) return "awaiting_approval";
  if (i.failed) return "failed";
  if (i.turn_open) return "working";
  if (i.owes_answer) return "waiting_originator";
  return "idle_done";
}

/// What the slim tail says about the turn: running (the newest turn marker
/// is a start, or there are turn events after the last end) and whether the
/// newest question is still unanswered. `null` when the tail is unknown.
export function tailState(tail: SlimEvent[] | null): { turn_open: boolean; approval_pending: boolean } | null {
  if (!tail) return null;
  let turn: boolean | null = null;
  let question: boolean | null = null;
  for (let k = tail.length - 1; k >= 0 && (turn === null || question === null); k--) {
    const kind = tail[k].kind;
    if (turn === null) {
      if (kind === "agent-end") turn = false;
      else if (kind === "agent-start" || kind.startsWith("agent-tool") || kind === "agent-text" || kind === "agent-thinking") turn = true;
    }
    if (question === null) {
      if (kind === "question-resolved") question = false;
      else if (kind === "question") question = true;
    }
  }
  return { turn_open: turn === true, approval_pending: question === true };
}

// ── Events ──────────────────────────────────────────────────────────────────

export interface FeedItem {
  at: string;
  tool: string;
  args: string;
  error: string | null;
}

export interface CompactEvent {
  /// When it happened, when known (core's slim tail carries no time; an sbr_*
  /// call's time comes from the plugin's feed).
  ts: string | null;
  seq: number | null;
  kind: "tool" | "text" | "error" | "approval";
  text: string;
}

/// `mcp__peckboard__sbr_pane_done` → `sbr_pane_done`.
export function shortTool(name: string): string {
  const n = String(name || "").trim();
  const m = /^mcp__[^_].*?__(.+)$/.exec(n);
  return (m ? m[1] : n) || "tool";
}

function fmtValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(clip(v.replace(/\s+/g, " "), 24));
  if (typeof v === "number" || typeof v === "boolean" || v === null) return String(v);
  if (Array.isArray(v)) {
    return v.length <= 3 && v.every((x) => typeof x === "number") ? `[${v.join(", ")}]` : `[${v.length}]`;
  }
  return "{…}";
}

/// `{pane: 3, result: "clear"}` — the run id is dropped (every call names
/// it), long strings and big arrays shortened, the whole clipped.
export function shortArgs(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const parts = Object.entries(args as Record<string, unknown>)
    .filter(([k, v]) => k !== "run_id" && v !== undefined)
    .map(([k, v]) => `${k}: ${fmtValue(v)}`);
  return parts.length ? clip(`{${parts.join(", ")}}`, SV_LIMITS.args) : "";
}

function line(kind: CompactEvent["kind"], text: string, seq: number | null, ts: string | null = null): CompactEvent {
  return { ts, seq, kind, text: clip(text.replace(/\s+/g, " ").trim(), SV_LIMITS.text) };
}

const ERROR_KINDS = new Set(["error", "context-overflow-stuck", "handover-aborted", "worktree-downgrade"]);

/// Core's slim tail plus the plugin's feed as compact lines, oldest first,
/// the newest `max`. Each sbr_* tool line is paired with the newest
/// unpaired feed item of the same tool (its arguments and time); with no
/// tail at all, the feed alone stands in.
export function compactEvents(tail: SlimEvent[] | null, feed: FeedItem[], max: number): CompactEvent[] {
  const fromFeed = (f: FeedItem): CompactEvent =>
    f.error
      ? line("error", `✕ ${f.tool}: ${f.error}`, null, f.at)
      : line("tool", `→ ${f.tool}(${f.args})`, null, f.at);
  if (!tail || !tail.length) return feed.slice(-max).map(fromFeed);

  const stacks = new Map<string, FeedItem[]>();
  for (const f of feed) stacks.set(f.tool, [...(stacks.get(f.tool) ?? []), f]);
  const out: CompactEvent[] = [];
  for (let k = tail.length - 1; k >= 0 && out.length < max; k--) {
    const e = tail[k];
    let ev: CompactEvent | null = null;
    switch (e.kind) {
      case "agent-tool-start": {
        const tool = shortTool(e.name ?? "");
        const f = stacks.get(tool)?.pop();
        ev = f ? { ...fromFeed(f), seq: e.seq } : line("tool", `→ ${tool}()`, e.seq);
        break;
      }
      case "agent-text":
        ev = line("text", "✎ wrote a reply", e.seq);
        break;
      case "agent-thinking":
        // One line for a run of thinking, however long.
        if (out.length && out[out.length - 1].text === "… thinking") continue;
        ev = line("text", "… thinking", e.seq);
        break;
      case "user":
        ev = line("text", "← message received", e.seq);
        break;
      case "agent-start":
        ev = line("text", "▸ turn started", e.seq);
        break;
      case "agent-end":
        ev = line("text", "■ turn ended", e.seq);
        break;
      case "question":
        ev = line("approval", "? waiting for an approval or an answer", e.seq);
        break;
      case "question-resolved":
        ev = line("approval", "✓ answered", e.seq);
        break;
      default:
        if (ERROR_KINDS.has(e.kind)) ev = line("error", `✕ ${e.kind}`, e.seq);
    }
    if (ev) out.push(ev);
  }
  return out.reverse();
}

/// Record one sbr_* call of a run session (lib.ts, after the handler ran),
/// so the Sessions view can show its arguments. Never throws: the call's
/// own result is what matters.
export function recordToolCall(context: any, tool: string, args: unknown, result: unknown): void {
  try {
    const sid = callerSessionId(context);
    const entry = sid ? getSessionIndex(sid) : null;
    if (!entry) return;
    const err = result && typeof result === "object" && typeof (result as any).error === "string" ? (result as any).error : null;
    const item: FeedItem = {
      at: nowIso(),
      tool: clip(tool, 60),
      args: shortArgs(args),
      error: err ? clip(err, SV_LIMITS.text) : null,
    };
    // A call that only read does not hold the lock; its line is not worth a wait.
    runLocked(entry.run_id, LOCK_MS.timer, () => {
      const prev = getDoc(FEED, sid);
      const items: FeedItem[] = prev && Array.isArray(prev.items) ? prev.items : [];
      putDoc(FEED, sid, { items: [...items, item].slice(-SV_LIMITS.feed) });
    });
  } catch (_e) {
    // the feed is a convenience for the page
  }
}

function feedOf(sid: string): FeedItem[] {
  try {
    const v = getDoc(FEED, sid);
    return v && Array.isArray(v.items) ? (v.items as FeedItem[]) : [];
  } catch (_e) {
    return [];
  }
}

/// The newest event seq of a session, found with `limit: 1` probes (core's
/// call reads forward from a seq; there is no tail call in `sessions-read`).
/// `hint` (the last answer) makes it two probes when nothing moved.
const seqHint = new Map<string, number>();
export function latestSeq(sid: string, probe: (after: number) => boolean = (a) => sessionEvents(sid, a, 1).events.length > 0): number {
  let lo = Math.max(0, seqHint.get(sid) ?? 0);
  if (!probe(lo)) {
    // Nothing after the hint: it is the newest, unless the log was cleared.
    if (lo === 0 || probe(lo - 1)) return lo;
    lo = 0;
    if (!probe(0)) return 0;
  }
  // probe(lo) is true: the newest is above lo. Gallop, then bisect.
  let step = 64;
  let hi = lo + step;
  while (probe(hi)) {
    lo = hi;
    step *= 2;
    hi = lo + step;
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (probe(mid)) lo = mid;
    else hi = mid;
  }
  seqHint.set(sid, hi);
  return hi;
}

/// The last `n` raw events of a session, or null when core will not say.
function slimTail(sid: string, n: number): SlimEvent[] | null {
  try {
    const last = latestSeq(sid);
    if (last <= 0) return [];
    return sessionEvents(sid, Math.max(0, last - n), n).events;
  } catch (_e) {
    return null;
  }
}

// ── Progress ────────────────────────────────────────────────────────────────

export interface Progress {
  text: string;
  /// 0–100, or null when there is nothing to count.
  pct: number | null;
}

function prog(text: string, done: number, total: number): Progress {
  return { text: clip(text, SV_LIMITS.progress), pct: total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : null };
}

function plural(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}

/// Reviewer: pane x/y of its scope, findings so far, sweep panes owed.
export function reviewerProgress(st: RoleState, scope: number[]): Progress {
  const total = scope.length;
  const done = scope.filter((i) => {
    const s = st.panes?.[String(i)];
    return s === "clear" || s === "finding" || s === "n/a";
  }).length;
  const bits: string[] = [];
  if (st.status === "queued") bits.push("Queued");
  else if (isRoleDone(st.status)) bits.push(`Done · ${total} pane${total === 1 ? "" : "s"}`);
  else {
    const at = st.current_pane !== null && st.current_pane !== undefined ? scope.indexOf(st.current_pane) : -1;
    bits.push(`Pane ${at >= 0 ? at + 1 : Math.min(done + 1, total)}/${total}`);
  }
  bits.push(plural(Number(st.findings) || 0, "finding"));
  const owed = Number(st.sweep_owed) || 0;
  if (owed) bits.push(`${plural(owed, "sweep pane")} owed`);
  return prog(bits.join(" · "), isRoleDone(st.status) ? total : done, total);
}

/// Artist: drawn x/y of the shot plan, or redraw x/y while one is under way.
export function artistProgress(doc: Pick<DrawingDoc, "drawn" | "redraw" | "current"> | null, planned: number): Progress {
  if (doc?.redraw) {
    const total = doc.redraw.pane_ids.length;
    const done = doc.redraw.pane_ids.filter((id) => doc.redraw!.done[id]).length;
    return prog(`Redraw ${done}/${total}`, done, total);
  }
  const drawn = doc ? Object.keys(doc.drawn ?? {}).length : 0;
  const total = Math.max(planned, drawn);
  return prog(`Drawn ${drawn}/${total}${doc?.current ? ` · on ${doc.current}` : ""}`, drawn, total);
}

/// Findings reviewer: triaged x/y of the review's findings, pending and
/// disputed resolutions.
export function findingsProgress(c: { triaged: number; total: number; pending: number; disputed: number }): Progress {
  const bits = [`Triaged ${c.triaged}/${c.total}`, `${c.pending} pending`];
  if (c.disputed) bits.push(`${c.disputed} disputed`);
  return prog(bits.join(" · "), c.triaged, c.total);
}

/// Environment builder: the committed revision and the open computed checks.
export function envProgress(envRev: number, openChecks: number | null): Progress {
  if (envRev <= 0) return { text: "Building the first revision", pct: null };
  const checks = openChecks === null ? "" : openChecks ? ` · ${plural(openChecks, "open check")}` : " · no open checks";
  return { text: clip(`Env r${envRev}${checks}`, SV_LIMITS.progress), pct: null };
}

/// Fix desk: its tickets, handed in and decided.
export function fixProgress(tickets: { status: string }[]): Progress {
  const total = tickets.length;
  const count = (s: string[]) => tickets.filter((t) => s.includes(t.status)).length;
  const handed = count(["proposed", "accepted", "rejected", "conflict"]);
  const bits = [`Tickets ${handed}/${total}`];
  const accepted = count(["accepted"]);
  const conflict = count(["conflict"]);
  if (accepted) bits.push(`${accepted} accepted`);
  if (conflict) bits.push(`${conflict} conflict${conflict === 1 ? "" : "s"}`);
  return prog(bits.join(" · "), handed, total);
}

/// Orchestrator: the phase and what it is waiting on.
export function orchestratorProgress(run: Pick<Run, "phase" | "status" | "now" | "mode">, waitingOn: string | null): Progress {
  const phases = PHASES.filter((p) => run.mode === "write" || (p !== "ingest" && p !== "shot_plan" && p !== "drawing"));
  const at = phases.indexOf(run.phase);
  const label = PHASE_LABELS[run.phase] ?? run.phase;
  const tail = waitingOn ? `waiting on ${waitingOn}` : run.now || (isLive(run) ? "its move" : run.status);
  return prog(`${label} · ${tail}`, Math.max(0, at), Math.max(1, phases.length - 1));
}

/// Who the orchestrator is waiting on, or null when it is its move.
function orchestratorWaitsOn(run: Run, reviews: Review[]): string | null {
  const live = reviews.find((r) => r.status === "batching" || r.status === "running");
  if (live) {
    if (live.status === "batching") return "the batch window";
    const left = Object.values(live.roles).filter((s) => !isRoleDone(s.status)).length;
    return left ? plural(left, "reviewer") : "the review to close";
  }
  try {
    if (artistBusy(run)) return "the artist";
    if (listRounds(run.id).some((r) => r.status === "working")) return "the fix desk";
    if (threadsBusy(run)) return "an issue thread";
    if (roomBusy(run)) return "an originator's answer";
    if (arbiterBusy(run)) return "the arbiter";
  } catch (_e) {
    // best effort
  }
  return null;
}

// ── Tiles ───────────────────────────────────────────────────────────────────

export interface Tile {
  key: string;
  role: string;
  label: string;
  colour: string;
  initials: string;
  session_id: string;
  model: string | null;
  review: { id: string; kind: string; round: number; label: string } | null;
  /// A reviewer of an earlier review (collapsed on the page).
  earlier: boolean;
  status: TileStatus;
  status_label: string;
  blocked: boolean;
  progress: string;
  pct: number | null;
  events: CompactEvent[];
  links: { session: string; room: string | null };
}

const ROLE_ORDER: string[] = ["orchestrator", ...REVIEWER_ROLES, "findings_reviewer", "arbiter", "environment_builder", "artist", "object_artist", "fix_desk"];

/// Blocked first, then working, then waiting, then idle; within a group the
/// run's role order, then newer reviews first.
export function sortTiles<T extends Pick<Tile, "status" | "role"> & { review?: { round: number } | null }>(tiles: T[]): T[] {
  const ord = (r: string) => {
    const k = ROLE_ORDER.indexOf(r);
    return k < 0 ? ROLE_ORDER.length : k;
  };
  return tiles
    .map((t, k) => ({ t, k }))
    .sort(
      (a, b) =>
        statusRank(a.t.status) - statusRank(b.t.status) ||
        ord(a.t.role) - ord(b.t.role) ||
        (b.t.review?.round ?? 0) - (a.t.review?.round ?? 0) ||
        a.k - b.k,
    )
    .map((x) => x.t);
}

/// The finding channel whose pending resolution waits on this session: it
/// filed the entry and was asked, or it proposed and the originator disputed.
function owedChannel(entries: LedgerLite[], sid: string): string | null {
  for (const e of entries) {
    const p = e.pending_resolution;
    if (!p || p.escalated) continue;
    if (p.disputed ? p.proposer?.session_id === sid : p.notified && e.originator?.session_id === sid) return e.id;
  }
  return null;
}

interface Source {
  sid: string;
  role: string;
  model: string | null;
  review: Review | null;
  earlier: boolean;
  /// The plugin says it is moving (fallback when core's tail is unknown).
  live: boolean;
  failed: boolean;
  progress: Progress;
}

function info(role: string): { name: string; initials: string; colour: string } {
  return (ROLE_INFO as Record<string, { name: string; initials: string; colour: string }>)[role] ?? {
    name: roleName(role),
    initials: role.slice(0, 2).toUpperCase(),
    colour: "#6b7282",
  };
}

function reviewRef(r: Review | null): Tile["review"] {
  return r ? { id: r.id, kind: r.kind, round: Number(r.round) || 0, label: r.label } : null;
}

/// The run's sessions with what the plugin knows about each.
function sources(run: Run, reviews: Review[], current: Review | null): Source[] {
  const out = new Map<string, Source>();
  const add = (s: Source) => {
    if (s.sid && !out.has(s.sid)) out.set(s.sid, s);
  };
  if (run.session_id) {
    add({
      sid: run.session_id,
      role: "orchestrator",
      model: run.model || null,
      review: null,
      earlier: false,
      live: isLive(run),
      failed: run.status === "failed",
      progress: orchestratorProgress(run, isLive(run) ? orchestratorWaitsOn(run, reviews) : null),
    });
  }
  // Reviewers: the current review first, then the earlier ones, newest first.
  const ordered = current ? [current, ...reviews.filter((r) => r.id !== current.id).reverse()] : [...reviews].reverse();
  for (const r of ordered) {
    for (const role of [...REVIEWER_ROLES]) {
      const st = r.roles?.[role];
      if (!st || !st.session_id) continue;
      add({
        sid: st.session_id,
        role,
        model: st.model || null,
        review: r,
        earlier: !current || r.id !== current.id,
        live: st.status === "live",
        failed: st.status === "failed",
        progress: reviewerProgress(st, r.scope ?? []),
      });
    }
  }

  // Helpers from the session index: findings reviewers, environment builders,
  // artists, fix desks (and any reviewer session a review no longer names).
  let index: { key: string; value: any }[] = [];
  try {
    index = storeList(SESSION_INDEX).filter((x) => x.value && x.value.run_id === run.id);
  } catch (_e) {
    index = [];
  }
  const helperSids = (role: string) => index.filter((x) => x.value.role === role).map((x) => x.key);
  const entries = ledgerLite(run.id);

  const done = [...reviews].reverse().find((r) => r.status === "done") ?? null;
  const triage = (() => {
    const ids = new Set(done ? findingsLite(run.id, done.id).map((f) => f.ledger_id).filter(Boolean) : []);
    const triaged = (done?.triaged ?? []).filter((id) => ids.has(id)).length;
    const pending = entries.filter((e) => e.pending_resolution && !e.pending_resolution.escalated);
    return findingsProgress({ triaged, total: ids.size, pending: pending.length, disputed: pending.filter((e) => e.pending_resolution!.disputed).length });
  })();
  for (const sid of helperSids("findings_reviewer")) {
    add({ sid, role: "findings_reviewer", model: null, review: done, earlier: false, live: false, failed: false, progress: triage });
  }

  const arb = arbiterDoc(run.id);
  if (arb.session_id) {
    const waiting = openCases(run).length;
    add({
      sid: arb.session_id,
      role: "arbiter",
      model: arb.model,
      review: null,
      earlier: false,
      live: arb.status === "working",
      failed: !!arb.given_up,
      progress: prog(`Decided ${arb.decisions} · ${waiting} waiting`, arb.decisions, arb.decisions + waiting),
    });
  }

  const envRev = Number(run.env_rev) || 0;
  const envSids = [...(run.env_session_id ? [run.env_session_id] : []), ...helperSids("environment_builder")];
  if (envSids.length) {
    let open: number | null = null;
    if (envRev > 0) {
      try {
        open = geoForRevision(run, envRev).problems;
      } catch (_e) {
        open = null;
      }
    }
    const p = envProgress(envRev, open);
    envSids.forEach((sid, k) => add({ sid, role: "environment_builder", model: null, review: null, earlier: k > 0, live: false, failed: false, progress: p }));
  }

  const artistSids = [...(run.artist_session_id ? [run.artist_session_id] : []), ...helperSids("artist")];
  if (artistSids.length) {
    const doc = getDrawing(run.id);
    const header = getDoc(SHOTPLAN, shotPlanKey(run.id, Number(run.shot_plan_rev) || 0));
    const planned = Number(header?.count) || 0;
    const p = artistProgress(doc, planned);
    artistSids.forEach((sid, k) => add({ sid, role: "artist", model: run.artist_model || null, review: null, earlier: k > 0, live: false, failed: false, progress: p }));
  }

  let rounds: ReturnType<typeof listRounds> = [];
  try {
    rounds = listRounds(run.id);
  } catch (_e) {
    rounds = [];
  }
  rounds.forEach((round, k) => {
    if (!round.session_id) return;
    add({
      sid: round.session_id,
      role: "fix_desk",
      model: round.model,
      review: reviews.find((r) => r.id === round.review_id) ?? null,
      earlier: k < rounds.length - 1,
      live: round.status === "working",
      failed: round.status === "stalled",
      progress: fixProgress(round.tickets ?? []),
    });
  });

  const job = run.object_job;
  for (const [sid, role] of [[job?.curator, "objects"], [job?.painter, "object_artist"]] as const) {
    if (sid) add({ sid, role, model: null, review: null, earlier: false, live: (job!.stage === "draw") === (role === "object_artist"), failed: false, progress: { text: `Object sheets: ${job!.stage}`, pct: null } });
  }

  // Anything else the index ties to the run (a replaced reviewer session).
  for (const x of index) {
    if (out.has(x.key)) continue;
    const review = reviews.find((r) => r.id === x.value.review_id) ?? null;
    add({ sid: x.key, role: String(x.value.role), model: null, review, earlier: true, live: false, failed: false, progress: { text: "Replaced", pct: null } });
  }
  return [...out.values()];
}

/// The paused / stopped banner above the tiles (the page leaves a slot in it
/// for the Resume button), or null while the run moves on its own or closed.
export function bannerOf(run: Pick<Run, "status" | "owner_reason" | "owner_pause" | "error">): {
  kind: "paused" | "stopped";
  tone: "warn" | "bad";
  title: string;
  text: string;
  pause_kind: string | null;
  session_id: string | null;
} | null {
  if (run.status === "needs-owner") {
    return {
      kind: "paused",
      tone: "warn",
      title: run.owner_pause?.kind === "usage_limit" ? "Paused · usage limit" : "Paused · needs you",
      text: clip(run.owner_reason || "The run paused for the owner.", 400),
      pause_kind: run.owner_pause?.kind ?? null,
      session_id: run.owner_pause?.session_id ?? null,
    };
  }
  if (run.status === "failed") {
    return { kind: "stopped", tone: "bad", title: "Stopped · failed", text: clip(run.error || "The run failed.", 400), pause_kind: null, session_id: null };
  }
  if (run.status === "cancelled") {
    return { kind: "stopped", tone: "bad", title: "Stopped · cancelled", text: clip(run.error || "The run was cancelled.", 400), pause_kind: null, session_id: null };
  }
  return null;
}

export interface SessionsAnswer {
  run: { id: string; title: string; status: string; phase: string; live: boolean };
  review: Tile["review"];
  banner: ReturnType<typeof bannerOf>;
  counts: { all: number; working: number; waiting: number; stopped: number };
  tiles: Tile[];
  earlier: Tile[];
  full: string | null;
  /// `core` when core's event tail was readable, else `plugin` (sbr_* calls only).
  events_source: "core" | "plugin";
  at: string;
}

/// `GET sessions?id=&full=`.
export function sessionsView(id: unknown, full?: unknown): SessionsAnswer {
  const run = requireRun(id);
  const reviews = listReviews(run);
  const current =
    reviews.find((r) => r.status === "batching" || r.status === "running") ??
    reviews.find((r) => r.id === run.active_review_id) ??
    (reviews.length ? reviews[reviews.length - 1] : null);
  const fullSid = typeof full === "string" && full.trim() ? full.trim() : null;

  let brief: Set<string> | null = null;
  try {
    brief = new Set(listSessionsBrief().map((s) => s.session_id));
  } catch (_e) {
    brief = null; // unknown: never call a session gone on a failed read
  }
  const entries = ledgerLite(run.id);
  const pause = run.status === "needs-owner" && run.owner_pause?.kind === "usage_limit" ? run.owner_pause.session_id : null;

  let coreOk = false;
  const tiles: Tile[] = sources(run, reviews, current).map((s) => {
    const wantEvents = !s.earlier || s.sid === fullSid;
    const max = s.sid === fullSid ? SV_LIMITS.fullEvents : SV_LIMITS.events;
    const exists = brief ? brief.has(s.sid) : true;
    const tail = wantEvents && exists ? slimTail(s.sid, Math.min(200, max * 3)) : null;
    if (tail) coreOk = true;
    const ts = tailState(tail);
    const room = owedChannel(entries, s.sid);
    const status = deriveStatus({
      exists,
      usage_limit: pause === s.sid,
      approval_pending: ts ? ts.approval_pending : false,
      failed: s.failed,
      turn_open: ts ? ts.turn_open : s.live,
      owes_answer: !!room,
    });
    const i = info(s.role);
    return {
      key: s.sid,
      role: s.role,
      label: i.name,
      colour: i.colour,
      initials: i.initials,
      session_id: s.sid,
      model: s.model,
      review: reviewRef(s.review),
      earlier: s.earlier,
      status,
      status_label: STATUS_LABELS[status],
      blocked: isBlocked(status),
      progress: s.progress.text,
      pct: s.progress.pct,
      events: wantEvents ? compactEvents(tail, feedOf(s.sid), max) : [],
      links: { session: s.sid, room },
    };
  });

  const now = sortTiles(tiles.filter((t) => !t.earlier));
  const counts = { all: now.length, working: 0, waiting: 0, stopped: 0 };
  for (const t of now) counts[statusGroup(t.status)]++;
  return {
    run: { id: run.id, title: run.title, status: run.status, phase: run.phase, live: isLive(run) },
    review: reviewRef(current),
    banner: bannerOf(run),
    counts,
    tiles: now,
    earlier: sortTiles(tiles.filter((t) => t.earlier)),
    full: fullSid,
    events_source: coreOk ? "core" : "plugin",
    at: nowIso(),
  };
}

/// The page route: the signed-in owner's only. Core already refuses a session
/// MCP token on `/api/plugin-ui/*`; a request that still reaches the plugin
/// without a verified user is refused here as well (401).
export function sessionsRoute(id: string, full: string | undefined, payload: any): SessionsAnswer {
  const user = payload?.user?.id;
  if (typeof user !== "string" || !user) {
    const e = new Error("the Sessions view is the run owner's: open it on the Storyboards page (a session token cannot read it)");
    (e as any).status = 401;
    throw e;
  }
  return sessionsView(id, full);
}
