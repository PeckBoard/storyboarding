// The mannequin (docs/WRITER.md, Fixes Guided by Pictures): a posed body part
// drawn from joints marked on the pane, to be painted over by the artist. The
// lengths of the limbs are fixed shares of the figure's height, so the depth
// follows from the marks, and a limb marked longer than it can be is reported:
// no redraw makes an arm reach what it cannot reach.
//
// Only what is wrong is covered (`cover`, plus the parts named in `parts`),
// in an enlarged crop; everything else of the pane keeps its own pixels.
// RED is the character's own RIGHT, BLUE their LEFT. Pure; no host call.

import { Canvas, GUIDE_W, type RGB, fillMask, grow } from "./raster";
import type { Vec3 } from "./geometry/vec";

export const PARTS = ["head", "torso", "r_arm", "l_arm", "r_hand", "l_hand", "r_leg", "l_leg"] as const;
export type Part = (typeof PARTS)[number];

export const JOINTS = [
  "pelvis", "neck", "head",
  "r_shoulder", "r_elbow", "r_wrist", "l_shoulder", "l_elbow", "l_wrist",
  "r_hip", "r_knee", "r_ankle", "r_toe", "l_hip", "l_knee", "l_ankle", "l_toe",
] as const;
export type Joint = (typeof JOINTS)[number];

export interface HandPose {
  /// Where the fingers point and where the palm looks: x right, y UP, z toward
  /// the viewer.
  dir: Vec3;
  palm: Vec3;
  /// Thumb, index, middle, ring, little: 0 straight to 1 a fist.
  curl: number[];
  spread: number;
}

export interface Pose {
  name: string;
  /// Standing height as a share of the pane's height.
  height: number;
  /// On the pane, 0–1 both ways; a joint may lie outside the frame.
  joints: Partial<Record<Joint, [number, number]>>;
  /// Which way a foreshortened limb goes from the joint before it.
  depth: Partial<Record<Joint, "front" | "back" | "flat">>;
  hands: { r?: HandPose; l?: HandPose };
  face: Vec3 | null;
  parts: Part[];
}

export interface PoseGuide {
  figures: Pose[];
  /// Outlines of what is wrong on the pane now, 0–1: covered with grey.
  cover: [number, number][][];
  /// A small thing moved within reach, by dx, dy (0–1).
  move: { area: [number, number][]; dx: number; dy: number } | null;
}

export interface Drawn {
  canvas: Canvas;
  /// The crop of the pane it stands for, in pane pixels.
  crop: { x: number; y: number; w: number; h: number };
  /// Where the plate takes the guide, where it takes the moved thing, and all
  /// of what the new image replaces.
  put: Uint8Array;
  moved: Uint8Array | null;
  area: Uint8Array;
  /// Marked length against the real one, flat on the pane, in percent.
  lengths: Record<string, number>;
  /// What makes the pose impossible or unclear; empty when it can be drawn.
  problems: string[];
}

/// Parent, joint, and length as a share of standing height.
const BONES: [Joint, Joint, number][] = [
  ["pelvis", "neck", 0.3], ["neck", "head", 0.1],
  ["neck", "r_shoulder", 0.115], ["r_shoulder", "r_elbow", 0.172], ["r_elbow", "r_wrist", 0.157],
  ["neck", "l_shoulder", 0.115], ["l_shoulder", "l_elbow", 0.172], ["l_elbow", "l_wrist", 0.157],
  ["pelvis", "r_hip", 0.06], ["r_hip", "r_knee", 0.245], ["r_knee", "r_ankle", 0.246], ["r_ankle", "r_toe", 0.12],
  ["pelvis", "l_hip", 0.06], ["l_hip", "l_knee", 0.245], ["l_knee", "l_ankle", 0.246], ["l_ankle", "l_toe", 0.12],
];

/// The joints each part needs.
const NEEDS: Record<Part, Joint[]> = {
  head: ["neck", "head"],
  torso: ["pelvis", "neck"],
  r_arm: ["r_shoulder", "r_elbow", "r_wrist"],
  l_arm: ["l_shoulder", "l_elbow", "l_wrist"],
  r_hand: ["r_wrist"],
  l_hand: ["l_wrist"],
  r_leg: ["r_hip", "r_knee", "r_ankle"],
  l_leg: ["l_hip", "l_knee", "l_ankle"],
};

/// The longest each limb can look in the frame, in shares of its height, for a
/// figure `height` tall in it.
export function limbShares(height: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [a, b, share] of BONES) if (!b.startsWith("l_")) out[`${a.replace("r_", "")} to ${b.replace("r_", "")}`] = Math.round(share * height * 1000) / 1000;
  return out;
}

/// The reach of a stretched arm from the shoulder to the middle of the palm.
export const REACH = 0.172 + 0.157 + 0.055;

