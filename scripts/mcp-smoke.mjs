// Live check of the run-control MCP tools through core's `/mcp`, against a
// scratch Peckboard started by scratch-peckboard.mjs. Run from the Peckboard
// checkout root while the scratch server is up:
//
//   node peck-plugins/storyboarding/scripts/mcp-smoke.mjs [tmp-sb-scratch/info.json] [--status-only]
//
// It creates an ordinary session (mock:block, so its turn stays open and its
// MCP token exists), reads the page's own `GET state` for the folder and the
// models, then drives sbr_start / sbr_list / sbr_get / sbr_cancel and compares
// the answers with the page's `GET run`. It also checks the strict validation
// and that a run's own session is refused run control.
// `--status-only` checks only that the tools are listed and that sbr_list and
// sbr_get answer (for a registry install). Prints one line per check and
// exits non-zero on a failure.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const statusOnly = args.includes("--status-only");
const infoPath = args.find((a) => !a.startsWith("--")) || "tmp-sb-scratch/info.json";
const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
const API = "/api/plugin-ui/storyboarding";

let failures = 0;
function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? ` :: ${detail}` : ""}`);
  if (!cond) failures++;
}
/// Deep equality ignoring key order (core re-serializes tool results with
/// sorted keys).
const canon = (v) =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
      : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

async function api(method, p, body) {
  const r = await fetch(info.base + p, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + info.token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

let rpc = 0;
async function mcpRaw(token, method, params) {
  const r = await fetch(info.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`/mcp ${method} ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}

/// tools/call → the tool's JSON result (an `{error}` object when refused).
async function tool(token, name, a = {}) {
  const res = await mcpRaw(token, "tools/call", { name, arguments: a });
  if (res.error) return { error: `rpc: ${res.error.message}` };
  const text = (res.result?.content ?? []).map((c) => c.text ?? "").join("");
  try {
    return JSON.parse(text);
  } catch (_e) {
    return { error: text || "(empty result)", isError: res.result?.isError };
  }
}

