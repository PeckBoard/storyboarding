// The set mock (docs/WRITER.md, Fixes Guided by Pictures): what a pane's
// camera sees in the set plan, as labelled blocks. Walls, doors, items and the
// characters as standing stand-ins with a yellow block for where they face.
// Pure: the same camera basis as the geometry checks (geometry/camera.ts), so
// the picture and the computed findings can never disagree.

import { type Basis, NEAR, cameraBasis, frameOf } from "./geometry/camera";
import { type Vec3, dot, sub } from "./geometry/vec";
import { Canvas, GUIDE_W, type RGB } from "./raster";
import type { EnvCamera, EnvModel, EnvPosition } from "./types";

export interface MockObject {
  id: string;
  name: string;
  kind: "item" | "door" | "character";
  /// Its middle and extent across the frame, 0 left to 1 right.
  x: number;
  from: number;
  to: number;
  /// Share of the frame it covers, and metres from the camera.
  share: number;
  distance_m: number;
}

export interface SetMock {
  canvas: Canvas;
  /// What is visible, from left to right.
  objects: MockObject[];
  notes: string[];
  /// What one sees of each thing, as a box: id → [x0, y0, x1, y1], 0–1 of the frame.
  extents: Record<string, [number, number, number, number]>;
}

const WALL: RGB = [176, 182, 192];
const FLOOR: RGB = [134, 140, 150];
const GRID: RGB = [104, 110, 120];
const DOOR: RGB = [226, 204, 120];
const LINE: RGB = [26, 28, 32];
const FACE: RGB = [255, 225, 80];
const SPACE: RGB = [14, 20, 44];
const ITEMS: RGB[] = [[196, 152, 96], [90, 175, 150], [235, 110, 70], [170, 120, 190], [120, 160, 90], [205, 120, 140], [110, 140, 200], [190, 175, 80], [90, 170, 190], [175, 130, 110]];
/// Beside a mannequin nothing of the set is red or blue: those are its sides.
const CALM: RGB[] = [[150, 140, 96], [104, 140, 104], [146, 118, 150], [170, 150, 120], [120, 124, 92], [112, 100, 84], [164, 164, 128], [128, 104, 124], [92, 118, 98], [180, 166, 146]];
/// An opening or a pane of glass: in a picture that is painted over it is a
/// dark surface, or the painter would close it.
const OPENING = /breach|hull perimeter|barrier|force ?field|window|glass|viewport|open cent(re|er)/i;
/// Something one sees through is drawn as an outline.
const SEE_THROUGH = /transparent|see-through|glass|shimmer|open cent(re|er)|force ?field|wreckage|debris field|wires|cables?\b/i;
/// A rail is modelled as long as it runs and as high as it is mounted; drawn
/// as that block it would be a wall hiding whoever holds it.
const RAIL = /\b(hand)?rails?\b|\bhandholds?\b|\bgrab ?bars?\b|\brailings?\b/i;
const BAR = 0.045;
const OVERHEAD = /\bceiling\b|\boverhead\b/i;
const FLOATING = /\bfloating\b|\bhovering\b/i;

/// Closer than this to a character's middle the camera is that character's
/// own eyes (or as good as), and its stand-in would fill the frame.
const OWN_EYES_M = 0.5;

interface Shape {
  name: string;
  id: string;
  kind: "wall" | MockObject["kind"];
  colour: RGB;
  corners: Vec3[];
  outline: boolean;
}

/// The eight corners of a block on the plan, turned about its middle. World
/// is (x, −y, z), as in the geometry checks.
function block(x: number, y: number, w: number, d: number, z0: number, z1: number, deg = 0): Vec3[] {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  const at = ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([i, j]) => {
    const dx = (i * w) / 2;
    const dy = (j * d) / 2;
    return [x + dx * c - dy * s, y + dx * s + dy * c] as const;
  });
  return [z0, z1].flatMap((z) => at.map(([px, py]): Vec3 => [px, -py, z]));
}

