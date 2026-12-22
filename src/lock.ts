// ONE LOCK PER RUN (docs/WRITER.md, Calls at Once). Core runs several calls
// of this plugin side by side, whatever the manifest's `concurrency` says:
// the owner's grant decides (up to 16), and without one core never goes below
// 5. The instances share no memory, only the store, and nearly every write
// here is a read, a change and a write back. So a call that writes a run
// first takes that run's lock:
//
//   lock/<run>  { token, at, what }   made with core's atomic put-if-absent
//
// THE RULES
//   - A call holds at most ONE lock, so two calls can never wait for each
//     other. Taking the lock it already holds is a no-op.
//   - Everything read before the lock was taken is dropped (`fresh`), so a
//     read-modify-write starts from what the store holds now.
//   - host.ts refuses every write, message and session change of a call that
//     does not hold the run's lock (`assertMayWrite`): forgetting it is an
//     error in the tests, never a lost row.
//   - It is a LEASE. A call that core killed cannot release it, so it lapses
//     after LOCK_MS.ttl. A call that is still working renews it (on any host
//     call, once LOCK_MS.renew has passed), however long core lets it run,
//     and one that could not renew in time stops writing (`lost`) well before
//     anybody else may take the lock. That is why the lease need not be as
//     long as the longest call (610 s), which would block a run for ten
//     minutes after a kill.
//   - Whoever takes over a lapsed lock first finishes the write the dead call
//     left half-done (`takeover`: records.ts, `repairIntents`).
//   - Waiting is bounded; past it the answer says to call again.

import { hostCall } from "peckboard-plugin-sdk";

export const LOCK = "lock";

/// Mutable for the tests only (test/race.ts shortens it).
export const LOCK_MS = {
  /// A lock not renewed for this long may be taken over.
  ttl: 60_000,
  /// Renewed on the first host call after this long.
  renew: 10_000,
  /// Not renewed for this long: the holder stops writing.
  lost: 45_000,
  /// How long a tool call or a session's end waits for it.
  call: 30_000,
  /// A page action (the page gives up after 8 s) and the timer, per run.
  page: 6_000,
  timer: 1_000,
};

/// The run is busy: nothing was done (or, `cut`, the call was stopped
/// half-way). Calling again is safe.
export class BusyError extends Error {
  constructor(
    message: string,
    readonly cut = false,
  ) {
    super(message);
    this.name = "BusyError";
  }
}

export function isBusyError(e: unknown): e is BusyError {
  return e instanceof BusyError;
}

interface Held {
  run: string;
  token: string;
  /// When the store last took our mark.
  at: number;
}

let scoped = false;
let held: Held | null = null;
/// A write was tried without the lock of this run ("" when the run is not
/// known). Until it is taken, every further write is refused too.
let needed: string | null = null;
let lost = false;
let what = "";
/// The run a tick or a handler is working on, for an effect that names none.
let hint = "";

let hooks: { fresh: () => void; takeover: (runId: string) => void } = { fresh: () => {}, takeover: () => {} };

/// records.ts: drop every cached read; finish half-done writes.
export function setLockHooks(h: typeof hooks): void {
  hooks = h;
}

// ── One hook dispatch ───────────────────────────────────────────────────────

export function beginLockScope(label: string): void {
  scoped = true;
  held = null;
  needed = null;
  lost = false;
  what = label;
  hint = "";
}

export function endLockScope(): void {
  if (held) release();
  scoped = false;
  needed = null;
  lost = false;
}

/// Inside a dispatch and without the lock: only reads go through.
export function unlocked(runId: string): boolean {
  return scoped && held?.run !== runId;
}

/// This call holds the lock of a run: what it read since is what is stored.
export function holding(): boolean {
  return held !== null && !lost;
}

export function wasLost(): boolean {
  return lost;
}

export function noteRun(runId: string): void {
  hint = runId;
}

/// The run whose lock a write was refused for, once.
export function takeNeeded(): string | null {
  const n = needed;
  needed = null;
  return n;
}

// ── What host.ts asks ───────────────────────────────────────────────────────

/// Before every host call: a call that works for long keeps its lock.
export function keepLock(): void {
  if (!held || lost) return;
  const age = Date.now() - held.at;
  if (age < LOCK_MS.renew) return;
  if (age >= LOCK_MS.lost || hostCall("peckboard_store_get", { collection: LOCK, key: held.run })?.value?.token !== held.token) {
    lost = true;
    return;
  }
  const at = Date.now();
  hostCall("peckboard_store_put", { collection: LOCK, key: held.run, data: { token: held.token, at, what } });
  held.at = at;
}

