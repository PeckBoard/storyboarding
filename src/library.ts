// Reference export / import for later chapters (docs/WRITER.md, Reference
// Library). A finished (or running) run's cast, heights, look timeline,
// canonical pane images, reference sheets, style notes and environment model
// are exported as `.storyboards/library/<name>/library.json`; a new run started
// with `inherit: "<name>"` begins from them.
//
// The plugin has `files-read` but no file-write capability, so it cannot write
// the file itself: `sbr_export` keeps the library in the plugin store
// (`library/<folder>:<name>`, which `inherit` reads first) and answers with the
// `path` and the `json`, which the orchestrator writes with its own file tool.
// `inherit` falls back to reading the file, so a library written by hand or
// copied from another folder works too. Nothing big is copied: image paths stay
// folder-relative.

import { hostCall } from "peckboard-plugin-sdk";
import { applyEnvPatch } from "./env";
import { storeList, writeFile } from "./host";
import { isFrozen } from "./legacy";
import { LOCK_MS, runLocked } from "./lock";
import { type LookState, type LookTimeline, LOOK_FIELDS, emptyLooks, getLooks, parseLookState, putLooks } from "./looks";
import { workDir } from "./runs";
import { callerOf, runOfSession } from "./sessionTools";
import {
  appendActivity,
  assertFits,
  getDoc,
  getDrawing,
  getEnv,
  getImageMeta,
  getLedger,
  getPanes,
  getShotPlan,
  nowIso,
  putDoc,
  putEnv,
  requireRun,
} from "./store";
import { type EnvModel, type Pane, type Run, LIMITS, emptyEnv, runMode } from "./types";
import { argsOf, assertRelPath, intArg, isObj, onlyKeys, optString, reqNum, reqString, str } from "./validate";
import { errMsg } from "./verdict";

export const LIBRARY = "library";
export const LIBRARY_FORMAT = "storyboards-library";
export const LIBRARY_VERSION = 1;
export const LIBRARY_DIR = ".storyboards/library";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function libraryName(v: unknown, field = "name"): string {
  const s = str(v);
  if (!s) throw new Error(`${field} is required: a library name (letters, digits, '-', '_'; max 64)`);
  if (!NAME.test(s)) {
    throw new Error(`${field} '${s}' must be letters, digits, '-' or '_' starting with a letter or digit (max 64)`);
  }
  return s;
}

export function libraryPath(name: string): string {
  return `${LIBRARY_DIR}/${name}/library.json`;
}

function libraryKey(folderId: string, name: string): string {
  return `${folderId}:${name}`;
}

export interface LibraryCast {
  id: string;
  name: string;
  heightM: number;
  colour: string;
  build_notes: string;
}

export interface Library {
  format: typeof LIBRARY_FORMAT;
  version: number;
  name: string;
  source_run_id: string;
  chapter_title: string;
  exported_at: string;
  cast: LibraryCast[];
  /// Character id → the final state and the whole timeline.
  looks: Record<string, { final: LookState; timeline: LookState[] }>;
  /// Character id → per look state, the first accepted pane showing it.
  canonical_panes: Record<string, { from_pane: number; pane: string; path: string }[]>;
  references: string[];
  reference_sheets: string[];
  style: { references: string[]; notes: string };
  /// The latest committed environment model in `sbr_env_upsert` form, with
  /// set states (and door states) at their FINAL values, keyed at pane 0, and
  /// no per-pane positions or cameras (a new chapter places its own).
  environment: Record<string, unknown> | null;
}

// ── Export ──────────────────────────────────────────────────────────────────

function finalOf(byPane: Record<string, string> | undefined): string | null {
  const keys = Object.keys(byPane ?? {}).map(Number).filter(Number.isInteger).sort((a, b) => a - b);
  return keys.length ? (byPane as Record<string, string>)[String(keys[keys.length - 1])] : null;
}

