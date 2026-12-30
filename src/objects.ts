// OBJECT SHEETS (1.24.0; docs/WRITER.md, Object Sheets). Every object of the
// story that is seen again has ONE picture of what it looks like. It is assigned
// to the object, the artist and the fix desk paint every pane from it, and the
// `objects` reviewer, one of the core reviewers, files whatever deviates from it.
//
//   objects/<run>    ObjectsDoc: the objects, their sheets, what needs none
//   run.object_job   the sheets being made: list → draw → check
//
//   list   a curator (role `objects`) names the objects: things of one design
//          are ONE object, with the pane that shows it best
//   draw   a painter makes one sheet each: the object alone, from four sides
//   check  the curator, who painted none of them, accepts or rejects each
//
// It runs before the first pane is drawn, else before a fix round paints, for
// what has no sheet yet. When sheets were made for drawings that exist, the
// objects reviewer looks at every pane they are in (flow.ts, stage `objects`),
// so what deviates goes into the same fix round.

import { atPane } from "./setMock";
import { workReview } from "./rounds";
import { fixModelOf } from "./fixdesk";
import { cameraBasis, frameOf, proj } from "./geometry/camera";
import { segHit } from "./geometry/plan";
import { orchestrateCreateSession, orchestrateSend, orchestrateTerminate, readFileBase64 } from "./host";
import { contentId, imageSize } from "./image";
import { LOCK_MS, runLocked } from "./lock";
import { AUTONOMOUS_LINE, convertCommands, convertFallback, coverLines } from "./prompt";
import { workDir } from "./runs";
import { callerOf } from "./sessionTools";
import { storyLines } from "./story";
import { appendActivity, clearSessionIdle, clip, getDoc, getEnv, getImageMeta, getPanes, getSessionIndex, getShotPlan, nowIso, putDoc, putImage, putRun, putSessionIndex, readImage, requireRun } from "./store";
import { type EnvModel, type Run, LIMITS, drawingModel, isAutonomous, isLive } from "./types";
import { argsOf, isObj, onlyKeys, optString, reqString, str } from "./validate";
import { errMsg } from "./verdict";
import { beginDrawing } from "./writeTools";

const OBJECTS = "objects";
export const OBJECT_LIMITS = {
  /// Objects of a run, items and panes one may name, characters of its looks.
  objects: 80,
  items: 40,
  panes: 200,
  looks: 600,
  /// Sheets painted for one object before it goes without.
  tries: 3,
  /// Turn ends without a result before a session is replaced, and sessions a
  /// stage gets.
  ends: 4,
  sessions: 2,
  /// Sheets one brief names.
  brief: 8,
  /// States of the set one brief names.
  states: 10,
  /// Share of the frame's height from which an object counts as seen.
  seen: 0.05,
} as const;

export interface ObjectVersion {
  v: number;
  sha: string;
  path: string;
  at: string;
  /// Why it was rejected; "" while it is not.
  why: string;
}

export interface ObjectSheet {
  id: string;
  name: string;
  /// Items of the set plan that are this object, or copies of its design.
  items: string[];
  /// Panes it is in that the set plan does not know of (a thing in a hand).
  panes: number[];
  looks: string;
  /// The pane that shows it best, which the sheet is painted from.
  best: number | null;
  status: "wanted" | "drawn" | "approved" | "failed";
  /// The sheet it has now.
  sha: string | null;
  path: string | null;
  tries: number;
  versions: ObjectVersion[];
  at: string;
}

interface ObjectsDoc {
  rows: ObjectSheet[];
  /// Items that need no sheet (openings, plain walls and floors).
  skipped: string[];
  /// Accepted since the objects reviewer last looked at every pane they are in.
  fresh: string[];
}

export interface ObjectJob {
  stage: "list" | "draw" | "check";
  curator: string | null;
  painter: string | null;
  /// The object being painted.
  current: string | null;
  /// Turn ends without a result in this stage (or on this object), and the
  /// sessions it had.
  ends: number;
  sessions: number;
  /// Nothing is drawn yet: the artist starts when the job is done.
  first: boolean;
  at: string;
}

export function objectsDoc(runId: string): ObjectsDoc {
  const v = getDoc(OBJECTS, runId);
  return v && Array.isArray(v.rows) ? (v as ObjectsDoc) : { rows: [], skipped: [], fresh: [] };
}

function putObjects(runId: string, doc: ObjectsDoc): void {
  putDoc(OBJECTS, runId, doc);
}

function envOf(run: Run): EnvModel | null {
  return Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null;
}

// ── Where an object is seen ─────────────────────────────────────────────────

/// Items a pane's camera has in view, with the share of the frame's height each
/// takes, the largest first. By their middles and the walls between: the block
/// picture (setMock.ts) is exact, and far too slow for every pane of a run.
export function itemsInView(env: EnvModel | null, pane: number): { id: string; size: number }[] {
  const cam = env?.cameras[String(pane)];
  if (!env || !cam) return [];
  const basis = cameraBasis(cam);
  const frame = frameOf(cam);
  const focal = frame.W / 2 / Math.tan(frame.fov / 2);
  const out: { id: string; size: number }[] = [];
  for (const it of env.items) {
    const at = atPane(it.positionsByPane, pane) ?? it;
    const [x, y, z] = proj(basis, frame.W, frame.H, frame.fov, [at.x, -at.y, it.h / 2]);
    const reach = Math.max(it.w, it.d, it.h) / 2;
    if (!(z > 0.2)) continue;
    const half = (focal * reach) / z;
    if (x + half < 0 || x - half > frame.W || y + half < 0 || y - half > frame.H || half * 2 < OBJECT_LIMITS.seen) continue;
    // Short of its middle: a thing on a wall is not hidden by that wall.
    const d = Math.hypot(at.x - cam.x, at.y - cam.y);
    const t = d > 0 ? Math.max(0, d - reach - 0.15) / d : 0;
    if (segHit([cam.x, cam.y], [cam.x + (at.x - cam.x) * t, cam.y + (at.y - cam.y) * t], env.walls)) continue;
    out.push({ id: it.id, size: half * 2 });
  }
  return out.sort((a, b) => b.size - a.size);
}

