// The design's scenario (design/f-reviewer-views.html) as plugin data: the
// Deck 2 environment model in PLAN.md's shape, twelve panes, round 1 and a
// change review with findings, and a report per reviewer role. Shared by the
// page tests and scripts/page-preview.mjs, so the page can be checked against
// the mockup before (and without) a live run.

import { expShot, normEnv } from "../../page/geo.js";

/// What the drawing shows (reported by vision): the model's expectation,
/// except S4-05, drawn as a close-up.
function drawnShot(i) {
  return i === 4 ? "CU" : expShot(normEnv(airlockEnv()), i) || "MS";
}
const ROOMS = [
  { id: "A", name: "Airlock A", x: 0, y: 0, w: 8, h: 9, level: 2 },
  { id: "C", name: "Corridor C", x: 8, y: 2, w: 12, h: 5, level: 2 },
  { id: "O", name: "Ops Room", x: 20, y: 0, w: 10, h: 10, level: 2 },
  { id: "S", name: "Storage", x: 0, y: 9, w: 8, h: 5, level: 2 },
];
const WALLS = [
  ["W-1", 0, 0, 8, 0], ["W-2", 0, 0, 0, 9], ["W-3", 0, 9, 3, 9], ["W-3", 4.5, 9, 8, 9], ["W-4", 8, 0, 8, 2], ["W-4", 8, 2, 8, 4], ["W-4", 8, 5.5, 8, 7], ["W-4", 8, 7, 8, 9],
  ["W-5", 8, 2, 20, 2], ["W-6", 8, 7, 20, 7], ["W-7", 20, 0, 20, 3.4], ["W-12", 20, 4.7, 20, 7], ["W-7", 20, 7, 20, 10], ["W-8", 20, 0, 30, 0], ["W-9", 30, 0, 30, 10], ["W-10", 20, 10, 30, 10],
  ["W-11", 0, 9, 0, 14], ["W-13", 0, 14, 8, 14], ["W-14", 8, 9, 8, 14],
].map(([id, x1, y1, x2, y2]) => ({ id, x1, y1, x2, y2, height: 2.6 }));
const DOORS = [
  ["D-2", "hatch", 8, 4, 8, 5.5],
  ["D-3", "door", 20, 3.4, 20, 4.7],
  ["D-4", "door", 3, 9, 4.5, 9],
].map(([id, kind, x1, y1, x2, y2]) => ({ id, kind, x1, y1, x2, y2 }));
const OBJ = [
  ["L-1", "Locker", "A", 0.3, 0.3, 1.2, 0.6, 2], ["B-1", "Bench", "A", 3, 0.4, 2.4, 0.5, 0.45], ["R-1", "Suit rack", "A", 0.3, 6.5, 0.6, 2, 1.9], ["HV-03", "Valve", "A", 7.4, 4.1, 0.3, 0.3, 1.2], ["P-4", "Crate", "A", 5.5, 7.2, 1, 1, 0.8],
  ["E-1", "Extinguisher", "C", 12, 2.1, 0.25, 0.25, 0.6], ["CT-1", "Cart", "C", 15, 6, 1.2, 0.7, 0.9],
  ["K-1", "Console", "O", 22, 0.3, 2.5, 0.8, 1.1], ["K-2", "Console", "O", 26, 0.3, 2.5, 0.8, 1.1], ["T-1", "Table", "O", 24, 4.5, 2.5, 1.4, 0.75], ["CH-1", "Chair", "O", 23.3, 4.95, 0.5, 0.5, 0.9], ["CH-2", "Chair", "O", 26.7, 4.95, 0.5, 0.5, 0.9], ["SC-1", "Wall screen", "O", 29.7, 3, 0.2, 3, 2.2],
  ["S-1", "Shelf", "S", 0.3, 9.4, 0.5, 3.5, 2], ["S-2", "Shelf", "S", 7.2, 9.4, 0.5, 3.5, 2], ["P-9", "Crate", "S", 3, 12, 1.2, 1.2, 1],
].map(([id, name, room, x, y, w, d, h]) => ({ id, name, room, x, y, w, d, h, rotationDeg: 0, source: room === "S" ? "Manuscript p.39" : "Set sheet " + room, provisional: false }));
const MR = [[3, 5], [6, 5], [9, 4.7], [12, 4.5], [15, 4.6], [18, 4.4], [21, 4.2], [23, 5], [25, 6], [26, 7], [25, 8], [24, 8]];
const IR = MR.map(([x, y]) => [x - 1.1, y + 0.6]);
const CAMDEF = [[20, 2], [300, 3], [160, 3], [270, 2], [200, 4], [180, 4], [300, 3], [250, 3.5], [200, 3], [270, 4], [230, 4], [160, 1.6]];
const N = 12;

export const LABELS = [...Array(N)].map((_, i) => "S4-" + String(i + 1).padStart(2, "0"));

export function airlockEnv() {
  const positions = {};
  const cameras = {};
  for (let i = 0; i < N; i++) {
    positions[i] = { mara: { x: MR[i][0], y: MR[i][1], facingDeg: 0 }, ilo: { x: IR[i][0], y: IR[i][1], facingDeg: 180 } };
    const [a, d] = CAMDEF[i];
    const mx = (MR[i][0] + IR[i][0]) / 2;
    const my = (MR[i][1] + IR[i][1]) / 2;
    const r = (a * Math.PI) / 180;
    const x = mx + d * Math.cos(r);
    const y = my + d * Math.sin(r);
    cameras[i] = { x, y, z: 1.5, yawDeg: (Math.atan2(my - y, mx - x) * 180) / Math.PI, pitchDeg: (Math.atan(-0.1) * 180) / Math.PI, fovDeg: 55, aspect: 400 / 240 };
  }
  const by = (f) => Object.fromEntries([...Array(N)].map((_, i) => [i, f(i)]));
  return {
    rooms: ROOMS,
    walls: WALLS,
    doors: DOORS,
    items: OBJ,
    characters: [
      { id: "mara", name: "Mara", heightM: 1.68, colour: "#5ec8ff" },
      { id: "ilo", name: "Ilo", heightM: 1.8, colour: "#c38bff" },
    ],
    positions,
    cameras,
    setStates: [
      { id: "hatch-d2", label: "Hatch D-2", valuesByPane: by((i) => (i < 2 ? "closed" : i === 2 ? "opening" : "open")), motivatedBy: "S4-03 · Mara goes for the valve" },
      { id: "lighting", label: "Lighting", valuesByPane: by((i) => (i >= 3 && i <= 7 ? "alert" : "normal")), motivatedBy: "S4-04 · Alarm" },
      { id: "valve-hv03", label: "Valve HV-03", valuesByPane: by((i) => (i < 5 ? "closed" : "open")), motivatedBy: "S4-06 · the wrench" },
    ],
    required: [
      ...OBJ.map((o) => ({ id: o.id, name: o.name, room: o.room, w: o.id === "T-1" ? 2.4 : o.w, d: o.d, h: o.h, source: o.source })),
      { id: "CL-1", name: "Wall clock", room: "O", w: 0.15, d: 0.5, h: 0.5, source: "Manuscript p.41" },
    ],
  };
}

const ROLE_OF = ["orchestrator", "dialogue", "anatomy", "character", "environment", "shot_grammar", "coverage", "cold_read", "timing_sound", "geospatial", "framing", "inventory"];
const REVIEWERS = ROLE_OF.slice(1);
const ROLE_INFO = {
  orchestrator: ["Orchestrator", "OR", "#8b9cff"], dialogue: ["Dialogue", "DL", "#5ec8ff"], anatomy: ["Anatomy", "AN", "#ff8fb1"], character: ["Character", "CH", "#c38bff"], environment: ["Environment", "EN", "#37d39a"],
  shot_grammar: ["Shot grammar", "SG", "#f5b84b"], coverage: ["Story coverage", "SC", "#7ee0d1"], cold_read: ["Cold read", "CR", "#ffd27a"], timing_sound: ["Timing & sound", "TS", "#9fb0ff"], geospatial: ["Geospatial · 2D", "2D", "#ff7a59"],
  framing: ["Framing · 3D", "3D", "#ff7ad9"], inventory: ["Inventory", "IN", "#b6e36b"], environment_builder: ["Environment builder", "EB", "#8be3ff"], findings_reviewer: ["Findings reviewer", "FR", "#c0c6d4"], artist: ["Artist", "AR", "#ffb36b"],
};
export const ROLES = Object.entries(ROLE_INFO).map(([id, [name, initials, colour]]) => ({ id, name, initials, colour, text_only: ["dialogue", "coverage", "timing_sound"].includes(id), reviewer: REVIEWERS.includes(id) }));
export const PHASES = ["intake", "environment", "freeze", "review", "findings", "fixes", "re_review", "close"].map((id) => ({ id, label: { re_review: "Re-review" }[id] || id[0].toUpperCase() + id.slice(1) }));

