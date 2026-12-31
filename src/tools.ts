// Run-control MCP tools (PLAN.md, MCP Tools): `sbr_start`, `sbr_list`,
// `sbr_get`, `sbr_cancel`, `sbr_migrate_dry_run`, `sbr_audit`. Any Peckboard session may
// call them EXCEPT a session of a run (orchestrator, reviewer, environment
// builder): a run session has a `session_index` entry and is refused, so runs
// never recurse.
//
// Validation is strict and every error names the JSON path, the id or the
// limit, so the model can correct its call. The tools a run's own sessions
// report through are in `sessionTools.ts`.
// card 2.

import { hostCall } from "peckboard-plugin-sdk";
import { audit } from "./audit";
import { migrateDryRun } from "./migrate";
import { cancelRun, requireRun, startRun } from "./runs";
import { runBrief, runSummary } from "./state";
import { getSessionIndex, listRuns } from "./store";
import {
  type Run,
  type RunStatus,
  ARTIST_PROVIDERS,
  DEFAULT_BATCH_WINDOW_SEC,
  DEFAULT_ROUND_CAP,
  LIMITS,
  REVIEWER_ROLES,
  RUN_MODES,
  RUN_STATUSES,
  SOURCE_EXTENSIONS,
} from "./types";

/// Output bounds.
export const OUT = {
  runs: 20, // sbr_list default
  runsMax: 100,
  activity: 20, // sbr_get
} as const;

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function argsOf(args: unknown, allowed: string[]): Record<string, any> {
  const a = args === undefined || args === null ? {} : args;
  if (typeof a !== "object" || Array.isArray(a)) throw new Error("arguments must be an object");
  for (const k of Object.keys(a)) {
    if (!allowed.includes(k)) {
      throw new Error(`unknown argument ${k}; this tool takes only: ${allowed.join(", ") || "none"}`);
    }
  }
  return a as Record<string, any>;
}

function intArg(a: Record<string, any>, name: string, def: number, min: number, max: number): number {
  const v = a[name];
  if (v === undefined || v === null) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

function enumArg<T extends string>(a: Record<string, any>, name: string, values: readonly T[]): T | null {
  const v = a[name];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    throw new Error(`${name} must be one of ${values.join(", ")}`);
  }
  return v as T;
}

/// The verified calling session id core puts in the tool context.
export function callerSessionId(context: any): string {
  return str(context?.sessionId) || str(context?.session_id);
}

/// Every session of the instance → its parent session (null for none), or
/// null when core's list cannot be read.
export function sessionParents(): Map<string, string | null> | null {
  try {
    const list = hostCall("peckboard_list_sessions_brief", {})?.sessions;
    if (!Array.isArray(list)) return null;
    const out = new Map<string, string | null>();
    for (const s of list) {
      if (typeof s?.session_id === "string") out.set(s.session_id, str(s.parent_session_id) || null);
    }
    return out;
  } catch (_e) {
    return null;
  }
}

/// Parents followed above a caller.
const LINEAGE_MAX = 20;

/// Run control is refused to every session that belongs to a run, so a
/// reviewer cannot start or cancel runs (PLAN.md, Sessions). The session
/// index is never pruned, so the sessions of earlier reviews and replaced
/// orchestrators still count. A subagent of a run session counts too: a
/// reviewer that has not called sbr_brief yet has no index entry, but its
/// parent is the orchestrator. `strict` (the repair tools): also refuse when
/// the caller or its parents cannot be told.
export function refuseRunSession(context: any, action: string, strict = false): void {
  const sid = callerSessionId(context);
  if (!sid) {
    if (strict) throw new Error(`this call names no session, so it cannot ${action}`);
    return;
  }
  const entry = getSessionIndex(sid);
  if (entry) {
    throw new Error(
      `this session is the ${entry.role} of storyboarding run ${entry.run_id} and cannot ${action}; ` +
        "it reports through its own tools only",
    );
  }
  const parents = sessionParents();
  if (!parents) {
    if (strict) throw new Error(`the session list could not be read, so this session's parents are unknown and it cannot ${action}; try again`);
    return;
  }
  const seen = new Set([sid]);
  let up = parents.get(sid) ?? null;
  while (up && !seen.has(up) && seen.size <= LINEAGE_MAX) {
    const above = getSessionIndex(up);
    if (above) {
      throw new Error(
        `this session is a subagent of the ${above.role} of storyboarding run ${above.run_id} and cannot ${action}; ` +
          "it reports through its own tools only",
      );
    }
    seen.add(up);
    up = parents.get(up) ?? null;
  }
}

