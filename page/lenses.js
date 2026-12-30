// The twelve reviewer views (design/f-reviewer-views.html `LENS`), one per
// session: built from the role's `reports/` data (PLAN.md, Reviewer Views),
// its findings, its pane statuses and the environment model. Each returns a
// DOM tree; every agent-written string goes in with textContent.
//
// ctx (run.js): { run, panes, byIdx, paneOrder, review, reviews, info,
// sessions, sessionOf, findings, env, reports, ledger, changes, label,
// scope, inScope, missing, lensPane(role), paneSvg(i, opts), cur, ui,
// onBack, onOpenSession, onPick, onWaive, rerender, now }.

import { avatar, h, icon, svg as s } from "./dom.js";
import { map2d } from "./map2d.js";
import { angleWord, charsAt, draw3d, expShot, geoRows, inFrame, paneCam, roomAt, routeHit, sideOf } from "./geo.js";
import { ago, clock, reviewBadge, scopeLabel } from "./util.js";

const G = "rgba(55,211,154,.32)";
const R = "rgba(255,90,95,.5)";
const A = "rgba(245,184,75,.35)";
const B = "rgba(139,156,255,.3)";
const N = "var(--s2)";

export function K(tone, text) {
  return h("span", { class: "k " + (tone || "pend"), text: text });
}

function lc(title, right, ...kids) {
  return h("div", { class: "lc" }, h("h3", {}, typeof title === "string" ? h("b", { text: title }) : title, right ? h("span", { text: right }) : null), ...kids);
}

function table(head, rows, cls) {
  return h(
    "div",
    { class: "tbw" },
    h(
      "table",
      { class: "tb" + (cls ? " " + cls : "") },
      head ? h("thead", {}, h("tr", {}, head.map((x) => h("th", { text: x })))) : null,
      h("tbody", {}, rows),
    ),
  );
}

function tr(cells, cls) {
  return h("tr", { class: cls || null }, cells.map((c) => (c && c.nodeType ? h("td", {}, c) : h("td", { text: c === null || c === undefined ? "" : String(c) }))));
}

function muted(text) {
  return h("p", { class: "muted", text });
}

const paneState = (ctx, role, i) => {
  const st = ctx.sessionOf.get(role);
  return st && st.panes ? st.panes[String(i)] || null : null;
};
const reached = (ctx, role, i) => ["clear", "finding"].includes(paneState(ctx, role, i));
const checking = (ctx, role, i) => paneState(ctx, role, i) === "checking";
const findingsOf = (ctx, role, i) => ctx.findings.filter((f) => f.role === role && (i === undefined || f.pane === i));
const hasF = (ctx, role, i) => findingsOf(ctx, role, i).length > 0;

/// The status chip of one pane in a role's view.
function stat(ctx, role, i, bad, okTxt = "✓", badTxt = "Problem") {
  if (bad) return K("bad", badTxt);
  const st = paneState(ctx, role, i);
  if (st === "finding") return K("bad", badTxt);
  if (st === "clear") return K("ok", okTxt);
  if (st === "checking") return K("warn", "Checking");
  if (st === "n/a") return K("pend", "n/a");
  return K("pend", "—");
}

/// Pane lanes: a label column then one cell per pane, the role's current
/// pane highlighted. rows: [{ label, cells: [{ t, bg, fg, title }] }].
function lanes(ctx, rows, lp) {
  const n = ctx.panes.length;
  const g = h("div", { class: "lanes", style: { gridTemplateColumns: `150px repeat(${n}, minmax(34px, 1fr))`, minWidth: 150 + n * 37 + "px" } });
  g.append(h("span"));
  ctx.panes.forEach((p, k) => g.append(h("span", { class: "hd" + (p.index === lp ? " on" : ""), title: p.label, text: String(k + 1) })));
  for (const r of rows) {
    g.append(h("span", { class: "lb", title: r.label, text: r.label }));
    r.cells.forEach((c) => g.append(h("span", { class: "c", title: (c && c.title) || (c && c.t) || null, style: { background: (c && c.bg) || "", color: (c && c.fg) || "" }, text: (c && c.t) || "" })));
  }
  return h("div", { class: "lanesw", "data-keep": "lanes-" + rows.length + "-" + (rows[0] ? rows[0].label : "") }, g);
}

/// A crop of a pane: whole pane or a 0–1 box of it, with a corner chip.
function crop(ctx, i, o = {}) {
  const c = h("div", { class: "crop" + (o.bad ? " bad" : o.on ? " on" : ""), "data-pane": i });
  c.append(ctx.paneSvg(i, { crop: o.box || null, boxes: !!o.boxes, labels: false, sel: o.sel, extra: o.extra }));
  if (o.label !== undefined) c.append(h("b", { text: o.label }));
  if (o.chip) c.append(h("i", {}, o.chip));
  if (o.pick !== false) {
    c.addEventListener("click", () => ctx.onPick(i));
    c.classList.add("pick");
  }
  return c;
}

function lensHead(ctx, role, desc) {
  const inf = ctx.info(role);
  const st = ctx.sessionOf.get(role);
  let sid = st ? st.session_id : null;
  let chip;
  if (role === "orchestrator") {
    sid = ctx.run.session_id;
    chip = K(ctx.run.live ? "warn" : ctx.run.status === "closed" ? "ok" : "pend", ctx.run.live ? "Running" : ctx.run.status);
  } else if (role === "environment_builder") {
    sid = ctx.run.env_session_id;
    chip = K("pend", "Environment r" + ctx.run.env_rev);
  } else if (role === "artist") {
    const a = ctx.artist;
    sid = a.session_id;
    chip = a.drawing ? K("warn", "On " + a.drawing.row.id) : a.total && a.drawn >= a.total ? K("ok", "All drawn") : K("pend", sid ? `${a.drawn}/${a.total} drawn` : "Not started");
  } else if (!st) chip = K("pend", ctx.review ? "Not in this review" : "Not started");
  else if (st.status === "queued") chip = K("pend", "Queued");
  else if (st.status === "live" && st.current_pane !== null && st.current_pane !== undefined) chip = K("warn", "On " + ctx.label(st.current_pane));
  else if (st.status === "failed") chip = K("bad", "Failed");
  else if (st.status === "stopped") chip = K("pend", "Stopped");
  else if (st.findings) chip = K("bad", st.findings + " finding" + (st.findings > 1 ? "s" : ""));
  else if (st.status === "clear") chip = K("ok", "Clear");
  else chip = K("warn", "Running");
  const cls = role === "artist" ? (ctx.artist.drawing ? "live" : "") : st ? (st.status === "live" ? "live" : st.status === "clear" ? "ok" : st.status === "findings" || st.status === "failed" ? "bad" : "") : "";
  const back = h("button", { class: "back", type: "button", testid: "sb-lens-back" }, "← Overview");
  back.addEventListener("click", ctx.onBack);
  const open = h("button", { class: "back", type: "button", disabled: !sid, testid: "sb-lens-open" }, "Open session ", icon("open"));
  open.addEventListener("click", () => ctx.onOpenSession(sid));
  const headline = ctx.reports[role] && ctx.reports[role].headline;
  return h(
    "div",
    { class: "lhead" },
    back,
    avatar(inf, cls),
    h("div", { class: "lt" }, h("b", { text: inf.name }), h("p", { text: desc }), headline ? h("p", { class: "hl", text: headline }) : null),
    h("span", { class: "lr" }, chip, open),
  );
}

function rep(ctx, role) {
  return ctx.reports[role] || {};
}
function rows(v) {
  return Array.isArray(v) ? v : [];
}
function charColour(ctx, name) {
  const n = String(name || "").toLowerCase();
  const c = ctx.env && ctx.env.characters.find((x) => x.name.toLowerCase() === n || x.id.toLowerCase() === n);
  return c ? c.colour : null;
}
function noModel() {
  return muted("No environment model yet: this part is computed from the model once the environment builder commits it.");
}

// ── 0 Orchestrator ───────────────────────────────────────────────────────────

