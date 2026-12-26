// The environment and geometry MCP tools (PLAN.md, MCP Tools):
//
//   sbr_env_get     any run session        read one revision of the model
//   sbr_env_upsert  environment builder    edit the DRAFT revision
//   sbr_env_commit  environment builder    freeze the draft as a new revision
//   sbr_geo_checks  geospatial, framing    the computed results for its panes
//
// Revisions: 1…`run.env_rev` are committed and never written again, and
// `run.env_rev + 1` is the draft (store.ts). `sbr_env_commit` flips the
// draft's `committed` flag and bumps the run, so nothing is copied and no
// running review's frozen revision moves.
//
// Who may write what: the environment BUILDER writes everything; the
// INVENTORY reviewer may write only `required` — its independently derived
// list — and is refused if it is the session that edited the revision it
// audits (PLAN.md, Roles).

import { applyEnvPatch, ENV_PATCH_FIELDS, envAnswer, envSummary } from "./env";
import { geoBlock, geoForReview, geoForRevision } from "./geo";
import { sceneOf } from "./rules";
import { recordComputedFindings, tick } from "./flow";
import {
  appendActivity,
  clearSessionIdle,
  getEnv,
  getPanes,
  getShotPlan,
  getReview,
  getSessionIndex,
  listReviews,
  deleteSessionIndex,
  nowIso,
  putEnv,
  putRun,
  putSessionIndex,
  requireRun,
  clip,
} from "./store";
import { type EnvModel, type Review, type Role, type Run, LIMITS, emptyEnv } from "./types";
import { argsOf, intArg, isObj, onlyKeys, optString, str } from "./validate";
import { AUTONOMOUS_LINE } from "./prompt";
import { planCommitted } from "./rounds";
import { threadsAfterCommit } from "./threads";
import { isAutonomous } from "./types";
import { callerSessionId } from "./sessionTools";

/// The draft revision number: always one past the last committed one.
export function draftRev(run: Run): number {
  return (Number(run.env_rev) || 0) + 1;
}

/// Resolve the calling session. With `register`, a session that has no
/// `session_index` entry and names a run becomes its ENVIRONMENT BUILDER here
/// — the same way a fresh findings reviewer registers on its first
/// `sbr_ledger_update` — so from this call on it is a run session and is
/// refused the run-control tools.
function envCaller(
  a: Record<string, any>,
  context: any,
  action: string,
  opts: { register: boolean } = { register: true },
) {
  const sid = callerSessionId(context);
  if (!sid) {
    throw new Error(
      "this call has no session context, so the plugin cannot tell which run session you are; " +
        "call it from the session the orchestrator spawned for the environment",
    );
  }
  const named = optString(a, "run_id", 80);
  let entry = getSessionIndex(sid);
  if (entry && named && named !== entry.run_id) {
    throw new Error(`this session belongs to run ${entry.run_id} and cannot ${action} on run ${named}`);
  }
  if (!entry && !opts.register) {
    throw new Error(
      `only a storyboarding run's own sessions can ${action}; this session is not one of them. ` +
        "Call sbr_brief({ review_id, role }) first if you are a reviewer.",
    );
  }
  const runId = named || entry?.run_id || "";
  if (!runId) {
    throw new Error(
      `run_id is required to ${action}: this session does not belong to a storyboarding run yet, ` +
        "so pass the run id the orchestrator gave you",
    );
  }
  const first = requireRun(runId);
  tick(first);
  const run = requireRun(first.id);
  if (!entry) {
    putSessionIndex(sid, { run_id: run.id, review_id: null, role: "environment_builder", progress_seq: 1 });
    entry = getSessionIndex(sid)!;
    run.env_session_id = sid;
    run.updated_at = nowIso();
    putRun(run);
    appendActivity(run.id, "An environment builder session registered", "info");
  } else {
    clearSessionIdle(sid);
  }
  return { run: requireRun(run.id), sid, entry, role: entry.role };
}

