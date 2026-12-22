// The owner's restore-origin action (restore.ts), the `missing_origin` audit
// verdict (audit.ts) and the resume guard's sweep check (resume.ts). The
// fixture is the live run's shape: the anatomy finding on pane 99 has NO
// record anywhere (its write failed, current and backup), yet its sweep item
// survives with SB-F307 and pane 97 owed; SB-F307 is framing's (pane 47).
// After the migration the sweep item is bound to framing's uid. Fake host only.

import { afterEach, describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { migrateRun } from "../src/migrate";
import { restoreTesting } from "../src/restore";
import { readSweepItems, rput, sweepItemKey } from "../src/records";
import { USER, ok, reviewerSid, seedReviewing } from "./seed";
import { get, legacyEntry, legacyFinding, post, storeSnapshot } from "./legacySeed";
import { countReads } from "./scaleSeed";

const FID = "fdmxuxpiit1s95hsm";
const ANATOMY_MSG = "Left forearm bends backwards at the elbow";
const ANATOMY_FIX = "Redraw the forearm bending forward";
const FRAMING_MSG = "S3-23 is drawn as a CU, but its camera is 0.36 m away through a 78° lens: a WS is expected";
const BOX = [0.4, 0.3, 0.2, 0.25];
const SOURCE = "session ba6b069a events 630–633";

/// The dangling shape, migrated, with anatomy failed.
function dangling() {
  const s = seedReviewing({ roles: ["anatomy", "framing"] });
  ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, reviewerSid("anatomy"));
  ok("sbr_brief", { review_id: s.reviewId, role: "framing" }, reviewerSid("framing"));
  const docs = s.host.docs as Record<string, any>;
  for (const k of Object.keys(docs)) {
    if (k.startsWith(`ledger/${s.runId}`) || k.startsWith(`findings/${s.runId}`) || k.startsWith(`sweep/${s.runId}`)) delete docs[k];
  }
  const rv = s.reviewId;
  docs[`ledger/${s.runId}`] = {
    run_id: s.runId,
    next: 308,
    entries: {
      "SB-F306": legacyEntry("SB-F306", "anatomy", 12, "Neck too long for the head", rv),
      "SB-F307": legacyEntry("SB-F307", "framing", 47, FRAMING_MSG, rv, { originator: { role: "framing", session_id: null, review_id: rv } }),
    },
  };
  // The anatomy finding is NOT here: its write failed.
  docs[`findings/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: [
      legacyFinding("fd-306", "SB-F306", "anatomy", 12, "Neck too long for the head"),
      legacyFinding("fdmxuxpil11owbud7", "SB-F307", "framing", 47, FRAMING_MSG, { computed: true, computed_id: "drawn_shot:47:framing" }),
    ],
  };
  // Its sweep survives, carrying SB-F307, pane 97 still owed.
  docs[`sweep/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: [
      {
        finding_id: FID,
        ledger_id: "SB-F307",
        role: "anatomy",
        origin: 99,
        severity: "MAJOR",
        message: ANATOMY_MSG,
        fix: ANATOMY_FIX,
        left: { limit: 97, hits: [] },
        right: { limit: 99, hits: [] },
        answers: { "98": { same: false, note: "clean", linked: null, at: "x" } },
        created_at: "2026-12-19T21:39:00.000Z",
      },
    ],
  };
  docs[`room/${s.runId}`] = { counts: { general: 0 }, next_pr: 1 };
  expect(migrateRun(s.runId).state).toBe("migrated");
  const rvKey = `reviews/${s.runId}:${rv}`;
  docs[rvKey].roles.anatomy.status = "failed";
  docs[rvKey].roles.anatomy.sweep_owed = 1;
  const framingUid = (docs[`ledger/${s.runId}:idx:0`].rows as any[]).find((r) => r.id === "SB-F307").uid as string;
  return { ...s, framingUid, docs };
}

function postResume(id: string) {
  return post("/resume", { id, note: "" });
}

function restore(body: Record<string, unknown>, extra?: Record<string, unknown>) {
  return extra ? post("/restore-origin", body, extra) : post("/restore-origin", body);
}

/// Every document but the backups.
function withoutBackups(host: any): string {
  // A digest is a cache of the records (records.ts), rolled back or not.
  host = { docs: Object.fromEntries(Object.entries(host.docs).filter(([k]) => !k.startsWith("digest/"))) };
  return JSON.stringify(
    Object.keys(host.docs)
      .filter((k) => !k.startsWith("backup/") || !k.includes("/restore-"))
      .sort()
      .map((k) => [k, host.docs[k]]),
  );
}

afterEach(() => {
  restoreTesting.afterApply = null;
});

