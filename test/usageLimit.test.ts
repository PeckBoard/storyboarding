// A turn that crashed on a usage, rate or quota limit pauses the run for the
// owner (`needs-owner`) instead of being nudged or counted as idle, for every
// role; the run picks itself back up when that session makes progress again.
// Review mode gets this too; its other watchdog behaviour is unchanged.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { limitReason } from "../src/watchdog";
import { ORC, ok, review, reviewerSid, run, seedReviewing, seedRun } from "./seed";

function endedWith(sid: string, outcome: string, reason = ""): any {
  return JSON.parse(dispatch("session.agent.ended", { session_id: sid, outcome, reason })).payload;
}

describe("limitReason", () => {
  it("matches crashed turns whose reason names a limit, rate, quota or usage", () => {
    for (const reason of ["Usage limit reached", "rate_limit_error", "429 Rate exceeded", "QUOTA exhausted", "You've hit your limit"]) {
      expect(limitReason({ outcome: "crashed", reason })).toBe(reason);
    }
    expect(limitReason({ outcome: "completed", reason: "usage limit" })).toBeNull();
    expect(limitReason({ outcome: "crashed", reason: "process exited with code 1" })).toBeNull();
    expect(limitReason({ outcome: "crashed", reason: "could not generate the image" })).toBeNull();
  });
});

describe("usage limits in review mode", () => {
  it("pauses on the orchestrator's limit, without a nudge, and resumes on its next progress", () => {
    const { host, runId } = seedRun();
    const sent = host.sent.length;
    expect(endedWith("s1", "crashed", "rate limit exceeded (429)")).toMatchObject({ usage_limit: true, paused: true });
    expect(host.sent.length).toBe(sent);
    const r = run(runId);
    expect(r.status).toBe("needs-owner");
    expect(r.owner_reason).toBe("Orchestrator hit a usage limit: rate limit exceeded (429)");
    expect(r.idle_ends).toBe(0);
    // Silent turns while paused are not counted against it.
    expect(endedWith("s1", "completed")).toMatchObject({ live: false });
    expect(run(runId).status).toBe("needs-owner");
    // The owner resumed it: an accepted sbr_* call, then its turn end.
    ok("sbr_set_panes", { panes: ["S4-01", "S4-02"].map((label) => ({ label, image: `boards/ch4/${label}.png` })) }, ORC);
    expect(endedWith("s1", "completed")).toMatchObject({ progress: true });
    expect(run(runId)).toMatchObject({ status: "intake", owner_reason: null, owner_pause: null });
  });

  it("pauses on a reviewer's limit without counting it idle, and resumes when it works again", () => {
    const { host, runId, reviewId } = seedReviewing();
    const sid = reviewerSid("dialogue");
    ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, sid);
    const sent = host.sent.length;
    expect(endedWith(sid.sessionId, "crashed", "Claude usage limit reached")).toMatchObject({ usage_limit: true });
    expect(host.sent.length).toBe(sent);
    const role = review(runId, reviewId).roles.dialogue;
    expect(role.status).toBe("live");
    expect(role.idle_ends ?? 0).toBe(0);
    expect(run(runId)).toMatchObject({ status: "needs-owner", owner_reason: "Dialogue hit a usage limit: Claude usage limit reached" });
    ok("sbr_pane_start", { pane: 0 }, sid);
    endedWith(sid.sessionId, "completed");
    expect(run(runId)).toMatchObject({ status: "reviewing", owner_reason: null });
  });

  it("a crash that is not a limit keeps the old nudge", () => {
    const { runId, reviewId } = seedReviewing();
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: reviewId, role: "anatomy" }, sid);
    expect(endedWith(sid.sessionId, "crashed", "process exited")).toMatchObject({ nudged: true });
    expect(run(runId).status).toBe("reviewing");
  });
});
