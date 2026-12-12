// The geometry engine (PLAN.md, Geometry Engine): every check with a planted
// positive and a planted negative case, the projection against the mockup's
// own numbers, and the whole mockup scenario — exactly one 180° break at
// S4-01 → S4-02, Ilo's route S4-07 → S4-08 through W-12 (the door D-3 gap is
// y 3.4–4.7, so the crossing is in the wall), and S4-05 drawn CU where the
// camera expects an MS.
//
// Pure data in, pure data out: no host and no store, so these tests load
// nothing but `src/geometry`.

import { describe, expect, it } from "vitest";
import {
  type EnvCamera,
  type EnvItem,
  type EnvModel,
  type EnvSetState,
  emptyEnv,
} from "../src/types";
import {
  DEFAULT_ASPECT,
  cameraBasis,
  charBox,
  expectedAngle,
  frameOf,
  itemAt,
  lookAt,
  proj,
  projectCharacter,
  properlyCross,
  roomOf,
  runGeometry,
  scenes,
  segHit,
  setStateChangedAt,
  shotOf,
  sideOf,
  stateAt,
  W3,
} from "../src/geometry";
import { mockEnv, mockPanes, MOCK_ASPECT, MOCK_FOV_DEG } from "./mockEnv";

// ── Fixtures ────────────────────────────────────────────────────────────────

const AT = "2026-12-12T00:00:00.000Z";

function cam(x: number, y: number, yawDeg: number, extra: Partial<EnvCamera> = {}): EnvCamera {
  return {
    x,
    y,
    z: 1.5,
    yawDeg,
    pitchDeg: 0,
    fovDeg: 55,
    aspect: DEFAULT_ASPECT,
    ...extra,
  };
}

/// A model with one big room, two characters and whatever the test plants.
function env(partial: Partial<EnvModel> = {}): EnvModel {
  const base = emptyEnv("r1", 1, AT);
  return {
    ...base,
    committed: true,
    rooms: [{ id: "R", name: "Room", x: 0, y: 0, w: 40, h: 40, level: 0 }],
    characters: [
      { id: "a", name: "Ada", heightM: 1.75, colour: "" },
      { id: "b", name: "Bo", heightM: 1.75, colour: "" },
    ],
    ...partial,
  };
}

function panes(n: number, scene = "S1") {
  return Array.from({ length: n }, (_, i) => ({ index: i, label: `P${i + 1}`, scene }));
}

function wall(id: string, x1: number, y1: number, x2: number, y2: number) {
  return { id, x1, y1, x2, y2, height: 2.6 };
}

function item(id: string, x: number, y: number, byPane?: Record<string, { x: number; y: number }>): EnvItem {
  return {
    id,
    name: id,
    room: "R",
    x,
    y,
    w: 1,
    d: 1,
    h: 1,
    rotationDeg: 0,
    source: "",
    provisional: false,
    positionsByPane: byPane ?? null,
  };
}

function state(id: string, valuesByPane: Record<string, string>): EnvSetState {
  return { id, label: id, valuesByPane, motivatedBy: null };
}

function facts(out: ReturnType<typeof runGeometry>, check: string, ok?: boolean) {
  return out.facts.filter((f) => f.check === check && (ok === undefined || f.ok === ok));
}

// ── Projection ──────────────────────────────────────────────────────────────

