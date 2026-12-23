// The run that ran the plugin out of memory on 1.8.6, as raw store documents
// (`<collection>/<key>` → document) in the per-item layout: 115 panes, storyboard
// r4, environment r6, 1,130 open ledger entries, four reviews with thousands of
// findings, proposal ids up to PR-2253, 1,050 finding channels (some with 29
// posts), a dozen roles with four generations of sessions, and the storage
// migration's backup. The run waits for the owner (round cap reached).
//
// Plain JavaScript with no imports, so the tests (bigRun.test.ts) and the
// real-host check (scripts/verify-scale.mjs) load the same documents.

export const BIG_ID = "sbbig0001";
export const BIG_ROLES = ["dialogue", "anatomy", "character", "environment", "shot_grammar", "coverage", "cold_read", "timing_sound", "geospatial", "framing", "inventory"];
const AT = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-21T10:00:00.000Z";
const SEV = ["BLOCKER", "MAJOR", "MINOR"];
export const uidOf = (i) => `le_${String(i).padStart(12, "0")}`;
export const didOf = (i) => `SB-F${String(i).padStart(3, "0")}`;
export const sidOf = (role, gen) => `11111111-2222-4333-8444-${role.padEnd(12, "x").slice(0, 12)}-${gen}`;
export const ORC_SID = sidOf("orchestrator", 0);

function shards(docs, c, base, rows, head) {
  const out = [[]];
  let bytes = 0;
  for (const r of rows) {
    const b = JSON.stringify(r).length + 1;
    if (bytes + b > 47000) {
      out.push([]);
      bytes = 0;
    }
    out[out.length - 1].push(r);
    bytes += b;
  }
  out.forEach((r, n) => (docs[`${c}/${base}:idx:${n}`] = { rows: r }));
  docs[`${c}/${base}`] = { ...head, layout: 2, shards: out.length };
}

