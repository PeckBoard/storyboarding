// Restore a missing origin finding (src/restore.ts; design
// tmp-sb-design/restore.html). GET run's `repair_needed` lists the sweep
// items the resume guard refuses: a `missing_origin` one (the finding's write
// failed, its sweep survived) gets a Restore finding… button on the red Repair
// banner; anything else needs a manual repair (contact support / sbr_audit).
// The dialog:
//   1. opens with a dry run (`POST restore-origin {id, finding_id,
//      dry_run: true}`, writes nothing): the finding as the sweep record has
//      it, the new ledger id, the sweep rebinding; the owner adds the box and
//      the source (required) and the evidence (optional);
//   2. Restore applies (`dry_run: false`, with box, evidence and source) and
//      shows the backend's checks; Done reloads the run.
// A call the plugin had no time for (HTTP 5xx, or no answer) is not an answer
// about the finding: a dry run is tried again by itself, and a cut-off apply
// is followed by a dry run that says whether it was restored after all.
// An error shows the server's full text and HTTP status, says what is known
// about the stored state, and offers Try again (a fresh dry run, the inputs
// kept); a 401 is
// "Owner only"; `already_restored` goes straight to done.
// All report strings go in with textContent.

import { h, icon } from "./dom.js";

export const RESTORE_CSS = `
.repban { display: grid; gap: 10px; margin: 14px 14px 0; padding: 12px 16px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--red) 38%, transparent); background: color-mix(in srgb, var(--red) 6%, transparent); }
.repban .rb-h { display: flex; align-items: center; gap: 14px; }
.repban .rb-h > .ic { width: 20px; height: 20px; color: var(--red); flex: none; }
.repban b { color: var(--red); font-size: 13px; }
.repban p { margin: 2px 0 0; color: var(--t2); font-size: 12.5px; overflow-wrap: anywhere; }
.repban .rb-item { display: flex; align-items: center; gap: 14px; }
.repban .rb-item > div { flex: 1; min-width: 0; }
.repban .rb-item .btn { flex: none; }
.repban .rb-list { display: grid; gap: 8px; padding-left: 34px; }
.repban .rb-list .rb-item { padding: 8px 10px; border: 1px solid var(--bd); border-radius: 8px; background: var(--s1); }
.repban .rb-list .rb-item p { margin: 0; }
.repban .manual { color: var(--t3); font-size: 12px; }
.dlg.rst { width: min(680px, 100%); }
.rst .kv { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 5px 12px; font-size: 12.5px; background: var(--s1); border: 1px solid var(--bd); border-radius: 8px; padding: 10px 12px; }
.rst .kv > .kk { color: var(--t3); }
.rst .kv > .kvv { min-width: 0; overflow-wrap: anywhere; }
.rst .from { font-size: 11px; color: var(--t3); margin-left: 6px; }
.rst .confirm2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 8px; align-items: start; }
.rst .mb { gap: 8px; }
.rst .mrow { margin-bottom: 0; }
.rst .msec + .msec { margin-top: 4px; }
.rst .fld { display: grid; gap: 4px; min-width: 0; }
.rst .fl { font-size: 11.5px; color: var(--t3); }
.rst .inp { font-family: var(--mono); font-size: 12px; }
.rst .inp.bad { border-color: var(--red); }
.rst textarea.inp { resize: vertical; margin-top: 8px; }
.rst .ferr { color: var(--red); font-size: 11.5px; margin-top: 4px; }
@media (max-width: 520px) {
  .repban { margin: 10px 10px 0; padding: 12px; }
  .repban .rb-h, .repban .rb-item { flex-wrap: wrap; align-items: flex-start; gap: 10px 12px; }
  .repban .rb-h > div, .repban .rb-item > div { flex: 1 1 calc(100% - 40px); }
  .repban .rb-h .btn, .repban .rb-item .btn { margin-left: 34px; }
  .repban .rb-list { padding-left: 0; }
  .repban .rb-list .rb-item .btn { margin-left: 0; }
  .rst .kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .rst .kv > .kvv { margin-bottom: 6px; }
  .rst .confirm2 { grid-template-columns: minmax(0, 1fr); }
}
`;

