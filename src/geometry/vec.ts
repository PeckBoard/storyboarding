// Vector helpers for the geometry engine. Pure arithmetic: no host calls, no
// store access, no imports from the rest of the plugin.
//
// Two coordinate systems meet here (PLAN.md, Environment Model):
//
//   MAP     metres, `x` east and `y` SOUTH (SVG orientation), as the model and
//           the 2D plan store every position.
//   WORLD   right-handed, `z` up, as the projection wants it: `W3` flips `y`.
//
// `W3` is the only bridge between them, exactly as in
// design/f-reviewer-views.html.

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

export function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function mul(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function length(a: Vec3): number {
  return Math.sqrt(dot(a, a));
}

export function norm(a: Vec3): Vec3 {
  const l = length(a) || 1;
  return mul(a, 1 / l);
}

/// Map metres (y south) → right-handed world (z up).
export function W3(x: number, y: number, z: number): Vec3 {
  return [x, -y, z];
}

export function rad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function deg(r: number): number {
  return (r * 180) / Math.PI;
}

/// Distance between two points on the 2D plan, in metres.
export function dist2(a: Vec2, b: Vec2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/// Round to `places` decimals, so the computed numbers a brief carries read
/// like measurements instead of floating-point noise.
export function round(n: number, places = 2): number {
  const f = Math.pow(10, places);
  return Math.round(n * f) / f;
}
