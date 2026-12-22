// What two calls writing one index at once lost before 1.10.0, and its repair
// (lost.ts, restore.ts, repairTools.ts `sbr_repair_findings`; docs/WRITER.md,
// Repair Tools): by hand, shape by shape, and on a run a real race broke.

import { afterEach, describe, expect, it } from "vitest";
import { getFindings, ledgerRows } from "../src/records";
import { getLedger, putRun } from "../src/store";
import { getSweeps } from "../src/sweep";
import { hostCalls, setHandlers } from "./fakeHost";
import { storeSnapshot } from "./legacySeed";
import { Race, losses, nothingTold } from "./race";
import { USER, err, ok, reviewerSid, run, seedReviewing } from "./seed";

const LABELS = Array.from({ length: 24 }, (_, i) => `S4-${String(i + 1).padStart(2, "0")}`);
const BY = "repair by session user-1";

interface Lost {
  s: ReturnType<typeof seedReviewing>;
  docs: Record<string, any>;
  file: (role: string, pane: number, message: string) => any;
}

function seeded(roles = ["dialogue", "coverage", "geospatial"]): Lost {
  const s = seedReviewing({ roles, labels: LABELS });
  sessions(s.host);
  for (const role of roles) ok("sbr_brief", { review_id: s.reviewId, role }, reviewerSid(role));
  const file = (role: string, pane: number, message: string) => ok("sbr_finding", { pane, severity: "MAJOR", message, evidence: "seen", fix: "fix it", box: [0.1, 0.1, 0.2, 0.2] }, reviewerSid(role));
  return { s, docs: s.host.docs as Record<string, any>, file };
}

function sessions(host: any): void {
  host.handlers.peckboard_list_sessions_brief = () => ({ sessions: ["user-1", "s1", ...["dialogue", "coverage", "geospatial"].map((r) => reviewerSid(r).sessionId)].map((session_id) => ({ session_id, parent_session_id: null })) });
}

/// Take a row out of an index, as the call that wrote over it did.
function dropRow(docs: Record<string, any>, base: string, field: string, id: string): void {
  for (let n = 0; docs[`${base}:idx:${n}`]; n++) docs[`${base}:idx:${n}`].rows = docs[`${base}:idx:${n}`].rows.filter((r: any) => r[field] !== id);
}
/// Digests are caches: a run may have lost those rows too.
function dropDigests(docs: Record<string, any>): void {
  for (const k of Object.keys(docs)) if (k.startsWith("digest/")) delete docs[k];
}

function quiet(l: Lost, tool: string, args: Record<string, unknown>): any {
  const before = storeSnapshot(l.s.host);
  const r = ok(tool, args, USER);
  expect(storeSnapshot(l.s.host), `${tool} wrote on a dry run`).toBe(before);
  return r;
}

/// The dry run, then steps until done.
function repairAll(l: Lost): { dry: any; steps: any[] } {
  const dry = quiet(l, "sbr_repair_findings", { run_id: l.s.runId });
  const steps: any[] = [];
  let confirm = dry.confirm;
  while (confirm) {
    const r = ok("sbr_repair_findings", { run_id: l.s.runId, dry_run: false, confirm }, USER);
    steps.push(r);
    confirm = r.confirm;
    expect(steps.length).toBeLessThan(100);
  }
  expect(steps[steps.length - 1].done).toBe(true);
  return { dry, steps };
}

const verdict = (l: Lost, finding_id: string) => quiet(l, "sbr_audit", { run_id: l.s.runId, finding_id }).mapping;

