// The computed checks (PLAN.md, Geometry Engine). Pure TypeScript: it is
// handed an environment model and a pane list and answers with FACTS — one
// per thing it could decide, whether or not anything is wrong. The facts that
// are not `ok` become computed findings (src/geo.ts); the rest are what a
// `sbr_brief` and `sbr_geo_checks` show the reviewer so it can confirm them
// against the drawing.
//
// | Check            | Rule                                                   |
// | ---------------- | ------------------------------------------------------ |
// | `line_180`       | the sign of (B − A) × (camera − A) changes between      |
// |                  | consecutive panes of the same scene for the same pair  |
// | `route_wall`     | the segment from a character's position in pane n−1 to  |
// |                  | pane n properly crosses a wall segment                 |
// | `sightline`      | the segment between two characters crosses a wall      |
// | `camera_room`    | the camera lies inside some room                       |
// | `object_jump`    | an item moves between panes with no set-state change   |
// | `expected_shot`  | the shot size the pane camera implies                  |
// | `in_frame`       | whether each character's projected box is in frame     |
// | `drawn_shot`     | the drawn shot size against the expected one           |
// | `drawn_angle`    | the drawn camera angle against the camera              |
// | `drawn_in_frame` | the characters the drawing shows against the frame     |
// | `lens_contact`   | a tight pane whose subject faces the lens (within      |
// |                  | FRONTAL_DEG of the bearing to the camera)              |
// | `frontal_run`    | FRONTAL_RUN_MIN or more tight frontal panes in a row   |
// | `camera_inside`  | the camera stands within CAMERA_INSIDE_M of a character |
// | `height_mismatch`| two characters' drawn height ratio is more than        |
// |                  | HEIGHT_TOLERANCE off the ratio the camera projects     |
//
//
// A pair check is reported on the LATER pane, which is the pane a reviewer is
// looking at when it is told about it.

import {
  type EnvCamera,
  type EnvCharacter,
  type EnvItem,
  type EnvModel,
  type EnvPosition,
  type EnvSetState,
  type Severity,
  LIMITS,
} from "../types";
import {
  type Basis,
  type Frame,
  type Projected,
  type ShotSize,
  DEFAULT_CHAR_HEIGHT,
  cameraBasis,
  frameOf,
  projectCharacter,
  shotOf,
} from "./camera";
import { crossPoint, roomOf, segHits, sideOf } from "./plan";
import { type Vec2, dist2, round } from "./vec";

// ── Shapes ──────────────────────────────────────────────────────────────────

export const GEO_CHECKS = [
  "line_180",
  "route_wall",
  "sightline",
  "camera_room",
  "object_jump",
  "expected_shot",
  "in_frame",
  "drawn_shot",
  "drawn_angle",
  "drawn_side",
  "drawn_in_frame",
  "lens_contact",
  "frontal_run",
  "camera_inside",
  "height_mismatch",
] as const;
export type GeoCheck = (typeof GEO_CHECKS)[number];

/// Which role a computed finding is filed under (PLAN.md: computed findings
/// are attributed to `geospatial` or `framing`). Everything decided on the
/// 2D plan is the geospatial reviewer's; everything decided by projecting
/// through the pane camera is the framing reviewer's.
export type GeoRole = "geospatial" | "framing" | "shot_grammar" | "character";

export const CHECK_ROLE: Record<GeoCheck, GeoRole> = {
  line_180: "geospatial",
  route_wall: "geospatial",
  sightline: "geospatial",
  camera_room: "geospatial",
  object_jump: "geospatial",
  expected_shot: "framing",
  in_frame: "framing",
  drawn_shot: "framing",
  drawn_angle: "framing",
  drawn_side: "framing",
  drawn_in_frame: "framing",
  lens_contact: "framing",
  frontal_run: "shot_grammar",
  camera_inside: "framing",
  height_mismatch: "character",
};

/// Severity of a check that fails. A route through a wall cannot be drawn at
/// all, so it is a BLOCKER; everything else must change but can be drawn.
export const CHECK_SEVERITY: Record<GeoCheck, Severity> = {
  line_180: "MAJOR",
  route_wall: "BLOCKER",
  sightline: "MAJOR",
  camera_room: "MAJOR",
  object_jump: "MAJOR",
  expected_shot: "MINOR",
  in_frame: "MINOR",
  drawn_shot: "MAJOR",
  drawn_angle: "MAJOR",
  drawn_side: "MAJOR",
  drawn_in_frame: "MAJOR",
  lens_contact: "MAJOR",
  frontal_run: "MAJOR",
  camera_inside: "MAJOR",
  height_mismatch: "MAJOR",
};

export interface GeoFact {
  /// Stable id of the FACT (not of a finding): the same model and the same
  /// panes always produce the same id, which is how a computed finding is
  /// recorded once and only once (`Finding.computed_id`).
  id: string;
  check: GeoCheck;
  role: GeoRole;
  pane: number;
  /// False when this is a problem: those become computed findings.
  ok: boolean;
  severity: Severity;
  message: string;
  evidence: string;
  fix: string;
  map_pin: [number, number] | null;
  object_id: string | null;
  wall_id: string | null;
  /// Character ids the fact is about.
  characters: string[];
  /// The numbers behind it, for the brief and the page.
  data: Record<string, unknown>;
}

export interface GeoPane {
  index: number;
  label: string;
  scene: string;
  /// Write mode: the shot-plan row's shot size and motivation (absent in
  /// review mode, where only a drawn shot is known).
  shot?: string | null;
  motivation?: string | null;
}

