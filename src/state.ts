// Read side for the page (PLAN.md, Page → HTTP Routes). Every route's JSON
// shape is documented in PLAN.md, because cards 3 and 4 build on it.
//
//   GET state            → { runs, folders, models, roles, phases, defaults }
//   GET run?id=          → { run, activity, roles, phases, reviews, review,
//                            findings, ledger, changes, panes, panes_sb_rev,
//                            counts, shot_plan, manuscript_excerpt, drawing }
//                          (the last three are write mode's; null otherwise)
//   GET findings?id=&review=
//                        → { review_id, findings, counts }
//   GET image?sha=&n=    → one base64 chunk of a stored image
//
// Reading a run also TICKS its clock (flow.ts): a batch window that closed
// while nothing happened is acted on by the next page poll, which is what
// makes the batching window work without a timer in the plugin.

import { type Folder, type ModelChoice, listFolders } from "./host";
import { envAnswer, placeShotPlan } from "./env";
import { type GeoFact } from "./geometry";
import { geoForReview, geoForRevision } from "./geo";
import { isLegacyRun } from "./legacy";
import { failedRoles, repairNeeded } from "./resume";
import { tick } from "./flow";
import { fixDeskView } from "./fixdesk";
import { type Thread, threadsView } from "./threads";
import { roomView } from "./room";
import { countBySeverity, countByStatus, openCount } from "./rules";
import {
  getActivity,
  getDrawing,
  getEnv,
  getFindings,
  getImageChunk,
  getImageMeta,
  getLedger,
  getManuscriptDoc,
  getPanes,
  getReport,
  getReview,
  getShotPlan,
  listChanges,
  listReviews,
  listRuns,
  requireRun,
} from "./store";
import { type LookTimeline, getLooks } from "./looks";
import { pickDefaultModel, safeModels } from "./runs";
import {
  type ActivityLine,
  type Change,
  type DrawingDoc,
  type Finding,
  type LedgerEntry,
  type Review,
  type Role,
  type Run,
  type ShotPane,
  DEFAULT_BATCH_WINDOW_SEC,
  DEFAULT_ROUND_CAP,
  PHASES,
  PHASE_LABELS,
  REVIEWER_ROLES,
  ROLE_INFO,
  TEXT_ONLY_ROLES,
  isLive,
  runMode,
} from "./types";

export interface RoleInfo {
  id: Role;
  name: string;
  initials: string;
  colour: string;
  /// A reviewer that never looks at a drawing: no vision-capable model needed.
  text_only: boolean;
  /// False for the orchestrator and the environment builder.
  reviewer: boolean;
}

/// Role metadata for the page, so page/ and src/ cannot drift.
export function roleInfos(): RoleInfo[] {
  const ids: Role[] = [
    "orchestrator",
    ...REVIEWER_ROLES,
    "environment_builder",
    "findings_reviewer",
    "artist",
    "fix_desk",
  ];
  return ids.map((id) => ({
    id,
    name: ROLE_INFO[id].name,
    initials: ROLE_INFO[id].initials,
    colour: ROLE_INFO[id].colour,
    text_only: (TEXT_ONLY_ROLES as string[]).includes(id),
    reviewer: (REVIEWER_ROLES as readonly string[]).includes(id),
  }));
}

export interface RunSummary extends Run {
  live: boolean;
  /// The run is still in the old storage layout: read-only until the owner
  /// migrates it (`POST migrate`, dry run first). Its status is shown as
  needs_migration: boolean;
  /// Reviewer roles the watchdog failed in a `reviewing` run's running
  /// review: such a run can be resumed (resume.ts `failedRoles`).
  failed_roles: string[];
}

export function runSummary(run: Run): RunSummary {
  let failed: string[] = [];
  if (run.status === "reviewing") {
    try {
      failed = failedRoles(run);
    } catch (_e) {
      failed = [];
    }
  }
  return { ...run, live: isLive(run), needs_migration: isLegacyRun(run.id), failed_roles: failed };
}

export function pageState(scope: string | null = null): {
  runs: RunSummary[];
  folders: Folder[];
  models: { id: string; name: string; provider: string; tier: number }[];
  roles: RoleInfo[];
  phases: { id: string; label: string }[];
  defaults: { model: string; batchWindowSec: number; roundCap: number };
  scope_folder: string | null;
} {
  const models: ModelChoice[] = safeModels();
  // The runs list is also the plugin's heartbeat: ticking every live run here
  // means a batch window that closed is acted on while the page is open, with
  // no timer inside the plugin.
  const runs: RunSummary[] = listRuns().map((run) => {
    if (!isLive(run) && run.status !== "needs-owner") return runSummary(run);
    tick(run);
    return runSummary(requireRun(run.id));
  });
  return {
    runs,
    folders: listFolders(),
    models: models.map((m) => ({
      id: m.id,
      name: m.display_name || m.id,
      provider: m.provider,
      tier: typeof m.tier === "number" ? m.tier : 0,
    })),
    roles: roleInfos(),
    phases: PHASES.map((id) => ({ id, label: PHASE_LABELS[id] })),
    defaults: {
      model: pickDefaultModel(models),
      batchWindowSec: DEFAULT_BATCH_WINDOW_SEC,
      roundCap: DEFAULT_ROUND_CAP,
    },
    // The folder the page was opened from (its Folders-page item), which the
    // New run form preselects and can list live; null on the sidebar page.
    scope_folder: scope,
  };
}