/// The objects with an accepted sheet that a pane shows, the largest first.
export function objectsIn(run: Run, pane: number, env = envOf(run), rows = objectsDoc(run.id).rows): ObjectSheet[] {
  const ready = rows.filter((r) => r.status === "approved" && r.path);
  if (!ready.length) return [];
  const view = itemsInView(env, pane);
  const sizeOf = (r: ObjectSheet) => Math.max(r.panes.includes(pane) ? 1 : 0, ...view.filter((v) => r.items.includes(v.id)).map((v) => v.size));
  return ready.map((r) => ({ r, size: sizeOf(r) })).filter((x) => x.size > 0).sort((a, b) => b.size - a.size).map((x) => x.r);
}

/// What the set plan says of the moment: which screens show what, what is open,
/// lit or worn. Not the rows that hold for their own pane only elsewhere, nor
/// lists of numbers.
export function statesAt(env: EnvModel | null, pane: number): string[] {
  const out: string[] = [];
  for (const s of env?.setStates ?? []) {
    const own = /no carry-?over|only to named pane/i.test(`${s.motivatedBy ?? ""} ${s.label}`);
    const v = own ? s.valuesByPane[String(pane)] : atPane(s.valuesByPane, pane);
    if (!v || !/[a-z]{3}/i.test(v)) continue;
    out.push(`${s.label}: ${clip(v, 180)}`);
    if (out.length >= OBJECT_LIMITS.states) break;
  }
  return out;
}

/// The sheets once showed one moment of the story to every pane: the console's
/// had the palm prompt on, and it came on in panes long before it is asked for.
function momentLines(env: EnvModel | null, pane: number): string[] {
  const states = statesAt(env, pane);
  return [
    "  THE SHEET SHOWS THE OBJECT, NOT THE MOMENT. What a screen shows, which lights burn, what is open, shut, empty or worn is never taken from the sheet, but from",
    `  the shot row${states.length ? " and from the state of the set in THIS pane (what is not in view does not count):" : "."}`,
    ...states.map((s) => `  - ${s}`),
  ];
}

/// What a brief that paints a pane says of them.
export function objectLines(run: Run, pane: number): string[] {
  const rows = objectsIn(run, pane);
  if (!rows.length) return [];
  const shown = rows.slice(0, OBJECT_LIMITS.brief);
  return [
    "OBJECT SHEETS. Each of these objects has ONE look, the same in every pane. LOOK at each file, and give it to your image tool as a reference:",
    ...shown.map((r) => `- ${r.name}: ${r.path}: ${r.looks}`),
    ...(rows.length > shown.length ? [`- smaller in this pane: ${rows.slice(shown.length).map((r) => `${r.name} (${r.path})`).join(", ")}`] : []),
    "  Same shape, parts, NUMBER of parts, material and markings as on the sheet, seen from this pane's camera and in its light. Do not redesign, simplify or decorate one.",
    "  Where the old drawing or another pane shows it differently, the sheet is right. Damage the shot names is drawn on that same object.",
    ...momentLines(envOf(run), pane),
  ];
}

/// Every story decision of the run: a sheet that contradicts one spoils every pane.
function decisions(run: Run): string[] {
  return storyLines(run, paneLabels(run).map((_, i) => i), 40);
}

/// Was the object of a finding corrected or given another sheet since `then`?
/// What was measured against the old one says nothing any more (room.ts).
export function sheetChangedSince(run: Run, message: string, then: string | null): boolean {
  const text = message.replace(/^\s*(SB-F\d+:\s*)+/, "").toUpperCase();
  const r = objectsDoc(run.id).rows.filter((x) => new RegExp(`^${x.id.toUpperCase()}(?![A-Z0-9_-])`).test(text))[0];
  return !!r && !!then && r.at > then;
}

/// The file of an accepted sheet, for the example of a finding.
export function isObjectSheet(runId: string, path: string): boolean {
  return objectsDoc(runId).rows.some((r) => r.path === path);
}

// ── What there is to do ─────────────────────────────────────────────────────

/// Items of the set plan nobody has looked at yet.
function unlisted(run: Run, doc: ObjectsDoc): EnvModel["items"] {
  const known = new Set([...doc.skipped, ...doc.rows.flatMap((r) => r.items)]);
  return (envOf(run)?.items ?? []).filter((i) => !known.has(i.id));
}

function stageOf(run: Run, doc: ObjectsDoc): ObjectJob["stage"] | null {
  if (doc.rows.some((r) => r.status === "drawn")) return "check";
  if (doc.rows.some((r) => r.status === "wanted")) return "draw";
  return unlisted(run, doc).length && doc.rows.length < OBJECT_LIMITS.objects ? "list" : null;
}

function enabled(run: Run): boolean {
  return isAutonomous(run) && run.settings.roles.includes("objects") && Number(run.env_rev) > 0 && !!fixModelOf(run);
}

/// Are sheets being made? Starts that when something has none. `first`: nothing
/// is drawn yet.
export function objectsBusy(run: Run, first = false): boolean {
  if (run.object_job) return true;
  if (!enabled(run)) return false;
  // Once a round: what could not be made is tried again in the next.
  const round = first ? "first" : (workReview(run)?.id ?? "");
  if (!round || run.object_round === round) return false;
  const doc = objectsDoc(run.id);
  // The last sheet that failed gets another chance with the round.
  for (const r of doc.rows) if (r.status === "failed") Object.assign(r, { status: "wanted", tries: 0 });
  const stage = stageOf(run, doc);
  run.object_round = round;
  if (!stage) {
    putRun(run);
    return false;
  }
  putObjects(run.id, doc);
  run.object_job = { stage, curator: null, painter: null, current: null, ends: 0, sessions: 0, first, at: nowIso() };
  putRun(run);
  appendActivity(run.id, "Object sheets: one reference picture is made for every object that is seen again, before anything is painted", "info");
  go(run);
  return !!run.object_job;
}

