// FFI layer: the Peckboard core host functions this plugin calls, and the
// host_call marshaling helper. Host calls are kept LAZY (inside functions) so
// the pure modules load under vitest without an Extism runtime.
//
// KEEP IN SYNC with src/index.d.ts: an undeclared host call traps at runtime
// with "not a function" (test/ffi.test.ts guards it, both ways).

type HostFn = (offset: bigint) => bigint;

/// Call a host function and parse its JSON response, surfacing an
/// `{"error": ...}` envelope (or a trap) as a thrown Error.
export function hostCall(name: string, input: unknown): any {
  const f = (Host.getFunctions() as Record<string, HostFn>)[name];
  if (typeof f !== "function") {
    throw new Error(`host function ${name} is not available`);
  }
  const mem = Memory.fromString(JSON.stringify(input));
  const out = f(mem.offset);
  const parsed = JSON.parse(Memory.find(out).readString());
  if (parsed && parsed.error !== undefined && parsed.error !== null) {
    throw new Error(String(parsed.error));
  }
  return parsed;
}

// ── Plugin document store (data_store permission) ────────────────────────────
// One document is capped at 256 KiB by core (PLUGIN_DOC_MAX_BYTES); this
// plugin keeps every document under 250,000 bytes (store.ts, DOC_BUDGET_BYTES).

export function storePut(collection: string, key: string, data: unknown): void {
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
  hostCall("peckboard_store_delete", { collection, key });
}

// ── Folders (ungated) ───────────────────────────────────────────────────────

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

// ── Models (models_read permission) ─────────────────────────────────────────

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

// ── Sessions (session_orchestrate permission) ───────────────────────────────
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

// ── Folder files (project_files_read permission) ──────────────────────────────
// Only callable INSIDE a tool call, and always against the CALLING session's
// folder (peckboard/src/plugin/host.rs, `read_file_base64_impl`). Pane image
// ingestion therefore happens in `sbr_set_panes` — a tool the run's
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