// Live check of an autonomous run (1.10.0) against a scratch Peckboard from
// scratch-peckboard.mjs: a silent reviewer replaced, a dispute and a gone
// originator decided by the arbiter, a fix image accepted, the round cap, one
// last review and the closed run with its report. No owner action at all: the
// owner's token only reads (GET state ticks the run, as an open page does).
//
//   node peck-plugins/storyboarding/scripts/verify-autonomous.mjs <info.json>
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const infoPath = process.argv[2] || "tmp-sb-scratch/info.json";
const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
const API = "/api/plugin-ui/storyboarding";
let failures = 0;
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail && !cond ? ` :: ${String(detail).slice(0, 500)}` : ""}`);
  if (!cond) failures++;
};
const ev = (label, v) => console.log(`EVID ${label}: ${(typeof v === "string" ? v : JSON.stringify(v)).slice(0, 500)}`);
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
// A session's MCP token rotates when its turn restarts: always the newest.
let rpc = 0;
async function mcp(token, method, params) {
  const r = await fetch(info.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }),
  });
  const text = await r.text();
  return r.ok ? JSON.parse(text) : { httpStatus: r.status };
}
async function tokenOf(sid) {
  const file = path.join(info.data, "worker-mcp", `${sid}.json`);
  for (let i = 0; i < 80; i++) {
    if (fs.existsSync(file)) {
      const token = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
      if (!(await mcp(token, "tools/list", {})).httpStatus) return token;
    }
    if (i % 10 === 5) await apiRaw("POST", `/api/sessions/${sid}/message`, { text: "wait" });
    await sleep(500);
  }
  throw new Error(`no live MCP token for session ${sid}`);
}
async function tool(sid, name, a = {}) {
  const res = await mcp(await tokenOf(sid), "tools/call", { name, arguments: a });
  if (res.error) return { error: `rpc: ${res.error.message}` };
  const blocks = (res.result?.content ?? []).map((c) => c.text ?? "").filter(Boolean);
  for (const text of blocks) {
    try {
      return JSON.parse(text);
    } catch (_e) {}
  }
  return { error: blocks.join("") || "(empty result)" };
}
async function must(sid, name, a = {}) {
  const r = await tool(sid, name, a);
  if (r.error) throw new Error(`${name}: ${r.error}`);
  return r;
}
async function open(name) {
  const s = await api("POST", "/api/sessions", { name, folder_id: info.folder_id, model: "mock:block" });
  const sid = s.id ?? s.session?.id;
  await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  await tokenOf(sid);
  return sid;
}
/// A session the plugin made: on a model that holds its turn open.
async function hold(sid) {
  await api("PATCH", `/api/sessions/${sid}`, { model: "mock:block" });
  await apiRaw("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  await tokenOf(sid);
  return sid;
}
/// End a session's turn with nothing said.
async function turnEnd(sid) {
  await apiRaw("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  await sleep(400);
  await apiRaw("POST", `/api/sessions/${sid}/interrupt`, {});
  await sleep(1800);
}

const seen = new Set();
let rid = "";
async function run() {
  await api("GET", `${API}/state`);
  const r = await api("GET", `${API}/run?id=${rid}`);
  seen.add(r.run.status);
  return r;
}
async function until(what, cond, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const r = await run();
    if (cond(r)) return r;
    await sleep(700);
  }
  const r = await run();
  check(`waited for: ${what}`, false, JSON.stringify({ status: r.run.status, phase: r.run.phase, now: r.run.now, closing: r.run.closing, arbiter: r.autonomy.arbiter }));
  throw new Error(`gave up waiting for ${what}`);
}
const entry = (r, m) => r.ledger.find((e) => e.message.startsWith(m));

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

// ── The run ──
const boards = path.join(info.story, "boards", "auto");
fs.mkdirSync(boards, { recursive: true });
const src = fs.readFileSync(path.join(info.story, "boards", "ch4", "S4-01.png"));
const LABELS = Array.from({ length: 8 }, (_, i) => `A-${String(i + 1).padStart(2, "0")}`);
LABELS.forEach((l) => fs.writeFileSync(path.join(boards, `${l}.png`), Buffer.concat([src, Buffer.from(l)])));
const user = await open("sba-user");
const state = await api("GET", `${API}/state`);
const mock = state.models.find((m) => m.id.startsWith("mock:"))?.id ?? state.defaults.model;
const st = await must(user, "sbr_start", {
  folder_id: info.folder_id,
  title: "Verify autonomous 1.10.0",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/auto",
  model: mock,
  settings: { roles: ["character", "dialogue", "anatomy"], batchWindowSec: 5, roundCap: 1, arbiter_model: mock },
});
rid = st.run.id;
check("autonomous is the default", st.run.settings.autonomous === true);
const orc = await hold(st.run.session_id);
// The sessions the plugin makes must hold their turn open like ours. The
// catalog does not list mock:block, so it goes into the run document of the
// SCRATCH database (as verify-scale.mjs seeds it), the fix desk included.
if (!path.basename(info.data).startsWith("tmp-sb-data-")) throw new Error(`refusing: ${info.data} is not a scratch data dir`);
{
  const file = fs.readdirSync(info.data).filter((f) => /\.(db|sqlite3?)$/.test(f)).map((f) => path.join(info.data, f))[0];
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=10000");
  await withRunLock(db, rid, () => {
    const doc = JSON.parse(db.prepare("SELECT data FROM plugin_data WHERE plugin_id='storyboarding' AND collection='runs' AND key=?").get(rid).data);
    const B = "mock:block";
    doc.model = B;
    doc.settings = { ...doc.settings, models: Object.fromEntries(doc.settings.roles.map((x) => [x, B])), arbiter_model: B, fix_model: B };
    db.prepare("UPDATE plugin_data SET data=? WHERE plugin_id='storyboarding' AND collection='runs' AND key=?").run(JSON.stringify(doc), rid);
  });
  db.close();
}
await sleep(500);
check("setup: plugin-made sessions hold their turn", (await run()).run.model === "mock:block");
await must(orc, "sbr_set_panes", { panes: LABELS.map((label) => ({ label, image: `boards/auto/${label}.png` })) });
const full = (await must(orc, "sbr_phase", { phase: "review", note: "freeze" })).review.id;

async function part(sid, reviewId, role, findings = {}) {
  const brief = await must(sid, "sbr_brief", { review_id: reviewId, role });
  for (const p of brief.panes) {
    if (["clear", "finding", "n/a"].includes(p.status)) continue;
    const f = findings[p.pane];
    if (f) {
      const x = await must(sid, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, pane: p.pane, severity: "MAJOR", evidence: "verify", fix: `fix ${f.message}`, ...f });
      let owed = [...(x.sweep?.panes ?? [])];
      while (owed.length) {
        const a = await must(sid, "sbr_sweep", { review_id: reviewId, finding_id: x.sweep.finding_id, pane: owed.shift(), same: false });
        if (Array.isArray(a.sweep?.panes)) owed = [...a.sweep.panes];
      }
    }
    await must(sid, "sbr_pane_done", { pane: p.pane, result: f ? "finding" : "clear" });
  }
  await must(sid, "sbr_report", { review_id: reviewId, data: { headline: `${role} done` } });
  return brief;
}
const BOX = [0.1, 0.1, 0.3, 0.3];

// ── A silent reviewer is replaced ──
const ana1 = await open("sba-anatomy-silent");
await must(ana1, "sbr_brief", { review_id: full, role: "anatomy" });
await must(ana1, "sbr_pane_done", { pane: 0, result: "clear" });
const roleOf = (r, id, role) => r.reviews.find((x) => x.id === id).roles[role];
let r = await run();
for (let i = 0; i < 5 && !roleOf(r, full, "anatomy").replaced; i++) {
  await turnEnd(ana1);
  r = await run();
}
const ana2 = roleOf(r, full, "anatomy").session_id;
check("a silent reviewer is replaced by a session the plugin made", roleOf(r, full, "anatomy").replaced === 1 && ana2 !== ana1, JSON.stringify(roleOf(r, full, "anatomy")).slice(0, 300));
check("the replaced session can do no more", /fresh session took over|already being reviewed/.test((await tool(ana1, "sbr_pane_done", { pane: 1, result: "clear" })).error ?? ""));

const cha = await open("sba-character");
const dia = await open("sba-dialogue");
const bc = await part(cha, full, "character", { 2: { message: "Jacket is red", box: BOX } });
await part(dia, full, "dialogue", { 4: { message: "Line 3 has no pane" } });
await part(await hold(ana2), full, "anatomy", { 6: { message: "Six fingers", severity: "BLOCKER", box: BOX } });
check("a brief says the run is autonomous and never to use ask_user", /AUTONOMOUS/.test(bc.instructions) && /never use ask_user/.test(bc.instructions));
r = await until("round 1 done", (x) => x.reviews[0].status === "done");

// ── A dispute, and an originator that is gone ──
const jacket = entry(r, "Jacket").id;
const line = entry(r, "Line 3").id;
const fingers = entry(r, "Six fingers").id;
await apiRaw("DELETE", `/api/sessions/${dia}`);
const fr = await open("sba-findings");
await must(fr, "sbr_brief", { review_id: full, role: "findings_reviewer" });
await must(fr, "sbr_ledger_update", { ledger_id: fingers, status: "open", note: "Real." });
await must(fr, "sbr_ledger_update", { ledger_id: line, status: "resolved-by-evidence", note: "The line is on pane 5." });
const pr = (await must(fr, "sbr_ledger_update", { ledger_id: jacket, status: "resolved-by-evidence", note: "The sheet shows red." })).entry.pending_resolution.id;
await must(cha, "sbr_room_post", { channel: jacket, kind: "disagree", proposal: pr, text: "The sheet for chapter 4 is blue." });
for (let i = 0; i < 4 && entry(await run(), "Jacket").status !== "needs-decision"; i++) {
  await turnEnd(cha);
  await turnEnd(fr);
}
r = await until("both cases with the arbiter", (x) => entry(x, "Jacket").status === "needs-decision" && entry(x, "Line 3").status === "needs-decision" && x.autonomy.arbiter.session_id);
let arb = r.autonomy.arbiter.session_id;
const mine = await api("GET", `/api/sessions/${arb}`);
check("the arbiter is a fresh session of the plugin's", ![user, orc, ana1, ana2, cha, dia, fr].includes(arb) && /Storyboard arbiter/.test(JSON.stringify(mine)), JSON.stringify(mine).slice(0, 200));
await hold(arb);

for (const [who, sid] of [["orchestrator", orc], ["findings reviewer", fr], ["character reviewer", cha], ["unrelated session", user]]) {
  check(`the ${who} is refused the arbiter's tools`, /arbiter/.test((await tool(sid, "sbr_arbiter_next")).error ?? "") && /arbiter/.test((await tool(sid, "sbr_arbiter_decide", { case_id: "x", decision: "fixed", reason: "Because I say so, really.", evidence: "x" })).error ?? ""));
}
check("the arbiter cannot take part in the room", /takes no part/.test((await tool(arb, "sbr_room_post", { channel: jacket, kind: "note", text: "hello there" })).error ?? ""));

