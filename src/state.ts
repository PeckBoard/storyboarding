// Read side for the page (PLAN.md, Page → HTTP Routes). Every route's JSON
// shape is documented in PLAN.md, because cards 3 and 4 build on it.
//
//   GET state            → { runs, folders, models, roles, phases, defaults }
//   GET run?id=          → { run, activity, roles, phases, reviews, review,
//                            findings, ledger, changes, panes, panes_sb_rev,
//                            counts }
//   GET findings?id=&review=
//                        → { review_id, findings, counts }
//   GET image?sha=&n=    → one base64 chunk of a stored image
//
// Reading a run also TICKS its clock (flow.ts): a batch window that closed
// while nothing happened is acted on by the next page poll, which is what
// makes the batching window work without a timer in the plugin.

import { type Folder, type ModelChoice, listFolders } from "./host";
import { tick } from "./flow";
import { countBySeverity, countByStatus, openCount } from "./rules";
import {
  getActivity,
  getFindings,
  getImageChunk,
  getImageMeta,
  getLedger,
  getPanes,
  getReport,
  getReview,
  listChanges,
  listReviews,
  listRuns,
  requireRun,
} from "./store";
import { pickDefaultModel, safeModels } from "./runs";
import {
  type ActivityLine,
  type Change,
  type Finding,
  type LedgerEntry,
  type Review,
  type Role,
  type Run,
  DEFAULT_BATCH_WINDOW_SEC,
  DEFAULT_ROUND_CAP,
  PHASES,
  PHASE_LABELS,
  REVIEWER_ROLES,
  ROLE_INFO,
  TEXT_ONLY_ROLES,
  isLive,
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
}

export function runSummary(run: Run): RunSummary {
  return { ...run, live: isLive(run) };
}

export function pageState(): {
  runs: RunSummary[];
  folders: Folder[];
  models: { id: string; name: string; provider: string; tier: number }[];
  roles: RoleInfo[];
  phases: { id: string; label: string }[];
  defaults: { model: string; batchWindowSec: number; roundCap: number };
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

/// The run page: everything one run's screen needs in one answer. It can be
/// opened straight from a `#/run/<id>` URL, with no `GET state` behind it, so
/// the role table and the phase list come along too.
export function runDetail(id: unknown): {
  run: RunSummary;
  activity: ActivityLine[];
  roles: RoleInfo[];
  phases: { id: string; label: string }[];
  reviews: ReviewView[];
  review: string | null;
  findings: Finding[];
  ledger: LedgerEntry[];
  changes: Change[];
  panes: PaneView[];
  panes_sb_rev: number;
  reports: Record<string, Record<string, unknown>>;
  counts: {
    open_findings: number;
    ledger: ReturnType<typeof countByStatus>;
    severity: ReturnType<typeof countBySeverity>;
    findings_by_review: Record<string, number>;
  };
} {
  const found = requireRun(id);
  tick(found);
  const run = requireRun(found.id);

  const reviews = listReviews(run).map((r) => reviewView(run, r));
  const live = reviews.find((r) => r.status === "batching" || r.status === "running");
  const shown = live ?? (reviews.length ? reviews[reviews.length - 1] : null);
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

  const reports: Record<string, Record<string, unknown>> = {};
  if (shown) {
    for (const role of Object.keys(shown.roles)) {
      const doc = getReport(run.id, shown.id, role);
      if (doc) reports[role] = doc.data;
    }
  }

  return {
    run: runSummary(run),
    activity: getActivity(run.id),
    roles: roleInfos(),
    phases: PHASES.map((id2) => ({ id: id2, label: PHASE_LABELS[id2] })),
    reviews,
    review: shown?.id ?? null,
    findings,
    ledger,
    changes: listChanges(run),
    panes,
    panes_sb_rev: sbRev,
    reports,
    counts: {
      open_findings: openCount(ledger),
      ledger: countByStatus(ledger),
      severity: countBySeverity(findings),
      findings_by_review: Object.fromEntries(reviews.map((r) => [r.id, r.findings])),
    },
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