/// What the drawing shows, from the `framing` and `shot_grammar` reports. The
/// engine cannot see a drawing; these are the only values it is given.
export interface GeoDrawn {
  /// `framing.panes[].shot` and `shot_grammar.panes[].shot`.
  shot_framing?: ShotSize | null;
  shot_grammar?: ShotSize | null;
  /// `framing.panes[].angle`.
  angle?: string | null;
  /// `shot_grammar.panes[].side`: which side of frame the FIRST character of
  /// the model is drawn on.
  side?: string | null;
  /// `framing.panes[].characters`: the characters the drawing shows.
  characters?: string[] | null;
  /// `character.panes[].heights`: where each character's head top and feet
  /// are DRAWN, as 0–1 fractions of the pane height, by model id.
  heights?: Record<string, { top: number; bottom: number }> | null;
}

export interface GeoInput {
  env: EnvModel;
  panes: GeoPane[];
  /// Pane index (as a string key) → what the drawing shows.
  drawn?: Record<string, GeoDrawn> | null;
  /// Only facts about these panes are returned (a review's scope). Every
  /// pane when absent — earlier panes are still READ, because a pair check
  /// needs the pane before it.
  scope?: number[] | null;
}

export interface GeoOutput {
  env_rev: number;
  facts: GeoFact[];
  /// Pane index (as a string key) → the shot size the camera implies.
  expected_shot: Record<string, ShotSize>;
  /// Facts that are not `ok`.
  problems: number;
  panes: number[];
  /// What the model does not say yet, so a reviewer is not left waiting for a
  /// result that cannot come.
  missing: string[];
}

// ── Model accessors ─────────────────────────────────────────────────────────

function key(pane: number): string {
  return String(pane);
}

function cameraOf(env: EnvModel, pane: number): EnvCamera | null {
  const c = env.cameras?.[key(pane)];
  return c && typeof c.x === "number" ? c : null;
}

function positionsOf(env: EnvModel, pane: number): Record<string, EnvPosition> {
  const p = env.positions?.[key(pane)];
  return p && typeof p === "object" ? p : {};
}

function posOf(env: EnvModel, pane: number, character: string): Vec2 | null {
  const p = positionsOf(env, pane)[character];
  return p && typeof p.x === "number" ? [p.x, p.y] : null;
}

/// Characters with a position in this pane, in the model's own order.
function castOf(env: EnvModel, pane: number): EnvCharacter[] {
  const here = positionsOf(env, pane);
  return (env.characters ?? []).filter((c) => here[c.id]);
}

function nameOf(env: EnvModel, id: string): string {
  return (env.characters ?? []).find((c) => c.id === id)?.name || id;
}

function heightOf(env: EnvModel, id: string): number {
  const h = (env.characters ?? []).find((c) => c.id === id)?.heightM;
  return typeof h === "number" && h > 0 ? h : DEFAULT_CHAR_HEIGHT;
}

function labelOf(panes: GeoPane[], pane: number): string {
  return panes.find((p) => p.index === pane)?.label ?? `pane ${pane}`;
}

/// Panes grouped by scene, each in storyboard order. A pair check only looks
/// at consecutive panes of the SAME scene: a cut to another scene is not a
/// walk and not a continuous eyeline.
export function scenes(panes: GeoPane[]): number[][] {
  const groups = new Map<string, number[]>();
  for (const p of [...panes].sort((a, b) => a.index - b.index)) {
    const g = groups.get(p.scene) ?? [];
    g.push(p.index);
    groups.set(p.scene, g);
  }
  return [...groups.values()];
}

/// The value a set state has in force at a pane: the latest value recorded at
/// or before it.
export function stateAt(state: EnvSetState, pane: number): { value: string | null; from: number | null } {
  let best: { value: string; from: number } | null = null;
  for (const [k, v] of Object.entries(state.valuesByPane ?? {})) {
    const at = Number(k);
    if (!Number.isInteger(at) || at > pane) continue;
    if (!best || at > best.from) best = { value: String(v), from: at };
  }
  return best ? { value: best.value, from: best.from } : { value: null, from: null };
}

/// Where an item stands at a pane: its latest per-pane position at or before
/// that pane, else its base position.
export function itemAt(item: EnvItem, pane: number): Vec2 {
  let best: { pos: Vec2; from: number } | null = null;
  for (const [k, v] of Object.entries(item.positionsByPane ?? {})) {
    const at = Number(k);
    if (!Number.isInteger(at) || at > pane || !v || typeof v.x !== "number") continue;
    if (!best || at > best.from) best = { pos: [v.x, v.y], from: at };
  }
  return best ? best.pos : [item.x, item.y];
}

/// How far an item may differ between two panes before it counts as a jump:
/// a drawing is not a survey.
export const JUMP_TOLERANCE_M = 0.25;

// ── 180° line ───────────────────────────────────────────────────────────────