describe("a finding that is stored but lost its index row", () => {
  it("is named by the check and the audit, and gets its row back unchanged; twice changes nothing", () => {
    const l = seeded();
    const f = l.file("coverage", 9, "The wide shot of the hall is missing");
    l.file("dialogue", 3, "Line three has no balloon");
    const key = `findings/${l.s.runId}/${f.finding.id}`;
    const record = JSON.stringify(l.docs[key]);
    dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
    dropDigests(l.docs);
    const check = quiet(l, "sbr_repair_check", { run_id: l.s.runId });
    expect(check.problems.map((p: any) => p.problem)).toEqual(["lost_findings", "missing_origin"]);
    expect(check.problems[0].fix).toContain("sbr_repair_findings");
    expect(check.problems[1].text).toMatch(/is stored, but lost its place/);
    expect(verdict(l, f.finding.id)).toMatchObject({ verdict: "lost_index_row", explanation: expect.stringMatching(/the finding lost the row/) });

    const one = quiet(l, "sbr_restore_origin", { run_id: l.s.runId, finding_id: f.finding.id });
    expect(one).toMatchObject({ action: "reindexed", display_id: f.finding.ledger_id, label: null });
    const done = ok("sbr_restore_origin", { run_id: l.s.runId, finding_id: f.finding.id, dry_run: false, confirm: one.confirm }, USER);
    expect(done).toMatchObject({ applied: true, verified: true, action: "reindexed" });
    expect(JSON.stringify(l.docs[key])).toBe(record);
    expect(getFindings(l.s.runId, l.s.reviewId).map((x) => x.id)).toContain(f.finding.id);
    expect(Object.keys(getLedger(l.s.runId).entries)).toHaveLength(2);
    expect(verdict(l, f.finding.id).verdict).toBe("bound_to_own_entry");
    expect(quiet(l, "sbr_repair_check", { run_id: l.s.runId })).toMatchObject({ ok: true });
    expect(quiet(l, "sbr_repair_findings", { run_id: l.s.runId })).toMatchObject({ done: true, nothing_to_do: true });
  });
});

describe("a finding never saved whose own ledger entry is there", () => {
  /// The live shape (change review 3, coverage pane 21).
  const broken = () => {
    const l = seeded();
    const f = l.file("coverage", 9, "The wide shot of the hall is missing");
    const uid = l.docs[`findings/${l.s.runId}/${f.finding.id}`].ledger_uid;
    delete l.docs[`findings/${l.s.runId}/${f.finding.id}`];
    dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
    dropDigests(l.docs);
    return { l, fid: f.finding.id as string, lid: f.finding.ledger_id as string, uid: uid as string };
  };

  it("is recreated from the sweep and bound to it: no second entry, no new id, box and evidence left empty and said so", () => {
    const { l, fid, lid, uid } = broken();
    const entry = JSON.stringify(l.docs[`ledger/${l.s.runId}/${uid}`]);
    expect(verdict(l, fid)).toMatchObject({ verdict: "missing_origin", own_entry: { uid, id: lid, indexed: true }, explanation: expect.stringMatching(/binds it to that entry/) });
    const dry = quiet(l, "sbr_repair_findings", { run_id: l.s.runId });
    expect(dry).toMatchObject({ repairs: 1, by_action: { bind_finding: 1 }, listed: [{ id: fid, ledger_id: lid, new_id: false }] });
    const { steps } = repairAll(l);
    expect(steps[0]).toMatchObject({ repaired: 1, items: [{ action: "bind_finding", display_id: lid }] });
    const f = l.docs[`findings/${l.s.runId}/${fid}`];
    expect(f).toMatchObject({ id: fid, ledger_id: lid, ledger_uid: uid, role: "coverage", pane: 9, message: "The wide shot of the hall is missing", box: null, evidence: "", provenance: { kind: "restored", by: BY, missing: ["box", "evidence"] } });
    expect(JSON.stringify(l.docs[`ledger/${l.s.runId}/${uid}`])).toBe(entry);
    expect(ledgerRows(l.s.runId)).toHaveLength(1);
    expect(losses(l.s.runId, l.s.reviewId, nothingTold(), l.docs)).toEqual([]);
  });

  it("also without the uid on the sweep item: by role, pane, message and originator session, never by the pane alone", () => {
    const { l, fid, uid } = broken();
    const k = `sweep/${l.s.runId}:${l.s.reviewId}/${fid}`;
    delete l.docs[k].ledger_uid;
    expect(quiet(l, "sbr_restore_origin", { run_id: l.s.runId, finding_id: fid })).toMatchObject({ action: "bound", uid });
    l.docs[`ledger/${l.s.runId}/${uid}`].originator.session_id = "someone-else";
    expect(quiet(l, "sbr_restore_origin", { run_id: l.s.runId, finding_id: fid }).action).toBe("restored");
  });
});

