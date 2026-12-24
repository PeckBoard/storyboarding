// Memory and time of the read paths on the REAL wasm host, on a run of the size
// that ran 1.8.6 out of memory (test/bigSeed.mjs). Run from the Peckboard
// checkout root against a scratch server (scratch-peckboard.mjs):
//
//   node peck-plugins/storyboarding/scripts/verify-scale.mjs <info.json> [scale]
//
// It writes the seed straight into the SCRATCH server's own database (the path
// comes from info.json, never the owner's), calls every heavy route and tool,
// and prints status, milliseconds and answer bytes. Exit 1 when a call fails.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BIG_ID, BIG_ROLES, bigDocs, closedRun, didOf, sidOf } from "../test/bigSeed.mjs";

const info = JSON.parse(fs.readFileSync(process.argv[2] || "tmp-sb-scratch/info.json", "utf8"));
const scale = Number(process.argv[3] || 1);
if (!path.basename(info.data).startsWith("tmp-sb-data-")) throw new Error(`refusing: ${info.data} is not a scratch data dir`);
const API = "/api/plugin-ui/storyboarding";
const id = BIG_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const docs = bigDocs(scale);
// `rounds` as the third argument: the run closed with everything open, and more
// fix rounds are asked for (src/rounds.ts).
const rounds = process.argv[4] === "rounds";
if (rounds) closedRun(docs);
docs[`runs/${id}`].folder_id = info.folder_id;
const file = fs.readdirSync(info.data).filter((f) => /\.(db|sqlite3?)$/.test(f)).map((f) => path.join(info.data, f))[0];
const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE");
db.exec("DELETE FROM plugin_data WHERE plugin_id='storyboarding'");
const ins = db.prepare("INSERT INTO plugin_data (plugin_id, collection, key, data, created_at, updated_at) VALUES ('storyboarding', ?, ?, ?, ?, ?)");
const at = new Date().toISOString();
let bytes = 0;
const per = {};
for (const [k, v] of Object.entries(docs)) {
  const c = k.slice(0, k.indexOf("/"));
  const j = JSON.stringify(v);
  bytes += j.length;
  per[c] = (per[c] || 0) + j.length;
  ins.run(c, k.slice(c.length + 1), j, at, at);
}
db.exec("COMMIT");
db.close();
console.log(`seeded scale ${scale}: ${Object.keys(docs).length} documents, ${(bytes / 1048576).toFixed(1)} MiB`, JSON.stringify(per));

async function http(method, p, body, token = info.token) {
  const t0 = performance.now();
  const r = await fetch(info.base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, ms: Math.round(performance.now() - t0) };
}
let failed = 0;
function report(name, r, error) {
  if (error || r.status >= 300) failed++;
  console.log(`${error || r.status >= 300 ? "FAIL" : "ok  "} ${name.padEnd(34)} ${String(r.ms).padStart(6)} ms ${String((r.text.length / 1024).toFixed(0)).padStart(6)} KiB ${error || (r.status >= 300 ? r.text.slice(0, 160) : "")}`);
}
async function route(name, method, p, body) {
  const r = await http(method, p, body);
  report(name, r, null);
  try {
    return JSON.parse(r.text);
  } catch (_e) {
    return null;
  }
}

