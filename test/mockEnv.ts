// The mockup's scenario as an environment model (PLAN.md, Testing: "the
// mockup's scenario"). Every number here is copied from
// design/f-reviewer-views.html, which is the reference implementation of the
// geometry: ROOMS, WALLS, DOORS, OBJ, MR (Mara's route), IR (Ilo's route) and
// CAMDEF (the pane cameras).
//
// The mockup places each pane camera at a distance `d` and an angle `a` around
// the midpoint of the two characters, looking at that midpoint 0.1 × d lower
// than the 1.5 m eye. In the plugin's own camera shape that is a yaw of
// a + 180° (the camera looks back at the midpoint) and a pitch of
// −atan(0.1) ≈ −5.71°, which reproduces the mockup's `paneCam` exactly.

import { type EnvModel, type EnvCamera } from "../src/types";

export const MOCK_ROOMS = [
  { id: "A", name: "Airlock A", x: 0, y: 0, w: 8, h: 9 },
  { id: "C", name: "Corridor C", x: 8, y: 2, w: 12, h: 5 },
  { id: "O", name: "Ops Room", x: 20, y: 0, w: 10, h: 10 },
  { id: "S", name: "Storage", x: 0, y: 9, w: 8, h: 5 },
];

/// Wall SEGMENTS. Several share an id, and the gaps between them are the
/// openings: x = 8 is open from y 4 to 5.5 (hatch D-2) and x = 20 from y 3.4
/// to 4.7 (door D-3).
export const MOCK_WALLS: [string, number, number, number, number][] = [
  ["W-1", 0, 0, 8, 0],
  ["W-2", 0, 0, 0, 9],
  ["W-3", 0, 9, 3, 9],
  ["W-3", 4.5, 9, 8, 9],
  ["W-4", 8, 0, 8, 2],
  ["W-4", 8, 2, 8, 4],
  ["W-4", 8, 5.5, 8, 7],
  ["W-4", 8, 7, 8, 9],
  ["W-5", 8, 2, 20, 2],
  ["W-6", 8, 7, 20, 7],
  ["W-7", 20, 0, 20, 3.4],
  ["W-12", 20, 4.7, 20, 7],
  ["W-7", 20, 7, 20, 10],
  ["W-8", 20, 0, 30, 0],
  ["W-9", 30, 0, 30, 10],
  ["W-10", 20, 10, 30, 10],
  ["W-11", 0, 9, 0, 14],
  ["W-13", 0, 14, 8, 14],
  ["W-14", 8, 9, 8, 14],
];

export const MOCK_DOORS: [string, string, number, number, number, number][] = [
  ["D-2", "hatch", 8, 4, 8, 5.5],
  ["D-3", "door", 20, 3.4, 20, 4.7],
  ["D-4", "door", 3, 9, 4.5, 9],
];

export const MOCK_ITEMS: [string, string, string, number, number, number, number, number][] = [
  ["L-1", "Locker", "A", 0.3, 0.3, 1.2, 0.6, 2],
  ["B-1", "Bench", "A", 3, 0.4, 2.4, 0.5, 0.45],
  ["R-1", "Suit rack", "A", 0.3, 6.5, 0.6, 2, 1.9],
  ["HV-03", "Valve", "A", 7.4, 4.1, 0.3, 0.3, 1.2],
  ["P-4", "Crate", "A", 5.5, 7.2, 1, 1, 0.8],
  ["E-1", "Extinguisher", "C", 12, 2.1, 0.25, 0.25, 0.6],
  ["CT-1", "Cart", "C", 15, 6, 1.2, 0.7, 0.9],
  ["K-1", "Console", "O", 22, 0.3, 2.5, 0.8, 1.1],
  ["K-2", "Console", "O", 26, 0.3, 2.5, 0.8, 1.1],
  ["T-1", "Table", "O", 24, 4.5, 2.5, 1.4, 0.75],
  ["CH-1", "Chair", "O", 23.3, 4.95, 0.5, 0.5, 0.9],
  ["CH-2", "Chair", "O", 26.7, 4.95, 0.5, 0.5, 0.9],
  ["SC-1", "Wall screen", "O", 29.7, 3, 0.2, 3, 2.2],
  ["S-1", "Shelf", "S", 0.3, 9.4, 0.5, 3.5, 2],
  ["S-2", "Shelf", "S", 7.2, 9.4, 0.5, 3.5, 2],
  ["P-9", "Crate", "S", 3, 12, 1.2, 1.2, 1],
];

/// Mara's position in each pane, and Ilo's (the mockup's `IR`, Mara shifted
/// 1.1 m west and 0.6 m south).
export const MOCK_MARA: [number, number][] = [
  [3, 5],
  [6, 5],
  [9, 4.7],
  [12, 4.5],
  [15, 4.6],
  [18, 4.4],
  [21, 4.2],
  [23, 5],
  [25, 6],
  [26, 7],
  [25, 8],
  [24, 8],
];