describe("the dangling-sweep shape", () => {
  it("the migration bound the surviving sweep item to framing's SB-F307", () => {
    const s = dangling();
    const item = s.docs[`sweep/${s.runId}:${s.reviewId}/${FID}`];
    expect(item).toMatchObject({ ledger_id: "SB-F307", ledger_uid: s.framingUid, origin: 99, role: "anatomy" });
    expect(s.docs[`findings/${s.runId}/${FID}`]).toBeUndefined();
  });

  it("the resume guard refuses, naming the finding, role, origin pane and label, writing nothing", () => {
    const s = dangling();
    const before = storeSnapshot(s.host);
    const r = postResume(s.runId);
    expect(r.status).toBeGreaterThanOrEqual(400);
    // Restore the finding, then put the sweep back on framing's uid by hand.
    expect(r.json.error).toMatch(/until a repair is made: anatomy sweep of finding fdmxuxpiit1s95hsm \(origin pane 99, label SB-F307\) has no finding record/);
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("the guard also refuses a sweep item whose finding exists but whose binding is another role's entry", () => {
    const s = dangling();
    // Restore the finding, then put the sweep back on framing's uid by hand.
    const applied = restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX });
    expect(applied.status).toBe(200);
    const key = `sweep/${s.runId}:${s.reviewId}/${FID}`;
    rput("sweep", key.slice("sweep/".length), { ...s.docs[key], ledger_id: "SB-F307", ledger_uid: s.framingUid });
    const r1 = s.docs[`reviews/${s.runId}:${s.reviewId}`];
    r1.roles.anatomy.status = "failed";
    const r = postResume(s.runId);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.json.error).toMatch(/anatomy sweep of finding fdmxuxpiit1s95hsm \(origin pane 99, label SB-F307\): it is bound to SB-F307 \(uid le_[0-9a-z]+\), framing pane 47's entry, not its own/);
  });
});

describe("sbr_audit on a missing origin", () => {
  it("answers missing_origin with the sweep items (current and backup) and the role, writing nothing", () => {
    const s = dangling();
    const before = storeSnapshot(s.host);
    const a = ok("sbr_audit", { run_id: s.runId, finding_id: FID }, USER);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(a.mapping).toMatchObject({
      finding_id: FID,
      verdict: "missing_origin",
      origin: { role: "anatomy", pane: 99, ledger_id: "SB-F307", ledger_uid: s.framingUid },
      display_id_owner: { display_id: "SB-F307", role: "framing", pane: 47, uid: s.framingUid },
      sweep_bound_to: { id: "SB-F307", role: "framing", pane: 47 },
    });
    expect(a.mapping.explanation).toMatch(/no finding record in any review/);
    expect(a.mapping.explanation).toMatch(/bound to that entry, not its own/);
    expect(a.current.findings).toEqual([]);
    expect(a.current.sweeps).toEqual([
      expect.objectContaining({ finding_id: FID, verdict: "missing_origin", role: "anatomy", origin: 99, ledger_id: "SB-F307", ledger_uid: s.framingUid, owed: [97], severity: "MAJOR", message: ANATOMY_MSG, fix: ANATOMY_FIX }),
    ]);
    expect(a.current.entries).toContainEqual(expect.objectContaining({ id: "SB-F307", role: "framing", pane: 47 }));
    expect(a.backup.present).toBe(true);
    expect(a.backup.findings).toEqual([]);
    expect(a.backup.sweeps).toEqual([expect.objectContaining({ finding_id: FID, verdict: "missing_origin", raw_ledger_id: "SB-F307", ledger_uid: null, owed: [97], message: ANATOMY_MSG })]);
    expect(a.role).toMatchObject({ role: "anatomy", state: "failed", session_id: reviewerSid("anatomy").sessionId, sweep_owed: 1 });
    expect(a.role.owed_sweep_panes).toEqual([{ finding_id: FID, ledger_id: "SB-F307", panes: [97] }]);
  });

  it("still errors for a finding no sweep names", () => {
    const s = dangling();
    const r = JSON.parse(
      dispatch("mcp.tool.invoke", { tool: "sbr_audit", arguments: { run_id: s.runId, finding_id: "nope" }, context: USER }),
    );
    expect(JSON.stringify(r)).toMatch(/finding nope is not in any review/);
  });
});