const EV = [
  { s: 5, p: 1, sev: "MAJOR", msg: "Camera crosses the 180° line between Mara and Ilo (vs S4-01)", box: [0.52, 0.18, 0.3, 0.62], computed: true },
  { s: 9, p: 3, sev: "BLOCKER", msg: "Valve HV-03 drawn south of hatch D-2; the plan puts it north", box: [0.08, 0.52, 0.24, 0.3], mp: [7.55, 4.25], obj: "HV-03" },
  { s: 10, p: 4, sev: "MAJOR", msg: "Drawn as a close-up, but camera 5 is 4.0 m away at 55°: expected a medium shot", box: [0.3, 0.1, 0.42, 0.8], computed: true },
  { s: 3, p: 5, sev: "MAJOR", msg: "Suit patch missing on Mara's left shoulder (ref S4-01)", box: [0.38, 0.16, 0.2, 0.34] },
  { s: 1, p: 6, sev: "MAJOR", msg: "Line 218 (Ilo: “Seal's holding.”) has no pane" },
  { s: 2, p: 6, sev: "MINOR", msg: "Right hand drawn with six fingers", box: [0.6, 0.48, 0.13, 0.2] },
  { s: 9, p: 7, sev: "BLOCKER", msg: "Ilo's route S4-07 → S4-08 passes through bulkhead W-12", box: [0.62, 0.2, 0.26, 0.6], mp: [20, 4.84], wall: "W-12", computed: true },
  { s: 10, p: 8, sev: "MAJOR", msg: "Camera 9 is at eye level (1.5 m), but the pane is drawn from a low angle", box: [0.06, 0.06, 0.88, 0.88] },
  { s: 11, p: 9, sev: "MAJOR", msg: "Wall clock (manuscript p.41) missing from the Ops Room model", mp: [29.82, 1.05], obj: "CL-1" },
  { s: 7, p: 9, sev: "MAJOR", msg: "Cold read: unclear who opens the hatch", box: [0.3, 0.3, 0.4, 0.45] },
  { s: 8, p: 10, sev: "MINOR", msg: "Shot is 1.2 s but its line needs about 2.7 s", box: [0.05, 0.82, 0.9, 0.14] },
];

function finding(e, k, reviewId, extra = {}) {
  return {
    id: `fd-${reviewId}-${k}`,
    ledger_id: "SB-F" + String(k + 1).padStart(3, "0"),
    role: ROLE_OF[e.s],
    pane: e.p,
    box: e.box || null,
    map_pin: e.mp || null,
    object_id: e.obj || null,
    wall_id: e.wall || null,
    severity: e.sev,
    message: e.msg,
    evidence: "fixture",
    fix: "",
    computed: !!e.computed,
    kind: null,
    created_at: new Date(Date.parse("2026-12-12T10:00:00.000Z") + k * 7000).toISOString(),
    ...extra,
  };
}

const LINES = [[201, "Mara", "Pressure is dropping.", 0], [203, "Ilo", "I see it. Hold the hatch.", 1], [205, "Mara", "Valve first.", 2], [207, "SYSTEM", "Seal breach: Airlock A.", 3], [209, "Ilo", "Go, go!", 3], [211, "Mara", "It won't turn.", 4], [212, "Ilo", "Use the wrench.", 4], [214, "Mara", "Got it.", 5], [216, "Mara", "Corridor's clear.", 6], [218, "Ilo", "Seal's holding.", null], [220, "Mara", "Ops, do you read?", 7], [222, "SYSTEM", "Pressure restored.", 8], [224, "Ilo", "We made it. All of us, alive.", 10], [226, "Mara", "Not yet.", 11]];
const BEATS = [["Pressure drops", "p.38 ¶1", [0]], ["Ilo spots the breach", "p.38 ¶3", [1]], ["Mara goes for the valve", "p.38 ¶5", [2, 3]], ["Alarm: seal breach", "p.39 ¶1", [3]], ["Valve sticks; the wrench", "p.39 ¶3", [4, 5]], ["Into the corridor", "p.39 ¶6", [6]], ["The seal holds", "p.40 ¶1", [7]], ["Calling Ops", "p.40 ¶2", [7]], ["Entering Ops", "p.40 ¶4", [8]], ["Pressure restored", "p.41 ¶1", [8, 9]], ["Relief", "p.41 ¶3", [10]], ["“Not yet” — the hook", "p.42 ¶1", [11]]];
const COLD = [["Mara notices the pressure dropping", "A woman in an airlock looks at a gauge, worried"], ["Ilo sees the breach and tells Mara to hold the hatch", "A second crew member points at the hatch"], ["Mara goes for the valve", "She moves to a valve on the wall"], ["Alarm: seal breach", "An alarm goes off; red light"], ["The valve sticks; Ilo hands her a wrench", "She forces the valve with a tool"], ["They move into the corridor", "They hurry down a corridor"], ["Ilo seals the hatch behind them", "The hatch is shown closed"], ["Mara calls Ops on the radio", "She talks into her wrist"], ["They enter the Ops room", "They reach a control room"], ["Ilo opens the inner hatch while Mara holds the valve", "Someone opens a hatch — unclear who"], ["Relief: they made it", "They relax"], ["Mara says “Not yet” — something is still wrong", "She looks back, uneasy"]];
const DUR = [3, 3, 2, 3.6, 3.6, 3, 2.6, 2.4, 2.4, 3.2, 1.2, 2.8];
const lineLen = (s) => 0.35 * s.split(/\s+/).length + 0.6;

export function airlockReports() {
  const fig = (i, k) => {
    const off = ((i * 29) % 40) - 20;
    const f2 = (i * 53) % 50;
    const [fx, fy, sc] = k ? [250 + f2 / 3, 76, 0.88] : [150 + off, 70, 0.95];
    return [[0, 0], [0, 18], [-16, 24], [16, 24], [-26, 60], [26, 60], [-10, 78], [10, 78], [-10, 118], [10, 118]].map(([x, y]) => [Math.round(((fx + x * sc) / 400) * 1000) / 1000, Math.round(((fy + y * sc) / 240) * 1000) / 1000]);
  };
  return {
    dialogue: { headline: "14 lines · p.38–42", lines: LINES.map(([line, speaker, text, pane]) => ({ line, speaker, text, pane, status: pane === null ? "missing" : "mapped" })) },
    anatomy: {
      panes: [...Array(N)].map((_, i) => ({
        pane: i,
        figures: [fig(i, 0), fig(i, 1)],
        boxes: [{ box: [0.27, 0.15, 0.2, 0.25], label: "Face" }, { box: [0.2, 0.45, 0.16, 0.2], label: "Left hand" }, { box: [0.58, 0.46, 0.16, 0.22], label: "Right hand" }, { box: [0.25, 0.75, 0.24, 0.25], label: "Feet" }],
      })),
    },
    character: {
      references: [
        { character: "Mara", sheet: "sheet CH-01 r3", notes: ["Red patch, left shoulder", "Scuffed right knee", "Holds the wrench from S4-05"] },
        { character: "Ilo", sheet: "sheet CH-02 r2", notes: ["Visor up", "Taller than Mara by 12 cm", "No gloves"] },
      ],
      panes: [...Array(N)].map((_, i) => ({ pane: i, boxes: [{ character: "Mara", box: [0.28, 0.2, 0.18, 0.75] }, { character: "Ilo", box: [0.55, 0.22, 0.18, 0.75] }] })),
      states: [
        { label: "Mara · shoulder patch", valuesByPane: Object.fromEntries([...Array(N)].map((_, i) => [i, i === 5 ? "missing" : "on"])) },
        { label: "Mara · holds wrench", valuesByPane: Object.fromEntries([...Array(N)].map((_, i) => [i, i >= 4 ? "yes" : "no"])) },
        { label: "Ilo · visor", valuesByPane: Object.fromEntries([...Array(N)].map((_, i) => [i, "up"])) },
      ],
    },
    environment: { panes: [{ pane: 6, previous: null, differences: [{ box: [0.36, 0.25, 0.16, 0.5], note: "Hatch drawn closed; the set state says open from S4-03" }] }] },
    // Drawn as the model expects everywhere but S4-05, drawn as a close-up
    // where the model expects a medium shot (PLAN.md, Testing).
    shot_grammar: { panes: [...Array(N)].map((_, i) => ({ pane: i, shot: drawnShot(i), side: "left", ...(i === 2 ? { eyeline: "Mara looks frame left at the valve; matches S4-03" } : {}) })) },
    coverage: {
      beats: BEATS.map(([beat, ref, panes]) => ({ beat, ref, panes })),
      checklist: [{ item: "Shot numbers unique and in order", status: "ok" }, { item: "Scene and sequence headers", status: "ok" }, { item: "Transition marks", status: "missing", note: "No transition between S4-08 and S4-09" }, { item: "Camera-move and action arrows", status: "ok" }, { item: "Aspect ratio 2.39:1 and safe areas", status: "ok" }, { item: "Board index matches the boards", status: "n/a" }],
    },
    cold_read: {
      panes: COLD.map(([, c], i) => ({ pane: i, summary: c })),
      comparison: COLD.map(([m], i) => ({ pane: i, beat: m, match: i === 9 ? "mismatch" : i === 6 ? "partial" : "match" })),
    },
    timing_sound: {
      panes: DUR.map((d, i) => {
        const need = LINES.filter((l) => l[3] === i).reduce((a, l) => a + lineLen(l[2]), 0);
        const dl = LINES.filter((l) => l[3] === i).map((l) => l[2]).join(" ");
        return { pane: i, seconds: d, ...(need ? { needed_seconds: Math.round((need + 0.15) * 10) / 10, dialogue: dl } : {}), sfx: { 0: ["Hiss"], 3: ["Alarm"], 4: ["Clank"], 6: ["Door"], 8: ["Beep"] }[i] || [], music: i <= 7 ? "Tension" : "Release" };
      }),
    },
    geospatial: { note: "Routes and sightlines computed from environment r7" },
    framing: { panes: [...Array(N)].map((_, i) => ({ pane: i, shot: drawnShot(i), angle: i === 8 ? "low" : "eye" })) },
    inventory: {
      audit: [...OBJ.map((o) => ({ id: o.id, status: o.id === "T-1" ? "wrong-size" : "present", ...(o.id === "T-1" ? { note: "Manuscript says 2.4 m; model has 2.5 m (within 5%)" } : {}) })), { id: "CL-1", status: "missing", pane: 9, note: "Manuscript p.41: “the clock above the console read 04:12”" }],
    },
  };
}