export function check180(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;
  for (const group of scenes(panes)) {
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1];
      const cur = group[i];
      const camPrev = cameraOf(env, prev);
      const camCur = cameraOf(env, cur);
      if (!camPrev || !camCur) continue;
      const cast = castOf(env, cur).filter((c) => posOf(env, prev, c.id));
      for (let a = 0; a < cast.length; a++) {
        for (let b = a + 1; b < cast.length; b++) {
          const idA = cast[a].id;
          const idB = cast[b].id;
          const sPrev = sideOf(posOf(env, prev, idA)!, posOf(env, prev, idB)!, [camPrev.x, camPrev.y]);
          const sCur = sideOf(posOf(env, cur, idA)!, posOf(env, cur, idB)!, [camCur.x, camCur.y]);
          const decided = sPrev !== 0 && sCur !== 0;
          const broken = decided && sPrev !== sCur;
          out.push({
            id: `line_180:${cur}:${idA}|${idB}`,
            check: "line_180",
            role: CHECK_ROLE.line_180,
            pane: cur,
            ok: !broken,
            severity: CHECK_SEVERITY.line_180,
            message: broken
              ? `Camera crosses the 180° line between ${nameOf(env, idA)} and ${nameOf(env, idB)} ` +
                `from ${labelOf(panes, prev)} to ${labelOf(panes, cur)}`
              : `The camera stays on one side of the ${nameOf(env, idA)}–${nameOf(env, idB)} line ` +
                `from ${labelOf(panes, prev)} to ${labelOf(panes, cur)}`,
            evidence: decided
              ? `On the plan the camera is on side ${sPrev} of the axis in ${labelOf(panes, prev)} and ` +
                `on side ${sCur} in ${labelOf(panes, cur)}.`
              : "The camera lies on the axis itself, so the side cannot be told.",
            fix: broken
              ? "Move the camera back to the side it was on, or add a cut that motivates the crossing " +
                "(a neutral shot, a character turn or an on-screen move)."
              : "",
            map_pin: [camCur.x, camCur.y],
            object_id: null,
            wall_id: null,
            characters: [idA, idB],
            data: {
              previous_pane: prev,
              previous_label: labelOf(panes, prev),
              side_before: sPrev,
              side_after: sCur,
              decided,
            },
          });
        }
      }
    }
  }
}

// ── Route vs walls ──────────────────────────────────────────────────────────

export function checkRoutes(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;
  for (const group of scenes(panes)) {
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1];
      const cur = group[i];
      for (const c of castOf(env, cur)) {
        const from = posOf(env, prev, c.id);
        const to = posOf(env, cur, c.id);
        if (!from || !to) continue;
        const hits = segHits(from, to, env.walls ?? []);
        if (!hits.length) {
          out.push({
            id: `route_wall:${cur}:${c.id}`,
            check: "route_wall",
            role: CHECK_ROLE.route_wall,
            pane: cur,
            ok: true,
            severity: CHECK_SEVERITY.route_wall,
            message: `${c.name}'s route ${labelOf(panes, prev)} → ${labelOf(panes, cur)} clears every wall`,
            evidence: `${round(dist2(from, to))} m on the plan, through no wall segment.`,
            fix: "",
            map_pin: to,
            object_id: null,
            wall_id: null,
            characters: [c.id],
            data: { previous_pane: prev, metres: round(dist2(from, to)) },
          });
          continue;
        }
        for (const w of hits) {
          const at = crossPoint(from, to, w);
          out.push({
            id: `route_wall:${cur}:${c.id}:${w.id}`,
            check: "route_wall",
            role: CHECK_ROLE.route_wall,
            pane: cur,
            ok: false,
            severity: CHECK_SEVERITY.route_wall,
            message:
              `${c.name}'s route ${labelOf(panes, prev)} → ${labelOf(panes, cur)} passes through ` +
              `wall ${w.id}`,
            evidence:
              `On the plan the straight line from (${round(from[0])}, ${round(from[1])}) to ` +
              `(${round(to[0])}, ${round(to[1])}) crosses ${w.id} ` +
              (at ? `at (${round(at[0])}, ${round(at[1])})` : "between its ends") +
              ". Openings are gaps between wall segments, so a door would not be a crossing.",
            fix:
              `Route ${c.name} through an opening, or move one of the two positions. If there is a ` +
              `door in ${w.id} the environment model is missing it.`,
            map_pin: at ?? to,
            object_id: null,
            wall_id: w.id,
            characters: [c.id],
            data: { previous_pane: prev, from, to, metres: round(dist2(from, to)) },
          });
        }
      }
    }
  }
}

// ── Sightlines ──────────────────────────────────────────────────────────────

export function checkSightlines(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;
  for (const p of panes) {
    const cast = castOf(env, p.index);
    for (let a = 0; a < cast.length; a++) {
      for (let b = a + 1; b < cast.length; b++) {
        const from = posOf(env, p.index, cast[a].id)!;
        const to = posOf(env, p.index, cast[b].id)!;
        const hits = segHits(from, to, env.walls ?? []);
        const w = hits[0] ?? null;
        out.push({
          id: `sightline:${p.index}:${cast[a].id}|${cast[b].id}`,
          check: "sightline",
          role: CHECK_ROLE.sightline,
          pane: p.index,
          ok: !w,
          severity: CHECK_SEVERITY.sightline,
          message: w
            ? `${cast[a].name} and ${cast[b].name} cannot see each other in ${p.label}: ` +
              `wall ${w.id} is between them`
            : `${cast[a].name} and ${cast[b].name} have a clear sightline in ${p.label}`,
          evidence:
            `They stand ${round(dist2(from, to))} m apart on the plan` +
            (w ? `, with ${w.id} across the line between them.` : ", with no wall between them."),
          fix: w
            ? "Move one of them, or draw the pane so they are not looking at each other through the wall."
            : "",
          map_pin: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2],
          object_id: null,
          wall_id: w?.id ?? null,
          characters: [cast[a].id, cast[b].id],
          data: { metres: round(dist2(from, to)) },
        });
      }
    }
  }
}

// ── Camera inside a room ────────────────────────────────────────────────────