describe("POST restore-origin", () => {
  it("dry run: the exact finding, entry, next display id and sweep rebinding, and ZERO writes", () => {
    const s = dangling();
    const before = storeSnapshot(s.host);
    const r = restore({ id: s.runId, finding_id: FID, dry_run: true, box: BOX, evidence: "elbow joint reversed", source: SOURCE });
    expect(r.status).toBe(200);
    expect(storeSnapshot(s.host)).toBe(before);
    const d = r.json;
    expect(d).toMatchObject({ dry_run: true, writes: 0, role: "anatomy", review_id: s.reviewId, session_id: reviewerSid("anatomy").sessionId, display_id: "SB-F308", next_after: 309 });
    expect(d.uid).toMatch(/^le_[0-9a-f]{12}$/);
    expect(d.finding).toMatchObject({
      id: FID,
      role: "anatomy",
      pane: 99,
      severity: "MAJOR",
      message: ANATOMY_MSG,
      fix: ANATOMY_FIX,
      box: BOX,
      evidence: "elbow joint reversed",
      kind: null,
      computed: false,
      ledger_id: "SB-F308",
      ledger_uid: d.uid,
      session_id: reviewerSid("anatomy").sessionId,
      review_id: s.reviewId,
      created_at: "2026-12-19T21:39:00.000Z",
      unsaved_label: "SB-F307",
      provenance: { kind: "restored", source: SOURCE, from: "sweep item", by: "user:u1" },
    });
    expect(d.ledger_entry).toMatchObject({
      id: "SB-F308",
      uid: d.uid,
      aliases: [],
      status: "open",
      role: "anatomy",
      pane: 99,
      provenance: "restored",
      unsaved_label: "SB-F307",
      originator: { role: "anatomy", session_id: reviewerSid("anatomy").sessionId, review_id: s.reviewId },
    });
    expect(d.label).toMatchObject({ display_id: "SB-F307", owner: { uid: s.framingUid, role: "framing", pane: 47 }, recorded_as: "unsaved_label" });
    expect(d.sweep_rebinding).toEqual([
      { review_id: s.reviewId, finding_id: FID, from: { ledger_id: "SB-F307", ledger_uid: s.framingUid }, to: { ledger_id: "SB-F308", ledger_uid: d.uid }, owed: [97], answers_kept: 1 },
    ]);
    expect(d.checks).toHaveLength(5);
    expect(d.room_note).toMatch(/Restored by the owner/);
  });

  it("dry_run defaults to true", () => {
    const s = dangling();
    const before = storeSnapshot(s.host);
    const r = restore({ id: s.runId, finding_id: FID });
    expect(r.status).toBe(200);
    expect(r.json.dry_run).toBe(true);
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("apply: framing SB-F307 untouched, a new entry, the sweep rebound (answers kept), backup written, and the resume guard passes", () => {
    const s = dangling();
    const framingKey = `ledger/${s.runId}/${s.framingUid}`;
    const framingBefore = JSON.stringify(s.docs[framingKey]);
    const rowsBefore = (s.docs[`ledger/${s.runId}:idx:0`].rows as any[]).length;
    const r = restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX, evidence: "elbow joint reversed", source: SOURCE });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ applied: true, verified: true, display_id: "SB-F308" });
    const uid = r.json.uid as string;
    expect(JSON.stringify(s.docs[framingKey])).toBe(framingBefore);
    expect((s.docs[`ledger/${s.runId}:idx:0`].rows as any[]).length).toBe(rowsBefore + 1);
    expect(s.docs[`ledger/${s.runId}/${uid}`]).toMatchObject({ id: "SB-F308", role: "anatomy", pane: 99, provenance: "restored", unsaved_label: "SB-F307", aliases: [] });
    expect(s.docs[`findings/${s.runId}/${FID}`]).toMatchObject({ id: FID, ledger_uid: uid, ledger_id: "SB-F308" });
    const item = s.docs[`sweep/${s.runId}:${s.reviewId}/${FID}`];
    expect(item).toMatchObject({ ledger_id: "SB-F308", ledger_uid: uid, answers: { "98": { same: false, note: "clean", linked: null, at: "x" } } });
    expect(s.docs[`room/${s.runId}:${uid}`].posts[0]).toMatchObject({ kind: "system", text: expect.stringMatching(/Restored by the owner/) });
    expect(s.docs[`room/${s.runId}`].counts[uid]).toBe(1);
    expect(r.json.backup).toMatch(new RegExp(`^backup/${s.runId}/restore-`));
    expect(Object.keys(s.docs).some((k) => k.startsWith(r.json.backup))).toBe(true);
    expect(Object.keys(s.docs).some((k) => k.startsWith(`intent/`))).toBe(false);

    const a = ok("sbr_audit", { run_id: s.runId, finding_id: FID }, USER);
    expect(a.mapping.verdict).toBe("bound_to_own_entry");
    expect(a.current.sweeps[0]).toMatchObject({ ledger_uid: uid, owed: [97] });
    // Framing's SB-F307 audit: unchanged owner, the restored finding not among its findings.
    const fr = ok("sbr_audit", { run_id: s.runId, display_id: "SB-F307" }, USER);
    expect(fr.mapping.display_id_owner).toMatchObject({ uid: s.framingUid, role: "framing", pane: 47 });
    expect(fr.mapping.findings.map((x: any) => x.finding_id)).toEqual(["fdmxuxpil11owbud7"]);

    const res = postResume(s.runId);
    expect(res.json.error ?? "").not.toMatch(/repair is made/);
    expect(res.status).toBe(200);
  });

  it("is idempotent: applying again is a no-op", () => {
    const s = dangling();
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX }).status).toBe(200);
    const before = storeSnapshot(s.host);
    const again = restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ applied: false, already_restored: true, display_id: "SB-F308" });
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("refuses an existing finding record, an unknown sweep, an unknown role session and a bad box, writing nothing", () => {
    const s = dangling();
    const before = storeSnapshot(s.host);
    expect(restore({ id: s.runId, finding_id: "fd-306", dry_run: false }).json.error).toMatch(/already has a finding record/);
    expect(restore({ id: s.runId, finding_id: "fd-none", dry_run: false }).json.error).toMatch(/no sweep item .* names finding fd-none/);
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false, box: [0.4, 0.3, 2, 0.25] }).json.error).toMatch(/box\[2\] is 2; it must be in 0–1/);
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false, box: [0.4, 0.3] }).json.error).toMatch(/box must be \[x, y, w, h\]/);
    expect(restore({ id: s.runId, finding_id: FID, dry_run: "no" }).json.error).toMatch(/dry_run must be true or false/);
    expect(restore({ id: s.runId, finding_id: FID, extra: 1 }).json.error).toMatch(/unknown argument extra/);
    expect(storeSnapshot(s.host)).toBe(before);

    s.docs[`reviews/${s.runId}:${s.reviewId}`].roles.anatomy.session_id = null;
    const snap = storeSnapshot(s.host);
    const r = restore({ id: s.runId, finding_id: FID, dry_run: false });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/role anatomy has no session .*the original reviewer is unknown/);
    expect(storeSnapshot(s.host)).toBe(snap);
  });

  it("a verification mismatch rolls every touched document back", () => {
    const s = dangling();
    const before = withoutBackups(s.host);
    restoreTesting.afterApply = (runId) => {
      const item = readSweepItems(runId, s.reviewId).items.find((i: any) => i.finding_id === FID);
      rput("sweep", sweepItemKey(runId, s.reviewId, FID), { ...item, answers: {} });
    };
    const r = restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/failed verification and was rolled back from backup\/.*\/restore-.*changed its answers or window/);
    expect(withoutBackups(s.host)).toBe(before);
    expect(s.docs[`findings/${s.runId}/${FID}`]).toBeUndefined();
  });

  it("is refused to a session (401) and to a request without the owner", () => {
    const s = dangling();
    const before = storeSnapshot(s.host);
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false }, { user: { id: "u1" }, session_id: "s1" }).status).toBe(401);
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false }, { context: { sessionId: "rev-anatomy-1" }, user: { id: "u1" } }).status).toBe(401);
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false }, {}).status).toBe(401);
    expect(storeSnapshot(s.host)).toBe(before);
  });
});