function roleState(role, k, scope, o = {}) {
  const panes = {};
  for (let i = 0; i < N; i++) panes[i] = scope.includes(i) ? "pending" : "n/a";
  return { role, model: k % 3 === 0 ? "claude:claude-sonnet-5-5" : "claude:claude-opus-5", session_id: "sess-" + role, status: "queued", current_pane: null, activity: "Queued", panes, findings: 0, reports: 0, progress_seq: 0, seq_at_last_end: 0, idle_ends: 0, briefed_at: null, finished_at: null, ...o };
}

/// A `GET run` answer. `at` picks the moment: "running" (round 1 half way),
/// "change" (round 1 done, a change review running), "empty" (intake, no
/// panes), "noenv" (round 1 running, no environment model); writer mode
/// (docs/WRITER.md): "write-plan" (shot plan in, environment being built),
/// "write-drawing" (the artist on S4-06, five drawn), "write-review" (all
/// drawn, round 1 running).
/// The character look timeline (looks.ts) as `GET run` carries it: Mara tears
/// her sleeve at S4-05 and is soaked from S4-09; Ilo picks up the wrench.
export function airlockLooks() {
  const st = (from_pane, o) => ({ from_pane, clothing: "", hair: "", face: "", cosmetics: "", damage: "", accessories: "", held_props: "", build_notes: "", cite: null, ...o });
  const t = {
    mara: [
      st(0, { clothing: "orange EVA suit, collar sealed, chest patch 'M'", hair: "short, dark, tucked under the hood", build_notes: "1.68 m, slight" }),
      st(4, { clothing: "orange EVA suit, left sleeve torn at the elbow", damage: "graze on the left forearm", cite: "chars 1204–1261: 'the hatch edge caught her sleeve'" }),
      st(8, { clothing: "orange EVA suit, left sleeve torn", damage: "graze; suit soaked from the waist down", cite: "line 212: 'coolant sprayed across the deck'" }),
    ],
    ilo: [
      st(0, { clothing: "grey coverall, sleeves rolled", hair: "shaved", build_notes: "1.86 m, broad shoulders" }),
      st(6, { held_props: "torque wrench, right hand", cite: "chars 2410–2448: 'Ilo grabbed the wrench'" }),
    ],
  };
  return { rev: 2, dirty: false, inherited_from: null, committed: t, draft: t };
}
/// The fix desk (docs/WRITER.md, Fix Desk) on the change moment: pane S4-07
/// has a proposal merging two reviewers' asks, S4-03 is still being painted.
export function airlockFixDesk() {
  const pad = (b, w, h) => [Math.max(0, Math.floor((b[0] - 0.04) * w)), Math.max(0, Math.floor((b[1] - 0.04) * h)), Math.min(w, Math.ceil((b[0] + b[2] + 0.04) * w)), Math.min(h, Math.ceil((b[1] + b[3] + 0.04) * h))];
  const asks7 = [
    { ledger_id: "SB-F006", role: "anatomy", severity: "MAJOR", message: "Right hand drawn with six fingers", fix: "Redraw the right hand with five fingers, gripping the rail", box: [0.6, 0.48, 0.13, 0.2] },
    { ledger_id: "SB-F013", role: "character", severity: "MINOR", message: "Suit patch reads N; Mara's reads M on her sheet", fix: "Letter the chest patch M", box: [0.3, 0.3, 0.12, 0.14] },
  ];
  const asks3 = [{ ledger_id: "SB-F002", role: "environment", severity: "BLOCKER", message: "Valve HV-03 drawn south of hatch D-2", fix: "Move the valve to the north side of the hatch", box: [0.7, 0.2, 0.15, 0.3] }];
  const t = (id, pane, asks, status, proposal) => ({
    id, pane, label: LABELS[pane], sb_rev: 13, orig_sha: "fixpane" + String(pane).padStart(2, "0"), orig_path: `boards/ch4/${LABELS[pane]}.png`, width: 400, height: 240, asks, rects: asks.map((a) => pad(a.box, 400, 240)), status, proposal, conflicts: [], decided: null,
  });
  return {
    model: "codex:gpt-5.5-codex",
    rounds: [{
      run_id: "sb18", review_id: "rv1", review_label: "Round 1 · full pass", status: "working", model: "codex:gpt-5.5-codex", session_id: "sess-fix", current: "FX-rv1-2",
      tickets: [
        t("FX-rv1-2", 2, asks3, "briefed", null),
        t("FX-rv1-6", 6, asks7, "proposed", { path: ".storyboards/sb18/fixes/FX-rv1-6.jpg", sha: "fixafter06", width: 400, height: 240, verified_outside: false, at: "2026-12-12T10:06:00.000Z" }),
      ],
      notes: ["RESTAGE (full redraw via sbr_redraw): SB-F011"], change_id: null, created_at: "2026-12-12T10:04:00.000Z", updated_at: "2026-12-12T10:06:00.000Z",
    }],
  };
}

/// Issue threads (docs/WRITER.md, Issue Threads) for the `threads` moment: one
/// sent to the owner (split, the findings reviewer took part), one still
/// debating with a dropped participant, one applied.
export function airlockThreads() {
  const t0 = "2026-12-12T10:06:00.000Z";
  const part = (session_id, role, extra = {}) => ({ session_id, role, active: true, posts: 2, posts_at_end: 2, silent: 0, dropped: null, ...extra });
  const post = (n, session_id, role, stance, proposal_id, round, text, evidence) => ({ n, session_id, role, stance, text, evidence, proposal_id, round, at: t0 });
  const base = { run_id: "sb18", round_posted: [], ruling_requested: null, ruling: null, owner_reason: null, apply: null, notes: [], created_at: t0, updated_at: t0 };
  return [
    {
      ...base,
      id: "T-1",
      topic: "object",
      question: "Where does valve HV-03 stand relative to hatch D-2 in S4-02?",
      ledger_ids: ["SB-F002"],
      pane: 1,
      opened_by: { session_id: "sess-geo", role: "geospatial" },
      participants: [part("sess-geo", "geospatial"), part("sess-fr", "findings_reviewer"), part("sess-env", "environment_builder")],
      proposals: [
        { id: "P1", kind: "object", by_role: "geospatial", by_session: "sess-geo", patch: {}, lines: ["items HV-03: x 4.2 → 6.1, y 1.1 → 0.6"], panes: [1], items: ["HV-03"], set_states: [], at: t0 },
        { id: "P2", kind: "env", by_role: "environment_builder", by_session: "sess-env", patch: {}, lines: ["doors D-2: x1 5 → 3.6, x2 6.2 → 4.8"], panes: [1], items: [], set_states: [], at: t0 },
      ],
      posts: [
        post(1, "sess-geo", "geospatial", "propose", "P1", 1, "Move the valve north of the hatch; the manuscript puts it at Mara's right hand.", "Manuscript p.41: “the valve by her right hand”; S4-02 shows her right hand on the north side."),
        post(2, "sess-env", "environment_builder", "propose", "P2", 1, "The hatch is drawn too far east; move the door instead.", "Reference sheet AIRLOCK-01 puts D-2 at 3.6–4.8 m."),
        post(3, "sess-fr", "findings_reviewer", "agree", "P1", 1, "The valve is wrong, not the door.", "S4-03 and S4-05 draw D-2 where the model has it."),
        post(4, "sess-env", "environment_builder", "object", "P1", 4, "Moving the valve breaks S4-09's sightline.", "S4-09 shows the valve between Ilo and the hatch."),
      ],
      round: 4,
      status: "owner",
      owner_reason: "still split after 4 rounds; the findings reviewer is a participant, so the owner decides",
    },
    {
      ...base,
      id: "T-2",
      topic: "camera",
      question: "Should the S4-05 camera move off Mara's axis?",
      ledger_ids: ["SB-F005"],
      pane: null,
      opened_by: { session_id: "sess-fr3", role: "framing" },
      participants: [part("sess-fr3", "framing", { posts: 1, posts_at_end: 1 }), part("sess-sg", "shot_grammar", { posts: 0, posts_at_end: 0 }), part("sess-an", "anatomy", { active: false, posts: 0, posts_at_end: 0, silent: 2, dropped: "silent after a nudge in round 1" })],
      proposals: [
        { id: "P1", kind: "camera", by_role: "framing", by_session: "sess-fr3", patch: {}, lines: ["pane 4 camera: x 2 → 3.4, yawDeg 180 → 140"], panes: [4], items: [], set_states: [], at: t0 },
      ],
      posts: [post(1, "sess-fr3", "framing", "propose", "P1", 1, "Swing the camera 40° off her facing, over Ilo's shoulder.", "Computed: lens_contact 8° off Mara's facing in S4-05.")],
      round: 1,
      round_posted: ["sess-fr3"],
      status: "open",
      notes: ["Anatomy dropped from the vote: silent after a nudge (round 1)"],
    },
    {
      ...base,
      id: "T-3",
      topic: "placement",
      question: "Which side of the bench is Ilo on in S4-07?",
      ledger_ids: ["SB-F007"],
      pane: 6,
      opened_by: { session_id: "sess-sg", role: "shot_grammar" },
      participants: [part("sess-sg", "shot_grammar"), part("sess-geo", "geospatial")],
      proposals: [{ id: "P1", kind: "placement", by_role: "shot_grammar", by_session: "sess-sg", patch: {}, lines: ["pane 6 · ilo: x 5.1 → 3.2, facingDeg 0 → 90"], panes: [6], items: [], set_states: [], at: t0 }],
      posts: [
        post(1, "sess-sg", "shot_grammar", "propose", "P1", 1, "Ilo stays screen-left of the 180° line.", "S4-06 → S4-07 cut flips Ilo to screen right."),
        post(2, "sess-geo", "geospatial", "agree", "P1", 1, "Agreed; the plan route allows it.", "Route bench → D-3 is clear on the west side."),
      ],
      round: 1,
      status: "applied",
      decided_proposal_id: "P1",
      decided_by: "consensus",
      apply: { kind: "env", to: "sess-env", sent_at: t0, change_id: "ch3", note: "change ch3 recorded" },
    },
  ].map((t) => ({ decided_proposal_id: null, decided_by: null, ...t }));
}