/// A pane without its image bytes: the page fetches those chunk by chunk
/// through `GET image`.
export interface PaneView {
  index: number;
  label: string;
  page: number;
  scene: string;
  box: [number, number, number, number] | null;
  image: string | null;
  page_image: string | null;
  image_path: string | null;
  page_image_path: string | null;
  /// Findings reported against this pane in the review being shown.
  findings: number;
}

export interface ReviewView extends Review {
  /// Seconds until the batch window closes (0 once it is running).
  seconds_left: number;
  /// Per-role state as an array in the run's role order, for the page.
  sessions: Review["roles"][string][];
  findings: number;
}

function reviewView(run: Run, review: Review): ReviewView {
  const order = run.settings.roles.filter((r) => review.roles[r]);
  return {
    ...review,
    seconds_left: review.batch_deadline
      ? Math.max(0, Math.round((review.batch_deadline - Date.now()) / 1000))
      : 0,
    sessions: order.map((r) => review.roles[r]),
    findings: getFindings(run.id, review.id).length,
  };
}
/// The computed geometry of the revision the shown review froze, grouped by
/// pane for the page's 2D and 3D views (PLAN.md, HTTP Routes).
export interface GeoView {
  env_rev: number;
  problems: number;
  missing: string[];
  /// Pane index (as a string key) → the shot size the camera implies.
  expected_shot: Record<string, string>;
  /// Pane index (as a string key) → every computed check about that pane.
  by_pane: Record<string, GeoFact[]>;
}

function geoView(run: Run, review: Review | null, envRev: number): GeoView | null {
  if (envRev <= 0) return null;
  const out = review && review.env_rev === envRev ? geoForReview(run, review) : geoForRevision(run, envRev);
  const by_pane: Record<string, GeoFact[]> = {};
  for (const f of out.facts) {
    const k = String(f.pane);
    by_pane[k] = [...(by_pane[k] ?? []), f];
  }
  return {
    env_rev: out.env_rev,
    problems: out.problems,
    missing: out.missing,
    expected_shot: out.expected_shot,
    by_pane,
  };
}

/// GET run's `repair_needed` (resume.ts `repairNeeded`), each with its origin
/// pane's label. A legacy run is read-only until migrated (the restore refuses
/// it), so it lists none; a read failure lists none too (the resume guard
/// still refuses with its own reason).
function repairOf(run: Run, panes: PaneView[]): (ReturnType<typeof repairNeeded>[number] & { pane_label: string | null })[] {
  if (isLegacyRun(run.id)) return [];
  try {
    const labels = new Map(panes.map((p) => [p.index, p.label]));
    return repairNeeded(run).map((r) => ({ ...r, pane_label: r.pane === null ? null : (labels.get(r.pane) ?? null) }));
  } catch (_e) {
    return [];
  }
}


