// HTTP surfaces: the served Storyboards page (`http.request.before`) and the
// authenticated app-UI endpoints (`http.request.authed`) it drives. The page
// is sandboxed with no same-origin access; it goes through the standard
// parent-proxied fetch bridge, so these routes are the whole contract between
// the two halves of the plugin. The page is GLOBAL (a sidebar entry): every
// folder-specific action names its folder explicitly.

import { htmlResponse, jsonResponse, errMsg } from "./verdict";
import { PAGE, PAGE_CSP } from "./page";
import { envDetail, imageChunk, pageState, reviewFindings, runDetail, runPart, runSummary } from "./state";
import { cancelRun, startRun } from "./runs";
import { adjustPaneBoxes, recordUserChange, useVersion, waiveFinding } from "./userActions";
import { folderFiles, scopeFolder } from "./files";
import { exportFromPage } from "./library";
import { fixAcceptRoute, fixRejectRoute } from "./fixdesk";
import { threadDecideRoute } from "./threads";
import { roomChannelRoute, roomDecideRoute, roomPostRoute, roomReadRoute } from "./room";
import { resumeRun } from "./resume";
import { sessionsRoute } from "./sessionsView";
import { askRoute } from "./ask";
import { guideRoute, historyRoute } from "./history";
import { addRoute, answerRoute, inputRoute, setPicture } from "./story";
import { requireRun } from "./store";
import { migrateReportRoute, migrateRoute } from "./migrate";
import { restoreOriginRoute } from "./restore";
import { getRun } from "./store";
import { LOCK_MS, isBusyError, runLocked, takeNeeded } from "./lock";

export const PAGE_PATH = "/plugin-api/v1/storyboarding";
export const API = "/api/plugin-ui/storyboarding";

function up(v: unknown): string {
  return (typeof v === "string" ? v : "").toUpperCase();
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function parseBody(body: string): any {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new Error("invalid request body: " + errMsg(e));
  }
}

/// Extract and URL-decode `name`'s value from a `&`-separated query string.
export function queryParam(query: string, name: string): string | undefined {
  for (const pair of query.replace(/^\?/, "").split("&")) {
    const idx = pair.indexOf("=");
    if (idx < 0) continue;
    if (pair.slice(0, idx) !== name) continue;
    const v = pair.slice(idx + 1);
    try {
      return decodeURIComponent(v.replace(/\+/g, "%20"));
    } catch (_e) {
      return v;
    }
  }
  return undefined;
}