const WHY = "The pane shows it plainly when held against the sheet.";
async function decide(rule) {
  const done = [];
  for (let i = 0; i < 20; i++) {
    const n = await must(arb, "sbr_arbiter_next");
    if (!n.case) break;
    const c = n.case;
    for (const l of c.look_at) await must(arb, "sbr_pane_image", { pane: l.pane });
    if (c.fix_image) await must(arb, "sbr_pane_image", { pane: c.fix_image.pane, fix: c.fix_image.ticket });
    if (n.same_view?.length) check("cases of one view come together", n.same_view.every((x) => x.case_id && x.evidence));
    const bad = await tool(arb, "sbr_arbiter_decide", { case_id: c.case_id, evidence: "ev_0", reason: WHY, ...rule(c) });
    if (!done.length) check("a decision on other evidence is refused and the case is offered again", /changed since/.test(bad.error ?? ""), JSON.stringify(bad));
    const again = (await must(arb, "sbr_arbiter_next")).case;
    for (const l of again.look_at) await must(arb, "sbr_pane_image", { pane: l.pane });
    if (again.fix_image) await must(arb, "sbr_pane_image", { pane: again.fix_image.pane, fix: again.fix_image.ticket });
    await must(arb, "sbr_arbiter_decide", { case_id: again.case_id, evidence: again.evidence, reason: WHY, ...rule(again) });
    done.push(again.kind);
  }
  return done;
}
const kinds = await decide((c) => (c.findings[0].ledger_id === jacket ? { decision: "open", must_change: "Paint the jacket blue." } : { decision: "resolved-by-evidence" }));
check("the arbiter decided both cases", kinds.length === 2, kinds.join());
r = await run();
const settled = (await api("GET", `${API}/room?id=${rid}&channel=${line}`)).header.settled;
check("a settled finding names the arbiter, its reason and the evidence", settled?.kind === "arbiter" && settled.by_session === arb && settled.rationale === WHY && !!settled.evidence.pane_sha, JSON.stringify(settled));
check("the ruling reopened the disputed one, severity untouched", entry(r, "Jacket").status === "open" && entry(r, "Jacket").severity === "MAJOR");
await turnEnd(arb);