/// Panes of the sheets accepted since the objects reviewer last looked at all
/// of them; asked once.
export function takeFreshPanes(run: Run): number[] {
  const doc = objectsDoc(run.id);
  if (!doc.fresh.length) return [];
  const rows = doc.rows.filter((r) => doc.fresh.includes(r.id));
  const env = envOf(run);
  const panes = getPanes(run.id, run.sb_rev).map((_, i) => i).filter((i) => objectsIn(run, i, env, rows).length);
  putObjects(run.id, { ...doc, fresh: [] });
  return panes;
}

// ── The job ─────────────────────────────────────────────────────────────────

function session(run: Run, role: "objects" | "object_artist"): string {
  const paints = role === "object_artist";
  const model = paints ? fixModelOf(run)! : (run.settings.models.objects ?? drawingModel(run) ?? run.model);
  const sid = orchestrateCreateSession({
    folder_id: run.folder_id,
    name: clip(`Storyboard ${paints ? "object artist" : "objects"}: ${run.title}`, 200),
    model,
    system_prompt: (paints
      ? [
          `You are the OBJECT ARTIST of Peckboard storyboarding run ${run.id} (${run.title}). You paint reference sheets: one picture per object`,
          "that says what it looks like, for whoever draws it in a pane. One object per message, one image per turn. You draw no panes and review nothing.",
          ...coverLines(model),
          "  For a sheet: refused twice, hand THAT in with sbr_object_image({ object_id, refused }).",
          AUTONOMOUS_LINE,
        ]
      : [
          `You are the OBJECT CURATOR of Peckboard storyboarding run ${run.id} (${run.title}). You decide which objects of the story get a`,
          "reference sheet, say what each looks like, and accept or reject the sheets an artist paints. You paint nothing and file no findings.",
          "You look at panes with sbr_pane_image and at sheets with sbr_object, never with a file tool.",
          AUTONOMOUS_LINE,
        ]
    ).join("\n"),
  });
  putSessionIndex(sid, { run_id: run.id, review_id: null, role, progress_seq: 0 });
  return sid;
}

function listText(run: Run, doc: ObjectsDoc): string {
  const env = envOf(run)!;
  const labels = paneLabels(run);
  const seen = new Map<string, { pane: number; size: number }[]>();
  labels.forEach((_, pane) => {
    for (const v of itemsInView(env, pane)) seen.set(v.id, [...(seen.get(v.id) ?? []), { pane, size: v.size }]);
  });
  const drawn = getPanes(run.id, run.sb_rev).some((p) => p.image);
  const line = (i: EnvModel["items"][number]) => {
    const at = (seen.get(i.id) ?? []).sort((a, b) => b.size - a.size);
    return `- ${i.id} · ${i.name} · ${i.w}×${i.d}×${i.h} m (w×d×h) · room ${i.room} · ${at.length ? `in view of ${at.length} pane${at.length === 1 ? "" : "s"}, largest first: ${at.slice(0, 6).map((x) => x.pane).join(", ")}` : "in view of no pane"}`;
  };
  return [
    `Storyboarding run ${run.id}: name the OBJECTS of this story. The same object must look the same in every pane, so each gets one reference picture.`,
    "Items of the set plan nobody has looked at yet:",
    ...unlisted(run, doc).map(line),
    ...(doc.rows.length ? ["Objects there are already (an item that is one more copy of such a design goes to it: give its id with the new items):", ...doc.rows.map((r) => `- ${r.id} · ${r.name} · items ${r.items.join(", ") || "none"}`)] : []),
    ...(run.references.length ? [`References of the run, which count before any drawing: ${run.references.join(", ")}`] : []),
    `Manuscript: ${run.manuscript}`,
    ...decisions(run),
    "What the story decisions, the set plan and the references say (a sliding door, eight posts) goes before what a drawing shows: drawings may be wrong.",
    "",
    ...(drawn
      ? ["1. LOOK at each object with sbr_pane_image({ pane }) in the panes that show it largest, and choose the pane that has it RIGHT: as the story and the references say, whole, and as most panes show it."]
      : ["1. Nothing is drawn yet: take the look from the references, the manuscript and the set plan, and decide what they leave open, once for the whole story."]),
    "2. sbr_object_set({ objects: [{ id, name, items, looks, best_pane?, panes? }], not_needed: [item ids] }), in as many calls as you need:",
    "   - Things of ONE DESIGN are one object: twelve lockers are one object with twelve items, a rail in four pieces is one object with four.",
    `   - looks: what makes it THIS object, in at most ${OBJECT_LIMITS.looks} characters: shape, parts and HOW MANY of each, material, tone or colour, markings, wear.`,
    "     The object AT REST: screens in their idle picture, doors shut, lights as they are most of the time. What changes in the story (a prompt on a",
    "     screen, an alarm, an open door) is named in looks as a state with its panes (\"hand prompt on the centre screen from pane 91\"), not as part of it.",
    "   - Things that are carried or worn on and off and seen again (a tool, a mug, a helmet) are objects too: items [], and panes lists where they are.",
    "   - not_needed: what has no design of its own: openings, a view into space, plain walls and floors, loose dust.",
    "3. When every item above is in one or the other, end your turn.",
  ].join("\n");
}

function paneLabels(run: Run): string[] {
  const panes = getPanes(run.id, run.sb_rev);
  if (panes.length) return panes.map((p) => p.label);
  return (getShotPlan(run.id, Number(run.shot_plan_rev) || 0) ?? []).map((p) => p.id);
}

function sheetPath(run: Run, r: ObjectSheet): string {
  return `${workDir(run.id)}/objects/${r.id}-v${r.versions.length + 1}.jpg`;
}

