// Big runs (docs/WRITER.md, Storage and Identity): the owner's migration of a
// 1,200-entry legacy run goes in resumable steps that each stay inside one
// host call (a crash mid-way resumes from the cursor; a verification
// mismatch restores the old documents byte for byte); the fix desk keeps one
// record per ticket; and no store document of a full-size run comes near the
// limit. Fake host only.

import { describe, expect, it } from "vitest";
import { type FindingInput, recordFinding } from "../src/flow";
import { beginStorageScope, endStorageScope, readSweepItems } from "../src/records";
import { type MigrationStep, REPORT_LIST_CAP, REPORT_PART_BYTES, STEP_ITEMS, migrateStep } from "../src/migrate";
import { LEGACY_MESSAGE } from "../src/legacy";
import { type FixRound, type FixTicket, getRound, putRound } from "../src/fixdesk";
import { planSweep } from "../src/sweep";
import { ledgerId } from "../src/rules";
import { docBytes, getFindings, getLedger, getReview } from "../src/store";
import { LIMITS, ROOM_LIMITS, THREAD_LIMITS } from "../src/types";
import { setHandlers } from "./fakeHost";
import { call, ok, reviewerSid, run, seedReviewing } from "./seed";
import { get, legacyBase, legacyEntry, legacyFinding, legacyRound, legacyRun, post, snapshot, storeSnapshot } from "./legacySeed";

const MAX_DOC = 200_000;

function text(prefix: string, max: number): string {
  return (`${prefix} ` + "word ".repeat(Math.ceil(max / 5))).slice(0, max);
}

/// A legacy run with `n` ledger entries and findings, 300 sweeps, 60 room
/// channels with posts, the owner's read marks and a 100-ticket round.
function bigLegacy(n: number) {
  const s = legacyBase();
  const docs = s.host.docs as Record<string, any>;
  const rv = s.reviewId;
  const entries: Record<string, any> = {};
  const items: any[] = [];
  for (let i = 1; i <= n; i++) {
    const id = ledgerId(i);
    const msg = text(`Issue ${i} on its pane`, 120);
    entries[id] = legacyEntry(id, "dialogue", i % 5, msg, rv);
    items.push(legacyFinding(`fd-${i}`, id, "dialogue", i % 5, msg));
  }
  docs[`ledger/${s.runId}`] = { run_id: s.runId, next: n + 1, entries };
  docs[`findings/${s.runId}:${rv}`] = { run_id: s.runId, review_id: rv, items };
  docs[`sweep/${s.runId}:${rv}`] = {
    run_id: s.runId,
    review_id: rv,
    items: Array.from({ length: 300 }, (_, k) => ({
      finding_id: `fd-${k + 1}`,
      ledger_id: ledgerId(k + 1),
      role: "dialogue",
      origin: (k + 1) % 5,
      severity: "MAJOR",
      message: entries[ledgerId(k + 1)].message,
      fix: "",
      left: { limit: 0, hits: [] },
      right: { limit: 0, hits: [] },
      answers: {},
      created_at: "2026-12-01T10:00:00.000Z",
    })),
  };
  const counts: Record<string, number> = { general: 0 };
  const seen: Record<string, number> = {};
  for (let i = 1; i <= 60; i++) {
    const id = ledgerId(i);
    counts[id] = 3;
    seen[id] = 2;
    docs[`room/${s.runId}:${id}`] = {
      posts: [1, 2, 3].map((p) => ({ n: p, channel: id, kind: "note", author_role: "dialogue", author_session: "rev-dialogue-1", text: `post ${p}`, evidence: "", mentions: [], proposal_id: null, proposed_status: null, fingerprint: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null }, at: "x" })),
    };
  }
  docs[`room/${s.runId}`] = { counts, next_pr: 1 };
  docs[`room_seen/${s.runId}:owner`] = { seen };
  docs[`fixdesk/${s.runId}`] = { review_ids: [rv] };
  docs[`fixdesk/${s.runId}:${rv}`] = legacyRound(s.runId, rv, 100);
  return s;
}

