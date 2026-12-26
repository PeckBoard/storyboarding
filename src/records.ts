// Per-item records for the ledger, the findings and the issue sweeps
// (docs/WRITER.md, Storage and Identity). No document grows with the run:
// each entry, finding and sweep item is its own record, and the ORDER of a
// list lives in small index shards that are cut before they get near the
// document budget.
//
//   ledger/<run>                        head { run_id, layout: 2, next, shards }
//   ledger/<run>:idx:<n>                { rows: { uid, id, rk?, aliases? }[] }
//   ledger/<run>/<uid>                  LedgerEntry (uid permanent, id a label)
//   findings/<run>:<review>             head { run_id, review_id, layout: 2, shards }
//   findings/<run>:<review>:idx:<n>     { rows: { fid, rk?, lid? }[] }
//   findings/<run>/<fid>                Finding
//   sweep/<run>:<review>                head { run_id, review_id, layout: 2, shards }
//   sweep/<run>:<review>:idx:<n>        { rows: { fid }[] }
//   sweep/<run>:<review>/<fid>          SweepItem
//   intent/<run>/<id>                   a multi-record write in progress
//
// ALLOCATE FIRST: a new ledger entry's uid and display id are reserved by
// ONE index write, keyed by (review, role, fingerprint), before the finding
// or the entry is written; a retry with the same key gets the same
// reservation. A write that touches more than one record first stores an
// INTENT naming every operation, then applies them, then deletes the intent;
// `repairIntents` (each tick, and on resume) finishes any intent left behind.
// Every operation is idempotent, so finishing one twice changes nothing.
//
// A legacy run (one ledger document, one findings document per review, one
// sweep document per review) is READ-ONLY until the owner migrates it
// (legacy.ts, migrate.ts): the readers below serve the old documents as they
// are, and every write refuses with LEGACY_MESSAGE.

import { beginReadCache, endReadCache, setWriteHook, storeDelete, storeGet, storeGetFresh, storeList, storePut } from "./host";
import { isBusyError, isLockedNow, pause, runLocked, setLockHooks, unlocked } from "./lock";
import { ledgerId as displayIdOf } from "./rules";
import { StorageError, assertFits, docBytes, nowIso } from "./store";
import { type Finding, type LedgerDoc, type LedgerEntry, type LedgerLite, LIMITS } from "./types";
import { LEGACY_MESSAGE, beginLegacyScope, endLegacyScope, isLegacyHead } from "./legacy";

const LEDGER_C = "ledger";
const FINDINGS_C = "findings";
const SWEEP_C = "sweep";
export const INTENT = "intent";

/// An index shard is cut well before the document budget (250 KB).
export const INDEX_SHARD_BYTES = 48000;
/// The layout version a migrated or new run's heads carry.
export const LAYOUT = 2;