/// Before every write of `runId`'s documents, and (`runId` null) before every
/// message to a session or change of one.
export function assertMayWrite(runId: string | null): void {
  if (!scoped) return;
  keepLock();
  if (lost) throw cutError();
  if (held && needed === null) {
    if (runId === null || held.run === runId) return;
    throw new Error(`internal: a call that holds run ${held.run} cannot write run ${runId}`);
  }
  needed = needed ?? runId ?? hint;
  throw new BusyError(`run ${needed || "?"} must be locked before it is written`);
}

function cutError(): BusyError {
  return new BusyError("this call took too long and was stopped so that it cannot overwrite another one", true);
}

// ── Taking and releasing ────────────────────────────────────────────────────

/// Components have no sleep: watch the clock. Core gives every other call a
/// turn each 10 ms meanwhile.
export function pause(ms: number): void {
  const until = Date.now() + ms;
  for (let i = 0; i < 50_000_000 && Date.now() < until; i++);
}

function putIfAbsent(run: string, token: string, ttlSecs: number): boolean {
  const r = hostCall("peckboard_store_put_if_absent", { collection: LOCK, key: run, data: { token, at: Date.now(), what }, ttl_secs: ttlSecs });
  return r?.acquired === true;
}

function read(run: string): { token: string; at: number } | null {
  const v = hostCall("peckboard_store_get", { collection: LOCK, key: run })?.value;
  return v && typeof v === "object" ? { token: String(v.token ?? ""), at: Number(v.at) || 0 } : null;
}

/// Is another call working on the run right now?
export function isLockedNow(run: string): boolean {
  const cur = read(run);
  return !!cur && Date.now() - cur.at < LOCK_MS.ttl;
}

function acquire(run: string, waitMs: number): boolean {
  const token = `${Date.now().toString(36)}-${Math.floor(Math.random() * 0x100000000).toString(36)}${Math.floor(Math.random() * 0x100000000).toString(36)}`;
  const start = Date.now();
  let tookOver = false;
  for (let tries = 0; ; tries++) {
    const at = Date.now();
    if (putIfAbsent(run, token, 0)) {
      held = { run, token, at };
      break;
    }
    const cur = read(run);
    if (cur && at - cur.at >= LOCK_MS.ttl) {
      // Its holder was killed. Core checks the age again, atomically: one of
      // the waiting calls gets it.
      if (putIfAbsent(run, token, Math.max(1, Math.floor(LOCK_MS.ttl / 1000)))) {
        held = { run, token, at };
        tookOver = true;
        break;
      }
    }
    const waited = Date.now() - start;
    if (waited >= waitMs || tries > 20_000) return false;
    // Who waited longest asks most often, so nobody starves.
    pause(Math.max(2, 24 - waited / 100) * (0.5 + Math.random()));
  }
  needed = null;
  hooks.fresh();
  if (tookOver) hooks.takeover(run);
  return true;
}

function release(): void {
  const mine = held;
  held = null;
  if (!mine) return;
  try {
    // Lapsed, or about to: it may be another call's by now.
    const age = Date.now() - mine.at;
    if (lost || age >= LOCK_MS.lost) return;
    if (age < LOCK_MS.renew || read(mine.run)?.token === mine.token) hostCall("peckboard_store_delete", { collection: LOCK, key: mine.run });
  } catch (_e) {
    // it lapses
  }
}

/// Run `fn` holding the run's lock, waiting at most `waitMs` for it. Throws a
/// BusyError when it stays taken, or when `fn` lost it. Inside a call that
/// already holds it (or outside a dispatch, in a test) `fn` just runs.
export function runLocked<T>(runId: string, waitMs: number, fn: () => T): T {
  if (!unlocked(runId)) return fn();
  if (held) throw new Error(`internal: a call that holds run ${held.run} cannot also lock run ${runId}`);
  if (!acquire(runId, waitMs)) throw new BusyError(`run ${runId} is busy with other calls`);
  try {
    const out = fn();
    if (lost) throw cutError();
    return out;
  } finally {
    release();
  }
}

/// The lock of a run this call is just creating: nobody else knows its id.
/// Held until the dispatch ends.
export function lockNew(runId: string): void {
  if (!scoped || held) return;
  if (!acquire(runId, 0)) throw new BusyError(`run ${runId} is busy with other calls`);
}

/// Try `fn` without the lock. When it wanted to write, `then` runs with the
/// lock if nobody has it, and nothing happens if somebody does.
export function onDemand<T>(runId: string, probe: () => T, then: () => T, skipped: T): T {
  let out: T;
  try {
    out = probe();
  } catch (e) {
    if (needed === null) throw e;
    out = skipped;
  }
  if (takeNeeded() === null) return out;
  try {
    return runLocked(runId, 0, then);
  } catch (e) {
    if (isBusyError(e) && !e.cut) return skipped;
    throw e;
  }
}