const LEDGER_TONE = { open: "warn", fixed: "ok", "resolved-by-evidence": "ok", "needs-decision": "bad", waived: "pend" };

function changeCard(ctx) {
  const r = ctx.review;
  if (!r || r.kind === "full") return null;
  const chg = ctx.changes.filter((c) => (r.change_ids || []).includes(c.id));
  const done = r.status === "done";
  return lc(
    r.kind === "final" ? "Final review" : "What changed",
    `Storyboard r${r.sb_rev || "?"} · Environment r${r.env_rev || "?"} · ${scopeLabel(r.scope, ctx.panes)}`,
    chg.length ? chg.map((c) => h("div", { class: "chgl" }, h("span", { class: "pen", text: "✎" }), h("span", { text: c.summary }), h("small", { text: c.submitted_by ? " · " + c.submitted_by : "" }))) : muted(r.kind === "final" ? "Every pane on the latest revisions, before the run can close." : "No change recorded."),
    h("p", { class: "note", text: r.kind === "final" ? "The run closes only if every reviewer is clear here and every ledger entry is settled." : "Every enabled reviewer re-checks the changed panes plus one either side and every later pane a touched item or set state reaches." }),
    done && r.tally
      ? h(
          "div",
          { class: "kv" },
          h("div", {}, h("b", { class: "grn", text: String(r.tally.fixed) }), h("span", { text: "Fixed" })),
          h("div", {}, h("b", { text: String(r.tally.still) }), h("span", { text: "Still open" })),
          h("div", {}, h("b", { class: "red", text: String(r.tally.new) }), h("span", { text: "New" })),
          h("div", {}, h("b", { text: String((r.scope || []).length) }), h("span", { text: "Panes re-checked" })),
        )
      : null,
  );
}

function waiveCell(ctx, e) {
  if (e.status === "waived") return h("small", { class: "dim", text: e.waiver ? "waived " + clock(e.waiver.at) : "waived" });
  if (e.severity !== "MINOR" || !(e.status === "open" || e.status === "needs-decision")) return h("span");
  if (ctx.ui.waiving !== e.id) {
    const b = h("button", { class: "mini", type: "button", testid: "sb-waive", "data-ledger": e.id }, "Waive");
    b.addEventListener("click", () => {
      ctx.ui.waiving = e.id;
      ctx.ui.waiveError = "";
      ctx.rerender();
    });
    return b;
  }
  const note = h("input", { class: "inp sm", type: "text", maxlength: "400", placeholder: "Why (optional)", "aria-label": "Waiver note" });
  const yes = h("button", { class: "mini danger", type: "button", testid: "sb-waive-confirm" }, "Confirm waive");
  const no = h("button", { class: "mini", type: "button" }, "Keep");
  yes.addEventListener("click", async () => {
    yes.disabled = true;
    try {
      await ctx.onWaive(e.id, note.value.trim());
      ctx.ui.waiving = null;
    } catch (err) {
      ctx.ui.waiveError = String((err && err.message) || err);
    }
    ctx.rerender();
  });
  no.addEventListener("click", () => {
    ctx.ui.waiving = null;
    ctx.rerender();
  });
  return h("span", { class: "waive" }, note, yes, no, ctx.ui.waiveError ? h("small", { class: "red", role: "alert", text: ctx.ui.waiveError }) : null);
}

function lensOrchestrator(ctx) {
  const r = ctx.review;
  const running = ctx.sessions.filter((x) => x.status === "live").length;
  const phase = (ctx.d.phases || []).find((p) => p.id === ctx.run.phase);
  const out = [lensHead(ctx, "orchestrator", "Runs the flow: freezes revisions, batches changes, starts every reviewer on each review")];
  const cc = changeCard(ctx);
  if (cc) out.push(cc);
  out.push(
    h(
      "div",
      { class: "kv" },
      h("div", {}, h("b", { text: r ? r.label : "No review yet" }), h("span", { text: phase ? phase.label : ctx.run.phase })),
      h("div", {}, h("b", { text: String(running) }), h("span", { text: "Reviewers running" })),
      h("div", {}, h("b", { text: String((ctx.d.counts && ctx.d.counts.open_findings) || 0) }), h("span", { text: "Open ledger entries" })),
      h("div", {}, h("b", { text: `r${(r && r.sb_rev) || ctx.run.sb_rev} · r${(r && r.env_rev) || ctx.run.env_rev}` }), h("span", { text: "Storyboard · environment" })),
    ),
  );
  out.push(
    lc(
      "Reviewer sessions",
      `${ctx.sessions.length} session${ctx.sessions.length === 1 ? "" : "s"}`,
      ctx.sessions.length
        ? table(
            ["Session", "Model", "Panes", "Findings", "Status"],
            ctx.sessions.map((x) => {
              const vals = Object.values(x.panes || {});
              const st =
                x.status === "queued" ? K("pend", "Queued") : x.status === "live" ? K("warn", x.current_pane !== null && x.current_pane !== undefined ? "On " + ctx.label(x.current_pane) : "Running") : x.status === "failed" ? K("bad", "Failed") : x.status === "stopped" ? K("pend", "Stopped") : x.findings ? K("bad", "Findings") : K("ok", "Clear");
              return tr([ctx.info(x.role).name, h("span", { class: "dim", text: x.model }), `${vals.filter((v) => v === "clear" || v === "finding").length}/${vals.filter((v) => v !== "n/a").length}`, x.findings ? String(x.findings) : "—", st]);
            }),
          )
        : muted("No reviewer sessions yet: they start with the first review."),
    ),
  );
  out.push(
    lc(
      "Findings ledger",
      "stable IDs across rounds",
      ctx.ledger.length
        ? table(
            ["ID", "Severity", "Pane", "Reviewer", "Finding", "Status", ""],
            ctx.ledger.map((e) =>
              tr(
                [h("code", { text: e.id }), h("span", { class: "sev " + e.severity, text: e.severity }), ctx.label(e.pane), ctx.info(e.role).name, h("span", { class: "dim", text: e.message }), K(LEDGER_TONE[e.status] || "pend", e.status + (e.regressions ? ` · ${e.regressions}× back` : "")), waiveCell(ctx, e)],
                ctx.ui.waiving === e.id ? "on" : "",
              ),
            ),
            "ledger",
          )
        : muted("No findings yet."),
      ctx.ledgerLeft ? h("button", { class: "btn ghost more", type: "button", testid: "sb-ledger-more", onclick: () => ctx.moreLedger() }, `Load more (${ctx.ledgerLeft} left)`) : null,
      h("p", { class: "note", text: "Only you can waive, and only a MINOR finding." }),
    ),
  );
  const later = ctx.reviews.filter((x) => x.kind !== "full");
  out.push(
    lc(
      "Change reviews",
      "every change gets every reviewer on the changed panes ± 1",
      later.length
        ? later.map((x) => {
            const b = reviewBadge(x);
            return h("div", { class: "crow" }, h("b", { text: x.label }), h("span", { class: "dim", text: scopeLabel(x.scope, ctx.panes) }), K(b.tone, b.text));
          })
        : muted("No change reviews yet."),
      h("p", { class: "note", text: "Changes that arrive within the batching window join the same review. A newer change to the same panes supersedes a review still running on the older version." }),
    ),
  );
  const acts = (ctx.d.activity || []).slice(0, 40);
  out.push(
    lc(
      "Activity",
      acts.length ? `last ${acts.length}` : "",
      acts.length ? h("div", { class: "acts" }, acts.map((a) => h("div", { class: "act " + (a.status || "info") }, h("time", { datetime: a.at || "", text: clock(a.at) }), h("span", { text: a.text || "" })))) : muted("Nothing has happened yet."),
    ),
  );
  return out;
}

// ── 1 Dialogue ───────────────────────────────────────────────────────────────

const LINE_STATUS = { mapped: ["ok", "Matched"], missing: ["bad", "No pane"], reordered: ["warn", "Reordered"], reworded: ["warn", "Reworded"] };