/// Serve the page shell, with the page's own Content-Security-Policy (core
/// stamps none on `/plugin-api/*`).
export function serveHttp(payload: any): string {
  if (up(payload?.method) === "GET" && str(payload?.path) === PAGE_PATH) {
    return htmlResponse(200, PAGE, {
      "content-security-policy": PAGE_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
  }
  return htmlResponse(404, "<!doctype html><title>Not found</title><p>Not found.</p>");
}

type Handler = (body: any, query: string, payload: any) => unknown;

/// The signed-in user core verified for this request.
function userOf(payload: any): string {
  const id = payload?.user?.id;
  return typeof id === "string" && id ? `user:${id}` : "user";
}

const ROUTES: Record<string, Handler> = {
  [`GET ${API}/state`]: (_body, _query, payload) => pageState(scopeFolder(payload)),
  // `review=` switches the whole run screen to an earlier review.
  // `part=` answers more of one of its lists (state.ts, `runPart`).
  [`GET ${API}/run`]: (_body, query) => {
    const id = queryParam(query, "id") ?? "";
    const part = queryParam(query, "part");
    if (!part) return runDetail(id, queryParam(query, "review"));
    return runPart(id, part, { from: queryParam(query, "from"), review: queryParam(query, "review"), thread: queryParam(query, "thread") });
  },
  // The New run form's file pickers: the folder's files, listed live when the
  // page has that folder's scope, else the index kept from the last listing.
  [`GET ${API}/files`]: (_body, query, payload) => folderFiles(queryParam(query, "folder") ?? "", payload),
  // One review's findings, a page at a time (`from=`).
  [`GET ${API}/findings`]: (_body, query) =>
    reviewFindings(queryParam(query, "id") ?? "", queryParam(query, "review") ?? "", queryParam(query, "from")),
  // One revision of the environment model and its computed checks. The run
  // answer carries the revision under review; this opens an earlier one.
  [`GET ${API}/env`]: (_body, query) =>
    envDetail(queryParam(query, "id") ?? "", queryParam(query, "rev")),
  // One base64 chunk of a stored image; the bridge carries text only, so the
  // page joins the chunks into a `data:` URL itself.
  [`GET ${API}/image`]: (_body, query) => imageChunk(queryParam(query, "sha"), queryParam(query, "n")),
  // The run's live Sessions tab (sessionsView.ts): one tile per run session
  // with its status, progress and last events. Read-only; owner only.
  [`GET ${API}/sessions`]: (_body, query, payload) =>
    sessionsRoute(queryParam(query, "id") ?? "", queryParam(query, "full"), payload),
  // One pane's versions, why each was accepted or rejected, and its findings
  // (history.ts); and a guide picture drawn now: what a fix image was compared
  // with (`ticket=`) or a finding's example (`ledger=`).
  [`GET ${API}/history`]: (_body, query) => historyRoute(queryParam(query, "id") ?? "", queryParam(query, "pane")),
  [`GET ${API}/guide`]: (_body, query) => {
    // `mock=<pane>`: the set around a pane (the Your input tab).
    const mock = queryParam(query, "mock");
    if (mock !== undefined && mock !== "") {
      const pane = Number(mock);
      if (!Number.isInteger(pane) || pane < 0) throw new Error("mock must be a pane index");
      return { ...setPicture(requireRun(queryParam(query, "id") ?? ""), pane), mime: "image/png" };
    }
    return guideRoute(queryParam(query, "id") ?? "", queryParam(query, "ticket"), queryParam(query, "ledger"), queryParam(query, "target"), queryParam(query, "v"));
  },
  // Story decisions and the owner's word on them (story.ts): the list, or what
  // is around one pane (`pane=`); keeping or overruling one; a note of the owner's own.
  [`GET ${API}/input`]: (_body, query) => inputRoute(queryParam(query, "id") ?? "", queryParam(query, "item"), queryParam(query, "pane")),
  [`POST ${API}/input/answer`]: (body, _q, payload) => answerRoute(body ?? {}, userOf(payload)),
  [`POST ${API}/input/add`]: (body, _q, payload) => addRoute(body ?? {}, userOf(payload)),
  // The owner's chat about the run (ask.ts): opens it, or asks in it.
  [`POST ${API}/ask`]: (body, _q, payload) => askRoute(body ?? {}, userOf(payload)),
  // The owner makes a version of a pane its drawing (userActions.ts).
  [`POST ${API}/version/use`]: (body, _q, payload) => useVersion(body ?? {}, userOf(payload)),
  [`POST ${API}/start`]: (body, _q, payload) => ({ run: runSummary(startRun(body ?? {}, userOf(payload))) }),
  // The owner's own "Record change" form: the same scope and batching rules as
  // a session's sbr_submit_change.
  [`POST ${API}/change`]: (body, _q, payload) => recordUserChange(body ?? {}, userOf(payload)),
  // Pane-box adjustment on the page images: a new storyboard revision.
  [`POST ${API}/panes`]: (body, _q, payload) => adjustPaneBoxes(body ?? {}, userOf(payload)),
  // A waiver is the owner's alone, and only for a MINOR finding: that is why
  // it is a page route and not an MCP tool (PLAN.md, Closing).
  [`POST ${API}/waive`]: (body, _q, payload) => waiveFinding(body ?? {}, userOf(payload)),
  // Export the run's references as a library for later chapters (library.ts):
  // kept in the plugin store; the answer carries the JSON and the file path.
  [`POST ${API}/export`]: (body, _q, payload) => exportFromPage(body ?? {}, userOf(payload)),
  // The owner's decision on a fix desk proposal (fixdesk.ts).
  [`POST ${API}/fix/accept`]: (body, _q, payload) => fixAcceptRoute(body ?? {}, userOf(payload)),
  [`POST ${API}/fix/reject`]: (body, _q, payload) => fixRejectRoute(body ?? {}, userOf(payload)),
  // The owner's decision on an issue thread sent to them (threads.ts).
  [`POST ${API}/thread/decide`]: (body, _q, payload) => threadDecideRoute(body ?? {}, userOf(payload)),
  // The run chat room (room.ts): one channel's posts, the owner's read mark,
  // the owner's note, and the owner's direct decision on a finding (with or
  // without its originator's agreement; recorded on the channel).
  [`GET ${API}/room`]: (_body, query) =>
    roomChannelRoute({ id: queryParam(query, "id") ?? "", channel: queryParam(query, "channel") ?? "" }),
  [`POST ${API}/room/read`]: (body) => roomReadRoute(body ?? {}),
  [`POST ${API}/room/post`]: (body, _q, payload) => roomPostRoute(body ?? {}, userOf(payload)),
  [`POST ${API}/room/decide`]: (body, _q, payload) => roomDecideRoute(body ?? {}, userOf(payload)),
  [`POST ${API}/cancel`]: (body) => {
    cancelRun(body?.id, "the owner");
    return { ok: true };
  },
  // Resume a stopped run (resume.ts): owner only, never a session.
  [`POST ${API}/resume`]: (body, _q, payload) => {
    const out = resumeRun(body ?? {}, userOf(payload));
    return { run: runSummary(out.run), stock: out.stock, sessions: out.sessions };
  },
  // The storage migration (migrate.ts), owner only: `dry_run: true` answers
  // the report and writes nothing; `dry_run: false` does ONE step (at most
  // ~150 writes or verification reads, or ~8 s) and answers
  // `{report, done, progress}`; call again until `done`. `abort: true` rolls
  // a migration under way back, in steps the same way. A legacy run is
  // read-only until this finishes.
  [`POST ${API}/migrate`]: (body) => migrateRoute(body ?? {}),
  // The migration report's full lists, one part at a time (an answer of
  // POST migrate caps each list at 200 items).
  [`GET ${API}/migrate-report`]: (_body, query) => migrateReportRoute(queryParam(query, "id"), queryParam(query, "part")),
  // Restore a missing origin finding from its surviving sweep item
  // (restore.ts), owner only: `{id, finding_id, dry_run?, box?, evidence?,
  // source?}`; `dry_run` defaults to true and writes nothing.
  [`POST ${API}/restore-origin`]: (body, _q, payload) => restoreOriginRoute(body ?? {}, userOf(payload)),
};

/// The ui_routes declared in the manifest, derived from ROUTES so the two
/// cannot drift.
export const UI_ROUTES = Object.keys(ROUTES);

/// Routes only the signed-in owner may call: a request without a verified
/// user, or one made with a session's MCP token, gets 401. (Core already
/// refuses a session token on /api/*; this keeps the plugin from relying on it.)
const OWNER_ONLY = new Set([
  `POST ${API}/resume`,
  `GET ${API}/sessions`,
  `POST ${API}/ask`,
  `POST ${API}/version/use`,
  `POST ${API}/input/answer`,
  `POST ${API}/input/add`,
  `POST ${API}/migrate`,
  `GET ${API}/migrate-report`,
  `POST ${API}/restore-origin`,
]);

/// How long a page action waits for its run's lock; null for a request that
/// takes none: every GET (what one finds due takes it for that alone, flow.ts
/// `tick`), a dry run, and starting a run nobody knows yet.
function lockWait(key: string, body: any): number | null {
  if (key.startsWith("GET ") || key === `POST ${API}/start`) return null;
  if (key === `POST ${API}/restore-origin`) return body?.dry_run === false ? LOCK_MS.call : null;
  if (key === `POST ${API}/migrate`) return body?.dry_run === true ? null : LOCK_MS.page;
  return LOCK_MS.page;
}

const BUSY = "This run is busy right now: its sessions are being served. Nothing was changed; try again in a few seconds.";
const CUT = "This took too long and was stopped before it finished. Look at the run, then try again.";

function ownerRequest(payload: any): boolean {
  const id = payload?.user?.id;
  if (typeof id !== "string" || !id) return false;
  return !payload?.session_id && !payload?.context?.sessionId && !payload?.user?.session_id;
}

/// Authenticated app-UI endpoints under /api/plugin-ui/storyboarding/*.
/// Errors return `400 {error}`; an owner-only route without the owner, 401.
export function serveAuthed(payload: any): string {
  const key = `${up(payload?.method)} ${str(payload?.path)}`;
  const handler = ROUTES[key];
  if (!handler) return jsonResponse(404, { error: "not found" });
  if (OWNER_ONLY.has(key) && !ownerRequest(payload)) {
    return jsonResponse(401, { error: "owner only: sign in to the Peckboard page to use this" });
  }
  try {
    const body = up(payload?.method) === "POST" ? parseBody(str(payload?.body)) : {};
    const call = () => handler(body, str(payload?.query), payload);
    const runId = str(body?.id).trim();
    const wait = runId && getRun(runId) ? lockWait(key, body) : null;
    if (wait !== null) return jsonResponse(200, runLocked(runId, wait, call));
    let out: unknown;
    let failed: { e: unknown } | null = null;
    try {
      out = call();
    } catch (e) {
      failed = { e };
    }
    const run = takeNeeded();
    if (run) return jsonResponse(200, runLocked(run, LOCK_MS.page, call));
    if (failed) throw failed.e;
    return jsonResponse(200, out);
  } catch (e) {
    if (isBusyError(e)) return jsonResponse(503, { error: e.cut ? CUT : BUSY, busy: true });
    return jsonResponse(400, { error: errMsg(e) });
  }
}