// A chat session's MCP token, for sbr_get and friends (as verify-resume.mjs).
const s = JSON.parse((await http("POST", "/api/sessions", { name: "scale-user", folder_id: info.folder_id, model: "mock:block" })).text);
const sid = s.id ?? s.session?.id;
await http("POST", `/api/sessions/${sid}/message`, { text: "wait" });
const cfgFile = path.join(info.data, "worker-mcp", `${sid}.json`);
let token = null;
for (let i = 0; i < 120 && !token; i++) {
  await sleep(500);
  if (!fs.existsSync(cfgFile)) continue;
  token = JSON.parse(fs.readFileSync(cfgFile, "utf8")).mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
}
async function tool(name, args) {
  const r = await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
  let error = null;
  let out = null;
  try {
    const j = JSON.parse(r.text);
    if (j.error) error = j.error.message;
    for (const c of j.result?.content ?? []) {
      try {
        out = JSON.parse(c.text);
      } catch (_e) {
        error = error ?? c.text;
      }
    }
    if (out?.error) error = out.error;
  } catch (e) {
    error = String(e);
  }
  report(name, r, error);
  return out;
}
/// Hold the run's lock (src/lock.ts) around a change made straight in the
/// scratch database: a plugin call that read the document before would write
/// over it.
async function withRunLock(db, runId, change) {
  const at = new Date().toISOString();
  const take = db.prepare("INSERT OR IGNORE INTO plugin_data (plugin_id, collection, key, data, created_at, updated_at) VALUES ('storyboarding','lock',?,?,?,?)");
  for (let i = 0; ; i++) {
    if (take.run(runId, JSON.stringify({ token: "script", at: Date.now(), what: "script" }), at, at).changes) break;
    if (i > 500) throw new Error("the run stayed locked");
    await sleep(20);
  }
  try {
    change();
  } finally {
    db.prepare("DELETE FROM plugin_data WHERE plugin_id='storyboarding' AND collection='lock' AND key=?").run(runId);
  }
}
/// Seat the chat session in the run (scratch database only) as `role`.
function seat(role, review) {
  const d = new DatabaseSync(file);
  d.exec("PRAGMA busy_timeout=10000");
  d.prepare("INSERT OR REPLACE INTO plugin_data (plugin_id, collection, key, data, created_at, updated_at) VALUES ('storyboarding','session_index',?,?,?,?)").run(sid, JSON.stringify({ run_id: id, review_id: review, role }), at, at);
  d.close();
}
function unseat() {
  const d = new DatabaseSync(file);
  d.exec("PRAGMA busy_timeout=10000");
  d.prepare("DELETE FROM plugin_data WHERE plugin_id='storyboarding' AND collection='session_index' AND key=?").run(sid);
  d.close();
}

/// The guide pictures (src/guides.ts) on the real host: their time, and the
/// files the plugin writes for the fix desk.
async function guides() {
  await tool("sbr_set_mock", { run_id: id, pane: 5, env_rev: 1 });
  const hand = { dir: [0.2, 1, 0], palm: [0, 0, 1], curl: [0.2, 0.3, 0.3, 0.4, 0.4] };
  const pose = {
    figures: [{ height: 2, joints: { pelvis: [0.5, 1.5], neck: [0.5, 0.9], head: [0.5, 0.7], r_shoulder: [0.4, 0.95], r_elbow: [0.25, 0.75], r_wrist: [0.3, 0.45], l_shoulder: [0.6, 0.95], l_elbow: [0.75, 0.75], l_wrist: [0.7, 0.45] }, hands: { r: hand, l: hand }, parts: ["torso", "head", "r_arm", "l_arm", "r_hand", "l_hand"] }],
    cover: [[[0.2, 0.2], [0.8, 0.2], [0.8, 0.9], [0.2, 0.9]]],
  };
  seat("anatomy", "rvbig3");
  const mine = await tool("sbr_pose", { ledger_id: didOf(1), ...pose });
  if (!mine?.saved) report("the reviewer's pose is saved", { status: 200, text: "", ms: 0 }, JSON.stringify(mine?.problems));
  const d = new DatabaseSync(file);
  d.exec("PRAGMA busy_timeout=10000");
  let ticket = null;
  await withRunLock(d, id, () => {
    const read = (k) => JSON.parse(d.prepare("SELECT data FROM plugin_data WHERE plugin_id='storyboarding' AND collection='fixdesk' AND key=?").get(k).data);
    const write = (k, v) => d.prepare("UPDATE plugin_data SET data=? WHERE plugin_id='storyboarding' AND collection='fixdesk' AND key=?").run(JSON.stringify(v), k);
    const head = read(`${id}:rvbig3`);
    write(`${id}:rvbig3`, { ...head, session_id: sid });
    ticket = head.current;
    write(`${id}:rvbig3/${ticket}`, { ...read(`${id}:rvbig3/${ticket}`), whole: undefined, kind: "limb" });
  });
  d.close();
  seat("fix_desk", "rvbig3");
  const posed = await tool("sbr_pose", { ticket_id: ticket, ...pose });
  const made = path.join(info.story, path.dirname(posed?.plate ?? "x"));
  const files = fs.existsSync(made) ? fs.readdirSync(made).map((f) => `${f} ${fs.statSync(path.join(made, f)).size}`) : [];
  console.log(`     ${files.join(", ")}`);
  if (files.length !== 3) report("three guide files", { status: 200, text: "", ms: 0 }, `${files.length} files`);
  unseat();
}

