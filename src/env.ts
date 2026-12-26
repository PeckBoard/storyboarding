// Reading an `sbr_env_upsert` call into the environment model (PLAN.md,
// Environment Model). Pure: it takes the model it is editing and the
// arguments and answers with a new model, or throws an error that names the
// exact JSON path, so the builder can correct one field instead of resending
// the whole set.
//
// PATCH SEMANTICS, so ids are stable: an entry whose id the model already
// holds is updated field by field (what you leave out keeps its value), and a
// NEW id must carry the fields that have no sensible default. Nothing is ever
// renamed, and `remove` is the only way an entry leaves the model.

import { DEFAULT_ASPECT, DEFAULT_CHAR_HEIGHT, DEFAULT_FOV_DEG } from "./geometry";
import { roomOf } from "./geometry/plan";
import {
  type EnvCamera,
  type EnvCharacter,
  type EnvDoor,
  type EnvItem,
  type EnvModel,
  type EnvPosition,
  type EnvRequired,
  type EnvRoom,
  type EnvSetState,
  type EnvWall,
  type ShotPane,
  DOOR_KINDS,
  LIMITS,
  POSTURES,
  type Posture,
} from "./types";
import {
  idList,
  idArg,
  isObj,
  onlyKeys,
  optBool,
  optString,
  paneKeyedArg,
  reqEnum,
  reqNum,
  reqString,
  rowsArg,
  shortText,
} from "./validate";

/// Every key `sbr_env_upsert` takes.
export const ENV_PATCH_FIELDS = [
  "rooms",
  "walls",
  "doors",
  "items",
  "characters",
  "positions",
  "cameras",
  "set_states",
  "required",
  "remove",
] as const;
export type EnvPatchField = (typeof ENV_PATCH_FIELDS)[number];

const REMOVE_FIELDS = ["rooms", "walls", "doors", "items", "characters", "set_states", "required"];

/// Default wall height, and the camera defaults a pane camera takes when the
/// builder gives only a position and a yaw.
export const DEFAULT_WALL_HEIGHT = 2.6;
export const DEFAULT_CAMERA_Z = 1.5;

const M = 10000;

export interface EnvApplied {
  model: EnvModel;
  /// What the call changed, by kind: `{ items: ["CT-1"], cameras: ["4"] }`.
  touched: Record<string, string[]>;
  /// Pane indexes whose positions or cameras changed.
  panes: number[];
}

function has(e: Record<string, any>, name: string): boolean {
  return e[name] !== undefined && e[name] !== null && e[name] !== "";
}

/// A field that must have a value: from the call, else from the entry the
/// model already holds, else the default, else an error naming it.
function need<T>(
  e: Record<string, any>,
  name: string,
  prev: T | undefined,
  where: string,
  read: () => T,
  def?: T,
): T {
  if (has(e, name)) return read();
  if (prev !== undefined) return prev;
  if (def !== undefined) return def;
  throw new Error(
    `${where}.${name} is required: ${where.split("[")[0]} has no entry with this id yet, so the ` +
      "new one must carry every field that has no default",
  );
}

function mergeById<T extends { id: string }>(
  have: T[],
  incoming: T[],
  limit: number,
  what: string,
): { out: T[]; ids: string[] } {
  const out = [...have];
  for (const e of incoming) {
    const i = out.findIndex((x) => x.id === e.id);
    if (i >= 0) out[i] = e;
    else out.push(e);
  }
  if (out.length > limit) {
    throw new Error(`the model would hold ${out.length} ${what}, over the limit of ${limit}`);
  }
  return { out, ids: incoming.map((e) => e.id) };
}

function byId<T extends { id: string }>(list: T[], id: string): T | undefined {
  return list.find((x) => x.id === id);
}

// ── One entry of each kind ──────────────────────────────────────────────────

function readRoom(prev: EnvRoom | undefined, e: Record<string, any>, where: string): EnvRoom {
  onlyKeys(e, ["id", "name", "x", "y", "w", "h", "level"], where);
  const room: EnvRoom = {
    id: prev?.id ?? idArg(e, "id", where),
    name: need(e, "name", prev?.name, where, () => reqString(e, "name", LIMITS.envName, where)),
    x: need(e, "x", prev?.x, where, () => reqNum(e, "x", -M, M, where)),
    y: need(e, "y", prev?.y, where, () => reqNum(e, "y", -M, M, where)),
    w: need(e, "w", prev?.w, where, () => reqNum(e, "w", 0.01, M, where)),
    h: need(e, "h", prev?.h, where, () => reqNum(e, "h", 0.01, M, where)),
    level: need(e, "level", prev?.level, where, () => reqNum(e, "level", -50, 50, where), 0),
  };
  return room;
}

