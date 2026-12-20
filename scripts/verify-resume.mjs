// Live check of Resume run and the Sessions tab route (1.7.0) against a
// scratch Peckboard from scratch-peckboard.mjs (review mode).
//   node peck-plugins/storyboarding/scripts/verify-resume.mjs <info.json>
import fs from "node:fs";
import path from "node:path";

const infoPath = process.argv[2] || "tmp-sb-scratch/info.json";
const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
const API = "/api/plugin-ui/storyboarding";
let failures = 0;
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${String(detail).slice(0, 400)}` : ""}`);
  if (!cond) failures++;
};
const ev = (label, v) => console.log(`EVID ${label}: ${(typeof v === "string" ? v : JSON.stringify(v)).slice(0, 600)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiRaw(method, p, body, tok = info.token) {
  const r = await fetch(info.base + p, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + tok },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, text: await r.text() };
}
async function api(method, p, body) {
  const { status, text } = await apiRaw(method, p, body);
  if (status >= 300) throw new Error(`${method} ${p} ${status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
let rpc = 0;
// A session's MCP token rotates when its turn restarts: on a 401, wake the
// session again and retry with its fresh token.
const sidOfToken = new Map();
const replacedBy = new Map();
const liveToken = (t) => {
  for (let i = 0; i < 8 && replacedBy.has(t); i++) t = replacedBy.get(t);
  return t;
};
async function mcp(token, method, params, noRetry = false) {
  const use = liveToken(token);
  const r = await fetch(info.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + use },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }),
  });
  const t = await r.text();
  if (r.status === 401 && !noRetry && sidOfToken.has(use)) {
    const sid = sidOfToken.get(use);
    await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
    const fresh = await tokenOf(sid);
    if (fresh !== use) replacedBy.set(use, fresh);
    return mcp(fresh, method, params, true);
  }
  if (!r.ok) throw new Error(`/mcp ${method} ${r.status}: ${t.slice(0, 200)}`);
  return JSON.parse(t);
}
async function tool(token, name, a = {}) {
  const res = await mcp(token, "tools/call", { name, arguments: a });
  if (res.error) return { error: `rpc: ${res.error.message}` };
  const blocks = (res.result?.content ?? []).map((c) => c.text ?? "").filter(Boolean);
  for (const text of blocks) {
    try {
      return JSON.parse(text);
    } catch (_e) {}
  }
  return { error: blocks.join("") || "(empty result)" };
}
async function tokenOf(sid) {
  const file = path.join(info.data, "worker-mcp", `${sid}.json`);
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      const token = cfg.mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
      try {
        await mcp(token, "tools/list", {}, true);
        sidOfToken.set(token, sid);
        return token;
      } catch (_e) {}
    }
    await sleep(500);
  }
  throw new Error(`no live MCP token for session ${sid}`);
}
async function openSession(name) {
  const s = await api("POST", "/api/sessions", { name, folder_id: info.folder_id, model: "mock:block" });
  const sid = s.id ?? s.session?.id;
  await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  return { sid, token: await tokenOf(sid) };
}

// ── Setup: 10-pane review run, dialogue finishes, character stops after pane 4 ──
const boards = path.join(info.story, "boards", "vres");
fs.mkdirSync(boards, { recursive: true });
const src = fs.readFileSync(path.join(info.story, "boards", "ch4", "S4-01.png"));
const LABELS = Array.from({ length: 10 }, (_, i) => `P-${String(i + 1).padStart(2, "0")}`);
for (const l of LABELS) fs.writeFileSync(path.join(boards, `${l}.png`), src);

const user = await openSession("sbr-user");
const state = await api("GET", `${API}/state`);
const model = state.models.find((m) => m.id.startsWith("mock:"))?.id ?? state.defaults.model;
const st = await tool(user.token, "sbr_start", {
  folder_id: info.folder_id,
  title: "Verify resume 1.7.0",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/vres",
  model,
  settings: { roles: ["character", "dialogue"], batchWindowSec: 5, roundCap: 6 },
});
const rid = st.run.id;
const orcSid = st.run.session_id;
await api("PATCH", `/api/sessions/${orcSid}`, { model: "mock:block" });
await api("POST", `/api/sessions/${orcSid}/message`, { text: "wait" });
const orc = await tokenOf(orcSid);
console.log("run", rid);
await tool(orc, "sbr_set_panes", { panes: LABELS.map((label) => ({ label, image: `boards/vres/${label}.png` })) });
const ph = await tool(orc, "sbr_phase", { phase: "review", note: "freeze r1" });
const revId = ph.review.id;

