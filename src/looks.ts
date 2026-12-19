// The character look timeline ("reference in time", docs/WRITER.md, Look
// Timeline): per character, an ordered list of LOOK STATES — what they wear,
// their hair, face, make-up, damage, accessories, what they hold — each in
// force from one pane on. A state after a character's first must `cite` the
// manuscript passage that CAUSES the change, so a costume never changes
// between panes unless the story says so.
//
//   sbr_look_get     any run session                 the timeline (draft + committed)
//   sbr_look_upsert  environment builder only           patch one state, by from_pane
//   sbr_look_commit  environment builder only           freeze the draft → revision
//
// One document, `looks/<run>`: the draft the writers edit and the last
// committed copy the briefs read. Reviewers only read it.

import { callerOf } from "./sessionTools";
import { threadsAfterCommit } from "./threads";
import { tick } from "./flow";
import {
  appendActivity,
  clip,
  getDoc,
  getEnv,
  getPanes,
  getShotPlan,
  nowIso,
  putDoc,
  putRun,
  requireRun,
} from "./store";
import { type Run, type ShotPane, LIMITS, runMode } from "./types";
import { argsOf, isObj, onlyKeys, optString, reqInt, str } from "./validate";

export const LOOKS = "looks";

/// The descriptive fields of a look state, in display order.
export const LOOK_FIELDS = [
  "clothing",
  "hair",
  "face",
  "cosmetics",
  "damage",
  "accessories",
  "held_props",
  "build_notes",
] as const;
export type LookField = (typeof LOOK_FIELDS)[number];

export const LOOK_LIMITS = {
  /// Characters of one descriptive field.
  field: 600,
  /// Characters of a cite (a span `chars 120-188` or a short quote).
  cite: 400,
  /// States per character.
  states: 200,
  /// Characters per timeline.
  characters: 60,
} as const;

export interface LookState {
  /// Pane index (0-based) the state is in force from.
  from_pane: number;
  clothing: string;
  hair: string;
  face: string;
  cosmetics: string;
  damage: string;
  accessories: string;
  held_props: string;
  build_notes: string;
  /// The manuscript line/char span or quote that CAUSES this state. Required
  /// for every state after a character's first.
  cite: string | null;
}

export type LookTimeline = Record<string, LookState[]>;

/// `looks/<run>`.
export interface LooksDoc {
  run_id: string;
  /// Committed revisions so far (0 = never committed).
  rev: number;
  draft: LookTimeline;
  committed: LookTimeline | null;
  /// The draft differs from the committed copy.
  dirty: boolean;
  edited_by: string[];
  /// The library the run inherited its first states from, if any.
  inherited_from: string | null;
  updated_at: string;
}

export function emptyLooks(runId: string): LooksDoc {
  return {
    run_id: runId,
    rev: 0,
    draft: {},
    committed: null,
    dirty: false,
    edited_by: [],
    inherited_from: null,
    updated_at: nowIso(),
  };
}

export function getLooks(runId: string): LooksDoc | null {
  const v = getDoc(LOOKS, runId);
  return isObj(v) && isObj(v.draft) ? (v as LooksDoc) : null;
}

export function putLooks(doc: LooksDoc): void {
  doc.updated_at = nowIso();
  putDoc(LOOKS, doc.run_id, doc);
}

/// The last committed timeline, or null when none was committed.
export function committedLooks(runId: string): LookTimeline | null {
  const doc = getLooks(runId);
  return doc && doc.rev > 0 && doc.committed ? doc.committed : null;
}

// ── Reading a timeline ──────────────────────────────────────────────────────

/// The state in force for a character at a pane: the last one whose
/// `from_pane` is at or before it. Null when the character has none yet.
export function activeState(timeline: LookTimeline | null, character: string, pane: number): LookState | null {
  const states = timeline?.[character] ?? timeline?.[findKey(timeline, character) ?? ""] ?? [];
  let out: LookState | null = null;
  for (const s of states) if (s.from_pane <= pane) out = s;
  return out;
}

