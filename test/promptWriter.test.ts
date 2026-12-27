// Write-mode orchestrator prompt and the artist prompts (docs/WRITER.md).

import { fixDeskPrompt } from "../src/fixdesk";
import { sfwOnly } from "../src/types";
import { describe, expect, it } from "vitest";
import {
  artistNudgeMessage,
  artistPaneBrief,
  artistPrompt,
  artistRedrawBrief,
  capsOf,
  kickoffMessage,
  nudgeMessage,
  systemPrompt,
} from "../src/prompt";
import type { Run, ShotPane } from "../src/types";

function writeRun(extra: Record<string, unknown> = {}): Run {
  return {
    id: "run-w",
    folder_id: "f1",
    title: "Chapter 1",
    manuscript: "",
    references: ["refs/mara.png"],
    storyboard_source: "",
    sb_rev: 0,
    env_rev: 0,
    status: "intake",
    phase: "ingest",
    settings: { autonomous: false, batchWindowSec: 60, roundCap: 3, roles: ["dialogue"], models: { dialogue: "claude:x" } },
    model: "claude:x",
    session_id: "s1",
    review_ids: [],
    pane_count: 0,
    open_findings: 0,
    now: "",
    error: null,
    started_by: "user:u1",
    created_at: "2026-12-14T00:00:00Z",
    updated_at: "2026-12-14T00:00:00Z",
    mode: "write",
    source: { kind: "file", path: "book/ch1.pdf" },
    artist_model: "codex:gpt-image",
    manuscript_rev: 0,
    shot_plan_rev: 0,
    drawn: 0,
    ...extra,
  } as Run;
}

const PANE: ShotPane = {
  id: "S1-02",
  beat: "Mara opens the hatch",
  manuscript_span: { start: 10, end: 80 },
  shot: "MS",
  camera_id: "CAM-S1-02",
  room_id: "AIRLOCK",
  cast: ["MARA"],
  props: ["HATCH"],
  dialogue: [{ speaker: "MARA", line: "Here goes." }],
  action: "She spins the wheel.",
  prompt: "Medium shot, Mara at the hatch wheel, screen left, harsh top light.",
};

describe("write-mode orchestrator", () => {
  const caps = capsOf(["sbr_env_get"]);

  it("walks ingest, shot plan, environment, draw, redraw", () => {
    const p = systemPrompt(writeRun(), caps);
    for (const tool of [
      "sbr_manuscript_set",
      "sbr_shot_plan_set",
      "sbr_env_get",
      "sbr_env_upsert",
      "sbr_env_commit",
      "sbr_draw_start",
      "sbr_redraw",
    ]) {
      expect(p).toContain(tool);
    }
    // The orchestrator orchestrates: the prompt never hands it the ledger,
    // a fix accept, a report amend or a free-form redraw.
    for (const power of ["sbr_ledger_update", "sbr_fix_accept", "pane_ids, notes"]) {
      expect(p).not.toContain(power);
    }
    expect(p).toContain("sbr_redraw({ run_id, ledger_ids })");
    expect(p).toContain("You orchestrate; you never decide.");
    expect(p).toContain(".storyboards/run-w/manuscript.md");
    expect(p).toContain("pdftotext -layout book/ch1.pdf");
    expect(p).toContain("180° rule");
    expect(p).toContain("establishing shot");
    expect(p).toContain("5. FINDINGS.");
    expect(p).toContain("codex:gpt-image");
  });

  it("ingests each source kind", () => {
    expect(systemPrompt(writeRun({ source: { kind: "url", url: "https://x.test/c1" } }), caps)).toContain(
      'parse_web({ url: "https://x.test/c1" })',
    );
    expect(systemPrompt(writeRun({ source: { kind: "file", path: "c1.docx" } }), caps)).toContain(
      "pandoc c1.docx -t gfm",
    );
    expect(systemPrompt(writeRun({ source: { kind: "file", path: "c1.md" } }), caps)).toContain("copy it as it is");
  });

  it("kickoff and nudge follow the write steps", () => {
    expect(kickoffMessage(writeRun())).toContain("sbr_manuscript_set");
    expect(nudgeMessage(writeRun())).toContain("sbr_manuscript_set");
    expect(nudgeMessage(writeRun({ manuscript_rev: 1 }))).toContain("sbr_shot_plan_set");
    expect(nudgeMessage(writeRun({ manuscript_rev: 1, shot_plan_rev: 1 }))).toContain("sbr_env_commit");
    expect(nudgeMessage(writeRun({ manuscript_rev: 1, shot_plan_rev: 1, env_rev: 1 }))).toContain("sbr_draw_start");
  });
});