describe("the projection", () => {
  it("puts a point straight ahead in the middle of the frame", () => {
    const basis = cameraBasis(cam(5, 0, 90));
    const frame = frameOf(cam(5, 0, 90));
    const p = proj(basis, frame.W, frame.H, frame.fov, W3(5, 5, 1.5));
    expect(p[0]).toBeCloseTo(frame.W / 2, 6);
    expect(p[1]).toBeCloseTo(frame.H / 2, 6);
    expect(p[2]).toBeCloseTo(5, 6);
  });

  it("has the mockup's basis: screen right is map west when looking south", () => {
    const basis = lookAt(W3(5, 0, 1.5), W3(5, 5, 1.5));
    expect(basis.f[0]).toBeCloseTo(0, 6);
    expect(basis.f[1]).toBeCloseTo(-1, 6);
    expect(basis.r[0]).toBeCloseTo(-1, 6);
    expect(basis.u[2]).toBeCloseTo(1, 6);
  });

  it("builds the same basis from a yaw and a pitch as from a target", () => {
    const fromYaw = cameraBasis(cam(2, 3, 45, { pitchDeg: -10 }));
    const dx = Math.cos((45 * Math.PI) / 180);
    const dy = Math.sin((45 * Math.PI) / 180);
    const drop = Math.tan((-10 * Math.PI) / 180);
    const fromTarget = lookAt(W3(2, 3, 1.5), W3(2 + dx, 3 + dy, 1.5 + drop));
    for (let i = 0; i < 3; i++) expect(fromYaw.f[i]).toBeCloseTo(fromTarget.f[i], 6);
  });

  it("culls a character behind the camera", () => {
    const c = cam(5, 0, 90);
    const p = projectCharacter(cameraBasis(c), frameOf(c), [5, -3]);
    expect(p.box).toBe(null);
    expect(p.in_frame).toBe(false);
    expect(p.fraction).toBe(0);
  });

  it("fills more of the frame the nearer the character stands", () => {
    const c = cam(5, 0, 90);
    const near = projectCharacter(cameraBasis(c), frameOf(c), [5, 1.7]).fraction;
    const mid = projectCharacter(cameraBasis(c), frameOf(c), [5, 3]).fraction;
    const far = projectCharacter(cameraBasis(c), frameOf(c), [5, 8]).fraction;
    expect(near).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThan(far);
    expect(shotOf(near)).toBe("CU");
    expect(shotOf(mid)).toBe("MS");
    expect(shotOf(far)).toBe("WS");
  });

  it("uses the plan's thresholds exactly", () => {
    expect(shotOf(1.6)).toBe("CU");
    expect(shotOf(1.5999)).toBe("MCU");
    expect(shotOf(1.1)).toBe("MCU");
    expect(shotOf(1.0999)).toBe("MS");
    expect(shotOf(0.72)).toBe("MS");
    expect(shotOf(0.7199)).toBe("WS");
  });

  it("reads the character box out of the mockup's own 0.44 × 0.3 footprint", () => {
    const c = cam(0, 0, 0, { aspect: MOCK_ASPECT, fovDeg: MOCK_FOV_DEG });
    const box = charBox(cameraBasis(c), frameOf(c), [4, 0], 1.75);
    expect(box).not.toBe(null);
    const [x0, y0, x1, y1] = box!;
    // Looking east at a character 4 m away, it is the 0.3 m DEPTH of the
    // footprint that lies across the view (the 0.44 m width faces the
    // camera), slightly widened by the nearer corners.
    expect(x1 - x0).toBeCloseTo(0.127, 3);
    expect(y1 - y0).toBeCloseTo(0.741, 3);
    expect(shotOf(y1 - y0)).toBe("MS");
  });
  it("reads the camera angle off the pitch and the height", () => {
    expect(expectedAngle(cam(0, 0, 0))).toBe("eye");
    expect(expectedAngle(cam(0, 0, 0, { pitchDeg: 20 }))).toBe("low");
    expect(expectedAngle(cam(0, 0, 0, { pitchDeg: -20 }))).toBe("high");
    expect(expectedAngle(cam(0, 0, 0, { pitchDeg: -60 }))).toBe("overhead");
    expect(expectedAngle(cam(0, 0, 0, { z: 0.6 }))).toBe("low");
    expect(expectedAngle(cam(0, 0, 0, { z: 2.4 }))).toBe("high");
  });
});

// ── The plan ────────────────────────────────────────────────────────────────