function findKey(timeline: LookTimeline | null, character: string): string | null {
  if (!timeline) return null;
  const k = character.toLowerCase();
  return Object.keys(timeline).find((c) => c.toLowerCase() === k) ?? null;
}

/// One line describing a state: its non-empty fields.
export function stateSummary(s: LookState): string {
  const parts = LOOK_FIELDS.filter((f) => s[f]).map((f) => `${f.replace("_", " ")}: ${s[f]}`);
  return parts.join("; ") || "(no details)";
}

/// The artist's look line for a pane: per cast member, the state in force.
/// Null when the run has no committed timeline or nobody in the cast has one.
export function lookLine(run: Run, pane: number, cast: string[]): string | null {
  const t = committedLooks(run.id);
  if (!t) return null;
  const parts = cast.flatMap((c) => {
    const s = activeState(t, c, pane);
    return s ? [`${c} (from pane ${s.from_pane + 1}): ${stateSummary(s)}`] : [];
  });
  return parts.length
    ? `- Look (draw EXACTLY this; it changes only where the story says): ${parts.join(" | ")}`
    : null;
}

/// The character reviewer's look block: the rule, then per pane in scope the
/// state in force for each character with a timeline.
export function characterLookLines(run: Run, scope: number[], labels: (i: number) => string): string[] {
  const t = committedLooks(run.id);
  if (!t || !Object.keys(t).length) return [];
  const out = [
    "",
    "Look timeline (sbr_look_get has it in full). Clothes, hair, face, make-up, damage, accessories",
    "and held props stay IDENTICAL from pane to pane until a state with a cite changes them. Anything",
    "else that differs from the state in force is a finding: cite the state (character, from pane) in",
    "the evidence. States in force per pane in your scope:",
  ];
  for (const i of scope) {
    const bits = Object.keys(t).flatMap((c) => {
      const s = activeState(t, c, i);
      return s ? [`${c} [from ${labels(s.from_pane)}${s.cite ? `, cite ${s.cite}` : ""}]: ${stateSummary(s)}`] : [];
    });
    if (bits.length) out.push(`- ${labels(i)}: ${bits.join(" | ")}`);
  }
  return out;
}

/// Per pane in scope, the states in force (structured, for `sbr_brief`).
export function looksForPanes(run: Run, scope: number[]): Record<string, Record<string, LookState>> | null {
  const t = committedLooks(run.id);
  if (!t) return null;
  const out: Record<string, Record<string, LookState>> = {};
  for (const i of scope) {
    const row: Record<string, LookState> = {};
    for (const c of Object.keys(t)) {
      const s = activeState(t, c, i);
      if (s) row[c] = s;
    }
    out[String(i)] = row;
  }
  return out;
}

// ── Gates ───────────────────────────────────────────────────────────────────

/// Write mode: `sbr_draw_start` needs a committed timeline once the plan has
/// any cast.
export function assertLooksForDraw(run: Run, plan: ShotPane[]): void {
  if (!plan.some((p) => p.cast.length > 0)) return;
  if (!committedLooks(run.id)) {
    throw new Error(
      "commit the character look timeline first (sbr_look_upsert per character, then sbr_look_commit): " +
        "the shot plan has cast, and every pane brief carries the look in force for each of them",
    );
  }
}

/// A reference that looks like a character sheet: its file name says
/// `sheet`, or names a character of the model.
function sheetRefs(run: Run, characters: string[]): string[] {
  const ids = characters.map((c) => c.toLowerCase()).filter((c) => c.length >= 3);
  return run.references.filter((r) => {
    const name = (r.split("/").pop() ?? r).toLowerCase();
    return /sheet/.test(name) || ids.some((c) => name.includes(c));
  });
}

