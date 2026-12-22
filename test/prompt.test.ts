// The orchestrator and artist prompts (src/prompt.ts). Review mode must stay
// byte-for-byte what it was before Writer Mode (docs/WRITER.md): the
// snapshots below were taken from the review-mode text before the write-mode
// branch existed.

import { describe, expect, it } from "vitest";
import { capsOf, kickoffMessage, nudgeMessage, systemPrompt } from "../src/prompt";
import type { Run } from "../src/types";

function baseRun(extra: Record<string, unknown> = {}): Run {
  return {
    id: "run-1",
    folder_id: "f1",
    title: "Chapter 4",
    manuscript: "ch4.md",
    references: ["refs/mara.png", "refs/beats.md"],
    storyboard_source: "boards/",
    sb_rev: 0,
    env_rev: 0,
    status: "intake",
    phase: "intake",
    settings: {
      autonomous: false,
      batchWindowSec: 60,
      roundCap: 3,
      roles: ["dialogue", "character"],
      models: { dialogue: "claude:claude-opus-5-5", character: "claude:claude-opus-5-5" },
    },
    model: "claude:claude-opus-5-5",
    session_id: "s1",
    review_ids: [],
    pane_count: 0,
    open_findings: 0,
    now: "",
    error: null,
    started_by: "user:u1",
    created_at: "2026-12-14T00:00:00Z",
    updated_at: "2026-12-14T00:00:00Z",
    ...extra,
  } as Run;
}

const ALL_CAPS = capsOf(["sbr_env_get", "sbr_geo_checks"]);
const NO_CAPS = capsOf([]);

describe("review mode prompts are unchanged", () => {
  it("system prompt with environment tools", () => {
    expect(systemPrompt(baseRun(), ALL_CAPS)).toMatchSnapshot();
  });
  it("system prompt without environment tools", () => {
    expect(systemPrompt(baseRun(), NO_CAPS)).toMatchSnapshot();
  });
  it("explicit mode review equals absent mode", () => {
    expect(systemPrompt(baseRun({ mode: "review" }), ALL_CAPS)).toBe(systemPrompt(baseRun(), ALL_CAPS));
    expect(kickoffMessage(baseRun({ mode: "review" }))).toBe(kickoffMessage(baseRun()));
  });
  it("kickoff and nudge", () => {
    expect(kickoffMessage(baseRun())).toMatchSnapshot();
    expect(nudgeMessage(baseRun())).toMatchSnapshot();
  });
});
