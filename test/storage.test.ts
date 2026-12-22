// Phase A, safe storage and identity (docs/WRITER.md, Storage and Identity):
// per-item records with sharded indexes, permanent uids, allocate-first
// idempotent writes with intents and their repair, loud storage errors that
// pause the run, the computed-finding originator, legacy runs that stay
// read-only until the owner migrates them, and resume after it. Every test
// runs on the fake host; nothing live.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { type FindingInput, recordFinding, tick } from "../src/flow";
import { fingerprint } from "../src/rules";
import {
  INDEX_SHARD_BYTES,
  beginStorageScope,
  endStorageScope,
  findingRows,
  ledgerRows,
  pendingIntents,
  repairIntents,
  reservationKey,
  reserveLedgerRow,
} from "../src/records";
import { migrateRun, readBackupDoc } from "../src/migrate";
import { LEGACY_MESSAGE } from "../src/legacy";
import { getRound } from "../src/fixdesk";
import { planSweep } from "../src/sweep";
import {
  DOC_BUDGET_BYTES,
  docBytes,
  getFindings,
  getLedger,
  getReview,
  getRun,
  putReview,
  putRun,
} from "../src/store";
import { LIMITS, type Finding } from "../src/types";
import { setHandlers } from "./fakeHost";
import { USER, call, ok, reviewerSid, run, seedReviewing } from "./seed";
import { get, legacyRun, post, runDocKeys, snapshot, storeSnapshot } from "./legacySeed";
import { API } from "../src/http";

// ── Helpers ─────────────────────────────────────────────────────────────────

function text(prefix: string, max: number): string {
  const s = `${prefix} `;
  return (s + "word ".repeat(Math.ceil(max / 5))).slice(0, max);
}

function input(i: number, extra: Partial<FindingInput> = {}): FindingInput {
  return {
    role: "dialogue",
    pane: i % 5,
    severity: "MAJOR",
    message: text(`issue ${i} pane line`, LIMITS.message),
    evidence: text(`evidence ${i}`, LIMITS.evidence),
    fix: text(`fix ${i}`, LIMITS.fix),
    computed: false,
    ...extra,
  };
}


/// Consistency of the run's records: no intent left, every indexed finding
/// stored and linked to a stored entry, display ids unique.
function assertConsistent(runId: string, reviewId: string): void {
  expect(pendingIntents(runId)).toEqual([]);
  const ledger = getLedger(runId);
  const uids = new Set(Object.values(ledger.entries).map((e) => e.uid));
  const rows = ledgerRows(runId);
  expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  expect(new Set(rows.map((r) => r.uid)).size).toBe(rows.length);
  const frows = findingRows(runId, reviewId);
  const found = getFindings(runId, reviewId);
  expect(found.length).toBe(frows.length);
  for (const f of found) expect(uids.has(f.ledger_uid)).toBe(true);
}

// ── 1. Scale ────────────────────────────────────────────────────────────────

describe("per-item records at scale", () => {
  it("holds 1,050 ledger entries and findings with max-length text and 200 sweeps, no document near the budget", () => {
    const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, reviewerSid("dialogue"));
    const N = 1050;
    beginStorageScope();
    try {
      for (let i = 0; i < N; i++) {
        const r = run(s.runId);
        const rv = getReview(s.runId, s.reviewId)!;
        recordFinding(r, rv, input(i), i < 200 ? (f) => planSweep(r, rv, f)?.ops ?? [] : undefined);
      }
    } finally {
      endStorageScope();
    }
    const ledger = getLedger(s.runId);
    expect(Object.keys(ledger.entries)).toHaveLength(N);
    expect(getFindings(s.runId, s.reviewId)).toHaveLength(N);
    expect(Object.keys(ledger.entries)).toContain("SB-F1050");
    // Indexes are sharded; nothing grows past a fraction of the budget.
    expect(Object.keys(s.host.docs).filter((k) => k.startsWith(`ledger/${s.runId}:idx:`)).length).toBeGreaterThan(1);
    let biggest = 0;
    let biggestIndex = 0;
    for (const k of runDocKeys(s.host, s.runId)) {
      const b = docBytes(s.host.docs[k]);
      biggest = Math.max(biggest, b);
      if (k.includes(":idx:")) biggestIndex = Math.max(biggestIndex, b);
    }
    expect(biggestIndex).toBeLessThanOrEqual(INDEX_SHARD_BYTES);
    // The largest document of the run (its activity log) stays far below the budget.
    expect(biggest).toBeLessThan(DOC_BUDGET_BYTES / 2);
    const sweeps = Object.keys(s.host.docs).filter((k) => k.startsWith(`sweep/${s.runId}:${s.reviewId}/`));
    expect(sweeps.length).toBe(200);
    assertConsistent(s.runId, s.reviewId);
  }, 120_000);
});

