// The run's live Sessions tab (docs/WRITER.md, Sessions View), driven by
// `GET sessions?id=<run>[&full=<session>]` (src/sessionsView.ts):
//   banner   why the run is paused or stopped, with a slot for the Resume
//            button (`<span data-slot="resume">`, filled by the resume code;
//            the element is kept across refreshes so what it holds survives)
//   chips    All / Working / Waiting / Stopped, with counts
//   grid     one tile per session: avatar, name, model and review, status
//            dot and label, a progress line with a bar, a monospace feed of
//            its last events, and links (Open session ↗, Full log, Room)
//   earlier  the reviewers of earlier reviews, collapsed
// Blocked tiles come first (the server sorts). Clicking a tile makes it wide
// with its last 50 events. The view polls every 2 s only while it is shown
// (`start` / `stop`, called by the run screen on tab change) and the document
// is visible. Read-only: it never sends anything to a session.
// All agent text goes in with textContent.

import { avatar, h, icon, setChildren } from "./dom.js";
import { clock } from "./util.js";

export const SESSIONS_POLL_MS = 2000;

export const CHIPS = [
  ["all", "All"],
  ["working", "Working"],
  ["waiting", "Waiting"],
  ["stopped", "Stopped"],
];

/// Status → chip group (the server's `statusGroup`).
export function groupOf(status) {
  if (status === "working") return "working";
  if (status === "awaiting_approval" || status === "waiting_originator") return "waiting";
  return "stopped";
}

/// Status → colour tone of the dot, the label and a blocked tile's edge.
const TONE = {
  working: "ok",
  waiting_originator: "ac",
  awaiting_approval: "warn",
  usage_limit: "warn",
  failed: "bad",
  gone: "mute",
  idle_done: "mute",
};
export function toneOf(status) {
  return TONE[status] || "mute";
}

export function countChips(tiles) {
  const out = { all: 0, working: 0, waiting: 0, stopped: 0 };
  for (const t of tiles || []) {
    out.all++;
    out[groupOf(t.status)]++;
  }
  return out;
}

export function filterTiles(tiles, chip) {
  const list = tiles || [];
  return chip && chip !== "all" ? list.filter((t) => groupOf(t.status) === chip) : list;
}

/// `claude:claude-opus-5` → `claude-opus-5`.
function shortModel(m) {
  const s = String(m || "");
  const k = s.indexOf(":");
  return k >= 0 ? s.slice(k + 1) : s;
}