function biggestDoc(docs: Record<string, unknown>): { key: string; bytes: number } {
  let out = { key: "", bytes: 0 };
  for (const [key, v] of Object.entries(docs)) {
    const bytes = docBytes(v);
    if (bytes > out.bytes) out = { key, bytes };
  }
  return out;
}

describe("a chunked, resumable migration of a 1,200-entry run", () => {
  it("goes in bounded steps, survives a crash mid-way, and ends with every count identical", () => {
    const s = bigLegacy(1200);
    const before = storeSnapshot(s.host);
    const dry = migrateStep(s.runId, { dry_run: true });
    expect(storeSnapshot(s.host)).toBe(before);
    expect(dry.done).toBe(true);
    expect(dry.report.counts).toEqual({ entries: 1200, findings: 1200, sweeps: 300, tickets: 100, channels: 60, proposals: 0, seen: 1 });
    expect(dry.report.after).toEqual(dry.report.counts);

    const base = s.host.handlers.peckboard_store_put;
    let puts = 0;
    const counting = { ...s.host.handlers, peckboard_store_put: (x: any) => (puts++, base(x)) };
    setHandlers(counting);
    let step = null as ReturnType<typeof migrateStep> | null;
    let calls = 0;
    let crashed = false;
    for (let guard = 0; guard < 200; guard++) {
      calls++;
      if (calls === 8) {
        // The crash: the 40th write of this step fails.
        let n = 0;
        setHandlers({
          ...s.host.handlers,
          peckboard_store_put: (x: any) => {
            if (++n === 40) throw new Error("injected crash");
            return base(x);
          },
        });
        expect(() => migrateStep(s.runId)).toThrow(/^storage: the storage migration .* stopped in (backup|write)/);
        crashed = true;
        setHandlers(counting);
        // Between steps the run is still on hold.
        expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
        expect(getLedger(s.runId).entries[ledgerId(1)]).toBeTruthy();
        continue;
      }
      puts = 0;
      step = migrateStep(s.runId);
      // The step's own budget plus its progress marker.
      expect(puts).toBeLessThanOrEqual(STEP_ITEMS + 5);
      if (step.done) break;
      expect(step.report.state).toBe("migrating");
      expect(["backup", "write", "verify"]).toContain(step.progress!.phase);
    }
    expect(crashed).toBe(true);
    expect(calls).toBeGreaterThan(15);
    expect(step!.done).toBe(true);
    expect(step!.report.state).toBe("migrated");
    expect(step!.report.verified).toBe(true);
    expect(step!.report.after).toEqual(dry.report.after);

    // Everything is there, in order, readable through the new layout.
    const ledger = getLedger(s.runId);
    expect(Object.keys(ledger.entries)).toHaveLength(1200);
    const found = getFindings(s.runId, s.reviewId);
    expect(found.map((f) => f.id)).toEqual(Array.from({ length: 1200 }, (_, i) => `fd-${i + 1}`));
    for (const f of found) expect(ledger.entries[f.ledger_id].uid).toBe(f.ledger_uid);
    expect(readSweepItems(s.runId, s.reviewId).items).toHaveLength(300);
    expect(getRound(s.runId, s.reviewId)!.tickets).toHaveLength(100);
    for (let i = 1; i <= 60; i++) {
      const uid = ledger.entries[ledgerId(i)].uid!;
      expect((s.host.docs[`room/${s.runId}:${uid}`] as any).posts).toHaveLength(3);
      expect(s.host.docs[`room/${s.runId}:${ledgerId(i)}`]).toBeUndefined();
    }
    // No document anywhere near the limit (the old ones are gone; the
    // backup is in parts).
    expect(biggestDoc(s.host.docs).bytes).toBeLessThan(MAX_DOC);
    // Writable again.
    ok("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue"));

    // Re-running a finished migration writes nothing.
    const after = storeSnapshot(s.host);
    const again = migrateStep(s.runId);
    expect(again.done).toBe(true);
    expect(again.report.state).toBe("current");
    expect(storeSnapshot(s.host)).toBe(after);
  }, 120_000);

  it("a forced mismatch rolls back fully over several steps: the old documents byte-identical, no new one left", () => {
    const s = bigLegacy(1200);
    const before = snapshot(s.host, s.runId);
    const status = run(s.runId).status;
    let step = migrateStep(s.runId, { verifyHook: () => ["forced mismatch"] });
    let calls = 1;
    const phases = new Set<string>();
    while (!step.done && calls < 200) {
      phases.add(step.progress!.phase);
      step = migrateStep(s.runId, { verifyHook: () => ["forced mismatch"] });
      calls++;
    }
    expect(calls).toBeGreaterThan(10);
    expect(phases.has("restore")).toBe(true);
    expect(step.report.state).toBe("rolled_back");
    expect(step.progress!.phase).toBe("rolled_back");
    expect(snapshot(s.host, s.runId)).toBe(before);
    expect(run(s.runId).status).toBe(status);
    expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
  }, 120_000);
});

