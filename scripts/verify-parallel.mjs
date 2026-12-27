// Many sessions filing at once on the REAL host (docs/WRITER.md, Calls at
// Once). Run from the Peckboard checkout root against a scratch server
// (scratch-peckboard.mjs):
//
//   node peck-plugins/storyboarding/scripts/verify-parallel.mjs <info.json> [findings per reviewer] [calls at once] [pause ms]
//
// It grants the scratch plugin that many calls at once (default 15), starts
// one run of 60 panes, seats eleven reviewers and four helpers, and lets
// all of them call at the same time: findings, sweep answers (a third of the
// first ones is a hit, which files a linked finding), room notes, page polls. Then it reads the
// scratch server's own database and compares every ANSWER the plugin gave
// with what is stored. Exit 1 on any loss. Without a pause every session calls
// again the moment it is answered, which no model does: the times are then the
// queue, not what a reviewer sees. `pause ms` is the mean wait between two
// steps of a session.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const info = JSON.parse(fs.readFileSync(process.argv[2] || "tmp-sb-scratch/info.json", "utf8"));
const PER = Number(process.argv[3] || 46);
const CALLS = Number(process.argv[4] || 15);
const PAUSE = Number(process.argv[5] || 0);
const think = () => (PAUSE ? sleep(PAUSE * 2 * Math.random()) : null);
if (!path.basename(info.data).startsWith("tmp-sb-data-")) throw new Error(`refusing: ${info.data} is not a scratch data dir`);
const API = "/api/plugin-ui/storyboarding";
const PANES = 60;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const times = {};
async function http(method, p, body, token = info.token) {
  const r = await fetch(info.base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, text: await r.text() };
}
async function api(method, p, body) {
  const r = await http(method, p, body);
  if (r.status >= 300) throw new Error(`${method} ${p} ${r.status}: ${r.text.slice(0, 300)}`);
  return r.text ? JSON.parse(r.text) : null;
}
let busy = 0;
const errors = new Map();
/// One tool call; a "busy" answer is retried, as its text tells a session to.
const sidOf = new Map();
const fresh = new Map();
async function tool(given, name, args) {
  for (let i = 0; ; i++) {
    const token = fresh.get(given) ?? given;
    const t0 = performance.now();
    const r = await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
    (times[name] ??= []).push(performance.now() - t0);
    let out = { error: r.text.slice(0, 300) };
    try {
      const j = JSON.parse(r.text);
      out = j.error ? { error: j.error.message } : JSON.parse((j.result?.content ?? []).map((c) => c.text ?? "").filter(Boolean)[0]);
    } catch (_e) {}
    // Core changes a session's token when its agent process is replaced.
    if (/invalid MCP token/.test(String(out?.error)) && i < 5) {
      fresh.set(given, await wakeUp(sidOf.get(given)));
      continue;
    }
    if (out?.busy && i < 20) {
      busy++;
      continue;
    }
    if (out?.error) {
      const e = `${name}: ${String(out.error).replace(/; your sweeps.*/, "").replace(/\b(fd|sb)[a-z0-9]{8,}/g, "$1…").replace(/[0-9]+/g, "#").slice(0, 120)}`;
      errors.set(e, (errors.get(e) ?? 0) + 1);
    }
    return out;
  }
}
async function openSession(name) {
  const s = await api("POST", "/api/sessions", { name, folder_id: info.folder_id, model: "mock:block" });
  const sid = s.id ?? s.session?.id;
  return { sid, token: await wakeUp(sid) };
}
async function wakeUp(sid) {
  await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  const file = path.join(info.data, "worker-mcp", `${sid}.json`);
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(file)) {
      const token = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
      const r = await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, token);
      if (r.status === 200 && !/invalid MCP token/.test(r.text)) {
        sidOf.set(token, sid);
        return token;
      }
    }
    await sleep(300);
  }
  throw new Error(`no live MCP token for session ${sid}`);
}

const limits = await http("PUT", "/api/plugins/storyboarding/limits", { calls_at_once: CALLS, call_deadline_secs: 200 });
if (limits.status >= 300) throw new Error(`limits ${limits.status}: ${limits.text.slice(0, 200)}`);
await sleep(1500);

