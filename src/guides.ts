// Fixes guided by pictures (docs/WRITER.md): what a pane SHOULD look like is
// handed over as a picture, not only in words.
//
//   sbr_set_mock  what a pane's camera sees in the set plan (setMock.ts), with
//                 a camera or positions tried out; reads only
//   sbr_pose      the pose of a body part as a mannequin (mannequin.ts): from
//                 the anatomy reviewer with a finding, from the fix desk for
//                 its ticket, which then gets the files to paint from
//
// A LIMB ticket (`FixTicket.kind`) replaces only the wrong body part: the
// plugin writes three small pictures (guide, mask, area), the desk builds a
// PLATE with one command (the pane's crop, enlarged, with the mannequin over
// the wrong part), paints one image from it and puts it back with a second
// one. The arbiter sees before, expected and after, and answers fixed
// questions (`checksOf`).
//
//   guide/<run>:pose:<ledger>  { pane, sha, guide, by_session, at }

import { type FixAsk, type FixTicket, findTicket, fixPath, fixesDir, getRound, putRound } from "./fixdesk";
import { writeFile } from "./host";
import { JOINTS, type HandPose, type Joint, PARTS, type Part, type Pose, type PoseGuide, REACH, type Drawn, drawPose } from "./mannequin";
import { noteLooked } from "./arbiter";
import { LOCK_MS, runLocked } from "./lock";
import { pgm } from "./raster";
import { getLedgerEntry } from "./records";
import { workDir } from "./runs";
import { callerOf } from "./sessionTools";
import { type MockObject, type SetMock, drawSetMock } from "./setMock";
import { clearSessionIdle, getDoc, getEnv, getImageMeta, getPanes, nowIso, putDoc, requireRun } from "./store";
import { type EnvCamera, type EnvPosition, type Run } from "./types";
import { argsOf, intArg, isObj, numArg, onlyKeys, optString, paneArg, reqNum, reqString, str } from "./validate";

export const GUIDE = "guide";

// ── The set mock ────────────────────────────────────────────────────────────

/// The camera a pane has in the committed set plan, or null.
export function paneCamera(run: Run, pane: number): EnvCamera | null {
  const rev = Number(run.env_rev) || 0;
  return (rev > 0 ? getEnv(run.id, rev) : null)?.cameras[String(pane)] ?? null;
}

const CAMERA_FIELDS = ["x", "y", "z", "yawDeg", "pitchDeg", "fovDeg", "aspect"] as const;

export function setMockOf(run: Run, pane: number, rev: number, camera?: Partial<EnvCamera>, positions?: Record<string, Partial<EnvPosition>>): SetMock & { camera: EnvCamera } {
  const env = rev > 0 ? getEnv(run.id, rev) : null;
  if (!env) throw new Error(`run ${run.id} has no environment revision ${rev}`);
  const own = env.cameras[String(pane)];
  const cam = { ...(own ?? { z: 1.5, pitchDeg: 0, fovDeg: 55, aspect: 1.778 }), ...(camera ?? {}) } as EnvCamera;
  if (![cam.x, cam.y, cam.z, cam.yawDeg].every(Number.isFinite)) throw new Error(`pane ${pane} has no camera in environment r${rev}; give camera: { x, y, z, yawDeg, pitchDeg, fovDeg } to try one`);
  const at: Record<string, EnvPosition> = { ...(env.positions[String(pane)] ?? {}) };
  for (const [id, p] of Object.entries(positions ?? {})) {
    if (!env.characters.some((c) => c.id === id)) throw new Error(`positions.${id} is not a character of the model: ${env.characters.map((c) => c.id).join(", ") || "it has none"}`);
    at[id] = { ...(at[id] ?? { x: 0, y: 0, facingDeg: 0 }), ...p };
  }
  return { ...drawSetMock(env, pane, cam, at), camera: cam };
}

const MOCK_NOTE =
  "Blocks from the set plan as this camera sees them: position, size, order and what hides what. A character is a STANDING stand-in " +
  "(the yellow block is where they face); their pose, light, texture and small details come from the shot row, not from here. " +
  "Outlines are things one sees through or past; what is inside a block (a suit in a locker) is not shown.";

