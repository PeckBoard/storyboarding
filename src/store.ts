// Document store layout (PLAN.md, Data Model). Every document is size-checked
// before it is written, so a put can never hit core's 256 KiB cap
// (PLUGIN_DOC_MAX_BYTES) half-way through a multi-document change: callers
// build every new document first, call `assertFits` on each, then write.
//
//   runs/<run>                     Run
//   panes/<run>:<sbRev>            ordered panes of a storyboard revision
//   img/<sha>                      ImageMeta (mime, size, chunk count)
//   img/<sha>:<n>                  base64 chunk n, at most LIMITS.imageChunk chars
//   reviews/<run>:<review>         Review (per-role state)
//   findings/<run>:<review>        findings index of that review (records.ts)
//   findings/<run>/<fid>           one finding
//   ledger/<run>                   ledger index head; ledger/<run>/<uid> one entry
//   changes/<run>:<change>         one recorded change
//   env/<run>:<envRev>             environment model of a revision
//   env/<run>:<envRev>:<room>      one room's set, when the model is too big
//   reports/<run>:<review>:<role>  role-specific view data
//   session_index/<session>        { run_id, review_id, role }
//   activity/<run>                 { items: ActivityLine[] }, newest first, max 200
//   manuscript/<run>               write mode: the extracted text's metadata
//   shotplan/<run>:<rev>           write mode: shot plan header
//   shotplan/<run>:<rev>:<n>       write mode: shot plan rows, part n
//   drawing/<run>                  write mode: the artist's progress
//
// Card 1 types the documents it writes (runs, img, activity, session_index)
// and gives the other collections their keys plus the generic get/put, so
// step 2 and step 3 add their shapes without moving the layout.

import { storeDelete, storeGet, storeList, storePut } from "./host";
import { isBusyError } from "./lock";
import {
  type ActivityDoc,
  type ActivityLine,
  type ActivityStatus,
  type Change,
  type DrawingDoc,
  type EnvItem,
  type EnvModel,
  type EnvRequired,
  type Finding,
  type FindingsDoc,
  type ImageChunk,
  type ImageMeta,
  type LedgerDoc,
  type ManuscriptDoc,
  type Pane,
  type PanesDoc,
  type ReportDoc,
  type Review,
  type Role,
  type Run,
  type SessionIndex,
  type ShotPane,
  type ShotPlanDoc,
  LIMITS,
} from "./types";

export const RUNS = "runs";
export const PANES = "panes";
export const IMG = "img";
export const REVIEWS = "reviews";
export const FINDINGS = "findings";
export const LEDGER = "ledger";
export const CHANGES = "changes";
export const ENV = "env";
export const REPORTS = "reports";
export const SESSION_INDEX = "session_index";
export const ACTIVITY = "activity";
export const MANUSCRIPT = "manuscript";
export const SHOTPLAN = "shotplan";
export const DRAWING = "drawing";

/// Core's cap on one serialized document.
export const STORE_DOC_MAX_BYTES = 262144;
/// What this plugin lets itself write: the cap minus headroom for core's own
/// re-serialization.
export const DOC_BUDGET_BYTES = 250000;

/// UTF-8 byte length of a string (no TextEncoder in every Extism runtime).
export function utf8Bytes(s: string): number {
  // Nearly every document is plain ASCII, and the engine finds that out far
  // faster than this loop runs in the component: every write counts its bytes
  // while it holds the run's lock.
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(s)) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

export function docBytes(data: unknown): number {
  return utf8Bytes(JSON.stringify(data));
}

/// A storage failure: a document over the budget, or a store write the host
/// refused. Its message always starts with `storage:` so a tool result names
/// it, and the plugin pauses the run for the owner instead of failing a role
/// (lib.ts, watchdog.ts).
export class StorageError extends Error {
  constructor(message: string) {
    super(message.startsWith("storage:") ? message : `storage: ${message}`);
    this.name = "StorageError";
  }
}

export function isStorageError(e: unknown): boolean {
  if (e instanceof StorageError) return true;
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /^storage:/.test(m);
}

/// Throw (naming the limit) when a document would not fit.
export function assertFits(collection: string, key: string, data: unknown): void {
  const bytes = docBytes(data);
  if (bytes > DOC_BUDGET_BYTES) {
    throw new StorageError(
      `${collection} document ${key} would be ${bytes} bytes, over the ${DOC_BUDGET_BYTES}-byte ` +
        `document limit (store cap ${STORE_DOC_MAX_BYTES} bytes); split it or shorten the text you send`,
    );
  }
}

