// Read side for the page (PLAN.md, Page). Card 1 serves the run list and an
// empty run page; card 2 adds reviews, sessions, panes and findings to
// `GET run` and documents the shapes in PLAN.md.
//
//   GET state       → { runs, folders, models, roles, defaults }
//   GET run?id=     → { run, activity }
//   GET run?id=     → { run, activity, roles, phases }

import { type Folder, type ModelChoice, listFolders } from "./host";
import { getActivity, getImageMeta, getImageChunk, listRuns } from "./store";
import { pickDefaultModel, requireRun, safeModels } from "./runs";
import {
  type ActivityLine,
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
  const ids: Role[] = ["orchestrator", ...REVIEWER_ROLES, "environment_builder"];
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
  return {
    runs: listRuns().map(runSummary),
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

/// The run page needs the role table and the phase list too: it can be opened
/// straight from a `#/run/<id>` URL, with no `GET state` behind it.
export function runDetail(id: unknown): {
  run: RunSummary;
  activity: ActivityLine[];
  roles: RoleInfo[];
  phases: { id: string; label: string }[];
} {
  const run = requireRun(id);
  return {
    run: runSummary(run),
    activity: getActivity(run.id),
    roles: roleInfos(),
    phases: PHASES.map((id2) => ({ id: id2, label: PHASE_LABELS[id2] })),
  };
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
