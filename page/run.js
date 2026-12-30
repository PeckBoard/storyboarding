// The run screen (design/f-reviewer-views.html), driven by `GET run`:
//   header   run title, revision pills, review label, phase bar, Orchestrator
//            link, Record change, Cancel
//   left     Reviews (click switches the whole screen to that review) and
//            Sessions (live status, activity, per-pane progress, ↗ opens it)
//   centre   Overview tabs Pane / Page / 2D map / 3D map, Follow live,
//            caption, filmstrip dimmed outside the review's scope; clicking a
//            session swaps the centre for its reviewer view (lenses.js)
//   right    mini plan, severity stats, live findings feed
// A write run (docs/WRITER.md, Page) adds a Write pill, the Ingest / Plan /
// Draw phases, a Shot plan tab, filmstrip placeholders for undrawn panes and
// the Artist session with its own view.
// `update(data)` redraws in place; UI state (pane, tab, lens, orbit, scroll)
// survives every live refresh. All agent text goes in with textContent.

import { avatar, h, icon, setChildren, svg as s } from "./dom.js";
import { normEnv, paneCam, draw3d, orbitCam, orbitDist, envBounds, charsAt } from "./geo.js";
import { map2d, missingItems } from "./map2d.js";
import { renderLens, K } from "./lenses.js";
import { changeDialog } from "./forms.js";
import { fixView, ticketFor } from "./fixes.js";
import { createHistoryView } from "./history.js";
import { createInputView } from "./input.js";
import { createObjectsView } from "./objects.js";
import { looksView } from "./looks.js";
import { threadsView } from "./threads.js";
import { roomView } from "./room.js";
import { createParts } from "./parts.js";
import { createSessionsView } from "./sessions.js";
import { isResumable, resumeDialog } from "./resume.js";
import { LEGACY_TIP, migrateDialog } from "./migrate.js";
import { repairBanner, repairTip, repairsOf, restoreDialog } from "./restore.js";
import {
  ago,
  countSeverity,
  dotClass,
  isLive,
  isWrite,
  phaseSteps,
  reviewBadge,
  reviewLive,
  roleTone,
  runPhases,
  runStatusLabel,
  runTone,
  scopeLabel,
  shotState,
  spanExcerpt,
} from "./util.js";

/// The artist's role card when `roles` does not carry one.
const ARTIST = { id: "artist", name: "Artist", initials: "AR", colour: "#ffb36b" };

const PANE_W = 400;

export { avatar };