// ── the run ──
const boards = path.join(info.story, "boards", "par");
fs.mkdirSync(boards, { recursive: true });
const png = fs.readFileSync(path.join(info.story, "boards", "ch4", "S4-01.png"));
const labels = Array.from({ length: PANES }, (_, i) => `Q-${String(i + 1).padStart(2, "0")}`);
for (const l of labels) fs.writeFileSync(path.join(boards, `${l}.png`), png);
const user = await openSession("par-user");
const state = await api("GET", `${API}/state`);
const model = state.models.find((m) => m.id.startsWith("mock:"))?.id ?? state.defaults.model;
const st = await tool(user.token, "sbr_start", { folder_id: info.folder_id, title: "Parallel", manuscript: "manuscript/ch4.md", storyboard_source: "boards/par", model, settings: { batchWindowSec: 5, autonomous: false } });
if (!st.run) throw new Error(JSON.stringify(st));
const rid = st.run.id;
await api("PATCH", `/api/sessions/${st.run.session_id}`, { model: "mock:block" });
const orc = await wakeUp(st.run.session_id);
const sp = await tool(orc, "sbr_set_panes", { panes: labels.map((label) => ({ label, image: `boards/par/${label}.png` })) });
if (sp.pane_count !== PANES) throw new Error(JSON.stringify(sp));
const ph = await tool(orc, "sbr_phase", { phase: "review", note: "go" });
const rv = ph.review.id;
const roles = state.roles.filter((r) => r.reviewer).map((r) => r.id);
const sessions = await Promise.all(roles.map(async (role) => ({ role, ...(await openSession(`par-${role}`)) })));
const helpers = await Promise.all(["env-a", "env-b", "env-c", "env-d"].map(async (role) => ({ role, ...(await openSession(`par-${role}`)) })));
const briefs = await Promise.all(sessions.map((s) => tool(s.token, "sbr_brief", { review_id: rv, role: s.role })));
const unseated = briefs.filter((b) => b.error).length;

// ── everybody at once ──
const WORDS = "amber birch cedar delta ember fjord grove heron islet jetty knoll larch maple north onyx pearl quartz raven slate thorn umber vapor willow xenon yarrow zephyr".split(" ");
const text = (role, n) => `${role} ${WORDS[n % 26]} ${WORDS[(n * 7 + 3) % 26]} ${WORDS[(n * 11 + 5) % 26]} prop is wrong`;
const filed = []; // { fid, lid, role, pane, sweep }
const linked = []; // ledger ids of sweep hits
const answered = []; // { fid, pane }
const posts = []; // { channel, n }
let done = false;
const started = performance.now();
const reviewer = async (s) => {
  for (let n = 0; n < PER; n++) {
    await think();
    const pane = (n * 7) % PANES;
    const f = await tool(s.token, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, pane, severity: "MAJOR", message: text(s.role, n), evidence: "e", fix: "f" });
    if (!f.finding) continue;
    filed.push({ fid: f.finding.id, lid: f.finding.ledger_id, role: s.role, pane, sweep: !!f.sweep });
    // Two calls of one session at once, as a session that calls tools in parallel does.
    const [a, b] = f.sweep?.panes ?? [];
    await think();
    await Promise.all(
      [a, b].filter((p) => p !== undefined).map(async (p, i) => {
        const same = i === 0 && n % 3 === 0;
        const x = await tool(s.token, "sbr_sweep", { finding_id: f.finding.id, pane: p, same });
        if (x.error) return;
        answered.push({ fid: f.finding.id, pane: p });
        if (same) linked.push({ lid: x.linked_ledger_id, role: s.role, pane: p });
      }),
    );
  }
};
const helper = async (h, k) => {
  // Its first call registers it as a helper of the run.
  await tool(h.token, "sbr_env_get", { run_id: rid });
  let n = 0;
  while (!done) {
    n++;
    const target = filed[Math.floor(Math.random() * filed.length)];
    const channel = target && n % 3 ? target.lid : "general";
    const p = await tool(h.token, "sbr_room_post", { run_id: rid, channel, kind: "note", text: `${WORDS[(n + k) % 26]} ${WORDS[(n * 5 + k) % 26]} note ${n} of ${h.role}` });
    if (typeof p.post === "number") posts.push({ channel, n: p.post });
    await sleep(PAUSE || 50);
  }
};
const pollTimes = [];
const poller = async () => {
  while (!done) {
    const t0 = performance.now();
    await http("GET", `${API}/run?id=${rid}`);
    pollTimes.push(performance.now() - t0);
    await sleep(500);
  }
};
const side = [...helpers.map(helper), poller()];
await Promise.all(sessions.map(reviewer));
done = true;
await Promise.all(side);
const secs = (performance.now() - started) / 1000;
await sleep(1500);