export function paneCountOf(run: Run): number {
  const registered = Math.max(getPanes(run.id, run.sb_rev).length, Number(run.pane_count) || 0);
  // Write mode: panes are registered only once all are drawn, so the shot plan
  // bounds pane indexes before that.
  if (run.mode === "write" && (run.shot_plan_rev ?? 0) > 0) {
    const planned = getShotPlan(run.id, run.shot_plan_rev as number)?.length ?? 0;
    return Math.max(registered, planned);
  }
  return registered;
}

/// The model of one revision, with an empty one for a revision never written
/// (so a first `sbr_env_get` answers with a shape, not a null).
function modelOf(run: Run, rev: number): EnvModel {
  return getEnv(run.id, rev) ?? emptyEnv(run.id, rev, run.created_at);
}

/// Which revision a caller means when it does not say: a reviewer gets the
/// revision ITS REVIEW froze (that is what it must audit), anybody else the
/// draft when there is one, else the last committed revision.
function defaultRev(run: Run, entry: { review_id: string | null }): number {
  if (entry.review_id) {
    const review = getReview(run.id, entry.review_id);
    if (review) return review.env_rev;
  }
  const draft = draftRev(run);
  return getEnv(run.id, draft) ? draft : (Number(run.env_rev) || 0);
}

function revArg(a: Record<string, any>, run: Run): number | null {
  const rev = intArg(a, "env_rev", 0, 100000);
  if (rev === null) return null;
  const max = draftRev(run);
  if (rev > max) {
    throw new Error(
      `env_rev ${rev} does not exist: this run's committed revisions are 1…${run.env_rev || 0} and ` +
        `its draft is r${max}`,
    );
  }
  return rev;
}
/// The panes the builder keys positions and cameras by. In a write run before
/// the panes are drawn (and registered) that is the shot plan: index = plan
/// order, which is how the panes will be registered.
function envPanes(run: Run): Record<string, unknown>[] {
  const registered = getPanes(run.id, run.sb_rev);
  if (registered.length || run.mode !== "write" || !(Number(run.shot_plan_rev) > 0)) {
    return registered.map((p) => ({ pane: p.index, label: p.label, scene: p.scene }));
  }
  return (getShotPlan(run.id, Number(run.shot_plan_rev)) ?? []).map((p, index) => ({
    pane: index,
    index,
    id: p.id,
    label: p.id,
    scene: sceneOf(p.id),
    beat: p.beat,
    shot: p.shot,
    cast: p.cast,
    props: p.props,
    room_id: p.room_id,
    camera_id: p.camera_id,
  }));
}

// ── sbr_env_get ─────────────────────────────────────────────────────────────
/// A run with a committed model has its builder: a session that is not part of
/// the run (an owner's chat, a helper) only READS here. It becomes the builder
/// by its first `sbr_env_upsert`, never by looking. (Registering on a read once
/// put an outside chat in the builder's place on a live run.)
function outsideReader(a: Record<string, any>, context: any): Run | null {
  const sid = callerSessionId(context);
  const named = optString(a, "run_id", 80);
  if (!sid || !named || getSessionIndex(sid)) return null;
  const run = requireRun(named);
  return Number(run.env_rev) > 0 && run.env_session_id ? run : null;
}

/// `release`: a session that became the builder without ever editing the model
/// hands the role back to the last session that did.
function releaseBuilder(run: Run, sid: string, role: Role): unknown {
  if (role !== "environment_builder") throw new Error(`this session is the ${role} of run ${run.id}; only an environment builder can hand that role back`);
  let previous: string | null = null;
  for (let rev = draftRev(run); rev > 0; rev--) {
    for (const by of [...(getEnv(run.id, rev)?.edited_by ?? [])].reverse()) {
      if (by === sid) throw new Error(`this session edited environment revision r${rev}, so it stays an environment builder of run ${run.id}`);
      const e = getSessionIndex(by);
      if (!previous && e?.run_id === run.id && e.role === "environment_builder") previous = by;
    }
  }
  if (run.env_session_id === sid) {
    if (!previous) throw new Error(`run ${run.id} has no earlier environment builder to hand the role back to`);
    run.env_session_id = previous;
    run.updated_at = nowIso();
    putRun(run);
  }
  deleteSessionIndex(sid);
  appendActivity(run.id, "A session that never edited the environment handed the builder's role back", "info");
  return { run_id: run.id, released: true, env_session_id: run.env_session_id, next: "This session no longer belongs to the run." };
}

