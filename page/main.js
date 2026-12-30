// Storyboards page. Runs inside PeckBoard's sandboxed plugin iframe (opaque
// origin, no auth token): all data flows through the parent-proxied
// postMessage fetch bridge (see peckboard/web/src/components/PluginFullPage.tsx).
//
// Hash routes: `#/` runs list, `#/new` New run form, `#/run/<id>` the run
// screen on its live review, `#/run/<id>/review/<review>` on an earlier one.
// Live updates (PLAN.md, Page → Live): refetch on every `plugin-data` event,
// at most one request per 300 ms with a final one after a burst; poll every
// 5 s while a run or a review is live and every 30 s otherwise; refetch when
// the tab becomes visible again.
// All user and agent strings are rendered with textContent.

import { HISTORY_CSS } from "./history.js";
import { INPUT_CSS } from "./input.js";
import { OBJECTS_CSS } from "./objects.js";
import { CSS } from "./style.js";
import { LOOKS_CSS } from "./looks.js";
import { THREADS_CSS } from "./threads.js";
import { ROOM_CSS } from "./room.js";
import { SESSIONS_CSS } from "./sessions.js";
import { h, icon } from "./dom.js";
import { createThrottle, isLive, runCount } from "./util.js";
import { runsList } from "./view.js";
import { createRunView } from "./run.js";
import { createImages } from "./images.js";
import { newRunForm } from "./forms.js";
import { RESUME_CSS, resumeDialog } from "./resume.js";
import { MIGRATE_CSS } from "./migrate.js";
import { RESTORE_CSS } from "./restore.js";

const P = "/api/plugin-ui/storyboarding";
const LIVE_POLL_MS = 5000;
const IDLE_POLL_MS = 30000;
const RETRY_MS = 1000;
// One migration step takes up to ~8 s on the plugin side.
const MIGRATE_TIMEOUT_MS = 30000;
// A restore waits out the longest default plugin call (core: 120 s), so the
// page never gives up on one that is still running.
const RESTORE_TIMEOUT_MS = 130000;
const THROTTLE_MS = 300;
// `?sb_events=off` ignores `plugin-data` events, so the poll fallback can be
// checked in a real browser as if the event stream were blocked.
// PluginFullPage forwards the app URL's query to the page.
const EVENTS_OFF = new URLSearchParams(window.location.search).get("sb_events") === "off";

// ── theme ────────────────────────────────────────────────────────────────────

const mediaDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
(function stampTheme() {
  const q = new URLSearchParams(window.location.search).get("theme");
  const theme = q === "dark" || q === "light" ? q : mediaDark && mediaDark.matches ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
})();

// ── parent-proxied fetch bridge ──────────────────────────────────────────────

const pending = new Map();
let seq = 0;
window.addEventListener("message", (e) => {
  const m = e.data;
  if (!m) return;
  if (m.type === "plugin-ui-fetch-result" && pending.has(m.requestId)) {
    const cb = pending.get(m.requestId);
    pending.delete(m.requestId);
    cb(m);
  } else if (m.type === "plugin-ui-event" && m.event === "plugin-data") {
    // "Your data changed" (collection name only): refetch what is on screen.
    if (!EVENTS_OFF) throttle.trigger();
  }
});

// The host can drop a request posted before its listener is attached (seen on
// a direct page load), so a request with no answer fails after a timeout and
// the caller retries: short while the first load is outstanding.
const FIRST_LOAD_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 8000;

function api(method, path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const requestId = ++seq;
    const timer = setTimeout(() => {
      if (!pending.delete(requestId)) return;
      const err = new Error("Peckboard did not answer; retrying…");
      err.timeout = true;
      reject(err);
    }, timeoutMs || REQUEST_TIMEOUT_MS);
    pending.set(requestId, (m) => {
      clearTimeout(timer);
      let data = null;
      try {
        data = m.body ? JSON.parse(m.body) : null;
      } catch (_e) {
        // non-JSON error body; fall through to the status check
      }
      if (m.status >= 200 && m.status < 300) resolve(data || {});
      else {
        const err = new Error((data && data.error) || "request failed (HTTP " + m.status + ")");
        err.status = m.status;
        reject(err);
      }
    });
    parent.postMessage(
      { type: "plugin-ui-fetch", requestId, method, path, body: body === undefined ? undefined : JSON.stringify(body) },
      "*",
    );
  });
}

// Ask the host app to open a session tab (PluginFullPage re-dispatches this
// as `peckboard:open-session`; the iframe cannot navigate the app itself).
function openSession(id) {
  if (id) parent.postMessage({ type: "plugin-ui-open-session", sessionId: String(id) }, "*");
}