/// The run page: everything one run's screen needs in one answer. It can be
/// opened straight from a `#/run/<id>` URL, with no `GET state` behind it, so
/// the role table and the phase list come along too. `reviewId` (the page's
/// `review=`) shows an earlier review instead of the live one.
export function runDetail(id: unknown, reviewId?: unknown): {
  run: RunSummary;
  activity: ActivityLine[];
  roles: RoleInfo[];
  phases: { id: string; label: string }[];
  reviews: ReviewView[];
  review: string | null;
  live_review: string | null;
  findings: Finding[];
  ledger: LedgerEntry[];
  changes: Change[];
  panes: PaneView[];
  panes_sb_rev: number;
  /// The environment model of the revision the shown review froze (null
  /// until the first commit), and its computed checks per pane.
  env: Record<string, unknown> | null;
  env_rev: number;
  geo: GeoView | null;
  reports: Record<string, Record<string, unknown>>;
  counts: {
    open_findings: number;
    ledger: ReturnType<typeof countByStatus>;
    severity: ReturnType<typeof countBySeverity>;
    findings_by_review: Record<string, number>;
  };
  /// Write mode (docs/WRITER.md): the current shot plan, the first
  /// LIMITS.manuscriptExcerpt characters of the extracted manuscript, and the
  /// artist's progress (drawn pane id → image sha and path, the pane it is
  /// on, a redraw under way). All null in review mode. Each shot-plan row
  /// carries `drawn` and `image` (the stored image id for `GET image`, the
  /// newest one when a redraw handed in a new drawing).
  shot_plan: (ShotPane & { drawn: boolean; image: string | null })[] | null;
  manuscript_excerpt: string | null;
  drawing: Pick<DrawingDoc, "current" | "drawn" | "redraw" | "shot_plan_rev"> | null;
  /// The fix desk (fixdesk.ts): every round with its tickets and proposals.
  fix_desk: ReturnType<typeof fixDeskView>;
  /// Issue threads (threads.ts): every thread with its posts and proposals.
  threads: Thread[];
  /// The run chat room (room.ts `roomView`).
  room: Record<string, unknown>;
  /// The character look timeline (looks.ts): committed revision, the
  /// committed and draft timelines, and the library it was inherited from.
  looks: { rev: number; dirty: boolean; inherited_from: string | null; committed: LookTimeline | null; draft: LookTimeline } | null;
  /// Repairs the resume guard requires before this run can be resumed (the
  /// sweep items of the active review whose origin finding was never saved,
  /// or is bound to another entry): resume.ts `repairNeeded`, plus the
  /// origin pane's label from the panes above. Empty when nothing is owed.
  repair_needed: (ReturnType<typeof repairNeeded>[number] & { pane_label: string | null })[];
} {
  const found = requireRun(id);
  tick(found);
  const run = requireRun(found.id);

  const reviews = listReviews(run).map((r) => reviewView(run, r));
  const live = reviews.find((r) => r.status === "batching" || r.status === "running");
  const wanted = typeof reviewId === "string" ? reviewId.trim() : "";
  const picked = wanted ? reviews.find((r) => r.id === wanted) : undefined;
  if (wanted && !picked) throw new Error(`review ${wanted} is not a review of run ${run.id}`);
  const shown = picked ?? live ?? (reviews.length ? reviews[reviews.length - 1] : null);
  const findings = shown ? getFindings(run.id, shown.id) : [];
  const ledger = Object.values(getLedger(run.id).entries).sort((a, b) => a.id.localeCompare(b.id));

  // The panes the page draws are the ones the shown review froze, so what is
  // on screen is what was reviewed.
  const sbRev = shown && shown.sb_rev > 0 ? shown.sb_rev : run.sb_rev;
  const perPane = new Map<number, number>();
  for (const f of findings) perPane.set(f.pane, (perPane.get(f.pane) ?? 0) + 1);
  const panes: PaneView[] = getPanes(run.id, sbRev).map((p) => ({
    index: p.index,
    label: p.label,
    page: p.page,
    scene: p.scene,
    box: p.box,
    image: p.image,
    page_image: p.page_image,
    image_path: p.image_path,
    page_image_path: p.page_image_path,
    findings: perPane.get(p.index) ?? 0,
  }));
  // The environment model and the computed checks of the revision the shown
  // review froze, so the 2D plan and the 3D view draw what was reviewed.
  const envRev = shown && shown.env_rev > 0 ? shown.env_rev : (Number(run.env_rev) || 0);
  const model = envRev > 0 ? getEnv(run.id, envRev) : null;

  const reports: Record<string, Record<string, unknown>> = {};
  if (shown) {
    for (const role of Object.keys(shown.roles)) {
      const doc = getReport(run.id, shown.id, role);
      if (doc) reports[role] = doc.data;
    }
  }

  const write = runMode(run) === "write";
  const drawingDoc = write ? getDrawing(run.id) : null;
  const plan = write ? getShotPlan(run.id, Number(run.shot_plan_rev) || 0) : null;
  // Room and camera come from the latest committed environment model when the
  // row leaves them null (docs/WRITER.md, Shot Plan).
  const placeModel = plan && Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null;
  const shotPlan = plan
    ? placeShotPlan(placeModel, plan).map((p) => {
        const d = drawingDoc?.redraw?.done[p.id] ?? drawingDoc?.drawn[p.id] ?? null;
        return { ...p, drawn: !!d, image: d?.sha ?? null };
      })
    : null;

  return {
    run: runSummary(run),
    repair_needed: repairOf(run, panes),
    activity: getActivity(run.id),
    roles: roleInfos(),
    phases: PHASES.map((id2) => ({ id: id2, label: PHASE_LABELS[id2] })),
    reviews,
    review: shown?.id ?? null,
    live_review: live?.id ?? null,
    findings,
    ledger,
    changes: listChanges(run),
    panes,
    panes_sb_rev: sbRev,
    env: model ? envAnswer(model) : null,
    env_rev: envRev,
    geo: geoView(run, shown, envRev),
    reports,
    counts: {
      open_findings: openCount(ledger),
      ledger: countByStatus(ledger),
      severity: countBySeverity(findings),
      findings_by_review: Object.fromEntries(reviews.map((r) => [r.id, r.findings])),
    },
    shot_plan: shotPlan,
    manuscript_excerpt: write ? (getManuscriptDoc(run.id)?.excerpt ?? null) : null,
    fix_desk: fixDeskView(run),
    threads: threadsView(run),
    // The run chat room (room.ts): channels with headers and the owner's unread.
    room: roomView(run),
    drawing: drawingDoc
      ? {
          shot_plan_rev: drawingDoc.shot_plan_rev,
          current: drawingDoc.current,
          drawn: drawingDoc.drawn,
          redraw: drawingDoc.redraw,
        }
      : null,
    looks: (() => {
      const doc = getLooks(run.id);
      return doc
        ? { rev: doc.rev, dirty: doc.dirty, inherited_from: doc.inherited_from, committed: doc.committed, draft: doc.draft }
        : null;
    })(),
  };
}