export function checkCameras(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;
  for (const p of panes) {
    const cam = cameraOf(env, p.index);
    if (!cam) continue;
    const room = roomOf([cam.x, cam.y], env.rooms ?? []);
    out.push({
      id: `camera_room:${p.index}`,
      check: "camera_room",
      role: CHECK_ROLE.camera_room,
      pane: p.index,
      ok: !!room,
      severity: CHECK_SEVERITY.camera_room,
      message: room
        ? `The ${p.label} camera stands in ${room.name}`
        : `The ${p.label} camera stands outside every room on the plan`,
      evidence: `It is at (${round(cam.x)}, ${round(cam.y)}) at ${round(cam.z)} m, ${round(cam.fovDeg)}° lens.`,
      fix: room
        ? ""
        : "Move the camera into a room, or add the room it is standing in (a corridor, an airlock) " +
          "to the environment model.",
      map_pin: [cam.x, cam.y],
      object_id: null,
      wall_id: null,
      characters: [],
      data: { room: room?.id ?? null, x: cam.x, y: cam.y, z: cam.z },
    });
  }
}

// ── Object jumps ────────────────────────────────────────────────────────────

/// Did any set state change value at `pane` (compared with the value in force
/// at `prev`)? That is what makes a moved item motivated.
export function setStateChangedAt(states: EnvSetState[], prev: number, pane: number): EnvSetState | null {
  for (const s of states ?? []) {
    const at = stateAt(s, pane);
    const before = stateAt(s, prev);
    if (at.from === pane && at.value !== before.value) return s;
  }
  return null;
}

export function checkObjectJumps(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;
  for (const group of scenes(panes)) {
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1];
      const cur = group[i];
      for (const item of env.items ?? []) {
        const before = itemAt(item, prev);
        const now = itemAt(item, cur);
        const moved = dist2(before, now);
        if (moved <= JUMP_TOLERANCE_M) continue;
        const state = setStateChangedAt(env.setStates ?? [], prev, cur);
        out.push({
          id: `object_jump:${cur}:${item.id}`,
          check: "object_jump",
          role: CHECK_ROLE.object_jump,
          pane: cur,
          ok: !!state,
          severity: CHECK_SEVERITY.object_jump,
          message: state
            ? `${item.name} (${item.id}) moves ${round(moved)} m into ${labelOf(panes, cur)}, which ` +
              `set state ${state.id} accounts for`
            : `${item.name} (${item.id}) moves ${round(moved)} m between ${labelOf(panes, prev)} and ` +
              `${labelOf(panes, cur)} with no set-state change recorded`,
          evidence:
            `On the plan it stands at (${round(before[0])}, ${round(before[1])}) in ` +
            `${labelOf(panes, prev)} and at (${round(now[0])}, ${round(now[1])}) in ` +
            `${labelOf(panes, cur)}.`,
          fix: state
            ? ""
            : "Either put the item back where it was, or record the set state that moves it (with " +
              "the beat that motivates it) so the move is part of the story.",
          map_pin: now,
          object_id: item.id,
          wall_id: null,
          characters: [],
          data: {
            previous_pane: prev,
            metres: round(moved),
            from: before,
            to: now,
            set_state: state?.id ?? null,
          },
        });
      }
    }
  }
}

// ── Expected shot size and in-frame ─────────────────────────────────────────

export interface PaneProjection {
  pane: number;
  cam: EnvCamera;
  basis: Basis;
  frame: Frame;
  /// Character id → its projection.
  cast: { id: string; name: string; p: Projected }[];
  /// Largest frame-height fraction any character fills.
  fraction: number;
  shot: ShotSize;
}

export function projectPane(env: EnvModel, pane: number): PaneProjection | null {
  const cam = cameraOf(env, pane);
  if (!cam) return null;
  const basis = cameraBasis(cam);
  const frame = frameOf(cam);
  const cast = castOf(env, pane).map((c) => ({
    id: c.id,
    name: c.name,
    p: projectCharacter(basis, frame, posOf(env, pane, c.id)!, heightOf(env, c.id)),
  }));
  let fraction = 0;
  for (const c of cast) fraction = Math.max(fraction, c.p.fraction);
  return { pane, cam, basis, frame, cast, fraction, shot: shotOf(fraction) };
}

/// The camera angle the model implies. `dutch` is never expected: the model
/// has no roll, so a drawn dutch angle is not compared.
export function expectedAngle(cam: EnvCamera): "low" | "eye" | "high" | "overhead" {
  if (cam.pitchDeg >= 15) return "low";
  if (cam.pitchDeg <= -45) return "overhead";
  if (cam.pitchDeg <= -15) return "high";
  if (cam.z <= 1.0) return "low";
  if (cam.z >= 2.2) return "high";
  return "eye";
}

export function checkShots(input: GeoInput, out: GeoFact[], expected: Record<string, ShotSize>): void {
  const { env, panes } = input;
  for (const p of panes) {
    const pr = projectPane(env, p.index);
    if (!pr) continue;
    const nearest = pr.cast.length
      ? Math.min(...pr.cast.map((c) => dist2([pr.cam.x, pr.cam.y], posOf(env, p.index, c.id)!)))
      : 0;
    if (pr.cast.length) expected[key(p.index)] = pr.shot;
    out.push({
      id: `expected_shot:${p.index}`,
      check: "expected_shot",
      role: CHECK_ROLE.expected_shot,
      pane: p.index,
      ok: true,
      severity: CHECK_SEVERITY.expected_shot,
      message: pr.cast.length
        ? `${p.label}: the camera implies a ${pr.shot}`
        : `${p.label}: no character is placed, so no shot size can be computed`,
      evidence: pr.cast.length
        ? `The nearest character is ${round(nearest)} m away through a ${round(pr.cam.fovDeg)}° lens ` +
          `and fills ${round(pr.fraction)} of the frame height.`
        : "",
      fix: "",
      map_pin: [pr.cam.x, pr.cam.y],
      object_id: null,
      wall_id: null,
      characters: pr.cast.map((c) => c.id),
      data: {
        shot: pr.shot,
        fraction: round(pr.fraction, 3),
        nearest_metres: round(nearest),
        fov_deg: round(pr.cam.fovDeg),
        angle: expectedAngle(pr.cam),
        per_character: pr.cast.map((c) => ({
          character: c.id,
          fraction: round(c.p.fraction, 3),
          shot: shotOf(c.p.fraction),
          box: c.p.box ? c.p.box.map((n) => round(n, 3)) : null,
          in_frame: c.p.in_frame,
        })),
      },
    });
  }
}

