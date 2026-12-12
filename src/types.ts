// Shared types, roles and limits (docs/PLAN.md: Roles, Data Model, Document
// Shapes). Pure: no host calls, so every module here loads under vitest.

// ── Roles ───────────────────────────────────────────────────────────────────

/// The eleven reviewer roles, in the plan's and the design's order.
export const REVIEWER_ROLES = [
  "dialogue",
  "anatomy",
  "character",
  "environment",
  "shot_grammar",
  "coverage",
  "cold_read",
  "timing_sound",
  "geospatial",
  "framing",
  "inventory",
] as const;

export type ReviewerRole = (typeof REVIEWER_ROLES)[number];

/// Every role id that can own a session: the reviewers plus the orchestrator
/// and the environment builder (which is not a reviewer).
export const ROLES = [...REVIEWER_ROLES, "orchestrator", "environment_builder"] as const;

export type Role = (typeof ROLES)[number];

/// Reviewers that never look at a drawing, so a vision-capable model is not
/// required for them (PLAN.md, Sessions).
export const TEXT_ONLY_ROLES: ReviewerRole[] = ["dialogue", "coverage", "timing_sound"];

/// Display name, 2-letter avatar and colour per role, from
/// design/f-reviewer-views.html (`SDEF`).
export const ROLE_INFO: Record<Role, { name: string; initials: string; colour: string }> = {
  orchestrator: { name: "Orchestrator", initials: "OR", colour: "#8b9cff" },
  dialogue: { name: "Dialogue", initials: "DL", colour: "#5ec8ff" },
  anatomy: { name: "Anatomy", initials: "AN", colour: "#ff8fb1" },
  character: { name: "Character", initials: "CH", colour: "#c38bff" },
  environment: { name: "Environment", initials: "EN", colour: "#37d39a" },
  shot_grammar: { name: "Shot grammar", initials: "SG", colour: "#f5b84b" },
  coverage: { name: "Story coverage", initials: "SC", colour: "#7ee0d1" },
  cold_read: { name: "Cold read", initials: "CR", colour: "#ffd27a" },
  timing_sound: { name: "Timing & sound", initials: "TS", colour: "#9fb0ff" },
  geospatial: { name: "Geospatial · 2D", initials: "2D", colour: "#ff7a59" },
  framing: { name: "Framing · 3D", initials: "3D", colour: "#ff7ad9" },
  inventory: { name: "Inventory", initials: "IN", colour: "#b6e36b" },
  environment_builder: { name: "Environment builder", initials: "EB", colour: "#8be3ff" },
};

export function roleName(role: string): string {
  return (ROLE_INFO as Record<string, { name: string }>)[role]?.name ?? role;
}

// ── Run, review and finding vocabularies ────────────────────────────────────

