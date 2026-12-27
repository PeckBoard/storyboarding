// Focused live check of the run room / originator-agreement gate (1.6.0)
// against a scratch Peckboard from scratch-peckboard.mjs (review mode).
//   node peck-plugins/storyboarding/scripts/verify-room.mjs <info.json>
// Prints PASS/FAIL lines plus EVID lines with the decisive evidence, and
// writes the run id to <dir of info.json>/verify-room.json for the browser pass.
import fs from "node:fs";
import path from "node:path";

const infoPath = process.argv[2] || "tmp-sb-scratch/info.json";
const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
const API = "/api/plugin-ui/storyboarding";
let failures = 0;
function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${String(detail).slice(0, 500)}` : ""}`);
  if (!cond) failures++;
}
const ev = (label, v) => console.log(`EVID ${label}: ${(typeof v === "string" ? v : JSON.stringify(v)).slice(0, 700)}`);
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
const sidOfToken = new Map();
const replacedBy = new Map();
const liveToken = (t) => {
  for (let i = 0; i < 8 && replacedBy.has(t); i++) t = replacedBy.get(t);
  return t;
};
async function mcpRaw(token, method, params, noRetry = false) {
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
    return mcpRaw(fresh, method, params, true);
  }
  if (!r.ok) throw new Error(`/mcp ${method} ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}
async function tool(token, name, a = {}) {
  const res = await mcpRaw(token, "tools/call", { name, arguments: a });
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
        await mcpRaw(token, "tools/list", {}, true);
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
const run = async () => api("GET", `${API}/run?id=${rid}`);
// GET run's ledger rows are short; the texts come with the finding's channel.
const entryOf = async (lid) => {
  const row = (await run()).ledger.find((e) => e.id === lid);
  const { header } = await channel(lid);
  return { ...row, pending_resolution: header.pending_resolution, settled: header.settled };
};
const channel = async (lid) => api("GET", `${API}/room?id=${rid}&channel=${lid}`);

// ── Fixture: ten panes ──
const boards = path.join(info.story, "boards", "v10");
fs.mkdirSync(boards, { recursive: true });
const src = fs.readFileSync(path.join(info.story, "boards", "ch4", "S4-01.png"));
const LABELS = Array.from({ length: 10 }, (_, i) => `P-${String(i + 1).padStart(2, "0")}`);
for (const l of LABELS) fs.writeFileSync(path.join(boards, `${l}.png`), src);

const user = await openSession("sbv-user");
const state = await api("GET", `${API}/state`);
const model = state.models.find((m) => m.id.startsWith("mock:"))?.id ?? state.defaults.model;
const ROLES = ["character", "dialogue", "anatomy"];
const st = await tool(user.token, "sbr_start", {
  folder_id: info.folder_id,
  title: "Verify room 1.6.0",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/v10",
  model,
  // This drives the OWNER's flow; an autonomous run is verify-autonomous.mjs.
  settings: { roles: ROLES, batchWindowSec: 5, roundCap: 6, autonomous: false },
});
const rid = st.run.id;
const orcSid = st.run.session_id;
await api("PATCH", `/api/sessions/${orcSid}`, { model: "mock:block" });
await api("POST", `/api/sessions/${orcSid}/message`, { text: "wait" });
const orc = await tokenOf(orcSid);
console.log("run", rid, "orchestrator", orcSid);
fs.writeFileSync(path.join(path.dirname(infoPath), "verify-room.json"), JSON.stringify({ rid }));

const sp = await tool(orc, "sbr_set_panes", { panes: LABELS.map((label) => ({ label, image: `boards/v10/${label}.png` })) });
check("setup: ten panes", sp.pane_count === 10, JSON.stringify(sp).slice(0, 200));
const ph = await tool(orc, "sbr_phase", { phase: "review", note: "freeze r1" });
const fullId = ph.review.id;

async function answerSweep(token, reviewId, f) {
  const fid = f?.sweep?.finding_id;
  let owed = [...(f?.sweep?.panes ?? [])];
  for (let guard = 0; guard < 12 && owed.length; guard++) {
    const pane = owed.shift();
    const x = await tool(token, "sbr_sweep", { review_id: reviewId, finding_id: fid, pane, same: false });
    if (x.error && !/already answered/.test(x.error)) throw new Error(`sweep: ${x.error}`);
    if (Array.isArray(x.sweep?.panes)) owed = [...x.sweep.panes];
  }
}
async function review(reviewId, role, name, findings = {}, opts = {}) {
  const s = await openSession(name);
  const brief = await tool(s.token, "sbr_brief", { review_id: reviewId, role });
  if (brief.error) throw new Error(`${role} brief: ${brief.error}`);
  for (const pane of brief.review.scope) {
    await tool(s.token, "sbr_pane_start", { pane });
    let res = "clear";
    if (findings[pane]) {
      const f = await tool(s.token, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, pane, severity: findings[pane].severity, message: findings[pane].message, evidence: "verify", fix: "fix it" });
      if (f.error) throw new Error(`${role} finding: ${f.error}`);
      await answerSweep(s.token, reviewId, f);
      res = "finding";
    }
    if (opts.skipDone?.includes(pane)) continue;
    await tool(s.token, "sbr_pane_done", { pane, result: res });
  }
  if (!opts.noReport) {
    const rep = await tool(s.token, "sbr_report", { review_id: reviewId, data: { headline: `${role} done` } });
    if (rep.error) throw new Error(`${role} report: ${rep.error}`);
  }
  return { ...s, brief };
}

const MSG9 = "Mara's jacket is red here but blue on her character sheet";
const C = await review(fullId, "character", "sbv-character-r1", { 9: { severity: "MAJOR", message: MSG9 } });
const D = await review(fullId, "dialogue", "sbv-dialogue-r1", { 8: { severity: "MAJOR", message: "Line 3 has no balloon" } });
const A = await review(fullId, "anatomy", "sbv-anatomy-r1", { 5: { severity: "MAJOR", message: "Ilo's left hand has six fingers" } });
let r = await run();
ev("ledger after round 1", r.ledger.map((e) => [e.id, e.role, e.pane, e.status]));
const L = (role) => r.ledger.find((e) => e.role === role).id;
const F = L("character");
const FD = L("dialogue");
const FA = L("anatomy");
console.log("mapping: character finding", F, "=> report as SB-F010");

// ── 1. originator ──
let e = r.ledger.find((x) => x.id === F);
ev("1 originator", e.originator);
check("1 ledger entry records originator role+session+review", e.status === "open" && e.originator?.role === "character" && e.originator?.session_id === C.sid && e.originator?.review_id === fullId);

// ── 2. findings reviewer proposes resolved-by-evidence ──
const FR = await openSession("sbv-findings");
const prop1 = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: F, status: "resolved-by-evidence", note: "The jacket on pane 9 matches the sheet under the scene lighting" });
ev("2 ledger_update", prop1);
check("2 entry stays open with a pending resolution", prop1.entry?.status === "open" && prop1.entry?.pending_resolution?.status === "resolved-by-evidence" && prop1.applied === false);
const pr1 = prop1.entry?.pending_resolution?.id;
await sleep(1500);
const evs = await api("GET", `/api/sessions/${C.sid}/events`);
const held = await apiRaw("GET", `/api/sessions/${C.sid}/held`);
const evText = JSON.stringify(evs) + held.text;
const hit = evText.indexOf(`you filed ${F}`);
ev("2 originator message", hit >= 0 ? evText.slice(hit, hit + 220) : "(not found)");
check("2 originator session received the proposal message", hit >= 0 && evText.includes(pr1));
e = await entryOf(F);
check("2 pending marked notified", e.pending_resolution?.notified === true, JSON.stringify(e.pending_resolution));

// ── 3. disagree ──
const dis0 = await tool(C.token, "sbr_room_post", { run_id: rid, channel: F, kind: "disagree", proposal: pr1 });
ev("3 disagree without text", dis0);
check("3 disagree without text refused", !!dis0.error);
const dis1 = await tool(C.token, "sbr_room_post", { run_id: rid, channel: F, kind: "disagree", proposal: pr1, text: "no" });
check("3 disagree with a too-short text refused", /counterargument/.test(dis1.error ?? ""), dis1.error);
const dis2 = await tool(C.token, "sbr_room_post", { run_id: rid, channel: F, kind: "disagree", proposal: pr1, text: "The lighting is neutral daylight on pane 9; the jacket is plainly red, the sheet says blue", evidence: "pane 9, refs/mara.png" });
ev("3 disagree with counter", dis2);
check("3 disagree with counter accepted, entry open, disputed", typeof dis2.post === "number" && dis2.status === "open" && dis2.disputed === true);
let ch = await channel(F);
check("3 history shows the disagreement", ch.posts.some((p) => p.kind === "disagree" && p.author_session === C.sid));

// ── 4. orchestrator ──
const on = await tool(orc, "sbr_room_post", { run_id: rid, channel: F, kind: "note", text: "Character and findings reviewer: can you settle on the evidence?", mentions: ["findings_reviewer"] });
ev("4 orchestrator note", on);
// The findings reviewer was just sent the dispute and has not ended that
// turn: the question waits for its end instead of waking it twice.
check("4 orchestrator mediation note accepted, no second wake on top of the dispute", typeof on.post === "number" && (on.woken ?? []).length === 0);
for (const k of ["proposal", "agree", "disagree"]) {
  const x = await tool(orc, "sbr_room_post", { run_id: rid, channel: F, kind: k, proposal: k === "proposal" ? { status: "fixed" } : pr1, text: "orchestrator trying to decide this one" });
  check(`4 orchestrator ${k} refused`, /orchestrator/.test(x.error ?? ""), x.error);
}
const orcLedger = await tool(orc, "sbr_ledger_update", { run_id: rid, ledger_id: F, status: "fixed" });
check("4 orchestrator sbr_ledger_update refused", /orchestrator cannot change the ledger/.test(orcLedger.error ?? ""), orcLedger.error);

// ── 5. new proposal; non-originators cannot agree ──
const prop2 = await tool(FR.token, "sbr_room_post", { run_id: rid, channel: F, kind: "proposal", proposal: { status: "fixed" }, text: "The redraw request will cover this; propose fixed" });
ev("5 new proposal", prop2);
const pr2 = prop2.pending_resolution?.id;
check("5 new proposal pending, replaces PR-1", !!pr2 && pr2 !== pr1 && prop2.applied === false && prop2.status === "open");
const ENV = await openSession("sbv-env");
const envGet = await tool(ENV.token, "sbr_env_get", { run_id: rid });
ev("5 env builder registered as", envGet.role ?? envGet.error);
for (const [who, tok] of [["dialogue reviewer", D.token], ["anatomy reviewer", A.token], ["findings reviewer", FR.token], ["environment builder", ENV.token], ["unrelated session", user.token]]) {
  const x = await tool(tok, "sbr_room_post", { run_id: rid, channel: F, kind: "agree", proposal: pr2, text: "agree on its behalf" });
  check(`5 ${who} agree refused`, !!x.error && !x.applied, x.error);
}
e = await entryOf(F);
check("5 still open with PR-2 pending", e.status === "open" && e.pending_resolution?.id === pr2);
// Owner page route with a SESSION's MCP token
const viaSession = await apiRaw("POST", `${API}/room/decide`, { id: rid, ledger_id: F, status: "fixed", note: "session forging owner" }, liveToken(FR.token));
ev("bypass: room/decide with session MCP token", `${viaSession.status} ${viaSession.text.slice(0, 160)}`);
check("bypass: a session MCP token cannot call the owner room/decide route", viaSession.status === 401 || viaSession.status === 403);
const waiveViaSession = await apiRaw("POST", `${API}/waive`, { id: rid, ledger_id: F, note: "x" }, liveToken(FR.token));
check("bypass: a session MCP token cannot call the waive route", waiveViaSession.status === 401 || waiveViaSession.status === 403, `${waiveViaSession.status}`);

// ── 6. silence → nudge → needs-decision ──
let nudgedSeen = false;
for (let i = 0; i < 5; i++) {
  await apiRaw("POST", `/api/sessions/${C.sid}/interrupt`, {});
  await sleep(2500);
  e = await entryOf(F);
  ev(`6 after interrupt ${i + 1}`, { status: e.status, nudges: e.pending_resolution?.nudges, escalated: e.pending_resolution?.escalated });
  if ((e.pending_resolution?.nudges ?? 0) >= 1) nudgedSeen = true;
  if (e.status === "needs-decision") break;
}
ch = await channel(F);
check("6 originator nudged", nudgedSeen || ch.posts.some((p) => /nudged it/.test(p.text)));
check("6 escalated to needs-decision, never resolved", e.status === "needs-decision" && !!e.pending_resolution?.escalated && !e.settled, JSON.stringify({ s: e.status, p: e.pending_resolution }));
// unreachable originator: delete the anatomy reviewer's session
const del = await apiRaw("DELETE", `/api/sessions/${A.sid}`);
ev("6 delete anatomy session", del.status);
const propA = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: FA, status: "resolved-by-evidence", note: "Five fingers when zoomed" });
ev("6 proposal to deleted originator", propA.entry ?? propA);
const eA = await entryOf(FA);
check("6 deleted originator: escalates to needs-decision, not resolved", eA.status === "needs-decision" && !eA.settled, JSON.stringify({ s: eA.status, p: eA.pending_resolution }));

// ── 7. explicit consent ──
const prop3 = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: F, status: "resolved-by-evidence", note: "Sheet v2 (refs/mara.png) changed the jacket to red; pane 9 is right" });
const pr3 = prop3.entry?.pending_resolution?.id;
check("7 fresh pending proposal on the needs-decision entry", !!pr3 && prop3.entry?.status === "needs-decision", JSON.stringify(prop3).slice(0, 300));
const RAT = "Agreed: sheet v2 shows the red jacket, so pane 9 is right";
const ag = await tool(C.token, "sbr_room_post", { run_id: rid, channel: F, kind: "agree", proposal: pr3, text: RAT });
ev("7 originator agree", ag);
e = await entryOf(F);
ev("7 ledger settled", e.settled);
check("7 originator agree resolves; rationale + evidence fingerprint retained", ag.applied === true && e.status === "resolved-by-evidence" && e.settled?.kind === "agree" && e.settled?.rationale === RAT && e.settled?.by_session === C.sid && !!e.settled?.evidence?.pane_sha);
ch = await channel(F);
check("7 room history shows agreement", ch.posts.some((p) => p.kind === "agree" && p.proposal_id === pr3));
// change review over panes 8,9 (no image change → unchanged evidence)
const ch1 = await tool(orc, "sbr_submit_change", { summary: "Recoloured nothing; re-check 9", panes: [9] });
ev("7 change", ch1.review && { id: ch1.review.id, scope: ch1.review.scope, status: ch1.review.status });
const chId = ch1.review.id;
await sleep(6500);
await api("GET", `${API}/state`);
// later character reviewer
const C2 = await openSession("sbv-character-r2");
const b2 = await tool(C2.token, "sbr_brief", { review_id: chId, role: "character" });
check("7 change-review character brief", !b2.error, b2.error);
for (const pane of b2.review.scope) {
  await tool(C2.token, "sbr_pane_start", { pane });
  if (pane !== 9) await tool(C2.token, "sbr_pane_done", { pane, result: "clear" });
}
const refile0 = await tool(C2.token, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, pane: 9, severity: "MAJOR", message: MSG9, evidence: "pane 9" });
ev("7 re-file without counter", refile0);
check("7 re-file on unchanged evidence refused without a counter", /settled .* on this same evidence|To raise it again/.test(refile0.error ?? ""));
const rep2 = await tool(C2.token, "sbr_report", { review_id: chId, data: { headline: "character partial" } });
ev("7 C2 report", rep2.status ?? rep2.error);
const b3 = await tool(C2.token, "sbr_brief", { review_id: chId, role: "character" });
const briefTxt = JSON.stringify(b3);
ev("7 later brief rationale", briefTxt.includes(RAT) ? briefTxt.slice(briefTxt.indexOf(RAT) - 200, briefTxt.indexOf(RAT) + 80) : briefTxt.slice(0, 400));
check("7 later reviewer's brief shows the retained rationale", briefTxt.includes(RAT));
const ctr = await tool(C2.token, "sbr_room_post", { run_id: rid, channel: F, kind: "counter", text: "Sheet v2 is for chapter 5; chapter 4 still uses v1 (blue)", evidence: "manuscript ch4" });
check("7 counter accepted", typeof ctr.post === "number", JSON.stringify(ctr).slice(0, 200));
const refile1 = await tool(C2.token, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, pane: 9, severity: "MAJOR", message: MSG9, evidence: "pane 9" });
ev("7 re-file after counter", refile1);
check("7 re-file allowed after counter", refile1.finding?.ledger_id === F);
await answerSweep(C2.token, chId, refile1);
await tool(C2.token, "sbr_pane_done", { pane: 9, result: "finding" });
e = await entryOf(F);
check("originator not reassigned by a later same-role reviewer", e.originator?.session_id === C.sid, JSON.stringify(e.originator));
// a NEW character session cannot agree for the originator
const prop4 = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: F, status: "resolved-by-evidence", note: "again" });
const pr4 = prop4.entry?.pending_resolution?.id;
const c2agree = await tool(C2.token, "sbr_room_post", { run_id: rid, channel: F, kind: "agree", proposal: pr4, text: "agree as the character role" });
ev("audit: new same-role session agree", c2agree);
check("audit: a new character session cannot agree on the originator's behalf", !!c2agree.error && /only the session that filed/.test(c2agree.error));
await tool(C2.token, "sbr_report", { review_id: chId, data: { headline: "character done" } });

// ── 8. change review that no longer finds FD ──
const D2 = await review(chId, "dialogue", "sbv-dialogue-r2");
const A2 = await review(chId, "anatomy", "sbv-anatomy-r2");
r = await run();
const chRev = r.reviews.find((x) => x.id === chId);
const eD = r.ledger.find((x) => x.id === FD);
ev("8 change review", { status: chRev.status, tally: chRev.tally });
ev("8 entry not found again", { status: eD.status, pending: eD.pending_resolution });
check("8 change review: entry not found again is only pending fixed, not fixed", chRev.status === "done" && eD.status === "open" && eD.pending_resolution?.status === "fixed" && eD.pending_resolution?.proposer?.role === "change_review");

// ── 9. closing blocked while pending ──
await api("POST", `${API}/room/decide`, { id: rid, ledger_id: F, status: "fixed", note: "Owner: jacket recoloured" });
await api("POST", `${API}/room/decide`, { id: rid, ledger_id: FA, status: "fixed", note: "Owner: hand fixed" });
await api("GET", `${API}/state`);
r = await run();
ev("9 ledger", r.ledger.map((x) => [x.id, x.status, x.pending_resolution?.id ?? null]));
check("9 final review does not start while an entry is pending", !r.reviews.some((x) => x.kind === "final") && r.run.status !== "closed", JSON.stringify({ reviews: r.reviews.map((x) => [x.kind, x.status]), status: r.run.status }));
const ownerEntry = r.ledger.find((x) => x.id === F);
check("owner decide sets final status with settled.kind owner", ownerEntry.status === "fixed" && ownerEntry.settled?.kind === "owner");
const pd = eD.pending_resolution.id;
const dAgree = await tool(D.token, "sbr_room_post", { run_id: rid, channel: FD, kind: "agree", proposal: pd, text: "Balloon is there now" });
check("9 originator agree on the change-review proposal applies it", dAgree.applied === true && dAgree.status === "fixed", JSON.stringify(dAgree).slice(0, 200));
await api("GET", `${API}/state`);
r = await run();
check("9 once nothing is pending the final review starts", r.reviews.some((x) => x.kind === "final"), JSON.stringify(r.reviews.map((x) => [x.kind, x.status])));

// ── Browser staging: in the final review, one entry left pending and one escalated ──
const fin = r.reviews.find((x) => x.kind === "final");
async function fileIn(reviewId, role, name, pane, message) {
  const s = await openSession(name);
  await tool(s.token, "sbr_brief", { review_id: reviewId, role });
  await tool(s.token, "sbr_pane_start", { pane });
  const f = await tool(s.token, "sbr_finding", { example: { kind: "picture", note: "as there", pane: 0, box: [0, 0, 1, 1] }, pane, severity: "MAJOR", message, evidence: "verify", fix: "fix it" });
  await answerSweep(s.token, reviewId, f);
  return { ...s, lid: f.finding?.ledger_id };
}
const C3 = await fileIn(fin.id, "character", "sbv-character-final", 2, "Ilo's badge is missing on pane 3");
const pend = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: C3.lid, status: "resolved-by-evidence", note: "The badge is under the jacket flap, see the sheet" });
const A3 = await fileIn(fin.id, "anatomy", "sbv-anatomy-final", 4, "Mara's elbow bends backwards on pane 5");
await apiRaw("DELETE", `/api/sessions/${A3.sid}`);
const esc = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: A3.lid, status: "resolved-by-evidence", note: "Foreshortening, not a backwards bend" });
ev("ui staging", { pending: [C3.lid, pend.entry?.pending_resolution?.id, pend.entry?.status], escalated: [A3.lid, esc.entry?.status, esc.entry?.pending_resolution?.escalated] });

// ── 10. dispute escalation (1.6.1): a disputed proposal that nobody answers goes to the owner ──
// The final review's character role is held by C3 above, so the dispute is filed by its dialogue reviewer.
const C4 = await fileIn(fin.id, "dialogue", "sbv-dialogue-dispute", 6, "Line 12 is spoken by Ilo but the balloon points at Mara on pane 7");
// The room opens to a reviewer only after its first report (independence rule), so report before disputing.
await tool(C4.token, "sbr_pane_done", { pane: 6, result: "finding" });
await tool(C4.token, "sbr_report", { review_id: fin.id, data: { headline: "dialogue done" } });
const propD = await tool(FR.token, "sbr_ledger_update", { run_id: rid, ledger_id: C4.lid, status: "resolved-by-evidence", note: "The scarf is tucked into the jacket on pane 7" });
const prD = propD.entry?.pending_resolution?.id;
check("10 proposer label is the role's display name", propD.entry?.pending_resolution?.proposer?.via === "the findings reviewer", JSON.stringify(propD.entry?.pending_resolution?.proposer));
const COUNTER4 = "The jacket collar is open on pane 7 and there is no scarf inside it";
const disD = await tool(C4.token, "sbr_room_post", { run_id: rid, channel: C4.lid, kind: "disagree", proposal: prD, text: COUNTER4 });
check("10 the originator's disagree disputes the proposal, entry still open", disD.disputed === true && disD.status === "open" && !disD.escalated, JSON.stringify(disD).slice(0, 300));
let eDisp = await entryOf(C4.lid);
for (let i = 0; i < 6 && eDisp.status !== "needs-decision"; i++) {
  // Turn ends of the originator and the proposer that leave the dispute unchanged.
  await apiRaw("POST", `/api/sessions/${C4.sid}/interrupt`, {});
  await apiRaw("POST", `/api/sessions/${FR.sid}/interrupt`, {});
  await sleep(2500);
  eDisp = await entryOf(C4.lid);
  ev(`10 after interrupt ${i + 1}`, { status: eDisp.status, ends: eDisp.pending_resolution?.dispute_ends, escalated: eDisp.pending_resolution?.escalated });
  if (eDisp.status === "needs-decision") break;
  await api("POST", `/api/sessions/${C4.sid}/message`, { text: "wait" });
  await api("POST", `/api/sessions/${FR.sid}/message`, { text: "wait" });
  await sleep(1000);
}
check(
  "10 silent dispute escalates to needs-decision with the counter, never resolved",
  eDisp.status === "needs-decision" && eDisp.pending_resolution?.escalated === `${prD} disputed: ${COUNTER4}` && !eDisp.settled,
  JSON.stringify({ s: eDisp.status, p: eDisp.pending_resolution }),
);
fs.writeFileSync(path.join(path.dirname(infoPath), "verify-room.json"), JSON.stringify({ rid, F, FD, FA, pending: C3.lid, escalated: A3.lid, disputed: C4.lid }));
console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