/// Review mode: `sbr_phase review` needs a committed timeline when the run
/// has characters (in the committed environment model) AND character sheets
/// among its references. Lenient: no characters, or no sheets, passes.
export function assertLooksForReview(run: Run): void {
  if (runMode(run) === "write") return;
  const env = Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null;
  const chars = (env?.characters ?? []).map((c) => c.id);
  if (!chars.length || !sheetRefs(run, chars).length) return;
  if (!committedLooks(run.id)) {
    throw new Error(
      "commit the character look timeline first (sbr_look_upsert per character, then sbr_look_commit): " +
        "the references hold character sheets, and the character reviewer checks each pane against the " +
        "look in force",
    );
  }
}

// ── The tools ───────────────────────────────────────────────────────────────

/// Who may write the look timeline: the environment builder only. The
/// orchestrator orchestrates, it does not decide what a character looks like.
const WRITERS = ["environment_builder"];

/// The calling run session and its run; `run_id`, when given, must be its run.
function looksCaller(a: Record<string, any>, context: any, action: string) {
  const { sid, entry } = callerOf(context);
  if (!entry) {
    throw new Error(
      `only a storyboarding run's own sessions can ${action}; this session is not one of them. ` +
        "The environment builder registers on its first sbr_env_get.",
    );
  }
  const named = str(a.run_id);
  if (named && named !== entry.run_id) {
    throw new Error(`this session belongs to run ${entry.run_id} and cannot ${action} on run ${named}`);
  }
  const first = requireRun(entry.run_id);
  tick(first);
  return { run: requireRun(first.id), sid, role: entry.role as string };
}

/// How many panes a state's `from_pane` may name: the shot plan's rows in a
/// write run, else the registered panes.
export function lookPaneCount(run: Run): number {
  const registered = Math.max(getPanes(run.id, run.sb_rev).length, Number(run.pane_count) || 0);
  if (runMode(run) === "write" && Number(run.shot_plan_rev) > 0) {
    return Math.max(registered, getShotPlan(run.id, Number(run.shot_plan_rev))?.length ?? 0);
  }
  return registered;
}

const CHAR_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

function characterArg(a: Record<string, any>): string {
  const c = str(a.character);
  if (!c) throw new Error("character is required: the environment character id (as the shot plan's cast uses it)");
  if (c.length > LIMITS.envId || !CHAR_ID.test(c)) {
    throw new Error(`character must be an id of letters, digits, '-', '_', '.' or ':' (max ${LIMITS.envId}); got '${c}'`);
  }
  return c;
}

/// Validate one state object (strict), merged over `base` when patching.
export function parseLookState(raw: unknown, paneCount: number, where: string, base?: LookState | null): LookState {
  if (!isObj(raw)) throw new Error(`${where} must be an object: { from_pane, clothing, hair, … , cite }`);
  onlyKeys(raw, ["from_pane", ...LOOK_FIELDS, "cite"], where);
  if (paneCount <= 0) {
    throw new Error("there are no panes yet (no shot plan rows, no registered panes): a look state needs a from_pane");
  }
  const from = reqInt(raw, "from_pane", 0, paneCount - 1, where);
  const out: LookState = base
    ? { ...base }
    : {
        from_pane: from,
        clothing: "",
        hair: "",
        face: "",
        cosmetics: "",
        damage: "",
        accessories: "",
        held_props: "",
        build_notes: "",
        cite: null,
      };
  out.from_pane = from;
  for (const f of LOOK_FIELDS) {
    if (raw[f] !== undefined && raw[f] !== null) out[f] = optString(raw, f, LOOK_LIMITS.field, where);
  }
  if (raw.cite !== undefined) out.cite = raw.cite === null ? null : optString(raw, "cite", LOOK_LIMITS.cite, where) || null;
  return out;
}