/// The run chat room (docs/WRITER.md, Run Chat Room) for the `room`,
/// `room-pending` and `room-escalated` moments, featuring SB-F010: the
/// character reviewer's MAJOR on pane 9 (S4-10). Returns `GET run`'s `room`
/// and every channel's posts (the preview's `GET room`).
export function airlockRoom(at = "room") {
  const t = (m) => `2026-12-12T10:${String(m).padStart(2, "0")}:00.000Z`;
  const fp = { sb_rev: 13, env_rev: 7, looks_rev: 2, pane_sha: "fixpane9" };
  const post = (n, channel, kind, author_role, author_session, text, extra = {}) => ({
    n, channel, kind, author_role, author_session, text, evidence: "", mentions: [], proposal_id: null, proposed_status: null, fingerprint: fp, at: t(10 + n), ...extra,
  });
  const originator = { role: "character", session_id: "sess-char", review_id: "rv1" };
  const pendingBase = {
    id: "PR-3",
    status: "resolved-by-evidence",
    rationale: "The red is the airlock warning light on her jacket, not the jacket itself: S4-09 and S4-11 show the same light.",
    evidence: fp,
    proposer: { role: "findings_reviewer", session_id: "sess-fr", via: "the findings reviewer" },
    at: t(14),
    notified: true,
    nudges: 0,
    disputed: false,
    escalated: null,
  };
  const general = [
    post(1, "general", "note", "orchestrator", "sess-orc", "Change review 2 is batching; the character reviewer is asked about SB-F010 on its channel.", { fingerprint: { ...fp, pane_sha: null } }),
    post(2, "general", "note", "environment_builder", "sess-env", "Environment r7 committed: the warning light L-2 now sits over the hatch.", { fingerprint: { ...fp, pane_sha: null } }),
  ];
  const f010 = [
    post(1, "SB-F010", "evidence", "character", "sess-char", "Mara's jacket is red here but blue in every other pane.", { evidence: "S4-10, jacket torso; sheet mara.png shows navy." }),
    post(2, "SB-F010", "note", "orchestrator", "sess-orc", "Character: can the findings reviewer see the same thing? Inviting both.", { mentions: ["character", "findings_reviewer"] }),
  ];
  let pending = null;
  let status = "open";
  if (at === "room-pending" || at === "room-escalated" || at === "room-disputed") {
    f010.push(post(3, "SB-F010", "proposal", "findings_reviewer", "sess-fr", `the findings reviewer proposes resolved-by-evidence (PR-3): ${pendingBase.rationale}`, { proposal_id: "PR-3", proposed_status: "resolved-by-evidence", evidence: "S4-09, S4-11: the same red light." }));
    pending = { ...pendingBase };
  }
  if (at === "room-escalated") {
    f010.push(post(4, "SB-F010", "system", "plugin", null, "The originator ended a turn without answering PR-3; nudged it."));
    f010.push(post(5, "SB-F010", "system", "plugin", null, "SB-F010 goes to the owner (needs-decision): the originating character ended 2 turns without agreeing or disagreeing with PR-3. Nothing was resolved — the owner decides on the page, or the originator can still agree."));
    pending = { ...pendingBase, nudges: 2, escalated: "the originating character ended 2 turns without agreeing or disagreeing with PR-3" };
    status = "needs-decision";
  }
  if (at === "room-disputed") {
    const counter = "The warning light is off in S4-10 (the hatch is shut); the jacket itself is red, and the sheet says navy.";
    f010.push(post(4, "SB-F010", "disagree", "character", "sess-char", counter, { proposal_id: "PR-3", proposed_status: "resolved-by-evidence", evidence: "S4-10: L-2 unlit; mara.png navy." }));
    f010.push(post(5, "SB-F010", "note", "findings_reviewer", "sess-fr", "S4-11 shows the same red on the cuff with the light on; I still read it as the light."));
    f010.push(post(6, "SB-F010", "system", "plugin", null, "PR-3 is still disputed after a turn end; one more without a new proposal or a withdrawal sends SB-F010 to the owner."));
    f010.push(post(7, "SB-F010", "system", "plugin", null, `SB-F010 goes to the owner (needs-decision): PR-3 disputed: ${counter} Nothing was resolved — the owner decides on the page, or the originator can still agree.`));
    pending = { ...pendingBase, disputed: true, counter, dispute_ends: 2, escalated: `PR-3 disputed: ${counter}` };
    status = "needs-decision";
  }
  const header = (id, role, pane, severity, st, message, extra = {}) => ({
    ledger_id: id, role, pane, label: `S4-${String(pane + 1).padStart(2, "0")}`, severity, status: st, message,
    originator: { role, session_id: `sess-${role.slice(0, 4)}`, review_id: "rv1" }, pending_resolution: null, settled: null, ...extra,
  });
  const f006 = [post(1, "SB-F006", "agree", "anatomy", "sess-anat", "Agreed: the redrawn hand has five fingers.", { proposal_id: "PR-1", proposed_status: "fixed" })];
  const posts = { general, "SB-F010": f010, "SB-F006": f006 };
  const unread = { general: 1, "SB-F010": at === "room" ? 1 : at === "room-pending" ? 2 : 3, "SB-F006": 0 };
  const channels = [
    { id: "general", kind: "general", count: general.length, unread: unread.general, header: null },
    {
      id: "SB-F010",
      kind: "finding",
      count: f010.length,
      unread: unread["SB-F010"],
      header: { ...header("SB-F010", "character", 9, "MAJOR", status, "Mara's jacket is red here but blue in every other pane"), originator, pending_resolution: pending },
    },
    {
      id: "SB-F006",
      kind: "finding",
      count: f006.length,
      unread: 0,
      header: header("SB-F006", "anatomy", 6, "MAJOR", "fixed", "Right hand drawn with six fingers", {
        settled: { status: "fixed", kind: "agree", rationale: "Agreed: the redrawn hand has five fingers.", evidence: { ...fp, pane_sha: "fixpane6" }, by_role: "anatomy", by_session: "sess-anat", at: t(11) },
      }),
    },
  ];
  const room = {
    channels,
    unread: channels.reduce((s, c) => s + c.unread, 0),
    pending: pending ? 1 : 0,
    members: [
      { session_id: "sess-orc", role: "orchestrator", unread: 1 },
      { session_id: "sess-char", role: "character", unread: pending ? 1 : 0 },
      { session_id: "sess-fr", role: "findings_reviewer", unread: 0 },
    ],
  };
  return { room, posts };
}

