// The 2D plan: rooms, wall segments and which side of a line a point is on
// (PLAN.md, Geometry Engine). Ported from design/f-reviewer-views.html
// (`segHit`, `sideOf`, `roomOf`). Pure.

import { type EnvRoom, type EnvWall } from "../types";
import { type Vec2 } from "./vec";

/// Orientation of the triple `p → q → r`: +1 left turn, −1 right turn, 0
/// collinear (the mockup's `o`).
export function orient(p: Vec2, q: Vec2, r: Vec2): number {
  return Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
}

/// Do `a→b` and `c→d` cross PROPERLY (each segment strictly separates the
/// other's endpoints)? Touching an endpoint is not a crossing, which is what
/// makes an opening — a gap between two wall segments — passable.
export function properlyCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  return orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0;
}

/// The first wall the segment `a→b` passes through, or null. The mockup's
/// `segHit`.
export function segHit(a: Vec2, b: Vec2, walls: EnvWall[]): EnvWall | null {
  for (const w of walls) {
    if (properlyCross(a, b, [w.x1, w.y1], [w.x2, w.y2])) return w;
  }
  return null;
}

/// Every wall the segment `a→b` passes through.
export function segHits(a: Vec2, b: Vec2, walls: EnvWall[]): EnvWall[] {
  return walls.filter((w) => properlyCross(a, b, [w.x1, w.y1], [w.x2, w.y2]));
}

/// Where `a→b` crosses a wall, in map metres, or null when it does not.
export function crossPoint(a: Vec2, b: Vec2, w: EnvWall): Vec2 | null {
  const r: Vec2 = [b[0] - a[0], b[1] - a[1]];
  const s: Vec2 = [w.x2 - w.x1, w.y2 - w.y1];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-12) return null;
  const t = ((w.x1 - a[0]) * s[1] - (w.y1 - a[1]) * s[0]) / den;
  return [a[0] + r[0] * t, a[1] + r[1] * t];
}

/// Which room a point on the plan falls in (the first that contains it), or
/// null. Room `level` is not consulted: the check is on the footprint, which
/// is what the plan and the walls are drawn from.
export function roomOf(p: Vec2, rooms: EnvRoom[]): EnvRoom | null {
  return (
    rooms.find((r) => p[0] >= r.x && p[0] <= r.x + r.w && p[1] >= r.y && p[1] <= r.y + r.h) ?? null
  );
}

/// Which side of the A→B axis the camera is on: the sign of the cross product
/// of (B − A) and (camera − A). The mockup's `sideOf`; 0 means the camera is
/// on the line itself, where the side cannot be told.
export function sideOf(a: Vec2, b: Vec2, cam: Vec2): number {
  const ax = b[0] - a[0];
  const ay = b[1] - a[1];
  const cx = cam[0] - a[0];
  const cy = cam[1] - a[1];
  return Math.sign(ax * cy - ay * cx);
}
