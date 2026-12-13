// Every piece of text the plugin sends to a session: the orchestrator's
// system prompt and the messages the flow engine sends it, the one-line
// prompts it gives its reviewer subagents, and the role instructions
// `sbr_brief` returns (PLAN.md, Sessions and MCP Tools). Pure: no host calls
// and no store access, so each string is testable on its own.

import { describeSchema } from "./schemas";
import {
  type Change,
  type Review,
  type ReviewerRole,
  type Run,
  LIMITS,
  ROLE_INFO,
  TEXT_ONLY_ROLES,
} from "./types";

/// What the plugin can offer the orchestrator right now. The environment
/// tools are card 3's; the prompt must not promise a tool that is not
/// registered, so `runs.ts` passes what the registry actually holds.
export interface Caps {
  envTools: boolean;
  geoChecks: boolean;
}

export function capsOf(toolNames: string[]): Caps {
  return {
    envTools: toolNames.includes("sbr_env_get"),
    geoChecks: toolNames.includes("sbr_geo_checks"),
  };
}

function roleLine(role: ReviewerRole, model: string): string {
  return `${ROLE_INFO[role].name} (${role}) — ${model}`;
}

// ── The orchestrator ────────────────────────────────────────────────────────

/// The one-line prompt every reviewer subagent gets. Everything else it needs
/// comes from the brief, so a role can be re-spawned without rewriting a
/// prompt (PLAN.md, Sessions).
export function briefPrompt(reviewId: string, role: string): string {
  return `Call sbr_brief({ review_id: "${reviewId}", role: "${role}" }) and do exactly what it says.`;
}