export function airlockRun(at = "change", pick = null) {
  if (at === "threads") return { ...airlockRun("change", pick), threads: airlockThreads() };
  if (at === "fix") return { ...airlockRun("change", pick), fix_desk: airlockFixDesk() };
  if (String(at).startsWith("room")) return { ...airlockRun("change", pick), room: airlockRoom(at).room };
  // The Sessions tab (sessionsView.ts, airlockSessions): the change moment
  // live, or paused for Framing's usage limit with blocked sessions.
  if (String(at).startsWith("sessions-")) {
    const d = airlockRun("change", pick);
    if (at === "sessions-blocked") {
      d.run = {
        ...d.run,
        status: "needs-owner",
        live: false,
        owner_reason: "Framing · 3D hit a usage limit: Claude usage limit reached, resets at 14:00",
        owner_pause: { kind: "usage_limit", role: "framing", session_id: "sess-framing-2", resume_status: "reviewing" },
      };
    }
    return d;
  }
  // A run still in the old storage layout (legacy.ts): read-only until the
  // owner migrates it (page/migrate.js). The preview answers POST migrate
  // from a small state machine (airlockMigrationReport).
  if (String(at).startsWith("migrate-")) {
    const d = airlockRun("change", pick);
    return {
      ...d,
      run: {
        ...d.run,
        status: "needs-owner",
        live: false,
        owner_reason: "storage: this run uses the old storage layout; the owner must migrate it (dry run first) on the Storyboards page",
        needs_migration: true,
      },
    };
  }
  // A failed run the owner can resume (resume.ts): the change moment, stopped.
  if (at === "resume") {
    const d = airlockRun("change", pick);
    return {
      ...d,
      run: {
        ...d.run,
        status: "failed",
        live: false,
        error: "the orchestrator stopped and could not be resumed: session limit reached for claude:claude-opus-5-5",
        now: "Run failed: the orchestrator stopped and could not be resumed",
        resumes: [{ at: "2026-12-12T11:02:00.000Z", from_status: "needs-owner", to_status: "reviewing", note: "Approved magick 'always'; carry on.", model: null, by: "user:u1", owner_reason: "The artist has not handed in S4-07" }],
      },
    };
  }
  // Round 1 still reviewing, anatomy failed, and its finding on pane 99 was
  // never saved while its sweep survived (src/restore.ts): Resume is blocked
  // until the owner restores it (page/restore.js). In `restore-done` the
  // restore already happened elsewhere: POST restore-origin answers
  // `already_restored` (airlockRestoreStub), straight to the done view.
  if (at === "restore-needed" || at === "restore-done") {
    const d = airlockRun("resume-failed-role", pick);
    return { ...d, repair_needed: [airlockRepair()] };
  }
  // Round 1 still reviewing, but the watchdog failed the anatomy reviewer:
  // the run can be resumed (resume.ts failedRoles) though it is not stopped.
  if (at === "resume-failed-role") {
    const d = airlockRun("running", pick);
    const why = "ended 3 turns in a row without progress";
    for (const rv of d.reviews) {
      for (const s of rv.sessions || []) {
        if (s.role !== "anatomy") continue;
        s.status = "failed";
        s.current_pane = null;
        s.activity = "Failed: " + why;
      }
    }
    return { ...d, run: { ...d.run, status: "reviewing", live: true, failed_roles: ["anatomy"], now: "Anatomy failed in Round 1: " + why } };
  }
  if (String(at).startsWith("write-")) return writeRun(at, pick);
  const all = [...Array(N)].map((_, i) => i);
  const t0 = "2026-12-12T10:00:00.000Z";
  const run = {
    id: "sb18",
    folder_id: "f1",
    title: "Chapter 4 — Airlock",
    manuscript: "manuscript/ch4.md",
    references: ["refs/mara.png"],
    storyboard_source: "boards/ch4",
    sb_rev: at === "change" ? 13 : 12,
    env_rev: at === "noenv" ? 0 : at === "change" ? 8 : 7,
    status: at === "empty" ? "intake" : "reviewing",
    phase: at === "empty" ? "intake" : at === "change" ? "re_review" : "review",
    settings: { batchWindowSec: 60, roundCap: 3, roles: REVIEWERS, models: Object.fromEntries(REVIEWERS.map((r, k) => [r, k % 3 === 0 ? "claude:claude-sonnet-5-5" : "claude:claude-opus-5"])) },
    model: "claude:claude-opus-5",
    session_id: "sess-orc",
    review_ids: [],
    pane_count: at === "empty" ? 0 : N,
    open_findings: 0,
    now: at === "change" ? "Waiting for reviewer reports" : "Spawning 11 reviewer sessions",
    error: null,
    started_by: "user:u1",
    created_at: t0,
    updated_at: t0,
    live: at !== "empty" ? true : true,
    env_session_id: at === "noenv" ? null : "sess-env",
    change_ids: [],
    owner_reason: null,
  };
  const PAGE_BOXES = [[24, 24, 370, 220], [406, 24, 370, 220], [24, 262, 470, 230], [506, 262, 270, 230], [24, 510, 300, 226], [336, 510, 440, 226]].map(([x, y, w, h]) => [x / 800, y / 760, w / 800, h / 760].map((v) => Math.round(v * 10000) / 10000));
  const panes =
    at === "empty"
      ? []
      : LABELS.map((label, i) => ({ index: i, label, page: Math.floor(i / 6) + 1, scene: "S4", box: PAGE_BOXES[i % 6], image: "fixpane" + String(i).padStart(2, "0"), page_image: "fixpage" + String(Math.floor(i / 6)).padStart(2, "0"), image_path: `boards/ch4/${label}.png`, page_image_path: `boards/ch4/page${Math.floor(i / 6) + 1}.png`, findings: 0 }));

  const full = { id: "rv1", run_id: run.id, kind: "full", label: "Round 1 · full pass", scope: all, change_ids: [], status: "running", sb_rev: 12, env_rev: at === "noenv" ? 0 : 7, batch_deadline: null, round: 0, roles: {}, tally: { fixed: 0, still: 0, new: 0 }, superseded_by: null, created_at: t0, started_at: t0, finished_at: null, seconds_left: 0, sessions: [], findings: 0 };
  const fullFindings = EV.map((e, k) => finding(e, k, "rv1"));
  const reviews = [];
  let shown = full;
  let findings = [];
  const ledger = fullFindings.map((f) => ({ id: f.ledger_id, status: "open", role: f.role, pane: f.pane, severity: f.severity, message: f.message, fingerprint: "", first_review: "rv1", last_review: "rv1", regressions: 0, waiver: null, note: "", updated_at: t0 }));
  const changes = [];
  if (at !== "empty") {
    if (at === "change") {
      full.status = "done";
      full.finished_at = t0;
      full.sessions = REVIEWERS.map((r, k) => {
        const f = fullFindings.filter((x) => x.role === r);
        const st = roleState(r, k, all, { status: f.length ? "findings" : "clear", activity: f.length ? `Reported ${f.length} finding${f.length > 1 ? "s" : ""}` : "Clear on all panes", findings: f.length, reports: 1 });
        for (const i of all) st.panes[i] = f.some((x) => x.pane === i) ? "finding" : "clear";
        return st;
      });
      full.findings = fullFindings.length;
      reviews.push(full);
      changes.push(
        { id: "ch1", run_id: run.id, summary: "S4-05 redrawn as a medium shot", panes: [4], env_touched: false, items: [], set_states: [], sb_rev: 13, env_rev: 7, submitted_by: "user:u1", review_id: "rv2", at: t0 },
        { id: "ch2", run_id: run.id, summary: "S4-06 suit patch added; S4-07 Ilo now walks through door D-3", panes: [5, 6], env_touched: true, items: [], set_states: [], sb_rev: 13, env_rev: 8, submitted_by: "session:sess-orc", review_id: "rv2", at: t0 },
      );
      run.change_ids = ["ch1", "ch2"];
      const scope = [3, 4, 5, 6, 7];
      const change = { id: "rv2", run_id: run.id, kind: "change", label: "Change review 1", scope, change_ids: ["ch1", "ch2"], status: "running", sb_rev: 13, env_rev: 8, batch_deadline: null, round: 1, roles: {}, tally: { fixed: 0, still: 0, new: 0 }, superseded_by: null, created_at: t0, started_at: t0, finished_at: null, seconds_left: 0, sessions: [], findings: 0 };
      findings = [
        finding(EV[1], 1, "rv2", { kind: "still", message: "Still open: valve HV-03 drawn south of hatch D-2" }),
        finding(EV[4], 4, "rv2", { kind: "still", message: "Still open: line 218 (Ilo: “Seal's holding.”) has no pane" }),
        finding({ s: 2, p: 6, sev: "MINOR", msg: "Still open: right hand drawn with six fingers", box: [0.6, 0.48, 0.13, 0.2] }, 5, "rv2", { kind: "still" }),
        finding({ s: 5, p: 4, sev: "MINOR", msg: "New: S4-04, S4-05 and S4-06 are now three medium shots in a row", box: [0.04, 0.04, 0.92, 0.92] }, 11, "rv2", { kind: "new" }),
      ];
      change.sessions = REVIEWERS.map((r, k) => {
        const f = findings.filter((x) => x.role === r);
        const done = k % 4 === 0;
        const st = roleState(r, k, scope, { status: done ? (f.length ? "findings" : "clear") : "live", current_pane: done ? null : scope[k % scope.length], activity: done ? "Clear on the changed panes" : "Checking the changed panes", findings: f.length, reports: done ? 1 : 0 });
        scope.forEach((i, j) => (st.panes[i] = done || j < k % scope.length ? (f.some((x) => x.pane === i) ? "finding" : "clear") : j === k % scope.length ? "checking" : "pending"));
        return st;
      });
      change.findings = findings.length;
      reviews.push(change);
      shown = change;
      ledger[2].status = "fixed";
      ledger[3].status = "fixed";
      ledger.push({ id: "SB-F012", status: "open", role: "shot_grammar", pane: 4, severity: "MINOR", message: findings[3].message, fingerprint: "", first_review: "rv2", last_review: "rv2", regressions: 0, waiver: null, note: "", updated_at: t0 });
    } else {
      full.sessions = REVIEWERS.map((r, k) => {
        const p = (k * 2 + 3) % N;
        const st = roleState(r, k, all, { status: k === 10 ? "queued" : "live", current_pane: k === 10 ? null : p, activity: k === 10 ? "Queued" : "Checking pane " + LABELS[p] });
        for (let i = 0; i < p; i++) st.panes[i] = "clear";
        if (k !== 10) st.panes[p] = "checking";
        return st;
      });
      findings = fullFindings.slice(0, 6);
      for (const f of findings) {
        const st = full.sessions.find((x) => x.role === f.role);
        st.findings++;
        st.panes[f.pane] = "finding";
      }
      full.findings = findings.length;
      reviews.push(full);
    }
    if (at !== "change") findings = findings.length ? findings : [];
  }
  const liveId = at === "empty" ? null : shown.id;
  if (pick && pick !== shown.id) {
    const r = reviews.find((x) => x.id === pick);
    if (!r) throw new Error(`review ${pick} is not a review of run sb18`);
    shown = r;
    findings = r.id === "rv1" ? fullFindings : findings;
  }
  run.review_ids = reviews.map((r) => r.id);
  run.active_review_id = shown.id;
  run.open_findings = ledger.filter((e) => e.status === "open").length;
  for (const p of panes) p.findings = findings.filter((f) => f.pane === p.index).length;
  const sev = { BLOCKER: 0, MAJOR: 0, MINOR: 0 };
  for (const f of findings) sev[f.severity]++;
  return {
    run,
    activity: [
      { at: "2026-12-12T10:05:00.000Z", text: "Change review 1 started on S4-04 – S4-08", status: "info" },
      { at: "2026-12-12T10:02:00.000Z", text: "Round 1 finished with 11 findings", status: "finding" },
      { at: t0, text: "Run started: Chapter 4 — Airlock", status: "info" },
    ],
    roles: ROLES,
    phases: PHASES,
    reviews,
    review: at === "empty" ? null : shown.id,
    findings: at === "empty" ? [] : findings,
    live_review: liveId,
    ledger: at === "empty" ? [] : ledger,
    changes,
    panes,
    panes_sb_rev: shown.sb_rev || run.sb_rev,
    env: at === "noenv" || at === "empty" ? null : airlockEnv(),
    env_rev: at === "noenv" || at === "empty" ? 0 : run.env_rev,
    reports: at === "empty" ? {} : airlockReports(),
    counts: { open_findings: run.open_findings, ledger: {}, severity: sev, findings_by_review: Object.fromEntries(reviews.map((r) => [r.id, r.findings])) },
    looks: at === "empty" || at === "noenv" ? null : airlockLooks(),
  };
}