/// `GET env`: one revision of the environment model with its computed checks,
/// so the page can show an earlier revision beside the one under review.
export function envDetail(
  id: unknown,
  rev: unknown,
): {
  run_id: string;
  env_rev: number;
  committed_rev: number;
  draft_rev: number | null;
  env: Record<string, unknown> | null;
  geo: GeoView | null;
  panes: { pane: number; label: string; scene: string }[];
} {
  const found = requireRun(id);
  tick(found);
  const run = requireRun(found.id);
  const committed = Number(run.env_rev) || 0;
  const draft = committed + 1;
  const want = rev === undefined || rev === null || rev === "" ? committed : Number(rev);
  if (!Number.isInteger(want) || want < 0) throw new Error("rev must be a whole number of 0 or more");
  if (want > draft) {
    throw new Error(
      `environment revision r${want} does not exist: this run's committed revisions are ` +
        `1…${committed} and its draft is r${draft}`,
    );
  }
  const model = want > 0 ? getEnv(run.id, want) : null;
  if (want > 0 && !model) throw new Error(`environment revision r${want} was never written`);
  return {
    run_id: run.id,
    env_rev: want,
    committed_rev: committed,
    draft_rev: getEnv(run.id, draft) ? draft : null,
    env: model ? envAnswer(model) : null,
    geo: geoView(run, null, want),
    panes: getPanes(run.id, run.sb_rev).map((p) => ({
      pane: p.index,
      label: p.label,
      scene: p.scene,
    })),
  };
}

/// `GET findings`: one review's findings, for a review the page is not
/// showing live (the reviews list shows a tally; this fills the detail in).
export function reviewFindings(
  id: unknown,
  reviewId: unknown,
): { review_id: string; findings: Finding[]; counts: ReturnType<typeof countBySeverity> } {
  const run = requireRun(id);
  const wanted = typeof reviewId === "string" ? reviewId.trim() : "";
  if (!wanted) throw new Error("review is required");
  const review = getReview(run.id, wanted);
  if (!review) throw new Error(`review ${wanted} is not a review of run ${run.id}`);
  const findings = getFindings(run.id, review.id);
  return { review_id: review.id, findings, counts: countBySeverity(findings) };
}

/// One base64 chunk of a stored image, for the page's `<img src="data:…">`
/// (the bridge carries text only, so the page joins the chunks itself).
export function imageChunk(sha: unknown, n: unknown): {
  sha: string;
  n: number;
  chunks: number;
  mime: string;
  width: number;
  height: number;
  base64_len: number;
  data: string;
} {
  const id = typeof sha === "string" ? sha.trim() : "";
  if (!id) throw new Error("sha is required");
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw new Error(`sha '${id}' is not an image id`);
  const index = n === undefined || n === null || n === "" ? 0 : Number(n);
  if (!Number.isInteger(index) || index < 0) throw new Error("n must be a whole number of 0 or more");
  const meta = getImageMeta(id);
  if (!meta) throw new Error(`image ${id} is not stored`);
  if (index >= meta.chunks) {
    throw new Error(`image ${id} has ${meta.chunks} chunks; chunk ${index} does not exist`);
  }
  const data = getImageChunk(id, index);
  if (data === null) throw new Error(`image ${id} is missing chunk ${index} of ${meta.chunks}`);
  return {
    sha: id,
    n: index,
    chunks: meta.chunks,
    mime: meta.mime,
    width: meta.width,
    height: meta.height,
    base64_len: meta.base64_len,
    data,
  };
}
