// Live check of the storyboarding MCP tools and page routes through core's
// `/mcp`, against a scratch Peckboard started by scratch-peckboard.mjs. Run
// from the Peckboard checkout root while the scratch server is up:
//
//   node peck-plugins/storyboarding/scripts/mcp-smoke.mjs [tmp-sb-scratch/info.json] [--status-only]
//
// Part 1 (run control): creates an ordinary session (mock:block, so its turn
// stays open and its MCP token exists), reads the page's own `GET state` for
// the folder and the models, then drives sbr_start / sbr_list / sbr_get /
// sbr_cancel and compares the answers with the page's `GET run`. It also
// checks the strict validation and that a run's own session is refused run
// control.
// Part 2 (a full mock run): start → set panes → round 1 with findings → two
// changes inside one batch window → the change review → the ledger settled →
// the final review → closed, with the page's answers checked at each step.
// Part 3 (the environment and the geometry): an environment builder session
// builds a draft, commits it as a revision, and round 1 of that run carries
// the computed findings the engine wrote; `sbr_geo_checks`, the briefs and
// the page's `GET run` / `GET env` are checked against them, as are the
// inventory reviewer's write rules.
// `--status-only` checks only that the tools are listed and that sbr_list and
// sbr_get answer (for a registry install). Prints one line per check and
// exits non-zero on a failure.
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
// A session's MCP token only works while a turn of that session runs, and the
// mock model can end the turn that was live when the token was read. These two
// maps let a 401 be recovered from instead of failing the whole script: which
// session a token belongs to, and which fresh token replaced a dead one.
const sidOfToken = new Map();
const replacedBy = new Map();

function liveToken(token) {
  let t = token;
  for (let i = 0; i < 8 && replacedBy.has(t); i++) t = replacedBy.get(t);
  return t;
}