// ── writer mode ───────────────────────────────────────────────────────────────────

/// The writer phases, then the review ones (PHASES order in types.ts).
export const WRITE_PHASES = [["ingest", "Ingest"], ["shot_plan", "Plan"], ["drawing", "Draw"]].map(([id, label]) => ({ id, label })).concat(PHASES);

const FILLER = " The airlock hummed around them, its lamps throwing hard shadows across the deck plates and the scuffed rail by the bench.";

/// The chapter as the orchestrator would extract it, with each pane's
/// character span. Long enough that the last panes fall past the 4000
/// characters of `manuscript_excerpt`.
export function airlockManuscript() {
  let text = "# Chapter 4 — Airlock\n\n";
  const spans = [];
  for (let i = 0; i < N; i++) {
    const start = text.length;
    let p = COLD[i][0] + "." + FILLER + FILLER + FILLER;
    for (const [, speaker, line, pane] of LINES) if (pane === i) p += ` “${line}” ${speaker === "SYSTEM" ? "the system announced" : speaker + " said"}.`;
    text += p;
    spans.push({ start, end: text.length });
    text += "\n\n";
  }
  return { text, spans };
}

function roomOf(x, y) {
  const r = ROOMS.find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
  return r ? r.id : null;
}

/// The shot plan (ShotPane rows) for the twelve panes.
export function airlockShotPlan() {
  const env = normEnv(airlockEnv());
  const { spans } = airlockManuscript();
  return LABELS.map((id, i) => ({
    id,
    beat: COLD[i][0],
    manuscript_span: spans[i],
    shot: expShot(env, i) || "MS",
    camera_id: String(i),
    room_id: roomOf(MR[i][0], MR[i][1]),
    cast: ["mara", "ilo"],
    props: i === 4 || i === 5 ? ["HV-03"] : [],
    dialogue: LINES.filter((l) => l[3] === i).map(([, speaker, line]) => ({ speaker, line })),
    action: COLD[i][1],
    prompt: `Rough pencil storyboard pane, ${COLD[i][1].toLowerCase()}, consistent with the character sheets.`,
  }));
}

function writeRun(at, pick) {
  const drawing = at === "write-drawing";
  const review = at === "write-review";
  const d = airlockRun(review ? "running" : "empty", pick);
  const plan = airlockShotPlan();
  const drawn = review ? N : drawing ? 5 : 0;
  Object.assign(d.run, {
    mode: "write",
    source: { kind: "file", path: "manuscript/ch4.docx" },
    artist_model: "codex:gpt-5.5-codex",
    artist_session_id: review || drawing ? "sess-artist" : null,
    manuscript: ".storyboards/sb18/manuscript.md",
    storyboard_source: ".storyboards/sb18/panes/",
    references: ["refs/mara.png", "refs/ilo.png"],
    manuscript_rev: 1,
    shot_plan_rev: 1,
    drawn,
  });
  if (!review) {
    Object.assign(d.run, {
      status: "intake",
      phase: drawing ? "drawing" : "environment",
      env_rev: drawing ? 7 : 0,
      sb_rev: 0,
      now: drawing ? "Artist drawing S4-06" : "Building the environment model",
      open_findings: 0,
    });
    d.env = drawing ? airlockEnv() : null;
    d.env_rev = d.run.env_rev;
    d.panes_sb_rev = 0;
  }
  // While drawing, the drawn rows carry their stored image (optional: the page
  // falls back to `run.drawn` when a row says nothing).
  d.shot_plan = plan.map((row, i) => (drawing && i < drawn ? { ...row, drawn: true, image: "fixpane" + String(i).padStart(2, "0") } : row));
  d.manuscript_excerpt = airlockManuscript().text.slice(0, 4000);
  d.phases = WRITE_PHASES;
  if (!review) {
    d.activity = [
      ...(drawing ? [{ at: "2026-12-12T10:04:00.000Z", text: "Artist drew S4-05", status: "done" }, { at: "2026-12-12T10:03:00.000Z", text: "Drawing started: 12 panes", status: "info" }] : []),
      { at: "2026-12-12T10:02:00.000Z", text: "Shot plan r1: 12 panes", status: "info" },
      { at: "2026-12-12T10:01:00.000Z", text: "Manuscript extracted: manuscript/ch4.docx", status: "info" },
      { at: "2026-12-12T10:00:00.000Z", text: "Run started: Chapter 4 — Airlock", status: "info" },
    ];
  }
  return d;
}

/// The design's stand-in drawing of pane `i` as an SVG document (the
/// mockup's `paneSvg`), for the preview's `GET image`.
export function paneSvgText(i) {
  const off = ((i * 29) % 40) - 20;
  const f2 = (i * 53) % 50;
  const door = i % 3;
  const ink = "#2c2f36";
  const soft = "#9aa0ab";
  const vx = 200 + off * 2;
  const vy = 96;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240" width="400" height="240"><rect width="400" height="240" fill="#efece4"/>`;
  for (const [x, y] of [[0, 0], [400, 0], [0, 240], [400, 240]]) s += `<line x1="${x}" y1="${y}" x2="${vx + (x ? 60 : -60)}" y2="${vy + (y ? 50 : -40)}" stroke="${soft}" stroke-width="1.2"/>`;
  s += `<rect x="${vx - 60}" y="${vy - 40}" width="120" height="90" fill="none" stroke="${soft}" stroke-width="1.2"/>`;
  const dx = door === 0 ? 40 : door === 1 ? 290 : 150;
  s += `<rect x="${dx}" y="62" width="58" height="118" rx="4" fill="none" stroke="${ink}" stroke-width="2.2"/><circle cx="${dx + 29}" cy="120" r="9" fill="none" stroke="${ink}" stroke-width="2"/>`;
  const fig = (x, y, sc) => `<g transform="translate(${x} ${y}) scale(${sc})" fill="none" stroke="${ink}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="0" cy="0" r="14"/><path d="M-16 22 Q0 14 16 22 L13 78 L-13 78 Z"/><path d="M-16 26 L-26 60 M16 26 L26 60 M-8 78 L-10 118 M8 78 L10 118"/></g>`;
  s += fig(150 + off, 70, 0.95) + fig(250 + f2 / 3, 76, 0.88) + `<line x1="0" y1="212" x2="400" y2="212" stroke="${soft}" stroke-width="1"/></svg>`;
  return s;
}