export function toolEnvGet(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "env_rev", "release"]);
  // env_rev 0 is no revision: a session whose tool list predates `release`
  // can still ask for it that way.
  const release = a.release === true || a.env_rev === 0;
  const outside = outsideReader(a, context);
  if (outside) {
    if (release) throw new Error(`this session is not part of run ${outside.id}; there is nothing to hand back`);
    const rev = revArg(a, outside) ?? Number(outside.env_rev);
    const geo = geoForRevision(outside, rev);
    return {
      run_id: outside.id,
      role: null,
      env: envAnswer(modelOf(outside, rev)),
      env_rev: rev,
      committed_rev: Number(outside.env_rev),
      draft_rev: getEnv(outside.id, draftRev(outside)) ? draftRev(outside) : null,
      pane_count: paneCountOf(outside),
      panes: envPanes(outside),
      checks: geo ? { problems: geo.problems, missing: geo.missing } : null,
      next: "Read only: this session is not part of the run. If you were asked to edit the environment, sbr_env_upsert with this run_id makes you its environment builder.",
    };
  }
  const { run, sid, entry } = envCaller(a, context, "read the environment model");
  if (release) return releaseBuilder(run, sid, entry.role);
  const rev = revArg(a, run) ?? defaultRev(run, entry);
  const model = modelOf(run, rev);
  const paneCount = paneCountOf(run);
  const geo = rev > 0 ? geoForRevision(run, rev) : null;
  const draft = draftRev(run);
  return {
    run_id: run.id,
    role: entry.role,
    env: envAnswer(model),
    env_rev: rev,
    committed_rev: Number(run.env_rev) || 0,
    draft_rev: getEnv(run.id, draft) ? draft : null,
    pane_count: paneCount,
    panes: envPanes(run),
    checks: geo ? { problems: geo.problems, missing: geo.missing } : null,
    next:
      entry.role === "environment_builder"
        ? `Edit the draft (r${draft}) with sbr_env_upsert, then freeze it with sbr_env_commit. ` +
          "Positions and cameras are per pane, so every pane the review needs geometry for must " +
          "have both." +
          (isAutonomous(run) ? ` ${AUTONOMOUS_LINE}` : "") +
          (getPanes(run.id, run.sb_rev).length === 0 && run.mode === "write"
            ? " The panes are not drawn yet: `panes` lists the shot plan's rows (pane = plan order, " +
              "which is how they will be registered), with each row's cast, props, room_id and camera_id."
            : "")
        : "This is the environment model your review was frozen against; the computed checks are in " +
          "your brief and in sbr_geo_checks.",
  };
}

// ── sbr_env_upsert ──────────────────────────────────────────────────────────

const UPSERT_ARGS = ["run_id", "note", ...ENV_PATCH_FIELDS];

/// What each role may write.
const WRITABLE: Record<string, readonly string[]> = {
  environment_builder: ENV_PATCH_FIELDS,
  inventory: ["required", "remove"],
};

