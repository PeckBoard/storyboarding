// An anatomy finding is never excused (src/room.ts `excuseRefused`, 1.19.0), nor
// an environment or geospatial one (1.21.0): no
// session, not the plugin and not the arbiter can argue it away or call it
// fixed on the drawing it was found on. Only a new image settles it.

import { describe, expect, it } from "vitest";
import { getLedgerEntry, ledgerLite, saveLedgerEntry } from "../src/records";
import { buildTickets } from "../src/fixdesk";
import { arbiterApply, excuseRefused } from "../src/room";
import { fixTexts } from "../src/rounds";
import { latestFinding } from "../src/writeTools";
import { getPanes, getReview, putPanes, putReview, putRun } from "../src/store";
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

  it("is settled by the new image a later review no longer found it on, unless somebody said it is still there", () => {
    const s = seedAuto({ fixModel: null, roles: ["anatomy", "character"] });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers on the left hand", box: BOX }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    const e = getLedgerEntry(s.runId, ledgerLite(s.runId)[0].id)!;
    // A new image of pane 1, and a review of it that did not file the finding again.
    const r = run(s.runId);
    const next = getPanes(r.id, r.sb_rev).map((p) => (p.index === 1 ? { ...p, image: "new-hand" } : p));
    putPanes(r.id, r.sb_rev + 1, next);
    putRun({ ...r, sb_rev: r.sb_rev + 1, review_ids: [...r.review_ids, "rvlater"] });
    putReview({ ...getReview(r.id, s.reviewId)!, id: "rvlater", sb_rev: r.sb_rev + 1 });
    const looked = { ...e, last_review: "rvlater" };
    expect(excuseRefused(run(s.runId), looked, "fixed")).toBeNull();
    // An entry from before 1.21.0 has no found_review: it is looked up.
    expect(excuseRefused(run(s.runId), { ...looked, found_review: undefined }, "fixed")).toBeNull();
    expect(excuseRefused(run(s.runId), { ...looked, found_review: "rvlater" }, "fixed")).toContain("very drawing it was found on");
    const refused = { sb_rev: r.sb_rev + 1, env_rev: 0, looks_rev: 0, pane_sha: "new-hand" } as any;
    expect(excuseRefused(run(s.runId), { ...looked, refused }, "fixed")).toContain("already found NOT to be fixed");
    expect(excuseRefused(run(s.runId), looked, "resolved-by-evidence")).toContain(e.id);
  });

  it("holds for environment and geospatial findings too, but not for a computed one no reviewer confirmed", () => {
    const s = seedAuto({ fixModel: null, roles: ["environment", "geospatial"] });
    reviewAs(s.reviewId, "environment", { sessionId: "r-e" }, { 1: [{ message: "The hatch is on the wrong wall", box: BOX }] });
    reviewAs(s.reviewId, "geospatial", { sessionId: "r-g" }, { 2: [{ message: "Mara stands on the wrong side of the console", box: BOX }] });
    const fr = { sessionId: "fr-1" };
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, fr);
    for (const role of ["environment", "geospatial"]) {
      const e = getLedgerEntry(s.runId, ledgerLite(s.runId).find((x) => x.role === role)!.id)!;
      expect(err("sbr_ledger_update", { ledger_id: e.id, status: "resolved-by-evidence", note: "Reads well enough." }, fr)).toContain("the set plan of the pane is corrected");
      expect(err("sbr_ledger_update", { ledger_id: e.id, status: "fixed", note: "Reads well enough." }, fr)).toContain("very drawing it was found on");
      expect(getLedgerEntry(s.runId, e.id)).toMatchObject({ status: "open", pending_resolution: null });
      const computed = { ...e, provenance: "computed" as const };
      expect(excuseRefused(run(s.runId), computed, "resolved-by-evidence")).toBeNull();
      const at = { session_id: "r", role, review_id: s.reviewId, at: "" };
      expect(excuseRefused(run(s.runId), { ...computed, confirmed_by: at }, "resolved-by-evidence")).toContain(e.id);
    }
  });
});

describe("what a finding asks for", () => {
  it("is corrected by the findings reviewer or the session that filed it, wherever the painter reads it", () => {
    const s = seedAuto({ fixModel: null, roles: ["anatomy", "character"] });
    const me = { sessionId: "r-a" };
    reviewAs(s.reviewId, "anatomy", me, { 1: [{ message: "Six fingers on the left hand", fix: "Keep the palm prompt.", box: BOX }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    const id = ledgerLite(s.runId)[0].id;
    const fr = { sessionId: "fr-1" };
    expect(ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, fr).ledger[0]).toMatchObject({ ledger_id: id, fix: "Keep the palm prompt." });
    // A note alone changes nothing, and the answer says so.
    const plain = ok("sbr_ledger_update", { ledger_id: id, status: "open", note: "No palm prompt." }, fr);
    expect(plain).toMatchObject({ applied: false, note_stored: false, next: expect.stringContaining("NOT stored") });
    expect(latestFinding(run(s.runId), id)!.fix).toBe("Keep the palm prompt.");
    expect(err("sbr_ledger_update", { ledger_id: id, status: "needs-decision", fix: "x" }, fr)).toContain("goes with status open");
    expect(ok("sbr_ledger_update", { ledger_id: id, status: "open", fix: "Idle screen, no palm." }, fr)).toMatchObject({ fix_stored: true });
    expect(latestFinding(run(s.runId), id)!.fix).toBe("Idle screen, no palm.");
    // The ticket of the next round carries it.
    const asks = () => buildTickets(run(s.runId), getReview(s.runId, s.reviewId)!).tickets.flatMap((t) => t.asks);
    expect(asks().find((a) => a.ledger_id === id)!.fix).toBe("Idle screen, no palm.");
    // Its own reviewer may, another one may not, and none of them sets a status.
    expect(ok("sbr_ledger_update", { ledger_id: id, status: "open", fix: "Blank blue screen." }, me)).toMatchObject({ fix_stored: true });
    expect(asks().find((a) => a.ledger_id === id)!.fix).toBe("Blank blue screen.");
    expect(err("sbr_ledger_update", { ledger_id: id, status: "open", fix: "Something else." }, { sessionId: "r-c" })).toContain("only the session that filed");
    expect(err("sbr_ledger_update", { ledger_id: id, status: "fixed" }, me)).toContain("cannot change the ledger");
    // A ruling goes before the finding, so it is corrected with it.
    arbiterApply(run(s.runId), id, "open", "arb", "Still there.", "Show the palm.");
    ok("sbr_ledger_update", { ledger_id: id, status: "open", fix: "Blank blue screen." }, fr);
    expect(getLedgerEntry(s.runId, id)!.ruling!.text).toBe("Blank blue screen.");
    expect(fixTexts(run(s.runId), ledgerLite(s.runId)).get(id)).toBe("Blank blue screen.");
    // Proposed to be opened again with the right text: stored as well.
    saveLedgerEntry(s.runId, { ...getLedgerEntry(s.runId, id)!, status: "fixed", ruling: null });
    ok("sbr_ledger_update", { ledger_id: id, status: "open", note: "It came back.", fix: "Pale blue screen." }, fr);
    expect(latestFinding(run(s.runId), id)!.fix).toBe("Pale blue screen.");
    saveLedgerEntry(s.runId, { ...getLedgerEntry(s.runId, id)!, status: "open", pending_resolution: null });
    ok("sbr_ledger_update", { ledger_id: id, status: "open", fix: "Blank blue screen." }, fr);
    expect(asks().find((a) => a.ledger_id === id)!.fix).toBe("Blank blue screen.");
  });
});
