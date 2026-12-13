// The sample-chapter fixture (`fixtures/sample-chapter`) still plants what its
// README says it plants: the 180° break on the cut S4-01 → S4-02, Ilo's route
// through the solid bulkhead W-12 between S4-07 and S4-08, S4-05 drawn as a
// close-up where the pane camera expects a medium shot, and the first aid kit
// FA-1 required but missing from the model.
//
// It reads the committed `environment.json` — the fixture's own file, not the
// test fixture in `mockEnv.ts` — runs the real geometry engine over it, and
// checks that every image the board names is on disk and small enough for core
// to read.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type EnvModel, emptyEnv } from "../src/types";
import { runGeometry } from "../src/geometry";
import { MOCK_PANE_COUNT, mockCamera, MOCK_ILO, MOCK_MARA } from "./mockEnv";
import { ok, seedRun, setPanes } from "./seed";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "sample-chapter");
const AT = "2026-12-12T00:00:00.000Z";
const MAX_BYTES = 1024 * 1024;

const raw = JSON.parse(fs.readFileSync(path.join(DIR, "environment.json"), "utf8")) as any;
const boxes = JSON.parse(fs.readFileSync(path.join(DIR, "boards", "pane-boxes.json"), "utf8")) as {
  label: string;
  page: number;
  box: [number, number, number, number];
  image: string;
  page_image: string;
}[];

/// The fixture's model as a committed revision the engine can run on.
const env: EnvModel = {
  ...emptyEnv("r-fixture", 1, AT),
  committed: true,
  rooms: raw.rooms,
  walls: raw.walls,
  doors: raw.doors.map((d: any) => ({ ...d, statesByPane: {} })),
  items: raw.items.map((i: any) => ({ ...i, positionsByPane: null })),
  characters: raw.characters,
  positions: raw.positions,
  cameras: raw.cameras,
  required: raw.required,
};

const LABELS = Array.from({ length: MOCK_PANE_COUNT }, (_, i) => `S4-${String(i + 1).padStart(2, "0")}`);
const panes = LABELS.map((label, index) => ({ index, label, scene: "S4" }));

const out = runGeometry({
  env,
  panes,
  // Report each drawing's shot size and Mara's position relative to Ilo.
  drawn: Object.fromEntries(
    panes.map(({ index, label }) => [
      index,
      { shot_framing: index === 4 ? "CU" : "WS", side: label === "S4-01" ? "right" : "left" },
    ]),
  ),
});

function facts(check: string, ok?: boolean) {
  return out.facts.filter((f) => f.check === check && (ok === undefined || f.ok === ok));
}

