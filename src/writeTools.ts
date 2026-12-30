// Write mode's tools (docs/WRITER.md): the chapter text becomes a shot plan,
// an artist session draws it pane by pane, and the drawn panes go through
// the same registration path as `sbr_set_panes` before round 1 starts by
// itself. From there the review flow is review mode's, unchanged; a redraw of
// open ledger entries (`sbr_redraw`, or the plugin's own for RESTAGE entries
// after triage) comes back as one recorded change.
//
//   sbr_manuscript_set  orchestrator   the extracted text      phase → shot_plan
//   sbr_shot_plan_set   orchestrator   the shot plan           phase → environment
//   sbr_draw_start      orchestrator   creates the artist      phase → drawing
//   sbr_pane_drawn      artist         one drawn pane          … → review, round 1
//   sbr_redraw          orchestrator   redraw OPEN ledger ids  … → one change

import { hostCall } from "peckboard-plugin-sdk";
import { placeShotPlan } from "./env";
import { createReview, bumpRunProgress, submitChange } from "./flow";
import { orchestrateCreateSession, orchestrateSend } from "./host";
import {
  type CastRef,
  artistPaneBrief,
  artistPrompt,
  artistRedrawBrief,
  convertCommands,
  spawnMessage,
} from "./prompt";
import { allPanes } from "./rules";
import { failRun, resumeFromPause, workDir } from "./runs";
import { findingsById, findingsLite, getLedgerEntry, ledgerLiteMap } from "./records";
import { wakeAfterPause } from "./room";
import { ingest, registerPanes, runOfSession } from "./sessionTools";
import { isRestage } from "./fixdesk";
import { objectLines, objectsBusy } from "./objects";
import { markThreadApplied } from "./threads";
import {
  appendActivity,
  clip,
  getDrawing,
  getEnv,
  getManuscriptDoc,
  getPanes,
  getSessionIndex,
  getShotPlan,
  listReviews,
  nowIso,
  putDrawing,
  putManuscriptDoc,
  putRun,
  putSessionIndex,
  putShotPlan,
  clearSessionIdle,
  requireRun,
} from "./store";
import {
  type DrawingDoc,
  type DrawnPane,
  type Finding,
  type Review,
  type Role,
  type Run,
  type ShotPane,
  LIMITS,
  CONVERTERS,
  SHOT_SIZES,
  MOTIVATIONS,
  decider,
  isAutonomous,
  runMode,
} from "./types";
import {
  argsOf,
  assertRelPath,
  enumArg,
  idArg,
  isObj,
  onlyKeys,
  optString,
  reqEnum,
  reqInt,
  reqString,
  str,
} from "./validate";
import { errMsg } from "./verdict";
import { MAX_UNMOTIVATED_TIGHT_RUN, MAX_UNMOTIVATED_TIGHT_SHARE, assertShotPlanFraming } from "./framing";
import { assertLooksForDraw, lookLine } from "./looks";

/// The artist's output folder (`<work>/panes`).
export function panesDir(runId: string): string {
  return `${workDir(runId)}/panes`;
}

const PANE_IMAGE_EXTS = ["png", "jpg", "jpeg", "webp"];

// ── Shared guards ───────────────────────────────────────────────────────────

