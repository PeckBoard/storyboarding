// Sequence Framing Checks: the shot-plan guard (sbr_shot_plan_set and a
// restage on sbr_redraw), the geometry engine's lens_contact / frontal_run /
// camera_inside, and the shot_grammar / framing sequence briefs in both modes.
// The failing cases come from a real write-mode run (ShipCore: 54 of 116
// panes tight, 12 of the opening 14, cameras ~15° off the facing or inside
// the character).

import { describe, expect, it } from "vitest";
import { tick } from "../src/flow";
import { capsOf, systemPrompt } from "../src/prompt";
import { shotPlanFramingProblems } from "../src/framing";
import { geoForRevision } from "../src/geo";
import { type GeoPane, runGeometry } from "../src/geometry";
import { getDrawing, getRun, getShotPlan, listChanges, putEnv, putReview, putRun } from "../src/store";
import { type EnvCamera, type EnvModel, emptyEnv } from "../src/types";
import { PNG_1X1, runHost, setHandlers } from "./fakeHost";
import { commitLooks } from "./looksSeed";
import { USER, err, expireBatchWindow, ok, review, reviews, run, seedReviewing } from "./seed";
import { seedEntry } from "./ledgerSeed";

const ARTIST = { sessionId: "s2" };
const CODEX = "codex:gpt-5.5";
const TEXT = "x".repeat(4000);

type Host = ReturnType<typeof runHost>;

function writeHost(): Host {
  const host = runHost({}, {}, {});
  const models = (host.handlers.peckboard_list_models as any)().models;
  host.handlers.peckboard_list_models = () => ({
    models: [...models, { id: CODEX, display_name: "GPT-5.5", provider: "codex", account_id: null, thinking: true, tier: 4 }],
  });
  setHandlers(host.handlers);
  return host;
}

function work(runId: string): string {
  return `.storyboards/${runId}`;
}

type Shot = [string, string, string?]; // id, shot, motivation

function rows(shots: Shot[]): Record<string, unknown>[] {
  return shots.map(([id, shot, motivation], i) => ({
    id,
    beat: `Beat of ${id}`,
    manuscript_span: { start: i * 10, end: i * 10 + 10 },
    shot,
    cast: ["mara"],
    action: `Action of ${id}`,
    prompt: `Draw ${id}`,
    ...(motivation ? { motivation } : {}),
  }));
}

/// A write run with its manuscript set, ready for sbr_shot_plan_set.
function readyWrite(roles = ["shot_grammar", "framing"]): { host: Host; runId: string } {
  const host = writeHost();
  const r = ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "ShipCore",
      mode: "write",
      source: { path: "chapters/ch1.docx" },
      artist_model: CODEX,
      settings: { roles, batchWindowSec: 60, roundCap: 3 },
    },
    USER,
  );
  const runId = r.run.id as string;
  host.texts[`${work(runId)}/manuscript.md`] = TEXT;
  ok("sbr_manuscript_set", { run_id: runId, path: `${work(runId)}/manuscript.md`, chars: TEXT.length });
  return { host, runId };
}

function png(tag: string): string {
  return Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.from(tag)]).toString("base64");
}

/// Planned, environment committed, drawn, round 1 running.
function drawnWrite(shots: Shot[]): { host: Host; runId: string; ids: string[] } {
  const { host, runId } = readyWrite();
  ok("sbr_shot_plan_set", { run_id: runId, panes: rows(shots) });
  const r = getRun(runId)!;
  r.env_rev = 1;
  putRun(r);
  putEnv({ ...emptyEnv(runId, 1, new Date().toISOString()), committed: true });
  commitLooks(runId);
  const ids = shots.map((s) => s[0]);
  for (const id of ids) host.files[`${work(runId)}/panes/${id}.png`] = png(id);
  ok("sbr_draw_start", { run_id: runId });
  for (const id of ids) ok("sbr_pane_drawn", { run_id: runId, pane_id: id, path: `${work(runId)}/panes/${id}.png` }, ARTIST);
  return { host, runId, ids };
}

