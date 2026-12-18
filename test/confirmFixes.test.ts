// Fixes from the write-mode confirmation run (docs/WRITER.md): the converter
// probe, the in-world-text rule, room and camera from the environment model,
// the findings reviewer's registration and the orchestrator's give-up.

import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { paneRoomCamera, placeShotPlan } from "../src/env";
import {
  CONVERTER_PROBE,
  artistPrompt,
  capsOf,
  convertCommands,
  systemPrompt,
  writeModeReviewerLines,
} from "../src/prompt";
import { getLedger, getSessionIndex } from "../src/store";
import { type EnvModel, type Run, type ShotPane, emptyEnv } from "../src/types";
import { ORC, err, lastSent, ok, reviewRole, run, seedReviewing } from "./seed";

const CAPS = capsOf(["sbr_env_get", "sbr_geo_checks"]);

function writeRun(extra: Record<string, unknown> = {}): Run {
  return {
    id: "run-w",
    folder_id: "f1",
    title: "Chapter 1",
    manuscript: "",
    references: [],
    storyboard_source: "",
    sb_rev: 0,
    env_rev: 0,
    status: "intake",
    phase: "ingest",
    settings: { batchWindowSec: 60, roundCap: 3, roles: ["dialogue"], models: { dialogue: "claude:x" } },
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
    source: { kind: "file", path: "book/ch1.docx" },
    artist_model: "codex:gpt-image",
    manuscript_rev: 0,
    shot_plan_rev: 0,
    drawn: 0,
    ...extra,
  } as Run;
}

function ended(sid: string): any {
  return JSON.parse(dispatch("session.agent.ended", { session_id: sid, outcome: "completed" })).payload;
}

// ── 1. The converter probe ──────────────────────────────────────────────────

describe("the converter probe", () => {
  it("works in POSIX sh: exits 0 and prints only converters, whichever are missing", () => {
    expect(CONVERTER_PROBE).toBe(`sh -c 'for t in magick convert ffmpeg; do command -v "$t"; done; true'`);
    // The old `command -v magick convert ffmpeg` exits 127 in dash at the
    // first miss; this one must succeed on any machine.
    const out = execSync(CONVERTER_PROBE, { encoding: "utf8", shell: "/bin/sh" });
    for (const line of out.split("\n").filter(Boolean)) {
      expect(line).toMatch(/(magick|convert|ffmpeg)$/);
    }
  });

  it("the orchestrator is told to pass the FIRST tool found", () => {
    const p = systemPrompt(writeRun(), CAPS);
    expect(p).toContain(CONVERTER_PROBE);
    expect(p).toContain("the FIRST line's last path part");
    expect(p).not.toContain("command -v magick convert ffmpeg");
  });

  it("a probed converter is the only one the artist is given; no probe gives the fallback list", () => {
    expect(convertCommands(writeRun({ converter: "convert" }), "i", "o")).toEqual([
      "convert i -resize 1600x1600> -quality 85 o",
    ]);
    expect(convertCommands(writeRun({ converter: null }), "i", "o").map((c) => c.split(" ")[0])).toEqual([
      "magick",
      "convert",
      "ffmpeg",
    ]);
    const probed = artistPrompt(writeRun({ converter: "magick" }));
    expect(probed).not.toContain("If that converter is missing");
    expect(probed).not.toContain("ffmpeg -y");
    expect(artistPrompt(writeRun())).toContain("If that converter is missing, try in this order");
  });
});

// ── 2. In-world text, labels and colour ─────────────────────────────────────