function listIds(ids: string[], max = 20): string {
  if (!ids.length) return "none";
  return ids.length <= max ? ids.join(", ") : `${ids.slice(0, max).join(", ")} and ${ids.length - max} more`;
}

/// The run, or an error that says how to find run ids.
export function runOf(id: unknown): Run {
  try {
    return requireRun(id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`${msg}; call sbr_list for run ids`);
  }
}

export function pageHint(runId?: string): string {
  return (
    "Open Storyboards in the Peckboard sidebar to watch the run live" +
    (runId ? ` (run ${runId} is in its runs list).` : ".")
  );
}

// ── sbr_start ───────────────────────────────────────────────────────────────

export function toolStart(args: any, context: any): unknown {
  refuseRunSession(context, "start runs");
  const caller = callerSessionId(context);
  const a = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : args;
  const run = startRun(a ?? {}, caller ? `session:${caller}` : "session");
  if (run.status === "failed") throw new Error(run.error ?? "the run could not be started");
  return {
    run: runSummary(run),
    next:
      run.mode === "write"
        ? "The run is in ingest with an orchestrator session: it extracts the chapter text, plans the " +
          "shots, builds the environment and has the artist draw every pane; round 1 then starts by " +
          "itself. Watch it on the Storyboards page; you do not have to do anything else."
        : "The run is in intake with an orchestrator session: it registers the panes (sbr_set_panes), " +
          "then starts round 1 (sbr_phase) and spawns one reviewer session per role. Watch it on the " +
          "Storyboards page; you do not have to do anything else.",
    page_hint: pageHint(run.id),
  };
}
// ── sbr_list ────────────────────────────────────────────────────────────────

export function toolList(args: any, _context: any): unknown {
  const a = argsOf(args, ["status", "limit"]);
  const status = enumArg<RunStatus>(a, "status", RUN_STATUSES);
  const limit = intArg(a, "limit", OUT.runs, 1, OUT.runsMax);
  const all = listRuns().filter((r) => !status || r.status === status);
  const runs = all.slice(0, limit).map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    phase: r.phase,
    folder_id: r.folder_id,
    sb_rev: r.sb_rev,
    env_rev: r.env_rev,
    pane_count: r.pane_count,
    open_findings: r.open_findings,
    session_id: r.session_id,
    now: r.now,
    error: r.error,
    created_at: r.created_at,
  }));
  return { runs, total: all.length, cut: all.length > runs.length, page_hint: pageHint() };
}

// ── sbr_get ─────────────────────────────────────────────────────────────────

export function toolGet(args: any, _context: any): unknown {
  const a = argsOf(args, ["id"]);
  runOf(a.id);
  // Only the run and its activity: never the room, the findings or the ledger.
  const d = runBrief(a.id);
  return {
    run: d.run,
    activity: d.activity.slice(0, OUT.activity),
    activity_cut: d.activity.length > OUT.activity,
    page_hint: pageHint(d.run.id),
  };
}

// ── sbr_cancel ──────────────────────────────────────────────────────────────

export function toolCancel(args: any, context: any): unknown {
  refuseRunSession(context, "cancel runs");
  const a = argsOf(args, ["id", "reason"]);
  const run = runOf(a.id);
  const reason = str(a.reason);
  if (reason.length > LIMITS.note) {
    throw new Error(`reason is ${reason.length} characters, over the limit of ${LIMITS.note}`);
  }
  const sid = callerSessionId(context);
  const by = (sid ? `session ${sid}` : "a session") + (reason ? `: ${reason}` : "");
  const after = cancelRun(run.id, by);
  return { run: runSummary(after), page_hint: pageHint(after.id) };
}

// ── sbr_migrate_dry_run ────────────────────────────────────────────────────────