/// A wall SEGMENT. One wall id may appear on several rows — the segments of
/// one wall, with the openings as the gaps between them (`W-4` is four rows in
/// the mockup) — so a row is identified by its id AND its two ends, and must
/// always carry all four coordinates. To move a segment, remove the wall and
/// add its segments again.
function readWall(e: Record<string, any>, where: string): EnvWall {
  onlyKeys(e, ["id", "x1", "y1", "x2", "y2", "height"], where);
  const wall: EnvWall = {
    id: idArg(e, "id", where),
    x1: reqNum(e, "x1", -M, M, where),
    y1: reqNum(e, "y1", -M, M, where),
    x2: reqNum(e, "x2", -M, M, where),
    y2: reqNum(e, "y2", -M, M, where),
    height: has(e, "height") ? reqNum(e, "height", 0.01, 50, where) : DEFAULT_WALL_HEIGHT,
  };
  if (Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1) < 0.001) {
    throw new Error(`${where} has no length: a wall segment needs two different ends`);
  }
  return wall;
}

/// The key a wall row is upserted by: its id and its two ends, either way
/// round.
function segmentKey(w: EnvWall): string {
  const r = (n: number) => Math.round(n * 1000) / 1000;
  const a = `${r(w.x1)},${r(w.y1)}`;
  const b = `${r(w.x2)},${r(w.y2)}`;
  return `${w.id}|${a < b ? `${a}|${b}` : `${b}|${a}`}`;
}

function mergeSegments(have: EnvWall[], incoming: EnvWall[], limit: number): { out: EnvWall[]; ids: string[] } {
  const out = [...have];
  for (const w of incoming) {
    const i = out.findIndex((x) => segmentKey(x) === segmentKey(w));
    if (i >= 0) out[i] = w;
    else out.push(w);
  }
  if (out.length > limit) {
    throw new Error(`the model would hold ${out.length} wall segments, over the limit of ${limit}`);
  }
  return { out, ids: [...new Set(incoming.map((w) => w.id))] };
}

function readDoor(prev: EnvDoor | undefined, e: Record<string, any>, where: string): EnvDoor {
  onlyKeys(e, ["id", "kind", "x1", "y1", "x2", "y2", "statesByPane"], where);
  const door: EnvDoor = {
    id: prev?.id ?? idArg(e, "id", where),
    kind: need(e, "kind", prev?.kind, where, () => reqEnum(e, "kind", DOOR_KINDS, where), "door"),
    x1: need(e, "x1", prev?.x1, where, () => reqNum(e, "x1", -M, M, where)),
    y1: need(e, "y1", prev?.y1, where, () => reqNum(e, "y1", -M, M, where)),
    x2: need(e, "x2", prev?.x2, where, () => reqNum(e, "x2", -M, M, where)),
    y2: need(e, "y2", prev?.y2, where, () => reqNum(e, "y2", -M, M, where)),
    statesByPane: { ...(prev?.statesByPane ?? {}) },
  };
  if (Math.hypot(door.x2 - door.x1, door.y2 - door.y1) < 0.001) {
    throw new Error(`${where} has no length: a door needs two different ends`);
  }
  return door;
}

function readItem(prev: EnvItem | undefined, e: Record<string, any>, where: string): EnvItem {
  onlyKeys(
    e,
    ["id", "name", "room", "x", "y", "w", "d", "h", "rotationDeg", "source", "provisional", "positionsByPane"],
    where,
  );
  return {
    id: prev?.id ?? idArg(e, "id", where),
    name: need(e, "name", prev?.name, where, () => reqString(e, "name", LIMITS.envName, where)),
    room: need(e, "room", prev?.room, where, () => idArg(e, "room", where)),
    x: need(e, "x", prev?.x, where, () => reqNum(e, "x", -M, M, where)),
    y: need(e, "y", prev?.y, where, () => reqNum(e, "y", -M, M, where)),
    w: need(e, "w", prev?.w, where, () => reqNum(e, "w", 0.001, 1000, where)),
    d: need(e, "d", prev?.d, where, () => reqNum(e, "d", 0.001, 1000, where)),
    h: need(e, "h", prev?.h, where, () => reqNum(e, "h", 0.001, 1000, where)),
    rotationDeg: need(
      e,
      "rotationDeg",
      prev?.rotationDeg,
      where,
      () => reqNum(e, "rotationDeg", -360, 360, where),
      0,
    ),
    source: has(e, "source") ? optString(e, "source", 200, where) : (prev?.source ?? ""),
    provisional: e.provisional === undefined || e.provisional === null
      ? (prev?.provisional ?? false)
      : optBool(e, "provisional", false, where),
    positionsByPane: prev?.positionsByPane ?? null,
  };
}