// ── what is stored ──
const file = fs.readdirSync(info.data).filter((f) => /\.(db|sqlite3?)$/.test(f)).map((f) => path.join(info.data, f))[0];
const db = new DatabaseSync(file, { readOnly: true });
const docs = new Map(db.prepare("SELECT collection c, key k, data d FROM plugin_data WHERE plugin_id='storyboarding'").all().map((r) => [`${r.c}/${r.k}`, r.d]));
db.close();
const get = (k) => (docs.has(k) ? JSON.parse(docs.get(k)) : null);
const rowsOf = (base) => {
  const out = [];
  for (let n = 0; docs.has(`${base}:idx:${n}`); n++) out.push(...get(`${base}:idx:${n}`).rows);
  return out;
};
const fRows = rowsOf(`findings/${rid}:${rv}`);
const lRows = rowsOf(`ledger/${rid}`);
const sRows = rowsOf(`sweep/${rid}:${rv}`);
const fids = new Set(fRows.map((r) => r.fid));
const byId = new Map(lRows.map((r) => [r.id, r.uid]));
const dup = (xs) => xs.length - new Set(xs).size;
const lost = {
  "findings with no record": filed.filter((f) => !docs.has(`findings/${rid}/${f.fid}`)).length,
  "findings with no index row": filed.filter((f) => !fids.has(f.fid)).length,
  "findings whose ledger entry has no index row": 0,
  "findings whose id is now another's": 0,
  "ids answered twice": dup(filed.map((f) => f.lid)) + dup(linked.map((l) => l.lid)),
  "ids twice in the ledger index": dup(lRows.map((r) => r.id)),
  "uids twice in the ledger index": dup(lRows.map((r) => r.uid)),
  "ledger rows with no entry": lRows.filter((r) => !docs.has(`ledger/${rid}/${r.uid}`)).length,
  "entries with no ledger row": [...docs.keys()].filter((k) => k.startsWith(`ledger/${rid}/`) && !lRows.some((r) => k.endsWith(`/${r.uid}`))).length,
  "linked findings lost": 0,
  "sweeps with no item or no index row": filed.filter((f) => f.sweep && (!docs.has(`sweep/${rid}:${rv}/${f.fid}`) || !sRows.some((r) => r.fid === f.fid))).length,
  "sweep answers lost": answered.filter((a) => !get(`sweep/${rid}:${rv}/${a.fid}`)?.answers?.[String(a.pane)]).length,
  "room posts lost": 0,
  "room post numbers answered twice": dup(posts.map((p) => `${p.channel}#${p.n}`)),
  "role finding counts wrong": 0,
  "intents left": [...docs.keys()].filter((k) => k.startsWith(`intent/${rid}/`)).length,
  "locks left": [...docs.keys()].filter((k) => k.startsWith("lock/")).length,
  "digest rows wrong": 0,
};
for (const f of filed) {
  const rec = get(`findings/${rid}/${f.fid}`);
  const uid = rec?.ledger_uid;
  if (rec && !lRows.some((r) => r.uid === uid)) lost["findings whose ledger entry has no index row"]++;
  const owner = byId.get(f.lid);
  const e = owner ? get(`ledger/${rid}/${owner}`) : null;
  if (e && (e.role !== f.role || e.pane !== f.pane)) lost["findings whose id is now another's"]++;
}
for (const l of linked) {
  const uid = byId.get(l.lid);
  const e = uid ? get(`ledger/${rid}/${uid}`) : null;
  if (!e || e.role !== l.role || e.pane !== l.pane) lost["linked findings lost"]++;
}
const room = get(`room/${rid}`)?.counts ?? {};
for (const p of posts) {
  const key = p.channel === "general" ? "general" : (byId.get(p.channel) ?? p.channel);
  const doc = get(`room/${rid}:${key}`);
  // A channel keeps its newest posts; an older number was cut, not lost.
  const first = doc?.posts?.[0]?.n ?? Infinity;
  if (!doc || (p.n >= first && !doc.posts.some((x) => x.n === p.n)) || (Number(room[key]) || 0) < p.n) lost["room posts lost"]++;
}
const review = get(`reviews/${rid}:${rv}`);
for (const s of sessions) {
  const n = fRows.filter((r) => get(`findings/${rid}/${r.fid}`)?.role === s.role).length;
  const told = filed.filter((f) => f.role === s.role).length + linked.filter((l) => l.role === s.role).length;
  if (review.roles[s.role].findings !== told || n !== told) lost["role finding counts wrong"]++;
}
for (let b = 0; docs.has(`digest/${rid}:ledger:${b}`); b++) {
  for (const [uid, row] of Object.entries(get(`digest/${rid}:ledger:${b}`).rows)) if (row.status !== get(`ledger/${rid}/${uid}`)?.status) lost["digest rows wrong"]++;
}
const pct = (xs, p) => (xs.length ? Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]) : 0);
console.log(`${CALLS} calls at once, ${sessions.length + helpers.length} sessions (${unseated} not seated), ${secs.toFixed(1)} s`);
console.log(`answered as saved: ${filed.length} findings of ${sessions.length * PER} asked, ${linked.length} sweep hits, ${answered.length} sweep answers, ${posts.length} room posts; ${busy} busy answers retried`);
for (const [name, xs] of Object.entries({ ...times, "GET run": pollTimes })) console.log(`  ${name.padEnd(18)} n ${String(xs.length).padStart(5)}  p50 ${pct(xs, 0.5)} ms  p95 ${pct(xs, 0.95)} ms  max ${pct(xs, 1)} ms`);
for (const [e, n] of errors) console.log(`  error x${n} ${e}`);
let bad = unseated;
for (const [k, n] of Object.entries(lost)) {
  if (n) bad++;
  console.log(`${n ? "LOST" : "ok  "} ${k}: ${n}`);
}
if (filed.length < sessions.length * PER) bad++;
console.log(bad ? "FAILED" : "no losses");
fs.writeFileSync(path.join(path.dirname(process.argv[2] || "tmp-sb-scratch/info.json"), "verify-parallel.json"), JSON.stringify({ rid, rv }));
process.exit(bad ? 1 : 0);
