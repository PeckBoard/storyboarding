// Shared types, roles and limits (docs/PLAN.md: Roles, Data Model, Document
// Shapes). Pure: no host calls, so every module here loads under vitest.

// ── Roles ───────────────────────────────────────────────────────────────────

/// The fourteen reviewer roles, in the plan's and the design's order (`scale`
/// came with 1.16.0, `emotion` with 1.18.0, `objects` with 1.24.0).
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
  "scale",
  "emotion",
  "objects",
] as const;

export type ReviewerRole = (typeof REVIEWER_ROLES)[number];

/// Every role id that can own a session: the reviewers plus the orchestrator,
/// the environment builder, the findings reviewer and (write mode) the
/// artist — none of which is a reviewer role.
export const ROLES = [
  ...REVIEWER_ROLES,
  "orchestrator",
  "environment_builder",
  "findings_reviewer",
  "artist",
  /// The fix desk (docs/WRITER.md, Fix Desk): paints area-only fix images.
  "fix_desk",
  /// The arbiter (docs/WRITER.md, Autonomous Runs): decides what the run's
  /// sessions could not settle. Created by the plugin, never by a session.
  "arbiter",
  /// Paints the object sheets (objects.ts). Created by the plugin.
  "object_artist",
  /// The storyboard guide (ask.ts): the owner's chat about the run. It has no
  /// part in it.
  "guide",
] as const;

export type Role = (typeof ROLES)[number];

/// Reviewers that never look at a drawing, so a vision-capable model is not
/// required for them (PLAN.md, Sessions).
export const TEXT_ONLY_ROLES: ReviewerRole[] = ["dialogue", "coverage", "timing_sound"];

/// The model of a session that judges the drawings and has no setting of its
/// own (the findings reviewer, the arbiter): the first reviewer role that
/// reads drawings, else the run's, which is the orchestrator's. Never Fable;
/// null when only that is left.
export function drawingModel(run: Pick<Run, "model" | "settings">): string | null {
  const roles = run.settings.roles.filter((r) => !TEXT_ONLY_ROLES.includes(r));
  return [...roles.map((r) => run.settings.models[r]), run.model].find((m) => !!m && !/fable/i.test(m)) ?? null;
}

/// Does the provider of an artist model refuse nudity? OpenAI's does, also when
/// only hair, shadow or the crop hides it. Others go by their own rules. The page
/// says the same beside the picker (page/util.js `artistNote`).
export function sfwOnly(model: string | null | undefined): boolean {
  return /^(codex|openai)/i.test(model ?? "");
}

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
  scale: { name: "Scale", initials: "SL", colour: "#e0a3ff" },
  emotion: { name: "Emotion", initials: "EM", colour: "#ff9f7a" },
  objects: { name: "Objects", initials: "OB", colour: "#6fd0ff" },
  object_artist: { name: "Object artist", initials: "OA", colour: "#ffcf9e" },
  environment_builder: { name: "Environment builder", initials: "EB", colour: "#8be3ff" },
  findings_reviewer: { name: "Findings reviewer", initials: "FR", colour: "#c0c6d4" },
  artist: { name: "Artist", initials: "AR", colour: "#ffb86b" },
  fix_desk: { name: "Fix desk", initials: "FX", colour: "#ffa3a3" },
  arbiter: { name: "Arbiter", initials: "AB", colour: "#e6d5a8" },
  guide: { name: "Storyboard guide", initials: "SB", colour: "#a7e0ff" },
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

/// The phase bar in the design's header (`PHASES`). `ingest`, `shot_plan`
/// and `drawing` are write mode's (docs/WRITER.md); the page shows them only
/// when `run.mode === "write"`. A write run goes ingest → shot_plan →
/// (intake) → environment → drawing → review …
export const PHASES = [
  "ingest",
  "shot_plan",
  "intake",
  "environment",
  "drawing",
  "freeze",
  "review",
  "findings",
  "fixes",
  "re_review",
  "close",
] as const;
export type Phase = (typeof PHASES)[number];

/// The phases only a write-mode run goes through.
export const WRITE_PHASES: readonly Phase[] = ["ingest", "shot_plan", "drawing"];

export const PHASE_LABELS: Record<Phase, string> = {
  ingest: "Ingest",
  shot_plan: "Plan",
  drawing: "Draw",
  intake: "Intake",
  environment: "Environment",
  freeze: "Freeze",
  review: "Review",
  findings: "Findings",
  fixes: "Fixes",
  re_review: "Re-review",
  close: "Close",
};

/// How a run was started: `review` checks an existing storyboard, `write`
/// draws one from chapter text first (docs/WRITER.md).
export const RUN_MODES = ["review", "write"] as const;
export type RunMode = (typeof RUN_MODES)[number];

export function runMode(run: Pick<Run, "mode">): RunMode {
  return run.mode === "write" ? "write" : "review";
}

/// Shot sizes a write-mode shot plan may use.
export const SHOT_SIZES = ["ECU", "CU", "MCU", "MS", "MLS", "LS", "ELS", "OTS", "POV", "INSERT"] as const;
export type ShotSize = (typeof SHOT_SIZES)[number];