export function createSessionsView(opts) {
  const doc = (opts && opts.document) || document;
  const ui = { chip: "all", expanded: null, earlierOpen: false };
  let data = null;
  let timer = null;
  let active = false;
  let gen = 0;
  let error = null;
  let tilesKey = "";
  const feedPos = new Map(); // session id → { bottom, top }

  // ── shell (built once; refreshes only change what is inside) ─────────────
  const bTitle = h("b", { testid: "sb-sv-banner-title" });
  const bText = h("span", { class: "svb-t", testid: "sb-sv-banner-text" });
  const slot = h("span", { class: "svb-slot", "data-slot": "resume" });
  const banner = h(
    "div",
    { class: "sv-banner", role: "status", testid: "sb-sv-banner" },
    h("span", { class: "svb-ic" }, icon("alert")),
    h("div", { class: "svb-txt" }, bTitle, bText),
    slot,
  );
  banner.hidden = true;

  const chipBtns = CHIPS.map(([id, label]) =>
    h(
      "button",
      {
        class: "svc",
        type: "button",
        "data-chip": id,
        testid: "sb-sv-chip-" + id,
        "aria-pressed": "false",
        onclick: () => {
          ui.chip = id;
          render();
        },
      },
      h("span", { class: "l", text: label }),
      h("span", { class: "n", text: "0" }),
    ),
  );
  const chipsEl = h("div", { class: "sv-chips", role: "toolbar", "aria-label": "Filter sessions", testid: "sb-sv-chips" }, chipBtns);
  const reviewEl = h("span", { class: "sv-rev", testid: "sb-sv-review" });
  const liveEl = h("span", { class: "sv-live", testid: "sb-sv-live" });
  const bar = h("div", { class: "sv-bar" }, chipsEl, h("div", { class: "sv-meta" }, reviewEl, liveEl));
  const errEl = h("div", { class: "sv-err", role: "alert", testid: "sb-sv-error" });
  errEl.hidden = true;
  const grid = h("div", { class: "sv-grid", testid: "sb-sv-grid" });
  const earlierBtn = h("button", {
    class: "sv-earlier-btn",
    type: "button",
    testid: "sb-sv-earlier",
    "aria-expanded": "false",
    onclick: () => {
      ui.earlierOpen = !ui.earlierOpen;
      render();
    },
  });
  const earlierGrid = h("div", { class: "sv-grid", testid: "sb-sv-earlier-grid" });
  const earlierBox = h("section", { class: "sv-earlier" }, earlierBtn, earlierGrid);
  // `data-keep`: the run screen keeps this scroll position across its own
  // redraws (run.js keepScroll), which detach and re-attach this element.
  const el = h("div", { class: "sv", testid: "sb-sessions-view", "data-keep": "sv" }, banner, bar, errEl, grid, earlierBox);

  // ── tiles ──────────────────────────────────────────────────────────────────────
  function toggle(sid) {
    ui.expanded = ui.expanded === sid ? null : sid;
    render();
    // The wide tile wants its 50 events now, not at the next tick.
    if (active) refresh();
  }

  function eventRow(e) {
    const when = e.ts ? clock(e.ts) : e.seq ? "#" + e.seq : "";
    return h("li", { class: "k-" + (e.kind || "text") }, h("time", { text: when }), h("span", { text: e.text || "" }));
  }

  function link(label, onclick, testid, cls, ic) {
    return h(
      "button",
      {
        class: "svl" + (cls ? " " + cls : ""),
        type: "button",
        testid,
        onclick: (ev) => {
          ev.stopPropagation();
          onclick();
        },
      },
      label,
      ic ? icon(ic) : null,
    );
  }

  function tileEl(t) {
    const wide = ui.expanded === t.session_id;
    const tone = toneOf(t.status);
    const sub = [shortModel(t.model) || "model unknown", t.review ? t.review.label : null].filter(Boolean).join(" · ");
    const pct = typeof t.pct === "number" ? Math.max(0, Math.min(100, t.pct)) : null;
    const events = Array.isArray(t.events) ? t.events : [];
    const feed = h(
      "ol",
      { class: "svt-f", testid: "sb-sv-feed", "aria-label": t.label + " activity" },
      events.length ? events.map(eventRow) : h("li", { class: "empty", text: t.earlier && !wide ? "Open the full log to load its events" : "No activity yet" }),
    );
    feed.addEventListener("scroll", () => {
      feedPos.set(t.session_id, { bottom: feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 4, top: feed.scrollTop });
    });
    const links = h(
      "footer",
      { class: "svt-l" },
      link("Open session", () => opts.onOpenSession && opts.onOpenSession(t.links ? t.links.session : t.session_id), "sb-sv-open", null, "open"),
      link(wide ? "Collapse" : "Full log", () => toggle(t.session_id), "sb-sv-full"),
      t.links && t.links.room ? link("Room #" + t.links.room, () => opts.onOpenRoom && opts.onOpenRoom(t.links.room), "sb-sv-room", "room") : null,
    );
    const tile = h(
      "article",
      {
        class: ["svt", "t-" + tone, t.blocked ? "blocked" : "", wide ? "wide" : ""].filter(Boolean).join(" "),
        tabindex: "0",
        role: "button",
        "aria-expanded": wide ? "true" : "false",
        "aria-label": `${t.label}, ${t.status_label}. ${wide ? "Collapse" : "Show the full log"}`,
        "data-sid": t.session_id,
        "data-status": t.status,
        "data-role": t.role,
        testid: "sb-sv-tile",
      },
      h(
        "header",
        { class: "svt-h" },
        avatar({ initials: t.initials, colour: t.colour }),
        h("div", { class: "who" }, h("b", { text: t.label }), h("small", { text: sub })),
        h("span", { class: "svs", testid: "sb-sv-status" }, h("i", { class: "dot", "aria-hidden": "true" }), t.status_label || t.status),
      ),
      h(
        "div",
        { class: "svt-p" },
        h("div", { class: "svt-pl" }, h("span", { text: t.progress || "—", title: t.progress || "" }), pct !== null ? h("span", { class: "n", text: pct + "%" }) : null),
        h("div", { class: "svt-bar" + (pct === null ? " ind" : ""), role: pct === null ? null : "progressbar", "aria-valuenow": pct === null ? null : String(pct), "aria-valuemin": "0", "aria-valuemax": "100" }, h("i", { style: { width: (pct || 0) + "%" } })),
      ),
      feed,
      links,
    );
    tile.addEventListener("click", (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest("button")) return;
      toggle(t.session_id);
    });
    tile.addEventListener("keydown", (ev) => {
      if (ev.target !== tile) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        toggle(t.session_id);
      }
    });
    return tile;
  }

  /// Feeds read like a terminal: they stay on the newest line unless the
  /// owner scrolled up in one.
  function pinFeeds(root) {
    root.querySelectorAll("[data-sid]").forEach((tile) => {
      const f = tile.querySelector(".svt-f");
      if (!f) return;
      const pos = feedPos.get(tile.getAttribute("data-sid"));
      f.scrollTop = !pos || pos.bottom ? f.scrollHeight : pos.top;
    });
  }

  // ── render ────────────────────────────────────────────────────────────────
  function renderLive() {
    const hidden = isHidden();
    const on = active && !hidden && !!data;
    liveEl.classList.toggle("on", on);
    liveEl.textContent = !active ? "Paused" : hidden ? "Paused while hidden" : data ? "Live · " + (clock(data.at) || "now") : "Connecting…";
  }

  function render() {
    renderLive();
    errEl.hidden = !error;
    errEl.textContent = error || "";
    if (!data) {
      setChildren(grid, h("div", { class: "sv-empty", testid: "sb-sv-empty", text: error ? "Could not load the sessions." : "Loading sessions…" }));
      earlierBox.hidden = true;
      return;
    }
    const b = data.banner;
    banner.hidden = !b;
    banner.className = "sv-banner" + (b && b.tone === "bad" ? " bad" : "");
    bTitle.textContent = b ? b.title : "";
    bText.textContent = b ? b.text : "";
    banner.setAttribute("data-kind", b ? b.kind : "");

    reviewEl.textContent = data.review ? data.review.label : "";
    const tiles = Array.isArray(data.tiles) ? data.tiles : [];
    const counts = countChips(tiles);
    for (const btn of chipBtns) {
      const id = btn.getAttribute("data-chip");
      const on = id === ui.chip;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.querySelector(".n").textContent = String(counts[id] || 0);
    }

    const earlier = Array.isArray(data.earlier) ? data.earlier : [];
    const open = ui.earlierOpen || earlier.some((t) => t.session_id === ui.expanded);
    // Rebuild the tiles only when something on them changed: a poll that
    // brings the same answer leaves hover, focus and scroll alone.
    const key = JSON.stringify([tiles, earlier, ui.chip, ui.expanded, open]);
    if (key === tilesKey) return;
    tilesKey = key;
    // Keep keyboard focus on the same tile (or the same link in it).
    const act = doc.activeElement;
    const focusTile = act && act.closest ? act.closest("[data-sid]") : null;
    const focusSid = focusTile && el.contains(focusTile) ? focusTile.getAttribute("data-sid") : null;
    const focusLink = focusSid && act !== focusTile ? act.getAttribute("data-testid") : null;

    const shown = filterTiles(tiles, ui.chip);
    setChildren(
      grid,
      shown.length
        ? shown.map(tileEl)
        : h("div", {
            class: "sv-empty",
            testid: "sb-sv-empty",
            text: tiles.length ? `No ${CHIPS.find((c) => c[0] === ui.chip)[1].toLowerCase()} sessions right now.` : "No sessions yet: the orchestrator starts them as the run goes.",
          }),
    );

    earlierBox.hidden = !earlier.length;
    earlierBtn.setAttribute("aria-expanded", open ? "true" : "false");
    setChildren(earlierBtn, icon(open ? "chevDown" : "chevRight"), `Earlier reviews · ${earlier.length} session${earlier.length === 1 ? "" : "s"}`);
    earlierGrid.hidden = !open;
    setChildren(earlierGrid, open ? earlier.map(tileEl) : []);
    pinFeeds(el);
    if (focusSid) {
      const again = el.querySelector(`[data-sid="${focusSid.replace(/["\\]/g, "")}"]`);
      const target = again && focusLink ? again.querySelector(`[data-testid="${focusLink}"]`) || again : again;
      if (target) target.focus();
    }
  }

  // ── polling ───────────────────────────────────────────────────────────────
  function isHidden() {
    return doc.hidden === true || doc.visibilityState === "hidden";
  }

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (!active || isHidden()) return;
    timer = setTimeout(refresh, SESSIONS_POLL_MS);
  }

  async function refresh() {
    clearTimeout(timer);
    timer = null;
    if (!active) return;
    // The run screen was torn down (another run, the list): stop for good.
    if (data && !el.isConnected) {
      stop();
      return;
    }
    if (isHidden()) {
      renderLive();
      return;
    }
    const my = ++gen;
    try {
      const d = await opts.load(ui.expanded);
      if (my !== gen || !active) return;
      data = d || null;
      error = null;
    } catch (e) {
      if (my !== gen || !active) return;
      error = String((e && e.message) || e);
    }
    render();
    schedule();
  }

  function onVisibility() {
    if (!active) return;
    if (isHidden()) {
      clearTimeout(timer);
      timer = null;
      renderLive();
    } else refresh();
  }
  doc.addEventListener("visibilitychange", onVisibility);

  function start() {
    if (active) return;
    active = true;
    render();
    refresh();
  }

  function stop() {
    if (!active && !timer) return;
    active = false;
    gen++;
    clearTimeout(timer);
    timer = null;
    renderLive();
  }

  render();
  return {
    el,
    ui,
    start,
    stop,
    refresh,
    get active() {
      return active;
    },
    get polling() {
      return timer !== null;
    },
    /// Put every feed back on its newest line (or where the owner left it)
    /// after the run screen re-attached the view.
    pin() {
      pinFeeds(el);
    },
    /// Show an answer without fetching (tests, a first paint).
    update(d) {
      data = d || null;
      render();
    },
  };
}

