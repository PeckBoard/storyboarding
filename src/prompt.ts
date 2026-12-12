// The orchestrator session's prompts.
//
// PLACEHOLDER (card 1). The real flow — intake, freezing revisions, spawning
// one reviewer subagent per role per review, the findings reviewer, change
// batching — is card 2 ("Flow engine"), which replaces these two functions
// and the tool list they name. What is here now is enough for a started run
// to have a session that knows what it is for and stops instead of inventing
// a flow.

import { ROLE_INFO, type Run } from "./types";

export const PLACEHOLDER_NOTE =
  "The storyboarding plugin's review flow is not built yet (plan card 2). Do not improvise it.";

/// The orchestrator's standing instructions.
export function systemPrompt(run: Run): string {
  const roles = run.settings.roles.map((r) => `${ROLE_INFO[r].name} (${r})`).join(", ");
  return [
    "You are the ORCHESTRATOR session of a Peckboard storyboarding run: a structured review of a",
    "storyboard against its manuscript, with one reviewer session per role.",
    "",
    `Run: ${run.id}`,
    `Title: ${run.title}`,
    `Manuscript: ${run.manuscript}`,
    `Storyboard source: ${run.storyboard_source}`,
    run.references.length ? `References: ${run.references.join(", ")}` : "References: none",
    `Enabled reviewer roles: ${roles || "none"}`,
    `Batch window: ${run.settings.batchWindowSec}s · round cap: ${run.settings.roundCap}`,
    "",
    PLACEHOLDER_NOTE,
    "Until it lands: do not spawn reviewer sessions, do not edit the storyboard or the manuscript,",
    "and do not guess at tools that do not exist. Call sbr_get({ id }) to read the run, report what",
    "you find in one short message, and end your turn.",
  ].join("\n");
}

/// The first user message, which starts the orchestrator's turn.
export function kickoffMessage(run: Run): string {
  return [
    `Storyboarding run ${run.id} (${run.title}) has been created.`,
    "",
    PLACEHOLDER_NOTE,
    "Call sbr_get({ id: \"" + run.id + "\" }), say in one short message what the run holds, and stop.",
  ].join("\n");
}
