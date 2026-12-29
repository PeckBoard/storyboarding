// Card 5d: a reviewer role stayed `checking` after its session's turn had
// ended, twice, on the released plugin (PLAN.md, Card 5c Watchdog Decision):
//   (a) the environment reviewer filed its report and ended its turn, but
//       its role stayed live for twelve minutes with a pane `checking`;
//   (b) the shot-grammar reviewer filed `sbr_report` and ended its turn, but
//       an out-of-scope `sbr_pane_image` read had left that pane `checking`,
//       so the role never finished and held the review open.
// An image read now never sets a pane `checking`; at a turn end a reported
// role finishes with what it reported, and an unfinished role whose turn made
// no accepted call is a silent turn (nudge, then fail).

import { describe, expect, it } from "vitest";
import {
  err,
  expireBatchWindow,
  lastSent,
  ok,
  recordFix,
  review,
  reviewRole,
  reviewerSid,
  run,
  seedReviewing,
} from "./seed";
import { dispatch } from "../src/lib";
import { getLedger, getSessionIndex, getActivity, putReview } from "../src/store";
import { LIMITS } from "../src/types";

function page(path: string): any {
  const out = JSON.parse(
    dispatch("http.request.authed", {
      method: "GET",
      path: `/api/plugin-ui/storyboarding${path}`,
      user: { id: "u1" },
    }),
  );
  return JSON.parse(out.payload.body);
}

function ended(sid: { sessionId: string }): any {
  return JSON.parse(dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" })).payload;
}

/// Round 1 with shot-grammar findings on panes 2 and 3 (SB-F001, SB-F002), then a
/// change to pane 2: the change review's scope is panes 1–3, so 0 and 4 are
/// out of scope.
function changeReview() {
  // The shot-grammar reviewer, as in incident (b); an anatomy, environment or
  // geospatial finding would never be proposed fixed on the drawing it was
  // found on.
  const seeded = seedReviewing({ roles: ["dialogue", "shot_grammar"] });
  reviewRole(seeded.reviewId, "dialogue");
  reviewRole(seeded.reviewId, "shot_grammar", {
    findings: { 2: { message: "The hatch is on the wrong wall" }, 3: { message: "The rail is missing" } },
  });
  const change = recordFix({ summary: "Redrew S4-03", panes: [2] });
  expireBatchWindow(seeded.runId, change.review.id);
  page("/state");
  const reviewId = change.review.id as string;
  expect(review(seeded.runId, reviewId).scope).toEqual([1, 2, 3]);
  return { seeded, reviewId };
}

describe("an image read never leaves a pane checking", () => {
  it("(b) a role that read an out-of-scope pane finishes on its report, without a turn end", () => {
    const { seeded, reviewId } = changeReview();
    const sid = reviewerSid("shot_grammar", 2);
    ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, sid);
    // The comparison read the shot-grammar reviewer made on Change Review 15.
    const seen = ok("sbr_pane_image", { pane: 0 }, sid);
    expect(seen.label).toBe(seeded.labels[0]);
    let state = review(seeded.runId, reviewId).roles.shot_grammar;
    expect(state.panes["0"]).toBe("n/a");
    expect(state.current_pane).toBe(null);
    expect(state.activity).toContain("Comparing with");

    for (const pane of [1, 2, 3]) {
      ok("sbr_pane_image", { pane }, sid);
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    // A last look after the panes are done, and again after the report.
    ok("sbr_pane_image", { pane: 4 }, sid);
    ok("sbr_report", { review_id: reviewId, data: { headline: "clear" } }, sid);
    ok("sbr_pane_image", { pane: 0 }, sid);

    state = review(seeded.runId, reviewId).roles.shot_grammar;
    expect(state.status).toBe("clear");
    expect(Object.values(state.panes)).not.toContain("checking");
    expect(state.panes["0"]).toBe("n/a");
    expect(state.panes["4"]).toBe("n/a");
  });

  it("(b) a turn end finishes a reported role a released plugin left with an out-of-scope pane checking", () => {
    const { seeded, reviewId } = changeReview();
    reviewRole(reviewId, "dialogue", { round: 2 });
    const sid = reviewerSid("shot_grammar", 2);
    ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, sid);
    for (const pane of [1, 2, 3]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    // What v0.1.0 wrote for the comparison read: out-of-scope pane 0 checking.
    const r = review(seeded.runId, reviewId);
    r.roles.shot_grammar.panes["0"] = "checking";
    putReview(r);
    ok("sbr_report", { review_id: reviewId, data: { headline: "clear" } }, sid);
    expect(review(seeded.runId, reviewId).roles.shot_grammar.status).toBe("clear");

    // Only the panes in scope decide it, so the review finishes and both
    // entries the role re-checked in scope are PROPOSED fixed on its word
    // (their originators agree or not; docs/WRITER.md).
    const r2 = review(seeded.runId, reviewId);
    expect(r2.status).toBe("done");
    const ledger = getLedger(seeded.runId).entries;
    expect(ledger["SB-F001"].pending_resolution?.status).toBe("fixed");
    expect(ledger["SB-F002"].pending_resolution?.status).toBe("fixed");
  });

  it("(b) the stale checking pane on a role still live is released at its turn end", () => {
    const { seeded, reviewId } = changeReview();
    reviewRole(reviewId, "dialogue", { round: 2 });
    const sid = reviewerSid("shot_grammar", 2);
    ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, sid);
    for (const pane of [1, 2, 3]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: reviewId, data: { headline: "clear" } }, sid);
    // Put the role back to the exact v0.1.0 state of Change Review 15: live,
    // one report, only out-of-scope pane 0 checking.
    const r = review(seeded.runId, reviewId);
    r.status = "running";
    r.roles.shot_grammar.status = "live";
    r.roles.shot_grammar.finished_at = null;
    r.roles.shot_grammar.panes["0"] = "checking";
    putReview(r);

    const out = ended(sid);
    expect(out.finished).toBe("clear");
    const after = review(seeded.runId, reviewId);
    expect(after.roles.shot_grammar.status).toBe("clear");
    expect(after.roles.shot_grammar.panes["0"]).toBe("n/a");
  });
});

