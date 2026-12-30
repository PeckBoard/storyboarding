// Per-role `sbr_report` schemas (PLAN.md, Reviewer Views) and the little
// declarative validator that checks them. Every error names the JSON path of
// the offending value (`data.lines[3].pane`), so a reviewer can fix one field
// instead of resending the whole report. Pure: no host calls.
//
// Every top-level key is optional — a role reports what it has so far and
// fills the rest later — but a row's identifying field (the pane, the line
// number, the beat, the item) is required, because a row without it cannot be
// placed in the view.

import { type ReviewerRole, LIMITS } from "./types";

// ── The field language ──────────────────────────────────────────────────

export type Field =
  | { kind: "string"; max: number; req?: boolean }
  | { kind: "enum"; values: readonly string[]; req?: boolean }
  | { kind: "int"; min: number; max: number; req?: boolean }
  | { kind: "number"; min: number; max: number; req?: boolean }
  | { kind: "bool"; req?: boolean }
  | { kind: "pane"; req?: boolean }
  | { kind: "box"; req?: boolean }
  | { kind: "point"; req?: boolean }
  | { kind: "strings"; max: number; limit: number }
  | { kind: "panes"; limit: number }
  | { kind: "paneMap"; max: number }
  | { kind: "points"; limit: number }
  | { kind: "pointLists"; limit: number }
  | { kind: "rows"; of: Record<string, Field>; limit?: number };

export type RoleSchema = Record<string, Field>;

export interface SchemaContext {
  /// Panes of the reviewed storyboard revision; a `pane` field must name one.
  paneCount: number;
}

const TEXT = LIMITS.message;

function isObj(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function num(path: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${path} must be a number`);
  if (v < min || v > max) throw new Error(`${path} is ${v}; it must be from ${min} to ${max}`);
  return v;
}

function point(path: string, v: unknown): [number, number] {
  if (!Array.isArray(v) || v.length !== 2) throw new Error(`${path} must be [x, y]`);
  return [num(`${path}[0]`, v[0], -100000, 100000), num(`${path}[1]`, v[1], -100000, 100000)];
}

function box(path: string, v: unknown): [number, number, number, number] {
  if (!Array.isArray(v) || v.length !== 4) {
    throw new Error(`${path} must be [x, y, w, h] in 0–1 coordinates of the pane`);
  }
  const b = v.map((n, i) => num(`${path}[${i}]`, n, 0, 1)) as [number, number, number, number];
  if (b[2] <= 0 || b[3] <= 0) throw new Error(`${path} must have a width and a height above 0`);
  if (b[0] + b[2] > 1.0001 || b[1] + b[3] > 1.0001) {
    throw new Error(`${path} reaches outside the pane: x+w and y+h must not pass 1`);
  }
  return b;
}

/// Check one field and return the value to keep (unknown values are dropped,
/// never stored, so a report cannot smuggle a document past the size budget).
function field(path: string, spec: Field, value: unknown, ctx: SchemaContext): unknown {
  switch (spec.kind) {
    case "string": {
      if (typeof value !== "string") throw new Error(`${path} must be a string`);
      if (value.length > spec.max) {
        throw new Error(`${path} is ${value.length} characters, over the limit of ${spec.max}`);
      }
      return value;
    }
    case "enum": {
      if (typeof value !== "string" || !spec.values.includes(value)) {
        throw new Error(`${path} must be one of ${spec.values.join(", ")}; got ${JSON.stringify(value)}`);
      }
      return value;
    }
    case "int": {
      const n = num(path, value, spec.min, spec.max);
      if (!Number.isInteger(n)) throw new Error(`${path} must be a whole number`);
      return n;
    }
    case "number":
      return num(path, value, spec.min, spec.max);
    case "bool": {
      if (typeof value !== "boolean") throw new Error(`${path} must be true or false`);
      return value;
    }
    case "pane": {
      const n = num(path, value, 0, Math.max(0, ctx.paneCount - 1));
      if (!Number.isInteger(n)) {
        throw new Error(`${path} must be a pane index from 0 to ${Math.max(0, ctx.paneCount - 1)}`);
      }
      return n;
    }
    case "box":
      return box(path, value);
    case "point":
      return point(path, value);
    case "strings": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array of strings`);
      if (value.length > spec.limit) {
        throw new Error(`${path} has ${value.length} entries, over the limit of ${spec.limit}`);
      }
      return value.map((v, i) => field(`${path}[${i}]`, { kind: "string", max: spec.max }, v, ctx));
    }
    case "panes": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array of pane indexes`);
      if (value.length > spec.limit) {
        throw new Error(`${path} has ${value.length} entries, over the limit of ${spec.limit}`);
      }
      return value.map((v, i) => field(`${path}[${i}]`, { kind: "pane" }, v, ctx));
    }
    case "paneMap": {
      if (!isObj(value)) throw new Error(`${path} must be an object of pane index → text`);
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(value)) {
        const idx = Number(k);
        if (!Number.isInteger(idx) || idx < 0 || idx >= ctx.paneCount) {
          throw new Error(
            `${path} has the key '${k}'; every key must be a pane index from 0 to ${Math.max(0, ctx.paneCount - 1)}`,
          );
        }
        out[k] = field(`${path}.${k}`, { kind: "string", max: spec.max }, v, ctx) as string;
      }
      return out;
    }
    case "points": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array of [x, y] points`);
      if (value.length > spec.limit) {
        throw new Error(`${path} has ${value.length} points, over the limit of ${spec.limit}`);
      }
      return value.map((v, i) => point(`${path}[${i}]`, v));
    }
    case "pointLists": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array of point lists`);
      if (value.length > spec.limit) {
        throw new Error(`${path} has ${value.length} entries, over the limit of ${spec.limit}`);
      }
      return value.map((v, i) => field(`${path}[${i}]`, { kind: "points", limit: spec.limit }, v, ctx));
    }
    case "rows": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array of objects`);
      const limit = spec.limit ?? LIMITS.reportRows;
      if (value.length > limit) {
        throw new Error(`${path} has ${value.length} rows, over the limit of ${limit}`);
      }
      return value.map((row, i) => object(`${path}[${i}]`, spec.of, row, ctx));
    }
  }
}