function readCharacter(
  prev: EnvCharacter | undefined,
  e: Record<string, any>,
  where: string,
): EnvCharacter {
  onlyKeys(e, ["id", "name", "heightM", "colour"], where);
  return {
    id: prev?.id ?? idArg(e, "id", where),
    name: need(e, "name", prev?.name, where, () => reqString(e, "name", LIMITS.envName, where)),
    heightM: need(
      e,
      "heightM",
      prev?.heightM,
      where,
      () => reqNum(e, "heightM", 0.2, 5, where),
      DEFAULT_CHAR_HEIGHT,
    ),
    colour: has(e, "colour") ? optString(e, "colour", 40, where) : (prev?.colour ?? ""),
  };
}

function readSetState(prev: EnvSetState | undefined, e: Record<string, any>, where: string): EnvSetState {
  onlyKeys(e, ["id", "label", "valuesByPane", "motivatedBy"], where);
  return {
    id: prev?.id ?? idArg(e, "id", where),
    label: need(e, "label", prev?.label, where, () => reqString(e, "label", LIMITS.envName, where)),
    valuesByPane: { ...(prev?.valuesByPane ?? {}) },
    motivatedBy: has(e, "motivatedBy") ? optString(e, "motivatedBy", 200, where) : (prev?.motivatedBy ?? null),
  };
}

function readRequired(prev: EnvRequired | undefined, e: Record<string, any>, where: string): EnvRequired {
  onlyKeys(e, ["id", "name", "room", "w", "d", "h", "source"], where);
  return {
    id: prev?.id ?? idArg(e, "id", where),
    name: need(e, "name", prev?.name, where, () => reqString(e, "name", LIMITS.envName, where)),
    room: need(e, "room", prev?.room, where, () => idArg(e, "room", where)),
    w: need(e, "w", prev?.w, where, () => reqNum(e, "w", 0, 1000, where), 0),
    d: need(e, "d", prev?.d, where, () => reqNum(e, "d", 0, 1000, where), 0),
    h: need(e, "h", prev?.h, where, () => reqNum(e, "h", 0, 1000, where), 0),
    source: has(e, "source") ? optString(e, "source", 200, where) : (prev?.source ?? ""),
  };
}

function readPosition(prev: EnvPosition | undefined, v: unknown, where: string): EnvPosition {
  if (!isObj(v)) throw new Error(`${where} must be an object { x, y, facingDeg, z, posture }`);
  onlyKeys(v, ["x", "y", "facingDeg", "z", "posture"], where);
  const z = has(v, "z") ? (v.z === null ? undefined : reqNum(v, "z", 0, 100, where)) : prev?.z;
  if (has(v, "posture") && v.posture !== null && !(POSTURES as readonly unknown[]).includes(v.posture)) throw new Error(`${where}.posture must be one of ${POSTURES.join(", ")}`);
  const posture = has(v, "posture") ? ((v.posture ?? undefined) as Posture | undefined) : prev?.posture;
  return {
    ...(z !== undefined ? { z } : {}),
    ...(posture ? { posture } : {}),
    x: need(v, "x", prev?.x, where, () => reqNum(v, "x", -M, M, where)),
    y: need(v, "y", prev?.y, where, () => reqNum(v, "y", -M, M, where)),
    facingDeg: need(
      v,
      "facingDeg",
      prev?.facingDeg,
      where,
      () => reqNum(v, "facingDeg", -360, 360, where),
      0,
    ),
  };
}