describe("a display id that now belongs to another role's entry", () => {
  it("the lost entry keeps its uid and record under a new id; its finding, sweep and links follow; the other entry is untouched", () => {
    const l = seeded();
    const f = l.file("dialogue", 6, "The line is in the wrong mouth");
    const hit = ok("sbr_sweep", { finding_id: f.finding.id, pane: 7, same: true }, reviewerSid("dialogue"));
    const uid = l.docs[`findings/${l.s.runId}/${f.finding.id}`].ledger_uid;
    const linked = ledgerRows(l.s.runId).find((r) => r.id === hit.linked_ledger_id)!.uid;
    // Both rows lost, and both ids given to geospatial entries since.
    for (const u of [uid, linked]) dropRow(l.docs, `ledger/${l.s.runId}`, "uid", u);
    l.docs[`ledger/${l.s.runId}`].next = 1;
    const other = l.file("geospatial", 15, "The door opens the wrong way");
    const second = l.file("geospatial", 20, "The window faces the corridor");
    expect([other.finding.ledger_id, second.finding.ledger_id]).toEqual([f.finding.ledger_id, hit.linked_ledger_id]);
    dropDigests(l.docs);
    const theirs = JSON.stringify(Object.values(getLedger(l.s.runId).entries));

    const { steps } = repairAll(l);
    expect(steps.flatMap((x) => x.items).map((i: any) => i.action)).toEqual(["index_entry", "index_entry"]);
    const entries = getLedger(l.s.runId).entries;
    expect(JSON.stringify([entries[other.finding.ledger_id], entries[second.finding.ledger_id]])).toBe(theirs);
    const mine = l.docs[`ledger/${l.s.runId}/${uid}`];
    expect(mine).toMatchObject({ role: "dialogue", pane: 6, unsaved_label: f.finding.ledger_id });
    expect(entries[mine.id].uid).toBe(uid);
    expect(l.docs[`findings/${l.s.runId}/${f.finding.id}`].ledger_id).toBe(mine.id);
    const sweep = getSweeps(l.s.runId, l.s.reviewId).items.find((i) => i.finding_id === f.finding.id)!;
    expect(sweep.ledger_id).toBe(mine.id);
    expect(sweep.answers["7"].linked).toBe(l.docs[`ledger/${l.s.runId}/${linked}`].id);
    expect(new Set(ledgerRows(l.s.runId).map((r) => r.id)).size).toBe(4);
    expect(losses(l.s.runId, l.s.reviewId, nothingTold(), l.docs)).toEqual([]);
    expect(quiet(l, "sbr_repair_check", { run_id: l.s.runId })).toMatchObject({ ok: true });
  });

  it("with neither finding nor entry stored, the finding is restored under a new id, as sbr_restore_origin does", () => {
    const l = seeded();
    const f = l.file("dialogue", 6, "The line is in the wrong mouth");
    const uid = l.docs[`findings/${l.s.runId}/${f.finding.id}`].ledger_uid;
    delete l.docs[`findings/${l.s.runId}/${f.finding.id}`];
    delete l.docs[`ledger/${l.s.runId}/${uid}`];
    dropRow(l.docs, `ledger/${l.s.runId}`, "uid", uid);
    dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
    l.docs[`ledger/${l.s.runId}`].next = 1;
    dropDigests(l.docs);
    const other = l.file("geospatial", 15, "The door opens the wrong way");
    expect(other.finding.ledger_id).toBe(f.finding.ledger_id);
    const { dry } = repairAll(l);
    expect(dry.by_action).toEqual({ restore_finding: 1 });
    expect(l.docs[`findings/${l.s.runId}/${f.finding.id}`]).toMatchObject({ role: "dialogue", ledger_id: "SB-F002", unsaved_label: "SB-F001" });
    expect(getLedger(l.s.runId).entries["SB-F001"].role).toBe("geospatial");
  });
});