// ── 2. Allocate first, idempotently; intents and their repair ──────────────

describe("allocate first and repair", () => {
  it("a retry with the same key returns the recorded finding: no second row, no new id", () => {
    const s = seedReviewing();
    const first = recordFinding(run(s.runId), getReview(s.runId, s.reviewId)!, input(1));
    const again = recordFinding(run(s.runId), getReview(s.runId, s.reviewId)!, input(1));
    expect(again.id).toBe(first.id);
    expect(again.ledger_id).toBe(first.ledger_id);
    expect(getFindings(s.runId, s.reviewId)).toHaveLength(1);
    expect(ledgerRows(s.runId)).toHaveLength(1);
  });

  it("a reservation left by a crashed call is reused, never a second id", () => {
    const s = seedReviewing();
    const inp = input(7);
    const rk = reservationKey(s.reviewId, inp.role, fingerprint(inp.role, inp.pane, inp.message), null);
    const { row } = reserveLedgerRow(s.runId, rk);
    // The crash: nothing else was written. The id is held, not reused.
    expect(Object.keys(getLedger(s.runId).entries)).toHaveLength(0);
    expect(reserveLedgerRow(s.runId, rk).created).toBe(false);
    const f = recordFinding(run(s.runId), getReview(s.runId, s.reviewId)!, inp);
    expect(f.ledger_id).toBe(row.id);
    expect(f.ledger_uid).toBe(row.uid);
    expect(ledgerRows(s.runId)).toHaveLength(1);
    const other = recordFinding(run(s.runId), getReview(s.runId, s.reviewId)!, input(8));
    expect(other.ledger_id).not.toBe(row.id);
  });

  it("a throw injected between every pair of writes leaves a state repairIntents makes consistent", () => {
    const s = seedReviewing();
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, reviewerSid("dialogue"));
    const base = s.host.handlers.peckboard_store_put;
    // Count the writes of one finding with its sweep.
    let puts = 0;
    setHandlers({ ...s.host.handlers, peckboard_store_put: (x: any) => (puts++, base(x)) });
    const r0 = run(s.runId);
    const rv0 = getReview(s.runId, s.reviewId)!;
    recordFinding(r0, rv0, input(100), (f) => planSweep(r0, rv0, f)?.ops ?? []);
    const total = puts;
    expect(total).toBeGreaterThan(5);

    let injected = 0;
    for (let k = 1; k <= total; k++) {
      let n = 0;
      let failedOn = "";
      setHandlers({
        ...s.host.handlers,
        peckboard_store_put: (x: any) => {
          n++;
          if (n === k) {
            failedOn = `${x.collection}/${x.key}`;
            throw new Error("injected store failure");
          }
          return base(x);
        },
      });
      const inp = input(200 + k);
      const r = run(s.runId);
      const rv = getReview(s.runId, s.reviewId)!;
      let threw = false;
      try {
        recordFinding(r, rv, inp, (f) => planSweep(r, rv, f)?.ops ?? []);
      } catch (e) {
        threw = true;
        expect(String((e as Error).message)).toMatch(/^storage:/);
      }
      // The first call wrote a few one-off documents (index heads); a later
      // The first call wrote a few one-off documents (index heads); a later
      // one may make fewer writes than k, and then nothing was injected. The
      // ledger head only caches what the shards say: its failure is absorbed.
      // So is a digest's: it is built again from the records.
      expect(threw || n < k || failedOn === `ledger/${s.runId}` || failedOn.startsWith("digest/")).toBe(true);
      if (threw) injected++;
      repairIntents(s.runId);
      assertConsistent(s.runId, s.reviewId);
      // The retry completes it exactly once, under one id.
      const before = ledgerRows(s.runId).length;
      const f = recordFinding(run(s.runId), getReview(s.runId, s.reviewId)!, inp);
      const mine = getFindings(s.runId, s.reviewId).filter((x) => x.message === f.message);
      expect(mine).toHaveLength(1);
      // A reservation the failed call made is reused (no second id); only a
      // failure of the reservation write itself leaves the retry to reserve.
      expect(ledgerRows(s.runId).length).toBeLessThanOrEqual(before + 1);
      expect(Object.keys(getLedger(s.runId).entries).length).toBe(ledgerRows(s.runId).length);
      expect(getLedger(s.runId).entries[f.ledger_id]?.uid).toBe(f.ledger_uid);
      assertConsistent(s.runId, s.reviewId);
    }
    expect(injected).toBeGreaterThan(5);
  });
});

