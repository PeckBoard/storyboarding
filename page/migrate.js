// The Migrate dialog (docs/WRITER.md, Storage and Identity; design
// tmp-sb-design/migrate.html): the owner moves a run stored in the old layout
// to per-item records. Four steps — Dry run, Back up, Rewrite, Check:
//   1. a dry run (`POST migrate {id, dry_run: true}`, writes nothing): counts,
//      references, the ID clashes and anything set aside;
//   2/3. Migrate now: `POST migrate {id}` one small step at a time while
//      `done` is false, the strip and bar following `progress.phase`; Abort
//      and restore runs `{id, abort: true}` the same way;
//   4. done (verified), or rolled back / aborted with the old data restored.
// Opening the dialog on a run whose migration is under way (the dry run's
// `progress` is mid-phase) continues the loop. A step that stops on a storage
// error ("… (call again to resume)") is retried with backoff.
// All report strings go in with textContent.

import { h, icon } from "./dom.js";

/// Marker phases of a migration under way (src/legacy.ts IN_PROGRESS).
export const IN_PROGRESS = ["backup", "write", "verify", "restore", "discard"];
/// Store operations one step does (src/migrate.ts STEP_ITEMS), for the
/// "step n of ~m" estimate only.
const STEP_ITEMS = 150;
const RETRIES = 4;
const STEPS = ["Dry run", "Back up", "Rewrite", "Check"];
const PHASE_STEP = { backup: 1, write: 2, verify: 3 };
const PHASE_LABEL = { backup: "Backing up documents", write: "Rewriting records", verify: "Checking records", restore: "Restoring the old data", discard: "Removing the partial backup" };
export const LEGACY_TIP = "Read-only: this run uses the old storage format. Migrate it first.";