/// The ShipCore plan: 116 panes, 54 unmotivated tight; the first 14 panes of
/// scene 1 hold 12 tight ones.
function shipCore(): Shot[] {
  const s1 = ["CU", "CU", "MS", "ECU", "MCU", "CU", "MS", "CU", "CU", "MCU", "ECU", "CU", "CU", "CU"];
  const out: Shot[] = s1.map((shot, i) => [`S1-${String(i + 1).padStart(2, "0")}`, shot]);
  for (let s = 2; s <= 18; s++) {
    const pattern = s <= 15 ? ["LS", "CU", "MS", "CU", "MS", "CU"] : ["LS", "MS", "MS", "MS", "MS", "MS"];
    pattern.forEach((shot, i) => out.push([`S${s}-${String(i + 1).padStart(2, "0")}`, shot]));
  }
  return out;
}

// ── The shot-plan guard ─────────────────────────────────────────────────────

describe("the shot-plan framing guard", () => {
  it("refuses the ShipCore plan, naming the rules and the panes", () => {
    const plan = shipCore();
    expect(plan.length).toBe(116);
    expect(plan.filter((p) => ["ECU", "CU", "MCU"].includes(p[1])).length).toBe(54);
    const { runId } = readyWrite();
    const e = err("sbr_shot_plan_set", { run_id: runId, panes: rows(plan) });
    expect(e).toContain("refused by the framing rules");
    expect(e).toContain("too many close-ups: 54 of 116 panes (47%)");
    expect(e).toContain("over the 35% limit");
    expect(e).toContain("S1-01, S1-02, S1-04");
    expect(e).toMatch(/unmotivated close-ups in a row \(S1-08, S1-09, S1-10, S1-11, S1-12, S1-13, S1-14\)/);
    expect(e).toContain("before the scene's first MS or wider shot (S1-01, S1-02)");
    expect(run(runId).shot_plan_rev).toBe(0);
  });

  it("refuses three unmotivated close-ups in a row", () => {
    const { runId } = readyWrite();
    const plan: Shot[] = [
      ["S1-01", "LS"], ["S1-02", "MS"], ["S1-03", "CU"], ["S1-04", "MCU"], ["S1-05", "ECU"],
      ["S1-06", "MS"], ["S1-07", "MS"], ["S1-08", "LS"], ["S1-09", "MS"], ["S1-10", "MS"],
    ];
    const e = err("sbr_shot_plan_set", { run_id: runId, panes: rows(plan) });
    expect(e).toContain("3 unmotivated close-ups in a row (S1-03, S1-04, S1-05)");
    expect(e).not.toContain("too many close-ups");
    expect(e).not.toContain("before the scene's first");
  });

  it("refuses a scene that opens on an unmotivated CU", () => {
    const { runId } = readyWrite();
    const plan: Shot[] = [["S1-01", "LS"], ["S1-02", "MS"], ["S2-01", "CU"], ["S2-02", "LS"], ["S2-03", "MS"], ["S2-04", "MS"]];
    const e = err("sbr_shot_plan_set", { run_id: runId, panes: rows(plan) });
    expect(e).toContain("before the scene's first MS or wider shot (S2-01)");
    // Motivated, the same opening passes.
    plan[2] = ["S2-01", "CU", "reveal"];
    expect(ok("sbr_shot_plan_set", { run_id: runId, panes: rows(plan) }).shot_plan_rev).toBe(1);
  });

  it("accepts a varied plan with motivated close-ups and stores the motivation", () => {
    const { runId } = readyWrite();
    const plan: Shot[] = [
      ["S1-01", "LS"], ["S1-02", "MS"], ["S1-03", "CU", "reaction"], ["S1-04", "MS"], ["S1-05", "CU", "insert"],
      ["S1-06", "CU"], ["S1-07", "MS"], ["S1-08", "MCU", "emotion_peak"], ["S1-09", "MS"], ["S1-10", "ECU", "insert"],
    ];
    ok("sbr_shot_plan_set", { run_id: runId, panes: rows(plan) });
    const stored = getShotPlan(runId, 1)!;
    expect(stored[2].motivation).toBe("reaction");
    expect(stored[0].motivation).toBeUndefined();
    expect(err("sbr_shot_plan_set", { run_id: runId, panes: rows([["S1-01", "LS", "glance"]]) })).toContain(
      "panes[0].motivation must be one of reaction, insert, reveal, emotion_peak, pov, direct_address",
    );
  });

  it("is pure: an empty or all-wide plan has no problems", () => {
    expect(shotPlanFramingProblems([])).toEqual([]);
    expect(shotPlanFramingProblems([{ id: "S1-01", shot: "LS" }, { id: "S1-02", shot: "OTS" }])).toEqual([]);
  });

  it("skips the share rule on a tiny plan but not on one of 8+ panes", () => {
    expect(shotPlanFramingProblems([{ id: "S1-01", shot: "MS" }, { id: "S1-02", shot: "CU" }])).toEqual([]);
    const eight = (["LS", "CU", "MS", "CU", "MS", "MCU", "LS", "CU"] as const).map((shot, i) => ({ id: `S1-0${i + 1}`, shot }));
    expect(shotPlanFramingProblems(eight).join(" ")).toMatch(/too many close-ups/);
  });
});

