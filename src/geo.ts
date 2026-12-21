// The one module that joins the geometry engine to the store (PLAN.md,
// Geometry Engine). It reads an environment revision, the panes of a
// storyboard revision and what the `framing` and `shot_grammar` reviewers
// said the drawings show, runs every check, and turns the facts that are not
// `ok` into COMPUTED findings.
//
// It imports no flow function, so `flow.ts` can call it while it owns the
// review document: the computed findings are recorded by the caller, with
// `recordFinding`, exactly like a reviewer's own.
//
// The results are never cached: a check is cheap, and the drawn-vs-expected
// comparison changes the moment a reviewer reports, so a cached document
// would be stale the first time it mattered.

import {
  type GeoDrawn,
  type GeoFact,
  type GeoOutput,
  type GeoPane,
  type ShotSize,
  runGeometry,
} from "./geometry";
import { sceneOf } from "./rules";
import { getEnv, getPanes, getReport, getShotPlan } from "./store";
import {
  type EnvModel,
  type Review,
  type ReviewerRole,
  type Run,
  type Severity,
  emptyEnv,
} from "./types";

/// A computed finding, in the shape `recordFinding` takes (`FindingInput`
/// plus the fact's stable id).
export interface ComputedFinding {
  role: ReviewerRole;
  pane: number;
  severity: Severity;
  message: string;
  evidence: string;
  fix: string;
  box: null;
  map_pin: [number, number] | null;
  object_id: string | null;
  wall_id: string | null;
  computed: true;
  computed_id: string;
}

/// The model of one revision, or an empty one so a reviewer sees a shape and
/// `missing` tells it what the model does not say yet.
export function envOf(runId: string, envRev: number, at = ""): EnvModel {
  return getEnv(runId, envRev) ?? emptyEnv(runId, envRev, at);
}

export function geoPanes(runId: string, sbRev: number): GeoPane[] {
  return getPanes(runId, sbRev).map((p) => ({ index: p.index, label: p.label, scene: p.scene }));
}

/// Write mode: each pane's planned shot size and motivation from the current
/// shot plan (matched by label = pane id), for the framing checks. Review
/// mode has no plan: only a drawn shot is known there.
export function withPlan(run: Run, panes: GeoPane[]): GeoPane[] {
  if (run.mode !== "write" || !(Number(run.shot_plan_rev) > 0)) return panes;
  const rows = new Map((getShotPlan(run.id, Number(run.shot_plan_rev)) ?? []).map((p) => [p.id, p]));
  return panes.map((p) => {
    const row = rows.get(p.label);
    return row ? { ...p, shot: row.shot, motivation: row.motivation ?? null } : p;
  });
}

/// The registered panes or, in a write run before they are drawn, the shot
/// plan's rows as panes (index = plan order, label = pane id, the same as
/// they will be registered), so the environment builder's geometry checks
/// cover the planned panes.
export function plannedPanes(run: Run): GeoPane[] {
  const registered = geoPanes(run.id, run.sb_rev);
  if (registered.length || run.mode !== "write" || !(Number(run.shot_plan_rev) > 0)) return withPlan(run, registered);
  return (getShotPlan(run.id, Number(run.shot_plan_rev)) ?? []).map((p, index) => ({
    index,
    label: p.id,
    scene: sceneOf(p.id),
    shot: p.shot,
    motivation: p.motivation ?? null,
  }));
}

const SHOTS: ShotSize[] = ["ECU", "CU", "MCU", "MS", "WS", "EWS"];

function shot(v: unknown): ShotSize | null {
  return typeof v === "string" && (SHOTS as string[]).includes(v) ? (v as ShotSize) : null;
}

function rows(data: Record<string, unknown> | undefined, key = "panes"): Record<string, any>[] {
  const v = data?.[key];
  return Array.isArray(v) ? (v.filter((r) => r && typeof r === "object") as Record<string, any>[]) : [];
}

