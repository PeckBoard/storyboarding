// Storyboards page. Runs inside PeckBoard's sandboxed plugin iframe (opaque
// origin, no auth token): all data flows through the parent-proxied
// postMessage fetch bridge (see peckboard/web/src/components/PluginFullPage.tsx).
//
// Hash routes: `#/` runs list, `#/run/<id>` run view.
// Live updates (PLAN.md, Page → Live): refetch on every `plugin-data` event,
// at most one request per 300 ms with a final one after a burst; poll every
// 5 s while a run is live and every 30 s otherwise; refetch when the tab
// becomes visible again.
// All user and agent strings are rendered with textContent.

import { CSS } from "./style.js";
import { h, icon } from "./dom.js";
import { createThrottle, isLive, runCount } from "./util.js";
import { createRunView, runsList } from "./view.js";

const P = "/api/plugin-ui/storyboarding";
const LIVE_POLL_MS = 5000;
const IDLE_POLL_MS = 30000;
const RETRY_MS = 1000;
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
      else reject(new Error((data && data.error) || "request failed (HTTP " + m.status + ")"));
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

/// Fetch every chunk of a stored image and join them into a `data:` URL.
/// Exported on `window` so card 2's intake and card 4's views share one path.
async function loadImage(sha) {
  const first = await api("GET", P + "/image?sha=" + encodeURIComponent(sha));
  const parts = [first.data];
  for (let n = 1; n < first.chunks; n++) {
    const next = await api("GET", P + "/image?sha=" + encodeURIComponent(sha) + "&n=" + n);
    parts.push(next.data);
  }
  return { mime: first.mime, width: first.width, height: first.height, parts };
}
window.sbLoadImage = loadImage;

// ── routing and state ────────────────────────────────────────────────────────

const style = document.createElement("style");
style.textContent = CSS;
document.head.appendChild(style);

const app = document.getElementById("app");
const errBox = h("div", { class: "err", role: "alert", testid: "sb-error" });
errBox.hidden = true;
const body = h("div", { class: "body" });
const top = h(
  "header",
  { class: "top" },
  h("span", { class: "logo", text: "SB" }),
  h("div", { class: "title" }, h("b", { text: "Storyboards" }), h("span", { text: "Structured storyboard review" })),
);
const listPage = h("div", { class: "app" });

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
  const m = /^run\/(.+)$/.exec(hsh);
  if (m) return { view: "run", id: decodeURIComponent(m[1]) };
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
  route = parseHash();
  runView = null;
  listKey = null;
  setError(null);
  mountList();
  app.replaceChildren(listPage);
  body.replaceChildren(h("div", { class: "loading", text: "Loading…" }));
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
    h(
      "div",
      { class: "list-head" },
      h("h2", { text: "Runs" }),
      h("span", { class: "pill", text: runCount(runs.length) }),
    ),
    runsList(runs, Date.now(), (id) => go("#/run/" + encodeURIComponent(id))),
  );
  if (focused) {
    const again = body.querySelector('[data-run="' + window.CSS.escape(focused) + '"]');
    if (again) again.focus();
  }
}

/** Is anything on screen still changing? Drives the 5 s poll. */
function anyLive() {
  if (route.view === "run") return !!(runView && runView.live);
  return !!(state && Array.isArray(state.runs) && state.runs.some(isLive));
}

async function refresh() {
  clearTimeout(pollTimer);
  const my = route;
  let next = IDLE_POLL_MS;
  try {
    const firstTimeout = loaded ? undefined : FIRST_LOAD_TIMEOUT_MS;
    if (my.view === "run") {
      const data = await api("GET", P + "/run?id=" + encodeURIComponent(my.id), undefined, firstTimeout);
      if (route !== my) return;
      if (!runView) {
        runView = createRunView({
          onBack: () => go("#/"),
          onOpenSession: openSession,
          onCancel: (id) => action("cancel", id),
        });
        app.replaceChildren(runView.el);
        runView.el.insertBefore(errBox, runView.el.children[1]);
      }
      runView.update(data);
    } else {
      const s = await api("GET", P + "/state", undefined, firstTimeout);
      if (route !== my) return;
      state = s;
      renderList();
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
      if (!loaded && my.view === "run") body.replaceChildren(backToList());
    }
  }
  if (route === my) pollTimer = setTimeout(() => throttle.trigger(), next);
}

function backToList() {
  return h("button", { class: "linkbtn", type: "button", onclick: () => go("#/") }, icon("back"), "All runs");
}

async function action(kind, id) {
  try {
    await api("POST", P + "/" + kind, { id });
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