// ── The geometry engine ─────────────────────────────────────────────────────

const AT = "2026-12-19T00:00:00.000Z";

/// Camera `metres` from (10, 10) at `offDeg` from Mara's facing (0° = east),
/// looking back at her.
function camAt(offDeg: number, metres: number): EnvCamera {
  const r = (offDeg * Math.PI) / 180;
  return { x: 10 + metres * Math.cos(r), y: 10 + metres * Math.sin(r), z: 1.5, yawDeg: offDeg + 180, pitchDeg: 0, fovDeg: 55, aspect: 1.667 };
}

function model(cams: EnvCamera[]): EnvModel {
  const positions: EnvModel["positions"] = {};
  const cameras: EnvModel["cameras"] = {};
  cams.forEach((c, i) => {
    positions[String(i)] = { mara: { x: 10, y: 10, facingDeg: 0 } };
    cameras[String(i)] = c;
  });
  return {
    ...emptyEnv("r1", 1, AT),
    committed: true,
    rooms: [{ id: "R", name: "Room", x: 0, y: 0, w: 40, h: 40, level: 0 }],
    characters: [{ id: "mara", name: "Mara", heightM: 1.7, colour: "" }],
    positions,
    cameras,
  };
}

function gpanes(shots: (string | [string, string])[]): GeoPane[] {
  return shots.map((s, index) => {
    const [shot, motivation] = Array.isArray(s) ? s : [s, null];
    return { index, label: `S1-${String(index + 1).padStart(2, "0")}`, scene: "S1", shot, motivation };
  });
}

function problems(out: ReturnType<typeof runGeometry>, check: string) {
  return out.facts.filter((f) => f.check === check && !f.ok);
}

