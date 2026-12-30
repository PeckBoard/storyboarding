// Preview of the real Storyboards page against the design's scenario
// (test/fixtures/airlock.mjs), with no Peckboard behind it: a small host page
// frames the built page in the same sandbox Peckboard uses and answers its
// postMessage fetch bridge from the fixture. For checking the page's views in
// a browser (both themes, desktop and 380 px) next to the mockup. Run from the
// plugin directory after `npm run bundle`:
//
//   node scripts/page-preview.mjs            # prints the URL; Ctrl-C stops it
//
// Host page query: `at=change|running|noenv|empty|fix|threads|room|room-pending|room-escalated|room-disputed|resume|resume-failed-role|restore-needed|restore-done|write-plan|write-drawing|write-review|migrate-legacy|migrate-running|migrate-done|migrate-rollback`
// (`restore-needed`: resume-failed-role with anatomy's finding on pane 99
// (S9-25) never saved, so Resume is blocked by the Repair banner; POST
// restore-origin is answered by airlockRestoreStub (a source of "fail"
// answers 400). `restore-done`: the same, but already restored elsewhere, so
// Restore finding… opens straight on the done view.)
// (`migrate-*`: a run in the old storage layout, read-only, with POST migrate
// answered by a stepping stand-in (airlockMigrationStub), one step every
// `step_ms` ms (default 400; 1500 for migrate-running): `migrate-legacy` has
// no migration yet, `migrate-running` is mid-rewrite, `migrate-done` /
// `migrate-rollback` are near the end of the check, the rollback one finds a
// mismatch. Loading the host page starts the moment over.)
// (`sessions-live` / `sessions-blocked`: the Sessions tab with the change
// review working, or paused for a usage limit with blocked sessions; the host
// page counts the tab's polls in `window.sessionPolls`)
// (`resume`: the change moment as a failed run, for the Resume run dialog;
// `resume-failed-role`: round 1 still reviewing with the anatomy reviewer
// failed by the watchdog, which the owner can also resume)
// (`fix`: the change moment with a fix desk proposal on S4-07; `threads`: the
// change moment with three issue threads, one waiting for the owner; `room*`:
// the run chat room with SB-F010 open, pending its originator's agreement,
// escalated to the owner, or disputed by its originator and escalated)
// picks the fixture moment (write-* are writer-mode runs, docs/WRITER.md),
// `theme=light|dark`, `hash=` the page route (e.g. `run/sb18`), `h=` a frame
// height in px (to capture a narrow page whole).
// The page is served with its real Content-Security-Policy (src/page.ts).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { airlockMigrationStub, airlockRestoreStub, airlockRoom, airlockRun, airlockSessions, paneSvgText, pageSvgText, ROLES, PHASES } from "../test/fixtures/airlock.mjs";