describe("sbr_repair_findings", () => {
  for (const status of ["needs-owner", "cancelled", "failed", "reviewing"] as const) {
    it(`works on a ${status} run, changes no status, and wakes nobody`, () => {
      const l = seeded();
      const f = l.file("coverage", 9, "The wide shot of the hall is missing");
      dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
      putRun({ ...run(l.s.runId), status, ...(status === "needs-owner" ? { owner_reason: "3 change reviews have run (round cap 3)" } : {}) });
      l.s.host.sent.length = 0;
      expect(quiet(l, "sbr_repair_check", { run_id: l.s.runId }).problems[0].problem).toBe("lost_findings");
      repairAll(l);
      expect(run(l.s.runId).status).toBe(status);
      expect(getLedger(l.s.runId).entries[f.finding.ledger_id].status).toBe("open");
      expect(l.s.host.sent).toEqual([]);
      expect(losses(l.s.runId, l.s.reviewId, nothingTold(), l.docs)).toEqual([]);
    });
  }

  it("needs the token of its dry run; one repair that fails is rolled back, named, and does not stop the rest", () => {
    const l = seeded();
    const a = l.file("coverage", 9, "The wide shot of the hall is missing");
    const b = l.file("dialogue", 3, "Line three has no balloon");
    for (const f of [a, b]) dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
    expect(err("sbr_repair_findings", { run_id: l.s.runId, dry_run: false }, USER)).toMatch(/run the dry run first/);
    const { confirm } = quiet(l, "sbr_repair_findings", { run_id: l.s.runId });
    // The entry of one is gone for good.
    delete l.docs[`ledger/${l.s.runId}/${l.docs[`findings/${l.s.runId}/${a.finding.id}`].ledger_uid}`];
    l.file("geospatial", 20, "The window faces the corridor");
    const before = storeSnapshot(l.s.host);
    expect(err("sbr_repair_findings", { run_id: l.s.runId, dry_run: false, confirm }, USER)).toMatch(/run the dry run again/);
    expect(storeSnapshot(l.s.host)).toBe(before);
    const { steps } = repairAll(l);
    const last = steps[steps.length - 1];
    expect(steps[0].items.map((i: any) => i.id)).toEqual([b.finding.id]);
    expect(last).toMatchObject({ done: true, left: 1, failed: [{ id: a.finding.id, error: expect.stringMatching(/its ledger entry .* is not/) }], next: expect.stringMatching(/Tell the owner/) });
    expect(getFindings(l.s.runId, l.s.reviewId).map((f) => f.id)).toContain(b.finding.id);
  });

  it("finds a finding whose every row is gone (its own, its sweep's and its entry's), which the check cannot", () => {
    const l = seeded();
    const f = l.file("coverage", 9, "The wide shot of the hall is missing");
    const g = l.file("dialogue", 3, "Line three has no balloon");
    const uid = l.docs[`findings/${l.s.runId}/${f.finding.id}`].ledger_uid;
    dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
    dropRow(l.docs, `sweep/${l.s.runId}:${l.s.reviewId}`, "fid", f.finding.id);
    dropRow(l.docs, `ledger/${l.s.runId}`, "uid", uid);
    dropDigests(l.docs);
    expect(quiet(l, "sbr_repair_check", { run_id: l.s.runId })).toMatchObject({ ok: true, notes: [expect.stringMatching(/dry run of sbr_repair_findings/)] });
    const { dry, steps } = repairAll(l);
    expect(dry.by_action).toEqual({ index_entry: 1, index_sweep: 1, index_finding: 1 });
    expect(steps).toHaveLength(1);
    expect(losses(l.s.runId, l.s.reviewId, nothingTold(), l.docs)).toEqual([]);
    expect(Object.keys(getLedger(l.s.runId).entries).sort()).toEqual([f.finding.ledger_id, g.finding.ledger_id].sort());
  });

  it("goes in bounded steps, each with the next token, and takes only keys from a listing", () => {
    const l = seeded();
    const fids: string[] = [];
    for (let n = 0; n < 45; n++) fids.push(l.file(["dialogue", "coverage", "geospatial"][n % 3], n % 24, `${"abcdefghijklmnopqrstuvwxyz"[n % 26].repeat(6)} ${"zyxwvutsrqponmlkjihgfedcba"[Math.floor(n / 2) % 26].repeat(5)} is wrong here`).finding.id);
    for (const fid of fids) dropRow(l.docs, `findings/${l.s.runId}:${l.s.reviewId}`, "fid", fid);
    dropDigests(l.docs);
    hostCalls.length = 0;
    const { dry, steps } = repairAll(l);
    expect(dry.repairs).toBe(45);
    expect(steps.map((x) => x.repaired)).toEqual([20, 20, 5]);
    expect(steps.map((x) => x.left)).toEqual([25, 5, 0]);
    // The dry run, each step's start, and once more at the end.
    const lists = (c: string) => hostCalls.filter((x) => x.name === "peckboard_store_list" && x.input.collection === c).length;
    expect(lists("findings")).toBeLessThanOrEqual(5);
    for (const c of ["room", "backup", "digest"]) expect(lists(c)).toBe(0);
    expect(new Set(getFindings(l.s.runId, l.s.reviewId).map((f) => f.id))).toEqual(new Set(fids));
  });
});