/// A whole storyboard page (six panes) as an SVG document.
export function pageSvgText(pg) {
  const R = [[24, 24, 370, 220], [406, 24, 370, 220], [24, 262, 470, 230], [506, 262, 270, 230], [24, 510, 300, 226], [336, 510, 440, 226]];
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 760" width="800" height="760"><rect width="800" height="760" fill="#f6f4ee"/>`;
  R.forEach(([x, y, w, h], j) => {
    const inner = paneSvgText(pg * 6 + j).replace("<svg ", `<svg x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="none" `).replace(' width="400" height="240"', "");
    s += inner;
  });
  return s + "</svg>";
}

// ── sessions tab ─────────────────────────────────────────────────────────────

const SV_LABELS = { working: "Working", waiting_originator: "Owes an answer", awaiting_approval: "Awaiting approval", usage_limit: "Usage limit", idle_done: "Idle", failed: "Failed", gone: "Gone" };
const SV_RANK = { usage_limit: 0, awaiting_approval: 0, failed: 0, gone: 0, working: 1, waiting_originator: 2, idle_done: 3 };
const SV_TOOLS = [
  (p) => ["tool", `→ sbr_pane_start({pane: ${p}})`],
  () => ["tool", "→ Read()"],
  () => ["text", "… thinking"],
  (p) => ["tool", `→ sbr_pane_image({pane: ${p}})`],
  (p) => ["tool", `→ sbr_pane_done({pane: ${p}, result: "clear"})`],
  () => ["text", "✎ wrote a reply"],
];
const SV_LAST = {
  awaiting_approval: ["approval", "? waiting for an approval or an answer"],
  usage_limit: ["error", "✕ usage limit: Claude usage limit reached, resets at 14:00"],
  failed: ["error", "✕ sbr_pane_done: pane 7 is not in this review's scope"],
  idle_done: ["text", "■ turn ended"],
  waiting_originator: ["text", "■ turn ended"],
  gone: ["text", "■ turn ended"],
};

/// A session's last `n` compact events, oldest first (what sessionsView.ts
/// answers): sbr_* calls with their arguments, turn markers, and the line its
/// status ends on.
function svEvents(k, n, status) {
  const out = [];
  const t0 = Date.parse("2026-12-12T10:05:00.000Z") + k * 3100;
  for (let j = 0; j < n; j++) {
    const p = 3 + ((k + Math.floor(j / SV_TOOLS.length)) % 5);
    const [kind, text] = j === 0 ? ["text", "▸ turn started"] : SV_TOOLS[(j + k) % SV_TOOLS.length](p);
    out.push({ ts: new Date(t0 + j * 6400).toISOString(), seq: 400 + k * 37 + j, kind, text });
  }
  if (SV_LAST[status]) {
    const [kind, text] = SV_LAST[status];
    out[out.length - 1] = { ...out[out.length - 1], kind, text };
  }
  return out;
}

/// The `GET sessions` answer for a fixture moment: `sessions-live` (the
/// change review working) or `sessions-blocked` (paused for Framing's usage
/// limit: blocked tiles, an approval, a failed and a deleted session).
export function airlockSessions(at = "sessions-live", full = null) {
  const blocked = at === "sessions-blocked";
  const info = Object.fromEntries(ROLES.map((r) => [r.id, r]));
  const rv1 = { id: "rv1", kind: "full", round: 0, label: "Round 1 · full pass" };
  const rv2 = { id: "rv2", kind: "change", round: 1, label: "Change review 1" };
  const tile = (k, role, sid, o) => {
    const status = o.status;
    const max = sid === full ? 50 : 8;
    const i = info[role] || { name: o.label || role, initials: role.slice(0, 2).toUpperCase(), colour: "#ffa3a3" };
    return {
      key: sid,
      role,
      label: i.name,
      colour: i.colour,
      initials: i.initials,
      session_id: sid,
      model: o.model === undefined ? "claude:claude-opus-5" : o.model,
      review: o.review || null,
      earlier: !!o.earlier,
      status,
      status_label: SV_LABELS[status],
      blocked: SV_RANK[status] === 0,
      progress: o.progress,
      pct: o.pct === undefined ? null : o.pct,
      events: o.earlier && sid !== full ? [] : svEvents(k, max, status),
      links: { session: sid, room: o.room || null },
    };
  };
  const scope = [3, 4, 5, 6, 7];
  const pick = {
    dialogue: blocked ? "waiting_originator" : "waiting_originator",
    character: blocked ? "awaiting_approval" : "working",
    anatomy: blocked ? "failed" : "idle_done",
    coverage: blocked ? "gone" : "working",
    framing: blocked ? "usage_limit" : "working",
  };
  const reviewers = REVIEWERS.map((role, k) => {
    const done = k % 4 === 0;
    const status = pick[role] || (blocked ? "idle_done" : done ? "idle_done" : "working");
    const at2 = Math.min(scope.length, (k % scope.length) + 1);
    const finished = status === "idle_done" || status === "waiting_originator";
    return tile(k + 1, role, `sess-${role}-2`, {
      status,
      review: rv2,
      model: k % 3 === 0 ? "claude:claude-sonnet-5-5" : "claude:claude-opus-5",
      progress: finished ? `Done · 5 panes · ${role === "dialogue" ? "1 finding" : "0 findings"}` : `Pane ${at2}/5 · ${k % 3 === 1 ? "1 finding" : "0 findings"}${role === "geospatial" ? " · 2 sweep panes owed" : ""}`,
      pct: finished ? 100 : Math.round(((at2 - 1) / 5) * 100),
      room: role === "dialogue" ? "SB-F005" : null,
    });
  });
  const tiles = [
    tile(0, "orchestrator", "sess-orc", {
      status: blocked ? "idle_done" : "working",
      progress: blocked ? "Re-review · the run is paused for the owner" : "Re-review · waiting on 8 reviewers",
      pct: 75,
    }),
    ...reviewers,
    tile(20, "findings_reviewer", "sess-fr", { status: "idle_done", model: null, review: rv1, progress: "Triaged 6/11 · 2 pending · 1 disputed", pct: 55 }),
    tile(21, "environment_builder", "sess-env", { status: "idle_done", model: null, progress: "Env r8 · 2 open checks" }),
    tile(22, "fix_desk", "sess-fix", { status: blocked ? "idle_done" : "working", model: "codex:gpt-5.5-codex", review: rv1, progress: "Tickets 1/3 · 1 accepted", pct: 33 }),
  ];
  const ord = ["orchestrator", ...REVIEWERS, "findings_reviewer", "environment_builder", "artist", "fix_desk"];
  const sorted = tiles
    .map((t, k) => ({ t, k }))
    .sort((a, b) => SV_RANK[a.t.status] - SV_RANK[b.t.status] || ord.indexOf(a.t.role) - ord.indexOf(b.t.role) || a.k - b.k)
    .map((x) => x.t);
  const earlier = REVIEWERS.slice(0, 4).map((role, k) =>
    tile(30 + k, role, `sess-${role}-1`, { status: "idle_done", earlier: true, review: rv1, progress: "Done · 12 panes · 1 finding", pct: 100 }),
  );
  const group = (s) => (s === "working" ? "working" : s === "awaiting_approval" || s === "waiting_originator" ? "waiting" : "stopped");
  const counts = { all: sorted.length, working: 0, waiting: 0, stopped: 0 };
  for (const t of sorted) counts[group(t.status)]++;
  return {
    run: { id: "sb18", title: "Chapter 4 — Airlock", status: blocked ? "needs-owner" : "reviewing", phase: "re_review", live: !blocked },
    review: rv2,
    banner: blocked
      ? { kind: "paused", tone: "warn", title: "Paused · usage limit", text: "Framing · 3D hit a usage limit: Claude usage limit reached, resets at 14:00", pause_kind: "usage_limit", session_id: "sess-framing-2" }
      : null,
    counts,
    tiles: sorted,
    earlier,
    full,
    events_source: "core",
    at: new Date().toISOString(),
  };
}

// ── storage migration (page/migrate.js) ──────────────────────────────────────

/// A migration report (src/migrate.ts MigrationReport) for the legacy run:
/// the design's numbers, two ID clashes renamed.
export function airlockMigrationReport(state = "legacy", extra = {}) {
  const counts = { entries: 323, findings: 390, sweeps: 56, tickets: 12, channels: 322, proposals: 4, seen: 9 };
  return {
    run_id: "sb18",
    dry_run: state === "legacy",
    state,
    counts,
    after: { ...counts, entries: 325 },
    references: { resolved: 1055, unresolved: 0 },
    collisions: [
      { display_id: "SB-F152", claims: [{ kind: "entry", role: "framing", pane: 41, uid: "u152" }, { kind: "finding", role: "geospatial", pane: 56, finding_id: "F-a1", review_id: "rv1" }] },
      { display_id: "SB-F216", claims: [{ kind: "entry", role: "framing", pane: 34, uid: "u216" }, { kind: "finding", role: "inventory", pane: 53, finding_id: "F-b2", review_id: "rv1" }] },
    ],
    orphans: [],
    renames: [
      { old_id: "SB-F152", new_id: "SB-F324", uid: "u324", reason: "collision", finding_ids: ["F-a1"] },
      { old_id: "SB-F216", new_id: "SB-F325", uid: "u325", reason: "collision", finding_ids: ["F-b2"] },
    ],
    ambiguous: [],
    backup: null,
    verified: null,
    error: null,
    truncated: { collisions: 0, orphans: 0, renames: 0, ambiguous: 0 },
    report_parts: 1,
    ...extra,
  };
}

