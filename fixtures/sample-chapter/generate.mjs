#!/usr/bin/env node
// Regenerate the sample-chapter fixture: the manuscript, the beat sheet, the
// environment model and its hand-entry document, every pane and page image,
// the two character reference sheets and `boards/pane-boxes.json`.
//
//   node peck-plugins/storyboarding/fixtures/sample-chapter/generate.mjs
//
// Everything is deterministic: the same checkout always produces the same
// bytes. The images are real HTML rendered by Playwright, so the text in them
// is text a vision model can read (and the renderer refuses to write an image
// whose text would be clipped or would fall outside the frame).
//
// The set and character positions come from the mockup (`test/mockEnv.ts`).
// The pane cameras are placed to frame the fixture's drawings.
// `test/fixture.test.ts` runs the geometry engine over the generated
// `environment.json` and fails if the planted defects stop being planted.
//
// Playwright is not a dependency of this plugin; the generator borrows the
// Peckboard web app's copy. Override with PLAYWRIGHT_PATH.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const PLAYWRIGHT_PATH = process.env.PLAYWRIGHT_PATH || "/home/infra/peckboard/web/node_modules/playwright";
const { chromium } = require(PLAYWRIGHT_PATH);

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PANE_DIR = path.join(ROOT, "boards", "panes");
const PAGE_DIR = path.join(ROOT, "boards", "pages");
const REF_DIR = path.join(ROOT, "references");

// ── The environment model (test/mockEnv.ts) ─────────────────────────────────

const ROOMS = [
  { id: "A", name: "Airlock A", x: 0, y: 0, w: 8, h: 9, level: 0 },
  { id: "C", name: "Corridor C", x: 8, y: 2, w: 12, h: 5, level: 0 },
  { id: "O", name: "Ops Room", x: 20, y: 0, w: 10, h: 10, level: 0 },
  { id: "S", name: "Storage", x: 0, y: 9, w: 8, h: 5, level: 0 },
];

