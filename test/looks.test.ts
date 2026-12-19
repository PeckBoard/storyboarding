// The character look timeline (looks.ts) and the height check: the tools'
// cite rule and pane bounds, who may write, the draw and review gates, the
// artist's look line before and after a change, the character reviewer's
// brief, GET run, and `height_mismatch` at 20 % but not 5 %.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { getLooks } from "../src/looks";
import { getRun, putEnv, putRun } from "../src/store";
import { type EnvModel, emptyEnv } from "../src/types";
import { type GeoDrawn, projectPane, runGeometry } from "../src/geometry";
import { PNG_1X1, runHost, setHandlers } from "./fakeHost";
import { USER, err, ok, paneFiles, setPanes, type Seeded } from "./seed";

const EB = { sessionId: "eb-1" };
const ARTIST = { sessionId: "s2" };
const CODEX = "codex:gpt-5.5";
const TEXT = "Mara keys the airlock. She tears her sleeve on the hatch. The hatch groans shut.";

function commitEnv(runId: string, extra: Partial<EnvModel> = {}): void {
  const r = getRun(runId)!;
  r.env_rev = 1;
  putRun(r);
  putEnv({
    ...emptyEnv(runId, 1, new Date().toISOString()),
    committed: true,
    rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 6, h: 4, level: 0 }],
    characters: [{ id: "mara", name: "Mara", heightM: 1.7, colour: "#ff8fb1" }],
    ...extra,
  });
}

/// A review-mode run with panes registered, references holding Mara's sheet.
function reviewRun(roles = ["character"]): Seeded {
  const host = runHost({}, paneFiles());
  setHandlers(host.handlers);
  const started = ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "Chapter 4 — Airlock",
      manuscript: "manuscript/ch4.md",
      storyboard_source: "boards/ch4",
      references: ["refs/mara-sheet.png"],
      settings: { roles, batchWindowSec: 60, roundCap: 3 },
    },
    USER,
  );
  const seeded = { host, runId: started.run.id as string, labels: ["S4-01", "S4-02", "S4-03", "S4-04", "S4-05"] };
  setPanes(seeded);
  return seeded;
}

function registerBuilder(runId: string): void {
  ok("sbr_env_get", { run_id: runId }, EB);
}

const FIRST = { from_pane: 0, clothing: "orange EVA suit, sealed", hair: "short dark" };
const TORN = { from_pane: 2, clothing: "orange EVA suit, left sleeve torn", cite: "chars 23-57: 'She tears her sleeve'" };

describe("sbr_look_upsert", () => {
  it("refuses a look change without a cite and accepts it with one", () => {
    const { runId } = reviewRun();
    registerBuilder(runId);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    const { cite: _c, ...noCite } = TORN;
    expect(err("sbr_look_upsert", { run_id: runId, character: "mara", state: noCite }, EB)).toContain("with no cite");
    expect(getLooks(runId)!.draft.mara).toHaveLength(1);
    const r = ok("sbr_look_upsert", { run_id: runId, character: "mara", state: TORN }, EB);
    expect(r.states).toBe(2);
    // A patch by from_pane keeps the other fields.
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: { from_pane: 0, damage: "none" } }, EB);
    expect(getLooks(runId)!.draft.mara[0]).toMatchObject({ clothing: "orange EVA suit, sealed", damage: "none" });
  });

  it("bounds from_pane by the pane count and refuses unknown fields", () => {
    const { runId } = reviewRun();
    registerBuilder(runId);
    expect(err("sbr_look_upsert", { run_id: runId, character: "mara", state: { from_pane: 5 } }, EB)).toContain("from 0 to 4");
    expect(err("sbr_look_upsert", { run_id: runId, character: "mara", state: { from_pane: 0, shoes: "x" } }, EB)).toContain(
      "unknown field state.shoes",
    );
  });

  it("is refused to a reviewer and to a session outside the run; reviewers may read", () => {
    const { runId } = reviewRun();
    registerBuilder(runId);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    ok("sbr_look_commit", { run_id: runId }, EB);
    const review = ok("sbr_phase", { phase: "review" }).review.id;
    const rev = { sessionId: "rev-character-1" };
    ok("sbr_brief", { review_id: review, role: "character" }, rev);
    expect(err("sbr_look_upsert", { character: "mara", state: FIRST }, rev)).toContain("only the environment builder can");
    expect(ok("sbr_look_get", {}, rev).committed.mara).toHaveLength(1);
    expect(err("sbr_look_get", { run_id: runId }, { sessionId: "stranger" })).toContain("not one of them");
  });
});

