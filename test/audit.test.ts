// `sbr_audit` (tools.ts, audit.ts): what the storage migration did with one
// finding, read-only, for the owner's chat session. The fixture is the live
// run's shape: an anatomy finding on pane 99 saved with SB-F307 whose LEDGER
// write failed (so `next` stayed at 307), a later framing entry on pane 47
// that legitimately took SB-F307, and the anatomy finding's sweep with pane
// 97 still owed. Plus the resume guard (migration marker, repair_required).
// Fake host only.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { migrateRun } from "../src/migrate";
import { AUDIT_MAX_BYTES } from "../src/audit";
import { pauseForOwner } from "../src/runs";
import { getRun, putRun } from "../src/store";
import { ORC, USER, call, err, ok, reviewerSid, run, seedReviewing } from "./seed";
import { legacyEntry, legacyFinding, storeSnapshot } from "./legacySeed";

const TOOL = "sbr_audit";
const ANATOMY_MSG = "Left forearm bends backwards at the elbow";
const FRAMING_MSG = "Horizon tilts against the cut";

/// The legacy run. `kind` is the anatomy finding's kind: null (a full
/// review's finding, the shape as described) or "still".
function sb307(kind: "still" | null = null) {
  const s = seedReviewing({ roles: ["anatomy", "framing"] });
  ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, reviewerSid("anatomy"));
  ok("sbr_brief", { review_id: s.reviewId, role: "framing" }, reviewerSid("framing"));
  const docs = s.host.docs as Record<string, any>;
  for (const k of Object.keys(docs)) {
    if (k.startsWith(`ledger/${s.runId}`) || k.startsWith(`findings/${s.runId}`) || k.startsWith(`sweep/${s.runId}`)) delete docs[k];
  }
  const rv = s.reviewId;
  // The ledger: SB-F306 (anatomy, saved), then SB-F307 — framing's, pane 47.
  // The anatomy finding's own ledger write failed: no entry, `next` was 307
  // when framing took it, 308 after.
  docs[`ledger/${s.runId}`] = {
    run_id: s.runId,
    next: 308,
    entries: {
      "SB-F306": legacyEntry("SB-F306", "anatomy", 12, "Neck too long for the head", rv),
      "SB-F307": legacyEntry("SB-F307", "framing", 47, FRAMING_MSG, rv),
    },
  };
  docs[`findings/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: [
      legacyFinding("fd-306", "SB-F306", "anatomy", 12, "Neck too long for the head"),
      // Saved to the findings doc with the id it was allocated; its ledger write failed.
      legacyFinding("fdmx-99", "SB-F307", "anatomy", 99, ANATOMY_MSG, {
        kind,
        box: [0.4, 0.3, 0.2, 0.25],
        evidence: "elbow joint at 0.5, 0.4 reversed",
        fix: "Redraw the forearm bending forward",
      }),
      // The later framing finding that legitimately took SB-F307.
      legacyFinding("fd-fr47", "SB-F307", "framing", 47, FRAMING_MSG),
    ],
  };
  docs[`sweep/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: [
      {
        finding_id: "fdmx-99",
        ledger_id: "SB-F307",
        role: "anatomy",
        origin: 99,
        severity: "MAJOR",
        message: ANATOMY_MSG,
        fix: "",
        left: { limit: 97, hits: [] },
        right: { limit: 99, hits: [] },
        // Pane 98 answered, pane 97 still owed.
        answers: { "98": { same: false, note: "clean", linked: null, at: "x" } },
        created_at: "2026-12-01T10:00:00.000Z",
      },
    ],
  };
  docs[`room/${s.runId}`] = { counts: { general: 0, "SB-F307": 1 }, next_pr: 1 };
  docs[`room/${s.runId}:SB-F307`] = {
    posts: [
      { n: 1, channel: "SB-F307", kind: "note", author_role: "framing", author_session: "rev-framing-1", text: "tilt", evidence: "", mentions: [], proposal_id: null, proposed_status: null, fingerprint: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null }, at: "x" },
    ],
  };
  return s;
}