/// Along a wall or door segment.
function slab(x1: number, y1: number, x2: number, y2: number, thick: number, z0: number, z1: number): Vec3[] {
  const len = Math.hypot(x2 - x1, y2 - y1);
  return block((x1 + x2) / 2, (y1 + y2) / 2, len + thick, thick, z0, z1, (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI);
}

/// The value a per-pane record has at a pane: the last one set up to it.
export function atPane<T>(byPane: Record<string, T> | null | undefined, pane: number): T | null {
  let best = -1;
  for (const k of Object.keys(byPane ?? {})) {
    const n = Number(k);
    if (n <= pane && n > best) best = n;
  }
  return best < 0 ? null : byPane![String(best)];
}

/// What carries a character: the height given, else the top of the solid item
/// they are placed on, else the floor.
export function restingOf(env: EnvModel, pane: number, p: EnvPosition): { z: number; on: string | null; long: { deg: number; x: number; y: number } | null } {
  let best: { z: number; on: string; long: { deg: number; x: number; y: number } } | null = null;
  for (const it of env.items) {
    if (!(it.h >= 0.15 && it.h <= 1.6) || [SEE_THROUGH, RAIL, OVERHEAD, FLOATING].some((r) => r.test(it.name)) || RAIL.test(it.id) || /\bz\s*=?\s*\d/i.test(it.name)) continue;
    const at = atPane(it.positionsByPane, pane) ?? it;
    const r = (-it.rotationDeg * Math.PI) / 180;
    const dx = p.x - at.x;
    const dy = p.y - at.y;
    if (Math.abs(dx * Math.cos(r) - dy * Math.sin(r)) > it.w / 2 || Math.abs(dx * Math.sin(r) + dy * Math.cos(r)) > it.d / 2) continue;
    if (!best || it.h > best.z) best = { z: it.h, on: it.id, long: { deg: it.rotationDeg + (it.d > it.w ? 90 : 0), x: at.x, y: at.y } };
  }
  return { z: p.z ?? best?.z ?? 0, on: best && (p.z === undefined || Math.abs(p.z - best.z) < 0.15) ? best.on : null, long: best?.long ?? null };
}

function shapesOf(env: EnvModel, pane: number, cam: EnvCamera, positions: Record<string, EnvPosition>, notes: string[]): Shape[] {
  const out: Shape[] = [];
  for (const w of env.walls) out.push({ name: "", id: w.id, kind: "wall", colour: WALL, corners: slab(w.x1, w.y1, w.x2, w.y2, 0.08, 0, w.height || 2.6), outline: false });
  for (const d of env.doors) {
    const state = String(atPane(d.statesByPane, pane) ?? "");
    if (!/closed|sealed|shut/i.test(state)) continue;
    out.push({ name: d.id, id: d.id, kind: "door", colour: DOOR, corners: slab(d.x1, d.y1, d.x2, d.y2, 0.05, 0, 2.2), outline: false });
  }
  const ceiling = Math.min(3.4, ...env.walls.map((w) => w.height || 2.6));
  env.items.forEach((it, i) => {
    const moved = atPane(it.positionsByPane, pane);
    // The model has no height above the floor; builders write it in the name
    // ("Vent • z 2.6"), and it is the item's middle.
    const z = /\bz\s*=?\s*(\d+(?:\.\d+)?)/i.exec(it.name);
    const rail = RAIL.test(it.name) || RAIL.test(it.id);
    let low = 0;
    let high = it.h;
    if (rail) {
      high = (z ? Number(z[1]) : it.h) + BAR / 2;
      low = Math.max(0, high - BAR);
    } else if (z || OVERHEAD.test(it.name) || FLOATING.test(it.name)) {
      low = Math.max(0, z ? Number(z[1]) - it.h / 2 : OVERHEAD.test(it.name) ? ceiling - it.h : 1.4 - it.h / 2);
      high = low + it.h;
    }
    out.push({
      name: it.name,
      id: it.id,
      kind: "item",
      colour: ITEMS[i % ITEMS.length],
      corners: block(moved?.x ?? it.x, moved?.y ?? it.y, it.w, it.d, low, high, it.rotationDeg),
      outline: SEE_THROUGH.test(it.name),
    });
  });
  for (const c of env.characters) {
    const p = positions[c.id];
    if (!p) continue;
    if (Math.hypot(p.x - cam.x, p.y - cam.y) < OWN_EYES_M && cam.z < c.heightM + 0.3) {
      notes.push(`${c.name} stands at the camera (their own view, or right behind it), so their block is left out`);
      continue;
    }
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c.colour);
    const colour: RGB = m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [97, 182, 228];
    const H = c.heightM;
    const a = (p.facingDeg * Math.PI) / 180;
    const add = (corners: Vec3[], col: RGB) => out.push({ name: c.name, id: c.id, kind: "character", colour: col, corners, outline: false });
    const { z, on, long } = restingOf(env, pane, p);
    if (on) notes.push(`${c.name} is ON ${on} (its top is at ${Math.round(z * 100) / 100} m), never in it`);
    if (p.posture === "lying") {
      // Along the thing they lie on, the head toward the way given.
      const deg = long ? (Math.cos(((long.deg - p.facingDeg) * Math.PI) / 180) >= 0 ? long.deg : long.deg + 180) : p.facingDeg;
      const ux = Math.cos((deg * Math.PI) / 180);
      const uy = Math.sin((deg * Math.PI) / 180);
      const mx = long ? long.x : p.x;
      const my = long ? long.y : p.y;
      add(block(mx - ux * H * 0.075, my - uy * H * 0.075, H * 0.845, 0.42, z, z + 0.24, deg), colour);
      add(block(mx + ux * H * 0.43, my + uy * H * 0.43, H * 0.14, 0.17, z + 0.02, z + 0.22, deg), colour);
      add(block(mx + ux * H * 0.43, my + uy * H * 0.43, 0.06, 0.08, z + 0.22, z + 0.28, deg), FACE);
      continue;
    }
    // Sitting: the seat at z, the thighs forward and the shins down.
    const low = p.posture === "sitting" ? z - H * 0.47 : z;
    if (p.posture === "sitting") {
      add(block(p.x + 0.24 * Math.cos(a), p.y + 0.24 * Math.sin(a), 0.44, 0.36, z, z + 0.15, p.facingDeg), colour);
      add(block(p.x + 0.42 * Math.cos(a), p.y + 0.42 * Math.sin(a), 0.12, 0.32, Math.max(0, z - 0.45), z, p.facingDeg), colour);
    }
    // Shoulders across the way they face.
    add(block(p.x, p.y, 0.24, 0.42, z, low + H * 0.845, p.facingDeg), colour);
    add(block(p.x, p.y, 0.2, 0.17, low + H * 0.86, low + H, p.facingDeg), colour);
    add(block(p.x + 0.17 * Math.cos(a), p.y + 0.17 * Math.sin(a), 0.14, 0.06, low + H * 0.9, low + H * 0.94, p.facingDeg), FACE);
  }
  return out;
}