const n = (v) => Number(v) || 0;
const roleName = (r) => String(r || "?").replace(/_/g, " ");
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const panesText = (list) => {
  const p = (list || []).map((x) => n(x));
  if (!p.length) return "no panes owed";
  return (p.length === 1 ? "pane " : "panes ") + p.join(", ") + " owed";
};

/// The repairs GET run lists (`repair_needed`), each with its pane label
/// (the backend's, else the run's own pane list).
export function repairsOf(data) {
  const list = data && Array.isArray(data.repair_needed) ? data.repair_needed : [];
  const labels = new Map(((data && data.panes) || []).map((p) => [p.index, p.label]));
  return list.map((r) => ({ ...r, pane_label: r.pane_label || (r.pane === null || r.pane === undefined ? null : labels.get(r.pane) || null) }));
}

/// "pane 99 (S9-25)": the stored index as-is, with its label when known.
export function paneText(r) {
  if (r.pane === null || r.pane === undefined) return "an unknown pane";
  return "pane " + r.pane + (r.pane_label ? " (" + r.pane_label + ")" : "");
}

/// One line per repair for the banner.
export function repairText(r) {
  if (r.kind === "missing_origin") {
    return `${cap(roleName(r.role))}'s finding on ${paneText(r)} was never saved, but its sweep survived (${panesText(r.owed)}). Restore it before resuming.`;
  }
  if (r.kind === "unreadable") return "The sweep items of the current review cannot be read.";
  const owner = r.label_owner && r.label_owner.role ? ` (${roleName(r.label_owner.role)}, pane ${r.label_owner.pane})` : "";
  return `${cap(roleName(r.role))}'s finding on ${paneText(r)} is bound to ${r.label || "another entry"}${owner}, not its own entry (${panesText(r.owed)}).`;
}

/// The banner title.
export function repairTitle(list) {
  const missing = list.filter((r) => r.kind === "missing_origin").length;
  if (list.length === 1) return missing ? "A finding was never saved — Resume is blocked." : "A finding needs a manual repair — Resume is blocked.";
  if (missing === list.length) return `${list.length} findings were never saved — Resume is blocked.`;
  return `${list.length} findings need a repair — Resume is blocked.`;
}

/// The disabled Resume button's tooltip.
export function repairTip(list) {
  if (!list.length) return "";
  const r = list[0];
  const what = r.kind === "missing_origin" ? `${roleName(r.role)}'s finding on ${paneText(r)} was never saved; restore it first` : `${roleName(r.role)}'s finding on ${paneText(r)} needs a manual repair`;
  return "Resume is blocked: " + what + (list.length > 1 ? ` (and ${list.length - 1} more)` : "") + ".";
}

const MANUAL = "This cannot be restored here: contact support, or see the audit (sbr_audit) for finding ";

/// The red Repair banner's contents. `onRestore(item)` opens the dialog
/// (null: no button).
export function repairBanner(list, onRestore) {
  const action = (r) =>
    r.kind === "missing_origin"
      ? onRestore
        ? h("button", { class: "btn pri", type: "button", testid: "sb-repair-restore", "data-finding": r.finding_id, onclick: () => onRestore(r) }, "Restore finding…")
        : null
      : null;
  const manual = (r) => (r.kind === "missing_origin" ? null : h("p", { class: "manual", testid: "sb-repair-manual", text: MANUAL + (r.finding_id || "(unknown)") + "." }));
  const title = h("b", { testid: "sb-repair-title", text: repairTitle(list) });
  if (list.length === 1) {
    const r = list[0];
    return [
      h("div", { class: "rb-h", testid: "sb-repair-item" }, icon("alert"), h("div", {}, title, h("p", { testid: "sb-repair-text", text: repairText(r) }), manual(r)), action(r)),
    ];
  }
  return [
    h("div", { class: "rb-h" }, icon("alert"), h("div", {}, title, h("p", { text: "Repair each one; Resume comes back once none is left." }))),
    h(
      "div",
      { class: "rb-list" },
      list.map((r) => h("div", { class: "rb-item", testid: "sb-repair-item" }, h("div", {}, h("p", { testid: "sb-repair-text", text: repairText(r) }), manual(r)), action(r))),
    ),
  ];
}