describe("lens_contact, frontal_run and camera_inside", () => {
  it("fires lens_contact on tight panes 15° off the facing, frontal_run on a run of three", () => {
    const env = model([camAt(15, 1.2), camAt(15, 1.2), camAt(-15, 1.2), camAt(15, 1.2), camAt(15, 4)]);
    const out = runGeometry({ env, panes: gpanes(["CU", "MCU", "ECU", "MS", "CU"]) });
    const lens = problems(out, "lens_contact");
    expect(lens.map((f) => f.pane)).toEqual([0, 1, 2, 4]);
    expect(lens[0]).toMatchObject({ role: "framing", severity: "MAJOR" });
    expect(lens[0].message).toContain("looking straight into the lens");
    expect(lens[0].fix).toContain("45° or more off the character's facing");
    const run = problems(out, "frontal_run");
    expect(run.map((f) => f.pane)).toEqual([0, 1, 2]);
    expect(run[0]).toMatchObject({ role: "shot_grammar", severity: "MAJOR" });
    expect(run[1].message).toContain("(S1-01, S1-02, S1-03)");
  });

  it("flags a camera 0 m and 0.14 m from a character as camera_inside", () => {
    const env = model([camAt(15, 0), camAt(60, 0.14), camAt(15, 1.2)]);
    const out = runGeometry({ env, panes: gpanes(["MS", "CU", "LS"]) });
    const inside = problems(out, "camera_inside");
    expect(inside.map((f) => f.pane)).toEqual([0, 1]);
    expect(inside[0]).toMatchObject({ role: "framing", severity: "MAJOR" });
    expect(inside[1].message).toContain("0.14 m from Mara");
    // A camera inside the character is not also read as lens contact.
    expect(problems(out, "lens_contact")).toEqual([]);
  });

  it("a shot through a character's eyes has its camera inside them, and that is right", () => {
    const env = model([camAt(15, 0), camAt(15, 0), camAt(15, 0)]);
    const out = runGeometry({ env, panes: gpanes(["POV", ["MS", "pov"], "MS"]) });
    expect(problems(out, "camera_inside").map((f) => f.pane)).toEqual([2]);
  });

  it("stays quiet on valid staging", () => {
    const env = model([camAt(60, 1.2), camAt(10, 1.2), camAt(0, 1.0), camAt(5, 1.2)]);
    const out = runGeometry({
      env,
      // A CU 60° off the facing · a frontal CU with direct_address · a frontal CU with pov · a
      // camera 1.2 m away on a wide shot.
      panes: gpanes(["CU", ["CU", "direct_address"], ["CU", "pov"], "LS"]),
    });
    expect(problems(out, "lens_contact")).toEqual([]);
    expect(problems(out, "frontal_run")).toEqual([]);
    expect(problems(out, "camera_inside")).toEqual([]);
    const ok60 = out.facts.find((f) => f.id === "lens_contact:0")!;
    expect(ok60.ok).toBe(true);
    expect(ok60.data.off_deg).toBe(60);
  });

  it("an isolated motivated ECU insert off the face's axis produces nothing", () => {
    const env = model([camAt(90, 1.5), camAt(120, 0.6), camAt(200, 3)]);
    const out = runGeometry({ env, panes: gpanes(["MS", ["ECU", "insert"], "LS"]) });
    expect(out.facts.filter((f) => !f.ok)).toEqual([]);
  });

  it("in review mode uses only a drawn shot: none known means only camera_inside", () => {
    const env = model([camAt(15, 1.2), camAt(15, 0.1), camAt(15, 1.2)]);
    const panes = [0, 1, 2].map((index) => ({ index, label: `S4-0${index + 1}`, scene: "S4" }));
    const none = runGeometry({ env, panes });
    expect(problems(none, "lens_contact")).toEqual([]);
    expect(problems(none, "camera_inside").map((f) => f.pane)).toEqual([1]);
    const drawn = runGeometry({ env, panes, drawn: { "2": { shot_framing: "CU" } } });
    expect(problems(drawn, "lens_contact").map((f) => f.pane)).toEqual([2]);
    expect(drawn.facts.find((f) => f.id === "lens_contact:2")!.data.shot_from).toBe("drawn");
  });

  it("a write run's planned shots and motivations reach the engine", () => {
    const { runId } = readyWrite();
    ok("sbr_shot_plan_set", {
      run_id: runId,
      panes: rows([["S1-01", "LS"], ["S1-02", "CU", "reaction"], ["S1-03", "CU", "direct_address"], ["S1-04", "MS"]]),
    });
    const r = getRun(runId)!;
    putEnv({ ...model([camAt(0, 6), camAt(15, 1.2), camAt(15, 1.2), camAt(40, 3)]), run_id: runId });
    const out = geoForRevision(r, 1);
    // reaction still faces the lens; direct_address may.
    expect(problems(out, "lens_contact").map((f) => f.pane)).toEqual([1]);
  });
});

// ── Restage on redraw ───────────────────────────────────────────────────────

const FIVE: Shot[] = [["S1-01", "LS"], ["S1-02", "MS"], ["S1-03", "MS"], ["S1-04", "MS"], ["S1-05", "LS"]];

const CAMERA = "CU, over Ilo's shoulder, 60° off Mara's facing";

