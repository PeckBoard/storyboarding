// Read budgets of the read paths on a run of a live run's size (1.8.0 hotfix:
// a legacy run with 323 ledger entries, 390 findings and 322 room channels
// timed `sbr_get` and the page's GET run out against the 15 s plugin call
// deadline). The host's store reads cost ~5–30 ms each, so the number of
// store reads per call is what is held here, for both storage layouts, at
// that size and at 1,200 entries. A wall-clock bound on the fake host guards
// against the quadratic CPU work (re-parsing the legacy ledger per channel)
// that came with it.

import { describe, expect, it } from "vitest";
import { migrateRun } from "../src/migrate";
import { beginReadCache, endReadCache, prefetchCollection, storeDelete, storeGet, storeList, storePut } from "../src/host";
import { docStore, setHandlers } from "./fakeHost";
import { LIVE_SHAPE, type Shape, legacyScaleRun, measureAll, storeReads } from "./scaleSeed";
import { get } from "./legacySeed";
import { USER, call } from "./seed";

describe("the per-call read cache (host.ts)", () => {
  it("reads each document once, writes through, isolates callers, and answers a listed collection", () => {
    // `img`: the write guard (legacy.ts) names no run for it, so it reads nothing.
    const store = docStore({ "img/a": { n: 1 }, "img/b": { n: 2 }, "d/x": { n: 9 } });
    setHandlers(store.handlers);
    beginReadCache();
    try {
      const a = storeGet("img", "a");
      a.n = 99; // a caller's mutation never reaches the next reader
      expect(storeGet("img", "a")).toEqual({ n: 1 });
      expect(storeReads().total).toBe(1);
      storePut("img", "a", { n: 3 });
      expect(storeGet("img", "a")).toEqual({ n: 3 });
      expect(storeReads().total).toBe(1);
      prefetchCollection("img");
      expect(storeGet("img", "b")).toEqual({ n: 2 });
      expect(storeGet("img", "missing")).toBe(null);
      expect(storeReads().total).toBe(2);
      storeDelete("img", "b");
      expect(storeGet("img", "b")).toBe(null);
      // A list after a write is read again, and sees the write.
      expect(storeList("img").map((i) => i.key)).toEqual(["a"]);
      expect(storeReads().total).toBe(3);
      expect(storeGet("d", "x")).toEqual({ n: 9 });
      expect(storeReads().total).toBe(4);
    } finally {
      endReadCache();
    }
    // Outside a dispatch nothing is cached.
    storeGet("img", "a");
    storeGet("img", "a");
    expect(storeReads().total).toBe(6);
  });
});

const BIG: Shape = { entries: 1200, findings: 1400, channels: 1200, sweeps: 200, seen: 12 };

/// Per-call budgets (store get + list calls). GET state's grows by the runs
/// it lists; the fixture holds one.
const BUDGET: Record<string, number> = {
  "GET state": 30 + 1,
  "GET run": 40,
  sbr_get: 20,
  sbr_list: 10,
  "GET sessions": 20,
  "GET room": 12,
  "agent.ended (tick)": 20,
};
/// A legacy run's tick (and watchdog) does nothing but find the run frozen.
const LEGACY_TICK = 5;
/// A migrated run's sbr_get reads each index head and shard (one past the
/// declared count is probed) besides the run's other documents: every
/// document once, the records by one listing per collection.
const MIGRATED_GET = 30;

function expectBudgets(res: ReturnType<typeof measureAll>, legacy: boolean): void {
  for (const [name, r] of Object.entries(res)) {
    expect(r.ok, `${name} failed`).toBe(true);
    const cap =
      legacy && name === "agent.ended (tick)" ? LEGACY_TICK : !legacy && name === "sbr_get" ? MIGRATED_GET : BUDGET[name];
    expect(r.reads, `${name}: ${r.reads} store reads, budget ${cap}`).toBeLessThanOrEqual(cap);
    expect(r.ms, `${name}: ${r.ms} ms on the fake host`).toBeLessThan(5000);
  }
}

describe("read budgets of a legacy run (read-only, old layout)", () => {
  for (const [label, shape] of [["the live run's size", LIVE_SHAPE], ["1,200 entries", BIG]] as const) {
    it(`holds every read path to its budget at ${label}`, () => {
      const s = legacyScaleRun(shape);
      expectBudgets(measureAll(s.runId), true);
      // And the answers are whole.
      const run = get("/run", `id=${s.runId}`).json;
      expect(run.run.needs_migration).toBe(true);
      expect(run.ledger).toHaveLength(shape.entries);
      expect(run.findings).toHaveLength(shape.findings);
      expect(run.room.channels.length).toBeGreaterThanOrEqual(shape.channels);
      const one = run.room.channels.find((c: any) => c.id === "SB-F001");
      expect(one).toMatchObject({ count: 2, unread: 2 });
      const r = call("sbr_get", { id: s.runId }, USER);
      expect(r.error).toBeUndefined();
    });
  }
});

describe("read budgets of a migrated run (per-item records)", () => {
  for (const [label, shape] of [["the live run's size", LIVE_SHAPE], ["1,200 entries", BIG]] as const) {
    it(`holds every read path to its budget at ${label}`, () => {
      const s = legacyScaleRun(shape);
      expect(migrateRun(s.runId).state).toBe("migrated");
      expectBudgets(measureAll(s.runId), false);
      const run = get("/run", `id=${s.runId}`).json;
      expect(run.run.needs_migration).toBe(false);
      expect(run.ledger).toHaveLength(shape.entries);
      expect(run.findings).toHaveLength(shape.findings);
      const one = run.room.channels.find((c: any) => c.id === "SB-F001");
      expect(one).toMatchObject({ count: 2, unread: 2 });
    }, 60000);
  }
});