describe("the 2D plan", () => {
  it("counts a proper crossing and not a touch at an opening", () => {
    expect(properlyCross([0, 1], [2, 1], [1, 0], [1, 2])).toBe(true);
    // The segment ends exactly on the wall: not a crossing.
    expect(properlyCross([0, 1], [1, 1], [1, 0], [1, 2])).toBe(false);
    // Parallel.
    expect(properlyCross([0, 1], [2, 1], [0, 2], [2, 2])).toBe(false);
  });

  it("walks through the gap between two wall segments", () => {
    const walls = [wall("W", 5, 0, 5, 2), wall("W", 5, 4, 5, 8)];
    expect(segHit([4, 3], [6, 3], walls)).toBe(null);
    expect(segHit([4, 1], [6, 1], walls)?.id).toBe("W");
  });

  it("finds the room a point stands in", () => {
    const rooms = [
      { id: "A", name: "A", x: 0, y: 0, w: 4, h: 4, level: 0 },
      { id: "B", name: "B", x: 6, y: 0, w: 4, h: 4, level: 0 },
    ];
    expect(roomOf([1, 1], rooms)?.id).toBe("A");
    expect(roomOf([7, 1], rooms)?.id).toBe("B");
    expect(roomOf([5, 1], rooms)).toBe(null);
  });

  it("tells which side of the A→B axis the camera is on", () => {
    expect(sideOf([0, 0], [2, 0], [1, 1])).toBe(1);
    expect(sideOf([0, 0], [2, 0], [1, -1])).toBe(-1);
    expect(sideOf([0, 0], [2, 0], [1, 0])).toBe(0);
  });

  it("groups panes by scene in storyboard order", () => {
    const groups = scenes([
      { index: 2, label: "c", scene: "S2" },
      { index: 0, label: "a", scene: "S1" },
      { index: 1, label: "b", scene: "S1" },
    ]);
    expect(groups).toEqual([[0, 1], [2]]);
  });
});

// ── 180° line ───────────────────────────────────────────────────────────────

