// The ledger is shown LATE — only after a reviewer's first report in a change
// review (PLAN.md, Flow Rules) — so a reviewer must still be able to file a
// finding after that report, or "report one again only if you can still see
// it" is impossible. The card 5 run hit exactly that: the shot-grammar
// reviewer reported that earlier findings appear only once re-filing is
// refused.

import { describe, expect, it } from "vitest";
import {
  clearSweep,
  err,
  expireBatchWindow,
  ok,
  reviewRole,
  reviewerSid,
  review,
  seedReviewing,
} from "./seed";
import { dispatch } from "../src/lib";
import { putReview } from "../src/store";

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

describe("a reviewer that has already reported", () => {
  function changeReview() {
    const seeded = seedReviewing({ roles: ["dialogue", "anatomy"] });
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(seeded.reviewId, "anatomy");
    const change = ok("sbr_submit_change", { summary: "Redrew S4-03", panes: [2] });
    expireBatchWindow(seeded.runId, change.review.id);
    page("/state");
    return { seeded, reviewId: change.review.id as string };
  }

  it("sees the ledger on a second brief and can still report what is still there", () => {
    const { seeded, reviewId } = changeReview();
    const sid = reviewerSid("dialogue", 2);
    const first = ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, sid);
    expect(first.ledger).toEqual([]);
    for (const pane of first.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: reviewId, data: { headline: "first look" } }, sid);
    expect(review(seeded.runId, reviewId).roles.dialogue.status).toBe("clear");

    // Now the ledger is shown, and the entry it lists can be reported again.
    const second = ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, sid);
    expect(second.ledger.map((e: any) => e.ledger_id)).toContain("SB-F001");

    const filed = ok(
      "sbr_finding",
      { pane: 2, severity: "MAJOR", message: "Line 218 has no pane", ledger_id: "SB-F001" },
      sid,
    );
    expect(filed.finding.ledger_id).toBe("SB-F001");
    expect(filed.finding.kind).toBe("still");
    // Its sweep is owed, so it is not finished again until it answers it.
    expect(review(seeded.runId, reviewId).roles.dialogue.status).toBe("live");
    clearSweep(reviewId, filed.sweep, sid);
    expect(review(seeded.runId, reviewId).roles.dialogue.status).toBe("findings");
  });

  it("is still refused once the watchdog failed its role", () => {
    const { seeded, reviewId } = changeReview();
    const sid = reviewerSid("dialogue", 2);
    const brief = ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, sid);
    for (const pane of brief.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: reviewId, data: { headline: "first look" } }, sid);

    const r = review(seeded.runId, reviewId);
    r.roles.dialogue.status = "failed";
    putReview(r);
    const e = err("sbr_finding", { pane: 2, severity: "MAJOR", message: "x" }, sid);
    expect(e).toContain("failed");
  });
});
