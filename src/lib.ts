// Hook + tool dispatch. Parses the `{ hook, payload }` envelope and routes each
// call to its handler. The wasm export functions live in `index.ts`.

import { skip, allow, cancel, errMsg } from "./verdict";
import { serveHttp, serveAuthed } from "./http";
import { RUN_TOOLS } from "./tools";
import { REPAIR_TOOLS } from "./repairTools";
import { SESSION_TOOLS } from "./sessionTools";
import { ENV_TOOLS } from "./envTools";
import { WRITE_TOOLS } from "./writeTools";
import { LOOK_TOOLS } from "./looks";
import { LIBRARY_TOOLS } from "./library";
import { FIXDESK_TOOLS } from "./fixdesk";
import { SWEEP_TOOLS } from "./sweep";
import { THREAD_TOOLS } from "./threads";
import { ROOM_TOOLS } from "./room";
import { onAgentEnded } from "./watchdog";
import { recordToolCall } from "./sessionsView";
import { beginStorageScope, endStorageScope } from "./records";
import { getRun, getSessionIndex, isStorageError } from "./store";
import { pauseForStorage } from "./migrate";
import { callerSessionId } from "./sessionTools";
import { LEGACY_MESSAGE, isFrozen } from "./legacy";

/// Tools that still answer for a run in the old storage layout (through the
/// legacy readers). Every other tool is refused for such a run before it
/// runs. The repair tools are here because each guards itself: only
/// sbr_migrate writes such a run, through the migration.
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "sbr_get",
  "sbr_list",
  "sbr_env_get",
  "sbr_look_get",
  "sbr_thread_get",
  "sbr_geo_checks",
  "sbr_migrate_dry_run",
  "sbr_audit",
  ...Object.keys(REPAIR_TOOLS),
]);

/// Tools whose CALL is never recorded: not in the Sessions feed's call log,
/// not as a storage pause. The migration dry run is the owner's look before
/// migrating; the audit is the owner's look at what a migration did with one
/// finding; a repair tool writes its repair and nothing else.
export const NO_WRITE_TOOLS: ReadonlySet<string> = new Set(["sbr_migrate_dry_run", "sbr_audit", ...Object.keys(REPAIR_TOOLS)]);

/// The run a tool call is about: the calling session's run, or a run named
/// by `run_id` / `id`. Never throws.
function runOfCall(args: any, context: any): string | null {
  try {
    const sid = callerSessionId(context);
    const entry = sid ? getSessionIndex(sid) : null;
    if (entry?.run_id) return entry.run_id;
    for (const k of ["run_id", "id"]) {
      const v = args && typeof args === "object" ? args[k] : undefined;
      if (typeof v === "string" && v.trim() && getRun(v.trim())) return v.trim();
    }
  } catch (_e) {
    // no run: the tool reports its own error
  }
  return null;
}

/// The agent-facing tools, keyed by the name declared in the manifest. Each
/// takes the caller `context` as its second argument; core builds it from the
/// verified ToolCallContext, so a run-session guard cannot be forged.
/// Run control (tools.ts), the tools a run's own sessions report through
/// (sessionTools.ts), the environment and geometry tools (envTools.ts) and
/// write mode's tools (writeTools.ts).
export const TOOLS: Record<string, (args: any, context: any) => unknown> = {
  ...REPAIR_TOOLS,
  ...RUN_TOOLS,
  ...SESSION_TOOLS,
  ...ENV_TOOLS,
  ...WRITE_TOOLS,
  ...LOOK_TOOLS,
  ...LIBRARY_TOOLS,
  ...FIXDESK_TOOLS,
  ...SWEEP_TOOLS,
  ...THREAD_TOOLS,
  ...ROOM_TOOLS,
};

export function dispatch(hook: string, payload: any): string {
  // One read memo per dispatch (records.ts): never shared between calls.
  beginStorageScope();
  try {
    return dispatchInner(hook, payload);
  } finally {
    endStorageScope();
  }
}

function dispatchInner(hook: string, payload: any): string {
  switch (hook) {
    case "mcp.tool.invoke":
      return handleInvoke(payload);
    case "http.request.before":
      return serveHttp(payload);
    case "http.request.authed":
      return serveAuthed(payload);
    case "session.agent.ended":
      // A notification: the verdict is ignored host-side. The watchdog, which
      // also ticks the run's clock (PLAN.md, Sessions).
      try {
        return allow(onAgentEnded(payload));
      } catch (e) {
        if (isStorageError(e)) storagePause(payload?.session_id, errMsg(e));
        return allow({ ok: false, error: errMsg(e) });
      }
    default:
      return skip();
  }
}

/// A storage failure in a run session's call: the run pauses for the owner
/// (kind `storage`) with the reason, instead of the watchdog counting the
/// failed calls as silent turns and failing the role. Never throws.
export function storagePause(sessionId: unknown, message: string): void {
  try {
    const sid = typeof sessionId === "string" ? sessionId : "";
    const entry = sid ? getSessionIndex(sid) : null;
    if (!entry) return;
    pauseForStorage(entry.run_id, message, sid, String(entry.role));
  } catch (_e) {
    // the tool result already carries the storage error
  }
}

function handleInvoke(payload: any): string {
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return cancel("malformed invoke payload: not an object");
  }
  const tool: string = typeof payload.tool === "string" ? payload.tool : "";
  const args = payload.arguments ?? {};
  const context = payload.context ?? {};

  const fn = TOOLS[tool];
  if (!fn) {
    return cancel(`storyboarding does not provide tool '${tool}'`);
  }
  // A run in the old storage layout is on hold until the owner migrates it:
  // a state-changing call is refused before it runs, and nothing is written
  // (not even the Sessions view's call log).
  const runId = runOfCall(args, context);
  const frozen = runId ? isFrozen(runId) : false;
  if (frozen && !READ_ONLY_TOOLS.has(tool)) {
    return allow({
      error: LEGACY_MESSAGE,
      storage: true,
      legacy_storage: true,
      next: "This run is on hold until the owner migrates its storage. End your turn and wait; you will be told when to go on.",
    });
  }
  let result: unknown;
  try {
    result = fn(args, context);
  } catch (e) {
    // A handler error is a normal tool result (the agent sees the message and
    // can correct itself), not a plugin cancel. A storage error also pauses
    // the run for the owner (never for a tool that writes nothing).
    result = { error: errMsg(e) };
    if (isStorageError(e) && !NO_WRITE_TOOLS.has(tool)) {
      storagePause(callerSessionId(context), errMsg(e));
      result = {
        error: errMsg(e),
        storage: true,
        next: "The plugin could not store this call; the run is paused for the owner. End your turn and wait.",
      };
    }
  }
  // The Sessions view shows each run session's sbr_* calls with their
  // arguments (core's event tail carries none). Never throws.
  if (!frozen && !NO_WRITE_TOOLS.has(tool)) recordToolCall(context, tool, args, result);
  return allow(result);
}