/// Every state after a character's first must carry a cite.
export function assertCites(character: string, states: LookState[]): void {
  states.forEach((s, i) => {
    if (i > 0 && !s.cite) {
      throw new Error(
        `${character}'s look changes at pane ${s.from_pane + 1} (from_pane ${s.from_pane}) with no cite: a state ` +
          "after a character's first must cite the manuscript line, character span or quote that CAUSES the " +
          "change (e.g. \"chars 1204-1260: 'she tears the sleeve off'\"). Without a cause the look stays the same.",
      );
    }
  });
}

export function toolLookGet(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id"]);
  const { run, role } = looksCaller(a, context, "read the look timeline");
  const doc = getLooks(run.id) ?? emptyLooks(run.id);
  return {
    run_id: run.id,
    role,
    rev: doc.rev,
    dirty: doc.dirty,
    inherited_from: doc.inherited_from,
    pane_count: lookPaneCount(run),
    draft: doc.draft,
    committed: doc.committed,
    next: WRITERS.includes(role)
      ? "Add one state per character with sbr_look_upsert (from_pane 0 = their look from the start), a new " +
        "state wherever the manuscript changes their look (with the cite that causes it), then sbr_look_commit."
      : "Read only: the committed timeline is the look each character must have in each pane.",
  };
}

export function toolLookUpsert(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "character", "state"]);
  const { run, sid, role } = looksCaller(a, context, "edit the look timeline");
  if (!WRITERS.includes(role)) {
    throw new Error(`a ${role} session cannot edit the look timeline; only the environment builder can${role === "orchestrator" ? " (the orchestrator orchestrates, it does not decide)" : ""}`);
  }
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; the look timeline cannot be edited`);
  }
  const character = characterArg(a);
  const doc = getLooks(run.id) ?? emptyLooks(run.id);
  const states = [...(doc.draft[character] ?? [])];
  if (!states.length && Object.keys(doc.draft).length >= LOOK_LIMITS.characters) {
    throw new Error(`the timeline already has ${LOOK_LIMITS.characters} characters, the limit`);
  }
  const paneCount = lookPaneCount(run);
  const from = isObj(a.state) ? a.state.from_pane : undefined;
  const at = states.findIndex((s) => s.from_pane === from);
  const state = parseLookState(a.state, paneCount, "state", at >= 0 ? states[at] : null);
  if (at >= 0) states[at] = state;
  else {
    if (states.length >= LOOK_LIMITS.states) throw new Error(`${character} already has ${LOOK_LIMITS.states} states, the limit`);
    states.push(state);
  }
  states.sort((x, y) => x.from_pane - y.from_pane);
  assertCites(character, states);
  doc.draft[character] = states;
  doc.dirty = true;
  doc.edited_by = [...new Set([...doc.edited_by, sid])];
  putLooks(doc);
  appendActivity(
    run.id,
    clip(`Look timeline: ${character} from pane ${state.from_pane + 1}${state.cite ? ` (${state.cite})` : ""}`, 200),
    "info",
  );
  return {
    character,
    states: states.length,
    state,
    committed_rev: doc.rev,
    next: "Keep adding states, then call sbr_look_commit so the briefs carry them.",
  };
}

export function toolLookCommit(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id"]);
  const { run, sid, role } = looksCaller(a, context, "commit the look timeline");
  if (!WRITERS.includes(role)) {
    throw new Error(`a ${role} session cannot commit the look timeline; only the environment builder can${role === "orchestrator" ? " (the orchestrator orchestrates, it does not decide)" : ""}`);
  }
  const doc = getLooks(run.id) ?? emptyLooks(run.id);
  if (!Object.keys(doc.draft).length) {
    throw new Error("there is nothing to commit: add a state per character with sbr_look_upsert first");
  }
  if (!doc.dirty && doc.rev > 0) {
    return { rev: doc.rev, unchanged: true, next: `Nothing changed since r${doc.rev}.` };
  }
  // Re-check the whole draft: pane bounds can only have grown, cites must hold.
  const paneCount = lookPaneCount(run);
  for (const [c, states] of Object.entries(doc.draft)) {
    assertCites(c, states);
    for (const s of states) {
      if (s.from_pane >= paneCount) throw new Error(`${c}'s state from_pane ${s.from_pane} is past the last pane (${paneCount - 1})`);
    }
  }
  doc.rev += 1;
  doc.committed = JSON.parse(JSON.stringify(doc.draft));
  doc.dirty = false;
  doc.edited_by = [...new Set([...doc.edited_by, sid])];
  putLooks(doc);
  const after = requireRun(run.id);
  after.looks_rev = doc.rev;
  after.updated_at = nowIso();
  putRun(after);
  const states = Object.values(doc.draft).reduce((n, s) => n + s.length, 0);
  appendActivity(run.id, `Look timeline r${doc.rev} committed: ${Object.keys(doc.draft).length} characters, ${states} states`, "info");
  // A decided look thread this commit applies: ONE change citing it (threads.ts).
  const applied = threadsAfterCommit(run.id, "look");
  return {
    rev: doc.rev,
    characters: Object.keys(doc.draft).length,
    states,
    ...(applied.length ? { threads_applied: applied } : {}),
    next: "Committed. Pane briefs and the character reviewer now carry the look in force per pane.",
  };
}