describe("the sample-chapter fixture", () => {
  it("keeps the mockup's character positions and S4-05 camera", () => {
    expect(Object.keys(raw.cameras)).toHaveLength(MOCK_PANE_COUNT);
    expect(out.missing).toEqual([]);
    expect(out.panes).toHaveLength(MOCK_PANE_COUNT);
    for (let i = 0; i < MOCK_PANE_COUNT; i++) {
      const p = raw.positions[String(i)];
      expect([p.mara.x, p.mara.y]).toEqual(MOCK_MARA[i]);
      expect(p.ilo.x).toBeCloseTo(MOCK_ILO[i][0], 9);
      expect(p.ilo.y).toBeCloseTo(MOCK_ILO[i][1], 9);
    }
    expect(raw.cameras["4"]).toEqual(mockCamera(4));
  });

  it("breaks the 180° line exactly once, on the cut S4-01 → S4-02", () => {
    const bad = facts("line_180", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(1);
    expect(bad[0].data.previous_label).toBe("S4-01");
  });

  it("walks Ilo through bulkhead W-12 between S4-07 and S4-08, and nothing else", () => {
    const bad = facts("route_wall", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(7);
    expect(bad[0].wall_id).toBe("W-12");
    expect(bad[0].characters).toEqual(["ilo"]);
  });

  it("matches the drawn shot on every pane except the S4-05 close-up", () => {
    expect(facts("drawn_shot", true)).toHaveLength(MOCK_PANE_COUNT - 1);
    expect(facts("drawn_shot").map((f) => f.pane)).toEqual(panes.map((p) => p.index));
    expect(out.expected_shot["4"]).toBe("MS");
    const bad = facts("drawn_shot", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(4);
    expect(bad[0].data.drawn).toBe("CU");
    expect(bad[0].data.expected).toBe("MS");
  });

  it("matches Mara’s drawn side wherever the camera separates the two characters", () => {
    expect(facts("drawn_side", false)).toEqual([]);
    // S4-03 and S4-04 project the pair too close together to compare sides.
    expect(facts("drawn_side").map((f) => f.pane)).toEqual([0, 1, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
  it("preserves the sightline through W-12 on S4-07", () => {
    expect(facts("sightline", false)).toMatchObject([{ pane: 6, wall_id: "W-12" }]);
  });

  it("keeps every pane camera inside a room", () => {
    expect(facts("camera_room", false)).toHaveLength(0);
    expect(facts("camera_room", true)).toHaveLength(MOCK_PANE_COUNT);
  });

  it("is in the shape sbr_env_upsert takes, straight out of the file", () => {
    const seeded = seedRun({ roles: ["geospatial", "framing", "inventory"], labels: LABELS });
    setPanes(seeded);
    const builder = { sessionId: "env-fixture" };
    ok("sbr_env_get", { run_id: seeded.runId }, builder);
    ok(
      "sbr_env_upsert",
      {
        rooms: raw.rooms,
        walls: raw.walls,
        doors: raw.doors,
        items: raw.items,
        characters: raw.characters,
        positions: raw.positions,
        cameras: raw.cameras,
      },
      builder,
    );
    const committed = ok("sbr_env_commit", { summary: "the sample chapter set" }, builder);
    expect(committed.env_rev).toBe(1);
  });

  it("requires the first aid kit FA-1, which the model does not hold", () => {
    const req = raw.required.find((r: any) => r.id === "FA-1");
    expect(req).toBeTruthy();
    expect(req.room).toBe("A");
    expect(req.name).toBe("First aid kit");
    expect(raw.items.some((i: any) => i.id === "FA-1")).toBe(false);
    // Every other required row IS in the model, so the audit has one answer.
    for (const r of raw.required as any[]) {
      if (r.id === "FA-1") continue;
      expect(raw.items.some((i: any) => i.id === r.id)).toBe(true);
    }
  });

  it("names a pane box on a page for every pane, inside the page", () => {
    expect(boxes.map((b) => b.label)).toEqual(LABELS);
    for (const b of boxes) {
      const [x, y, w, h] = b.box;
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x + w).toBeLessThanOrEqual(1);
      expect(y + h).toBeLessThanOrEqual(1);
    }
  });

  it("has every image it names on disk, under the 1 MiB core allows", () => {
    const named = new Set<string>();
    for (const b of boxes) {
      named.add(b.image);
      named.add(b.page_image);
    }
    expect(named.size).toBe(MOCK_PANE_COUNT + 2);
    for (const rel of named) {
      const file = path.join(DIR, rel);
      expect(fs.existsSync(file), `${rel} is missing`).toBe(true);
      const size = fs.statSync(file).size;
      expect(size).toBeGreaterThan(0);
      expect(size, `${rel} is ${size} bytes`).toBeLessThan(MAX_BYTES);
    }
  });

  it("leaves line 13 of the manuscript out of the S4-07 pane", () => {
    const manuscript = fs.readFileSync(path.join(DIR, "manuscript.md"), "utf8");
    // The planted line is in the manuscript, under the S4-07 beat.
    expect(manuscript).toContain("13. **MARA:** “Then follow the wall to the door.”");
    const beat = manuscript.split("## S4-07")[1].split("## S4-08")[0];
    expect(beat).toContain("13. **MARA:**");
    // And the pane that covers that beat draws lines 11 and 12 only; the
    // generator is the one place that says so.
    const generator = fs.readFileSync(path.join(DIR, "generate.mjs"), "utf8");
    expect(generator).toContain('{ speaker: "MARA", text: "Then follow the wall to the door.", drawn: false }');
  });
});
