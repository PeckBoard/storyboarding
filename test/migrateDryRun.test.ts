// The owner's read-only look at a migration from a chat session
// (`sbr_migrate_dry_run`), the quarantine stored in parts, and the linear
// index packing (docs/WRITER.md, Storage and Identity). Fake host only.

import { describe, expect, it } from "vitest";
import { INDEX_SHARD_BYTES, packRows } from "../src/records";
import { QUARANTINE_PART_BYTES, REPORT_LIST_CAP, migrateRun, migrateStep, readBackupDoc, readQuarantine } from "../src/migrate";
import { docBytes } from "../src/store";
import { ORC, USER, call, err, ok, reviewerSid } from "./seed";
import { legacyRun, storeSnapshot } from "./legacySeed";

const TOOL = "sbr_migrate_dry_run";

describe("sbr_migrate_dry_run", () => {
  it("writes nothing on a legacy run, byte for byte, and answers the dry run's report", () => {
    const s = legacyRun();
    const before = storeSnapshot(s.host);
    const r = ok(TOOL, { run_id: s.runId }, USER);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(r.report.state).toBe("legacy");
    expect(r.report.dry_run).toBe(true);
    expect(r.report.collisions.map((c: any) => c.display_id)).toEqual(["SB-F002"]);
    expect(r.report.orphans.map((o: any) => o.ledger_id)).toEqual(["SB-F009"]);
    expect(r.report.truncated).toEqual({ collisions: 0, orphans: 0, renames: 0, ambiguous: 0 });
    expect(r.report_parts).toBe(1);
    expect(r.report.report_parts).toBe(1);
    // The same report the owner's dry run gives.
    expect(r.report).toEqual(migrateStep(s.runId, { dry_run: true }).report);
    // The part argument: one full-list part, still writing nothing.
    const p = ok(TOOL, { run_id: s.runId, part: 0 }, USER);
    expect(p.part.part).toBe(0);
    expect(p.part.parts).toBe(1);
    expect(p.part.orphans.map((o: any) => o.finding_id)).toEqual(["fd-d"]);
    expect(err(TOOL, { run_id: s.runId, part: 1 }, USER)).toMatch(/has 1 part\(s\): 0 to 0/);
    expect(err(TOOL, { run_id: s.runId, part: -1 }, USER)).toMatch(/part must be a whole number/);
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("is refused to a run session (orchestrator or reviewer), writing nothing", () => {
    const s = legacyRun();
    const before = storeSnapshot(s.host);
    for (const ctx of [ORC, reviewerSid("dialogue")]) {
      expect(err(TOOL, { run_id: s.runId }, ctx)).toMatch(/cannot run a migration dry run/);
    }
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("answers a migrated run (current), a run mid-migration, and a missing run with a clear error", () => {
    const s = legacyRun();
    // Mid-migration: one bounded step, then a dry run reads from the backup.
    const first = migrateStep(s.runId, { maxItems: 3 });
    expect(first.done).toBe(false);
    let before = storeSnapshot(s.host);
    const mid = ok(TOOL, { run_id: s.runId }, USER);
    expect(mid.report.state).toBe("migrating");
    expect(storeSnapshot(s.host)).toBe(before);
    expect(migrateRun(s.runId).state).toBe("migrated");

    before = storeSnapshot(s.host);
    const done = ok(TOOL, { run_id: s.runId }, USER);
    expect(["current", "migrated"]).toContain(done.report.state);
    expect(done.progress.phase).toBe("migrated");
    expect(ok(TOOL, { run_id: s.runId, part: 0 }, USER).part.part).toBe(0);
    expect(storeSnapshot(s.host)).toBe(before);

    expect(err(TOOL, { run_id: "no-such-run" }, USER)).toBe("run no-such-run not found; call sbr_list for run ids");
    expect(err(TOOL, {}, USER)).toMatch(/run_id is required/);
    expect(err(TOOL, { run_id: s.runId, dry_run: false }, USER)).toMatch(/unknown argument dry_run/);
    expect(storeSnapshot(s.host)).toBe(before);
  });
  it("is not logged to the Sessions feed, not even a run session's refused call on a writable run", () => {
    const s = legacyRun();
    expect(migrateRun(s.runId).state).toBe("migrated");
    const before = storeSnapshot(s.host);
    expect(call(TOOL, { run_id: s.runId }, reviewerSid("anatomy")).error).toMatch(/cannot run a migration dry run/);
    ok(TOOL, { run_id: s.runId }, USER);
    expect(storeSnapshot(s.host)).toBe(before);
    // Another tool's call from that session IS logged (the feed works).
    call("sbr_get", { id: s.runId }, reviewerSid("anatomy"));
    expect(storeSnapshot(s.host)).not.toBe(before);
  });
});

// ── The quarantine in parts ─────────────────────────────────────────────────

/// A legacy run whose room holds `n` channels no ledger entry names: each is
/// an ambiguous link the migration quarantines.
function ghostChannels(n: number) {
  const s = legacyRun();
  const room = s.host.docs[`room/${s.runId}`] as any;
  for (let i = 0; i < n; i++) room.counts[`ghost-${String(i).padStart(4, "0")}`.padEnd(60, "x")] = 1;
  return s;
}

describe("the quarantine of 1,200 ambiguous links", () => {
  it("is stored as a head with a count and parts under 150 KB, after any earlier items", () => {
    const s = ghostChannels(1200);
    const earlier = { kind: "channel", ref: "old-ref", why: "from before", at: "2026-01-01T00:00:00.000Z" };
    s.host.docs[`quarantine/${s.runId}`] = { run_id: s.runId, items: [earlier] };
    const dry = ok(TOOL, { run_id: s.runId }, USER);
    expect(dry.report.ambiguous).toHaveLength(REPORT_LIST_CAP);
    expect(dry.report.truncated.ambiguous).toBe(1000);

    const rep = migrateRun(s.runId);
    expect(rep.state).toBe("migrated");
    const head = s.host.docs[`quarantine/${s.runId}`] as any;
    expect(head.items).toBeUndefined();
    expect(head.count).toBe(1201);
    expect(head.parts).toBeGreaterThan(1);
    const parts = Object.keys(s.host.docs).filter((k) => k.startsWith(`quarantine/${s.runId}:part:`));
    expect(parts).toHaveLength(head.parts);
    for (const k of parts) expect(docBytes(s.host.docs[k])).toBeLessThan(QUARANTINE_PART_BYTES);
    const items = readQuarantine(s.runId);
    expect(items).toHaveLength(1201);
    expect(items[0]).toEqual(earlier);
    expect(items.slice(1).filter((i) => i.kind === "channel")).toHaveLength(1200);
    // The earlier document was backed up first.
    const stamp = rep.backup!.split("/")[2];
    expect(readBackupDoc(s.runId, stamp, "quarantine", s.runId)).toEqual({ run_id: s.runId, items: [earlier] });
  });

  it("a rolled-back migration puts the old quarantine back and leaves no part", () => {
    const s = ghostChannels(1200);
    s.host.docs[`quarantine/${s.runId}`] = { run_id: s.runId, items: [{ kind: "x", ref: "y", why: "z" }] };
    const old = JSON.stringify(s.host.docs[`quarantine/${s.runId}`]);
    expect(migrateRun(s.runId, { verifyHook: () => ["forced mismatch"] }).state).toBe("rolled_back");
    expect(JSON.stringify(s.host.docs[`quarantine/${s.runId}`])).toBe(old);
    expect(Object.keys(s.host.docs).filter((k) => k.startsWith(`quarantine/${s.runId}:part:`))).toEqual([]);
  });
});

// ── Linear index packing ────────────────────────────────────────────────────

/// The packing before it was made linear: measures the whole shard per row.
function packRowsQuadratic(rows: any[]): any[][] {
  const out: any[][] = [[]];
  for (const row of rows) {
    const cur = out[out.length - 1];
    if (cur.length && docBytes({ rows: [...cur, row] }) > INDEX_SHARD_BYTES) out.push([row]);
    else cur.push(row);
  }
  return out[0].length ? out : [];
}

describe("packRows", () => {
  it("packs byte-identically to the old quadratic packing on a large mixed input", () => {
    const rows: any[] = [];
    for (let i = 0; i < 4000; i++) {
      const pad = "é✓😀x".repeat(i % 37);
      rows.push(i % 3 === 0 ? { uid: `le_${i}`, id: `SB-F${i}`, aliases: [`SB-F${i + 1}${pad}`] } : { fid: `fd-${i}${pad}`, lid: `le_${i}` });
    }
    const t0 = performance.now();
    const fast = packRows(rows);
    const fastMs = performance.now() - t0;
    const slow = packRowsQuadratic(rows);
    expect(JSON.stringify(fast)).toBe(JSON.stringify(slow));
    expect(fast.length).toBeGreaterThan(2);
    for (const shard of fast) expect(docBytes({ rows: shard })).toBeLessThanOrEqual(INDEX_SHARD_BYTES);
    expect(fastMs).toBeLessThan(1000);
    // Edge cases: empty, one row, rows exactly at the boundary.
    expect(packRows([])).toEqual(packRowsQuadratic([]));
    expect(packRows([{ a: 1 }])).toEqual(packRowsQuadratic([{ a: 1 }]));
    const big = Array.from({ length: 30 }, (_, i) => ({ fid: "x".repeat(INDEX_SHARD_BYTES / 10 - 20 + i) }));
    expect(JSON.stringify(packRows(big))).toBe(JSON.stringify(packRowsQuadratic(big)));
  });
});