export function toolSetMock(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "pane", "env_rev", "camera", "positions"]);
  const { sid, entry } = callerOf(context);
  const run = requireRun(entry?.run_id ?? reqString(a, "run_id", 80));
  const named = optString(a, "run_id", 80);
  if (named && named !== run.id) throw new Error(`this session belongs to run ${run.id}, not to ${named}`);
  if (entry?.role === "cold_read") throw new Error("the cold reader judges the boards only; it is not shown the set plan");
  const committed = Number(run.env_rev) || 0;
  const draft = committed + 1;
  const pane = paneArg(a, "pane", Math.max(1, run.pane_count, getPanes(run.id, run.sb_rev).length));
  // The builder checks what it is editing; everybody else the plan in force.
  const rev = intArg(a, "env_rev", 1, draft) ?? (entry?.role === "environment_builder" && getEnv(run.id, draft) ? draft : committed);
  let camera: Partial<EnvCamera> | undefined;
  if (a.camera !== undefined && a.camera !== null) {
    if (!isObj(a.camera)) throw new Error("camera must be an object");
    onlyKeys(a.camera, [...CAMERA_FIELDS], "camera");
    camera = {};
    for (const f of CAMERA_FIELDS) {
      const [lo, hi] = f === "fovDeg" ? [5, 170] : f === "aspect" ? [0.2, 5] : [-10000, 10000];
      const v = numArg(a.camera, f, lo, hi, "camera");
      if (v !== null) camera[f] = v;
    }
  }
  const positions: Record<string, Partial<EnvPosition>> = {};
  if (a.positions !== undefined && a.positions !== null) {
    if (!isObj(a.positions)) throw new Error("positions must be an object: character id → { x, y, facingDeg }");
    for (const [id, p] of Object.entries(a.positions)) {
      if (!isObj(p)) throw new Error(`positions.${id} must be an object`);
      onlyKeys(p, ["x", "y", "facingDeg"], `positions.${id}`);
      positions[id] = {};
      for (const f of ["x", "y", "facingDeg"] as const) {
        const v = numArg(p, f, -10000, 10000, `positions.${id}`);
        if (v !== null) positions[id][f] = v;
      }
    }
  }
  const m = setMockOf(run, pane, rev, camera, positions);
  const tried = !!camera || Object.keys(positions).length > 0;
  // The arbiter decides between the drawing and the plan only after seeing both.
  if (entry?.role === "arbiter" && !tried && rev === committed) runLocked(run.id, LOCK_MS.call, () => noteLooked(run.id, sid, `mock:${pane}`));
  return {
    pane,
    label: getPanes(run.id, run.sb_rev)[pane]?.label ?? `pane ${pane}`,
    env_rev: rev,
    ...(tried ? { tried: "your own camera or positions: nothing was saved" } : {}),
    camera: m.camera,
    left_to_right: m.objects,
    notes: [MOCK_NOTE, ...m.notes],
    _image_base64: m.canvas.png(),
    _image_mime: "image/png",
  };
}

// ── The pose ────────────────────────────────────────────────────────────────

function point(v: unknown, where: string, lo: number, hi: number): [number, number] {
  if (!Array.isArray(v) || v.length !== 2 || !v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= lo && n <= hi)) {
    throw new Error(`${where} must be [x, y] on the pane: 0,0 is the top left, 1,1 the bottom right (${lo} to ${hi})`);
  }
  return [v[0], v[1]];
}

function vec(v: unknown, where: string): [number, number, number] {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === "number" && Number.isFinite(n)) || Math.hypot(...(v as number[])) < 0.01) {
    throw new Error(`${where} must be a direction [x, y, z]: x right, y UP, z toward the viewer`);
  }
  return [v[0], v[1], v[2]];
}

function polygon(v: unknown, where: string): [number, number][] {
  if (!Array.isArray(v) || v.length < 3 || v.length > 40) throw new Error(`${where} must be an outline of 3 to 40 points [x, y]`);
  return v.map((p, i) => point(p, `${where}[${i}]`, -0.2, 1.2));
}

