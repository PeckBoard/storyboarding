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
//   findings/<run>:<review>        findings of that review
//   ledger/<run>                   stable ledger ids → status
//   changes/<run>:<change>         one recorded change
//   env/<run>:<envRev>             environment model of a revision
//   env/<run>:<envRev>:<room>      one room's set, when the model is too big
//   reports/<run>:<review>:<role>  role-specific view data
//   session_index/<session>        { run_id, review_id, role }
//   activity/<run>                 { items: ActivityLine[] }, newest first, max 200
//
// Card 1 types the documents it writes (runs, img, activity, session_index)
// and gives the other collections their keys plus the generic get/put, so
// step 2 and step 3 add their shapes without moving the layout.

import { storeDelete, storeGet, storeList, storePut } from "./host";
import {
  type ActivityDoc,
  type ActivityLine,
  type ActivityStatus,
  type ImageChunk,
  type ImageMeta,
  type Role,
  type Run,
  type SessionIndex,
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

/// Core's cap on one serialized document.
export const STORE_DOC_MAX_BYTES = 262144;
/// What this plugin lets itself write: the cap minus headroom for core's own
/// re-serialization.
export const DOC_BUDGET_BYTES = 250000;

/// UTF-8 byte length of a string (no TextEncoder in every Extism runtime).
export function utf8Bytes(s: string): number {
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

/// Throw (naming the limit) when a document would not fit.
export function assertFits(collection: string, key: string, data: unknown): void {
  const bytes = docBytes(data);
  if (bytes > DOC_BUDGET_BYTES) {
    throw new Error(
      `${collection} document ${key} would be ${bytes} bytes, over the ${DOC_BUDGET_BYTES}-byte ` +
        `document limit (store cap ${STORE_DOC_MAX_BYTES} bytes); split it or shorten the text you send`,
    );
  }
}

/// Size-checked write. Every write in this plugin goes through it.
export function putDoc(collection: string, key: string, data: unknown): void {
  assertFits(collection, key, data);
  storePut(collection, key, data);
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
  };
}

export function putSessionIndex(sessionId: string, entry: SessionIndex): void {
  putDoc(SESSION_INDEX, sessionId, entry);
}

export function deleteSessionIndex(sessionId: string): void {
  storeDelete(SESSION_INDEX, sessionId);
}