function lensDialogue(ctx) {
  const lines = rows(rep(ctx, "dialogue").lines);
  const st = ctx.sessionOf.get("dialogue");
  const cur = st && st.status === "live" ? st.current_pane : null;
  return [
    lensHead(ctx, "dialogue", "Every manuscript line mapped to its pane: wording, speaker and order"),
    lc(
      "Script → panes",
      lines.length ? `${lines.length} line${lines.length === 1 ? "" : "s"}` : "",
      lines.length
        ? table(
            ["Line", "Speaker", "Text", "Pane", "Status"],
            lines.map((l) => {
              const [tone, txt] = LINE_STATUS[l.status] || [null, null];
              const chip = tone ? K(tone, txt) : l.pane === null || l.pane === undefined ? K("pend", "—") : stat(ctx, "dialogue", l.pane, false, "Matched");
              return tr([h("code", { text: String(l.line) }), h("span", { style: { color: charColour(ctx, l.speaker) || "var(--amb)" }, text: l.speaker || "" }), l.text || "", l.pane === null || l.pane === undefined ? "—" : ctx.label(l.pane), chip], l.pane !== null && l.pane === cur ? "on" : "");
            }),
          )
        : muted("No lines reported yet. The dialogue reviewer reports every manuscript line with the pane it lands in."),
    ),
  ];
}

// ── 2 Anatomy ────────────────────────────────────────────────────────────────

const BONES10 = [[0, 1], [1, 2], [1, 3], [2, 4], [3, 5], [1, 6], [1, 7], [6, 8], [7, 9]];

function lensAnatomy(ctx) {
  const lp = ctx.lensPane("anatomy");
  const data = rep(ctx, "anatomy");
  const row = rows(data.panes).find((x) => x.pane === lp) || null;
  const figures = row ? rows(row.figures) : [];
  const boxes = row ? rows(row.boxes) : [];
  const fBoxes = findingsOf(ctx, "anatomy", lp).filter((f) => f.box);
  const overlaps = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  const big = crop(ctx, lp, {
    boxes: true,
    sel: "anatomy",
    pick: false,
    extra: (sv, W, H) => {
      for (const fig of figures) {
        const P = rows(fig).map((p) => [p[0] * W, p[1] * H]);
        const bones = P.length === 10 ? BONES10 : P.slice(1).map((_, k) => [k, k + 1]);
        for (const [a, b] of bones) sv.append(s("line", { x1: P[a][0], y1: P[a][1], x2: P[b][0], y2: P[b][1], class: "joint" }));
        for (const p of P) sv.append(s("circle", { cx: p[0], cy: p[1], r: 3.2, class: "jdot" }));
      }
    },
  });
  return [
    lensHead(ctx, "anatomy", "Hands, joints, posture and suit seals, pane by pane"),
    h(
      "div",
      { class: "g2" },
      lc(ctx.label(lp) + " · pose overlay", figures.length ? `${figures.length} figure${figures.length > 1 ? "s" : ""} traced by the session` : "no joints reported", big),
      lc(
        "Close-ups",
        reached(ctx, "anatomy", lp) ? "checked" : checking(ctx, "anatomy", lp) ? "checking…" : "not reached",
        boxes.length
          ? h(
              "div",
              { class: "g2" },
              boxes.map((b) => {
                const bad = fBoxes.some((f) => overlaps(f.box, b.box));
                return crop(ctx, lp, { box: b.box, label: b.label || "", bad, chip: bad ? K("bad", "!") : reached(ctx, "anatomy", lp) ? K("ok", "✓") : null, pick: false });
              }),
            )
          : muted("No close-ups reported for this pane."),
        row && row.note ? h("p", { class: "note", text: row.note }) : null,
      ),
    ),
    lc("All panes", "", h("div", { class: "g6" }, ctx.panes.map((p) => crop(ctx, p.index, { label: p.label, bad: hasF(ctx, "anatomy", p.index), on: p.index === lp, chip: stat(ctx, "anatomy", p.index, hasF(ctx, "anatomy", p.index), "✓", "!") })))),
  ];
}

// ── 3 Character ──────────────────────────────────────────────────────────────

function figureGlyph(colour) {
  return s(
    "svg",
    { viewBox: "-40 -24 80 150", width: 56, class: "glyph", "aria-hidden": "true" },
    s("g", { fill: "none", stroke: colour, "stroke-width": 2.4, "stroke-linecap": "round" }, s("circle", { cx: 0, cy: 0, r: 14 }), s("path", { d: "M-16 22 Q0 14 16 22 L13 78 L-13 78 Z" }), s("path", { d: "M-16 26 L-26 60 M16 26 L26 60 M-8 78 L-10 118 M8 78 L10 118" })),
  );
}

function lensCharacter(ctx) {
  const lp = ctx.lensPane("character");
  const data = rep(ctx, "character");
  const refs = rows(data.references);
  const perPane = rows(data.panes);
  const names = [];
  for (const r of refs) if (!names.includes(r.character)) names.push(r.character);
  for (const p of perPane) for (const b of rows(p.boxes)) if (!names.includes(b.character)) names.push(b.character);
  const out = [lensHead(ctx, "character", "Each character against the reference sheet and their last appearance")];
  out.push(
    refs.length
      ? h(
          "div",
          { class: "g2" },
          refs.map((r) =>
            lc(
              "Reference · " + r.character,
              r.sheet || "",
              h("div", { class: "refc" }, figureGlyph(charColour(ctx, r.character) || "#8b9cff"), h("ul", {}, rows(r.notes).map((n) => h("li", { text: n })))),
            ),
          ),
        )
      : lc("References", "", muted("No reference notes reported yet.")),
  );
  const fp = findingsOf(ctx, "character");
  for (const name of names) {
    const cells = ctx.panes.map((p) => {
      const row = perPane.find((x) => x.pane === p.index);
      const b = row && rows(row.boxes).find((x) => x.character === name);
      const bad = fp.some((f) => f.pane === p.index && f.message.toLowerCase().includes(String(name).toLowerCase()));
      if (!b) return h("div", { class: "crop none", title: `${name} not in ${p.label}` }, h("b", { text: String(ctx.paneOrder.indexOf(p.index) + 1) }));
      return crop(ctx, p.index, { box: b.box || null, label: String(ctx.paneOrder.indexOf(p.index) + 1), bad, on: p.index === lp, chip: stat(ctx, "character", p.index, bad, "✓", "!") });
    });
    out.push(lc(name + " in every pane", "", h("div", { class: "g12" }, cells)));
  }
  if (!names.length) out.push(lc("Characters in every pane", "", muted("No character boxes reported yet.")));
  const states = rows(data.states);
  out.push(
    lc(
      "State timeline",
      "a state may only change when the story causes it",
      states.length
        ? lanes(
            ctx,
            states.map((st) => {
              let prev = null;
              return {
                label: st.label,
                cells: ctx.panes.map((p) => {
                  const v = (st.valuesByPane || {})[String(p.index)];
                  const changed = v !== undefined && prev !== null && v !== prev;
                  if (v !== undefined) prev = v;
                  const bad = /missing|wrong|lost/i.test(String(v || ""));
                  return { t: v === undefined ? "" : String(v), bg: v === undefined ? "" : bad ? R : changed ? B : N };
                }),
              };
            }),
            lp,
          )
        : muted("No state rows reported yet."),
    ),
  );
  return out;
}

// ── 4 Environment ────────────────────────────────────────────────────────────