/// Wall SEGMENTS: several share an id and the gaps between them are the
/// openings. x = 8 is open from y 4 to 5.5 (hatch D-2) and x = 20 from y 3.4
/// to 4.7 (door D-3); `W-12` is the solid bulkhead from (20, 4.7) to (20, 7).
const WALLS = [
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

const WALL_NOTES = {
  "W-3": "south wall of Airlock A; the gap at x 3–4.5 is door D-4 to Storage",
  "W-4": "east wall of Airlock A; the gap at y 4–5.5 is hatch D-2",
  "W-7": "west wall of Ops Room; the gap at y 3.4–4.7 is door D-3",
  "W-12": "SOLID bulkhead, (20, 4.7) → (20, 7): no opening of any kind",
};

const DOORS = [
  ["D-2", "hatch", 8, 4, 8, 5.5],
  ["D-3", "door", 20, 3.4, 20, 4.7],
  ["D-4", "door", 3, 9, 4.5, 9],
];

const ITEMS = [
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

/// Mara's position per pane; Ilo stands 1.1 m west and 0.6 m south of her.
const MARA = [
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
const ILO = MARA.map(([x, y]) => [x - 1.1, y + 0.6]);

/// `[angle° around the midpoint of the pair, distance in metres]` per pane.
const CAMDEF = [
  [20, 5.2],
  [295, 5.2],
  [330, 5.3],
  [330, 5.1],
  [200, 4],
  [180, 5.3],
  [310, 5.3],
  [250, 5.3],
  [240, 5.3],
  [270, 5.3],
  [230, 5.3],
  [240, 5.3],
];

const PANE_COUNT = 12;
const FOV_DEG = 55;
const ASPECT = 400 / 240;
/// The mockup's camera drops 0.1 m of height per metre of distance.
const PITCH_DEG = -(Math.atan(0.1) * 180) / Math.PI;
const LABELS = MARA.map((_, i) => `S4-${String(i + 1).padStart(2, "0")}`);

/// The pane camera of pane `i`, in the plugin's camera shape (the mockup's
/// `paneCam`: it stands at `a`° and `d` m from the midpoint of the pair and
/// looks back at it).
function cameraOf(i) {
  const [a, d] = CAMDEF[i];
  const mx = (MARA[i][0] + ILO[i][0]) / 2;
  const my = (MARA[i][1] + ILO[i][1]) / 2;
  const r = (a * Math.PI) / 180;
  let yawDeg = a + 180;
  while (yawDeg > 180) yawDeg -= 360;
  while (yawDeg <= -180) yawDeg += 360;
  return {
    x: mx + d * Math.cos(r),
    y: my + d * Math.sin(r),
    z: 1.5,
    yawDeg,
    pitchDeg: PITCH_DEG,
    fovDeg: FOV_DEG,
    aspect: ASPECT,
  };
}

/// The inventory reviewer's independently derived list. Every row but `FA-1`
/// is in the model; `FA-1` is the planted gap — the manuscript mounts it in
/// Airlock A and the model does not hold it.
const REQUIRED = [
  { id: "FA-1", name: "First aid kit", room: "A", w: 0.35, d: 0.18, h: 0.45, source: "manuscript S4-01, S4-11" },
  { id: "R-1", name: "Suit rack", room: "A", w: 0.6, d: 2, h: 1.9, source: "manuscript S4-01" },
  { id: "B-1", name: "Bench", room: "A", w: 2.4, d: 0.5, h: 0.45, source: "manuscript S4-01" },
  { id: "HV-03", name: "Valve", room: "A", w: 0.3, d: 0.3, h: 1.2, source: "manuscript S4-02" },
  { id: "E-1", name: "Extinguisher", room: "C", w: 0.25, d: 0.25, h: 0.6, source: "manuscript S4-04" },
  { id: "T-1", name: "Table", room: "O", w: 2.5, d: 1.4, h: 0.75, source: "manuscript S4-09" },
  { id: "SC-1", name: "Wall screen", room: "O", w: 0.2, d: 3, h: 2.2, source: "manuscript S4-10" },
];

const CHARACTERS = [
  { id: "mara", name: "Mara", heightM: 1.75, colour: "#5ec8ff" },
  { id: "ilo", name: "Ilo", heightM: 1.75, colour: "#c38bff" },
];

function buildEnv() {
  const positions = {};
  const cameras = {};
  for (let i = 0; i < PANE_COUNT; i++) {
    positions[String(i)] = {
      mara: { x: MARA[i][0], y: MARA[i][1], facingDeg: 0 },
      ilo: { x: ILO[i][0], y: ILO[i][1], facingDeg: 180 },
    };
    cameras[String(i)] = cameraOf(i);
  }
  return {
    rooms: ROOMS,
    walls: WALLS.map(([id, x1, y1, x2, y2]) => ({ id, x1, y1, x2, y2, height: 2.6 })),
    doors: DOORS.map(([id, kind, x1, y1, x2, y2]) => ({ id, kind, x1, y1, x2, y2 })),
    items: ITEMS.map(([id, name, room, x, y, w, d, h]) => ({
      id,
      name,
      room,
      x,
      y,
      w,
      d,
      h,
      rotationDeg: 0,
      source: "fixtures/sample-chapter/manuscript.md",
      provisional: false,
    })),
    characters: CHARACTERS,
    positions,
    cameras,
    required: REQUIRED,
  };
}

// ── The chapter ─────────────────────────────────────────────────────────────
//
// One beat per pane. `lines` are the numbered dialogue lines; a line with
// `drawn: false` is in the manuscript and NOT in the pane's balloons — the
// planted missing line. `mode` and `props` are how the pane is drawn.

const BEATS = [
  {
    label: "S4-01",
    title: "Suit Check",
    room: "A",
    mode: "normal",
    prose:
      "Airlock A, inner hatch sealed, the suit rack half empty. Mara works down Ilo's seals with two fingers, the way she was taught. Above the bench the first aid kit — FA-1, stencilled white on red — hangs on its wall clamp where it has hung since the first rotation.",
    action: "Mara checks Ilo's seals at the suit rack; FA-1 on the wall behind them.",
    props: [
      { x: 40, w: 86, h: 150, label: "SUIT RACK R-1" },
      { x: 330, w: 150, h: 46, label: "BENCH B-1" },
      { x: 420, w: 54, h: 40, label: "FA-1 FIRST AID KIT", high: 86 },
      { x: 600, w: 78, h: 128, label: "LOCKER L-1" },
    ],
    lines: [
      { speaker: "MARA", text: "Suit check. Seals, gloves, comms." },
      { speaker: "ILO", text: "Seals green. Gloves green." },
    ],
  },
  {
    label: "S4-02",
    title: "Comms Dead",
    room: "A",
    mode: "normal",
    swap: true,
    prose:
      "Ilo thumbs his collar switch and gets nothing but his own breathing. Mara is already turned to the hatch, one hand on the valve HV-03, counting the minutes they do not have.",
    action: "Ilo taps his dead comms; Mara turns to hatch D-2.",
    props: [
      { x: 390, w: 54, h: 40, label: "FA-1 FIRST AID KIT", high: 86 },
      { x: 320, w: 150, h: 46, label: "BENCH B-1" },
      { x: 660, w: 26, h: 80, label: "VALVE HV-03" },
    ],
    lines: [
      { speaker: "ILO", text: "Comms… give it a second." },
      { speaker: "MARA", text: "We don't have a second." },
    ],
  },
  {
    label: "S4-03",
    title: "Through the Hatch",
    room: "C",
    mode: "normal",
    prose:
      "The hatch D-2 stands open on the corridor. Mara goes through first and holds the frame for Ilo, who is still one step behind her.",
    action: "Mara steps through hatch D-2 into Corridor C, Ilo behind her.",
    props: [
      { x: 60, w: 96, h: 190, label: "HATCH D-2 (OPEN)" },
      { x: 640, w: 28, h: 56, label: "EXTINGUISHER E-1" },
    ],
    lines: [{ speaker: "MARA", text: "Hatch D-2 is open. Go." }],
  },
  {
    label: "S4-04",
    title: "Dark Corridor",
    room: "C",
    mode: "normal",
    prose:
      "Corridor C runs east, lit only every third fitting. Their boots are loud on the deck plate and Mara wants them louder.",
    action: "The two walk east down Corridor C past the extinguisher.",
    props: [{ x: 420, w: 28, h: 56, label: "EXTINGUISHER E-1" }],
    lines: [
      { speaker: "ILO", text: "Corridor's dark to the junction." },
      { speaker: "MARA", text: "Then walk it loud." },
    ],
  },
  {
    label: "S4-05",
    title: "Listen",
    room: "C",
    mode: "cu",
    prose:
      "Mara stops mid-stride with her hand up. Four metres of corridor behind her, Ilo freezes against the wall. Something is running at the far end of it.",
    action: "Mara halts and listens; Ilo freezes behind her.",
    props: [],
    lines: [{ speaker: "MARA", text: "Stop. Listen." }],
  },
  {
    label: "S4-06",
    title: "The Ops Feed",
    room: "C",
    mode: "normal",
    prose:
      "The sound resolves into a rhythm: the Ops feed cycling, or close enough to it. Neither of them believes the other's version.",
    action: "They listen by the cart; the sound comes from the east end.",
    props: [{ x: 620, w: 120, h: 70, label: "CART CT-1" }],
    lines: [
      { speaker: "ILO", text: "That's the Ops feed cycling." },
      { speaker: "MARA", text: "Or something breathing." },
    ],
  },
  {
    label: "S4-07",
    title: "Door D-3",
    room: "O",
    mode: "bulkhead-split",
    prose:
      "Mara takes door D-3 and is inside the Ops Room before Ilo reaches the junction. Between them now is bulkhead W-12, two and a half metres of solid plate, and they keep talking straight through it.",
    action: "Mara inside Ops Room, Ilo still in Corridor C behind bulkhead W-12.",
    props: [],
    lines: [
      { speaker: "MARA", text: "Door D-3. I'm through." },
      { speaker: "ILO", text: "I can hear you through the bulkhead, not see you." },
      { speaker: "MARA", text: "Then follow the wall to the door.", drawn: false },
    ],
  },
  {
    label: "S4-08",
    title: "Inside",
    room: "O",
    mode: "bulkhead-through",
    prose:
      "Ilo is beside her. Mara looks past his shoulder at the unbroken plate he has somehow come through and does not get an answer.",
    action: "Ilo stands in Ops Room, the solid bulkhead W-12 behind him.",
    props: [],
    lines: [
      { speaker: "ILO", text: "I'm inside." },
      { speaker: "MARA", text: "How?" },
    ],
  },
  {
    label: "S4-09",
    title: "Set for Six",
    room: "O",
    mode: "normal",
    prose:
      "The Ops Room table T-1 is laid for six: cups out, two chairs pushed back, one still turned towards the wall screen.",
    action: "Both at table T-1, which is still laid for six.",
    props: [
      { x: 300, w: 200, h: 64, label: "TABLE T-1" },
      { x: 460, w: 44, h: 80, label: "CHAIR CH-1" },
    ],
    lines: [{ speaker: "ILO", text: "The table's still set for six." }],
  },
  {
    label: "S4-10",
    title: "Nobody Left",
    room: "O",
    mode: "normal",
    prose:
      "Console K-1 is still logged in. The wall screen SC-1 holds a frame of the outer door, open, from eleven hours ago. Nothing is overturned.",
    action: "Mara at console K-1; the wall screen SC-1 holds an old frame.",
    props: [
      { x: 60, w: 170, h: 96, label: "CONSOLE K-1" },
      { x: 600, w: 120, h: 170, label: "WALL SCREEN SC-1" },
    ],
    lines: [
      { speaker: "MARA", text: "Nobody left in a hurry." },
      { speaker: "ILO", text: "Nobody left at all." },
    ],
  },
  {
    label: "S4-11",
    title: "Log It",
    room: "O",
    mode: "normal",
    prose:
      "Mara starts the log at console K-2, then stops. Ilo's left glove is split along the knuckle and the first aid kit is nine metres and one bulkhead away, in Airlock A.",
    action: "Mara logs at console K-2 and sees Ilo's split glove.",
    props: [{ x: 330, w: 170, h: 96, label: "CONSOLE K-2" }],
    lines: [{ speaker: "MARA", text: "Log it. Then we go back for the kit." }],
  },
  {
    label: "S4-12",
    title: "After You",
    room: "O",
    mode: "normal",
    prose:
      "They stand at the Ops Room table with the whole corridor to walk back. Ilo waves her through first, the way she always goes.",
    action: "Ilo waves Mara back towards the corridor; the table behind them.",
    props: [{ x: 330, w: 200, h: 64, label: "TABLE T-1" }],
    lines: [{ speaker: "ILO", text: "Back through the airlock. After you." }],
  },
];

/// Number every dialogue line of the chapter, in order, whether or not a pane
/// draws it.
let lineNo = 0;
for (const b of BEATS) for (const l of b.lines) l.n = ++lineNo;
const LINE_COUNT = lineNo;

const CAST = {
  MARA: {
    id: "mara",
    name: "Mara",
    initial: "M",
    tint: "#cfe3f4",
    accent: "#2d6ea8",
    notes: [
      "Soft-shell EVA suit, grey-blue, worn open at the collar; helmet carried, never on in S4.",
      "Chest patch over the left breast, white square with M; name tape on the right.",
      "Dark hair up in a high knot, no hood.",
      "Right glove scuffed across the knuckle from valve HV-03.",
      "Hard-soled boots, pale grey, same pattern as Ilo's.",
    ],
  },
  ILO: {
    id: "ilo",
    name: "Ilo",
    initial: "I",
    tint: "#e2d6f4",
    accent: "#6d46a3",
    notes: [
      "Same soft-shell EVA suit, violet trim at the shoulders and cuffs.",
      "Chest patch over the left breast, white square with I; comms headset band across the ears (dead from S4-02).",
      "Short crop, no hood.",
      "Suit-rack tether coiled at the left hip through the whole scene.",
      "Hard-soled boots, charcoal, same pattern as Mara's.",
    ],
  },
};

// ── Page layout constants (pane-boxes.json is derived from these) ───────────

const PANE_W = 800;
const PANE_H = 500;
const PAGE_W = 1240;
const PAGE_MARGIN = 28;
const PAGE_HEADER_H = 70;
const BOX_W = 582;
const BOX_H = (BOX_W * PANE_H) / PANE_W; // 363.75 — the pane's own 16:10
const GUTTER_X = 20;
const CAPTION_H = 24;
const GUTTER_Y = 40;
const PAGE_H = 1342;
const PER_PAGE = 6;
const COLS = 2;

function boxOf(indexOnPage) {
  const col = indexOnPage % COLS;
  const row = Math.floor(indexOnPage / COLS);
  return {
    x: PAGE_MARGIN + col * (BOX_W + GUTTER_X),
    y: PAGE_HEADER_H + row * (BOX_H + CAPTION_H + GUTTER_Y),
    w: BOX_W,
    h: BOX_H,
  };
}

// ── Drawing ─────────────────────────────────────────────────────────────────

const ART_W = 772;
const ART_H = 472;
const HDR_H = 40;
const CAP_H = 42;
const BACK_Y = 286; // where the back wall meets the floor
const FLOOR_Y = 388; // where the figures stand
const PLATE_Y = 396;
const BAL_BOTTOM = ART_H - 130; // balloons grow upward from art y = 130
const SHEET_W = 800;
const SHEET_H = 840;
const SHEET_FIG_H = 560;
const FIG_H = 236;

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#ffffff}
body{font-family:"DejaVu Sans","Liberation Sans",Arial,Helvetica,sans-serif;color:#23272e;
  -webkit-font-smoothing:antialiased}
.frame{position:relative;width:${PANE_W}px;height:${PANE_H}px;background:#edeae0;overflow:hidden}
.art{position:absolute;left:14px;top:14px;width:${ART_W}px;height:${ART_H}px;border:2px solid #2b2f36;
  background:#faf8f1;overflow:hidden}
.hdr{position:absolute;left:0;top:0;width:100%;height:${HDR_H}px;background:#e6e3d6;
  border-bottom:1.5px solid #2b2f36;display:flex;align-items:center;justify-content:space-between;
  padding:0 12px}
.scene{font-size:17px;font-weight:700;letter-spacing:1.3px;color:#2b2f36}
.pill{font-size:19px;font-weight:700;letter-spacing:1.2px;color:#faf8f1;background:#2b2f36;
  border-radius:5px;padding:3px 11px}
.cap{position:absolute;left:0;bottom:0;width:100%;height:${CAP_H}px;background:#e6e3d6;
  border-top:1.5px solid #2b2f36;display:flex;align-items:center;padding:0 12px;font-size:14.5px;
  line-height:1.2;color:#2b2f36}
.cap b{letter-spacing:1px;margin-right:8px}
.wall{position:absolute;left:0;top:${HDR_H}px;width:100%;height:${BACK_Y - HDR_H}px;background:#f2efe4}
.floor{position:absolute;left:0;top:${BACK_Y}px;width:100%;height:${ART_H - BACK_Y}px;background:#e9e5d7}
.backline{position:absolute;left:0;top:${BACK_Y}px;width:100%;border-top:1.6px solid #2b2f36}
.floorline{position:absolute;left:0;top:${FLOOR_Y}px;width:100%;border-top:1.2px solid #9aa0ab}
.persp{position:absolute;border-top:1px solid #c3c6bd}
.plate{position:absolute;font-size:13.5px;font-weight:700;letter-spacing:1.1px;color:#2b2f36;
  background:#ddd8c6;border:1.3px solid #2b2f36;border-radius:3px;padding:3px 8px;white-space:nowrap}
.prop{position:absolute;border:1.5px solid #2b2f36;background:#e4dfd0}
.plabel{position:absolute;font-size:13px;letter-spacing:0.3px;color:#3f444c;text-align:center;
  white-space:nowrap;background:rgba(250,248,241,0.88);border-radius:2px}
.tail{position:absolute}
.bal{position:absolute;background:#ffffff;border:1.7px solid #2b2f36;border-radius:14px;padding:8px 11px}
.bal p{font-size:15.5px;line-height:1.32}
.bal p+p{margin-top:7px}
.num{display:inline-block;min-width:20px;margin-right:6px;font-weight:700;color:#767d88}
.who{font-weight:700;letter-spacing:0.7px;color:#2b2f36}
.nm{position:absolute;font-size:14px;font-weight:700;letter-spacing:1.4px;color:#2b2f36;
  text-align:center;white-space:nowrap}
.note{position:absolute;font-size:13.5px;font-weight:700;letter-spacing:0.5px;color:#8a2b2b;
  line-height:1.3;text-align:center;background:#ffffff;border:1.3px dashed #8a2b2b;border-radius:3px;
  padding:4px 7px}
.bulk{position:absolute;border:2px solid #2b2f36;background:#cfcbbb}
.bulklabel{position:absolute;font-size:14px;font-weight:700;letter-spacing:1.6px;color:#2b2f36;
  white-space:nowrap;transform-origin:center center}
.dark{position:absolute;background:#d6d2c4}
svg{display:block;overflow:visible}

.pageframe{position:relative;width:${PAGE_W}px;height:${PAGE_H}px;background:#ffffff;overflow:hidden}
.pagehdr{position:absolute;left:${PAGE_MARGIN}px;top:20px;font-size:21px;font-weight:700;
  letter-spacing:1.6px;color:#23272e}
.pagesub{position:absolute;right:${PAGE_MARGIN}px;top:24px;font-size:16px;letter-spacing:1.1px;
  color:#5a6069}
.slot{position:absolute;overflow:hidden;border:1.5px solid #2b2f36;background:#edeae0}
.scaled{position:absolute;left:0;top:0;transform-origin:0 0}
.boxcap{position:absolute;font-size:16px;font-weight:700;letter-spacing:1.3px;color:#23272e;
  display:flex;align-items:center;height:${CAPTION_H}px}

.sheet{position:relative;width:${SHEET_W}px;height:${SHEET_H}px;background:#faf8f1;overflow:hidden;
  border:2px solid #2b2f36}
.sheethdr{position:absolute;left:0;top:0;width:100%;height:96px;background:#e6e3d6;
  border-bottom:2px solid #2b2f36;padding:14px 20px}
.sheetname{font-size:40px;font-weight:700;letter-spacing:3px;color:#23272e;line-height:1}
.sheetkind{margin-top:9px;font-size:14px;letter-spacing:1.4px;color:#4b5159}
.sheetcol{position:absolute;top:116px}
.block{margin-bottom:20px}
.blocktitle{font-size:15px;font-weight:700;letter-spacing:1.6px;color:#2b2f36;
  border-bottom:1.4px solid #2b2f36;padding-bottom:4px;margin-bottom:9px}
.big{font-size:30px;font-weight:700;letter-spacing:1px;color:#23272e}
.blockbody{font-size:15px;line-height:1.45;color:#23272e}
.blockbody li{margin:0 0 8px 18px}
.swatch{display:inline-block;width:26px;height:26px;border:1.4px solid #2b2f36;vertical-align:-7px;
  margin-right:9px}
.sheetfoot{position:absolute;left:0;bottom:0;width:100%;height:52px;background:#e6e3d6;
  border-top:1.6px solid #2b2f36;display:flex;align-items:center;padding:0 20px;font-size:13.5px;
  color:#4b5159}
.tick{position:absolute;font-size:13px;color:#4b5159;white-space:nowrap}
.rule{position:absolute;border-top:1.2px dashed #9aa0ab}
`;

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/// A whole figure, head to boots, in a 100-unit-tall local system.
function figureSvg(who, h) {
  const c = CAST[who];
  const sc = h / 100;
  const w = 56 * sc;
  const head =
    who === "MARA"
      ? `<circle cx="7.4" cy="2.2" r="3.4" fill="#2b2f36" stroke="none"/>
         <path d="M -7.6 6 A 8.6 8.6 0 0 1 7.6 6 Z" fill="#2b2f36" stroke="none"/>`
      : `<path d="M -8.6 9.5 h -2.8 v 4.6 h 2.8 z M 8.6 9.5 h 2.8 v 4.6 h -2.8 z"
             fill="#2b2f36" stroke="none"/>
         <path d="M -8.6 11 A 8.6 8.6 0 0 1 8.6 11" fill="none" stroke="#2b2f36" stroke-width="1.8"/>
         <path d="M -7 5 A 8.6 8.6 0 0 1 7 5 Z" fill="#2b2f36" stroke="none"/>`;
  return `<svg width="${w}" height="${h}" viewBox="-28 -2 56 102">
    <g stroke="#2b2f36" stroke-width="2.2" stroke-linecap="round" fill="none">
      <circle cx="0" cy="10" r="8.6" fill="#f7f4ea"/>
      ${head}
      <path d="M -2.6 8 h 1.6 M 1 8 h 1.6" stroke-width="1.8"/>
      <path d="M -2 14 h 4" stroke-width="1.6"/>
      <path d="M 0 18.6 V 22.4"/>
      <path d="M -12.4 23 h 24.8" stroke-width="2.6"/>
      <path d="M -11.6 23 L 11.6 23 L 9.2 56 L -9.2 56 Z" fill="${c.tint}"/>
      <path d="M -11.6 25 L -19.4 42 L -17.4 54.5" />
      <path d="M 11.6 25 L 19.4 42 L 17.4 54.5" />
      <rect x="-5.2" y="29" width="10.4" height="10.4" fill="#ffffff" stroke-width="1.6"/>
      <path d="M -9.2 56 h 18.4" stroke-width="2.2"/>
      <path d="M -6 56 L -7 86 L -7.2 94"/>
      <path d="M 6 56 L 7 86 L 7.2 94"/>
      <rect x="-12" y="93.6" width="9.6" height="6.4" fill="#2b2f36" stroke-width="1.4"/>
      <rect x="2.4" y="93.6" width="9.6" height="6.4" fill="#2b2f36" stroke-width="1.4"/>
      <path d="M -11.6 26.6 h 23.2" stroke="${c.accent}" stroke-width="2.6"/>
    </g>
    <text x="0" y="37.6" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif"
      font-size="8.4" font-weight="700" fill="#2b2f36">${c.initial}</text>
  </svg>`;
}

/// A head-and-shoulders close-up, filling a box `w` × `h`.
function headSvg(who, w, h) {
  const c = CAST[who];
  const hair =
    who === "MARA"
      ? `<circle cx="34" cy="-16" r="16" fill="#2b2f36"/>
         <path d="M -42 -4 A 42 42 0 0 1 42 -4 L 42 -16 A 42 42 0 0 0 -42 -16 Z" fill="#2b2f36"/>`
      : `<path d="M -48 8 h -10 v 24 h 10 z M 48 8 h 10 v 24 h -10 z" fill="#2b2f36"/>
         <path d="M -48 14 A 48 48 0 0 1 48 14" fill="none" stroke="#2b2f36" stroke-width="7"/>
         <path d="M -40 -8 A 40 40 0 0 1 40 -8 L 40 -18 A 40 40 0 0 0 -40 -18 Z" fill="#2b2f36"/>`;
  return `<svg width="${w}" height="${h}" viewBox="-80 -60 160 190">
    <g stroke="#2b2f36" stroke-width="3" fill="none" stroke-linecap="round">
      <path d="M -74 128 L -58 86 L -22 70 L 22 70 L 58 86 L 74 128 Z" fill="${c.tint}"/>
      <ellipse cx="0" cy="12" rx="44" ry="52" fill="#f7f4ea"/>
      ${hair}
      <ellipse cx="-17" cy="8" rx="7.5" ry="5" fill="#2b2f36" stroke="none"/>
      <ellipse cx="17" cy="8" rx="7.5" ry="5" fill="#2b2f36" stroke="none"/>
      <path d="M -27 -4 q 10 -6 19 -1 M 27 -4 q -10 -6 -19 -1" stroke-width="3.4"/>
      <path d="M 0 12 L -4 32 L 4 34" stroke-width="2.6"/>
      <path d="M -13 48 q 13 7 26 0" stroke-width="3.2"/>
      <path d="M -44 10 q -7 6 0 12 M 44 10 q 7 6 0 12" stroke-width="2.6"/>
    </g>
  </svg>`;
}

function balloonHtml(side, lines) {
  const left = side === "left" ? 24 : 418;
  const ps = lines
    .map(
      (l) =>
        `<p><span class="num">${l.n}</span><span class="who">${esc(l.speaker)}:</span> ` +
        `“${esc(l.text)}”</p>`,
    )
    .join("");
  return `<div class="bal" style="left:${left}px;bottom:${BAL_BOTTOM}px;width:330px">${ps}</div>`;
}

/// Keep a label box of width `w` inside the art, centred on `cx` where it can
/// be: a label that fell outside the frame would be clipped in the image.
function centred(cx, w) {
  return Math.max(2, Math.min(ART_W - w - 2, cx - w / 2));
}

function tailHtml(cx) {
  const x = Math.max(20, Math.min(ART_W - 40, cx - 10));
  return `<svg class="tail" style="left:${x}px;top:129px" width="24" height="15"
    viewBox="0 0 24 15"><polyline points="1,1 10,14 20,1" fill="#ffffff" stroke="#2b2f36"
    stroke-width="1.7"/></svg>`;
}

function figureHtml(who, cx, footY, h, nameY) {
  const w = 56 * (h / 100);
  return (
    `<div style="position:absolute;left:${cx - w / 2}px;top:${footY - h}px">${figureSvg(who, h)}</div>` +
    `<div class="nm" style="left:${centred(cx, 160)}px;top:${nameY}px;width:160px">` +
    `${esc(CAST[who].name.toUpperCase())}</div>`
  );
}

/// Props stand on the back wall line; their labels go on the floor just below
/// it, staggered in two rows, where nothing in front of them hides the text.
function propsHtml(props) {
  return props
    .map((p, idx) => {
      const base = p.high ? BACK_Y - p.high : BACK_Y;
      const top = base - p.h;
      const labelTop = BACK_Y + 6 + (idx % 2) * 20;
      return (
        `<div class="prop" style="left:${p.x}px;top:${top}px;width:${p.w}px;height:${p.h}px"></div>` +
        `<div class="plabel" style="left:${centred(p.x + p.w / 2, 180)}px;top:${labelTop}px;` +
        `width:180px">${esc(p.label)}</div>`
      );
    })
    .join("");
}

function setHtml() {
  return (
    `<div class="wall"></div><div class="floor"></div>` +
    `<div class="persp" style="left:0;top:${BACK_Y}px;width:200px;transform:rotate(29deg);transform-origin:0 0"></div>` +
    `<div class="persp" style="left:${ART_W}px;top:${BACK_Y}px;width:200px;transform:rotate(151deg);transform-origin:0 0"></div>` +
    `<div class="backline"></div><div class="floorline"></div>`
  );
}

/// The pane's drawn lines, split into the balloon of each side.
function sides(beat, order) {
  const drawn = beat.lines.filter((l) => l.drawn !== false);
  const leftWho = order[0];
  const out = { left: [], right: [] };
  for (const l of drawn) out[l.speaker === leftWho ? "left" : "right"].push(l);
  return out;
}

function paneFrameHtml(i) {
  const beat = BEATS[i];
  const room = ROOMS.find((r) => r.id === beat.room);
  const order = beat.swap ? ["ILO", "MARA"] : ["MARA", "ILO"];
  const cxOf = { [order[0]]: 250, [order[1]]: 550 };
  let art = "";

  if (beat.mode === "cu") {
    art += `<div class="wall"></div><div class="floor"></div><div class="backline"></div>`;
    art += `<div style="position:absolute;left:60px;top:150px">${headSvg("MARA", 320, 380)}</div>`;
    art += `<div style="position:absolute;left:400px;top:168px">${headSvg("ILO", 300, 356)}</div>`;
    art += `<div class="plate" style="left:184px;top:394px">MARA</div>`;
    art += `<div class="plate" style="left:524px;top:394px">ILO</div>`;
    const s = sides(beat, ["MARA", "ILO"]);
    if (s.left.length) art += balloonHtml("left", s.left) + tailHtml(220);
    if (s.right.length) art += balloonHtml("right", s.right) + tailHtml(550);
  } else if (beat.mode === "bulkhead-split") {
    art += setHtml();
    art += `<div class="dark" style="left:404px;top:${HDR_H}px;width:${ART_W - 404}px;height:${ART_H - HDR_H}px"></div>`;
    art += `<div class="bulk" style="left:368px;top:${HDR_H}px;width:36px;height:${418 - HDR_H}px"></div>`;
    art += `<div class="bulklabel" style="left:306px;top:260px;width:160px;text-align:center;` +
      `transform:rotate(-90deg)">W-12 BULKHEAD</div>`;
    art += `<div class="plate" style="left:18px;top:${PLATE_Y}px">OPS ROOM</div>`;
    art += `<div class="plate" style="left:652px;top:${PLATE_Y}px">CORRIDOR C</div>`;
    art += figureHtml("MARA", 196, FLOOR_Y, FIG_H, 392);
    art += figureHtml("ILO", 556, FLOOR_Y, FIG_H, 392);
    const s = sides(beat, ["MARA", "ILO"]);
    if (s.left.length) art += balloonHtml("left", s.left) + tailHtml(196);
    if (s.right.length) art += balloonHtml("right", s.right) + tailHtml(556);
  } else if (beat.mode === "bulkhead-through") {
    art += setHtml();
    art += `<div class="dark" style="left:686px;top:${HDR_H}px;width:${ART_W - 686}px;height:${ART_H - HDR_H}px"></div>`;
    art += `<div class="bulk" style="left:650px;top:${HDR_H}px;width:36px;height:${418 - HDR_H}px"></div>`;
    art += `<div class="bulklabel" style="left:588px;top:300px;width:160px;text-align:center;` +
      `transform:rotate(-90deg)">W-12 BULKHEAD</div>`;
    art += `<div class="plate" style="left:18px;top:${PLATE_Y}px">OPS ROOM</div>`;
    art += `<div class="plate" style="left:646px;top:${PLATE_Y}px;letter-spacing:0.4px">CORRIDOR C</div>`;
    art += `<svg style="position:absolute;left:430px;top:214px" width="320" height="70"
      viewBox="0 0 320 70"><path d="M 310 18 L 90 48" fill="none" stroke="#8a2b2b"
      stroke-width="3" stroke-dasharray="11 7"/><path d="M 90 48 L 112 38 L 110 52 Z"
      fill="#8a2b2b"/></svg>`;
    art += `<div class="note" style="left:466px;top:52px;width:286px">ILO'S ROUTE — STRAIGHT THROUGH W-12</div>`;
    art += `<div class="note" style="left:466px;top:102px;width:286px">NO DOOR · NO HATCH IN THIS SEGMENT</div>`;
    art += figureHtml("MARA", 170, FLOOR_Y, FIG_H, 392);
    art += figureHtml("ILO", 410, FLOOR_Y, FIG_H, 392);
    const drawnLines = beat.lines.filter((l) => l.drawn !== false);
    art += `<div class="bal" style="left:24px;bottom:${BAL_BOTTOM}px;width:430px">` +
      drawnLines
        .map(
          (l) =>
            `<p><span class="num">${l.n}</span><span class="who">${esc(l.speaker)}:</span> ` +
            `“${esc(l.text)}”</p>`,
        )
        .join("") +
      `</div>`;
    art += tailHtml(300);
  } else {
    art += setHtml();
    art += propsHtml(beat.props);
    art += `<div class="plate" style="left:18px;top:${PLATE_Y}px">${esc(room.name.toUpperCase())}</div>`;
    art += figureHtml(order[0], cxOf[order[0]], FLOOR_Y, FIG_H, 392);
    art += figureHtml(order[1], cxOf[order[1]], FLOOR_Y, FIG_H, 392);
    const s = sides(beat, order);
    if (s.left.length) art += balloonHtml("left", s.left) + tailHtml(cxOf[order[0]]);
    if (s.right.length) art += balloonHtml("right", s.right) + tailHtml(cxOf[order[1]]);
  }

  return (
    `<div class="frame">` +
    `<div class="art">` +
    art +
    `<div class="hdr"><span class="scene">SCENE S4 — AIRLOCK</span>` +
    `<span class="pill">${esc(beat.label)}</span></div>` +
    `<div class="cap"><b>${esc(beat.label)}</b>${esc(beat.action)}</div>` +
    `</div></div>`
  );
}

function doc(body, extraCss = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}${extraCss}</style></head>` +
    `<body>${body}</body></html>`;
}

function pageHtml(pageNo) {
  let body = `<div class="pageframe">` +
    `<div class="pagehdr">STORYBOARD — SCENE S4 “AIRLOCK”</div>` +
    `<div class="pagesub">PAGE ${pageNo} OF 2 · PANES ${LABELS[(pageNo - 1) * PER_PAGE]}–${LABELS[pageNo * PER_PAGE - 1]}</div>`;
  for (let j = 0; j < PER_PAGE; j++) {
    const i = (pageNo - 1) * PER_PAGE + j;
    const b = boxOf(j);
    const scale = BOX_W / PANE_W;
    body +=
      `<div class="slot" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px">` +
      `<div class="scaled" style="transform:scale(${scale})">${paneFrameHtml(i)}</div></div>` +
      `<div class="boxcap" style="left:${b.x}px;top:${b.y + b.h}px;width:${b.w}px">${esc(LABELS[i])}</div>`;
  }
  return doc(body + `</div>`);
}

function sheetHtml(who) {
  const c = CAST[who];
  const figH = SHEET_FIG_H;
  const notes = c.notes.map((n) => `<li>${esc(n)}</li>`).join("");
  return doc(
    `<div class="sheet">` +
      `<div class="sheethdr"><div class="sheetname">${esc(c.name.toUpperCase())}</div>` +
      `<div class="sheetkind">CHARACTER REFERENCE SHEET · SCENE S4 “AIRLOCK” · FRONT VIEW</div></div>` +
      `<div class="sheetcol" style="left:34px;width:300px">` +
      `<div class="rule" style="left:0;top:${40 + figH}px;width:300px"></div>` +
      `<div class="rule" style="left:0;top:${40 + figH * 0.4286}px;width:300px"></div>` +
      `<div class="tick" style="left:2px;top:${30 + figH * 0.4286}px">1.00 m</div>` +
      `<div class="tick" style="left:2px;top:${22}px">1.75 m — top of head</div>` +
      `<div class="tick" style="left:2px;top:${44 + figH}px">0.00 m — deck</div>` +
      `<div class="rule" style="left:0;top:40px;width:300px"></div>` +
      `<div style="position:absolute;left:${72}px;top:40px">${figureSvg(who, figH)}</div>` +
      `</div>` +
      `<div class="sheetcol" style="left:372px;width:396px">` +
      `<div class="block"><div class="blocktitle">HEIGHT</div>` +
      `<div class="big">1.75 m</div>` +
      `<div class="blockbody" style="margin-top:6px">Same height as the other lead; use the scale ` +
      `bar at left for relative size in any pane.</div></div>` +
      `<div class="block"><div class="blocktitle">COSTUME &amp; SUIT</div>` +
      `<ul class="blockbody">${notes}</ul></div>` +
      `<div class="block"><div class="blocktitle">COLOUR KEY</div>` +
      `<div class="blockbody"><span class="swatch" style="background:${c.tint}"></span>suit shell ` +
      `${c.tint}<br><span class="swatch" style="background:${c.accent}"></span>shoulder trim ` +
      `${c.accent}</div></div>` +
      `<div class="block"><div class="blocktitle">BOARD NOTES</div>` +
      `<div class="blockbody">Chest patch <b>${c.initial}</b> is the quickest read in a wide shot. ` +
      `Name under the figure on every pane of this fixture, so a pane can be checked without the ` +
      `sheet. Helmets are carried, never worn, in Scene S4.</div></div>` +
      `</div>` +
      `<div class="sheetfoot">references/${c.id}-sheet.png · generated by ` +
      `fixtures/sample-chapter/generate.mjs · ${LINE_COUNT} dialogue lines in Scene S4</div>` +
      `</div>`,
  );
}

// ── Markdown generated from the data above ──────────────────────────────────

function num(v, dp = 4) {
  if (typeof v !== "number") return String(v);
  if (Number.isInteger(v)) return String(v);
  return String(Number(v.toFixed(dp)));
}

function table(headers, rows) {
  const head = `| ${headers.join(" | ")} |`;
  const rule = `| ${headers.map(() => "---").join(" | ")} |`;
  return [head, rule, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function manuscriptMd() {
  const out = [
    "# Chapter 4 — Airlock",
    "",
    "Scene **S4**, twelve beats, one beat per storyboard pane. The pane label at the head of",
    "each beat is the pane that covers it; the numbered lines are the scene's dialogue, numbered",
    `1–${LINE_COUNT} in reading order.`,
    "",
  ];
  for (const b of BEATS) {
    out.push(`## ${b.label} — ${b.title}`, "", b.prose, "");
    for (const l of b.lines) out.push(`${l.n}. **${l.speaker}:** “${l.text}”`);
    out.push("");
  }
  out.push(
    "---",
    "",
    "Standing requirement for this scene: the **first aid kit (FA-1)** is mounted on the wall of",
    "**Airlock A**, above bench B-1, for the whole chapter. It is what Mara goes back for in S4-11.",
    "",
  );
  return out.join("\n");
}

function beatsMd() {
  const rows = BEATS.map((b) => [
    b.label,
    b.title,
    ROOMS.find((r) => r.id === b.room).name,
    b.lines.map((l) => l.n).join(", "),
    b.action,
  ]);
  return [
    "# Beat Sheet — Scene S4 “Airlock”",
    "",
    "One beat per pane, in order. `Lines` are the manuscript's numbered dialogue lines that belong",
    "to the beat; the pane is expected to carry all of them.",
    "",
    table(["Pane", "Beat", "Room", "Lines", "Action"], rows),
    "",
    `Twelve beats, ${LINE_COUNT} dialogue lines, two characters (Mara, Ilo), four rooms.`,
    "",
  ].join("\n");
}

function environmentMd(env) {
  const roomRows = env.rooms.map((r) => [r.id, r.name, num(r.x), num(r.y), num(r.w), num(r.h), num(r.level)]);
  const wallRows = env.walls.map((w) => [
    w.id,
    num(w.x1),
    num(w.y1),
    num(w.x2),
    num(w.y2),
    num(w.height),
    WALL_NOTES[w.id] || "",
  ]);
  const doorRows = env.doors.map((d) => [d.id, d.kind, num(d.x1), num(d.y1), num(d.x2), num(d.y2)]);
  const itemRows = env.items.map((i) => [
    i.id,
    i.name,
    i.room,
    num(i.x),
    num(i.y),
    num(i.w),
    num(i.d),
    num(i.h),
    num(i.rotationDeg),
  ]);
  const charRows = env.characters.map((c) => [c.id, c.name, num(c.heightM), c.colour]);
  const posRows = LABELS.map((label, i) => {
    const p = env.positions[String(i)];
    return [
      String(i),
      label,
      num(p.mara.x),
      num(p.mara.y),
      num(p.mara.facingDeg),
      num(p.ilo.x),
      num(p.ilo.y),
      num(p.ilo.facingDeg),
    ];
  });
  const camRows = LABELS.map((label, i) => {
    const c = env.cameras[String(i)];
    return [
      String(i),
      label,
      num(c.x),
      num(c.y),
      num(c.z),
      num(c.yawDeg),
      num(c.pitchDeg),
      num(c.fovDeg),
      num(c.aspect),
    ];
  });
  const reqRows = env.required.map((r) => [
    r.id,
    r.name,
    r.room,
    num(r.w),
    num(r.d),
    num(r.h),
    r.source,
    env.items.some((i) => i.id === r.id) ? "in the model" : "**not in the model**",
  ]);

  return [
    "# Environment Model — Scene S4 “Airlock”",
    "",
    "The same model as `environment.json`, written out so an environment builder can enter it by",
    "hand with `sbr_env_upsert`. Generated from `environment.json` by `generate.mjs`, so the two",
    "cannot drift; `environment.json` holds full precision and is the canonical copy.",
    "",
    "## Conventions",
    "",
    "- Metres throughout. `x` runs **east**, `y` runs **south** (SVG orientation), `z` is up.",
    "- `yawDeg` runs from east towards south; `pitchDeg` is positive looking **up**.",
    "- Pane cameras: `z` 1.5 m (eye height), `fovDeg` 55° horizontal, `aspect` 400 / 240 ≈ 1.6667.",
    `- Every pane camera in this scene has the same pitch, ${num(PITCH_DEG)}° (it drops 0.1 m of`,
    "  height per metre of distance to the pair it frames).",
    "- Wall `height` is 2.6 m everywhere.",
    "- Pane keys are pane **indexes** as strings: `\"0\"` is S4-01 and `\"11\"` is S4-12.",
    "- Walls are **segments** and several share an id; an opening is the gap between two segments.",
    "",
    "## Rooms",
    "",
    table(["id", "name", "x", "y", "w", "h", "level"], roomRows),
    "",
    "## Wall Segments",
    "",
    table(["id", "x1", "y1", "x2", "y2", "height", "notes"], wallRows),
    "",
    "Openings worth naming:",
    "",
    "- `W-4` has a gap at **x = 8**, y 4 → 5.5: that is **hatch D-2** between Airlock A and",
    "  Corridor C.",
    "- `W-7` has a gap at **x = 20**, y 3.4 → 4.7: that is **door D-3** between Corridor C and the",
    "  Ops Room.",
    "- `W-12` is the **solid bulkhead** from (20, 4.7) to (20, 7). It has no opening; anything",
    "  crossing x = 20 above y 4.7 goes through plate.",
    "- `W-3` has a gap at y = 9, x 3 → 4.5: **door D-4** down to Storage.",
    "",
    "## Doors",
    "",
    table(["id", "kind", "x1", "y1", "x2", "y2"], doorRows),
    "",
    "## Items",
    "",
    "`rotationDeg` is 0 for every item; `source` is the manuscript and `provisional` is false.",
    "",
    table(["id", "name", "room", "x", "y", "w", "d", "h", "rotationDeg"], itemRows),
    "",
    "## Characters",
    "",
    table(["id", "name", "heightM", "colour"], charRows),
    "",
    "## Positions per Pane",
    "",
    "Ilo stands 1.1 m west and 0.6 m south of Mara in every pane.",
    "",
    table(
      ["pane", "label", "Mara x", "Mara y", "Mara facingDeg", "Ilo x", "Ilo y", "Ilo facingDeg"],
      posRows,
    ),
    "",
    "## Pane Cameras",
    "",
    table(["pane", "label", "x", "y", "z", "yawDeg", "pitchDeg", "fovDeg", "aspect"], camRows),
    "",
    "## What This File Does Not Hold",
    "",
    "The `required` list is deliberately NOT here. It is the inventory reviewer's own,",
    "independently derived list (PLAN.md, Roles: the auditor never reads the builder's",
    "inventory), and it lives in `environment.json` for the fixture's own test. An environment",
    "builder enters the rooms, walls, doors, items, characters, positions and cameras above and",
    "nothing else: what the manuscript requires but the model lacks is exactly what the audit is",
    "for.",
  ].join("\n");
}

// ── Render ──────────────────────────────────────────────────────────────────

const MAX_BYTES = 1024 * 1024;

async function shot(page, html, width, height, file, validateRoot) {
  await page.setViewportSize({ width: Math.ceil(width), height: Math.ceil(height) });
  await page.setContent(html, { waitUntil: "load" });
  if (validateRoot) {
    const bad = await page.evaluate((root) => {
      const out = [];
      const frame = document.querySelector(root);
      const F = frame.getBoundingClientRect();
      const sel = ".bal,.cap,.plate,.nm,.plabel,.note,.hdr,.bulklabel,.boxcap,.tick,.blockbody,.big,.sheetfoot";
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        const t = (el.textContent || "").trim().slice(0, 40);
        if (r.left < F.left - 0.5 || r.top < F.top - 0.5 || r.right > F.right + 0.5 || r.bottom > F.bottom + 0.5)
          out.push(`outside the frame: ${el.className} “${t}”`);
        if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)
          out.push(`clipped text: ${el.className} “${t}”`);
      }
      return out;
    }, validateRoot);
    if (bad.length) throw new Error(`${path.basename(file)}: ${bad.join("; ")}`);
  }
  await page.screenshot({ path: file, type: "png" });
  const size = fs.statSync(file).size;
  if (size >= MAX_BYTES) throw new Error(`${file} is ${size} bytes, at or above the 1 MiB pane limit`);
  return size;
}

async function main() {
  fs.mkdirSync(PANE_DIR, { recursive: true });
  fs.mkdirSync(PAGE_DIR, { recursive: true });
  fs.mkdirSync(REF_DIR, { recursive: true });

  const env = buildEnv();
  fs.writeFileSync(path.join(ROOT, "environment.json"), JSON.stringify(env, null, 2) + "\n");
  fs.writeFileSync(path.join(ROOT, "environment.md"), environmentMd(env));
  fs.writeFileSync(path.join(ROOT, "manuscript.md"), manuscriptMd());
  fs.writeFileSync(path.join(REF_DIR, "beats.md"), beatsMd());

  const boxes = [];
  for (let i = 0; i < PANE_COUNT; i++) {
    const page = Math.floor(i / PER_PAGE) + 1;
    const b = boxOf(i % PER_PAGE);
    boxes.push({
      label: LABELS[i],
      page,
      // `box` is in 0–1 coordinates of `page_image`, derived from the same
      // layout constants the generator draws the page with.
      box: [
        Number((b.x / PAGE_W).toFixed(6)),
        Number((b.y / PAGE_H).toFixed(6)),
        Number((b.w / PAGE_W).toFixed(6)),
        Number((b.h / PAGE_H).toFixed(6)),
      ],
      image: `boards/panes/${LABELS[i]}.png`,
      page_image: `boards/pages/page-${page}.png`,
    });
  }
  fs.writeFileSync(path.join(ROOT, "boards", "pane-boxes.json"), JSON.stringify(boxes, null, 2) + "\n");

  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const sizes = [];
  try {
    for (let i = 0; i < PANE_COUNT; i++) {
      const file = path.join(PANE_DIR, `${LABELS[i]}.png`);
      const size = await shot(page, doc(paneFrameHtml(i)), PANE_W, PANE_H, file, ".frame");
      sizes.push([path.relative(ROOT, file), size]);
    }
    for (let p = 1; p <= 2; p++) {
      const file = path.join(PAGE_DIR, `page-${p}.png`);
      const size = await shot(page, pageHtml(p), PAGE_W, PAGE_H, file, ".pageframe");
      sizes.push([path.relative(ROOT, file), size]);
    }
    for (const who of ["MARA", "ILO"]) {
      const file = path.join(REF_DIR, `${CAST[who].id}-sheet.png`);
      const size = await shot(page, sheetHtml(who), SHEET_W, SHEET_H, file, ".sheet");
      sizes.push([path.relative(ROOT, file), size]);
    }
  } finally {
    await browser.close();
  }

  for (const [f, s] of sizes) console.log(`${f}  ${s} bytes`);
  console.log(
    `wrote manuscript.md, environment.json, environment.md, references/beats.md, ` +
      `boards/pane-boxes.json and ${sizes.length} images`,
  );
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