/// Size-checked write. Every write in this plugin goes through it. A write
/// the host refuses is a StorageError too.
export function putDoc(collection: string, key: string, data: unknown): void {
  assertFits(collection, key, data);
  try {
    storePut(collection, key, data);
  } catch (e) {
    if (e instanceof StorageError || isBusyError(e)) throw e;
    throw new StorageError(`writing ${collection}/${key} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function getDoc(collection: string, key: string): any {
  return storeGet(collection, key);
}

function isObj(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

// ── Keys ────────────────────────────────────────────────────────────────────

export function panesKey(runId: string, sbRev: number): string {
  return `${runId}:${sbRev}`;
}

export function reviewKey(runId: string, reviewId: string): string {
  return `${runId}:${reviewId}`;
}

export function findingsKey(runId: string, reviewId: string): string {
  return `${runId}:${reviewId}`;
}

export function changeKey(runId: string, changeId: string): string {
  return `${runId}:${changeId}`;
}

export function envKey(runId: string, envRev: number, room?: string): string {
  return room ? `${runId}:${envRev}:${room}` : `${runId}:${envRev}`;
}

export function reportKey(runId: string, reviewId: string, role: Role | string): string {
  return `${runId}:${reviewId}:${role}`;
}

export function imageChunkKey(sha: string, n: number): string {
  return `${sha}:${n}`;
}

// ── Runs ────────────────────────────────────────────────────────────────────

export function getRun(id: string): Run | null {
  const v = storeGet(RUNS, id);
  return isObj(v) ? (v as Run) : null;
}

export function putRun(run: Run): void {
  putDoc(RUNS, run.id, run);
}

/// The run with this id, or an error naming it. Every tool and every page
/// route goes through it.
export function requireRun(id: unknown): Run {
  const runId = typeof id === "string" ? id.trim() : "";
  if (!runId) throw new Error("id is required");
  const run = getRun(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  return run;
}
/// All runs, newest first.
export function listRuns(): Run[] {
  return storeList(RUNS)
    .map((item) => item.value)
    .filter(isObj)
    .map((r) => r as Run)
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

// ── Images ──────────────────────────────────────────────────────────────────
// A pane or page image lives as `img/<sha>` (the header) plus
// `img/<sha>:<n>` base64 chunks of at most LIMITS.imageChunk characters, so
// one image never needs a document over the budget. The sha is the caller's
// content hash of the source file: an image ingested twice is stored once.

export function getImageMeta(sha: string): ImageMeta | null {
  const v = storeGet(IMG, sha);
  return isObj(v) && typeof v.mime === "string" ? (v as ImageMeta) : null;
}

/// One base64 chunk, or null when `n` is outside the image.
export function getImageChunk(sha: string, n: number): string | null {
  const v = storeGet(IMG, imageChunkKey(sha, n));
  return isObj(v) && typeof v.data === "string" ? v.data : null;
}

/// Store an image as a header plus base64 chunks. Chunks are written before
/// the header, so a half-written image is never announced to a reader.
export function putImage(
  sha: string,
  meta: { mime: string; width: number; height: number },
  base64: string,
): ImageMeta {
  if (!sha) throw new Error("image sha is required");
  if (!base64) throw new Error(`image ${sha} has no data`);
  const chunks: string[] = [];
  for (let i = 0; i < base64.length; i += LIMITS.imageChunk) {
    chunks.push(base64.slice(i, i + LIMITS.imageChunk));
  }
  if (chunks.length > LIMITS.imageChunks) {
    throw new Error(
      `image ${sha} is ${base64.length} base64 characters, over the ${
        LIMITS.imageChunk * LIMITS.imageChunks
      }-character limit (${LIMITS.imageChunks} chunks of ${LIMITS.imageChunk}); send a smaller image`,
    );
  }
  const header: ImageMeta = {
    mime: meta.mime,
    width: meta.width,
    height: meta.height,
    chunks: chunks.length,
    base64_len: base64.length,
  };
  // Build and size-check everything before the first write.
  assertFits(IMG, sha, header);
  const docs: { key: string; doc: ImageChunk }[] = chunks.map((data, n) => ({
    key: imageChunkKey(sha, n),
    doc: { data },
  }));
  for (const d of docs) assertFits(IMG, d.key, d.doc);
  for (const d of docs) storePut(IMG, d.key, d.doc);
  storePut(IMG, sha, header);
  return header;
}

/// The whole base64 payload of an image, or null when it is not stored. A
/// missing chunk is an error: a truncated image would read as a valid one.
export function readImage(sha: string): { meta: ImageMeta; base64: string } | null {
  const meta = getImageMeta(sha);
  if (!meta) return null;
  let base64 = "";
  for (let n = 0; n < meta.chunks; n++) {
    const part = getImageChunk(sha, n);
    if (part === null) throw new Error(`image ${sha} is missing chunk ${n} of ${meta.chunks}`);
    base64 += part;
  }
  if (base64.length !== meta.base64_len) {
    throw new Error(
      `image ${sha} is ${base64.length} base64 characters, but its header says ${meta.base64_len}`,
    );
  }
  return { meta, base64 };
}

export function deleteImage(sha: string): void {
  const meta = getImageMeta(sha);
  // The header goes first: a reader then sees no image rather than a
  // half-deleted one.
  storeDelete(IMG, sha);
  for (let n = 0; n < (meta?.chunks ?? 0); n++) storeDelete(IMG, imageChunkKey(sha, n));
}

// ── Activity ────────────────────────────────────────────────────────────────

export function getActivity(runId: string): ActivityLine[] {
  const v = storeGet(ACTIVITY, runId);
  return isObj(v) && Array.isArray(v.items) ? (v.items as ActivityLine[]) : [];
}

/// Prepend one line, keep the newest LIMITS.activity, and drop more of the
/// oldest if multi-byte text would push the document over budget.
export function appendActivity(runId: string, text: string, status: ActivityStatus): ActivityLine {
  const line: ActivityLine = { at: nowIso(), text: clip(text, LIMITS.activityLine), status };
  const items = [line, ...getActivity(runId)].slice(0, LIMITS.activity);
  const doc: ActivityDoc = { items };
  while (doc.items.length > 1 && docBytes(doc) > DOC_BUDGET_BYTES) doc.items.pop();
  putDoc(ACTIVITY, runId, doc);
  return line;
}

// ── Session index ───────────────────────────────────────────────────────────

export function getSessionIndex(sessionId: string): SessionIndex | null {
  const v = storeGet(SESSION_INDEX, sessionId);
  if (!isObj(v) || typeof v.run_id !== "string" || !v.run_id) return null;
  return {
    run_id: v.run_id,
    review_id: typeof v.review_id === "string" && v.review_id ? v.review_id : null,
    role: v.role as Role,
    idle_ends: Number(v.idle_ends) || 0,
    progress_seq: Number(v.progress_seq) || 0,
    seq_at_last_end: Number(v.seq_at_last_end) || 0,
    ...(typeof v.waited === "number" ? { waited: v.waited } : {}),
  };
}

export function putSessionIndex(sessionId: string, entry: SessionIndex): void {
  putDoc(SESSION_INDEX, sessionId, entry);
}

export function deleteSessionIndex(sessionId: string): void {
  storeDelete(SESSION_INDEX, sessionId);
}

/// Count an accepted tool call of a session that has no review state of its
/// own (the environment builder, the findings reviewer) and reset its
/// silent-turn count, so the watchdog can tell a working turn from a silent
/// one.
export function clearSessionIdle(sessionId: string): void {
  const entry = getSessionIndex(sessionId);
  if (!entry) return;
  putSessionIndex(sessionId, { ...entry, idle_ends: 0, progress_seq: (Number(entry.progress_seq) || 0) + 1 });
}

// ── Panes ───────────────────────────────────────────────────────────────────
// One document per storyboard revision, so an adjustment keeps the revision
// it replaced readable (a running review froze it).

export function getPanesDoc(runId: string, sbRev: number): PanesDoc | null {
  const v = storeGet(PANES, panesKey(runId, sbRev));
  return isObj(v) && Array.isArray(v.items) ? (v as PanesDoc) : null;
}

export function getPanes(runId: string, sbRev: number): Pane[] {
  return getPanesDoc(runId, sbRev)?.items ?? [];
}

export function putPanes(runId: string, sbRev: number, items: Pane[]): PanesDoc {
  const doc: PanesDoc = { run_id: runId, sb_rev: sbRev, items, created_at: nowIso() };
  putDoc(PANES, panesKey(runId, sbRev), doc);
  return doc;
}

// ── Reviews ─────────────────────────────────────────────────────────────────
// Read through the run's `review_ids` (never `store_list`), so one run's
// reviews are all that is ever loaded.

export function getReview(runId: string, reviewId: string): Review | null {
  const v = storeGet(REVIEWS, reviewKey(runId, reviewId));
  return isObj(v) && typeof v.kind === "string" ? (v as Review) : null;
}

export function putReview(review: Review): void {
  putDoc(REVIEWS, reviewKey(review.run_id, review.id), review);
}

/// The run's reviews in creation order; ids with no document are skipped.
export function listReviews(run: Pick<Run, "id" | "review_ids">): Review[] {
  const out: Review[] = [];
  for (const id of Array.isArray(run.review_ids) ? run.review_ids : []) {
    const r = getReview(run.id, id);
    if (r) out.push(r);
  }
  return out;
}

// ── Findings and the ledger ───────────────────────────────────────────────
// Per-item records with small sharded indexes (records.ts, docs/WRITER.md
// Storage and Identity). Re-exported here so every caller keeps one import.

export { getFindings, putFindings, getLedger, putLedger } from "./records";

// ── Changes ─────────────────────────────────────────────────────────────────

export function getChange(runId: string, changeId: string): Change | null {
  const v = storeGet(CHANGES, changeKey(runId, changeId));
  return isObj(v) && typeof v.summary === "string" ? (v as Change) : null;
}

export function putChange(change: Change): void {
  putDoc(CHANGES, changeKey(change.run_id, change.id), change);
}

/// The run's changes in submission order, read through `change_ids`.
export function listChanges(run: Pick<Run, "id" | "change_ids">): Change[] {
  const out: Change[] = [];
  for (const id of Array.isArray(run.change_ids) ? run.change_ids : []) {
    const c = getChange(run.id, id);
    if (c) out.push(c);
  }
  return out;
}

// ── Reports ─────────────────────────────────────────────────────────────────

export function getReport(runId: string, reviewId: string, role: string): ReportDoc | null {
  const v = storeGet(REPORTS, reportKey(runId, reviewId, role));
  return isObj(v) && isObj(v.data) ? (v as ReportDoc) : null;
}

export function putReport(doc: ReportDoc): void {
  putDoc(REPORTS, reportKey(doc.run_id, doc.review_id, doc.role), doc);
}

// ── The environment model ───────────────────────────────────────────────────
// `env/<run>:<envRev>` is one revision of the model (PLAN.md, Environment
// Model). Revisions 1…`run.env_rev` are COMMITTED and never written again;
// `run.env_rev + 1` is the draft the environment builder is still editing
// (`committed: false`). `sbr_env_commit` only has to flip that flag and bump
// the run, so nothing is copied and no older revision moves.
//
// A model too big for one document is split per room: the shell keeps
// everything shared (rooms, walls, doors, characters, positions, cameras, set
// states) and `env/<run>:<envRev>:<room>` keeps that room's items and
// required rows. `split_rooms` on the shell says which rooms were split out.
// Every part is size-checked BEFORE the first write, so a split write cannot
// fail half-way.

function normaliseEnv(model: EnvModel): EnvModel {
  return {
    ...model,
    rooms: Array.isArray(model.rooms) ? model.rooms : [],
    walls: Array.isArray(model.walls) ? model.walls : [],
    doors: Array.isArray(model.doors) ? model.doors : [],
    items: Array.isArray(model.items) ? model.items : [],
    characters: Array.isArray(model.characters) ? model.characters : [],
    positions: isObj(model.positions) ? model.positions : {},
    cameras: isObj(model.cameras) ? model.cameras : {},
    setStates: Array.isArray(model.setStates) ? model.setStates : [],
    required: Array.isArray(model.required) ? model.required : [],
    split_rooms: Array.isArray(model.split_rooms) ? model.split_rooms : [],
    edited_by: Array.isArray(model.edited_by) ? model.edited_by : [],
  };
}

/// One revision of the environment model, rooms rejoined, or null when that
/// revision was never written.
export function getEnv(runId: string, envRev: number): EnvModel | null {
  const v = storeGet(ENV, envKey(runId, envRev));
  if (!isObj(v) || typeof v.env_rev !== "number") return null;
  const shell = normaliseEnv(v as EnvModel);
  if (!shell.split_rooms.length) return shell;
  const items: EnvItem[] = [...shell.items];
  const required: EnvRequired[] = [...shell.required];
  for (const room of shell.split_rooms) {
    const part = storeGet(ENV, envKey(runId, envRev, room));
    if (!isObj(part)) continue;
    if (Array.isArray(part.items)) items.push(...(part.items as EnvItem[]));
    if (Array.isArray(part.required)) required.push(...(part.required as EnvRequired[]));
  }
  return { ...shell, items, required };
}

/// Write a revision, splitting the items and required rows per room when the
/// whole model would pass the document budget.
export function putEnv(model: EnvModel): void {
  const whole = normaliseEnv(model);
  const stale = whole.split_rooms;
  const flat: EnvModel = { ...whole, split_rooms: [] };
  const key = envKey(whole.run_id, whole.env_rev);

  if (docBytes(flat) <= DOC_BUDGET_BYTES) {
    putDoc(ENV, key, flat);
    for (const room of stale) storeDelete(ENV, envKey(whole.run_id, whole.env_rev, room));
    return;
  }

  const rooms = [
    ...new Set([...whole.items.map((i) => i.room), ...whole.required.map((r) => r.room)]),
  ]
    .filter((r) => typeof r === "string" && r)
    .sort();
  const parts = rooms.map((room) => ({
    room,
    data: {
      run_id: whole.run_id,
      env_rev: whole.env_rev,
      room,
      items: whole.items.filter((i) => i.room === room),
      required: whole.required.filter((r) => r.room === room),
    },
  }));
  const shell: EnvModel = { ...whole, items: [], required: [], split_rooms: rooms };

  // Build and check everything before writing anything.
  assertFits(ENV, key, shell);
  for (const part of parts) assertFits(ENV, envKey(whole.run_id, whole.env_rev, part.room), part.data);

  for (const part of parts) putDoc(ENV, envKey(whole.run_id, whole.env_rev, part.room), part.data);
  putDoc(ENV, key, shell);
  for (const room of stale) {
    if (!rooms.includes(room)) storeDelete(ENV, envKey(whole.run_id, whole.env_rev, room));
  }
}

// ── Write mode (docs/WRITER.md) ──────────────────────────────────────────────────────

export function getManuscriptDoc(runId: string): ManuscriptDoc | null {
  const v = storeGet(MANUSCRIPT, runId);
  return isObj(v) && typeof v.path === "string" ? (v as ManuscriptDoc) : null;
}

export function putManuscriptDoc(doc: ManuscriptDoc): void {
  putDoc(MANUSCRIPT, doc.run_id, doc);
}

export function shotPlanKey(runId: string, rev: number, part?: number): string {
  return part === undefined ? `${runId}:${rev}` : `${runId}:${rev}:${part}`;
}

/// Split the rows into parts that each fit the document budget, check every
/// document, then write the parts before the header (a reader never sees a
/// header whose parts are missing).
export function putShotPlan(runId: string, rev: number, items: ShotPane[]): ShotPlanDoc {
  const parts: ShotPane[][] = [[]];
  for (const item of items) {
    const cur = parts[parts.length - 1];
    if (cur.length && docBytes({ items: [...cur, item] }) > DOC_BUDGET_BYTES) parts.push([item]);
    else cur.push(item);
  }
  const header: ShotPlanDoc = { run_id: runId, rev, count: items.length, parts: parts.length, created_at: nowIso() };
  assertFits(SHOTPLAN, shotPlanKey(runId, rev), header);
  parts.forEach((p, n) => assertFits(SHOTPLAN, shotPlanKey(runId, rev, n), { items: p }));
  parts.forEach((p, n) => storePut(SHOTPLAN, shotPlanKey(runId, rev, n), { items: p }));
  storePut(SHOTPLAN, shotPlanKey(runId, rev), header);
  return header;
}

/// The rows of a shot plan revision, in order; null when it was never written.
export function getShotPlan(runId: string, rev: number): ShotPane[] | null {
  if (!(rev > 0)) return null;
  const header = storeGet(SHOTPLAN, shotPlanKey(runId, rev));
  if (!isObj(header) || typeof header.parts !== "number") return null;
  const out: ShotPane[] = [];
  for (let n = 0; n < header.parts; n++) {
    const part = storeGet(SHOTPLAN, shotPlanKey(runId, rev, n));
    if (!isObj(part) || !Array.isArray(part.items)) {
      throw new Error(`shot plan r${rev} of run ${runId} is missing part ${n} of ${header.parts}`);
    }
    out.push(...(part.items as ShotPane[]));
  }
  return out;
}

export function getDrawing(runId: string): DrawingDoc | null {
  const v = storeGet(DRAWING, runId);
  return isObj(v) && isObj(v.drawn) ? (v as DrawingDoc) : null;
}

export function putDrawing(doc: DrawingDoc): void {
  doc.updated_at = nowIso();
  putDoc(DRAWING, doc.run_id, doc);
}