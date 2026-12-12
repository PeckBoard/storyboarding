// Geometry for the page's drawings: the environment model normalized, the
// pane cameras, projection, the expected-shot and screen-side rules, route
// and sightline wall hits, and the canvas 3D renderer (painter's algorithm,
// 1 m quads, near-plane culling). Ported from design/f-reviewer-views.html
// (`proj`, `lookAt`, `charBox`, `expShot`, `sideOf`, `segHit`, `scene`,
// `draw3d`), which PLAN.md names as the reference implementation. Everything
// but `draw3d` is pure, so it is unit-tested on plain data.
//
// Units are metres; map x east, y south (SVG orientation), z up. 3D works in
// right-handed (x, −y, z). Camera convention (PLAN.md, Page Settled in Card
// 4): `yawDeg` is the plan angle of the view direction, 0 = +x (east), 90 =
// +y (south); `pitchDeg` positive looks up; `fovDeg` is horizontal; `z`
// defaults to 1.5 m and `aspect` (width / height) to 5:3.

export const W3 = (x, y, z) => [x, -y, z];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return mul(a, 1 / l);
};
const RAD = Math.PI / 180;
export const DEFAULT_ASPECT = 400 / 240;
export const DEFAULT_FOV_DEG = 55;
export const DEFAULT_WALL_H = 2.6;
const NEAR = 0.08;

const num = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v, d = "") => (typeof v === "string" ? v : d);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/// Fallback colours for characters the model gives none (the design's Mara
/// and Ilo first).
const CHAR_COLOURS = ["#5ec8ff", "#c38bff", "#f5b84b", "#37d39a", "#ff8fb1", "#7ee0d1"];

/// The environment model with every field present and typed, or null when
/// there is no model. Unknown fields are dropped.
export function normEnv(env) {
  if (!env || typeof env !== "object") return null;
  const rooms = arr(env.rooms).map((r, i) => ({
    id: str(r.id, "R" + (i + 1)),
    name: str(r.name, str(r.id, "Room " + (i + 1))),
    x: num(r.x),
    y: num(r.y),
    w: Math.max(0, num(r.w)),
    h: Math.max(0, num(r.h)),
    level: num(r.level),
  }));
  const walls = arr(env.walls).map((w, i) => ({
    id: str(w.id, "W" + (i + 1)),
    x1: num(w.x1),
    y1: num(w.y1),
    x2: num(w.x2),
    y2: num(w.y2),
    height: num(w.height, DEFAULT_WALL_H) || DEFAULT_WALL_H,
  }));
  const doors = arr(env.doors).map((d, i) => ({
    id: str(d.id, "D" + (i + 1)),
    kind: str(d.kind, "door"),
    x1: num(d.x1),
    y1: num(d.y1),
    x2: num(d.x2),
    y2: num(d.y2),
    statesByPane: obj(d.statesByPane),
  }));
  const items = arr(env.items).map((o, i) => ({
    id: str(o.id, "I" + (i + 1)),
    name: str(o.name, str(o.id)),
    room: str(o.room),
    x: num(o.x),
    y: num(o.y),
    w: Math.max(0, num(o.w)),
    d: Math.max(0, num(o.d)),
    h: Math.max(0, num(o.h)),
    rotationDeg: num(o.rotationDeg),
    source: str(o.source),
    provisional: o.provisional === true,
    positionsByPane: obj(o.positionsByPane),
  }));
  const characters = arr(env.characters).map((c, i) => ({
    id: str(c.id, "C" + (i + 1)),
    name: str(c.name, str(c.id, "Character " + (i + 1))),
    heightM: num(c.heightM, 1.75) || 1.75,
    colour: /^#[0-9a-fA-F]{3,8}$/.test(str(c.colour)) ? c.colour : CHAR_COLOURS[i % CHAR_COLOURS.length],
  }));
  const positions = {};
  for (const [pane, at] of Object.entries(obj(env.positions))) {
    const row = {};
    for (const [cid, p] of Object.entries(obj(at))) {
      if (p && typeof p === "object") row[cid] = { x: num(p.x), y: num(p.y), facingDeg: num(p.facingDeg) };
    }
    positions[pane] = row;
  }
  const cameras = {};
  for (const [pane, c] of Object.entries(obj(env.cameras))) {
    if (!c || typeof c !== "object") continue;
    cameras[pane] = {
      x: num(c.x),
      y: num(c.y),
      z: num(c.z, 1.5),
      yawDeg: num(c.yawDeg),
      pitchDeg: num(c.pitchDeg),
      fovDeg: num(c.fovDeg, DEFAULT_FOV_DEG) || DEFAULT_FOV_DEG,
      aspect: num(c.aspect, DEFAULT_ASPECT) || DEFAULT_ASPECT,
    };
  }
  // `GET run` names it `set_states` (snake_case like every plugin answer);
  // PLAN.md's model block and the fixtures say `setStates`.
  const setStates = arr(env.set_states !== undefined ? env.set_states : env.setStates).map((s, i) => ({
    id: str(s.id, "SS" + (i + 1)),
    label: str(s.label, str(s.id)),
    valuesByPane: obj(s.valuesByPane),
    motivatedBy: s.motivatedBy == null ? null : String(s.motivatedBy),
  }));
  const required = arr(env.required).map((r, i) => ({
    id: str(r.id, "Q" + (i + 1)),
    name: str(r.name, str(r.id)),
    room: str(r.room),
    w: num(r.w),
    d: num(r.d),
    h: num(r.h),
    source: str(r.source),
  }));
  return { rooms, walls, doors, items, characters, positions, cameras, setStates, required };
}