for (const round of ["first", "again"]) {
  console.log(`-- ${round}`);
  await tool("sbr_get", { id });
  await route("GET state", "GET", `${API}/state`);
  await route("GET run", "GET", `${API}/run?id=${id}`);
  await route("GET sessions", "GET", `${API}/sessions?id=${id}`);
  await route("GET room (29 posts)", "GET", `${API}/room?id=${id}&channel=${didOf(10)}`);
if (rounds) {
  // Everything open and triaged: the resume makes a ticket for every pane.
  const r = await route("POST resume more_rounds", "POST", `${API}/resume`, { id, more_rounds: 2 });
  await route("GET run (fix round)", "GET", `${API}/run?id=${id}`);
  await tool("sbr_get", { id });
  const d = new DatabaseSync(file);
  const n = d.prepare("SELECT count(*) AS n FROM plugin_data WHERE plugin_id='storyboarding' AND collection='fixdesk' AND key LIKE ?").get(`${id}:rvbig3/%`).n;
  d.close();
  console.log(`     ${n} tickets; run ${r?.run?.status}`);
  if (n !== 115) report("a ticket for every pane", { status: 200, text: "", ms: 0 }, `${n} tickets`);
  await guides();
  console.log(failed ? `${failed} call(s) FAILED` : "all calls answered");
  process.exit(failed ? 1 : 0);
}
  await route("GET findings", "GET", `${API}/findings?id=${id}&review=rvbig0`);
}
await tool("sbr_list", {});
await tool("sbr_audit", { run_id: id, finding_id: "fdbig0x000001" });
seat("findings_reviewer", null);
await tool("sbr_room_read", {});
await tool("sbr_room_read", { channel: didOf(10) });
await tool("sbr_room_post", { channel: didOf(9), kind: "note", text: "Nothing changed; the run is still paused." });
await tool("sbr_ledger_update", { ledger_id: didOf(1), status: "resolved-by-evidence", note: "The manuscript supports the pane." });
await tool("sbr_brief", { review_id: "rvbig3", role: "findings_reviewer" });
unseat();
await route("POST room/decide", "POST", `${API}/room/decide`, { id, ledger_id: didOf(3), status: "fixed", note: "Checked by the owner." });
await route("POST resume", "POST", `${API}/resume`, { id, note: "Go on." });
await route("GET run (live)", "GET", `${API}/run?id=${id}`);
// The arbiter's calls on the live queue: this chat session takes its seat
// (scratch database only) and decides one whole group.
seat("arbiter", null);
{
  const d = new DatabaseSync(file);
  d.exec("PRAGMA busy_timeout=10000");
  let doc = null;
  await withRunLock(d, id, () => {
    const row = d.prepare("SELECT data FROM plugin_data WHERE plugin_id='storyboarding' AND collection='arbiter' AND key=?").get(id);
    doc = row ? JSON.parse(row.data) : null;
    if (doc) d.prepare("UPDATE plugin_data SET data=? WHERE plugin_id='storyboarding' AND collection='arbiter' AND key=?").run(JSON.stringify({ ...doc, session_id: sid, status: "working", batch: 0 }), id);
  });
  if (!doc) report("the resume started an arbiter", { status: 200, text: "", ms: 0 }, "no arbiter document");
  d.close();
  const n = await tool("sbr_arbiter_next", {});
  const all = n?.case ? [n.case, ...(n.same_view ?? [])] : [];
  console.log(`     ${n?.waiting} cases wait; ${all.length} given together`);
  const out = await tool("sbr_arbiter_decide", { decisions: all.map((c) => ({ case_id: c.case_id, evidence: c.evidence, decision: "open", must_change: "Move the glove.", reason: "The glove is drawn on the scanner arm." })) });
  if (out?.decided !== all.length || !all.length) report("every case of the group decided", { status: 200, text: "", ms: 0 }, JSON.stringify(out).slice(0, 200));
}
unseat();
void BIG_ROLES;
void sidOf;

const list = JSON.parse((await http("GET", "/api/plugins")).text);
const e = [...(list.wasm_plugins ?? []), ...(list.plugins ?? [])].find((p) => (p.id ?? p.name) === "storyboarding");
console.log("plugin", JSON.stringify({ status: e?.status, stats: e?.stats, limits: e?.limits }));
console.log(failed ? `${failed} call(s) FAILED` : "all calls answered");
process.exit(failed ? 1 : 0);