/// The calling session's run, which must be a live write-mode run and the
/// one `run_id` names.
function writeRun(context: any, args: Record<string, any>, allowed: Role[], action: string): { run: Run; sid: string } {
  const { run, sid } = runOfSession(context, allowed, action);
  const named = str(args.run_id);
  if (!named) throw new Error("run_id is required");
  if (named !== run.id) throw new Error(`this session belongs to run ${run.id} and cannot ${action} on run ${named}`);
  if (runMode(run) !== "write") {
    throw new Error(`run ${run.id} reviews an existing storyboard; ${action} is for write-mode runs only`);
  }
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; nothing more can be done on it`);
  }
  return { run, sid };
}

function requirePhase(run: Run, phases: string[], action: string): void {
  if (!phases.includes(run.phase)) {
    throw new Error(`${action} belongs to phase ${phases.join(" or ")}; run ${run.id} is in ${run.phase}`);
  }
}

/// The current shot plan, or an error saying how to make one.
export function currentShotPlan(run: Run): ShotPane[] {
  const plan = getShotPlan(run.id, Number(run.shot_plan_rev) || 0);
  if (!plan || !plan.length) throw new Error(`run ${run.id} has no shot plan yet; call sbr_shot_plan_set first`);
  return plan;
}

function num(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "?";
}

/// The pane's camera and character positions from the committed environment
/// model, for the artist's brief; null when the model has neither.
export function envSummary(run: Run, index: number): string | null {
  const model = getEnv(run.id, Number(run.env_rev) || 0);
  if (!model) return null;
  const k = String(index);
  const parts: string[] = [];
  const cam = model.cameras?.[k];
  if (cam) {
    parts.push(
      `camera at (${num(cam.x)}, ${num(cam.y)}, ${num(cam.z)}) m, yaw ${num(cam.yawDeg)}°, ` +
        `pitch ${num(cam.pitchDeg)}°, field of view ${num(cam.fovDeg)}°`,
    );
  }
  const pos = model.positions?.[k];
  if (pos) {
    const names = new Map(model.characters.map((c) => [c.id, c.name]));
    const who = Object.entries(pos).map(
      ([id, p]) => `${names.get(id) ?? id} at (${num(p.x)}, ${num(p.y)}) facing ${num(p.facingDeg)}°`,
    );
    if (who.length) parts.push(who.join("; "));
  }
  return parts.length ? `${parts.join("; ")} (x east, y south, metres)` : null;
}

/// The shot plan with each row's room and camera derived from the committed
/// environment model where the row leaves them null (env.ts `paneRoomCamera`).
export function placedPlan(run: Run, plan: ShotPane[]): ShotPane[] {
  const rev = Number(run.env_rev) || 0;
  return placeShotPlan(rev > 0 ? getEnv(run.id, rev) : null, plan);
}
function emptyDrawing(run: Run): DrawingDoc {
  return {
    run_id: run.id,
    shot_plan_rev: Number(run.shot_plan_rev) || 0,
    current: null,
    drawn: {},
    redraw: null,
    updated_at: nowIso(),
  };
}

/// What the artist still owes: the pane it was briefed on, or the panes of a
/// redraw not handed in yet. Empty when it has nothing to do.
export function artistPending(doc: DrawingDoc | null): string[] {
  if (!doc) return [];
  if (doc.redraw) return doc.redraw.pane_ids.filter((id) => !doc.redraw!.done[id]);
  return doc.current ? [doc.current] : [];
}

/// The artist is working, so the orchestrator is meant to be waiting.
export function artistBusy(run: Run): boolean {
  if (runMode(run) !== "write" || !run.artist_session_id) return false;
  return artistPending(getDrawing(run.id)).length > 0;
}

/// For each cast member, the FIRST pane in shot-plan order already drawn with
/// them in it (other than `except`): the artist's canonical look for them,
/// next to the reference sheets, so a character does not drift pane by pane.
export function firstDrawnByCast(plan: ShotPane[], doc: DrawingDoc | null, except: string): Record<string, CastRef> {
  const out: Record<string, CastRef> = {};
  if (!doc) return out;
  for (const p of plan) {
    const drawn = doc.drawn[p.id];
    if (!drawn || p.id === except) continue;
    for (const c of p.cast) if (!out[c]) out[c] = { pane: p.id, path: drawn.path };
  }
  return out;
}

/// The first-pass brief for plan row `index`.
function paneBrief(run: Run, plan: ShotPane[], doc: DrawingDoc | null, index: number): string {
  const pane = placedPlan(run, plan)[index];
  const prev = index > 0 && doc?.drawn[plan[index - 1].id] ? plan[index - 1].id : null;
  return artistPaneBrief(
    run,
    pane,
    index,
    plan.length,
    prev,
    envSummary(run, index),
    firstDrawnByCast(plan, doc, pane.id),
    [lookLine(run, index, pane.cast), ...objectLines(run, index)].filter(Boolean).join("\n") || null,
  );
}

// ── sbr_manuscript_set ──────────────────────────────────────────────────────

interface TextRead {
  content: string;
  truncated: boolean;
  size: number;
}

/// Read a UTF-8 folder file (capability `files-read`, `peckboard_read_file`;
/// answered only inside a tool call, against the caller's folder; core caps
/// it at 1 MiB and flags a clipped read as `truncated`).
function readText(path: string): TextRead {
  const result = hostCall("peckboard_read_file", { path });
  return {
    content: typeof result?.content === "string" ? result.content : "",
    truncated: result?.truncated === true,
    size: typeof result?.size === "number" ? result.size : 0,
  };
}

export function toolManuscriptSet(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "path", "chars", "title"]);
  const { run } = writeRun(context, a, ["orchestrator"], "set the manuscript");
  requirePhase(run, ["ingest", "shot_plan"], "sbr_manuscript_set");
  const path = assertRelPath("path", a.path);
  if (!/\.md$/i.test(path)) throw new Error(`path must be the Markdown file you wrote (.md), e.g. ${workDir(run.id)}/manuscript.md`);
  const chars = reqInt(a, "chars", 1, 100000000);
  const title = optString(a, "title", LIMITS.title);

  let read: TextRead;
  try {
    read = readText(path);
  } catch (e) {
    throw new Error(`'${path}' could not be read from the run's folder: ${errMsg(e)}`);
  }
  if (read.truncated || read.size > LIMITS.manuscriptBytes) {
    throw new Error(
      `'${path}' is ${read.size} bytes, over the ${LIMITS.manuscriptBytes}-byte limit for a manuscript; ` +
        "split the chapter and start one run per part",
    );
  }
  if (!read.content.trim()) throw new Error(`'${path}' is empty; write the extracted chapter text into it first`);

  const rev = (Number(run.manuscript_rev) || 0) + 1;
  putManuscriptDoc({
    run_id: run.id,
    rev,
    path,
    chars,
    chars_read: read.content.length,
    bytes: read.size,
    title: title || null,
    excerpt: read.content.slice(0, LIMITS.manuscriptExcerpt),
    updated_at: nowIso(),
  });
  run.manuscript = path;
  run.manuscript_rev = rev;
  run.phase = "shot_plan";
  run.now = clip(`Manuscript r${rev}: ${read.content.length} characters`, LIMITS.activityLine);
  bumpRunProgress(run);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Manuscript r${rev} set: ${path} (${read.content.length} characters)`, "info");
  return {
    manuscript_rev: rev,
    path,
    chars_read: read.content.length,
    bytes: read.size,
    phase: run.phase,
    next:
      "Plan the shots and send them with sbr_shot_plan_set. manuscript_span offsets count characters " +
      `of this file as read (0 to ${read.content.length}).`,
  };
}

// ── sbr_shot_plan_set ───────────────────────────────────────────────────────

const SHOT_FIELDS = [
  "id",
  "beat",
  "manuscript_span",
  "shot",
  "camera_id",
  "room_id",
  "cast",
  "props",
  "dialogue",
  "action",
  "prompt",
  "motivation",
];

function optId(raw: Record<string, any>, name: string, where: string): string | null {
  if (raw[name] === undefined || raw[name] === null || raw[name] === "") return null;
  return idArg(raw, name, where);
}

function idRows(raw: Record<string, any>, name: string, where: string): string[] {
  const v = raw[name];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${where}.${name} must be an array of ids`);
  if (v.length > LIMITS.shotRows) {
    throw new Error(`${where}.${name} has ${v.length} entries, over the limit of ${LIMITS.shotRows}`);
  }
  const out: string[] = [];
  v.forEach((id, i) => {
    const key = `${name}[${i}]`;
    const s = idArg({ [key]: id }, key, where);
    if (!out.includes(s)) out.push(s);
  });
  return out;
}