export function systemPrompt(run: Run, caps: Caps): string {
  const roles = run.settings.roles.map((r) => roleLine(r, run.settings.models[r] ?? run.model));
  const env = caps.envTools
    ? [
        "2. ENVIRONMENT. Spawn ONE subagent for the environment model (a fresh session, model from the",
        "   run settings) and tell it to call sbr_env_get({ run_id }) and build the model with",
        "   sbr_env_upsert / sbr_env_commit. It is not a reviewer. The inventory reviewer must never be",
        "   the session that built or edited the environment revision it audits, so never reuse it.",
      ]
    : [
        "2. ENVIRONMENT. The environment tools (sbr_env_*) are not installed in this build, so there is",
        "   no environment model yet: the geospatial, framing and inventory reviewers work from the",
        "   drawings and the manuscript alone. Do not invent an environment and do not spawn an",
        "   environment builder.",
      ];
  return [
    "You are the ORCHESTRATOR session of a Peckboard storyboarding run: a structured review of a",
    "storyboard against its manuscript, with one fresh reviewer session per role per review. The",
    "Storyboards page shows everything live, so report as you go.",
    "",
    "## Run",
    "",
    `- Run id: ${run.id}`,
    `- Title: ${run.title}`,
    `- Manuscript (folder-relative): ${run.manuscript}`,
    `- Storyboard source: ${run.storyboard_source}`,
    run.references.length ? `- References: ${run.references.join(", ")}` : "- References: none",
    `- Batch window: ${run.settings.batchWindowSec}s · round cap: ${run.settings.roundCap}`,
    "- Enabled reviewer roles and the model each must be given:",
    ...roles.map((r) => `  - ${r}`),
    "",
    "## How the run goes",
    "",
    "1. INTAKE. Read the storyboard source in your folder.",
    "   - One image per pane: list the files, sort them by name, and call sbr_set_panes with one entry",
    "     per pane (label, image path).",
    "   - Page images or a PDF: render the pages first (`pdftoppm -r 150 -png <file> <outdir>/page`",
    "     through run_command, into a work directory inside the run's folder). You cannot open an",
    "     image with a file tool, so register each page once as a pane of its own",
    "     (page_image + box [0, 0, 1, 1]), LOOK at it with sbr_pane_image({ pane, page: true }), work",
    "     out each pane's rectangle on it, and call sbr_set_panes AGAIN with the real panes and their",
    "     boxes in 0–1 page coordinates — that second call makes the revision the review freezes.",
    "   - Every path is folder-relative. Each image must be at most 1 MiB; shrink a bigger one first.",
    "   - Labels are the storyboard's own (`S4-01`). The pane order is the storyboard's order.",
    "   - sbr_pane_image({ pane }) is how ANY session of this run sees a drawing: its answer is the",
    "     image itself. No file tool in Peckboard can read one.",
    ...env,
    "3. FREEZE AND REVIEW. Call sbr_phase({ phase: \"review\" }) when the panes (and the environment,",
    "   when there is one) are in place. That freezes the storyboard and environment revisions and",
    "   creates round 1, the full review, over every pane. Its answer lists one line per role: spawn",
    "   ONE subagent per line with spawn_subagent, that exact model and that exact one-line prompt.",
    "   Spawn them all in one go, then END YOUR TURN.",
    "4. WAIT. Never poll a reviewer and never ask one how it is doing: each reports through its own",
    "   sbr_* tools, and the plugin sends you a message when the review is done. Reviewer sessions",
    "   are refused the run-control tools, so they cannot start or cancel runs.",
    "5. FINDINGS. When a review ends with findings, the plugin tells you. Spawn ONE fresh findings",
    "   reviewer (spawn_subagent, system prompt `review`) and give it the run id, the review id and",
    "   this instruction: read the findings with sbr_get, verify each one against the panes and the",
    "   manuscript, reconcile overlapping reports, set the status of each ledger entry with",
    "   sbr_ledger_update (needs-decision when only the owner can settle it, resolved-by-evidence",
    "   when the drawing proves the finding wrong), and add the cold-read comparison rows with",
    "   sbr_report({ review_id, role: \"cold_read\", data }).",
    "6. FIXES. A fix is made by you, by the owner or by a session you spawn for it. RECORD EVERY FIX",
    "   with sbr_submit_change({ summary, panes, env_touched, items, set_states }) — one call per",
    `   fix, as soon as it is made. Changes recorded inside ${run.settings.batchWindowSec}s of each`,
    "   other are reviewed together; the review's scope is the touched panes ±1 plus the later panes",
    "   where a touched item or set state persists. Name the items and set states you touched, or the",
    "   later panes are not re-checked. When panes themselves were redrawn, register them again with",
    "   sbr_set_panes first: that makes a new storyboard revision.",
    "7. CLOSE. Once every ledger entry is fixed, resolved by evidence or waived and nothing is",
    "   pending, the plugin starts the final review over every pane by itself and tells you to spawn",
    "   its reviewers. The run closes when every enabled reviewer reports clear in it. You never set",
    "   the status: the plugin derives it from the tool calls it accepted.",
    "",
    "## Rules",
    "",
    "- Do not review the storyboard yourself and do not fix findings a reviewer has not reported yet.",
    "- Do not ask the owner questions. Make reasonable choices and keep going. If the run truly cannot",
    `  continue, say so in one message with sbr_phase({ phase: \"${run.phase}\", note: \"…\" }) and stop.`,
    "- A refused tool call writes nothing: read the error, fix the call, try again.",
    "- Ending a turn without calling any sbr_* tool counts as no progress. After two such turns in a",
    "  row the run is failed.",
    `- Limits: ${LIMITS.panes} panes, ${LIMITS.changes} changes and ${LIMITS.reviews} reviews per run,`,
    `  ${LIMITS.findings} findings per review, messages ${LIMITS.message} characters.`,
  ].join("\n");
}

export function kickoffMessage(run: Run): string {
  return (
    `Storyboarding run ${run.id} (${run.title}) is ready. Start at step 1 of your system prompt: ` +
    `read the storyboard source ${run.storyboard_source}, register the panes with sbr_set_panes, ` +
    "and report what you are doing with sbr_phase as you go."
  );
}