function handIn(run: Run, r: ObjectSheet): string[] {
  const out = sheetPath(run, r);
  const [cmd, ...others] = convertCommands(run, "<generated>", out);
  return [
    `run_command \`mkdir -p ${workDir(run.id)}/objects\` once if that folder does not exist. Convert the image, <generated> = the file name your image tool reported:`,
    `\`${cmd}\``,
    ...(others.length ? [convertFallback(others)] : []),
    `LOOK at it, then sbr_object_image({ object_id: "${r.id}", path: "${out}" }) and end your turn.`,
  ];
}

/// The why of a sheet that was in use until its description was corrected.
const CORRECTED = "Its description was corrected: ";

/// The newest such sheet: panes were painted from it, so its design goes on.
function correctedSheet(r: ObjectSheet): ObjectSheet["versions"][number] | null {
  return [...r.versions].reverse().find((v) => v.why.startsWith(CORRECTED)) ?? null;
}

function drawText(run: Run, r: ObjectSheet): string {
  const env = envOf(run);
  const item = env?.items.find((i) => r.items.includes(i.id));
  const panes = getPanes(run.id, run.sb_rev);
  const base = correctedSheet(r);
  const past = r.versions.filter((v) => v.why && !v.why.startsWith(CORRECTED));
  const best = r.best !== null ? panes[r.best] : null;
  return [
    `Storyboarding run ${run.id}: the reference sheet of ${r.id}: ${r.name}.`,
    `What it looks like: ${r.looks}`,
    ...(item ? [`Its real size: ${item.w} m wide, ${item.d} m deep, ${item.h} m high. The proportions on the sheet are these.`] : []),
    ...(best?.image_path ? [`Pane ${r.best} (${best.label}) has it right: ${best.image_path}. LOOK at it (sbr_pane_image({ pane: ${r.best} })) and take the design from there; what it hides you complete, plainly.`] : []),
    ...(run.references.length ? [`References of the run: ${run.references.join(", ")}`] : []),
    ...decisions(run),
    ...(base ? [`This CORRECTS a sheet that panes were painted from: ${base.path}. LOOK at it (sbr_object({ id: "${r.id}", version: ${base.v} })) and give it to the image tool. The correction: ${base.why.slice(CORRECTED.length)} Change that and nothing else: every other part, number, light, material and marking stays as on that sheet, also where the pane differs. If the description or the correction names an earlier sheet as the design, take that one instead.`] : []),
    ...(past.length ? ["Sheets before this one were rejected; none of it may come back:", ...past.map((v) => `- ${v.why}`)] : []),
    "",
    "Generate ONE image and end your turn:",
    "\"A design reference sheet of one object, alone on a plain light grey background: large, in three-quarter view, and beside it the SAME object from the",
    "front, from the side and from behind, smaller, all in the same proportions. Every part, the number of parts, the material and the markings are clear.",
    `No people, no hands, no room, no other objects, no text, no labels, no arrows.${best ? " The drawing style, the line and the tones of the pane." : " The style of the storyboard: clean line art with greyscale shading, unless the references ask for colour."}\"`,
    "The object is shown at rest: a screen has its idle picture, no prompt, alarm or message; a state its description gives to certain panes is left out.",
    "Next turn:",
    ...handIn(run, r),
  ].join("\n");
}

function checkText(run: Run, rows: ObjectSheet[]): string {
  return [
    `Storyboarding run ${run.id}: ${rows.length} object sheet${rows.length === 1 ? " is" : "s are"} painted: ${rows.map((r) => `${r.id} (${r.name}${r.best !== null && getPanes(run.id, run.sb_rev)[r.best] ? `, pane ${r.best}` : ""})`).join("; ")}.`,
    "From now on every pane is painted from these and judged by them, so a wrong one spoils them all. For each:",
    "1. LOOK at sbr_object({ id }), and at the pane named with it (sbr_pane_image({ pane })).",
    ...decisions(run),
    "   COUNT the parts in every view of the sheet, against its description, the set plan and the decisions: a wrong number spreads into every pane.",
    "   Is the description itself wrong? Correct it: sbr_object_set({ objects: [{ id, name, looks }], why }), and the sheet is painted again.",
    "2. Is it that very object: shape, parts and their number, proportions, material, markings? Are its views of ONE object that agree with each other? Is there nothing else in the picture?",
    "   Does it show the object AT REST? A sheet with a prompt, an alarm or another passing state on it brings that state into every pane: reject it.",
    ...rows.flatMap((r) => {
      const base = correctedSheet(r);
      return base ? [`   ${r.id} was CORRECTED: compare it with sbr_object({ id: "${r.id}", version: ${base.v} }), or the earlier sheet its description names. Only this may differ: ${base.why.slice(CORRECTED.length)} Another design is a reason to reject: panes were painted from the old one.`] : [];
    }),
    "3. sbr_object_set({ object_id, accept: true, why }), or accept: false with why saying exactly what is wrong: it is painted again.",
    "A small thing the story never shows is no reason to reject. When you are through, end your turn.",
  ].join("\n");
}

/// Send the session of the stage what it has to do, in a fresh session when it
/// has none (or `fresh`). When none can be had the stage is given up.
function go(run: Run, fresh = false, nudge = ""): void {
  const job = run.object_job!;
  const doc = objectsDoc(run.id);
  const paints = job.stage === "draw";
  if (paints && !doc.rows.some((r) => r.id === job.current && r.status === "wanted")) {
    job.current = doc.rows.find((r) => r.status === "wanted")?.id ?? null;
    job.ends = 0;
  }
  const row = doc.rows.find((r) => r.id === job.current);
  const text = `${paints ? drawText(run, row!) : job.stage === "list" ? listText(run, doc) : checkText(run, doc.rows.filter((r) => r.status === "drawn"))}\n${AUTONOMOUS_LINE}`;
  const key = paints ? "painter" : "curator";
  run.now = clip(paints ? `Object sheet: ${row!.name}` : job.stage === "list" ? "Object sheets: the objects are being named" : "Object sheets: the new sheets are being checked", LIMITS.activityLine);
  while (job.sessions < OBJECT_LIMITS.sessions || (job[key] && !fresh)) {
    const known = fresh ? null : job[key];
    try {
      if (known) {
        orchestrateSend(known, nudge || text);
      } else {
        const old = job[key];
        job.sessions++;
        const sid = session(run, paints ? "object_artist" : "objects");
        job[key] = sid;
        orchestrateSend(sid, text);
        if (old) stop(old);
      }
      run.updated_at = nowIso();
      putRun(run);
      return;
    } catch (e) {
      appendActivity(run.id, clip(`Object sheets: a session could not be reached: ${errMsg(e)}`, LIMITS.activityLine), "failed");
      fresh = true;
      job.ends = 0;
    }
  }
  giveUp(run, "no session could be kept running for it");
}