/// One shot-plan row, strictly. `chars` is the manuscript's length as read.
export function parseShotPane(raw: unknown, where: string, chars: number): ShotPane {
  if (!isObj(raw)) throw new Error(`${where} must be an object`);
  onlyKeys(raw, SHOT_FIELDS, where);
  const id = reqString(raw, "id", LIMITS.paneLabel, where);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
    throw new Error(
      `${where}.id must be letters, digits, '-', '_' or '.' starting with a letter or digit ('${id}'): ` +
        "it names the pane's image file",
    );
  }
  const span = raw.manuscript_span;
  if (!isObj(span)) throw new Error(`${where}.manuscript_span is required: { start, end } character offsets`);
  onlyKeys(span, ["start", "end"], `${where}.manuscript_span`);
  const start = reqInt(span, "start", 0, chars, `${where}.manuscript_span`);
  const end = reqInt(span, "end", 0, chars, `${where}.manuscript_span`);
  if (end <= start) throw new Error(`${where}.manuscript_span.end must be after start`);
  const dialogue: { speaker: string; line: string }[] = [];
  if (raw.dialogue !== undefined && raw.dialogue !== null) {
    if (!Array.isArray(raw.dialogue)) throw new Error(`${where}.dialogue must be an array of { speaker, line }`);
    if (raw.dialogue.length > LIMITS.shotRows) {
      throw new Error(`${where}.dialogue has ${raw.dialogue.length} entries, over the limit of ${LIMITS.shotRows}`);
    }
    raw.dialogue.forEach((d: unknown, i: number) => {
      const w = `${where}.dialogue[${i}]`;
      if (!isObj(d)) throw new Error(`${w} must be an object { speaker, line }`);
      onlyKeys(d, ["speaker", "line"], w);
      dialogue.push({ speaker: reqString(d, "speaker", LIMITS.speaker, w), line: reqString(d, "line", LIMITS.dialogueLine, w) });
    });
  }
  const motivation = enumArg(raw, "motivation", MOTIVATIONS, where);
  return {
    id,
    beat: reqString(raw, "beat", LIMITS.summary, where),
    manuscript_span: { start, end },
    shot: reqEnum(raw, "shot", SHOT_SIZES, where),
    camera_id: optId(raw, "camera_id", where),
    room_id: optId(raw, "room_id", where),
    cast: idRows(raw, "cast", where),
    props: idRows(raw, "props", where),
    dialogue,
    action: reqString(raw, "action", LIMITS.message, where),
    prompt: reqString(raw, "prompt", LIMITS.evidence, where),
    ...(motivation ? { motivation } : {}),
  };
}

export function toolShotPlanSet(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "panes"]);
  const { run } = writeRun(context, a, ["orchestrator"], "set the shot plan");
  requirePhase(run, ["shot_plan", "environment"], "sbr_shot_plan_set");
  if (run.artist_session_id) throw new Error("drawing has started; the shot plan can no longer change (use sbr_redraw)");
  // The environment model's pane indexes are the committed plan's order: a
  // new plan after it would leave the artist drawing from a stale model.
  if (Number(run.env_rev) > 0) {
    throw new Error(
      `the environment model is already committed (r${run.env_rev}) against shot plan r${run.shot_plan_rev}; ` +
        "commit a fresh plan only before the environment. To re-plan, cancel this run and start a new one.",
    );
  }
  const ms = getManuscriptDoc(run.id);
  if (!ms || !(Number(run.manuscript_rev) > 0)) throw new Error("set the manuscript first with sbr_manuscript_set");
  if (!Array.isArray(a.panes) || a.panes.length === 0) {
    throw new Error("panes is required: one shot-plan row per pane, in reading order");
  }
  if (a.panes.length > LIMITS.panes) {
    throw new Error(`panes has ${a.panes.length} entries, over the limit of ${LIMITS.panes}`);
  }
  const ids = new Set<string>();
  const items = (a.panes as unknown[]).map((raw, i) => {
    const p = parseShotPane(raw, `panes[${i}]`, ms.chars_read);
    if (ids.has(p.id)) throw new Error(`panes[${i}].id '${p.id}' is used by an earlier pane`);
    ids.add(p.id);
    return p;
  });
  assertShotPlanFraming(items);

  const rev = (Number(run.shot_plan_rev) || 0) + 1;
  const header = putShotPlan(run.id, rev, items);
  run.shot_plan_rev = rev;
  run.drawn = 0;
  run.phase = "environment";
  run.now = clip(`Shot plan r${rev}: ${items.length} panes`, LIMITS.activityLine);
  bumpRunProgress(run);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Shot plan r${rev}: ${items.length} panes`, "info");
  return {
    shot_plan_rev: rev,
    count: items.length,
    parts: header.parts,
    panes: items.map((p, index) => ({ index, id: p.id, shot: p.shot })),
    phase: run.phase,
    next:
      "Build the environment model (sbr_env_* — pane indexes are the shot plan's order) and commit it, " +
      "then call sbr_draw_start.",
  };
}

// ── sbr_draw_start ──────────────────────────────────────────────────────────

export function toolDrawStart(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "converter"]);
  const { run } = writeRun(context, a, ["orchestrator"], "start drawing");
  if (run.artist_session_id) {
    throw new Error(`drawing already started: the artist session is ${run.artist_session_id}`);
  }
  if (run.object_job) throw new Error("the object sheets are being made; the plugin starts the artist by itself when they are done. End your turn and wait");
  requirePhase(run, ["environment"], "sbr_draw_start");
  if (!(Number(run.env_rev) >= 1)) {
    throw new Error("commit the environment model first (sbr_env_commit); the artist draws from it");
  }
  const plan = currentShotPlan(run);
  if (!run.artist_model) throw new Error(`run ${run.id} has no artist model`);
  assertLooksForDraw(run, plan);
  const converter =
    a.converter === undefined || a.converter === null || a.converter === ""
      ? null
      : reqEnum(a, "converter", CONVERTERS);
  // Before the artist prompt is written: its convert step leads with it.
  run.converter = converter;
  // Every pane is drawn from the object sheets, so they come first (objects.ts).
  if (objectsBusy(run, true)) {
    bumpRunProgress(run);
    putRun(run);
    return {
      artist_session_id: null,
      panes: plan.length,
      phase: run.phase,
      next: "One reference picture per object is made first, so that each looks the same in every pane. The plugin starts the artist by itself after that. End your turn and wait.",
    };
  }
  return beginDrawing(run);
}

/// Create the artist and brief its first pane.
export function beginDrawing(run: Run): Record<string, unknown> {
  const plan = currentShotPlan(run);
  if (run.artist_session_id || !run.artist_model) return { artist_session_id: run.artist_session_id ?? null, panes: plan.length, phase: run.phase, next: "The artist is at work. End your turn and wait." };
  let sid: string;
  try {
    sid = orchestrateCreateSession({
      folder_id: run.folder_id,
      name: clip(`Storyboard artist: ${run.title}`, 200),
      model: run.artist_model,
      system_prompt: artistPrompt(run),
    });
  } catch (e) {
    throw new Error(`could not create the artist session (${run.artist_model}): ${errMsg(e)}`);
  }
  // Index first, so the artist's first tool call always resolves.
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "artist" });
  const doc = emptyDrawing(run);
  doc.current = plan[0].id;
  putDrawing(doc);
  run.artist_session_id = sid;
  run.drawn = 0;
  run.phase = "drawing";
  run.now = clip(`Drawing: pane 1 of ${plan.length} (${plan[0].id})`, LIMITS.activityLine);
  bumpRunProgress(run);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Artist session started (${run.artist_model}); drawing ${plan.length} panes`, "info");
  try {
    orchestrateSend(sid, paneBrief(run, plan, doc, 0));
  } catch (e) {
    failRun(run, `the artist session was created but could not be briefed: ${errMsg(e)}`);
    throw new Error(run.error ?? "the artist session could not be briefed");
  }
  return {
    artist_session_id: sid,
    panes: plan.length,
    phase: run.phase,
    next:
      "The plugin briefs the artist one pane at a time and starts round 1 by itself when every pane " +
      "is drawn. End your turn and wait.",
  };
}