/// Over this a marked limb is longer than it can be (marks are made by eye).
const TOO_LONG = 1.06;
/// Under this it is foreshortened, and `depth` must say which way.
const SHORT = 0.88;

const COLOURS: Record<string, RGB> = { r: [226, 112, 96], l: [92, 152, 226], c: [186, 192, 204], f: [250, 206, 84] };
const SHADES = 14;
const GREY: RGB = [128, 128, 128];

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const dotv = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3): Vec3 => mul(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const LIGHT = norm([-0.45, 0.6, 0.75]);

/// The joints in pane pixels, y UP, z toward the viewer.
function solve(p: Pose, W: number, H: number, lengths: Record<string, number>, problems: string[]): Partial<Record<Joint, Vec3>> {
  const S = p.height * H;
  const at: Partial<Record<Joint, Vec3>> = {};
  const mark = (j: Joint): [number, number] | null => (p.joints[j] ? [p.joints[j]![0] * W, H - p.joints[j]![1] * H] : null);
  const tag = (j: Joint) => (p.name ? `${p.name} ${j}` : j);
  for (const [a, b, share] of BONES) {
    if (!at[a]) {
      const m = mark(a);
      if (m) at[a] = [m[0], m[1], 0];
    }
    const from = at[a];
    const m = mark(b);
    if (!from || !m) continue;
    const L = share * S;
    const dx = m[0] - from[0];
    const dy = m[1] - from[1];
    const flat = Math.hypot(dx, dy);
    const ratio = flat / L;
    lengths[tag(b)] = Math.round(ratio * 100);
    const k = ratio > 1 ? 1 / ratio : 1;
    const side = p.depth[b];
    const dz = ratio >= 1 ? 0 : Math.sqrt(L * L - flat * flat);
    at[b] = [from[0] + dx * k, from[1] + dy * k, from[2] + (side === "back" ? -dz : side === "flat" ? 0 : dz)];
    // The spine and the shoulders bend and turn; limbs do not stretch.
    const limb = !["neck", "head", "r_shoulder", "l_shoulder", "r_hip", "l_hip"].includes(b);
    if (ratio > (limb ? TOO_LONG : 1.25)) problems.push(`${tag(b)}: ${a} to ${b} is marked ${Math.round((ratio - 1) * 100)}% longer than it can be (${Math.round(flat)} px, at most ${Math.round(L)} px at this height)`);
    if (limb && ratio < SHORT && !side) problems.push(`${tag(b)}: ${a} to ${b} is foreshortened (${Math.round(ratio * 100)}% of its length), so depth.${b} must say "front" (toward the viewer) or "back"`);
  }
  for (const j of JOINTS) {
    const m = mark(j);
    if (m && !at[j]) at[j] = [m[0], m[1], 0];
  }
  return at;
}

/// Everything the parts are made of: balls along lines, in pane pixels.
type Tube = [Vec3, Vec3, number, number, string];

function tubesOf(p: Pose, at: Partial<Record<Joint, Vec3>>, S: number): Tube[] {
  const out: Tube[] = [];
  const t = (a: Joint, b: Joint, ra: number, rb: number, c: string) => {
    if (at[a] && at[b]) out.push([at[a]!, at[b]!, ra * S, rb * S, c]);
  };
  const has = (x: Part) => p.parts.includes(x);
  if (has("torso") && at.pelvis && at.neck) {
    const span = add(at.neck, at.pelvis, -1);
    const low = add(at.pelvis, span, 0.08);
    const high = add(at.pelvis, span, 0.72);
    out.push([low, high, 0.062 * S, 0.074 * S, "c"], [high, at.neck, 0.074 * S, 0.034 * S, "c"]);
    t("neck", "r_shoulder", 0.036, 0.034, "c");
    t("neck", "l_shoulder", 0.036, 0.034, "c");
    t("pelvis", "r_hip", 0.058, 0.052, "c");
    t("pelvis", "l_hip", 0.058, 0.052, "c");
  }
  if (has("head") && at.head && at.neck) {
    t("neck", "head", 0.031, 0.031, "c");
    const up = norm(add(at.head, at.neck, -1));
    const face = norm(p.face ?? [0, 0, 1]);
    out.push([add(at.head, up, -0.022 * S), add(at.head, up, 0.022 * S), 0.041 * S, 0.047 * S, "c"]);
    out.push([add(at.head, face, 0.035 * S), add(at.head, face, 0.075 * S), 0.011 * S, 0.004 * S, "f"]);
  }
  for (const s of ["r", "l"] as const) {
    if (has(`${s}_arm`)) {
      t(`${s}_shoulder`, `${s}_elbow`, 0.03, 0.023, s);
      t(`${s}_elbow`, `${s}_wrist`, 0.024, 0.016, s);
    }
    if (has(`${s}_leg`)) {
      t(`${s}_hip`, `${s}_knee`, 0.047, 0.032, s);
      t(`${s}_knee`, `${s}_ankle`, 0.032, 0.02, s);
      t(`${s}_ankle`, `${s}_toe`, 0.022, 0.016, s);
    }
    const h = p.hands[s];
    const w = at[`${s}_wrist`];
    if (!has(`${s}_hand`) || !h || !w) continue;
    const dir = norm(h.dir);
    const nor = norm(add(h.palm, dir, -dotv(h.palm, dir)));
    // Palm to the viewer and fingers up: a right thumb is on the viewer's right.
    const thumb = mul(cross(dir, nor), s === "r" ? 1 : -1);
    const from = (f: number, a: number) => add(add(w, dir, f * S), thumb, a * S);
    for (let i = 0; i < 4; i++) out.push([from(0.004, 0.009 - i * 0.006), from(0.052, 0.018 - i * 0.012), 0.0095 * S, 0.0085 * S, s]);
    const finger = (start: Vec3, d0: Vec3, bones: number[], r: number, curl: number) => {
      let q = start;
      let d = d0;
      for (const L of bones) {
        const ang = curl * 1.45;
        const side = add(nor, d, -dotv(nor, d));
        d = norm(add(mul(d, Math.cos(ang)), side, Math.sin(ang)));
        const end = add(q, d, L * S);
        out.push([q, end, r * S, r * 0.88 * S, s]);
        q = end;
      }
    };
    const base = [0.024, 0.026, 0.0245, 0.019];
    for (let i = 0; i < 4; i++) finger(from(0.054, 0.018 - i * 0.012), norm(add(dir, thumb, (1.5 - i) * 0.32 * h.spread)), [base[i], base[i] * 0.62, base[i] * 0.5], 0.0058, h.curl[i + 1] ?? 0.2);
    finger(from(0.014, 0.017), norm(add(add(mul(dir, 0.62), thumb, 0.75), nor, 0.25)), [0.024, 0.02, 0.016], 0.0068, (h.curl[0] ?? 0.2) * 0.6);
  }
  return out;
}

/// Paint tubes on a canvas: `at` puts a point (y UP) on it, `k` scales its
/// lengths, `near` says how near a depth is (larger is nearer).
function paintTubes(canvas: Canvas, tubes: Tube[], at: (x: number, y: number) => [number, number], k: number, near: (z: number) => number, owner: number): void {
  const shades: Record<string, number[]> = {};
  for (const [c, rgb] of Object.entries(COLOURS)) shades[c] = Array.from({ length: SHADES + 1 }, (_, i) => canvas.colour(mul(rgb as Vec3, 0.3 + (0.7 * i) / SHADES) as RGB));
  const { w: GW, h: GH } = canvas;
  const ball = (cx: number, cy: number, cz: number, r: number, colour: number[]) => {
    const r2 = r * r;
    for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(GH - 1, cy + r); y++) {
      const dy = y - cy;
      const half = Math.sqrt(Math.max(0, r2 - dy * dy));
      for (let x = Math.max(0, Math.ceil(cx - half)); x <= Math.min(GW - 1, cx + half); x++) {
        const dx = x - cx;
        const nz = Math.sqrt(Math.max(0, r2 - dx * dx - dy * dy));
        const i = y * GW + x;
        const n = near(cz + nz);
        if (n <= canvas.near[i]) continue;
        canvas.near[i] = n;
        canvas.owner[i] = owner;
        const lit = Math.max(0, (dx * LIGHT[0] - dy * LIGHT[1] + nz * LIGHT[2]) / r);
        canvas.px[i] = colour[Math.round(lit * SHADES * (nz < 0.3 * r ? 0.5 : 1))];
      }
    }
  };
  for (const [a, b, ra, rb, c] of tubes) {
    const [ax, ay] = at(a[0], a[1]);
    const [bx, by] = at(b[0], b[1]);
    const len = Math.hypot(bx - ax, by - ay, (b[2] - a[2]) * k);
    const n = Math.max(1, Math.ceil(len / Math.max(1, Math.min(ra, rb) * k * 0.22)));
    for (let i = 0; i <= n; i++) ball(ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n, (a[2] + ((b[2] - a[2]) * i) / n) * k, (ra + ((rb - ra) * i) / n) * k, shades[c]);
  }
}