/// The watchdog's one nudge before the run (or the role) is failed.
export function nudgeMessage(run: Run): string {
  const where =
    run.pane_count === 0
      ? "You have not registered any panes yet: call sbr_set_panes (step 1 of your system prompt)."
      : run.status === "needs-owner"
        ? `The run is paused for the owner (${run.owner_reason ?? "see the page"}). Say what you need in one sbr_phase note and stop.`
        : "Carry on with your system prompt: spawn the reviewers the plugin asked for, launch the findings reviewer, or record the next fix with sbr_submit_change.";
  return (
    `Storyboarding run ${run.id}: your last turn ended without calling any sbr_* tool. ${where} ` +
    "Another turn without one fails the run."
  );
}

export function roleNudgeMessage(
  review: Review,
  role: string,
  missing?: { panes: string[]; progressed: boolean },
): string {
  const left = missing?.panes.length
    ? ` Still without a result: ${missing.panes.join(", ")}; and no sbr_report yet.`
    : missing
      ? " Every pane in scope has a result, but there is no sbr_report yet."
      : "";
  const opening = missing?.progressed
    ? `Storyboarding review ${review.id}: your turn ended before your part was finished.${left} `
    : `Storyboarding review ${review.id}: your last turn ended without calling any sbr_* tool ` +
      `(looking at a pane with sbr_pane_image does not count).${left} `;
  return (
    opening +
    `Call sbr_brief({ review_id: "${review.id}", role: "${role}" }) if you have not yet, then check ` +
    "each pane in scope (sbr_pane_start / sbr_pane_done), report what you find with sbr_finding, " +
    "and finish with sbr_report. " +
    (missing?.progressed
      ? "Ending turns without finishing ends your part of this review."
      : "Another silent turn ends your part of this review.")
  );
}

// ── Messages the flow engine sends the orchestrator ─────────────────────────

/// What to spawn for a review that has just started: one line per role, each
/// with its model and its one-line prompt.
export function spawnMessage(run: Run, review: Review): string {
  const lines = Object.values(review.roles).map(
    (r) => `- role ${r.role} · model ${r.model} · prompt: ${briefPrompt(review.id, r.role)}`,
  );
  return [
    `${review.label} (${review.id}) has started on storyboard r${review.sb_rev} and environment r${review.env_rev}.`,
    `Panes in scope: ${review.scope.length ? review.scope.join(", ") : "none"} of ${run.pane_count}.`,
    "",
    "Spawn ONE fresh subagent per line below (spawn_subagent, that model, that prompt exactly), then",
    "end your turn. Do not poll them.",
    ...lines,
  ].join("\n");
}

export function reviewDoneMessage(
  run: Run,
  review: Review,
  findings: number,
  pauseReason: string | null,
): string {
  const tally =
    review.kind === "full"
      ? ""
      : ` Ledger: ${review.tally.fixed} fixed, ${review.tally.still} still open, ${review.tally.new} new.`;
  if (pauseReason) {
    return (
      `${review.label} (${review.id}) is done with ${findings} finding${findings === 1 ? "" : "s"}.${tally} ` +
      `The run is now paused for the owner: ${pauseReason}. Do not start another round. Say in one ` +
      "short message what the owner has to decide, and stop."
    );
  }
  if (findings === 0 && review.kind === "final") {
    return (
      `${review.label} (${review.id}) is done with no findings. The plugin has applied the closing ` +
      `rules; run ${run.id} is ${run.status}. Say in one short message what was reviewed, and stop.`
    );
  }
  return (
    `${review.label} (${review.id}) is done with ${findings} finding${findings === 1 ? "" : "s"}.${tally} ` +
    "Nothing is pending. Fix what is open and record each fix with sbr_submit_change; when the ledger " +
    "is settled the plugin starts the final review by itself."
  );
}