/// Stored images, chunk by chunk through `GET image`, as `data:` URLs.
let imgFrame = 0;
const images = createImages(
  (sha, n) => api("GET", P + "/image?sha=" + encodeURIComponent(sha) + (n ? "&n=" + n : "")),
  () => {
    // Coalesce a burst of arriving images into one redraw.
    if (imgFrame) return;
    imgFrame = requestAnimationFrame(() => {
      imgFrame = 0;
      if (runView) runView.imagesChanged();
    });
  },
);

// ── routing and state ────────────────────────────────────────────────────────

const style = document.createElement("style");
style.textContent = CSS + LOOKS_CSS + THREADS_CSS + ROOM_CSS + RESUME_CSS + SESSIONS_CSS + MIGRATE_CSS + RESTORE_CSS + HISTORY_CSS + INPUT_CSS + OBJECTS_CSS;
document.head.appendChild(style);

const app = document.getElementById("app");
const errBox = h("div", { class: "err", role: "alert", testid: "sb-error" });
errBox.hidden = true;
const body = h("div", { class: "body" });
const newBtn = h("button", { class: "btn pri", type: "button", testid: "sb-new", onclick: () => go("#/new") }, icon("plus"), "New run");
const top = h(
  "header",
  { class: "top" },
  h("span", { class: "logo", text: "S" }),
  h("div", { class: "title" }, h("b", { text: "Storyboards" }), h("span", { text: "Structured storyboard review" })),
  h("div", { class: "spacer" }),
  newBtn,
);
const listPage = h("div", { class: "app list" });

/// Mount the list shell. The error box is shared with the run view, which
/// moves it into its own header, so it is re-attached on every route change.
function mountList() {
  listPage.replaceChildren(top, errBox, body);
  app.replaceChildren(listPage);
}

let state = null; // last GET state
let route = parseHash();
let runView = null; // createRunView() for route.id
let pollTimer = null;
let timeouts = 0;
let loaded = false;
let listKey = null;

