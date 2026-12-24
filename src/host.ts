// The Peckboard host functions this plugin calls, through the component SDK
// (capabilities `store`, `projects`, `models`, `sessions-orchestrate`,
// `sessions-read`, `files-read`). `hostCall` throws `HostError` on a denial (`denied: …`), a
// failed operation or an `{"error": …}` reply. Calls stay inside functions so
// the pure modules load under vitest (tests install fakes with
// `setHostFunctionsForTesting`, test/fakeHost.ts).
//
// `manifest.json` must request the capability of every host function called
// here: the component imports only the functions of requested capabilities,
// and a missing one fails at run time (test/manifest.test.ts guards it).

import { HostError, hostCallRaw, hostCall as sdkCall } from "peckboard-plugin-sdk";
import { assertMayWrite, holding, keepLock } from "./lock";

/// Every host call of the plugin's own modules: a call that works for long
/// keeps its run's lock (lock.ts).
function hostCall(name: string, input: unknown): any {
  keepLock();
  return sdkCall(name, input);
}

// ── Plugin document store (capability `store`) ──────────────────────────────
// One document is capped at 256 KiB by core (PLUGIN_DOC_MAX_BYTES); this
// plugin keeps every document under 250,000 bytes (store.ts, DOC_BUDGET_BYTES).

/// A check every store write passes first (legacy.ts installs it: a run in
/// the old storage layout is never written until the owner migrates it).
/// It throws to refuse the write.
export type WriteGuard = (op: "put" | "delete", collection: string, key: string, data: unknown) => void;
let writeGuard: WriteGuard | null = null;

export function setWriteGuard(guard: WriteGuard | null): void {
  writeGuard = guard;
}

/// Told after every store write that went through (records.ts installs it to
/// keep the digests in step with their records). `data` is null for a delete.
export type WriteHook = (collection: string, key: string, data: unknown) => void;
let writeHook: WriteHook | null = null;

export function setWriteHook(hook: WriteHook | null): void {
  writeHook = hook;
}

/// Collections whose documents belong to no run: each is written whole by one
/// call and never changed from what it was (an image under its own hash, a
/// folder's file list, an exported library), or has a key of its own.
const NO_RUN: ReadonlySet<string> = new Set(["img", "files", "library", "missed_end"]);

/// The run whose lock a write needs, or null for none. Every document of a
/// run is keyed `<run>`, `<run>:…` or `<run>/…`; a session's documents name
/// their run.
function runOfWrite(collection: string, key: string, data: unknown): string | null {
  if (NO_RUN.has(collection)) return null;
  if (collection === "session_index" || collection === "feed") {
    const doc = collection === "session_index" && data ? (data as any) : storeGet("session_index", key);
    return typeof doc?.run_id === "string" && doc.run_id ? doc.run_id : null;
  }
  return String(key).split(/[:/]/)[0] || null;
}

function assertLocked(collection: string, key: string, data: unknown): void {
  const run = runOfWrite(collection, key, data);
  if (run) assertMayWrite(run);
}

// ── The per-call read cache ─────────────────────────────────────────────────
// One hook dispatch (a tool call, a page route, a lifecycle hook) may read
// the same document many times, and a store read costs a host call. Inside a
// dispatch (lib.ts opens the scope through records.ts) a document is read
// from the host once; writes go through to the cache. Values are kept as
// JSON and parsed per read, so a caller that mutates what it read never
// changes what the next reader sees. Outside a dispatch nothing is cached.
//
// The cache is BOUNDED (READ_CACHE_CHARS): the component has 128 MiB for
// everything, and a run's records are not. Past the bound a document is
// simply read again. A LISTING is never cached at all: `store_list` answers
// every run's documents of a collection with their values, and keeping two
// copies of the room collection is what ran 1.8.6 out of memory. List only
// collections that stay small (runs, session_index, intent, library); read
// anything that grows with a run by key, through an index or a digest.

/// Characters of JSON the cache may hold (at most two bytes each).
export const READ_CACHE_CHARS = 6_000_000;

let docCache: Map<string, string | null> | null = null;
let cached = 0;

function ck(collection: string, key: string): string {
  return `${collection}\u0001${key}`;
}

export function beginReadCache(): void {
  docCache = new Map();
  cached = 0;
}

export function endReadCache(): void {
  docCache = null;
  cached = 0;
}

function cachePut(collection: string, key: string, json: string | null): void {
  if (!docCache) return;
  const k = ck(collection, key);
  cached -= docCache.get(k)?.length ?? 0;
  const size = json?.length ?? 0;
  if (cached + size > READ_CACHE_CHARS) {
    docCache.delete(k);
    return;
  }
  docCache.set(k, json);
  cached += size;
}

function cacheForget(collection: string, key: string): void {
  if (!docCache) return;
  const k = ck(collection, key);
  cached -= docCache.get(k)?.length ?? 0;
  docCache.delete(k);
}

