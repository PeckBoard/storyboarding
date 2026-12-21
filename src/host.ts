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

import { hostCall } from "peckboard-plugin-sdk";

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

export function storePut(collection: string, key: string, data: unknown): void {
  writeGuard?.("put", collection, key, data);
  hostCall("peckboard_store_put", { collection, key, data });
}

export function storeGet(collection: string, key: string): any {
  const result = hostCall("peckboard_store_get", { collection, key });
  return result?.value ?? null;
}

export function storeList(collection: string): { key: string; value: any }[] {
  const result = hostCall("peckboard_store_list", { collection });
  return Array.isArray(result?.items) ? result.items : [];
}

export function storeDelete(collection: string, key: string): void {
  writeGuard?.("delete", collection, key, undefined);
  hostCall("peckboard_store_delete", { collection, key });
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
  const result = hostCall("peckboard_orchestrate_create_session", input);
  const id = result?.session?.id;
  if (typeof id !== "string" || !id) {
    throw new Error("session creation returned no session id");
  }
  return id;
}

/// Deliver a user message to a session (starts a turn).
export function orchestrateSend(sessionId: string, text: string): void {
  hostCall("peckboard_orchestrate_send", { session_id: sessionId, text });
}

/// Stop a session's agent process; the transcript stays. Fire-and-forget.
export function orchestrateTerminate(sessionId: string): void {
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