export function isObj(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function rand36(n: number): string {
  let s = "";
  while (s.length < n) s += Math.floor(Math.random() * 0x100000000).toString(36);
  return s.slice(0, n);
}

/// A permanent ledger uid.
export function newUid(): string {
  return `le_${rand36(12)}`;
}

/// A short stable hash (FNV-1a, two lanes) for reservation keys.
export function shortHash(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c ^ (a & 0xff), 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/// The reservation key of a new finding: one per (review, role, fingerprint)
/// and, for a computed one, per engine fact.
export function reservationKey(reviewId: string, role: string, fp: string, computedId?: string | null): string {
  return shortHash(`${reviewId}|${role}|${fp}|${computedId ?? ""}`);
}

// ── Raw access with a per-dispatch cache ─────────────────────────────────────
// One hook dispatch reads the same index and records many times; the read
// cache in host.ts (on only inside a dispatch, lib.ts) keeps that to one host
// call each. It is write-through, and dropped when the dispatch ends. The
// ledger's index is also kept DERIVED for the dispatch (`ledgerIndex`): a
// room view resolves a channel per member per channel, and re-parsing a
// legacy ledger document of hundreds of entries for each was quadratic.
// The digests (below) are kept parsed the same way (`memo`).

let scoped = false;
/// runId → the ledger's rows and lookup maps, for this dispatch.
const derived = new Map<string, LedgerIndex>();

export function beginStorageScope(): void {
  scoped = true;
  derived.clear();
  memo.clear();
  beginReadCache();
  beginLegacyScope();
}

/// The lock was just taken (lock.ts): nothing read before counts.
setLockHooks({
  fresh: () => {
    if (scoped) beginStorageScope();
  },
  takeover: (runId) => void repairIntents(runId),
});

export function endStorageScope(): void {
  scoped = false;
  derived.clear();
  memo.clear();
  endReadCache();
  endLegacyScope();
}

/// A write to a ledger head or index shard drops the derived index of its
/// run (an entry record is not part of it).
function touched(c: string, k: string): void {
  if (c !== LEDGER_C || !derived.size || String(k ?? "").includes("/")) return;
  derived.delete(String(k ?? "").split(":")[0]);
}

export function rget(c: string, k: string): any {
  return storeGet(c, k) ?? null;
}

export function rput(c: string, k: string, data: unknown): void {
  assertFits(c, k, data);
  rputRaw(c, k, data);
}

/// A write without the size check: only for putting back a document the
/// store itself held (a migration's restore), which may sit between this
/// plugin's budget and core's cap.
export function rputRaw(c: string, k: string, data: unknown): void {
  touched(c, k);
  try {
    storePut(c, k, data);
  } catch (e) {
    if (e instanceof StorageError || isBusyError(e)) throw e;
    throw new StorageError(`writing ${c}/${k} failed: ${errText(e)}`);
  }
}

export function rdel(c: string, k: string): void {
  touched(c, k);
  try {
    storeDelete(c, k);
  } catch (e) {
    if (e instanceof StorageError || isBusyError(e)) throw e;
    throw new StorageError(`deleting ${c}/${k} failed: ${errText(e)}`);
  }
}

// ── Sharded indexes ─────────────────────────────────────────────────────────

export interface Shards {
  head: any;
  rows: any[][];
}

export function shardKey(base: string, n: number): string {
  return `${base}:idx:${n}`;
}

/// The head and every shard of an index. Shards past the head's count are
/// probed too, so a shard written before its head update is never lost.
export function readShards(c: string, base: string): Shards {
  const head = rget(c, base);
  const declared = isObj(head) ? Number(head.shards) || 0 : 0;
  const rows: any[][] = [];
  for (let n = 0; n < 100000; n++) {
    const v = rget(c, shardKey(base, n));
    if (!isObj(v) || !Array.isArray(v.rows)) {
      if (n >= declared) break;
      rows.push([]);
      continue;
    }
    rows.push(v.rows);
  }
  return { head, rows };
}

/// Pack rows into shards that each stay under INDEX_SHARD_BYTES. Linear: a
/// shard's size is kept as a running sum (`{"rows":[` + rows joined by `,` +
/// `]}`), each row serialised once, so the shards are exactly those of
/// measuring `{ rows: [...cur, row] }` for every row.
const EMPTY_INDEX_BYTES = docBytes({ rows: [] });

export function packRows(rows: any[]): any[][] {
  const out: any[][] = [[]];
  let bytes = EMPTY_INDEX_BYTES;
  for (const row of rows) {
    const cur = out[out.length - 1];
    // As an array element (undefined serialises as null there).
    const b = docBytes([row]) - 2;
    if (cur.length && bytes + 1 + b > INDEX_SHARD_BYTES) {
      out.push([row]);
      bytes = EMPTY_INDEX_BYTES + b;
    } else {
      bytes += (cur.length ? 1 : 0) + b;
      cur.push(row);
    }
  }
  return out[0].length ? out : [];
}

/// Rewrite a whole index (migration only): the shards, stale shards beyond
/// them, then the head.
export function writeIndex(c: string, base: string, rows: any[], head: Record<string, unknown>): number {
  const packed = packRows(rows);
  const old = readShards(c, base).rows.length;
  packed.forEach((r, n) => rput(c, shardKey(base, n), { rows: r }));
  for (let n = packed.length; n < old; n++) rdel(c, shardKey(base, n));
  rput(c, base, { ...head, layout: LAYOUT, shards: packed.length });
  dropDigest(c, base);
  return packed.length;
}

// ── Operations and intents ──────────────────────────────────────────────────

export type Op =
  | { op: "put"; c: string; k: string; d: unknown }
  | { op: "del"; c: string; k: string }
  /// Append `row` to the index at `base` unless a row with the same
  /// `row[field]` is already there (idempotent).
  | { op: "append"; c: string; base: string; field: string; row: Record<string, unknown>; head: Record<string, unknown> };

function applyAppend(o: Extract<Op, { op: "append" }>): void {
  const sh = readShards(o.c, o.base);
  if (isLegacyHead(sh.head)) {
    throw new StorageError(`${o.c}/${o.base} is still in the old layout; it must be migrated before it is written`);
  }
  const key = o.row[o.field];
  if (sh.rows.some((rs) => rs.some((r) => isObj(r) && r[o.field] === key))) return;
  const last = sh.rows.length - 1;
  if (last >= 0) {
    const next = [...sh.rows[last], o.row];
    if (docBytes({ rows: next }) <= INDEX_SHARD_BYTES) {
      rput(o.c, shardKey(o.base, last), { rows: next });
      if (!isObj(sh.head) || Number(sh.head.shards) !== sh.rows.length) {
        rput(o.c, o.base, { ...(isObj(sh.head) ? sh.head : o.head), layout: LAYOUT, shards: sh.rows.length });
      }
      return;
    }
  }
  rput(o.c, shardKey(o.base, sh.rows.length), { rows: [o.row] });
  rput(o.c, o.base, { ...(isObj(sh.head) ? sh.head : o.head), layout: LAYOUT, shards: sh.rows.length + 1 });
}

export function applyOp(o: Op): void {
  if (o.op === "put") rput(o.c, o.k, o.d);
  else if (o.op === "del") rdel(o.c, o.k);
  else applyAppend(o);
}

function validOp(o: any): boolean {
  if (!isObj(o) || typeof o.c !== "string") return false;
  if (o.op === "put") return typeof o.k === "string" && o.d !== undefined;
  if (o.op === "del") return typeof o.k === "string";
  if (o.op === "append") return typeof o.base === "string" && typeof o.field === "string" && isObj(o.row) && isObj(o.head);
  return false;
}

/// Apply a multi-record write all-or-nothing: every document is size-checked
/// first (a StorageError then writes nothing), an intent naming every
/// operation is stored, the operations run, and the intent is deleted. A
/// failure half-way leaves the intent for `repairIntents` to finish.
export function commitWrites(runId: string, label: string, ops: Op[]): void {
  for (const o of ops) if (o.op === "put") assertFits(o.c, o.k, o.d);
  if (ops.length <= 1) {
    ops.forEach(applyOp);
    return;
  }
  const id = `in${Date.now().toString(36)}${rand36(6)}`;
  const key = `${runId}/${id}`;
  const intent = { run_id: runId, id, label, at: nowIso(), ops };
  assertFits(INTENT, key, intent);
  rput(INTENT, key, intent);
  batchDigests(() => {
    for (const o of ops) applyOp(o);
  });
  rdel(INTENT, key);
}

/// `commitWrites` when its intent fits one document; otherwise (a write of
/// many large records at once, such as a new fix desk round) the operations
/// run in the order given, which the caller arranges so that a record is
/// written before the index row or head that announces it.
export function commitOrdered(runId: string, label: string, ops: Op[]): void {
  for (const o of ops) if (o.op === "put") assertFits(o.c, o.k, o.d);
  const probe = { run_id: runId, id: "in000000000000000", label, at: nowIso(), ops };
  if (ops.length <= 1 || docBytes(probe) <= INDEX_SHARD_BYTES * 4) {
    commitWrites(runId, label, ops);
    return;
  }
  batchDigests(() => {
    for (const o of ops) applyOp(o);
  });
}
/// Intents of the run still in the store (a write that did not finish).
export function pendingIntents(runId: string): { key: string; value: any }[] {
  let items: { key: string; value: any }[] = [];
  try {
    items = storeList(INTENT);
  } catch (_e) {
    return [];
  }
  return items.filter((i) => typeof i.key === "string" && i.key.startsWith(`${runId}/`));
}

/// The intents a DEAD call left: a call that is writing right now has one for
/// a moment too. For a reader without the lock.
export function abandonedIntents(runId: string): { key: string; value: any }[] {
  const first = pendingIntents(runId);
  if (!first.length || !unlocked(runId) || !isLockedNow(runId)) return first;
  pause(1000);
  const still = new Set(first.map((i) => i.key));
  return pendingIntents(runId).filter((i) => still.has(i.key));
}

/// Finish every half-done write of the run, deterministically: a well-formed
/// intent is rolled FORWARD (each operation is idempotent; a record changed
/// since the intent was written is left alone), a malformed one is dropped
/// (rolled back: its records were never announced by an index).
export function repairIntents(runId: string): { finished: string[]; discarded: string[] } {
  const finished: string[] = [];
  const discarded: string[] = [];
  for (const { key, value } of pendingIntents(runId)) {
    if (!isObj(value) || !Array.isArray(value.ops) || !value.ops.every(validOp)) {
      rdel(INTENT, key);
      discarded.push(key);
      continue;
    }
    const at = typeof value.at === "string" ? value.at : "";
    batchDigests(() => {
      for (const o of value.ops as Op[]) {
        if (o.op === "put" && isObj(o.d) && typeof o.d.updated_at === "string") {
          const cur = rget(o.c, o.k);
          if (isObj(cur) && typeof cur.updated_at === "string" && cur.updated_at > at) continue;
        }
        applyOp(o);
      }
    });
    rdel(INTENT, key);
    finished.push(key);
  }
  return { finished, discarded };
}

// ── Legacy reads ────────────────────────────────────────────────────────────
// The old single ledger document, read as it is. Its entries carry no uid:
// the display id stands in (it is also the old room channel key).

// ── The ledger ──────────────────────────────────────────────────────────────

export interface LedgerRow {
  uid: string;
  id: string;
  /// Reservation key (reservationKey) of the finding that opened it.
  rk?: string;
  aliases?: string[];
}

export function ledgerEntryKey(runId: string, uid: string): string {
  return `${runId}/${uid}`;
}

const BASE = Symbol("records.base");

function numOf(id: unknown): number {
  const m = /^SB-F(\d+)$/.exec(String(id ?? ""));
  return m ? Number(m[1]) : 0;
}

function nextOf(head: any, rows: LedgerRow[]): number {
  let n = isObj(head) ? Number(head.next) || 1 : 1;
  for (const r of rows) {
    n = Math.max(n, numOf(r.id) + 1);
    for (const a of r.aliases ?? []) n = Math.max(n, numOf(a) + 1);
  }
  return n;
}

function legacyLedgerRows(head: any): LedgerRow[] {
  return Object.entries(head.entries as Record<string, LedgerEntry>)
    .map(([id, e]) => {
      const uid = isObj(e) && typeof e.uid === "string" && e.uid ? e.uid : id;
      const aliases = isObj(e) && Array.isArray(e.aliases) && e.aliases.length ? { aliases: e.aliases as string[] } : {};
      return { uid, id, ...aliases };
    })
    .sort((a, b) => numOf(a.id) - numOf(b.id) || a.id.localeCompare(b.id));
}

function ledgerShards(runId: string): Shards {
  const sh = readShards(LEDGER_C, runId);
  if (isLegacyHead(sh.head)) throw new StorageError(LEGACY_MESSAGE);
  return sh;
}

/// The ledger's rows with lookup maps; kept for the dispatch (`derived`).
interface LedgerIndex {
  /// The old single ledger document (read-only), or null.
  legacy: any | null;
  head: any;
  rows: LedgerRow[];
  byId: Map<string, LedgerRow>;
  byUid: Map<string, LedgerRow>;
  byAlias: Map<string, LedgerRow>;
}

function ledgerIndex(runId: string): LedgerIndex {
  const hit = scoped ? derived.get(runId) : undefined;
  if (hit) return hit;
  const head = rget(LEDGER_C, runId);
  const legacy = isLegacyHead(head) ? head : null;
  const rows = legacy
    ? legacyLedgerRows(legacy)
    : (ledgerShards(runId).rows.flat().filter((r) => isObj(r) && typeof r.uid === "string") as LedgerRow[]);
  const byId = new Map<string, LedgerRow>();
  const byUid = new Map<string, LedgerRow>();
  const byAlias = new Map<string, LedgerRow>();
  // The first row wins, as a front-to-back search would find it.
  for (const r of rows) {
    if (!byId.has(r.id)) byId.set(r.id, r);
    if (!byUid.has(r.uid)) byUid.set(r.uid, r);
    for (const a of r.aliases ?? []) if (!byAlias.has(a)) byAlias.set(a, r);
  }
  const idx: LedgerIndex = { legacy, head, rows, byId, byUid, byAlias };
  if (scoped) derived.set(runId, idx);
  return idx;
}

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

/// The ledger's index rows in creation order (reserved ids included).
export function ledgerRows(runId: string): LedgerRow[] {
  return ledgerIndex(runId).rows.map((r) => ({ ...r, ...(r.aliases ? { aliases: [...r.aliases] } : {}) }));
}

/// The next display id number the ledger would give (its head's `next`,
/// never below a number any row or alias already holds): never a reused id.
export function ledgerNext(runId: string): number {
  const idx = ledgerIndex(runId);
  return nextOf(idx.legacy ?? idx.head, idx.rows);
}

/// The uid a reference names (display id, uid or alias), or null.
export function resolveUid(runId: string, ref: string): string | null {
  const want = String(ref ?? "").trim();
  if (!want) return null;
  const idx = ledgerIndex(runId);
  const row = idx.byId.get(want) ?? idx.byUid.get(want) ?? idx.byAlias.get(want);
  return row ? row.uid : null;
}

/// One entry by display id, uid or alias.
export function getLedgerEntry(runId: string, ref: string): LedgerEntry | null {
  const uid = resolveUid(runId, ref);
  if (!uid) return null;
  const idx = ledgerIndex(runId);
  if (idx.legacy) {
    const row = idx.byUid.get(uid);
    const e = row ? idx.legacy.entries[row.id] : null;
    return isObj(e) ? (clone(e) as LedgerEntry) : null;
  }
  const v = rget(LEDGER_C, ledgerEntryKey(runId, uid));
  return isObj(v) ? (v as LedgerEntry) : null;
}

/// The run's ledger, keyed by display id, the same shape as before 1.8.0.
/// Every entry carries its `uid`. A reserved id whose entry was never written
/// is not shown (and never reused).
export function getLedger(runId: string): LedgerDoc {
  const idx = ledgerIndex(runId);
  if (idx.legacy) {
    const all = clone(idx.legacy.entries) as Record<string, LedgerEntry>;
    const entries: Record<string, LedgerEntry> = {};
    for (const r of idx.rows) entries[r.id] = all[r.id];
    return { run_id: runId, entries, next: nextOf(idx.legacy, idx.rows) };
  }
  const rows = idx.rows;
  const entries: Record<string, LedgerEntry> = {};
  const base = new Map<string, string>();
  for (const row of rows) {
    const v = rget(LEDGER_C, ledgerEntryKey(runId, row.uid));
    if (!isObj(v)) continue;
    entries[row.id] = v as LedgerEntry;
    base.set(row.uid, JSON.stringify(v));
  }
  const doc: LedgerDoc = { run_id: runId, entries, next: nextOf(idx.head, rows) };
  Object.defineProperty(doc, BASE, { value: base, enumerable: false });
  return doc;
}

function ledgerHead(runId: string, next: number, shards: number): Record<string, unknown> {
  return { run_id: runId, layout: LAYOUT, next, shards };
}

/// Write the entries the caller changed (against what `getLedger` read) and
/// index any entry it added. Untouched entries are not written, so two
/// callers that changed different entries never overwrite each other.
export function putLedger(doc: LedgerDoc): void {
  batchDigests(() => putLedgerNow(doc));
}

function putLedgerNow(doc: LedgerDoc): void {
  const runId = doc.run_id;
  const sh = ledgerShards(runId);
  const byId = new Map<string, LedgerRow>();
  for (const r of sh.rows.flat()) if (isObj(r) && typeof r.uid === "string") byId.set(r.id, r as LedgerRow);
  const base: Map<string, string> | undefined = (doc as any)[BASE];
  let shardsChanged = false;
  for (const [id, raw] of Object.entries(doc.entries)) {
    let row = byId.get(id);
    if (!row) {
      row = { uid: raw.uid || newUid(), id };
      applyAppend({ op: "append", c: LEDGER_C, base: runId, field: "uid", row: { ...row }, head: ledgerHead(runId, 1, 0) });
      byId.set(id, row);
      shardsChanged = true;
    }
    raw.uid = row.uid;
    if (raw.id !== id) raw.id = id;
    const json = JSON.stringify(raw);
    if (base && base.get(row.uid) === json) continue;
    rput(LEDGER_C, ledgerEntryKey(runId, row.uid), raw);
    base?.set(row.uid, json);
  }
  const fresh = shardsChanged ? readShards(LEDGER_C, runId) : sh;
  const next = Math.max(nextOf(fresh.head, [...byId.values()]), Number(doc.next) || 1);
  if (!isObj(fresh.head) || Number(fresh.head.next) !== next || Number(fresh.head.shards) !== fresh.rows.length) {
    rput(LEDGER_C, runId, ledgerHead(runId, next, fresh.rows.length));
  }
  doc.next = next;
}

/// The operation that writes one entry record (part of an intent).
export function ledgerEntryPut(runId: string, entry: LedgerEntry): Op {
  if (!entry.uid) throw new Error(`ledger entry ${entry.id} has no uid`);
  return { op: "put", c: LEDGER_C, k: ledgerEntryKey(runId, entry.uid), d: entry };
}

/// Write one entry record (it must already be indexed).
export function saveLedgerEntry(runId: string, entry: LedgerEntry): void {
  applyOp(ledgerEntryPut(runId, entry));
}

/// RESERVE a new entry's uid and display id with one index write, keyed by
/// the finding's reservation key. A retry with the same key gets the same
/// row back and writes nothing.
export function reserveLedgerRow(runId: string, rk: string): { row: LedgerRow; created: boolean } {
  const sh = ledgerShards(runId);
  const rows = sh.rows.flat().filter((r) => isObj(r) && typeof r.uid === "string") as LedgerRow[];
  const found = rows.find((r) => r.rk === rk);
  if (found) return { row: found, created: false };
  if (rows.length >= LIMITS.ledger) {
    throw new Error(`run ${runId} already holds ${rows.length} ledger entries, the limit for one run`);
  }
  const next = nextOf(sh.head, rows);
  const row: LedgerRow = { uid: newUid(), id: displayIdOf(next), rk };
  // THE reservation: one shard write (a new shard when the last one is full).
  const last = sh.rows.length - 1;
  const fits = last >= 0 && docBytes({ rows: [...sh.rows[last], row] }) <= INDEX_SHARD_BYTES;
  const n = fits ? last : sh.rows.length;
  rput(LEDGER_C, shardKey(runId, n), { rows: fits ? [...sh.rows[last], row] : [row] });
  // The head only caches `next` and the shard count (both are derived from
  // the shards on read), so it is written when a shard is added, and a
  // failure here loses nothing.
  if (!fits || !isObj(sh.head)) {
    try {
      rput(LEDGER_C, runId, ledgerHead(runId, next + 1, n + 1));
    } catch (_e) {
      // derived on the next read
    }
  }
  return { row, created: true };
}

// ── Findings ────────────────────────────────────────────────────────────────

export interface FindingRow {
  fid: string;
  rk?: string;
  /// The ledger uid it is recorded against.
  lid?: string;
}

export function findingsHeadKey(runId: string, reviewId: string): string {
  return `${runId}:${reviewId}`;
}

export function findingKey(runId: string, fid: string): string {
  return `${runId}/${fid}`;
}

/// The index, or (a legacy review, read-only) the old document's items.
function findingShards(runId: string, reviewId: string): Shards | Finding[] {
  const key = findingsHeadKey(runId, reviewId);
  const head = rget(FINDINGS_C, key);
  if (isLegacyHead(head)) return Array.isArray(head.items) ? (head.items as Finding[]) : [];
  return readShards(FINDINGS_C, key);
}

export function findingRows(runId: string, reviewId: string): FindingRow[] {
  const sh = findingShards(runId, reviewId);
  if (Array.isArray(sh)) return sh.map((f) => ({ fid: f.id }));
  return sh.rows.flat().filter((r) => isObj(r) && typeof r.fid === "string") as FindingRow[];
}

/// A review's findings in the order they were recorded.
export function getFindings(runId: string, reviewId: string): Finding[] {
  const sh = findingShards(runId, reviewId);
  if (Array.isArray(sh)) return sh;
  const out: Finding[] = [];
  const rows = sh.rows.flat();
  for (const r of rows) {
    if (!isObj(r) || typeof r.fid !== "string") continue;
    const v = rget(FINDINGS_C, findingKey(runId, r.fid));
    if (isObj(v)) out.push(v as Finding);
  }
  return out;
}

/// The finding already recorded under this reservation key, if any.
export function findingByRk(runId: string, reviewId: string, rk: string): Finding | null {
  const row = findingRows(runId, reviewId).find((r) => r.rk === rk);
  if (!row) return null;
  const v = rget(FINDINGS_C, findingKey(runId, row.fid));
  return isObj(v) ? (v as Finding) : null;
}

/// The operations that record one finding: its record, then its index row.
export function findingOps(runId: string, reviewId: string, f: Finding, rk: string | null): Op[] {
  return [
    { op: "put", c: FINDINGS_C, k: findingKey(runId, f.id), d: f },
    {
      op: "append",
      c: FINDINGS_C,
      base: findingsHeadKey(runId, reviewId),
      field: "fid",
      row: { fid: f.id, ...(rk ? { rk } : {}), ...(f.ledger_uid ? { lid: f.ledger_uid } : {}) },
      head: { run_id: runId, review_id: reviewId, layout: LAYOUT, shards: 0 },
    },
  ];
}

/// Write a review's findings (tests, and the rare caller that edits one):
/// new ones are recorded and indexed, changed ones rewritten.
export function putFindings(runId: string, reviewId: string, items: Finding[]): void {
  const have = new Map(findingRows(runId, reviewId).map((r) => [r.fid, r]));
  for (const f of items) {
    if (!have.has(f.id)) {
      if (!f.ledger_uid && f.ledger_id) f.ledger_uid = resolveUid(runId, f.ledger_id) ?? undefined;
      commitWrites(runId, `finding ${f.id}`, findingOps(runId, reviewId, f, null));
      continue;
    }
    const cur = rget(FINDINGS_C, findingKey(runId, f.id));
    if (JSON.stringify(cur) !== JSON.stringify(f)) rput(FINDINGS_C, findingKey(runId, f.id), f);
  }
}

// ── Issue sweeps ────────────────────────────────────────────────────────────

export function sweepHeadKey(runId: string, reviewId: string): string {
  return `${runId}:${reviewId}`;
}

export function sweepItemKey(runId: string, reviewId: string, fid: string): string {
  return `${runId}:${reviewId}/${fid}`;
}

/// A review's sweep items in creation order, each with the JSON it was read
/// as (so a write only touches the items that changed).
export function readSweepItems(runId: string, reviewId: string): { items: any[]; base: Map<string, string> } {
  const key = sweepHeadKey(runId, reviewId);
  const head = rget(SWEEP_C, key);
  const base = new Map<string, string>();
  // A legacy review is read as it is (read-only: its run is frozen).
  if (isLegacyHead(head)) return { items: Array.isArray(head.items) ? (head.items as any[]) : [], base };
  const items: any[] = [];
  const rows = readShards(SWEEP_C, key).rows.flat();
  for (const r of rows) {
    if (!isObj(r) || typeof r.fid !== "string") continue;
    const v = rget(SWEEP_C, sweepItemKey(runId, reviewId, r.fid));
    if (!isObj(v)) continue;
    items.push(v);
    base.set(r.fid, JSON.stringify(v));
  }
  return { items, base };
}

/// The operations that write one sweep item (and index it when new).
export function sweepItemOps(runId: string, reviewId: string, item: { finding_id: string }, isNew: boolean): Op[] {
  const ops: Op[] = [{ op: "put", c: SWEEP_C, k: sweepItemKey(runId, reviewId, item.finding_id), d: item }];
  if (isNew) {
    ops.push({
      op: "append",
      c: SWEEP_C,
      base: sweepHeadKey(runId, reviewId),
      field: "fid",
      row: { fid: item.finding_id },
      head: { run_id: runId, review_id: reviewId, layout: LAYOUT, shards: 0 },
    });
  }
  return ops;
}

/// The operations for every item that changed since it was read.
export function changedSweepOps(runId: string, reviewId: string, items: { finding_id: string }[], base: Map<string, string>): Op[] {
  const ops: Op[] = [];
  for (const item of items) {
    const json = JSON.stringify(item);
    const was = base.get(item.finding_id);
    if (was === json) continue;
    ops.push(...sweepItemOps(runId, reviewId, item, was === undefined));
  }
  return ops;
}
// ── Digests ───────────────────────────────────────────────────────────────
// What every count, list and "who owes what" question needs of a record,
// 64 records to a document, so a run of a thousand entries costs a few
// dozen reads and no record, and never a listing of a collection:
//
//   digest/<run>:ledger:<b>             { v, rows: uid → LedgerLite }
//   digest/<run>:findings:<review>:<b>  { v, rows: fid → FindingLite }
//   digest/<run>:sweep:<review>:<b>     { v, rows: fid → SweepLite }
//
// A record's bucket is its position in its index. A digest is a CACHE of the
// records, never the truth: a decision (an agreement, a status, a write) is
// always made on the record itself. It is built on first read, bucket by
// bucket, so an older run needs no migration and a call that is cut off goes
// on where it stopped; a record that is indexed but missing from its bucket
// is read and added. Every write to a record goes through host.ts, whose hook
// (`noteWrite`) refreshes its row. A call may be killed half-way, so a row
// can be left stale by a lost update: `healLedgerDigest` compares a few
// records with their rows on every tick of the page and the watchdog.

export const DIGEST = "digest";
const DIGEST_V = 1;
export const DIGEST_ROWS = 64;

export interface FindingLite {
  id: string;
  ledger_id: string;
  ledger_uid?: string;
  role: string;
  pane: number;
  severity: Finding["severity"];
  computed: boolean;
  computed_id?: string | null;
  /// The display id it carried before the storage migration.
  ledger_alias?: string | null;
}

/// A sweep item without its texts: who owes which panes.
export interface SweepLite {
  finding_id: string;
  ledger_id: string;
  ledger_uid?: string;
  role: string;
  origin: number;
  left: { limit: number; hits: number[] };
  right: { limit: number; hits: number[] };
  /// The answered panes (pane index as a string key).
  answers: Record<string, true>;
}

function ledgerLiteOf(e: LedgerEntry): LedgerLite {
  const p = e.pending_resolution;
  const s = e.settled;
  return {
    id: e.id,
    ...(e.uid ? { uid: e.uid } : {}),
    ...(e.aliases?.length ? { aliases: e.aliases } : {}),
    ...(e.provenance ? { provenance: e.provenance } : {}),
    status: e.status,
    role: e.role,
    pane: e.pane,
    severity: e.severity,
    message: e.message,
    fingerprint: e.fingerprint,
    first_review: e.first_review,
    last_review: e.last_review,
    regressions: e.regressions,
    updated_at: e.updated_at,
    ...(e.originator !== undefined ? { originator: e.originator } : {}),
    pending_resolution: p
      ? {
          id: p.id,
          status: p.status,
          proposer: p.proposer,
          at: p.at,
          notified: p.notified,
          nudges: p.nudges,
          ...(p.excused ? { excused: true } : {}),
          disputed: p.disputed,
          ...(p.dispute_ends !== undefined ? { dispute_ends: p.dispute_ends } : {}),
          ...(p.dispute_skip !== undefined ? { dispute_skip: p.dispute_skip } : {}),
          escalated: p.escalated,
        }
      : null,
    settled: s ? { status: s.status, kind: s.kind, at: s.at } : null,
    ...(e.arbitrated ? { arbitrated: e.arbitrated } : {}),
    ...(e.refused ? { refused: e.refused } : {}),
    ...(e.ruling ? { ruling: { ...e.ruling, text: e.ruling.text.slice(0, 160) } } : {}),
  };
}

function findingLiteOf(f: Finding): FindingLite {
  return {
    id: f.id,
    ledger_id: f.ledger_id,
    ...(f.ledger_uid ? { ledger_uid: f.ledger_uid } : {}),
    role: f.role,
    pane: f.pane,
    severity: f.severity,
    computed: f.computed === true,
    ...(f.computed_id ? { computed_id: f.computed_id } : {}),
    ...(f.ledger_alias ? { ledger_alias: f.ledger_alias } : {}),
  };
}

function sweepLiteOf(i: any): SweepLite {
  const answers: Record<string, true> = {};
  for (const k of Object.keys(isObj(i.answers) ? i.answers : {})) answers[k] = true;
  return {
    finding_id: i.finding_id,
    ledger_id: i.ledger_id,
    ...(i.ledger_uid ? { ledger_uid: i.ledger_uid } : {}),
    role: i.role,
    origin: i.origin,
    left: i.left,
    right: i.right,
    answers,
  };
}

interface Digested {
  run: string;
  /// The same digest from what the store holds by then.
  again: () => Digested;
  /// `digest` key without the bucket number.
  base: string;
  c: string;
  /// Row ids in index order.
  ids: string[];
  key: (id: string) => string;
  lite: (rec: any) => any;
}

/// digest base → its rows, for this dispatch. Readers never change a row.
const memo = new Map<string, Map<string, any>>();
/// Record writes of a multi-record write whose digest rows are written once,
/// together, when it ends (`batchDigests`).
let batch: Map<string, { c: string; k: string; data: unknown }> | null = null;

let readOnly = false;

/// Read digests without storing what had to be built: for a call that
/// writes nothing at all (an audit, a dry run, a refusal).
export function withoutDigestWrites<T>(fn: () => T): T {
  const was = readOnly;
  readOnly = true;
  try {
    return fn();
  } finally {
    readOnly = was;
  }
}

/// What a call that does not hold the run's lock had to build or found stale
/// in the digests: written at its end, under the lock, if nobody else has it
/// (`payDigestDebt`); else the next call does.
const debt = new Map<string, Map<string, () => void>>();

function owe(runId: string, key: string, pay: () => void): void {
  const of = debt.get(runId) ?? new Map<string, () => void>();
  of.set(key, pay);
  debt.set(runId, of);
}

export function payDigestDebt(): void {
  for (const [runId, jobs] of [...debt]) {
    debt.delete(runId);
    try {
      runLocked(runId, 0, () => jobs.forEach((pay) => pay()));
    } catch (_e) {
      // a digest costs only speed
    }
  }
}

const ledgerBase = (runId: string) => `${runId}:ledger`;
const reviewBase = (c: string, runReview: string) => `${runReview.replace(":", `:${c}:`)}`;

function ledgerDigest(runId: string): Digested {
  return { run: runId, again: () => ledgerDigest(runId), base: ledgerBase(runId), c: LEDGER_C, ids: ledgerIndex(runId).rows.map((r) => r.uid), key: (id) => ledgerEntryKey(runId, id), lite: ledgerLiteOf };
}

function findingDigest(runId: string, reviewId: string): Digested {
  return {
    run: runId,
    again: () => findingDigest(runId, reviewId),
    base: reviewBase(FINDINGS_C, findingsHeadKey(runId, reviewId)),
    c: FINDINGS_C,
    ids: findingRows(runId, reviewId).map((r) => r.fid),
    key: (id) => findingKey(runId, id),
    lite: findingLiteOf,
  };
}

function sweepDigest(runId: string, reviewId: string): Digested {
  const rows = readShards(SWEEP_C, sweepHeadKey(runId, reviewId)).rows.flat();
  return {
    run: runId,
    again: () => sweepDigest(runId, reviewId),
    base: reviewBase(SWEEP_C, sweepHeadKey(runId, reviewId)),
    c: SWEEP_C,
    ids: rows.filter((r) => isObj(r) && typeof r.fid === "string").map((r) => r.fid),
    key: (id) => sweepItemKey(runId, reviewId, id),
    lite: sweepLiteOf,
  };
}

function bucketRows(doc: any): Record<string, any> | null {
  return isObj(doc) && doc.v === DIGEST_V && isObj(doc.rows) ? doc.rows : null;
}

/// A digest write that is refused (a frozen run) or fails costs only speed:
/// the rows are read from the records again.
function putBucket(key: string, rows: Record<string, any>): void {
  try {
    storePut(DIGEST, key, { v: DIGEST_V, rows });
  } catch (_e) {
    // built again on the next read
  }
}

function readDigest(d: Digested): Map<string, any> {
  if (batch?.size) flushBatch();
  const hit = scoped ? memo.get(d.base) : undefined;
  if (hit) return hit;
  const out = new Map<string, any>();
  for (let b = 0; b * DIGEST_ROWS < d.ids.length; b++) {
    const ids = d.ids.slice(b * DIGEST_ROWS, (b + 1) * DIGEST_ROWS);
    const key = `${d.base}:${b}`;
    const rows = bucketRows(rget(DIGEST, key)) ?? {};
    const added: Record<string, any> = {};
    for (const id of ids) {
      if (!isObj(rows[id])) {
        const rec = rget(d.c, d.key(id));
        if (!isObj(rec)) continue; // reserved, never written
        rows[id] = added[id] = d.lite(rec);
      }
      out.set(id, rows[id]);
    }
    if (!readOnly && Object.keys(added).length && unlocked(d.run)) owe(d.run, d.base, () => void readDigest(d.again()));
    else if (!readOnly && Object.keys(added).length) {
      // Another call may have written the bucket meanwhile: only add.
      putBucket(key, { ...added, ...(bucketRows(storeGetFresh(DIGEST, key)) ?? {}) });
    }
  }
  if (scoped) memo.set(d.base, out);
  return out;
}

/// Forget a digest whose index was rewritten: the positions changed.
function dropDigest(c: string, indexBase: string): void {
  const base = c === LEDGER_C ? ledgerBase(indexBase) : reviewBase(c, indexBase);
  memo.delete(base);
  for (let b = 0; rget(DIGEST, `${base}:${b}`); b++) rdel(DIGEST, `${base}:${b}`);
}

/// The digest a record belongs to, or null (not indexed yet: the next read
/// adds it).
function digestOf(c: string, k: string): { d: Digested; id: string } | null {
  // A digest nobody has read yet is not there to be refreshed (a migration
  // writes thousands of records before the first read).
  const there = (base: string) => memo.has(base) || rget(DIGEST, `${base}:0`) !== null;
  const slash = k.indexOf("/");
  const head = k.slice(0, slash);
  const id = k.slice(slash + 1);
  if (c === LEDGER_C) return there(ledgerBase(head)) ? { d: ledgerDigest(head), id } : null;
  if (c === SWEEP_C && !there(reviewBase(c, head))) return null;
  if (c === SWEEP_C) return { d: sweepDigest(head.split(":")[0], head.slice(head.indexOf(":") + 1)), id };
  const run = rget("runs", head);
  for (const rv of [...(isObj(run) && Array.isArray(run.review_ids) ? run.review_ids : [])].reverse()) {
    if (!there(reviewBase(c, findingsHeadKey(head, rv)))) continue;
    const d = findingDigest(head, rv);
    if (d.ids.includes(id)) return { d, id };
  }
  return null;
}

function refreshDigests(writes: Iterable<{ c: string; k: string; data: unknown }>): void {
  try {
    refreshRows(writes);
  } catch (_e) {
    // The records are written; a digest that could not follow is healed.
    memo.clear();
  }
}

function refreshRows(writes: Iterable<{ c: string; k: string; data: unknown }>): void {
  const buckets = new Map<string, Record<string, any>>();
  for (const w of writes) {
    const at = digestOf(w.c, w.k);
    const pos = at ? at.d.ids.indexOf(at.id) : -1;
    if (!at || pos < 0) continue;
    const lite = isObj(w.data) ? at.d.lite(w.data) : null;
    const kept = memo.get(at.d.base);
    if (lite) kept?.set(at.id, lite);
    else kept?.delete(at.id);
    const key = `${at.d.base}:${Math.floor(pos / DIGEST_ROWS)}`;
    const rows = buckets.get(key) ?? {};
    rows[at.id] = lite;
    buckets.set(key, rows);
  }
  for (const [key, rows] of buckets) {
    const cur = bucketRows(storeGetFresh(DIGEST, key));
    if (!cur) continue; // never read yet: built then
    for (const [id, lite] of Object.entries(rows)) {
      if (lite) cur[id] = lite;
      else delete cur[id];
    }
    putBucket(key, cur);
  }
}

function flushBatch(): void {
  const writes = batch;
  if (!writes?.size) return;
  batch = new Map();
  refreshDigests(writes.values());
}

/// Run a write of several records with their digest rows written once at the
/// end (or before the next digest read inside it).
export function batchDigests<T>(fn: () => T): T {
  if (batch) return fn();
  batch = new Map();
  try {
    return fn();
  } finally {
    try {
      flushBatch();
    } finally {
      batch = null;
    }
  }
}

function noteWrite(c: string, k: string, data: unknown): void {
  if (c !== LEDGER_C && c !== FINDINGS_C && c !== SWEEP_C) return;
  if (!k.includes("/")) {
    // An index head or shard: positions may have grown.
    const [runId, second] = k.split(":");
    memo.delete(c === LEDGER_C ? ledgerBase(runId) : `${runId}:${c}:${second}`);
    return;
  }
  if (batch) batch.set(`${c}\u0001${k}`, { c, k, data });
  else refreshDigests([{ c, k, data }]);
}

setWriteHook(noteWrite);

/// Every ledger entry in creation order, without its long texts. READ-ONLY:
/// the rows are shared for the dispatch, and may be a moment old; read the
/// record (`getLedgerEntry`) before deciding or writing anything.
export function ledgerLite(runId: string): LedgerLite[] {
  const idx = ledgerIndex(runId);
  if (idx.legacy) return idx.rows.map((r) => idx.legacy.entries[r.id]).filter(isObj).map((e) => ledgerLiteOf(e as LedgerEntry));
  return [...readDigest(ledgerDigest(runId)).values()];
}

/// The same rows by display id.
export function ledgerLiteMap(runId: string): Record<string, LedgerLite> {
  return Object.fromEntries(ledgerLite(runId).map((e) => [e.id, e]));
}

/// A review's findings in the order they were recorded, without their texts.
export function findingsLite(runId: string, reviewId: string): FindingLite[] {
  const sh = findingShards(runId, reviewId);
  if (Array.isArray(sh)) return sh.map(findingLiteOf);
  return [...readDigest(findingDigest(runId, reviewId)).values()];
}

/// A review's sweep items in creation order, without their texts.
export function sweepsLite(runId: string, reviewId: string): SweepLite[] {
  const head = rget(SWEEP_C, sweepHeadKey(runId, reviewId));
  if (isLegacyHead(head)) return (Array.isArray(head.items) ? head.items : []).filter(isObj).map(sweepLiteOf);
  return [...readDigest(sweepDigest(runId, reviewId)).values()];
}

/// The full findings with these ids, one keyed read each, in the given order.
export function findingsById(runId: string, reviewId: string, fids: string[]): Finding[] {
  const sh = findingShards(runId, reviewId);
  if (Array.isArray(sh)) {
    const byId = new Map(sh.map((f) => [f.id, f]));
    return fids.map((id) => byId.get(id)).filter((f): f is Finding => !!f);
  }
  return fids.map((id) => rget(FINDINGS_C, findingKey(runId, id))).filter(isObj) as Finding[];
}

/// The findings a review sweeps, from the sweep's index alone.
export function sweepFids(runId: string, reviewId: string): string[] {
  const head = rget(SWEEP_C, sweepHeadKey(runId, reviewId));
  if (isLegacyHead(head)) return (Array.isArray(head.items) ? head.items : []).filter(isObj).map((i: any) => String(i.finding_id ?? ""));
  return sweepDigest(runId, reviewId).ids;
}

/// One sweep item as it is stored.
export function readSweepItem(runId: string, reviewId: string, fid: string): any | null {
  const head = rget(SWEEP_C, sweepHeadKey(runId, reviewId));
  if (isLegacyHead(head)) return (Array.isArray(head.items) ? head.items : []).find((i: any) => i?.finding_id === fid) ?? null;
  return rget(SWEEP_C, sweepItemKey(runId, reviewId, fid));
}

/// JSON with the keys in order: core hands a document back with its keys
/// sorted, so equal rows may differ in key order. (Without this every check
/// rewrote its rows, and every write makes an open page ask again.)
function canonical(v: any): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (!isObj(v)) return JSON.stringify(v ?? null);
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

/// Compare `n` random entries with their digest rows and correct any that
/// differ (a row two concurrent calls wrote over each other).
export function healLedgerDigest(runId: string, n = 8): number {
  const idx = ledgerIndex(runId);
  if (idx.legacy || !idx.rows.length) return 0;
  const rows = readDigest(ledgerDigest(runId));
  const stale: { c: string; k: string; data: unknown }[] = [];
  for (let i = 0; i < Math.min(n, idx.rows.length); i++) {
    const uid = idx.rows[Math.floor(Math.random() * idx.rows.length)].uid;
    const k = ledgerEntryKey(runId, uid);
    const rec = rget(LEDGER_C, k);
    if (isObj(rec) && canonical(ledgerLiteOf(rec as LedgerEntry)) !== canonical(rows.get(uid))) stale.push({ c: LEDGER_C, k, data: rec });
  }
  if (stale.length && unlocked(runId)) owe(runId, "stale", () => refreshDigests(stale.map((s) => ({ ...s, data: rget(s.c, s.k) }))));
  else if (stale.length) refreshDigests(stale);
  return stale.length;
}

/// Raw head and record access for migrate.ts.
export const COLLECTIONS = { LEDGER: LEDGER_C, FINDINGS: FINDINGS_C, SWEEP: SWEEP_C } as const;
export { isLegacyHead };