function readCamera(prev: EnvCamera | undefined, v: unknown, where: string): EnvCamera {
  if (!isObj(v)) throw new Error(`${where} must be an object { x, y, z, yawDeg, pitchDeg, fovDeg, aspect }`);
  onlyKeys(v, ["x", "y", "z", "yawDeg", "pitchDeg", "fovDeg", "aspect"], where);
  return {
    x: need(v, "x", prev?.x, where, () => reqNum(v, "x", -M, M, where)),
    y: need(v, "y", prev?.y, where, () => reqNum(v, "y", -M, M, where)),
    z: need(v, "z", prev?.z, where, () => reqNum(v, "z", -50, 200, where), DEFAULT_CAMERA_Z),
    yawDeg: need(v, "yawDeg", prev?.yawDeg, where, () => reqNum(v, "yawDeg", -720, 720, where)),
    pitchDeg: need(v, "pitchDeg", prev?.pitchDeg, where, () => reqNum(v, "pitchDeg", -89, 89, where), 0),
    fovDeg: need(v, "fovDeg", prev?.fovDeg, where, () => reqNum(v, "fovDeg", 5, 170, where), DEFAULT_FOV_DEG),
    aspect: need(v, "aspect", prev?.aspect, where, () => reqNum(v, "aspect", 0.1, 10, where), DEFAULT_ASPECT),
  };
}

// ── The patch ───────────────────────────────────────────────────────────────