describe("the 180° line", () => {
  const positions = {
    "0": { a: { x: 4, y: 5, facingDeg: 0 }, b: { x: 6, y: 5, facingDeg: 180 } },
    "1": { a: { x: 4, y: 5, facingDeg: 0 }, b: { x: 6, y: 5, facingDeg: 180 } },
  };

  it("finds the crossing when the camera changes side", () => {
    const out = runGeometry({
      env: env({ positions, cameras: { "0": cam(5, 2, 90), "1": cam(5, 8, -90) } }),
      panes: panes(2),
    });
    const bad = facts(out, "line_180", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(1);
    expect(bad[0].role).toBe("geospatial");
    expect(bad[0].severity).toBe("MAJOR");
    expect(bad[0].characters).toEqual(["a", "b"]);
    expect(bad[0].id).toBe("line_180:1:a|b");
  });

  it("is clear when the camera stays on one side", () => {
    const out = runGeometry({
      env: env({ positions, cameras: { "0": cam(5, 2, 90), "1": cam(4, 1, 90) } }),
      panes: panes(2),
    });
    expect(facts(out, "line_180", false)).toHaveLength(0);
    expect(facts(out, "line_180", true)).toHaveLength(1);
  });

  it("does not compare panes of different scenes", () => {
    const out = runGeometry({
      env: env({ positions, cameras: { "0": cam(5, 2, 90), "1": cam(5, 8, -90) } }),
      panes: [
        { index: 0, label: "P1", scene: "S1" },
        { index: 1, label: "P2", scene: "S2" },
      ],
    });
    expect(facts(out, "line_180")).toHaveLength(0);
  });
});

// ── Route vs walls ──────────────────────────────────────────────────────────

describe("a route against the walls", () => {
  const walls = [wall("W-1", 10, 0, 10, 4), wall("W-1", 10, 6, 10, 20)];

  it("finds the route that passes through a wall", () => {
    const out = runGeometry({
      env: env({
        walls,
        positions: {
          "0": { a: { x: 8, y: 2, facingDeg: 0 } },
          "1": { a: { x: 12, y: 2, facingDeg: 0 } },
        },
      }),
      panes: panes(2),
    });
    const bad = facts(out, "route_wall", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(1);
    expect(bad[0].wall_id).toBe("W-1");
    expect(bad[0].severity).toBe("BLOCKER");
    expect(bad[0].map_pin?.[0]).toBeCloseTo(10, 6);
    expect(bad[0].map_pin?.[1]).toBeCloseTo(2, 6);
  });

  it("is clear through the opening between two wall segments", () => {
    const out = runGeometry({
      env: env({
        walls,
        positions: {
          "0": { a: { x: 8, y: 5, facingDeg: 0 } },
          "1": { a: { x: 12, y: 5, facingDeg: 0 } },
        },
      }),
      panes: panes(2),
    });
    expect(facts(out, "route_wall", false)).toHaveLength(0);
    expect(facts(out, "route_wall", true)).toHaveLength(1);
  });
});

// ── Sightlines ──────────────────────────────────────────────────────────────

describe("a sightline", () => {
  it("is blocked by a wall between the two characters", () => {
    const out = runGeometry({
      env: env({
        walls: [wall("W-2", 10, 0, 10, 20)],
        positions: { "0": { a: { x: 8, y: 5, facingDeg: 0 }, b: { x: 12, y: 5, facingDeg: 180 } } },
      }),
      panes: panes(1),
    });
    const bad = facts(out, "sightline", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].wall_id).toBe("W-2");
    expect(bad[0].characters).toEqual(["a", "b"]);
  });

  it("is clear with no wall between them", () => {
    const out = runGeometry({
      env: env({
        walls: [wall("W-2", 10, 0, 10, 20)],
        positions: { "0": { a: { x: 2, y: 5, facingDeg: 0 }, b: { x: 6, y: 5, facingDeg: 180 } } },
      }),
      panes: panes(1),
    });
    expect(facts(out, "sightline", false)).toHaveLength(0);
    expect(facts(out, "sightline", true)).toHaveLength(1);
  });
});

// ── Camera inside a room ────────────────────────────────────────────────────

describe("the camera position", () => {
  it("is a finding when the camera stands in no room", () => {
    const out = runGeometry({
      env: env({
        rooms: [{ id: "R", name: "Room", x: 0, y: 0, w: 10, h: 10, level: 0 }],
        positions: { "0": { a: { x: 5, y: 5, facingDeg: 0 } } },
        cameras: { "0": cam(20, 20, 180) },
      }),
      panes: panes(1),
    });
    const bad = facts(out, "camera_room", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].data.room).toBe(null);
  });

  it("is clear inside a room", () => {
    const out = runGeometry({
      env: env({
        rooms: [{ id: "R", name: "Room", x: 0, y: 0, w: 10, h: 10, level: 0 }],
        positions: { "0": { a: { x: 5, y: 5, facingDeg: 0 } } },
        cameras: { "0": cam(2, 2, 45) },
      }),
      panes: panes(1),
    });
    expect(facts(out, "camera_room", false)).toHaveLength(0);
    expect(facts(out, "camera_room", true)[0].data.room).toBe("R");
  });
});

// ── Object jumps ────────────────────────────────────────────────────────────