export function checkInFrame(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;
  for (const p of panes) {
    const pr = projectPane(env, p.index);
    if (!pr) continue;
    for (const c of pr.cast) {
      out.push({
        id: `in_frame:${p.index}:${c.id}`,
        check: "in_frame",
        role: CHECK_ROLE.in_frame,
        pane: p.index,
        ok: true,
        severity: CHECK_SEVERITY.in_frame,
        message: c.p.in_frame
          ? `${c.name} falls inside the ${p.label} frame`
          : `${c.name} falls OUTSIDE the ${p.label} frame`,
        evidence: c.p.box
          ? `Projected box [${c.p.box.map((n) => round(n, 2)).join(", ")}] in a frame ` +
            `${round(pr.frame.W, 2)} wide and 1 high.`
          : "The character is behind the camera, so it cannot be projected.",
        fix: "",
        map_pin: posOf(env, p.index, c.id),
        object_id: null,
        wall_id: null,
        characters: [c.id],
        data: {
          in_frame: c.p.in_frame,
          box: c.p.box ? c.p.box.map((n) => round(n, 3)) : null,
          fraction: round(c.p.fraction, 3),
        },
      });
    }
  }
}

// ── Drawn against expected ──────────────────────────────────────────────────

const SHOT_ORDER: ShotSize[] = ["ECU", "CU", "MCU", "MS", "WS", "EWS"];

/// How many steps apart two shot sizes are, so a CU against a WS reads
/// differently from a CU against an MCU.
export function shotDistance(a: ShotSize, b: ShotSize): number {
  return Math.abs(SHOT_ORDER.indexOf(a) - SHOT_ORDER.indexOf(b));
}

function drawnShotFact(
  input: GeoInput,
  pr: PaneProjection,
  label: string,
  from: "framing" | "shot_grammar",
  drawn: ShotSize,
): GeoFact {
  const nearest = pr.cast.length
    ? Math.min(
        ...pr.cast.map((c) => dist2([pr.cam.x, pr.cam.y], posOf(input.env, pr.pane, c.id)!)),
      )
    : 0;
  const same = drawn === pr.shot;
  return {
    id: `drawn_shot:${pr.pane}:${from}`,
    check: "drawn_shot",
    role: CHECK_ROLE.drawn_shot,
    pane: pr.pane,
    ok: same,
    severity: CHECK_SEVERITY.drawn_shot,
    message: same
      ? `${label} is drawn as a ${drawn}, which is what the camera implies`
      : `${label} is drawn as a ${drawn}, but its camera is ${round(nearest)} m away through a ` +
        `${round(pr.cam.fovDeg)}° lens: a ${pr.shot} is expected`,
    evidence:
      `The ${from === "framing" ? "framing" : "shot grammar"} reviewer reports a ${drawn}. The ` +
      `nearest character fills ${round(pr.fraction, 2)} of the frame height, which is a ${pr.shot} ` +
      "(≥ 1.6 CU, ≥ 1.1 MCU, ≥ 0.72 MS, else WS).",
    fix: same
      ? ""
      : `Redraw the pane as a ${pr.shot}, or move the pane camera in the environment model to where ` +
        `a ${drawn} is what it sees.`,
    map_pin: [pr.cam.x, pr.cam.y],
    object_id: null,
    wall_id: null,
    characters: pr.cast.map((c) => c.id),
    data: {
      drawn,
      expected: pr.shot,
      reported_by: from,
      steps: shotDistance(drawn, pr.shot),
      fraction: round(pr.fraction, 3),
      nearest_metres: round(nearest),
    },
  };
}