/// Where an item stands in a pane: its latest `positionsByPane` entry at or
/// before the pane, else its base position (PLAN.md, Environment Rules).
export function itemAt(item, pane) {
  let best = -1;
  let at = null;
  for (const [k, p] of Object.entries(item.positionsByPane || {})) {
    const n = Number(k);
    if (pane !== null && pane !== undefined && n <= pane && n > best && p && typeof p === "object") {
      best = n;
      at = p;
    }
  }
  return at ? { ...item, x: num(at.x, item.x), y: num(at.y, item.y) } : item;
}

/// The plan's extent: rooms, walls and items together, never empty.
export function envBounds(env) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  const take = (x, y) => {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  };
  if (env) {
    env.rooms.forEach((r) => {
      take(r.x, r.y);
      take(r.x + r.w, r.y + r.h);
    });
    env.walls.forEach((w) => {
      take(w.x1, w.y1);
      take(w.x2, w.y2);
    });
    env.items.forEach((o) => {
      take(o.x, o.y);
      take(o.x + o.w, o.y + o.d);
    });
  }
  if (!Number.isFinite(x0)) return { x: 0, y: 0, w: 10, h: 6 };
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

export function roomAt(env, x, y) {
  if (!env) return null;
  return env.rooms.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) || null;
}

/// The characters placed in a pane, in the model's character order (then any
/// id the model does not list), each with its position.
export function charsAt(env, pane) {
  if (!env) return [];
  const at = env.positions[String(pane)] || {};
  const known = env.characters.filter((c) => at[c.id]).map((c) => ({ ...c, ...at[c.id] }));
  const extra = Object.keys(at)
    .filter((id) => !env.characters.some((c) => c.id === id))
    .map((id, i) => ({ id, name: id, heightM: 1.75, colour: CHAR_COLOURS[(known.length + i) % CHAR_COLOURS.length], ...at[id] }));
  return [...known, ...extra];
}

export function lookAt(e, t) {
  const f = norm(sub(t, e));
  const r = norm(cross(f, [0, 0, 1]));
  const u = cross(r, f);
  return { e, f, r, u };
}

/// Project a 3D point to the screen: [x, y, depth]. Depth < NEAR is behind.
export function proj(cam, W, H, fov, p) {
  const d = sub(p, cam.e);
  const z = dot(d, cam.f);
  const fl = W / 2 / Math.tan(fov / 2);
  return [W / 2 + (fl * dot(d, cam.r)) / z, H / 2 - (fl * dot(d, cam.u)) / z, z];
}

/// A pane's camera as { cam, fov (radians), aspect, raw } or null.
export function paneCam(env, pane) {
  const c = env && env.cameras[String(pane)];
  if (!c) return null;
  const yaw = c.yawDeg * RAD;
  const pitch = c.pitchDeg * RAD;
  const eye = W3(c.x, c.y, c.z);
  const dir = W3(Math.cos(yaw) * Math.cos(pitch), Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch));
  return { cam: lookAt(eye, add(eye, dir)), fov: c.fovDeg * RAD, aspect: c.aspect, raw: c };
}

