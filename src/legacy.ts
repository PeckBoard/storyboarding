// Runs in the old storage layout are READ-ONLY (docs/WRITER.md, Storage and
// Identity). A run whose ledger, findings, sweeps, fix desk rounds or room
// channels are still stored the pre-1.8.0 way — or whose migration is under
// way — is never written by this code: not by a tool, a tick, the watchdog or
// a page route. Only the owner's `POST migrate` (migrate.ts) writes it, inside
// `withMigrationWrites`. Reads keep working through the legacy readers in
// records.ts and fixdesk.ts.
//
// The freeze is enforced at the lowest level: every store write passes
// `guard` (installed into host.ts below), which refuses a write to any
// document of a frozen run. Callers that can tell earlier (lib.ts for tool
// calls, flow.ts `tick`, watchdog.ts) refuse or skip first, with the same
// message.

import { setWriteGuard, storeGet, storeList } from "./host";
import { StorageError } from "./store";

export const LEGACY_MESSAGE =
  "storage: this run uses the old storage layout; the owner must migrate it (dry run first) on the Storyboards page";

/// `migration/<run>`: the marker of a migration (migrate.ts).
export const MIGRATION = "migration";
/// Marker states of a migration that has started and not finished (`discard`:
/// the owner's abort removing a backup that was never completed).
export const IN_PROGRESS: readonly string[] = ["backup", "write", "verify", "restore", "discard"];

const GENERAL = "general";

export function isObj(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/// An old single-document ledger (`entries`) or findings / sweep list (`items`).
export function isLegacyHead(v: unknown): boolean {
  return isObj(v) && (isObj(v.entries) || Array.isArray(v.items));
}

/// An old fix desk round: one document holding every ticket.
export function isLegacyRound(v: unknown): boolean {
  return isObj(v) && Array.isArray(v.tickets);
}

/// A room channel key that is a display id (old) rather than a uid.
export function legacyChannelKey(k: string): boolean {
  return k !== GENERAL && !k.startsWith("le_");
}

/// The owner's read marks of a run (`room_seen/<run>:<who>`).
export function seenDocs(runId: string): { key: string; value: any }[] {
  try {
    return storeList("room_seen").filter((i) => typeof i.key === "string" && i.key.startsWith(`${runId}:`));
  } catch (_e) {
    return [];
  }
}

export function migrationMarker(runId: string): any {
  const m = storeGet(MIGRATION, runId);
  return isObj(m) ? m : null;
}

/// ONE cheap check for the common cases (a hook may ask it for every run, and
/// for every write it guards): the migration marker, then the ledger head.
/// A ledger head in the new layout (`layout: 2`, written by every 1.8.0 run
/// and by the migration, which converts the ledger with everything else)
/// means the run is current; an old single ledger document means it is
/// legacy. Only a run with NO ledger head yet falls through to the full scan
/// of its other documents — such a run has no findings, so the scan is small.
function computeLegacy(runId: string): boolean {
  const run = storeGet("runs", runId);
  if (!isObj(run)) return false;
  const m = migrationMarker(runId);
  if (m && IN_PROGRESS.includes(String(m.state))) return true;
  const ledger = storeGet("ledger", runId);
  if (isLegacyHead(ledger)) return true;
  if (isObj(ledger) && Number(ledger.layout) >= 2) return false;
  return scanLegacy(runId, run);
}

/// The full scan: every old-layout document a run can hold.
function scanLegacy(runId: string, run: Record<string, any>): boolean {
  const reviews: string[] = Array.isArray(run.review_ids) ? run.review_ids : [];
  for (const rv of reviews) {
    if (isLegacyHead(storeGet("findings", `${runId}:${rv}`))) return true;
    if (isLegacyHead(storeGet("sweep", `${runId}:${rv}`))) return true;
  }
  const desk = storeGet("fixdesk", runId);
  const rounds: string[] = isObj(desk) && Array.isArray(desk.review_ids) ? desk.review_ids : [];
  for (const rv of rounds) if (isLegacyRound(storeGet("fixdesk", `${runId}:${rv}`))) return true;
  const room = storeGet("room", runId);
  if (isObj(room) && isObj(room.counts) && Object.keys(room.counts).some(legacyChannelKey)) return true;
  return seenDocs(runId).some((s) => isObj(s.value?.seen) && Object.keys(s.value.seen).some(legacyChannelKey));
}

// One answer per run per hook dispatch (records.ts opens the scope).
let memo: Map<string, boolean> | null = null;

export function beginLegacyScope(): void {
  memo = new Map();
}

export function endLegacyScope(): void {
  memo = null;
}

export function forgetLegacy(runId: string): void {
  memo?.delete(runId);
}

/// Is any part of this run still in the old layout, or is it mid-migration?
export function isLegacyRun(runId: string): boolean {
  if (!runId) return false;
  const hit = memo?.get(runId);
  if (hit !== undefined) return hit;
  const v = computeLegacy(runId);
  memo?.set(runId, v);
  return v;
}

// The runs the migration itself is writing right now.
const unfrozen = new Set<string>();

/// Run `fn` with the run's freeze lifted (migrate.ts only).
export function withMigrationWrites<T>(runId: string, fn: () => T): T {
  unfrozen.add(runId);
  try {
    return fn();
  } finally {
    unfrozen.delete(runId);
    forgetLegacy(runId);
  }
}

/// No code but the migration may write this run.
export function isFrozen(runId: string): boolean {
  return !unfrozen.has(runId) && isLegacyRun(runId);
}

export function assertWritable(runId: string): void {
  if (isFrozen(runId)) throw new StorageError(LEGACY_MESSAGE);
}

/// The runs a write could belong to: the first segment of the key (every
/// run-scoped document is keyed `<run>`, `<run>:…` or `<run>/…`), and the
/// document's own `run_id` (session_index and friends).
function candidates(op: "put" | "delete", c: string, k: string, data: unknown): string[] {
  const out = new Set<string>();
  if (c !== "img") {
    const head = String(k ?? "").split(/[:/]/)[0];
    if (head) out.add(head);
  }
  if (isObj(data) && typeof data.run_id === "string") out.add(data.run_id);
  if (op === "delete" && c === "session_index") {
    const cur = storeGet(c, k);
    if (isObj(cur) && typeof cur.run_id === "string") out.add(cur.run_id);
  }
  return [...out];
}

function guard(op: "put" | "delete", c: string, k: string, data: unknown): void {
  for (const id of candidates(op, c, k, data)) {
    if (isFrozen(id)) throw new StorageError(LEGACY_MESSAGE);
  }
}

setWriteGuard(guard);
