// The Resume run dialog (docs/WRITER.md, Resuming a Run): the owner picks a
// needs-owner, failed or cancelled run back up. It shows why the run stopped,
// takes a note for the orchestrator (sent verbatim) and an optional
// orchestrator model (a searchable dropdown, preset to the current model).
// POST resume answers with the run; an error is shown inline.
// All user and agent strings go in with textContent.

import { h, icon } from "./dom.js";
import { combo } from "./forms.js";
import { runStatusLabel, safeModels } from "./util.js";

export const RESUMABLE = ["needs-owner", "failed", "cancelled"];
const NOTE_MAX = 2000;

/// Roles the watchdog failed in a reviewing run's running review (the
/// backend's `failed_roles`).
export function failedRoles(run) {
  return run && Array.isArray(run.failed_roles) ? run.failed_roles.filter((r) => typeof r === "string") : [];
}

/// The backend's rule (resume.ts assertResumable): a stopped run, a
/// `reviewing` run with a failed role, or a run paused on storage.
export function isResumable(run) {
  if (!run) return false;
  if (RESUMABLE.includes(run.status)) return true;
  if (run.status === "reviewing" && failedRoles(run).length) return true;
  return !!(run.owner_pause && run.owner_pause.kind === "storage" && run.status === "needs-owner");
}

function roleList(ids) {
  const names = ids.map((r) => String(r).replace(/_/g, " "));
  return names.length <= 1 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

/// Why the run stopped, in one line for the dialog.
export function stopReason(run) {
  if (!run) return "";
  if (run.status === "failed") return run.error || "The run failed.";
  if (run.status === "needs-owner") return run.owner_reason || "The round cap was reached.";
  if (run.status === "cancelled") return run.now || "The run was cancelled.";
  const failed = failedRoles(run);
  if (run.status === "reviewing" && failed.length) {
    return "The watchdog failed the " + roleList(failed) + " reviewer" + (failed.length === 1 ? "" : "s") + "; the review cannot finish until " + (failed.length === 1 ? "it is" : "they are") + " put back to work.";
  }
  return "";
}

export const RESUME_CSS = `
.rsm .why { padding: 9px 12px; border-radius: 10px; background: var(--red2); color: var(--red); font-size: 12.5px; overflow-wrap: anywhere; }
.rsm .why.amb { background: var(--amb2); color: var(--amb); }
.rsm .why b { display: block; font-size: 11px; letter-spacing: 0.02em; text-transform: uppercase; opacity: 0.85; margin-bottom: 2px; }
.rsm .cnt { margin-left: auto; color: var(--t3); font-size: 11px; }
.rsm .fl-row { display: flex; align-items: baseline; gap: 8px; }
.rsm .past { color: var(--t3); font-size: 11.5px; }
.run-wrap { display: flex; gap: 8px; align-items: stretch; }
.run-wrap > .run { flex: 1; min-width: 0; }
.run-wrap > .rsm-btn { flex: none; }
@media (max-width: 520px) {
  .run-wrap { flex-wrap: wrap; }
  .run-wrap > .rsm-btn { width: 100%; justify-content: center; }
}
`;

/// The dialog, inside its scrim. `loadModels()` resolves the model list
/// (`GET state` models); `onSubmit({ note, model })` posts and resolves.
export function resumeDialog({ run, models, loadModels, onSubmit, onClose }) {
  const err = h("div", { class: "err inline", role: "alert", testid: "sb-resume-error" });
  err.hidden = true;
  const current = run.model || "";
  const toOpts = (list) => {
    const opts = safeModels(list).map((m) => ({ value: m.id, label: m.name || m.id, hint: m.id }));
    if (current && !opts.some((o) => o.value === current)) opts.unshift({ value: current, label: current, hint: "current model" });
    return opts;
  };
  const model = combo({ options: toOpts(models), value: current || null, label: "Orchestrator model", placeholder: "Keep the current model", testid: "sb-resume-model" });
  if (!models && loadModels) {
    Promise.resolve(loadModels())
      .then((list) => model.setOptions(toOpts(list)))
      .catch(() => {});
  }
  const cnt = h("span", { class: "cnt", text: "0 / " + NOTE_MAX });
  const note = h("textarea", {
    class: "inp",
    rows: "4",
    maxlength: String(NOTE_MAX),
    placeholder: "What changed, or what the orchestrator should do now (sent verbatim)",
    "aria-label": "Note for the orchestrator",
    testid: "sb-resume-note",
    oninput: () => (cnt.textContent = note.value.length + " / " + NOTE_MAX),
  });
  const reason = stopReason(run);
  const past = Array.isArray(run.resumes) ? run.resumes.length : 0;
  const submit = h("button", { class: "btn pri", type: "submit", testid: "sb-resume-submit" }, "Resume");
  const form = h(
    "form",
    { class: "dlg rsm", role: "dialog", "aria-modal": "true", "aria-label": "Resume run", testid: "sb-resume-form", novalidate: true },
    h("div", { class: "ch" }, h("h2", { text: "Resume run" }), h("button", { class: "open on", type: "button", "aria-label": "Close", onclick: onClose }, icon("x"))),
    h(
      "div",
      { class: "pad fgrid one" },
      h(
        "div",
        { class: "why" + (run.status === "failed" || failedRoles(run).length ? "" : " amb"), testid: "sb-resume-reason" },
        h("b", { text: runStatusLabel(run) + (run.title ? " · " + run.title : "") }),
        h("span", { text: reason || "No reason recorded." }),
      ),
      h(
        "label",
        { class: "fld" },
        h("span", { class: "fl-row" }, h("span", { class: "fl", text: "Note for the orchestrator" }), cnt),
        note,
        h("small", { class: "fh", text: "Finished reviewers stay finished; unfinished sessions pick up only the panes they still owe. The ledger is not changed." }),
      ),
      h(
        "div",
        { class: "fld" },
        h("span", { class: "fl", text: "Orchestrator model" }),
        model.el,
        h("small", { class: "fh", text: "A different model starts a fresh orchestrator session with the same brief." }),
      ),
      err,
      past ? h("p", { class: "past", text: "Resumed " + past + " time" + (past === 1 ? "" : "s") + " before." }) : null,
      h("div", { class: "factions" }, h("button", { class: "btn ghost", type: "button", testid: "sb-resume-cancel", onclick: onClose }, "Cancel"), submit),
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    const picked = model.get();
    const body = { note: note.value.trim() };
    if (picked && picked !== current) body.model = picked;
    submit.disabled = true;
    try {
      await onSubmit(body);
    } catch (ex) {
      err.textContent = String((ex && ex.message) || ex);
      err.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  form.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) onClose();
  });
  const wrap = h("div", { class: "scrim", testid: "sb-resume" }, form);
  wrap.addEventListener("mousedown", (e) => {
    if (e.target === wrap) onClose();
  });
  setTimeout(() => note.focus(), 0);
  return wrap;
}