export function toolEnvUpsert(args: any, context: any): unknown {
  const a = argsOf(args, UPSERT_ARGS);
  const { run, sid, entry } = envCaller(a, context, "edit the environment model");
  const fields = WRITABLE[entry.role];
  if (!fields) {
    throw new Error(
      `a ${entry.role} session cannot edit the environment model; that is the environment builder's ` +
        "(the inventory reviewer may write its `required` list)",
    );
  }
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; the environment model cannot be edited`);
  }

  if (entry.role === "inventory") {
    // Only the required list, and never from the session that edited the
    // revision it audits (PLAN.md, Roles).
    if (a.remove !== undefined && a.remove !== null) {
      if (!isObj(a.remove)) throw new Error("remove must be an object of lists of ids");
      onlyKeys(a.remove, ["required"], "remove");
    }
    if (sid === run.env_session_id) {
      throw new Error(
        "this session built the environment model, so it cannot also audit it; the inventory " +
          "reviewer must be a session that never edited the model",
      );
    }
    const audited = entry.review_id ? getReview(run.id, entry.review_id)?.env_rev ?? 0 : 0;
    const auditedModel = audited > 0 ? getEnv(run.id, audited) : null;
    if (auditedModel && auditedModel.edited_by.includes(sid)) {
      throw new Error(
        `this session edited environment revision r${audited}, which is the revision your review ` +
          "audits; the inventory reviewer must not audit a revision it edited",
      );
    }
  }

  const rev = draftRev(run);
  const existing = getEnv(run.id, rev);
  const at = nowIso();
  const base: EnvModel = existing
    ? existing
    : run.env_rev > 0
      ? {
          // A new draft starts as a copy of the revision in force, so an edit
          // never loses what earlier revisions established.
          ...modelOf(run, run.env_rev),
          env_rev: rev,
          committed: false,
          edited_by: [],
          created_at: at,
          updated_at: at,
        }
      : emptyEnv(run.id, rev, at);

  const applied = applyEnvPatch(base, a, { paneCount: paneCountOf(run), fields });
  const model = applied.model;
  model.committed = false;
  model.updated_at = at;
  model.edited_by = [...new Set([...model.edited_by, sid])];
  putEnv(model);

  const note = optString(a, "note", LIMITS.summary);
  const what = Object.entries(applied.touched)
    .map(([kind, ids]) => `${kind} ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? "…" : ""}`)
    .join("; ");
  appendActivity(
    run.id,
    clip(`Environment draft r${rev} edited by the ${entry.role}: ${note || what || "no change"}`, 200),
    "info",
  );
  const after = requireRun(run.id);
  after.now = clip(note || `Environment draft r${rev}: ${what || "no change"}`, LIMITS.activityLine);
  after.updated_at = at;
  putRun(after);

  return {
    env_rev: rev,
    committed: false,
    touched: applied.touched,
    panes: applied.panes,
    counts: envSummary(model),
    next:
      `The draft is r${rev} and is not reviewed yet. Keep editing with sbr_env_upsert, then call ` +
      "sbr_env_commit to make it a revision. Every pane the geometry checks must cover needs a " +
      "camera and the position of each character in it.",
  };
}

// ── sbr_env_commit ──────────────────────────────────────────────────────────

export function toolEnvCommit(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "summary"]);
  const { run, sid, entry } = envCaller(a, context, "commit the environment model");
  if (entry.role !== "environment_builder") {
    throw new Error(
      `a ${entry.role} session cannot commit the environment model; only the environment builder can`,
    );
  }
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; the environment model cannot be committed`);
  }
  const rev = draftRev(run);
  const draft = getEnv(run.id, rev);
  if (!draft) {
    throw new Error(
      `there is nothing to commit: no edit has been made since r${run.env_rev || 0}. Build the ` +
        "model with sbr_env_upsert first.",
    );
  }
  if (!draft.rooms.length) {
    throw new Error(
      "the draft has no room: a model without rooms cannot place a camera or an item. Add the " +
        "rooms, the walls and the characters before committing.",
    );
  }
  const summary = optString(a, "summary", LIMITS.summary);
  const at = nowIso();
  draft.committed = true;
  draft.updated_at = at;
  draft.edited_by = [...new Set([...draft.edited_by, sid])];
  putEnv(draft);

  const after = requireRun(run.id);
  after.env_rev = rev;
  after.now = clip(summary || `Environment r${rev} committed`, LIMITS.activityLine);
  after.updated_at = at;
  putRun(after);
  appendActivity(
    run.id,
    clip(`Environment r${rev} committed${summary ? `: ${summary}` : ""}`, 200),
    "info",
  );

  // The engine runs on every commit. A review that is already running froze
  // an EARLIER revision and keeps it, so its computed findings are not
  // rewritten here; the review that freezes this revision gets them when it
  // starts (flow.ts, `recordComputedFindings`).
  const fresh = requireRun(after.id);
  const geo = geoForRevision(fresh, rev);
  let wrote = 0;
  let frozen: Review | null = null;
  for (const review of listReviews(fresh)) {
    if (review.status !== "running") continue;
    frozen = review;
    if (review.env_rev === rev) wrote += recordComputedFindings(requireRun(fresh.id), review).length;
  }
  // A decided issue thread this commit applies: ONE change citing it (threads.ts).
  const applied = threadsAfterCommit(fresh.id, "env", { summary: summary ?? "" });
  // The arbiter's corrections of a fix round: one change too (rounds.ts).
  planCommitted(fresh.id, sid);

  return {
    env_rev: rev,
    counts: envSummary(draft),
    checks: {
      panes: geo.panes.length,
      problems: geo.problems,
      missing: geo.missing,
      by_check: byCheck(geo.facts),
    },
    computed_findings: wrote,
    ...(applied.length ? { threads_applied: applied } : {}),
    live_review:
      frozen && frozen.env_rev !== rev
        ? `${frozen.label} is running against environment r${frozen.env_rev} and keeps it; record a ` +
          "change (sbr_submit_change with env_touched) so this revision is reviewed"
        : null,
    next:
      geo.problems > 0
        ? `The engine found ${geo.problems} problem(s) in this revision. They are recorded as ` +
          "computed findings of the review that runs on it, and the geospatial and framing " +
          "reviewers are asked to confirm them against the drawings."
        : "The engine found nothing wrong in this revision. Tell the orchestrator the environment " +
          "is ready.",
  };
}

