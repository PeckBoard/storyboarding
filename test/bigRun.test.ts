// The run that ran 1.8.6 out of memory (bigSeed.mjs), at its size and at
// twice it: every read path's store reads and the BYTES the host hands over
// are bounded, no big collection is ever listed, and the digests stay true to
// their records. The memory itself is checked on the real wasm host by
// scripts/verify-scale.mjs.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { getLedgerEntry, healLedgerDigest, ledgerLite } from "../src/records";
import { hostCalls, runHost, setHandlers } from "./fakeHost";
import { get, post } from "./legacySeed";
import { USER, ok } from "./seed";
import { BIG_ID, bigDocs, didOf, sidOf, uidOf } from "./bigSeed.mjs";

const SMALL = new Set(["runs", "session_index", "intent", "library", "missed_end"]);

function big(scale: number, status = "needs-owner") {
  const host = runHost(bigDocs(scale, status) as Record<string, unknown>);
  let bytes = 0;
  const count = (h: (i: any) => unknown) => (i: any) => {
    const out = h(i);
    bytes += JSON.stringify(out).length;
    return out;
  };
  host.handlers.peckboard_store_get = count(host.handlers.peckboard_store_get);
  host.handlers.peckboard_store_list = count(host.handlers.peckboard_store_list);
  host.handlers.peckboard_list_sessions_brief = () => ({
    sessions: Object.keys(host.docs).filter((k) => k.startsWith("session_index/")).map((k) => ({ session_id: k.slice(14), last_activity: null })),
  });
  setHandlers(host.handlers);
  const measure = <T>(fn: () => T) => {
    hostCalls.length = 0;
    bytes = 0;
    const out = fn();
    const reads = hostCalls.filter((c) => c.name === "peckboard_store_get" || c.name === "peckboard_store_list");
    const listed = reads.filter((c) => c.name === "peckboard_store_list").map((c) => c.input.collection as string);
    return { out, reads: reads.length, bytes, listed, answer: JSON.stringify(out).length };
  };
  return { host, measure };
}

const FR = { sessionId: sidOf("findings_reviewer", 0) };
const ended = (sid: string) => dispatch("session.agent.ended", { session_id: sid, outcome: "completed" });

/// Reads, KiB read and KiB answered, at the live size; ×2 the run may double
/// what is proportional to it (the digests), nothing else.
const CASES: [string, (() => any), number, number, number][] = [
  ["sbr_get", () => ok("sbr_get", { id: BIG_ID }, USER), 30, 300, 40],
  ["sbr_list", () => ok("sbr_list", {}, USER), 10, 40, 10],
  ["GET state", () => get("/state", ""), 40, 300, 20],
  ["GET run", () => get("/run", `id=${BIG_ID}`), 260, 2600, 900],
  ["GET run part=channels", () => get("/run", `id=${BIG_ID}&part=channels&from=200`), 60, 1500, 120],
  ["GET run part=ledger", () => get("/run", `id=${BIG_ID}&part=ledger&from=150`), 60, 1500, 220],
  ["GET sessions", () => get("/sessions", `id=${BIG_ID}`), 160, 1900, 60],
  ["GET room", () => get("/room", `id=${BIG_ID}&channel=${didOf(10)}`), 20, 250, 60],
  ["GET findings", () => get("/findings", `id=${BIG_ID}&review=rvbig0`), 200, 600, 260],
  ["sbr_room_read", () => ok("sbr_room_read", {}, FR), 60, 1500, 120],
  ["sbr_room_read channel", () => ok("sbr_room_read", { channel: didOf(10) }, FR), 30, 350, 60],
  ["sbr_room_post", () => ok("sbr_room_post", { channel: didOf(9), kind: "note", text: "Nothing changed; still paused." }, FR), 45, 600, 10],
  ["sbr_ledger_update", () => ok("sbr_ledger_update", { ledger_id: didOf(8), status: "open", note: "Keep it." }, FR), 80, 2200, 10],
  // One more read per entry of the batch (at most TRIAGE_BATCH, 40): what the painter would be told (1.24.8).
  ["sbr_brief", () => ok("sbr_brief", { review_id: "rvbig3", role: "findings_reviewer" }, FR), 90, 1900, 160],
  ["agent.ended", () => ended(FR.sessionId), 70, 1700, 5],
];