function stop(sid: string): void {
  try {
    orchestrateTerminate(sid);
  } catch (_e) {
    // already stopped
  }
}

/// A stage nobody could finish: what is not accepted goes without a sheet.
function giveUp(run: Run, why: string): void {
  const doc = objectsDoc(run.id);
  let n = 0;
  for (const r of doc.rows) {
    if (r.status !== "wanted" && r.status !== "drawn") continue;
    r.status = "failed";
    n++;
  }
  putObjects(run.id, doc);
  appendActivity(run.id, clip(`Object sheets: ${why}${n ? `; ${n} object${n === 1 ? " goes" : "s go"} without a sheet in this round` : ""}`, LIMITS.activityLine), "failed");
  finish(run);
}

function finish(run: Run): void {
  const job = run.object_job!;
  const doc = objectsDoc(run.id);
  run.object_job = null;
  run.updated_at = nowIso();
  putRun(run);
  for (const sid of [job.curator, job.painter]) if (sid) stop(sid);
  const by = (s: ObjectSheet["status"]) => doc.rows.filter((r) => r.status === s).length;
  appendActivity(run.id, `Object sheets: ${by("approved")} object${by("approved") === 1 ? " has" : "s have"} a sheet${by("failed") ? `, ${by("failed")} could not get one` : ""}`, "info");
  if (!job.first) return;
  // Every pane is drawn from them: there is nothing to look through again.
  putObjects(run.id, { ...objectsDoc(run.id), fresh: [] });
  beginDrawing(run);
}

/// The next stage, once this one has nothing left.
function next(run: Run): void {
  const job = run.object_job!;
  const doc = objectsDoc(run.id);
  // Rejected ones are painted again before the curator looks at the rest.
  const stage: ObjectJob["stage"] | null = doc.rows.some((r) => r.status === "wanted") ? "draw" : doc.rows.some((r) => r.status === "drawn") ? "check" : null;
  if (!stage) return finish(run);
  if (stage !== job.stage) Object.assign(job, { stage, ends: 0, sessions: 0, current: null });
  go(run);
}

/// The turn of one of the job's sessions ended (watchdog.ts). The painter's
/// first turn on an object ends with the image by design.
export function objectsEnded(run: Run, sid: string): Record<string, unknown> | null {
  const job = run.object_job;
  if (!job || !isLive(run) || sid !== (job.stage === "draw" ? job.painter : job.curator)) return null;
  const doc = objectsDoc(run.id);
  const row = doc.rows.find((r) => r.id === job.current);
  const open = job.stage === "list" ? unlisted(run, doc).length : job.stage === "draw" ? (row?.status === "wanted" ? 1 : 0) : doc.rows.filter((r) => r.status === "drawn").length;
  if (!open) {
    next(run);
    return { ok: true, objects: run.object_job?.stage ?? "done" };
  }
  const entry = getSessionIndex(sid);
  const seq = Number(entry?.progress_seq) || 0;
  const moved = !!entry && seq !== (Number(entry.seq_at_last_end) || 0);
  if (entry) putSessionIndex(sid, { ...entry, seq_at_last_end: seq });
  job.ends = moved ? 1 : job.ends + 1;
  if (job.ends < OBJECT_LIMITS.ends) {
    const what =
      job.stage === "draw"
        ? `the sheet of ${row!.id} (${row!.name}) is not handed in yet. If you generated its image: ${handIn(run, row!).join("\n")}\nIf not, generate it now and end your turn.`
        : job.stage === "list"
          ? `these items are in no object and not in not_needed yet: ${unlisted(run, doc).map((i) => i.id).join(", ")}. sbr_object_set takes them; then end your turn.`
          : `these sheets still wait for your word: ${doc.rows.filter((r) => r.status === "drawn").map((r) => r.id).join(", ")}. LOOK at each with sbr_object({ id }), then sbr_object_set({ object_id, accept, why }).`;
    go(run, false, `Storyboarding run ${run.id}: ${what} ${AUTONOMOUS_LINE}`);
    return { ok: true, nudged: true };
  }
  if (job.sessions < OBJECT_LIMITS.sessions) {
    job.ends = 0;
    go(run, true);
    return { ok: true, replaced: true };
  }
  if (job.stage === "draw" && row) {
    // One object nobody can paint does not cost the others theirs.
    row.status = "failed";
    putObjects(run.id, doc);
    Object.assign(job, { ends: 0, sessions: 0, current: null, painter: null });
    stop(sid);
    next(run);
    return { ok: true, given_up: row.id };
  }
  if (job.stage === "list") putObjects(run.id, { ...doc, skipped: [...doc.skipped, ...unlisted(run, doc).map((i) => i.id)] });
  if (job.stage === "list" && doc.rows.some((r) => r.status === "wanted")) next(run);
  else giveUp(run, job.stage === "list" ? "nobody named the objects" : "nobody checked the sheets");
  return { ok: true, given_up: true };
}

/// The sessions the run waits for (autopilot.ts `awaited`).
export function objectSessions(run: Run): (string | null)[] {
  const job = run.object_job;
  return job ? [job.stage === "draw" ? job.painter : job.curator] : [];
}