/// Tight shot sizes (Sequence Framing Checks): the shot-plan guard and the
/// geometry engine's frontality checks treat these as close-ups.
export const TIGHT_SHOTS = ["ECU", "CU", "MCU"] as const;
/// "MS or wider": what establishes a scene before a tight shot may come.
export const WIDE_SHOTS = ["MS", "MLS", "LS", "ELS"] as const;

export function isTightShot(shot: unknown): boolean {
  return typeof shot === "string" && (TIGHT_SHOTS as readonly string[]).includes(shot);
}

/// Why a shot-plan pane is tight on purpose. A motivated close-up is not a
/// density finding; `pov` and `direct_address` also allow eyes into the lens.
export const MOTIVATIONS = ["reaction", "insert", "reveal", "emotion_peak", "pov", "direct_address"] as const;
export type Motivation = (typeof MOTIVATIONS)[number];
/// Motivations under which a character may look into the lens.
export const LENS_MOTIVATIONS: readonly Motivation[] = ["pov", "direct_address"];

/// Source document types write mode accepts as a folder file.
export const SOURCE_EXTENSIONS = ["pdf", "docx", "odt", "md", "txt", "html", "epub"] as const;

/// Model providers that can draw for the artist session (native image tool).
export const ARTIST_PROVIDERS = ["codex", "grok"] as const;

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
/// A reviewer role's state inside one review, derived by the plugin from the
/// tool calls it accepted (never set by an agent):
/// `queued` spawned but not briefed · `live` briefed and working ·
/// `clear` finished with no findings · `findings` finished with findings ·
/// `failed` the watchdog gave up on it · `stopped` its review was superseded
/// or cancelled.
export const ROLE_STATUSES = ["queued", "live", "clear", "findings", "failed", "stopped"] as const;
export type RoleStatus = (typeof ROLE_STATUSES)[number];

/// A role's state is terminal: it will not move again in this review.
export function isRoleDone(status: RoleStatus): boolean {
  return status === "clear" || status === "findings" || status === "failed" || status === "stopped";
}

/// How a finding of a change or final review relates to the ledger.
export const FINDING_KINDS = ["new", "still"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/// What `sbr_pane_done` may report for a pane.
export const PANE_RESULTS = ["clear", "finding", "n/a"] as const;
export type PaneResult = (typeof PANE_RESULTS)[number];

/// Ledger statuses `sbr_ledger_update` may set. `waived` is the user's alone
/// (the page's POST waive route), and only for a MINOR finding.
export const LEDGER_SETTABLE = ["open", "fixed", "resolved-by-evidence", "needs-decision"] as const;
export type LedgerSettable = (typeof LEDGER_SETTABLE)[number];

/// A ledger entry that no longer needs work (PLAN.md, Closing).
export function isLedgerSettled(status: LedgerStatus): boolean {
  return status === "fixed" || status === "resolved-by-evidence" || status === "waived";
}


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
  /// Bytes of one source image file `sbr_set_panes` ingests (core caps
  /// `peckboard_read_file_base64` at the same 1 MiB).
  imageBytes: 1048576,
  /// Panes per storyboard revision.
  panes: 400,
  /// Characters of a pane label (`S4-01`).
  paneLabel: 40,
  /// Findings per review. Findings are per-item records with a sharded index
  /// (records.ts), so this bounds work, not a document.
  findings: 1200,
  /// Characters of a finding message / of its evidence / of its proposed fix.
  message: 600,
  evidence: 1200,
  fix: 600,
  /// Characters of a change summary and of a `sbr_phase` note.
  summary: 400,
  /// Changes and reviews per run.
  changes: 300,
  reviews: 200,
  /// Ledger entries per run (per-item records, sharded index: records.ts).
  ledger: 5000,
  /// Rows in one role report list (dialogue lines, beats, items, …).
  reportRows: 2000,
  /// Bytes of one `reports/<run>:<review>:<role>` document.
  reportBytes: 200000,
  /// Turns a session may end without an accepted tool call before it is
  /// failed (one nudge, then fail), as in release-testing.
  /// Environment model: entries per committed revision (PLAN.md,
  /// Environment Model). Positions and cameras are capped by `panes`.
  rooms: 200,
  walls: 2000,
  doors: 400,
  items: 2000,
  characters: 60,
  setStates: 200,
  required: 500,
  /// Characters of an environment id (`W-12`, `HV-03`) and of a name.
  envId: 80,
  envName: 160,
  /// Computed geometry results cached per environment revision.
  geoChecks: 4000,
  idleEnds: 2,
  /// Nudges a reviewer gets for turns that DID make progress but ended with
  /// its part unfinished and no report; the next such turn fails the role.
  roleNudges: 3,
  /// Write mode (docs/WRITER.md). The manuscript the orchestrator extracts:
  /// core reads at most 1 MiB of a folder file, so that is the cap.
  manuscriptBytes: 1048576,
  /// Characters of `manuscript_excerpt` in `GET run`.
  manuscriptExcerpt: 4000,
  /// Characters of a source URL.
  url: 2000,
  /// Rows of a dialogue list, cast list or props list in one shot-plan pane.
  shotRows: 40,
  /// Characters of one dialogue line and of a speaker.
  dialogueLine: 600,
  speaker: 80,
  /// Characters of `sbr_redraw` notes.
  redrawNotes: 2000,
  /// Silent turns the artist may end before the run fails. The first one
  /// after a brief is expected: the image turn ends without a tool call.
  artistIdleEnds: 3,
} as const;

