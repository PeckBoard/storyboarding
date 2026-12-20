// Hook + tool dispatch. Parses the `{ hook, payload }` envelope and routes each
// call to its handler. The wasm export functions live in `index.ts`.

import { skip, allow, cancel, errMsg } from "./verdict";
import { serveHttp, serveAuthed } from "./http";
import { RUN_TOOLS } from "./tools";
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

/// The agent-facing tools, keyed by the name declared in the manifest. Each
/// takes the caller `context` as its second argument; core builds it from the
/// verified ToolCallContext, so a run-session guard cannot be forged.
/// Run control (tools.ts), the tools a run's own sessions report through
/// (sessionTools.ts), the environment and geometry tools (envTools.ts) and
/// write mode's tools (writeTools.ts).
export const TOOLS: Record<string, (args: any, context: any) => unknown> = {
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
        return allow({ ok: false, error: errMsg(e) });
      }
    default:
      return skip();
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
  let result: unknown;
  try {
    result = fn(args, context);
  } catch (e) {
    // A handler error is a normal tool result (the agent sees the message and
    // can correct itself), not a plugin cancel.
    result = { error: errMsg(e) };
  }
  // The Sessions view shows each run session's sbr_* calls with their
  // arguments (core's event tail carries none). Never throws.
  recordToolCall(context, tool, args, result);
  return allow(result);
}