export function compareDrawn(input: GeoInput, out: GeoFact[]): void {
  const drawnAll = input.drawn ?? {};
  for (const p of input.panes) {
    const drawn = drawnAll[key(p.index)];
    if (!drawn) continue;
    const pr = projectPane(input.env, p.index);
    if (!pr || !pr.cast.length) continue;

    // Drawn shot size, from either report that gave one. When BOTH reviewers
    // read the same shot there is one problem, not two: the shot-grammar
    // reviewer's own fact exists only where it disagrees with framing's
    // (found on the card 5 run, where S4-05 was reported twice).
    if (drawn.shot_framing) out.push(drawnShotFact(input, pr, p.label, "framing", drawn.shot_framing));
    if (drawn.shot_grammar && drawn.shot_grammar !== drawn.shot_framing) {
      out.push(drawnShotFact(input, pr, p.label, "shot_grammar", drawn.shot_grammar));
    }

    // Drawn camera angle.
    if (drawn.angle && drawn.angle !== "dutch") {
      const want = expectedAngle(pr.cam);
      out.push({
        id: `drawn_angle:${p.index}`,
        check: "drawn_angle",
        role: CHECK_ROLE.drawn_angle,
        pane: p.index,
        ok: drawn.angle === want,
        severity: CHECK_SEVERITY.drawn_angle,
        message:
          drawn.angle === want
            ? `${p.label} is drawn from a ${want} angle, which is where the camera is`
            : `${p.label} is drawn from a ${drawn.angle} angle, but its camera is at ` +
              `${round(pr.cam.z)} m with a pitch of ${round(pr.cam.pitchDeg)}°: a ${want} angle is expected`,
        evidence: `Camera z ${round(pr.cam.z)} m, pitch ${round(pr.cam.pitchDeg)}°, drawn ${drawn.angle}.`,
        fix:
          drawn.angle === want
            ? ""
            : `Redraw the pane from ${want} level, or move the pane camera so a ${drawn.angle} angle ` +
              "is what it sees.",
        map_pin: [pr.cam.x, pr.cam.y],
        object_id: null,
        wall_id: null,
        characters: [],
        data: { drawn: drawn.angle, expected: want, z: pr.cam.z, pitch_deg: pr.cam.pitchDeg },
      });
    }

    // Which side of frame the first character is drawn on.
    if (drawn.side === "left" || drawn.side === "right") {
      const first = pr.cast[0];
      const other = pr.cast[1];
      if (first && other && first.p.centre && other.p.centre) {
        const gap = Math.abs(first.p.centre[0] - other.p.centre[0]);
        // Too close to call is not a finding: the drawing may stack them.
        if (gap >= pr.frame.W * 0.02) {
          const want = first.p.centre[0] < other.p.centre[0] ? "left" : "right";
          out.push({
            id: `drawn_side:${p.index}`,
            check: "drawn_side",
            role: CHECK_ROLE.drawn_side,
            pane: p.index,
            ok: drawn.side === want,
            severity: CHECK_SEVERITY.drawn_side,
            message:
              drawn.side === want
                ? `${first.name} is drawn on the ${want} of frame in ${p.label}, as the camera sees it`
                : `${first.name} is drawn on the ${drawn.side} of frame in ${p.label}, but the ` +
                  `camera puts ${first.name} on the ${want} of ${other.name}`,
            evidence:
              `Projected frame centres: ${first.name} at ${round(first.p.centre[0], 2)}, ` +
              `${other.name} at ${round(other.p.centre[0], 2)} in a frame ${round(pr.frame.W, 2)} wide.`,
            fix:
              drawn.side === want
                ? ""
                : "Swap the two characters in the drawing, or move the camera to the other side of " +
                  "the line (which is a 180° crossing of its own).",
            map_pin: [pr.cam.x, pr.cam.y],
            object_id: null,
            wall_id: null,
            characters: [first.id, other.id],
            data: { drawn: drawn.side, expected: want, gap: round(gap, 3) },
          });
        }
      }
    }

    // The characters the drawing shows against the ones in frame.
    if (drawn.characters && drawn.characters.length) {
      const shown = new Set(drawn.characters.map((c) => String(c)));
      for (const c of pr.cast) {
        const drawnShows = shown.has(c.id) || shown.has(c.name);
        if (drawnShows === c.p.in_frame) continue;
        out.push({
          id: `drawn_in_frame:${p.index}:${c.id}`,
          check: "drawn_in_frame",
          role: CHECK_ROLE.drawn_in_frame,
          pane: p.index,
          ok: false,
          severity: CHECK_SEVERITY.drawn_in_frame,
          message: drawnShows
            ? `${c.name} is drawn in ${p.label}, but the pane camera does not see ${c.name} at all`
            : `The pane camera sees ${c.name} in ${p.label}, but ${c.name} is not drawn`,
          evidence: c.p.box
            ? `Projected box [${c.p.box.map((n) => round(n, 2)).join(", ")}] against a frame ` +
              `${round(pr.frame.W, 2)} × 1.`
            : `${c.name} is behind the camera.`,
          fix: drawnShows
            ? "Either move the character or the camera in the environment model, or take the " +
              "character out of the drawing."
            : "Draw the character the camera sees, or move it out of shot in the model.",
          map_pin: posOf(input.env, p.index, c.id),
          object_id: null,
          wall_id: null,
          characters: [c.id],
          data: { drawn: drawnShows, in_frame: c.p.in_frame, box: c.p.box },
        });
      }
    }
  }
}

// ── Sequence framing ────────────────────────────────────────────────────────────

/// A character faces the lens when the bearing from them to the camera is
/// within this many degrees of their facing.
export const FRONTAL_DEG = 25;
/// Tight frontal panes in a row (one scene) that make a frontal run.
export const FRONTAL_RUN_MIN = 3;
/// A camera nearer than this (horizontally) to a character is inside them.
export const CAMERA_INSIDE_M = 0.3;

const TIGHT: readonly string[] = ["ECU", "CU", "MCU"];
/// Shot-plan motivations under which looking into the lens is intended.
const LENS_OK: readonly string[] = ["pov", "direct_address"];