describe("an object jump", () => {
  it("reads the position in force at a pane", () => {
    const it1 = item("CT-1", 1, 1, { "2": { x: 5, y: 5 } });
    expect(itemAt(it1, 0)).toEqual([1, 1]);
    expect(itemAt(it1, 2)).toEqual([5, 5]);
    expect(itemAt(it1, 3)).toEqual([5, 5]);
  });

  it("is a finding when an item moves with no set-state change", () => {
    const out = runGeometry({
      env: env({
        items: [item("CT-1", 1, 1, { "1": { x: 4, y: 1 } })],
        positions: {
          "0": { a: { x: 2, y: 2, facingDeg: 0 } },
          "1": { a: { x: 2, y: 2, facingDeg: 0 } },
        },
      }),
      panes: panes(2),
    });
    const bad = facts(out, "object_jump", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].object_id).toBe("CT-1");
    expect(bad[0].pane).toBe(1);
    expect(bad[0].data.metres).toBe(3);
  });

  it("is motivated when a set state changes value in the same pane", () => {
    const out = runGeometry({
      env: env({
        items: [item("CT-1", 1, 1, { "1": { x: 4, y: 1 } })],
        setStates: [state("cart", { "0": "parked", "1": "pushed aside" })],
        positions: {
          "0": { a: { x: 2, y: 2, facingDeg: 0 } },
          "1": { a: { x: 2, y: 2, facingDeg: 0 } },
        },
      }),
      panes: panes(2),
    });
    expect(facts(out, "object_jump", false)).toHaveLength(0);
    expect(facts(out, "object_jump", true)).toHaveLength(1);
  });

  it("ignores a move inside the drawing tolerance", () => {
    const out = runGeometry({
      env: env({
        items: [item("CT-1", 1, 1, { "1": { x: 1.1, y: 1 } })],
        positions: {
          "0": { a: { x: 2, y: 2, facingDeg: 0 } },
          "1": { a: { x: 2, y: 2, facingDeg: 0 } },
        },
      }),
      panes: panes(2),
    });
    expect(facts(out, "object_jump")).toHaveLength(0);
  });

  it("reads a set state's value in force and what changed", () => {
    const s = state("hatch", { "0": "closed", "3": "open" });
    expect(stateAt(s, 1)).toEqual({ value: "closed", from: 0 });
    expect(stateAt(s, 4)).toEqual({ value: "open", from: 3 });
    expect(setStateChangedAt([s], 2, 3)?.id).toBe("hatch");
    expect(setStateChangedAt([s], 3, 4)).toBe(null);
  });
});

// ── In frame ────────────────────────────────────────────────────────────────

describe("the in-frame check", () => {
  it("says a character beside the view is out of frame", () => {
    const out = runGeometry({
      env: env({
        positions: { "0": { a: { x: 5, y: 10, facingDeg: 0 }, b: { x: 25, y: 10.2, facingDeg: 0 } } },
        cameras: { "0": cam(5, 5, 90) },
      }),
      panes: panes(1),
    });
    const inFrame = facts(out, "in_frame");
    expect(inFrame).toHaveLength(2);
    expect(inFrame.find((f) => f.characters[0] === "a")!.data.in_frame).toBe(true);
    expect(inFrame.find((f) => f.characters[0] === "b")!.data.in_frame).toBe(false);
  });

  it("is a finding when the drawing and the frame disagree", () => {
    const base = {
      positions: { "0": { a: { x: 5, y: 10, facingDeg: 0 }, b: { x: 25, y: 10.2, facingDeg: 0 } } },
      cameras: { "0": cam(5, 5, 90) },
    };
    const drawnBoth = runGeometry({
      env: env(base),
      panes: panes(1),
      drawn: { "0": { characters: ["a", "b"] } },
    });
    const bad = facts(drawnBoth, "drawn_in_frame", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].characters).toEqual(["b"]);
    expect(bad[0].message).toContain("does not see");

    const drawnOne = runGeometry({
      env: env(base),
      panes: panes(1),
      drawn: { "0": { characters: ["a"] } },
    });
    expect(facts(drawnOne, "drawn_in_frame", false)).toHaveLength(0);
  });
});

// ── Drawn against expected ──────────────────────────────────────────────────

