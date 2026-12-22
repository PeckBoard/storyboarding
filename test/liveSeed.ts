// The live run whose Restore finding… failed on 1.8.5, at full size and
// migrated by the real migration: 115 panes, ten roles, write mode, one
// running full review in phase `findings`; 325 ledger entries (next 326), 390
// findings, 322 room channels and 56 sweep items. Anatomy failed; its finding
// on pane 99 was never saved, its sweep item was, carrying SB-F307 — which is
// framing's computed entry on pane 47 (no originator session).

import { expect } from "vitest";
import { dispatch } from "../src/lib";
import { legacyEntry, legacyFinding } from "./legacySeed";
import { ok, reviewerSid, seedReviewing } from "./seed";

export const LIVE_FID = "fdmxuxpiit1s95hsm";
export const LIVE_MSG = "Left glove drawn on Alex’s right scanner arm.";
export const LIVE_FIX =
  "Keep right arm and palm contact. Redraw thumb on screen-left side of hand, index beside it and little finger on opposite edge.";
export const LIVE_BOX = [0.58, 0.34, 0.07, 0.14];
export const LIVE_SOURCE = "session ba6b069a events 630–633";
export const LIVE_ROLES = ["dialogue", "anatomy", "character", "environment", "shot_grammar", "coverage", "cold_read", "geospatial", "framing", "inventory"];
const FRAMING_MSG = "S3-23 is drawn as a CU, but its camera is 0.36 m away through a 78° lens: a WS is expected";
const EVIDENCE =
  "The framing reviewer reports a MS. The nearest character fills 1.85 of the frame height, which is a CU (≥ 1.6 CU, ≥ 1.1 MCU, ≥ 0.72 MS, else WS).";
const FIX = "Redraw the pane as a CU, or move the pane camera in the environment model to where a MS is what it sees.";
const PANES = 115;
const OLD_ENTRIES = 323;
const FINDINGS = 390;
const CHANNELS = 322;
const SWEEPS = 56;

const did = (i: number) => `SB-F${String(i).padStart(3, "0")}`;
const roleOf = (i: number) => (i === 307 ? "framing" : LIVE_ROLES[i % LIVE_ROLES.length]);
const paneOf = (i: number) => (i === 307 ? 47 : (i * 7) % PANES);
const msgOf = (i: number) => (i === 307 ? FRAMING_MSG : `Issue number ${i}: the panel’s side is drawn 2.25 m off (43.55° lens)`);

function roomPost(n: number, channel: string): any {
  return {
    n,
    channel,
    kind: "note",
    author_role: "findings_reviewer",
    author_session: "fr-1",
    text: `Post ${n} on ${channel}: the drawn framing and the modelled camera disagree; the pane keeps its drawn side of travel.`,
    evidence: "",
    mentions: [],
    proposal_id: null,
    proposed_status: null,
    fingerprint: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null },
    at: "2026-12-19T22:00:00.000Z",
  };
}