export const MOCK_ILO: [number, number][] = MOCK_MARA.map(([x, y]) => [x - 1.1, y + 0.6]);

/// `[angle° around the midpoint, distance in metres]` per pane.
export const MOCK_CAMDEF: [number, number][] = [
  [20, 2],
  [300, 3],
  [160, 3],
  [270, 2],
  [200, 4],
  [180, 4],
  [300, 3],
  [250, 3.5],
  [200, 3],
  [270, 4],
  [230, 4],
  [160, 1.6],
];

export const MOCK_PANE_COUNT = 12;
export const MOCK_FOV_DEG = 55;
export const MOCK_ASPECT = 400 / 240;
/// The mockup's camera drops 0.1 m of height per metre of distance.
export const MOCK_PITCH_DEG = -(Math.atan(0.1) * 180) / Math.PI;

export const MOCK_PANES = MOCK_MARA.map((_, i) => `S4-${String(i + 1).padStart(2, "0")}`);

/// The pane camera of the mockup's pane `i`, in the plugin's camera shape.
export function mockCamera(i: number): EnvCamera {
  const [a, d] = MOCK_CAMDEF[i];
  const mx = (MOCK_MARA[i][0] + MOCK_ILO[i][0]) / 2;
  const my = (MOCK_MARA[i][1] + MOCK_ILO[i][1]) / 2;
  const r = (a * Math.PI) / 180;
  const x = mx + d * Math.cos(r);
  const y = my + d * Math.sin(r);
  // The camera looks back at the midpoint: yaw is the angle it stands at,
  // turned around. Kept in (−180, 180].
  let yawDeg = a + 180;
  while (yawDeg > 180) yawDeg -= 360;
  while (yawDeg <= -180) yawDeg += 360;
  return {
    x,
    y,
    z: 1.5,
    yawDeg,
    pitchDeg: MOCK_PITCH_DEG,
    fovDeg: MOCK_FOV_DEG,
    aspect: MOCK_ASPECT,
  };
}

/// The whole mockup scenario as a committed model of revision `envRev`.
export function mockEnv(envRev = 1): EnvModel {
  const positions: EnvModel["positions"] = {};
  const cameras: EnvModel["cameras"] = {};
  for (let i = 0; i < MOCK_PANE_COUNT; i++) {
    positions[String(i)] = {
      mara: { x: MOCK_MARA[i][0], y: MOCK_MARA[i][1], facingDeg: 0 },
      ilo: { x: MOCK_ILO[i][0], y: MOCK_ILO[i][1], facingDeg: 180 },
    };
    cameras[String(i)] = mockCamera(i);
  }
  const at = "2026-12-12T00:00:00.000Z";
  return {
    run_id: "r-mock",
    env_rev: envRev,
    committed: true,
    rooms: MOCK_ROOMS.map((r) => ({ ...r, level: 0 })),
    walls: MOCK_WALLS.map(([id, x1, y1, x2, y2]) => ({ id, x1, y1, x2, y2, height: 2.6 })),
    doors: MOCK_DOORS.map(([id, kind, x1, y1, x2, y2]) => ({
      id,
      kind: kind as "door" | "hatch" | "window",
      x1,
      y1,
      x2,
      y2,
      statesByPane: {},
    })),
    items: MOCK_ITEMS.map(([id, name, room, x, y, w, d, h]) => ({
      id,
      name,
      room,
      x,
      y,
      w,
      d,
      h,
      rotationDeg: 0,
      source: "mockup",
      provisional: false,
      positionsByPane: null,
    })),
    characters: [
      { id: "mara", name: "Mara", heightM: 1.75, colour: "#5ec8ff" },
      { id: "ilo", name: "Ilo", heightM: 1.75, colour: "#c38bff" },
    ],
    positions,
    cameras,
    setStates: [],
    required: [],
    split_rooms: [],
    edited_by: [],
    created_at: at,
    updated_at: at,
  };
}

/// The pane list the engine takes, for the mockup's one scene.
export function mockPanes(): { index: number; label: string; scene: string }[] {
  return MOCK_PANES.map((label, index) => ({ index, label, scene: "S4" }));
}

/// The same model as an `sbr_env_upsert` argument object, so a test can build
/// it through the real tool and exercise its validation.
export function mockUpsertArgs(): Record<string, unknown> {
  const env = mockEnv();
  const positions: Record<string, unknown> = {};
  for (const [pane, cast] of Object.entries(env.positions)) positions[pane] = cast;
  return {
    rooms: env.rooms,
    walls: env.walls,
    doors: env.doors.map((d) => ({ ...d, statesByPane: undefined })),
    items: env.items.map((i) => ({ ...i, positionsByPane: undefined })),
    characters: env.characters,
    positions,
    cameras: env.cameras,
  };
}