describe("drawn against expected", () => {
  const base = {
    positions: { "0": { a: { x: 5, y: 10, facingDeg: 0 }, b: { x: 5.6, y: 10, facingDeg: 0 } } },
    cameras: { "0": cam(5, 5, 90) },
  };

  it("compares the drawn shot size with the camera, from either report", () => {
    const out = runGeometry({
      env: env(base),
      panes: panes(1),
      drawn: { "0": { shot_framing: "CU", shot_grammar: "WS" } },
    });
    const bad = facts(out, "drawn_shot", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].data.reported_by).toBe("framing");
    expect(bad[0].data.expected).toBe("WS");
    expect(bad[0].data.drawn).toBe("CU");
    expect(bad[0].role).toBe("framing");
    expect(facts(out, "drawn_shot", true)).toHaveLength(1);
  });
  it("makes ONE fact when both reviewers read the same drawn shot", () => {
    const out = runGeometry({
      env: env(base),
      panes: panes(1),
      drawn: { "0": { shot_framing: "CU", shot_grammar: "CU" } },
    });
    const all = facts(out, "drawn_shot");
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe("drawn_shot:0:framing");
    expect(all[0].ok).toBe(false);
  });

  it("keeps the shot-grammar reviewer's own fact when it is the only report", () => {
    const out = runGeometry({
      env: env(base),
      panes: panes(1),
      drawn: { "0": { shot_grammar: "CU" } },
    });
    const all = facts(out, "drawn_shot");
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe("drawn_shot:0:shot_grammar");
  });


  it("compares the drawn angle and ignores a dutch angle", () => {
    const low = runGeometry({ env: env(base), panes: panes(1), drawn: { "0": { angle: "low" } } });
    expect(facts(low, "drawn_angle", false)).toHaveLength(1);
    const eye = runGeometry({ env: env(base), panes: panes(1), drawn: { "0": { angle: "eye" } } });
    expect(facts(eye, "drawn_angle", false)).toHaveLength(0);
    const dutch = runGeometry({ env: env(base), panes: panes(1), drawn: { "0": { angle: "dutch" } } });
    expect(facts(dutch, "drawn_angle")).toHaveLength(0);
  });

  it("compares which side of frame the first character is drawn on", () => {
    // Looking south, screen right is map west, so Ada (x 5) is to the RIGHT
    // of Bo (x 5.6).
    const right = runGeometry({ env: env(base), panes: panes(1), drawn: { "0": { side: "right" } } });
    expect(facts(right, "drawn_side", false)).toHaveLength(0);
    const left = runGeometry({ env: env(base), panes: panes(1), drawn: { "0": { side: "left" } } });
    const bad = facts(left, "drawn_side", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].data.expected).toBe("right");
  });

  it("does not call a side when the two characters overlap in frame", () => {
    const stacked = {
      positions: { "0": { a: { x: 5, y: 10, facingDeg: 0 }, b: { x: 5, y: 11, facingDeg: 0 } } },
      cameras: { "0": cam(5, 5, 90) },
    };
    const out = runGeometry({ env: env(stacked), panes: panes(1), drawn: { "0": { side: "left" } } });
    expect(facts(out, "drawn_side")).toHaveLength(0);
  });
});

// ── Scope ───────────────────────────────────────────────────────────────────

describe("the scope", () => {
  it("answers only about the panes in scope, reading the pane before them", () => {
    const out = runGeometry({
      env: env({
        positions: {
          "0": { a: { x: 4, y: 5, facingDeg: 0 }, b: { x: 6, y: 5, facingDeg: 0 } },
          "1": { a: { x: 4, y: 5, facingDeg: 0 }, b: { x: 6, y: 5, facingDeg: 0 } },
        },
        cameras: { "0": cam(5, 2, 90), "1": cam(5, 8, -90) },
      }),
      panes: panes(2),
      scope: [1],
    });
    expect(out.panes).toEqual([1]);
    expect(out.facts.every((f) => f.pane === 1)).toBe(true);
    // The pair check still saw pane 0, so the crossing is found.
    expect(facts(out, "line_180", false)).toHaveLength(1);
  });

  it("says what the model does not hold yet", () => {
    const out = runGeometry({ env: emptyEnv("r1", 1, AT), panes: panes(2) });
    expect(out.facts).toHaveLength(0);
    expect(out.missing.join(" ")).toContain("no room");
    expect(out.missing.join(" ")).toContain("no wall");
    expect(out.missing.join(" ")).toContain("no character");
    expect(out.missing.join(" ")).toContain("no pane camera for P1, P2");
  });
});