// ── 3. Storage errors pause the run; no role is failed ──────────────────────

describe("storage errors", () => {
  it("a storage error returns storage:, pauses the run (kind storage) and does not fail the role", () => {
    const s = seedReviewing();
    const sid = reviewerSid("dialogue");
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, sid);
    ok("sbr_pane_start", { pane: 0 }, sid);
    const base = s.host.handlers.peckboard_store_put;
    setHandlers({
      ...s.host.handlers,
      peckboard_store_put: (x: any) => {
        if (x.collection === "findings") throw new Error("disk full");
        return base(x);
      },
    });
    const r = call("sbr_finding", { pane: 0, severity: "MAJOR", message: "Line 3 has no pane" }, sid);
    expect(r.error).toMatch(/^storage:/);
    expect(r.storage).toBe(true);
    const paused = run(s.runId);
    expect(paused.status).toBe("needs-owner");
    expect(paused.owner_pause?.kind).toBe("storage");
    expect(paused.owner_reason).toMatch(/storage/);
    // Silent turns while paused: never nudged into failure.
    for (let i = 0; i < 4; i++) dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
    expect(getReview(s.runId, s.reviewId)!.roles.dialogue.status).not.toBe("failed");
    // The session's own progress does not lift a storage pause.
    expect(run(s.runId).status).toBe("needs-owner");
    // The owner resumes once storage works again.
    setHandlers(s.host.handlers);
    const res = post("/resume", { id: s.runId, note: "disk freed" });
    expect(res.status).toBe(200);
    expect(res.json.run.status).toBe("reviewing");
    ok("sbr_finding", { pane: 0, severity: "MAJOR", message: "Line 3 has no pane" }, sid);
  });

  it("a document over the budget is a storage error, not a generic one", () => {
    const s = seedReviewing();
    const huge = "x".repeat(DOC_BUDGET_BYTES + 10);
    expect(() => putRun({ ...run(s.runId), now: huge })).toThrow(/^storage:/);
  });
});

// ── 4. The originator of a computed finding ─────────────────────────────────

