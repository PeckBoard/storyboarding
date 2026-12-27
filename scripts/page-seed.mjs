// Seed a scratch Peckboard with a run the page can show in full, for checking
// every view in a real browser on real routes (card 4). Run from the
// Peckboard checkout root while scratch-peckboard.mjs is up:
//
//   node peck-plugins/storyboarding/scripts/page-seed.mjs [tmp-sb-scratch/info.json]
//
// It draws the design's twelve panes and their two storyboard pages as PNGs
// into the scratch story folder, starts a run with all eleven reviewers,
// registers the panes (each with its own image and its box on a page image),
// commits the design's environment model through an environment builder
// session, runs round 1 with the design's findings and a report per role,
// records two changes inside one batch window and leaves the change review
// RUNNING part-way (some reviewers done, the rest mid-pane), so the page is
// live. Prints the run id and the page URL. Every session is a mock:block
// session standing in for the agent.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { airlockEnv, airlockReports, LABELS } from "../test/fixtures/airlock.mjs";

const infoPath = process.argv[2] || "tmp-sb-scratch/info.json";
const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
const API = "/api/plugin-ui/storyboarding";

// ── a tiny raster for the stand-in drawings ─────────────────────────────────

function raster(w, h, bg) {
  const px = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) bg.forEach((v, k) => (px[i * 3 + k] = v));
  const dot = (x, y, r, c) => {
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r * r) continue;
        const X = Math.round(x + dx);
        const Y = Math.round(y + dy);
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        c.forEach((v, k) => (px[(Y * w + X) * 3 + k] = v));
      }
  };
  const line = (x0, y0, x1, y1, r, c) => {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    for (let i = 0; i <= n; i++) dot(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, r, c);
  };
  const rect = (x, y, rw, rh, r, c) => {
    line(x, y, x + rw, y, r, c);
    line(x + rw, y, x + rw, y + rh, r, c);
    line(x + rw, y + rh, x, y + rh, r, c);
    line(x, y + rh, x, y, r, c);
  };
  const circle = (cx, cy, rad, r, c) => {
    const n = Math.ceil(rad * 7);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      dot(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad, r, c);
    }
  };
  const fill = (x, y, rw, rh, c) => {
    for (let Y = Math.max(0, y); Y < Math.min(h, y + rh); Y++) for (let X = Math.max(0, x); X < Math.min(w, x + rw); X++) c.forEach((v, k) => (px[(Y * w + X) * 3 + k] = v));
  };
  const png = () => {
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(td) >>> 0);
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
  };
  return { line, rect, circle, fill, png };
}

const INK = [44, 47, 54];
const SOFT = [154, 160, 171];

/// The design's stand-in pane drawing (its `paneSvg`), into `r` at a scale.
function drawPane(r, i, ox, oy, sx, sy) {
  const X = (x) => ox + x * sx;
  const Y = (y) => oy + y * sy;
  const off = ((i * 29) % 40) - 20;
  const f2 = (i * 53) % 50;
  const vx = 200 + off * 2;
  const vy = 96;
  for (const [x, y] of [[0, 0], [400, 0], [0, 240], [400, 240]]) r.line(X(x), Y(y), X(vx + (x ? 60 : -60)), Y(vy + (y ? 50 : -40)), 0, SOFT);
  r.rect(X(vx - 60), Y(vy - 40), 120 * sx, 90 * sy, 0, SOFT);
  const dx = i % 3 === 0 ? 40 : i % 3 === 1 ? 290 : 150;
  r.rect(X(dx), Y(62), 58 * sx, 118 * sy, 1, INK);
  r.circle(X(dx + 29), Y(120), 9 * sx, 1, INK);
  const fig = (fx, fy, sc) => {
    const P = (x, y) => [X(fx + x * sc), Y(fy + y * sc)];
    r.circle(...P(0, 0), 14 * sc * sx, 1, INK);
    const L = (a, b, c, d) => r.line(...P(a, b), ...P(c, d), 1, INK);
    L(-16, 22, 16, 22);
    L(16, 22, 13, 78);
    L(13, 78, -13, 78);
    L(-13, 78, -16, 22);
    L(-16, 26, -26, 60);
    L(16, 26, 26, 60);
    L(-8, 78, -10, 118);
    L(8, 78, 10, 118);
  };
  fig(150 + off, 70, 0.95);
  fig(250 + f2 / 3, 76, 0.88);
  r.line(X(0), Y(212), X(400), Y(212), 0, SOFT);
}

