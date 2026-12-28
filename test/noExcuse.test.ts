// An anatomy finding is never excused (src/room.ts `excuseRefused`, 1.19.0): no
// session, not the plugin and not the arbiter can argue it away or call it
// fixed on the drawing it was found on. Only a new image settles it.

import { describe, expect, it } from "vitest";
import { getLedgerEntry, ledgerLite } from "../src/records";
import { excuseRefused } from "../src/room";
import { BOX, ended, err, ok, post, reviewAs, run, seedAuto } from "./autoSeed";

describe("an anatomy finding", () => {
  it("cannot be argued away or called fixed on the same drawing, by anybody in the run", () => {
    const s = seedAuto({ fixModel: null, roles: ["anatomy", "character"] });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers on the left hand", box: BOX }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" }, { 2: [{ message: "Patch on the wrong shoulder", box: BOX }] });
    const hand = ledgerLite(s.runId).find((e) => e.role === "anatomy")!;
    const patch = ledgerLite(s.runId).find((e) => e.role === "character")!;
    const fr = { sessionId: "fr-1" };
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, fr);
    // The findings reviewer: neither excuse is taken.
    expect(err("sbr_ledger_update", { ledger_id: hand.id, status: "resolved-by-evidence", note: "It reads as five fingers at this size." }, fr)).toContain("cannot be excused, argued away or called no problem");
    expect(err("sbr_ledger_update", { ledger_id: hand.id, status: "fixed", note: "Looks fine on a second look." }, fr)).toContain("fixed by a new image, never by a second look");
    expect(getLedgerEntry(s.runId, hand.id)).toMatchObject({ status: "open", pending_resolution: null });
    // Another reviewer's finding can still be settled the usual way.
    ok("sbr_ledger_update", { ledger_id: patch.id, status: "resolved-by-evidence", note: "The sheet has it on that shoulder." }, fr);
    expect(getLedgerEntry(s.runId, patch.id)!.pending_resolution).toMatchObject({ status: "resolved-by-evidence" });
    ok("sbr_ledger_update", { ledger_id: hand.id, status: "open", note: "Must be redrawn." }, fr);
    ended(fr);
    // The rule itself, for every way a status is written.
    const r = run(s.runId);
    const e = getLedgerEntry(s.runId, hand.id)!;
    expect(excuseRefused(r, e, "resolved-by-evidence")).toContain(hand.id);
    expect(excuseRefused(r, e, "fixed")).toContain("very drawing it was found on");
    expect(excuseRefused(r, e, "open")).toBeNull();
    expect(excuseRefused(r, e, "needs-decision")).toBeNull();
    expect(excuseRefused(r, getLedgerEntry(s.runId, patch.id)!, "resolved-by-evidence")).toBeNull();
    expect(getLedgerEntry(s.runId, hand.id)!.status).toBe("open");
    // What the owner noted on the page is nobody's to excuse either, whatever it is about.
    const note = post("/input/add", { id: s.runId, pane: 3, about: "environment", text: "Her head is turned the wrong way round." }).json;
    const mine = getLedgerEntry(s.runId, note.finding)!;
    expect(mine).toMatchObject({ role: "environment", provenance: "owner" });
    expect(excuseRefused(run(s.runId), mine, "resolved-by-evidence")).toContain("the owner's own finding");
    expect(excuseRefused(run(s.runId), mine, "fixed")).toContain("very drawing it was found on");
  });
});