function hand(v: unknown, where: string): HandPose {
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  onlyKeys(v, ["dir", "palm", "curl", "spread"], where);
  const curl = v.curl ?? [0.2, 0.25, 0.3, 0.35, 0.4];
  if (!Array.isArray(curl) || curl.length !== 5 || !curl.every((n) => typeof n === "number" && n >= 0 && n <= 1)) throw new Error(`${where}.curl must be five numbers from 0 (straight) to 1 (a fist): thumb, index, middle, ring, little`);
  const dir = vec(v.dir, `${where}.dir`);
  const palm = vec(v.palm, `${where}.palm`);
  const cos = Math.abs(dir[0] * palm[0] + dir[1] * palm[1] + dir[2] * palm[2]) / (Math.hypot(...dir) * Math.hypot(...palm));
  if (cos > 0.9) throw new Error(`${where}: palm is where the PALM looks, across the fingers (dir), not along them`);
  return { dir, palm, curl, spread: numArg(v, "spread", 0, 1, where) ?? 0.25 };
}

function figure(v: unknown, i: number): Pose {
  const where = `figures[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  onlyKeys(v, ["name", "height", "joints", "depth", "hands", "face", "parts"], where);
  if (!isObj(v.joints)) throw new Error(`${where}.joints is required: joint → [x, y]`);
  onlyKeys(v.joints, [...JOINTS], `${where}.joints`);
  const joints: Pose["joints"] = {};
  for (const [j, p] of Object.entries(v.joints)) joints[j as Joint] = point(p, `${where}.joints.${j}`, -3, 4);
  const depth: Pose["depth"] = {};
  if (v.depth !== undefined && v.depth !== null) {
    if (!isObj(v.depth)) throw new Error(`${where}.depth must be an object: joint → front | back | flat`);
    onlyKeys(v.depth, [...JOINTS], `${where}.depth`);
    for (const [j, d] of Object.entries(v.depth)) {
      if (d !== "front" && d !== "back" && d !== "flat") throw new Error(`${where}.depth.${j} must be front, back or flat`);
      depth[j as Joint] = d;
    }
  }
  const hands: Pose["hands"] = {};
  if (v.hands !== undefined && v.hands !== null) {
    if (!isObj(v.hands)) throw new Error(`${where}.hands must be an object: { r, l }`);
    onlyKeys(v.hands, ["r", "l"], `${where}.hands`);
    for (const s of ["r", "l"] as const) if (v.hands[s]) hands[s] = hand(v.hands[s], `${where}.hands.${s}`);
  }
  if (!Array.isArray(v.parts) || !v.parts.length) throw new Error(`${where}.parts is required: ONLY what is wrong, from ${PARTS.join(", ")}`);
  const parts = [...new Set(v.parts.map(str))];
  const bad = parts.find((p) => !(PARTS as readonly string[]).includes(p));
  if (bad !== undefined) throw new Error(`${where}.parts: '${bad}' is not one of ${PARTS.join(", ")}`);
  return { name: optString(v, "name", 40, where), height: reqNum(v, "height", 0.05, 30, where), joints, depth, hands, face: v.face ? vec(v.face, `${where}.face`) : null, parts: parts as Part[] };
}

export function poseArgs(a: Record<string, any>): PoseGuide {
  if (!Array.isArray(a.figures) || !a.figures.length || a.figures.length > 3) throw new Error("figures is required: 1 to 3 figures with what is wrong on them");
  const cover = a.cover ?? [];
  if (!Array.isArray(cover) || cover.length > 8) throw new Error("cover must be a list of at most 8 outlines");
  let move: PoseGuide["move"] = null;
  if (a.move !== undefined && a.move !== null) {
    if (!isObj(a.move)) throw new Error("move must be an object: { area, dx, dy }");
    onlyKeys(a.move, ["area", "dx", "dy"], "move");
    move = { area: polygon(a.move.area, "move.area"), dx: reqNum(a.move, "dx", -0.5, 0.5, "move"), dy: reqNum(a.move, "dy", -0.5, 0.5, "move") };
  }
  return { figures: a.figures.map(figure), cover: cover.map((c, i) => polygon(c, `cover[${i}]`)), move };
}

interface StoredPose {
  pane: number;
  sha: string | null;
  guide: PoseGuide;
  by_session: string;
  at: string;
}

function storedPose(runId: string, ledgerId: string): StoredPose | null {
  const v = getDoc(GUIDE, `${runId}:pose:${ledgerId}`);
  return v && typeof v === "object" && v.guide ? (v as StoredPose) : null;
}

const POSE_ARGS = ["ticket_id", "ledger_id", "pane", "figures", "cover", "move"];

export function toolPose(args: any, context: any): unknown {
  const a = argsOf(args, POSE_ARGS);
  const { sid, entry } = callerOf(context);
  if (!entry || (entry.role !== "anatomy" && entry.role !== "fix_desk")) throw new Error("sbr_pose is for the anatomy reviewer (with ledger_id) and the fix desk (with ticket_id)");
  const run = requireRun(entry.run_id);
  if (entry.role === "anatomy") {
    if (a.ticket_id !== undefined) throw new Error("a reviewer names its finding: ledger_id, not ticket_id");
    if (a.ledger_id === undefined || a.ledger_id === null) return measure(run, a, sid);
    const id = reqString(a, "ledger_id", 40);
    const e = getLedgerEntry(run.id, id);
    if (!e) throw new Error(`${id} is not a ledger entry of run ${run.id}`);
    if (e.role !== "anatomy") throw new Error(`${id} is the ${e.role} reviewer's; a pose goes with an anatomy finding`);
    const pane = getPanes(run.id, run.sb_rev)[e.pane];
    const meta = pane?.image ? getImageMeta(pane.image) : null;
    if (!pane || !meta || !(meta.width > 0)) throw new Error(`pane ${e.pane} has no image of its own to pose on`);
    const guide = poseArgs(a);
    const d = drawPose(guide, meta.width, meta.height);
    if (!d.problems.length) putDoc(GUIDE, `${run.id}:pose:${id}`, { pane: e.pane, sha: pane.image, guide, by_session: sid, at: nowIso() } satisfies StoredPose);
    clearSessionIdle(sid);
    return { ledger_id: id, pane: e.pane, saved: !d.problems.length, ...poseAnswer(d, meta), next: d.problems.length ? "Not saved: correct what `problems` names and call it again." : "Saved with your finding: the fix is painted from it. Compare it with the pane; call it again to change it." };
  }
  const { round, ticket: found } = findTicket(run.id, reqString(a, "ticket_id", 80));
  const own = getRound(run.id, round.review_id)!;
  const ticket = own.tickets.find((t) => t.id === found.id)!;
  if (own.session_id !== sid) throw new Error("this session is no longer the fix desk of that ticket's round; end your turn");
  if (ticket.kind !== "limb") throw new Error(`ticket ${ticket.id} is not a body-part ticket; follow its brief`);
  if (ticket.status !== "queued" && ticket.status !== "briefed") throw new Error(`ticket ${ticket.id} is ${ticket.status}`);
  const guide = poseArgs(a);
  const d = drawPose(guide, ticket.width, ticket.height);
  clearSessionIdle(sid);
  if (d.problems.length) return { ticket_id: ticket.id, ready: false, ...poseAnswer(d, ticket), next: "The pose cannot be drawn like this. Correct what `problems` names and call sbr_pose again; make no image yet." };
  const files = guideFiles(run.id, ticket.id);
  writeFile(files.guide, d.canvas.ppm());
  writeFile(files.put, pgm(d.put, d.canvas.w, d.canvas.h));
  writeFile(files.area, pgm(d.area, d.canvas.w, d.canvas.h));
  if (d.moved) writeFile(files.moved, pgm(d.moved, d.canvas.w, d.canvas.h));
  ticket.pose = guide;
  putRound(own);
  const [plate, ...others] = plateCommands(run, ticket, d);
  return {
    ticket_id: ticket.id,
    ready: true,
    ...poseAnswer(d, ticket),
    plate: files.plate,
    next:
      `Build the plate with run_command: \`${plate}\`${others.length ? ` (if that converter is missing: ${others.map((c) => `\`${c}\``).join(", then ")})` : ""}. ` +
      `Then LOOK at ${files.plate} with your image viewer: the mannequin must join the drawn body at the right place, and nothing wrong may still show beside it. ` +
      "If not, call sbr_pose again. If it does, generate ONE image from the plate and end your turn.",
  };
}