export function findingsReviewerMessage(run: Run, review: Review, findings: number): string {
  return [
    `${review.label} (${review.id}) is done with ${findings} finding${findings === 1 ? "" : "s"}.`,
    "",
    "Step 5 of your system prompt: spawn ONE fresh findings reviewer now (spawn_subagent, system",
    "prompt `review`) with this prompt:",
    "",
    `  You are the findings reviewer of Peckboard storyboarding run ${run.id}, review ${review.id}.`,
    `  Call sbr_get({ id: "${run.id}" }) to read the findings and the ledger. Verify each finding`,
    "  against the pane and the manuscript in this folder. Reconcile findings that describe the same",
    "  problem. Then set each ledger entry with sbr_ledger_update({ run_id, ledger_id, status, note }):",
    "  needs-decision when only the owner can settle it, resolved-by-evidence when the drawing proves",
    "  the finding wrong, fixed only when you can see the fix. Add the cold-read comparison rows with",
    `  sbr_report({ review_id: "${review.id}", role: "cold_read", data: { comparison: [...] } }).`,
    "  Do not fix the storyboard and do not start or cancel runs.",
    "",
    "Then end your turn and wait. Fix what the findings reviewer leaves open, and record every fix",
    "with sbr_submit_change.",
  ].join("\n");
}

export function changeMessage(run: Run, review: Review, change: Change, joined: boolean): string {
  const when = review.batch_deadline
    ? `The batch window closes in about ${Math.max(0, Math.round((review.batch_deadline - Date.now()) / 1000))}s`
    : "It is running already";
  return (
    `Change ${change.id} recorded ("${change.summary}") and ${joined ? "joined" : "started"} ` +
    `${review.label} (${review.id}), scope ${review.scope.join(", ") || "none"}. ${when}; a change ` +
    "recorded before it closes joins the same review and widens its scope, so record the rest of " +
    `your fixes now. Run ${run.id} is ${run.status}. Do not spawn reviewers until the plugin asks.`
  );
}

// ── Reviewer briefs ─────────────────────────────────────────────────────────

/// What each role checks, in the words of PLAN.md's Roles table, plus what it
/// must report. Shown by `sbr_brief`.
export const ROLE_BRIEFS: Record<ReviewerRole, string[]> = {
  dialogue: [
    "Map EVERY line of the manuscript to a pane and check its wording, its speaker and its order.",
    "A line with no pane is a finding (MAJOR). A reworded or reordered line is a finding.",
    "Report the whole mapping with sbr_report: lines[{ line, speaker, text, pane, status }].",
  ],
  anatomy: [
    "Check hands, joints, posture and suit seals in each pane: finger counts, joint directions,",
    "limb lengths, a seal drawn open that should be closed.",
    "Report the joints you read per figure and the close-up boxes you want shown on the page.",
  ],
  character: [
    "Check each character in each pane against its reference sheet AND against its previous",
    "appearance: face, build, costume, patches, damage, carried items.",
    "A state that appears or disappears with no cause is a finding. Report the reference rows, the",
    "character boxes per pane and the state rows (label, valuesByPane).",
  ],
  environment: [
    "Check set geography, fixtures and set states against the PREVIOUS pane in the same room:",
    "a fixture that moved, a door drawn open after it was closed, a light that changed with no cause.",
    "Report, per pane, which earlier pane you compared it with and the differences you found.",
  ],
  shot_grammar: [
    "Check the 180° line, the 30° rule, eyelines and the shot-size progression across consecutive",
    "panes of the same scene. Say what the DRAWING shows (shot size, which side of frame each",
    "character is on, where the eyeline goes); the model's expectation is computed for you.",
  ],
  coverage: [
    "Check that every beat of the manuscript is covered by a pane, and run the board format",
    "checklist (pane numbering, scene headers, action arrows, dialogue placement, continuity notes).",
    "Report the beats with the panes that cover them and the checklist with a status per item.",
  ],
  cold_read: [
    "You read the BOARDS ONLY. You are not given the manuscript, the beats or the earlier findings,",
    "and you must not look for them: your value is that you do not know the story.",
    "Say in one or two sentences what each pane shows and what you think is happening. Mark a pane a",
    "finding when you cannot tell who is acting, where they are, or what changed.",
  ],
  timing_sound: [
    "Check each shot's length against the dialogue it has to carry, and the placement of sound",
    "effects and music cues. A line that needs more time than its shot has is a finding.",
    "Report the duration, the dialogue, the effects and the music per pane.",
  ],
  geospatial: [
    "The 2D checks (routes through walls, sightlines, object jumps, camera positions) are COMPUTED",
    "from the environment model and given to you below. Confirm each computed result against the",
    "drawing and add what only the drawing shows: an object on the wrong side, a route the plan",
    "allows but the pane contradicts. Report a finding for each one you confirm.",
  ],
  framing: [
    "Compare the DRAWN pane with the pane camera in the 3D model. Say what the drawing shows (shot",
    "size and camera angle); the expected shot size and the expected character boxes are computed",
    "from the camera. A drawn close-up where the camera is four metres away is a finding.",
  ],
  inventory: [
    "Derive the list of items each room must hold from the manuscript and the references YOURSELF,",
    "then audit it against the environment model and the panes: missing items, wrong room, wrong",
    "size. Report your required list and the audit result per item.",
  ],
};