// ── What the reviewer gets ──────────────────────────────────────────────────

export function objectsBrief(run: Run, scope: number[]): Record<string, unknown> {
  const env = envOf(run);
  const rows = objectsDoc(run.id).rows;
  const by = scope.map((pane) => ({ pane, objects: objectsIn(run, pane, env, rows).map((r) => r.id) }));
  const used = new Set(by.flatMap((b) => b.objects));
  return {
    object_sheets: rows.filter((r) => used.has(r.id)).map((r) => ({ id: r.id, name: r.name, looks: r.looks, sheet: r.path })),
    objects_in_pane: by.filter((b) => b.objects.length),
    states_of_the_set: (env?.setStates ?? []).filter((s) => Object.values(s.valuesByPane).some((v) => /[a-z]{3}/i.test(v)) && !/no carry-?over|only to named pane/i.test(`${s.motivatedBy ?? ""} ${s.label}`)).map((s) => ({ state: s.label, from_pane: Object.fromEntries(Object.entries(s.valuesByPane).map(([k, v]) => [k, clip(v, 180)])) })),
    ...(decisions(run).length ? { decisions_on_objects: decisions(run) } : {}),
    objects_note: rows.some((r) => r.status === "approved") ? "By the set plan; the drawing may show more or fewer." : "No object has a sheet yet: compare the panes with each other.",
  };
}

// ── The tools ───────────────────────────────────────────────────────────────

function idOf(v: unknown, where: string): string {
  const s = str(v);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(s)) throw new Error(`${where} must be an id of letters, digits, - and _ (at most 40)`);
  return s;
}

function rowView(r: ObjectSheet): Record<string, unknown> {
  return { id: r.id, name: r.name, items: r.items, looks: r.looks, best_pane: r.best, panes: r.panes, status: r.status, sheet: r.path, version: r.versions.length };
}

export function toolObject(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "id", "version"]);
  const { sid, entry } = callerOf(context);
  const named = optString(a, "run_id", 80);
  if (entry && named && named !== entry.run_id) throw new Error(`this session belongs to run ${entry.run_id}, not to ${named}`);
  if (entry?.role === "cold_read") throw new Error("the cold reader judges the boards only");
  const run = requireRun(entry?.run_id ?? reqString(a, "run_id", 80));
  const rows = objectsDoc(run.id).rows;
  const id = optString(a, "id", 40);
  if (!id) return { objects: rows.map(rowView), next: rows.length ? "sbr_object({ id }) shows an object's sheet." : "No object has a sheet yet: they are made before the next fix round paints." };
  const r = rows.find((x) => x.id.toLowerCase() === id.toLowerCase());
  if (!r) throw new Error(`'${id}' is not an object of this run: ${rows.map((x) => x.id).join(", ") || "it has none"}`);
  const n = a.version === undefined || a.version === null ? null : Number(a.version);
  const v = n === null ? r.versions[r.versions.length - 1] : r.versions.find((x) => x.v === n);
  if (n !== null && !v) throw new Error(`version must be from 1 to ${r.versions.length}`);
  const img = v ? readImage(v.sha) : null;
  if (entry?.role === "objects" && v) runLocked(run.id, LOCK_MS.call, () => clearSessionIdle(sid));
  return {
    ...rowView(r),
    ...(v ? { shown_version: v.v, file: v.path, ...(v.why ? { rejected: v.why } : {}) } : {}),
    next: img ? "What this object looks like in every pane: shape, parts and their number, material, markings. The camera, the light and its size differ." : "It has no sheet yet.",
    ...(img ? { _image_base64: img.base64, _image_mime: img.meta.mime } : {}),
  };
}

function addObjects(run: Run, doc: ObjectsDoc, raw: unknown, why: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > OBJECT_LIMITS.objects) throw new Error(`objects must be a list of 1 to ${OBJECT_LIMITS.objects} objects`);
  const items = new Set((envOf(run)?.items ?? []).map((i) => i.id));
  const count = paneLabels(run).length;
  const paneOk = (v: unknown, where: string): number => {
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) >= count) throw new Error(`${where} must be a pane index from 0 to ${count - 1}`);
    return v as number;
  };
  return raw.map((o, i) => {
    const at = `objects[${i}]`;
    if (!isObj(o)) throw new Error(`${at} must be an object: { id, name, items, looks, best_pane?, panes? }`);
    onlyKeys(o, ["id", "name", "items", "looks", "best_pane", "panes", "keep_sheet"], at);
    const id = idOf(o.id, `${at}.id`);
    const list = o.items === undefined || o.items === null ? [] : o.items;
    if (!Array.isArray(list) || list.length > OBJECT_LIMITS.items) throw new Error(`${at}.items must be a list of at most ${OBJECT_LIMITS.items} item ids`);
    const own = [...new Set(list.map(str))];
    const bad = own.find((x) => !items.has(x));
    if (bad !== undefined) throw new Error(`${at}.items: '${bad}' is not an item of the set plan`);
    const pages = o.panes === undefined || o.panes === null ? [] : o.panes;
    if (!Array.isArray(pages) || pages.length > OBJECT_LIMITS.panes) throw new Error(`${at}.panes must be a list of pane indexes`);
    const panes = [...new Set(pages.map((p: unknown, k: number) => paneOk(p, `${at}.panes[${k}]`)))].sort((x, y) => x - y);
    // One item is one object's: the last word counts.
    for (const r of doc.rows) if (r.id !== id) r.items = r.items.filter((x) => !own.includes(x));
    doc.skipped = doc.skipped.filter((x) => !own.includes(x));
    const known = doc.rows.find((r) => r.id === id);
    if (known) {
      // More copies of a design that has its sheet: the sheet stays.
      known.items = [...new Set([...known.items, ...own])];
      known.panes = [...new Set([...known.panes, ...panes])].sort((x, y) => x - y);
      // CORRECTED (1.24.1): what it looks like was wrong. Its sheet is no measure
      // any more and is painted again, unless only the words were.
      const looks = reqString(o, "looks", OBJECT_LIMITS.looks, at);
      if (why && looks !== known.looks) {
        known.looks = looks;
        if (o.best_pane !== undefined && o.best_pane !== null) known.best = paneOk(o.best_pane, `${at}.best_pane`);
        known.at = nowIso();
        if (o.keep_sheet !== true || known.status !== "approved") {
          const v = known.versions[known.versions.length - 1];
          if (v && !v.why) v.why = clip(`${CORRECTED}${why}`, LIMITS.note);
          Object.assign(known, { status: "wanted", tries: 0, sha: null, path: null });
          doc.fresh = doc.fresh.filter((x) => x !== id);
        }
        appendActivity(run.id, clip(`Object ${known.name} corrected${known.status === "wanted" ? ", its sheet is painted again" : ""}: ${why}`, LIMITS.activityLine), "info");
        return id;
      }
      if (known.status === "approved" && !doc.fresh.includes(id)) doc.fresh.push(id);
      return id;
    }
    if (doc.rows.length >= OBJECT_LIMITS.objects) throw new Error(`a run has at most ${OBJECT_LIMITS.objects} objects`);
    if (!own.length && !panes.length) throw new Error(`${at} needs items (of the set plan) or panes (where it is seen)`);
    doc.rows.push({
      id,
      name: reqString(o, "name", 120, at),
      items: own,
      panes,
      looks: reqString(o, "looks", OBJECT_LIMITS.looks, at),
      best: o.best_pane === undefined || o.best_pane === null ? null : paneOk(o.best_pane, `${at}.best_pane`),
      status: "wanted",
      sha: null,
      path: null,
      tries: 0,
      versions: [],
      at: nowIso(),
    });
    return id;
  });
}