function lensEnvironment(ctx) {
  const lp = ctx.lensPane("environment");
  const data = rep(ctx, "environment");
  const row = rows(data.panes).find((x) => x.pane === lp) || null;
  let prev = row && row.previous !== undefined && row.previous !== null ? row.previous : null;
  let roomName = "";
  if (ctx.env) {
    const at = charsAt(ctx.env, lp)[0];
    const room = at ? roomAt(ctx.env, at.x, at.y) : null;
    if (room) {
      roomName = room.name;
      if (prev === null) {
        const k = ctx.paneOrder.indexOf(lp);
        for (let j = k - 1; j >= 0; j--) {
          const c = charsAt(ctx.env, ctx.paneOrder[j])[0];
          if (c && roomAt(ctx.env, c.x, c.y) === room) {
            prev = ctx.paneOrder[j];
            break;
          }
        }
      }
    }
  }
  const diffs = row ? rows(row.differences) : [];
  const now = crop(ctx, lp, {
    on: true,
    pick: false,
    extra: (sv, W, H) => {
      for (const d of diffs) if (d.box) sv.append(s("rect", { x: d.box[0] * W, y: d.box[1] * H, width: d.box[2] * W, height: d.box[3] * H, class: "dbox" }));
    },
  });
  const out = [
    lensHead(ctx, "environment", "Set geography, fixtures and set states compared with the previous pane in the same room"),
    h(
      "div",
      { class: "g2" },
      lc(prev !== null && ctx.byIdx.has(prev) ? "Before · " + ctx.label(prev) : "Before", roomName, prev !== null && ctx.byIdx.has(prev) ? crop(ctx, prev, {}) : h("p", { class: "muted center", text: roomName ? "First pane in " + roomName : "No earlier pane in the same room" })),
      lc("Now · " + ctx.label(lp), "", now, h("div", { class: "kline" }, stat(ctx, "environment", lp, hasF(ctx, "environment", lp), "Consistent", "Differs"))),
    ),
  ];
  if (diffs.length) out.push(lc("Differences", `${diffs.length}`, h("ul", { class: "dl" }, diffs.map((d) => h("li", { text: d.note })))));
  if (!ctx.env) out.push(lc("Set states", "", noModel()));
  else {
    const sets = ctx.env.setStates;
    const lrows = sets.map((st) => {
      let p = null;
      return {
        label: st.label,
        cells: ctx.panes.map((pn) => {
          const v = st.valuesByPane[String(pn.index)];
          const changed = v !== undefined && p !== null && v !== p;
          if (v !== undefined) p = v;
          return { t: v === undefined ? "" : String(v), bg: v === undefined ? "" : changed ? A : N };
        }),
      };
    });
    lrows.push({ label: "Checked", cells: ctx.panes.map((pn) => ({ t: reached(ctx, "environment", pn.index) ? "✓" : checking(ctx, "environment", pn.index) ? "…" : "", bg: hasF(ctx, "environment", pn.index) ? R : reached(ctx, "environment", pn.index) ? G : "" })) });
    const notes = sets.filter((st) => st.motivatedBy).map((st) => `${st.label}: ${st.motivatedBy}`);
    out.push(lc("Set states", "each change is checked against the beat that causes it", sets.length ? lanes(ctx, lrows, lp) : muted("The model has no set states."), notes.length ? h("p", { class: "note", text: notes.join(" · ") }) : null));
  }
  return out;
}

// ── 5 Shot grammar ───────────────────────────────────────────────────────────

function cutCard(ctx, a, b) {
  const env = ctx.env;
  const chA = charsAt(env, b);
  const ca = env.cameras[String(a)];
  const cb = env.cameras[String(b)];
  const sa = sideOf(env, a);
  const sb = sideOf(env, b);
  const sameScene = (ctx.byIdx.get(a) || {}).scene === (ctx.byIdx.get(b) || {}).scene;
  const crosses = sameScene && sa !== null && sb !== null && sa !== 0 && sb !== 0 && sa !== sb;
  const bad = crosses || ctx.findings.some((f) => f.role === "shot_grammar" && f.pane === b && /180|line/i.test(f.message));
  const st = bad ? K("bad", "Crosses line") : reached(ctx, "shot_grammar", b) ? K("ok", "✓") : checking(ctx, "shot_grammar", b) ? K("warn", "…") : K("pend", "—");
  const shots = rep(ctx, "shot_grammar").panes || [];
  const shotOf = (i) => (rows(shots).find((x) => x.pane === i) || {}).shot || expectedShot(ctx, i) || "?";
  let body;
  if (chA.length >= 2 && ca && cb) {
    const [m, n] = chA;
    const mx = (m.x + n.x) / 2;
    const my = (m.y + n.y) / 2;
    const span = Math.max(4, Math.hypot(ca.x - mx, ca.y - my), Math.hypot(cb.x - mx, cb.y - my)) * 1.25;
    const sc = 40 / span;
    const X = (x) => 70 + (x - mx) * sc;
    const Y = (y) => 45 + (y - my) * sc;
    const ax = n.x - m.x;
    const ay = n.y - m.y;
    const al = Math.hypot(ax, ay) || 1;
    const ux = ax / al;
    const uy = ay / al;
    const cam = (c, cls) => {
      const yaw = (c.yawDeg * Math.PI) / 180;
      return [s("line", { x1: X(c.x), y1: Y(c.y), x2: X(c.x) + Math.cos(yaw) * 10, y2: Y(c.y) + Math.sin(yaw) * 10, class: cls }), s("circle", { cx: X(c.x), cy: Y(c.y), r: 4, class: cls + " f" })];
    };
    body = s(
      "svg",
      { viewBox: "0 0 140 90" },
      s("rect", { width: 140, height: 90, rx: 6, class: "cutbg" }),
      s("line", { x1: X(m.x - ux * 30), y1: Y(m.y - uy * 30), x2: X(m.x + ux * 30), y2: Y(m.y + uy * 30), class: "axis" + (bad ? " bad" : "") }),
      ...cam(ca, "cprev"),
      ...cam(cb, "ccur"),
      s("circle", { cx: X(m.x), cy: Y(m.y), r: 4, fill: m.colour }),
      s("circle", { cx: X(n.x), cy: Y(n.y), r: 4, fill: n.colour }),
    );
  } else body = h("p", { class: "muted sm", text: "Needs two characters and both cameras in the model." });
  return h(
    "div",
    { class: "cut" + (bad ? " bad" : "") },
    h("div", { class: "t" }, h("span", { text: `${ctx.label(a)} → ${ctx.label(b)}` }), st),
    body,
    h("div", { class: "t foot" }, h("span", { text: `${shotOf(a)} → ${shotOf(b)}` }), h("span", { class: "dim", text: sameScene ? "same scene" : "scene cut" })),
  );
}

function lensShotGrammar(ctx) {
  const data = rep(ctx, "shot_grammar");
  const pr = rows(data.panes);
  const st = ctx.sessionOf.get("shot_grammar");
  const lp = st && st.status === "live" ? st.current_pane : ctx.cur;
  const of = (i) => pr.find((x) => x.pane === i) || {};
  const env = ctx.env;
  const first = env && env.characters[0] ? env.characters[0].name : "A";
  const lrows = [
    { label: "Shot size (drawn)", cells: ctx.panes.map((p) => ({ t: of(p.index).shot || "", bg: of(p.index).shot ? N : "" })) },
  ];
  if (env) {
    lrows.push({ label: "Shot size (model)", cells: ctx.panes.map((p) => {
      const e = expectedShot(ctx, p.index);
      const d = of(p.index).shot;
      return { t: e || "", bg: e && d && e !== d ? R : e ? N : "" };
    }) });
    lrows.push({
      label: "Screen side",
      cells: ctx.panes.map((p, k) => {
        const sd = sideOf(env, p.index);
        const prev = k ? sideOf(env, ctx.panes[k - 1].index) : null;
        const flip = sd && prev && sd !== prev && (ctx.panes[k - 1].scene === p.scene);
        return { t: sd === null ? "" : `${first} ${sd > 0 ? "L" : "R"}`, bg: flip ? R : sd === null ? "" : N };
      }),
    });
  } else {
    lrows.push({ label: "Screen side (drawn)", cells: ctx.panes.map((p) => ({ t: of(p.index).side || "", bg: of(p.index).side ? N : "" })) });
  }
  const out = [lensHead(ctx, "shot_grammar", "The 180° line, eyelines and shot-size progression at every cut, worked out from the cameras in the environment model"), lc("Shot sizes", "drawn · model", lanes(ctx, lrows, lp))];
  if (env) {
    const cards = [];
    for (let k = 1; k < ctx.panes.length; k++) cards.push(cutCard(ctx, ctx.panes[k - 1].index, ctx.panes[k].index));
    out.push(lc("Every cut on the plan", "blue = this camera · grey = previous camera · line = axis between the first two characters", cards.length ? h("div", { class: "g4" }, cards) : muted("One pane: no cuts.")));
  } else out.push(lc("Every cut on the plan", "", noModel()));
  const eyes = pr.filter((x) => x.eyeline);
  if (eyes.length) out.push(lc("Eyelines", "", table(["Pane", "Note"], eyes.map((x) => tr([ctx.label(x.pane), x.eyeline])))));
  return out;
}