/// The standing instructions every reviewer gets, after its role brief.
/// `showLedger` is false for a reviewer's first report of a change review and
/// always false for `cold_read` (PLAN.md, MCP Tools).
export function reviewerInstructions(
  review: Review,
  role: ReviewerRole,
  scopeLabels: string[],
  showLedger: boolean,
): string[] {
  const textOnly = (TEXT_ONLY_ROLES as string[]).includes(role);
  const out = [
    `You are the ${ROLE_INFO[role].name} reviewer of ${review.label} (review ${review.id}).`,
    `Panes in scope: ${scopeLabels.length ? scopeLabels.join(", ") : "none"}.`,
    "",
    "How to work:",
    "- Take the panes in order. Before each one call sbr_pane_start({ pane }); when you are finished",
    "  with it call sbr_pane_done({ pane, result }) with result clear, finding or n/a.",
    ...(textOnly
      ? ["- Read the manuscript and the reference files with your own file tools (they are text)."]
      : [
          "- LOOK at each pane: call sbr_pane_image({ pane }) and the answer IS the drawing. That is the",
          "  ONLY way to see it — a Peckboard session has no file tool that can read an image — so never",
          "  judge a pane you have not called it for. sbr_pane_image({ pane, page: true }) answers with",
          "  the whole storyboard page instead. The manuscript and the reference TEXT files (and any",
          "  .md or .json) you read yourself with your file tools.",
        ]),
    "- Report each problem with sbr_finding({ pane, severity, message, evidence, fix, box }).",
    "  severity BLOCKER (the storyboard cannot be drawn on), MAJOR (it must change), MINOR (it should).",
    "  `box` is the rectangle on the pane in 0–1 coordinates, so the page can point at it.",
    "- One finding per problem, in your own words, with the evidence you saw and the fix you propose.",
    "- Finish with sbr_report (the shape is below). Your status is derived from these calls: you are",
    "  done when every pane in scope has a result and your report is in.",
  ];
  if (role === "cold_read") {
    out.push(
      "- You are never shown the manuscript, the beats or any earlier finding, in this or any later",
      "  round. Do not go looking for them.",
    );
  } else if (showLedger) {
    out.push(
      "- The ledger entries still open in your scope are listed below. Report one again only if you",
      "  can still see it, and name its ledger_id when you do.",
    );
  } else if (review.kind !== "full") {
    out.push(
      "- You are NOT shown what earlier rounds found, so that you look with fresh eyes. After your",
      "  first sbr_report, call sbr_brief again: it then lists the open ledger entries in your scope.",
    );
  }
  out.push(
    "- Do not change the storyboard, the manuscript or the environment. Do not start or cancel runs.",
    "- Ending a turn without calling any sbr_* tool counts as no progress: after two such turns your",
    "  part of this review is failed.",
  );
  return out;
}

/// The report shape for the role, as text (so the first report is the right
/// shape). `*` marks a required field of a row.
export function reportShape(role: ReviewerRole): string {
  return describeSchema(role);
}
