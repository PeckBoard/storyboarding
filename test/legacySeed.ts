// Runs in the pre-1.8.0 storage layout, written straight into the fake store
// (the shape the live runs have), and snapshot helpers to prove a legacy run
// is never written.

import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { fingerprint } from "../src/rules";
import { type Finding, type LedgerEntry } from "../src/types";
import { type Host, ok, reviewerSid, seedReviewing } from "./seed";

export function runDocKeys(host: Host, runId: string): string[] {
  return Object.keys(host.docs).filter((k) => k.includes(runId));
}

export function post(path: string, body: any, extra: Record<string, unknown> = { user: { id: "u1" } }) {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), ...extra }),
  );
  return { status: out.payload.status as number, json: JSON.parse(out.payload.body) };
}

export function get(path: string, query: string) {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query, user: { id: "u1" } }));
  return { status: out.payload.status as number, json: JSON.parse(out.payload.body) };
}

export function legacyEntry(
  id: string,
  role: string,
  pane: number,
  message: string,
  reviewId: string,
  extra: Partial<LedgerEntry> = {},
): LedgerEntry {
  return {
    id,
    status: "open",
    role: role as any,
    pane,
    severity: "MAJOR",
    message,
    fingerprint: fingerprint(role, pane, message),
    first_review: reviewId,
    last_review: reviewId,
    regressions: 0,
    waiver: null,
    note: "",
    updated_at: "2026-12-01T10:00:00.000Z",
    originator: { role, session_id: `rev-${role}-1`, review_id: reviewId },
    pending_resolution: null,
    settled: null,
    ...extra,
  };
}

export function legacyFinding(id: string, ledgerId: string, role: string, pane: number, message: string, extra: Partial<Finding> = {}): Finding {
  return {
    id,
    ledger_id: ledgerId,
    role: role as any,
    pane,
    box: null,
    map_pin: null,
    object_id: null,
    wall_id: null,
    severity: "MAJOR",
    message,
    evidence: "",
    fix: "",
    computed: false,
    computed_id: null,
    kind: null,
    created_at: "2026-12-01T10:00:00.000Z",
    ...extra,
  };
}

/// A reviewing run whose ledger, findings and sweeps are then replaced by
/// old-layout documents.
export function legacyBase() {
  const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
  ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, reviewerSid("dialogue"));
  ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, reviewerSid("anatomy"));
  const docs = s.host.docs as Record<string, any>;
  for (const k of Object.keys(docs)) {
    if (k.startsWith(`ledger/${s.runId}`) || k.startsWith(`findings/${s.runId}`) || k.startsWith(`sweep/${s.runId}`)) delete docs[k];
  }
  return s;
}