// ── 6 Coverage ───────────────────────────────────────────────────────────────

function lensCoverage(ctx) {
  const data = rep(ctx, "coverage");
  const beats = rows(data.beats);
  const list = rows(data.checklist);
  const st = ctx.sessionOf.get("coverage");
  const lp = st && st.status === "live" ? st.current_pane : null;
  const tone = { ok: ["ok", "✓"], missing: ["bad", "Missing"], "n/a": ["pend", "n/a"] };
  return [
    lensHead(ctx, "coverage", "Every manuscript beat accounted for in the panes, plus board format checks"),
    lc(
      "Beats → panes",
      beats.length ? `${beats.length} beat${beats.length === 1 ? "" : "s"}` : "",
      beats.length
        ? lanes(
            ctx,
            beats.map((b) => ({
              label: b.ref ? `${b.beat} · ${b.ref}` : b.beat,
              cells: ctx.panes.map((p) => {
                const inB = rows(b.panes).includes(p.index);
                return { t: inB ? (reached(ctx, "coverage", p.index) ? "✓" : "•") : "", bg: inB ? (reached(ctx, "coverage", p.index) ? G : B) : "" };
              }),
            })),
            lp,
          )
        : muted("No beats reported yet."),
      beats.some((b) => !rows(b.panes).length) ? h("p", { class: "note red", text: "Uncovered: " + beats.filter((b) => !rows(b.panes).length).map((b) => b.beat).join(" · ") }) : null,
    ),
    lc(
      "Format checklist",
      "",
      list.length ? table(null, list.map((c) => tr([h("span", {}, c.item, c.note ? h("small", { class: "dim block", text: c.note }) : null), c.status ? K(...tone[c.status]) : K("pend", "—")]))) : muted("No format checks reported yet."),
    ),
  ];
}

// ── 7 Cold read ──────────────────────────────────────────────────────────────

function lensColdRead(ctx) {
  const data = rep(ctx, "cold_read");
  const sum = rows(data.panes);
  const cmp = rows(data.comparison);
  const idx = [...new Set([...sum.map((x) => x.pane), ...cmp.map((x) => x.pane)])].filter((i) => ctx.byIdx.has(i)).sort((a, b) => ctx.paneOrder.indexOf(a) - ctx.paneOrder.indexOf(b));
  const st = ctx.sessionOf.get("cold_read");
  const cur = st && st.status === "live" ? st.current_pane : null;
  const M = { match: ["ok", "Match"], partial: ["warn", "Partial"], mismatch: ["bad", "Unclear"] };
  return [
    lensHead(ctx, "cold_read", "Reads only the boards, never the script, then compares its summary with the manuscript"),
    lc(
      "Summary vs manuscript",
      "the summary is written before the comparison",
      idx.length
        ? table(
            ["Pane", "Manuscript beat", "Cold reader's summary (boards only)", "Match"],
            idx.map((i) => {
              const sm = sum.find((x) => x.pane === i);
              const c = cmp.find((x) => x.pane === i);
              const m = c && c.match ? K(...M[c.match]) : hasF(ctx, "cold_read", i) ? K("bad", "Unclear") : c ? K("pend", "—") : K("pend", "Not compared yet");
              return tr([ctx.label(i), h("span", { class: "dim", text: (c && c.beat) || "" }), sm ? sm.summary : h("span", { class: "dim", text: (c && c.summary) || "…" }), m], i === cur ? "on" : "");
            }),
          )
        : muted("No summaries yet. The cold reader writes one per pane; the findings reviewer adds the comparison."),
    ),
  ];
}

// ── 8 Timing & sound ─────────────────────────────────────────────────────────

function lensTiming(ctx) {
  const data = rep(ctx, "timing_sound");
  const pr = rows(data.panes);
  const of = (i) => pr.find((x) => x.pane === i) || {};
  const dur = ctx.panes.map((p) => (typeof of(p.index).seconds === "number" ? of(p.index).seconds : null));
  const out = [lensHead(ctx, "timing_sound", "Shot lengths against dialogue, sound effects and music on the animatic timeline")];
  if (!pr.length) {
    out.push(lc("Animatic timeline", "", muted("No shot timings reported yet. This reviewer runs only when the run has timings or audio.")));
    return out;
  }
  const sc = 30;
  const starts = [];
  let acc = 0;
  dur.forEach((d) => {
    starts.push(acc);
    acc += d || 2;
  });
  const Wt = acc * sc + 20;
  const st = ctx.sessionOf.get("timing_sound");
  const prog = ctx.panes.filter((p) => reached(ctx, "timing_sound", p.index)).length;
  const ph = prog >= ctx.panes.length ? acc : starts[Math.min(prog, ctx.panes.length - 1)] || 0;
  const sv = s("svg", { viewBox: `0 0 ${Wt} 190`, width: Wt, height: 190, class: "tl" });
  const lane = (y, n) => sv.append(s("text", { x: 0, y: y - 6, class: "tlh", text: n }));
  lane(18, "SHOTS");
  ctx.panes.forEach((p, k) => {
    const d = dur[k] || 2;
    const on = st && st.status === "live" && st.current_pane === p.index;
    sv.append(s("rect", { x: starts[k] * sc, y: 18, width: Math.max(4, d * sc - 3), height: 30, rx: 5, class: "tshot" + (on ? " on" : "") }));
    sv.append(s("text", { x: starts[k] * sc + 5, y: 31, class: "tlt", text: p.label }), s("text", { x: starts[k] * sc + 5, y: 43, class: "tls", text: dur[k] === null ? "?" : dur[k].toFixed(1) + " s" }));
  });
  lane(72, "DIALOGUE");
  ctx.panes.forEach((p, k) => {
    const r = of(p.index);
    if (!r.needed_seconds && !r.dialogue) return;
    const need = r.needed_seconds || 0;
    const bad = dur[k] !== null && need > dur[k];
    sv.append(s("rect", { x: (starts[k] + 0.15) * sc, y: 72, width: Math.max(8, need * sc), height: 22, rx: 5, class: "tdia" + (bad ? " bad" : "") }));
    const t = r.dialogue || need.toFixed(1) + " s";
    sv.append(s("text", { x: (starts[k] + 0.15) * sc + 4, y: 87, class: "tlt", text: t.length > 18 ? t.slice(0, 17) + "…" : t }));
  });
  lane(118, "SFX");
  ctx.panes.forEach((p, k) => {
    rows(of(p.index).sfx).forEach((n, j) => {
      const x = (starts[k] + 0.3 + j * 0.9) * sc;
      sv.append(s("path", { d: `M${x} 118 l6 8 l-6 8 l-6 -8z`, class: "tsfx" }), s("text", { x: x + 9, y: 130, class: "tls", text: n }));
    });
  });
  lane(156, "MUSIC");
  let run0 = null;
  const flush = (end) => {
    if (!run0) return;
    sv.append(s("rect", { x: starts[run0.k] * sc, y: 156, width: Math.max(6, (end - starts[run0.k]) * sc - 3), height: 18, rx: 5, class: "tmus" }), s("text", { x: starts[run0.k] * sc + 5, y: 168, class: "tmust", text: run0.m }));
    run0 = null;
  };
  ctx.panes.forEach((p, k) => {
    const m = of(p.index).music || "";
    if (run0 && run0.m !== m) flush(starts[k]);
    if (m && !run0) run0 = { m, k };
  });
  flush(acc);
  sv.append(s("line", { x1: ph * sc, y1: 10, x2: ph * sc, y2: 184, class: "tph" }));
  out.push(lc("Animatic timeline", `total ${acc.toFixed(1)} s`, h("div", { class: "tlw", "data-keep": "timeline" }, sv)));
  const short = ctx.panes.map((p, k) => ({ p, k, r: of(p.index) })).filter((x) => x.r.needed_seconds);
  out.push(
    lc(
      "Shots that are too short",
      "",
      short.length
        ? table(
            ["Pane", "Shot", "Dialogue needs", "Status"],
            short.map(({ p, k, r }) => tr([p.label, dur[k] === null ? "?" : dur[k].toFixed(1) + " s", r.needed_seconds.toFixed(1) + " s", stat(ctx, "timing_sound", p.index, dur[k] !== null && r.needed_seconds > dur[k], "Fits", "Too short")])),
          )
        : muted("No dialogue timings reported."),
    ),
  );
  return out;
}