describe("a run of the size that ran out of memory", () => {
  for (const scale of [1, 2]) {
    it(`bounds the reads and the bytes of every path at ×${scale}`, () => {
      const { measure } = big(scale);
      // The first read builds the digests, once.
      expect(get("/run", `id=${BIG_ID}`).status).toBe(200);
      expect(get("/findings", `id=${BIG_ID}&review=rvbig0`).status).toBe(200);
      for (const [name, fn, reads, kib, answer] of CASES) {
        const m = measure(fn);
        expect((m.out as any)?.json?.error, name).toBeUndefined();
        expect(m.listed.filter((c) => !SMALL.has(c)), `${name} listed a big collection`).toEqual([]);
        expect(m.reads, `${name}: ${m.reads} reads`).toBeLessThanOrEqual(scale * reads);
        expect(m.bytes / 1024, `${name}: ${Math.round(m.bytes / 1024)} KiB read`).toBeLessThanOrEqual(scale * kib);
        // What is sent to the page (or a session) does not grow with the run.
        expect(m.answer / 1024, `${name}: ${Math.round(m.answer / 1024)} KiB answered`).toBeLessThanOrEqual(answer);
      }
    }, 120000);
  }

  it("sbr_get reads no room, no finding and no ledger entry, on a first call too", () => {
    const { measure } = big(1);
    const m = measure(() => ok("sbr_get", { id: BIG_ID }, USER));
    const read = hostCalls.filter((c) => c.name === "peckboard_store_get").map((c) => `${c.input.collection}/${c.input.key}`);
    expect(read.filter((k) => /^(room|room_seen|findings|sweep|digest|backup)\//.test(k) || /^ledger\/[^/]+\//.test(k))).toEqual([]);
    expect(m.out.run).toMatchObject({ id: BIG_ID, status: "needs-owner", open_findings: 1130 });
  });

  it("GET run names every total, and its counts are over the whole run", () => {
    big(1);
    const r = get("/run", `id=${BIG_ID}`).json;
    expect(r).toMatchObject({ findings_total: 500, ledger_total: 1130 });
    expect(r.findings).toHaveLength(150);
    expect(r.room).toMatchObject({ channels_total: 1131, pending: Array.from({ length: 1130 }, (_, i) => i + 1).filter((i) => i % 10 !== 9).length });
    expect(r.counts.ledger.open + r.counts.ledger["needs-decision"]).toBe(1130);
    expect(r.panes.reduce((n: number, p: any) => n + p.findings, 0)).toBe(500);
    expect(r.counts.findings_by_review).toEqual({ rvbig0: 1200, rvbig1: 900, rvbig2: 700, rvbig3: 500 });
    // The channel past the first page opens with its whole header.
    const ch = get("/room", `id=${BIG_ID}&channel=${didOf(1050)}`).json;
    expect(ch.header).toMatchObject({ ledger_id: didOf(1050), message: expect.stringContaining("Issue 1050") });
    expect(ch.posts).toHaveLength(29);
  });

  it("an open page that only looks writes nothing, on a host that sorts keys as core does", () => {
    const { host } = big(1);
    const sorted = (v: any): any =>
      Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
    const read = host.handlers.peckboard_store_get;
    host.handlers.peckboard_store_get = (i: any) => sorted(read(i));
    const poll = () => {
      get("/run", `id=${BIG_ID}`);
      get("/sessions", `id=${BIG_ID}`);
      get("/run", `id=${BIG_ID}&part=channels&from=200`);
    };
    poll(); // builds the digests, once
    hostCalls.length = 0;
    for (let i = 0; i < 3; i++) poll();
    // A write would tell the page to ask again: a loop.
    expect(hostCalls.filter((c) => /store_(put|delete)$/.test(c.name)).map((c) => `${c.input.collection}/${c.input.key}`)).toEqual([]);
  });

  it("keeps the digest in step with every write, and heals a row that was lost", () => {
    const { host } = big(1);
    get("/run", `id=${BIG_ID}`);
    expect(post("/room/decide", { id: BIG_ID, ledger_id: didOf(3), status: "fixed", note: "I redrew it." }).status).toBe(200);
    expect(ledgerLite(BIG_ID).find((e) => e.id === didOf(3))).toMatchObject({ status: "fixed", pending_resolution: null, settled: { kind: "owner" } });
    expect(get("/run", `id=${BIG_ID}`).json.counts.ledger.fixed).toBe(1);
    // Two calls at once can write over each other's row: put an old one back.
    const key = `digest/${BIG_ID}:ledger:0`;
    const doc = host.docs[key] as any;
    host.docs[key] = { ...doc, rows: { ...doc.rows, [uidOf(3)]: { ...doc.rows[uidOf(3)], status: "open" } } };
    // The gate never trusts the digest: the record decides.
    expect(getLedgerEntry(BIG_ID, didOf(3))!.status).toBe("fixed");
    for (let i = 0; i < 4000 && !healLedgerDigest(BIG_ID, 8); i++);
    expect(ledgerLite(BIG_ID).find((e) => e.id === didOf(3))!.status).toBe("fixed");
  }, 60000);
});