const BOXES = [[24, 24, 370, 220], [406, 24, 370, 220], [24, 262, 470, 230], [506, 262, 270, 230], [24, 510, 300, 226], [336, 510, 440, 226]];
const dir = path.join(info.story, "boards", "seed");
fs.mkdirSync(dir, { recursive: true });
for (let i = 0; i < 12; i++) {
  const r = raster(400, 240, [239, 236, 228]);
  drawPane(r, i, 0, 0, 1, 1);
  fs.writeFileSync(path.join(dir, `${LABELS[i]}.png`), r.png());
}
for (let pg = 0; pg < 2; pg++) {
  const r = raster(800, 760, [246, 244, 238]);
  BOXES.forEach(([x, y, w, h], j) => {
    r.fill(x, y, w, h, [239, 236, 228]);
    drawPane(r, pg * 6 + j, x, y, w / 400, h / 240);
    r.rect(x, y, w, h, 1, INK);
  });
  fs.writeFileSync(path.join(dir, `page${pg + 1}.png`), r.png());
}
console.log("drew 12 panes and 2 pages into", dir);

// ── talking to Peckboard (as scripts/mcp-smoke.mjs) ─────────────────────────

async function api(method, p, body) {
  const r = await fetch(info.base + p, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + info.token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}
let rpc = 0;
const sidOf = new Map();
async function mcp(token, method, params, retry = true) {
  const r = await fetch(info.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }),
  });
  const t = await r.text();
  if (r.status === 401 && retry && sidOf.has(token)) {
    const sid = sidOf.get(token);
    await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
    return mcp(await tokenOf(sid), method, params, false);
  }
  if (!r.ok) throw new Error(`/mcp ${method} ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}
async function tool(token, name, a = {}) {
  const res = await mcp(token, "tools/call", { name, arguments: a });
  if (res.error) throw new Error(`${name}: ${res.error.message}`);
  // Core may append messages queued for the session to a tool result (a
  // second content item, or text after the result): keep the result only.
  const text = String(res.result?.content?.[0]?.text ?? "").split("[Peckboard] New message")[0];
  let v;
  try {
    v = JSON.parse(text);
  } catch (_e) {
    throw new Error(`${name}: ${text}`);
  }
  if (v && v.error) throw new Error(`${name}: ${v.error}`);
  return v;
}
async function tokenOf(sid) {
  const file = path.join(info.data, "worker-mcp", `${sid}.json`);
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(file)) {
      const token = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
      try {
        await mcp(token, "tools/list", {}, false);
        sidOf.set(token, sid);
        return token;
      } catch (_e) {}
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no live MCP token for session ${sid}`);
}
async function session(name) {
  const s = await api("POST", "/api/sessions", { name, folder_id: info.folder_id, model: "mock:block" });
  const sid = s.id ?? s.session?.id;
  await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  return tokenOf(sid);
}

// ── the run ─────────────────────────────────────────────────────────────────

const ROLES = ["dialogue", "anatomy", "character", "environment", "shot_grammar", "coverage", "cold_read", "timing_sound", "geospatial", "framing", "inventory"];
const state = await api("GET", `${API}/state`);
const user = await session("sb-page-seed");
const started = await tool(user, "sbr_start", {
  folder_id: info.folder_id,
  title: "Chapter 4 — Airlock",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/seed",
  references: ["refs/mara.png"],
  model: state.defaults.model,
  settings: { roles: ROLES, batchWindowSec: 5, roundCap: 3 },
});
const runId = started.run.id;
const orcSid = started.run.session_id;
await api("PATCH", `/api/sessions/${orcSid}`, { model: "mock:block" });
await api("POST", `/api/sessions/${orcSid}/message`, { text: "wait" });
const orc = await tokenOf(orcSid);
console.log("run", runId);

await tool(orc, "sbr_set_panes", {
  panes: LABELS.map((label, i) => {
    const [x, y, w, h] = BOXES[i % 6];
    return { label, page: Math.floor(i / 6) + 1, image: `boards/seed/${label}.png`, page_image: `boards/seed/page${Math.floor(i / 6) + 1}.png`, box: [x / 800, y / 760, w / 800, h / 760].map((v) => Math.round(v * 10000) / 10000) };
  }),
});

const env = airlockEnv();
const builder = await session("sb-env-builder");
await tool(builder, "sbr_env_get", { run_id: runId });
await tool(builder, "sbr_env_upsert", {
  rooms: env.rooms,
  walls: env.walls,
  doors: env.doors.map((d) => ({ id: d.id, kind: d.kind, x1: d.x1, y1: d.y1, x2: d.x2, y2: d.y2 })),
  items: env.items.map(({ positionsByPane, ...o }) => o),
  characters: env.characters,
  positions: env.positions,
  cameras: env.cameras,
  set_states: env.setStates,
  required: env.required.filter((r) => r.id !== "CL-1"),
});
await tool(builder, "sbr_env_commit", { summary: "Deck 2 from the set sheets" });
console.log("environment committed");