async function mcpRaw(token, method, params, noRetry = false) {
  const use = liveToken(token);
  const r = await fetch(info.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + use },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }),
  });
  const t = await r.text();
  if (r.status === 401 && !noRetry && sidOfToken.has(use)) {
    // The turn that owned this token ended: open a new one and retry once.
    const sid = sidOfToken.get(use);
    await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
    const fresh = await tokenOf(sid);
    if (fresh !== use) replacedBy.set(use, fresh);
    return mcpRaw(fresh, method, params, true);
  }
  if (!r.ok) throw new Error(`/mcp ${method} ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}

/// tools/call → the tool's JSON result (an `{error}` object when refused).
/// A result may carry MORE than the tool's own text block: from core 0.1.190
/// a queued message for the calling session is appended as a second text
/// block ("[Peckboard] New message(s) for this session arrived …"), so the
/// blocks are parsed one by one and the first JSON one is the answer.
async function tool(token, name, a = {}) {
  const res = await mcpRaw(token, "tools/call", { name, arguments: a });
  if (res.error) return { error: `rpc: ${res.error.message}` };
  const blocks = (res.result?.content ?? []).map((c) => c.text ?? "").filter(Boolean);
  for (const text of blocks) {
    try {
      return JSON.parse(text);
    } catch (_e) {
      // Not the tool's answer; try the next block.
    }
  }
  return { error: blocks.join("") || "(empty result)", isError: res.result?.isError };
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
        await mcpRaw(token, "tools/list", {}, true);
        sidOfToken.set(token, sid);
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

const TOOLS = [
  "sbr_start",
  "sbr_list",
  "sbr_get",
  "sbr_cancel",
  "sbr_set_panes",
  "sbr_phase",
  "sbr_submit_change",
  "sbr_brief",
  "sbr_pane_start",
  "sbr_pane_done",
  "sbr_finding",
  "sbr_report",
  "sbr_ledger_update",
  "sbr_env_get",
  "sbr_env_upsert",
  "sbr_env_commit",
  "sbr_geo_checks",
];

const user = await openSession("sb-mcp-smoke");
console.log("user session", user.sid);
const listed = await mcpRaw(user.token, "tools/list", {});
const names = new Set((listed.result?.tools ?? []).map((t) => t.name));
const missing = TOOLS.filter((n) => !names.has(n));
check("tools/list has every tool the plugin declares", missing.length === 0, `missing ${missing.join(", ")}`);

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
// Hold the orchestrator session's turn open FIRST, before anything else: the
// scratch model ends every turn without calling a tool, and the watchdog
// fails a run whose orchestrator does that twice while the run is waiting for
// it (PLAN.md, Session Rules). A blocked turn also gives us its MCP token.
await api("PATCH", `/api/sessions/${st.run.session_id}`, { model: "mock:block" });
await api("POST", `/api/sessions/${st.run.session_id}/message`, { text: "wait" });
check("start: settings recorded", same(st.run.settings.roles, ["dialogue", "anatomy", "geospatial"]) && st.run.settings.batchWindowSec === 30 && st.run.settings.roundCap === 3, JSON.stringify(st.run.settings));
check("start: every enabled role has a model", Object.keys(st.run.settings.models).length === 3, JSON.stringify(st.run.settings.models));
const session = await api("GET", `/api/sessions/${st.run.session_id}`);
check("start: the session lives in the run's folder", (session.folder_id ?? session.session?.folder_id) === info.folder_id, JSON.stringify(session).slice(0, 200));

// ── Read, compared with the page ──
const got = await tool(user.token, "sbr_get", { id });
const page = await api("GET", `${API}/run?id=${id}`);
check("get: the run is the page's run", same(got.run, page.run), JSON.stringify({ tool: got.run, page: page.run }).slice(0, 600));
// The watchdog may have nudged the orchestrator before its turn was blocked
// (one silent turn earns a nudge, and the scratch model never calls a tool),
// so the start lines are the OLDEST two.
check("get: activity shows the start and the session", /Run started: Chapter 4/.test(got.activity[got.activity.length - 1].text) && /Orchestrator session started/.test(got.activity[got.activity.length - 2].text), JSON.stringify(got.activity));
check("get: the watchdog has not failed the run", got.run.status === "intake" && got.run.error === null, JSON.stringify({ status: got.run.status, error: got.run.error }));
const list = await tool(user.token, "sbr_list", {});
check("list: the run is listed with its counts", list.runs.some((r) => r.id === id && r.pane_count === 0 && r.sb_rev === 0), JSON.stringify(list.runs).slice(0, 300));
check("list: filtering by another status leaves it out", !(await tool(user.token, "sbr_list", { status: "closed" })).runs.some((r) => r.id === id));
const noRun = await tool(user.token, "sbr_get", { id: "nope" });
check("get: an unknown run says how to find ids", /run nope not found; call sbr_list for run ids/.test(noRun.error ?? ""), JSON.stringify(noRun));

// ── A run's own session is refused run control ──
// A nudge may have ended the blocked turn, and a session's MCP token only
// works while a turn runs, so take a fresh one right before it is used.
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

// ════════════════════════════════════════════════════════════════════════════
// Part 2: a full mock run — start → set panes → round 1 → two changes in one
// batch window → the change review → the final review → closed.
// ════════════════════════════════════════════════════════════════════════════

const ROLES = ["dialogue", "anatomy", "geospatial"];
const WINDOW = 5; // seconds of the batch window, so the smoke run can wait it out

/// A session's token, for a session the plugin did not create: a fresh
/// reviewer subagent stands in as an ordinary session whose turn stays open.
async function reviewerSession(role, round) {
  const s = await openSession(`sb-${role}-r${round}`);
  return s.token;
}

/// The orchestrator's MCP token: its own model ends its turn at once, and a
/// token only works while a turn runs, so switch it to mock:block first.
async function orchestratorToken(sessionId) {
  await api("PATCH", `/api/sessions/${sessionId}`, { model: "mock:block" });
  await api("POST", `/api/sessions/${sessionId}/message`, { text: "wait" });
  return tokenOf(sessionId);
}

const run2 = await tool(user.token, "sbr_start", {
  folder_id: info.folder_id,
  title: "Chapter 4 — full mock run",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/ch4",
  model,
  settings: { roles: ROLES, batchWindowSec: WINDOW, roundCap: 3 },
});
check("run 2: started in intake", run2.run?.status === "intake", JSON.stringify(run2).slice(0, 300));
const rid = run2.run.id;
const orc2 = await orchestratorToken(run2.run.session_id);
console.log("run", rid, "orchestrator", run2.run.session_id);

// ── Intake: register the three pane images of the scratch folder ──
const panes = await tool(orc2, "sbr_set_panes", {
  panes: ["S4-01", "S4-02", "S4-03"].map((label) => ({ label, image: `boards/ch4/${label}.png` })),
});
check("set_panes: three panes on storyboard r1", panes.sb_rev === 1 && panes.pane_count === 3, JSON.stringify(panes).slice(0, 300));
// The three pane files are the same 1×1 PNG, so they share one content id:
// at most one of them is stored (none when an earlier run of this script
// already stored it on this instance).
check("set_panes: the three identical 1×1 PNGs are stored once", (panes.images?.stored ?? -1) + (panes.images?.reused ?? 0) === 3 && panes.images.stored <= 1, JSON.stringify(panes.images));
const pageAfterPanes = await api("GET", `${API}/run?id=${rid}`);
check("page: the panes are listed without their image data", pageAfterPanes.panes.length === 3 && pageAfterPanes.panes[0].label === "S4-01" && pageAfterPanes.panes[0].image && !JSON.stringify(pageAfterPanes.panes).includes("iVBORw0"), JSON.stringify(pageAfterPanes.panes).slice(0, 300));
const chunk = await api("GET", `${API}/image?sha=${pageAfterPanes.panes[0].image}&n=0`);
check("page: the pane image reads back as a base64 chunk", chunk.mime === "image/png" && chunk.chunks === 1 && chunk.data.startsWith("iVBORw0"), JSON.stringify({ ...chunk, data: chunk.data?.slice(0, 20) }));

// ── Round 1 ──
const phase = await tool(orc2, "sbr_phase", { phase: "review", note: "Freezing r1" });
check("phase review: round 1 over every pane", phase.review?.kind === "full" && same(phase.review.scope, [0, 1, 2]), JSON.stringify(phase.review));
check("phase review: one spawn line per enabled role", same(phase.spawn?.map((s) => s.role), ROLES) && phase.spawn.every((s) => s.prompt.includes("sbr_brief")), JSON.stringify(phase.spawn));
const fullId = phase.review.id;

/// The report body for a role, in the shape its brief asks for.
function reportFor(role, missing) {
  if (role === "dialogue") {
    return {
      headline: "1 line checked",
      lines: [
        {
          line: 218,
          speaker: "ILO",
          text: "Seal's holding.",
          pane: missing ? null : 1,
          status: missing ? "missing" : "mapped",
        },
      ],
    };
  }
  if (role === "geospatial") return { note: "nothing the plan contradicts" };
  return { headline: `${role} done` };
}

/// Walk one role through a review the way a reviewer subagent does: brief,
/// every pane in scope, a finding where one was planted, then the report.
async function doReview(reviewId, role, round, finding) {
  const token = await reviewerSession(role, round);
  const brief = await tool(token, "sbr_brief", { review_id: reviewId, role });
  if (brief.error) return { token, brief, error: brief.error };
  const reported = [];
  for (const pane of brief.review.scope) {
    await tool(token, "sbr_pane_start", { pane });
    let found = null;
    if (finding && finding.pane === pane) {
      found = await tool(token, "sbr_finding", {
        pane,
        severity: finding.severity,
        message: finding.message,
        evidence: "mock run",
        fix: "draw it",
      });
      if (found.error) return { token, brief, error: found.error };
      reported.push(found.finding);
    }
    await tool(token, "sbr_pane_done", { pane, result: found ? "finding" : "clear" });
  }
  const report = await tool(token, "sbr_report", {
    review_id: reviewId,
    data: reportFor(role, !!finding),
  });
  return { token, brief, report, findings: reported };
}

const notEnabled = await tool(await reviewerSession("cold_read", 0), "sbr_brief", { review_id: fullId, role: "cold_read" });
check("brief: a role the run did not enable is refused", /cold_read is not an enabled reviewer/.test(notEnabled.error ?? ""), JSON.stringify(notEnabled).slice(0, 200));

const r1dialogue = await doReview(fullId, "dialogue", 1, { pane: 1, severity: "MAJOR", message: "Line 218 (Ilo: Seal's holding.) has no pane" });
check("round 1: the dialogue brief carries the panes, their paths and the manuscript", r1dialogue.brief.panes?.length === 3 && r1dialogue.brief.panes[0].image_path === "boards/ch4/S4-01.png" && r1dialogue.brief.run.manuscript === "manuscript/ch4.md" && r1dialogue.brief.ledger.length === 0, JSON.stringify(r1dialogue.brief.panes ?? r1dialogue.brief).slice(0, 300));
check("round 1: the dialogue report is accepted and the role is done", r1dialogue.report?.status === "findings", JSON.stringify(r1dialogue.report).slice(0, 300));
await doReview(fullId, "anatomy", 1);
const r1geo = await doReview(fullId, "geospatial", 1);
check("round 1: geospatial is told this run has no environment model", r1geo.brief.geo?.available === false && /No environment model has been committed/.test(r1geo.brief.geo?.note ?? ""), JSON.stringify(r1geo.brief.geo));

const afterFull = await api("GET", `${API}/run?id=${rid}`);
const fullReview = afterFull.reviews.find((r) => r.id === fullId);
check("round 1: done, with one finding and one open ledger entry", fullReview.status === "done" && afterFull.findings.length === 1 && afterFull.ledger.length === 1 && afterFull.ledger[0].id === "SB-F001" && afterFull.counts.open_findings === 1, JSON.stringify({ status: fullReview.status, ledger: afterFull.ledger }).slice(0, 400));
check("round 1: every role reported and the page shows their state", same(fullReview.sessions.map((s) => s.status), ["findings", "clear", "clear"]), JSON.stringify(fullReview.sessions.map((s) => [s.role, s.status])));
check("round 1: the run is in the findings phase", afterFull.run.phase === "findings" && afterFull.run.status === "reviewing", JSON.stringify({ phase: afterFull.run.phase, status: afterFull.run.status }));

// ── Two changes inside one batch window ──
const c1 = await tool(orc2, "sbr_submit_change", { summary: "Added a pane for line 218", panes: [1] });
check("change 1: a change review is batching with the touched panes ±1", c1.review?.status === "batching" && same(c1.review.scope, [0, 1, 2]) && c1.joined === false, JSON.stringify(c1.review));
const c2 = await tool(orc2, "sbr_submit_change", { summary: "Redrew S4-01", panes: [0] });
check("change 2: it joins the same review inside the window", c2.joined === true && c2.review.id === c1.review.id && c2.review.change_ids.length === 2, JSON.stringify(c2.review));
const changeId = c1.review.id;

// Wait the window out, then let a page poll act on the deadline.
await new Promise((r) => setTimeout(r, (WINDOW + 1) * 1000));
await api("GET", `${API}/state`);
const batched = await api("GET", `${API}/run?id=${rid}`);
const changeReview = batched.reviews.find((r) => r.id === changeId);
check("the batch window closed and the change review runs on frozen revisions", changeReview.status === "running" && changeReview.sb_rev === 1 && changeReview.batch_deadline === null, JSON.stringify({ status: changeReview.status, sb_rev: changeReview.sb_rev }));
check("the change review knows both changes and the page lists them", changeReview.change_ids.length === 2 && batched.changes.length === 2, JSON.stringify(batched.changes.map((c) => c.summary)));

// ── The change review: the problem is gone ──
const c2dialogue = await doReview(changeId, "dialogue", 2);
check("change review: the first brief shows no earlier findings", c2dialogue.brief.ledger.length === 0 && /after your first sbr_report/.test(c2dialogue.brief.ledger_note ?? ""), JSON.stringify(c2dialogue.brief.ledger_note));
const reBrief = await tool(c2dialogue.token, "sbr_brief", { review_id: changeId, role: "dialogue" });
check("change review: after its report the brief lists the open ledger entries in scope", reBrief.ledger?.length === 1 && reBrief.ledger[0].ledger_id === "SB-F001", JSON.stringify(reBrief.ledger));
await doReview(changeId, "anatomy", 2);
await doReview(changeId, "geospatial", 2);

const afterChange = await api("GET", `${API}/run?id=${rid}`);
const doneChange = afterChange.reviews.find((r) => r.id === changeId);
check("change review: done, and the ledger entry nobody found again is fixed", doneChange.status === "done" && same(doneChange.tally, { fixed: 1, still: 0, new: 0 }) && afterChange.ledger[0].status === "fixed" && afterChange.counts.open_findings === 0, JSON.stringify({ tally: doneChange.tally, ledger: afterChange.ledger }).slice(0, 400));

// ── The final review starts by itself, and closes the run ──
await api("GET", `${API}/state`);
const withFinal = await api("GET", `${API}/run?id=${rid}`);
const final = withFinal.reviews.find((r) => r.kind === "final");
check("final review: started by the plugin over every pane", !!final && final.status === "running" && same(final.scope, [0, 1, 2]), JSON.stringify(final && { status: final.status, scope: final.scope }));
for (const role of ROLES) await doReview(final.id, role, 3);
const closed = await api("GET", `${API}/run?id=${rid}`);
check("the run closes when every reviewer is clear in the final review", closed.run.status === "closed" && closed.run.phase === "close" && closed.run.live === false, JSON.stringify({ status: closed.run.status, phase: closed.run.phase }));
check("the page's reviews list holds all three reviews with their tallies", closed.reviews.length === 3 && same(closed.reviews.map((r) => r.kind), ["full", "change", "final"]), JSON.stringify(closed.reviews.map((r) => [r.kind, r.status, r.findings])));
const closedTools = await tool(user.token, "sbr_get", { id: rid });
check("sbr_get agrees with the page", closedTools.run?.status === "closed", JSON.stringify(closedTools.run).slice(0, 200));

// ═════════════════════════════════════════════════════════════════════════
// Part 3: the environment model and the computed geometry checks — an
// environment builder session, a draft, a commit, and the computed findings a
// review carries. Its own run, so part 2's ledger is untouched.
// ═════════════════════════════════════════════════════════════════════════

const ENV_ROLES = ["geospatial", "framing", "inventory"];
const run3 = await tool(user.token, "sbr_start", {
  folder_id: info.folder_id,
  title: "Chapter 4 — environment and geometry",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/ch4",
  model,
  settings: { roles: ENV_ROLES, batchWindowSec: WINDOW, roundCap: 3 },
});
const eid = run3.run.id;
const orc3 = await orchestratorToken(run3.run.session_id);
await tool(orc3, "sbr_set_panes", {
  panes: ["S4-01", "S4-02", "S4-03"].map((label) => ({ label, image: `boards/ch4/${label}.png` })),
});

// A fresh session becomes the run's environment builder on its first read.
const envTok = await reviewerSession("env", 9);
const envFirst = await tool(envTok, "sbr_env_get", { run_id: eid });
check("env_get: a fresh session becomes the environment builder", envFirst.role === "environment_builder" && envFirst.env_rev === 0 && envFirst.pane_count === 3 && envFirst.env?.rooms?.length === 0, JSON.stringify({ role: envFirst.role, env_rev: envFirst.env_rev, error: envFirst.error }).slice(0, 300));
check("env_get: the builder is now a run session and cannot start runs", /environment_builder/.test((await tool(envTok, "sbr_start", GOOD)).error ?? ""), "");

// Two rooms with a wall between them and a door-sized gap in it (y 4–6), two
// characters and a camera per pane. Ilo walks S4-02 → S4-03 straight through
// the wall at y = 2; Mara walks through the opening.
const upserted = await tool(envTok, "sbr_env_upsert", {
  note: "Airlock A, Ops and the bulkhead between them",
  rooms: [
    { id: "A", name: "Airlock A", x: 0, y: 0, w: 10, h: 10 },
    { id: "O", name: "Ops Room", x: 12, y: 0, w: 10, h: 10 },
  ],
  walls: [
    { id: "W-1", x1: 11, y1: 0, x2: 11, y2: 4 },
    { id: "W-1", x1: 11, y1: 6, x2: 11, y2: 10 },
  ],
  doors: [{ id: "D-1", kind: "door", x1: 11, y1: 4, x2: 11, y2: 6 }],
  items: [{ id: "HV-03", name: "Valve", room: "A", x: 9.4, y: 5, w: 0.3, d: 0.3, h: 1.2, source: "manuscript p.38" }],
  characters: [
    { id: "mara", name: "Mara" },
    { id: "ilo", name: "Ilo", heightM: 1.87 },
  ],
  positions: {
    "0": { mara: { x: 5, y: 5 }, ilo: { x: 4, y: 5.6 } },
    "1": { mara: { x: 8, y: 5 }, ilo: { x: 7, y: 2 } },
    "2": { mara: { x: 13, y: 5 }, ilo: { x: 13, y: 2 } },
  },
  cameras: {
    "0": { x: 5, y: 2, yawDeg: 90 },
    "1": { x: 5, y: 2, yawDeg: 90 },
    "2": { x: 14, y: 8, yawDeg: -120 },
  },
});
check("env_upsert: the draft holds the set, and says what it touched", upserted.env_rev === 1 && upserted.committed === false && upserted.counts?.walls === 2 && upserted.counts?.cameras === 3 && upserted.counts?.positions === 6 && same(upserted.touched?.rooms, ["A", "O"]), JSON.stringify({ counts: upserted.counts, touched: upserted.touched, error: upserted.error }).slice(0, 400));
const badItem = await tool(envTok, "sbr_env_upsert", { items: [{ id: "X-1", name: "Crate", room: "Z", x: 1, y: 1, w: 1, d: 1, h: 1 }] });
check("env_upsert: an item in an unknown room is refused by name", /names room 'Z', which is not in the model/.test(badItem.error ?? ""), JSON.stringify(badItem).slice(0, 200));

const committed = await tool(envTok, "sbr_env_commit", { summary: "the airlock and Ops" });
check("env_commit: r1 is frozen and the engine reports what it found", committed.env_rev === 1 && committed.checks?.by_check?.route_wall === 1 && same(committed.checks?.missing, []), JSON.stringify(committed.checks ?? committed).slice(0, 400));

// Round 1 on this run carries the computed findings.
const envPhase = await tool(orc3, "sbr_phase", { phase: "review", note: "Freezing r1 + environment r1" });
const envReview = envPhase.review.id;
const envPage = await api("GET", `${API}/run?id=${eid}`);
const routeFinding = (envPage.findings ?? []).find((f) => f.computed && f.wall_id === "W-1");
check("round 1: the route through the bulkhead is a computed BLOCKER finding", !!routeFinding && routeFinding.pane === 2 && routeFinding.severity === "BLOCKER" && routeFinding.role === "geospatial" && /Ilo's route/.test(routeFinding.message), JSON.stringify(routeFinding ?? envPage.findings).slice(0, 400));
check("page: GET run carries the environment model and the per-pane checks", envPage.env_rev === 1 && envPage.env?.walls?.length === 2 && envPage.env?.doors?.length === 1 && envPage.geo?.problems >= 1 && Object.keys(envPage.geo?.by_pane ?? {}).length === 3 && envPage.geo.by_pane["2"].some((c) => c.check === "route_wall" && !c.ok), JSON.stringify({ env_rev: envPage.env_rev, problems: envPage.geo?.problems }).slice(0, 300));
check("page: GET env opens the revision on its own", await (async () => { const e = await api("GET", `${API}/env?id=${eid}&rev=1`); return e.env_rev === 1 && e.committed_rev === 1 && e.draft_rev === null && e.env.committed === true && e.panes.length === 3; })(), "");

const geoTok = await reviewerSession("geospatial", 9);
const geoBriefed = await tool(geoTok, "sbr_brief", { review_id: envReview, role: "geospatial" });
check("brief: the geospatial reviewer is given the computed results to confirm", geoBriefed.geo?.available === true && geoBriefed.geo.env_rev === 1 && geoBriefed.geo.problems >= 1 && geoBriefed.geo.checks.some((c) => c.check === "route_wall" && !c.ok), JSON.stringify(geoBriefed.geo ?? geoBriefed).slice(0, 300));
const checksOne = await tool(geoTok, "sbr_geo_checks", { pane: 2 });
check("geo_checks: one pane's results, with the numbers behind them", checksOne.from === 2 && checksOne.to === 2 && checksOne.checks.every((c) => c.pane === 2) && checksOne.checks.some((c) => c.check === "route_wall" && c.wall_id === "W-1" && c.map_pin?.[0] === 11), JSON.stringify(checksOne).slice(0, 400));

const framingTok = await reviewerSession("framing", 9);
const framingBriefed = await tool(framingTok, "sbr_brief", { review_id: envReview, role: "framing" });
check("brief: the framing reviewer is given the expected shot size per pane", framingBriefed.geo?.expected_shot?.["0"] && framingBriefed.geo.checks.every((c) => c.role === "framing"), JSON.stringify(framingBriefed.geo?.expected_shot ?? framingBriefed).slice(0, 300));
const drawn = await tool(framingTok, "sbr_report", { review_id: envReview, data: { panes: [{ pane: 0, shot: "CU", angle: "eye" }] } });
check("report: the drawn shot size is compared with the camera", !drawn.error, JSON.stringify(drawn).slice(0, 200));

const invTok = await reviewerSession("inventory", 9);
await tool(invTok, "sbr_brief", { review_id: envReview, role: "inventory" });
const invItems = await tool(invTok, "sbr_env_upsert", { items: [{ id: "HV-03", x: 1 }] });
check("env_upsert: the inventory reviewer may not move an item", /may not write items/.test(invItems.error ?? ""), JSON.stringify(invItems).slice(0, 200));
const invReq = await tool(invTok, "sbr_env_upsert", { required: [{ id: "CL-1", name: "Wall clock", room: "O", w: 0.15, d: 0.5, h: 0.5, source: "manuscript p.41" }] });
check("env_upsert: the inventory reviewer writes its required list into the next draft", invReq.env_rev === 2 && same(invReq.touched?.required, ["CL-1"]), JSON.stringify(invReq).slice(0, 300));
const invCommit = await tool(invTok, "sbr_env_commit", {});
check("env_commit: only the environment builder may commit", /only the environment builder can/.test(invCommit.error ?? ""), JSON.stringify(invCommit).slice(0, 200));

await tool(user.token, "sbr_cancel", { id: eid, reason: "smoke test part 3 done" });

console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