/// Corner indices of the six faces, and how lit each is.
const FACES: [number, number, number, number, number][] = [
  [0, 1, 2, 3, 0.7],
  [4, 5, 6, 7, 1.12],
  [0, 1, 5, 4, 0.86],
  [1, 2, 6, 5, 0.98],
  [2, 3, 7, 6, 0.8],
  [3, 0, 4, 7, 0.92],
];

/// Into the camera's own axes: right, up, forward.
function view(b: Basis, p: Vec3): Vec3 {
  const d = sub(p, b.e);
  return [dot(d, b.r), dot(d, b.u), dot(d, b.f)];
}

/// The part of a polygon in front of the near plane.
function clipNear(points: Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  points.forEach((a, i) => {
    const b = points[(i + 1) % points.length];
    if (a[2] >= NEAR) out.push(a);
    if (a[2] >= NEAR !== b[2] >= NEAR) {
      const t = (NEAR - a[2]) / (b[2] - a[2]);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, NEAR]);
    }
  });
  return out;
}

const shade = (c: RGB, k: number): RGB => c.map((v) => v * k) as RGB;

/// A short label: the name up to its first remark, and of a long one the end,
/// where the noun is ("Displaced dusty electric oven").
export function mockLabel(name: string): string {
  const s = name.split(/ [•·(]|[,.;(]| (?:exposing|with|above|along|across|on|at|over|under|near) /)[0].toUpperCase().replace(/[^A-Z0-9 -]/g, " ").replace(/\s+/g, " ").trim();
  const words = s.split(" ");
  while (words.length > 1 && words.join(" ").length > 20) words.shift();
  return words.join(" ").slice(0, 20);
}

/// A posed figure in place of a character's standing block (mannequin.ts).
export interface MockFigure {
  id: string;
  name: string;
  distance: number;
  /// The item that carries them, and how high its top is.
  on?: string;
  top?: number;
  paint: (canvas: Canvas, owner: number) => void;
}

export interface MockOptions {
  figures?: MockFigure[];
  /// Characters that are not in this shot.
  absent?: string[];
  /// To be painted over: no labels, and openings as dark surfaces.
  bare?: boolean;
}

/// How far a character is from the camera, and how tall they are in the frame
/// (standing), as the plan has them; null when they are behind it.
export function standingHeight(camera: EnvCamera, p: EnvPosition, heightM: number): { distance: number; height: number } | null {
  const frame = frameOf(camera);
  const mid = view(cameraBasis(camera), [p.x, -p.y, (p.z ?? 0) + (p.posture === "lying" ? 0.12 : heightM / 2)]);
  if (mid[2] < 0.3) return null;
  return { distance: mid[2], height: (heightM * (frame.W / 2 / Math.tan(frame.fov / 2))) / mid[2] };
}

/// Draw what `camera` sees of the set at a pane.
export function drawSetMock(env: EnvModel, pane: number, camera: EnvCamera, given: Record<string, EnvPosition>, opts: MockOptions = {}): SetMock {
  const frame = frameOf(camera);
  const W = GUIDE_W;
  const H = Math.max(200, Math.min(1400, Math.round(W / frame.W)));
  const canvas = new Canvas(W, H, [112, 118, 130]);
  const basis = cameraBasis(camera);
  const focal = W / 2 / Math.tan(frame.fov / 2);
  const toPixel = (v: Vec3): [number, number, number] => [W / 2 + (focal * v[0]) / v[2], H / 2 - (focal * v[1]) / v[2], 1 / v[2]];
  const notes: string[] = [];
  const figures = opts.figures ?? [];
  const gone = new Set([...(opts.absent ?? []), ...figures.map((f) => f.id)]);
  const positions = Object.fromEntries(Object.entries(given).filter(([id]) => !gone.has(id)));
  const shapes = shapesOf(env, pane, camera, positions, notes);
  if (figures.length) shapes.filter((s) => s.kind === "item").forEach((s, i) => (s.colour = CALM[i % CALM.length]));

  const floor = canvas.colour(FLOOR);
  for (const r of env.rooms) {
    const c = clipNear([[r.x, -r.y, 0], [r.x + r.w, -r.y, 0], [r.x + r.w, -(r.y + r.h), 0], [r.x, -(r.y + r.h), 0]].map((p) => view(basis, p as Vec3)));
    if (c.length > 2) canvas.fill(c.map(toPixel), floor, -2);
  }
  const line3 = (a: Vec3, b: Vec3, colour: number, seen?: (x: number, y: number) => void) => {
    const c = clipNear([view(basis, a), view(basis, b)]);
    if (c.length >= 2) canvas.line(toPixel(c[0]), toPixel(c[1]), colour, seen);
  };
  shapes.forEach((s, i) => {
    const open = s.outline && opts.bare && OPENING.test(s.name);
    if (s.outline && !open) return;
    const pts = s.corners.map((p) => view(basis, p));
    if (pts.every((p) => p[2] < NEAR)) return;
    FACES.forEach(([a, b, c, d, k], f) => {
      const poly = clipNear([pts[a], pts[b], pts[c], pts[d]]);
      if (poly.length > 2) canvas.fill(poly.map(toPixel), canvas.colour(open ? SPACE : shade(s.colour, k)), i * 6 + f);
    });
  });
  figures.forEach((f, j) => {
    // A body lies on its bed: seen from above, the bed hides none of it.
    const bed = f.on && camera.z > (f.top ?? 0) ? shapes.findIndex((s) => s.kind === "item" && s.id === f.on) : -1;
    if (bed >= 0) for (let i = 0; i < canvas.owner.length; i++) if (canvas.owner[i] >= bed * 6 && canvas.owner[i] < bed * 6 + 6) canvas.near[i] = 0;
    f.paint(canvas, (shapes.length + j) * 6);
  });
  // One metre lines on the floor, where nothing stands on them.
  const grid = canvas.colour(GRID);
  for (const r of env.rooms) {
    if (r.w > 30 || r.h > 30) continue;
    for (let x = Math.ceil(r.x); x <= r.x + r.w; x++) line3([x, -r.y, 0], [x, -(r.y + r.h), 0], grid);
    for (let y = Math.ceil(r.y); y <= r.y + r.h; y++) line3([r.x, -y, 0], [r.x + r.w, -y, 0], grid);
  }

  // Outlines, and where each thing is seen.
  const ink = canvas.colour(LINE);
  const seen = [...shapes, ...figures].map(() => ({ n: 0, x: 0, y: 0, lo: W, hi: 0, top: H, low: 0 }));
  const edge: number[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const o = canvas.owner[i];
      if (o >= 0) {
        const s = seen[(o / 6) | 0];
        s.n++;
        s.x += x;
        s.y += y;
        if (x < s.lo) s.lo = x;
        if (x > s.hi) s.hi = x;
        if (y < s.top) s.top = y;
        if (y > s.low) s.low = y;
      }
      if ((x + 1 < W && canvas.owner[i + 1] !== o) || (y + 1 < H && canvas.owner[i + W] !== o)) edge.push(i);
    }
  }
  for (const i of edge) canvas.px[i] = ink;
  shapes.forEach((s, i) => {
    if (!s.outline || (opts.bare && OPENING.test(s.name))) return;
    const colour = canvas.colour(shade(s.colour, 1.1));
    // Only the edges that no wall or thing hides count: a hull opening two
    // rooms away is not in this picture.
    let lo = W;
    let hi = -1;
    let top = H;
    let low = -1;
    const mark = (x: number, y: number) => {
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
      top = Math.min(top, y);
      low = Math.max(low, y);
    };
    for (const [a, b, c, d] of FACES) for (const [p, q] of [[a, b], [b, c], [c, d], [d, a]]) line3(s.corners[p], s.corners[q], colour, mark);
    if (hi - lo < 4 && low - top < 4) return;
    const n = Math.max(1, hi - lo) * Math.max(1, low - top);
    seen[i] = { n, x: ((lo + hi) / 2) * n, y: (top + (low - top) * 0.2) * n, lo, hi, top, low };
  });

  // One entry per thing: a character is three blocks.
  const objects: (MockObject & { y: number; cx: number })[] = [];
  const byId = new Map<string, { n: number; x: number; y: number; lo: number; hi: number; top: number; low: number; s: Shape }>();
  const extents: SetMock["extents"] = {};
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  const box = (e: { lo: number; hi: number; top: number; low: number }): [number, number, number, number] => [r4(e.lo / W), r4(e.top / H), r4((e.hi + 1) / W), r4((e.low + 1) / H)];
  shapes.forEach((s, i) => {
    if (s.kind === "wall" || !seen[i].n) return;
    const k = `${s.kind}:${s.id}`;
    const e = byId.get(k);
    if (!e) byId.set(k, { ...seen[i], s });
    else Object.assign(e, { n: e.n + seen[i].n, x: e.x + seen[i].x, y: e.y + seen[i].y, lo: Math.min(e.lo, seen[i].lo), hi: Math.max(e.hi, seen[i].hi), top: Math.min(e.top, seen[i].top), low: Math.max(e.low, seen[i].low) });
  });
  figures.forEach((f, j) => {
    const e = seen[shapes.length + j];
    if (e.n) extents[f.id] = box(e);
    if (e.n) objects.push({ id: f.id, name: f.name, kind: "character", x: Math.round((e.x / e.n / W) * 1000) / 1000, from: Math.round((e.lo / W) * 1000) / 1000, to: Math.round((e.hi / W) * 1000) / 1000, share: Math.round((e.n / (W * H)) * 1000) / 1000, distance_m: Math.round(f.distance * 10) / 10, y: e.y / e.n, cx: e.x / e.n });
  });
  for (const e of byId.values()) {
    const share = e.n / (W * H);
    if (share < 0.0006) continue;
    extents[e.s.id] = box(e);
    const mid = e.s.corners.reduce((a, c) => [a[0] + c[0] / 8, a[1] + c[1] / 8, a[2] + c[2] / 8] as Vec3, [0, 0, 0] as Vec3);
    const d = sub(mid, basis.e);
    const r3 = (v: number) => Math.round(v * 1000) / 1000;
    objects.push({ id: e.s.id, name: e.s.name, kind: e.s.kind as MockObject["kind"], x: r3(e.x / e.n / W), from: r3(e.lo / W), to: r3(e.hi / W), share: r3(share), distance_m: Math.round(Math.hypot(d[0], d[1], d[2]) * 10) / 10, y: e.y / e.n, cx: e.x / e.n });
  }

  // Labels, the largest things first, none on another.
  const paper = canvas.colour([18, 20, 26]);
  const white = canvas.colour([240, 242, 248]);
  const used: [number, number, number, number][] = [];
  for (const o of opts.bare ? [] : [...objects].sort((a, b) => b.share - a.share).slice(0, 14)) {
    const text = mockLabel(o.name) || o.id.toUpperCase();
    const w = text.length * 12 + 6;
    let x = Math.max(2, Math.min(W - w - 2, Math.round(o.cx - w / 2)));
    let y = Math.max(2, Math.min(H - 22, Math.round(o.y - 10)));
    let free = false;
    for (let k = 0; k < 8 && !free; k++) {
      free = !used.some(([a, b, c, d]) => x < c && x + w > a && y < d && y + 20 > b);
      if (!free) y += (k % 2 ? 1 : -1) * 22 * (k + 1);
      if (y < 2 || y > H - 22) y = Math.max(2, Math.min(H - 22, y));
    }
    if (!free) continue;
    used.push([x, y, x + w, y + 20]);
    canvas.rect(x, y, x + w, y + 20, paper);
    canvas.text(text, x + 4, y + 3, 2, white);
  }
  if (!objects.length) notes.push("nothing of the set but walls and floor is in this camera's view");
  return { canvas, notes, extents, objects: objects.map(({ y: _y, cx: _cx, ...o }) => o).sort((a, b) => a.x - b.x) };
}