function parseHash() {
  const hsh = window.location.hash.replace(/^#\/?/, "");
  let m = /^run\/([^/]+)\/review\/(.+)$/.exec(hsh);
  if (m) return { view: "run", id: decodeURIComponent(m[1]), review: decodeURIComponent(m[2]) };
  m = /^run\/([^/]+)$/.exec(hsh);
  if (m) return { view: "run", id: decodeURIComponent(m[1]), review: null };
  if (hsh === "new") return { view: "new" };
  return { view: "list" };
}

function go(hash) {
  if (window.location.hash === hash) onRoute();
  else window.location.hash = hash;
}

function setError(msg) {
  errBox.textContent = msg || "";
  errBox.hidden = !msg;
}

function onRoute() {
  const next = parseHash();
  // Switching review inside the same run keeps the run screen (and its pane,
  // tab and lens); anything else starts fresh.
  const sameRun = runView && route.view === "run" && next.view === "run" && route.id === next.id;
  route = next;
  if (!sameRun) {
    runView = null;
    listKey = null;
    setError(null);
    mountList();
    body.replaceChildren(h("div", { class: "loading", text: "Loading…" }));
  }
  throttle.cancel();
  refresh();
}
window.addEventListener("hashchange", onRoute);

function renderList() {
  const focused = document.activeElement && document.activeElement.getAttribute("data-run");
  const runs = state && Array.isArray(state.runs) ? state.runs : [];
  // Redraw only when something changed (the minute is in the key, for the ages).
  const key = JSON.stringify(runs) + "|" + Math.floor(Date.now() / 60000);
  if (key === listKey) return;
  listKey = key;
  body.replaceChildren(
    h("div", { class: "list-head" }, h("h2", { text: "Runs" }), h("span", { class: "pill", text: runCount(runs.length) })),
    runsList(runs, Date.now(), (id) => go("#/run/" + encodeURIComponent(id)), () => go("#/new"), openListResume),
  );
  if (focused) {
    const again = body.querySelector('[data-run="' + window.CSS.escape(focused) + '"]');
    if (again) again.focus();
  }
}

/// Resume run… from the runs list: the same dialog as the run screen's,
/// over the list. After a resume, open the run.
function openListResume(run) {
  const close = () => wrap.remove();
  const wrap = resumeDialog({
    run,
    models: state && state.models,
    onClose: close,
    onSubmit: async (b) => {
      await api("POST", P + "/resume", { id: run.id, ...b });
      close();
      go("#/run/" + encodeURIComponent(run.id));
    },
  });
  listPage.appendChild(wrap);
}

function renderNew() {
  if (body.querySelector('[data-testid="sb-new-form"]')) return;
  body.replaceChildren(
    newRunForm({
      state,
      loadFiles: (fid) => api("GET", P + "/files?folder=" + encodeURIComponent(fid)),
      onSubmit: async (b) => {
        const res = await api("POST", P + "/start", b);
        go("#/run/" + encodeURIComponent(res.run.id));
      },
      onCancel: () => go("#/"),
    }),
  );
}

/** Is anything on screen still changing? Drives the 5 s poll. */
function anyLive() {
  if (route.view === "run") return !!(runView && runView.live);
  return !!(state && Array.isArray(state.runs) && state.runs.some(isLive));
}

function runActions() {
  const id = route.id;
  return {
    images,
    onBack: () => go("#/"),
    onOpenSession: openSession,
    // Resume a stopped run (resume.js); the dialog loads the model list.
    onResume: async (rid, b) => {
      const res = await api("POST", P + "/resume", { id: rid, ...b });
      throttle.trigger();
      return res;
    },
    loadModels: async () => {
      const s = await api("GET", P + "/state");
      return (s && s.models) || [];
    },
    onCancel: (rid) => action("cancel", { id: rid }),
    onSelectReview: (rev) => go("#/run/" + encodeURIComponent(id) + (rev ? "/review/" + encodeURIComponent(rev) : "")),
    onChange: async (b) => {
      const res = await api("POST", P + "/change", { id, ...b });
      // The change review is the live one now: follow it.
      go("#/run/" + encodeURIComponent(id));
      throttle.trigger();
      return res;
    },
    onWaive: async (ledgerId, note) => {
      await api("POST", P + "/waive", { id, ledger_id: ledgerId, note });
      throttle.trigger();
    },
    // The owner's decision on a fix desk proposal (fixdesk.ts).
    onFixDecide: async (ticketId, accept, note) => {
      const res = await api("POST", P + (accept ? "/fix/accept" : "/fix/reject"), accept ? { id, ticket_id: ticketId } : { id, ticket_id: ticketId, note: note || "" });
      throttle.trigger();
      return res;
    },
    // The owner's decision on an issue thread sent to them (threads.ts):
    // a proposal id, or "none" for no change.
    onThreadDecide: async (threadId, proposalId) => {
      const res = await api("POST", P + "/thread/decide", { id, thread_id: threadId, proposal_id: proposalId });
      throttle.trigger();
      return res;
    },
    // The run chat room (room.ts): one channel's history, the owner's read
    // mark, note and direct decision on a finding.
    onRoomLoad: (channel) => api("GET", P + "/room?id=" + encodeURIComponent(id) + "&channel=" + encodeURIComponent(channel)),
    // More of one list of the run answer (state.ts, `runPart`): findings,
    // ledger entries, room channels, or one long thread's posts.
    onPart: (q) => api("GET", P + "/run?id=" + encodeURIComponent(id) + Object.entries(q).map(([k, v]) => "&" + k + "=" + encodeURIComponent(v)).join("")),
    onRoomRead: async (channel) => {
      await api("POST", P + "/room/read", { id, channel });
      throttle.trigger();
    },
    onRoomPost: async (channel, text) => {
      const res = await api("POST", P + "/room/post", { id, channel, text });
      throttle.trigger();
      return res;
    },
    onRoomDecide: async (ledgerId, status, note) => {
      const res = await api("POST", P + "/room/decide", { id, ledger_id: ledgerId, status, note });
      throttle.trigger();
      return res;
    },
    // The Sessions tab (sessions.js): every run session's tile; `full` names
    // the one tile that wants its last 50 events. Read-only.
    onSessions: (full) => api("GET", P + "/sessions?id=" + encodeURIComponent(id) + (full ? "&full=" + encodeURIComponent(full) : "")),
    // Export the run's references as a library (POST export): answers with the
    // file path and the JSON (the plugin keeps it; it cannot write files).
    // The Pane history tab (history.js) and the owner's chat about the run.
    onHistory: (pane) => api("GET", P + "/history?id=" + encodeURIComponent(id) + "&pane=" + pane),
    onGuide: (q) => api("GET", P + "/guide?id=" + encodeURIComponent(id) + (q.mock !== undefined ? "&mock=" + encodeURIComponent(q.mock) : q.target !== undefined ? "&target=" + encodeURIComponent(q.target) + (q.v ? "&v=" + encodeURIComponent(q.v) : "") : q.ticket ? "&ticket=" + encodeURIComponent(q.ticket) : "&ledger=" + encodeURIComponent(q.ledger))),
    onUseVersion: async (pane, v) => {
      const res = await api("POST", P + "/version/use", { id, pane, version: v.n, sha: v.sha }, MIGRATE_TIMEOUT_MS);
      throttle.trigger();
      return res;
    },
    // The Your input tab (input.js): story decisions and the owner's word on them.
    onInput: () => api("GET", P + "/input?id=" + encodeURIComponent(id)),
    onInputContext: (pane) => api("GET", P + "/input?id=" + encodeURIComponent(id) + "&pane=" + pane),
    onInputAnswer: async (body) => {
      const res = await api("POST", P + "/input/answer", { id, ...body }, MIGRATE_TIMEOUT_MS);
      throttle.trigger();
      return res;
    },
    onInputAdd: async (body) => {
      const res = await api("POST", P + "/input/add", { id, ...body }, MIGRATE_TIMEOUT_MS);
      throttle.trigger();
      return res;
    },
    onAsk: (pane, question) => api("POST", P + "/ask", { id, ...(pane === null ? {} : { pane }), question }, MIGRATE_TIMEOUT_MS),
    onExport: (name) => api("POST", P + "/export", { id, name }),
    onSaveBoxes: async (boxes) => {
      await api("POST", P + "/panes", { id, boxes });
      throttle.trigger();
    },
    // The storage migration (migrate.js): one dry run or step per call, and
    // the report's full lists part by part. Owner only (401 otherwise).
    onMigrate: (rid, b) => api("POST", P + "/migrate", { id: rid, ...b }, MIGRATE_TIMEOUT_MS),
    onMigrateReport: (rid, part) => api("GET", P + "/migrate-report?id=" + encodeURIComponent(rid) + "&part=" + encodeURIComponent(part), undefined, MIGRATE_TIMEOUT_MS),
    onMigrated: () => throttle.trigger(),
    // Restore a missing origin finding (restore.js): a dry run, then apply.
    // Owner only (401 otherwise). Done reloads the run.
    // The page does not poll meanwhile: GET run is the heaviest call, and it
    // would take the plugin's time from the restore.
    onRestore: async (rid, b) => {
      restoring++;
      try {
        return await api("POST", P + "/restore-origin", { id: rid, ...b }, RESTORE_TIMEOUT_MS);
      } finally {
        restoring--;
      }
    },
    onReread: (rid) => api("GET", P + "/run?id=" + encodeURIComponent(rid), undefined, MIGRATE_TIMEOUT_MS),
    onRestored: () => throttle.trigger(),
  };
}

/// Restore calls under way (see onRestore).
let restoring = 0;

async function refresh() {
  clearTimeout(pollTimer);
  if (restoring) {
    pollTimer = setTimeout(() => throttle.trigger(), RETRY_MS);
    return;
  }
  const my = route;
  let next = IDLE_POLL_MS;
  try {
    const firstTimeout = loaded ? undefined : FIRST_LOAD_TIMEOUT_MS;
    if (my.view === "run") {
      const q = "?id=" + encodeURIComponent(my.id) + (my.review ? "&review=" + encodeURIComponent(my.review) : "");
      const data = await api("GET", P + "/run" + q, undefined, firstTimeout);
      if (route !== my) return;
      if (!runView) {
        runView = createRunView(runActions());
        app.replaceChildren(runView.el);
        runView.el.insertBefore(errBox, runView.el.children[2]);
      }
      runView.update(data);
    } else {
      const s = await api("GET", P + "/state", undefined, firstTimeout);
      if (route !== my) return;
      state = s;
      if (my.view === "new") renderNew();
      else renderList();
    }
    loaded = true;
    timeouts = 0;
    setError(null);
    if (anyLive()) next = LIVE_POLL_MS;
  } catch (e) {
    if (route !== my) return;
    next = RETRY_MS;
    if (e && e.timeout) timeouts++;
    if (!(e && e.timeout) || timeouts >= 3) {
      setError(String((e && e.message) || e));
      if (!(e && e.timeout)) next = LIVE_POLL_MS;
      if (!runView && my.view === "run") body.replaceChildren(backToList());
    }
  }
  if (route === my) pollTimer = setTimeout(() => throttle.trigger(), next);
}

function backToList() {
  return h("button", { class: "linkbtn", type: "button", onclick: () => go("#/") }, icon("back"), "All runs");
}

async function action(kind, payload) {
  try {
    await api("POST", P + "/" + kind, payload);
    throttle.trigger();
    return true;
  } catch (e) {
    setError(String((e && e.message) || e));
    return false;
  }
}

const throttle = createThrottle(() => refresh(), THROTTLE_MS);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") throttle.trigger();
});

onRoute();
