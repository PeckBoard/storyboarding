// The runs list. The run screen itself is run.js.

import { h, icon } from "./dom.js";
import { relTime, runLine, runStatusLabel, runTone, toMs } from "./util.js";
import { isResumable } from "./resume.js";

/// `onResume(run)` (optional) opens the Resume run dialog: a resumable run's
/// row gets its own button next to it (a button cannot hold another).
export function runsList(runs, now, onOpen, onNew, onResume) {
  if (!runs.length) {
    return h(
      "div",
      { class: "card", testid: "sb-runs-empty" },
      h("div", { class: "ch" }, h("h2", { text: "No runs yet" })),
      h(
        "div",
        { class: "pad" },
        h("p", {
          class: "empty",
          text: "Start a storyboard review here with New run, or from any Peckboard session with the sbr_start tool.",
        }),
        h("p", {
          class: "hint",
          text: "A run takes the folder, a title, the manuscript and the storyboard source.",
        }),
        onNew ? h("button", { class: "btn pri mt", type: "button", onclick: onNew }, icon("plus"), "New run") : null,
      ),
    );
  }
  return h(
    "div",
    { class: "runs", testid: "sb-runs" },
    runs.map((r) => {
      const row = h(
        "button",
        { class: "run", type: "button", "data-run": r.id, testid: "sb-run", onclick: () => onOpen(r.id) },
        h("span", { class: "pill " + runTone(r), text: runStatusLabel(r) }),
        r.needs_migration ? h("span", { class: "pill warn sm", testid: "sb-run-legacy", title: "Read-only until migrated: open the run to migrate it", text: "old storage" }) : null,
        h("span", { class: "who" }, h("b", { text: r.title }), h("small", { text: runLine(r) })),
        h("span", { class: "when", text: relTime(toMs(r.created_at), now) }),
        icon("chevRight"),
      );
      if (!onResume || !isResumable(r)) return row;
      return h(
        "div",
        { class: "run-wrap" },
        row,
        h("button", { class: "btn ghost rsm-btn", type: "button", testid: "sb-run-resume", "aria-label": "Resume run " + r.title, disabled: !!r.needs_migration, title: r.needs_migration ? "Read-only: this run uses the old storage format. Migrate it first." : null, onclick: () => onResume(r) }, "Resume…"),
      );
    }),
  );
}