export const SESSIONS_CSS = `
/* ── sessions tab ───────────────────────────────────────────────────────── */
.sv {
  display: flex; flex-direction: column; gap: 12px; min-width: 0;
  --sv-ok: #4cc38a; --sv-warn: #f0b429; --sv-bad: #ef5b5b; --sv-ac: #6aa8ff; --sv-mute: var(--t3);
}
html[data-theme="light"] .sv { --sv-ok: var(--grn); --sv-warn: var(--amb); --sv-bad: var(--red); --sv-ac: var(--ac); }
/* The view itself scrolls on a wide screen, so the run screen's scroll
   keeping (data-keep) holds its place across redraws; narrower, the page
   scrolls instead. */
.view.v-sessions { align-items: stretch; justify-content: flex-start; padding: 0; container-type: normal; }
.view.v-sessions > .sv { flex: 1 1 auto; min-width: 0; max-height: 100%; overflow: auto; padding: 2px 16px 16px; }
/* \`.app.run\` also matches the runs list's \`.run\` row (align-items: center),
   which would shrink the one-column grid to its content: stretch it. */
.app.run.sv-on .wrap { grid-template-columns: minmax(0, 1fr); align-self: stretch; width: 100%; }
.app.run.sv-on .col-left, .app.run.sv-on .col-right, .app.run.sv-on .stage > .cap, .app.run.sv-on .stage > .film, .app.run.sv-on .stage .follow { display: none; }

.sv-banner {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 12px; color: var(--tx);
  background: color-mix(in srgb, var(--sv-warn) 11%, transparent); border: 1px solid color-mix(in srgb, var(--sv-warn) 38%, transparent);
}
.sv-banner.bad { background: color-mix(in srgb, var(--sv-bad) 11%, transparent); border-color: color-mix(in srgb, var(--sv-bad) 38%, transparent); }
.sv-banner[hidden] { display: none; }
.svb-ic { color: var(--sv-warn); display: inline-grid; flex: none; }
.sv-banner.bad .svb-ic { color: var(--sv-bad); }
.svb-txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.svb-txt b { font-size: 12.5px; font-weight: 600; }
.svb-t { font-size: 12px; color: var(--t2); overflow-wrap: anywhere; }
.svb-slot { display: inline-flex; gap: 6px; flex: none; }
.svb-slot:empty { display: none; }

.sv-bar { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sv-chips { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; min-width: 0; flex-wrap: nowrap; }
.sv-chips::-webkit-scrollbar { display: none; }
.svc {
  display: inline-flex; align-items: center; gap: 7px; padding: 5px 7px 5px 12px; border-radius: 999px; flex: none;
  border: 1px solid var(--bd2); color: var(--t2); font-size: 12px; font-weight: 550; white-space: nowrap; transition: 0.15s;
}
.svc:hover { color: var(--tx); background: var(--s2); }
.svc.on { background: var(--tx); color: var(--bg); border-color: transparent; }
.svc .n { min-width: 20px; text-align: center; font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 999px; background: var(--s2); font-variant-numeric: tabular-nums; }
.svc.on .n { background: color-mix(in srgb, var(--bg) 20%, transparent); }
.sv-meta { margin-left: auto; display: flex; align-items: center; gap: 12px; font-size: 11.5px; color: var(--t3); white-space: nowrap; min-width: 0; }
.sv-rev { overflow: hidden; text-overflow: ellipsis; }
.sv-live { display: inline-flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
.sv-live::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--t3); flex: none; }
.sv-live.on::before { background: var(--sv-ok); animation: pulse 1.4s infinite; }
.sv-err { padding: 8px 12px; border-radius: 10px; background: var(--red2); color: var(--red); font-size: 12px; }
.sv-err[hidden] { display: none; }

.sv-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr)); gap: 12px; align-items: start; }
.sv-grid[hidden] { display: none; }
.sv-empty { grid-column: 1 / -1; padding: 30px 16px; text-align: center; color: var(--t3); font-size: 12.5px; border: 1px dashed var(--bd2); border-radius: 14px; }

.svt {
  --tone: var(--sv-mute);
  position: relative; display: flex; flex-direction: column; gap: 10px; min-width: 0;
  padding: 12px 12px 8px; border-radius: 14px; background: var(--s1); border: 1px solid var(--bd);
  cursor: pointer; transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
html[data-theme="dark"] .svt { background: rgba(255, 255, 255, 0.035); }
html[data-theme="light"] .svt { box-shadow: 0 1px 2px rgba(20, 22, 30, 0.05); }
.svt:hover { border-color: var(--bd2); }
.svt.t-ok { --tone: var(--sv-ok); }
.svt.t-warn { --tone: var(--sv-warn); }
.svt.t-bad { --tone: var(--sv-bad); }
.svt.t-ac { --tone: var(--sv-ac); }
.svt.blocked { border-color: color-mix(in srgb, var(--tone) 50%, transparent); box-shadow: inset 3px 0 0 var(--tone); }
.svt.wide { grid-column: 1 / -1; cursor: default; border-color: var(--bd2); }
.svt-h { display: flex; align-items: center; gap: 10px; min-width: 0; }
.svt-h .who small { font-size: 11px; }
.svs {
  display: inline-flex; align-items: center; gap: 6px; flex: none; padding: 3px 9px 3px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 600; white-space: nowrap; color: var(--tone); background: color-mix(in srgb, var(--tone) 13%, transparent);
}
.svs .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tone); }
.svt.t-ok .svs .dot { animation: pulse 1.4s infinite; }
.svt-p { display: flex; flex-direction: column; gap: 5px; }
.svt-pl { display: flex; gap: 8px; font-size: 12px; color: var(--t2); min-width: 0; }
.svt-pl span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.svt-pl .n { color: var(--t3); font-variant-numeric: tabular-nums; }
.svt-bar { height: 4px; border-radius: 2px; background: var(--s2); overflow: hidden; }
.svt-bar i { display: block; height: 100%; border-radius: 2px; background: var(--tone); transition: width 0.5s; }
.svt.t-mute .svt-bar i { background: color-mix(in srgb, var(--t3) 70%, transparent); }
.svt-bar.ind i { width: 0 !important; }
.svt-f {
  list-style: none; margin: 0; padding: 7px 10px; height: 152px; overflow: auto; border-radius: 10px;
  background: var(--fill); border: 1px solid var(--bd); font: 11px/1.6 var(--mono); color: var(--t2);
}
html[data-theme="dark"] .svt-f { background: rgba(0, 0, 0, 0.3); }
.svt-f::-webkit-scrollbar { width: 6px; }
.svt-f::-webkit-scrollbar-thumb { background: var(--bd2); border-radius: 3px; }
.svt.wide .svt-f { height: auto; max-height: 440px; }
.svt-f li { display: flex; gap: 10px; min-width: 0; white-space: nowrap; }
.svt-f li span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.svt.wide .svt-f li span { white-space: pre-wrap; overflow-wrap: anywhere; }
.svt-f time { flex: none; min-width: 56px; color: var(--t3); font-variant-numeric: tabular-nums; }
.svt-f .k-tool span { color: var(--tx); }
.svt-f .k-error span { color: var(--sv-bad); }
.svt-f .k-approval span { color: var(--sv-warn); }
.svt-f li.empty { color: var(--t3); font-family: var(--font); white-space: normal; }
.svt-l { display: flex; align-items: center; gap: 2px; flex-wrap: nowrap; margin: 0 -6px; min-width: 0; }
.svt-l .svl { flex: none; white-space: nowrap; }
.svl { display: inline-flex; align-items: center; gap: 4px; padding: 4px 6px; border-radius: 7px; font-size: 11.5px; font-weight: 550; color: var(--sv-ac); }
.svl:hover { background: var(--s2); }
.svl .ic { width: 12px; height: 12px; }
.svt-l .svl.room { flex: 0 1 auto; min-width: 0; margin-left: auto; overflow: hidden; text-overflow: ellipsis; display: block; color: var(--t2); font-family: var(--mono); font-size: 11px; }
.svl.room:hover { color: var(--tx); }

.sv-earlier { display: flex; flex-direction: column; gap: 10px; }
.sv-earlier[hidden] { display: none; }
.sv-earlier-btn { display: inline-flex; align-items: center; gap: 6px; align-self: flex-start; color: var(--t2); font-size: 12px; font-weight: 550; padding: 4px 6px; border-radius: 7px; }
.sv-earlier-btn:hover { color: var(--tx); background: var(--s2); }
.sv-earlier-btn .ic { width: 14px; height: 14px; }

@media (max-width: 1180px) {
  .app.run.sv-on .stage { min-height: 0; }
  .view.v-sessions { display: block; }
  .view.v-sessions > .sv { max-height: none; overflow: visible; }
}
@media (max-width: 900px) {
  .view.v-sessions { min-height: 0; }
  .view.v-sessions > .sv { padding: 2px 10px 12px; }
  .sv-bar { flex-direction: column; align-items: stretch; gap: 8px; }
  .sv-chips { width: 100%; }
  .sv-meta { margin-left: 0; justify-content: space-between; }
  .svt-f { height: 140px; }
}
`;