/// The migration stand-ins, one per moment; loading the host page resets it.
const migrations = new Map();
const migrationOf = (at) => {
  if (!migrations.has(at)) migrations.set(at, airlockMigrationStub(at));
  return migrations.get(at);
};
/// The restore-origin stand-ins (`restore-*`), the same way.
const restores = new Map();
const restoreOf = (at) => {
  if (!restores.has(at)) restores.set(at, airlockRestoreStub(at));
  return restores.get(at);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/// Read the built page on every request, so a rebuild needs no restart.
function loadPage() {
  const bundle = fs.readFileSync(path.join(root, "src/generated/pageBundle.ts"), "utf8");
  const js = JSON.parse(/export const PAGE_JS: string = (".*");\n/.exec(bundle)[1]);
  const sha = JSON.parse(/export const PAGE_JS_SHA256: string = (".*");\n/.exec(bundle)[1]);
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${sha}'`,
    "style-src 'unsafe-inline'",
    "img-src data:",
    "connect-src 'none'",
    "font-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  const html =
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Storyboards</title></head><body><div id="app"></div><script>' +
    js +
    "</script></body></html>\n";
  return { html, csp };
}

const HOST = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Storyboards preview</title>
<style>html,body{margin:0;height:100%;background:#000}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>
<iframe id="f" sandbox="allow-scripts allow-forms allow-popups allow-downloads"></iframe>
<script>
const q=new URLSearchParams(location.search);const at=q.get("at")||"change";const theme=q.get("theme")||"dark";const hash=q.get("hash")||"run/sb18";
const f=document.getElementById("f");f.src="/page?theme="+theme+"#/"+hash;
// h=<px>: a frame that tall, so a narrow page can be captured whole.
if(q.get("h"))f.style.height=Number(q.get("h"))+"px";
window.opened=[];
window.addEventListener("message",async e=>{const m=e.data;if(!m||e.source!==f.contentWindow)return;
 if(m.type==="plugin-ui-open-session"){window.opened.push(m.sessionId);return}
 if(m.type!=="plugin-ui-fetch")return;
 if(String(m.path||"").indexOf("/sessions?")>=0)window.sessionPolls=(window.sessionPolls||0)+1;
 const r=await fetch("/bridge?at="+encodeURIComponent(at)+(q.get("step_ms")?"&step_ms="+encodeURIComponent(q.get("step_ms")):""),{method:"POST",body:JSON.stringify({method:m.method,path:m.path,body:m.body})});
 f.contentWindow.postMessage({type:"plugin-ui-fetch-result",requestId:m.requestId,status:r.status,body:await r.text()},"*")});
</script></body></html>`;

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

/// A pane that was tried four times (the Pane history tab). `used`: the version
/// chosen on it.
let used = null;
/// Decisions the owner answered on the Your input tab.
const inputAnswered = new Map();
function historyOf(data, pane) {
  const p = data.panes[pane];
  const label = p ? p.label : `S4-0${pane + 1}`;
  const v = (n, status, sha, o = {}) => ({ n, status, sha, current: false, path: null, at: `2026-12-2${n}T10:0${n}:00Z`, ticket_id: null, by: null, reason: "", before: null, edit_of: null, expected: false, redrawn_guide: false, review: null, asks: [], points: "", chosen: null, ...o });
  const ask = (ledger_id, fixed) => ({ ledger_id, role: "Environment", severity: "MAJOR", message: "Mara is sunk into the bench.", fixed });
  const versions =
    pane === 0
      ? [v(1, "first", "fixpane0", { current: true })]
      : [
          v(1, "first", `fixpane${pane}`),
          v(2, "rejected", `fixafter${pane}`, { ticket_id: "FX-a", by: "arbiter", reason: "The bench ends at Mara's knees, and the strap is on the wrong arm.", before: `fixpane${pane}`, expected: true, redrawn_guide: true, review: "Change review 1", asks: [ask("SB-F001", false)] }),
          v(3, "accepted", "fixpane2", { ticket_id: "FX-b", by: "arbiter", reason: "The bench is right now. The hatch stays open for the next round.", before: `fixpane${pane}`, expected: true, review: "Change review 1", asks: [ask("SB-F001", true), ask("SB-F002", false)] }),
          v(4, "near", "fixpane3", { ticket_id: "FX-c", by: "arbiter", reason: "Mara lies on the bench, but with the head at the wrong end.", before: "fixpane2", expected: true, review: "Change review 2", asks: [ask("SB-F002", false)] }),
          v(5, "accepted", "fixpane4", { ticket_id: "FX-d", by: "owner", reason: "", before: "fixpane3", edit_of: 4, current: true, review: "Change review 2", asks: [ask("SB-F002", true)] }),
        ];
  if (used && pane) for (const x of versions) Object.assign(x, { current: x.n === used, chosen: x.n === used ? "2026-12-27T12:00:00Z" : null });
  const f = (ledger_id, status, severity, message, example, asked_in) => ({ ledger_id, role: "Environment", severity, status, message, note: "", example, asked_in });
  return {
    run_id: "sb18", pane, label, pane_count: data.panes.length, row: { beat: "Waking", action: "Mara lies on the bench; the hatch behind her is sealed." }, versions, can_choose: true, tries: { waiting: pane === 0 ? 0 : 1 },
    findings: pane === 0 ? [] : [f("SB-F002", "open", "MAJOR", "The hatch is drawn open after it was sealed in the pane before.", "picture", [3, 4, 5]), f("SB-F003", "open", "MINOR", "The line is reworded.", "words", []), f("SB-F001", "fixed", "MAJOR", "Mara is sunk into the bench instead of lying on it.", "set", [2, 3])],
    findings_cut: 0,
    // Pane 1: agreed; pane 2: being agreed on; pane 3: with the arbiter.
    target:
      pane === 0
        ? null
        : {
            review_id: "rv2",
            current: true,
            versions: [
              { v: 1, by: "From the set plan", at: "2026-12-27T09:00:00Z", why: "The set plan as this pane's camera sees it. Nobody is posed yet.", points: ["Bench along the left wall, hatch behind it."], figures: 0 },
              { v: 2, by: "Scale", at: "2026-12-27T09:06:00Z", why: "The bench is drawn 38% too tall beside Mara: its top belongs at her hip.", points: ["Bench along the left wall, hatch behind it.", "Bench top at Mara's hip height (0.9 m), not at her chest."], figures: 0 },
              { v: 3, by: "Anatomy", at: "2026-12-27T09:11:00Z", why: "Mara lies ON the bench, head toward the hatch, left arm hanging over the edge.", points: ["Bench along the left wall, hatch behind it.", "Bench top at Mara's hip height (0.9 m), not at her chest.", "Mara lies on the bench under the grey blanket, one hand over the edge."], figures: 1 },
            ],
            asked: [{ role: "Anatomy", agreed: 3 }, { role: "Environment", agreed: pane === 1 ? 3 : pane === 2 ? null : 2 }, { role: "Scale", agreed: pane === 1 ? 3 : 2 }],
            settled: pane === 1 ? { v: 3, by: "all", why: "Agreed by Anatomy, Environment, Scale.", at: "2026-12-27T09:20:00Z" } : null,
            pass: pane === 1 ? null : pane === 2 ? 2 : 3,
            waiting: pane === 1 ? [] : pane === 2 ? ["Environment", "Scale"] : ["Arbiter"],
          },
  };
}

function answer(at, method, p, body) {
  const u = new URL("http://x" + p);
  const route = method + " " + u.pathname.replace("/api/plugin-ui/storyboarding", "");
  const data = airlockRun(at);
  const mig = String(at).startsWith("migrate-") ? migrationOf(at) : null;
  const rst = String(at).startsWith("restore-") ? restoreOf(at) : null;
  if (mig && !mig.needsMigration) data.run = { ...data.run, needs_migration: false, owner_reason: null };
  if (route === "POST /restore-origin" && rst) {
    try {
      return rst.call(body ? JSON.parse(body) : {});
    } catch (e) {
      return [400, { error: e.message }];
    }
  }
  if (route === "POST /migrate" && mig) {
    try {
      return mig.step(body ? JSON.parse(body) : {});
    } catch (e) {
      return [400, { error: e.message }];
    }
  }
  if (route === "GET /migrate-report" && mig) {
    try {
      return mig.part(u.searchParams.get("part") || 0);
    } catch (e) {
      return [400, { error: e.message }];
    }
  }
  if (route === "GET /state") {
    return {
      runs: [data.run],
      folders: [{ id: "f1", name: "chapter4", path: "/home/me/chapter4" }, { id: "f2", name: "another-book", path: "/home/me/another" }],
      models: [
        { id: "claude:claude-opus-5-5", name: "Opus 5.5", provider: "claude", tier: 4 },
        { id: "claude:claude-sonnet-5-5", name: "Sonnet 5.5", provider: "claude", tier: 3 },
        { id: "codex:gpt-5.5-codex", name: "GPT-5.5 Codex", provider: "codex", tier: 4 },
        { id: "grok:grok-5", name: "Grok 5", provider: "grok", tier: 4 },
      ],
      roles: ROLES,
      phases: PHASES,
      defaults: { model: "claude:claude-opus-5-5", batchWindowSec: 60, roundCap: 3 },
      scope_folder: null,
    };
  }
  // The Objects tab (page/objects.js).
  if (route === "GET /run" && u.searchParams.get("part") === "objects") {
    const labels = data.panes.map((p) => p.label);
    return {
      part: "objects",
      working: { stage: "check", current: null },
      objects: [
        { id: "CHAIR", name: "Command chair", looks: "Slim curved shell on one round post, five bolts at the base plate, two armrests.", status: "approved", items: 1, sha: "fixpane2", panes: labels, versions: [{ v: 1, sha: "fixpane1", at: "", why: "The post is a thick drum; the panes have a slim one." }, { v: 2, sha: "fixpane2", at: "", why: "" }] },
        { id: "LOCKER", name: "Locker", looks: "Tall narrow door with three vent slits and a recessed handle on the right.", status: "drawn", items: 12, sha: "fixpane3", panes: labels.slice(0, 3), versions: [{ v: 1, sha: "fixpane3", at: "", why: "" }] },
        { id: "MUG", name: "Mara's mug", looks: "Straight steel mug, dent below the rim.", status: "wanted", items: 0, sha: null, panes: labels.slice(4, 5), versions: [] },
        { id: "RAIL", name: "Hand rail", looks: "One round bar on eight posts.", status: "failed", items: 4, sha: null, panes: [], versions: [] },
      ],
    };
  }
  if (route === "GET /run") {
    try {
      const d = airlockRun(at, u.searchParams.get("review"));
      if (rst && !rst.repairOpen) d.repair_needed = [];
      return mig ? { ...d, run: data.run } : d;
    } catch (e) {
      return [400, { error: e.message }];
    }
  }
  if (route === "GET /files") {
    return {
      folder_id: u.searchParams.get("folder"),
      available: true,
      live: true,
      files: [
        { path: "manuscript/ch4.md", size: 18200, kind: "text" },
        { path: "manuscript/ch5.md", size: 15400, kind: "text" },
        { path: "manuscript/ch4.docx", size: 48200, kind: "other" },
        { path: "manuscript/book.epub", size: 912000, kind: "other" },
        { path: "boards/ch4.pdf", size: 4200000, kind: "pdf" },
        { path: "refs/mara.png", size: 120000, kind: "image" },
        { path: "refs/ilo.png", size: 118000, kind: "image" },
      ],
      dirs: [{ path: "boards/ch4", images: 12 }, { path: "refs", images: 2 }],
      truncated: false,
      indexed_at: new Date().toISOString(),
      library_options: [
        { name: "book-1", path: ".storyboards/library/book-1/library.json", kept: true },
        { name: "prequel", path: ".storyboards/library/prequel/library.json", kept: false },
      ],
      hint: "",
    };
  }
  if (route === "GET /sessions") {
    return airlockSessions(String(at).startsWith("sessions-") ? at : "sessions-live", u.searchParams.get("full"));
  }
  if (route === "GET /room") {
    const ch = u.searchParams.get("channel") || "general";
    const r = airlockRoom(at);
    const c = r.room.channels.find((x) => x.id === ch);
    if (!c) return [400, { error: `channel '${ch}' is not "general" or a ledger id` }];
    return { channel: ch, header: c.header, posts: r.posts[ch] || [] };
  }
  if (route === "GET /input") {
    const pane = u.searchParams.get("pane");
    if (pane !== null) {
      const n = Number(pane);
      const one = (i) => ({ pane: i, label: data.panes[i].label, sha: `fixpane${i}` });
      return { ...one(n), before: [n - 3, n - 2, n - 1].filter((i) => i >= 0).map(one), after: [n + 1].filter((i) => i < data.panes.length).map(one), has_set: true, row: { beat: "The seal", action: "Mara pulls along the rail toward the chair.", shot: "MS", room: "Ops Room", dialogue: [{ speaker: "ILO", line: "The console still has power." }] } };
    }
    const lab = (i) => ({ pane: i, label: data.panes[i].label });
    const items = [
      { id: "SD-3", question: "Which way does the command chair face?", answer: "Toward the console.", why: "S4-08 shows the seat back toward the hatch; the console is the only thing to operate from it.", options: ["Toward the hatch."], panes: [lab(5), lab(6), lab(7)], by: "Arbiter", at: "2026-12-28T09:10:00Z", status: inputAnswered.has("SD-3") ? "overruled" : "open", yours: inputAnswered.get("SD-3") || null, answered_at: null, findings: inputAnswered.has("SD-3") ? ["SB-F020", "SB-F021", "SB-F022"] : [] },
      { id: "SD-2", question: "Locker A: a hinged or a sliding door?", answer: "Sliding, as the set plan has it.", why: "The plan's item says sliding; one pane drew a hinge.", options: ["Hinged."], panes: [lab(2)], by: "Environment", at: "2026-12-28T08:40:00Z", status: "kept", yours: null, answered_at: "2026-12-28T09:00:00Z", findings: [] },
      { id: "SD-1", question: "Your note on S4-02", answer: "Mara's left hand has six fingers.", why: "", options: [], panes: [lab(1)], by: "You", at: "2026-12-27T19:00:00Z", status: "yours", yours: "Mara's left hand has six fingers.", answered_at: "2026-12-27T19:00:00Z", findings: ["SB-F019"] },
    ];
    return { run_id: "sb18", live: true, open: items.filter((x) => x.status === "open").length, items, panes: data.panes.map((p, i) => ({ pane: i, label: p.label })), roles: ROLES.filter((r) => r.reviewer && r.id !== "cold_read").map((r) => ({ id: r.id, name: r.name })) };
  }
  if (route === "GET /history") return historyOf(data, Number(u.searchParams.get("pane")));
  if (route === "GET /guide") {
    const lid = u.searchParams.get("ledger");
    if (u.searchParams.get("mock") !== null) {
      return { base64: b64('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 225"><rect width="400" height="225" fill="#868c96"/><rect width="400" height="120" fill="#b0b6c0"/><rect x="250" y="80" width="60" height="90" fill="#5aaf96" stroke="#1a1c20"/><rect x="40" y="140" width="170" height="8" fill="#c49860" stroke="#1a1c20"/><rect x="120" y="70" width="26" height="120" fill="#61b6e4" stroke="#1a1c20"/></svg>'), mime: "image/svg+xml", note: "set" };
    }
    if (u.searchParams.get("target") !== null) {
      const v = Number(u.searchParams.get("v")) || 3;
      const bench = `<rect x="40" y="${v === 1 ? 110 : 140}" width="210" height="${v === 1 ? 90 : 60}" fill="#c89b62" stroke="#1a1c20"/>`;
      const mara = v === 3 ? '<rect x="70" y="122" width="150" height="18" rx="8" fill="#4f7fd0" stroke="#1a1c20"/><circle cx="232" cy="130" r="11" fill="#d04f4f" stroke="#1a1c20"/>' : '<rect x="280" y="70" width="26" height="130" fill="#61b6e4" stroke="#1a1c20"/>';
      return { base64: b64(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 225"><rect width="400" height="225" fill="#868c96"/><rect width="400" height="120" fill="#b0b6c0"/><rect x="300" y="30" width="70" height="110" fill="#e2cc78" stroke="#1a1c20"/>${bench}${mara}</svg>`), mime: "image/svg+xml", note: "target" };
    }
    if (lid === "SB-F003") return { ledger_id: lid, kind: "words", note: "as in the manuscript", words: "Seal it. Now." };
    if (lid === "SB-F002") return { ledger_id: lid, kind: "picture", note: "the hatch as it is there", sha: "fixpane2", of: "S4-03", box: [0.5, 0.35, 0.3, 0.4] };
    return { base64: b64(paneSvgText(1).replace(/<\/svg>\s*$/, '<rect x="60" y="60" width="90" height="120" fill="#61b6e4"/><rect x="230" y="105" width="120" height="70" fill="#c89b62"/></svg>')), mime: "image/svg+xml", note: "blocks" };
  }
  if (route === "GET /image") {
    const sha = u.searchParams.get("sha") || "";
    const m = /^fixpane(\d+)$/.exec(sha);
    const g = /^fixpage(\d+)$/.exec(sha);
    // A fix desk proposal: the pane with its boxed areas repainted.
    const fx = /^fixafter(\d+)$/.exec(sha);
    if (fx) {
      const svg = paneSvgText(Number(fx[1])).replace(/<\/svg>\s*$/, '<rect x="230" y="105" width="72" height="58" fill="#d9f5e3" opacity="0.85"/><text x="266" y="140" font-size="14" text-anchor="middle" fill="#1d6b3a">fixed</text><rect x="110" y="62" width="68" height="53" fill="#d9f5e3" opacity="0.85"/></svg>');
      return { sha, n: 0, chunks: 1, mime: "image/svg+xml", width: 400, height: 240, base64_len: 0, data: b64(svg) };
    }
    if (m) return { sha, n: 0, chunks: 1, mime: "image/svg+xml", width: 400, height: 240, base64_len: 0, data: b64(paneSvgText(Number(m[1]))) };
    if (g) return { sha, n: 0, chunks: 1, mime: "image/svg+xml", width: 800, height: 760, base64_len: 0, data: b64(pageSvgText(Number(g[1]))) };
    return [400, { error: `image ${sha} is not stored` }];
  }
  if (method === "POST") {
    const b = body ? JSON.parse(body) : {};
    console.log("POST", u.pathname, JSON.stringify(b));
    if (route === "POST /start") return { run: { ...data.run, id: "sb19" } };
    if (route === "POST /change") return { change: { id: "ch3", summary: b.summary }, review: data.reviews[data.reviews.length - 1], joined: true, superseded: null };
    if (route === "POST /waive") return { entry: { id: b.ledger_id, status: "waived" }, open_findings: 0, run: data.run };
    if (route === "POST /panes") return { sb_rev: 14, pane_count: 12, adjusted: b.boxes.map((x) => x.index) };
    if (route === "POST /cancel") return { ok: true };
    if (route === "POST /fix/accept") return { ticket_id: b.ticket_id, status: "accepted", sb_rev: 14, change_id: "ch3", review_id: "rv3", joined: false };
    if (route === "POST /thread/decide") return { thread_id: b.thread_id, status: b.proposal_id === "none" ? "closed" : "decided", decided_proposal_id: b.proposal_id === "none" ? null : b.proposal_id };
    if (route === "POST /fix/reject") return { ticket_id: b.ticket_id, status: "rejected", open: [] };
    if (route === "POST /export") return { name: b.name, path: `.storyboards/library/${b.name}/library.json`, json: "{}", cast: 2 };
    if (route === "POST /room/read") return { channel: b.channel, seen: 1 };
    if (route === "POST /room/post") return { channel: b.channel, post: 9, woken: 1 };
    if (route === "POST /version/use") {
      if (b.version === 2) return [503, { error: "This run is busy right now: its sessions are being served. Nothing was changed; try again in a few seconds." }];
      used = b.version;
      return { pane: b.pane, label: "x", version: b.version, sb_rev: 14, fixed: ["SB-F002"], reopened: [], open_findings: 1 };
    }
    if (route === "POST /input/answer") {
      if (b.answer === "fail") return [400, { error: "answer is 401 characters, over the limit of 400" }];
      if (b.keep) return { item: b.item, kept: true, holds: "x" };
      inputAnswered.set(b.item, b.answer);
      return { item: b.item, kept: false, holds: b.answer, findings: ["SB-F020", "SB-F021", "SB-F022"], next: "Saved. 3 panes got your finding. It is worked on in the next fix round, if the run has one left." };
    }
    if (route === "POST /input/add") return { item: "SD-4", finding: "SB-F023", next: "Saved as your finding SB-F023. It is worked on in the next fix round, if the run has one left." };
    if (route === "POST /ask") return b.question === "fail" ? [400, { error: "the folder is gone" }] : { session_id: "guide-1", created: true };
    if (route === "POST /resume") {
      if (b.note === "fail") return [400, { error: `run ${data.run.id} cannot be resumed: storyboard r13 is missing` }];
      return { run: { ...data.run, status: "reviewing", live: true }, stock: {}, sessions: [] };
    }
    if (route === "POST /room/decide") {
      if (!b.note) return [400, { error: "note is required" }];
      return { entry: { ledger_id: b.ledger_id, status: b.status }, run: data.run };
    }
  }
  return [404, { error: "not found" }];
}

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/") {
    // A fresh host page starts its migration moment over.
    migrations.delete(u.searchParams.get("at") || "change");
    restores.delete(u.searchParams.get("at") || "change");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(HOST);
  }
  if (u.pathname === "/page") {
    const { html, csp } = loadPage();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": csp });
    return res.end(html);
  }
  if (u.pathname === "/bridge" && req.method === "POST") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const { method, path: p, body } = JSON.parse(raw);
      const at = u.searchParams.get("at") || "change";
      // A migration step takes a moment, as on a real instance.
      if (String(p).includes("/migrate") && method === "POST" && !String(body || "").includes('"dry_run":true')) {
        await sleep(Number(u.searchParams.get("step_ms")) || (at === "migrate-running" ? 1500 : 400));
      }
      let out = answer(at, method, p, body);
      let status = 200;
      if (Array.isArray(out)) [status, out] = out;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
const port = Number(process.env.PORT) || 20000 + Math.floor(Math.random() * 10000);
srv.listen(port, "127.0.0.1", () => console.log(`preview http://127.0.0.1:${port}/?at=change&theme=dark`));
