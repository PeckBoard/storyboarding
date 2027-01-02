// `manifest.json` (static, embedded by `peck-plugin pack`) against the code:
// the MCP tool schemas and the authed routes are declared in code
// (`*_TOOL_SCHEMAS`, `UI_ROUTES`) and must not drift from the manifest; and
// the manifest must request the capability of every host function `src/`
// calls (the component imports only the functions of requested capabilities;
// a missing one fails at run time with "not available" — the failure mode the
// Extism-era `ffi.test.ts` guarded against).
//
// After changing a tool schema or a route, regenerate the two generated parts:
//   PECK_UPDATE_MANIFEST=1 npm test -- manifest

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENV_TOOL_SCHEMAS } from "../src/envTools";
import { PAGE_PATH, UI_ROUTES } from "../src/http";
import { SESSION_TOOL_SCHEMAS } from "../src/sessionTools";
import { RUN_TOOL_SCHEMAS } from "../src/tools";
import { REPAIR_TOOL_SCHEMAS } from "../src/repairTools";
import { WRITE_TOOL_SCHEMAS } from "../src/writeTools";
import { FIXDESK_TOOL_SCHEMAS } from "../src/fixdesk";
import { GUIDE_TOOL_SCHEMAS } from "../src/guides";
import { SWEEP_TOOL_SCHEMAS } from "../src/sweep";
import { LOOK_TOOL_SCHEMAS } from "../src/looks";
import { LIBRARY_TOOL_SCHEMAS } from "../src/library";
import { THREAD_TOOL_SCHEMAS } from "../src/threads";
import { ROOM_TOOL_SCHEMAS } from "../src/room";
import { ARBITER_TOOL_SCHEMAS } from "../src/arbiter";
import { ASK_TOOL_SCHEMAS } from "../src/ask";
import { TARGET_TOOL_SCHEMAS } from "../src/target";
import { SIGNOFF_TOOL_SCHEMAS } from "../src/signoff";
import { STORY_TOOL_SCHEMAS } from "../src/story";
import { OBJECT_TOOL_SCHEMAS } from "../src/objects";
import { REVIEWER_ROLES } from "../src/types";
import { HOST_FUNCTIONS } from "./fakeHost";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "manifest.json");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

function codeTools(): {
  name: string;
  description: string;
  input_schema: unknown;
}[] {
  return [
    ...RUN_TOOL_SCHEMAS,
    ...REPAIR_TOOL_SCHEMAS,
    ...SESSION_TOOL_SCHEMAS,
    ...ENV_TOOL_SCHEMAS,
    ...WRITE_TOOL_SCHEMAS,
    ...FIXDESK_TOOL_SCHEMAS,
    ...GUIDE_TOOL_SCHEMAS,
    ...SWEEP_TOOL_SCHEMAS,
    ...LOOK_TOOL_SCHEMAS,
    ...LIBRARY_TOOL_SCHEMAS,
    ...THREAD_TOOL_SCHEMAS,
    ...ROOM_TOOL_SCHEMAS,
    ...ARBITER_TOOL_SCHEMAS,
    ...ASK_TOOL_SCHEMAS,
    ...TARGET_TOOL_SCHEMAS,
    ...SIGNOFF_TOOL_SCHEMAS,
    ...STORY_TOOL_SCHEMAS,
    ...OBJECT_TOOL_SCHEMAS,
  ].map((t: any) => {
    expect(
      Object.keys(t).sort(),
      `tool ${t.name} has keys the manifest has no field for`,
    ).toEqual(["description", "input_schema", "name"]);
    return {
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
    };
  });
}

function codeRoutes(): { method: string; path: string }[] {
  return UI_ROUTES.map((r) => {
    const [method, p] = r.split(" ");
    return { method, path: p };
  });
}

if (process.env.PECK_UPDATE_MANIFEST === "1") {
  const m = JSON.parse(readFileSync(MANIFEST, "utf8"));
  m.mcp_tools = codeTools();
  m.routes.authed = codeRoutes();
  writeFileSync(MANIFEST, JSON.stringify(m, null, 2) + "\n");
}

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));