export function toolObjectSet(args: any, context: any): unknown {
  const a = argsOf(args, ["objects", "not_needed", "object_id", "accept", "why"]);
  const { sid, entry } = callerOf(context);
  if (!entry || entry.role !== "objects") throw new Error("only the object curator and the objects reviewer of a run name objects");
  const run = requireRun(entry.run_id);
  if (!isLive(run)) throw new Error(`run ${run.id} is not working now; end your turn`);
  const doc = objectsDoc(run.id);
  const job = run.object_job;
  if (a.object_id !== undefined || a.accept !== undefined) {
    if (!job || job.stage !== "check" || job.curator !== sid) throw new Error("no sheet waits for your word; end your turn");
    const id = reqString(a, "object_id", 40);
    const r = doc.rows.find((x) => x.id === id);
    if (!r || r.status !== "drawn") throw new Error(`${id} does not wait for your word; still waiting: ${doc.rows.filter((x) => x.status === "drawn").map((x) => x.id).join(", ") || "none"}`);
    if (typeof a.accept !== "boolean") throw new Error("accept must be true or false");
    const why = reqString(a, "why", LIMITS.note);
    const v = r.versions[r.versions.length - 1];
    if (a.accept) {
      Object.assign(r, { status: "approved", sha: v.sha, path: v.path, at: nowIso() });
      if (!doc.fresh.includes(id)) doc.fresh.push(id);
    } else {
      v.why = why;
      r.status = r.tries >= OBJECT_LIMITS.tries ? "failed" : "wanted";
    }
    putObjects(run.id, doc);
    clearSessionIdle(sid);
    appendActivity(run.id, clip(`Object sheet of ${r.name}: ${a.accept ? "accepted" : r.status === "failed" ? "rejected for the last time, it goes without one" : "rejected, it is painted again"}: ${why}`, LIMITS.activityLine), "info");
    const left = doc.rows.filter((x) => x.status === "drawn").map((x) => x.id);
    return { object_id: id, status: r.status, waiting: left, next: left.length ? `Take the next: sbr_object({ id: "${left[0]}" }).` : "All are settled. End your turn." };
  }
  const added = a.objects === undefined || a.objects === null ? [] : addObjects(run, doc, a.objects, optString(a, "why", LIMITS.note));
  const plain = a.not_needed === undefined || a.not_needed === null ? [] : a.not_needed;
  if (!Array.isArray(plain)) throw new Error("not_needed must be a list of item ids");
  if (!added.length && !plain.length) throw new Error("give objects, not_needed, or object_id with accept");
  const items = new Set((envOf(run)?.items ?? []).map((i) => i.id));
  for (const x of plain.map(str)) {
    if (!items.has(x)) throw new Error(`not_needed: '${x}' is not an item of the set plan`);
    if (!doc.rows.some((r) => r.items.includes(x)) && !doc.skipped.includes(x)) doc.skipped.push(x);
  }
  putObjects(run.id, doc);
  clearSessionIdle(sid);
  const left = unlisted(run, doc).map((i) => i.id);
  return {
    objects: added,
    items_left: left,
    next: job?.curator !== sid ? "Recorded: its sheet is made before the next fix round paints. Go on with your review." : left.length ? "Name the items that are left." : "Every item is named. End your turn; you are asked to check the sheets when they are painted.",
  };
}