/// The migrated live-shaped run. `s.docs` is the raw store.
export function liveRun() {
  const s = seedReviewing({
    roles: ["dialogue", "anatomy", "framing"],
    labels: Array.from({ length: PANES }, (_, i) => `S9-${String(i + 1).padStart(3, "0")}`),
  });
  for (const r of ["dialogue", "anatomy", "framing"]) ok("sbr_brief", { review_id: s.reviewId, role: r }, reviewerSid(r));
  const docs = s.host.docs as Record<string, any>;
  const { runId, reviewId: rv } = s;
  for (const k of Object.keys(docs)) if (/^(ledger|findings|sweep|room|room_seen)\//.test(k)) delete docs[k];

  const entries: Record<string, any> = {};
  for (let i = 1; i <= OLD_ENTRIES; i++) {
    const role = roleOf(i);
    entries[did(i)] = legacyEntry(did(i), role, paneOf(i), msgOf(i), rv, role === "framing" ? { originator: { role, session_id: null, review_id: rv } } : {});
  }
  docs[`ledger/${runId}`] = { run_id: runId, next: OLD_ENTRIES + 1, entries };

  const items: any[] = [];
  for (let i = 1; i <= OLD_ENTRIES; i++) {
    const computed = roleOf(i) === "framing";
    items.push(
      legacyFinding(i === 307 ? "fdmxuxpil11owbud7" : `fdlive${i}`, did(i), roleOf(i), paneOf(i), msgOf(i), {
        evidence: EVIDENCE,
        fix: FIX,
        ...(computed ? { computed: true, computed_id: `drawn_shot:${paneOf(i)}:framing` } : { box: [0.14, 0, 0.76, 1] }),
      }),
    );
  }
  // Two findings whose ids another entry took: the migration gives them ids.
  items.push(legacyFinding("fdlive-c1", did(152), "geospatial", 56, "Route arrow points along an endless corridor"));
  items.push(legacyFinding("fdlive-c2", did(216), "inventory", 53, "Vent drawn at deck instead of above controls."));
  // The rest repeat an entry's own issue.
  for (let i = items.length, e = 1; i < FINDINGS; i++, e++) items.push(legacyFinding(`fdlive-r${i}`, did(e), roleOf(e), paneOf(e), msgOf(e), { evidence: EVIDENCE, fix: FIX }));
  docs[`findings/${runId}:${rv}`] = { run_id: runId, review_id: rv, items };

  const answer = (note: string) => ({ same: false, note, linked: null, at: "2026-12-19T21:39:10.000Z" });
  const sweeps: any[] = [];
  for (let i = 1; i < SWEEPS; i++) {
    const o = paneOf(i);
    const left = Math.max(0, o - 1);
    const right = Math.min(PANES - 1, o + 1);
    const answers: Record<string, any> = {};
    for (let p = left; p <= right; p++) if (p !== o) answers[String(p)] = answer("clean");
    sweeps.push({ finding_id: `fdlive${i}`, ledger_id: did(i), role: roleOf(i), origin: o, severity: "MAJOR", message: msgOf(i), fix: FIX, left: { limit: left, hits: [] }, right: { limit: right, hits: [] }, answers, created_at: "2026-12-19T21:32:00.000Z" });
  }
  sweeps.push({
    finding_id: LIVE_FID,
    ledger_id: "SB-F307",
    role: "anatomy",
    origin: 99,
    severity: "MAJOR",
    message: LIVE_MSG,
    fix: LIVE_FIX,
    left: { limit: 96, hits: [] },
    right: { limit: 102, hits: [] },
    answers: Object.fromEntries([96, 98, 100, 101, 102].map((p) => [String(p), answer("Palm contact is right.")])),
    created_at: "2026-12-19T21:33:47.000Z",
  });
  docs[`sweep/${runId}:${rv}`] = { run_id: runId, review_id: rv, items: sweeps };

  const counts: Record<string, number> = { general: 1 };
  docs[`room/${runId}:general`] = { posts: [roomPost(1, "general")] };
  for (let i = 1, n = 1; n < CHANNELS; i++) {
    if (i === 307) continue; // SB-F307 has no channel on the live run
    counts[did(i)] = 3;
    docs[`room/${runId}:${did(i)}`] = { posts: [1, 2, 3].map((p) => roomPost(p, did(i))) };
    n++;
  }
  docs[`room/${runId}`] = { counts, next_pr: 1 };

  // Migrate as the page does: one step per dispatch until done.
  let done = false;
  for (let i = 0; i < 100 && !done; i++) {
    const out = JSON.parse(dispatch("http.request.authed", { method: "POST", path: "/api/plugin-ui/storyboarding/migrate", query: "", body: JSON.stringify({ id: runId, dry_run: false }), user: { id: "u1" } }));
    const body = JSON.parse(out.payload.body);
    expect(body.error).toBeUndefined();
    done = body.done;
  }
  expect(docs[`migration/${runId}`].state).toBe("migrated");

  // Ten roles: the other seven copy a finished one. Anatomy failed.
  const review = docs[`reviews/${runId}:${rv}`];
  for (const role of LIVE_ROLES) {
    if (!review.roles[role]) review.roles[role] = { ...JSON.parse(JSON.stringify(review.roles.dialogue)), role, session_id: `rev-${role}-1` };
    const st = review.roles[role];
    for (const p of Object.keys(st.panes)) st.panes[p] = "clear";
    Object.assign(st, { status: role === "anatomy" ? "failed" : "findings", reports: role === "anatomy" ? 0 : 1, sweep_owed: role === "anatomy" ? 1 : 0 });
  }
  // As on the live run: framing's own session is gone and it reads `queued`,
  // which keeps the review running.
  Object.assign(review.roles.framing, { session_id: null, status: "queued" });
  const run = docs[`runs/${runId}`];
  Object.assign(run, { mode: "write", phase: "findings", status: "reviewing", title: "ShipCore Chapter 1 — Awakening · New Write Review" });
  run.settings.roles = LIVE_ROLES;

  const rows = Object.keys(docs).filter((k) => k.startsWith(`ledger/${runId}:idx:`)).flatMap((k) => docs[k].rows as any[]);
  const framingUid = rows.find((r) => r.id === "SB-F307").uid as string;
  return { ...s, docs, rows, framingUid };
}
