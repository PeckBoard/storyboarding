import { beforeEach, describe, expect, it } from "vitest";
import { docStore, hostCalls, setHandlers } from "./fakeHost";
import {
  ACTIVITY,
  DOC_BUDGET_BYTES,
  IMG,
  RUNS,
  appendActivity,
  assertFits,
  clip,
  deleteImage,
  docBytes,
  envKey,
  findingsKey,
  getActivity,
  getImageChunk,
  getImageMeta,
  getRun,
  getSessionIndex,
  imageChunkKey,
  listRuns,
  panesKey,
  putDoc,
  putImage,
  putRun,
  putSessionIndex,
  readImage,
  reportKey,
  reviewKey,
  utf8Bytes,
} from "../src/store";
import { LIMITS, type Run } from "../src/types";

let store: ReturnType<typeof docStore>;
beforeEach(() => {
  store = docStore();
  setHandlers(store.handlers);
});

function run(id: string, at: string): Run {
  return {
    id,
    folder_id: "f1",
    title: "Chapter 4 — Airlock",
    manuscript: "manuscript/ch4.md",
    references: [],
    storyboard_source: "boards/ch4",
    sb_rev: 0,
    env_rev: 0,
    status: "intake",
    phase: "intake",
    settings: { batchWindowSec: 60, roundCap: 3, roles: ["dialogue"], models: { dialogue: "m" } },
    model: "m",
    session_id: null,
    review_ids: [],
    pane_count: 0,
    open_findings: 0,
    now: "",
    error: null,
    started_by: "user:1",
    created_at: at,
    updated_at: at,
  };
}

describe("size checks", () => {
  it("counts UTF-8 bytes, not characters", () => {
    expect(utf8Bytes("abc")).toBe(3);
    expect(utf8Bytes("é")).toBe(2);
    expect(utf8Bytes("…")).toBe(3);
    expect(utf8Bytes("🙂")).toBe(4); // one surrogate pair
    expect(utf8Bytes("\ud800")).toBe(3); // lone surrogate
    expect(docBytes({ a: "é" })).toBe(utf8Bytes('{"a":"é"}'));
  });

  it("accepts a document at the budget and refuses one over it", () => {
    // `{"s":"…"}` adds 8 bytes around the string.
    const fits = { s: "x".repeat(DOC_BUDGET_BYTES - 8) };
    expect(docBytes(fits)).toBe(DOC_BUDGET_BYTES);
    expect(() => assertFits(RUNS, "r1", fits)).not.toThrow();
    const over = { s: "x".repeat(DOC_BUDGET_BYTES - 7) };
    expect(() => assertFits(RUNS, "r1", over)).toThrow(/runs document r1 would be 250001 bytes, over the 250000-byte/);
  });

  it("counts multi-byte text against the byte budget", () => {
    // Half the characters, the same bytes: a character-based check would pass.
    const over = { s: "é".repeat(DOC_BUDGET_BYTES / 2) };
    expect(() => assertFits(RUNS, "r1", over)).toThrow(/over the 250000-byte document limit/);
  });

  it("every write goes through the check", () => {
    expect(() => putDoc(RUNS, "r1", { s: "x".repeat(DOC_BUDGET_BYTES) })).toThrow(/over the 250000-byte/);
    expect(hostCalls.filter((c) => c.name === "peckboard_store_put")).toEqual([]);
  });

  it("clip keeps the limit and marks what it cut", () => {
    expect(clip("abc", 5)).toBe("abc");
    expect(clip("abcdef", 4)).toBe("abc…");
    expect(clip("abcdef", 4).length).toBe(4);
  });
});

describe("collection keys", () => {
  it("follows the plan's layout", () => {
    expect(panesKey("r1", 12)).toBe("r1:12");
    expect(reviewKey("r1", "v3")).toBe("r1:v3");
    expect(findingsKey("r1", "v3")).toBe("r1:v3");
    expect(envKey("r1", 7)).toBe("r1:7");
    expect(envKey("r1", 7, "ops")).toBe("r1:7:ops");
    expect(reportKey("r1", "v3", "anatomy")).toBe("r1:v3:anatomy");
    expect(imageChunkKey("abc", 2)).toBe("abc:2");
  });
});

describe("runs", () => {
  it("round-trips and lists newest first", () => {
    putRun(run("a", "2026-01-01T00:00:00.000Z"));
    putRun(run("b", "2026-02-01T00:00:00.000Z"));
    expect(getRun("a")?.title).toBe("Chapter 4 — Airlock");
    expect(getRun("zz")).toBe(null);
    expect(listRuns().map((r) => r.id)).toEqual(["b", "a"]);
    expect(Object.keys(store.docs)).toContain("runs/a");
  });
});

