// Run lifecycle (PLAN.md): create a run and its orchestrator session, read
// runs, cancel a run. The reviews, the batching and the reviewer sessions are
// the flow engine (flow.ts); a run created here sits in `intake` until its
// orchestrator registers the panes.

import {
  type ModelChoice,
  listModels,
  orchestrateCreateSession,
  orchestrateSend,
  orchestrateTerminate,
  requireFolder,
} from "./host";
import { capsOf, kickoffMessage, systemPrompt } from "./prompt";
import { ENV_TOOL_NAMES } from "./envTools";
import { SESSION_TOOL_NAMES } from "./sessionTools";
import {
  RUNS,
  appendActivity,
  assertFits,
  clip,
  listReviews,
  listRuns,
  nowIso,
  putReview,
  putRun,
  putSessionIndex,
  requireRun,
} from "./store";
import {
  type ReviewerRole,
  type Run,
  type RunSettings,
  DEFAULT_BATCH_WINDOW_SEC,
  DEFAULT_ROUND_CAP,
  LIMITS,
  REVIEWER_ROLES,
  ROLE_INFO,
  isLive,
} from "./types";
import { assertRelPath } from "./validate";
import { errMsg } from "./verdict";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function isObj(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function newId(): string {
  const rand = Math.floor(Math.random() * 0x100000000)
    .toString(36)
    .padStart(7, "0");
  return `sb${Date.now().toString(36)}${rand}`;
}

function onlyKeys(obj: Record<string, any>, allowed: string[], where = ""): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      throw new Error(
        `unknown field ${where ? `${where}.${k}` : k}; ${where || "this call"} takes only: ${allowed.join(", ")}`,
      );
    }
  }
}

function reqString(obj: Record<string, any>, field: string, max: number, where = ""): string {
  const name = where ? `${where}.${field}` : field;
  const v = obj[field];
  if (v === undefined || v === null) throw new Error(`${name} is required`);
  if (typeof v !== "string") throw new Error(`${name} must be a string`);
  const s = v.trim();
  if (!s) throw new Error(`${name} must not be empty`);
  if (s.length > max) throw new Error(`${name} is ${s.length} characters, over the limit of ${max}`);
  return s;
}

/// Re-exported so the run-control tools and the tests keep one import site.
export { assertRelPath, requireRun };