/// Old layout: SB-F001 (dialogue, pane 1) with a sweep whose hit on pane 2
/// became a finding carrying SB-F002 — but its LEDGER write failed, so
/// `next` stayed 2 and anatomy's later finding on pane 3 got SB-F002 too.
/// Plus a true orphan (SB-F009, no entry), a pending proposal on SB-F001,
/// a room channel of SB-F002, the owner's read marks and an old fix desk
/// round (one document with its tickets).
export function legacyRun() {
  const s = legacyBase();
  const docs = s.host.docs as Record<string, any>;
  const rv = s.reviewId;
  const hitMsg = "SB-F001: Line 12 has no pane";
  docs[`ledger/${s.runId}`] = {
    run_id: s.runId,
    next: 3,
    entries: {
      "SB-F001": legacyEntry("SB-F001", "dialogue", 1, "Line 12 has no pane", rv, {
        pending_resolution: {
          id: "PR-1",
          status: "fixed",
          rationale: "redrawn",
          evidence: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null },
          proposer: { role: "findings_reviewer", session_id: "fr", via: "findings reviewer" },
          at: "2026-12-01T11:00:00.000Z",
          notified: true,
          nudges: 0,
          disputed: false,
          escalated: null,
        },
      }),
      "SB-F002": legacyEntry("SB-F002", "anatomy", 3, "Hand has six fingers", rv),
    },
  };
  docs[`findings/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: [
      legacyFinding("fd-a", "SB-F001", "dialogue", 1, "Line 12 has no pane"),
      // The orphan: written, then the ledger write failed.
      legacyFinding("fd-b", "SB-F002", "dialogue", 2, hitMsg, { sweep_of: "SB-F001" }),
      // The later entry that reused the id.
      legacyFinding("fd-c", "SB-F002", "anatomy", 3, "Hand has six fingers"),
      // A true orphan: its id was never in the ledger.
      legacyFinding("fd-d", "SB-F009", "anatomy", 4, "Foot is backwards"),
    ],
  };
  docs[`sweep/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: [
      {
        finding_id: "fd-a",
        ledger_id: "SB-F001",
        role: "dialogue",
        origin: 1,
        severity: "MAJOR",
        message: "Line 12 has no pane",
        fix: "",
        left: { limit: 0, hits: [] },
        right: { limit: 4, hits: [2] },
        answers: { "0": { same: false, note: "", linked: null, at: "x" }, "2": { same: true, note: "", linked: "SB-F002", at: "x" } },
        created_at: "2026-12-01T10:00:00.000Z",
      },
    ],
  };
  docs[`room/${s.runId}`] = { counts: { general: 1, "SB-F002": 2 }, next_pr: 2 };
  docs[`room/${s.runId}:SB-F002`] = {
    posts: [
      { n: 1, channel: "SB-F002", kind: "note", author_role: "anatomy", author_session: "rev-anatomy-1", text: "six fingers", evidence: "", mentions: [], proposal_id: null, proposed_status: null, fingerprint: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null }, at: "x" },
      { n: 2, channel: "SB-F002", kind: "note", author_role: "owner", author_session: null, text: "agreed", evidence: "", mentions: [], proposal_id: null, proposed_status: null, fingerprint: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null }, at: "x" },
    ],
  };
  docs[`room_seen/${s.runId}:owner`] = { seen: { general: 1, "SB-F002": 2 } };
  docs[`fixdesk/${s.runId}`] = { review_ids: [rv] };
  docs[`fixdesk/${s.runId}:${rv}`] = legacyRound(s.runId, rv, 3);
  return s;
}

export function legacyTicket(i: number, text = 40): any {
  const words = (p: string) => (p + " " + "word ".repeat(Math.ceil(text / 5))).slice(0, text);
  return {
    id: `T${i}`,
    pane: i,
    label: `S4-${String(i + 1).padStart(2, "0")}`,
    sb_rev: 1,
    orig_sha: `sha${i}`,
    orig_path: `boards/ch4/p${i}.png`,
    width: 1,
    height: 1,
    asks: [{ ledger_id: "SB-F001", role: "dialogue", severity: "MAJOR", message: words(`ask ${i}`), fix: words(`fix ${i}`), box: [0.1, 0.1, 0.2, 0.2] }],
    rects: [[0, 0, 1, 1]],
    status: "queued",
    proposal: null,
    conflicts: [],
    decided: null,
  };
}

export function legacyRound(runId: string, reviewId: string, n: number, text = 40): any {
  return {
    run_id: runId,
    review_id: reviewId,
    review_label: "Round 1",
    status: "done",
    model: null,
    session_id: null,
    current: null,
    tickets: Array.from({ length: n }, (_, i) => legacyTicket(i, text)),
    notes: [],
    change_id: null,
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "2026-12-01T10:00:00.000Z",
  };
}

/// The run's ledger, findings, sweep, fix desk and room documents.
export function snapshot(host: Host, runId: string): string {
  const keys = runDocKeys(host, runId)
    .filter((k) => /^(ledger|findings|sweep|room|room_seen|fixdesk)\//.test(k))
    .sort();
  return JSON.stringify(keys.map((k) => [k, host.docs[k]]));
}

/// EVERY document in the store, byte for byte.
export function storeSnapshot(host: Host): string {
  return JSON.stringify(Object.keys(host.docs).sort().map((k) => [k, host.docs[k]]));
}
