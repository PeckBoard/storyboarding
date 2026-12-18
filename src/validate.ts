// Strict argument validation shared by the reviewer and intake tools. Every
// error names the JSON path, the limit or the allowed values, so an agent can
// correct its call from the message alone (PLAN.md, MCP Tools). Pure.


import { type RunMode, type RunSource, LIMITS, RUN_MODES, SOURCE_EXTENSIONS } from "./types";
export function isObj(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/// The tool's arguments, refusing an unknown key by name.
export function argsOf(args: unknown, allowed: string[]): Record<string, any> {
  const a = args === undefined || args === null ? {} : args;
  if (!isObj(a)) throw new Error("arguments must be an object");
  for (const k of Object.keys(a)) {
    if (!allowed.includes(k)) {
      throw new Error(`unknown argument ${k}; this tool takes only: ${allowed.join(", ") || "none"}`);
    }
  }
  return a;
}

/// Refuse an unknown key inside a nested object, naming its path.
export function onlyKeys(obj: Record<string, any>, allowed: string[], where: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      throw new Error(`unknown field ${where}.${k}; ${where} takes only: ${allowed.join(", ")}`);
    }
  }
}

export function reqString(a: Record<string, any>, name: string, max: number, where = ""): string {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) throw new Error(`${path} is required`);
  if (typeof v !== "string") throw new Error(`${path} must be a string`);
  const s = v.trim();
  if (!s) throw new Error(`${path} must not be empty`);
  if (s.length > max) throw new Error(`${path} is ${s.length} characters, over the limit of ${max}`);
  return s;
}

export function optString(a: Record<string, any>, name: string, max: number, where = ""): string {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string") throw new Error(`${path} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new Error(`${path} is ${s.length} characters, over the limit of ${max}`);
  return s;
}

export function optBool(a: Record<string, any>, name: string, def = false, where = ""): boolean {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return def;
  if (typeof v !== "boolean") throw new Error(`${path} must be true or false`);
  return v;
}

export function intArg(
  a: Record<string, any>,
  name: string,
  min: number,
  max: number,
  where = "",
): number | null {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${path} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

/// A finite number in range, or null when it is absent.
export function numArg(
  a: Record<string, any>,
  name: string,
  min: number,
  max: number,
  where = "",
): number | null {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${path} must be a number`);
  if (v < min || v > max) throw new Error(`${path} is ${v}; it must be a number from ${min} to ${max}`);
  return v;
}

export function reqNum(a: Record<string, any>, name: string, min: number, max: number, where = ""): number {
  const path = where ? `${where}.${name}` : name;
  if (a[name] === undefined || a[name] === null) {
    throw new Error(`${path} is required: a number from ${min} to ${max}`);
  }
  return numArg(a, name, min, max, where) as number;
}

/// An id of an environment entry (`W-12`, `HV-03`, `mara`).
export function idArg(a: Record<string, any>, name: string, where = ""): string {
  const path = where ? `${where}.${name}` : name;
  const s = reqString(a, name, LIMITS.envId, where);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(s)) {
    throw new Error(
      `${path} must be an id of letters, digits, '-', '_', '.' or ':' starting with a letter, a ` +
        `digit or '_' ('${s}')`,
    );
  }
  return s;
}

/// An array of objects, each checked by `read`, naming the index in an error.
export function rowsArg<T>(
  a: Record<string, any>,
  name: string,
  limit: number,
  read: (entry: Record<string, any>, where: string) => T,
): T[] {
  const v = a[name];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${name} must be an array of objects`);
  if (v.length > limit) throw new Error(`${name} has ${v.length} entries, over the limit of ${limit}`);
  return v.map((e, i) => {
    if (!isObj(e)) throw new Error(`${name}[${i}] must be an object`);
    return read(e, `${name}[${i}]`);
  });
}