/// Mark a run failed with a reason (written; one activity line).
export function failRun(run: Run, reason: string): void {
  const error = clip(reason, LIMITS.activityLine);
  run.status = "failed";
  run.error = error;
  run.now = clip(`Run failed: ${error}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, run.now, "failed");
}

// ── Models ──────────────────────────────────────────────────────────────────

/// The model catalog without Fable (never used anywhere in this plugin).
export function safeModels(): ModelChoice[] {
  try {
    return listModels().filter((m) => !/fable/i.test(m.id));
  } catch (_e) {
    return [];
  }
}

/// The strongest Claude model, Opus preferred; else the first model.
export function pickDefaultModel(models: ModelChoice[]): string {
  if (!models.length) return "";
  const claude = models.filter((m) => m.provider === "claude");
  if (!claude.length) return models[0].id;
  const score = (m: ModelChoice) =>
    (typeof m.tier === "number" ? m.tier : 0) * 4 + (/opus/i.test(m.id) ? 2 : 0) + (m.account_id ? 0 : 1);
  return claude.reduce((best, m) => (score(m) > score(best) ? m : best)).id;
}

function modelIds(models: ModelChoice[]): string {
  const ids = models.map((m) => m.id);
  return ids.slice(0, 30).join(", ") + (ids.length > 30 ? ` and ${ids.length - 30} more` : "");
}

/// Validate a model id against the catalog (Fable is never offered). An empty
/// catalog (no provider configured) accepts what the caller asked for, so a
/// scratch instance can still start a run.
function chooseModel(wanted: unknown, models: ModelChoice[], where: string): string {
  const want = str(wanted);
  if (!want) {
    const picked = pickDefaultModel(models);
    if (!picked) throw new Error("no model is available; enable a provider first");
    return picked;
  }
  if (/fable/i.test(want)) throw new Error(`${where}: Fable models are not used by this plugin`);
  if (models.length && !models.some((m) => m.id === want)) {
    throw new Error(`${where}: model '${want}' is not available; available: ${modelIds(models)}`);
  }
  return want;
}

// ── Settings ────────────────────────────────────────────────────────────────

function intField(obj: Record<string, any>, field: string, def: number, min: number, max: number, where: string): number {
  const v = obj[field];
  if (v === undefined || v === null) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${where}.${field} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

const SETTINGS_FIELDS = ["batchWindowSec", "roundCap", "roles", "models"];

/// Validate `settings`, filling the plan's defaults. Enabled roles keep
/// REVIEWER_ROLES order; every enabled role ends with a model.
export function parseSettings(raw: unknown, runModel: string, models: ModelChoice[]): RunSettings {
  if (raw !== undefined && raw !== null && !isObj(raw)) throw new Error("settings must be an object");
  const s = isObj(raw) ? raw : {};
  onlyKeys(s, SETTINGS_FIELDS, "settings");

  let roles: ReviewerRole[] = [...REVIEWER_ROLES];
  if (s.roles !== undefined && s.roles !== null) {
    if (!Array.isArray(s.roles)) throw new Error("settings.roles must be an array of role ids");
    const seen = new Set<string>();
    for (const [i, r] of s.roles.entries()) {
      if (typeof r !== "string" || !(REVIEWER_ROLES as readonly string[]).includes(r)) {
        throw new Error(
          `settings.roles[${i}] must be one of ${REVIEWER_ROLES.join(", ")}; got ${JSON.stringify(r)}`,
        );
      }
      if (seen.has(r)) throw new Error(`settings.roles[${i}] repeats the role '${r}'`);
      seen.add(r);
    }
    if (!seen.size) throw new Error("settings.roles must enable at least one reviewer role");
    roles = REVIEWER_ROLES.filter((r) => seen.has(r));
  }

  const out: Record<string, string> = {};
  if (s.models !== undefined && s.models !== null) {
    if (!isObj(s.models)) throw new Error("settings.models must be an object of role id → model id");
    for (const [role, model] of Object.entries(s.models)) {
      if (!(roles as string[]).includes(role)) {
        throw new Error(
          `settings.models.${role} names a role that is not enabled; enabled roles: ${roles.join(", ")}`,
        );
      }
      out[role] = chooseModel(model, models, `settings.models.${role}`);
    }
  }
  for (const role of roles) if (!out[role]) out[role] = runModel;

  return {
    batchWindowSec: intField(s, "batchWindowSec", DEFAULT_BATCH_WINDOW_SEC, LIMITS.batchWindowSecMin, LIMITS.batchWindowSecMax, "settings"),
    roundCap: intField(s, "roundCap", DEFAULT_ROUND_CAP, LIMITS.roundCapMin, LIMITS.roundCapMax, "settings"),
    roles,
    models: out,
  };
}

// ── Start ───────────────────────────────────────────────────────────────────

const START_FIELDS = [
  "folder_id",
  "title",
  "manuscript",
  "storyboard_source",
  "references",
  "model",
  "settings",
];

export interface StartInput {
  folder_id?: unknown;
  title?: unknown;
  manuscript?: unknown;
  storyboard_source?: unknown;
  references?: unknown;
  model?: unknown;
  settings?: unknown;
}

/// Validate, create the run document, its orchestrator session and the
/// session index, then send the kickoff. A failure after the run document
/// exists leaves the run `failed` with the reason instead of throwing, so the
/// page and the caller can see what happened.
export function startRun(body: StartInput, startedBy: string): Run {
  if (!isObj(body)) throw new Error("the arguments must be an object");
  onlyKeys(body as Record<string, any>, START_FIELDS);
  const folder = requireFolder(body.folder_id);
  const title = reqString(body as Record<string, any>, "title", LIMITS.title);
  const manuscript = assertRelPath("manuscript", body.manuscript);
  const storyboardSource = assertRelPath("storyboard_source", body.storyboard_source);

  const references: string[] = [];
  if (body.references !== undefined && body.references !== null) {
    if (!Array.isArray(body.references)) throw new Error("references must be an array of paths");
    if (body.references.length > LIMITS.references) {
      throw new Error(`references has ${body.references.length} entries, over the limit of ${LIMITS.references}`);
    }
    for (const [i, r] of body.references.entries()) {
      const p = assertRelPath(`references[${i}]`, r);
      if (!references.includes(p)) references.push(p);
    }
  }

  const models = safeModels();
  const model = chooseModel(body.model, models, "model");
  const settings = parseSettings(body.settings, model, models);

  const ts = nowIso();
  const run: Run = {
    id: newId(),
    folder_id: folder.id,
    title,
    manuscript,
    references,
    storyboard_source: storyboardSource,
    sb_rev: 0,
    env_rev: 0,
    status: "intake",
    phase: "intake",
    settings,
    model,
    session_id: null,
    review_ids: [],
    active_review_id: null,
    change_ids: [],
    env_session_id: null,
    progress_seq: 0,
    seq_at_last_end: 0,
    idle_ends: 0,
    owner_reason: null,
    pane_count: 0,
    open_findings: 0,
    now: "Starting the orchestrator session",
    error: null,
    started_by: startedBy,
    created_at: ts,
    updated_at: ts,
  };
  const prompt = systemPrompt(run, capsOf([...SESSION_TOOL_NAMES, ...ENV_TOOL_NAMES]));
  assertFits(RUNS, run.id, run);
  putRun(run);
  appendActivity(
    run.id,
    `Run started: ${title} · ${settings.roles.length} reviewer roles · orchestrator ${model}`,
    "info",
  );

  let sid: string;
  try {
    sid = orchestrateCreateSession({
      folder_id: folder.id,
      name: clip(`Storyboard review: ${title}`, 200),
      model,
      system_prompt: prompt,
    });
  } catch (e) {
    failRun(run, `could not create the orchestrator session: ${errMsg(e)}`);
    return run;
  }
  // Index first, so the orchestrator's first tool call always resolves.
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "orchestrator" });
  run.session_id = sid;
  run.now = "Orchestrator session started";
  run.updated_at = nowIso();
  putRun(run);
  try {
    orchestrateSend(sid, kickoffMessage(run));
  } catch (e) {
    failRun(run, `the orchestrator session was created but could not be started: ${errMsg(e)}`);
    return run;
  }
  appendActivity(run.id, "Orchestrator session started", "info");
  return run;
}

// ── Cancel ──────────────────────────────────────────────────────────────────

function stopSession(run: Run): void {
  if (!run.session_id) return;
  try {
    orchestrateTerminate(run.session_id);
  } catch (_e) {
    // no running agent, or the session is gone: nothing to stop
  }
}

/// Stop the orchestrator and every reviewer session, cancel the review that
/// is batching or running, and mark the run cancelled. A run that is already
/// closed, cancelled or failed is left as it is. `needs-owner` is cancellable
/// too: it is waiting for a person, who may decide to stop it.
export function cancelRun(id: unknown, by: string): Run {
  const run = requireRun(id);
  if (!isLive(run) && run.status !== "needs-owner") return run;
  for (const review of listReviews(run)) {
    if (review.status !== "batching" && review.status !== "running") continue;
    review.status = "cancelled";
    review.finished_at = nowIso();
    for (const role of Object.values(review.roles)) {
      if (role.status !== "queued" && role.status !== "live") continue;
      role.status = "stopped";
      role.current_pane = null;
      role.activity = "Stopped: the run was cancelled";
      role.finished_at = nowIso();
      if (role.session_id) {
        try {
          orchestrateTerminate(role.session_id);
        } catch (_e) {
          // the session already ended
        }
      }
    }
    putReview(review);
  }
  run.status = "cancelled";
  run.now = clip(`Cancelled by ${by}`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(run.id, `Cancelled by ${by}`, "info");
  stopSession(run);
  return run;
}

// ── Read ────────────────────────────────────────────────────────────────────

export function roleLabel(role: string): string {
  return (ROLE_INFO as Record<string, { name: string }>)[role]?.name ?? role;
}

export { listRuns };