/// Check one object against its field specs: unknown keys are refused by name,
/// required fields must be present, and `null` is allowed for any optional
/// field (the design shows "not mapped yet" as null).
function object(
  path: string,
  spec: Record<string, Field>,
  value: unknown,
  ctx: SchemaContext,
): Record<string, unknown> {
  if (!isObj(value)) throw new Error(`${path} must be an object`);
  const allowed = Object.keys(spec);
  for (const k of Object.keys(value)) {
    if (!allowed.includes(k)) {
      throw new Error(`unknown field ${path}.${k}; ${path} takes only: ${allowed.join(", ")}`);
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(spec)) {
    const v = (value as Record<string, unknown>)[k];
    if (v === undefined || v === null) {
      if ((f as { req?: boolean }).req) throw new Error(`${path}.${k} is required`);
      if (v === null && k in value) out[k] = null;
      continue;
    }
    out[k] = field(`${path}.${k}`, f, v, ctx);
  }
  return out;
}

// ── The role schemas ────────────────────────────────────────────────────────

/// Report data per role, exactly the Reviewer Views table in PLAN.md.
export const ROLE_SCHEMAS: Record<ReviewerRole, RoleSchema> = {
  dialogue: {
    lines: {
      kind: "rows",
      of: {
        line: { kind: "int", min: 0, max: 1000000, req: true },
        speaker: { kind: "string", max: 120 },
        text: { kind: "string", max: TEXT },
        pane: { kind: "pane" },
        status: { kind: "enum", values: ["mapped", "missing", "reordered", "reworded"] },
      },
    },
  },
  anatomy: {
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        /// One point list per figure, joints in 0–1 pane coordinates.
        figures: { kind: "pointLists", limit: 200 },
        boxes: {
          kind: "rows",
          of: { box: { kind: "box", req: true }, label: { kind: "string", max: 120 } },
          limit: 200,
        },
        note: { kind: "string", max: TEXT },
      },
    },
  },
  character: {
    references: {
      kind: "rows",
      of: {
        character: { kind: "string", max: 120, req: true },
        sheet: { kind: "string", max: LIMITS.path },
        notes: { kind: "strings", max: TEXT, limit: 60 },
      },
    },
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        boxes: {
          kind: "rows",
          of: { character: { kind: "string", max: 120, req: true }, box: { kind: "box" }, note: { kind: "string", max: TEXT } },
          limit: 200,
        },
        /// Where each character's head top and feet are DRAWN, as 0–1
        /// fractions of the pane height, by model id. The engine compares the
        /// ratio between two characters with the one the camera projects
        /// (`height_mismatch`).
        heights: {
          kind: "rows",
          of: {
            character: { kind: "string", max: LIMITS.envId, req: true },
            top: { kind: "number", min: 0, max: 1, req: true },
            bottom: { kind: "number", min: 0, max: 1, req: true },
          },
          limit: LIMITS.characters,
        },
      },
    },
    states: {
      kind: "rows",
      of: { label: { kind: "string", max: 160, req: true }, valuesByPane: { kind: "paneMap", max: 160 } },
    },
  },
  environment: {
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        /// The previous pane in the same room, the one it is compared with.
        previous: { kind: "pane" },
        differences: {
          kind: "rows",
          of: { box: { kind: "box" }, note: { kind: "string", max: TEXT, req: true } },
          limit: 200,
        },
      },
    },
  },
  shot_grammar: {
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        /// What the drawing shows; the model's expectation is computed.
        shot: { kind: "enum", values: ["ECU", "CU", "MCU", "MS", "WS", "EWS"] },
        /// Which side of frame the model's FIRST character is drawn on. The
        /// geometry engine compares it with the projected order of the two
        /// characters (`drawn_side`).
        side: { kind: "enum", values: ["left", "right", "centre", "unclear"] },
        eyeline: { kind: "string", max: TEXT },
      },
    },
  },
  coverage: {
    beats: {
      kind: "rows",
      of: {
        beat: { kind: "string", max: TEXT, req: true },
        ref: { kind: "string", max: 200 },
        panes: { kind: "panes", limit: LIMITS.panes },
      },
    },
    checklist: {
      kind: "rows",
      of: {
        item: { kind: "string", max: 200, req: true },
        status: { kind: "enum", values: ["ok", "missing", "n/a"] },
        note: { kind: "string", max: TEXT },
      },
    },
  },
  cold_read: {
    panes: {
      kind: "rows",
      of: { pane: { kind: "pane", req: true }, summary: { kind: "string", max: TEXT, req: true } },
    },
    /// Added by the findings reviewer after the cold read is in.
    comparison: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        beat: { kind: "string", max: TEXT },
        summary: { kind: "string", max: TEXT },
        match: { kind: "enum", values: ["match", "partial", "mismatch"] },
      },
    },
  },
  timing_sound: {
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        seconds: { kind: "number", min: 0, max: 3600 },
        needed_seconds: { kind: "number", min: 0, max: 3600 },
        dialogue: { kind: "string", max: TEXT },
        sfx: { kind: "strings", max: 200, limit: 40 },
        music: { kind: "string", max: TEXT },
      },
    },
  },
  /// Nothing extra: the geospatial checks are computed by the geometry engine.
  /// The role still reports once (so the plugin knows it is finished and the
  /// ledger opens in its next brief); `note` is all it carries.
  geospatial: {
    note: { kind: "string", max: TEXT },
  },
  framing: {
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        /// The drawn shot size and camera angle, which only vision can tell;
        /// the engine compares them with the pane camera.
        shot: { kind: "enum", values: ["ECU", "CU", "MCU", "MS", "WS", "EWS"] },
        angle: { kind: "enum", values: ["low", "eye", "high", "overhead", "dutch"] },
        /// The characters the DRAWING shows, by model id or name. The engine
        /// compares them with the characters the pane camera can see
        /// (`drawn_in_frame`).
        characters: { kind: "strings", max: LIMITS.envId, limit: LIMITS.characters },
        note: { kind: "string", max: TEXT },
      },
    },
  },
  inventory: {
    required: {
      kind: "rows",
      of: {
        id: { kind: "string", max: 80, req: true },
        name: { kind: "string", max: 160 },
        room: { kind: "string", max: 80 },
        w: { kind: "number", min: 0, max: 1000 },
        d: { kind: "number", min: 0, max: 1000 },
        h: { kind: "number", min: 0, max: 1000 },
        source: { kind: "string", max: 200 },
      },
    },
    audit: {
      kind: "rows",
      of: {
        id: { kind: "string", max: 80, req: true },
        status: { kind: "enum", values: ["present", "missing", "wrong-room", "wrong-size", "extra"] },
        pane: { kind: "pane" },
        note: { kind: "string", max: TEXT },
      },
    },
  },
  /// The face of every character in every pane: what it shows, what the moment calls for.
  emotion: {
    panes: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        character: { kind: "string", max: 80 },
        shown: { kind: "string", max: 200 },
        called_for: { kind: "string", max: 200 },
        verdict: { kind: "enum", values: ["fits", "too-strong", "too-weak", "wrong-emotion", "no-face"] },
      },
    },
  },
  /// Every object it compared with its sheet, and what deviates.
  objects: {
    objects: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        id: { kind: "string", max: 80, req: true },
        verdict: { kind: "enum", values: ["same", "differs", "not-seen", "no-sheet"] },
        note: { kind: "string", max: TEXT },
      },
    },
  },
  /// What it measured with sbr_measure: one row per thing that is off.
  scale: {
    measures: {
      kind: "rows",
      of: {
        pane: { kind: "pane", req: true },
        id: { kind: "string", max: 80, req: true },
        against: { kind: "string", max: 80 },
        off_pct: { kind: "number", min: -1000, max: 1000 },
        note: { kind: "string", max: TEXT },
      },
    },
  },
};