/// An object keyed by PANE INDEX, each value checked by `read`. A key that is
/// not a pane index of the storyboard is refused by name.
export function paneKeyedArg<T>(
  a: Record<string, any>,
  name: string,
  paneCount: number,
  read: (value: unknown, where: string) => T,
): Record<string, T> {
  const v = a[name];
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new Error(`${name} must be an object of pane index → value`);
  const keys = Object.keys(v);
  if (keys.length > LIMITS.panes) {
    throw new Error(`${name} has ${keys.length} panes, over the limit of ${LIMITS.panes}`);
  }
  const out: Record<string, T> = {};
  for (const k of keys) {
    const n = Number(k);
    if (!Number.isInteger(n) || n < 0 || (paneCount > 0 && n >= paneCount)) {
      throw new Error(
        `${name} has the key '${k}', which is not a pane index` +
          (paneCount > 0 ? ` from 0 to ${paneCount - 1}` : ""),
      );
    }
    out[String(n)] = read(v[k], `${name}[${k}]`);
  }
  return out;
}

/// A short text value of a pane-keyed map (a set-state value, a door state).
export function shortText(value: unknown, max: number, where: string): string {
  if (typeof value !== "string") throw new Error(`${where} must be a string`);
  const s = value.trim();
  if (!s) throw new Error(`${where} must not be empty`);
  if (s.length > max) throw new Error(`${where} is ${s.length} characters, over the limit of ${max}`);
  return s;
}


export function reqInt(a: Record<string, any>, name: string, min: number, max: number, where = ""): number {
  const path = where ? `${where}.${name}` : name;
  if (a[name] === undefined || a[name] === null) throw new Error(`${path} is required`);
  return intArg(a, name, min, max, where) as number;
}

export function enumArg<T extends string>(
  a: Record<string, any>,
  name: string,
  values: readonly T[],
  where = "",
): T | null {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    throw new Error(`${path} must be one of ${values.join(", ")}; got ${JSON.stringify(v)}`);
  }
  return v as T;
}

export function reqEnum<T extends string>(
  a: Record<string, any>,
  name: string,
  values: readonly T[],
  where = "",
): T {
  const path = where ? `${where}.${name}` : name;
  if (a[name] === undefined || a[name] === null || a[name] === "") {
    throw new Error(`${path} is required and must be one of ${values.join(", ")}`);
  }
  return enumArg(a, name, values, where) as T;
}

/// A list of whole numbers in range, deduplicated and ascending.
export function intList(
  a: Record<string, any>,
  name: string,
  min: number,
  max: number,
  limit: number,
  where = "",
): number[] {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${path} must be an array of whole numbers`);
  if (v.length > limit) throw new Error(`${path} has ${v.length} entries, over the limit of ${limit}`);
  const out = new Set<number>();
  for (const [i, n] of v.entries()) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
      throw new Error(
        `${path}[${i}] must be a whole number from ${min} to ${max}; got ${JSON.stringify(n)}`,
      );
    }
    out.add(n);
  }
  return [...out].sort((x, y) => x - y);
}

/// A list of short ids (item ids, set-state ids, role ids).
export function idList(a: Record<string, any>, name: string, limit: number, maxLen = 80, where = ""): string[] {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${path} must be an array of ids`);
  if (v.length > limit) throw new Error(`${path} has ${v.length} entries, over the limit of ${limit}`);
  const out: string[] = [];
  for (const [i, id] of v.entries()) {
    if (typeof id !== "string" || !id.trim()) throw new Error(`${path}[${i}] must be a non-empty id`);
    const s = id.trim();
    if (s.length > maxLen) {
      throw new Error(`${path}[${i}] is ${s.length} characters, over the limit of ${maxLen}`);
    }
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/// A rectangle on a pane: `[x, y, w, h]` in 0–1 coordinates, inside the pane.
export function boxArg(
  a: Record<string, any>,
  name: string,
  where = "",
): [number, number, number, number] | null {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length !== 4) {
    throw new Error(`${path} must be [x, y, w, h] in 0–1 coordinates of the pane`);
  }
  const nums = v.map((n, i) => {
    if (typeof n !== "number" || !Number.isFinite(n)) {
      throw new Error(`${path}[${i}] must be a number in 0–1`);
    }
    if (n < 0 || n > 1) throw new Error(`${path}[${i}] is ${n}; it must be in 0–1`);
    return n;
  });
  if (nums[2] <= 0 || nums[3] <= 0) throw new Error(`${path} must have a width and a height above 0`);
  if (nums[0] + nums[2] > 1.0001 || nums[1] + nums[3] > 1.0001) {
    throw new Error(`${path} reaches outside the pane: x+w and y+h must not pass 1`);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/// A point on the 2D plan in metres.
export function pointArg(a: Record<string, any>, name: string, where = ""): [number, number] | null {
  const path = where ? `${where}.${name}` : name;
  const v = a[name];
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length !== 2) throw new Error(`${path} must be [x, y] in metres`);
  for (const [i, n] of v.entries()) {
    if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`${path}[${i}] must be a number`);
    if (Math.abs(n) > 100000) throw new Error(`${path}[${i}] is ${n}; that is not a position in metres`);
  }
  return [v[0], v[1]];
}

