// The owner's restore on the live run's shape and size (liveSeed.ts), through
// the HTTP dispatch. On 1.8.5 the apply made 145 store reads, most of them the
// migration's backup and every other sweep item's records; on a slow, busy
// instance the call ran out of time (HTTP 500 "plugin did not produce a
// response"). Its cost must not grow with the run.

import { describe, expect, it } from "vitest";
import { hostCalls } from "./fakeHost";
import { get, post, storeSnapshot } from "./legacySeed";
import { LOCK_MS } from "../src/lock";
import { restoreTesting } from "../src/restore";
import { LIVE_BOX, LIVE_FID, LIVE_FIX, LIVE_MSG, LIVE_SOURCE, liveRun } from "./liveSeed";
import { countReads } from "./scaleSeed";
import { USER, ok } from "./seed";

/// A killed call cannot give its run's lock back: it lapses (lock.ts).
const lapse = (docs: Record<string, any>) => {
  for (const k of Object.keys(docs)) if (k.startsWith("lock/")) docs[k].at -= LOCK_MS.ttl;
};
const puts = () => hostCalls.filter((c) => c.name === "peckboard_store_put" || c.name === "peckboard_store_delete").length;
/// The page's own request bodies (page/restore.js).
const DRY = { finding_id: LIVE_FID, dry_run: true };
const APPLY = { finding_id: LIVE_FID, dry_run: false, box: LIVE_BOX, source: LIVE_SOURCE, evidence: "" };