describe("artist prompts", () => {
  const run = writeRun();

  it("system prompt sets style, references and the two-turn routine", () => {
    const p = artistPrompt(run);
    expect(p).toContain("refs/mara.png");
    expect(p).toContain("greyscale");
    expect(p).toContain("16:9");
    expect(p).toContain("No speech balloons, captions");
    expect(p).toContain("ONE image");
    expect(p).toContain("magick");
    expect(p).toContain("-resize 1600x1600> -quality 85");
    expect(p).toContain("sbr_pane_drawn");
  });

  it("plans and paints visible cover for a model that refuses nudity, and never words around a refusal", () => {
    const codex = writeRun({ artist_model: "codex:gpt-6.3-astra@cacc_1" });
    const grok = writeRun({ artist_model: "grok:grok-5" });
    expect([sfwOnly("codex:x"), sfwOnly("openai-compat:x"), sfwOnly("grok:grok-5"), sfwOnly(null)]).toEqual([true, true, false, false]);
    expect(artistPrompt(codex)).toContain("- COVER: your image model refuses nudity");
    expect(artistPrompt(grok)).not.toContain("COVER");
    for (const r of [codex, grok]) {
      expect(artistPrompt(r)).toContain("Never draw a sexual scene");
      expect(artistPrompt(r)).toContain("never just reword it to get it through");
      expect(fixDeskPrompt(r)).toContain("Never draw a sexual scene");
    }
    expect(fixDeskPrompt(codex)).toContain("- COVER:");
    // The fix desk goes by its own model.
    expect(fixDeskPrompt(writeRun({ artist_model: "grok:grok-5", settings: { ...grok.settings, fix_model: "codex:x" } }))).toContain("- COVER:");
    const caps = { batchWindowSec: 60, roundCap: 3, envTools: true } as any;
    // Told once to who plans the shots and once to who builds the looks.
    expect(systemPrompt(codex, caps).split("- COVER: the model that draws").length).toBe(3);
    expect(systemPrompt(grok, caps)).not.toContain("COVER");
  });

  it("pane brief carries the row, continuity and the output path", () => {
    const b = artistPaneBrief(run, PANE, 1, 12, "S1-01", "camera 3 m east of Mara");
    expect(b).toContain("Pane 2 of 12: S1-02");
    expect(b).toContain("Mara opens the hatch");
    expect(b).toContain(".storyboards/run-w/panes/S1-01.jpg");
    expect(b).toContain(".storyboards/run-w/panes/S1-02.jpg");
    expect(b).toContain('pane_id: "S1-02"');
    expect(b).toContain("camera 3 m east of Mara");
    expect(artistPaneBrief(run, PANE, 0, 1, null)).toContain("first pane");
  });

  it("redraw brief lists each pane and the notes", () => {
    const b = artistRedrawBrief(run, [PANE, { ...PANE, id: "S1-03" }], "SB-F003: hatch wheel on the wrong side");
    expect(b).toContain("Redraw 2 panes: S1-02, S1-03");
    expect(b).toContain("SB-F003");
    expect(b).toContain('pane_id: "S1-03"');
  });

  it("nudge names the pane and sbr_pane_drawn", () => {
    expect(artistNudgeMessage(run, "S1-02")).toContain('pane_id: "S1-02"');
  });

  it("never sends the artist to 'the newest file' alone: the reported name first, then a checked newest", () => {
    for (const text of [artistPrompt(run), artistPaneBrief(run, PANE, 0, 1, null), artistNudgeMessage(run, "S1-02")]) {
      expect(text).toContain("whose name your image tool reported");
      expect(text).toContain("created after");
      expect(text).toContain("LOOK at it first");
      expect(text).not.toContain("<image> is\n  the newest file");
    }
  });

  it("states the watchdog's real limit: the image turn is the first silent end, the third pauses", () => {
    const p = artistPrompt(run);
    expect(p).not.toContain("two in a row");
    expect(p).toContain("counts as the first silent turn");
    expect(p).toContain("THIRD turn in a row");
    expect(p).toContain("paused for the owner");
    const n = artistNudgeMessage(run, "S1-02");
    expect(n).not.toContain("Another silent turn fails the run");
    expect(n).toContain("the third turn in a row");
    expect(n).toContain("paused for the owner");
  });
});