// ── sbr_pane_drawn ──────────────────────────────────────────────────────────

/// The image the artist handed in for a pane: checked, read and stored.
function takeImage(run: Run, paneId: string, rawPath: unknown): DrawnPane {
  const path = assertRelPath("path", rawPath);
  const dir = panesDir(run.id);
  if (!path.startsWith(`${dir}/`)) throw new Error(`path must be under ${dir}/ (e.g. ${dir}/${paneId}.jpg)`);
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  if (!PANE_IMAGE_EXTS.includes(ext)) {
    throw new Error(`path must be a ${PANE_IMAGE_EXTS.join(", ")} image ('${path}')`);
  }
  const sha = ingest(path, "", `pane ${paneId}`, new Map(), { stored: 0, reused: 0 });
  return { path, sha, at: nowIso() };
}

/// An image handed in for `paneId` that is another pane's current image (or,
/// in a redraw, this pane's own previous one) was not generated for it: the
/// shared generated-images folder makes "the newest file" easy to get wrong.
function refuseReusedImage(doc: DrawingDoc, paneId: string, sha: string, redraw: boolean): void {
  const others: [string, DrawnPane][] = [
    ...Object.entries(doc.drawn),
    ...Object.entries(doc.redraw?.done ?? {}),
  ];
  const clash = others.find(([id, d]) => id !== paneId && d.sha === sha);
  const again = redraw && doc.drawn[paneId]?.sha === sha;
  if (!clash && !again) return;
  const what = clash ? `pane ${clash[0]}'s current image` : `pane ${paneId}'s previous image, unchanged`;
  throw new Error(
    `this file is ${what}, not the image you generated for ${paneId}. Hand in the newly generated one: ` +
      `convert the file whose name your image tool reported for ${paneId}; if there is none, generate it now ` +
      "and end your turn.",
  );
}

/// Every pane is drawn: register them exactly as `sbr_set_panes` would
/// (labels = pane ids, order = the shot plan's) and start round 1.
function finishDrawing(run: Run, plan: ShotPane[], doc: DrawingDoc): { sb_rev: number; review_id: string } {
  const seed = new Map<string, string>();
  for (const p of plan) seed.set(doc.drawn[p.id].path, doc.drawn[p.id].sha);
  const entries = plan.map((p) => ({ label: p.id, image: doc.drawn[p.id].path }));
  const reg = registerPanes(run, entries, `All ${plan.length} panes drawn`, seed);
  const review = createReview(run, "full", allPanes(run.pane_count), [], null);
  // A run paused before 1.10.0 stays paused until it is resumed.
  if (run.status !== "needs-owner" || !isAutonomous(run)) {
    run.status = "reviewing";
    run.owner_reason = null;
    run.owner_pause = null;
  }
  run.phase = "review";
  run.now = clip(`${review.label}: all ${run.pane_count} panes`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `${review.label} started on all ${run.pane_count} panes`, "info");
  if (run.session_id) {
    try {
      orchestrateSend(run.session_id, spawnMessage(run, review));
    } catch (_e) {
      appendActivity(run.id, "The orchestrator could not be told that round 1 started", "failed");
    }
  }
  return { sb_rev: reg.sb_rev, review_id: review.id };
}