/// The limbs of a pane AS DRAWN against their real lengths; nothing is saved.
function measure(run: Run, a: Record<string, any>, sid: string): unknown {
  const panes = getPanes(run.id, run.sb_rev);
  const at = paneArg(a, "pane", panes.length);
  const meta = panes[at].image ? getImageMeta(panes[at].image!) : null;
  if (!meta || !(meta.width > 0)) throw new Error(`pane ${at} has no image of its own to measure on`);
  const d = drawPose(poseArgs(a), meta.width, meta.height);
  clearSessionIdle(sid);
  const long = Object.entries(d.lengths).filter(([, v]) => v > 106).map(([k, v]) => `${k} ${v}%`);
  return {
    pane: at,
    measured: true,
    ...poseAnswer(d, meta),
    too_long: long,
    next: long.length
      ? "Drawn longer than it can be: check your marks and the height once, then file it with sbr_finding and give the right pose with sbr_pose({ ledger_id, … })."
      : "No limb is too long by these marks. Nothing was saved.",
  };
}

function poseAnswer(d: Drawn, size: { width: number; height: number }): Record<string, unknown> {
  return {
    problems: d.problems,
    /// How long each limb is marked, against its real length, in percent.
    lengths_pct: d.lengths,
    crop: d.crop,
    pane_size: [size.width, size.height],
    note: "RED is the character's own RIGHT, BLUE their LEFT, yellow where the face points. Grey is what will be covered.",
    _image_base64: d.canvas.png(),
    _image_mime: "image/png",
  };
}