describe("a turn end settles the role from its authoritative state", () => {
  it("(a) a role that reported and ended its turn with a pane in scope checking finishes with what it reported", () => {
    const { seeded, reviewId } = changeReview();
    reviewRole(reviewId, "dialogue", { round: 2 });
    const sid = reviewerSid("shot_grammar", 2);
    ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, sid);
    for (const pane of [1, 2]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_pane_start", { pane: 3 }, sid);
    ok("sbr_report", { review_id: reviewId, data: { headline: "looked at the room" } }, sid);
    // Reported, but pane 3 is still checking: the released plugin left the
    // role live here until the owner cancelled.
    expect(review(seeded.runId, reviewId).roles.shot_grammar.status).toBe("live");

    const out = ended(sid);
    expect(out.finished).toBe("clear");
    expect(out.unchecked).toEqual([3]);
    const after = review(seeded.runId, reviewId);
    expect(after.roles.shot_grammar.status).toBe("clear");
    expect(after.roles.shot_grammar.panes["3"]).toBe("pending");
    expect(after.roles.shot_grammar.current_pane).toBe(null);
    expect(after.status).toBe("done");
    // `fixed` is claimed only where the role gave a result: pane 2 yes, the
    // `fixed` is proposed only where the role gave a result: pane 2 yes, the
    // pane it never finished no.
    const ledger = getLedger(seeded.runId).entries;
    expect(ledger["SB-F001"]).toMatchObject({ status: "open", pending_resolution: expect.objectContaining({ status: "fixed" }) });
    expect(ledger["SB-F002"]).toMatchObject({ status: "open", pending_resolution: null });
    expect(getActivity(seeded.runId).some((l) => l.text.includes("unchecked"))).toBe(true);
  });

  it("a role left with a pane checking and only image reads in its turn is a silent turn: nudge, then fail", () => {
    const { seeded, reviewId } = changeReview();
    reviewRole(reviewId, "dialogue", { round: 2 });
    const sid = reviewerSid("shot_grammar", 2);
    ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, sid);
    ok("sbr_pane_start", { pane: 1 }, sid);
    // That turn made progress but left the role unfinished: a nudge that
    // names what is missing.
    expect(ended(sid).nudged).toBe(true);
    expect(lastSent(seeded.host).text).toContain("before your part was finished");
    expect(lastSent(seeded.host).text).toContain(`1 (${seeded.labels[1]})`);
    expect(review(seeded.runId, reviewId).roles.shot_grammar.panes["1"]).toBe("pending");

    // A turn of nothing but looking is silent.
    ok("sbr_pane_image", { pane: 1 }, sid);
    ok("sbr_pane_image", { pane: 0 }, sid);
    expect(ended(sid).nudged).toBe(true);
    expect(lastSent(seeded.host).text).toContain("without calling any sbr_* tool");
    expect(review(seeded.runId, reviewId).roles.shot_grammar.idle_ends).toBe(1);

    ok("sbr_pane_image", { pane: 2 }, sid);
    expect(ended(sid).failed).toBe(true);
    const after = review(seeded.runId, reviewId);
    expect(after.roles.shot_grammar.status).toBe("failed");
    expect(Object.values(after.roles.shot_grammar.panes)).not.toContain("checking");
    // A failed role does not hold the review open and proves nothing.
    expect(after.status).toBe("done");
    const ledger = getLedger(seeded.runId).entries;
    expect(ledger["SB-F001"].status).toBe("open");
    expect(ledger["SB-F002"].status).toBe("open");
    expect(err("sbr_pane_done", { pane: 1, result: "clear" }, sid)).toContain("done");
  });

  it("caps the nudges for turns that make progress but never finish", () => {
    const { seeded, reviewId } = changeReview();
    const sid = reviewerSid("shot_grammar", 2);
    ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, sid);
    for (let i = 0; i < LIMITS.roleNudges; i++) {
      ok("sbr_pane_start", { pane: 1 }, sid);
      expect(ended(sid).nudged).toBe(true);
    }
    ok("sbr_pane_start", { pane: 1 }, sid);
    expect(ended(sid).failed).toBe(true);
    expect(review(seeded.runId, reviewId).roles.shot_grammar.status).toBe("failed");
  });
});

describe("the helper watchdog", () => {
  it("does not tell a findings reviewer it stopped after a turn that moved the ledger", () => {
    const { seeded } = changeReview();
    const fr = { sessionId: "fr-1" };
    const before = seeded.host.sent.length;
    ok("sbr_ledger_update", { run_id: seeded.runId, ledger_id: "SB-F001", status: "needs-decision", note: "x" }, fr);
    expect(ended(fr).progress).toBe(true);
    ok("sbr_ledger_update", { ledger_id: "SB-F002", status: "needs-decision", note: "y" }, fr);
    expect(ended(fr).progress).toBe(true);
    expect(seeded.host.sent.length).toBe(before);
    expect(getActivity(seeded.runId).some((l) => l.text.includes("without finishing"))).toBe(false);

    // A silent turn is still nudged once, then left alone.
    expect(ended(fr).nudged).toBe(true);
    expect(ended(fr).given_up).toBe(true);
    expect(getSessionIndex("fr-1")!.idle_ends).toBe(2);
    expect(run(seeded.runId).status).toBe("reviewing");
  });
});