/// Every redrawn pane is in: a new storyboard revision with the new images
/// (same registration path), then one change covering them.
function finishRedraw(run: Run, doc: DrawingDoc, by: string): { sb_rev: number; change_id: string; review_id: string } {
  const redraw = doc.redraw!;
  // What would refuse the change is checked BEFORE a new revision is made, so
  // a refused hand-in leaves the run as it was and can be retried.
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; the redraw cannot be recorded`);
  }
  const existing = (run.change_ids ?? []).length;
  if (existing >= LIMITS.changes) {
    throw new Error(`run ${run.id} already holds ${existing} changes, the limit for one run; the redraw cannot be recorded`);
  }
  const current = getPanes(run.id, run.sb_rev);
  const seed = new Map<string, string>();
  for (const p of current) if (p.image_path && p.image) seed.set(p.image_path, p.image);
  for (const [, d] of Object.entries(redraw.done)) seed.set(d.path, d.sha);
  const entries = current.map((p) => ({ label: p.label, image: redraw.done[p.label]?.path ?? p.image_path }));
  const reg = registerPanes(run, entries, `Redrawn: ${redraw.pane_ids.join(", ")}`, seed);
  const indexes = current.filter((p) => redraw.pane_ids.includes(p.label)).map((p) => p.index);
  const out = submitChange(
    run,
    {
      summary: clip(`Redrawn ${redraw.pane_ids.join(", ")}: ${redraw.notes}`, LIMITS.summary),
      panes: indexes,
      env_touched: false,
      items: [],
      set_states: [],
      ...(redraw.ledger_ids?.length ? { ledger_ids: redraw.ledger_ids } : {}),
      ...(redraw.thread_id ? { thread_id: redraw.thread_id } : {}),
    },
    by,
  );
  // The redraw is cleared only once its change is recorded.
  for (const [id, d] of Object.entries(redraw.done)) doc.drawn[id] = d;
  doc.redraw = null;
  putDrawing(doc);
  if (redraw.thread_id) markThreadApplied(run.id, redraw.thread_id, out.change.id);
  return { sb_rev: reg.sb_rev, change_id: out.change.id, review_id: out.review.id };
}

export function toolPaneDrawn(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "pane_id", "path"]);
  const { run, sid } = writeRun(context, a, ["artist"], "hand in a drawn pane");
  if (run.artist_session_id !== sid) {
    throw new Error(`this session is no longer run ${run.id}'s artist; end your turn`);
  }
  const doc = getDrawing(run.id);
  if (!doc) throw new Error(`run ${run.id} has not started drawing`);
  const plan = currentShotPlan(run);
  const paneId = reqString(a, "pane_id", LIMITS.paneLabel);
  const index = plan.findIndex((p) => p.id === paneId);
  if (index < 0) throw new Error(`pane_id '${paneId}' is not in the shot plan`);

  // A redraw the orchestrator asked for.
  if (doc.redraw) {
    if (!doc.redraw.pane_ids.includes(paneId)) {
      throw new Error(
        `pane ${paneId} is not part of the redraw; still to redraw: ${artistPending(doc).join(", ")}`,
      );
    }
    const taken = takeImage(run, paneId, a.path);
    refuseReusedImage(doc, paneId, taken.sha, true);
    doc.redraw.done[paneId] = taken;
    clearSessionIdle(sid);
    // A hand-in is the artist working again: a pause on it is over.
    if (resumeFromPause(run, sid)) wakeAfterPause(run, [sid]);
    const left = artistPending(doc);
    appendActivity(run.id, `Artist redrew ${paneId}`, "info");
    if (left.length) {
      putDrawing(doc);
      run.now = clip(`Redrawing: ${left.length} left (${left.join(", ")})`, LIMITS.activityLine);
      run.updated_at = nowIso();
      putRun(run);
      return {
        accepted: paneId,
        redraw_left: left,
        next: `Redraw ${left[0]} next, as the redraw brief says. One image per turn.`,
      };
    }
    const out = finishRedraw(run, doc, `session:${sid}`);
    return {
      accepted: paneId,
      redraw_left: [],
      ...out,
      next: "Every pane of the redraw is in and recorded as one change. End your turn.",
    };
  }

  if (!doc.current) {
    throw new Error(`no pane is waiting for a drawing; ${Number(run.drawn) || 0} of ${plan.length} are drawn. End your turn.`);
  }
  if (paneId !== doc.current) {
    throw new Error(`the pane you were briefed on is ${doc.current}, not ${paneId}; hand that one in first`);
  }
  const taken = takeImage(run, paneId, a.path);
  refuseReusedImage(doc, paneId, taken.sha, false);
  doc.drawn[paneId] = taken;
  clearSessionIdle(sid);
  // A hand-in is the artist working again: a pause on it (silent turns, a
  // usage limit) is over, and the run goes back to drawing.
  if (resumeFromPause(run, sid)) wakeAfterPause(run, [sid]);
  const drawn = plan.filter((p) => doc.drawn[p.id]).length;
  run.drawn = drawn;
  const nextIndex = plan.findIndex((p) => !doc.drawn[p.id]);
  appendActivity(run.id, `Artist drew ${paneId} (${drawn} of ${plan.length})`, "info");

  if (nextIndex >= 0) {
    const next = plan[nextIndex];
    doc.current = next.id;
    putDrawing(doc);
    run.now = clip(`Drawing: pane ${nextIndex + 1} of ${plan.length} (${next.id})`, LIMITS.activityLine);
    run.updated_at = nowIso();
    putRun(run);
    // The next brief goes out when this turn ends (watchdog artistEnded),
    // not from here: see artistNextMessage.
    return {
      accepted: paneId,
      drawn,
      total: plan.length,
      next_pane: next.id,
      next: `End this turn now; pane ${next.id}'s brief comes as the next message.`,
    };
  }

  doc.current = null;
  putDrawing(doc);
  putRun(run);
  let out: { sb_rev: number; review_id: string };
  try {
    out = finishDrawing(requireRun(run.id), plan, doc);
  } catch (e) {
    failRun(requireRun(run.id), `every pane was drawn but they could not be registered: ${errMsg(e)}`);
    throw e;
  }
  return {
    accepted: paneId,
    drawn,
    total: plan.length,
    next_pane: null,
    ...out,
    next: "Every pane is drawn and round 1 has started. End your turn; a redraw comes as a new brief.",
  };
}

// ── sbr_redraw ──────────────────────────────────────────────────────────────
// The orchestrator orchestrates, it does not decide: a redraw names OPEN
// ledger entries, and the plugin derives the panes and gives the artist the
// findings' own message and fix, verbatim. A restage is the reviewer's too:
// only a `RESTAGE:` finding restages its pane, with the camera note and shot
// size taken from that finding's fix.

/// One pane's restage: what changes in its shot-plan row.
export interface Restage {
  shot?: ShotPane["shot"];
  /// null clears the row's motivation.
  motivation?: ShotPane["motivation"] | null;
  prompt?: string;
  camera_note?: string;
}

/// The newest finding filed under a ledger id: a ledger entry keeps only the
/// message, the finding has the evidence and the fix.
export function latestFinding(run: Run, ledgerId: string): Finding | null {
  for (const r of [...listReviews(run)].reverse()) {
    const items = findingsLite(run.id, r.id).filter((f) => f.ledger_id === ledgerId);
    if (items.length) return findingsById(run.id, r.id, [items[items.length - 1].id])[0] ?? null;
  }
  return null;
}

const SHOT_TOKEN = new RegExp(`\\b(${[...SHOT_SIZES].sort((a, b) => b.length - a.length).join("|")})\\b`);
const RESTAGE_PREFIX = /^\s*(SB-F\d+:\s*)?RESTAGE:\s*/i;

/// The restage a RESTAGE finding asks for, in the reviewer's own words: the
/// camera note is its fix verbatim (its message when it gave no fix), the
/// shot size the first one the fix names.
export function restageFromFinding(message: string, fix: string): Restage {
  const text = (fix ?? "").trim() || (message ?? "").replace(RESTAGE_PREFIX, "").trim();
  const r: Restage = { camera_note: clip(text, LIMITS.message) };
  const m = SHOT_TOKEN.exec(fix ?? "");
  if (m) r.shot = m[1] as ShotPane["shot"];
  return r;
}