describe("restore-origin at the live run's size", () => {
  it("has the live shape: 325 entries, next 326, 390 findings, 56 sweeps, the sweep on framing's SB-F307", () => {
    const s = liveRun();
    expect(s.rows).toHaveLength(325);
    expect(s.docs[`ledger/${s.runId}`].next).toBe(326);
    const count = (p: string) => Object.keys(s.docs).filter((k) => k.startsWith(p)).length;
    expect(count(`findings/${s.runId}/`)).toBe(390);
    expect(count(`sweep/${s.runId}:${s.reviewId}/`)).toBe(56);
    expect(s.docs[`sweep/${s.runId}:${s.reviewId}/${LIVE_FID}`]).toMatchObject({ ledger_id: "SB-F307", ledger_uid: s.framingUid });
    const rn = get("/run", `id=${s.runId}`).json.repair_needed;
    expect(rn).toEqual([expect.objectContaining({ kind: "missing_origin", finding_id: LIVE_FID, owed: [97] })]);
  });

  it("dry run, apply, audit, an empty repair list, then Resume — within a fixed read budget", () => {
    const s = liveRun();
    get("/run", `id=${s.runId}`); // the page is open: the digests are built
    const before = storeSnapshot(s.host);
    const d = countReads(() => post("/restore-origin", { id: s.runId, ...DRY }));
    expect(d.out.status).toBe(200);
    expect(d.out.json).toMatchObject({ display_id: "SB-F326", finding: { message: LIVE_MSG, fix: LIVE_FIX, pane: 99, severity: "MAJOR" } });
    expect(d.reads).toBeLessThanOrEqual(35);
    expect(puts()).toBe(0);
    expect(storeSnapshot(s.host)).toBe(before);

    const framing = JSON.stringify(s.docs[`ledger/${s.runId}/${s.framingUid}`]);
    const a = countReads(() => post("/restore-origin", { id: s.runId, ...APPLY }));
    expect(a.out.json.error).toBeUndefined();
    expect(a.out.json).toMatchObject({ applied: true, verified: true, display_id: "SB-F326" });
    expect(a.reads).toBeLessThanOrEqual(45);
    expect(puts()).toBeLessThanOrEqual(35);
    expect(JSON.stringify(s.docs[`ledger/${s.runId}/${s.framingUid}`])).toBe(framing);
    expect(ok("sbr_audit", { run_id: s.runId, finding_id: LIVE_FID }, USER).mapping.verdict).toBe("bound_to_own_entry");
    expect(get("/run", `id=${s.runId}`).json.repair_needed).toEqual([]);
    const r = post("/resume", { id: s.runId, note: "" });
    expect(r.json.error).toBeUndefined();
    expect(r.status).toBe(200);
  });

  it("an apply cut off between its writes is finished by the next one, then reported as restored", () => {
    const s = liveRun();
    // Every write fails after the ledger index row, and the process is gone:
    // no rollback runs either.
    const put = s.host.handlers.peckboard_store_put;
    const del = s.host.handlers.peckboard_store_delete;
    let dead = false;
    s.host.handlers.peckboard_store_put = (i: any) => {
      if (dead) throw new Error("cut off");
      const out = put(i);
      if (i.collection === "ledger" && i.key.includes(":idx:")) dead = true;
      return out;
    };
    s.host.handlers.peckboard_store_delete = (i: any) => {
      if (dead) throw new Error("cut off");
      return del(i);
    };
    expect(post("/restore-origin", { id: s.runId, ...APPLY }).status).toBe(400);
    expect(Object.keys(s.docs).some((k) => k.startsWith("intent/"))).toBe(true);
    expect(s.docs[`findings/${s.runId}/${LIVE_FID}`]).toBeUndefined();
    s.host.handlers.peckboard_store_put = put;
    s.host.handlers.peckboard_store_delete = del;
    // Until the lock lapses nobody else writes the run.
    lapse(s.docs);

    const again = post("/restore-origin", { id: s.runId, ...APPLY });
    expect(again.json.error).toBeUndefined();
    expect(again.json).toMatchObject({ already_restored: true, display_id: "SB-F326" });
    expect(Object.keys(s.docs).some((k) => k.startsWith("intent/"))).toBe(false);
    expect(ok("sbr_audit", { run_id: s.runId, finding_id: LIVE_FID }, USER).mapping.verdict).toBe("bound_to_own_entry");
  });

  it("a kill after ANY store write leaves a state the next apply completes, framing's entry untouched", () => {
    const seeded = liveRun();
    const start = JSON.stringify(seeded.docs);
    const put = seeded.host.handlers.peckboard_store_put;
    const del = seeded.host.handlers.peckboard_store_delete;
    const docs = seeded.docs;
    const reset = () => {
      for (const k of Object.keys(docs)) delete docs[k];
      Object.assign(docs, JSON.parse(start));
    };
    const framingKey = `ledger/${seeded.runId}/${seeded.framingUid}`;
    const framing = JSON.stringify(docs[framingKey]);
    let total = 0;
    const limited = (limit: number) => {
      let n = 0;
      const step = (fn: (i: any) => unknown) => (i: any) => {
        if (n >= limit) throw new Error("killed");
        n++;
        total = n;
        return fn(i);
      };
      seeded.host.handlers.peckboard_store_put = step(put);
      seeded.host.handlers.peckboard_store_delete = step(del);
    };
    limited(Infinity);
    expect(post("/restore-origin", { id: seeded.runId, ...APPLY }).status).toBe(200);
    const writes = total;
    for (let k = 0; k < writes; k++) {
      reset();
      limited(k);
      post("/restore-origin", { id: seeded.runId, ...APPLY });
      limited(Infinity);
      lapse(docs);
      const r = post("/restore-origin", { id: seeded.runId, ...APPLY });
      expect(r.json.error, `killed after write ${k} of ${writes}`).toBeUndefined();
      expect(r.json.display_id).toBe("SB-F326");
      expect(docs[`ledger/${seeded.runId}:idx:0`].rows).toHaveLength(326);
      expect(docs[`findings/${seeded.runId}/${LIVE_FID}`].ledger_uid).toBe(docs[`sweep/${seeded.runId}:${seeded.reviewId}/${LIVE_FID}`].ledger_uid);
      expect(JSON.stringify(docs[framingKey])).toBe(framing);
      expect(Object.keys(docs).some((x) => x.startsWith("intent/"))).toBe(false);
    }
  }, 60000);

  it("a rollback killed after any of its writes is finished by the next apply, which then restores", () => {
    const s = liveRun();
    const start = JSON.stringify(s.docs);
    const put = s.host.handlers.peckboard_store_put;
    const del = s.host.handlers.peckboard_store_delete;
    for (let k = 0; k < 14; k++) {
      for (const x of Object.keys(s.docs)) delete s.docs[x];
      Object.assign(s.docs, JSON.parse(start));
      restoreTesting.afterApply = () => {
        let n = 0;
        const step = (fn: (i: any) => unknown) => (i: any) => {
          if (n++ >= k) throw new Error("killed");
          return fn(i);
        };
        s.host.handlers.peckboard_store_put = step(put);
        s.host.handlers.peckboard_store_delete = step(del);
        throw new Error("forced mismatch");
      };
      expect(post("/restore-origin", { id: s.runId, ...APPLY }).status).toBe(400);
      restoreTesting.afterApply = null;
      s.host.handlers.peckboard_store_put = put;
      s.host.handlers.peckboard_store_delete = del;
      lapse(s.docs);
      const r = post("/restore-origin", { id: s.runId, ...APPLY });
      expect(r.json.error, `rollback killed after write ${k}`).toBeUndefined();
      expect(r.json.display_id).toBe("SB-F326");
      expect(s.docs[`ledger/${s.runId}:idx:0`].rows).toHaveLength(326);
    }
  }, 60000);

  it("does not call a finding restored when its sweep is bound to another entry again", () => {
    const s = liveRun();
    expect(post("/restore-origin", { id: s.runId, ...APPLY }).status).toBe(200);
    // The entry the finding and its sweep both name is not theirs.
    const uid = s.docs[`findings/${s.runId}/${LIVE_FID}`].ledger_uid;
    s.docs[`ledger/${s.runId}/${uid}`].pane = 12;
    const r = post("/restore-origin", { id: s.runId, ...DRY });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/was restored as SB-F326, but its records are not sound/);
  });
});