// ── Files and commands ──────────────────────────────────────────────────────

/// The size the plate is painted at.
const PLATE_W = 1600;

function guideFiles(runId: string, ticketId: string): Record<"guide" | "put" | "area" | "moved" | "plate", string> {
  const at = `${workDir(runId)}/guides/${ticketId}`;
  return { guide: `${at}-guide.ppm`, put: `${at}-put.pgm`, area: `${at}-area.pgm`, moved: `${at}-moved.pgm`, plate: `${at}-plate.png` };
}

const ORDER = ["magick", "convert", "ffmpeg"] as const;

function pick(run: Run, all: Record<string, string>): string[] {
  return (run.converter ? [run.converter] : [...ORDER]).map((c) => all[c]);
}

/// The pane's crop enlarged, with the guide over what is wrong and the moved
/// thing at its new place. One plain command each.
export function plateCommands(run: Run, t: FixTicket, d: Drawn): string[] {
  const f = guideFiles(run.id, t.id);
  const { x, y, w, h } = d.crop;
  const PW = PLATE_W;
  const PH = Math.round((PW * t.height) / t.width / 2) * 2;
  const m = d.moved && t.pose?.move ? { dx: Math.round(t.pose.move.dx * t.width), dy: Math.round(t.pose.move.dy * t.height) } : null;
  const pad = m ? Math.max(Math.abs(m.dx), Math.abs(m.dy)) : 0;
  const im = (bin: string) =>
    `${bin} ( ${t.orig_path} -crop ${w}x${h}+${x}+${y} +repage -resize ${PW}x${PH}! ) ( ${f.guide} -resize ${PW}x${PH}! ) ( ${f.put} -resize ${PW}x${PH}! ) -composite ` +
    (m ? `( ${t.orig_path} -bordercolor gray50 -border ${pad} -crop ${w}x${h}+${x - m.dx + pad}+${y - m.dy + pad} +repage -resize ${PW}x${PH}! ) ( ${f.moved} -resize ${PW}x${PH}! ) -composite ` : "") +
    f.plate;
  const crop = `crop=${w}:${h}:${x}:${y},scale=${PW}:${PH}:flags=lanczos,format=gbrp`;
  const size = `scale=${PW}:${PH}`;
  const ff = m
    ? `ffmpeg -y -loglevel error -i ${t.orig_path} -i ${f.guide} -i ${f.put} -i ${f.moved} -filter_complex ` +
      `"[0:v]split[a0][b0];[a0]${crop}[c];[b0]pad=iw+${2 * pad}:ih+${2 * pad}:${pad}:${pad}:gray,crop=${w}:${h}:${x - m.dx + pad}:${y - m.dy + pad},scale=${PW}:${PH}:flags=lanczos,format=gbrp[s];` +
      `[1:v]${size},format=gbrp[g];[2:v]${size}:flags=neighbor,format=gbrp[m];[3:v]${size}:flags=neighbor,format=gbrp[n];[c][g][m]maskedmerge[p];[p][s][n]maskedmerge[o]" -map "[o]" -frames:v 1 ${f.plate}`
    : `ffmpeg -y -loglevel error -i ${t.orig_path} -i ${f.guide} -i ${f.put} -filter_complex ` +
      `"[0:v]${crop}[c];[1:v]${size},format=gbrp[g];[2:v]${size}:flags=neighbor,format=gbrp[m];[c][g][m]maskedmerge[o]" -map "[o]" -frames:v 1 ${f.plate}`;
  return pick(run, { magick: im("magick"), convert: im("convert"), ffmpeg: ff });
}