describe("GET run repair_needed", () => {
  it("lists the dangling sweep (read-only, within the GET run read budget) and clears after the restore", () => {
    const s = dangling();
    get("/run", `id=${s.runId}`); // builds the digests, once
    const m = countReads(() => get("/run", `id=${s.runId}`));
    expect(m.out.status).toBe(200);
    // GET run ticks the run's clock; the repair check itself writes nothing.
    expect(m.reads).toBeLessThanOrEqual(40);
    const rn = m.out.json.repair_needed;
    expect(rn).toEqual([
      {
        kind: "missing_origin",
        review_id: s.reviewId,
        finding_id: FID,
        role: "anatomy",
        pane: 99,
        pane_label: null,
        label: "SB-F307",
        label_owner: { id: "SB-F307", role: "framing", pane: 47 },
        owed: [97],
      },
    ]);

    expect(restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX, source: SOURCE }).status).toBe(200);
    const after = get("/run", `id=${s.runId}`);
    expect(after.json.repair_needed).toEqual([]);
  });

  it("names a mis-bound sweep as mis_bound", () => {
    const s = dangling();
    expect(restore({ id: s.runId, finding_id: FID, dry_run: false, box: BOX }).status).toBe(200);
    const key = `sweep/${s.runId}:${s.reviewId}/${FID}`;
    rput("sweep", key.slice("sweep/".length), { ...s.docs[key], ledger_id: "SB-F307", ledger_uid: s.framingUid });
    const r = get("/run", `id=${s.runId}`);
    expect(r.json.repair_needed).toEqual([expect.objectContaining({ kind: "mis_bound", finding_id: FID, role: "anatomy", pane: 99, owed: [97] })]);
  });

  it("is empty on a healthy run", () => {
    const s = seedReviewing({ roles: ["anatomy"] });
    expect(get("/run", `id=${s.runId}`).json.repair_needed).toEqual([]);
  });
});
