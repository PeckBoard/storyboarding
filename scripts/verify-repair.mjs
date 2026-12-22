// The repair of a run that parallel calls broke (docs/WRITER.md, Calls at
// Once), on the REAL host. Two scratch servers (scratch-peckboard.mjs):
//
//   1. one with a plugin from before 1.10.0; run verify-parallel.mjs on it: it
//      loses findings and leaves verify-parallel.json beside its info.json;
//   2. one with this plugin.
//
//   node peck-plugins/storyboarding/scripts/verify-repair.mjs <broken info.json> <fixed info.json>
//
// It copies the broken run's documents into the second scratch server's own
// database, runs sbr_repair_check and sbr_repair_findings as a chat session
// does, and compares what is stored with what the indexes show. Exit 1 when
// anything stored is still not shown, or an id is used twice.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const from = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const info = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const { rid, rv } = JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[2]), "verify-parallel.json"), "utf8"));
for (const i of [from, info]) if (!path.basename(i.data).startsWith("tmp-sb-data-")) throw new Error(`refusing: ${i.data} is not a scratch data dir`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbOf = (i) => fs.readdirSync(i.data).filter((f) => /\.(db|sqlite3?)$/.test(f)).map((f) => path.join(i.data, f))[0];

const src = new DatabaseSync(dbOf(from), { readOnly: true });
const rows = src.prepare("SELECT collection c, key k, data d, created_at a, updated_at u FROM plugin_data WHERE plugin_id='storyboarding'").all();
src.close();
const db = new DatabaseSync(dbOf(info));
db.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE");
const ins = db.prepare("INSERT OR REPLACE INTO plugin_data (plugin_id, collection, key, data, created_at, updated_at) VALUES ('storyboarding', ?, ?, ?, ?, ?)");
for (const r of rows) ins.run(r.c, r.k, r.d, r.a, r.u);
db.exec("COMMIT");
db.close();

function state() {
  const d = new DatabaseSync(dbOf(info), { readOnly: true });
  const docs = new Map(d.prepare("SELECT collection c, key k, data d FROM plugin_data WHERE plugin_id='storyboarding'").all().map((r) => [`${r.c}/${r.k}`, r.d]));
  d.close();
  const get = (k) => (docs.has(k) ? JSON.parse(docs.get(k)) : null);
  const idx = (base) => {
    const out = [];
    for (let n = 0; docs.has(`${base}:idx:${n}`); n++) out.push(...get(`${base}:idx:${n}`).rows);
    return out;
  };
  const ids = (p) => [...docs.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length));
  const l = idx(`ledger/${rid}`);
  const f = new Set(idx(`findings/${rid}:${rv}`).map((r) => r.fid));
  const s = new Set(idx(`sweep/${rid}:${rv}`).map((r) => r.fid));
  const byUid = new Map(l.map((r) => [r.uid, r.id]));
  const records = ids(`findings/${rid}/`);
  const review = get(`reviews/${rid}:${rv}`);
  const entries = ids(`ledger/${rid}/`);
  return {
    findings: records.length,
    entries: entries.length,
    lost: {
      "findings not shown": records.filter((x) => !f.has(x)).length,
      "entries not shown": entries.filter((x) => !byUid.has(x)).length,
      "sweeps not shown": ids(`sweep/${rid}:${rv}/`).filter((x) => !s.has(x)).length,
      "ids used twice": l.length - new Set(l.map((r) => r.id)).size,
      "entries whose id is not their row's": entries.filter((x) => byUid.has(x) && get(`ledger/${rid}/${x}`).id !== byUid.get(x)).length,
      "findings shown under another entry's id": records.filter((x) => {
        const r = get(`findings/${rid}/${x}`);
        const e = get(`ledger/${rid}/${r.ledger_uid}`);
        return !e || e.id !== r.ledger_id || e.role !== r.role || e.pane !== r.pane;
      }).length,
      "role counts wrong": Object.values(review.roles).filter((r) => r.findings !== records.filter((x) => get(`findings/${rid}/${x}`).role === r.role).length).length,
    },
  };
}

async function http(method, p, body, token = info.token) {
  const r = await fetch(info.base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, text: await r.text() };
}
const s = JSON.parse((await http("POST", "/api/sessions", { name: "repair-user", folder_id: info.folder_id, model: "mock:block" })).text);
const sid = s.id ?? s.session?.id;
await http("POST", `/api/sessions/${sid}/message`, { text: "wait" });
const cfg = path.join(info.data, "worker-mcp", `${sid}.json`);
for (let i = 0; i < 120 && !fs.existsSync(cfg); i++) await sleep(300);
await sleep(500);
const token = JSON.parse(fs.readFileSync(cfg, "utf8")).mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
const times = [];
async function tool(name, args) {
  const t0 = performance.now();
  const r = await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
  times.push([name, Math.round(performance.now() - t0)]);
  const j = JSON.parse(r.text);
  if (j.error) throw new Error(`${name}: ${j.error.message}`);
  const out = JSON.parse(j.result.content.map((c) => c.text ?? "").filter(Boolean)[0]);
  if (out.error) throw new Error(`${name}: ${out.error}`);
  return out;
}

const before = state();
console.log("before", JSON.stringify(before));
const check = await tool("sbr_repair_check", { run_id: rid });
console.log("check ", check.problems[0]?.text ?? "nothing");
const dry = await tool("sbr_repair_findings", { run_id: rid });
console.log("dry   ", JSON.stringify({ repairs: dry.repairs, by_action: dry.by_action, not_repairable: dry.not_repairable?.sweep_hits ?? 0 }));
let confirm = dry.confirm;
let last = null;
let steps = 0;
const total = {};
while (confirm) {
  last = await tool("sbr_repair_findings", { run_id: rid, dry_run: false, confirm });
  steps++;
  for (const [k, n] of Object.entries(last.by_action)) total[k] = (total[k] ?? 0) + n;
  confirm = last.confirm;
}
console.log("steps ", steps, JSON.stringify(total), "failed", JSON.stringify(last?.failed ?? []), "recounted", JSON.stringify(last?.recounted ?? []), "not repairable", last?.not_repairable?.sweep_hits ?? 0);
const after = state();
console.log("after ", JSON.stringify(after));
const again = await tool("sbr_repair_findings", { run_id: rid });
console.log("again ", again.nothing_to_do === true ? "nothing to do" : JSON.stringify(again).slice(0, 300));
const slow = times.filter(([n]) => n === "sbr_repair_findings").map(([, ms]) => ms);
console.log(`calls: check ${times[0][1]} ms, dry run ${slow[0]} ms, slowest step ${Math.max(...slow)} ms`);
const bad = Object.values(after.lost).some((n) => n > 0) || !again.nothing_to_do || after.entries < before.entries || after.findings < before.findings;
console.log(bad ? "FAILED" : "repaired");
process.exit(bad ? 1 : 0);