/// The painted plate back into the pane, through the area with a soft edge.
export function limbCommands(run: Run, t: FixTicket, edit: string, out: string): string[] {
  const f = guideFiles(run.id, t.id);
  const { x, y, w, h } = drawPose(t.pose!, t.width, t.height).crop;
  const soft = Math.max(1.5, Math.round((w / 300) * 10) / 10);
  const sheet = (inner: string) => `( -size ${t.width}x${t.height} xc:black ( ${inner} ) -geometry +${x}+${y} -composite )`;
  const im = (bin: string) => `${bin} ${t.orig_path} ${sheet(`${edit} -resize ${w}x${h}!`)} ${sheet(`${f.area} -resize ${w}x${h}! -blur 0x${soft}`)} -composite -quality 92 ${out}`;
  const ff =
    `ffmpeg -y -loglevel error -i ${t.orig_path} -i ${edit} -i ${f.area} -filter_complex ` +
    `"[0:v]format=gbrp,split[o][p];[p]crop=${w}:${h}:${x}:${y}[c];[1:v]scale=${w}:${h}:flags=lanczos,format=gbrp[e];[2:v]scale=${w}:${h},gblur=sigma=${soft},format=gbrp[m];` +
    `[c][e][m]maskedmerge[r];[o][r]overlay=${x}:${y}:format=gbrp" -frames:v 1 -q:v 2 ${out}`;
  return pick(run, { magick: im("magick"), convert: im("convert"), ffmpeg: ff });
}

// ── The body-part ticket ────────────────────────────────────────────────────

/// Most of the pane a marked body part may be and still be replaced alone.
const LIMB_AREA = 0.4;

const BODY = /\b(hands?|fingers?|fingertips?|fingernails?|nails?|digits?|thumbs?|palms?|wrists?|forearms?|arms?|elbows?|shoulders?|legs?|knees?|thighs?|shins?|foot|feet|ankles?|toes?|heads?|necks?|limbs?|knuckles?|grips?|gloves?)\b/i;

/// An anatomy ask that a mannequin can carry: a body part, small enough to be
/// painted alone (hair, seams and buckles are not).
export function isLimbAsk(a: Pick<FixAsk, "role" | "box" | "message">): boolean {
  return a.role === "anatomy" && BODY.test(a.message) && a.box[2] * a.box[3] <= LIMB_AREA && !/^\s*(SB-F\d+:\s*)?RESTAGE:/i.test(a.message);
}