// ── Verification in steps ──────────────────────────────────────────────────────

/// The collections verification reads (the plan itself reads the backup).
const VERIFIED = new Set(["ledger", "findings", "sweep", "fixdesk", "room"]);

describe("verifying a 1,200-entry run in steps", () => {
  it("spans several calls within the read budget; a crash mid-verify resumes to the identical result", () => {
    const s = bigLegacy(1200);
    const docs = s.host.docs as Record<string, unknown>;
    const base = s.host.handlers;
    let step = migrateStep(s.runId);
    for (let i = 0; i < 200 && step.progress!.phase !== "verify"; i++) step = migrateStep(s.runId);
    expect(step.progress!.phase).toBe("verify");
    const atVerify = JSON.stringify(docs);

    const toEnd = (crashAt: number | null) => {
      let reads = 0;
      let seen = 0;
      let crashed = false;
      setHandlers({
        ...base,
        peckboard_store_get: (x: any) => {
          if (VERIFIED.has(x.collection) && !(x.collection === "fixdesk" && x.key === s.runId)) {
            reads++;
            if (crashAt !== null && !crashed && ++seen === crashAt) {
              crashed = true;
              throw new Error("injected read failure");
            }
          }
          return base.peckboard_store_get(x);
        },
      });
      let last: MigrationStep | null = null;
      let maxReads = 0;
      let verifyCalls = 0;
      for (let i = 0; i < 200; i++) {
        reads = 0;
        try {
          last = migrateStep(s.runId);
        } catch (e) {
          expect((e as Error).message).toMatch(/^storage: the storage migration .* stopped in verify .*injected read failure/);
          // Between steps the run is still on hold.
          expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
          continue;
        }
        maxReads = Math.max(maxReads, reads);
        verifyCalls++;
        if (last.done) break;
        expect(last.progress!.phase).toBe("verify");
      }
      setHandlers(base);
      return { last: last!, maxReads, verifyCalls, crashed };
    };

    const clean = toEnd(null);
    expect(clean.last.done).toBe(true);
    expect(clean.last.report.state).toBe("migrated");
    expect(clean.last.progress!.checked).toBeGreaterThan(2800);
    expect(clean.verifyCalls).toBeGreaterThan(3);
    expect(clean.maxReads).toBeLessThanOrEqual(STEP_ITEMS);
    const cleanSnap = snapshot(s.host, s.runId);

    // The same store at the start of verification, then a read failure on the
    // 400th verification read: that step stops, the next resumes.
    for (const k of Object.keys(docs)) delete docs[k];
    Object.assign(docs, JSON.parse(atVerify));
    const crashed = toEnd(400);
    expect(crashed.crashed).toBe(true);
    expect(crashed.last.report).toEqual(clean.last.report);
    expect(snapshot(s.host, s.runId)).toBe(cleanSnap);
    expect(crashed.maxReads).toBeLessThanOrEqual(STEP_ITEMS);
  }, 180_000);
});

// ── The owner's abort ───────────────────────────────────────────────────────────

function stepUntil(runId: string, done: (st: MigrationStep) => boolean): MigrationStep {
  let st = migrateStep(runId, { maxItems: 4 });
  for (let i = 0; i < 500 && !done(st); i++) st = migrateStep(runId, { maxItems: 4 });
  expect(done(st)).toBe(true);
  return st;
}