/// Apply one `sbr_env_upsert` call to a model. `fields` is what THIS caller
/// may write (the inventory reviewer may write only `required`), so a field
/// it is not allowed is refused by name rather than ignored.
export function applyEnvPatch(
  base: EnvModel,
  a: Record<string, any>,
  ctx: { paneCount: number; fields: readonly string[] },
): EnvApplied {
  for (const f of ENV_PATCH_FIELDS) {
    if (a[f] !== undefined && a[f] !== null && !ctx.fields.includes(f)) {
      throw new Error(
        `this session may not write ${f}; it may write only: ${ctx.fields.join(", ") || "nothing"}`,
      );
    }
  }
  const model: EnvModel = {
    ...base,
    rooms: [...base.rooms],
    walls: [...base.walls],
    doors: base.doors.map((d) => ({ ...d, statesByPane: { ...d.statesByPane } })),
    items: base.items.map((i) => ({ ...i })),
    characters: [...base.characters],
    positions: Object.fromEntries(Object.entries(base.positions).map(([k, v]) => [k, { ...v }])),
    cameras: { ...base.cameras },
    setStates: base.setStates.map((s) => ({ ...s, valuesByPane: { ...s.valuesByPane } })),
    required: [...base.required],
  };
  const touched: Record<string, string[]> = {};
  const panes = new Set<number>();
  const mark = (kind: string, ids: string[]) => {
    if (ids.length) touched[kind] = [...new Set([...(touched[kind] ?? []), ...ids])];
  };

  // Entries first, so a door state or a position can refer to what this very
  // call added.
  const rooms = mergeById(
    model.rooms,
    rowsArg(a, "rooms", LIMITS.rooms, (e, where) =>
      readRoom(byId(model.rooms, typeof e.id === "string" ? e.id.trim() : ""), e, where),
    ),
    LIMITS.rooms,
    "rooms",
  );
  model.rooms = rooms.out;
  mark("rooms", rooms.ids);

  const walls = mergeSegments(
    model.walls,
    rowsArg(a, "walls", LIMITS.walls, (e, where) => readWall(e, where)),
    LIMITS.walls,
  );
  model.walls = walls.out;
  mark("walls", walls.ids);

  const doorRows = rowsArg(a, "doors", LIMITS.doors, (e, where) => {
    const id = typeof e.id === "string" ? e.id.trim() : "";
    const door = readDoor(byId(model.doors, id), e, where);
    const states = paneKeyedArg(e, "statesByPane", ctx.paneCount, (v, w) => shortText(v, 80, w));
    for (const [k, v] of Object.entries(states)) {
      door.statesByPane[k] = v;
      panes.add(Number(k));
    }
    return door;
  });
  const doors = mergeById(model.doors, doorRows, LIMITS.doors, "doors");
  model.doors = doors.out;
  mark("doors", doors.ids);

  const characters = mergeById(
    model.characters,
    rowsArg(a, "characters", LIMITS.characters, (e, where) =>
      readCharacter(byId(model.characters, typeof e.id === "string" ? e.id.trim() : ""), e, where),
    ),
    LIMITS.characters,
    "characters",
  );
  model.characters = characters.out;
  mark("characters", characters.ids);

  const itemRows = rowsArg(a, "items", LIMITS.items, (e, where) => {
    const id = typeof e.id === "string" ? e.id.trim() : "";
    const item = readItem(byId(model.items, id), e, where);
    const moved = paneKeyedArg(e, "positionsByPane", ctx.paneCount, (v, w) => {
      if (!isObj(v)) throw new Error(`${w} must be an object { x, y }`);
      onlyKeys(v, ["x", "y"], w);
      return { x: reqNum(v, "x", -M, M, w), y: reqNum(v, "y", -M, M, w) };
    });
    if (Object.keys(moved).length) {
      item.positionsByPane = { ...(item.positionsByPane ?? {}), ...moved };
      for (const k of Object.keys(moved)) panes.add(Number(k));
    }
    return item;
  });
  const items = mergeById(model.items, itemRows, LIMITS.items, "items");
  model.items = items.out;
  mark("items", items.ids);

  const stateRows = rowsArg(a, "set_states", LIMITS.setStates, (e, where) => {
    const id = typeof e.id === "string" ? e.id.trim() : "";
    const state = readSetState(byId(model.setStates, id), e, where);
    const values = paneKeyedArg(e, "valuesByPane", ctx.paneCount, (v, w) => shortText(v, 80, w));
    for (const [k, v] of Object.entries(values)) {
      state.valuesByPane[k] = v;
      panes.add(Number(k));
    }
    return state;
  });
  const states = mergeById(model.setStates, stateRows, LIMITS.setStates, "set states");
  model.setStates = states.out;
  mark("set_states", states.ids);

  const required = mergeById(
    model.required,
    rowsArg(a, "required", LIMITS.required, (e, where) =>
      readRequired(byId(model.required, typeof e.id === "string" ? e.id.trim() : ""), e, where),
    ),
    LIMITS.required,
    "required rows",
  );
  model.required = required.out;
  mark("required", required.ids);

  // Positions and cameras are keyed by pane.
  const positions = paneKeyedArg(a, "positions", ctx.paneCount, (v, where) => {
    if (!isObj(v)) throw new Error(`${where} must be an object of character id → { x, y, facingDeg }`);
    return v;
  });
  for (const [pane, cast] of Object.entries(positions)) {
    const here = { ...(model.positions[pane] ?? {}) };
    for (const [id, v] of Object.entries(cast as Record<string, unknown>)) {
      here[id] = readPosition(here[id], v, `positions[${pane}].${id}`);
    }
    model.positions[pane] = here;
    panes.add(Number(pane));
    mark("positions", [pane]);
  }

  const cameras = paneKeyedArg(a, "cameras", ctx.paneCount, (v, where) => ({ v, where }));
  for (const [pane, got] of Object.entries(cameras)) {
    model.cameras[pane] = readCamera(model.cameras[pane], got.v, `cameras[${pane}]`);
    panes.add(Number(pane));
    mark("cameras", [pane]);
  }

  // Removals.
  if (a.remove !== undefined && a.remove !== null) {
    if (!isObj(a.remove)) throw new Error("remove must be an object of lists of ids");
    onlyKeys(a.remove, REMOVE_FIELDS, "remove");
    const gone = (name: string) => idList(a.remove, name, 2000, LIMITS.envId, "remove");
    const rooms2 = gone("rooms");
    for (const id of rooms2) {
      const stuck = model.items.filter((i) => i.room === id).map((i) => i.id);
      if (stuck.length) {
        throw new Error(
          `remove.rooms names '${id}', which still holds ${stuck.slice(0, 10).join(", ")}; remove ` +
            "those items first or move them to another room",
        );
      }
    }
    model.rooms = model.rooms.filter((r) => !rooms2.includes(r.id));
    model.required = model.required.filter((r) => !rooms2.includes(r.room));
    const walls2 = gone("walls");
    model.walls = model.walls.filter((w) => !walls2.includes(w.id));
    const doors2 = gone("doors");
    model.doors = model.doors.filter((d) => !doors2.includes(d.id));
    const items2 = gone("items");
    model.items = model.items.filter((i) => !items2.includes(i.id));
    const chars2 = gone("characters");
    model.characters = model.characters.filter((c) => !chars2.includes(c.id));
    if (chars2.length) {
      for (const [pane, cast] of Object.entries(model.positions)) {
        const kept = Object.fromEntries(Object.entries(cast).filter(([id]) => !chars2.includes(id)));
        model.positions[pane] = kept;
      }
    }
    const states2 = gone("set_states");
    model.setStates = model.setStates.filter((s) => !states2.includes(s.id));
    const req2 = gone("required");
    model.required = model.required.filter((r) => !req2.includes(r.id));
    for (const [kind, ids] of Object.entries({
      rooms: rooms2,
      walls: walls2,
      doors: doors2,
      items: items2,
      characters: chars2,
      set_states: states2,
      required: req2,
    })) {
      if (ids.length) mark(`removed_${kind}`, ids);
    }
  }

  assertEnvConsistent(model);
  return { model, touched, panes: [...panes].sort((x, y) => x - y) };
}