export function limbBrief(run: Run, t: FixTicket): string {
  const saved = t.asks.map((x) => ({ id: x.ledger_id, p: storedPose(run.id, x.ledger_id) })).filter((x) => x.p && x.p.sha === t.orig_sha);
  return [
    `Fix ticket ${t.id} · pane ${t.pane} (${t.label}) · ${t.width}×${t.height} px · original ${t.orig_path}`,
    "BODY PART: only the wrong part is painted again, over a mannequin; all else keeps its own pixels:",
    ...t.asks.map((x) => `- ${x.ledger_id} · ${x.severity} · box [${x.box.map((v) => Math.round(v * 1000) / 1000).join(", ")}]: ${x.message}${x.fix ? ` FIX: ${x.fix}` : ""}`),
    ...(t.again ? [`The last image was REJECTED: ${t.again}`] : []),
    "",
    `1. LOOK at sbr_pane_image({ pane: ${t.pane} }) and at the character's reference sheet.`,
    ...(saved.length ? [`   The anatomy reviewer posed it; start from this: ${saved.map((x) => `${x.id}: ${JSON.stringify(x.p!.guide)}`).join(" · ")}`] : []),
    `2. sbr_pose({ ticket_id: "${t.id}", figures: [{ name, height, joints, depth, hands, parts }], cover, move? }):`,
    "   - points are [x, y] on the pane, 0,0 top left to 1,1 bottom right. height = the figure's STANDING height as a share of",
    "     the pane's height (more than 1 in a close shot): measure it on the head (1/7.5 of the height) or an upper arm (0.172).",
    "   - parts: ONLY what is wrong (r_hand, l_arm, …). Mark its joints where they SHOULD be, starting exactly on the drawn",
    "     shoulder or wrist it joins. depth says front or back for a limb that points toward or away from the viewer.",
    "   - hands: dir = where the fingers point, palm = where the palm looks, as [right, up, toward the viewer]; curl for thumb,",
    "     index, middle, ring, little from 0 to 1. A relaxed hand is about [0.25, 0.3, 0.35, 0.42, 0.5], each hand a little different.",
    "   - cover: tight outlines around the wrong part as it is drawn NOW. Do not cover anything that is right.",
    `   - A stretched arm reaches ${REACH.toFixed(2)} of the height from shoulder to palm. What it must touch is farther? No redraw can fix`,
    "     that: move the smaller thing within reach (move: { area, dx, dy }) and say so in the pose.",
    "3. Build the plate with the command it answers, look at it, and generate ONE image from the plate, with the reference sheet:",
    "   \"Finish this frame. The coloured mannequin parts are placeholders: paint the character's own body, costume and gloves exactly",
    "   over them, same outline and joint positions, joined seamlessly to the drawn body. Fill flat grey with the background around it.",
    "   Change nothing else.\" Then end your turn.",
    `4. Next turn: if ${fixesDir(run.id)}/ does not exist yet, run_command \`mkdir -p ${fixesDir(run.id)}\` once. Then sbr_fix_proposed({ ticket_id: "${t.id}", generated: "<the generated file's path>" })`,
    "   answers the command that puts it back into the pane; run it, LOOK at the result, and hand it in:",
    `   sbr_fix_proposed({ ticket_id: "${t.id}", path: "${fixPath(run.id, t.id)}" }).`,
  ].join("\n");
}

// ── What the arbiter compares ───────────────────────────────────────────────

export interface Check {
  key: string;
  ask: string;
}

/// The questions an accepted image must answer, for a ticket with a guide.
export function checksOf(t: FixTicket): Check[] {
  if (t.kind === "limb") {
    const hands = (t.pose?.figures ?? []).some((f) => f.parts.some((p) => p.endsWith("_hand")));
    return [
      ...(hands ? [{ key: "fingers", ask: "count the digits of every repainted hand: is each number possible (five, or fewer with the rest plainly hidden)?" }, { key: "thumbs", ask: "is each thumb on the side the mannequin has it (red = the character's right)?" }] : []),
      { key: "limbs", ask: "do the repainted limbs follow the mannequin: same joints, same lengths?" },
      { key: "joined", ask: "is the part joined to the body with no seam, and is everything else as it was?" },
    ];
  }
  if (!t.mock) return [];
  if (!t.whole) {
    return [{ key: "boxes", ask: "inside the repainted boxes: is every object of the mock on the same side, in the same order, as large as there, and in front of the same things?" }];
  }
  return [
    { key: "sides", ask: "is every named object of the mock that the drawing shows on the same side of the frame and in the same left-to-right order?" },
    { key: "depth", ask: "is what stands in front of what, and how large it is in the frame, as in the mock?" },
    { key: "set", ask: "does the drawing add no large object or opening that the mock does not have?" },
  ];
}

/// The guide of a ticket as a picture, or null when it has none.
export function guidePicture(run: Run, t: FixTicket): { base64: string; note: string; left_to_right?: MockObject[] } | null {
  if (t.kind === "limb") {
    if (!t.pose) return null;
    const d = drawPose(t.pose, t.width, t.height);
    const { x, y, w, h } = d.crop;
    return { base64: d.canvas.png(), note: `EXPECTED: the mannequin this image was painted from. It shows the pane's pixels ${x},${y} to ${x + w},${y + h}, enlarged. RED is the character's own RIGHT, BLUE their LEFT.` };
  }
  if (!t.mock || !paneCamera(run, t.pane)) return null;
  const m = setMockOf(run, t.pane, Number(run.env_rev) || 0);
  return { base64: m.canvas.png(), note: `EXPECTED: ${MOCK_NOTE}`, left_to_right: m.objects };
}

