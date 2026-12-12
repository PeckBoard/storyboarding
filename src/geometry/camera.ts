// The pane camera and the projection (PLAN.md, Geometry Engine). Ported from
// design/f-reviewer-views.html (`lookAt`, `proj`, `charBox`, `expShot`), which
// is the reference implementation: the numbers here must match what the
// mockup draws.
//
// Camera basis from `lookAt(eye, target)` in right-handed coordinates
// `(x, -y, z)`; focal length `(W / 2) / tan(fov / 2)`.
//
// The frame is measured in FRACTIONS of its own height: width `aspect`,
// height 1. A fraction is therefore directly comparable with the shot-size
// thresholds, and the result does not depend on how many pixels the page
// happens to draw the frame at (it is the same number the mockup's 400 × 240
// canvas produces).

import { type EnvCamera } from "../types";
import { type Vec2, type Vec3, W3, cross, dot, norm, rad, sub } from "./vec";

/// Lens defaults, the mockup's: a 55° horizontal field of view on a 400 × 240
/// frame.
export const DEFAULT_FOV_DEG = 55;
export const DEFAULT_ASPECT = 400 / 240;

/// A point nearer than this to the camera plane cannot be projected (the
/// mockup's near-plane cull).
export const NEAR = 0.08;

/// Half-height of a character's box above the ground, and its footprint
/// (0.44 m × 0.3 m), from the mockup's `charBox`.
export const CHAR_W = 0.44;
export const CHAR_D = 0.3;
export const DEFAULT_CHAR_HEIGHT = 1.75;

export interface Basis {
  /// Eye, in world coordinates.
  e: Vec3;
  /// Forward, right and up, orthonormal.
  f: Vec3;
  r: Vec3;
  u: Vec3;
}

/// The mockup's `lookAt`: forward towards the target, right horizontal, up
/// completing the frame. A camera pointing straight up or down has no
/// horizontal right vector, so one is chosen rather than divided by zero.
export function lookAt(eye: Vec3, target: Vec3): Basis {
  const f = norm(sub(target, eye));
  const side = cross(f, [0, 0, 1]);
  const r = Math.hypot(side[0], side[1], side[2]) < 1e-9 ? ([1, 0, 0] as Vec3) : norm(side);
  const u = cross(r, f);
  return { e: eye, f, r, u };
}

/// The basis of a pane camera: eye at its position, looking along its yaw
/// (degrees from east towards south, the map's own sense) and pitch (degrees
/// up).
export function cameraBasis(cam: EnvCamera): Basis {
  const yaw = rad(cam.yawDeg);
  const pitch = rad(cam.pitchDeg);
  const cp = Math.cos(pitch);
  const eye = W3(cam.x, cam.y, cam.z);
  // The target is one metre along the view direction; `lookAt` normalizes.
  const target: Vec3 = [eye[0] + cp * Math.cos(yaw), eye[1] - cp * Math.sin(yaw), eye[2] + Math.sin(pitch)];
  return lookAt(eye, target);
}

/// Where the camera looks on the plan, in map metres (for the 2D view and for
/// the 180° line's camera point).
export function cameraEyeMap(cam: EnvCamera): Vec2 {
  return [cam.x, cam.y];
}

/// The mockup's `proj`: a world point to frame coordinates, plus its depth.
/// `[x, y, z]` with `x` right, `y` DOWN (screen sense) and `z` the distance
/// along the view direction.
export function proj(cam: Basis, W: number, H: number, fov: number, p: Vec3): Vec3 {
  const d = sub(p, cam.e);
  const z = dot(d, cam.f);
  const fl = W / 2 / Math.tan(fov / 2);
  return [W / 2 + (fl * dot(d, cam.r)) / z, H / 2 - (fl * dot(d, cam.u)) / z, z];
}

export interface Frame {
  /// Frame width in units of its own height (the camera's aspect ratio).
  W: number;
  /// Always 1: every fraction below is a fraction of the frame height.
  H: number;
  fov: number;
}

export function frameOf(cam: EnvCamera): Frame {
  const aspect = cam.aspect > 0 ? cam.aspect : DEFAULT_ASPECT;
  const fovDeg = cam.fovDeg > 0 ? cam.fovDeg : DEFAULT_FOV_DEG;
  return { W: aspect, H: 1, fov: rad(fovDeg) };
}

/// The mockup's `charBox`: the axis-aligned box a standing character projects
/// to, as `[x0, y0, x1, y1]` in frame units, or null when any corner is
/// behind the near plane.
export function charBox(
  basis: Basis,
  frame: Frame,
  pos: Vec2,
  heightM = DEFAULT_CHAR_HEIGHT,
): [number, number, number, number] | null {
  const corners: Vec3[] = [];
  for (const dx of [-CHAR_W / 2, CHAR_W / 2]) {
    for (const dy of [-CHAR_D / 2, CHAR_D / 2]) {
      for (const z of [0, heightM]) corners.push(W3(pos[0] + dx, pos[1] + dy, z));
    }
  }
  const pp = corners.map((c) => proj(basis, frame.W, frame.H, frame.fov, c));
  if (pp.some((p) => p[2] < NEAR)) return null;
  const xs = pp.map((p) => p[0]);
  const ys = pp.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export type ShotSize = "ECU" | "CU" | "MCU" | "MS" | "WS" | "EWS";

/// Shot-size thresholds on the fraction of the frame height a character
/// fills (PLAN.md, Geometry Engine).
export const SHOT_THRESHOLDS: { shot: ShotSize; min: number }[] = [
  { shot: "CU", min: 1.6 },
  { shot: "MCU", min: 1.1 },
  { shot: "MS", min: 0.72 },
];

/// The mockup's `expShot`, on one fraction.
export function shotOf(fraction: number): ShotSize {
  for (const t of SHOT_THRESHOLDS) if (fraction >= t.min) return t.shot;
  return "WS";
}

/// How much of the frame a character fills, and whether the box falls inside
/// the frame at all.
export interface Projected {
  box: [number, number, number, number] | null;
  /// Box height as a fraction of the frame height (0 when it cannot be
  /// projected).
  fraction: number;
  /// Centre of the box, in frame units.
  centre: Vec2 | null;
  /// The box overlaps the frame rectangle.
  in_frame: boolean;
}

export function projectCharacter(
  basis: Basis,
  frame: Frame,
  pos: Vec2,
  heightM = DEFAULT_CHAR_HEIGHT,
): Projected {
  const box = charBox(basis, frame, pos, heightM);
  if (!box) return { box: null, fraction: 0, centre: null, in_frame: false };
  const fraction = (box[3] - box[1]) / frame.H;
  const centre: Vec2 = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
  const in_frame = box[2] > 0 && box[0] < frame.W && box[3] > 0 && box[1] < frame.H;
  return { box, fraction, centre, in_frame };
}