describe("sbr_redraw with restage", () => {
  it("restages a RESTAGE entry's row from the reviewer's own fix and briefs the artist and the reviewers", () => {
    const { host, runId } = drawnWrite(FIVE);
    const id = seedEntry(runId, { pane: 2, role: "framing", message: "RESTAGE: Mara stares into the lens", fix: CAMERA });
    const r = ok("sbr_redraw", { run_id: runId, ledger_ids: [id] });
    expect(r).toMatchObject({ restaged: ["S1-03"], shot_plan_rev: 2 });
    // Round 1 is over by the time the redraw comes back (it is not superseded, so the change review
    // keeps its own ±1 scope); the final review is held while the redraw is owed.
    const round1 = reviews(runId)[0];
    putReview({ ...round1, status: "done" });
    expect(run(runId).shot_plan_rev).toBe(2);
    expect(getDrawing(runId)!.shot_plan_rev).toBe(2);
    const plan = getShotPlan(runId, 2)!;
    // The shot size and the camera note are the reviewer's words, verbatim.
    expect(plan[2]).toMatchObject({ id: "S1-03", shot: "CU", camera_note: CAMERA });
    expect(getShotPlan(runId, 1)![2].shot).toBe("MS");

    const brief = host.sent[host.sent.length - 1];
    expect(brief.session_id).toBe("s2");
    expect(brief.text).toContain(`- RESTAGE: shot MS → CU · camera: ${CAMERA}`);
    expect(brief.text).toContain(`${id} (framing, MAJOR, S1-03): RESTAGE: Mara stares into the lens Fix: ${CAMERA}`);
    expect(brief.text).toContain("- Shot: CU");

    host.files[`${work(runId)}/panes/S1-03.png`] = png("S1-03 restaged");
    const done = ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-03", path: `${work(runId)}/panes/S1-03.png` }, ARTIST);
    const change = review(runId, done.review_id);
    expect(change.kind).toBe("change");
    expect(change.scope).toEqual([1, 2, 3]);
    expect(listChanges(run(runId))[0].panes).toEqual([2]);

    expireBatchWindow(runId, change.id);
    tick(getRun(runId)!);
    for (const role of ["shot_grammar", "framing"]) {
      const b = ok("sbr_brief", { review_id: change.id, role }, { sessionId: `rev-${role}-2` });
      expect(b.instructions).toContain("follows a redraw of S1-03");
      expect(b.instructions).toContain("the cut INTO it (from the pane before) and the cut OUT OF it");
      expect(b.panes.find((p: any) => p.label === "S1-03").shot_plan).toEqual({ shot: "CU", motivation: null });
    }
  });

  it("refuses a restage that breaks the guard, and any restage the orchestrator makes up", () => {
    const { host, runId } = drawnWrite(FIVE);
    const sent = host.sent.length;
    const tight = seedEntry(runId, { pane: 0, message: "RESTAGE: too far away", fix: "CU on Mara" });
    const e = err("sbr_redraw", { run_id: runId, ledger_ids: [tight] });
    expect(e).toContain("the restaged shot plan is refused by the framing rules");
    expect(e).toContain("(S1-01)");
    expect(run(runId).shot_plan_rev).toBe(1);
    expect(getShotPlan(runId, 2)).toBeNull();
    expect(getDrawing(runId)!.redraw).toBeNull();
    expect(host.sent.length).toBe(sent);
    const plain = seedEntry(runId, { pane: 1, message: "Hatch drawn open", fix: "Close the hatch" });
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [plain], restage: true })).toContain(
      "restage applies only to entries whose message starts `RESTAGE:`",
    );
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [tight], restage: { "S1-01": { shot: "MS" } } })).toContain(
      "restage is true or false",
    );
  });
});

// ── Sequence briefs ─────────────────────────────────────────────────────────

describe("shot_grammar and framing sequence briefs", () => {
  it("carry the sequence checklist in review mode", () => {
    const { reviewId } = seedReviewing({ roles: ["shot_grammar", "framing"] });
    for (const role of ["shot_grammar", "framing"]) {
      const b = ok("sbr_brief", { review_id: reviewId, role }, { sessionId: `rev-${role}-1` });
      expect(b.instructions).toContain("Judge every pane IN SEQUENCE");
      expect(b.instructions).toContain("previous and its next pane");
      expect(b.instructions).toContain("unintended lens contact");
      expect(b.instructions).toContain("Start the\nmessage with `RESTAGE:`");
      expect(b.instructions).not.toContain("follows a redraw");
    }
  });

  it("carry the checklist and each pane's motivation in write mode", () => {
    const { runId } = drawnWrite([["S1-01", "LS"], ["S1-02", "CU", "reaction"], ["S1-03", "MS"]]);
    const round1 = reviews(runId)[0];
    for (const role of ["shot_grammar", "framing"]) {
      const b = ok("sbr_brief", { review_id: round1.id, role }, { sessionId: `rev-${role}-1` });
      expect(b.instructions).toContain("Judge every pane IN SEQUENCE");
      expect(b.instructions).toContain("carries its planned shot and motivation");
      expect(b.panes.map((p: any) => p.shot_plan)).toEqual([
        { shot: "LS", motivation: null },
        { shot: "CU", motivation: "reaction" },
        { shot: "MS", motivation: null },
      ]);
    }
  });

  it("the write-mode planner prompt states the framing rules and motivation", () => {
    const { runId } = readyWrite();
    const prompt = systemPrompt(run(runId), capsOf(["sbr_env_get"]));
    expect(prompt).toContain("Framing rules (the plugin refuses a plan that breaks them");
    expect(prompt).toContain("35% of all panes, at most 2 in a row within one scene");
    expect(prompt).toContain("reaction,\n     insert, reveal, emotion_peak, pov");
  });
});