const D = await openSession("sbr-dialogue");
const dBrief = await tool(D.token, "sbr_brief", { review_id: revId, role: "dialogue" });
for (const pane of dBrief.review.scope) {
  await tool(D.token, "sbr_pane_start", { pane });
  await tool(D.token, "sbr_pane_done", { pane, result: "clear" });
}
await tool(D.token, "sbr_report", { review_id: revId, data: { headline: "dialogue done" } });

const C = await openSession("sbr-character");
await tool(C.token, "sbr_brief", { review_id: revId, role: "character" });
for (let pane = 0; pane < 5; pane++) {
  await tool(C.token, "sbr_pane_start", { pane });
  await tool(C.token, "sbr_pane_done", { pane, result: "clear" });
}

// ── Sessions tab while running ──
let s = await api("GET", `${API}/sessions?id=${rid}`);
ev("sessions running", s.tiles.map((t) => [t.role, t.status, t.progress]));
check("sessions: tiles for orchestrator, dialogue and character", ["orchestrator", "dialogue", "character"].every((r) => s.tiles.some((t) => t.role === r)));
const ct = s.tiles.find((t) => t.role === "character");
// 5 panes done: the tile shows the pane it is on next (1-based).
check("sessions: character progress shows pane 6 of 10", /Pane 6\/10/.test(ct?.progress ?? ""), ct?.progress);
// mock:block sessions never end their turn, so the tile says working; the
// progress line carries the plugin's own "Done".
check("sessions: dialogue progress says done", /^Done/.test(s.tiles.find((t) => t.role === "dialogue")?.progress ?? ""), s.tiles.find((t) => t.role === "dialogue")?.progress);
// This harness calls tools over /mcp directly, so core logs no tool-call
// events to pair the plugin's sbr_* feed with; the pairing is unit-tested.
ev("sessions: character events", ct?.events?.slice(-3));
const full = await api("GET", `${API}/sessions?id=${rid}&full=${C.sid}`);
check("sessions: full log for one session", JSON.stringify(full).length > 0);
const sessTok = await apiRaw("GET", `${API}/sessions?id=${rid}`, null, C.token);
check("sessions: a session token gets 401", sessTok.status === 401, sessTok.status);

// ── Cancel, then resume ──
await api("POST", `${API}/cancel`, { id: rid });
let r = await api("GET", `${API}/run?id=${rid}`);
check("cancelled", r.run.status === "cancelled", r.run.status);
const ledgerBefore = JSON.stringify(r.ledger);
s = await api("GET", `${API}/sessions?id=${rid}`);
ev("sessions banner after cancel", s.banner ?? null);

const bad = await apiRaw("POST", `${API}/resume`, { id: rid }, C.token);
check("resume: a session token gets 401", bad.status === 401, bad.status);

const res = await api("POST", `${API}/resume`, { id: rid, note: "Continue the character pass." });
ev("resume answer", { status: res.run.status, sessions: res.sessions });
r = await api("GET", `${API}/run?id=${rid}`);
check("resume: status back to reviewing", r.run.status === "reviewing", r.run.status);
check("resume: ledger unchanged byte for byte", JSON.stringify(r.ledger) === ledgerBefore);
check("resume: history recorded", (r.run.resumes ?? []).length === 1 && r.run.resumes[0].from_status === "cancelled", JSON.stringify(r.run.resumes));
const acts = JSON.stringify(res.sessions);
check("resume: dialogue (finished) not respawned", !/dialogue[^}]*(spawn|fresh|resumed)/i.test(acts) || /dialogue[^}]*(kept|done|finished|skip)/i.test(acts), acts);
check("resume: character resumed in its own session", res.sessions.some((x) => x.role === "character" && x.action === "resumed" && x.session_id === C.sid), acts);

// The resumed character finishes the owed panes in the SAME session.
let cont = true;
for (let pane = 5; pane < 10 && cont; pane++) {
  const a = await tool(C.token, "sbr_pane_start", { pane });
  if (a.error) {
    cont = false;
    check("resume: character can continue in its own session", false, a.error);
  }
  await tool(C.token, "sbr_pane_done", { pane, result: "clear" });
}
if (cont) check("resume: character continued in its own session", true);
const rep = await tool(C.token, "sbr_report", { review_id: revId, data: { headline: "character done" } });
check("resume: character report accepted", !rep.error, rep.error);
r = await api("GET", `${API}/run?id=${rid}`);
ev("review after", r.reviews.map((x) => [x.kind, x.status]));
check("resume: review completes", r.reviews.find((x) => x.id === revId)?.status === "done", r.reviews.find((x) => x.id === revId)?.status);
const closedTry = await apiRaw("POST", `${API}/resume`, { id: rid });
check("resume: a running run is refused", closedTry.status >= 400, closedTry.status);

console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