/// The storage migration's dry run, for the owner's own chat session.
/// STRICTLY READ-ONLY: nothing is written (lib.ts does not log it to the
/// Sessions feed either). `sbr_migrate` (repairTools.ts) or the page migrates.
export function toolMigrateDryRun(args: any, context: any): unknown {
  refuseRunSession(context, "run a migration dry run");
  const a = argsOf(args, ["run_id", "part"]);
  const id = str(a.run_id);
  if (!id) throw new Error("run_id is required; call sbr_list for run ids");
  const part = a.part === undefined || a.part === null ? null : intArg(a, "part", 0, 0, 100000);
  try {
    return {
      ...migrateDryRun(id, part),
      next: "A dry run writes nothing. The real migration is the owner's (Migrate on the run's Storyboards page), or sbr_migrate when the owner asks for it.",
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(/not found$/.test(msg) ? `${msg}; call sbr_list for run ids` : msg);
  }
}

// ── sbr_audit ─────────────────────────────────────────────────────────────────

/// What the storage migration did with one finding (or one ledger entry):
/// the current records, the backup's old ones, a verdict and the role's
/// state. STRICTLY READ-ONLY, like the dry run (lib.ts NO_WRITE_TOOLS).
export function toolAudit(args: any, context: any): unknown {
  refuseRunSession(context, "audit a run");
  const a = argsOf(args, ["run_id", "finding_id", "display_id", "uid", "role", "review_id"]);
  for (const k of ["run_id", "finding_id", "display_id", "uid", "role", "review_id"]) {
    if (a[k] !== undefined && a[k] !== null && typeof a[k] !== "string") throw new Error(`${k} must be a string`);
  }
  return audit(a as any);
}

// ── Registry and schemas ────────────────────────────────────────────────────

export const RUN_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_start: toolStart,
  sbr_list: toolList,
  sbr_get: toolGet,
  sbr_cancel: toolCancel,
  sbr_migrate_dry_run: toolMigrateDryRun,
  sbr_audit: toolAudit,
};

export const NOT_RUN_SESSIONS =
  " A session that belongs to a storyboarding run (its orchestrator, a reviewer, the environment " +
  "builder) is refused, so runs never recurse.";