// ── 9 Geospatial ─────────────────────────────────────────────────────────────

const GEO_CHECK = { line_180: "180° line", route_wall: "Route", sightline: "Sightline", camera_room: "Camera position", object_jump: "Object position", expected_shot: "Expected shot", in_frame: "In frame" };

/// `pane → facts` from the engine's answer (`GET run`'s `geo`), or null when
/// the answer has none.
function geoFacts(ctx) {
  const g = ctx.d && ctx.d.geo;
  if (!g || !g.by_pane || typeof g.by_pane !== "object") return null;
  return (i) => (Array.isArray(g.by_pane[String(i)]) ? g.by_pane[String(i)] : []);
}

function factWho(ctx, f) {
  const names = (Array.isArray(f.characters) ? f.characters : []).map((id) => {
    const c = ctx.env && ctx.env.characters.find((x) => x.id === id);
    return c ? c.name : String(id);
  });
  return names.length ? " · " + names.join(" ↔ ") : "";
}

/// The shot size the model expects: the engine's when it answered, else the
/// page's own projection.
function expectedShot(ctx, i) {
  const g = ctx.d && ctx.d.geo;
  const v = g && g.expected_shot ? g.expected_shot[String(i)] : undefined;
  return v || (ctx.env ? expShot(ctx.env, i) : null);
}
function lensGeospatial(ctx) {
  const lp = ctx.lensPane("geospatial");
  const out = [lensHead(ctx, "geospatial", "Routes, positions and sightlines checked on the 2D plan, pane by pane")];
  const env = ctx.env;
  if (!env) {
    out.push(lc("Plan", "", noModel()));
    return out;
  }
  const ch = charsAt(env, lp)[0];
  const room = ch ? roomAt(env, ch.x, ch.y) : null;
  const plan = h("div", { class: "geomap" }, map2d(env, { room: room ? room.id : "all", cur: lp, findings: ctx.findings, fresh: ctx.fresh, panes: ctx.paneOrder, label: ctx.label, missing: ctx.missing, onPick: ctx.onPick }));
  // The geometry engine's facts when `GET run` carries them (card 3); the
  // page's own port of the mockup's checks only when it does not.
  const engine = geoFacts(ctx);
  const rws = engine
    ? engine(lp).filter((f) => f.role === "geospatial").map((f) => ({ check: (GEO_CHECK[f.check] || f.check) + factWho(ctx, f), value: f.message || (f.ok ? "Clear" : "Problem"), bad: !f.ok }))
    : geoRows(env, lp, ctx.paneOrder, ctx.label);
  if (engine && !rws.length) rws.push({ check: "No plan check applies to this pane", value: "the engine had nothing to decide here", bad: false });
  const objF = ctx.findings.filter((f) => f.pane === lp && f.object_id);
  rws.push({ check: "Objects in pane match the plan", value: objF.length ? objF.map((f) => f.message).join("; ") : "Match", bad: objF.length > 0 });
  const done = reached(ctx, "geospatial", lp) || hasF(ctx, "geospatial", lp);
  out.push(
    h(
      "div",
      { class: "g2 wide" },
      lc("Plan at " + ctx.label(lp), room ? room.name : "", plan),
      lc(
        "Checks for " + ctx.label(lp),
        engine ? "computed by the geometry engine" : "computed from the plan",
        table(null, rws.map((r) => tr([h("span", {}, r.check, h("small", { class: "dim block", text: r.value })), r.bad ? K("bad", "Violation") : done ? K("ok", "✓") : stat(ctx, "geospatial", lp, false, "✓")]))),
      ),
    ),
  );
  out.push(
    lc(
      "All panes",
      "",
      lanes(
        ctx,
        [
          { label: "Routes", cells: ctx.panes.map((p) => {
            const fact = engine ? engine(p.index).find((f) => f.check === "route_wall" && !f.ok) : null;
            const hit = engine ? (fact ? fact.wall_id || "wall" : null) : routeHit(env, p.index, ctx.paneOrder);
            return { t: hit || (reached(ctx, "geospatial", p.index) ? "✓" : ""), bg: hit ? R : reached(ctx, "geospatial", p.index) ? G : "" };
          }) },
          { label: "Objects", cells: ctx.panes.map((p) => {
            const f = ctx.findings.find((x) => x.pane === p.index && x.object_id);
            return { t: f ? f.object_id : reached(ctx, "geospatial", p.index) ? "✓" : "", bg: f ? R : reached(ctx, "geospatial", p.index) ? G : "" };
          }) },
        ],
        lp,
      ),
    ),
  );
  const comp = ctx.findings.filter((f) => f.role === "geospatial");
  if (comp.length) out.push(lc("Findings", `${comp.length}`, table(["Pane", "Severity", "Finding", ""], comp.map((f) => tr([ctx.label(f.pane), h("span", { class: "sev " + f.severity, text: f.severity }), f.message, f.computed ? K("pend", "computed") : K("warn", "judgement")])))));
  return out;
}

// ── 10 Framing ───────────────────────────────────────────────────────────────

function lensFraming(ctx) {
  const lp = ctx.lensPane("framing");
  const data = rep(ctx, "framing");
  const pr = rows(data.panes);
  const of = (i) => pr.find((x) => x.pane === i) || {};
  const env = ctx.env;
  const pc = env ? paneCam(env, lp) : null;
  const canvas = h("canvas", { class: "l3d", testid: "sb-framing-3d" });
  if (pc) {
    requestAnimationFrame(() => {
      const r = canvas.getBoundingClientRect();
      if (r.width) draw3d(canvas, r.width, r.height, env, pc.cam, pc.fov, { pane: lp, expect: lp, badWalls: ctx.badWalls, badItems: ctx.badItems });
    });
  }
  const drawn = of(lp);
  const exp = env ? expectedShot(ctx, lp) : null;
  const mAngle = pc ? angleWord(pc.raw.pitchDeg) : null;
  const show = reached(ctx, "framing", lp) || hasF(ctx, "framing", lp);
  const cmp = (d, m) => (!d || !m ? (checking(ctx, "framing", lp) ? K("warn", "Checking") : K("pend", "—")) : d === m ? K("ok", "✓") : show ? K("bad", "Mismatch") : K("warn", "Differs"));
  const inF = env ? inFrame(env, lp) : null;
  const ch = env ? charsAt(env, lp) : [];
  const dist = pc && ch.length ? Math.min(...ch.map((c) => Math.hypot(c.x - pc.raw.x, c.y - pc.raw.y))) : null;
  return [
    lensHead(ctx, "framing", "The drawn pane against what its camera sees in the 3D environment model"),
    h(
      "div",
      { class: "g2" },
      lc("Drawn · " + ctx.label(lp), "", crop(ctx, lp, { boxes: true, sel: "framing", pick: false })),
      lc(pc ? "Camera " + ctx.label(lp) + " in 3D" : "Camera in 3D", pc ? "dashed = expected position" : "", pc ? canvas : env ? muted("The model has no camera for this pane.") : noModel()),
    ),
    lc(
      "Framing checks",
      "",
      table(
        ["Check", "Drawn", "3D model", "Status"],
        [
          tr(["Shot size", drawn.shot || "—", exp || "—", cmp(drawn.shot, exp)]),
          tr(["Camera angle", drawn.angle || "—", pc ? `${mAngle} · ${pc.raw.z.toFixed(1)} m` : "—", cmp(drawn.angle, mAngle)]),
          tr(["Characters in frame", "—", inF ? inF.join(", ") || "none" : "—", K("pend", "info")]),
          tr(["Camera distance", "—", dist !== null ? `${dist.toFixed(1)} m · ${Math.round(pc.raw.fovDeg)}° lens` : "—", K("pend", "info")]),
        ],
      ),
      drawn.note ? h("p", { class: "note", text: drawn.note }) : null,
    ),
    lc(
      "All panes",
      "",
      lanes(
        ctx,
        [
          { label: "Shot size (drawn / 3D)", cells: ctx.panes.map((p) => {
            const d = of(p.index).shot;
            const e = env ? expectedShot(ctx, p.index) : null;
            return { t: (d || "") + (e && d !== e ? "/" + e : ""), bg: d && e && d !== e ? R : d && reached(ctx, "framing", p.index) ? G : "" };
          }) },
          { label: "Angle", cells: ctx.panes.map((p) => {
            const d = of(p.index).angle;
            const c = env ? paneCam(env, p.index) : null;
            const m = c ? angleWord(c.raw.pitchDeg) : null;
            return { t: d || "", bg: d && m && d !== m ? R : d && reached(ctx, "framing", p.index) ? G : "" };
          }) },
        ],
        lp,
      ),
    ),
  ];
}