export const DEFAULT_BATCH_WINDOW_SEC = 60;
export const DEFAULT_ROUND_CAP = 3;
// ── Issue threads (docs/WRITER.md, Issue Threads) ───────────────────────────

/// What an issue thread can be about.
export const THREAD_TOPICS = ["environment", "placement", "object", "camera", "look", "art"] as const;
export type ThreadTopic = (typeof THREAD_TOPICS)[number];
/// A post's stance: a new concrete change, or agreement / objection to one.
export const THREAD_STANCES = ["propose", "agree", "object"] as const;
export type ThreadStance = (typeof THREAD_STANCES)[number];
/// The concrete changes a proposal can carry.
export const PROPOSAL_KINDS = ["env", "placement", "object", "camera", "look", "art"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];
/// Rounds a thread may debate before the findings reviewer rules.
export const THREAD_ROUND_CAP = 4;
/// Bounds of one thread and of a run's threads.
export const THREAD_LIMITS = { perRun: 60, posts: 120, proposals: 12, question: 600 } as const;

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
  /// Review mode's fix desk model (a codex: or grok: model); absent = no fix
  /// desk in review mode. Write mode uses the artist model.
  fix_model?: string;
  /// Severities the fix desk paints fixes for; absent = all three.
  fix_severities?: Severity[];
  /// The run goes from start to finish without a person (docs/WRITER.md,
  /// Autonomous Runs). Absent (a run from before 1.10.0) = true.
  autonomous?: boolean;
  /// The arbiter's model (it must read images); absent = a reviewer's.
  arbiter_model?: string;
  /// Anatomy, environment, geospatial and objects first, the others once those have
  /// nothing open (core.ts). Absent = true.
  core_first?: boolean;
  /// A new image goes in when every reviewer with a finding on its pane agrees
  /// (signoff.ts); false: the arbiter alone judges it. Absent = true.
  sign_off?: boolean;
}

/// Does this run settle everything itself? (docs/WRITER.md, Autonomous Runs)
export function isAutonomous(run: { settings?: Partial<RunSettings> | null }): boolean {
  return run.settings?.autonomous !== false;
}

/// Who decides what the run's sessions could not settle.
export function decider(run: { settings?: Partial<RunSettings> | null }): string {
  return isAutonomous(run) ? "the arbiter" : "the owner";
}