describe("text and colour rules", () => {
  it("the shot-plan rule asks for in-world text, spelled out, and no balloons or labels", () => {
    const p = systemPrompt(writeRun(), CAPS);
    expect(p).not.toContain("no text in the image");
    expect(p).toContain("no speech balloons, captions, pane labels or header bands");
    expect(p).toContain("DO\n   include the in-world text the story or the style notes require");
    expect(p).toContain("chest patch reads 'M'");
  });

  it("ingests once (the duplicate ingest lines are gone)", () => {
    const p = systemPrompt(writeRun(), CAPS);
    expect(p.split("The source is a document").length - 1).toBe(1);
  });

  it("the artist draws in-world text but no pane labels or header bands, and follows colour style notes", () => {
    const a = artistPrompt(writeRun());
    expect(a).toContain("pane labels, header bands");
    expect(a).toContain("the plugin shows each pane's\n  label and header itself");
    expect(a).toContain("DO draw the\n  in-world text");
    expect(a).toContain("unless the\n  style notes in the references ask for colour");
  });

  it("write-mode reviewers are told plugin-rendered labels and header bands are not findings", () => {
    const lines = writeModeReviewerLines("character").join("\n");
    expect(lines).toContain("Pane labels, pane numbers and header bands are rendered by the plugin");
    expect(lines).toContain("is NOT a finding");
  });
});

// ── 3. Room and camera from the environment model ───────────────────────────

function model(extra: Partial<EnvModel> = {}): EnvModel {
  return {
    ...emptyEnv("r", 1, "2026-12-14T00:00:00Z"),
    committed: true,
    rooms: [
      { id: "LOCK", name: "Airlock", x: 0, y: 0, w: 4, h: 4, level: 0 },
      { id: "HALL", name: "Corridor", x: 4, y: 0, w: 6, h: 2, level: 0 },
    ],
    ...extra,
  };
}

const ROW: Pick<ShotPane, "room_id" | "camera_id" | "cast"> = { room_id: null, camera_id: null, cast: ["MARA"] };

describe("paneRoomCamera", () => {
  it("names the pane's camera and the room it stands in", () => {
    const m = model({ cameras: { "2": { x: 5, y: 1, z: 1.6, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.78 } } });
    expect(paneRoomCamera(m, 2, ROW)).toEqual({ camera_id: "cam 2", room_id: "HALL" });
  });

  it("falls back to the room of the pane's cast positions", () => {
    const m = model({ positions: { "0": { ILO: { x: 5, y: 1, facingDeg: 0 }, MARA: { x: 1, y: 1, facingDeg: 0 } } } });
    // The row's own cast first: MARA stands in the airlock.
    expect(paneRoomCamera(m, 0, ROW)).toEqual({ camera_id: null, room_id: "LOCK" });
  });

  it("keeps the row's own ids and leaves both null without a model", () => {
    const m = model({ cameras: { "0": { x: 5, y: 1, z: 1.6, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.78 } } });
    expect(paneRoomCamera(m, 0, { ...ROW, room_id: "BRIDGE", camera_id: "C1" })).toEqual({
      room_id: "BRIDGE",
      camera_id: "C1",
    });
    expect(paneRoomCamera(null, 0, ROW)).toEqual({ room_id: null, camera_id: null });
  });

  it("placeShotPlan fills every row by its index without touching the input", () => {
    const m = model({ cameras: { "1": { x: 1, y: 1, z: 1.6, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.78 } } });
    const plan = [{ id: "A", ...ROW }, { id: "B", ...ROW }] as ShotPane[];
    const placed = placeShotPlan(m, plan);
    expect(placed.map((p) => [p.room_id, p.camera_id])).toEqual([
      [null, null],
      ["LOCK", "cam 1"],
    ]);
    expect(plan[1].room_id).toBeNull();
  });
});

// ── 4. The findings reviewer and the orchestrator's give-up ─────────────────

/// A review-mode run whose round 1 finished with one finding.
function seedFindings() {
  const seeded = seedReviewing({ roles: ["dialogue"] });
  reviewRole(seeded.reviewId, "dialogue", { findings: { 1: { message: "MARA's line is missing" } } });
  expect(run(seeded.runId).phase).toBe("findings");
  return seeded;
}

function firstLedgerId(runId: string): string {
  return Object.values(getLedger(runId).entries)[0].id;
}
const FR = { sessionId: "fr-1" };