export const LOOK_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_look_get: toolLookGet,
  sbr_look_upsert: toolLookUpsert,
  sbr_look_commit: toolLookCommit,
};

const RUN_ID = { type: "string", description: "The run id. Optional inside a run's own session." };
const TXT = (d: string) => ({ type: "string", description: `${d} (max ${LOOK_LIMITS.field} characters).` });

export const LOOK_TOOL_SCHEMAS = [
  {
    name: "sbr_look_get",
    description:
      "Read the character look timeline: per character id, the ordered look states (clothing, hair, face, " +
      "cosmetics, damage, accessories, held props, build notes), each in force from one pane on, with the " +
      "manuscript cite that causes it. Both the draft and the last committed revision. Any run session.",
    input_schema: {
      type: "object",
      properties: { run_id: RUN_ID },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_look_upsert",
    description:
      "Add or patch ONE look state of a character in the draft timeline, matched by from_pane (a state at a " +
      "pane the character already has is patched field by field). A state after the character's first MUST " +
      "carry a cite: the manuscript line/char span or quote that causes the change; without one it is " +
      "refused. For the environment builder only (the orchestrator orchestrates, it does not decide).",
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        character: { type: "string", description: "Environment character id, as the shot plan's cast uses it." },
        state: {
          type: "object",
          properties: {
            from_pane: { type: "integer", minimum: 0, description: "0-based pane index the state is in force from." },
            clothing: TXT("Clothing: layers, fastenings, colours"),
            hair: TXT("Hair"),
            face: TXT("Face"),
            cosmetics: TXT("Make-up and other cosmetics"),
            damage: TXT("Wounds, dirt, wetness, tears"),
            accessories: TXT("Accessories"),
            held_props: TXT("What they carry or hold"),
            build_notes: TXT("Build, height and proportions"),
            cite: {
              type: ["string", "null"],
              description: `What in the manuscript causes this state (a line or char span, or a quote; max ${LOOK_LIMITS.cite}). Required for every state after the first.`,
            },
          },
          required: ["from_pane"],
          additionalProperties: false,
        },
      },
      required: ["character", "state"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_look_commit",
    description:
      "Freeze the draft look timeline as a new revision. Pane briefs, redraw briefs and the character " +
      "reviewer's brief read the committed revision. Write mode: sbr_draw_start needs one when the shot plan " +
      "has cast. For the environment builder only (the orchestrator orchestrates, it does not decide).",
    input_schema: {
      type: "object",
      properties: { run_id: RUN_ID },
      required: [],
      additionalProperties: false,
    },
  },
];