/// Run status. `intake` until the panes are registered, `reviewing` while a
/// review is batching or running, `needs-owner` when the round cap or a
/// regression paused it, `closed` when the closing rules are met.
export const RUN_STATUSES = ["intake", "reviewing", "needs-owner", "closed", "cancelled", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/// The run is still moving on its own (drives the page's 5 s poll).
export function isLive(run: Pick<Run, "status">): boolean {
  return run.status === "intake" || run.status === "reviewing";
}

/// The phase bar in the design's header (`PHASES`).
export const PHASES = [
  "intake",
  "environment",
  "freeze",
  "review",
  "findings",
  "fixes",
  "re_review",
  "close",
] as const;
export type Phase = (typeof PHASES)[number];

export const PHASE_LABELS: Record<Phase, string> = {
  intake: "Intake",
  environment: "Environment",
  freeze: "Freeze",
  review: "Review",
  findings: "Findings",
  fixes: "Fixes",
  re_review: "Re-review",
  close: "Close",
};

export const REVIEW_KINDS = ["full", "change", "final"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_STATUSES = ["batching", "running", "done", "superseded", "cancelled"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const SEVERITIES = ["BLOCKER", "MAJOR", "MINOR"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const PANE_STATES = ["pending", "checking", "clear", "finding", "n/a"] as const;
export type PaneState = (typeof PANE_STATES)[number];

export const LEDGER_STATUSES = ["open", "fixed", "resolved-by-evidence", "needs-decision", "waived"] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

export const ACTIVITY_STATUSES = ["info", "finding", "done", "failed"] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

// ── Limits ──────────────────────────────────────────────────────────────────

/// Input and document bounds. Every one is enforced where it is read, and
/// named in the error so an agent can correct its call.
export const LIMITS = {
  title: 200,
  path: 400,
  references: 40,
  note: 400,
  activityLine: 200,
  activity: 200,
  /// `settings.batchWindowSec` (a change review's batch window).
  batchWindowSecMin: 5,
  batchWindowSecMax: 3600,
  roundCapMin: 1,
  roundCapMax: 20,
  /// Base64 characters per `img/<sha>:<n>` chunk (PLAN.md, Data Model).
  imageChunk: 200000,
  /// Chunks per image: 200,000 base64 chars ≈ 146 KiB of bytes each, and
  /// core caps one source image at 1 MiB, so eight is ample headroom.
  imageChunks: 8,
} as const;

export const DEFAULT_BATCH_WINDOW_SEC = 60;
export const DEFAULT_ROUND_CAP = 3;

// ── Documents ───────────────────────────────────────────────────────────────

export interface RunSettings {
  /// Seconds a change review stays in `batching` before it runs.
  batchWindowSec: number;
  /// Change reviews that may leave a blocker or major open before the run
  /// pauses with `needs-owner`.
  roundCap: number;
  /// Enabled reviewer roles, in REVIEWER_ROLES order.
  roles: ReviewerRole[];
  /// Reviewer role → model id. Every enabled role has an entry.
  models: Record<string, string>;
}

/// `runs/<run>`.
export interface Run {
  id: string;
  folder_id: string;
  title: string;
  /// Folder-relative path of the manuscript.
  manuscript: string;
  /// Folder-relative paths of reference material (character sheets, beats).
  references: string[];
  /// Folder-relative path of the storyboard source (a directory of pane
  /// images, a directory of page images, or a PDF).
  storyboard_source: string;
  /// Storyboard revision; 0 until `sbr_set_panes` registers panes.
  sb_rev: number;
  /// Environment revision; 0 until the first `sbr_env_commit`.
  env_rev: number;
  status: RunStatus;
  phase: Phase;
  settings: RunSettings;
  /// The orchestrator session's model.
  model: string;
  session_id: string | null;
  /// Review ids in the order they were created.
  review_ids: string[];
  /// Panes registered for `sb_rev` (0 until intake finishes).
  pane_count: number;
  /// Ledger entries that are not fixed, resolved-by-evidence or waived.
  open_findings: number;
  /// One short line on what is happening now (the page's live line).
  now: string;
  error: string | null;
  /// `user:<id>` or `session:<id>`.
  started_by: string;
  created_at: string;
  updated_at: string;
}

/// One line of `activity/<run>`.
export interface ActivityLine {
  at: string;
  text: string;
  status: ActivityStatus;
}

export interface ActivityDoc {
  items: ActivityLine[];
}

/// `session_index/<session>`: which run, review and role a session belongs to.
/// `review` is null for the orchestrator and the environment builder.
export interface SessionIndex {
  run_id: string;
  review_id: string | null;
  role: Role;
}

/// `img/<sha>`: the header of a chunked image.
export interface ImageMeta {
  mime: string;
  width: number;
  height: number;
  /// Number of `img/<sha>:<n>` documents, n from 0.
  chunks: number;
  /// Length of the whole base64 payload, so a reader can check it.
  base64_len: number;
}

/// `img/<sha>:<n>`.
export interface ImageChunk {
  data: string;
}