// ── The fix desk, and the arbiter on its images ──
{
  r = await until("the fix desk", (x) => x.fix_desk.rounds.some((k) => k.session_id));
  const round = () => r.fix_desk.rounds[0];
  check("the desk asks for what the arbiter ruled", JSON.stringify(round().tickets).includes("Paint the jacket blue."));
  for (let i = 0; i < 6 && round().status === "working"; i++) {
    const desk = await hold(round().session_id);
    const t = round().tickets.find((k) => k.id === round().current);
    const p = `.storyboards/${rid}/fixes/${t.id}.png`;
    fs.mkdirSync(path.join(info.story, path.dirname(p)), { recursive: true });
    fs.writeFileSync(path.join(info.story, p), Buffer.concat([src, Buffer.from(`fixed ${t.id}`)]));
    await must(desk, "sbr_fix_proposed", { ticket_id: t.id, path: p });
    await turnEnd(desk);
    r = await run();
  }
  r = await until("the images with the arbiter", (x) => x.autonomy.arbiter.waiting_by_kind.fix_image === 2 && x.autonomy.arbiter.status === "working");
  arb = r.autonomy.arbiter.session_id;
  await hold(arb);
  const images = await decide(() => ({ decision: "accept" }));
  check("the arbiter accepted both images after looking at before and after", images.join() === "fix_image,fix_image", images.join());
  r = await run();
  check("both are one change with one review", r.changes.length === 1 && r.reviews.filter((x) => x.kind === "change").length === 1 && r.run.sb_rev === 3, JSON.stringify({ c: r.changes.length, sb: r.run.sb_rev }));
  await turnEnd(arb);

  // ── The change review still finds a blocker: the round cap ──
  await sleep(5500);
  r = await until("the change review", (x) => x.reviews.some((k) => k.kind === "change" && k.status === "running"));
  const cr = r.reviews.find((x) => x.kind === "change").id;
  for (const role of ["character", "dialogue", "anatomy"]) await part(await open(`sba-${role}-c1`), cr, role, role === "anatomy" ? { 6: { message: "Thumb is missing now", severity: "BLOCKER" } } : {});
  r = await until("closing at the round cap", (x) => /round cap 1/.test(x.autonomy.closing?.reason ?? ""));
  check("the round cap does not pause the run", r.run.status === "reviewing", r.run.status);
  const fr2 = await open("sba-findings-c1");
  const batch = await must(fr2, "sbr_brief", { review_id: cr, role: "findings_reviewer" });
  check("the capped review's findings are triaged first, as a bounded batch", batch.batch?.entries === batch.ledger.length && batch.batch.waiting === 0, JSON.stringify(batch.batch));
  for (const e of batch.ledger) await must(fr2, "sbr_ledger_update", { ledger_id: e.ledger_id, status: "open", note: "Real." });
  await turnEnd(fr2);
}