describe("a run a real race broke", () => {
  let race: Race | null = null;
  afterEach(async () => race?.stop());

  it("every record that is stored is found and shown again, each under its own id, and the counts are right", async () => {
    const l = seeded();
    // The store gives the lock to everybody: 1.8.6 again.
    race = await Race.start(l.s.host.handlers, 3, 77, true);
    const r = race;
    const words = "amber birch cedar delta ember fjord grove heron islet jetty".split(" ");
    const filed: { fid: string; role: string; pane: number }[] = [];
    await Promise.all(
      ["dialogue", "coverage", "geospatial"].map(async (role) => {
        for (let k = 0; k < 6; k++) {
          const pane = (k * 7 + 1) % 24;
          const f = await r.ok("sbr_finding", { pane, severity: "MAJOR", message: `${role} ${words[k]} ${words[9 - k]} is wrong` }, reviewerSid(role).sessionId);
          filed.push({ fid: f.finding.id, role, pane });
        }
      }),
    );
    setHandlers(l.s.host.handlers);
    const broken = losses(l.s.runId, l.s.reviewId, nothingTold(), l.docs);
    expect(broken.length).toBeGreaterThan(5);
    repairAll(l);
    expect(losses(l.s.runId, l.s.reviewId, nothingTold(), l.docs)).toEqual([]);
    const shown = new Map(getFindings(l.s.runId, l.s.reviewId).map((f) => [f.id, f]));
    const entries = getLedger(l.s.runId).entries;
    for (const f of filed) {
      const rec = shown.get(f.fid)!;
      expect(rec, `finding ${f.fid}`).toMatchObject({ role: f.role, pane: f.pane });
      expect(entries[rec.ledger_id]).toMatchObject({ uid: rec.ledger_uid, role: f.role, pane: f.pane });
    }
    expect(Object.keys(entries)).toHaveLength(filed.length);
  }, 60_000);
});
