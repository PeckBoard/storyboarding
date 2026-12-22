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
import { READ_CACHE_CHARS, beginReadCache, endReadCache, storeDelete, storeGet, storeList, storePut } from "../src/host";
import { docStore, setHandlers } from "./fakeHost";
import { LIVE_SHAPE, type Shape, countReads, legacyScaleRun, measureAll, storeReads } from "./scaleSeed";
import { get } from "./legacySeed";
import { USER, call } from "./seed";

describe("the per-call read cache (host.ts)", () => {
  it("reads each document once, writes through, isolates callers, and never keeps a listing", () => {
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
      storeDelete("img", "b");
      expect(storeGet("img", "b")).toBe(null);
      expect(storeGet("img", "missing")).toBe(null);
      expect(storeGet("img", "missing")).toBe(null);
      expect(storeReads().total).toBe(2);
      // Every listing asks the host: its values are held nowhere.
      expect(storeList("img").map((i) => i.key)).toEqual(["a"]);
      expect(storeList("img")).toHaveLength(1);
      expect(storeReads().total).toBe(4);
      // Past its bound the cache keeps nothing more: the read is repeated.
      store.docs["d/big"] = { t: "x".repeat(READ_CACHE_CHARS) };
      storeGet("d", "big");
      storeGet("d", "big");
      expect(storeGet("img", "a")).toEqual({ n: 3 });
      expect(storeReads().total).toBe(6);
    } finally {
      endReadCache();
    }
    // Outside a dispatch nothing is cached.
    storeGet("img", "a");
    storeGet("img", "a");
    expect(storeReads().total).toBe(8);
  });
});

const BIG: Shape = { entries: 1200, findings: 1400, channels: 1200, sweeps: 200, seen: 12 };

/// Per-call budgets (store get + list calls). GET state's grows by the runs
/// it lists; the fixture holds one. A migrated run reads one digest document
/// per 64 records instead of the records, and the 150 findings on screen by
/// key; no budget may grow with the size of a record or with the room.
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
const buckets = (n: number) => Math.ceil(n / 64);
/// The three paths that LISTED a collection (one "read" that carried every
/// record of every run, which is what ran the plugin out of memory) keep
/// their old budget for everything else, plus what replaced the listing: the
/// digest documents, the records the digest check compares, and for GET run
/// the findings on screen, each by key.
const HEAL = 8;
const ON_SCREEN = 150;
function migratedBudget(name: string, shape: Shape): number {
  const ledger = buckets(shape.entries);
  if (name === "GET run") return BUDGET[name] + ledger + buckets(shape.findings) + buckets(shape.sweeps) + ON_SCREEN + HEAL;
  if (name === "GET sessions") return BUDGET[name] + ledger;
  // It finds its run before it takes the run's lock, and reads it again after.
  if (name === "agent.ended (tick)") return BUDGET[name] + ledger + HEAL + 6;
  return BUDGET[name];
}

function expectBudgets(res: ReturnType<typeof measureAll>, legacy: boolean, shape: Shape): void {
  for (const [name, r] of Object.entries(res)) {
    expect(r.ok, `${name} failed`).toBe(true);
    const cap =
      legacy && name === "agent.ended (tick)" ? LEGACY_TICK : !legacy && name === "sbr_get" ? MIGRATED_GET : legacy ? BUDGET[name] : migratedBudget(name, shape);
    expect(r.reads, `${name}: ${r.reads} store reads, budget ${cap}`).toBeLessThanOrEqual(cap);
    expect(r.ms, `${name}: ${r.ms} ms on the fake host`).toBeLessThan(5000);
  }
}

/// The first pages plus every `part=` page are the whole lists, in order.
function expectWhole(runId: string, run: any, shape: Shape): void {
  const rest = (part: string, key: string, first: any[], total: number, q = "") => {
    const out = [...first];
    while (out.length < total) {
      const rows = get("/run", `id=${runId}&part=${part}&from=${out.length}${q}`).json[key];
      expect(rows.length).toBeGreaterThan(0);
      out.push(...rows);
    }
    return out;
  };
  expect(run.ledger_total).toBe(shape.entries);
  expect(new Set(rest("ledger", "ledger", run.ledger, run.ledger_total).map((e) => e.id)).size).toBe(shape.entries);
  expect(run.room.channels_total).toBeGreaterThanOrEqual(shape.channels);
  expect(new Set(rest("channels", "channels", run.room.channels, run.room.channels_total).map((c) => c.id)).size).toBe(run.room.channels_total);
  expect(run.findings_total).toBe(shape.findings);
  // The run carries the NEWEST findings; the page fills in from the front.
  const all = rest("findings", "findings", [], run.findings_total, `&review=${run.review}`);
  expect(all).toHaveLength(shape.findings);
  expect(run.findings.map((f: any) => f.id)).toEqual(all.slice(-run.findings.length).map((f) => f.id));
  expect(run.counts.severity.MAJOR + run.counts.severity.MINOR + run.counts.severity.BLOCKER).toBe(shape.findings);
}

describe("read budgets of a legacy run (read-only, old layout)", () => {
  for (const [label, shape] of [["the live run's size", LIVE_SHAPE], ["1,200 entries", BIG]] as const) {
    it(`holds every read path to its budget at ${label}`, () => {
      const s = legacyScaleRun(shape);
      expectBudgets(measureAll(s.runId), true, shape);
      // And the answers say how much there is; `part=` brings the rest.
      const run = get("/run", `id=${s.runId}`).json;
      expect(run.run.needs_migration).toBe(true);
      expectWhole(s.runId, run, shape);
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
      // The first read of a run builds its digests, once. A page poll reads
      // without the run's lock, so it builds them for its answer and, holding
      // the lock, once more to store them: each record is read twice.
      const cold = countReads(() => get("/run", `id=${s.runId}`));
      expect(cold.out.status).toBe(200);
      expect(cold.reads).toBeLessThanOrEqual(migratedBudget("GET run", shape) + 2 * (shape.entries + shape.findings + shape.sweeps + buckets(shape.entries) + buckets(shape.findings) + buckets(shape.sweeps)) + 20);
      // Stored: the second read is a warm one.
      expect(countReads(() => get("/run", `id=${s.runId}`)).reads).toBeLessThanOrEqual(migratedBudget("GET run", shape));
      expectBudgets(measureAll(s.runId), false, shape);
      const run = get("/run", `id=${s.runId}`).json;
      expect(run.run.needs_migration).toBe(false);
      expectWhole(s.runId, run, shape);
      const one = run.room.channels.find((c: any) => c.id === "SB-F001");
      expect(one).toMatchObject({ count: 2, unread: 2 });
    }, 60000);
  }
});