describe("computed findings and their originator", () => {
  function computed(s: ReturnType<typeof seedReviewing>, i: number): Finding {
    return recordFinding(run(s.runId), getReview(s.runId, s.reviewId)!, input(i, { computed: true, computed_id: `check:${i}` }));
  }

  it("an unconfirmed computed entry has no originator and routes to the owner", () => {
    const s = seedReviewing();
    const f = computed(s, 1);
    const e = getLedger(s.runId).entries[f.ledger_id];
    expect(e.provenance).toBe("computed");
    expect(e.originator?.session_id).toBeNull();
    const r = ok("sbr_ledger_update", { run_id: s.runId, ledger_id: f.ledger_id, status: "fixed", note: "redrawn" }, { sessionId: "fr-1" });
    expect(r.applied).toBe(false);
    const after = getLedger(s.runId).entries[f.ledger_id];
    expect(after.status).toBe("needs-decision");
    expect(after.pending_resolution?.escalated).toMatch(/no authorised originator/);
  });

  it("the owning role's reviewer confirms it in sbr_report and becomes its originator", () => {
    const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
    const f = computed(s, 2);
    const dl = reviewerSid("dialogue");
    const an = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, dl);
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, an);
    // Another role cannot confirm it (never assigned by role name).
    const wrong = ok("sbr_report", { review_id: s.reviewId, data: { headline: "x" }, confirmed: [f.ledger_id] }, an);
    expect(wrong.confirmed).toEqual([]);
    expect(wrong.not_confirmed[0].why).toMatch(/dialogue reviewer's to confirm/);
    expect(getLedger(s.runId).entries[f.ledger_id].originator?.session_id).toBeNull();
    // Its own reviewer confirms it, by the check id the brief shows.
    const r = ok("sbr_report", { review_id: s.reviewId, data: { headline: "x" }, confirmed: ["check:2"] }, dl);
    expect(r.confirmed).toEqual([f.ledger_id]);
    const e = getLedger(s.runId).entries[f.ledger_id];
    expect(e.originator?.session_id).toBe(dl.sessionId);
    expect(e.confirmed_by).toMatchObject({ session_id: dl.sessionId, role: "dialogue", review_id: s.reviewId });
    // A proposal now goes to that reviewer, not to the owner.
    s.host.sent.length = 0;
    ok("sbr_ledger_update", { run_id: s.runId, ledger_id: f.ledger_id, status: "fixed", note: "redrawn" }, { sessionId: "fr-1" });
    const after = getLedger(s.runId).entries[f.ledger_id];
    expect(after.status).toBe("open");
    expect(after.pending_resolution?.notified).toBe(true);
    expect(s.host.sent.some((m) => m.session_id === dl.sessionId)).toBe(true);
  });
});

// ── 5. A legacy run is read-only until the owner migrates it ────────────────

describe("a legacy run is on hold", () => {
  it("a tick, a watchdog end, tool calls and page writes change nothing, byte for byte", () => {
    const s = legacyRun();
    const before = storeSnapshot(s.host);
    const status = run(s.runId).status;
    tick(run(s.runId));
    for (const sid of ["rev-dialogue-1", "rev-anatomy-1", "s1"]) {
      dispatch("session.agent.ended", { session_id: sid, outcome: "completed" });
    }
    for (const [tool, args, ctx] of [
      ["sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")],
      ["sbr_finding", { pane: 0, severity: "MAJOR", message: "Line 3 has no pane" }, reviewerSid("dialogue")],
      ["sbr_room_post", { channel: "general", kind: "note", text: "hello" }, reviewerSid("anatomy")],
      ["sbr_report", { review_id: s.reviewId, data: { headline: "x" } }, reviewerSid("anatomy")],
      ["sbr_cancel", { id: s.runId }, USER],
    ] as const) {
      const r = call(tool, args, ctx);
      expect(r.error, tool).toBe(LEGACY_MESSAGE);
      expect(r.storage).toBe(true);
    }
    expect(post("/room/post", { id: s.runId, channel: "general", text: "hello" }).json.error).toBe(LEGACY_MESSAGE);
    expect(post("/cancel", { id: s.runId }).json.error).toBe(LEGACY_MESSAGE);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(run(s.runId).status).toBe(status);
  });

  it("GET run, GET state, GET sessions, GET room and sbr_get read the old layout and flag it", () => {
    const s = legacyRun();
    const before = storeSnapshot(s.host);
    const d = get("/run", `id=${s.runId}`);
    expect(d.status).toBe(200);
    expect(d.json.run.needs_migration).toBe(true);
    expect(d.json.run.status).toBe("reviewing");
    expect(d.json.ledger.map((e: any) => e.id)).toEqual(["SB-F001", "SB-F002"]);
    expect(d.json.findings.map((f: any) => f.id)).toEqual(["fd-a", "fd-b", "fd-c", "fd-d"]);
    expect(getRound(s.runId, s.reviewId)!.tickets).toHaveLength(3);
    const st = get("/state", "");
    expect(st.json.runs.find((r: any) => r.id === s.runId).needs_migration).toBe(true);
    expect(get("/sessions", `id=${s.runId}`).status).toBe(200);
    const ch = get("/room", `id=${s.runId}&channel=SB-F002`);
    expect(ch.json.posts).toHaveLength(2);
    const g = ok("sbr_get", { id: s.runId }, USER);
    expect(g.run.needs_migration).toBe(true);
    expect(storeSnapshot(s.host)).toBe(before);
  });
});