// ── The mockup scenario ─────────────────────────────────────────────────────

describe("the mockup scenario", () => {
  const out = runGeometry({
    env: mockEnv(),
    panes: mockPanes(),
    drawn: {
      // design/f-reviewer-views.html: SHOT0[4] = "CU" and ANG[8] = "Low angle".
      "4": { shot_framing: "CU" },
      "8": { angle: "low" },
    },
  });

  it("breaks the 180° line exactly once, at S4-01 → S4-02", () => {
    const bad = facts(out, "line_180", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(1);
    expect(bad[0].data.previous_label).toBe("S4-01");
    expect(bad[0].message).toContain("Mara");
    expect(bad[0].message).toContain("Ilo");
  });

  it("walks Ilo through bulkhead W-12 between S4-07 and S4-08, and nothing else", () => {
    const bad = facts(out, "route_wall", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(7);
    expect(bad[0].characters).toEqual(["ilo"]);
    expect(bad[0].wall_id).toBe("W-12");
    // It crosses x = 20 at y 4.84, inside W-12 (4.7…7) and past door D-3
    // (3.4…4.7).
    expect(bad[0].map_pin?.[0]).toBeCloseTo(20, 6);
    expect(bad[0].map_pin?.[1]).toBeCloseTo(4.84, 2);
  });

  it("lets both characters through the hatch D-2 gap at x = 8", () => {
    const clear = facts(out, "route_wall", true);
    // S4-02 → S4-03 (Mara) and S4-03 → S4-04 (Ilo) both cross x = 8.
    expect(clear.find((f) => f.pane === 2 && f.characters[0] === "mara")).toBeTruthy();
    expect(clear.find((f) => f.pane === 3 && f.characters[0] === "ilo")).toBeTruthy();
  });

  it("keeps every pane camera inside a room", () => {
    expect(facts(out, "camera_room", false)).toHaveLength(0);
    expect(facts(out, "camera_room", true)).toHaveLength(12);
  });

  it("expects a medium shot in S4-05, where the pane is drawn as a close-up", () => {
    expect(out.expected_shot["4"]).toBe("MS");
    const bad = facts(out, "drawn_shot", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(4);
    expect(bad[0].data.drawn).toBe("CU");
    expect(bad[0].data.expected).toBe("MS");
    // The camera stands 4 m from the midpoint of the two characters, which
    // puts the nearer of them 3.62 m away.
    expect(Number(bad[0].data.nearest_metres)).toBeCloseTo(3.62, 2);
    expect(bad[0].message).toContain("55°");
  });

  it("expects eye level in S4-09, where the pane is drawn from a low angle", () => {
    const bad = facts(out, "drawn_angle", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(8);
    expect(bad[0].data.expected).toBe("eye");
  });

  it("finds Mara and Ilo talking through W-12 in S4-07", () => {
    const bad = facts(out, "sightline", false);
    expect(bad).toHaveLength(1);
    expect(bad[0].pane).toBe(6);
    expect(bad[0].wall_id).toBe("W-12");
  });

  it("has no object jump, because no item is moved in the mockup", () => {
    expect(facts(out, "object_jump")).toHaveLength(0);
  });

  it("knows nothing is missing from the model", () => {
    expect(out.missing).toEqual([]);
    expect(out.panes).toHaveLength(12);
  });
});