describe("sbr_audit on the SB-F307 shape", () => {
  it("before migrating: label only (orphan_label_only), no backup; the dry run lists SB-F307 as a collision", () => {
    const s = sb307();
    const before = storeSnapshot(s.host);
    const dry = ok("sbr_migrate_dry_run", { run_id: s.runId }, USER);
    expect(dry.report.collisions.map((c: any) => c.display_id)).toEqual(["SB-F307"]);
    expect(dry.report.renames).toEqual([expect.objectContaining({ old_id: "SB-F307", new_id: "SB-F308", reason: "collision", finding_ids: ["fdmx-99"] })]);

    const a = ok(TOOL, { run_id: s.runId, finding_id: "fdmx-99" }, USER);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(a.mapping.verdict).toBe("orphan_label_only");
    expect(a.mapping.display_id_owner).toMatchObject({ display_id: "SB-F307", id: "SB-F307", role: "framing", pane: 47 });
    expect(a.backup.present).toBe(false);
    expect(a.backup.note).toMatch(/never migrated/);
    expect(a.current.storage).toMatch(/legacy/);
  });

  it("after the real migration: the finding is bound to its OWN new entry SB-F308 (alias SB-F307); framing SB-F307 is unchanged; backup holds the old rows", () => {
    const s = sb307();
    const framingBefore = JSON.parse(JSON.stringify((s.host.docs as any)[`ledger/${s.runId}`].entries["SB-F307"]));
    const rep = migrateRun(s.runId);
    expect(rep.state).toBe("migrated");
    expect(rep.collisions.map((c) => c.display_id)).toEqual(["SB-F307"]);

    const before = storeSnapshot(s.host);
    const a = ok(TOOL, { run_id: s.runId, finding_id: "fdmx-99" }, USER);
    // Zero writes: every document, byte for byte (no feed record either).
    expect(storeSnapshot(s.host)).toBe(before);
    expect(JSON.stringify(a).length).toBeLessThan(AUDIT_MAX_BYTES);

    // Mapping: what the migration really produced for this shape.
    expect(a.mapping.verdict).toBe("bound_to_own_entry");
    expect(a.mapping.display_id_owner).toMatchObject({ display_id: "SB-F308", id: "SB-F308", via: "id", role: "anatomy", pane: 99 });
    expect(a.mapping.alias).toBe("SB-F307");
    expect(a.mapping.alias_owner).toMatchObject({ display_id: "SB-F307", id: "SB-F307", via: "id", role: "framing", pane: 47 });
    expect(a.mapping.explanation).toMatch(/carried SB-F307 before the migration/);

    // Current: the raw finding, its entry, the index rows, the sweep, the channel.
    const f = a.current.findings[0];
    expect(f.review_id).toBe(s.reviewId);
    expect(f.record).toMatchObject({ id: "fdmx-99", ledger_id: "SB-F308", ledger_alias: "SB-F307", role: "anatomy", pane: 99, kind: null, box: [0.4, 0.3, 0.2, 0.25], evidence: "elbow joint at 0.5, 0.4 reversed", fix: "Redraw the forearm bending forward", message: ANATOMY_MSG });
    expect(f.record.ledger_uid).toMatch(/^le_/);
    expect(f.index_rows).toEqual([{ fid: "fdmx-99", lid: f.record.ledger_uid }]);
    expect(a.current.entry).toMatchObject({ id: "SB-F308", uid: f.record.ledger_uid, aliases: ["SB-F307"], role: "anatomy", pane: 99, status: "open", provenance: "reviewer" });
    expect(a.current.entry.originator).toMatchObject({ role: "anatomy", review_id: s.reviewId });
    const rows = a.current.ledger_index_rows;
    const framingRow = rows.find((r: any) => r.id === "SB-F307");
    expect(rows.find((r: any) => r.id === "SB-F308")).toEqual({ uid: f.record.ledger_uid, id: "SB-F308", aliases: ["SB-F307"] });
    expect(framingRow.uid).not.toBe(f.record.ledger_uid);
    expect(a.current.sweeps).toHaveLength(1);
    expect(a.current.sweeps[0]).toMatchObject({ finding_id: "fdmx-99", ledger_id: "SB-F308", ledger_uid: f.record.ledger_uid, origin: 99, owed: [97] });
    expect(a.current.sweeps[0].answers).toEqual([{ pane: 98, answered: true, same: false, linked: null, linked_uid: null }]);
    // The room channel: SB-F307's posts moved to framing's uid (they were framing's).
    expect(a.current.channels).toContainEqual(expect.objectContaining({ channel: f.record.ledger_uid, stored: false, posts: 0 }));

    // Framing SB-F307 is unchanged (the migration only added uid and provenance).
    const fr = call(TOOL, { run_id: s.runId, display_id: "SB-F307" }, USER);
    expect(fr.mapping.display_id_owner).toMatchObject({ id: "SB-F307", role: "framing", pane: 47, status: "open" });
    const framingNow = fr.current.entries.find((e: any) => e.id === "SB-F307");
    expect(framingNow).toMatchObject({ id: "SB-F307", role: "framing", pane: 47, status: "open", message: framingBefore.message, fingerprint: framingBefore.fingerprint, aliases: [] });
    // With a display id: the entry plus every finding bound to it or carrying its label.
    const byFinding = Object.fromEntries(fr.mapping.findings.map((x: any) => [x.finding_id, x.verdict]));
    expect(byFinding).toEqual({ "fd-fr47": "bound_to_own_entry", "fdmx-99": "bound_to_own_entry" });
    expect(fr.current.channels).toContainEqual(expect.objectContaining({ channel: framingNow.uid, stored: true, posts: 1, count: 1 }));
    // By uid: the same entry.
    const byUid = ok(TOOL, { run_id: s.runId, uid: f.record.ledger_uid }, USER);
    expect(byUid.mapping.findings.map((x: any) => x.finding_id)).toEqual(["fdmx-99"]);

    // Backup: the pre-migration rows, raw.
    expect(a.backup.present).toBe(true);
    expect(a.backup.marker_state).toBe("migrated");
    expect(a.backup.findings).toEqual([{ review_id: s.reviewId, record: expect.objectContaining({ id: "fdmx-99", ledger_id: "SB-F307", role: "anatomy", pane: 99 }) }]);
    expect(a.backup.findings[0].record.ledger_uid).toBeUndefined();
    expect(a.backup.ledger.next).toBe(308);
    expect(a.backup.ledger.entries).toContainEqual({ display_id: "SB-F307", entry: expect.objectContaining({ id: "SB-F307", role: "framing", pane: 47 }) });
    expect(a.backup.sweeps[0]).toMatchObject({ finding_id: "fdmx-99", ledger_id: "SB-F307", ledger_uid: null, owed: [97] });
    expect(a.backup.channels).toContainEqual(expect.objectContaining({ key: `${s.runId}:SB-F307`, stored: true, posts: 1, count: 1 }));

    // Role: anatomy in the active review.
    // (sweep_owed is the review's stored counter; owed_sweep_panes is read from the sweep items.)
    expect(a.role).toMatchObject({ review_id: s.reviewId, role: "anatomy", state: "live", session_id: reviewerSid("anatomy").sessionId, panes_done: 0, failed_reason: null, failed_at: null, report_refused: null });
    expect(a.role.owed_sweep_panes).toEqual([{ finding_id: "fdmx-99", ledger_id: "SB-F308", panes: [97] }]);
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("variant kind 'still': SB-F307 is a collision and the finding ends bound to its OWN new entry, never framing's (fixed in 1.8.4)", () => {
    const s = sb307("still");
    const framingBefore = JSON.parse(JSON.stringify((s.host.docs as any)[`ledger/${s.runId}`].entries["SB-F307"]));
    const dry = ok("sbr_migrate_dry_run", { run_id: s.runId }, USER);
    expect(dry.report.collisions.map((c: any) => c.display_id)).toEqual(["SB-F307"]);
    expect(dry.report.renames).toEqual([expect.objectContaining({ old_id: "SB-F307", new_id: "SB-F308", reason: "collision", finding_ids: ["fdmx-99"] })]);
    expect(dry.report.orphans).toEqual([]);
    expect(migrateRun(s.runId).state).toBe("migrated");
    const before = storeSnapshot(s.host);
    const a = ok(TOOL, { run_id: s.runId, finding_id: "fdmx-99" }, USER);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(a.mapping.verdict).toBe("bound_to_own_entry");
    expect(a.current.entry).toMatchObject({ id: "SB-F308", aliases: ["SB-F307"], role: "anatomy", pane: 99 });
    expect(a.current.findings[0].record.ledger_uid).toBe(a.current.entry.uid);
    // Its sweep (pane 97 owed) points at its own entry too.
    expect(a.current.sweeps[0]).toMatchObject({ ledger_id: "SB-F308", ledger_uid: a.current.entry.uid, owed: [97] });
    // Framing's SB-F307 keeps its id, role, pane and message.
    const fr = ok(TOOL, { run_id: s.runId, display_id: "SB-F307" }, USER);
    expect(fr.current.entries.find((e: any) => e.id === "SB-F307")).toMatchObject({ role: "framing", pane: 47, message: framingBefore.message, aliases: [] });
  });

  it("a `still` finding of the same role and pane binds to that entry (no collision)", () => {
    const s = sb307("still");
    const docs = s.host.docs as any;
    // The anatomy finding names SB-F306, anatomy's own entry on its pane.
    docs[`ledger/${s.runId}`].entries["SB-F306"].pane = 99;
    docs[`findings/${s.runId}:${s.reviewId}`].items[1].ledger_id = "SB-F306";
    const dry = ok("sbr_migrate_dry_run", { run_id: s.runId }, USER);
    expect(dry.report.collisions).toEqual([]);
    expect(migrateRun(s.runId).state).toBe("migrated");
    const a = ok(TOOL, { run_id: s.runId, finding_id: "fdmx-99" }, USER);
    expect(a.mapping.verdict).toBe("bound_to_own_entry");
    expect(a.current.entry).toMatchObject({ id: "SB-F306", role: "anatomy", pane: 99 });
  });

  it("is refused to a run session (orchestrator or reviewer), writing nothing", () => {
    const s = sb307();
    migrateRun(s.runId);
    const before = storeSnapshot(s.host);
    for (const ctx of [ORC, reviewerSid("anatomy")]) {
      expect(err(TOOL, { run_id: s.runId, finding_id: "fdmx-99" }, ctx)).toMatch(/cannot audit a run/);
    }
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("validates its arguments with clear errors, writing nothing", () => {
    const s = sb307();
    const before = storeSnapshot(s.host);
    expect(err(TOOL, { run_id: s.runId }, USER)).toMatch(/give finding_id, display_id or uid/);
    expect(err(TOOL, { run_id: "nope", finding_id: "x" }, USER)).toMatch(/run nope not found/);
    expect(err(TOOL, { run_id: s.runId, finding_id: "missing" }, USER)).toMatch(/finding missing is not in any review/);
    expect(err(TOOL, { run_id: s.runId, finding_id: "fdmx-99", review_id: "rv-x" }, USER)).toMatch(/is not a review of run/);
    expect(err(TOOL, { run_id: s.runId, finding_id: "fdmx-99", extra: 1 }, USER)).toMatch(/unknown argument extra/);
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("reports a failed role's reason and time", () => {
    const s = sb307();
    migrateRun(s.runId);
    const key = `reviews/${s.runId}:${s.reviewId}`;
    const rv = (s.host.docs as any)[key];
    rv.roles.anatomy.status = "failed";
    rv.roles.anatomy.activity = "Failed: ended 3 turns in a row without progress";
    rv.roles.anatomy.finished_at = "2026-12-20T09:00:00.000Z";
    const a = ok(TOOL, { run_id: s.runId, finding_id: "fdmx-99" }, USER);
    expect(a.role).toMatchObject({ state: "failed", failed_reason: "ended 3 turns in a row without progress", failed_at: "2026-12-20T09:00:00.000Z" });
  });
});

// ── The resume guard ────────────────────────────────────────────────────────

function postResume(id: string) {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "POST", path: `${API}/resume`, query: "", body: JSON.stringify({ id, note: "" }), user: { id: "u1" } }),
  );
  return { status: out.payload.status as number, json: JSON.parse(out.payload.body) };
}

describe("resume guard", () => {
  it("refuses while repair_required is set, and resumes once it is cleared", () => {
    const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
    pauseForOwner(run(s.runId), { kind: "usage_limit", role: "anatomy", session_id: "rev-anatomy-1" }, "usage limit");
    const r0 = getRun(s.runId)!;
    r0.repair_required = { reason: "finding fdmx-99 is bound to another role's entry" };
    putRun(r0);
    const refused = postResume(s.runId);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.json.error).toMatch(/cannot be resumed until a repair is made: finding fdmx-99 is bound to another role's entry/);
    expect(getRun(s.runId)!.status).toBe("needs-owner");

    const r1 = getRun(s.runId)!;
    r1.repair_required = null;
    putRun(r1);
    const done = postResume(s.runId);
    expect(done.status).toBe(200);
    expect(done.json.run.status).toBe("reviewing");
  });

  it("refuses while the migration marker is not `migrated`", () => {
    const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
    pauseForOwner(run(s.runId), { kind: "usage_limit", role: "anatomy", session_id: "rev-anatomy-1" }, "usage limit");
    (s.host.docs as any)[`migration/${s.runId}`] = { version: 1, state: "rolled_back", stamp: "x" };
    const refused = postResume(s.runId);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.json.error).toMatch(/storage migration is rolled_back, not migrated/);
    (s.host.docs as any)[`migration/${s.runId}`].state = "migrated";
    expect(postResume(s.runId).status).toBe(200);
  });

  it("a reviewing run with a failed role carries failed_roles in its summary", () => {
    const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
    const key = `reviews/${s.runId}:${s.reviewId}`;
    (s.host.docs as any)[key].roles.anatomy.status = "failed";
    const g = ok("sbr_get", { id: s.runId }, USER);
    expect(g.run.status).toBe("reviewing");
    expect(g.run.failed_roles).toEqual(["anatomy"]);
  });

describe("resume guard on finding bindings", () => {
  it("refuses to put a failed role back to work while one of its findings is bound to another role's entry, and allows it when bound to its own", () => {
    const bad = sb307(null);
    migrateRun(bad.runId);
    const docs = bad.host.docs as any;
    // Bind the anatomy finding to framing's entry, as the pre-1.8.4 migration did for a `still` finding.
    const framingUid = (docs[`ledger/${bad.runId}:idx:0`].rows as any[]).find((r: any) => r.id === "SB-F307").uid;
    docs[`findings/${bad.runId}/fdmx-99`] = { ...docs[`findings/${bad.runId}/fdmx-99`], ledger_id: "SB-F307", ledger_uid: framingUid };
    docs[`reviews/${bad.runId}:${bad.reviewId}`].roles.anatomy.status = "failed";
    const before = storeSnapshot(bad.host);
    const refused = postResume(bad.runId);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.json.error).toMatch(/until a repair is made: anatomy finding fdmx-99 \(pane 99\) is bound_to_other_role_entry/);
    expect(storeSnapshot(bad.host)).toBe(before);

    const good = sb307(null);
    migrateRun(good.runId);
    (good.host.docs as any)[`reviews/${good.runId}:${good.reviewId}`].roles.anatomy.status = "failed";
    const res = postResume(good.runId);
    expect(res.json.error ?? "").not.toMatch(/repair is made/);
  });
});
});