// ── Registry ────────────────────────────────────────────────────────────────

export const GUIDE_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_set_mock: toolSetMock,
  sbr_pose: toolPose,
};

const POINT = { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 };
const VEC = (description: string) => ({ type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description });
const HAND = {
  type: "object",
  properties: {
    dir: VEC("Where the fingers point: [right, up, toward the viewer]."),
    palm: VEC("Where the palm looks: [right, up, toward the viewer]."),
    curl: { type: "array", items: { type: "number" }, minItems: 5, maxItems: 5, description: "Thumb, index, middle, ring, little: 0 straight to 1 a fist." },
    spread: { type: "number", description: "How far the fingers are apart, 0 to 1 (default 0.25)." },
  },
  required: ["dir", "palm"],
  additionalProperties: false,
};
const joints = (item: unknown) => ({ type: "object", properties: Object.fromEntries(JOINTS.map((j) => [j, item])), additionalProperties: false });

export const GUIDE_TOOL_SCHEMAS = [
  {
    name: "sbr_set_mock",
    description:
      "See what a pane's camera sees in the SET PLAN, as an image: walls, doors and items as labelled blocks, characters as standing " +
      "stand-ins, with the visible things listed from left to right. Compare it with the drawing before you file or decide anything about " +
      "the set, a camera or where somebody stands, and say which of the two is wrong. camera and positions try out a correction; nothing " +
      "is saved. Reads only; it never makes a session part of a run.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run's own session)." },
        pane: { type: "integer", minimum: 0, description: "Pane index, 0-based." },
        env_rev: { type: "integer", minimum: 1, description: "Environment revision (default: the one in force; for the environment builder its draft)." },
        camera: { type: "object", properties: Object.fromEntries(CAMERA_FIELDS.map((f) => [f, { type: "number" }])), additionalProperties: false, description: "Try this camera; what you leave out keeps the plan's value." },
        positions: {
          type: "object",
          description: "Try these positions: character id → { x, y, facingDeg }.",
          additionalProperties: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, facingDeg: { type: "number" } }, additionalProperties: false },
        },
      },
      required: ["pane"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_pose",
    description:
      "Show how a body part SHOULD look: mark its joints on the pane and get a mannequin with real limb lengths back as an image, with what " +
      "makes the pose impossible. The anatomy reviewer calls it with the ledger_id of its finding (the fix is then painted from it); the fix " +
      "desk with the ticket_id of a body-part ticket, and gets the command that builds the plate to paint on. Points are [x, y] on the pane, " +
      "0,0 the top left and 1,1 the bottom right. The anatomy reviewer can also measure limbs as drawn: pane instead of ledger_id.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Fix desk: the body-part ticket." },
        ledger_id: { type: "string", description: "Anatomy reviewer: the finding the pose belongs to." },
        pane: { type: "integer", minimum: 0, description: "Anatomy reviewer, without ledger_id: measure this pane's limbs with the joints AS DRAWN. Nothing is saved." },
        figures: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Who it is, when there is more than one." },
              height: { type: "number", description: "Standing height as a share of the pane's height." },
              joints: { ...joints(POINT), description: "Where each joint should be; it may lie outside the frame." },
              depth: { ...joints({ type: "string", enum: ["front", "back", "flat"] }), description: "For a foreshortened limb: which way it goes from the joint before it." },
              hands: { type: "object", properties: { r: HAND, l: HAND }, additionalProperties: false },
              face: VEC("Where the face points, when the head is painted."),
              parts: { type: "array", items: { type: "string", enum: [...PARTS] }, minItems: 1, description: "ONLY what is wrong and painted again. r and l are the character's own right and left." },
            },
            required: ["height", "joints", "parts"],
            additionalProperties: false,
          },
        },
        cover: { type: "array", items: { type: "array", items: POINT, minItems: 3 }, description: "Tight outlines around the wrong part as it is drawn now." },
        move: {
          type: "object",
          properties: { area: { type: "array", items: POINT, minItems: 3 }, dx: { type: "number" }, dy: { type: "number" } },
          required: ["area", "dx", "dy"],
          additionalProperties: false,
          description: "A small thing that is out of reach, moved by dx, dy.",
        },
      },
      required: ["figures"],
      additionalProperties: false,
    },
  },
];