function abortAll(runId: string, maxItems: number): { step: MigrationStep; calls: number } {
  let step = migrateStep(runId, { abort: true, maxItems });
  let calls = 1;
  while (!step.done && calls < 500) {
    step = migrateStep(runId, { abort: true, maxItems });
    calls++;
  }
  return { step, calls };
}

describe("the owner's abort", () => {
  it("during backup: the partial backup parts and the marker go; the whole store is byte-identical", () => {
    const s = legacyRun();
    const before = storeSnapshot(s.host);
    const first = migrateStep(s.runId, { maxItems: 4 });
    expect(first.progress!.phase).toBe("backup");
    expect(Object.keys(s.host.docs).some((k) => k.startsWith("backup/"))).toBe(true);
    const { step, calls } = abortAll(s.runId, 2);
    expect(calls).toBeGreaterThan(1);
    expect(step.done).toBe(true);
    expect(step.report.state).toBe("legacy");
    expect(step.report.error).toMatch(/aborted by the owner before the backup was complete/);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
  });

  it("during write: rolled back in steps, the old documents byte-identical; a later migration succeeds", () => {
    const s = legacyRun();
    const before = snapshot(s.host, s.runId);
    const status = run(s.runId).status;
    stepUntil(s.runId, (st) => st.progress!.phase === "write" && st.progress!.written >= 3);
    expect(snapshot(s.host, s.runId)).not.toBe(before);
    const { step, calls } = abortAll(s.runId, 4);
    expect(calls).toBeGreaterThan(1);
    expect(step.report.state).toBe("rolled_back");
    expect(step.report.error).toBe("aborted by the owner");
    expect(step.progress!.phase).toBe("rolled_back");
    expect(snapshot(s.host, s.runId)).toBe(before);
    expect(s.host.docs[`migration/${s.runId}`]).toMatchObject({ state: "rolled_back", aborted: true });
    expect(run(s.runId).status).toBe(status);
    expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
    // Aborting again is refused; the owner's next migration succeeds.
    expect(() => migrateStep(s.runId, { abort: true })).toThrow(/already rolled back/);
    let next = migrateStep(s.runId);
    for (let i = 0; i < 50 && !next.done; i++) next = migrateStep(s.runId);
    expect(next.report.state).toBe("migrated");
  });

  it("during verify (through POST migrate): rolled back, the old documents byte-identical", () => {
    const s = legacyRun();
    const before = snapshot(s.host, s.runId);
    stepUntil(s.runId, (st) => st.progress!.phase === "verify" && st.progress!.checked > 0);
    let r = post("/migrate", { id: s.runId, abort: true });
    for (let i = 0; i < 50 && r.status === 200 && !r.json.done; i++) r = post("/migrate", { id: s.runId, abort: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.done).toBe(true);
    expect(r.json.report.state).toBe("rolled_back");
    expect(snapshot(s.host, s.runId)).toBe(before);
    expect(call("sbr_pane_start", { pane: 0 }, reviewerSid("dialogue")).error).toBe(LEGACY_MESSAGE);
  });
});

// ── The report: capped answers, full lists in parts ────────────────────────────

function allParts(runId: string): { parts: any[]; orphans: any[]; renames: any[]; ambiguous: any[] } {
  const first = get("/migrate-report", `id=${runId}&part=0`);
  expect(first.status, JSON.stringify(first.json)).toBe(200);
  const parts = [first.json];
  for (let n = 1; n < first.json.parts; n++) parts.push(get("/migrate-report", `id=${runId}&part=${n}`).json);
  return {
    parts,
    orphans: parts.flatMap((p) => p.orphans),
    renames: parts.flatMap((p) => p.renames),
    ambiguous: parts.flatMap((p) => p.ambiguous),
  };
}

describe("the migration report of 1,200 orphans", () => {
  it("caps each list at 200 with truncated counts; the full lists come in parts under 150 KB, before and after", () => {
    const s = bigLegacy(1200);
    // Every ledger write "failed": each finding is an orphan.
    (s.host.docs[`ledger/${s.runId}`] as any).entries = {};
    const before = storeSnapshot(s.host);
    const dry = post("/migrate", { id: s.runId, dry_run: true }).json;
    expect(dry.report.orphans).toHaveLength(REPORT_LIST_CAP);
    expect(dry.report.renames).toHaveLength(REPORT_LIST_CAP);
    expect(dry.report.ambiguous).toHaveLength(60);
    expect(dry.report.truncated).toEqual({ collisions: 0, orphans: 1000, renames: 1000, ambiguous: 0 });
    expect(dry.report.report_parts).toBeGreaterThan(1);
    const fids = Array.from({ length: 1200 }, (_, i) => `fd-${i + 1}`);
    const pre = allParts(s.runId);
    expect(pre.parts).toHaveLength(dry.report.report_parts);
    expect(pre.orphans.map((o) => o.finding_id)).toEqual(fids);
    expect(pre.renames).toHaveLength(1200);
    expect(pre.ambiguous).toHaveLength(60);
    for (const p of pre.parts) expect(docBytes(p)).toBeLessThan(REPORT_PART_BYTES);
    expect(get("/migrate-report", `id=${s.runId}&part=${pre.parts.length}`).status).toBe(400);
    // Neither the dry run nor the report parts wrote anything.
    expect(storeSnapshot(s.host)).toBe(before);

    let step = post("/migrate", { id: s.runId }).json;
    for (let i = 0; i < 200 && !step.done; i++) step = post("/migrate", { id: s.runId }).json;
    expect(step.report.state).toBe("migrated");
    expect(step.report.orphans).toHaveLength(REPORT_LIST_CAP);
    expect(step.report.truncated.orphans).toBe(1000);
    // Stored now, and still served after the run left the old layout.
    const stored = Object.keys(s.host.docs).filter((k) => k.startsWith(`migration/${s.runId}:report:`));
    expect(stored).toHaveLength(step.report.report_parts);
    for (const k of stored) expect(docBytes(s.host.docs[k])).toBeLessThan(REPORT_PART_BYTES);
    const post_ = allParts(s.runId);
    expect(post_.orphans.map((o) => o.finding_id)).toEqual(fids);
    expect(post_.renames.map((r) => r.new_id)).toEqual(pre.renames.map((r) => r.new_id));
  }, 180_000);
});

// ── The fix desk: one record per ticket ─────────────────────────────────────

function maxTicket(i: number): FixTicket {
  return {
    id: `t${i}`,
    pane: i,
    label: text(`P${i}`, 40),
    sb_rev: 1,
    orig_sha: `sha-${i}`.padEnd(64, "0"),
    orig_path: text(`boards/ch4/pane-${i}`, 300),
    width: 4096,
    height: 4096,
    asks: Array.from({ length: 8 }, (_, k) => ({
      ledger_id: ledgerId(i * 8 + k + 1),
      role: "anatomy" as const,
      severity: "MAJOR" as const,
      message: text(`ask ${i}.${k}`, LIMITS.message),
      fix: text(`fix ${i}.${k}`, LIMITS.fix),
      box: [0.1, 0.2, 0.3, 0.4] as [number, number, number, number],
    })),
    rects: Array.from({ length: 8 }, () => [0, 0, 4096, 4096] as [number, number, number, number]),
    status: "queued",
    proposal: { path: text(`fix/${i}`, 300), sha: `p-${i}`.padEnd(64, "0"), width: 4096, height: 4096, verified_outside: false, at: "2026-12-01T10:00:00.000Z" },
    conflicts: Array.from({ length: 4 }, (_, k) => ({ ledger_ids: [ledgerId(k + 1), ledgerId(k + 2)], note: text(`conflict ${k}`, LIMITS.note), at: "x" })),
    decided: { by: "user:u1", at: "x", note: text("decided", LIMITS.note) },
  };
}

function bigRound(runId: string, reviewId: string, n: number): FixRound {
  return {
    run_id: runId,
    review_id: reviewId,
    review_label: "Round 1",
    status: "working",
    model: "codex:gpt-image",
    session_id: null,
    current: null,
    tickets: Array.from({ length: n }, (_, i) => maxTicket(i)),
    notes: ["a note"],
    change_id: null,
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "2026-12-01T10:00:00.000Z",
  };
}

describe("fix desk rounds as per-ticket records", () => {
  it("holds 400 maximum-size tickets, reads them back in order, and rewrites only what changed", () => {
    const s = seedReviewing();
    const round = bigRound(s.runId, s.reviewId, 400);
    expect(docBytes(round)).toBeGreaterThan(1_000_000);
    putRound(round);
    const got = getRound(s.runId, s.reviewId)!;
    expect(got.tickets).toHaveLength(400);
    expect(got.tickets).toEqual(round.tickets);
    expect(got.status).toBe("working");
    expect((s.host.docs[`fixdesk/${s.runId}:${s.reviewId}`] as any).tickets).toBeUndefined();
    expect(biggestDoc(s.host.docs).bytes).toBeLessThan(MAX_DOC);

    const base = s.host.handlers.peckboard_store_put;
    const written: string[] = [];
    setHandlers({ ...s.host.handlers, peckboard_store_put: (x: any) => (written.push(`${x.collection}/${x.key}`), base(x)) });
    got.tickets[123].status = "proposed";
    got.current = "t124";
    putRound(got);
    const real = written.filter((k) => !k.startsWith("intent/"));
    expect(real.sort()).toEqual([`fixdesk/${s.runId}:${s.reviewId}`, `fixdesk/${s.runId}:${s.reviewId}/t123`].sort());
    setHandlers(s.host.handlers);
    const again = getRound(s.runId, s.reviewId)!;
    expect(again.tickets[123].status).toBe("proposed");
    expect(again.current).toBe("t124");
    expect(again.tickets[122]).toEqual(round.tickets[122]);
  }, 60_000);
});

// ── A full-size run: no document anywhere over 200 KB ───────────────────────

function input(i: number): FindingInput {
  return {
    role: "dialogue",
    pane: i % 5,
    severity: "MAJOR",
    message: text(`issue ${i} pane line`, LIMITS.message),
    evidence: text(`evidence ${i}`, LIMITS.evidence),
    fix: text(`fix ${i}`, LIMITS.fix),
    computed: false,
  };
}

describe("a 1,200-finding run with fix tickets, threads and room posts", () => {
  it("keeps every store document under 200 KB", () => {
    const s = seedReviewing({ roles: ["dialogue", "anatomy"] });
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, reviewerSid("dialogue"));
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, reviewerSid("anatomy"));
    beginStorageScope();
    try {
      for (let i = 0; i < LIMITS.findings; i++) {
        const r = run(s.runId);
        const rv = getReview(s.runId, s.reviewId)!;
        recordFinding(r, rv, input(i), i < 200 ? (f) => planSweep(r, rv, f)?.ops ?? [] : undefined);
      }
    } finally {
      endStorageScope();
    }
    expect(getFindings(s.runId, s.reviewId)).toHaveLength(1200);
    putRound(bigRound(s.runId, s.reviewId, 400));
    // Room posts: some channels filled to their cap, the general one too.
    for (const channel of ["general", ledgerId(1), ledgerId(2), ledgerId(600)]) {
      for (let p = 0; p < ROOM_LIMITS.posts; p++) {
        const r = post("/room/post", { id: s.runId, channel, text: text(`owner note ${p}`, ROOM_LIMITS.text) });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
      }
    }
    for (let t = 0; t < 30; t++) {
      ok(
        "sbr_thread_open",
        { ledger_ids: [ledgerId(t * 40 + 1), ledgerId(t * 40 + 2)], topic: "art", question: text(`question ${t}`, THREAD_LIMITS.question), invite: ["anatomy"] },
        reviewerSid("dialogue"),
      );
    }
    const big = biggestDoc(s.host.docs);
    expect(big.bytes, big.key).toBeLessThan(MAX_DOC);
  }, 180_000);
});