describe("activity", () => {
  it("prepends, clips the line and keeps the newest 200", () => {
    for (let i = 0; i < LIMITS.activity + 5; i++) appendActivity("r1", `line ${i}`, "info");
    const items = getActivity("r1");
    expect(items.length).toBe(LIMITS.activity);
    expect(items[0].text).toBe(`line ${LIMITS.activity + 4}`);
    const line = appendActivity("r1", "x".repeat(LIMITS.activityLine + 50), "finding");
    expect(line.text.length).toBe(LIMITS.activityLine);
    expect(line.status).toBe("finding");
    expect(getActivity("r1")[0].text.endsWith("…")).toBe(true);
  });

  it("keeps 200 full-length multi-byte lines inside the budget", () => {
    // The line clip (200 characters) plus the 200-line cap is what keeps the
    // document small; the trimming loop in appendActivity is the backstop.
    const long = "…".repeat(LIMITS.activityLine * 2);
    for (let i = 0; i < LIMITS.activity + 10; i++) appendActivity("r1", long, "info");
    const items = getActivity("r1");
    expect(items.length).toBe(LIMITS.activity);
    expect(items[0].text.length).toBe(LIMITS.activityLine);
    expect(docBytes({ items })).toBeLessThanOrEqual(DOC_BUDGET_BYTES);
    expect(Object.keys(store.docs)).toContain(`${ACTIVITY}/r1`);
  });
});

describe("session index", () => {
  it("round-trips run, review and role", () => {
    putSessionIndex("s1", { run_id: "r1", review_id: null, role: "orchestrator" });
    putSessionIndex("s2", { run_id: "r1", review_id: "v1", role: "anatomy" });
    const counters = { idle_ends: 0, progress_seq: 0, seq_at_last_end: 0 };
    expect(getSessionIndex("s1")).toEqual({ run_id: "r1", review_id: null, role: "orchestrator", ...counters });
    expect(getSessionIndex("s2")).toEqual({ run_id: "r1", review_id: "v1", role: "anatomy", ...counters });
    expect(getSessionIndex("nope")).toBe(null);
  });
});

describe("image chunk store", () => {
  const meta = { mime: "image/png", width: 400, height: 240 };

  it("round-trips a small image in one chunk", () => {
    const base64 = "aGVsbG8=";
    const header = putImage("sha-small", meta, base64);
    expect(header).toEqual({ mime: "image/png", width: 400, height: 240, chunks: 1, base64_len: 8 });
    expect(getImageMeta("sha-small")).toEqual(header);
    expect(getImageChunk("sha-small", 0)).toBe(base64);
    expect(getImageChunk("sha-small", 1)).toBe(null);
    expect(readImage("sha-small")).toEqual({ meta: header, base64 });
    expect(Object.keys(store.docs).sort()).toEqual([`${IMG}/sha-small`, `${IMG}/sha-small:0`]);
  });

  it("splits a large image into chunks of at most 200,000 characters", () => {
    const base64 = "a".repeat(LIMITS.imageChunk * 2 + 17);
    const header = putImage("sha-big", meta, base64);
    expect(header.chunks).toBe(3);
    expect(getImageChunk("sha-big", 0)!.length).toBe(LIMITS.imageChunk);
    expect(getImageChunk("sha-big", 1)!.length).toBe(LIMITS.imageChunk);
    expect(getImageChunk("sha-big", 2)!.length).toBe(17);
    const read = readImage("sha-big")!;
    expect(read.base64).toBe(base64);
    expect(read.base64.length).toBe(base64.length);
    // Every chunk document stays inside the budget.
    for (let n = 0; n < header.chunks; n++) {
      expect(docBytes({ data: getImageChunk("sha-big", n) })).toBeLessThanOrEqual(DOC_BUDGET_BYTES);
    }
  });

  it("writes the chunks before the header", () => {
    putImage("sha-order", meta, "a".repeat(LIMITS.imageChunk + 1));
    const puts = hostCalls.filter((c) => c.name === "peckboard_store_put").map((c) => c.input.key);
    expect(puts).toEqual(["sha-order:0", "sha-order:1", "sha-order"]);
  });

  it("refuses an image that would need too many chunks", () => {
    const base64 = "a".repeat(LIMITS.imageChunk * LIMITS.imageChunks + 1);
    expect(() => putImage("sha-huge", meta, base64)).toThrow(/over the 1600000-character limit/);
    expect(getImageMeta("sha-huge")).toBe(null);
  });

  it("refuses an empty image and a missing sha", () => {
    expect(() => putImage("", meta, "aa")).toThrow(/image sha is required/);
    expect(() => putImage("sha", meta, "")).toThrow(/has no data/);
  });

  it("reports a missing chunk instead of returning a truncated image", () => {
    putImage("sha-cut", meta, "a".repeat(LIMITS.imageChunk + 5));
    delete store.docs[`${IMG}/sha-cut:1`];
    expect(() => readImage("sha-cut")).toThrow(/missing chunk 1 of 2/);
  });

  it("reports a header that disagrees with the chunks", () => {
    putImage("sha-odd", meta, "aaaa");
    store.docs[`${IMG}/sha-odd`] = { ...getImageMeta("sha-odd"), base64_len: 9 };
    expect(() => readImage("sha-odd")).toThrow(/but its header says 9/);
  });

  it("returns null for an image that is not stored", () => {
    expect(readImage("nope")).toBe(null);
    expect(getImageMeta("nope")).toBe(null);
  });

  it("deletes the header first, then every chunk", () => {
    putImage("sha-del", meta, "a".repeat(LIMITS.imageChunk + 1));
    deleteImage("sha-del");
    expect(Object.keys(store.docs)).toEqual([]);
    const deletes = hostCalls.filter((c) => c.name === "peckboard_store_delete").map((c) => c.input.key);
    expect(deletes).toEqual(["sha-del", "sha-del:0", "sha-del:1"]);
  });
});
