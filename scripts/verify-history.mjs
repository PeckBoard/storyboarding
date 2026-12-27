// Example pictures, the pane history and the storyboard guide on the REAL host
// (docs/WRITER.md), with mock sessions only. Start scratch-peckboard.mjs, then:
//
//   node peck-plugins/storyboarding/scripts/verify-history.mjs [info.json]
//
// Exit 1 when a step fails.
import fs from "node:fs";
import path from "node:path";

const info = JSON.parse(fs.readFileSync(process.argv[2] || "tmp-sb-scratch/info.json", "utf8"));
if (!path.basename(info.data).startsWith("tmp-sb-data-")) throw new Error(`refusing: ${info.data} is not a scratch data dir`);
const API = "/api/plugin-ui/storyboarding";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (what, ok, more = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${more ? `: ${more}` : ""}`);
};

async function http(method, p, body, token = info.token) {
  const t = performance.now();
  const r = await fetch(info.base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, ms: Math.round(performance.now() - t) };
}
async function api(method, p, body) {
  const r = await http(method, p, body);
  if (r.status >= 300) throw new Error(`${method} ${p} ${r.status}: ${r.text.slice(0, 300)}`);
  return r.text ? JSON.parse(r.text) : null;
}
async function tool(token, name, args) {
  for (let i = 0; i < 20; i++) {
    const r = await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
    const j = JSON.parse(r.text);
    const parts = j.result?.content ?? [];
    const text = parts.map((c) => c.text ?? "").filter(Boolean)[0];
    const out = j.error ? { error: j.error.message } : JSON.parse(text);
    if (out?.busy) continue;
    return { ...out, images: parts.filter((c) => c.type === "image").length, ms: r.ms };
  }
  throw new Error(`${name} stayed busy`);
}
async function wake(sid) {
  await api("POST", `/api/sessions/${sid}/message`, { text: "wait" });
  const file = path.join(info.data, "worker-mcp", `${sid}.json`);
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(file)) {
      const token = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.peckboard.headers.Authorization.replace(/^Bearer /, "");
      const r = await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, token);
      if (r.status === 200 && !/invalid MCP token/.test(r.text)) return token;
    }
    await sleep(300);
  }
  throw new Error(`no live MCP token for session ${sid}`);
}
async function open(name) {
  const s = await api("POST", "/api/sessions", { name, folder_id: info.folder_id, model: "mock:block" });
  return wake(s.id ?? s.session?.id);
}

const user = await open("hist-user");
const labels = fs.readdirSync(path.join(info.story, "boards", "ch4")).filter((f) => f.endsWith(".png")).sort().map((f) => f.replace(".png", ""));
const state = await api("GET", `${API}/state`);
const model = state.models.find((m) => m.id.startsWith("mock:"))?.id;
const st = await tool(user, "sbr_start", { folder_id: info.folder_id, title: "History", manuscript: "manuscript/ch4.md", storyboard_source: "boards/ch4", model, settings: { batchWindowSec: 5, roles: ["anatomy"] } });
if (!st.run) throw new Error(JSON.stringify(st));
const id = st.run.id;
await api("PATCH", `/api/sessions/${st.run.session_id}`, { model: "mock:block" });
const orc = await wake(st.run.session_id);
await tool(orc, "sbr_set_panes", { panes: labels.map((label) => ({ label, image: `boards/ch4/${label}.png` })) });
const rv = (await tool(orc, "sbr_phase", { phase: "review", note: "go" })).review.id;
const an = await open("hist-anatomy");
await tool(an, "sbr_brief", { review_id: rv, role: "anatomy" });

const f = { pane: 1, severity: "MAJOR", message: "The thumb is on the wrong side", fix: "swap it" };
const none = await tool(an, "sbr_finding", f);
check("a finding without an example is refused", /example is required/.test(none.error ?? ""), none.error?.slice(0, 60));
const pic = await tool(an, "sbr_finding", { ...f, example: { kind: "picture", note: "the hand there", pane: 2, box: [0.1, 0.1, 0.3, 0.3] } });
check("and taken with one", !!pic.finding?.ledger_id, pic.error);
const seen = await tool(user, "sbr_example", { run_id: id, ledger_id: pic.finding.ledger_id });
check("its picture can be looked at", seen.images === 1 && seen.kind === "picture", `${seen.ms} ms ${seen.error ?? ""}`);

const h = await http("GET", `${API}/history?id=${id}&pane=1`);
const hist = JSON.parse(h.text);
check("the page gets the history", h.status === 200 && hist.versions?.length === 1 && hist.findings?.[0]?.example === "picture", `${h.ms} ms`);
const one = await tool(user, "sbr_history", { run_id: id, pane: 1, version: 1 });
check("a session sees a version", one.images === 1, one.error);

const asked = await api("POST", `${API}/ask`, { id, pane: 1, question: "Why is the thumb there?" });
check("the guide chat opens", asked.created === true && !!asked.session_id);
const again = await api("POST", `${API}/ask`, { id, pane: 2 });
check("and is used again", again.session_id === asked.session_id && again.created === false);
const s = await api("GET", `/api/sessions/${asked.session_id}`);
check("it is an ordinary chat of the folder", (s.folder_id ?? s.session?.folder_id) === info.folder_id, s.name ?? s.session?.name);
await api("PATCH", `/api/sessions/${asked.session_id}`, { model: "mock:block" });
// Core gives the session a new token when its agent process is replaced.
const asGuide = async (name, args) => {
  for (let i = 0; ; i++) {
    const out = await tool(await wake(asked.session_id), name, args).catch((e) => ({ error: String(e) }));
    if (!/invalid MCP token/.test(out.error ?? "") || i > 5) return out;
    await sleep(1000);
  }
};
const mine = await asGuide("sbr_owner_finding", { pane: 1, about: "anatomy", severity: "MAJOR", message: "She is in the bed", fix: "She lies on it", owner_said: "she is IN the bed", example: { kind: "picture", note: "as there", pane: 2 } });
check("it reports for the owner", !!mine.ledger_id, mine.error ?? mine.next);
check("it cannot steer the run", /cannot/.test((await asGuide("sbr_resume", { run_id: id })).error ?? ""));
await tool(user, "sbr_cancel", { id });
const later = await api("POST", `${API}/ask`, { id, pane: 0, question: "And this one?" });
check("it answers on a stopped run too", later.session_id === asked.session_id);
console.log(bad ? `${bad} failed` : "all good");
process.exit(bad ? 1 : 0);