describe("sbr_look_commit and the gates", () => {
  it("review mode: sbr_phase review needs committed looks when there are characters and sheets", () => {
    const { runId } = reviewRun();
    commitEnv(runId);
    expect(err("sbr_phase", { phase: "review" })).toContain("commit the character look timeline first");
    registerBuilder(runId);
    expect(err("sbr_look_commit", { run_id: runId }, EB)).toContain("nothing to commit");
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    expect(ok("sbr_look_commit", { run_id: runId }, EB).rev).toBe(1);
    expect(getRun(runId)!.looks_rev).toBe(1);
    ok("sbr_phase", { phase: "review" });
  });

  it("review mode without characters is lenient", () => {
    const { runId } = reviewRun();
    ok("sbr_phase", { phase: "review" });
    expect(getRun(runId)!.status).toBe("reviewing");
  });

  it("the character reviewer's brief lists the state in force per pane and the rule", () => {
    const { runId } = reviewRun();
    commitEnv(runId);
    registerBuilder(runId);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: TORN }, EB);
    ok("sbr_look_commit", { run_id: runId }, EB);
    const review = ok("sbr_phase", { phase: "review" }).review.id;
    const brief = ok("sbr_brief", { review_id: review, role: "character" }, { sessionId: "rev-character-1" });
    expect(brief.instructions).toContain("stay IDENTICAL from pane to pane until a state with a cite changes them");
    expect(brief.instructions).toContain("- S4-01: mara [from S4-01]: clothing: orange EVA suit, sealed");
    expect(brief.instructions).toContain("- S4-03: mara [from S4-03, cite chars 23-57");
    expect(brief.instructions).toContain("left sleeve torn");
    expect(brief.instructions).toContain("head-to-body ratio");
    expect(brief.looks["1"].mara.from_pane).toBe(0);
    expect(brief.looks["4"].mara.from_pane).toBe(2);
    // GET run carries the timeline for the page.
    const out = JSON.parse(
      dispatch("http.request.authed", { method: "GET", path: "/api/plugin-ui/storyboarding/run", query: `id=${runId}` }),
    );
    const body = JSON.parse(out.payload.body);
    expect(body.looks.rev).toBe(1);
    expect(body.looks.committed.mara).toHaveLength(2);
  });
});

// ── Write mode ──────────────────────────────────────────────────────────────

function writeRun(): { host: ReturnType<typeof runHost>; runId: string } {
  const host = runHost({}, {}, {});
  const models = (host.handlers.peckboard_list_models as any)().models;
  host.handlers.peckboard_list_models = () => ({
    models: [...models, { id: CODEX, display_name: "GPT-5.5", provider: "codex", account_id: null, thinking: true, tier: 4 }],
  });
  setHandlers(host.handlers);
  const runId = ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "Chapter 1",
      mode: "write",
      source: { path: "chapters/ch1.docx" },
      artist_model: CODEX,
      settings: { roles: ["character"], batchWindowSec: 60, roundCap: 3 },
    },
    USER,
  ).run.id as string;
  const work = `.storyboards/${runId}`;
  host.texts[`${work}/manuscript.md`] = TEXT;
  ok("sbr_manuscript_set", { run_id: runId, path: `${work}/manuscript.md`, chars: TEXT.length });
  const ids = ["S1-01", "S1-02", "S1-03"];
  ok("sbr_shot_plan_set", {
    run_id: runId,
    panes: ids.map((id, i) => ({
      id,
      beat: `Beat ${id}`,
      manuscript_span: { start: i * 20, end: i * 20 + 20 },
      shot: "MS",
      cast: ["mara"],
      action: `Action ${id}`,
      prompt: `Draw ${id}`,
    })),
  });
  commitEnv(runId);
  for (const id of ids) {
    host.files[`${work}/panes/${id}.png`] = Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.from(id)]).toString("base64");
  }
  return { host, runId };
}