export function toolObjectImage(args: any, context: any): unknown {
  const a = argsOf(args, ["object_id", "path", "refused"]);
  const { sid, entry } = callerOf(context);
  const run = entry ? requireRun(entry.run_id) : null;
  const job = run?.object_job;
  if (!run || entry?.role !== "object_artist" || !job || job.painter !== sid || job.stage !== "draw") throw new Error("only the object artist at work hands in a sheet; end your turn");
  const id = reqString(a, "object_id", 40);
  if (id !== job.current) throw new Error(`the object you were briefed on is ${job.current}, not ${id}`);
  const doc = objectsDoc(run.id);
  const r = doc.rows.find((x) => x.id === id)!;
  if (r.status !== "wanted") throw new Error(`the sheet of ${id} is handed in already; end your turn, the next object comes as a message`);
  const refused = optString(a, "refused", 400);
  if (refused) {
    r.status = "failed";
    putObjects(run.id, doc);
    clearSessionIdle(sid);
    appendActivity(run.id, clip(`The image tool refused the sheet of ${r.name}: ${refused}. It goes without one`, LIMITS.activityLine), "failed");
    return { object_id: id, status: "refused", next: "Recorded. End your turn; the next object comes as a message." };
  }
  const path = reqString(a, "path", LIMITS.path);
  const dir = `${workDir(run.id)}/objects/`;
  if (!path.startsWith(dir) || path.includes("..") || !/\.(jpe?g|png)$/i.test(path)) throw new Error(`path must be a .jpg or .png under ${dir} (${sheetPath(run, r)})`);
  const bytes = readFileBase64(path);
  if (!bytes.base64) throw new Error(`'${path}' is empty`);
  if (bytes.truncated || bytes.size > LIMITS.imageBytes) throw new Error(`'${path}' is ${bytes.size} bytes, over the ${LIMITS.imageBytes}-byte limit; use a lower quality`);
  const size = imageSize(bytes.base64);
  if (!(size.width >= 64) || !(size.height >= 64)) throw new Error(`'${path}' is not a readable picture`);
  const sha = contentId(bytes.base64);
  const twin = doc.rows.find((x) => x.versions.some((v) => v.sha === sha));
  if (twin) throw new Error(`this file is the sheet of ${twin.id} already, not a new one of ${id}: convert the image you generated for ${id}`);
  if (!getImageMeta(sha)) putImage(sha, { mime: /png$/i.test(path) ? "image/png" : "image/jpeg", width: size.width, height: size.height }, bytes.base64);
  r.versions.push({ v: r.versions.length + 1, sha, path, at: nowIso(), why: "" });
  r.tries++;
  r.status = "drawn";
  putObjects(run.id, doc);
  clearSessionIdle(sid);
  appendActivity(run.id, clip(`Object sheet of ${r.name} painted`, LIMITS.activityLine), "info");
  return { object_id: id, status: r.status, next: "End your turn; the next object comes as a message." };
}

// ── The page ────────────────────────────────────────────────────────────────

/// `GET run?part=objects`.
export function objectsView(run: Run): Record<string, unknown> {
  const doc = objectsDoc(run.id);
  const env = envOf(run);
  const labels = paneLabels(run);
  const seen = labels.map((_, i) => new Set(itemsInView(env, i).map((v) => v.id)));
  return {
    working: run.object_job ? { stage: run.object_job.stage, current: run.object_job.current } : null,
    objects: doc.rows.map((r) => ({
      id: r.id,
      name: r.name,
      looks: r.looks,
      status: r.status,
      items: r.items.length,
      sha: r.sha ?? r.versions[r.versions.length - 1]?.sha ?? null,
      panes: labels.filter((_, i) => r.panes.includes(i) || r.items.some((x) => seen[i].has(x))),
      versions: r.versions.map((v) => ({ v: v.v, sha: v.sha, at: v.at, why: v.why })),
    })),
  };
}

// ── Registry ────────────────────────────────────────────────────────────────

export const OBJECT_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_object: toolObject,
  sbr_object_set: toolObjectSet,
  sbr_object_image: toolObjectImage,
};

export const OBJECT_TOOL_SCHEMAS = [
  {
    name: "sbr_object",
    description:
      "The OBJECT SHEETS of a run: one reference picture per object that is seen again, which every pane is painted from and judged by. Without id the list; " +
      "with id the object's picture, what makes it that object, and the panes and items it stands for. Reads only.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run's own session)." },
        id: { type: "string", description: "The object." },
        version: { type: "integer", minimum: 1, description: "An earlier sheet of it (default: the newest)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sbr_object_set",
    description:
      "Object curator and objects reviewer only: name the objects that need one look in every pane (objects), the items of the set plan that need none (not_needed), " +
      "or, as the curator, accept or reject a painted sheet (object_id, accept, why).",
    input_schema: {
      type: "object",
      properties: {
        objects: {
          type: "array",
          maxItems: OBJECT_LIMITS.objects,
          description: "Things of one design are ONE object. An id that exists gets the items and panes added; with why, other looks CORRECT it, and its sheet is painted again.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "A short id: LOCKER, PILOT-CHAIR." },
              name: { type: "string", description: "What it is." },
              items: { type: "array", items: { type: "string" }, description: "The set plan's items that are it, or copies of it." },
              looks: { type: "string", description: `Shape, parts and how many, material, tone, markings (max ${OBJECT_LIMITS.looks} characters).` },
              best_pane: { type: "integer", minimum: 0, description: "The pane that shows it right, which its sheet is painted from." },
              keep_sheet: { type: "boolean", description: "With a correction: only the words were wrong, the picture shows it right already." },
              panes: { type: "array", items: { type: "integer", minimum: 0 }, description: "Panes it is in although the set plan has no such item: something carried." },
            },
            required: ["id", "name", "looks"],
            additionalProperties: false,
          },
        },
        not_needed: { type: "array", items: { type: "string" }, description: "Items with no design of their own: openings, plain walls." },
        object_id: { type: "string", description: "The object whose painted sheet you looked at." },
        accept: { type: "boolean", description: "true: every pane may be painted from it." },
        why: { type: "string", description: "What you saw; with accept false, exactly what is wrong. With objects: why the looks of one that exists are corrected." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sbr_object_image",
    description: "Object artist only: hand in the reference sheet of the object you were briefed on (path), or say that the image tool refused it (refused).",
    input_schema: {
      type: "object",
      properties: {
        object_id: { type: "string", description: "The object of your brief." },
        path: { type: "string", description: "The converted picture, as the brief names it." },
        refused: { type: "string", description: "Instead of path: what the image tool said when it refused." },
      },
      required: ["object_id"],
      additionalProperties: false,
    },
  },
];
