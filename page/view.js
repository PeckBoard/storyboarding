// The runs list. The run screen itself is run.js.

import { h, icon } from "./dom.js";
import { relTime, runLine, runStatusLabel, runTone, toMs } from "./util.js";

export function runsList(runs, now, onOpen, onNew) {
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
    runs.map((r) =>
      h(
        "button",
        { class: "run", type: "button", "data-run": r.id, testid: "sb-run", onclick: () => onOpen(r.id) },
        h("span", { class: "pill " + runTone(r), text: runStatusLabel(r) }),
        h("span", { class: "who" }, h("b", { text: r.title }), h("small", { text: runLine(r) })),
        h("span", { class: "when", text: relTime(toMs(r.created_at), now) }),
        icon("chevRight"),
      ),
    ),
  );
}