function envForLibrary(model: EnvModel): Record<string, unknown> {
  return {
    rooms: model.rooms.map((r) => ({ id: r.id, name: r.name, x: r.x, y: r.y, w: r.w, h: r.h, level: r.level })),
    walls: model.walls.map((w) => ({ id: w.id, x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, height: w.height })),
    doors: model.doors.map((d) => {
      const last = finalOf(d.statesByPane);
      return {
        id: d.id,
        kind: d.kind,
        x1: d.x1,
        y1: d.y1,
        x2: d.x2,
        y2: d.y2,
        ...(last !== null ? { statesByPane: { "0": last } } : {}),
      };
    }),
    items: model.items.map((i) => {
      const moved = i.positionsByPane ? Object.keys(i.positionsByPane).map(Number).sort((a, b) => a - b) : [];
      const at = moved.length ? i.positionsByPane![String(moved[moved.length - 1])] : null;
      return {
        id: i.id,
        name: i.name,
        room: i.room,
        x: at ? at.x : i.x,
        y: at ? at.y : i.y,
        w: i.w,
        d: i.d,
        h: i.h,
        rotationDeg: i.rotationDeg,
        source: i.source,
        provisional: i.provisional,
      };
    }),
    characters: model.characters.map((c) => ({ id: c.id, name: c.name, heightM: c.heightM, colour: c.colour })),
    set_states: model.setStates.map((s) => {
      const last = finalOf(s.valuesByPane);
      return {
        id: s.id,
        label: s.label,
        ...(last !== null ? { valuesByPane: { "0": last } } : {}),
        ...(s.motivatedBy ? { motivatedBy: s.motivatedBy } : {}),
      };
    }),
  };
}

/// Per pane index: its label, image path and cast, for the canonical panes.
function paneRows(run: Run, model: EnvModel | null): { index: number; label: string; path: string | null; cast: string[] }[] {
  if (runMode(run) === "write") {
    const plan = getShotPlan(run.id, Number(run.shot_plan_rev) || 0) ?? [];
    const drawn = getDrawing(run.id)?.drawn ?? {};
    return plan.map((p, index) => ({ index, label: p.id, path: drawn[p.id]?.path ?? null, cast: p.cast }));
  }
  return getPanes(run.id, run.sb_rev).map((p) => ({
    index: p.index,
    label: p.label,
    path: p.image_path ?? p.page_image_path ?? null,
    cast: Object.keys(model?.positions?.[String(p.index)] ?? {}),
  }));
}

function sheetsOf(run: Run, ids: string[]): string[] {
  const keys = ids.map((c) => c.toLowerCase()).filter((c) => c.length >= 3);
  return run.references.filter((r) => {
    const n = (r.split("/").pop() ?? r).toLowerCase();
    return /sheet/.test(n) || keys.some((k) => n.includes(k));
  });
}

export function buildLibrary(run: Run, name: string): Library {
  const model = Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null;
  const looksDoc = getLooks(run.id);
  const timeline: LookTimeline = (looksDoc?.rev ? looksDoc.committed : null) ?? looksDoc?.draft ?? {};
  const ids = [...new Set([...(model?.characters ?? []).map((c) => c.id), ...Object.keys(timeline)])];
  const cast: LibraryCast[] = ids.map((id) => {
    const c = model?.characters.find((x) => x.id === id);
    const states = timeline[id] ?? [];
    const last = states[states.length - 1];
    return {
      id,
      name: c?.name ?? id,
      heightM: c?.heightM ?? 1.75,
      colour: c?.colour ?? "",
      build_notes: last?.build_notes ?? "",
    };
  });
  const looks: Library["looks"] = {};
  for (const [id, states] of Object.entries(timeline)) {
    if (states.length) looks[id] = { final: states[states.length - 1], timeline: states };
  }

  // A pane is accepted when no BLOCKER or MAJOR finding is still open on it.
  const open = new Set(
    Object.values(getLedger(run.id).entries)
      .filter((e) => (e.severity === "BLOCKER" || e.severity === "MAJOR") && !["fixed", "waived", "resolved-by-evidence"].includes(e.status))
      .map((e) => e.pane),
  );
  const rows = paneRows(run, model);
  const canonical: Library["canonical_panes"] = {};
  for (const [id, states] of Object.entries(timeline)) {
    const out: { from_pane: number; pane: string; path: string }[] = [];
    states.forEach((s, i) => {
      const until = i + 1 < states.length ? states[i + 1].from_pane : Infinity;
      const hit = rows.find(
        (r) => r.index >= s.from_pane && r.index < until && r.path && !open.has(r.index) && r.cast.some((c) => c.toLowerCase() === id.toLowerCase()),
      );
      if (hit) out.push({ from_pane: s.from_pane, pane: hit.label, path: hit.path as string });
    });
    if (out.length) canonical[id] = out;
  }
  const style = run.references.filter((r) => /style/i.test(r.split("/").pop() ?? r));
  return {
    format: LIBRARY_FORMAT,
    version: LIBRARY_VERSION,
    name,
    source_run_id: run.id,
    chapter_title: run.title,
    exported_at: nowIso(),
    cast,
    looks,
    canonical_panes: canonical,
    references: [...run.references],
    reference_sheets: sheetsOf(run, ids),
    style: {
      references: style,
      notes: style.length ? `Style notes: ${style.join(", ")}` : "",
    },
    environment: model ? envForLibrary(model) : null,
  };
}