describe("the findings reviewer registers through sbr_brief", () => {
  it("the orchestrator is told to have it call sbr_brief first", () => {
    const { host, runId, reviewId } = seedFindings();
    const text = lastSent(host).text;
    expect(text).toContain(`sbr_brief({ review_id: "${reviewId}", role: "findings_reviewer" })`);
    expect(text).toContain(`findings reviewer of Peckboard storyboarding run ${runId}`);
    expect(text).not.toContain("Call sbr_get");
  });

  it("can look at a pane right after its brief (the deadlock is gone), then set the ledger", () => {
    const { runId, reviewId } = seedFindings();
    // Before: unregistered, so a pane read is refused and says how to register.
    expect(err("sbr_pane_image", { pane: 1 }, FR)).toContain('role "findings_reviewer"');
    const brief = ok("sbr_brief", { review_id: reviewId, role: "findings_reviewer" }, FR);
    expect(brief.role).toBe("findings_reviewer");
    expect(brief.instructions).toContain("sbr_pane_image");
    expect(getSessionIndex("fr-1")).toMatchObject({ run_id: runId, review_id: null, role: "findings_reviewer" });
    expect(brief.ledger).toHaveLength(1);
    expect(brief.ledger[0]).toMatchObject({ pane: 1, role: "dialogue", message: "MARA's line is missing" });
    const ledgerId = brief.ledger[0].ledger_id;
    ok("sbr_ledger_update", { ledger_id: ledgerId, status: "needs-decision", note: "owner call" }, FR);
    // A second brief is fine; a run-control tool is not.
    ok("sbr_brief", { review_id: reviewId, role: "findings_reviewer" }, FR);
    expect(err("sbr_start", { folder_id: "f1" }, FR)).toContain("findings_reviewer");
  });

  it("another run session cannot become the findings reviewer", () => {
    const { reviewId } = seedFindings();
    expect(err("sbr_brief", { review_id: reviewId, role: "findings_reviewer" }, ORC)).toContain(
      "already the orchestrator",
    );
    expect(err("sbr_brief", { review_id: "nope", role: "findings_reviewer" }, FR)).toContain("not a storyboarding review");
  });
});

describe("the orchestrator's give-up", () => {
  it("a note-only turn while the run waits on it is nudged once, then pauses the run for the owner", () => {
    const { host, runId } = seedFindings();
    ended("s1"); // the turn that ended the review: progress
    ok("sbr_phase", { phase: "findings", note: "The findings reviewer cannot see panes; stopping." });
    expect(ended("s1")).toMatchObject({ nudged: true, stalled: true });
    expect(lastSent(host).session_id).toBe("s1");
    expect(run(runId).status).toBe("reviewing");
    ok("sbr_phase", { phase: "findings", note: "Still stuck." });
    expect(ended("s1")).toMatchObject({ stopped: true, paused: true });
    const r = run(runId);
    expect(r.status).toBe("needs-owner");
    expect(r.owner_reason).toContain("the orchestrator stopped with the run waiting on it: Still stuck.");
    expect(r.owner_pause).toMatchObject({ kind: "orchestrator_stopped", session_id: "s1", resume_status: "reviewing" });
    // Real progress picks the run back up.
    const ledgerId = firstLedgerId(runId);
    ok("sbr_ledger_update", { ledger_id: ledgerId, status: "needs-decision" });
    ended("s1");
    expect(run(runId).status).toBe("reviewing");
  });

  it("real progress between notes is not a give-up", () => {
    const { runId } = seedFindings();
    ended("s1");
    const ledgerId = firstLedgerId(runId);
    ok("sbr_ledger_update", { ledger_id: ledgerId, status: "needs-decision" });
    expect(ended("s1")).toMatchObject({ progress: true });
    expect(run(runId).stall_ends).toBe(0);
  });

  it("a findings reviewer that gives up wakes the orchestrator", () => {
    const { host, runId, reviewId } = seedFindings();
    ok("sbr_brief", { review_id: reviewId, role: "findings_reviewer" }, FR);
    ended("fr-1"); // the brief was progress
    expect(ended("fr-1")).toMatchObject({ nudged: true });
    expect(ended("fr-1")).toMatchObject({ given_up: true });
    const msg = lastSent(host);
    expect(msg.session_id).toBe("s1");
    expect(msg.text).toContain(`Storyboarding run ${runId}: the findings reviewer session stopped`);
    expect(getSessionIndex("fr-1")).toMatchObject({ role: "findings_reviewer" });
  });
});