export const RUN_TOOL_SCHEMAS = [
  {
    name: "sbr_start",
    description:
      "Start a storyboard review run: a structured review of a storyboard against its manuscript " +
      "with one Peckboard session per reviewer role, shown live on the Storyboards page. Every " +
      "path is relative to the run's folder. The run is created in intake with an orchestrator " +
      "session; panes, the environment model and the reviews follow from there. With mode " +
      '"write" the run first DRAWS the storyboard from chapter text (source) with an artist ' +
      "session (artist_model), then reviews it the same way." +
      NOT_RUN_SESSIONS,
    input_schema: {
      type: "object",
      properties: {
        folder_id: {
          type: "string",
          description: "Peckboard folder id holding the manuscript and the storyboard.",
        },
        title: { type: "string", description: `What is being reviewed, e.g. "Chapter 4 — Airlock" (max ${LIMITS.title} characters).` },
        manuscript: { type: "string", description: "Review mode (required there): folder-relative path of the manuscript file." },
        storyboard_source: {
          type: "string",
          description:
            "Review mode (required there): folder-relative path of the storyboard: a directory of " +
            "one image per pane, a directory of page images, or a PDF.",
        },
        mode: {
          type: "string",
          enum: [...RUN_MODES],
          description: 'review (default): review an existing storyboard. write: draw one from chapter text first.',
        },
        source: {
          type: "object",
          description:
            `Write mode (required there): exactly one of path (a folder file: ${SOURCE_EXTENSIONS.join(", ")}) ` +
            `or url (http/https, max ${LIMITS.url} characters, no credentials).`,
          properties: {
            path: { type: "string", description: "Folder-relative path of the chapter's source document." },
            url: { type: "string", description: "http or https URL of the chapter's source document." },
          },
          additionalProperties: false,
        },
        artist_model: {
          type: "string",
          description:
            `Write mode (required there): model id for the artist session; must start with ${ARTIST_PROVIDERS.map((p) => `${p}:`).join(" or ")} (a native image tool).`,
        },
        inherit: {
          type: "string",
          description:
            "Optional: name of a reference library exported from an earlier chapter (sbr_export; " +
            ".storyboards/library/<name>/library.json). The run starts with its cast and heights, each " +
            "character's final look at pane 0, its environment model as the draft, and its references.",
        },
        references: {
          type: "array",
          description: `Folder-relative paths of reference material: character sheets, beat sheets, style notes (max ${LIMITS.references}).`,
          items: { type: "string" },
        },
        model: {
          type: "string",
          description:
            "Model id for the orchestrator session, e.g. claude:claude-opus-5. Defaults to the " +
            "strongest available Claude model. Fable models are not used.",
        },
        settings: {
          type: "object",
          description: "Run settings; every field has a default.",
          properties: {
            batchWindowSec: {
              type: "integer",
              minimum: LIMITS.batchWindowSecMin,
              maximum: LIMITS.batchWindowSecMax,
              description: `Seconds a change review batches before it runs (default ${DEFAULT_BATCH_WINDOW_SEC}).`,
            },
            roundCap: {
              type: "integer",
              minimum: LIMITS.roundCapMin,
              maximum: LIMITS.roundCapMax,
              description: `Change reviews that may leave a blocker or major open before the run goes on to its last review and closes (with autonomous false: pauses for the owner) (default ${DEFAULT_ROUND_CAP}).`,
            },
            autonomous: {
              type: "boolean",
              description:
                "Default true: the run goes from start to finish without asking anybody. What its sessions cannot settle an " +
                "independent arbiter session decides, and it closes with a report of what is still open. false: disputes, " +
                "fix images and the round cap wait for the owner on the page.",
            },
            sign_off: {
              type: "boolean",
              description:
                "Default true (autonomous runs): a new image goes into the storyboard only when every reviewer with a finding on its pane, " +
                "and anatomy when somebody is in the shot, says it is good to go. false: the arbiter alone judges it.",
            },
            core_first: {
              type: "boolean",
              description:
                "Default true (autonomous runs): anatomy, environment, geospatial and objects review first, and only what they find is " +
                "fixed until none of it is open on any pane; then the other reviewers look. false: every reviewer looks at once.",
            },
            arbiter_model: {
              type: "string",
              description: "Model id of the arbiter (it must read images). Default: the model of the reviewers that read drawings. Fable models are not used.",
            },
            roles: {
              type: "array",
              description: "Enabled reviewer roles (default: all fourteen).",
              items: { type: "string", enum: [...REVIEWER_ROLES] },
            },
            models: {
              type: "object",
              description:
                "Reviewer role id → model id, for roles that should not use the run's model. " +
                "Every role except dialogue, coverage and timing_sound reads drawings, so give " +
                "those a vision-capable model.",
              additionalProperties: { type: "string" },
            },
            fix_severities: {
              type: "array",
              description:
                "Severities the fix desk paints area-only fixes for (default all three: BLOCKER, MAJOR, MINOR; " +
                "case-insensitive).",
              items: { type: "string" },
            },
            fix_model: {
              type: "string",
              description:
                "Review mode: the codex: or grok: model of the fix desk, which paints area-only fix " +
                "images for open findings with a box (settings.fix_severities). Absent = no fix desk in review mode " +
                "(write mode uses artist_model).",
            },
          },
          additionalProperties: false,
        },
      },
      required: ["folder_id", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_list",
    description: "List storyboard review runs, newest first, with their status, phase and counts.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...RUN_STATUSES], description: "Only runs in this status." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: OUT.runsMax,
          description: `Runs to return (default ${OUT.runs}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sbr_get",
    description:
      "Read one storyboard review run: its settings, revisions, status, the orchestrator session " +
      "id and its recent activity.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string", description: "Run id from sbr_start or sbr_list." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_cancel",
    description:
      "Cancel a storyboard review run: its orchestrator session is stopped and the run is marked " +
      "cancelled. A run that is already closed, cancelled or failed is left as it is." +
      NOT_RUN_SESSIONS,
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Run id from sbr_list." },
        reason: { type: "string", description: `Why it is cancelled (max ${LIMITS.note} characters).` },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_migrate_dry_run",
    description:
      "Dry-run the storage migration of a run still in the old (pre-1.8.0) storage layout and read its " +
      "report: counts before and after, display-id collisions, orphan findings, renames and links that " +
      "would be quarantined (each list capped at 200 items; truncated counts the rest, report_parts the " +
      "parts holding the full lists). Pass part to read one part of the full lists instead. Strictly " +
      "read-only: it writes nothing. The real migration is sbr_migrate, or the owner's on the Storyboards page." +
      NOT_RUN_SESSIONS,
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run id from sbr_list." },
        part: {
          type: "integer",
          minimum: 0,
          description: "Optional: return part n (0 to report_parts - 1) of the report's full lists.",
        },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_audit",
    description:
      "Audit what the storage migration did with one finding or one ledger entry. Give finding_id, or " +
      "display_id or uid (then every finding bound to that entry is listed). Answers { current, backup, " +
      "mapping, role }: the raw finding records, the ledger entry and index rows they point at, their " +
      "sweep items and room channel; the same read from the migration's backup; a verdict " +
      "(bound_to_own_entry, bound_to_other_role_entry, unbound, orphan_label_only) with the display id's " +
      "real owner; and the role's state in the review (default the run's active review). Lists are " +
      "capped (cut says what was left out). Strictly read-only: it writes nothing." +
      NOT_RUN_SESSIONS,
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run id from sbr_list." },
        finding_id: { type: "string", description: "A finding id (fd…)." },
        display_id: { type: "string", description: "A ledger display id (SB-Fnnn) or an alias." },
        uid: { type: "string", description: "A ledger entry uid (le_…)." },
        role: { type: "string", description: "Optional: the reviewer role for the role section (default the finding's role)." },
        review_id: { type: "string", description: "Optional: the review for the role section (default the run's active review)." },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
];