/// The smallest angle between two directions, in degrees (0–180).
export function angleBetween(a: number, b: number): number {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

/// The pane's shot as far as it is known: what the drawing was reported as
/// (framing first), else the shot plan's; null when neither says.
function knownShot(input: GeoInput, p: GeoPane): { shot: string; from: "drawn" | "planned" } | null {
  const d = input.drawn?.[key(p.index)];
  const drawn = d?.shot_framing ?? d?.shot_grammar ?? null;
  if (drawn) return { shot: drawn, from: "drawn" };
  if (p.shot) return { shot: p.shot, from: "planned" };
  return null;
}

interface Frontality {
  character: string;
  name: string;
  /// Degrees between the character's facing and the bearing to the camera.
  off: number;
  metres: number;
  shot: string;
  from: "drawn" | "planned";
}

/// For a tight pane with a camera: the subject (the character nearest the
/// camera) and how far off its facing the camera stands. Null when the pane
/// is not known to be tight, or the camera is inside the subject.
function frontality(input: GeoInput, p: GeoPane): Frontality | null {
  const shot = knownShot(input, p);
  if (!shot || !TIGHT.includes(shot.shot)) return null;
  const cam = cameraOf(input.env, p.index);
  if (!cam) return null;
  let best: Frontality | null = null;
  for (const c of castOf(input.env, p.index)) {
    const pos = positionsOf(input.env, p.index)[c.id];
    const metres = dist2([cam.x, cam.y], [pos.x, pos.y]);
    if (best && metres >= best.metres) continue;
    const bearing = (Math.atan2(cam.y - pos.y, cam.x - pos.x) * 180) / Math.PI;
    best = { character: c.id, name: c.name, off: angleBetween(pos.facingDeg, bearing), metres, ...shot };
  }
  if (!best || best.metres < CAMERA_INSIDE_M) return null;
  return best;
}

const RESTAGE_FIX =
  "Restage: a wider size (MS or wider), and/or move the camera 45° or more off the character's " +
  "facing (three-quarter, profile, or over the shoulder of whoever they are looking at). Only a " +
  "pov or direct_address pane looks into the lens.";

export function checkFraming(input: GeoInput, out: GeoFact[]): void {
  const { env, panes } = input;

  // Camera inside a character.
  for (const p of panes) {
    const cam = cameraOf(env, p.index);
    // A shot through somebody's eyes has its camera where they are.
    if (!cam || p.motivation === "pov" || p.shot === "POV") continue;
    for (const c of castOf(env, p.index)) {
      const pos = posOf(env, p.index, c.id)!;
      const metres = dist2([cam.x, cam.y], pos);
      if (metres >= CAMERA_INSIDE_M) continue;
      out.push({
        id: `camera_inside:${p.index}:${c.id}`,
        check: "camera_inside",
        role: CHECK_ROLE.camera_inside,
        pane: p.index,
        ok: false,
        severity: CHECK_SEVERITY.camera_inside,
        message: `The ${p.label} camera is ${round(metres)} m from ${c.name}: it stands inside the character`,
        evidence:
          `Camera at (${round(cam.x)}, ${round(cam.y)}), ${c.name} at (${round(pos[0])}, ${round(pos[1])}); ` +
          `anything under ${CAMERA_INSIDE_M} m is inside the body.`,
        fix:
          "Move the pane camera back to where the planned shot size frames the character (at least a " +
          "metre for a close-up), 45° or more off their facing, in the environment model.",
        map_pin: [cam.x, cam.y],
        object_id: null,
        wall_id: null,
        characters: [c.id],
        data: { metres: round(metres), limit_m: CAMERA_INSIDE_M },
      });
    }
  }

  // Lens contact on tight panes, then runs of frontal tight panes.
  const frontal = new Map<number, Frontality>();
  for (const p of panes) {
    const f = frontality(input, p);
    if (!f) continue;
    const exempt = !!p.motivation && LENS_OK.includes(p.motivation);
    const facing = f.off <= FRONTAL_DEG;
    if (facing && !exempt) frontal.set(p.index, f);
    out.push({
      id: `lens_contact:${p.index}`,
      check: "lens_contact",
      role: CHECK_ROLE.lens_contact,
      pane: p.index,
      ok: !facing || exempt,
      severity: CHECK_SEVERITY.lens_contact,
      message: facing
        ? exempt
          ? `${f.name} looks into the lens in ${p.label}, as its ${p.motivation} motivation intends`
          : `${p.label} (${f.shot}) has ${f.name} looking straight into the lens: the camera is only ` +
            `${round(f.off)}° off their facing`
        : `${p.label} (${f.shot}) frames ${f.name} ${round(f.off)}° off their facing`,
      evidence:
        `${f.from === "drawn" ? "Drawn" : "Planned"} ${f.shot}; camera ${round(f.metres)} m from ${f.name}, ` +
        `${round(f.off)}° between their facing and the bearing to the camera (frontal within ${FRONTAL_DEG}°).`,
      fix: facing && !exempt ? RESTAGE_FIX : "",
      map_pin: posOf(env, p.index, f.character),
      object_id: null,
      wall_id: null,
      characters: [f.character],
      data: { off_deg: round(f.off), metres: round(f.metres), shot: f.shot, shot_from: f.from, motivation: p.motivation ?? null },
    });
  }

  for (const group of scenes(panes)) {
    let run: number[] = [];
    const flush = () => {
      if (run.length >= FRONTAL_RUN_MIN) {
        const labels = run.map((i) => labelOf(panes, i));
        for (const i of run) {
          const f = frontal.get(i)!;
          out.push({
            id: `frontal_run:${i}`,
            check: "frontal_run",
            role: CHECK_ROLE.frontal_run,
            pane: i,
            ok: false,
            severity: CHECK_SEVERITY.frontal_run,
            message:
              `${labelOf(panes, i)} is one of ${run.length} tight frontal panes in a row ` +
              `(${labels.join(", ")}): the sequence reads as portraits, not a scene`,
            evidence:
              `In each the camera is within ${FRONTAL_DEG}° of the subject's facing on a tight shot; here ` +
              `${f.name} at ${round(f.off)}° on a ${f.shot}.`,
            fix: `${RESTAGE_FIX} Break the run: restage at least every other pane of ${labels.join(", ")}.`,
            map_pin: posOf(env, i, f.character),
            object_id: null,
            wall_id: null,
            characters: [f.character],
            data: { run: labels, length: run.length },
          });
        }
      }
      run = [];
    };
    for (const i of group) {
      if (frontal.has(i)) run.push(i);
      else flush();
    }
    flush();
  }
}

// ── Character heights ──────────────────────────────────────────────────────

/// How far a drawn height ratio may be off the projected one (12 %).
export const HEIGHT_TOLERANCE = 0.12;

/// Two characters in the same pane camera's view whose DRAWN heights (the
/// character reviewer's `heights`) are in a ratio more than HEIGHT_TOLERANCE
/// off the one the camera projects from their model heights and positions.
/// Skipped for a character the camera cannot project whole (out of frame or
/// cut by the frame's top or bottom edge): a drawn crop has no full height.
export function checkHeights(input: GeoInput, out: GeoFact[]): void {
  const { env, panes, drawn } = input;
  if (!drawn) return;
  for (const p of panes) {
    const heights = drawn[key(p.index)]?.heights;
    if (!heights) continue;
    const pr = projectPane(env, p.index);
    if (!pr) continue;
    const byId = (id: string) => {
      const name = nameOf(env, id).toLowerCase();
      const k = Object.keys(heights).find((h) => h === id || h.toLowerCase() === id.toLowerCase() || h.toLowerCase() === name);
      return k ? heights[k] : null;
    };
    const seen = pr.cast.filter((c) => {
      const b = c.p.box;
      return c.p.in_frame && b && b[1] >= 0 && b[3] <= pr.frame.H && c.p.fraction > 0;
    });
    for (let i = 0; i < seen.length; i++) {
      for (let j = i + 1; j < seen.length; j++) {
        const a = seen[i];
        const b = seen[j];
        const da = byId(a.id);
        const db = byId(b.id);
        if (!da || !db) continue;
        const ha = da.bottom - da.top;
        const hb = db.bottom - db.top;
        if (!(ha > 0) || !(hb > 0)) continue;
        const drawnRatio = ha / hb;
        const projected = a.p.fraction / b.p.fraction;
        const off = Math.abs(drawnRatio / projected - 1);
        const ok = off <= HEIGHT_TOLERANCE;
        out.push({
          id: `height_mismatch:${p.index}:${a.id}:${b.id}`,
          check: "height_mismatch",
          role: CHECK_ROLE.height_mismatch,
          pane: p.index,
          ok,
          severity: CHECK_SEVERITY.height_mismatch,
          message: ok
            ? `${p.label}: ${a.name} and ${b.name} are drawn at the heights the camera projects`
            : `${p.label}: ${a.name} and ${b.name} are drawn ${Math.round(off * 100)}% off their projected height ratio`,
          evidence:
            `Drawn ${a.name} ${round(ha, 3)} and ${b.name} ${round(hb, 3)} of the pane height (ratio ${round(drawnRatio, 2)}); ` +
            `the camera projects ${round(a.p.fraction, 3)} and ${round(b.p.fraction, 3)} from heights ` +
            `${round(heightOf(env, a.id))} m and ${round(heightOf(env, b.id))} m (ratio ${round(projected, 2)}).`,
          fix: ok
            ? ""
            : `Redraw so ${a.name} is ${round(projected, 2)}× ${b.name}'s drawn height, per the reference sheets and the model heights.`,
          map_pin: posOf(env, p.index, a.id),
          object_id: null,
          wall_id: null,
          characters: [a.id, b.id],
          data: {
            drawn_ratio: round(drawnRatio, 3),
            projected_ratio: round(projected, 3),
            off: round(off, 3),
            tolerance: HEIGHT_TOLERANCE,
          },
        });
      }
    }
  }
}
// ── The engine ──────────────────────────────────────────────────────────────

/// Run every check. Facts are returned for the panes in scope (a pair check
/// still READS the pane before it, in or out of scope) and capped, so one
/// enormous model cannot produce a document that will not fit.
export function runGeometry(input: GeoInput): GeoOutput {
  const facts: GeoFact[] = [];
  const expected: Record<string, ShotSize> = {};
  const panes = [...(input.panes ?? [])].sort((a, b) => a.index - b.index);
  const all: GeoInput = { ...input, panes };

  check180(all, facts);
  checkRoutes(all, facts);
  checkSightlines(all, facts);
  checkCameras(all, facts);
  checkObjectJumps(all, facts);
  checkShots(all, facts, expected);
  checkInFrame(all, facts);
  compareDrawn(all, facts);
  checkFraming(all, facts);
  checkHeights(all, facts);

  const scope = Array.isArray(input.scope) && input.scope.length ? new Set(input.scope) : null;
  const kept = (scope ? facts.filter((f) => scope.has(f.pane)) : facts).slice(0, LIMITS.geoChecks);

  const missing: string[] = [];
  const env = input.env;
  if (!(env.rooms ?? []).length) missing.push("no room is in the model, so no camera can be placed");
  if (!(env.walls ?? []).length) missing.push("no wall is in the model, so no route or sightline can be checked");
  if (!(env.characters ?? []).length) missing.push("no character is in the model");
  const noCamera = panes.filter((p) => (scope ? scope.has(p.index) : true) && !cameraOf(env, p.index));
  if (noCamera.length) {
    missing.push(
      `no pane camera for ${noCamera.slice(0, 12).map((p) => p.label).join(", ")}` +
        (noCamera.length > 12 ? ` and ${noCamera.length - 12} more` : ""),
    );
  }
  const noPos = panes.filter((p) => (scope ? scope.has(p.index) : true) && !castOf(env, p.index).length);
  if (noPos.length) {
    missing.push(
      `no character position for ${noPos.slice(0, 12).map((p) => p.label).join(", ")}` +
        (noPos.length > 12 ? ` and ${noPos.length - 12} more` : ""),
    );
  }

  return {
    env_rev: env.env_rev,
    facts: kept,
    expected_shot: expected,
    problems: kept.filter((f) => !f.ok).length,
    panes: panes.filter((p) => (scope ? scope.has(p.index) : true)).map((p) => p.index),
    missing,
  };
}