/// What a figure's parts still need before they can be drawn.
function missingOf(p: Pose, problems: string[]): void {
  for (const part of p.parts) {
    const missing = NEEDS[part].filter((j) => !p.joints[j]);
    if (missing.length) problems.push(`${part} needs the joints ${missing.join(", ")}`);
    if ((part === "r_hand" || part === "l_hand") && !p.hands[part[0] as "r" | "l"]) problems.push(`${part} needs hands.${part[0]} (dir, palm, curl)`);
  }
}

/// A whole figure standing (or floating) IN a set picture: `distance` metres
/// from the camera at its root, `heightM` tall, hidden by what is nearer.
export function figureIn(p: Pose, heightM: number, distance: number, W: number, H: number): { lengths: Record<string, number>; problems: string[]; from: number; to: number; paint: (canvas: Canvas, owner: number) => void } {
  const problems: string[] = [];
  const lengths: Record<string, number> = {};
  missingOf(p, problems);
  const S = p.height * H;
  const tubes = tubesOf(p, solve(p, W, H, lengths, problems), S);
  const xs = tubes.flatMap(([a, b, ra, rb]) => [a[0] - ra, a[0] + ra, b[0] - rb, b[0] + rb]);
  const metre = heightM / S;
  return {
    lengths,
    problems,
    from: Math.min(...xs) / W,
    to: Math.max(...xs) / W,
    paint: (canvas, owner) => paintTubes(canvas, tubes, (x, y) => [x, H - y], 1, (z) => 1 / Math.max(0.1, distance - z * metre), owner),
  };
}

