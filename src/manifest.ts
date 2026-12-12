// The plugin manifest JSON body: identity, hooks, permissions, the Storyboards
// page, its authenticated data routes and the MCP tools.

// Single source of truth for the version: package.json (bundled by
// esbuild/vitest via resolveJsonModule). A manifest that self-reports an old
// version makes the registry's "upgrade available" chip permanent.
import { version as VERSION } from "../package.json";
import { PAGE_PATH, UI_ROUTES } from "./http";
import { ENV_TOOL_SCHEMAS } from "./envTools";
import { SESSION_TOOL_SCHEMAS } from "./sessionTools";
import { RUN_TOOL_SCHEMAS } from "./tools";

/// Core takes a plugin's id from its wasm file name (`storyboarding.wasm`)
/// and its display name from the registry entry; both are also stated here so
/// the manifest reads on its own. Core ignores the two keys.
export const PLUGIN_ID = "storyboarding";
export const PLUGIN_NAME = "Storyboards";

const DESCRIPTION =
  "Storyboarding: review a storyboard against its manuscript. One Peckboard session per reviewer " +
  "role (dialogue, anatomy, character, environment, shot grammar, coverage, cold read, timing and " +
  "sound, geospatial, framing, inventory) checks every pane; an environment model drawn as a 2D " +
  "plan and a 3D view feeds computed geometry checks (180° line, routes through walls, sightlines, " +
  "expected shot size); changes are reviewed in scoped, batched rounds against a stable findings " +
  "ledger. The page shows the run live with a view per reviewer.";

const REPOSITORY = "https://github.com/PeckBoard/storyboarding";

// Inline SVG (lucide "film") for the sidebar entry.
const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/>' +
  '<path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/>' +
  '<path d="M17 16.5h4"/></svg>';

/// Every permission the whole plan needs (checked against
/// `ALLOWED_PERMISSIONS` in peckboard/src/plugin/manager.rs). NOT
/// `process_exec`: the only command the plan runs is `pdftoppm` during
/// storyboard intake, and the orchestrator session runs that itself through
/// its own run_command (PLAN.md, Storyboard Intake).
export const PERMISSIONS = [
  "provide_mcp_tools", // the sbr_* tools every run session reports through
  "data_store", // runs, panes, images, reviews, findings, ledger, environment, reports
  "models_read", // model dropdowns (per role) on the New run form
  "project_files_read", // read the manuscript, references and pane images of the run's folder
  "project_files_write", // write a run's work files (rendered pages, cropped panes) in its folder
  "session_orchestrate", // create the orchestrator session, send to it, nudge it, stop it
  "user_authority", // authenticated page routes
  "contribute_sidebar", // the Storyboards sidebar entry
];

export function manifestObject(): Record<string, unknown> {
  return {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: DESCRIPTION,
    version: VERSION,
    repository: REPOSITORY,

    hooks: ["mcp.tool.invoke", "http.request.before", "http.request.authed", "session.agent.ended"],

    permissions: PERMISSIONS,

    // A GLOBAL page: runs span folders, and each start names its folder.
    sidebar_items: [{ id: PLUGIN_ID, label: PLUGIN_NAME, icon: ICON, path: PAGE_PATH }],
    // The same page on a folder's Folders-page entry: there its requests carry
    // the folder's scope, so `GET files` can list the folder for the New run
    // form's file pickers (files.ts).
    folder_items: [{ id: PLUGIN_ID, label: PLUGIN_NAME, icon: ICON, path: PAGE_PATH }],

    http_routes: [`GET ${PAGE_PATH}`],

    ui_routes: UI_ROUTES,

    mcp_tools: [...RUN_TOOL_SCHEMAS, ...SESSION_TOOL_SCHEMAS, ...ENV_TOOL_SCHEMAS],
  };
}

export function manifestJson(): string {
  return JSON.stringify(manifestObject());
}
