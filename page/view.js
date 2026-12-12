// The two screens card 1 serves: the runs list and the run shell.
//
// The run shell is the design's frame (design/f-reviewer-views.html): header
// with the revision pills and the phase bar, left column Reviews + Sessions,
// centre stage, right column activity. Everything inside it is empty until
// card 2 fills the reviews and card 4 builds the reviewer views, so each slot
// says what it is waiting for instead of pretending to be live.

import { h, icon, setChildren } from "./dom.js";
import { clock, isLive, phaseSteps, relTime, runLine, runStatusLabel, runTone, toMs } from "./util.js";

export function runsList(runs, now, onOpen) {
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
          text: "Start a storyboard review from any Peckboard session with the sbr_start tool.",
        }),
        h("p", {
          class: "hint",
          text: "It takes the folder, a title, the manuscript path and the storyboard source.",
        }),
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

/// The run screen. `update(data)` takes `GET run`'s answer
/// ({ run, activity, roles, phases }) and redraws in place.
export function createRunView({ onBack, onOpenSession, onCancel }) {
  const titleEl = h("b", { testid: "sb-run-title" });
  const subEl = h("span");
  const pills = h("div", { class: "pills" });
  const phasesEl = h("div", { class: "phases", testid: "sb-phases" });
  const cancelBtn = h(
    "button",
    { class: "btn ghost", type: "button", testid: "sb-cancel", onclick: () => onCancel(current && current.id) },
    icon("stop"),
    "Cancel run",
  );
  const top = h(
    "header",
    { class: "top" },
    h("button", { class: "linkbtn", type: "button", testid: "sb-back", onclick: onBack }, icon("back"), "All runs"),
    h("span", { class: "logo", text: "SB" }),
    h("div", { class: "title" }, titleEl, subEl),
    pills,
    h("div", { class: "spacer" }),
    phasesEl,
    cancelBtn,
  );

  const reviewsEl = h("div", { class: "pad", testid: "sb-reviews" });
  const sessionsEl = h("div", { class: "pad", testid: "sb-sessions" });
  const left = h(
    "section",
    { class: "card" },
    h("div", { class: "ch" }, h("h2", { text: "Reviews" })),
    reviewsEl,
    h("div", { class: "ch tight" }, h("h2", { text: "Sessions" })),
    sessionsEl,
  );

  const stageEl = h("div", { class: "pad", testid: "sb-stage" });
  const rolesEl = h("div", { class: "pad", testid: "sb-roles" });
  const centre = h(
    "section",
    { class: "card" },
    h("div", { class: "ch" }, h("h2", { text: "Storyboard" })),
    stageEl,
    h("div", { class: "ch tight" }, h("h2", { text: "Reviewers" })),
    rolesEl,
  );

  const actsEl = h("div", { class: "pad", testid: "sb-activity" });
  const actCount = h("span", { class: "n" });
  const right = h(
    "section",
    { class: "card" },
    h("div", { class: "ch" }, h("h2", { text: "Activity" }), actCount),
    actsEl,
  );

  const el = h("div", { class: "app" }, top, h("div", { class: "body" }, h("div", { class: "wrap" }, left, centre, right)));

  let current = null;
  const api = {
    el,
    live: false,
    update(data) {
      const run = (data && data.run) || null;
      current = run;
      if (!run) return;
      api.live = isLive(run);
      titleEl.textContent = run.title || run.id;
      subEl.textContent = `Storyboard review · ${run.id}`;
      setChildren(
        pills,
        h("span", { class: "pill", testid: "sb-pill-sb", text: `Storyboard r${run.sb_rev}` }),
        h("span", { class: "pill", testid: "sb-pill-env", text: `Environment r${run.env_rev}` }),
        h("span", { class: "pill " + runTone(run), testid: "sb-pill-status", text: runStatusLabel(run) }),
      );
      setChildren(
        phasesEl,
        phaseSteps(run, data.phases).map((p) =>
          h(
            "div",
            { class: "ph" + (p.done ? " done" : p.on ? " on" : "") },
            h("i", {}, h("b", { style: { width: p.width + "%" } })),
            h("span", { text: p.label }),
          ),
        ),
      );
      cancelBtn.disabled = !api.live;

      setChildren(
        reviewsEl,
        run.review_ids && run.review_ids.length
          ? h("p", { class: "empty", text: `${run.review_ids.length} reviews` })
          : h("p", { class: "empty", text: "No reviews yet." }),
        h("p", { class: "hint", text: run.now || "" }),
        run.error ? h("p", { class: "act failed", text: run.error }) : null,
      );

      const roles = Array.isArray(data.roles) ? data.roles : [];
      const info = (id) => roles.find((r) => r.id === id) || { name: id, initials: "??", colour: "var(--t3)" };
      const orc = info("orchestrator");
      setChildren(
        sessionsEl,
        run.session_id
          ? h(
              "div",
              { class: "ss", testid: "sb-session" },
              h("span", { class: "av", style: { background: orc.colour }, text: orc.initials }),
              h("span", { class: "who" }, h("b", { text: orc.name }), h("small", { text: run.model })),
              h(
                "button",
                {
                  class: "open",
                  type: "button",
                  "aria-label": "Open the orchestrator session",
                  testid: "sb-open-session",
                  onclick: () => onOpenSession(run.session_id),
                },
                icon("open"),
              ),
            )
          : h("p", { class: "empty", text: "No session yet." }),
        h("p", { class: "hint", text: "One reviewer session per role joins here when a review starts." }),
      );

      setChildren(
        stageEl,
        h("p", {
          class: "empty",
          text: run.pane_count
            ? `${run.pane_count} panes registered for storyboard r${run.sb_rev}.`
            : "No panes registered yet.",
        }),
        h("p", { class: "hint", text: run.storyboard_source }),
        h("p", { class: "hint", text: `Manuscript: ${run.manuscript}` }),
      );

      const enabled = (run.settings && run.settings.roles) || [];
      const models = (run.settings && run.settings.models) || {};
      setChildren(
        rolesEl,
        h(
          "div",
          { class: "roles" },
          enabled.map((id) =>
            h(
              "span",
              { class: "role", testid: "sb-role" },
              h("i", { style: { background: info(id).colour } }),
              info(id).name,
              h("small", { text: models[id] || run.model }),
            ),
          ),
        ),
        enabled.length ? null : h("p", { class: "empty", text: "No reviewer roles enabled." }),
      );

      const acts = Array.isArray(data.activity) ? data.activity : [];
      actCount.textContent = acts.length ? `${acts.length} lines` : "";
      setChildren(
        actsEl,
        acts.length
          ? h(
              "div",
              { class: "acts" },
              acts.map((a) =>
                h(
                  "div",
                  { class: "act " + (a.status || "info"), testid: "sb-act" },
                  h("time", { datetime: a.at || "", text: clock(a.at) }),
                  h("span", { text: a.text || "" }),
                ),
              ),
            )
          : h("p", { class: "empty", text: "Nothing has happened yet." }),
      );
    },
  };
  return api;
}
