// When the plugin may wake a session (docs/WRITER.md, Waking Sessions).
//
// THE GUARD. `orchestrateSend` (host.ts) is the only way a message leaves
// this plugin, and it asks `mayWake` first. While a run waits for the owner
// (`needs-owner`) or is over (cancelled, failed, closed) NOTHING is sent to
// any of its sessions: the message is held, and the run's sessions get one
// message each when it goes on (room.ts, `wakeAfterPause`). On 1.8.6 a paused
// run's reviewers kept answering each other's "still paused" posts for
// hundreds of turns; a rule in one caller would not have been enough.
//
// ROOM WAKES of a live run go through `roomWake`: at most one message is on
// its way to a session at a time (the rest is gathered into one message when
// its turn ends), and a session is woken about one channel at most
// WAKE_LIMITS.perChannel times on the same evidence.
//
//   room_wake/<run>:<session>  WakeDoc

import { orchestrateSend, setSendGuard, storeGet, storePut } from "./host";
import { getRun, getSessionIndex } from "./store";
import { type EvidenceFingerprint, type Run, isLive } from "./types";

export const ROOM_WAKE = "room_wake";

export const WAKE_LIMITS = {
  /// Wakes of one session about one channel on unchanged evidence.
  perChannel: 4,
  /// A wake with no turn end after this long no longer holds others back (its
  /// session was stopped, or never started).
  outMs: 30 * 60 * 1000,
  /// Messages kept for a session while its run is paused (the newest), and
  /// the characters of each.
  held: 3,
  heldChars: 12000,
  /// Channels a question was asked in while a wake was already on its way.
  asked: 20,
} as const;

interface WakeDoc {
  /// When a room wake was sent that no turn end has answered yet.
  out: string | null;
  /// It agreed or disagreed with something since its last turn end.
  answered: boolean;
  /// Channels it was asked something in while `out` was set.
  asked: string[];
  /// What it was not sent while its run was paused or over.
  held: string[];
  /// Channel key → wakes about it on that evidence.
  ch: Record<string, { n: number; fp: string }>;
}

function docKey(runId: string, sid: string): string {
  return `${runId}:${sid}`;
}

function load(runId: string, sid: string): WakeDoc {
  const v = storeGet(ROOM_WAKE, docKey(runId, sid));
  const o = v && typeof v === "object" ? v : {};
  return {
    out: typeof o.out === "string" ? o.out : null,
    answered: o.answered === true,
    asked: Array.isArray(o.asked) ? o.asked : [],
    held: Array.isArray(o.held) ? o.held : [],
    ch: o.ch && typeof o.ch === "object" ? o.ch : {},
  };
}

function save(runId: string, sid: string, d: WakeDoc): void {
  try {
    storePut(ROOM_WAKE, docKey(runId, sid), d);
  } catch (_e) {
    // Bookkeeping only: a wake too many or too few, never a decision.
  }
}

/// The session a usage-limit probe is being sent to (autopilot.ts): the one
/// message a paused run may send, to learn whether that session works again.
let probe: string | null = null;

export function sendProbe(sid: string, text: string): void {
  probe = sid;
  try {
    orchestrateSend(sid, text);
  } finally {
    probe = null;
  }
}

function mayWake(sid: string, text: string): boolean {
  const entry = getSessionIndex(sid);
  if (entry?.role === "guide") return true; // the owner's own chat (ask.ts)
  const run = entry ? getRun(entry.run_id) : null;
  if (!run || isLive(run)) return true;
  if (probe === sid && run.owner_pause?.kind === "usage_limit" && run.owner_pause.auto) return true;
  const d = load(run.id, sid);
  if (!d.held.includes(text)) {
    d.held = [...d.held, text.slice(0, WAKE_LIMITS.heldChars)].slice(-WAKE_LIMITS.held);
    save(run.id, sid, d);
  }
  return false;
}

setSendGuard(mayWake);

/// `sent`; `held` (the run is paused or over); `waiting` (a wake is already
/// on its way: this one is part of the message its turn end brings);
/// `capped` (woken too often about this channel on this evidence); `gone`
/// (the session cannot be reached).
export type WakeResult = "sent" | "held" | "waiting" | "capped" | "gone";

function fpText(fp: EvidenceFingerprint): string {
  return `${fp.sb_rev}/${fp.env_rev}/${fp.looks_rev}/${fp.pane_sha ?? ""}`;
}

export function roomWake(run: Run, sid: string, channelKey: string, fp: EvidenceFingerprint, text: string, asks = ""): WakeResult {
  if (!getSessionIndex(sid) && sid !== run.session_id) return "gone";
  // The run's status now, not when the caller read it.
  const now = getRun(run.id);
  if (!now || !isLive(now)) return "held";
  const d = load(run.id, sid);
  const at = fpText(fp);
  const c = d.ch[channelKey];
  const n = c && c.fp === at ? c.n : 0;
  if (n >= WAKE_LIMITS.perChannel) return "capped";
  if (d.out && Date.now() - Date.parse(d.out) < WAKE_LIMITS.outMs) {
    if (asks && !d.asked.includes(asks)) {
      d.asked = [...d.asked, asks].slice(-WAKE_LIMITS.asked);
      save(run.id, sid, d);
    }
    return "waiting";
  }
  try {
    if (!orchestrateSend(sid, text)) return "held";
  } catch (_e) {
    return "gone";
  }
  d.out = new Date().toISOString();
  d.ch[channelKey] = { n: n + 1, fp: at };
  save(run.id, sid, d);
  return "sent";
}

/// The session agreed or disagreed with a pending resolution.
export function noteAnswered(runId: string, sid: string): void {
  const d = load(runId, sid);
  if (d.answered) return;
  d.answered = true;
  save(runId, sid, d);
}

/// The session's turn ended: what it did and was asked since the last one.
export function takeTurn(runId: string, sid: string): { answered: boolean; asked: string[] } {
  const d = load(runId, sid);
  const out = { answered: d.answered, asked: d.asked };
  if (d.out || d.answered || d.asked.length) save(runId, sid, { ...d, out: null, answered: false, asked: [] });
  return out;
}

/// The one message a turn end (or a resume) brings a session: it counts as a
/// wake on its way, so nothing else is sent until that turn ends.
export function sendSummary(runId: string, sid: string, text: string): "sent" | "held" | "gone" {
  try {
    if (!orchestrateSend(sid, text)) return "held";
  } catch (_e) {
    return "gone";
  }
  save(runId, sid, { ...load(runId, sid), out: new Date().toISOString() });
  return "sent";
}

/// What a session was not sent while its run was paused; taken once.
export function takeHeld(runId: string, sid: string): string[] {
  const d = load(runId, sid);
  if (d.held.length) save(runId, sid, { ...d, held: [] });
  return d.held;
}