describe("write mode", () => {
  it("sbr_draw_start is refused without a committed timeline when the plan has cast", () => {
    const { runId } = writeRun();
    expect(err("sbr_draw_start", { run_id: runId })).toContain("commit the character look timeline first");
    // A draft is not enough.
    registerBuilder(runId);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    expect(err("sbr_draw_start", { run_id: runId })).toContain("commit the character look timeline first");
    ok("sbr_look_commit", { run_id: runId }, EB);
    ok("sbr_draw_start", { run_id: runId });
  });

  it("bounds from_pane by the shot plan before any pane is drawn", () => {
    const { runId } = writeRun();
    registerBuilder(runId);
    expect(err("sbr_look_upsert", { run_id: runId, character: "mara", state: { from_pane: 3 } }, EB)).toContain("from 0 to 2");
  });

  it("each artist brief carries the look in force: before and after the cited change", () => {
    const { host, runId } = writeRun();
    registerBuilder(runId);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: { ...TORN, from_pane: 1 } }, EB);
    ok("sbr_look_commit", { run_id: runId }, EB);
    ok("sbr_draw_start", { run_id: runId });
    const first = host.sent[host.sent.length - 1].text;
    expect(first).toContain("- Look (draw EXACTLY this");
    expect(first).toContain("mara (from pane 1): clothing: orange EVA suit, sealed");
    expect(first).not.toContain("sleeve torn");
    const work = `.storyboards/${runId}`;
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work}/panes/S1-01.png` }, ARTIST);
    dispatch("session.agent.ended", { session_id: "s2", outcome: "completed" });
    const second = host.sent[host.sent.length - 1].text;
    expect(second).toContain("Pane 2 of 3");
    expect(second).toContain("mara (from pane 2): clothing: orange EVA suit, left sleeve torn");
  });
});

// ── height_mismatch ─────────────────────────────────────────────────────────

function twoCharacterEnv(): EnvModel {
  return {
    ...emptyEnv("r", 1, ""),
    committed: true,
    rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 10, h: 10, level: 0 }],
    characters: [
      { id: "mara", name: "Mara", heightM: 1.7, colour: "" },
      { id: "ilo", name: "Ilo", heightM: 1.9, colour: "" },
    ],
    positions: { "0": { mara: { x: 6, y: 4, facingDeg: 180 }, ilo: { x: 7, y: 6, facingDeg: 180 } } },
    cameras: { "0": { x: 0, y: 5, z: 1.5, yawDeg: 0, pitchDeg: 0, fovDeg: 55, aspect: 1.667 } },
  };
}

function heightsFor(env: EnvModel, factor: number): Record<string, GeoDrawn> {
  const pr = projectPane(env, 0)!;
  const m = pr.cast.find((c) => c.id === "mara")!.p.fraction;
  const i = pr.cast.find((c) => c.id === "ilo")!.p.fraction;
  // Ilo drawn as projected; Mara's drawn height scaled by `factor`.
  return {
    "0": {
      heights: {
        mara: { top: 0.2, bottom: 0.2 + (m * factor) / 2 },
        ilo: { top: 0.2, bottom: 0.2 + i / 2 },
      },
    },
  };
}

describe("height_mismatch", () => {
  const panes = [{ index: 0, label: "S1-01", scene: "S1" }];

  it("fires MAJOR (role character) at 20% off the projected ratio", () => {
    const env = twoCharacterEnv();
    const out = runGeometry({ env, panes, drawn: heightsFor(env, 1.2) });
    const f = out.facts.find((x) => x.check === "height_mismatch")!;
    expect(f).toMatchObject({ ok: false, severity: "MAJOR", role: "character", pane: 0 });
    expect(f.message).toContain("20% off");
  });

  it("does not fire at 5%", () => {
    const env = twoCharacterEnv();
    const out = runGeometry({ env, panes, drawn: heightsFor(env, 1.05) });
    const f = out.facts.find((x) => x.check === "height_mismatch")!;
    expect(f.ok).toBe(true);
  });

  it("needs drawn heights for both characters", () => {
    const env = twoCharacterEnv();
    const out = runGeometry({ env, panes, drawn: { "0": { heights: { mara: { top: 0.1, bottom: 0.9 } } } } });
    expect(out.facts.some((x) => x.check === "height_mismatch")).toBe(false);
  });

  it("a character report with heights becomes a computed finding of the review", () => {
    const { runId } = reviewRun();
    const env = twoCharacterEnv();
    commitEnv(runId, {
      characters: env.characters,
      positions: env.positions,
      cameras: env.cameras,
    });
    // Two characters and a sheet: the gate wants committed looks.
    registerBuilder(runId);
    ok("sbr_look_upsert", { run_id: runId, character: "mara", state: FIRST }, EB);
    ok("sbr_look_commit", { run_id: runId }, EB);
    const review = ok("sbr_phase", { phase: "review" }).review.id;
    const rev = { sessionId: "rev-character-1" };
    ok("sbr_brief", { review_id: review, role: "character" }, rev);
    const h = heightsFor(env, 1.3)["0"].heights!;
    ok(
      "sbr_report",
      {
        review_id: review,
        data: { panes: [{ pane: 0, heights: Object.entries(h).map(([character, v]) => ({ character, ...v })) }] },
      },
      rev,
    );
    const out = JSON.parse(
      dispatch("http.request.authed", { method: "GET", path: "/api/plugin-ui/storyboarding/run", query: `id=${runId}` }),
    );
    const findings = JSON.parse(out.payload.body).findings as any[];
    expect(findings.some((f) => f.computed_id === "height_mismatch:0:mara:ilo" && f.role === "character")).toBe(true);
  });
});