/// A character's box (0.44 × 0.3 × height) projected through `cam`:
/// [x0, y0, x1, y1] in screen pixels, or null when any corner is behind.
export function charBox(cam, fov, p, W, H, heightM = 1.75) {
  const cs = [];
  for (const dx of [-0.22, 0.22]) for (const dy of [-0.15, 0.15]) for (const z of [0, heightM]) cs.push(W3(p.x + dx, p.y + dy, z));
  const P = cs.map((c) => proj(cam, W, H, fov, c));
  if (P.some((q) => q[2] < NEAR)) return null;
  const xs = P.map((q) => q[0]);
  const ys = P.map((q) => q[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/// The shot size the model expects for a pane (PLAN.md, Geometry Engine):
/// the tallest character's frame-height fraction ≥ 1.6 CU, ≥ 1.1 MCU,
/// ≥ 0.72 MS, else WS. Null without a camera or a character in front of it.
export function expShot(env, pane) {
  const pc = paneCam(env, pane);
  if (!pc) return null;
  const W = 400;
  const H = W / pc.aspect;
  let fr = 0;
  let any = false;
  for (const ch of charsAt(env, pane)) {
    const b = charBox(pc.cam, pc.fov, ch, W, H, ch.heightM);
    if (b) {
      any = true;
      fr = Math.max(fr, (b[3] - b[1]) / H);
    }
  }
  if (!any) return null;
  return fr >= 1.6 ? "CU" : fr >= 1.1 ? "MCU" : fr >= 0.72 ? "MS" : "WS";
}

/// Characters whose box falls inside the pane camera's frame.
export function inFrame(env, pane) {
  const pc = paneCam(env, pane);
  if (!pc) return null;
  const W = 400;
  const H = W / pc.aspect;
  return charsAt(env, pane)
    .filter((ch) => {
      const b = charBox(pc.cam, pc.fov, ch, W, H, ch.heightM);
      return b && b[2] > 0 && b[0] < W && b[3] > 0 && b[1] < H;
    })
    .map((ch) => ch.name);
}

/// Which side of the line between the pane's first two characters the
/// camera is on (+1 / −1), 0 on the line, null when the pane lacks either.
export function sideOf(env, pane) {
  const ch = charsAt(env, pane);
  const c = env && env.cameras[String(pane)];
  if (ch.length < 2 || !c) return null;
  const [a, b] = ch;
  return Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
}

/// The first wall the segment a → b properly crosses (openings are gaps
/// between wall segments, so passing a door is clear), or null.
export function segHit(env, a, b) {
  if (!env) return null;
  const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  for (const w of env.walls) {
    const c = [w.x1, w.y1];
    const d = [w.x2, w.y2];
    if (o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0) return w.id;
  }
  return null;
}

/// The pane before `pane` (in pane order) where a character also stands.
function prevWith(env, panes, pane, cid) {
  const idx = panes.indexOf(pane);
  for (let j = idx - 1; j >= 0; j--) {
    const at = env.positions[String(panes[j])];
    if (at && at[cid]) return panes[j];
  }
  return null;
}

/// The geospatial checks for one pane, computed from the plan: each route
/// from the previous pane, each sightline between pairs, the camera's room.
/// `panes` is the pane index order. Rows: { check, value, bad }.
export function geoRows(env, pane, panes, label) {
  if (!env) return [];
  const rows = [];
  const ch = charsAt(env, pane);
  for (const c of ch) {
    const prev = prevWith(env, panes, pane, c.id);
    if (prev === null) continue;
    const p = env.positions[String(prev)][c.id];
    const hit = segHit(env, [p.x, p.y], [c.x, c.y]);
    rows.push({ check: `${c.name}'s route ${label(prev)} → ${label(pane)}`, value: hit ? "Crosses " + hit : "Clear of walls", bad: !!hit });
  }
  for (let i = 0; i < ch.length; i++)
    for (let j = i + 1; j < ch.length; j++) {
      const hit = segHit(env, [ch[i].x, ch[i].y], [ch[j].x, ch[j].y]);
      rows.push({ check: `Sightline ${ch[i].name} ↔ ${ch[j].name}`, value: hit ? "Blocked by " + hit : "Clear", bad: !!hit });
    }
  const c = env.cameras[String(pane)];
  if (c) {
    const room = roomAt(env, c.x, c.y);
    rows.push({ check: `Camera ${label(pane)} position`, value: room ? "Inside " + room.name : "Outside the set", bad: !room });
  }
  return rows;
}

/// Does the route into `pane` cross a wall for any character?
export function routeHit(env, pane, panes) {
  if (!env) return null;
  for (const c of charsAt(env, pane)) {
    const prev = prevWith(env, panes, pane, c.id);
    if (prev === null) continue;
    const p = env.positions[String(prev)][c.id];
    const hit = segHit(env, [p.x, p.y], [c.x, c.y]);
    if (hit) return hit;
  }
  return null;
}

/// Plan → screen angle word for a pitch.
export function angleWord(pitchDeg) {
  if (pitchDeg >= 60) return "overhead";
  if (pitchDeg <= -60) return "overhead";
  if (pitchDeg > 12) return "low";
  if (pitchDeg < -12) return "high";
  return "eye";
}

// ── 3D scene ─────────────────────────────────────────────────────────────────

export const CL = {
  floor: [205, 200, 190],
  floor2: [198, 193, 183],
  wall: [232, 228, 220],
  obj: [178, 171, 158],
  bad: [255, 110, 110],
  hl: [139, 156, 255],
};

function hexRgb(h) {
  const s = h.replace("#", "");
  const f = s.length === 3 ? s.split("").map((c) => c + c).join("") : s.slice(0, 6);
  const n = parseInt(f, 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [200, 200, 200];
}

/// A box with its footprint rotated about its centre: five faces.
function boxQ(q, x, y, z, w, d, h, rotDeg, col) {
  const cx = x + w / 2;
  const cy = y + d / 2;
  const r = (rotDeg || 0) * RAD;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const pt = (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  };
  const b = [pt(x, y), pt(x + w, y), pt(x + w, y + d), pt(x, y + d)];
  const P = (p, zz) => W3(p[0], p[1], zz);
  q.push({ p: b.map((p) => P(p, z + h)), c: col, s: 1, e: 1 });
  const shades = [0.66, 0.9, 0.82, 0.72];
  for (let i = 0; i < 4; i++) {
    const a = b[i];
    const c = b[(i + 1) % 4];
    q.push({ p: [P(a, z), P(c, z), P(c, z + h), P(a, z + h)], c: col, s: shades[i], e: 1 });
  }
}

/// The quads of the environment for one pane: 1 m floor tiles per room,
/// 1 m wall segments, item boxes and the pane's characters.
export function sceneQuads(env, o = {}) {
  const q = [];
  if (!env) return q;
  const badWalls = o.badWalls || new Set();
  const badItems = o.badItems || new Set();
  for (const r of env.rooms) {
    const nx = Math.max(1, Math.ceil(r.w));
    const ny = Math.max(1, Math.ceil(r.h));
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < ny; j++) {
        const x0 = r.x + i;
        const y0 = r.y + j;
        const x1 = Math.min(r.x + r.w, x0 + 1);
        const y1 = Math.min(r.y + r.h, y0 + 1);
        q.push({ p: [W3(x0, y0, 0), W3(x1, y0, 0), W3(x1, y1, 0), W3(x0, y1, 0)], c: (i + j) % 2 ? CL.floor : CL.floor2, s: 1 });
      }
  }
  for (const w of env.walls) {
    const L = Math.hypot(w.x2 - w.x1, w.y2 - w.y1);
    const n = Math.max(1, Math.ceil(L));
    const H = o.cutaway ? Math.min(w.height, 1) : w.height;
    const bad = badWalls.has(w.id);
    for (let k = 0; k < n; k++) {
      const a = k / n;
      const b = (k + 1) / n;
      const ax = w.x1 + (w.x2 - w.x1) * a;
      const ay = w.y1 + (w.y2 - w.y1) * a;
      const bx = w.x1 + (w.x2 - w.x1) * b;
      const by = w.y1 + (w.y2 - w.y1) * b;
      q.push({ p: [W3(ax, ay, 0), W3(bx, by, 0), W3(bx, by, H), W3(ax, ay, H)], c: bad ? CL.bad : CL.wall, s: Math.abs(w.x1 - w.x2) < 1e-6 ? 0.86 : 0.74, e: 1 });
    }
  }
  for (const base of env.items) {
    const it = itemAt(base, o.pane);
    const col = badItems.has(it.id) ? CL.bad : o.hl === it.id ? CL.hl : CL.obj;
    boxQ(q, it.x, it.y, 0, it.w, it.d, Math.max(0.02, it.h), it.rotationDeg, col);
  }
  if (o.pane !== undefined && o.pane !== null) {
    for (const ch of charsAt(env, o.pane)) {
      const col = hexRgb(ch.colour);
      const body = ch.heightM * 0.81;
      boxQ(q, ch.x - 0.22, ch.y - 0.15, 0, 0.44, 0.3, body, ch.facingDeg, col);
      boxQ(q, ch.x - 0.13, ch.y - 0.13, body + 0.06, 0.26, 0.26, ch.heightM - body - 0.06, ch.facingDeg, col);
    }
  }
  return q;
}

/// The orbit camera around the environment's centre.
export function orbitCam(env, orbit) {
  const b = envBounds(env);
  const T = W3(b.x + b.w / 2, b.y + b.h / 2, 0);
  const cp = Math.cos(orbit.pitch);
  return lookAt(add(T, mul([cp * Math.cos(orbit.yaw), cp * Math.sin(orbit.yaw), Math.sin(orbit.pitch)], orbit.dist)), T);
}

/// A good starting orbit distance for the environment's size.
export function orbitDist(env) {
  const b = envBounds(env);
  return Math.max(12, Math.min(80, Math.hypot(b.w, b.h) * 1.15));
}

/// Paint the environment through `cam` on a canvas of CSS size W × H.
/// opt: { bg, dark, cutaway, pane, frustum (pane index), expect (pane index),
/// badWalls, badItems, hl, label(pane) }.
export function draw3d(cv, W, H, env, cam, fov, opt = {}) {
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  cv.width = Math.max(1, Math.round(W * dpr));
  cv.height = Math.max(1, Math.round(H * dpr));
  const g = cv.getContext && cv.getContext("2d");
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = opt.bg || "#d9d5cc";
  g.fillRect(0, 0, W, H);
  if (!env || !cam) return;
  const quads = sceneQuads(env, opt);
  const out = [];
  for (const f of quads) {
    const pp = f.p.map((p) => proj(cam, W, H, fov, p));
    if (pp.some((p) => p[2] < NEAR)) continue;
    out.push({ pp, z: pp.reduce((a, p) => a + p[2], 0) / pp.length, f });
  }
  out.sort((a, b) => b.z - a.z);
  for (const o of out) {
    const c = o.f.c.map((v) => Math.round(v * o.f.s * (opt.dark ? 0.82 : 1)));
    g.beginPath();
    o.pp.forEach((p, k) => (k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.closePath();
    g.fillStyle = `rgb(${c})`;
    g.fill();
    g.strokeStyle = o.f.e ? "rgba(40,42,50,.35)" : `rgb(${c})`;
    g.lineWidth = o.f.e ? 0.8 : 0.6;
    g.stroke();
  }
  const label = opt.label || ((i) => String(i + 1));
  if (opt.frustum !== undefined && opt.frustum !== null) {
    const pc = paneCam(env, opt.frustum);
    if (pc) {
      const tx = Math.tan(pc.fov / 2);
      const ty = tx / pc.aspect;
      const L = 3.2;
      const cs = [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ].map(([a, b]) => add(pc.cam.e, mul(add(pc.cam.f, add(mul(pc.cam.r, a * tx), mul(pc.cam.u, b * ty))), L)));
      const e = proj(cam, W, H, fov, pc.cam.e);
      const P = cs.map((c) => proj(cam, W, H, fov, c));
      if (e[2] > NEAR && P.every((p) => p[2] > NEAR)) {
        g.strokeStyle = "#8b9cff";
        g.lineWidth = 1.6;
        g.fillStyle = "rgba(139,156,255,.16)";
        g.beginPath();
        P.forEach((p, k) => (k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
        g.closePath();
        g.fill();
        g.stroke();
        P.forEach((p) => {
          g.beginPath();
          g.moveTo(e[0], e[1]);
          g.lineTo(p[0], p[1]);
          g.stroke();
        });
        g.fillStyle = "#8b9cff";
        g.beginPath();
        g.arc(e[0], e[1], 6, 0, 7);
        g.fill();
        g.fillStyle = "#fff";
        g.font = "600 9px Inter,system-ui";
        g.textAlign = "center";
        g.fillText(label(opt.frustum).slice(-3), e[0], e[1] + 3);
      }
    }
  }
  if (opt.expect !== undefined && opt.expect !== null) {
    g.setLineDash([5, 4]);
    g.lineWidth = 1.6;
    g.font = "600 11px Inter,system-ui";
    g.textAlign = "left";
    for (const ch of charsAt(env, opt.expect)) {
      const b = charBox(cam, fov, ch, W, H, ch.heightM);
      if (!b || b[2] < 0 || b[0] > W) continue;
      g.strokeStyle = ch.colour;
      g.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      g.fillStyle = ch.colour;
      g.fillText(ch.name + " · expected", Math.max(2, b[0]), Math.max(12, b[1] - 4));
    }
    g.setLineDash([]);
  }
}