export function storePut(collection: string, key: string, data: unknown): void {
  assertLocked(collection, key, data);
  writeGuard?.("put", collection, key, data);
  try {
    hostCall("peckboard_store_put", { collection, key, data });
  } catch (e) {
    cacheForget(collection, key);
    throw e;
  }
  if (docCache) cachePut(collection, key, data === undefined || data === null ? null : JSON.stringify(data));
  writeHook?.(collection, key, data ?? null);
}

export function storeGet(collection: string, key: string): any {
  if (docCache) {
    const hit = docCache.get(ck(collection, key));
    if (hit !== undefined) return hit === null ? null : JSON.parse(hit);
  }
  return readThrough(collection, key);
}

/// Read from the host even when the cache holds the document, unless this
/// call holds the run's lock: then nobody else can have changed it since.
export function storeGetFresh(collection: string, key: string): any {
  if (holding() && docCache?.has(ck(collection, key))) return storeGet(collection, key);
  return readThrough(collection, key);
}

function readThrough(collection: string, key: string): any {
  keepLock();
  const raw = hostCallRaw("peckboard_store_get", JSON.stringify({ collection, key }));
  // Core answers `{"value":<the document>}`: the document's own JSON goes into
  // the cache as it is, not parsed and written out again.
  if (raw.startsWith('{"value":') && raw.endsWith("}")) {
    const json = raw.slice(9, -1);
    try {
      const v = JSON.parse(json);
      cachePut(collection, key, v === null ? null : json);
      return v;
    } catch (_e) {
      // more than the value in it: read as any other answer
    }
  }
  const result = raw ? JSON.parse(raw) : null;
  if (result?.error !== undefined && result?.error !== null) throw new HostError("store_get", String(result.error));
  const v = result?.value ?? null;
  cachePut(collection, key, v === null ? null : JSON.stringify(v));
  return v;
}

/// Every document of a SMALL collection, across all runs. Never cached (see
/// above), so a caller asks once per call.
export function storeList(collection: string): { key: string; value: any }[] {
  const result = hostCall("peckboard_store_list", { collection });
  return Array.isArray(result?.items) ? result.items : [];
}

/// The keys of a collection that start with `prefix`, the values never read
/// into objects: core answers a listing as one text, and only that text is
/// held (about twice the collection's size for a moment; a parsed listing
/// takes many times that, which is what ran 1.8.6 out of memory). For the
/// owner's repair alone (lost.ts): nothing a run or an open page does calls it.
export function storeKeys(collection: string, prefix: string): string[] {
  keepLock();
  const raw = hostCallRaw("peckboard_store_list", JSON.stringify({ collection }));
  const out: string[] = [];
  // A quote inside a value is escaped, so this text is only ever a key of the
  // listing (or a document's own `key` field, which no document here has).
  const mark = `"key":"${prefix}`;
  for (let i = raw.indexOf(mark); i >= 0; i = raw.indexOf(mark, i + mark.length)) {
    const from = i + 7;
    out.push(raw.slice(from, raw.indexOf('"', from)));
  }
  return out;
}

export function storeDelete(collection: string, key: string): void {
  assertLocked(collection, key, null);
  writeGuard?.("delete", collection, key, undefined);
  try {
    hostCall("peckboard_store_delete", { collection, key });
  } catch (e) {
    cacheForget(collection, key);
    throw e;
  }
  cachePut(collection, key, null);
  writeHook?.(collection, key, null);
}

// ── Folders (capability `projects`) ─────────────────────────────────────────

export interface Folder {
  id: string;
  name: string;
  path: string;
}

export function listFolders(): Folder[] {
  const result = hostCall("peckboard_list_folders", {});
  return Array.isArray(result?.folders) ? result.folders : [];
}

/// The folder a run names, or an error listing the choices.
export function requireFolder(id: unknown): Folder {
  const want = typeof id === "string" ? id.trim() : "";
  if (!want) throw new Error("folder_id is required");
  const folders = listFolders();
  const found = folders.find((f) => f.id === want);
  if (found) return found;
  const ids = folders.map((f) => `${f.id} (${f.name})`);
  throw new Error(
    `folder_id '${want}' is not a Peckboard folder; folders: ${ids.slice(0, 20).join(", ") || "none"}`,
  );
}

// ── Models (capability `models`) ────────────────────────────────────────────

export interface ModelChoice {
  id: string;
  display_name: string;
  provider: string;
  account_id: string | null;
  thinking: boolean;
  tier: number;
}

export function listModels(): ModelChoice[] {
  const result = hostCall("peckboard_list_models", {});
  return Array.isArray(result?.models) ? result.models : [];
}

// ── Sessions (capability `sessions-orchestrate`) ────────────────────────────
// Context-free on purpose: they work from a page request, a tool call and
// inside lifecycle dispatches, and take the target folder explicitly, so a
// run may live in any folder.