/// The one report key every role may send: a short headline for its view.
/// Pane statuses are not reported here — they are derived from the accepted
/// `sbr_pane_done` calls.
export const COMMON_SCHEMA: RoleSchema = {
  headline: { kind: "string", max: LIMITS.summary },
};

export function schemaFor(role: string): RoleSchema | null {
  const base = (ROLE_SCHEMAS as Record<string, RoleSchema>)[role];
  return base ? { ...COMMON_SCHEMA, ...base } : null;
}

/// Validate a role's `sbr_report` data and return what will be stored.
export function validateReport(role: string, data: unknown, ctx: SchemaContext): Record<string, unknown> {
  const spec = schemaFor(role);
  if (!spec) throw new Error(`data cannot be checked: '${role}' is not a reviewer role`);
  return object("data", spec, data === undefined || data === null ? {} : data, ctx);
}

/// A plain-text description of a role's report shape, for `sbr_brief` (so the
/// reviewer sends the right shape the first time).
export function describeSchema(role: string): string {
  const spec = schemaFor(role);
  if (!spec) return "";
  const describe = (f: Field): string => {
    switch (f.kind) {
      case "string":
        return `text (max ${f.max})`;
      case "enum":
        return f.values.join(" | ");
      case "int":
        return `whole number ${f.min}…${f.max}`;
      case "number":
        return `number ${f.min}…${f.max}`;
      case "bool":
        return "true | false";
      case "pane":
        return "pane index";
      case "box":
        return "[x, y, w, h] in 0–1 of the pane";
      case "point":
        return "[x, y] in metres";
      case "strings":
        return "array of text";
      case "panes":
        return "array of pane indexes";
      case "paneMap":
        return "object of pane index → text";
      case "points":
        return "array of [x, y]";
      case "pointLists":
        return "array of arrays of [x, y]";
      case "rows":
        return `array of { ${Object.entries(f.of)
          .map(([k, v]) => `${k}${(v as { req?: boolean }).req ? "*" : ""}: ${describe(v)}`)
          .join(", ")} }`;
    }
  };
  return Object.entries(spec)
    .map(([k, f]) => `${k}: ${describe(f)}`)
    .join("\n");
}