/// Parse the box input: four numbers `x, y, w, h` in 0–1 of the pane, the
/// box inside it. `{ box }` or `{ error }` (empty input: neither).
export function parseBox(text) {
  const t = String(text || "").trim();
  if (!t) return { box: null, error: null };
  const parts = t.replace(/^\[|\]$/g, "").split(/[\s,;]+/).filter(Boolean);
  if (parts.length !== 4) return { box: null, error: "Enter four numbers: x, y, w, h." };
  const v = parts.map(Number);
  if (v.some((x) => !Number.isFinite(x))) return { box: null, error: "Each of x, y, w, h must be a number." };
  if (v.some((x) => x < 0 || x > 1)) return { box: null, error: "Each number must be between 0 and 1 (a share of the pane)." };
  if (v[2] <= 0 || v[3] <= 0) return { box: null, error: "The width and height must be above 0." };
  if (v[0] + v[2] > 1.0001 || v[1] + v[3] > 1.0001) return { box: null, error: "The box reaches outside the pane: x + w and y + h must not pass 1." };
  return { box: v, error: null };
}

/// A dry run is tried this many times when the plugin was busy or cut off.
export const DRY_TRIES = 3;
/// Core gave up on the plugin (HTTP 5xx: busy, or past its time limit), or
/// nothing answered: the call says nothing about the finding itself.
const cutOff = (e) => !!(e && (e.timeout || Number(e.status) >= 500));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// The dialog, inside its scrim.
///   run              the run (`id`, `title`)
///   item             the repair (`finding_id`, `role`, `pane`, `pane_label`, `label`, `label_owner`, `owed`)
///   restore(body)    POST restore-origin with `{id, finding_id, ...body}`; resolves the answer
///   onClose()        closes the dialog
///   onDone()         Done after a restore (reload the run, close)
///   reread()         re-reads the run (GET run, which also finishes a write
///                    that was cut off part-way); used after a cut-off apply
///   retryMs          the wait before a busy dry run is tried again
/// Returns the scrim; `wrap.ready` resolves once the dry run is drawn,
/// `wrap.idle()` once an apply under way has finished.
export function restoreDialog({ run, item, restore, onClose, onDone, reread, retryMs = 2000 }) {
  const st = {
    view: "loading", // loading | dry | applying | done | error
    dry: null,
    done: null,
    error: null,
    errorOwner: false,
    errorNote: "",
    attempt: 1,
    closed: false,
  };
  let applying = null;

  const dlg = h("div", { class: "dlg mig rst", role: "dialog", "aria-modal": "true", "aria-label": "Restore missing finding", testid: "sb-restore-dialog" });
  const wrap = h("div", { class: "scrim", testid: "sb-restore" }, dlg);
  const close = () => {
    if (st.view === "applying") return;
    st.closed = true;
    if (st.view === "done" && onDone) onDone();
    else onClose();
  };
  wrap.addEventListener("mousedown", (e) => {
    if (e.target === wrap) close();
  });
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) close();
  });

  // The owner's inputs, kept across renders (and a Try again).
  const boxErr = h("div", { class: "ferr", role: "alert", testid: "sb-restore-box-error" });
  boxErr.hidden = true;
  const boxIn = h("input", { class: "inp", type: "text", placeholder: "0.58, 0.34, 0.07, 0.14", "aria-label": "Box", testid: "sb-restore-box", autocomplete: "off", spellcheck: "false" });
  const srcIn = h("input", { class: "inp", type: "text", maxlength: "400", placeholder: "e.g. session ba6b069a events 630–633", "aria-label": "Source", testid: "sb-restore-source", autocomplete: "off" });
  const evIn = h("textarea", { class: "inp", rows: "2", placeholder: "Evidence (optional)", "aria-label": "Evidence", testid: "sb-restore-evidence" });
  const applyBtn = h("button", { class: "btn pri", type: "button", testid: "sb-restore-apply", onclick: () => apply() }, "Restore");
  const valid = () => {
    const b = parseBox(boxIn.value);
    boxErr.textContent = b.error || "";
    boxErr.hidden = !b.error;
    boxIn.classList.toggle("bad", !!b.error);
    const ok = !!b.box && !!srcIn.value.trim();
    applyBtn.disabled = !ok;
    return ok ? b.box : null;
  };
  boxIn.addEventListener("input", valid);
  srcIn.addEventListener("input", valid);

  /// `note`: what is known about the stored state after the error.
  function fail(e, note) {
    st.view = "error";
    st.errorOwner = !!(e && e.status === 401);
    const text = String((e && e.message) || e);
    st.error = e && e.timeout ? "No answer from Peckboard in time." : e && e.status ? `${text} (HTTP ${e.status})` : text;
    st.errorNote = (cutOff(e) ? "The plugin was busy or ran out of time. " : "") + note;
    render();
  }

  /// The dry run, tried again while the plugin is busy (it writes nothing).
  async function dryRun(onRetry) {
    for (let n = 1; ; n++) {
      try {
        return await restore({ dry_run: true });
      } catch (e) {
        if (st.closed || !cutOff(e) || n >= DRY_TRIES) throw e;
        if (onRetry) onRetry(n + 1);
        await sleep(retryMs);
      }
    }
  }

  /// After a cut-off apply: re-read the run, then ask whether the finding was
  /// restored after all. Never claims that nothing was changed.
  async function settle(e) {
    let out = null;
    try {
      if (reread) await reread();
    } catch (_e) {
      // the dry run below still answers, or says it is not known
    }
    try {
      out = await dryRun();
    } catch (_e) {
      return fail(e, "It is not known whether the finding was restored: Try again checks first.");
    }
    if (!out || !out.already_restored) return fail(e, e.timeout ? "Checked: the finding is not restored yet, but the call may still be running. Wait a minute, then Try again." : "Checked: the finding is not restored yet.");
    st.done = out;
    st.view = "done";
    render();
  }

  async function apply() {
    const box = valid();
    if (!box || st.view !== "dry") return;
    st.view = "applying";
    render();
    applying = (async () => {
      try {
        const out = await restore({ dry_run: false, box, source: srcIn.value.trim(), evidence: evIn.value.trim() });
        st.done = out || {};
        st.view = "done";
      } catch (e) {
        if (st.closed) return;
        if (cutOff(e)) await settle(e);
        else fail(e, "Nothing was changed: a restore that fails its checks puts back everything it touched.");
        return;
      }
      render();
    })();
    await applying;
    applying = null;
  }

  // ── views ──────────────────────────────────────────────────────────────────
  function header(title) {
    return h("div", { class: "mh" }, h("b", { text: title, testid: "sb-restore-title" }), h("button", { class: "open on", type: "button", "aria-label": "Close", testid: "sb-restore-x", onclick: close }, icon("x")));
  }
  const from = (t) => h("span", { class: "from", text: t });
  const kv = (k, ...v) => [h("span", { class: "kk", text: k }), h("span", { class: "kvv" }, ...v)];
  const pane = () => {
    const f = (st.dry && st.dry.finding) || {};
    const p = f.pane !== undefined ? f.pane : item.pane;
    return String(p) + (item.pane_label ? " · " + item.pane_label : "");
  };
  const owner = (d) => (d && d.label && d.label.owner) || item.label_owner || null;
  const labelId = (d) => (d && d.label && d.label.display_id) || item.label || "";

  function dryView() {
    const d = st.dry;
    const f = d.finding || {};
    const o = owner(d);
    const label = labelId(d);
    const sid = String(d.session_id || f.session_id || "");
    const newId = d.display_id || f.ledger_id || "";
    const keep = label ? (o ? `${label} stays ${roleName(o.role)}'s (pane ${o.pane}), untouched` : `${label} is kept as its unsaved label`) : "";
    const rows = (d.sweep_rebinding || []).map((s) => {
      const fromId = (s.from && s.from.ledger_id) || "none";
      const fromWho = o && fromId === label && o.role ? ` (${roleName(o.role)})` : "";
      return h(
        "div",
        { class: "mrow", testid: "sb-restore-sweep" },
        "Sweep: ",
        h("span", { class: "mono", text: fromId + fromWho }),
        h("span", { class: "arrow", text: "→" }),
        h("span", { class: "tag mono", text: (s.to && s.to.ledger_id) || newId }),
        h("span", { text: `· ${s.owed && s.owed.length ? (s.owed.length === 1 ? "pane " : "panes ") + s.owed.join(", ") + " stays owed" : "nothing owed"}, answers kept` }),
      );
    });
    return [
      header("Restore missing finding — dry run"),
      h(
        "div",
        { class: "mb" },
        h("div", { class: "note" }, "Dry run — ", h("span", { class: "okc", text: "nothing has been written." })),
        h(
          "div",
          { class: "msec" },
          h("h4", { text: "Finding to restore (original ID)" }),
          h(
            "div",
            { class: "kv", testid: "sb-restore-record" },
            ...kv("Finding", h("span", { class: "mono", text: f.id || item.finding_id })),
            ...kv("Reviewer", roleName(d.role || f.role || item.role) + (sid ? " · session " : ""), sid ? h("span", { class: "mono", text: sid.slice(0, 8) + "…", title: sid }) : null, from("original")),
            ...kv("Pane", pane(), from("from sweep record")),
            ...kv("Severity", String(f.severity || "?"), from("from sweep record")),
            ...kv("Message", String(f.message || ""), from("from sweep record")),
            ...(f.fix ? kv("Fix", String(f.fix), from("from sweep record")) : []),
            ...kv("New ID", h("span", { class: "tag mono", testid: "sb-restore-newid", text: newId }), keep ? h("span", { class: "from", testid: "sb-restore-keep", text: keep }) : null),
          ),
        ),
        h(
          "div",
          { class: "msec" },
          h("h4", { text: "You confirm (not in the sweep record)" }),
          h(
            "div",
            { class: "confirm2" },
            h("label", { class: "fld" }, h("span", { class: "fl", text: "Box (x, y, w, h in 0–1)" }), boxIn, boxErr),
            h("label", { class: "fld" }, h("span", { class: "fl", text: "Source (required)" }), srcIn),
          ),
          evIn,
        ),
        ...rows,
        h("div", { class: "note", testid: "sb-restore-safety", text: `Restore backs up what it touches, then checks: ${label || "the label's owner"} unchanged, new finding bound to its own entry, sweep re-pointed. Any mismatch restores the backup.` }),
      ),
      h(
        "div",
        { class: "mf" },
        h("span", { class: "sp" }),
        h("button", { class: "btn ghost", type: "button", testid: "sb-restore-close", onclick: close }, "Close"),
        applyBtn,
      ),
    ];
  }

  function doneView() {
    const d = st.done;
    const f = d.finding || {};
    const newId = d.display_id || f.ledger_id || "";
    const owed = (d.sweep_rebinding || []).flatMap((s) => s.owed || []);
    const owedList = owed.length ? owed : item.owed || [];
    const role = roleName(d.role || f.role || item.role);
    const ok = (testid, ...kids) => h("div", { class: "mrow ln", testid }, h("span", { class: "okc", text: "✓" }), h("span", {}, ...kids));
    const checks = Array.isArray(d.checks) ? d.checks : [];
    const rows = d.already_restored
      ? [ok("sb-restore-already", "Already restored as ", h("span", { class: "tag mono", text: newId }), " — nothing to do")]
      : [
          ok("sb-restore-verified", h("span", { class: "tag mono", text: newId }), ` ${role} · pane ${pane()} · restored and verified`, d.backup ? h("span", { class: "from", title: String(d.backup), text: "backup kept" }) : null),
          ...checks.map((c) => ok("sb-restore-check", cap(String(c)))),
        ];
    const resumeNote = owedList.length
      ? `Resume is now available. Resume puts the same ${role} session back to work on ${owedList.length === 1 ? "pane" : "panes"} ${owedList.join(", ")}; nothing restarts until you press it.`
      : "Resume is now available; nothing restarts until you press it.";
    return [
      header("Restore missing finding — " + (d.already_restored ? "already restored" : "restored")),
      h("div", { class: "mb" }, ...rows, h("div", { class: "note", testid: "sb-restore-resume-note", text: resumeNote })),
      h("div", { class: "mf" }, h("span", { class: "sp" }), h("button", { class: "btn pri", type: "button", testid: "sb-restore-done", onclick: close }, "Done")),
    ];
  }

  function errorView() {
    return [
      header(st.errorOwner ? "Owner only" : "Restore failed"),
      h(
        "div",
        { class: "mb" },
        h("div", { class: "why", role: "alert", testid: "sb-restore-error", text: st.errorOwner ? "Only the owner can restore a finding. Sign in to Peckboard as the owner and open this page again." : st.error }),
        st.errorOwner ? null : h("div", { class: "note", testid: "sb-restore-error-note", text: st.errorNote }),
      ),
      h(
        "div",
        { class: "mf" },
        h("span", { class: "sp" }),
        h("button", { class: "btn ghost", type: "button", testid: "sb-restore-close", onclick: close }, "Close"),
        st.errorOwner
          ? null
          : h("button", { class: "btn pri", type: "button", testid: "sb-restore-retry", onclick: () => {
              st.error = null;
              open();
            } }, "Try again"),
      ),
    ];
  }

  function render() {
    if (st.closed) return;
    let kids;
    if (st.view === "loading") kids = [header("Restore missing finding — dry run"), h("div", { class: "mb" }, h("div", { class: "note", testid: "sb-restore-loading", text: st.attempt > 1 ? `The plugin is busy; trying again (${st.attempt} of ${DRY_TRIES})… (nothing is written)` : "Reading the sweep record… (nothing is written)" }))];
    else if (st.view === "dry" || st.view === "applying") {
      kids = dryView();
      valid();
      if (st.view === "applying") {
        applyBtn.disabled = true;
        applyBtn.textContent = "Restoring…";
      } else applyBtn.textContent = "Restore";
    } else if (st.view === "done") kids = doneView();
    else kids = errorView();
    dlg.replaceChildren(...kids.filter(Boolean));
  }

  /// Open: the dry run (box and source empty).
  async function open() {
    st.view = "loading";
    st.attempt = 1;
    render();
    let out;
    try {
      out = await dryRun((n) => {
        st.attempt = n;
        render();
      });
    } catch (e) {
      fail(e, "Nothing was changed: a dry run writes nothing.");
      return;
    }
    if (out && out.already_restored) {
      st.done = out;
      st.view = "done";
    } else {
      st.dry = out || {};
      st.view = "dry";
    }
    render();
    if (st.view === "dry") setTimeout(() => !st.closed && boxIn.focus(), 0);
  }

  render();
  wrap.ready = open();
  wrap.idle = () => Promise.resolve(wrap.ready).then(() => applying);
  return wrap;
}