/// Create a session in an explicit folder; returns its id.
export function orchestrateCreateSession(input: {
  folder_id: string;
  name: string;
  model: string;
  system_prompt: string;
}): string {
  assertMayWrite(null);
  const result = hostCall("peckboard_orchestrate_create_session", input);
  const id = result?.session?.id;
  if (typeof id !== "string" || !id) {
    throw new Error("session creation returned no session id");
  }
  return id;
}

/// Asked before every message to a session (wake.ts installs it). False
/// holds the message back: a run that waits for the owner, or is over, never
/// starts a turn.
export type SendGuard = (sessionId: string, text: string) => boolean;
let sendGuard: SendGuard | null = null;

export function setSendGuard(guard: SendGuard | null): void {
  sendGuard = guard;
}

/// Deliver a user message to a session (starts a turn). THE ONE PLACE a
/// session is ever woken: returns false when the run's state holds the
/// message back (wake.ts); throws when the session cannot be reached.
export function orchestrateSend(sessionId: string, text: string): boolean {
  assertMayWrite(null);
  if (sendGuard && !sendGuard(sessionId, text)) return false;
  hostCall("peckboard_orchestrate_send", { session_id: sessionId, text });
  return true;
}

/// Stop a session's agent process; the transcript stays. Fire-and-forget.
export function orchestrateTerminate(sessionId: string): void {
  assertMayWrite(null);
  hostCall("peckboard_orchestrate_terminate", { session_id: sessionId });
}

// ── Session activity (capability `sessions-read`) ───────────────────────────
// Slim by design (core `session_events_impl`): an event's seq, kind and tool
// name only, never its text or arguments; and the session list without
// models, folders or prompts. The Sessions view (sessionsView.ts) reads
// both; neither sends anything to a session.

export interface SlimEvent {
  seq: number;
  kind: string;
  name: string | null;
}

/// A session's events with `seq` above `afterSeq`, oldest first, at most
/// `limit` (core clamps to 1…200).
export function sessionEvents(sessionId: string, afterSeq: number, limit: number): { events: SlimEvent[]; latest_seq: number | null } {
  const result = hostCall("peckboard_session_events", { session_id: sessionId, after_seq: afterSeq, limit });
  const events: SlimEvent[] = Array.isArray(result?.events)
    ? result.events.map((e: any) => ({
        seq: Number(e?.seq) || 0,
        kind: typeof e?.kind === "string" ? e.kind : "",
        name: typeof e?.name === "string" ? e.name : null,
      }))
    : [];
  const latest = Number(result?.latest_seq);
  return { events, latest_seq: Number.isFinite(latest) && latest > 0 ? latest : null };
}

export interface SessionBrief {
  session_id: string;
  last_activity: unknown;
}

/// Every session in the instance, slim (id and last activity are what the
/// Sessions view uses: a run session missing here was deleted).
export function listSessionsBrief(): SessionBrief[] {
  const result = hostCall("peckboard_list_sessions_brief", {});
  return Array.isArray(result?.sessions)
    ? result.sessions
        .filter((s: any) => typeof s?.session_id === "string")
        .map((s: any) => ({ session_id: s.session_id, last_activity: s.last_activity ?? null }))
    : [];
}

// ── Folder files (capability `files-read`) ──────────────────────────────────
// Only answered for a call with a folder scope, and always against the
// CALLER's folder (core `plugin/api/files.rs`, `caller_folder_root`). Pane
// image ingestion therefore happens in `sbr_set_panes` — a tool the run's
// orchestrator calls — and never in a page route.

export interface FileBytes {
  base64: string;
  truncated: boolean;
  size: number;
}

/// Read one file under the calling session's folder as base64. Core caps the
/// read at 1 MiB and flags a clipped read as `truncated`.
export function readFileBase64(path: string): FileBytes {
  const result = hostCall("peckboard_read_file_base64", { path });
  const base64 = typeof result?.base64 === "string" ? result.base64 : "";
  return {
    base64,
    truncated: result?.truncated === true,
    size: typeof result?.size === "number" ? result.size : 0,
  };
}

/// Write one text file under the calling session's folder (capability
/// `files-write`): the guide pictures the fix desk paints from (guides.ts).
export function writeFile(path: string, content: string): void {
  assertMayWrite(null);
  hostCall("peckboard_write_file", { path, content, create_dirs: true });
}

export interface ProjectFile {
  path: string;
  size: number;
}

/// List the files under the caller's folder (relative paths). Works inside a
/// tool call (the calling session's folder) and in a page route whose request
/// carries a folder scope (the page opened from that folder's Folders-page
/// item sends `x-peckboard-folder-id`); with no scope core refuses.
export function listProjectFiles(): { files: ProjectFile[]; truncated: boolean } {
  const result = hostCall("peckboard_list_project_files", {});
  return {
    files: Array.isArray(result?.files) ? result.files : [],
    truncated: result?.truncated === true,
  };
}