/// A stand-in for POST migrate / GET migrate-report: the marker's phases
/// backup → write → verify → migrated (or restore → rolled_back), 150
/// operations a step over 1,108 documents. `at` picks where it starts:
/// `migrate-running` mid-write, `migrate-done` / `migrate-rollback` near the
/// end of the check (the rollback one finds a mismatch), else no marker.
export function airlockMigrationStub(at = "migrate-legacy") {
  const TOTAL = 1108;
  const STEP = 150;
  const base = { cursor: 0, total: TOTAL, backed_up: 0, written: 0, checked: 0, restored: 0, calls: 0, error: null };
  let m = null;
  if (at === "migrate-running") m = { ...base, state: "write", cursor: 612, backed_up: TOTAL, written: 612, calls: 9 };
  if (at === "migrate-done" || at === "migrate-rollback") m = { ...base, state: "verify", cursor: 1050, backed_up: TOTAL, written: TOTAL, checked: 1050, calls: 23 };
  const fail = at === "migrate-rollback";
  const live = () => !!m && ["backup", "write", "verify", "restore", "discard"].includes(m.state);
  const progress = () => (m ? { phase: m.state, cursor: m.cursor, total: m.total, backed_up: m.backed_up, written: m.written, checked: m.checked, restored: m.restored, calls: m.calls } : null);
  const rep = (state, extra) => airlockMigrationReport(state, extra);
  const adv = (key) => {
    const k = Math.min(STEP, m.total - m.cursor);
    m.cursor += k;
    m[key] += k;
    return m.cursor >= m.total;
  };
  return {
    calls: [],
    get needsMigration() {
      return !m || m.state !== "migrated";
    },
    step(body = {}) {
      this.calls.push(body);
      if (body.dry_run) return { report: rep(live() ? "migrating" : m && m.state === "migrated" ? "current" : "legacy"), done: true, progress: progress() };
      if (body.abort) {
        if (!live()) throw new Error("run sb18 has no migration under way; there is nothing to abort");
        if (m.state === "backup") Object.assign(m, { state: "discard", cursor: 0, total: m.backed_up, error: "aborted by the owner before the backup was complete; nothing but backup parts had been written" });
        else if (m.state !== "restore" && m.state !== "discard") Object.assign(m, { state: "restore", cursor: 0, total: TOTAL, error: "aborted by the owner" });
      } else if (!live()) {
        if (m && m.state === "migrated") return { report: rep("current", { verified: true }), done: true, progress: progress() };
        m = { ...base, state: "backup" };
      }
      m.calls++;
      if (m.state === "backup") {
        if (adv("backed_up")) Object.assign(m, { state: "write", cursor: 0 });
      } else if (m.state === "write") {
        if (adv("written")) Object.assign(m, { state: "verify", cursor: 0 });
      } else if (m.state === "verify") {
        if (adv("checked")) {
          if (fail) Object.assign(m, { state: "restore", cursor: 0, error: "finding records: 389 written, 390 planned; SB-F216's sweep answer points at no finding" });
          else {
            Object.assign(m, { state: "migrated", cursor: 0, total: 0 });
            return { report: rep("migrated", { dry_run: false, verified: true, backup: "backup/sb18/2026-12-21T10-00-00-000Z" }), done: true, progress: progress() };
          }
        }
      } else if (m.state === "restore") {
        if (adv("restored")) {
          m.state = "rolled_back";
          return { report: rep("rolled_back", { dry_run: false, verified: false, error: m.error }), done: true, progress: progress() };
        }
      } else if (m.state === "discard") {
        if (adv("restored")) {
          const error = m.error;
          m = null;
          return { report: rep("legacy", { error }), done: true, progress: null };
        }
      }
      return { report: rep("migrating", { dry_run: false }), done: false, progress: progress() };
    },
    part(n) {
      if (Number(n) !== 0) throw new Error("run sb18's migration report has 1 part(s): 0 to 0");
      const r = airlockMigrationReport();
      return { part: 0, parts: 1, collisions: r.collisions, orphans: r.orphans, renames: r.renames, ambiguous: r.ambiguous };
    },
  };
}

// ── restore a missing origin finding (page/restore.js) ───────────────────────────

/// The live run's shape (src/restore.ts): anatomy's finding on pane 99
/// (S9-25) was never saved, its sweep survived with SB-F307 (framing's, pane
/// 47) and pane 97 owed; the restore makes it SB-F326.
export const RESTORE_FID = "fdmxuxpiit1s95hsm";
const RESTORE_SID = "ba6b069a-3c1e-4d2a-9f51-7e0c2b8d4a10";
const RESTORE_MSG = "Left glove drawn on Alex's right scanner arm.";
const RESTORE_CHECKS = [
  "the label's owner entry (and its index row) is byte-identical before and after",
  "the restored finding audits as bound_to_own_entry",
  "every rebound sweep item points at the new uid and display id, its answers and window unchanged",
  "the ledger holds exactly one more entry and the review exactly one more finding",
  "the resume guard reports nothing for this finding",
];

/// GET run's `repair_needed` row for it.
export function airlockRepair(extra = {}) {
  return {
    kind: "missing_origin",
    review_id: "rv1",
    finding_id: RESTORE_FID,
    role: "anatomy",
    pane: 99,
    pane_label: "S9-25",
    label: "SB-F307",
    label_owner: { id: "SB-F307", role: "framing", pane: 47 },
    owed: [97],
    ...extra,
  };
}

/// POST restore-origin's answer (src/restore.ts answerOf).
export function airlockRestoreAnswer(body = {}) {
  const dry = body.dry_run !== false;
  const uid = "le_3f9a0c1b7d2e";
  const at = "2026-12-21T10:00:00.000Z";
  const finding = {
    id: RESTORE_FID,
    ledger_id: "SB-F326",
    ledger_uid: uid,
    role: "anatomy",
    pane: 99,
    box: body.box || null,
    severity: "MAJOR",
    message: RESTORE_MSG,
    evidence: body.evidence || "",
    fix: "Draw the glove on Alex's left arm",
    computed: false,
    kind: null,
    created_at: "2026-12-19T21:39:00.000Z",
    session_id: RESTORE_SID,
    review_id: "rv1",
    provenance: { kind: "restored", source: body.source || "", from: "sweep item", by: "user:u1", at },
    unsaved_label: "SB-F307",
  };
  return {
    run_id: "sb18",
    finding_id: RESTORE_FID,
    dry_run: dry,
    review_id: "rv1",
    role: "anatomy",
    session_id: RESTORE_SID,
    display_id: "SB-F326",
    uid,
    next_after: 327,
    finding,
    ledger_entry: { id: "SB-F326", uid, status: "open", role: "anatomy", pane: 99, severity: "MAJOR", message: RESTORE_MSG, provenance: "restored", unsaved_label: "SB-F307" },
    ledger_index_row: { uid, id: "SB-F326" },
    finding_index_row: { fid: RESTORE_FID, lid: uid },
    label: { display_id: "SB-F307", owner: { uid: "le_framing47", id: "SB-F307", role: "framing", pane: 47 }, untouched: true, recorded_as: "unsaved_label" },
    sweep_rebinding: [
      { review_id: "rv1", finding_id: RESTORE_FID, from: { ledger_id: "SB-F307", ledger_uid: "le_framing47" }, to: { ledger_id: "SB-F326", ledger_uid: uid }, owed: [97], answers_kept: 1 },
    ],
    room_note: `Restored by the owner from the sweep item of finding ${RESTORE_FID}: anatomy pane 99, MAJOR. It was allocated SB-F307 but never saved; SB-F326 is its own entry.`,
    touched: [],
    checks: RESTORE_CHECKS,
    ...(dry ? { writes: 0, backup: "backup/sb18/restore-2026-12-21T10-00-00-000Z (on apply)" } : { applied: true, verified: true, backup: "backup/sb18/restore-2026-12-21T10-00-00-000Z" }),
  };
}

/// A stand-in for POST restore-origin: dry runs, then one apply; after it
/// (or from the start for `restore-done`) every call answers
/// `already_restored`. A source of "fail" answers 400. `repairOpen` is
/// whether GET run still lists the repair: until the page has been told the
/// finding is restored.
export function airlockRestoreStub(at = "restore-needed") {
  let restored = at === "restore-done";
  let told = false;
  return {
    calls: [],
    get restored() {
      return restored;
    },
    get repairOpen() {
      return !told;
    },
    call(body = {}) {
      this.calls.push(body);
      if (restored) {
        told = true;
        return { run_id: "sb18", finding_id: RESTORE_FID, dry_run: body.dry_run !== false, applied: false, already_restored: true, display_id: "SB-F326", uid: "le_3f9a0c1b7d2e", finding: airlockRestoreAnswer({}).finding, note: `finding ${RESTORE_FID} was already restored as SB-F326; nothing to do` };
      }
      if (body.dry_run === false && body.source === "fail") {
        throw new Error(`restoring finding ${RESTORE_FID} failed verification and was rolled back from backup/sb18/restore-2026-12-21T10-00-00-000Z: the sweep item in rv1 changed its answers or window`);
      }
      const out = airlockRestoreAnswer(body);
      if (body.dry_run === false) restored = told = true;
      return out;
    },
  };
}
