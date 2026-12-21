// A run of a live run's size (hundreds of ledger entries, findings and room
// channels) in the pre-1.8.0 layout, plus a store-read counter, so the read
// paths can be held to a read budget (test/readBudget.test.ts).

import { dispatch } from "../src/lib";
import { hostCalls } from "./fakeHost";
import { USER, call, reviewerSid } from "./seed";
import { get, legacyBase, legacyEntry, legacyFinding } from "./legacySeed";

export interface Shape {
  entries: number;
  findings: number;
  channels: number;
  sweeps: number;
  seen: number;
}

/// The live run that timed out on 1.8.0.
export const LIVE_SHAPE: Shape = { entries: 323, findings: 390, channels: 322, sweeps: 56, seen: 12 };

function did(i: number): string {
  return `SB-F${String(i).padStart(3, "0")}`;
}

function post(n: number, channel: string): any {
  return {
    n,
    channel,
    kind: "note",
    author_role: "anatomy",
    author_session: "rev-anatomy-1",
    text: `post ${n} on ${channel}`,
    evidence: "",
    mentions: [],
    proposal_id: null,
    proposed_status: null,
    fingerprint: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null },
    at: "2026-12-01T10:00:00.000Z",
  };
}

/// A reviewing run whose ledger, findings, sweeps and room are old-layout
/// documents of the given shape.
export function legacyScaleRun(shape: Shape = LIVE_SHAPE) {
  const s = legacyBase();
  const docs = s.host.docs as Record<string, any>;
  const rv = s.reviewId;
  const roles = ["dialogue", "anatomy"];
  const entries: Record<string, any> = {};
  for (let i = 1; i <= shape.entries; i++) {
    const role = roles[i % 2];
    entries[did(i)] = legacyEntry(did(i), role, (i % 5) + 0, `Issue number ${i} on this pane`, rv);
  }
  docs[`ledger/${s.runId}`] = { run_id: s.runId, next: shape.entries + 1, entries };
  const items: any[] = [];
  for (let i = 0; i < shape.findings; i++) {
    const e = (i % shape.entries) + 1;
    const role = roles[e % 2];
    items.push(legacyFinding(`fd-${i}`, did(e), role, e % 5, `Issue number ${e} on this pane`));
  }
  docs[`findings/${s.runId}:${rv}`] = { run_id: s.runId, review_id: rv, items };
  const sweeps: any[] = [];
  for (let i = 0; i < shape.sweeps; i++) {
    const e = i + 1;
    sweeps.push({
      finding_id: `fd-${i}`,
      ledger_id: did(e),
      role: roles[e % 2],
      origin: e % 5,
      severity: "MAJOR",
      message: `Issue number ${e} on this pane`,
      fix: "",
      left: { limit: 0, hits: [] },
      right: { limit: 1, hits: [] },
      answers: {},
      created_at: "2026-12-01T10:00:00.000Z",
    });
  }
  docs[`sweep/${s.runId}:${rv}`] = { run_id: s.runId, review_id: rv, items: sweeps };
  const counts: Record<string, number> = { general: 1 };
  docs[`room/${s.runId}:general`] = { posts: [post(1, "general")] };
  for (let i = 1; i <= shape.channels; i++) {
    counts[did(i)] = 2;
    docs[`room/${s.runId}:${did(i)}`] = { posts: [post(1, did(i)), post(2, did(i))] };
  }
  docs[`room/${s.runId}`] = { counts, next_pr: 1 };
  for (let i = 0; i < shape.seen; i++) {
    const seen: Record<string, number> = { general: 1 };
    for (let c = 1; c <= Math.min(shape.channels, 40); c++) seen[did(c)] = 1;
    docs[`room_seen/${s.runId}:who${i}`] = { seen };
  }
  return s;
}

/// Store reads (get + list) since the call log was last cleared.
export function storeReads(): { get: number; list: number; total: number } {
  let g = 0;
  let l = 0;
  for (const c of hostCalls) {
    if (c.name === "peckboard_store_get") g++;
    else if (c.name === "peckboard_store_list") l++;
  }
  return { get: g, list: l, total: g + l };
}

/// Run `fn` and count the store reads it made.
export function countReads<T>(fn: () => T): { reads: number; out: T; ms: number } {
  hostCalls.length = 0;
  const t0 = performance.now();
  const out = fn();
  const ms = performance.now() - t0;
  return { reads: storeReads().total, out, ms };
}

/// The read paths of a run, each measured on its own.
export function measureAll(runId: string): Record<string, { reads: number; ms: number; ok: boolean }> {
  const res: Record<string, { reads: number; ms: number; ok: boolean }> = {};
  const m = (name: string, fn: () => any, okOf: (o: any) => boolean) => {
    const r = countReads(fn);
    res[name] = { reads: r.reads, ms: Math.round(r.ms), ok: okOf(r.out) };
  };
  m("GET state", () => get("/state", ""), (o) => o.status === 200);
  m("GET run", () => get("/run", `id=${runId}`), (o) => o.status === 200);
  m("sbr_get", () => call("sbr_get", { id: runId }, USER), (o) => !o?.error);
  m("sbr_list", () => call("sbr_list", {}, USER), (o) => !o?.error);
  m("GET sessions", () => get("/sessions", `id=${runId}`), (o) => o.status === 200);
  m("GET room", () => get("/room", `id=${runId}&channel=SB-F001`), (o) => o.status === 200);
  m(
    "agent.ended (tick)",
    () => JSON.parse(dispatch("session.agent.ended", { session_id: reviewerSid("dialogue").sessionId, outcome: "completed" })).payload,
    (o) => o?.ok !== false,
  );
  return res;
}