export const MIGRATE_CSS = `
.pill.sm { font-size: 10.5px; padding: 2px 8px; }
.pill.warn { color: var(--amb); background: var(--amb2); border-color: color-mix(in srgb, var(--amb) 35%, transparent); }
.migban { display: flex; align-items: center; gap: 14px; margin: 14px 14px 0; padding: 12px 16px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--amb) 35%, transparent); background: color-mix(in srgb, var(--amb) 7%, transparent); }
.migban > .ic { width: 20px; height: 20px; color: var(--amb); }
.migban b { color: var(--amb); font-size: 13px; }
.migban p { margin: 2px 0 0; color: var(--t2); font-size: 12.5px; }
.migban .btn { margin-left: auto; flex: none; }
.dlg.mig { width: min(640px, 100%); }
.mig .mh { display: flex; align-items: center; gap: 8px; padding: 14px 18px; border-bottom: 1px solid var(--bd); }
.mig .mh b { font-size: 14px; font-weight: 600; }
.mig .mh .keep { margin-left: auto; color: var(--t3); font-size: 11.5px; }
.mig .mh .open { margin-left: auto; color: var(--t3); }
.mig .msteps { display: flex; gap: 6px; padding: 12px 18px 0; font-size: 11.5px; color: var(--t3); }
.mig .msteps span { flex: 1; border-top: 3px solid var(--bd2); padding-top: 6px; min-width: 0; }
.mig .msteps .on { border-color: var(--ac); color: var(--tx); }
.mig .msteps .ok { border-color: var(--grn); color: var(--t2); }
.mig .msteps .bad { border-color: var(--red); color: var(--red); }
.mig .mb { padding: 16px 18px; display: grid; gap: 12px; }
.mig .mgrid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.mig .k { background: var(--s2); border: 1px solid var(--bd); border-radius: 8px; padding: 10px; min-width: 0; }
.mig .k i { display: block; font-style: normal; font-size: 20px; font-weight: 700; color: var(--tx); }
.mig .k small { color: var(--t3); font-size: 11.5px; }
.mig .msec h4 { margin: 0 0 6px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--t3); }
.mig .mrow { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; padding: 8px 10px; border: 1px solid var(--bd); border-radius: 8px; background: var(--s1); font-size: 12.5px; margin-bottom: 6px; overflow-wrap: anywhere; }
.mig .mrow:last-child { margin-bottom: 0; }
.mig .mrow .sp { flex: 1; }
.mig .mrow.ln { flex-wrap: nowrap; align-items: baseline; }
.mig .mrow.ln > .okc, .mig .mrow.ln > .warnc { flex: none; }
.mig .mono { font-family: var(--mono); font-size: 11.5px; }
.mig .arrow { color: var(--t3); }
.mig .tag { font-size: 11px; border-radius: 999px; padding: 2px 8px; background: var(--ac2); color: var(--ac); }
.mig .okc { color: var(--grn); }
.mig .warnc { color: var(--amb); }
.mig .badc { color: var(--red); }
.mig .note { color: var(--t2); font-size: 12px; }
.mig .more { color: var(--t3); font-size: 11.5px; }
.mig .lbl { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--t2); margin-bottom: 6px; }
.mig .bar { height: 8px; border-radius: 99px; background: var(--s2); overflow: hidden; }
.mig .bar i { display: block; height: 100%; background: var(--ac); transition: width 0.3s; }
.mig .why { padding: 9px 12px; border-radius: 10px; background: var(--red2); color: var(--red); font-size: 12.5px; overflow-wrap: anywhere; }
.mig .why.amb { background: var(--amb2); color: var(--amb); }
.mig .confirm { display: grid; gap: 8px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--red); background: var(--red2); color: var(--red); font-size: 12.5px; }
.mig .json { width: 100%; min-height: 220px; font: 11px/1.4 var(--mono); color: var(--tx); background: var(--s2); border: 1px solid var(--bd); border-radius: 8px; padding: 8px; resize: vertical; }
.mig .mf { display: flex; gap: 8px; align-items: center; padding: 12px 18px; border-top: 1px solid var(--bd); flex-wrap: wrap; }
.mig .mf .sp { flex: 1; }
.mig .btn.dang { border: 1px solid color-mix(in srgb, var(--red) 45%, transparent); color: var(--red); }
.mig .btn.dang:hover { background: var(--red2); }
@media (max-width: 520px) {
  .migban { flex-wrap: wrap; align-items: flex-start; gap: 10px 12px; margin: 10px 10px 0; padding: 12px; }
  .migban > div { flex: 1 1 calc(100% - 40px); min-width: 0; }
  .migban .btn { margin-left: 32px; }
  .mig .mb { padding: 14px; }
  .mig .mgrid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mig .k i { font-size: 18px; }
  .mig .mf { padding: 12px 14px; }
  .mig .mf .sp { display: none; }
  .mig .mf .btn { flex: 1 1 auto; justify-content: center; }
  .mig .mf > .btn:first-child { flex-basis: 100%; }
}
`;

const n = (v) => Number(v) || 0;
const fmt = (v) => n(v).toLocaleString("en-US");
const plural = (c, one, many) => `${fmt(c)} ${c === 1 ? one : many || one + "s"}`;

/// Is a dry run's progress a migration (or abort) under way?
export function midMigration(progress) {
  return !!progress && IN_PROGRESS.includes(String(progress.phase));
}

/// The ID clash rows: one per renamed finding group, with the claim that
/// keeps the old id (the ledger's entry) and the one that moves.
export function clashRows(report) {
  const renames = (report && report.renames) || [];
  const collisions = (report && report.collisions) || [];
  const orphans = (report && report.orphans) || [];
  return renames.map((r) => {
    const c = collisions.find((x) => x.display_id === r.old_id);
    const claims = (c && c.claims) || [];
    const ids = r.finding_ids || [];
    const mover = claims.find((x) => x.kind === "finding" && ids.includes(x.finding_id)) || orphans.find((o) => ids.includes(o.finding_id)) || null;
    const keeper = claims.find((x) => x.kind === "entry") || claims.find((x) => x !== mover) || null;
    return { old_id: r.old_id, new_id: r.new_id, reason: r.reason, keeper, mover };
  });
}