/// Cross-references the model must satisfy after a call, each named so the
/// builder can see what is dangling.
export function assertEnvConsistent(model: EnvModel): void {
  const roomIds = new Set(model.rooms.map((r) => r.id));
  for (const item of model.items) {
    if (!roomIds.has(item.room)) {
      throw new Error(
        `item '${item.id}' names room '${item.room}', which is not in the model; add the room first ` +
          `(rooms: ${[...roomIds].slice(0, 20).join(", ") || "none"})`,
      );
    }
  }
  for (const r of model.required) {
    if (!roomIds.has(r.room)) {
      throw new Error(
        `required row '${r.id}' names room '${r.room}', which is not in the model (rooms: ` +
          `${[...roomIds].slice(0, 20).join(", ") || "none"})`,
      );
    }
  }
  const charIds = new Set(model.characters.map((c) => c.id));
  for (const [pane, cast] of Object.entries(model.positions)) {
    for (const id of Object.keys(cast)) {
      if (!charIds.has(id)) {
        throw new Error(
          `positions[${pane}] names character '${id}', which is not in the model; add it to ` +
            `characters first (characters: ${[...charIds].slice(0, 20).join(", ") || "none"})`,
        );
      }
    }
  }
}

/// What the model holds, for a tool answer and for the page's header.
export function envSummary(model: EnvModel): Record<string, number> {
  let positions = 0;
  for (const cast of Object.values(model.positions)) positions += Object.keys(cast).length;
  return {
    rooms: model.rooms.length,
    walls: model.walls.length,
    doors: model.doors.length,
    items: model.items.length,
    characters: model.characters.length,
    positions,
    panes_with_positions: Object.keys(model.positions).length,
    cameras: Object.keys(model.cameras).length,
    set_states: model.setStates.length,
    required: model.required.length,
  };
}

/// The model as a tool or page answer: `set_states` rather than `setStates`,
/// because every other key of the plugin's JSON is snake_case.
export function envAnswer(model: EnvModel): Record<string, unknown> {
  return {
    env_rev: model.env_rev,
    committed: model.committed,
    rooms: model.rooms,
    walls: model.walls,
    doors: model.doors,
    items: model.items,
    characters: model.characters,
    positions: model.positions,
    cameras: model.cameras,
    set_states: model.setStates,
    required: model.required,
    edited_by: model.edited_by,
    created_at: model.created_at,
    updated_at: model.updated_at,
    counts: envSummary(model),
  };
}

/// A shot-plan row's camera and room, derived from the committed environment
/// model when the row leaves them null (the orchestrator plans the shots
/// before the environment exists, and the plan is frozen once it does):
/// camera = the model's camera for the pane (cameras carry no id, so
/// `cam <pane index>`); room = the room the camera stands in, else the room of
/// the pane's cast positions (cast order first). A row's own ids win.
export function paneRoomCamera(
  model: EnvModel | null,
  index: number,
  row: Pick<ShotPane, "room_id" | "camera_id" | "cast">,
): { room_id: string | null; camera_id: string | null } {
  let camera_id = row.camera_id ?? null;
  let room_id = row.room_id ?? null;
  if (!model) return { room_id, camera_id };
  const k = String(index);
  const cam = model.cameras?.[k];
  const rooms = model.rooms ?? [];
  if (!camera_id && cam) camera_id = `cam ${index}`;
  if (!room_id && cam) room_id = roomOf([cam.x, cam.y], rooms)?.id ?? null;
  if (!room_id) {
    const pos = model.positions?.[k] ?? {};
    const ids = [...row.cast.filter((c) => pos[c]), ...Object.keys(pos).filter((c) => !row.cast.includes(c))];
    for (const id of ids) {
      const room = roomOf([pos[id].x, pos[id].y], rooms);
      if (room) {
        room_id = room.id;
        break;
      }
    }
  }
  return { room_id, camera_id };
}

/// The shot plan with each row's room and camera filled in from the model
/// (`paneRoomCamera`); rows are copied, never written back.
export function placeShotPlan<T extends ShotPane>(model: EnvModel | null, plan: T[]): T[] {
  return plan.map((row, i) => ({ ...row, ...paneRoomCamera(model, i, row) }));
}