// Host function → capability (plan "Capability → imports").
const CAPABILITY: Record<string, string> = {
  store_put: "store",
  store_get: "store",
  store_list: "store",
  store_delete: "store",
  store_put_if_absent: "store",
  list_folders: "projects",
  list_models: "models",
  orchestrate_create_session: "sessions-orchestrate",
  orchestrate_send: "sessions-orchestrate",
  orchestrate_terminate: "sessions-orchestrate",
  read_file_base64: "files-read",
  read_file: "files-read",
  write_file: "files-write",
  list_project_files: "files-read",
  session_events: "sessions-read",
  list_sessions_brief: "sessions-read",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "generated") out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("manifest.json", () => {
  it("carries the identity, version and today's pool size", () => {
    expect(manifest.id).toBe("storyboarding");
    expect(manifest.name).toBe("Storyboards");
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.version).toBe("1.25.17");
    expect(manifest.concurrency).toBe(1);
    expect(manifest.memory_mib).toBe(512);
    expect(manifest.deadline_secs).toBeUndefined();
    expect(manifest.description.length).toBeGreaterThan(20);
  });

  it("requests the capability of every host function src/ calls, and nothing it does not use", () => {
    const called = new Set<string>();
    for (const file of sourceFiles(path.join(ROOT, "src"))) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(
        /hostCall\(\s*"(?:peckboard_)?([a-z0-9_]+)"/g,
      ))
        called.add(m[1]);
    }
    expect([...called].sort()).toEqual([...HOST_FUNCTIONS].sort());
    const needed = new Set<string>();
    for (const fn of called) {
      expect(CAPABILITY[fn], `no capability mapping for ${fn}`).toBeDefined();
      needed.add(CAPABILITY[fn]);
    }
    // The Sessions view reads core's slim event tails and session list
    // (`sessions-read`, also what `session.agent.ended` needs), so it is no
    // longer `hooks_only`; the authed page routes act for the signed-in user
    // (`user-authority`).
    expect(needed.has("sessions-read")).toBe(true);
    expect(manifest.hooks_only ?? []).toEqual([]);
    needed.add("user-authority");
    expect([...manifest.capabilities].sort()).toEqual([...needed].sort());
    // No program runs (pdftoppm is the orchestrator session's), no network;
    // the only files written are the guide pictures (guides.ts).
    expect(manifest.capabilities).not.toContain("exec");
    expect(manifest.capabilities).not.toContain("http");
    expect(manifest.ui.connect ?? []).toEqual([]);
    expect(manifest.ui.popups ?? false).toBe(false);
  });

  it("subscribes the five hooks it handles", () => {
    expect(manifest.hooks).toEqual([
      "mcp.tool.invoke",
      "http.request.before",
      "http.request.authed",
      "session.agent.ended",
      // Core's ~30 s clock: autonomous runs move on with no page open.
      "timer.tick",
    ]);
  });

  it("declares the page publicly and the code's authed routes", () => {
    expect(manifest.routes.public).toEqual([
      { method: "GET", path: PAGE_PATH },
    ]);
    expect(manifest.routes.authed).toEqual(codeRoutes());
    for (const r of manifest.routes.authed)
      expect(r.path.startsWith("/api/plugin-ui/storyboarding/")).toBe(true);
  });

  it("puts the page in the sidebar and on the folder's Folders-page entry", () => {
    const items = manifest.ui.items.map((i: any) => [
      i.kind,
      i.id,
      i.label,
      i.path,
    ]);
    expect(items).toEqual([
      ["sidebar", "storyboarding", "Storyboards", PAGE_PATH],
      ["folder", "storyboarding", "Storyboards", PAGE_PATH],
    ]);
    for (const i of manifest.ui.items) expect(i.icon).toMatch(/^<svg /);
  });

  it("declares exactly the code's tools with strict schemas", () => {
    expect(manifest.mcp_tools).toEqual(codeTools());
    expect(manifest.mcp_tools.map((t: any) => t.name)).toEqual([
      "sbr_start",
      "sbr_list",
      "sbr_get",
      "sbr_cancel",
      "sbr_migrate_dry_run",
      "sbr_audit",
      "sbr_repair_check",
      "sbr_migrate",
      "sbr_restore_origin",
      "sbr_repair_findings",
      "sbr_resume",
      "sbr_set_panes",
      "sbr_phase",
      "sbr_submit_change",
      "sbr_brief",
      "sbr_pane_image",
      "sbr_pane_start",
      "sbr_pane_done",
      "sbr_finding",
      "sbr_report",
      "sbr_ledger_update",
      "sbr_env_get",
      "sbr_env_upsert",
      "sbr_env_commit",
      "sbr_geo_checks",
      "sbr_manuscript_set",
      "sbr_shot_plan_set",
      "sbr_draw_start",
      "sbr_pane_drawn",
      "sbr_redraw",
      "sbr_fix_desk_start",
      "sbr_fix_proposed",
      "sbr_fix_conflict",
      "sbr_fix_accept",
      "sbr_set_mock",
      "sbr_pose",
      "sbr_sweep",
      "sbr_look_get",
      "sbr_look_upsert",
      "sbr_look_commit",
      "sbr_export",
      "sbr_files",
      "sbr_thread_open",
      "sbr_thread_post",
      "sbr_thread_rule",
      "sbr_thread_get",
      "sbr_room_post",
      "sbr_room_read",
      "sbr_arbiter_next",
      "sbr_arbiter_decide",
      "sbr_example",
      "sbr_history",
      "sbr_owner_finding",
      "sbr_target",
      "sbr_measure",
      "sbr_signoff",
      "sbr_story_decision",
      "sbr_object",
      "sbr_object_set",
      "sbr_object_image",
    ]);
    for (const t of manifest.mcp_tools) {
      expect(t.input_schema.type).toBe("object");
      expect(t.input_schema.additionalProperties).toBe(false);
      expect(String(t.description).length).toBeGreaterThan(40);
    }
    const start = manifest.mcp_tools.find((t: any) => t.name === "sbr_start");
    // manuscript and storyboard_source are review mode's, source and
    // artist_model write mode's: required per mode in code, not in the schema.
    expect(start.input_schema.required).toEqual(["folder_id", "title"]);
    expect(start.input_schema.properties.mode.enum).toEqual(["review", "write"]);
    expect(
      start.input_schema.properties.settings.properties.roles.items.enum,
    ).toEqual([...REVIEWER_ROLES]);
  });
});