/// A pane index that must exist in the storyboard revision.
export function paneArg(a: Record<string, any>, name: string, paneCount: number, where = ""): number {
  const path = where ? `${where}.${name}` : name;
  if (paneCount <= 0) throw new Error("this run has no panes registered yet; call sbr_set_panes first");
  const v = a[name];
  if (v === undefined || v === null) throw new Error(`${path} is required: a pane index from 0 to ${paneCount - 1}`);
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= paneCount) {
    throw new Error(
      `${path} must be a pane index from 0 to ${paneCount - 1}; got ${JSON.stringify(v)}`,
    );
  }
  return v;
}

/// A folder-relative path: the plugin and the sessions resolve every file
/// against the run's folder, so an absolute path or a `..` escape is refused
/// here rather than at read time.
export function assertRelPath(name: string, value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw new Error(`${name} is required: a path relative to the run's folder`);
  if (raw.length > LIMITS.path) {
    throw new Error(`${name} is ${raw.length} characters, over the limit of ${LIMITS.path}`);
  }
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error(`${name} must be relative to the run's folder, not an absolute path ('${raw}')`);
  }
  if (raw.includes("\\")) throw new Error(`${name} must use '/' as the path separator ('${raw}')`);
  if (raw.split("/").some((part) => part === "..")) {
    throw new Error(`${name} must stay inside the run's folder; '..' is not allowed ('${raw}')`);
  }
  return raw.replace(/^\.\//, "").replace(/\/+$/, "");
}

// ── Write mode (docs/WRITER.md) ──────────────────────────────────────────────────────

/// `sbr_start.mode`: absent means review.
export function modeArg(value: unknown): RunMode {
  if (value === undefined || value === null || value === "") return "review";
  if (typeof value !== "string" || !(RUN_MODES as readonly string[]).includes(value)) {
    throw new Error(`mode must be one of ${RUN_MODES.join(", ")}; got ${JSON.stringify(value)}`);
  }
  return value as RunMode;
}

/// A source URL: http or https, no credentials, no whitespace.
export function urlArg(name: string, value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw new Error(`${name} is required: an http or https URL`);
  if (raw.length > LIMITS.url) {
    throw new Error(`${name} is ${raw.length} characters, over the limit of ${LIMITS.url}`);
  }
  const m = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(raw);
  if (!m) throw new Error(`${name} must be an http:// or https:// URL ('${raw}')`);
  if (/\s/.test(raw)) throw new Error(`${name} must not contain whitespace`);
  const authority = m[2];
  if (!authority) throw new Error(`${name} has no host ('${raw}')`);
  if (authority.includes("@")) {
    throw new Error(`${name} must not carry credentials (user:password@host); give a URL without them`);
  }
  return raw;
}

/// `sbr_start.source` in write mode: exactly one of `{path}` (a folder file
/// of an allowed type) or `{url}`.
export function sourceArg(value: unknown): RunSource {
  if (value === undefined || value === null) {
    throw new Error("source is required in write mode: { path } of a folder file or { url }");
  }
  if (!isObj(value)) throw new Error("source must be an object: { path } or { url }");
  onlyKeys(value, ["path", "url"], "source");
  const hasPath = value.path !== undefined && value.path !== null && value.path !== "";
  const hasUrl = value.url !== undefined && value.url !== null && value.url !== "";
  if (hasPath === hasUrl) throw new Error("source takes exactly one of path or url");
  if (hasUrl) return { kind: "url", url: urlArg("source.url", value.url) };
  const path = assertRelPath("source.path", value.path);
  const ext = (path.split("/").pop() ?? "").includes(".") ? path.split(".").pop()!.toLowerCase() : "";
  if (!(SOURCE_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new Error(
      `source.path must be a ${SOURCE_EXTENSIONS.join(", ")} file ('${path}')`,
    );
  }
  return { kind: "file", path };
}