function byCheck(facts: { check: string; ok: boolean }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of facts) {
    if (f.ok) continue;
    out[f.check] = (out[f.check] ?? 0) + 1;
  }
  return out;
}

// ── sbr_geo_checks ──────────────────────────────────────────────────────────

const GEO_ROLES = ["geospatial", "framing"];

export function toolGeoChecks(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "review_id", "from", "to", "pane"]);
  const { run, entry } = envCaller(a, context, "read the computed geometry checks", { register: false });
  if (!GEO_ROLES.includes(entry.role)) {
    throw new Error(
      `a ${entry.role} session cannot read the computed geometry checks; they are for the ` +
        `${GEO_ROLES.join(" and ")} reviewers. The environment builder sees the same numbers in ` +
        "sbr_env_get.",
    );
  }
  const reviewId = str(a.review_id) || entry.review_id || run.active_review_id || "";
  if (!reviewId) throw new Error("review_id is required: this session has no review of its own yet");
  const review = getReview(run.id, reviewId);
  if (!review) throw new Error(`review ${reviewId} is not a review of run ${run.id}`);

  const paneCount = paneCountOf(run);
  const one = intArg(a, "pane", 0, Math.max(0, paneCount - 1));
  const from = one !== null ? one : (intArg(a, "from", 0, Math.max(0, paneCount - 1)) ?? 0);
  const to = one !== null ? one : (intArg(a, "to", 0, Math.max(0, paneCount - 1)) ?? Math.max(0, paneCount - 1));
  if (to < from) throw new Error(`to (${to}) is before from (${from})`);

  const out = geoForReview(run, review);
  const range = out.facts.filter((f) => f.pane >= from && f.pane <= to);
  const block = geoBlock({ ...out, facts: range }, entry.role);
  return {
    run_id: run.id,
    review_id: review.id,
    role: entry.role,
    from,
    to,
    sb_rev: review.sb_rev,
    ...block,
  };
}

// ── Registry ────────────────────────────────────────────────────────────────

export const ENV_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_env_get: toolEnvGet,
  sbr_env_upsert: toolEnvUpsert,
  sbr_env_commit: toolEnvCommit,
  sbr_geo_checks: toolGeoChecks,
};

export const ENV_TOOL_NAMES = Object.keys(ENV_TOOLS);

const PANE_KEYED = "An object keyed by PANE INDEX (as a string), e.g. { \"0\": …, \"1\": … }.";

const ROW = (props: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties: props,
  required,
  additionalProperties: false,
});

const NUM = (description: string) => ({ type: "number", description });
const TEXT = (description: string) => ({ type: "string", description });