export function createRunView(actions) {
  const ui = {
    cur: null,
    view: "pane",
    sel: null,
    follow: true,
    ghost: false,
    room: "all",
    hl: null,
    mode3: "orbit",
    cut: true,
    orbit: { yaw: -1.85, pitch: 0.9, dist: 0 },
    adjust: null, // { boxes: Map(index → box), saving }
    changeOpen: false,
    waiving: null,
    cancelArm: false,
    shot: null, // the shot-plan row picked from the filmstrip (write runs)
    planShown: false, // a write run without panes opened on its Shot plan once
    fix: false, // the pane's "Proposed fix" view (fix desk) is open
    fixSide: "after", // before / after in that view
  };
  let data = null; // the run answer, its lists completed by `parts`
  let ctx = null;
  // The pages of the answer's long lists: the run answer carries the first
  // one of each, `parts` keeps the ones loaded since (parts.js).
  const parts = createParts({ load: (q) => (actions.onPart ? actions.onPart(q) : Promise.reject(new Error("not available"))), changed: () => data && render() });
  let lastKey = "";
  let seen = null; // finding ids already shown (null before the first answer)
  let fresh = new Set();

  // ── shell ──────────────────────────────────────────────────────────────────
  const titleEl = h("b", { testid: "sb-run-title" });
  const subEl = h("span");
  const pills = h("div", { class: "pills" });
  const phasesEl = h("div", { class: "phases", testid: "sb-phases" });
  const orcBtn = h("button", { class: "btn ghost", type: "button", testid: "sb-orc-open", onclick: () => data && actions.onOpenSession(data.run.session_id) }, "Orchestrator ", icon("open"));
  const chgBtn = h("button", { class: "btn pri", type: "button", testid: "sb-record-change", onclick: () => openChange() }, icon("edit"), "Record change");
  const cancelBtn = h("button", { class: "btn ghost", type: "button", testid: "sb-cancel", onclick: () => onCancelClick() }, icon("stop"), "Cancel run");
  // Resume a stopped run (resume.js): shown only for needs-owner, failed and
  // cancelled runs.
  const resumeBtn = h("button", { class: "btn pri", type: "button", testid: "sb-resume-open", onclick: () => openResume() }, "Resume run…");
  resumeBtn.hidden = true;
  // A run in the old storage layout is read-only until the owner migrates it
  // (migrate.js): a header button and a banner open the Migrate dialog.
  const migrateBtn = h("button", { class: "btn pri", type: "button", testid: "sb-migrate-open", onclick: () => openMigrate() }, "Migrate…");
  migrateBtn.hidden = true;
  const migBanner = h(
    "div",
    { class: "migban", role: "status", testid: "sb-legacy-banner" },
    icon("alert"),
    h(
      "div",
      {},
      h("b", { text: "This run uses the old storage format and is read-only." }),
      h("p", { text: "Everything is visible, but nothing can change until you migrate it. Nothing has been lost. Start with a dry run — it only reads." }),
    ),
    h("button", { class: "btn pri", type: "button", testid: "sb-legacy-migrate", onclick: () => openMigrate() }, "Migrate…"),
  );
  migBanner.hidden = true;
  // A finding the resume guard needs repaired first (GET run `repair_needed`,
  // restore.js): the red Repair banner, one Restore finding… per restorable one.
  const repairBan = h("div", { class: "repban", role: "status", testid: "sb-repair-banner" });
  repairBan.hidden = true;
  let repairKey = "";
  // Export the run's references as a library for later chapters (library.ts):
  // a name input under the header, then the answer's path.
  const expName = h("input", { class: "inp", type: "text", maxlength: "64", placeholder: "book-1", "aria-label": "Library name", testid: "sb-export-name", autocomplete: "off", spellcheck: "false" });
  const expMsg = h("span", { class: "expmsg", role: "status", testid: "sb-export-msg" });
  const expSave = h("button", { class: "btn pri", type: "button", testid: "sb-export-save", onclick: () => doExport() }, "Export");
  const expBox = h("div", { class: "banner expbox", testid: "sb-export" }, h("b", { text: "Export references" }), expName, expSave, expMsg);
  expBox.hidden = true;
  const expBtn = h("button", { class: "btn ghost", type: "button", testid: "sb-export-open", onclick: () => {
    expBox.hidden = !expBox.hidden;
    if (!expBox.hidden) expName.focus();
  } }, "Export");
  async function doExport() {
    const name = expName.value.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
      expMsg.textContent = "Use letters, digits, '-' or '_' (max 64).";
      return;
    }
    expSave.disabled = true;
    expMsg.textContent = "Exporting…";
    try {
      const res = await actions.onExport(name);
      expMsg.textContent = `Kept as “${res.name}” (${res.cast} character${res.cast === 1 ? "" : "s"}): new runs in this folder can inherit it. To write ${res.path} too, ask the orchestrator to run sbr_export.`;
    } catch (e) {
      expMsg.textContent = String((e && e.message) || e);
    } finally {
      expSave.disabled = false;
    }
  }
  const top = h(
    "header",
    { class: "top" },
    h("button", { class: "linkbtn", type: "button", testid: "sb-back", onclick: () => actions.onBack() }, icon("back"), h("span", { class: "hide-sm", text: "All runs" })),
    h("span", { class: "logo", text: "S" }),
    h("div", { class: "title" }, titleEl, subEl),
    pills,
    phasesEl,
    h("div", { class: "tacts" }, orcBtn, migrateBtn, resumeBtn, chgBtn, expBtn, cancelBtn),
  );
  const banner = h("div", { class: "banner", role: "status", testid: "sb-banner" });
  banner.hidden = true;

  const revN = h("span", { class: "n" });
  const revs = h("div", { class: "revs", testid: "sb-reviews" });
  const sessN = h("span", { class: "n" });
  const sess = h("div", { class: "scroll", testid: "sb-sessions" });
  const left = h(
    "section",
    { class: "card col-left" },
    h("div", { class: "ch" }, h("h2", { text: "Reviews" }), revN),
    revs,
    h("div", { class: "ch tight" }, h("h2", { text: "Sessions" }), sessN),
    sess,
  );

  const viewT = h("h2", { testid: "sb-view-title" });
  const segBtns = ["pane", "history", "input", "page", "2d", "3d", "plan", "looks", "objects", "threads", "room", "sessions"].map((v) =>
    h("button", { type: "button", "data-v": v, testid: "sb-tab-" + v, onclick: () => {
      ui.view = v;
      ui.sel = null;
      // The history stays on the pane it was opened for.
      if (v === "history") ui.follow = false;
      render();
    } }, { pane: "Pane", history: "Pane history", input: "Your input", page: "Page", "2d": "2D map", "3d": "3D map", plan: "Shot plan", looks: "Looks", objects: "Objects", threads: "Threads", room: "Room", sessions: "Sessions" }[v]),
  );
  const seg = h("div", { class: "seg", role: "tablist" }, segBtns);
  // The live Sessions tab (sessions.js): one tile per run session, with its
  // own 2 s poll while the tab is shown. Read-only.
  const sessionsView = createSessionsView({
    load: (full) => (actions.onSessions ? actions.onSessions(full) : Promise.reject(new Error("The Sessions view is not available here."))),
    onOpenSession: (sid) => actions.onOpenSession(sid),
    onOpenRoom: (channel) => {
      ui.view = "room";
      ui.roomCh = channel;
      ui.sel = null;
      render();
    },
  });
  // The Pane history tab (history.js) keeps its own element too.
  const historyView = createHistoryView({
    images: actions.images,
    load: (p) => (actions.onHistory ? actions.onHistory(p) : Promise.reject(new Error("The pane history is not available here."))),
    guide: (q) => actions.onGuide(q),
    ask: (p, q) => actions.onAsk(p, q),
    use: (p, v) => actions.onUseVersion(p, v),
    openSession: (sid) => actions.onOpenSession(sid),
    onPane: (i) => {
      ui.cur = i;
      ui.follow = false;
      render();
    },
  });
  // The Your input tab (input.js), the same way.
  const inputView = createInputView({
    images: actions.images,
    load: () => (actions.onInput ? actions.onInput() : Promise.reject(new Error("Your input is not available here."))),
    context: (p) => actions.onInputContext(p),
    guide: (q) => actions.onGuide(q),
    answer: (b) => actions.onInputAnswer(b),
    add: (b) => actions.onInputAdd(b),
  });
  // The Objects tab (objects.js), the same way.
  const objectsView = createObjectsView({
    images: actions.images,
    load: () => (actions.onPart ? actions.onPart({ part: "objects" }) : Promise.reject(new Error("The objects are not available here."))),
  });
  const followBtn = h("button", { class: "tg", type: "button", "aria-label": "Follow live", "aria-pressed": "true", testid: "sb-follow", onclick: () => {
    ui.follow = !ui.follow;
    render();
  } });
  const viewEl = h("div", { class: "view", testid: "sb-stage" });
  const capEl = h("div", { class: "cap", testid: "sb-cap" });
  const filmEl = h("div", { class: "film", testid: "sb-film" });
  const centre = h(
    "section",
    { class: "card stage" },
    h("div", { class: "ch" }, viewT, seg, h("div", { class: "follow" }, h("span", { text: "Follow live" }), followBtn)),
    viewEl,
    capEl,
    filmEl,
  );

  const envT = h("h2", { text: "Environment" });
  const envN = h("span", { class: "n" });
  const mini = h("div", { class: "map", testid: "sb-mini", title: "Open the 2D map", role: "button", tabindex: "0" });
  mini.addEventListener("click", () => {
    ui.view = "2d";
    ui.sel = null;
    render();
  });
  const stats = h("div", { class: "stats", testid: "sb-stats" });
  const fN = h("span", { class: "n" });
  const feed = h("div", { class: "scroll feed", testid: "sb-feed" });
  const right = h(
    "section",
    { class: "card col-right" },
    h("div", { class: "ch" }, envT, envN),
    mini,
    stats,
    h("div", { class: "ch tight" }, h("h2", { text: "Live findings" }), fN),
    feed,
  );

  const overlay = h("div", { class: "overlay" });
  const el = h("div", { class: "app run" }, top, migBanner, repairBan, banner, expBox, h("div", { class: "wrap" }, left, centre, right), overlay);

  // Persistent 3D canvas with orbit controls (the design keeps one canvas so a
  // drag survives redraws).
  const cv3 = h("canvas", { class: "cv3", testid: "sb-3d", "aria-label": "3D view of the environment" });
  let drag = null;
  cv3.addEventListener("pointerdown", (e) => {
    if (ui.mode3 !== "orbit") return;
    drag = [e.clientX, e.clientY, ui.orbit.yaw, ui.orbit.pitch];
    if (cv3.setPointerCapture) cv3.setPointerCapture(e.pointerId);
  });
  cv3.addEventListener("pointermove", (e) => {
    if (!drag) return;
    ui.orbit.yaw = drag[2] - (e.clientX - drag[0]) * 0.008;
    ui.orbit.pitch = Math.max(0.15, Math.min(1.45, drag[3] + (e.clientY - drag[1]) * 0.006));
    paint3d();
  });
  cv3.addEventListener("pointerup", () => (drag = null));
  cv3.addEventListener("pointercancel", () => (drag = null));
  cv3.addEventListener(
    "wheel",
    (e) => {
      if (ui.mode3 !== "orbit") return;
      e.preventDefault();
      ui.orbit.dist = Math.max(6, Math.min(120, ui.orbit.dist * (e.deltaY > 0 ? 1.08 : 0.93)));
      paint3d();
    },
    { passive: false },
  );

  const dark = () => document.documentElement.dataset.theme !== "light";

  function paint3d() {
    if (!ctx || !ctx.env || !cv3.isConnected) return;
    const r = cv3.getBoundingClientRect();
    if (!r.width) return;
    if (!ui.orbit.dist) ui.orbit.dist = orbitDist(ctx.env);
    const common = { badWalls: ctx.badWalls, badItems: ctx.badItems, hl: ui.hl, label: (i) => String(ctx.paneOrder.indexOf(i) + 1) };
    if (ui.mode3 === "orbit") {
      draw3d(cv3, r.width, r.height, ctx.env, orbitCam(ctx.env, ui.orbit), (45 * Math.PI) / 180, { ...common, bg: dark() ? "#101218" : "#e8e9ee", dark: dark(), cutaway: ui.cut, frustum: ui.cur, pane: ui.cur });
    } else {
      const pc = paneCam(ctx.env, ui.cur);
      draw3d(cv3, r.width, r.height, ctx.env, pc && pc.cam, pc ? pc.fov : 1, { ...common, pane: ui.cur, expect: ui.cur });
    }
  }

  // ── context: everything the views derive from one answer ──────────────────
  function buildCtx(d) {
    const panes = (d.panes || []).slice().sort((a, b) => a.index - b.index);
    const byIdx = new Map(panes.map((p) => [p.index, p]));
    const reviews = d.reviews || [];
    const review = reviews.find((r) => r.id === d.review) || null;
    const roles = d.roles || [];
    const info = (id) => roles.find((r) => r.id === id) || (id === "artist" ? ARTIST : { id, name: id, initials: (id || "??").slice(0, 2).toUpperCase(), colour: "#6b7282" });
    const sessions = review ? review.sessions || [] : [];
    const sessionOf = new Map(sessions.map((x) => [x.role, x]));
    const findings = d.findings || [];
    const env = normEnv(d.env);
    const report = d.reports || {};
    const label = (i) => (byIdx.get(i) ? byIdx.get(i).label : `pane ${i + 1}`);
    const scope = review ? review.scope || [] : panes.map((p) => p.index);
    const write = isWrite(d.run);
    const shots = write && Array.isArray(d.shot_plan) ? d.shot_plan.map((row, k) => ({ row, k, ...shotState(row, k, d.run, panes) })) : [];
    const drawn = shots.filter((x) => x.drawn).length;
    // The pane the artist is on: the first undrawn row while drawing.
    const drawing = write && d.run.phase === "drawing" && isLive(d.run) ? shots.find((x) => !x.drawn) || null : null;
    const latest = shots.filter((x) => x.drawn).pop() || null;
    return {
      d,
      run: d.run,
      panes,
      byIdx,
      paneOrder: panes.map((p) => p.index),
      reviews,
      review,
      liveReview: reviews.find((r) => r.id === d.live_review) || null,
      roles,
      info,
      sessions,
      sessionOf,
      findings,
      env,
      reports: report,
      ledger: d.ledger || [],
      changes: d.changes || [],
      label,
      scope,
      inScope: (i) => !review || scope.includes(i),
      badWalls: new Set(findings.filter((f) => f.wall_id).map((f) => f.wall_id)),
      badItems: new Set(findings.filter((f) => f.object_id).map((f) => f.object_id)),
      missing: env ? missingItems(env, report.inventory, findings) : [],
      images: actions.images,
      fresh,
      write,
      shots,
      artist: { total: shots.length, drawn, drawing, latest, model: d.run.artist_model || "", session_id: d.run.artist_session_id || null, rev: d.run.shot_plan_rev || 0 },
      ledgerLeft: parts.left("ledger"),
      moreLedger: () => parts.more("ledger"),
      excerpt: typeof d.manuscript_excerpt === "string" ? d.manuscript_excerpt : "",
      now: Date.now(),
    };
  }

  /// The pane a role's view centres on: where the role is now, else the
  /// overview's current pane.
  function lensPane(role) {
    const st = ctx.sessionOf.get(role);
    if (st && st.status === "live" && st.current_pane !== null && st.current_pane !== undefined && ctx.byIdx.has(st.current_pane)) return st.current_pane;
    return ui.cur;
  }

  // ── pane image ─────────────────────────────────────────────────────────────

  function aspectOf(sha) {
    const im = ctx.images && ctx.images.get(sha);
    return im && im.w && im.h ? im.w / im.h : PANE_W / 240;
  }

  /// The drawn pane as SVG (viewBox in a 400-wide space), optionally cropped
  /// to `crop` (0–1) and with the finding boxes of the shown review.
  function paneSvg(i, o = {}) {
    const p = ctx.byIdx.get(i);
    const sha = p && p.image;
    const ar = aspectOf(sha);
    const W = PANE_W;
    const H = W / ar;
    const vb = o.crop ? [o.crop[0] * W, o.crop[1] * H, o.crop[2] * W, o.crop[3] * H] : [0, 0, W, H];
    const sv = s("svg", { viewBox: vb.join(" "), class: "pimg", preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": p ? "Pane " + p.label : "Pane" });
    sv.append(s("rect", { x: 0, y: 0, width: W, height: H, class: "pbg" }));
    const im = ctx.images && ctx.images.get(sha);
    if (im) sv.append(s("image", { href: im.url, x: 0, y: 0, width: W, height: H, preserveAspectRatio: "none" }));
    else sv.append(s("text", { x: W / 2, y: H / 2, class: "pmsg", "text-anchor": "middle", text: !sha ? "No image" : ctx.images && ctx.images.failed(sha) ? "Image failed to load" : "Loading…" }));
    if (o.boxes) {
      const list = ctx.findings.filter((f) => f.pane === i && f.box);
      for (const f of list) {
        const [x, y, w, hh] = [f.box[0] * W, f.box[1] * H, f.box[2] * W, f.box[3] * H];
        const dim = o.sel && o.sel !== "orchestrator" && o.sel !== f.role;
        sv.append(s("rect", { x, y, width: w, height: hh, class: "vbox" + (ctx.fresh.has(f.id) ? " new" : "") + (dim ? " dim" : ""), "data-finding": f.id }));
        if (!dim && o.labels !== false) {
          const lab = f.severity + " · " + ctx.info(f.role).name;
          const lw = lab.length * 6.3 + 14;
          const lx = Math.max(0, Math.min(x, W - lw - 2));
          const ly = y > 22 ? y - 22 : Math.min(y + hh + 4, H - 20);
          sv.append(s("g", { class: "vlbl" }, s("rect", { x: lx, y: ly, width: lw, height: 18, rx: 5 }), s("text", { x: lx + 7, y: ly + 12.5, text: lab })));
        }
      }
    }
    if (o.extra) o.extra(sv, W, H);
    return sv;
  }
  ctx = null;

  // ── header ─────────────────────────────────────────────────────────────────
  function renderHeader() {
    const { run, review } = ctx;
    const legacy = !!run.needs_migration;
    const repairs = legacy ? [] : repairsOf(ctx.d);
    titleEl.textContent = run.title || run.id;
    subEl.textContent = `${ctx.write ? "Storyboard Writer" : "Storyboard Review"} · ${run.id}`;
    const sbRev = review && review.sb_rev ? review.sb_rev : ctx.d.panes_sb_rev || run.sb_rev;
    const envRev = review && review.env_rev ? review.env_rev : run.env_rev;
    const moved = sbRev !== run.sb_rev || envRev !== run.env_rev;
    const art = ctx.artist;
    setChildren(
      pills,
      ctx.write ? h("span", { class: "pill wr", testid: "sb-pill-mode", title: "Writer mode: the storyboard is drawn from the chapter", text: "Write" }) : null,
      ctx.write && art.total && art.drawn < art.total ? h("span", { class: "pill", testid: "sb-pill-drawn", text: `Drawn ${art.drawn}/${art.total}` }) : null,
      ctx.write && !sbRev ? null : h("span", { class: "pill", testid: "sb-pill-sb", title: moved ? `The run is on storyboard r${run.sb_rev}` : null, text: `Storyboard r${sbRev}` }),
      ctx.write && !envRev ? null : h("span", { class: "pill", testid: "sb-pill-env", title: moved ? `The run is on environment r${run.env_rev}` : null, text: `Environment r${envRev}` }),
      h("span", { class: "pill", testid: "sb-pill-review", text: review ? review.label : "No review yet" }),
      // The phase bar says a live run is running; the pill only names the
      // states the bar cannot (closed, paused, failed, cancelled).
      isLive(run) ? null : h("span", { class: "pill " + runTone(run), testid: "sb-pill-status", text: runStatusLabel(run) }),
      legacy ? h("span", { class: "pill warn", testid: "sb-pill-legacy", title: LEGACY_TIP, text: "Read-only · old storage" }) : null,
      repairs.length ? h("span", { class: "pill bad", testid: "sb-pill-repair", title: repairTip(repairs), text: "Repair needed" }) : null,
    );
    const live = ctx.liveReview;
    const width = (p) => {
      if (!p.on) return p.width;
      if (p.id === "drawing" && art.total) return Math.max(5, Math.round((art.drawn / art.total) * 100));
      if ((p.id === "review" || p.id === "re_review") && live && live.sessions && live.sessions.length) {
        const all = live.sessions.reduce((a, x) => a + Object.values(x.panes || {}).filter((v) => v !== "n/a").length, 0);
        const done = live.sessions.reduce((a, x) => a + Object.values(x.panes || {}).filter((v) => v === "clear" || v === "finding").length, 0);
        return all ? Math.max(5, Math.min(100, Math.round((done / all) * 100))) : 45;
      }
      return 45;
    };
    setChildren(
      phasesEl,
      phaseSteps(run, runPhases(run, ctx.d.phases)).map((p) =>
        h("div", { class: "ph" + (p.done ? " done" : p.on ? " on" : "") }, h("i", {}, h("b", { style: { width: width(p) + "%" } })), h("span", { text: p.label })),
      ),
    );
    orcBtn.disabled = !run.session_id;
    // A legacy run takes no writes (the plugin refuses them): its writing
    // actions are disabled with the reason, and Migrate… is the one primary.
    const tip = legacy ? LEGACY_TIP : null;
    chgBtn.disabled = legacy || !ctx.panes.length || !isLive(run) && run.status !== "needs-owner";
    cancelBtn.disabled = legacy || !isLive(run) && run.status !== "needs-owner";
    if (legacy) ui.cancelArm = false;
    setChildren(cancelBtn, icon("stop"), ui.cancelArm ? "Confirm cancel" : "Cancel run");
    cancelBtn.classList.toggle("danger", ui.cancelArm);
    resumeBtn.hidden = !isResumable(run) || !actions.onResume;
    resumeBtn.disabled = legacy || repairs.length > 0;
    for (const b of [chgBtn, cancelBtn]) {
      if (tip) b.title = tip;
      else b.removeAttribute("title");
    }
    const rTip = tip || (repairs.length ? repairTip(repairs) : null);
    if (rTip) resumeBtn.title = rTip;
    else resumeBtn.removeAttribute("title");
    chgBtn.className = "btn " + (legacy ? "ghost" : "pri");
    resumeBtn.className = "btn " + (legacy || repairs.length ? "ghost" : "pri");
    // Rebuilt only when the list changes, so a live refresh keeps focus.
    const rKey = JSON.stringify(repairs) + "|" + !!actions.onRestore;
    if (rKey !== repairKey) {
      repairKey = rKey;
      repairBan.replaceChildren(...(repairs.length ? repairBanner(repairs, actions.onRestore ? (item) => openRestore(item) : null) : []));
    }
    repairBan.hidden = !repairs.length;
    migrateBtn.hidden = !legacy || !actions.onMigrate;
    migBanner.hidden = !legacy;
    migBanner.querySelector("button").hidden = !actions.onMigrate;
    // The legacy banner says why the run is stopped; the paused one would
    // only repeat the storage message.
    const msg = legacy ? "" : run.status === "needs-owner" ? "Paused for you: " + (run.owner_reason || "the round cap was reached") : run.error ? run.error : "";
    banner.textContent = msg;
    banner.hidden = !msg;
    banner.className = "banner" + (run.status === "failed" ? " bad" : "");
  }

  function onCancelClick() {
    if (!data) return;
    if (!ui.cancelArm) {
      ui.cancelArm = true;
      render();
      setTimeout(() => {
        ui.cancelArm = false;
        if (data) render();
      }, 4000);
      return;
    }
    ui.cancelArm = false;
    actions.onCancel(data.run.id);
    render();
  }

  // ── left: reviews and sessions ────────────────────────────────────────────
  function renderReviews() {
    const list = ctx.reviews;
    revN.textContent = list.length ? list.length + " review" + (list.length > 1 ? "s" : "") : "";
    setChildren(
      revs,
      list.length
        ? list.map((r) => {
            const b = reviewBadge(r);
            const chg = ctx.changes.filter((c) => (r.change_ids || []).includes(c.id));
            const n = (r.sessions || []).length;
            const row = h(
              "button",
              { class: "rv" + (r.id === ctx.d.review ? " on" : ""), type: "button", "data-review": r.id, testid: "sb-review", "aria-pressed": r.id === ctx.d.review ? "true" : "false" },
              h("span", { class: "rt" }, h("b", { text: r.label }), K(b.tone, b.text)),
              h("small", { text: `${n || ctx.run.settings.roles.length} reviewers · ${scopeLabel(r.scope, ctx.panes)}` }),
              chg.length ? h("span", { class: "chg" }, chg.map((c) => h("span", { text: c.summary }))) : null,
            );
            row.addEventListener("click", () => {
              ui.sel = null;
              ui.adjust = null;
              actions.onSelectReview(r.id === ctx.d.live_review ? null : r.id);
            });
            return row;
          })
        : h("div", { class: "empty", text: ctx.run.now || "No reviews yet." }),
    );
  }

  function sessionRow(role, o) {
    const inf = ctx.info(role);
    const sel = ui.sel === role;
    const badge = o.badge
      ? h("span", { class: "badge g", text: o.badge })
      : o.findings
      ? h("span", { class: "badge r", text: String(o.findings) })
      : o.status === "clear"
        ? h("span", { class: "badge g", text: "Clear" })
        : o.status === "queued" || o.status === "idle"
          ? h("span", { class: "badge q", text: o.status === "queued" ? "Queued" : "Not started" })
          : o.status === "failed"
            ? h("span", { class: "badge r", text: "Failed" })
            : o.status === "stopped"
              ? h("span", { class: "badge q", text: "Stopped" })
              : null;
    const open = h("button", { class: "open", type: "button", title: "Open session", "aria-label": "Open the " + inf.name + " session", testid: "sb-open-session", disabled: !o.session_id }, icon("open"));
    open.addEventListener("click", (e) => {
      e.stopPropagation();
      actions.onOpenSession(o.session_id);
    });
    const act = h("div", { class: "act" });
    if (o.status === "live" && o.pane !== null && o.pane !== undefined && ctx.byIdx.has(o.pane)) act.append(h("em", { text: ctx.label(o.pane) }), " · ", o.activity || "Working");
    else if (o.status === "live" && o.shot) act.append(h("em", { text: o.shot }), " · ", o.activity || "Working");
    else act.textContent = o.activity || "";
    const row = h(
      "div",
      { class: "ss" + (sel ? " sel" : ""), role: "button", tabindex: "0", "data-role": role, testid: "sb-session", "aria-pressed": sel ? "true" : "false" },
      h("div", { class: "row" }, avatar(inf, roleTone(o.status)), h("div", { class: "who" }, h("b", { text: inf.name }), h("small", { text: (o.model || "") + " · " + o.kind })), badge, open),
      act,
      o.dots ? h("div", { class: "dots" }, o.dots.map((c) => h("i", { class: c }))) : o.panes ? h("div", { class: "dots" }, ctx.paneOrder.map((i) => h("i", { class: dotClass(o.panes[String(i)]) }))) : null,
    );
    const toggle = () => {
      ui.sel = ui.sel === role ? null : role;
      render();
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
    return row;
  }

  function renderSessions() {
    const { run } = ctx;
    const rows = [];
    rows.push(sessionRow("orchestrator", { status: isLive(run) ? "live" : run.status === "closed" ? "clear" : "", model: run.model, session_id: run.session_id, activity: run.now || "", kind: "coordinator" }));
    // The environment builder is a subagent the orchestrator spawns: the plugin never learns its
    // model (it registers itself on its first sbr_env_* call), so it is not guessed.
    if (run.env_session_id) rows.push(sessionRow("environment_builder", { status: "", model: "—", session_id: run.env_session_id, activity: `Environment r${run.env_rev}`, kind: "builder" }));
    let live = 0;
    if (ctx.write) {
      const a = ctx.artist;
      const done = a.total > 0 && a.drawn >= a.total;
      const st = a.drawing ? "live" : !a.session_id ? "idle" : "";
      if (st === "live") live++;
      rows.push(
        sessionRow("artist", {
          status: st,
          badge: done ? "Drawn" : null,
          model: a.model,
          session_id: a.session_id,
          shot: a.drawing ? a.drawing.row.id : null,
          activity: a.drawing ? `Drawing · ${a.drawn}/${a.total} drawn` : !a.session_id ? "Starts when the drawing starts" : `${a.drawn}/${a.total} panes drawn`,
          dots: a.total ? ctx.shots.map((x) => (x.drawn ? "o" : x === a.drawing ? "w" : "")) : null,
          kind: "artist",
        }),
      );
    }
    const enabled = run.settings && run.settings.roles ? run.settings.roles : [];
    const models = (run.settings && run.settings.models) || {};
    for (const role of enabled) {
      const st = ctx.sessionOf.get(role);
      if (st && st.status === "live") live++;
      rows.push(
        sessionRow(
          role,
          st
            ? { status: st.status, model: st.model, session_id: st.session_id, activity: st.activity, pane: st.current_pane, findings: st.findings, panes: st.panes, kind: "reviewer" }
            : { status: "idle", model: models[role] || run.model, session_id: null, activity: "Starts with the first review", kind: "reviewer" },
        ),
      );
    }
    sessN.textContent = `${live} running · ${enabled.length + 1 + (ctx.write ? 1 : 0)} total`;
    setChildren(sess, rows);
  }

  // ── centre ─────────────────────────────────────────────────────────────────
  function renderStage() {
    for (const b of segBtns) {
      const on = ui.sel === null && b.dataset.v === ui.view;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
      if (b.dataset.v === "plan") b.hidden = !ctx.write;
      if (b.dataset.v === "room") {
        // The owner's unread posts across every channel, as a badge on the tab.
        const n = (data && data.room && data.room.unread) || 0;
        b.textContent = "Room";
        if (n) b.append(h("span", { class: "rmbadge tab", testid: "sb-room-tab-unread", text: String(n), "aria-label": `${n} unread` }));
      }
    }
    followBtn.classList.toggle("on", ui.follow);
    followBtn.setAttribute("aria-pressed", ui.follow ? "true" : "false");

    // Somebody is typing or choosing in this view: a redraw takes the field
    // out of the page, and with it the focus and what was typed. The view is
    // left alone until they are done; the rest of the screen still updates.
    const cls = "view" + (ui.sel !== null ? " lensv" : " v-" + ui.view);
    const at = document.activeElement;
    const typing = !!at && viewEl.contains(at) && (at.tagName === "TEXTAREA" || at.tagName === "SELECT" || (at.tagName === "INPUT" && !["radio", "checkbox", "button", "submit"].includes(at.type)));
    if (typing && viewEl.className === cls) return;
    const keep = keepScroll(viewEl);
    // The view's own place too: emptying it scrolls it to the top.
    const own = [viewEl.scrollTop, viewEl.scrollLeft, viewEl.className];
    viewEl.replaceChildren();
    viewEl.className = cls;
    if (ui.sel !== null) {
      viewEl.append(
        renderLens(ui.sel, {
          ...ctx,
          lensPane,
          paneSvg,
          cur: ui.cur,
          ui,
          onBack: () => {
            ui.sel = null;
            render();
          },
          onOpenSession: actions.onOpenSession,
          onPick: (i) => {
            ui.cur = i;
            ui.follow = false;
            render();
          },
          onWaive: actions.onWaive,
          rerender: render,
        }),
      );
      viewT.textContent = ctx.info(ui.sel).name + (ui.sel === "artist" ? " · drawing view" : " · reviewer view");
    } else if (ui.view === "plan") stagePlan();
    else if (ui.view === "looks") stageLooks();
    else if (ui.view === "threads") stageThreads();
    else if (ui.view === "room") stageRoom();
    else if (ui.view === "sessions") stageSessions();
    else if (ui.view === "input") stageInput();
    else if (ui.view === "objects") stageObjects();
    else if (!ctx.panes.length) {
      viewEl.append(empty("No panes yet", noPanesText()));
      viewT.textContent = "Storyboard";
    } else if (ui.view === "history") stageHistory();
    else if (ui.view === "pane") stagePane();
    else if (ui.view === "page") stagePage();
    else if (ui.view === "2d") stage2d();
    else stage3d();
    restoreScroll(viewEl, keep);
    if (own[2] === cls) {
      viewEl.scrollTop = own[0];
      viewEl.scrollLeft = own[1];
    }
    // The Sessions tab takes the whole width and polls only while shown.
    const svOn = ui.sel === null && ui.view === "sessions";
    el.classList.toggle("sv-on", svOn || (ui.sel === null && (ui.view === "input" || ui.view === "objects")) || (ui.sel === null && ui.view === "history" && ctx.panes.length > 0));
    if (svOn) sessionsView.start();
    else sessionsView.stop();
  }

  function noPanesText() {
    const run = ctx.run;
    if (ctx.write) {
      const a = ctx.artist;
      if (run.phase === "ingest") return "The orchestrator is extracting the chapter's text; the shot plan comes next.";
      if (run.phase === "shot_plan") return "The orchestrator is planning the shots from the manuscript.";
      if (run.phase === "environment") return "The environment model is being built; the artist starts drawing once it is committed.";
      if (run.phase === "drawing") return `The artist has drawn ${a.drawn} of ${a.total} panes; they open here once all are drawn and the review starts.`;
    }
    return run.status === "intake" ? "The orchestrator registers the storyboard's panes during intake." : "This run has no panes.";
  }

  function empty(title, text) {
    return h("div", { class: "vempty", testid: "sb-empty" }, h("b", { text: title }), h("p", { text }));
  }

  // ── shot plan (write runs) ───────────────────────────────────────────────────────
  function roomName(id) {
    if (!id) return "—";
    const r = ctx.env && ctx.env.rooms.find((x) => x.id === id);
    return r ? r.name : id;
  }
  function castNames(ids) {
    const list = Array.isArray(ids) ? ids : [];
    if (!list.length) return "—";
    return list.map((id) => {
      const c = ctx.env && ctx.env.characters.find((x) => x.id === id);
      return c ? c.name : id;
    }).join(", ");
  }
  // ── sessions (both modes) ───────────────────────────────────────────────────
  /// The same view element every redraw, so its chips, wide tile, feeds and
  /// the banner's Resume slot survive the run screen's 5 s refresh.
  function stageSessions() {
    viewT.textContent = "Sessions";
    viewEl.append(sessionsView.el);
    sessionsView.pin();
  }
  function stageInput() {
    viewT.textContent = "Your input";
    viewEl.append(inputView.el);
    inputView.show(api.live);
  }
  function stageObjects() {
    viewT.textContent = "Objects";
    viewEl.append(objectsView.el);
    objectsView.show(api.live);
  }
  function stageHistory() {
    viewT.textContent = "Pane history";
    viewEl.append(historyView.el);
    historyView.show(ui.cur, ctx.panes.length, api.live);
  }
  // ── run chat room (both modes) ───────────────────────────────────────────────
  /// The channels, the selected one's history (fetched per channel and kept
  /// while its post count is unchanged) and the owner's actions. Opening a
  /// channel marks it read for the owner.
  const roomCache = new Map(); // channel → { count, posts }
  const roomLoading = new Set();
  const roomSeen = new Map(); // channel → post count already marked read
  function stageRoom() {
    const room = (data && data.room) || { channels: [], unread: 0, pending: 0 };
    const chans = room.channels || [];
    // A channel opened from elsewhere may be further down than what is loaded.
    const further = ui.roomCh && (room.channels_total || 0) > chans.length && !chans.some((c) => c.id === ui.roomCh);
    if (!ui.roomCh || (!further && !chans.some((c) => c.id === ui.roomCh))) {
      const first = chans.find((c) => c.header && c.header.pending_resolution) || chans.find((c) => c.unread) || chans[0];
      ui.roomCh = first ? first.id : "general";
    }
    const listed = chans.find((c) => c.id === ui.roomCh) || (further ? { id: ui.roomCh, kind: "finding", count: -1, unread: 0, header: null } : null);
    // The list carries short headers; the whole one comes with the posts.
    const known = roomCache.get(ui.roomCh);
    const cur = listed && { ...listed, header: known && known.header ? known.header : listed.header && listed.header.message !== undefined ? listed.header : null, loading: listed.id !== "general" };
    viewT.textContent = "Room" + (room.pending ? ` · ${room.pending} pending` : "") + (room.unread ? ` · ${room.unread} unread` : "");
    const cached = roomCache.get(ui.roomCh);
    const fresh = cached && cur && cached.count === cur.count;
    if (cur && !fresh && !roomLoading.has(ui.roomCh)) {
      const ch = ui.roomCh;
      roomLoading.add(ch);
      actions
        .onRoomLoad(ch)
        .then((res) => {
          roomCache.set(ch, { count: cur.count, posts: (res && res.posts) || [], header: (res && res.header) || null });
        })
        .catch(() => roomCache.set(ch, { count: cur.count, posts: [] }))
        .finally(() => {
          roomLoading.delete(ch);
          if (ui.view === "room" && ui.roomCh === ch) render();
        });
    }
    if (cur && cur.unread && roomSeen.get(cur.id) !== cur.count) {
      roomSeen.set(cur.id, cur.count);
      actions.onRoomRead(cur.id);
    }
    const labelOf = (i) => (ctx.byIdx.get(i) && ctx.byIdx.get(i).label) || (ctx.shots[i] && ctx.shots[i].row.id) || `pane ${i + 1}`;
    viewEl.append(
      roomView(room, {
        info: ctx.info,
        labelOf,
        sel: ui.roomCh,
        current: cur,
        more: parts.left("channels"),
        onMore: () => parts.more("channels"),
        posts: fresh || cached ? cached.posts : null,
        onSelect: (ch) => {
          ui.roomCh = ch;
          render();
        },
        onPost: (ch, text) => actions.onRoomPost(ch, text),
        onDecide: (lid, status, note) => actions.onRoomDecide(lid, status, note),
        drafts: ui.roomDrafts || (ui.roomDrafts = {}),
      }),
    );
  }
  // ── issue threads (both modes) ───────────────────────────────────────────────
  /// The sessions' debates about a fix; the owner decides the ones sent to them.
  function stageThreads() {
    const list = (data && data.threads) || [];
    const waiting = list.filter((t) => t.status === "owner").length;
    viewT.textContent = "Threads" + (waiting ? ` · ${waiting} for you` : "");
    const labelOf = (i) => (ctx.byIdx.get(i) && ctx.byIdx.get(i).label) || (ctx.shots[i] && ctx.shots[i].row.id) || `pane ${i + 1}`;
    viewEl.append(threadsView(list, { info: ctx.info, labelOf, onPosts: (tid) => parts.thread(tid), onDecide: (tid, pid) => actions.onThreadDecide(tid, pid) }));
  }
  // ── looks (both modes) ──────────────────────────────────────────────────────────
  /// The character look timeline; a state opens its pane (or, before the
  /// panes are drawn, its shot-plan row).
  function stageLooks() {
    viewT.textContent = "Looks";
    const labelOf = (i) => (ctx.byIdx.get(i) && ctx.byIdx.get(i).label) || (ctx.shots[i] && ctx.shots[i].row.id) || `pane ${i + 1}`;
    const names = {};
    for (const c of (ctx.env && ctx.env.characters) || []) names[c.id] = c.name;
    viewEl.append(
      looksView(data && data.looks, {
        labelOf,
        names,
        onPick: (i) => {
          if (ctx.byIdx.has(i)) {
            ui.cur = i;
            ui.view = "pane";
            ui.follow = false;
          } else if (ctx.write && ctx.shots[i]) {
            ui.shot = ctx.shots[i].row.id;
            ui.view = "plan";
          }
          render();
        },
      }),
    );
  }

  /// The shot plan as a table: id, shot, room, cast, beat, lines, drawn. A
  /// drawn row opens its pane; hovering or focusing a row shows its
  /// manuscript span from `manuscript_excerpt`.
  function stagePlan() {
    viewT.textContent = "Shot plan";
    if (!ctx.shots.length) {
      viewEl.append(empty("No shot plan yet", ctx.run.phase === "ingest" ? "The orchestrator is extracting the chapter's text; the shot plan comes after." : "The orchestrator is planning the shots from the manuscript."));
      return;
    }
    const box = h("div", { class: "shotplan", "data-keep": "plan", testid: "sb-plan" });
    const tip = h("div", { class: "sptip", role: "tooltip", testid: "sb-plan-tip" });
    tip.hidden = true;
    const showTip = (x, tr) => {
      const sp = x.row.manuscript_span || null;
      const ex = spanExcerpt(ctx.excerpt, sp);
      setChildren(
        tip,
        h("div", { class: "sph" }, h("b", { text: x.row.id }), h("span", { text: sp ? `manuscript chars ${sp.start}–${sp.end}` : "no span" })),
        ex.missing
          ? h("p", { class: "dim", text: "This span lies past the manuscript excerpt the page receives." })
          : h("p", { text: "“" + ex.text + (ex.cut ? "…" : "") + "”" }),
      );
      tip.hidden = false;
      const br = box.getBoundingClientRect();
      const rr = tr.getBoundingClientRect();
      tip.style.top = Math.round(rr.bottom - br.top + box.scrollTop + 4) + "px";
    };
    const hideTip = () => (tip.hidden = true);
    const rows = ctx.shots.map((x) => {
      const row = x.row;
      const now = ctx.artist.drawing === x;
      const drawnCell = x.drawn ? h("span", { class: "k ok", title: x.pane ? "Drawn: open the pane" : "Drawn", text: "✓" }) : now ? h("span", { class: "k warn", text: "Drawing" }) : h("span", { class: "k pend", text: "—" });
      const lines = Array.isArray(row.dialogue) ? row.dialogue.length : 0;
      const tr = h(
        "tr",
        { class: [x.pane ? "go" : "", now ? "on" : "", ui.shot === row.id ? "hl" : ""].filter(Boolean).join(" ") || null, tabindex: "0", "data-shot": row.id, testid: "sb-shot", "aria-label": `${row.id}, ${row.shot || ""}, ${x.drawn ? "drawn" : "not drawn"}` },
        h("td", {}, h("code", { text: row.id })),
        h("td", {}, h("span", { class: "shot", text: row.shot || "—" })),
        h("td", { text: roomName(row.room_id) }),
        h("td", { text: castNames(row.cast) }),
        h("td", { class: "beat", text: row.beat || "" }),
        h("td", { class: "num", text: String(lines) }),
        h("td", {}, drawnCell),
      );
      tr.addEventListener("mouseenter", () => showTip(x, tr));
      tr.addEventListener("mouseleave", hideTip);
      tr.addEventListener("focus", () => showTip(x, tr));
      tr.addEventListener("blur", hideTip);
      const open = () => {
        if (!x.pane) return;
        ui.cur = x.pane.index;
        ui.view = "pane";
        ui.follow = false;
        ui.shot = null;
        render();
      };
      tr.addEventListener("click", open);
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
      return tr;
    });
    const a = ctx.artist;
    box.append(
      h(
        "div",
        { class: "lc" },
        h("h3", {}, h("b", { text: `${a.total} pane${a.total === 1 ? "" : "s"} planned` }), h("span", { text: `${a.rev ? "r" + a.rev + " · " : ""}${a.drawn} of ${a.total} drawn` })),
        h(
          "div",
          { class: "tbw" },
          h(
            "table",
            { class: "tb shots" },
            h("thead", {}, h("tr", {}, ["ID", "Shot", "Room", "Cast", "Beat", "Lines", "Drawn"].map((t) => h("th", { text: t })))),
            h("tbody", {}, rows),
          ),
        ),
        h("p", { class: "hint", text: ctx.panes.length ? "Hover a row for its manuscript passage; click a drawn row to open its pane." : "Hover a row for its manuscript passage. Drawn panes open here once the review starts." }),
      ),
      tip,
    );
    viewEl.append(box);
    if (ui.shot) {
      const hl = box.querySelector(`tr[data-shot="${window.CSS && window.CSS.escape ? window.CSS.escape(ui.shot) : ui.shot}"]`);
      if (hl) requestAnimationFrame(() => hl.scrollIntoView && hl.scrollIntoView({ block: "nearest" }));
    }
  }

  /// The fix desk's "Proposed fix" view of the current pane (fixes.js).
  function stageFix(p, fx) {
    const back = h("button", { class: "chip on", type: "button", testid: "sb-fix-chip", "aria-pressed": "true" }, "Proposed fix");
    back.addEventListener("click", () => {
      ui.fix = false;
      render();
    });
    viewEl.append(h("div", { class: "ovl" }, back));
    viewEl.append(
      fixView({
        ticket: fx.ticket,
        info: ctx.info,
        images: ctx.images,
        ui,
        rerender: render,
        onDecide: (id, accept) => actions.onFixDecide(id, accept),
      }),
    );
    viewT.textContent = "Pane " + p.label + " · proposed fix";
  }

  function stagePane() {
    const p = ctx.byIdx.get(ui.cur);
    const fx = ticketFor(ctx.d, p.label);
    if (ui.fix && fx) return stageFix(p, fx);
    const fixChip = fx
      ? h("button", { class: "chip" + (fx.ticket.status === "proposed" ? " bad" : ""), type: "button", testid: "sb-fix-chip", "aria-pressed": "false", onclick: () => {
          ui.fix = true;
          render();
        } }, fx.ticket.status === "proposed" ? "Proposed fix" : "Fix ticket")
      : null;
    const ar = aspectOf(p.image);
    // As wide as the stage allows while its height still fits (the stage is a
    // size container: 100cqh is its height).
    const pw = h("div", { class: "pw", style: { aspectRatio: String(ar), width: `min(100%, calc(100cqh * ${ar.toFixed(4)}))` } });
    pw.append(paneSvg(ui.cur, { boxes: true, sel: ui.sel }));
    const pc = ctx.env ? paneCam(ctx.env, ui.cur) : null;
    if (ui.ghost && pc) {
      const gc = h("canvas", { class: "ghost" });
      pw.append(gc);
      requestAnimationFrame(() => {
        const r = pw.getBoundingClientRect();
        draw3d(gc, r.width, r.height, ctx.env, pc.cam, pc.fov, { pane: ui.cur, expect: ui.cur, badWalls: ctx.badWalls, badItems: ctx.badItems });
      });
    }
    viewEl.append(pw);
    if (pc) {
      const gh = h("button", { class: "chip" + (ui.ghost ? " on" : ""), type: "button", testid: "sb-ghost", "aria-pressed": ui.ghost ? "true" : "false" }, "Ghost 3D over pane");
      gh.addEventListener("click", () => {
        ui.ghost = !ui.ghost;
        render();
      });
      viewEl.append(h("div", { class: "ovl" }, gh, fixChip));
      const ic = h("canvas", { testid: "sb-inset-3d" });
      const c = pc.raw;
      const dist = nearestDist(ui.cur);
      viewEl.append(
        h(
          "div",
          { class: "inset", testid: "sb-inset" },
          h("div", { class: "h" }, h("span", {}, h("b", { text: "Camera " + ctx.label(ui.cur) }), " · 3D view"), h("span", { text: `${dist ? dist.toFixed(1) + " m · " : ""}${Math.round(c.fovDeg)}° · ${c.z.toFixed(1)} m high` })),
          ic,
        ),
      );
      requestAnimationFrame(() => {
        const r = ic.getBoundingClientRect();
        if (r.width) draw3d(ic, r.width, r.height, ctx.env, pc.cam, pc.fov, { pane: ui.cur, expect: ui.cur, badWalls: ctx.badWalls, badItems: ctx.badItems });
      });
    } else {
      viewEl.append(h("div", { class: "inset muted", testid: "sb-inset" }, h("div", { class: "h" }, h("b", { text: "No camera" })), h("p", { text: ctx.env ? "The environment model has no camera for this pane." : "No environment model yet." })));
    }
    if (!pc && fixChip) viewEl.append(h("div", { class: "ovl" }, fixChip));
    viewT.textContent = "Pane " + p.label;
  }

  function nearestDist(i) {
    const c = ctx.env && ctx.env.cameras[String(i)];
    if (!c) return 0;
    const ch = charsAt(ctx.env, i);
    if (!ch.length) return 0;
    return Math.min(...ch.map((x) => Math.hypot(x.x - c.x, x.y - c.y)));
  }

  /// Panes sharing the current pane's page image (or page number).
  function pageGroup() {
    const p = ctx.byIdx.get(ui.cur);
    if (p.page_image) return ctx.panes.filter((x) => x.page_image === p.page_image);
    if (p.page) return ctx.panes.filter((x) => x.page === p.page);
    const k = ctx.panes.indexOf(p);
    const start = Math.floor(k / 6) * 6;
    return ctx.panes.slice(start, start + 6);
  }

  function stagePage() {
    const p = ctx.byIdx.get(ui.cur);
    const group = pageGroup();
    viewT.textContent = p.page ? "Page " + p.page : "Page";
    if (!p.page_image) {
      const grid = h("div", { class: "pagegrid", testid: "sb-page" });
      for (const x of group) {
        const cell = h("button", { class: "pg" + (x.index === ui.cur ? " cur" : ""), type: "button", "data-pane": x.index }, paneSvg(x.index, { boxes: true, labels: false }), h("span", { text: x.label }));
        cell.addEventListener("click", () => {
          ui.cur = x.index;
          ui.follow = false;
          render();
        });
        grid.append(cell);
      }
      viewEl.append(grid, h("div", { class: "hint", text: "Each pane is its own image; there is no page image to adjust." }));
      return;
    }
    const im = ctx.images.get(p.page_image);
    const ar = im && im.w && im.h ? im.w / im.h : 800 / 760;
    const W = 800;
    const H = W / ar;
    const sv = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "pagesvg", role: "img", "aria-label": "Page with pane boxes", testid: "sb-page" });
    sv.append(s("rect", { width: W, height: H, rx: 12, class: "pbg" }));
    if (im) sv.append(s("image", { href: im.url, x: 0, y: 0, width: W, height: H, preserveAspectRatio: "none" }));
    else sv.append(s("text", { x: W / 2, y: H / 2, class: "pmsg", "text-anchor": "middle", text: ctx.images.failed(p.page_image) ? "Image failed to load" : "Loading…" }));
    const adj = ui.adjust;
    for (const x of group) {
      const box = (adj && adj.boxes.get(x.index)) || x.box;
      if (!box) continue;
      const [bx, by, bw, bh] = [box[0] * W, box[1] * H, box[2] * W, box[3] * H];
      const g = s("g", { class: "pbox" + (x.index === ui.cur ? " cur" : "") + (x.findings ? " bad" : "") + (adj ? " adj" : ""), "data-pane": x.index });
      const rect = s("rect", { x: bx, y: by, width: bw, height: bh, rx: 4 });
      g.append(rect, s("text", { x: bx + 10, y: by + 20, text: x.label + (x.findings ? ` · ${x.findings}` : "") }));
      if (adj) {
        const handle = s("rect", { x: bx + bw - 9, y: by + bh - 9, width: 18, height: 18, rx: 4, class: "hdl" });
        g.append(handle);
        bindDrag(sv, rect, x.index, "move", W, H);
        bindDrag(sv, handle, x.index, "size", W, H);
      } else {
        g.addEventListener("click", () => {
          ui.cur = x.index;
          ui.follow = false;
          render();
        });
      }
      sv.append(g);
    }
    const wrap = h("div", { class: "pagewrap", style: { aspectRatio: String(ar), width: `min(100%, calc((100cqh - 30px) * ${ar.toFixed(4)}))` } }, sv);
    viewEl.append(wrap);
    // Pane-box adjustment: intake only (POST panes is refused while a review
    // batches or runs; the Record change form is the door then).
    const busy = !!ctx.liveReview;
    const btns = h("div", { class: "ovl" });
    if (!adj) {
      const legacy = !!ctx.run.needs_migration;
      const b = h("button", { class: "chip", type: "button", testid: "sb-adjust", disabled: busy || legacy, title: legacy ? LEGACY_TIP : busy ? "A review is batching or running: record a change instead" : null }, "Adjust pane boxes");
      b.addEventListener("click", () => {
        ui.adjust = { boxes: new Map(), saving: false, error: "" };
        ui.follow = false;
        render();
      });
      btns.append(b);
    } else {
      const save = h("button", { class: "chip on", type: "button", testid: "sb-adjust-save", disabled: !adj.boxes.size || adj.saving }, adj.saving ? "Saving…" : `Save ${adj.boxes.size || ""} box${adj.boxes.size === 1 ? "" : "es"} as a new revision`);
      save.addEventListener("click", async () => {
        adj.saving = true;
        adj.error = "";
        render();
        try {
          await actions.onSaveBoxes([...adj.boxes.entries()].map(([index, box]) => ({ index, box: box.map((v) => Math.round(v * 10000) / 10000) })));
          ui.adjust = null;
        } catch (e) {
          adj.saving = false;
          adj.error = String((e && e.message) || e);
        }
        render();
      });
      const cancel = h("button", { class: "chip", type: "button", onclick: () => {
        ui.adjust = null;
        render();
      } }, "Discard");
      btns.append(save, cancel);
      if (adj.error) btns.append(h("span", { class: "chip bad", role: "alert", text: adj.error }));
    }
    viewEl.append(btns, h("div", { class: "hint", text: adj ? "Drag a box to move it, its corner to resize it." : "Click a pane box to open it." }));
  }

  function bindDrag(svgEl, target, index, mode, W, H) {
    target.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const p = ctx.byIdx.get(index);
      const start = (ui.adjust.boxes.get(index) || p.box).slice();
      const r = svgEl.getBoundingClientRect();
      const sx = e.clientX;
      const sy = e.clientY;
      const move = (ev) => {
        const dx = ((ev.clientX - sx) / r.width) * 1;
        const dy = ((ev.clientY - sy) / r.height) * 1;
        let b;
        if (mode === "move") b = [Math.max(0, Math.min(1 - start[2], start[0] + dx)), Math.max(0, Math.min(1 - start[3], start[1] + dy)), start[2], start[3]];
        else b = [start[0], start[1], Math.max(0.02, Math.min(1 - start[0], start[2] + dx)), Math.max(0.02, Math.min(1 - start[1], start[3] + dy))];
        ui.adjust.boxes.set(index, b);
        const g = svgEl.querySelector(`g[data-pane="${index}"]`);
        if (g) {
          const [rect, text, hdl] = g.children;
          rect.setAttribute("x", b[0] * W);
          rect.setAttribute("y", b[1] * H);
          rect.setAttribute("width", b[2] * W);
          rect.setAttribute("height", b[3] * H);
          text.setAttribute("x", b[0] * W + 10);
          text.setAttribute("y", b[1] * H + 20);
          if (hdl) {
            hdl.setAttribute("x", (b[0] + b[2]) * W - 9);
            hdl.setAttribute("y", (b[1] + b[3]) * H - 9);
          }
        }
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        render();
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });
  }

  function stage2d() {
    if (!ctx.env) {
      viewEl.append(empty("No environment model yet", "The environment builder commits the model during intake; the plan appears here once it does."));
      viewT.textContent = "2D map";
      return;
    }
    const env = ctx.env;
    if (ui.room !== "all" && !env.rooms.some((r) => r.id === ui.room)) ui.room = "all";
    const mw = h("div", { class: "mapwrap", testid: "sb-map2d" });
    const drawMap = () =>
      mw.replaceChildren(
        map2d(env, {
          room: ui.room,
          cur: ui.cur,
          hl: ui.hl,
          findings: ctx.findings,
          fresh: ctx.fresh,
          panes: ctx.paneOrder,
          label: ctx.label,
          missing: ctx.missing,
          onPick: (i) => {
            ui.cur = i;
            ui.follow = false;
            render();
          },
        }),
      );
    drawMap();
    viewEl.append(mw);
    const chips = [["all", "All rooms"], ...env.rooms.map((r) => [r.id, r.name])].map(([id, n]) => {
      const b = h("button", { class: "chip" + (ui.room === id ? " on" : ""), type: "button", "data-room": id, testid: "sb-room" }, n);
      b.addEventListener("click", () => {
        ui.room = id;
        render();
      });
      return b;
    });
    viewEl.append(h("div", { class: "ovl" }, chips));
    const inv = h("div", { class: "inv", testid: "sb-inventory" });
    const rooms = env.rooms.length ? env.rooms : [{ id: "", name: "Items", w: 0, h: 0 }];
    for (const r of rooms) {
      const items = env.items.filter((o) => (r.id ? o.room === r.id : true));
      const miss = ctx.missing.filter((m) => m.room === r.id);
      const head = h("h4", { "data-room": r.id }, h("span", { text: r.name }), h("span", { class: "dim", text: `${items.length + miss.length} items${r.w ? ` · ${fmtM(r.w)}×${fmtM(r.h)} m` : ""}` }));
      head.addEventListener("click", () => {
        ui.room = ui.room === r.id ? "all" : r.id;
        render();
      });
      inv.append(head);
      for (const o of items) {
        const it = h("div", { class: "it" + (ui.hl === o.id ? " hl" : "") + (ctx.badItems.has(o.id) ? " bad" : ""), "data-id": o.id }, h("code", { text: o.id }), h("span", { text: o.name + (o.provisional ? " (provisional)" : "") }), h("small", { text: `${fmtM(o.w)}×${fmtM(o.d)}×${fmtM(o.h)} m` }));
        it.addEventListener("mouseenter", () => {
          ui.hl = o.id;
          it.classList.add("hl");
          drawMap();
        });
        it.addEventListener("mouseleave", () => {
          ui.hl = null;
          it.classList.remove("hl");
          drawMap();
        });
        inv.append(it);
      }
      for (const m of miss) inv.append(h("div", { class: "it miss" }, h("code", { text: m.id }), h("span", { text: m.name + " · missing" }), h("small", { text: m.source })));
    }
    const unplaced = ctx.missing.filter((m) => !env.rooms.some((r) => r.id === m.room));
    if (unplaced.length && env.rooms.length) {
      inv.append(h("h4", {}, h("span", { text: "Required, no room" })));
      for (const m of unplaced) inv.append(h("div", { class: "it miss" }, h("code", { text: m.id }), h("span", { text: m.name + " · missing" }), h("small", { text: m.source })));
    }
    viewEl.append(inv);
    const room = env.rooms.find((r) => r.id === ui.room);
    viewT.textContent = "2D map · " + (room ? room.name : "whole environment");
  }

  function stage3d() {
    if (!ctx.env) {
      viewEl.append(empty("No environment model yet", "The 3D view draws the environment model once the environment builder commits it."));
      viewT.textContent = "3D map";
      return;
    }
    viewEl.append(cv3);
    const pc = paneCam(ctx.env, ui.cur);
    if (!pc && ui.mode3 === "cam") ui.mode3 = "orbit";
    const chip = (m, text) => {
      const b = h("button", { class: "chip" + (ui.mode3 === m ? " on" : ""), type: "button", "data-m": m, testid: "sb-3d-" + m, disabled: m === "cam" && !pc }, text);
      b.addEventListener("click", () => {
        ui.mode3 = m;
        render();
      });
      return b;
    };
    const ovl = h("div", { class: "ovl" }, chip("orbit", "Orbit"), chip("cam", "Through camera " + ctx.label(ui.cur)));
    if (ui.mode3 === "orbit") {
      const cut = h("button", { class: "chip" + (ui.cut ? " on" : ""), type: "button", testid: "sb-cutaway", "aria-pressed": ui.cut ? "true" : "false" }, "Cutaway walls");
      cut.addEventListener("click", () => {
        ui.cut = !ui.cut;
        render();
      });
      ovl.append(cut);
    }
    viewEl.append(ovl, h("div", { class: "hint", text: ui.mode3 === "orbit" ? `Drag to orbit · scroll to zoom${pc ? " · blue cone = camera " + ctx.label(ui.cur) : ""}` : "Dashed boxes = where the 3D model puts each character in this camera" }));
    requestAnimationFrame(paint3d);
    viewT.textContent = "3D map · " + (ui.mode3 === "orbit" ? "orbit" : "camera " + ctx.label(ui.cur));
  }

  function renderCaption() {
    const on = ctx.sessions.filter((x) => x.status === "live" && x.current_pane === ui.cur);
    const fc = ctx.findings.filter((f) => f.pane === ui.cur).length;
    const r = ctx.review;
    const kids = [];
    if (r && r.kind !== "full") kids.push(K("warn", `${r.label} · ${scopeLabel(r.scope, ctx.panes)}`));
    const a = ctx.artist;
    if (a.drawing) {
      kids.push(h("div", { class: "who-chips" }, avatar(ctx.info("artist"))));
      kids.push(h("span", {}, "Artist drawing ", h("b", { text: a.drawing.row.id }), ` · ${a.drawn} of ${a.total} drawn`));
    }
    if (ui.cur === null || !ctx.byIdx.has(ui.cur) || ui.view === "plan") {
      setChildren(capEl, kids);
      return;
    }
    if (on.length) {
      kids.push(h("div", { class: "who-chips" }, on.map((x) => avatar(ctx.info(x.role)))));
      kids.push(h("span", {}, h("b", { text: String(on.length) }), ` session${on.length > 1 ? "s" : ""} inspecting ${ctx.label(ui.cur)}`));
      if (fc) kids.push(h("span", { class: "capbad", text: `${fc} violation${fc > 1 ? "s" : ""}` }));
    } else if (fc) {
      kids.push(h("span", {}, h("b", { class: "red", text: String(fc) }), ` violation${fc > 1 ? "s" : ""} on ${ctx.label(ui.cur)}`));
    } else {
      kids.push(h("span", { text: r && !ctx.inScope(ui.cur) ? "Outside this review's scope" : "No session on this pane right now" }));
    }
    setChildren(capEl, kids);
  }

  function renderFilm() {
    const keepX = filmEl.scrollLeft;
    filmEl.replaceChildren();
    const thumbs = ctx.write && ctx.shots.length ? ctx.shots.map((x) => (x.pane ? paneThumb(x.pane) : shotThumb(x))) : ctx.panes.map(paneThumb);
    for (const th of thumbs) filmEl.append(th);
    filmEl.scrollLeft = keepX;
  }

  function thumbKeys(th, pick) {
    th.addEventListener("click", pick);
    th.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pick();
      }
    });
    return th;
  }

  function paneThumb(p) {
    const n = ctx.findings.filter((f) => f.pane === p.index).length;
    const scan = ctx.sessions.some((x) => x.status === "live" && x.current_pane === p.index);
    const im = ctx.images.get(p.image);
    // A focusable div rather than a <button>: a button lays its absolutely
    // placed badge out as content and shrinks the picture.
    const th = h(
      "div",
      { class: "th" + (p.index === ui.cur && ui.view !== "plan" ? " cur" : "") + (n ? " bad" : "") + (scan ? " scan" : "") + (!ctx.inScope(p.index) ? " oos" : ""), role: "button", tabindex: "0", "data-pane": p.index, testid: "sb-thumb", "aria-label": "Pane " + p.label + (n ? `, ${n} findings` : "") },
      im ? h("img", { src: im.url, alt: "" }) : h("span", { class: "thph" }),
      h("span", { class: "tl", text: p.label }),
      n ? h("em", { text: String(n) }) : null,
    );
    return thumbKeys(th, () => {
      ui.cur = p.index;
      ui.follow = false;
      if (ui.view === "plan") ui.view = "pane";
      render();
    });
  }

  /// A shot-plan row with no pane yet: its drawing if the answer carries one,
  /// else a placeholder (scanning while the artist is on it). Opens the row
  /// in the Shot plan.
  function shotThumb(x) {
    const now = ctx.artist.drawing === x;
    const im = x.image ? ctx.images.get(x.image) : null;
    const th = h(
      "div",
      { class: "th" + (im ? "" : " ph") + (now ? " scan" : "") + (ui.view === "plan" && ui.shot === x.row.id ? " cur" : ""), role: "button", tabindex: "0", "data-shot": x.row.id, testid: "sb-thumb-shot", "aria-label": `Pane ${x.row.id}, ${now ? "being drawn" : x.drawn ? "drawn" : "not drawn yet"}` },
      im ? h("img", { src: im.url, alt: "" }) : h("span", { class: "thph" }, h("small", { text: now ? "Drawing…" : x.drawn ? "Drawn" : x.row.shot || "" })),
      h("span", { class: "tl", text: x.row.id }),
    );
    return thumbKeys(th, () => {
      ui.shot = x.row.id;
      ui.view = "plan";
      ui.sel = null;
      render();
    });
  }

  // ── right ──────────────────────────────────────────────────────────────────
  function renderRight() {
    const env = ctx.env;
    if (env) {
      const b = envBounds(env);
      envT.textContent = "Environment · r" + (ctx.d.env_rev || ctx.run.env_rev);
      envN.textContent = `${env.rooms.length} room${env.rooms.length === 1 ? "" : "s"} · ${fmtM(b.w)} × ${fmtM(b.h)} m`;
      setChildren(mini, map2d(env, { small: true, cur: ui.cur, findings: ctx.findings, fresh: ctx.fresh, panes: ctx.paneOrder, label: ctx.label, missing: ctx.missing }));
    } else {
      envT.textContent = "Environment";
      envN.textContent = "";
      setChildren(mini, h("div", { class: "empty", text: "No environment model yet." }));
    }
    const c = countSeverity(ctx.findings);
    const reviewers = ctx.sessions;
    const scope = ctx.scope;
    const clear = reviewers.length ? scope.filter((i) => reviewers.every((x) => (x.panes || {})[String(i)] === "clear" || (x.panes || {})[String(i)] === "n/a")).length : 0;
    setChildren(
      stats,
      h("div", {}, h("b", { class: "red", text: String(c.BLOCKER) }), h("span", { text: "Blockers" })),
      h("div", {}, h("b", { text: String(c.MAJOR) }), h("span", { text: "Major" })),
      h("div", {}, h("b", { text: String(c.MINOR) }), h("span", { text: "Minor" })),
      h("div", {}, h("b", {}, String(clear), h("small", { text: "/" + scope.length })), h("span", { text: "Panes clear" })),
    );
    const shown = ctx.findings.filter((f) => ui.sel === null || ui.sel === "orchestrator" || ui.sel === "artist" || f.role === ui.sel);
    fN.textContent = shown.length ? shown.length + " found" : "";
    const keep = feed.scrollTop;
    setChildren(
      feed,
      shown.length
        ? shown
            .slice()
            .reverse()
            .map((f) => {
              const inf = ctx.info(f.role);
              const row = h(
                "button",
                { class: "f" + (ctx.fresh.has(f.id) ? " new" : ""), type: "button", "data-pane": f.pane, testid: "sb-finding" },
                avatar(inf),
                h(
                  "div",
                  { class: "body" },
                  h(
                    "div",
                    { class: "l1" },
                    h("span", { class: "sev " + f.severity, text: f.severity }),
                    h("b", { text: ctx.label(f.pane) }),
                    f.kind ? K(f.kind === "new" ? "bad" : "warn", f.kind === "new" ? "new" : "still open") : h("span", { class: "dim", text: inf.name }),
                    f.computed ? h("span", { class: "k pend", title: "Computed from the environment model", text: "computed" }) : null,
                    h("time", { datetime: f.created_at || "", text: ago(f.created_at, ctx.now) }),
                  ),
                  h("p", { text: f.message }),
                  h("small", { class: "lid", text: f.ledger_id }),
                ),
              );
              row.addEventListener("click", () => {
                ui.cur = f.pane;
                ui.follow = false;
                ui.sel = null;
                ui.view = f.map_pin && !f.box && ctx.env ? "2d" : "pane";
                render();
              });
              return row;
            })
        : h("div", { class: "empty", text: emptyFeed() }),
    );
    feed.scrollTop = keep;
  }

  function emptyFeed() {
    if (ui.sel !== null && ui.sel !== "orchestrator" && ui.sel !== "artist") return `No findings from ${ctx.info(ui.sel).name} in this review.`;
    if (ctx.review && reviewLive(ctx.review)) return "No violations yet — sessions are inspecting panes.";
    if (ctx.review) return "No findings in this review.";
    return "Findings appear here as reviewers report them.";
  }

  // ── Record change ─────────────────────────────────────────────────────────
  function openChange() {
    if (!data) return;
    ui.changeOpen = true;
    const close = () => {
      ui.changeOpen = false;
      overlay.replaceChildren();
    };
    overlay.replaceChildren(
      changeDialog({
        panes: ctx.panes,
        env: ctx.env,
        onClose: close,
        onSubmit: async (body) => {
          await actions.onChange(body);
          close();
        },
      }),
    );
  }

  // ── Resume run ────────────────────────────────────────────────────────────
  function openResume() {
    if (!data || !actions.onResume) return;
    const run = data.run;
    const close = () => overlay.replaceChildren();
    overlay.replaceChildren(
      resumeDialog({
        run,
        loadModels: actions.loadModels,
        onClose: close,
        onSubmit: async (body) => {
          await actions.onResume(run.id, body);
          close();
        },
      }),
    );
  }

  // ── Restore a missing finding (restore.js) ───────────────────────────────────
  function openRestore(item) {
    if (!data || !actions.onRestore) return;
    const run = data.run;
    const close = () => overlay.replaceChildren();
    overlay.replaceChildren(
      restoreDialog({
        run,
        item,
        restore: (body) => actions.onRestore(run.id, { finding_id: item.finding_id, ...body }),
        reread: actions.onReread ? () => actions.onReread(run.id) : undefined,
        onClose: close,
        onDone: () => {
          close();
          if (actions.onRestored) actions.onRestored(run.id);
        },
      }),
    );
  }

  // ── Migrate (old storage layout) ───────────────────────────────────────────────
  function openMigrate() {
    if (!data || !actions.onMigrate) return;
    const run = data.run;
    const close = () => overlay.replaceChildren();
    overlay.replaceChildren(
      migrateDialog({
        run,
        migrate: (body) => actions.onMigrate(run.id, body),
        loadReport: (part) => actions.onMigrateReport(run.id, part),
        onClose: close,
        onDone: () => actions.onMigrated && actions.onMigrated(run.id),
      }),
    );
  }

  // ── scroll keeping ─────────────────────────────────────────────────────────
  function keepScroll(root) {
    const out = {};
    root.querySelectorAll("[data-keep]").forEach((n) => (out[n.getAttribute("data-keep")] = [n.scrollTop, n.scrollLeft]));
    return out;
  }
  function restoreScroll(root, keep) {
    root.querySelectorAll("[data-keep]").forEach((n) => {
      const k = keep[n.getAttribute("data-keep")];
      if (k) {
        n.scrollTop = k[0];
        n.scrollLeft = k[1];
      }
    });
  }

  // ── follow live ────────────────────────────────────────────────────────────
  function followLive() {
    if (!ctx.panes.length) return;
    if (ui.cur === null || !ctx.byIdx.has(ui.cur)) ui.cur = ctx.panes[0].index;
    if (!ui.follow) return;
    const freshOnes = ctx.findings.filter((f) => ctx.fresh.has(f.id));
    if (freshOnes.length) {
      ui.cur = freshOnes[freshOnes.length - 1].pane;
      return;
    }
    const busy = ctx.sessions.filter((x) => x.status === "live" && x.current_pane !== null && x.current_pane !== undefined && ctx.byIdx.has(x.current_pane));
    if (busy.length && !busy.some((x) => x.current_pane === ui.cur)) ui.cur = busy[0].current_pane;
  }

  function render() {
    if (!data || !data.run) return;
    data = parts.merge(data);
    ctx = buildCtx(data);
    if (ui.cur === null || !ctx.byIdx.has(ui.cur)) ui.cur = ctx.panes.length ? ctx.panes[0].index : null;
    const roles = (ctx.run.settings && ctx.run.settings.roles) || [];
    if (ui.sel !== null && ui.sel !== "orchestrator" && !roles.includes(ui.sel) && ui.sel !== "environment_builder" && !(ui.sel === "artist" && ctx.write)) ui.sel = null;
    if (ui.view === "plan" && !ctx.write) ui.view = "pane";
    renderHeader();
    renderReviews();
    renderSessions();
    renderStage();
    renderCaption();
    renderFilm();
    renderRight();
  }

  const api = {
    el,
    live: false,
    ui,
    update(d) {
      if (!d || !d.run) return;
      const key = JSON.stringify(d);
      // Findings that arrived since the last answer pulse once (not on the
      // first load, and not when the owner switched review).
      const ids = new Set((d.findings || []).map((f) => f.id));
      const sameReview = data && data.review === d.review;
      fresh = seen && sameReview ? new Set([...ids].filter((x) => !seen.has(x))) : new Set();
      seen = ids;
      if (data && data.review !== d.review) ui.adjust = null;
      data = parts.update(d);
      api.live = isLive(d.run) || (d.reviews || []).some(reviewLive);
      if (key === lastKey && !fresh.size) return;
      lastKey = key;
      ctx = buildCtx(data);
      // A write run that has no panes yet opens on its Shot plan (once).
      if (ctx.write && !ui.planShown) {
        ui.planShown = true;
        if (!ctx.panes.length) ui.view = "plan";
      }
      followLive();
      render();
    },
    /// An image arrived: redraw what shows images.
    imagesChanged() {
      if (!data) return;
      if (ui.view === "history") historyView.imagesChanged();
      if (ui.view === "input") inputView.imagesChanged();
      if (ui.view === "objects") objectsView.imagesChanged();
      render();
    },
    redraw: render,
    openMigrate,
  };
  window.addEventListener("resize", () => {
    if (data) render();
  });
  return api;
}

export function fmtM(v) {
  const n = Number(v) || 0;
  return Number.isInteger(n) ? String(n) : n.toFixed(n < 1 ? 2 : 1).replace(/\.?0+$/, "");
}