/// Build, check and keep a library; the answer carries the file to write.
export function exportLibrary(run: Run, rawName: unknown, by: string): { name: string; path: string; json: string; library: Library } {
  const name = libraryName(rawName);
  const library = buildLibrary(run, name);
  // What is kept must load back: the same strict check inherit runs.
  parseLibrary(JSON.parse(JSON.stringify(library)));
  const key = libraryKey(run.folder_id, name);
  assertFits(LIBRARY, key, library);
  putDoc(LIBRARY, key, library);
  appendActivity(run.id, `Reference library '${name}' exported by ${by}`, "info");
  return { name, path: libraryPath(name), json: JSON.stringify(library, null, 2), library };
}

export function toolExport(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "name"]);
  const { run } = runOfSession(context, ["orchestrator"], "export the reference library");
  const named = str(a.run_id);
  if (!named) throw new Error("run_id is required");
  if (named !== run.id) throw new Error(`this session belongs to run ${run.id} and cannot export run ${named}`);
  const out = exportLibrary(run, a.name, "the orchestrator");
  return {
    name: out.name,
    path: out.path,
    json: out.json,
    cast: out.library.cast.length,
    next:
      `Write \`json\` to ${out.path} with write_file exactly as given (the plugin cannot write files). ` +
      `A later run inherits it with sbr_start({ …, inherit: "${out.name}" }).`,
  };
}

// ── The current drawings as files ───────────────────────────────────────────

const quoted = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/// A pane's label as a file name of its own.
function fileNames(panes: Pane[]): string[] {
  const used = new Set<string>();
  return panes.map((p) => {
    const ext = /\.[A-Za-z0-9]{1,5}$/.exec(p.image_path ?? "")?.[0].toLowerCase() ?? "";
    const base = p.label.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[.-]+/, "") || `pane-${p.index}`;
    const name = used.has(`${base}${ext}`.toLowerCase()) ? `${base}-${p.index}${ext}` : `${base}${ext}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/// A script that copies each pane's own file into a new folder. It touches no
/// source, never writes into a folder that exists, and leaves out a file whose
/// size is not that of the image the run holds.
function copyScript(panes: Pane[], names: string[], dir: string): string {
  return [
    "#!/bin/sh",
    "# Copies the current drawing of every pane; the sources stay as they are.",
    `d=${quoted(dir)}`,
    'if [ -e "$d" ]; then echo "$d exists already; nothing was copied"; exit 1; fi',
    'mkdir -p "$d" || exit 1',
    "n=0; bad=0",
    "c() {",
    '  if [ -f "$1" ] && s=$(wc -c < "$1") && [ $(( (s + 2) / 3 * 4 )) -eq "$3" ] && cp -p "$1" "$d/$2"; then n=$((n + 1))',
    '  else bad=$((bad + 1)); echo "NOT COPIED $2: $1 is missing or is not the image the run holds"; fi',
    "}",
    ...panes.map((p, i) => `c ${quoted(p.image_path!)} ${quoted(names[i])} ${getImageMeta(p.image!)?.base64_len ?? 0}`),
    `echo "$n of ${panes.length} copied to $d"`,
    '[ "$bad" -eq 0 ]',
    "",
  ].join("\n");
}

/// `sbr_files`: which file is each pane's drawing in a storyboard revision.
/// Read-only for the run, whatever its status.
export function toolFiles(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "sb_rev"]);
  const { sid, entry } = callerOf(context);
  const run = requireRun(reqString(a, "run_id", 80));
  if (entry && entry.run_id !== run.id) throw new Error(`this session belongs to run ${entry.run_id}, not to ${run.id}`);
  const now = Number(run.sb_rev) || 0;
  if (now < 1) throw new Error(`run ${run.id} has no storyboard yet`);
  const rev = intArg(a, "sb_rev", 1, now) ?? now;
  const all = getPanes(run.id, rev);
  if (!all.length) throw new Error(`run ${run.id} has no storyboard r${rev}`);
  const own = all.filter((p) => p.image && p.image_path);
  const names = fileNames(own);
  const without = all.filter((p) => !p.image || !p.image_path).map((p) => p.label);
  const dir = `${workDir(run.id)}/final-r${rev}`;
  const out = {
    run_id: run.id,
    sb_rev: rev,
    ...(rev === now ? {} : { note: `not the newest storyboard: that is r${now}` }),
    panes: all.length,
    files: Object.fromEntries(own.map((p) => [p.label, p.image_path])),
    ...(without.length ? { no_file_of_their_own: without } : {}),
  };
  // A file goes into the folder of the session that calls: only the run's own
  // sessions are in the run's folder for certain.
  if (!own.length || !(entry || sid === run.session_id) || isFrozen(run.id)) return out;
  const script = `${dir}.sh`;
  runLocked(run.id, LOCK_MS.call, () => writeFile(script, copyScript(own, names, dir)));
  return {
    ...out,
    script,
    next: `To have them in one new folder, ${dir}/, one file per pane label: run_command \`sh ${script}\`. It only copies; it stops when that folder exists, and it names every file it left out.`,
  };
}