/// The plan with the restaged rows amended.
export function applyRestage(plan: ShotPane[], restage: Record<string, Restage>): ShotPane[] {
  return plan.map((p) => {
    const r = restage[p.id];
    if (!r) return p;
    const next: ShotPane = { ...p };
    if (r.shot) next.shot = r.shot;
    if (r.prompt) next.prompt = r.prompt;
    if (r.camera_note) next.camera_note = r.camera_note;
    if (r.motivation === null) delete next.motivation;
    else if (r.motivation) next.motivation = r.motivation;
    return next;
  });
}

/// Brief the artist to redraw the panes of open ledger entries. `restage`:
/// true restages every RESTAGE entry's pane (refused when none is one),
/// false never restages, undefined restages the RESTAGE entries there are.
/// `decided` (an issue thread's outcome, threads.ts) is appended to the notes
/// verbatim and recorded on the redraw and its change.
export function redrawLedger(
  run: Run,
  ledgerIds: string[],
  restage: boolean | undefined,
  by: string,
  decided?: { thread_id: string; text: string },
): { redraw: string[]; ledger_ids: string[]; restaged?: string[]; shot_plan_rev?: number } {
  if (!listReviews(run).some((r) => r.kind === "full")) {
    throw new Error("a redraw comes after round 1; the artist is still drawing the first pass");
  }
  const sid = run.artist_session_id;
  if (!sid) throw new Error(`run ${run.id} has no artist session`);
  const doc = getDrawing(run.id) ?? emptyDrawing(run);
  if (doc.redraw) {
    throw new Error(`a redraw is already under way; still to redraw: ${artistPending(doc).join(", ")}`);
  }
  if (!ledgerIds.length) throw new Error("ledger_ids is required: the OPEN ledger entries the redraw addresses");
  if (ledgerIds.length > LIMITS.findings) {
    throw new Error(`ledger_ids has ${ledgerIds.length} entries, over the limit of ${LIMITS.findings}`);
  }
  const oldPlan = currentShotPlan(run);
  const ledger = ledgerLiteMap(run.id);
  const current = getPanes(run.id, run.sb_rev);
  const ids: string[] = [];
  const lines: string[] = [];
  const paneOf = new Map<string, string>();
  const restageIds: string[] = [];
  ledgerIds.forEach((id, i) => {
    if (ids.includes(id)) return;
    const e = ledger[id];
    if (!e) {
      throw new Error(
        `ledger_ids[${i}] '${id}' is not in run ${run.id}'s ledger; ids: ${Object.keys(ledger).slice(0, 20).join(", ") || "none"}`,
      );
    }
    if (e.status !== "open") {
      throw new Error(
        `ledger_ids[${i}] '${id}' is ${e.status}, not open: only an open entry is redrawn. Its status is the ` +
          `findings reviewer's or ${decider(run)}'s to decide, never the orchestrator's`,
      );
    }
    const label = current[e.pane]?.label ?? oldPlan[e.pane]?.id;
    if (!label || !oldPlan.some((p) => p.id === label)) {
      throw new Error(`ledger_ids[${i}] '${id}' is on pane ${e.pane}, which is not in the shot plan`);
    }
    const f = latestFinding(run, id);
    const message = f?.message || e.message;
    const fix = f?.fix ?? "";
    ids.push(id);
    paneOf.set(id, label);
    const must = e.ruling ? getLedgerEntry(run.id, id)?.ruling?.text : "";
    lines.push(`${id} (${e.role}, ${e.severity}, ${label}): ${message}` + (fix ? ` Fix: ${fix}` : "") + (must ? ` The arbiter ruled what must change: ${must}` : ""));
    if (isRestage(message) || isRestage(e.message)) restageIds.push(id);
  });
  if (restage === true && !restageIds.length) {
    throw new Error(
      "restage applies only to entries whose message starts `RESTAGE:`; none of " +
        `${ids.join(", ")} does. Leave restage out to redraw them as the findings ask`,
    );
  }
  const decidedLine = decided ? `\nDecided in issue thread ${decided.thread_id}: ${decided.text}` : "";
  const notes = clip(lines.join("\n"), LIMITS.redrawNotes - decidedLine.length) + decidedLine;
  // A restage amends the RESTAGE entries' rows with their reviewers' own fix;
  // the amended plan must pass the framing rules like a new plan, or nothing
  // changes.
  const restageMap: Record<string, Restage> = {};
  if (restage !== false) {
    for (const id of restageIds) {
      const label = paneOf.get(id)!;
      const f = latestFinding(run, id);
      const r = restageFromFinding(f?.message || ledger[id].message, f?.fix ?? "");
      const prev = restageMap[label];
      restageMap[label] = prev
        ? {
            ...(prev.shot || r.shot ? { shot: prev.shot ?? r.shot } : {}),
            camera_note: clip(`${prev.camera_note}; ${r.camera_note}`, LIMITS.message),
          }
        : r;
    }
  }
  const restaged = Object.keys(restageMap).length > 0;
  const plan = restaged ? applyRestage(oldPlan, restageMap) : oldPlan;
  if (restaged) assertShotPlanFraming(plan, "the restaged shot plan");
  const newRev = restaged ? (Number(run.shot_plan_rev) || 0) + 1 : Number(run.shot_plan_rev) || 0;
  if (restaged) putShotPlan(run.id, newRev, plan);
  const paneIds = [...new Set(ids.map((id) => paneOf.get(id)!))];
  const panes = placedPlan(run, plan).filter((p) => paneIds.includes(p.id));

  doc.redraw = {
    pane_ids: panes.map((p) => p.id),
    notes,
    ledger_ids: ids,
    ...(decided ? { thread_id: decided.thread_id } : {}),
    done: {},
    started_at: nowIso(),
  };
  putDrawing(doc);
  try {
    orchestrateSend(
      sid,
      artistRedrawBrief(
        run,
        panes,
        notes,
        (p) => firstDrawnByCast(plan, doc, p.id),
        restaged ? { before: oldPlan, restage: restageMap } : undefined,
        (p) => {
          const i = plan.findIndex((x) => x.id === p.id);
          return [lookLine(run, i, p.cast), ...objectLines(run, i)].filter(Boolean).join("\n") || null;
        },
      ),
    );
  } catch (e) {
    doc.redraw = null;
    putDrawing(doc);
    throw new Error(`the artist session could not be briefed: ${errMsg(e)}`);
  }
  // The run moves to the restaged plan only once the artist has it.
  if (restaged) {
    run.shot_plan_rev = newRev;
    doc.shot_plan_rev = newRev;
    putDrawing(doc);
  }
  // A fresh job: the artist's silent-turn count starts again.
  const entry = getSessionIndex(sid);
  if (entry) putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: Number(entry.progress_seq) || 0 });
  run.now = clip(`Redrawing ${panes.length} pane${panes.length === 1 ? "" : "s"}: ${paneIds.join(", ")}`, LIMITS.activityLine);
  bumpRunProgress(run);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(
    run.id,
    `Redraw asked (${by}): ${paneIds.join(", ")} for ${ids.join(", ")}` +
      (restaged ? ` (restaged ${Object.keys(restageMap).join(", ")}; shot plan r${newRev})` : ""),
    "info",
  );
  return {
    redraw: paneIds,
    ledger_ids: ids,
    ...(restaged ? { restaged: Object.keys(restageMap), shot_plan_rev: newRev } : {}),
  };
}