/// A session's MCP token, from the config core writes when a turn starts.
/// A token is valid only while the session's turn runs, so wait until
/// tools/list accepts it (a stale file from an ended turn is retried).
async function tokenOf(sid) {
  const file = path.join(info.data, "worker-mcp", `${sid}.json`);
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      const token = cfg.mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
      try {
        await mcpRaw(token, "tools/list", {});
        return token;
      } catch (_e) {
        // not live yet
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no live MCP token for session ${sid}`);
}

async function openSession(name) {
  const s = await api("POST", "/api/sessions", { name, folder_id: info.folder_id, model: "mock:block" });
  const sid = s.id ?? s.session?.id;
  await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  return { sid, token: await tokenOf(sid) };
}

const TOOLS = ["sbr_start", "sbr_list", "sbr_get", "sbr_cancel"];

const user = await openSession("sb-mcp-smoke");
console.log("user session", user.sid);
const listed = await mcpRaw(user.token, "tools/list", {});
const names = new Set((listed.result?.tools ?? []).map((t) => t.name));
const missing = TOOLS.filter((n) => !names.has(n));
check("tools/list has every run-control tool", missing.length === 0, `missing ${missing.join(", ")}`);

if (statusOnly) {
  const l = await tool(user.token, "sbr_list", {});
  check("sbr_list answers", Array.isArray(l.runs), JSON.stringify(l).slice(0, 300));
  const g = await tool(user.token, "sbr_get", { id: "no-such-run" });
  check("sbr_get answers", /run no-such-run not found/.test(g.error ?? ""), JSON.stringify(g).slice(0, 300));
  const plugins = await api("GET", "/api/plugins");
  const sb = [...(plugins.wasm_plugins ?? []), ...(plugins.plugins ?? [])].find((p) => (p.id ?? p.name) === "storyboarding");
  console.log("installed version", sb?.version ?? "(not found)");
  if (process.env.SB_EXPECT_VERSION) {
    check(`installed version is ${process.env.SB_EXPECT_VERSION}`, sb?.version === process.env.SB_EXPECT_VERSION, JSON.stringify(sb ?? null).slice(0, 200));
  }
  process.exit(failures ? 1 : 0);
}

// ── What the page offers (the New run form's dropdowns, card 4) ──
const state = await api("GET", `${API}/state`);
check("GET state: the scratch folder and a model", state.folders.some((f) => f.id === info.folder_id) && !!state.defaults.model, JSON.stringify(state.defaults));
check("GET state: 11 reviewer roles and 8 phases", state.roles.filter((r) => r.reviewer).length === 11 && state.phases.length === 8);
check("GET state: no Fable model is offered", !state.models.some((m) => /fable/i.test(m.id)), JSON.stringify(state.models.map((m) => m.id)));
const model = state.defaults.model;

// ── Validation ──
const GOOD = {
  folder_id: info.folder_id,
  title: "Chapter 4 — Airlock",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/ch4",
  references: ["refs/mara.png"],
  model,
};
const noFolder = await tool(user.token, "sbr_start", { ...GOOD, folder_id: "nope" });
check("start: an unknown folder names the folders", /is not a Peckboard folder; folders: /.test(noFolder.error ?? ""), JSON.stringify(noFolder));
const escape = await tool(user.token, "sbr_start", { ...GOOD, manuscript: "../../etc/passwd" });
check("start: a path escape is refused", /'\.\.' is not allowed/.test(escape.error ?? ""), JSON.stringify(escape));
const badModel = await tool(user.token, "sbr_start", { ...GOOD, model: "mock:nope" });
check("start: a bad model names the choices", /is not available; available: /.test(badModel.error ?? ""), JSON.stringify(badModel));
const badArg = await tool(user.token, "sbr_start", { ...GOOD, folder: info.folder_id });
check("start: an unknown argument is named", /unknown field folder;/.test(badArg.error ?? ""), JSON.stringify(badArg));
const badRole = await tool(user.token, "sbr_start", { ...GOOD, settings: { roles: ["nope"] } });
check("start: an unknown role is named", /settings\.roles\[0\] must be one of/.test(badRole.error ?? ""), JSON.stringify(badRole));

// ── Start ──
const st = await tool(user.token, "sbr_start", { ...GOOD, settings: { roles: ["dialogue", "anatomy", "geospatial"], batchWindowSec: 30 } });
check("start: run created in intake with an orchestrator session", st.run?.status === "intake" && !!st.run.session_id, JSON.stringify(st).slice(0, 400));
const id = st.run.id;
console.log("run", id, "orchestrator", st.run.session_id);
check("start: settings recorded", same(st.run.settings.roles, ["dialogue", "anatomy", "geospatial"]) && st.run.settings.batchWindowSec === 30 && st.run.settings.roundCap === 3, JSON.stringify(st.run.settings));
check("start: every enabled role has a model", Object.keys(st.run.settings.models).length === 3, JSON.stringify(st.run.settings.models));
const session = await api("GET", `/api/sessions/${st.run.session_id}`);
check("start: the session lives in the run's folder", (session.folder_id ?? session.session?.folder_id) === info.folder_id, JSON.stringify(session).slice(0, 200));

// ── Read, compared with the page ──
const got = await tool(user.token, "sbr_get", { id });
const page = await api("GET", `${API}/run?id=${id}`);
check("get: the run is the page's run", same(got.run, page.run), JSON.stringify({ tool: got.run, page: page.run }).slice(0, 600));
check("get: activity shows the start and the session", got.activity.length === 2 && /Run started: Chapter 4/.test(got.activity[1].text), JSON.stringify(got.activity));
const list = await tool(user.token, "sbr_list", {});
check("list: the run is listed with its counts", list.runs.some((r) => r.id === id && r.pane_count === 0 && r.sb_rev === 0), JSON.stringify(list.runs).slice(0, 300));
check("list: filtering by another status leaves it out", !(await tool(user.token, "sbr_list", { status: "closed" })).runs.some((r) => r.id === id));
const noRun = await tool(user.token, "sbr_get", { id: "nope" });
check("get: an unknown run says how to find ids", /run nope not found; call sbr_list for run ids/.test(noRun.error ?? ""), JSON.stringify(noRun));

// ── A run's own session is refused run control ──
// The scratch orchestrator model ends its turn at once, and a session's MCP
// token only works while a turn runs. Switch it to mock:block (not offered as
// a thinking model) so a fresh turn stays open, then use that turn's token.
await api("PATCH", `/api/sessions/${st.run.session_id}`, { model: "mock:block" });
await api("POST", `/api/sessions/${st.run.session_id}/message`, { text: "wait" });
const orc = await tokenOf(st.run.session_id);
const refusedStart = await tool(orc, "sbr_start", GOOD);
check("the orchestrator session cannot start runs", /is the orchestrator of storyboarding run .* and cannot start runs/.test(refusedStart.error ?? ""), JSON.stringify(refusedStart));
const refusedCancel = await tool(orc, "sbr_cancel", { id });
check("the orchestrator session cannot cancel runs", /cannot cancel runs/.test(refusedCancel.error ?? ""), JSON.stringify(refusedCancel));
const orcGet = await tool(orc, "sbr_get", { id });
check("the orchestrator session can read its run", orcGet.run?.id === id, JSON.stringify(orcGet).slice(0, 200));

// ── Cancel ──
const cancelled = await tool(user.token, "sbr_cancel", { id, reason: "smoke test" });
check("cancel: the run is cancelled", cancelled.run?.status === "cancelled" && cancelled.run.live === false, JSON.stringify(cancelled.run).slice(0, 200));
const after = await api("GET", `${API}/run?id=${id}`);
check("cancel: the page agrees and the reason is in the activity", after.run.status === "cancelled" && /Cancelled by session .*: smoke test/.test(after.activity[0].text), JSON.stringify(after.activity[0]));
const again = await tool(user.token, "sbr_cancel", { id });
check("cancel: a cancelled run is left alone", again.run?.status === "cancelled" && (await api("GET", `${API}/run?id=${id}`)).activity.length === after.activity.length, JSON.stringify(again.run).slice(0, 200));

console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