// ── One last review, then the close ──
r = await until("the last review", (x) => x.reviews.some((k) => k.kind === "final"));
const last = r.reviews.find((x) => x.kind === "final").id;
for (const role of ["character", "dialogue", "anatomy"]) await part(await open(`sba-${role}-f`), last, role, role === "character" ? { 1: { message: "Belt flipped" } } : {});
for (let i = 0; i < 8; i++) {
  r = await run();
  if (r.run.status === "closed") break;
  await sleep(700);
}
check("the run closed with open findings, by itself", r.run.status === "closed" && r.run.outcome === "closed_with_open_findings", JSON.stringify({ s: r.run.status, o: r.run.outcome, n: r.run.now }));
const rep = r.autonomy.report;
ev("report", { unsettled: rep?.unsettled, counts: rep?.counts, decisions: rep?.decisions, revisions: rep?.revisions, reviews: rep?.reviews?.length });
const rows = (await api("GET", `${API}/run?id=${rid}&part=report&from=0`)).rows;
check("the report lists every unsettled finding with why it is open", rows.length === rep.unsettled && rows.every((x) => x.why_open && x.severity && x.role) && rows.some((x) => x.message === "Belt flipped" && /last review/.test(x.why_open)), JSON.stringify(rows));
const dec = (await api("GET", `${API}/run?id=${rid}&part=decisions&from=0`)).decisions;
check("and the arbiter's decisions", dec.length === rep.decisions.total && dec.length >= 2 && dec.every((d) => d.reason && d.by_session), dec.length);
check("the run was never paused", ![...seen].includes("needs-owner"), [...seen].join());

// ── Nobody was asked anything ──
const tiles = await api("GET", `${API}/sessions?id=${rid}`);
const sids = [...new Set([...tiles.tiles, ...tiles.earlier].map((t) => t.session_id))];
let questions = 0;
let bad = [];
for (const sid of sids) {
  const { status, text } = await apiRaw("GET", `/api/sessions/${sid}/events`);
  if (status >= 300) continue;
  if (/"kind":"question"/.test(text)) questions++;
  for (const m of text.matchAll(/ask_user/g)) if (!/never use $/.test(text.slice(0, m.index))) bad.push(text.slice(Math.max(0, m.index - 80), m.index + 40));
}
check(`no question in any of the run's ${sids.length} sessions`, questions === 0, questions);
check("ask_user is named only where it is forbidden", bad.length === 0, bad.slice(0, 2).join(" | "));
check("the arbiter has a tile", tiles.tiles.some((t) => t.role === "arbiter" && /^Decided \d+/.test(t.progress)), JSON.stringify(tiles.tiles.map((t) => t.role)));
fs.writeFileSync(path.join(path.dirname(infoPath), "verify-autonomous.json"), JSON.stringify({ rid }));
console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