/// What the drawings show, out of the `framing` and `shot_grammar` reports of
/// this review. Those are the only facts about a DRAWING the engine can be
/// given: everything else it computes itself.
export function drawnOf(runId: string, reviewId: string): Record<string, GeoDrawn> {
  const out: Record<string, GeoDrawn> = {};
  const framing = getReport(runId, reviewId, "framing")?.data;
  const grammar = getReport(runId, reviewId, "shot_grammar")?.data;
  for (const r of rows(framing)) {
    if (!Number.isInteger(r.pane)) continue;
    const k = String(r.pane);
    out[k] = {
      ...(out[k] ?? {}),
      shot_framing: shot(r.shot),
      angle: typeof r.angle === "string" ? r.angle : null,
      characters: Array.isArray(r.characters) ? r.characters.map((c: unknown) => String(c)) : null,
    };
  }
  for (const r of rows(grammar)) {
    if (!Number.isInteger(r.pane)) continue;
    const k = String(r.pane);
    out[k] = {
      ...(out[k] ?? {}),
      shot_grammar: shot(r.shot),
      side: typeof r.side === "string" ? r.side : null,
    };
  }
  // The character reviewer's drawn head-top / feet positions (`heights`), for
  // the height-ratio check.
  const character = getReport(runId, reviewId, "character")?.data;
  for (const r of rows(character)) {
    if (!Number.isInteger(r.pane) || !Array.isArray(r.heights)) continue;
    const k = String(r.pane);
    const heights: Record<string, { top: number; bottom: number }> = {};
    for (const h of r.heights) {
      if (h && typeof h.character === "string" && typeof h.top === "number" && typeof h.bottom === "number") {
        heights[h.character] = { top: h.top, bottom: h.bottom };
      }
    }
    out[k] = { ...(out[k] ?? {}), heights };
  }
  return out;
}

/// Every computed result for one review: its frozen environment and
/// storyboard revisions, its scope, and the drawn evidence reported so far.
export function geoForReview(run: Run, review: Review): GeoOutput {
  return runGeometry({
    env: envOf(run.id, review.env_rev, review.created_at),
    panes: withPlan(run, geoPanes(run.id, review.sb_rev > 0 ? review.sb_rev : run.sb_rev)),
    drawn: drawnOf(run.id, review.id),
    scope: review.scope,
  });
}

/// Every computed result for a revision of the model, with no review behind
/// it (the environment builder's commit and the page's environment view).
export function geoForRevision(run: Run, envRev: number, scope?: number[] | null): GeoOutput {
  return runGeometry({
    env: envOf(run.id, envRev, run.created_at),
    panes: plannedPanes(run),
    drawn: null,
    scope: scope ?? null,
  });
}

/// The facts that are problems, as computed findings, for the roles this
/// review actually staffed. A fact of a role the run disabled is dropped:
/// there would be nobody to confirm it.
export function computedFindings(out: GeoOutput, roles: string[]): ComputedFinding[] {
  const enabled = new Set(roles);
  return out.facts
    .filter((f) => !f.ok && enabled.has(f.role))
    .map((f) => ({
      role: f.role as ReviewerRole,
      pane: f.pane,
      severity: f.severity,
      message: f.message,
      evidence: f.evidence,
      fix: f.fix,
      box: null as null,
      map_pin: f.map_pin,
      object_id: f.object_id,
      wall_id: f.wall_id,
      computed: true as const,
      computed_id: f.id,
    }));
}

/// Which checks a role is shown. The 180° line is computed on the plan, so it
/// is the geospatial reviewer's finding, but the shot-grammar reviewer is
/// shown it too (PLAN.md, Reviewer Views: its cut cards are computed).
const ROLE_FACTS: Record<string, (f: GeoFact) => boolean> = {
  geospatial: (f) => f.role === "geospatial",
  framing: (f) => f.role === "framing",
  shot_grammar: (f) =>
    f.check === "line_180" ||
    f.check === "expected_shot" ||
    f.check === "drawn_side" ||
    f.check === "lens_contact" ||
    f.check === "frontal_run",
  character: (f) => f.check === "height_mismatch",
};

export function rolesWithGeo(): string[] {
  return Object.keys(ROLE_FACTS);
}

/// The `geo` block of a brief, or of `sbr_geo_checks`: the facts for this
/// role, what is a problem, and what the model cannot say yet.
export function geoBlock(
  out: GeoOutput,
  role: string,
  opts: { advisory?: boolean } = {},
): Record<string, unknown> {
  const keep = ROLE_FACTS[role] ?? (() => false);
  const facts = out.facts.filter(keep);
  const problems = facts.filter((f) => !f.ok);
  return {
    available: true,
    env_rev: out.env_rev,
    panes: out.panes,
    expected_shot: out.expected_shot,
    problems: problems.length,
    missing: out.missing,
    checks: facts,
    note: opts.advisory
      ? "These results are computed from the environment model for your information: the findings " +
        "they imply are filed under the geospatial and framing reviewers, not under you — except " +
        "frontal_run (a run of tight frontal panes), which is ALREADY recorded as your computed " +
        "finding: confirm it against the drawings."
      : problems.length
        ? "Each problem below is ALREADY recorded as a computed finding of this review. Confirm it " +
          "against the drawing: list its check id (or ledger id) in sbr_report's `confirmed`, and report a finding of your own only for " +
          "something the drawing shows that the model does not."
        : "Nothing is wrong in the model for your panes. Check what the drawings themselves show " +
          "and report only what you can see.",
  };
}