export const ENV_TOOL_SCHEMAS = [
  {
    name: "sbr_env_get",
    description:
      "Read one revision of the environment model: rooms, walls, doors, items, characters, the " +
      "per-pane character positions and pane cameras, the set states and the inventory " +
      "reviewer's required list, plus how many computed geometry problems that revision has. " +
      "Without env_rev you get the revision YOUR review was frozen against, or the draft when " +
      "you are the environment builder. While the run has no committed model, calling it as a " +
      "fresh session registers you as this run's environment builder; after that an outside " +
      "session only reads.",
    input_schema: {
      type: "object",
      properties: {
        run_id: TEXT("The run. Optional inside a run's own session."),
        env_rev: {
          type: "integer",
          description: "Which revision to read. Default: the one your review froze, else the draft.",
        },
        release: {
          type: "boolean",
          description: "true: hand the environment builder's role back, for a session that got it by mistake and never edited the model (env_rev 0 means the same).",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_env_upsert",
    description:
      "Edit the environment model's DRAFT revision. Units are metres, x east and y SOUTH (as on " +
      "the plan), z up. Every list is upserted BY ID: an id the model already holds is updated " +
      "field by field (what you leave out keeps its value), a new id must carry every field " +
      "without a default, and nothing is ever renamed — `remove` is the only way an entry leaves " +
      "the model. Openings are GAPS BETWEEN WALL SEGMENTS: split a wall into two segments where a " +
      "door is, and add the door itself to `doors`. The geometry checks need, for every pane they " +
      "cover, a camera and the position of each character in it. Nothing is reviewed until " +
      "sbr_env_commit. For the environment builder; the inventory reviewer may write only " +
      "`required`.",
    input_schema: {
      type: "object",
      properties: {
        run_id: TEXT("The run. Optional inside a run's own session."),
        rooms: {
          type: "array",
          description: "Rooms, as rectangles on the plan.",
          items: ROW(
            {
              id: TEXT('Stable id, e.g. "A".'),
              name: TEXT('Name shown on the plan, e.g. "Airlock A".'),
              x: NUM("West edge, in metres."),
              y: NUM("North edge, in metres (y runs south)."),
              w: NUM("Width, in metres."),
              h: NUM("Depth, in metres."),
              level: { type: "integer", description: "Deck or storey; 0 by default." },
            },
            ["id"],
          ),
        },
        walls: {
          type: "array",
          description:
            "Wall segments. An opening is a gap between two segments, so a route through a door " +
            "is clear without the door being consulted.",
          items: ROW(
            {
              id: TEXT('Stable id, e.g. "W-12" (several segments may share one id).'),
              x1: NUM("One end, x."),
              y1: NUM("One end, y."),
              x2: NUM("The other end, x."),
              y2: NUM("The other end, y."),
              height: NUM("Height in metres; 2.6 by default."),
            },
            ["id"],
          ),
        },
        doors: {
          type: "array",
          description: "Doors, hatches and windows, as the segment of the gap they fill.",
          items: ROW(
            {
              id: TEXT('Stable id, e.g. "D-3".'),
              kind: { type: "string", enum: ["door", "hatch", "window"], description: "What it is." },
              x1: NUM("One end, x."),
              y1: NUM("One end, y."),
              x2: NUM("The other end, x."),
              y2: NUM("The other end, y."),
              statesByPane: {
                type: "object",
                description: `${PANE_KEYED} The state it is in from that pane on ("open", "closed").`,
              },
            },
            ["id"],
          ),
        },
        items: {
          type: "array",
          description: "Set dressing and fixtures: anything the storyboard can get wrong.",
          items: ROW(
            {
              id: TEXT('Stable id, e.g. "HV-03".'),
              name: TEXT('What it is, e.g. "Valve".'),
              room: TEXT("Id of the room it stands in; it must be in the model."),
              x: NUM("Position, x."),
              y: NUM("Position, y."),
              w: NUM("Size east-west, in metres."),
              d: NUM("Size north-south, in metres."),
              h: NUM("Height, in metres."),
              rotationDeg: NUM("Rotation on the plan; 0 by default."),
              source: TEXT('Where it comes from, e.g. "manuscript p.41".'),
              provisional: { type: "boolean", description: "True while you are not sure it is there." },
              positionsByPane: {
                type: "object",
                description:
                  `${PANE_KEYED} Where it stands in that pane, as { x, y }, when it is moved ` +
                  "during the scene. The object-jump check reads these: a move with no set-state " +
                  "change recorded is a finding.",
              },
            },
            ["id"],
          ),
        },
        characters: {
          type: "array",
          description: "The characters whose positions the panes place.",
          items: ROW(
            {
              id: TEXT('Stable id, e.g. "mara".'),
              name: TEXT("Name as the manuscript writes it."),
              heightM: NUM("Height in metres; 1.75 by default (it sets the expected shot size)."),
              colour: TEXT("Colour on the plan, as #rrggbb."),
            },
            ["id"],
          ),
        },
        positions: {
          type: "object",
          description:
            `${PANE_KEYED} Each value is character id → { x, y, facingDeg, z, posture }: where each character ` +
            "is in that pane. posture: standing (default), sitting, lying (facingDeg is then where the HEAD points) or floating; " +
            "z: height in metres of what carries them, needed when it is not the floor or the item they are placed on. The 180° line, the routes and the sightlines are computed from " +
            "these.",
        },
        cameras: {
          type: "object",
          description:
            `${PANE_KEYED} Each value is the pane camera: { x, y, z, yawDeg, pitchDeg, fovDeg, ` +
            "aspect }. yawDeg runs from east towards south like the plan's y, pitchDeg is positive " +
            "looking UP; z 1.5, pitch 0, fov 55 and aspect 1.667 by default. The expected shot " +
            "size and the in-frame check are computed from these.",
        },
        set_states: {
          type: "array",
          description:
            "States of the set that change during the scene (a hatch, a light, a valve). A moved " +
            "item is only motivated when a set state changes value in the same pane.",
          items: ROW(
            {
              id: TEXT('Stable id, e.g. "hatch-d2".'),
              label: TEXT("What it is, for the page's state rows."),
              valuesByPane: {
                type: "object",
                description: `${PANE_KEYED} The value it takes from that pane on.`,
              },
              motivatedBy: TEXT("The beat that causes the change."),
            },
            ["id"],
          ),
        },
        required: {
          type: "array",
          description:
            "The inventory reviewer's independently derived list of what each room must hold. " +
            "Only the environment builder and the inventory reviewer may write it.",
          items: ROW(
            {
              id: TEXT("Stable id of the required item."),
              name: TEXT("What it is."),
              room: TEXT("Id of the room it must be in."),
              w: NUM("Expected size east-west."),
              d: NUM("Expected size north-south."),
              h: NUM("Expected height."),
              source: TEXT("Where the requirement comes from."),
            },
            ["id"],
          ),
        },
        remove: {
          type: "object",
          description:
            "Ids to take out of the model, by kind: { rooms, walls, doors, items, characters, " +
            "set_states, required }. A room that still holds items is refused by name.",
        },
        note: TEXT("One line for the page's live status."),
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_env_commit",
    description:
      "Freeze the draft as a NEW environment revision and record it on the run. The geometry " +
      "engine runs on it and its answer says what it found, per check. The reviews that start " +
      "from now on are frozen against this revision and carry its computed findings; a review " +
      "that is already running keeps the revision it froze, so record a change (with " +
      "env_touched) when you correct the model during a review. For the environment builder.",
    input_schema: {
      type: "object",
      properties: {
        run_id: TEXT("The run. Optional inside a run's own session."),
        summary: TEXT("What this revision changed, in one line."),
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_geo_checks",
    description:
      "The computed geometry results for a range of panes of your review: the 180° line, routes " +
      "against walls, sightlines, camera positions, object jumps, the expected shot size and the " +
      "in-frame check, each with the numbers behind it. Every result that is a problem is ALREADY " +
      "a computed finding of the review: confirm it against the drawing and report a finding of " +
      "your own only for what the drawing shows and the model does not. For the geospatial and " +
      "framing reviewers.",
    input_schema: {
      type: "object",
      properties: {
        run_id: TEXT("The run. Optional inside a run's own session."),
        review_id: TEXT("The review. Optional: your own review is the default."),
        from: { type: "integer", description: "First pane index of the range; 0 by default." },
        to: { type: "integer", description: "Last pane index of the range; the last pane by default." },
        pane: { type: "integer", description: "One pane only (the same as from = to = this)." },
      },
      required: [],
      additionalProperties: false,
    },
  },
];
