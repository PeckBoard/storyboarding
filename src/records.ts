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

import { beginReadCache, endReadCache, prefetchCollection, storeDelete, storeGet, storeList, storePut } from "./host";
import { ledgerId as displayIdOf } from "./rules";
import { StorageError, assertFits, docBytes, nowIso } from "./store";
import { type Finding, type LedgerDoc, type LedgerEntry, LIMITS } from "./types";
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

let scoped = false;
/// runId → the ledger's rows and lookup maps, for this dispatch.
const derived = new Map<string, LedgerIndex>();

export function beginStorageScope(): void {
  scoped = true;
  derived.clear();
  beginReadCache();
  beginLegacyScope();
}

export function endStorageScope(): void {
  scoped = false;
  derived.clear();
  endReadCache();
  endLegacyScope();
}

/// A write to the ledger collection drops the derived index of its run.
function touched(c: string, k: string): void {
  if (c !== LEDGER_C || !derived.size) return;
  derived.delete(String(k ?? "").split(/[:/]/)[0]);
}

export function rget(c: string, k: string): any {
  return storeGet(c, k) ?? null;
}

/// Load a whole collection with one host call when a reader is about to read
/// at least `n` records of it one by one (inside a dispatch only).
export function prefetchIfMany(c: string, n: number): void {
  if (n >= PREFETCH_AT) prefetchCollection(c);
}

/// Records read one by one below this count; at or above it the collection
/// is listed once instead.
export const PREFETCH_AT = 16;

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
    if (e instanceof StorageError) throw e;
    throw new StorageError(`writing ${c}/${k} failed: ${errText(e)}`);
  }
}

export function rdel(c: string, k: string): void {
  touched(c, k);
  try {
    storeDelete(c, k);
  } catch (e) {
    if (e instanceof StorageError) throw e;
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
  for (const o of ops) applyOp(o);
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
  for (const o of ops) applyOp(o);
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
    for (const o of value.ops as Op[]) {
      if (o.op === "put" && isObj(o.d) && typeof o.d.updated_at === "string") {
        const cur = rget(o.c, o.k);
        if (isObj(cur) && typeof cur.updated_at === "string" && cur.updated_at > at) continue;
      }
      applyOp(o);
    }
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
  // Hundreds of entry records: one listing of the collection, not a read each.
  prefetchIfMany(LEDGER_C, rows.length);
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
  // the shards on read), so a failure here loses nothing.
  try {
    rput(LEDGER_C, runId, ledgerHead(runId, next + 1, Math.max(n + 1, sh.rows.length)));
  } catch (_e) {
    // derived on the next read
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
  prefetchIfMany(FINDINGS_C, rows.length);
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
  prefetchIfMany(SWEEP_C, rows.length);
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

/// Raw head and record access for migrate.ts.
export const COLLECTIONS = { LEDGER: LEDGER_C, FINDINGS: FINDINGS_C, SWEEP: SWEEP_C } as const;
export { isLegacyHead };