const phase = await tool(orc, "sbr_phase", { phase: "review", note: "Freezing the boards and the model" });
const round1 = phase.review.id;

const EV = [
  { role: "anatomy", pane: 6, severity: "MINOR", message: "Right hand drawn with six fingers", box: [0.6, 0.48, 0.13, 0.2] },
  { role: "character", pane: 5, severity: "MAJOR", message: "Suit patch missing on Mara's left shoulder (ref S4-01)", box: [0.38, 0.16, 0.2, 0.34] },
  { role: "dialogue", pane: 6, severity: "MAJOR", message: "Line 218 (Ilo: “Seal's holding.”) has no pane" },
  { role: "geospatial", pane: 3, severity: "BLOCKER", message: "Valve HV-03 drawn south of hatch D-2; the plan puts it north", box: [0.08, 0.52, 0.24, 0.3], map_pin: [7.55, 4.25], object_id: "HV-03" },
  { role: "framing", pane: 8, severity: "MAJOR", message: "Camera 9 is at eye level (1.5 m), but the pane is drawn from a low angle", box: [0.06, 0.06, 0.88, 0.88] },
  { role: "inventory", pane: 9, severity: "MAJOR", message: "Wall clock (manuscript p.41) missing from the Ops Room model", map_pin: [29.82, 1.05], object_id: "CL-1" },
  { role: "cold_read", pane: 9, severity: "MAJOR", message: "Cold read: unclear who opens the hatch", box: [0.3, 0.3, 0.4, 0.45] },
  { role: "timing_sound", pane: 10, severity: "MINOR", message: "Shot is 1.2 s but its line needs about 2.7 s", box: [0.05, 0.82, 0.9, 0.14] },
];
const REPORTS = airlockReports();
REPORTS.environment = { panes: [{ pane: 6, differences: [{ box: [0.36, 0.25, 0.16, 0.5], note: "Hatch drawn closed; the set state says open from S4-03" }] }] };

/// One reviewer through a review: brief, panes (stopping before `upTo` when
/// given, so it is left mid-review), findings, report.
async function review(reviewId, role, findings, upTo) {
  const t = await session(`sb-${role}`);
  const brief = await tool(t, "sbr_brief", { review_id: reviewId, role });
  const scope = brief.review.scope;
  const until = upTo === undefined ? scope.length : upTo;
  for (let k = 0; k < until; k++) {
    const pane = scope[k];
    await tool(t, "sbr_pane_start", { pane });
    const here = findings.filter((f) => f.pane === pane);
    for (const { role: _r, ...f } of here) await tool(t, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, ...f, evidence: "seeded", fix: "redraw" });
    await tool(t, "sbr_pane_done", { pane, result: here.length ? "finding" : "clear" });
  }
  if (upTo === undefined) await tool(t, "sbr_report", { review_id: reviewId, data: REPORTS[role] });
  else if (until < scope.length) await tool(t, "sbr_pane_start", { pane: scope[until] });
  return t;
}

for (const role of ROLES) await review(round1, role, EV.filter((f) => f.role === role));
console.log("round 1 done");

await tool(orc, "sbr_submit_change", { summary: "S4-05 redrawn as a medium shot", panes: [4] });
await tool(orc, "sbr_submit_change", { summary: "S4-06 suit patch added; S4-07 Ilo now walks through door D-3", panes: [5, 6] });
await new Promise((r) => setTimeout(r, 7000));
const page = await api("GET", `${API}/run?id=${runId}`);
const change = page.reviews.find((r) => r.kind === "change");
console.log("change review", change.id, change.status);
const CHANGE_EV = [
  { role: "dialogue", pane: 6, severity: "MAJOR", message: "Line 218 (Ilo: “Seal's holding.”) has no pane" },
  { role: "shot_grammar", pane: 4, severity: "MINOR", message: "S4-04, S4-05 and S4-06 are now three medium shots in a row", box: [0.04, 0.04, 0.92, 0.92] },
];
for (const [k, role] of ROLES.entries()) {
  const done = k % 3 === 0;
  await review(change.id, role, CHANGE_EV.filter((f) => f.role === role), done ? undefined : k % 4);
}
console.log(`seeded: ${info.page}#/run/${runId}`);