/// `POST export` from the page: `{ id, name }`.
export function exportFromPage(body: any, by: string): unknown {
  if (!isObj(body)) throw new Error("the body must be an object { id, name }");
  onlyKeys(body, ["id", "name"], "body");
  const run = requireRun(body.id);
  const out = exportLibrary(run, body.name, by);
  return { name: out.name, path: out.path, json: out.json, cast: out.library.cast.length };
}

// ── Import ──────────────────────────────────────────────────────────────────

const TOP = [
  "format",
  "version",
  "name",
  "source_run_id",
  "chapter_title",
  "exported_at",
  "cast",
  "looks",
  "canonical_panes",
  "references",
  "reference_sheets",
  "style",
  "environment",
];

const ENV_KEYS = ["rooms", "walls", "doors", "items", "characters", "set_states"];

function pathList(v: unknown, where: string, limit: number): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${where} must be an array of folder-relative paths`);
  if (v.length > limit) throw new Error(`${where} has ${v.length} entries, over the limit of ${limit}`);
  return v.map((p, i) => assertRelPath(`${where}[${i}]`, p));
}

/// Check a library document strictly. Every error names the JSON path.
export function parseLibrary(raw: unknown, where = "library"): Library {
  if (!isObj(raw)) throw new Error(`${where} must be a JSON object`);
  onlyKeys(raw, TOP, where);
  if (raw.format !== LIBRARY_FORMAT) throw new Error(`${where}.format must be "${LIBRARY_FORMAT}"`);
  if (raw.version !== LIBRARY_VERSION) throw new Error(`${where}.version must be ${LIBRARY_VERSION}; got ${JSON.stringify(raw.version)}`);
  const name = libraryName(raw.name, `${where}.name`);
  const source = reqString(raw, "source_run_id", 80, where);
  const title = optString(raw, "chapter_title", LIMITS.title, where);
  const at = optString(raw, "exported_at", 40, where);

  if (!Array.isArray(raw.cast)) throw new Error(`${where}.cast must be an array`);
  if (raw.cast.length > LIMITS.characters) throw new Error(`${where}.cast has ${raw.cast.length} entries, over ${LIMITS.characters}`);
  const cast: LibraryCast[] = raw.cast.map((c: unknown, i: number) => {
    const w = `${where}.cast[${i}]`;
    if (!isObj(c)) throw new Error(`${w} must be an object`);
    onlyKeys(c, ["id", "name", "heightM", "colour", "build_notes"], w);
    const id = reqString(c, "id", LIMITS.envId, w);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(id)) throw new Error(`${w}.id '${id}' is not an id`);
    return {
      id,
      name: reqString(c, "name", LIMITS.envName, w),
      heightM: reqNum(c, "heightM", 0.2, 5, w),
      colour: optString(c, "colour", 40, w),
      build_notes: optString(c, "build_notes", 600, w),
    };
  });
  const ids = new Set<string>();
  for (const c of cast) {
    if (ids.has(c.id)) throw new Error(`${where}.cast has '${c.id}' twice`);
    ids.add(c.id);
  }

  if (!isObj(raw.looks)) throw new Error(`${where}.looks must be an object of character id → { final, timeline }`);
  const looks: Library["looks"] = {};
  for (const [id, v] of Object.entries(raw.looks)) {
    const w = `${where}.looks.${id}`;
    if (!ids.has(id)) throw new Error(`${w} names a character that is not in cast`);
    if (!isObj(v)) throw new Error(`${w} must be { final, timeline }`);
    onlyKeys(v, ["final", "timeline"], w);
    if (!Array.isArray(v.timeline) || !v.timeline.length) throw new Error(`${w}.timeline must be a non-empty array of look states`);
    const timeline = v.timeline.map((s: unknown, i: number) => parseLookState(s, LIMITS.panes, `${w}.timeline[${i}]`));
    looks[id] = { final: parseLookState(v.final, LIMITS.panes, `${w}.final`), timeline };
  }

  if (!isObj(raw.canonical_panes)) throw new Error(`${where}.canonical_panes must be an object`);
  const canonical: Library["canonical_panes"] = {};
  for (const [id, v] of Object.entries(raw.canonical_panes)) {
    const w = `${where}.canonical_panes.${id}`;
    if (!ids.has(id)) throw new Error(`${w} names a character that is not in cast`);
    if (!Array.isArray(v)) throw new Error(`${w} must be an array`);
    canonical[id] = v.map((e: unknown, i: number) => {
      const ww = `${w}[${i}]`;
      if (!isObj(e)) throw new Error(`${ww} must be { from_pane, pane, path }`);
      onlyKeys(e, ["from_pane", "pane", "path"], ww);
      const from = e.from_pane;
      if (!Number.isInteger(from) || from < 0) throw new Error(`${ww}.from_pane must be a pane index`);
      return { from_pane: from, pane: reqString(e, "pane", LIMITS.paneLabel, ww), path: assertRelPath(`${ww}.path`, e.path) };
    });
  }

  const references = pathList(raw.references, `${where}.references`, LIMITS.references);
  const sheets = pathList(raw.reference_sheets, `${where}.reference_sheets`, LIMITS.references);
  if (!isObj(raw.style)) throw new Error(`${where}.style must be { references, notes }`);
  onlyKeys(raw.style, ["references", "notes"], `${where}.style`);
  const style = {
    references: pathList(raw.style.references, `${where}.style.references`, LIMITS.references),
    notes: optString(raw.style, "notes", LIMITS.note, `${where}.style`),
  };

  let environment: Record<string, unknown> | null = null;
  if (raw.environment !== null && raw.environment !== undefined) {
    if (!isObj(raw.environment)) throw new Error(`${where}.environment must be an object or null`);
    onlyKeys(raw.environment, ENV_KEYS, `${where}.environment`);
    // The same strict reader sbr_env_upsert uses; pane-keyed states sit at 0.
    try {
      applyEnvPatch(emptyEnv("library", 1, ""), raw.environment, { paneCount: 1, fields: ENV_KEYS });
    } catch (e) {
      throw new Error(`${where}.environment: ${errMsg(e)}`);
    }
    environment = raw.environment;
  }
  return {
    format: LIBRARY_FORMAT,
    version: LIBRARY_VERSION,
    name,
    source_run_id: source,
    chapter_title: title,
    exported_at: at,
    cast,
    looks,
    canonical_panes: canonical,
    references,
    reference_sheets: sheets,
    style,
    environment,
  };
}

/// Find a library for a folder: the plugin store first (what `sbr_export`
/// kept), else `.storyboards/library/<name>/library.json` in the folder.
export function loadLibrary(folderId: string, rawName: unknown): Library {
  const name = libraryName(rawName, "inherit");
  const kept = getDoc(LIBRARY, libraryKey(folderId, name));
  if (isObj(kept)) return parseLibrary(kept, `library '${name}'`);
  const path = libraryPath(name);
  let text = "";
  try {
    const r = hostCall("peckboard_read_file", { path });
    text = typeof r?.content === "string" ? r.content : "";
  } catch (e) {
    throw new Error(
      `inherit: library '${name}' does not exist in this folder (not exported here, and ${path} could not be ` +
        `read: ${errMsg(e)})`,
    );
  }
  if (!text.trim()) throw new Error(`inherit: library '${name}' does not exist in this folder (${path} is missing or empty)`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`inherit: ${path} is not valid JSON: ${errMsg(e)}`);
  }
  const lib = parseLibrary(raw, path);
  if (lib.name !== name) throw new Error(`inherit: ${path} says its name is '${lib.name}', not '${name}'`);
  return lib;
}

/// Seed a freshly created run from a library: the environment draft (r1) and
/// each character's final look at pane 0. References are merged by the caller
/// before the run is written.
export function seedFromLibrary(run: Run, lib: Library): void {
  const at = nowIso();
  if (lib.environment) {
    const base = emptyEnv(run.id, 1, at);
    const env = applyEnvPatch(base, lib.environment, { paneCount: 1, fields: ENV_KEYS }).model;
    // Cast heights win over the environment's copy (they are the library's).
    for (const c of lib.cast) {
      const i = env.characters.findIndex((x) => x.id === c.id);
      const row = { id: c.id, name: c.name, heightM: c.heightM, colour: c.colour };
      if (i >= 0) env.characters[i] = row;
      else env.characters.push(row);
    }
    env.committed = false;
    putEnv(env);
  } else if (lib.cast.length) {
    const env = emptyEnv(run.id, 1, at);
    env.characters = lib.cast.map((c) => ({ id: c.id, name: c.name, heightM: c.heightM, colour: c.colour }));
    putEnv(env);
  }
  const doc = emptyLooks(run.id);
  for (const [id, v] of Object.entries(lib.looks)) {
    const s: LookState = { ...v.final, from_pane: 0, cite: `inherited from ${lib.name}` };
    for (const f of LOOK_FIELDS) s[f] = s[f] ?? "";
    doc.draft[id] = [s];
  }
  doc.dirty = Object.keys(doc.draft).length > 0;
  doc.inherited_from = lib.name;
  putLooks(doc);
  appendActivity(
    run.id,
    `Inherited library '${lib.name}' (from run ${lib.source_run_id}${lib.chapter_title ? `, ${lib.chapter_title}` : ""}): ` +
      `${lib.cast.length} characters${lib.environment ? ", environment draft r1" : ""}`,
    "info",
  );
}

/// The libraries a folder has, for the page's Inherit dropdown: what was
/// exported here (store) plus the library files its file listing found.
export function folderLibraries(folderId: string, listed: string[] = []): { name: string; path: string; kept: boolean }[] {
  const out = new Map<string, { name: string; path: string; kept: boolean }>();
  let kept: { key: string }[] = [];
  try {
    kept = storeList(LIBRARY);
  } catch (_e) {
    kept = [];
  }
  for (const { key } of kept) {
    if (!key.startsWith(`${folderId}:`)) continue;
    const name = key.slice(folderId.length + 1);
    if (NAME.test(name)) out.set(name, { name, path: libraryPath(name), kept: true });
  }
  for (const p of listed) {
    const m = /^\.storyboards\/library\/([^/]+)\/library\.json$/.exec(p);
    if (m && NAME.test(m[1]) && !out.has(m[1])) out.set(m[1], { name: m[1], path: p, kept: false });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const LIBRARY_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_export: toolExport,
  sbr_files: toolFiles,
};

export const LIBRARY_TOOL_SCHEMAS = [
  {
    name: "sbr_export",
    description:
      "Export this run's references for later chapters as a library: the cast (ids, names, heights, build " +
      "notes), each character's final look and full look timeline, the first accepted pane per character per " +
      "look, the reference sheets and style notes, and the latest environment model (set states at their final " +
      "values). The plugin keeps it and answers with `path` (.storyboards/library/<name>/library.json) and " +
      "`json`: write the json to that path with write_file. A new run inherits it with sbr_start inherit. " +
      "For the orchestrator.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run id from your system prompt." },
        name: { type: "string", description: "Library name: letters, digits, '-', '_' (max 64), e.g. \"book-1\"." },
      },
      required: ["run_id", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_files",
    description:
      "Which file is the CURRENT drawing of each pane: pane label → folder-relative path, for the newest storyboard " +
      "revision or an older one. An accepted fix lives in fixes/ beside the rejected ones, and panes/ keeps the first " +
      "drawing, so the folders alone do not tell. Called from a session of the run it also writes a script that copies " +
      "them into a new folder, one file per pane label, and leaves every source as it is. Works on a closed run and " +
      "changes nothing in it.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run id." },
        sb_rev: { type: "integer", minimum: 1, description: "Storyboard revision (default: the newest)." },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
];