// ── 6. Migrating it (the owner's explicit call) ─────────────────────────────

describe("migrating a legacy run", () => {
  it("reproduces the duplicate id under the old layout, and the dry run reports it writing nothing", () => {
    const s = legacyRun();
    const before = storeSnapshot(s.host);
    // The old layout really holds two findings claiming SB-F002 for different roles.
    const items = (s.host.docs[`findings/${s.runId}:${s.reviewId}`] as any).items as Finding[];
    expect(items.filter((f) => f.ledger_id === "SB-F002").map((f) => f.role).sort()).toEqual(["anatomy", "dialogue"]);

    const rep = migrateRun(s.runId, { dry_run: true });
    expect(storeSnapshot(s.host)).toBe(before);
    expect(rep.state).toBe("legacy");
    expect(rep.counts).toEqual({ entries: 2, findings: 4, sweeps: 1, tickets: 3, channels: 1, proposals: 1, seen: 1 });
    expect(rep.after.entries).toBe(4);
    expect(rep.collisions.map((c) => c.display_id)).toEqual(["SB-F002"]);
    expect(rep.collisions[0].claims.map((c) => c.kind).sort()).toEqual(["entry", "finding"]);
    expect(rep.orphans.map((o) => o.ledger_id)).toEqual(["SB-F009"]);
    expect(rep.references.unresolved).toBe(0);
  });

  it("migrates with a backup: the entry keeps SB-F002, the orphan gets a new id with an alias, nothing is lost", () => {
    const s = legacyRun();
    const legacy = Object.fromEntries(
      runDocKeys(s.host, s.runId)
        .filter((k) => /^(ledger|findings|sweep|room|room_seen|fixdesk)\//.test(k) && k !== `fixdesk/${s.runId}`)
        .map((k) => [k, JSON.parse(JSON.stringify(s.host.docs[k]))]),
    );
    const rep = migrateRun(s.runId);
    expect(rep.state).toBe("migrated");
    expect(rep.verified).toBe(true);
    // Every old document was backed up first.
    const stamp = rep.backup!.split("/")[2];
    for (const [k, v] of Object.entries(legacy)) {
      const [c, ...rest] = k.split("/");
      expect(readBackupDoc(s.runId, stamp, c, rest.join("/"))).toEqual(v);
    }
    const ledger = getLedger(s.runId);
    expect(ledger.entries["SB-F002"].role).toBe("anatomy");
    const renamed = Object.values(ledger.entries).find((e) => (e.aliases ?? []).includes("SB-F002"))!;
    expect(renamed.role).toBe("dialogue");
    expect(renamed.id).not.toBe("SB-F002");
    expect(Object.values(ledger.entries).find((e) => (e.aliases ?? []).includes("SB-F009"))?.role).toBe("anatomy");
    expect(Object.keys(ledger.entries)).toHaveLength(4);
    // Every finding kept, linked by uid; the orphan carries its old id as alias.
    const found = getFindings(s.runId, s.reviewId);
    expect(found.map((f) => f.id)).toEqual(["fd-a", "fd-b", "fd-c", "fd-d"]);
    const b = found.find((f) => f.id === "fd-b")!;
    expect(b.ledger_id).toBe(renamed.id);
    expect(b.ledger_uid).toBe(renamed.uid);
    expect(b.ledger_alias).toBe("SB-F002");
    expect(b.sweep_of_uid).toBe(ledger.entries["SB-F001"].uid);
    expect(found.find((f) => f.id === "fd-c")!.ledger_uid).toBe(ledger.entries["SB-F002"].uid);
    // The sweep's hit now points at the renamed entry.
    const sweep = s.host.docs[`sweep/${s.runId}:${s.reviewId}/fd-a`] as any;
    expect(sweep.ledger_uid).toBe(ledger.entries["SB-F001"].uid);
    expect(sweep.answers["2"].linked).toBe(renamed.id);
    // The channel moved to the entry's uid; reading it by display id still works.
    const uid = ledger.entries["SB-F002"].uid!;
    expect(s.host.docs[`room/${s.runId}:SB-F002`]).toBeUndefined();
    expect((s.host.docs[`room/${s.runId}:${uid}`] as any).posts).toHaveLength(2);
    expect((s.host.docs[`room/${s.runId}`] as any).counts[uid]).toBe(2);
    expect((s.host.docs[`room_seen/${s.runId}:owner`] as any).seen[uid]).toBe(2);
    expect(get("/room", `id=${s.runId}&channel=SB-F002`).json.posts).toHaveLength(2);
    // The proposal stayed on its entry.
    expect(ledger.entries["SB-F001"].pending_resolution?.id).toBe("PR-1");
    // The fix desk round is a head plus one record per ticket, read the same way.
    expect((s.host.docs[`fixdesk/${s.runId}:${s.reviewId}`] as any).tickets).toBeUndefined();
    expect((s.host.docs[`fixdesk/${s.runId}:${s.reviewId}/T1`] as any).pane).toBe(1);
    expect(getRound(s.runId, s.reviewId)!.tickets.map((t) => t.id)).toEqual(["T0", "T1", "T2"]);
    // The run is writable again, and no longer flagged.
    expect(get("/run", `id=${s.runId}`).json.run.needs_migration).toBe(false);
    ok("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue"));

    // Idempotent: a second migration writes nothing.
    const after = storeSnapshot(s.host);
    const again = migrateRun(s.runId);
    expect(again.state).toBe("current");
    expect(storeSnapshot(s.host)).toBe(after);
  });

  it("a forced verification mismatch restores every old document; the run stays on hold, its status untouched", () => {
    const s = legacyRun();
    const before = snapshot(s.host, s.runId);
    const status = run(s.runId).status;
    const rep = migrateRun(s.runId, { verifyHook: () => ["forced mismatch"] });
    expect(rep.state).toBe("rolled_back");
    expect(rep.verified).toBe(false);
    expect(rep.error).toMatch(/forced mismatch/);
    expect(snapshot(s.host, s.runId)).toBe(before);
    expect(s.host.docs[`migration/${s.runId}`]).toMatchObject({ state: "rolled_back" });
    expect(run(s.runId).status).toBe(status);
    // Still the old layout: read-only, never retried behind the owner's back.
    expect(Object.keys(getLedger(s.runId).entries)).toHaveLength(2);
    expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
    // The owner's next migration succeeds.
    expect(migrateRun(s.runId).state).toBe("migrated");
    expect(Object.keys(getLedger(s.runId).entries)).toHaveLength(4);
  });

  it("POST migrate is the owner's: 401 for a session token; a dry run, then steps until done", () => {
    const s = legacyRun();
    expect(post("/migrate", { id: s.runId, dry_run: true }, { user: { id: "u1" }, session_id: "s1" }).status).toBe(401);
    expect(post("/migrate", { id: s.runId, dry_run: true }, {}).status).toBe(401);
    const r = post("/migrate", { id: s.runId, dry_run: true });
    expect(r.status).toBe(200);
    expect(r.json.done).toBe(true);
    expect(r.json.report.collisions[0].display_id).toBe("SB-F002");
    let step = post("/migrate", { id: s.runId, dry_run: false }).json;
    for (let i = 0; !step.done && i < 50; i++) step = post("/migrate", { id: s.runId, dry_run: false }).json;
    expect(step.done).toBe(true);
    expect(step.report.state).toBe("migrated");
    expect(step.progress.phase).toBe("migrated");
  });

  it("POST migrate abort and GET migrate-report are the owner's; abort is refused with nothing under way and once migrated", () => {
    const s = legacyRun();
    const session = { user: { id: "u1" }, session_id: "s1" };
    expect(post("/migrate", { id: s.runId, abort: true }, session).status).toBe(401);
    const report = (extra: Record<string, unknown>) =>
      JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}/migrate-report`, query: `id=${s.runId}&part=0`, ...extra }))
        .payload.status;
    expect(report(session)).toBe(401);
    expect(report({})).toBe(401);
    expect(report({ user: { id: "u1" } })).toBe(200);
    const none = post("/migrate", { id: s.runId, abort: true });
    expect(none.status).toBe(400);
    expect(none.json.error).toMatch(/no migration under way; there is nothing to abort/);
    expect(post("/migrate", { id: s.runId, abort: true, dry_run: true }).status).toBe(400);
    expect(post("/migrate", { id: s.runId, abort: "yes" }).status).toBe(400);
    expect(migrateRun(s.runId).state).toBe("migrated");
    const after = storeSnapshot(s.host);
    const refused = post("/migrate", { id: s.runId, abort: true });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/already migrated/);
    expect(storeSnapshot(s.host)).toBe(after);
  });
});

// ── 7. Resume ───────────────────────────────────────────────────────────────

describe("resuming a reviewing run with a failed role", () => {
  /// Straight into the store: the plugin itself would refuse the write.
  function failAnatomy(s: ReturnType<typeof legacyRun>): void {
    const rv = s.host.docs[`reviews/${s.runId}:${s.reviewId}`] as any;
    rv.roles.anatomy.status = "failed";
    rv.roles.anatomy.finished_at = "2026-12-01T12:00:00.000Z";
  }

  it("refuses until the owner migrates, then puts the failed role's ORIGINAL session back to work", () => {
    const s = legacyRun();
    failAnatomy(s);
    const before = storeSnapshot(s.host);
    const refused = post("/resume", { id: s.runId, note: "storage fixed" });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/storage is sound: this run uses the old storage layout/);
    expect(storeSnapshot(s.host)).toBe(before);

    expect(migrateRun(s.runId).state).toBe("migrated");
    s.host.sent.length = 0;
    const r = post("/resume", { id: s.runId, note: "storage fixed" });
    expect(r.status).toBe(200);
    expect(r.json.run.status).toBe("reviewing");
    expect((s.host.docs[`ledger/${s.runId}`] as any).layout).toBe(2);
    const rv = getReview(s.runId, s.reviewId)!;
    expect(rv.roles.anatomy.status).not.toBe("failed");
    expect(rv.roles.anatomy.session_id).toBe("rev-anatomy-1");
    expect(s.host.sent.some((m) => m.session_id === "rev-anatomy-1")).toBe(true);
    expect(r.json.sessions.find((a: any) => a.role === "anatomy")?.action).toBe("resumed");
  });

  it("a migration step that cannot write its backup stops; the run stays on hold and resume refuses", () => {
    const s = legacyRun();
    failAnatomy(s);
    const base = s.host.handlers.peckboard_store_put;
    setHandlers({
      ...s.host.handlers,
      peckboard_store_put: (x: any) => {
        if (x.collection === "backup") throw new Error("disk full");
        return base(x);
      },
    });
    expect(() => migrateRun(s.runId)).toThrow(/^storage: the storage migration .* stopped in backup/);
    const r = post("/resume", { id: s.runId });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/storage is sound/);
    expect(getRun(s.runId)!.status).toBe("reviewing");
    expect(getReview(s.runId, s.reviewId)!.roles.anatomy.status).toBe("failed");
    // Storage works again: the owner's next call resumes the migration.
    setHandlers(s.host.handlers);
    expect(migrateRun(s.runId).state).toBe("migrated");
  });
});