/// After the findings reviewer has triaged a write-mode review: every open
/// RESTAGE entry it found goes to the artist as one redraw, with no
/// orchestrator step. Returns the entries sent, or null.
/// `ruled` (an autonomous run): entries the arbiter kept open that no area
/// fix carries; they are redrawn too, with what it ruled.
export function autoRedrawRestage(run: Run, review: Review, ruled: string[] = []): string[] | null {
  if (runMode(run) !== "write" || !run.artist_session_id) return null;
  const ledger = ledgerLiteMap(run.id);
  if (run.closing) return null;
  const ids = [...new Set([...findingsLite(run.id, review.id).map((f) => f.ledger_id), ...ruled])].filter((id) => {
    const e = ledger[id];
    if (e && ruled.includes(id) && e.status === "open" && !e.pending_resolution) return true;
    return !!e && e.status === "open" && !e.pending_resolution && (isRestage(e.message) || isRestage(latestFinding(run, id)?.message ?? ""));
  });
  if (!ids.length) return null;
  if (getDrawing(run.id)?.redraw) {
    appendActivity(run.id, `RESTAGE entries ${ids.join(", ")} wait: a redraw is already under way`, "info");
    return null;
  }
  try {
    redrawLedger(run, ids, ruled.length ? undefined : true, "the plugin, after triage");
    return ids;
  } catch (e) {
    appendActivity(run.id, `The automatic redraw of ${ids.join(", ")} could not start: ${errMsg(e)}`, "failed");
    return null;
  }
}

const REDRAW_REFUSED_FIELDS = ["pane_ids", "notes"];

export function toolRedraw(args: any, context: any): unknown {
  if (isObj(args)) {
    for (const k of REDRAW_REFUSED_FIELDS) {
      if (k in args) {
        throw new Error(
          `${k} is not accepted: the orchestrator does not choose what is redrawn or why. Pass ledger_ids ` +
            "(OPEN ledger entries): the plugin derives the panes and gives the artist the findings' own " +
            "message and fix, verbatim",
        );
      }
    }
  }
  const a = argsOf(args, ["run_id", "ledger_ids", "restage"]);
  const { run } = writeRun(context, a, ["orchestrator"], "ask for a redraw");
  if (run.closing) throw new Error(`run ${run.id} is closing (${run.closing.reason}); no more redraws are made`);
  if (a.restage !== undefined && typeof a.restage !== "boolean") {
    throw new Error(
      "restage is true or false: the restage itself (shot size, camera) comes from the reviewer's " +
        "RESTAGE finding, never from the orchestrator",
    );
  }
  if (!Array.isArray(a.ledger_ids) || !a.ledger_ids.length) {
    throw new Error("ledger_ids is required: the OPEN ledger entries the redraw addresses");
  }
  const ids = (a.ledger_ids as unknown[]).map((v, i) => {
    const id = typeof v === "string" ? v.trim() : "";
    if (!id) throw new Error(`ledger_ids[${i}] must be a ledger id, e.g. "SB-F003"`);
    return id;
  });
  const out = redrawLedger(run, ids, a.restage as boolean | undefined, "the orchestrator");
  return {
    ...out,
    next:
      "The artist redraws them from the findings' own words; when every one is handed in the plugin " +
      "records one change and a change review follows. End your turn and wait.",
  };
}

// ── The artist's watchdog message ───────────────────────────────────────────
// The nudge itself is prompt.ts's `artistNudgeMessage`.