/// How a closed run ended.
export const RUN_OUTCOMES = ["clear", "closed_with_open_findings"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/// A run on its way to its end: no further change review starts. The arbiter
/// clears its queue, one last full review runs if anything changed since the
/// last full one, and the run closes with its report.
export interface RunClosing {
  reason: string;
  at: string;
  /// The one last review, once it was started.
  final_review_id: string | null;
  /// The other reviewers' one look before a run closes with core findings open
  /// (core.ts, 1.24.9).
  others_review_id?: string | null;
}

/// More fix rounds (rounds.ts): how many, the change reviews and reviews the
/// run had when they were given, and the open findings before each round.
export interface RunExtension {
  rounds: number;
  changes: number;
  reviews: number;
  counts: number[];
  /// Did the newest count cover the core reviewers' findings alone (core.ts)?
  core?: boolean;
  /// The finished reviews whose findings were sent to the fix desk.
  routed: string[];
  by: string;
  /// Agree on a target picture per pane before anything is painted
  /// (target.ts), and the reviews that is done for.
  targets?: boolean;
  targeted?: string[];
  at: string;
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
  /// The review that is batching or running, else the newest one; null before
  /// the first review.
  active_review_id?: string | null;
  /// Change ids in the order they were submitted.
  change_ids?: string[];
  /// The environment builder's session, when the orchestrator registered one.
  env_session_id?: string | null;
  /// Accepted-tool-call counter and its value when the orchestrator's last
  /// turn ended, plus the silent turns since (the watchdog, PLAN.md Sessions).
  progress_seq?: number;
  seq_at_last_end?: number;
  idle_ends?: number;
  /// `progress_seq` right after the orchestrator's last NOTE-ONLY sbr_phase
  /// call (a note in the phase it is already in), and the turn ends in a row
  /// whose only progress was such a note while the run waited on it: the
  /// prompt's "say so with sbr_phase and stop" give-up, which must end in
  /// `needs-owner` rather than a run idling in `reviewing` for good.
  note_seq?: number;
  stall_ends?: number;
  /// Why the run paused with `needs-owner`, for the page.
  owner_reason?: string | null;
  /// A pause the run picks itself back up from (`needs-owner` set by the
  /// watchdog, not the round cap): the session it waits on, and the status to
  /// go back to once that session makes progress (docs/WRITER.md).
  owner_pause?: OwnerPause | null;
  /// `review` (absent) or `write` (docs/WRITER.md).
  mode?: RunMode;
  /// Write mode: where the chapter text comes from.
  source?: RunSource | null;
  /// Write mode: the artist session's model (a codex: or grok: model).
  artist_model?: string | null;
  artist_session_id?: string | null;
  /// Write mode: revisions of the manuscript and of the shot plan; 0 until set.
  manuscript_rev?: number;
  shot_plan_rev?: number;
  /// Write mode: panes drawn for the current shot plan.
  drawn?: number;
  /// Write mode: the image converter the orchestrator found (sbr_draw_start).
  converter?: Converter | null;
  /// Committed revisions of the character look timeline (`looks/<run>`, looks.ts).
  looks_rev?: number;
  /// The reference library the run inherited its cast, looks and environment
  /// from (`sbr_start` inherit, library.ts).
  inherited_from?: string | null;
  /// A repair the owner must make before the run may be resumed (resume.ts
  /// refuses while it is set). Nothing sets it yet; storage repairs will.
  repair_required?: { reason: string } | null;
  /// Every time the owner resumed the run (resume.ts), oldest first.
  resumes?: ResumeRecord[];
  /// Autonomous runs (autopilot.ts). `closing`: on the way to the end;
  /// `outcome`: how a closed run ended.
  closing?: RunClosing | null;
  outcome?: RunOutcome | null;
  /// Sessions replaced per role in the current round (`round`: its review).
  replacements?: { round: string; n: Record<string, number> } | null;
  /// Who triages the newest finished review, its turn ends that set nothing,
  /// and whether the plugin gave up on the triage.
  /// `batch`: the entries its session was given (one fresh session a batch);
  /// `left`: how many of those it had not set at its last turn end.
  /// `model`: what the triage was given up on; on another one it is tried again.
  triage?: { review_id: string; session_id: string | null; batch?: string[]; batches?: number; left: number; ends: number; given_up: boolean; model?: string } | null;
  /// The review whose triage the fix desk waits for, already in the activity
  /// log (written once, not at every turn end).
  triage_waiting?: string | null;
  /// Originators are asked once, for everything, when the triage under way is
  /// done (room.ts `askOriginators`).
  asks_due?: boolean;
  /// A session that waits for a person to approve a command: its silence is
  /// not counted and it is not replaced.
  approval_wait?: { session_id: string; role: string; at: string } | null;
  /// Reviews the run already had when it was last resumed (the review bound
  /// counts from there).
  review_base?: number;
  /// More fix rounds were allowed after the run stopped (rounds.ts), and the
  /// environment builder's job of the round under way.
  extension?: RunExtension | null;
  /// Try the next fix round on these panes only, then wait for the owner
  /// (rounds.ts). `review_id`: the review it was started for.
  /// `finish`: afterwards the run has its last review and closes by itself
  /// (`only_panes`, 1.25.7) instead of waiting for its owner.
  trial?: { panes: number[]; review_id: string | null; finish?: true } | null;
  plan_job?: { session_id: string; panes: number[]; ledger_ids: string[]; ends: number; silent: number; at: string } | null;
  /// The reviewers agree on the target pictures of a round (target.ts).
  /// `pass` 1 and 2: they are asked; 3: what is still split waits for the arbiter.
  target_job?: { review_id: string; panes: number[]; pass: number; at: string; sessions: Record<string, string>; nudged?: string[]; silent?: string[] } | null;
  /// The reviewers' sessions that look at new images (signoff.ts).
  sign_job?: import("./signoff").SignJob | null;
  /// Panes the reviewers that come after the core ones still have to see (core.ts).
  later_panes?: number[];
  /// The object sheets being made, and the round that was started for (objects.ts).
  object_job?: import("./objects").ObjectJob | null;
  object_round?: string;
  /// The run room is being emptied of what was posted before this (room.ts).
  room_clear?: { before: string; all: boolean } | null;
  created_at: string;
  updated_at: string;
}
/// One owner resume of a stopped run (docs/WRITER.md, Resuming a Run). The
/// stop reason (`failed_reason` / `owner_reason`) moves here from the run.
export interface ResumeRecord {
  at: string;
  from_status: RunStatus;
  to_status: RunStatus;
  note: string;
  /// The model a fresh orchestrator was started on, or null.
  model: string | null;
  by?: string;
  failed_reason?: string;
  owner_reason?: string;
}

/// Why the watchdog paused a run: the artist went silent (maybe waiting for a
/// command approval), or a session hit a usage limit.
export interface OwnerPause {
  /// `storage`: a store write failed or would pass the document budget; only
  /// the owner picks it back up (resume), never the session's progress.
  kind: "artist_silent" | "usage_limit" | "orchestrator_stopped" | "storage";
  role: string;
  session_id: string;
  resume_status: "intake" | "reviewing";
  /// Made by an autonomous run: it ends by itself once the session works
  /// again. A pause without it (made before 1.10.0) waits for a resume.
  auto?: boolean;
  /// Other sessions that hit a limit while the run was paused, and when the
  /// plugin last tried whether the session works again.
  also?: string[];
  probed_at?: string;
}

export const CONVERTERS = ["magick", "convert", "ffmpeg"] as const;
export type Converter = (typeof CONVERTERS)[number];

/// Write mode's source document.
export type RunSource = { kind: "file"; path: string } | { kind: "url"; url: string };

/// One row of a write-mode shot plan (docs/WRITER.md, `ShotPane`).
export interface ShotPane {
  id: string;
  beat: string;
  /// Character offsets in the manuscript, end exclusive.
  manuscript_span: { start: number; end: number };
  shot: ShotSize;
  camera_id: string | null;
  room_id: string | null;
  cast: string[];
  props: string[];
  dialogue: { speaker: string; line: string }[];
  action: string;
  prompt: string;
  /// Why the pane is tight on purpose (absent = unmotivated).
  motivation?: Motivation;
  /// A restage's note on where the camera goes (set by `sbr_redraw` restage).
  camera_note?: string;
}

/// `manuscript/<run>`: the extracted chapter text's metadata (write mode).
export interface ManuscriptDoc {
  run_id: string;
  rev: number;
  path: string;
  /// What the orchestrator said, and what the plugin read.
  chars: number;
  chars_read: number;
  bytes: number;
  title: string | null;
  excerpt: string;
  updated_at: string;
}

/// `shotplan/<run>:<rev>`: the header of a shot plan revision; its rows are
/// in `shotplan/<run>:<rev>:<n>`, n from 0, each under the document budget.
export interface ShotPlanDoc {
  run_id: string;
  rev: number;
  count: number;
  parts: number;
  created_at: string;
}

/// One drawn pane image the artist handed in.
export interface DrawnPane {
  path: string;
  sha: string;
  at: string;
}

/// `drawing/<run>`: the artist's progress (write mode).
export interface DrawingDoc {
  run_id: string;
  shot_plan_rev: number;
  /// The pane id the artist was last briefed on, or null.
  current: string | null;
  /// Pane id → its drawn image, for the current shot plan.
  drawn: Record<string, DrawnPane>;
  /// A redraw of open ledger entries (sbr_redraw, or the plugin's own after
  /// triage), until its change is recorded. `notes` is the findings' own
  /// message and fix, verbatim.
  redraw: {
    pane_ids: string[];
    notes: string;
    /// The ledger entries the redraw addresses.
    ledger_ids?: string[];
    /// The issue thread whose decided text the redraw carries (threads.ts).
    thread_id?: string;
    done: Record<string, DrawnPane>;
    started_at: string;
  } | null;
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
  /// Silent turns of a session that has no review state of its own (the
  /// environment builder, the findings reviewer); the watchdog's counter.
  idle_ends?: number;
  /// Accepted tool calls of such a session and their count when its last
  /// turn ended: a turn that moved it on is not a silent turn.
  progress_seq?: number;
  seq_at_last_end?: number;
  /// The environment builder: decided changes that waited for its commit when
  /// it was last sent on to them (watchdog `nextDecision`).
  waited?: number;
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

// ── Panes ───────────────────────────────────────────────────────────────────

/// One pane of `panes/<run>:<sbRev>`. `box` is the pane's rectangle on its
/// page image in 0–1 coordinates (null when the pane is its own image).
export interface Pane {
  index: number;
  label: string;
  /// 1-based page number of the storyboard, 0 when there are no pages.
  page: number;
  box: [number, number, number, number] | null;
  /// `img/` sha of the drawn pane, and of the whole page it sits on.
  image: string | null;
  page_image: string | null;
  /// Folder-relative paths of the same two files, so a reviewer session can
  /// open them with its own file tools (`sbr_brief` hands these out).
  image_path: string | null;
  page_image_path: string | null;
  /// Which scene the pane belongs to, taken from the label prefix (`S4`).
  scene: string;
}

/// `panes/<run>:<sbRev>`.
export interface PanesDoc {
  run_id: string;
  sb_rev: number;
  items: Pane[];
  created_at: string;
}

// ── Reviews ─────────────────────────────────────────────────────────────────

/// One reviewer role's state inside a review (PLAN.md, Data Model).
export interface RoleState {
  role: ReviewerRole;
  model: string;
  session_id: string | null;
  status: RoleStatus;
  /// The pane the role said it is checking, or null.
  current_pane: number | null;
  /// One short line of what it is doing now.
  activity: string;
  /// Pane index (as a string key) → pane state. Panes outside the review's
  /// scope are `n/a`.
  panes: Record<string, PaneState>;
  /// Findings this role reported in this review.
  findings: number;
  /// Accepted `sbr_report` calls. A change review shows the ledger in
  /// `sbr_brief` only once this is ≥ 1 (PLAN.md, MCP Tools).
  reports: number;
  /// Accepted-tool-call counter, its value at the role session's last turn
  /// end, and the silent turns since (the watchdog).
  progress_seq: number;
  seq_at_last_end: number;
  idle_ends: number;
  /// Nudges sent after a turn that made progress but left the role
  /// unfinished with no report (LIMITS.roleNudges caps them).
  nudges?: number;
  /// Issue sweep panes this role still owes (docs/WRITER.md, Issue Sweep),
  /// kept in step by sweep.ts. While it is above 0 the role is not finished:
  /// it holds its review open until it answers them or the watchdog fails it.
  sweep_owed?: number;
  /// Fresh sessions this role was given in this review because the one before
  /// went silent or was lost (autopilot.ts).
  replaced?: number;
  /// Panes in scope it need not look at: it signed off this very image, or gave
  /// a result for it before, and nothing it goes by changed (signoff.ts).
  signed?: number[];
  briefed_at: string | null;
  finished_at: string | null;
}

/// `reviews/<run>:<review>`.
export interface Review {
  id: string;
  run_id: string;
  kind: ReviewKind;
  /// Human label, e.g. "Round 1 · full pass", "Change review 2".
  label: string;
  /// Pane indexes in scope, ascending.
  scope: number[];
  change_ids: string[];
  status: ReviewStatus;
  /// Storyboard and environment revisions, frozen when the review starts
  /// (0 while it is still batching).
  sb_rev: number;
  env_rev: number;
  looks_rev?: number;
  /// Epoch milliseconds the batch window closes; null once it is running.
  batch_deadline: number | null;
  /// 0 for the full and final reviews, 1…n for change reviews.
  round: number;
  /// Role id → state, for the run's enabled roles.
  roles: Record<string, RoleState>;
  /// Change and final reviews: ledger entries fixed, still open and new.
  tally: { fixed: number; still: number; new: number };
  /// The review that superseded this one.
  superseded_by: string | null;
  /// Ledger ids `sbr_ledger_update` has set since this review finished (the
  /// findings reviewer's triage). The fix desk starts by itself only once
  /// every still-open entry this review found is in it (fixdesk.ts).
  triaged?: string[];
  /// Its findings need an example picture (examples.ts): set when it starts, so
  /// a review under way when the plugin was updated goes on as it began.
  examples?: boolean;
  /// `core`: the core reviewers only; `rest`: the others (core.ts);
  /// `objects`: the objects reviewer alone, after new sheets (objects.ts).
  /// Absent: everybody.
  stage?: "core" | "rest" | "objects";
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

// ── Findings and the ledger ─────────────────────────────────────────────────

/// One finding of `findings/<run>:<review>`.
export interface Finding {
  id: string;
  /// Ledger display id (`SB-F001`): the same problem keeps it across reviews.
  ledger_id: string;
  /// The ledger entry's permanent uid (`le_…`): what links really resolve by.
  ledger_uid?: string;
  /// The display id this finding carried before the storage migration gave
  /// it a new one (an orphan or a collision; migrate.ts).
  ledger_alias?: string | null;
  role: ReviewerRole;
  pane: number;
  /// Rectangle on the pane in 0–1 coordinates, or null.
  box: [number, number, number, number] | null;
  /// Pin on the 2D plan in metres, or null.
  map_pin: [number, number] | null;
  object_id: string | null;
  wall_id: string | null;
  severity: Severity;
  message: string;
  evidence: string;
  fix: string;
  /// Reported by the geometry engine rather than by a reviewer's judgement.
  computed: boolean;
  /// The geometry engine's stable id for the fact behind a computed finding
  /// (`line_180:2:mara|ilo`), so the same fact is never recorded twice in one
  /// review. Null for a reviewer's own finding.
  computed_id?: string | null;
  /// Issue sweep (docs/WRITER.md): the ledger id of the finding whose sweep
  /// found this one on a neighbouring pane.
  sweep_of?: string | null;
  /// The uid of that origin entry.
  sweep_of_uid?: string | null;
  /// Change and final reviews: `new` or `still` against the ledger.
  kind: FindingKind | null;
  created_at: string;
  /// A finding restored by the owner (restore.ts) from the sweep item that
  /// outlived its failed write: the original reviewer session, the review,
  /// where it came from, and the display id it was allocated but never saved
  /// (another entry holds that id, so it is not an alias).
  session_id?: string | null;
  review_id?: string;
  provenance?: RestoredProvenance;
  unsaved_label?: string | null;
}

/// Where a restored finding or ledger entry came from (restore.ts).
export interface RestoredProvenance {
  kind: "restored";
  source: string;
  from: "sweep item";
  by: string;
  at: string;
  /// What the sweep item does not keep and nobody supplied: left empty.
  missing?: ("box" | "evidence")[];
}

/// `findings/<run>:<review>`.
export interface FindingsDoc {
  run_id: string;
  review_id: string;
  items: Finding[];
}

/// One entry of `ledger/<run>`.
export interface LedgerEntry {
  /// Display id (`SB-F001`): a label, unique within the run, never reused.
  id: string;
  /// Permanent identity (`le_…`), set when the id is reserved (records.ts).
  uid?: string;
  /// Earlier display ids this entry answers to (migrate.ts).
  aliases?: string[];
  /// `computed`: the geometry engine filed it; `reviewer`: a reviewer did;
  /// `restored`: the owner restored it from a sweep item (restore.ts).
  /// `owner`: the owner reported it to the storyboard guide (ask.ts).
  provenance?: "computed" | "reviewer" | "restored" | "owner";
  /// A restored entry: the display id its finding was allocated but never
  /// saved (another entry holds it), and how it was restored.
  unsaved_label?: string | null;
  restored?: RestoredProvenance | null;
  /// The reviewer session that confirmed a computed entry (sbr_report
  /// `confirmed`), which then becomes its originator.
  confirmed_by?: { session_id: string; role: string; review_id: string; at: string } | null;
  status: LedgerStatus;
  role: ReviewerRole;
  pane: number;
  severity: Severity;
  message: string;
  /// Normalized message, how a later review recognizes the same problem.
  fingerprint: string;
  first_review: string;
  last_review: string;
  /// The review that last FILED it (1.21.0). `last_review` also moves on when a
  /// review looked and did not find it. Absent on older entries: excuseRefused
  /// (room.ts) looks it up in the findings.
  found_review?: string | null;
  /// Times the entry went from fixed back to found. Two pauses the run
  /// (PLAN.md, Round cap).
  regressions: number;
  waiver: { by: string; at: string; note: string } | null;
  note: string;
  updated_at: string;
  /// Who filed it first (docs/WRITER.md, Originating-Reviewer Agreement):
  /// only that session's explicit agreement, or the owner, resolves it.
  /// Absent on entries written before 2.0.0: derived from `first_review`.
  originator?: Originator | null;
  /// A proposed resolution waiting for the originator's agreement. The entry
  /// stays unresolved (`open` or `needs-decision`) while it is set.
  pending_resolution?: PendingResolution | null;
  /// The rationale the latest resolution was agreed (or decided) on.
  settled?: SettledRationale | null;
  /// How often the arbiter decided it on the evidence `fp`: at most twice.
  arbitrated?: { n: number; fp: EvidenceFingerprint } | null;
  /// What its pane showed when its originator, or the arbiter, last said that
  /// it is NOT fixed: the same drawing is not proposed as fixed again.
  refused?: EvidenceFingerprint | null;
  /// Kept open: what must change, and whether it went to a fix yet.
  ruling?: { text: string; at: string; routed: boolean } | null;
}

/// A ledger entry without its long texts and its waiver: a row of the
/// ledger's digest (records.ts). A full LedgerEntry is one too.
export type LedgerLite = Pick<
  LedgerEntry,
  | "id"
  | "uid"
  | "aliases"
  | "provenance"
  | "status"
  | "role"
  | "pane"
  | "severity"
  | "message"
  | "fingerprint"
  | "first_review"
  | "last_review"
  | "regressions"
  | "updated_at"
  | "originator"
  | "arbitrated"
  | "refused"
  | "ruling"
> & {
  pending_resolution?: Omit<PendingResolution, "rationale" | "evidence" | "counter"> | null;
  settled?: Pick<SettledRationale, "status" | "kind" | "at"> | null;
};
/// The session that first filed a ledger entry.
export interface Originator {
  role: string;
  session_id: string | null;
  review_id: string;
}

/// What a post or a status decision was made on: the revisions and the pane
/// image at the time.
export interface EvidenceFingerprint {
  sb_rev: number;
  env_rev: number;
  looks_rev: number;
  /// `img/` sha of the pane's image, or null (general channel, no image).
  pane_sha: string | null;
}

export interface PendingResolution {
  /// `PR-<n>` within the run's room.
  id: string;
  /// The status it would apply.
  status: LedgerStatus;
  rationale: string;
  evidence: EvidenceFingerprint;
  /// Who or what proposed it (`via`: findings reviewer, change review, …).
  proposer: { role: string; session_id: string | null; via: string };
  at: string;
  /// The originator was messaged with it.
  notified: boolean;
  /// Turn ends of the originator without an answer since it was messaged.
  nudges: number;
  /// Autonomous runs: a turn that only posted about it was let pass once.
  excused?: boolean;
  /// The originator disagreed: discussion goes on, nothing is applied.
  disputed: boolean;
  /// The originator's counterargument (its last disagree), once disputed.
  counter?: string | null;
  /// Turn ends of the proposer or the originator that left the dispute
  /// unchanged (no new proposal, no withdrawal); at `LIMITS.idleEnds` the
  /// entry escalates to needs-decision.
  dispute_ends?: number;
  /// The session whose disagree turn is still running: its end is not counted.
  dispute_skip?: string | null;
  /// Why it went to the owner (needs-decision), or null.
  escalated: string | null;
}

export interface SettledRationale {
  status: LedgerStatus;
  /// `agree`: the originator agreed; `owner`: the owner decided;
  /// `arbiter`: the run's arbiter decided (the owner may overturn it).
  kind: "agree" | "owner" | "arbiter";
  rationale: string;
  evidence: EvidenceFingerprint;
  by_role: string;
  by_session: string | null;
  at: string;
}

// ── Run chat room (docs/WRITER.md, Run Chat Room) ───────────────────────────

/// What a session may post: `note` (the only kind the orchestrator may post),
/// `proposal` (a resolution), `counter` (a reply to a stored rationale),
/// `evidence`, `agree` / `disagree` (with a pending proposal).
export const ROOM_POST_KINDS = ["note", "proposal", "counter", "evidence", "agree", "disagree"] as const;
export type RoomPostKind = (typeof ROOM_POST_KINDS)[number];
/// Statuses a room proposal (or the owner) can ask for.
export const ROOM_PROPOSABLE = ["fixed", "resolved-by-evidence", "open"] as const;
export const ROOM_LIMITS = { posts: 120, text: 600, evidence: 400, mentions: 12, counter: 12 } as const;
/// `ledger/<run>`.
export interface LedgerDoc {
  run_id: string;
  /// Ledger id → entry.
  entries: Record<string, LedgerEntry>;
  /// Next number for `SB-F<nnn>`.
  next: number;
}

// ── Changes ─────────────────────────────────────────────────────────────────

/// `changes/<run>:<change>`.
export interface Change {
  id: string;
  run_id: string;
  summary: string;
  /// Pane indexes the change touched.
  panes: number[];
  env_touched: boolean;
  /// Environment item ids and set-state ids the change touched; they widen
  /// the review scope to the later panes where they persist.
  items: string[];
  set_states: string[];
  /// Storyboard and environment revisions the change produced.
  sb_rev: number;
  env_rev: number;
  /// The ledger entries the change addresses (the orchestrator must cite them
  /// for panes with open entries). Recorded only: a change never sets a status.
  ledger_ids?: string[];
  /// The issue thread whose decision this change applies (threads.ts).
  thread_id?: string;
  /// `user:<id>` or `session:<id>`.
  submitted_by: string;
  /// The change review it joined.
  review_id: string | null;
  at: string;
}

// ── Reports ─────────────────────────────────────────────────────────────────

/// `reports/<run>:<review>:<role>`: the role's view data (PLAN.md, Reviewer
/// Views). The shape per role is validated in `schemas.ts`.
export interface ReportDoc {
  run_id: string;
  review_id: string;
  role: string;
  data: Record<string, unknown>;
  reported_by: string | null;
  updated_at: string;
}

// ── The environment model ───────────────────────────────────────────────────
// PLAN.md, Environment Model. Units are metres, map coordinates `x` east and
// `y` south (SVG orientation), `z` up. One model per connected environment,
// versioned: `env/<run>:<envRev>` for a committed revision and
// `env/<run>:<run.env_rev + 1>` for the draft the environment builder is
// still editing (`committed` says which).

export const DOOR_KINDS = ["door", "hatch", "window"] as const;
export type DoorKind = (typeof DOOR_KINDS)[number];

export interface EnvRoom {
  id: string;
  name: string;
  /// Top-left corner and size of the room's rectangle, in metres.
  x: number;
  y: number;
  w: number;
  h: number;
  /// Deck or storey, so two rooms may share a footprint.
  level: number;
}

/// A wall segment. An opening is a GAP between segments, which is why a route
/// through a door is clear without the doors being consulted.
export interface EnvWall {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  height: number;
}

export interface EnvDoor {
  id: string;
  kind: DoorKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /// Pane index (as a string key) → the state the door is in from that pane
  /// on (`open`, `closed`, `sealed`), when the storyboard says so.
  statesByPane: Record<string, string>;
}

export interface EnvItem {
  id: string;
  name: string;
  /// Room id it stands in.
  room: string;
  x: number;
  y: number;
  w: number;
  d: number;
  h: number;
  rotationDeg: number;
  /// Where the item came from (`manuscript p.41`, `reference CH-01`).
  source: string;
  /// True while the builder is not sure the item is really there.
  provisional: boolean;
  /// Pane index (as a string key) → where the item stands in that pane, when
  /// it is moved during the scene. The object-jump check reads these.
  positionsByPane?: Record<string, { x: number; y: number }> | null;
}

export interface EnvCharacter {
  id: string;
  name: string;
  heightM: number;
  colour: string;
}

export interface EnvPosition {
  x: number;
  y: number;
  facingDeg: number;
  /// Height in metres of what carries them (a bed, a step); without it the top
  /// of the item they are placed on, else the floor (setMock.ts `restingOf`).
  z?: number;
  /// How they hold themselves; lying: facingDeg is where the head points.
  posture?: Posture;
}

export const POSTURES = ["standing", "sitting", "lying", "floating"] as const;
export type Posture = (typeof POSTURES)[number];

/// The pane camera: eye position, where it looks (yaw east-to-south, pitch up)
/// and its lens.
export interface EnvCamera {
  x: number;
  y: number;
  z: number;
  yawDeg: number;
  pitchDeg: number;
  fovDeg: number;
  aspect: number;
}

export interface EnvSetState {
  id: string;
  label: string;
  /// Pane index (as a string key) → the value the state takes from that pane
  /// on. A pane with no entry carries the previous pane's value.
  valuesByPane: Record<string, string>;
  /// The beat that causes the change, when there is one.
  motivatedBy: string | null;
}

/// One row of the inventory reviewer's independently derived list.
export interface EnvRequired {
  id: string;
  name: string;
  room: string;
  w: number;
  d: number;
  h: number;
  source: string;
}

/// `env/<run>:<envRev>` (plus `env/<run>:<envRev>:<room>` for the items and
/// required rows of one room, when the whole model would pass the document
/// budget).
export interface EnvModel {
  run_id: string;
  env_rev: number;
  /// False while this is the draft the builder is still editing.
  committed: boolean;
  rooms: EnvRoom[];
  walls: EnvWall[];
  doors: EnvDoor[];
  items: EnvItem[];
  characters: EnvCharacter[];
  /// Pane index (as a string key) → character id → where it stands.
  positions: Record<string, Record<string, EnvPosition>>;
  /// Pane index (as a string key) → that pane's camera.
  cameras: Record<string, EnvCamera>;
  setStates: EnvSetState[];
  required: EnvRequired[];
  /// Room ids whose items and required rows live in their own documents.
  split_rooms: string[];
  /// Every session that edited this revision, oldest first. The inventory
  /// reviewer must not be one of them for the revision it audits.
  edited_by: string[];
  created_at: string;
  updated_at: string;
}

/// An empty model, so a first `sbr_env_get` answers with a shape rather than
/// a null.
export function emptyEnv(runId: string, envRev: number, at: string): EnvModel {
  return {
    run_id: runId,
    env_rev: envRev,
    committed: false,
    rooms: [],
    walls: [],
    doors: [],
    items: [],
    characters: [],
    positions: {},
    cameras: {},
    setStates: [],
    required: [],
    split_rooms: [],
    edited_by: [],
    created_at: at,
    updated_at: at,
  };
}