// ── 11 Inventory ─────────────────────────────────────────────────────────────

const AUDIT = { present: ["ok", "✓"], missing: ["bad", "Missing"], "wrong-room": ["bad", "Wrong room"], "wrong-size": ["warn", "Wrong size"], extra: ["warn", "Not required"] };

function lensInventory(ctx) {
  const data = rep(ctx, "inventory");
  const env = ctx.env;
  const out = [lensHead(ctx, "inventory", "Every required item: present in the model, right room, right size")];
  const required = [...rows(data.required), ...(env ? env.required.filter((r) => !rows(data.required).some((x) => x.id === r.id)) : [])];
  const audit = rows(data.audit);
  const auditOf = (id) => audit.find((a) => a.id === id);
  const reqOf = (id) => required.find((r) => r.id === id);
  const items = env ? env.items : [];
  const missing = ctx.missing;
  const doneN = ctx.scope.filter((i) => reached(ctx, "inventory", i)).length;
  out.push(
    h(
      "div",
      { class: "kv" },
      h("div", {}, h("b", { text: String(items.length) }), h("span", { text: "Items in model" })),
      h("div", {}, h("b", { text: String(required.length) }), h("span", { text: "Items required" })),
      h("div", {}, h("b", { class: missing.length ? "red" : "", text: String(missing.length) }), h("span", { text: "Missing" })),
      h("div", {}, h("b", { text: ctx.scope.length ? Math.round((doneN / ctx.scope.length) * 100) + "%" : "—" }), h("span", { text: "Panes checked" })),
    ),
  );
  if (!env && !required.length) {
    out.push(lc("Items", "", noModel()));
    return out;
  }
  const dims = (o) => (o ? `${o.w} × ${o.d} × ${o.h} m` : "—");
  const rooms = env && env.rooms.length ? env.rooms : [{ id: "", name: "Items", w: 0, h: 0 }];
  const rowFor = (o) => {
    const q = reqOf(o.id);
    const a = auditOf(o.id);
    return tr([h("code", { text: o.id }), o.name, h("span", { class: "dim", text: (q && q.source) || o.source || "" }), q ? dims(q) : "—", dims(o), a && a.status ? K(...AUDIT[a.status]) : K("pend", "—")]);
  };
  for (const r of rooms) {
    const its = items.filter((o) => (r.id ? o.room === r.id : true));
    const miss = missing.filter((m) => m.room === r.id);
    if (!its.length && !miss.length) continue;
    out.push(
      lc(
        r.name,
        r.w ? `${r.w} × ${r.h} m` : "",
        table(
          ["ID", "Item", "Required by", "Expected", "In model", "Status"],
          [...its.map(rowFor), ...miss.map((m) => tr([h("code", { class: "red", text: m.id }), m.name, h("span", { class: "dim", text: m.source }), dims(reqOf(m.id)), "—", K("bad", "Missing")]))],
        ),
      ),
    );
  }
  const loose = missing.filter((m) => !rooms.some((r) => r.id === m.room));
  if (loose.length) out.push(lc("Required, room unknown", "", table(["ID", "Item", "Required by", "Status"], loose.map((m) => tr([h("code", { class: "red", text: m.id }), m.name, m.source, K("bad", "Missing")])))));
  const notes = audit.filter((a) => a.note);
  if (notes.length) out.push(lc("Audit notes", "", table(["ID", "Pane", "Note"], notes.map((a) => tr([h("code", { text: a.id }), a.pane === null || a.pane === undefined ? "—" : ctx.label(a.pane), a.note])))));
  return out;
}

// ── 12 Scale ─────────────────────────────────────────────────────────────────

function lensScale(ctx) {
  const ms = rows(rep(ctx, "scale").measures);
  const doneN = ctx.scope.filter((i) => reached(ctx, "scale", i)).length;
  const off = (m) => (m.off_pct === undefined || m.off_pct === null ? "—" : `${m.off_pct > 0 ? "+" : ""}${m.off_pct}%`);
  return [
    lensHead(ctx, "scale", "Everything at the size it has: against the people, the set plan and the panes around it"),
    h(
      "div",
      { class: "kv" },
      h("div", {}, h("b", { class: ms.length ? "red" : "", text: String(ms.length) }), h("span", { text: "Pairs off" })),
      h("div", {}, h("b", { text: ctx.scope.length ? Math.round((doneN / ctx.scope.length) * 100) + "%" : "—" }), h("span", { text: "Panes checked" })),
    ),
    lc(
      "Measured",
      "more than 15% off against each other",
      ms.length ? table(["Pane", "Thing", "Against", "Off", "Note"], ms.map((m) => tr([ctx.label(m.pane), h("code", { text: m.id }), m.against || "—", off(m), m.note || ""]))) : muted("Nothing measured off yet."),
    ),
  ];
}

// ── 13 Emotion ───────────────────────────────────────────────────────────────

const FACE = { fits: ["ok", "Fits"], "too-strong": ["bad", "Overdone"], "too-weak": ["warn", "Too flat"], "wrong-emotion": ["bad", "Wrong emotion"], "no-face": ["pend", "No face"] };

function lensEmotion(ctx) {
  const faces = rows(rep(ctx, "emotion").panes);
  const off = faces.filter((f) => f.verdict && f.verdict !== "fits" && f.verdict !== "no-face");
  const doneN = ctx.scope.filter((i) => reached(ctx, "emotion", i)).length;
  return [
    lensHead(ctx, "emotion", "Every face against what the moment calls for: no overdone or out-of-place expressions"),
    h(
      "div",
      { class: "kv" },
      h("div", {}, h("b", { text: String(faces.length) }), h("span", { text: "Faces read" })),
      h("div", {}, h("b", { class: off.length ? "red" : "", text: String(off.length) }), h("span", { text: "Out of place" })),
      h("div", {}, h("b", { text: ctx.scope.length ? Math.round((doneN / ctx.scope.length) * 100) + "%" : "—" }), h("span", { text: "Panes checked" })),
    ),
    lc(
      "Faces",
      "what each shows, and what the moment calls for",
      faces.length ? table(["Pane", "Who", "Shows", "Called for", "Verdict"], faces.map((f) => tr([ctx.label(f.pane), f.character || "—", f.shown || "", f.called_for || "", f.verdict && FACE[f.verdict] ? K(...FACE[f.verdict]) : K("pend", "—")]))) : muted("No face read yet."),
    ),
  ];
}

// ── 14 Objects ───────────────────────────────────────────────────────────────