/// After a turn that handed a pane in with more still owed (a redraw), or a
/// silent image turn: hand the pane in if its image exists, else generate it.
export function artistContinueMessage(run: Run, pending: string[]): string {
  const out = `${panesDir(run.id)}/${pending[0]}.jpg`;
  const [first, ...rest] = convertCommands(run, "<image>", out);
  return (
    `Storyboarding run ${run.id}: your turn ended and pane ${pending[0]} is still owed. If you already ` +
    `generated ${pending[0]}, convert it and hand it in with sbr_pane_drawn; otherwise generate it now and ` +
    `end your turn. To hand it in: convert the image file whose name your image tool reported for ` +
    `${pending[0]} (only if you do not know it, the newest file in .peckboard/generated-images/ created ` +
    `after its brief, and LOOK at it to check it shows ${pending[0]}) to a JPEG of at most 1 MiB with ` +
    `run_command \`${first}\` (` +
    (rest.length ? `if that converter is missing, in order: ${rest.map((c) => `\`${c}\``).join(", then ")}; ` : "") +
    `the panes folder exists, never mkdir) and call ` +
    `sbr_pane_drawn({ run_id: "${run.id}", pane_id: "${pending[0]}", path: "${out}" }).`
  );
}

/// What a turn that handed a pane in gets when more is owed. In the first
/// pass that is the brief for the pane now current (the brief is sent here,
/// at the turn end, never from inside sbr_pane_drawn: a per-turn provider
/// would get it in the tool result and draw the next pane in the same turn,
/// which then ends with no turn end left to continue it). In a redraw, the
/// continue message.
export function artistNextMessage(run: Run, doc: DrawingDoc, pending: string[]): { text: string; brief: boolean } {
  if (!doc.redraw && doc.current) {
    const plan = currentShotPlan(run);
    const index = plan.findIndex((p) => p.id === doc.current);
    if (index >= 0) return { text: paneBrief(run, plan, doc, index), brief: true };
  }
  return { text: artistContinueMessage(run, pending), brief: false };
}

// ── Registry and schemas ────────────────────────────────────────────────────

export const WRITE_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_manuscript_set: toolManuscriptSet,
  sbr_shot_plan_set: toolShotPlanSet,
  sbr_draw_start: toolDrawStart,
  sbr_pane_drawn: toolPaneDrawn,
  sbr_redraw: toolRedraw,
};

export const WRITE_TOOL_NAMES = Object.keys(WRITE_TOOLS);

const WRITE_ONLY =
  " Write-mode runs only; the plugin resolves which run and role you are from the session you call it in.";

const RUN_ID = { type: "string", description: "The run id from your system prompt." };

export const WRITE_TOOL_SCHEMAS = [
  {
    name: "sbr_manuscript_set",
    description:
      "Register the chapter text you extracted from the source as a Markdown file in the run's folder " +
      `(e.g. .storyboards/<run id>/manuscript.md). The plugin reads it (at most ${LIMITS.manuscriptBytes} ` +
      "bytes, not empty) and moves the run to the shot plan." +
      WRITE_ONLY,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        path: { type: "string", description: "Folder-relative path of the .md file you wrote." },
        chars: { type: "integer", minimum: 1, description: "Characters of text in it, as you counted them." },
        title: { type: "string", description: `The chapter's title, when it has one (max ${LIMITS.title} characters).` },
      },
      required: ["run_id", "path", "chars"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_shot_plan_set",
    description:
      "Send the shot plan: one row per pane, in reading order. Each row names its beat, the manuscript " +
      "span it draws (character offsets of the manuscript file), the shot size, the cast, props and " +
      "dialogue, the action and the image prompt the artist draws from. Checked strictly; an error names " +
      "the exact field. Moves the run to the environment." +
      WRITE_ONLY,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        panes: {
          type: "array",
          description: `The rows, in order (max ${LIMITS.panes}).`,
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: `Pane id, e.g. "S1-01" (max ${LIMITS.paneLabel} characters; letters, digits, '-', '_', '.'). It is the pane's label and its image file name.`,
              },
              beat: { type: "string", description: `The story beat (max ${LIMITS.summary} characters).` },
              manuscript_span: {
                type: "object",
                description: "Character offsets in the manuscript file, end exclusive.",
                properties: { start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 } },
                required: ["start", "end"],
                additionalProperties: false,
              },
              shot: { type: "string", enum: [...SHOT_SIZES], description: "Shot size." },
              camera_id: { type: "string", description: "Environment camera id, once the environment exists (omit or null when there is none)." },
              room_id: { type: "string", description: "Environment room id (omit or null when there is none)." },
              cast: { type: "array", items: { type: "string" }, description: "Environment character ids in the pane." },
              props: { type: "array", items: { type: "string" }, description: "Environment item ids in the pane." },
              dialogue: {
                type: "array",
                description: "Lines spoken in the pane.",
                items: {
                  type: "object",
                  properties: { speaker: { type: "string" }, line: { type: "string" } },
                  required: ["speaker", "line"],
                  additionalProperties: false,
                },
              },
              action: { type: "string", description: `What happens (max ${LIMITS.message} characters).` },
              prompt: { type: "string", description: `The image prompt for the artist (max ${LIMITS.evidence} characters).` },
              motivation: {
                type: "string",
                enum: [...MOTIVATIONS],
                description:
                  `Why a tight pane (ECU, CU, MCU) is tight on purpose. Unmotivated close-ups are limited: at ` +
                  `most ${Math.round(MAX_UNMOTIVATED_TIGHT_SHARE * 100)}% of the panes, at most ${MAX_UNMOTIVATED_TIGHT_RUN} in a row within a scene, and none before the scene's first ` +
                  "MS or wider shot. pov and direct_address also allow the character to look into the lens.",
              },
            },
            required: ["id", "beat", "manuscript_span", "shot", "action", "prompt"],
            additionalProperties: false,
          },
        },
      },
      required: ["run_id", "panes"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_draw_start",
    description:
      "Start drawing: needs a shot plan and a committed environment model. The plugin creates the artist " +
      "session with the run's artist model and briefs it one pane at a time; when every pane is drawn it " +
      "registers them and starts round 1 by itself." +
      WRITE_ONLY,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        converter: {
          type: "string",
          enum: [...CONVERTERS],
          description:
            "The image converter you found on this machine: the FIRST line printed by " +
            "`sh -c 'for t in magick convert ffmpeg; do command -v \"$t\"; done; true'` (its last path " +
            "part). Omit it when none was found. The artist is told to use only this one.",
        },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_pane_drawn",
    description:
      "For the artist: hand in the drawn image of the pane you were briefed on (or of a pane in a redraw). " +
      "The image must be under .storyboards/<run id>/panes/, PNG, JPEG or WEBP, at most " +
      `${LIMITS.imageBytes} bytes. The plugin stores it and sends the next pane's brief.` +
      WRITE_ONLY,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        pane_id: { type: "string", description: "The pane id from your brief." },
        path: { type: "string", description: "Folder-relative path of the image file." },
      },
      required: ["run_id", "pane_id", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_redraw",
    description:
      "After round 1: re-send OPEN ledger entries to the artist as a redraw. You name only the entries; the " +
      "plugin derives the panes from them and gives the artist each finding's own message and fix, verbatim " +
      "— you never choose what is redrawn or why. Open RESTAGE entries are already sent by the plugin itself " +
      "once the findings reviewer has triaged a round, so this is for re-sending. Each redrawn pane replaces " +
      "the old image; when all are in, the plugin records ONE change covering them and a change review " +
      "follows, so do not call sbr_submit_change for them. A `RESTAGE:` entry restages its pane's shot-plan " +
      "row from the reviewer's fix (camera note, shot size) as a new shot-plan revision, which must pass " +
      "the framing rules of sbr_shot_plan_set, or nothing changes. `pane_ids` and `notes` are refused." +
      WRITE_ONLY,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        ledger_ids: {
          type: "array",
          items: { type: "string" },
          description: 'OPEN ledger entries on panes, e.g. ["SB-F003"]. Any other status is refused.',
        },
        restage: {
          type: "boolean",
          description:
            "Optional. Left out: RESTAGE entries restage their pane from their own fix. true: the same, " +
            "refused when no entry starts `RESTAGE:`. false: redraw without changing the shot plan.",
        },
      },
      required: ["run_id", "ledger_ids"],
      additionalProperties: false,
    },
  },
];