/// Draw the guide for a pane of `W` × `H` pixels.
export function drawPose(g: PoseGuide, W: number, H: number): Drawn {
  const problems: string[] = [];
  const lengths: Record<string, number> = {};
  const tubes: Tube[] = [];
  for (const p of g.figures) {
    missingOf(p, problems);
    tubes.push(...tubesOf(p, solve(p, W, H, lengths, problems), p.height * H));
  }

  // The crop: all that is painted or covered, with air around it, in the
  // pane's own shape.
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const take = (x: number, y: number, r = 0) => {
    x0 = Math.min(x0, x - r);
    y0 = Math.min(y0, y - r);
    x1 = Math.max(x1, x + r);
    y1 = Math.max(y1, y + r);
  };
  for (const [a, b, ra, rb] of tubes) {
    take(a[0], H - a[1], ra);
    take(b[0], H - b[1], rb);
  }
  for (const poly of g.cover) for (const [x, y] of poly) take(x * W, y * H);
  if (g.move) for (const [x, y] of g.move.area) for (const k of [0, 1]) take((x + g.move.dx * k) * W, (y + g.move.dy * k) * H);
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(W, x1);
  y1 = Math.min(H, y1);
  if (!(x1 > x0) || !(y1 > y0)) {
    problems.push("nothing of the pose is inside the pane");
    x0 = 0;
    y0 = 0;
    x1 = W;
    y1 = H;
  }
  const share = Math.min(1, Math.max(0.3, (1.5 * (x1 - x0)) / W, (1.5 * (y1 - y0)) / H));
  const w = Math.round((W * share) / 2) * 2;
  const h = Math.round((H * share) / 2) * 2;
  const crop = { x: Math.round(Math.max(0, Math.min(W - w, (x0 + x1 - w) / 2))), y: Math.round(Math.max(0, Math.min(H - h, (y0 + y1 - h) / 2))), w, h };

  const GW = GUIDE_W;
  const GH = Math.round((GW * H) / W);
  const k = GW / w;
  const canvas = new Canvas(GW, GH, GREY);
  const local = (x: number, y: number): [number, number] => [(x - crop.x) * k, (y - crop.y) * k];
  paintTubes(canvas, tubes, (x, y) => local(x, H - y), k, (z) => 1e6 + z, 1);
  const body = new Uint8Array(GW * GH);
  for (let i = 0; i < body.length; i++) if (canvas.owner[i] === 1) body[i] = 1;

  const poly = (pts: [number, number][], dx = 0, dy = 0) => pts.map(([x, y]) => local((x + dx) * W, (y + dy) * H));
  const covered = new Uint8Array(GW * GH);
  for (const c of g.cover) fillMask(covered, GW, GH, poly(c));
  let moved: Uint8Array | null = null;
  if (g.move) {
    fillMask(covered, GW, GH, poly(g.move.area));
    moved = new Uint8Array(GW * GH);
    fillMask(moved, GW, GH, poly(g.move.area, g.move.dx, g.move.dy));
    // The limb is in front of what it touches.
    for (let i = 0; i < moved.length; i++) if (body[i]) moved[i] = 0;
  }
  const put = new Uint8Array(GW * GH);
  const area = new Uint8Array(GW * GH);
  let n = 0;
  for (let i = 0; i < put.length; i++) {
    put[i] = (covered[i] || body[i]) && !moved?.[i] ? 1 : 0;
    area[i] = put[i] || moved?.[i] ? 1 : 0;
    n += area[i];
  }
  if (!n) problems.push("nothing is covered: name the wrong part in cover and the part to paint in parts");
  return { canvas, crop, put, moved, area: grow(area, GW, GH, 5), lengths, problems };
}