const SAME = { same: ["ok", "Same"], differs: ["bad", "Differs"], "not-seen": ["pend", "Not seen"], "no-sheet": ["warn", "No sheet"] };

function lensObjects(ctx) {
  const all = rows(rep(ctx, "objects").objects);
  const off = all.filter((o) => o.verdict === "differs");
  const doneN = ctx.scope.filter((i) => reached(ctx, "objects", i)).length;
  return [
    lensHead(ctx, "objects", "Every object against its own reference picture: the same look in every pane"),
    h(
      "div",
      { class: "kv" },
      h("div", {}, h("b", { text: String(all.length) }), h("span", { text: "Compared" })),
      h("div", {}, h("b", { class: off.length ? "red" : "", text: String(off.length) }), h("span", { text: "Differ" })),
      h("div", {}, h("b", { text: ctx.scope.length ? Math.round((doneN / ctx.scope.length) * 100) + "%" : "—" }), h("span", { text: "Panes checked" })),
    ),
    lc(
      "Objects",
      "each pane against the object's sheet",
      all.length ? table(["Pane", "Object", "Verdict", "Note"], [...off, ...all.filter((o) => o.verdict !== "differs")].map((o) => tr([ctx.label(o.pane), h("code", { text: o.id }), o.verdict && SAME[o.verdict] ? K(...SAME[o.verdict]) : K("pend", "—"), o.note || ""]))) : muted("No object compared yet."),
    ),
  ];
}

// ── environment builder (not a reviewer: a summary of the model) ────────────

function lensBuilder(ctx) {
  const env = ctx.env;
  return [
    lensHead(ctx, "environment_builder", "Builds and edits the environment model; never the inventory auditor of its own revision"),
    env
      ? h(
          "div",
          { class: "kv" },
          h("div", {}, h("b", { text: String(env.rooms.length) }), h("span", { text: "Rooms" })),
          h("div", {}, h("b", { text: String(env.items.length) }), h("span", { text: "Items" })),
          h("div", {}, h("b", { text: String(Object.keys(env.cameras).length) }), h("span", { text: "Cameras" })),
          h("div", {}, h("b", { text: String(env.characters.length) }), h("span", { text: "Characters" })),
        )
      : lc("Model", "", noModel()),
  ];
}

// ── artist (write runs, docs/WRITER.md): what it draws now, how far it is ───

function shotDetails(ctx, row) {
  const room = row.room_id ? (ctx.env && ctx.env.rooms.find((r) => r.id === row.room_id)) || null : null;
  const name = (id) => {
    const c = ctx.env && ctx.env.characters.find((x) => x.id === id);
    return c ? c.name : id;
  };
  const lines = Array.isArray(row.dialogue) ? row.dialogue : [];
  const sp = row.manuscript_span;
  return table(null, [
    tr(["Shot", (row.shot || "—") + (row.camera_id ? ` · camera ${row.camera_id}` : "")]),
    tr(["Room", room ? room.name : row.room_id || "—"]),
    tr(["Cast", (row.cast || []).map(name).join(", ") || "—"]),
    tr(["Props", (row.props || []).join(", ") || "—"]),
    tr(["Beat", row.beat || ""]),
    tr(["Action", row.action || ""]),
    tr(["Dialogue", lines.length ? h("span", {}, lines.map((l) => h("span", { class: "block" }, h("b", { text: l.speaker + ": " }), l.line))) : "—"]),
    tr(["Manuscript", sp ? `chars ${sp.start}–${sp.end}` : "—"]),
    tr(["Prompt", h("small", { class: "dim", text: row.prompt || "" })]),
  ], "kvt");
}

function lensArtist(ctx) {
  const a = ctx.artist;
  const cur = a.drawing;
  const last = a.latest;
  let image = muted("Nothing drawn yet.");
  if (last && last.pane) image = crop(ctx, last.pane.index, { label: last.row.id });
  else if (last && last.image) {
    const im = ctx.images && ctx.images.get(last.image);
    image = h("div", { class: "crop" }, im ? h("img", { src: im.url, alt: "Pane " + last.row.id }) : h("div", { class: "crop-wait", text: ctx.images && ctx.images.failed(last.image) ? "Image failed to load" : "Loading…" }), h("b", { text: last.row.id }));
  } else if (last) image = muted(`${last.row.id} is drawn; its image shows here once the panes are ingested.`);
  return [
    lensHead(ctx, "artist", "Draws one pane per turn from the shot plan with its own image tool, then hands each to the plugin"),
    h(
      "div",
      { class: "kv" },
      h("div", {}, h("b", { class: a.total && a.drawn >= a.total ? "grn" : null, text: `${a.drawn}/${a.total}` }), h("span", { text: "Drawn" })),
      h("div", {}, h("b", { text: cur ? cur.row.id : "—" }), h("span", { text: "Current pane" })),
      h("div", {}, h("b", { text: last ? last.row.id : "—" }), h("span", { text: "Latest drawn" })),
      h("div", {}, h("b", { title: a.model, text: a.model ? a.model.replace(/^[^:]+:/, "") : "—" }), h("span", { text: "Model" })),
    ),
    a.total
      ? lc(
          "Progress",
          `shot plan r${a.rev || 1}`,
          h(
            "div",
            { class: "strip" },
            ctx.shots.map((x) => {
              const b = h("button", { type: "button", class: "k " + (x.drawn ? "ok" : x === cur ? "warn" : "pend"), title: x.row.beat || x.row.id, text: x.row.id });
              b.addEventListener("click", () => {
                if (x.pane) ctx.onPick(x.pane.index);
              });
              return b;
            }),
          ),
        )
      : lc("Progress", "", muted("No shot plan yet: the artist starts once the plan and the environment model are in.")),
    h(
      "div",
      { class: "g2" },
      lc(cur ? "Now drawing · " + cur.row.id : "Current pane", cur ? cur.row.shot || "" : "", cur ? shotDetails(ctx, cur.row) : muted(a.total && a.drawn >= a.total ? "Every pane is drawn." : "Not drawing right now.")),
      lc(last ? "Latest image · " + last.row.id : "Latest image", "", image),
    ),
  ];
}

const LENSES = {
  artist: lensArtist,
  orchestrator: lensOrchestrator,
  dialogue: lensDialogue,
  anatomy: lensAnatomy,
  character: lensCharacter,
  environment: lensEnvironment,
  shot_grammar: lensShotGrammar,
  coverage: lensCoverage,
  cold_read: lensColdRead,
  timing_sound: lensTiming,
  geospatial: lensGeospatial,
  framing: lensFraming,
  inventory: lensInventory,
  scale: lensScale,
  emotion: lensEmotion,
  objects: lensObjects,
  environment_builder: lensBuilder,
};

export const LENS_ROLES = Object.keys(LENSES);

/// The reviewer view for `role`, in a scroll container whose scroll position
/// run.js keeps across live refreshes (`data-keep`).
export function renderLens(role, ctx) {
  const fn = LENSES[role];
  const kids = fn ? fn(ctx) : [lensHead(ctx, role, ""), muted("No view for this role.")];
  const findings = role === "orchestrator" || role === "environment_builder" ? [] : ctx.findings.filter((f) => f.role === role);
  if (findings.length && role !== "geospatial") {
    kids.push(
      lc(
        "Findings in this review",
        `${findings.length}`,
        table(
          ["ID", "Pane", "Severity", "Finding", ""],
          findings.map((f) => tr([h("code", { text: f.ledger_id }), ctx.label(f.pane), h("span", { class: "sev " + f.severity, text: f.severity }), h("span", {}, f.message, f.fix ? h("small", { class: "dim block", text: "Fix: " + f.fix }) : null), f.kind ? K(f.kind === "new" ? "bad" : "warn", f.kind === "new" ? "new" : "still open") : h("small", { class: "dim", text: ago(f.created_at, ctx.now) })])),
        ),
      ),
    );
  }
  return h("div", { class: "lens", "data-keep": "lens-" + role, testid: "sb-lens", "data-role": role }, kids);
}