// Pane numbers as the rest of the plugin shows them (the stored index, as in "pane 96 · S9-22").
const who = (c) => (c ? `${c.role || "?"} · pane ${n(c.pane)}` : "");

function steps(active, failed) {
  return h(
    "div",
    { class: "msteps", testid: "sb-migrate-steps" },
    STEPS.map((s, i) => h("span", { class: failed && i === active ? "bad" : i < active ? "ok" : i === active ? "on" : "", text: `${i + 1} · ${s}` })),
  );
}

function tiles(list) {
  return h(
    "div",
    { class: "mgrid", testid: "sb-migrate-tiles" },
    list.map(([v, label]) => h("div", { class: "k" }, h("i", { text: fmt(v) }), h("small", { text: label }))),
  );
}

function row(...kids) {
  return h("div", { class: "mrow" }, ...kids);
}

/// The dialog, inside its scrim.
///   run              the run (`id`, `title`)
///   migrate(body)    POST migrate with `{id, ...body}`; resolves the answer
///   loadReport(part) GET migrate-report part; resolves the part document
///   onClose()        closes the dialog
///   onDone()         the migration finished (reload the run)
///   sleep(ms)        backoff wait (tests pass a fast one)
/// Returns the scrim; `wrap.ready` resolves once the first answer is drawn,
/// `wrap.idle()` once any running loop has stopped.
export function migrateDialog({ run, migrate, loadReport, onClose, onDone, sleep }) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const st = {
    view: "loading", // loading | dry | running | done | rolled | aborted | error
    dry: null, // the dry run's report
    report: null, // the last answer's report
    progress: null,
    mode: "forward", // forward | abort
    abortAsked: false,
    confirmAbort: false,
    error: null,
    errorOwner: false,
    json: null, // the full report's JSON when the download fell back to a view
    downloading: false,
    closed: false,
  };
  let loop = null;

  const dlg = h("div", { class: "dlg mig", role: "dialog", "aria-modal": "true", "aria-label": "Migrate this run", testid: "sb-migrate-dialog" });
  const wrap = h("div", { class: "scrim", testid: "sb-migrate" }, dlg);
  const running = () => st.view === "running";
  const close = () => {
    if (running()) return;
    st.closed = true;
    onClose();
  };
  wrap.addEventListener("mousedown", (e) => {
    if (e.target === wrap) close();
  });
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) close();
  });

  function fail(e) {
    st.view = "error";
    st.errorOwner = !!(e && e.status === 401);
    st.error = String((e && e.message) || e);
    render();
  }

  // ── the step loop ──────────────────────────────────────────────────────────
  async function runLoop() {
    st.view = "running";
    render();
    let retries = 0;
    while (!st.closed) {
      if (st.abortAsked && st.mode !== "abort") st.mode = "abort";
      let step;
      try {
        step = await migrate(st.mode === "abort" ? { abort: true } : {});
        retries = 0;
      } catch (e) {
        const msg = String((e && e.message) || e);
        // A storage error inside a step (the marker keeps its cursor) or a
        // bridge timeout: call again, with backoff, a few times.
        if (e && e.status !== 401 && (e.timeout || /call again to resume/.test(msg)) && retries < RETRIES) {
          retries++;
          await wait(500 * 2 ** retries);
          continue;
        }
        // An abort asked for while the last forward step was finishing
        // found nothing left to abort: show where things stand.
        fail(e);
        return;
      }
      st.report = step.report || st.report;
      st.progress = step.progress || null;
      if (step.done) {
        finish(step);
        return;
      }
      render();
    }
  }

  function start() {
    if (loop) return loop;
    loop = runLoop().finally(() => (loop = null));
    return loop;
  }

  function finish(step) {
    const r = step.report || {};
    if (r.state === "migrated" || r.state === "current") {
      st.view = "done";
      if (onDone) onDone();
    } else if (r.state === "rolled_back") st.view = "rolled";
    else if (r.state === "legacy") st.view = "aborted";
    else st.view = "error";
    if (st.view === "error") st.error = "The migration stopped in an unexpected state: " + String(r.state);
    render();
  }

  // ── download the full report ─────────────────────────────────────────────
  async function download() {
    st.downloading = true;
    render();
    try {
      const parts = [];
      let total = Math.max(1, n(st.dry && st.dry.report_parts));
      for (let i = 0; i < total && i < 1000; i++) {
        const doc = await loadReport(i);
        parts.push(doc);
        if (doc && n(doc.parts) > total) total = n(doc.parts);
      }
      const full = { run_id: run.id, title: run.title || "", report: st.dry, parts };
      const json = JSON.stringify(full, null, 2);
      let saved = false;
      try {
        if (typeof Blob !== "undefined" && window.URL && typeof URL.createObjectURL === "function") {
          const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
          const a = h("a", { href: url, download: `migration-report-${run.id}.json` });
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
          saved = true;
        }
      } catch (_e) {
        saved = false;
      }
      st.json = saved ? null : json;
    } catch (e) {
      if (e && e.status === 401) return fail(e);
      st.json = null;
      st.error = String((e && e.message) || e);
    } finally {
      st.downloading = false;
      render();
    }
  }

  // ── views ───────────────────────────────────────────────────────────────────
  function header(title, right) {
    return h("div", { class: "mh" }, h("b", { text: title, testid: "sb-migrate-title" }), right);
  }
  const xBtn = () => h("button", { class: "open on", type: "button", "aria-label": "Close", testid: "sb-migrate-x", onclick: close }, icon("x"));
  const closeBtn = (cls, disabled) => h("button", { class: "btn " + (cls || "ghost"), type: "button", testid: "sb-migrate-close", disabled: !!disabled, onclick: close }, "Close");

  function dryView() {
    const r = st.dry;
    const c = r.counts || {};
    const tr = r.truncated || {};
    const refs = r.references || { resolved: 0, unresolved: 0 };
    const orphans = (r.orphans || []).length + n(tr.orphans);
    const aside = (r.ambiguous || []).length + n(tr.ambiguous);
    const clean = !n(refs.unresolved) && !orphans && !aside;
    const clashes = clashRows(r);
    const renamed = (r.renames || []).length + n(tr.renames);
    const body = h(
      "div",
      { class: "mb" },
      h("div", { class: "note" }, "Read-only check of what migration would do. ", h("span", { class: "okc", text: "Nothing has been written." })),
      st.progress && st.progress.phase === "rolled_back"
        ? h("div", { class: "why amb", testid: "sb-migrate-last", text: "The last attempt was rolled back and the old data restored. Migrating again starts from a fresh backup." })
        : null,
      tiles([
        [c.entries, "findings"],
        [c.findings, "finding records"],
        [c.channels, "room channels"],
        [c.sweeps, "sweeps"],
      ]),
      h(
        "div",
        { class: "mrow ln", testid: "sb-migrate-refs" },
        h("span", { class: clean ? "okc" : "warnc", text: clean ? "✓" : "!" }),
        h(
          "span",
          {},
          n(refs.unresolved) ? `${fmt(refs.resolved)} of ${fmt(n(refs.resolved) + n(refs.unresolved))} references resolve` : "All ",
          n(refs.unresolved) ? null : h("b", { text: fmt(refs.resolved) }),
          n(refs.unresolved) ? null : " references resolve",
          ` · ${plural(orphans, "orphan")} · ${fmt(aside)} to set aside`,
        ),
      ),
      renamed
        ? h(
            "div",
            { class: "msec", testid: "sb-migrate-clashes" },
            h("h4", { text: `ID clashes — ${plural(renamed, "finding")} ${renamed === 1 ? "gets" : "get"} a new ID (old ID kept as an alias)` }),
            clashes.map((x) =>
              h(
                "div",
                { class: "mrow", testid: "sb-migrate-clash" },
                h("span", { class: "mono", text: x.old_id }),
                h("span", { text: x.keeper ? `${who(x.keeper)} keeps it` : "no ledger entry (orphan)" }),
                h("span", { class: "sp" }),
                h("span", { class: "mono", text: who(x.mover) }),
                h("span", { class: "arrow", text: "→" }),
                h("span", { class: "tag mono", text: x.new_id }),
              ),
            ),
            n(tr.renames) ? h("div", { class: "more", testid: "sb-migrate-more", text: `+ ${fmt(tr.renames)} more in the full report` }) : null,
          )
        : null,
      (r.orphans || []).length
        ? h(
            "div",
            { class: "msec", testid: "sb-migrate-orphans" },
            h("h4", { text: `Orphan findings — ${fmt(orphans)}` }),
            r.orphans.map((o) => row(h("span", { class: "mono", text: o.ledger_id }), h("span", { text: `${o.role} · pane ${n(o.pane)}` }), h("span", { class: "sp" }), h("span", { class: "mono more", text: o.finding_id }))),
            n(tr.orphans) ? h("div", { class: "more", text: `+ ${fmt(tr.orphans)} more in the full report` }) : null,
          )
        : null,
      (r.ambiguous || []).length
        ? h(
            "div",
            { class: "msec", testid: "sb-migrate-aside" },
            h("h4", { text: `Set aside for you — ${fmt(aside)}` }),
            r.ambiguous.map((a) => row(h("span", { class: "tag", text: a.kind }), h("span", { class: "mono", text: a.ref }), h("span", { class: "note", text: a.why }))),
            n(tr.ambiguous) ? h("div", { class: "more", text: `+ ${fmt(tr.ambiguous)} more in the full report` }) : null,
          )
        : null,
      n(tr.collisions) ? h("div", { class: "more", text: `${fmt(tr.collisions)} more ID clash record(s) are in the full report.` }) : null,
      st.error ? h("div", { class: "why", role: "alert", testid: "sb-migrate-error", text: st.error }) : null,
      st.json
        ? h(
            "div",
            { class: "msec", testid: "sb-migrate-json" },
            h("h4", { text: "Full report (the download is blocked here: copy it)" }),
            h("textarea", { class: "json", readonly: true, "aria-label": "Full migration report", value: st.json }),
          )
        : null,
      h("div", { class: "note", text: "Migration backs everything up first, rewrites in small steps, then checks every count and reference. On any mismatch it restores the backup exactly. You can abort at any step." }),
    );
    return [
      header("Migrate this run — dry run", xBtn()),
      steps(0),
      body,
      h(
        "div",
        { class: "mf" },
        h("button", { class: "btn ghost", type: "button", testid: "sb-migrate-download", disabled: st.downloading, onclick: download }, st.downloading ? "Preparing report…" : "Download full report"),
        h("span", { class: "sp" }),
        closeBtn(),
        h("button", { class: "btn pri", type: "button", testid: "sb-migrate-start", onclick: () => {
          st.error = null;
          start();
        } }, "Migrate now"),
      ),
    ];
  }

  function estimate(p) {
    const left = (total, cursor) => Math.ceil(Math.max(0, n(total) - n(cursor)) / STEP_ITEMS);
    const records = st.report && st.report.after ? Object.values(st.report.after).reduce((a, v) => a + n(v), 0) : 0;
    let more = left(p.total, p.cursor);
    if (p.phase === "backup") more += 2 * Math.ceil(records / STEP_ITEMS);
    else if (p.phase === "write") more += Math.ceil(n(p.total) / STEP_ITEMS);
    return n(p.calls) + more;
  }

  function runView() {
    const p = st.progress || { phase: st.mode === "abort" ? "restore" : "backup", cursor: 0, total: 0, calls: 0, backed_up: 0 };
    const restoring = st.mode === "abort" || p.phase === "restore" || p.phase === "discard";
    const pct = n(p.total) ? Math.max(2, Math.min(100, Math.round((n(p.cursor) / n(p.total)) * 100))) : 2;
    const backupDone = p.phase !== "backup" && !restoring && n(p.backed_up) > 0;
    const calls = n(p.calls);
    const body = h(
      "div",
      { class: "mb" },
      h(
        "div",
        { testid: "sb-migrate-progress" },
        h("div", { class: "lbl" }, h("span", { text: PHASE_LABEL[p.phase] || (restoring ? PHASE_LABEL.restore : "Starting…") }), h("span", { testid: "sb-migrate-count", text: n(p.total) ? `${fmt(p.cursor)} / ${fmt(p.total)}` : "…" })),
        h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }, h("i", { style: { width: pct + "%" } })),
      ),
      backupDone ? h("div", { class: "mrow ln", testid: "sb-migrate-backup" }, h("span", { class: "okc", text: "✓" }), `Backup complete · ${plural(n(p.backed_up), "document")}`) : null,
      h("div", { class: "mrow ln", testid: "sb-migrate-step" }, calls ? `… step ${fmt(calls)}${restoring ? "" : ` of ~${fmt(Math.max(calls, estimate(p)))}`} · each step is small so the plugin never times out` : "… starting · each step is small so the plugin never times out"),
      h("div", { class: "note", text: restoring ? "Putting every old document back exactly as it was. Keep this open." : "If the page closes, reopening Migrate… continues from where it stopped." }),
      st.confirmAbort && !restoring
        ? h(
            "div",
            { class: "confirm", testid: "sb-migrate-confirm" },
            h("b", { text: "Abort the migration?" }),
            h("span", { text: "Every old document is restored exactly from the backup and the run stays read-only in the old format." }),
            h(
              "div",
              { class: "factions" },
              h("button", { class: "btn ghost", type: "button", testid: "sb-migrate-keep", onclick: () => {
                st.confirmAbort = false;
                render();
              } }, "Keep migrating"),
              h("button", { class: "btn danger", type: "button", testid: "sb-migrate-abort-yes", onclick: () => {
                st.confirmAbort = false;
                st.abortAsked = true;
                st.mode = "abort";
                render();
                start();
              } }, "Abort and restore"),
            ),
          )
        : null,
    );
    return [
      header(restoring ? "Aborting…" : "Migrating…", h("span", { class: "keep", text: "keep this open" })),
      steps(restoring ? 1 : PHASE_STEP[p.phase] || 1),
      body,
      h(
        "div",
        { class: "mf" },
        h("button", { class: "btn dang", type: "button", testid: "sb-migrate-abort", disabled: restoring || st.confirmAbort, onclick: () => {
          st.confirmAbort = true;
          render();
        } }, "Abort and restore"),
        h("span", { class: "sp" }),
        closeBtn("ghost", true),
      ),
    ];
  }

  function doneView() {
    const r = st.report || {};
    const a = r.after || {};
    const renamed = (r.renames || []).length + n(r.truncated && r.truncated.renames);
    return [
      header("Migration complete", xBtn()),
      steps(4),
      h(
        "div",
        { class: "mb" },
        h("div", { class: "mrow ln", testid: "sb-migrate-verified" }, h("span", { class: "okc", text: "✓" }), "Every count and reference matches the dry run"),
        tiles([
          [a.entries, "findings"],
          [a.findings, "finding records"],
          [a.channels, "room channels"],
          [renamed, "renamed"],
        ]),
        h("div", { class: "note" }, "The run is writable again but stays as it was — reviewing, on hold. Nothing restarts until you use ", h("b", { text: "Resume run…" }), ". The backup is kept."),
      ),
      h("div", { class: "mf" }, h("span", { class: "sp" }), h("button", { class: "btn pri", type: "button", testid: "sb-migrate-done", onclick: close }, "Done")),
    ];
  }

  function rolledView() {
    const r = st.report || {};
    const aborted = st.view === "aborted" || st.mode === "abort" || /aborted by the owner/.test(String(r.error || ""));
    const reason = st.view === "aborted" ? "You aborted it before the backup was complete; only backup copies had been written, and they were removed." : aborted ? "You aborted the migration." : r.error || "The check found a mismatch.";
    return [
      header(aborted ? "Migration aborted" : "Migration rolled back", xBtn()),
      steps(st.view === "aborted" ? 1 : 3, true),
      h(
        "div",
        { class: "mb" },
        h("div", { class: "why" + (aborted ? " amb" : ""), testid: "sb-migrate-reason" }, h("b", { text: aborted ? "Aborted · " : "Check failed · " }), reason),
        h("div", { class: "mrow ln", testid: "sb-migrate-restored" }, h("span", { class: "okc", text: "✓" }), "The old data was restored exactly. Nothing has been lost."),
        h("div", { class: "note", text: "The run is still in the old storage format and read-only. You can run a fresh dry run and migrate again; it takes a new backup." }),
      ),
      h("div", { class: "mf" }, h("span", { class: "sp" }), closeBtn("pri")),
    ];
  }

  function errorView() {
    return [
      header(st.errorOwner ? "Owner only" : "Migration stopped", xBtn()),
      h(
        "div",
        { class: "mb" },
        h("div", { class: "why", role: "alert", testid: "sb-migrate-error", text: st.errorOwner ? "Only the owner can migrate a run. Sign in to Peckboard as the owner and open this page again." : st.error }),
        st.errorOwner ? null : h("div", { class: "note", text: "Nothing is lost: the migration keeps its place. Try again, or close and reopen Migrate… later — it continues from where it stopped." }),
      ),
      h(
        "div",
        { class: "mf" },
        h("span", { class: "sp" }),
        closeBtn(),
        st.errorOwner ? null : h("button", { class: "btn pri", type: "button", testid: "sb-migrate-retry", onclick: () => {
          st.error = null;
          open();
        } }, "Try again"),
      ),
    ];
  }

  function render() {
    if (st.closed) return;
    let kids;
    if (st.view === "loading") kids = [header("Migrate this run — dry run", xBtn()), steps(0), h("div", { class: "mb" }, h("div", { class: "note", text: "Reading the run… (nothing is written)" }))];
    else if (st.view === "dry") kids = dryView();
    else if (st.view === "running") kids = runView();
    else if (st.view === "done") kids = doneView();
    else if (st.view === "rolled" || st.view === "aborted") kids = rolledView();
    else kids = errorView();
    dlg.replaceChildren(...kids.filter(Boolean));
  }

  /// Open: the dry run; a migration under way continues straight away.
  async function open() {
    st.view = "loading";
    render();
    let step;
    try {
      step = await migrate({ dry_run: true });
    } catch (e) {
      fail(e);
      return;
    }
    st.dry = step.report || {};
    st.report = st.dry;
    st.progress = step.progress || null;
    if (midMigration(st.progress)) {
      st.mode = st.progress.phase === "restore" || st.progress.phase === "discard" ? "abort" : "forward";
      st.abortAsked = st.mode === "abort";
      await start();
      return;
    }
    if (st.dry.state === "current") {
      st.view = "done";
      render();
      return;
    }
    st.view = "dry";
    render();
  }

  render();
  wrap.ready = open();
  wrap.idle = () => Promise.resolve(wrap.ready).then(() => loop || null);
  setTimeout(() => dlg.querySelector("button") && dlg.querySelector("button").focus(), 0);
  return wrap;
}