/// `scale` multiplies the ledger, the findings, the channels and the sessions.
export function bigDocs(scale = 1, status = "needs-owner", id = BIG_ID) {
  const docs = {};
  const PANES = 115;
  const ENTRIES = Math.round(1130 * scale);
  const CHANNELS = Math.round(1050 * scale);
  const PER_REVIEW = [1200, 900, 700, 500];
  const GENS = Math.max(1, Math.round(4 * scale));
  const reviews = PER_REVIEW.map((_, i) => `rvbig${i}`);
  const roleOf = (i) => BIG_ROLES[i % BIG_ROLES.length];
  const paneOf = (i) => (i * 7) % PANES;
  const msg = (i) => `Issue ${i}: Alex’s left glove is drawn on the right arm and the panel’s edge sits 2.25 m off the modelled wall — the pane before it shows the opposite side.`;

  docs[`runs/${id}`] = {
    id, folder_id: "f1", title: "ShipCore Chapter 1 — Awakening", manuscript: "manuscript/ch4.md", references: [], storyboard_source: "boards/ch4",
    sb_rev: 4, env_rev: 6, status, phase: "findings",
    settings: { batchWindowSec: 60, roundCap: 3, roles: BIG_ROLES, models: Object.fromEntries(BIG_ROLES.map((r) => [r, "mock:block"])) },
    model: "mock:block", session_id: ORC_SID, review_ids: reviews, active_review_id: reviews[3], change_ids: [], env_session_id: sidOf("environment_builder", 0),
    progress_seq: 40, seq_at_last_end: 40, idle_ends: 0, pane_count: PANES, open_findings: ENTRIES, now: "Paused for the owner",
    owner_reason: status === "needs-owner" ? "3 change reviews have run and a BLOCKER is still open (round cap 3)" : null,
    error: null, started_by: "user:u1", looks_rev: 0, created_at: AT, updated_at: LATER,
  };
  const panes = Array.from({ length: PANES }, (_, i) => ({
    index: i, label: `S9-${String(i + 1).padStart(3, "0")}`, page: 0, box: null, image: `sha${String(i).padStart(12, "0")}`, page_image: null,
    image_path: `boards/ch4/S9-${i + 1}.png`, page_image_path: null, scene: "S9",
  }));
  for (let r = 1; r <= 4; r++) docs[`panes/${id}:${r}`] = { run_id: id, sb_rev: r, items: panes, created_at: AT };
  for (let r = 1; r <= 6; r++) {
    docs[`env/${id}:${r}`] = {
      run_id: id, env_rev: r, committed: true,
      rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 12, h: 9, level: 0 }],
      walls: [["W-1", 0, 0, 12, 0], ["W-2", 0, 0, 0, 9], ["W-3", 0, 9, 12, 9], ["W-4", 12, 0, 12, 9]].map(([w, x1, y1, x2, y2]) => ({ id: w, x1, y1, x2, y2, height: 2.6 })),
      doors: [],
      items: Array.from({ length: 60 }, (_, k) => ({ id: `I-${k}`, name: `Item ${k}`, room: "A", x: (k % 10) + 0.5, y: Math.floor(k / 10) + 0.5, w: 0.3, d: 0.3, h: 0.5, rotationDeg: 0, source: "sheet", provisional: false, positionsByPane: null })),
      characters: [{ id: "alex", name: "Alex", heightM: 1.75, colour: "#5ec8ff" }, { id: "kit", name: "Kit", heightM: 1.7, colour: "#c38bff" }],
      positions: Object.fromEntries(panes.map((p) => [p.index, { alex: { x: 3 + (p.index % 5), y: 4, facingDeg: 0 }, kit: { x: 2 + (p.index % 5), y: 5, facingDeg: 180 } }])),
      cameras: Object.fromEntries(panes.map((p) => [p.index, { x: 6, y: 7.5, z: 1.5, yawDeg: -90, pitchDeg: -5, fovDeg: 50, aspect: 1.67 }])),
      setStates: [], required: [], split_rooms: [], edited_by: [], created_at: AT, updated_at: AT,
    };
  }

  // Sessions: every reviewer role in four generations, and the helpers.
  docs[`session_index/${ORC_SID}`] = { run_id: id, review_id: null, role: "orchestrator" };
  for (let g = 0; g < GENS; g++) {
    for (const role of BIG_ROLES) docs[`session_index/${sidOf(role, g)}`] = { run_id: id, review_id: reviews[Math.min(g, 3)], role };
    docs[`session_index/${sidOf("findings_reviewer", g)}`] = { run_id: id, review_id: null, role: "findings_reviewer", progress_seq: 3, seq_at_last_end: 3 };
  }
  docs[`session_index/${sidOf("environment_builder", 0)}`] = { run_id: id, review_id: null, role: "environment_builder" };

  reviews.forEach((rv, k) => {
    const roles = {};
    for (const role of BIG_ROLES) {
      roles[role] = {
        role, model: "mock:block", session_id: sidOf(role, Math.min(k, GENS - 1)), status: "findings", current_pane: null, activity: "Reported",
        panes: Object.fromEntries(panes.map((p) => [String(p.index), "finding"])), findings: Math.round((PER_REVIEW[k] * scale) / BIG_ROLES.length), reports: 1,
        progress_seq: 20, seq_at_last_end: 20, idle_ends: 0, briefed_at: AT, finished_at: LATER,
      };
      docs[`reports/${id}:${rv}:${role}`] = { run_id: id, review_id: rv, role, data: { headline: `${role} done` }, reported_by: null, updated_at: LATER };
    }
    docs[`reviews/${id}:${rv}`] = {
      id: rv, run_id: id, kind: k ? "change" : "full", label: k ? `Change review ${k}` : "Round 1 · full pass", scope: panes.map((p) => p.index), change_ids: [],
      status: "done", sb_rev: k + 1, env_rev: Math.min(6, k + 3), batch_deadline: null, round: k, roles, tally: { fixed: 0, still: 0, new: 0 }, superseded_by: null,
      created_at: AT, started_at: AT, finished_at: LATER,
    };
    const rows = [];
    const n = Math.round(PER_REVIEW[k] * scale);
    for (let i = 1; i <= n; i++) {
      const e = ((i - 1) % ENTRIES) + 1;
      const fid = `fdbig${k}x${String(i).padStart(6, "0")}`;
      rows.push({ fid, rk: `${k}${String(i).padStart(15, "0")}`, lid: uidOf(e) });
      docs[`findings/${id}/${fid}`] = {
        id: fid, ledger_id: didOf(e), ledger_uid: uidOf(e), role: roleOf(e), pane: paneOf(e), box: [0.14, 0.1, 0.4, 0.5], map_pin: null, object_id: null, wall_id: null,
        severity: SEV[e % 3], message: msg(e), evidence: `The manuscript says “left”; the drawn pane shows the right arm on the scanner. ${"Compared with the sheet and the pane before it. ".repeat(4)}`,
        fix: "Keep the right arm and the palm contact; move the glove to the other hand and redraw the panel’s edge on the modelled wall.",
        computed: false, computed_id: null, kind: k ? "still" : null, created_at: AT,
      };
    }
    shards(docs, "findings", `${id}:${rv}`, rows, { run_id: id, review_id: rv });
    const sweep = [];
    for (let i = 1; i <= 60; i++) {
      const fid = `fdbig${k}x${String(i).padStart(6, "0")}`;
      sweep.push({ fid });
      const o = paneOf(i);
      docs[`sweep/${id}:${rv}/${fid}`] = {
        finding_id: fid, ledger_id: didOf(i), ledger_uid: uidOf(i), role: roleOf(i), origin: o, severity: SEV[i % 3], message: msg(i), fix: "Redraw.",
        left: { limit: Math.max(0, o - 1), hits: [] }, right: { limit: Math.min(PANES - 1, o + 1), hits: [] },
        answers: Object.fromEntries([o - 1, o + 1].filter((p) => p >= 0 && p < PANES).map((p) => [String(p), { same: false, note: "clean", linked: null, at: AT }])), created_at: AT,
      };
    }
    shards(docs, "sweep", `${id}:${rv}`, sweep, { run_id: id, review_id: rv });
  });

  // The ledger: everything open or with the owner, most with a proposal.
  const rows = [];
  const fp = (i) => ({ sb_rev: 4, env_rev: 6, looks_rev: 0, pane_sha: panes[paneOf(i)].image });
  for (let i = 1; i <= ENTRIES; i++) {
    rows.push({ uid: uidOf(i), id: didOf(i), rk: `0${String(i).padStart(15, "0")}` });
    const gen = i % GENS;
    const escalated = i % 3 === 0;
    const pending = i % 10 !== 9;
    docs[`ledger/${id}/${uidOf(i)}`] = {
      id: didOf(i), uid: uidOf(i), status: escalated ? "needs-decision" : "open", role: roleOf(i), pane: paneOf(i), severity: SEV[i % 3], message: msg(i),
      fingerprint: `${roleOf(i)}|${paneOf(i)}|issue ${i} alex s left glove is drawn on the right arm and`, first_review: reviews[0], last_review: reviews[3], regressions: 0,
      waiver: null, note: "", updated_at: LATER, provenance: "reviewer", originator: { role: roleOf(i), session_id: sidOf(roleOf(i), gen), review_id: reviews[0] },
      pending_resolution: pending
        ? {
            id: `PR-${2254 - i > 0 ? 2254 - i : i}`, status: "fixed", rationale: `Change review 3: the ${roleOf(i)} reviewer checked pane ${paneOf(i)} and did not find it again; the glove is on the left hand now.`,
            evidence: fp(i), proposer: { role: "findings_reviewer", session_id: sidOf("findings_reviewer", gen), via: "the findings reviewer" }, at: LATER, notified: true, nudges: 0,
            disputed: i % 4 === 0, counter: i % 4 === 0 ? "The glove still sits on the scanner arm’s far side." : null, escalated: escalated ? "the originator ended 2 turns without agreeing" : null,
          }
        : null,
      settled: null,
    };
  }
  shards(docs, "ledger", id, rows, { run_id: id, next: ENTRIES + 1 });

  // The room: 100 long channels (29 posts), the rest with 9, each post close to
  // the length sessions really write (the limit is 600 + 400 characters).
  const counts = { general: 29 };
  const post = (n, channel, i) => ({
    n, channel, kind: n % 5 ? "note" : "evidence", author_role: n % 2 ? "findings_reviewer" : roleOf(i), author_session: sidOf(n % 2 ? "findings_reviewer" : roleOf(i), n % GENS),
    text: `No change: the run is still paused and ${channel} still waits for the owner’s decision. The pane image, the environment and the looks are the same as in the last post, so my answer stands. The glove is on the arm that touches the scanner, the manuscript says “left”, and the pane before it shows the opposite side of the airlock; nothing in the change review speaks to that. I will look again when the pane is redrawn or the owner decides.`,
    evidence: "Pane image and environment r6 unchanged since the last post; the sheet, the manuscript line and the pane before it were compared again and read the same way.", mentions: [], proposal_id: null, proposed_status: null, fingerprint: fp(i), at: `2026-12-21T${String(n % 24).padStart(2, "0")}:00:00.000Z`,
  });
  docs[`room/${id}:general`] = { posts: Array.from({ length: 29 }, (_, n) => post(n + 1, "general", 1)) };
  for (let i = 1; i <= CHANNELS; i++) {
    const n = i % 10 === 0 ? 29 : 9;
    counts[uidOf(i)] = n;
    docs[`room/${id}:${uidOf(i)}`] = { posts: Array.from({ length: n }, (_, k) => post(k + 1, didOf(i), i)) };
  }
  docs[`room/${id}`] = { counts, next_pr: 2254 };
  for (let g = 0; g < GENS; g++) {
    for (const role of [...BIG_ROLES, "findings_reviewer"]) {
      const seen = {};
      for (let i = g + 1; i <= CHANNELS; i += 5) seen[uidOf(i)] = 3;
      docs[`room_seen/${id}:${sidOf(role, g)}`] = { seen };
    }
  }
  docs[`room_seen/${id}:owner`] = { seen: { general: 2 } };

  docs[`activity/${id}`] = { items: Array.from({ length: 200 }, (_, k) => ({ at: LATER, text: `Activity ${k}: the originator answered on a channel and nothing changed`, status: "info" })) };
  // The storage migration's marker and backup.
  docs[`migration/${id}`] = { run_id: id, state: "migrated", stamp: "20261219", at: AT };
  docs[`backup/${id}/20261219`] = { run_id: id, at: AT, docs: [{ c: "ledger", k: id }] };
  for (let n = 0; n < 40; n++) docs[`backup/${id}/20261219:ledger/${id}#${n}`] = { data: "x".repeat(60000) };
  docs[`backup/${id}/20261219:ledger/${id}`] = { c: "ledger", k: id, parts: 40, bytes: 2400000 };
  return docs;
}

/// The same run closed at its round cap, everything triaged and still open,
/// ready for more fix rounds (src/rounds.ts). No environment model, so the
/// arbiter has no plan case to decide first.
export function closedRun(docs, id = BIG_ID) {
  const run = docs[`runs/${id}`];
  Object.assign(run, { status: "closed", phase: "close", outcome: "closed_with_open_findings", owner_reason: null, env_rev: 0, closing: { reason: "round cap 3", at: LATER, final_review_id: "rvbig3" } });
  run.settings.fix_model = "mock:block";
  const last = docs[`reviews/${id}:rvbig3`];
  last.kind = "final";
  last.triaged = [];
  for (const [k, e] of Object.entries(docs)) {
    if (!k.startsWith(`ledger/${id}/`)) continue;
    Object.assign(e, { status: "open", pending_resolution: null });
    last.triaged.push(e.id);
  }
  for (const p of docs[`panes/${id}:4`].items) docs[`img/${p.image}`] = { mime: "image/png", width: 1600, height: 900, chunks: 1, base64_len: 4 };
  return docs;
}
