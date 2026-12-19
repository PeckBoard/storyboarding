// Issue sweep (src/sweep.ts, docs/WRITER.md Issue Sweep): a finding on pane N
// asks the reviewer about N-3…N+3, each hit extends that side three panes past
// it, a side ends after three clean panes past its last hit or at the run's
// edge; hits become linked findings; sbr_report is refused while panes are owed.

import { describe, expect, it } from "vitest";
import { applyAnswer, newSides, owedPanes } from "../src/sweep";
import { getFindings, getLedger } from "../src/store";
import { onAgentEnded } from "../src/watchdog";
import { err, lastSent, ok, review, reviewRole, reviewerSid, seedReviewing } from "./seed";

function labels(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `S1-${String(i + 1).padStart(2, "0")}`);
}

function briefed(n: number, roles = ["anatomy", "cold_read"]) {
  const seeded = seedReviewing({ labels: labels(n), roles });
  const sid = reviewerSid("anatomy");
  ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
  return { ...seeded, sid };
}

function find(reviewId: string, sid: any, pane: number, message = "Left glove has six fingers"): any {
  return ok("sbr_finding", { pane, severity: "MAJOR", message, fix: "Draw five fingers", box: [0.2, 0.2, 0.1, 0.1] }, sid);
}

function sweep(s: { reviewId: string; sid: any }, findingId: string, pane: number, same: boolean, extra: any = {}): any {
  return ok("sbr_sweep", { review_id: s.reviewId, finding_id: findingId, pane, same, ...extra }, s.sid);
}

describe("the sweep frontier (pure)", () => {
  it("the 54 example: 51–53 and 55–57, then 56 → 59, 53 → 50, clean 57–59 ends the right", () => {
    const item = { origin: 54, ...newSides(54, 100), answers: {} as Record<string, any> };
    expect(owedPanes(item)).toEqual({ left: [53, 52, 51], right: [55, 56, 57] });
    const at = { note: "", linked: null, at: "" };
    applyAnswer(item, 56, true, 100, at);
    expect(item.right.limit).toBe(59);
    applyAnswer(item, 53, true, 100, at);
    expect(item.left.limit).toBe(50);
    applyAnswer(item, 55, false, 100, at);
    for (const p of [57, 58, 59]) applyAnswer(item, p, false, 100, at);
    expect(owedPanes(item).right).toEqual([]);
    expect(owedPanes(item).left).toEqual([52, 51, 50]);
    expect(() => applyAnswer(item, 60, false, 100, at)).toThrow(/not asked by this sweep/);
    expect(() => applyAnswer(item, 56, false, 100, at)).toThrow(/already answered/);
  });

  it("stops at the run's edges", () => {
    const item = { origin: 1, ...newSides(1, 5), answers: {} as Record<string, any> };
    expect(owedPanes(item)).toEqual({ left: [0], right: [2, 3, 4] });
    applyAnswer(item, 4, true, 5, { note: "", linked: null, at: "" });
    expect(item.right.limit).toBe(4);
  });
});

describe("sbr_finding → sbr_sweep", () => {
  it("runs the 54 example through the tools, with linked findings and the report refused until done", () => {
    const s = briefed(61);
    const f = find(s.reviewId, s.sid, 54);
    expect(f.sweep.panes).toEqual([51, 52, 53, 55, 56, 57]);
    expect(f.next).toMatch(/SWEEP/);
    const fid = f.sweep.finding_id;
    const origin = f.finding.ledger_id;

    const hit = sweep(s, fid, 56, true, { note: "Same six fingers", box: [0.3, 0.3, 0.1, 0.1] });
    expect(hit.linked_ledger_id).toBeTruthy();
    expect(hit.panes_owed).toEqual([51, 52, 53, 55, 57, 58, 59]);
    sweep(s, fid, 53, true);
    expect(sweep(s, fid, 55, false).panes_owed).toEqual([50, 51, 52, 57, 58, 59]);
    sweep(s, fid, 57, false);
    sweep(s, fid, 58, false);
    const right = sweep(s, fid, 59, false);
    expect(right.right_done).toBe(true);
    expect(right.left_done).toBe(false);
    expect(err("sbr_sweep", { finding_id: fid, pane: 60, same: false }, s.sid)).toMatch(/50, 51, 52/);

    // Linked findings: same role and severity, message prefixed, sweep_of set.
    const linked = getFindings(s.runId, s.reviewId).filter((x) => x.sweep_of === origin);
    expect(linked.map((x) => x.pane).sort((a, b) => a - b)).toEqual([53, 56]);
    for (const l of linked) {
      expect(l.message.startsWith(`${origin}: `)).toBe(true);
      expect(l.role).toBe("anatomy");
      expect(l.severity).toBe("MAJOR");
      expect(getLedger(s.runId).entries[l.ledger_id].status).toBe("open");
    }
    expect(linked.find((x) => x.pane === 56)!.box).toEqual([0.3, 0.3, 0.1, 0.1]);

    // The report is refused while the left side still owes 50–52.
    const refused = err("sbr_report", { data: { headline: "done" } }, s.sid);
    expect(refused).toMatch(/sweep is not finished/);
    expect(refused).toMatch(/panes 50, 51, 52/);
    // sbr_pane_done does not answer a sweep pane.
    ok("sbr_pane_start", { pane: 52 }, s.sid);
    const done = ok("sbr_pane_done", { pane: 52, result: "clear" }, s.sid);
    expect(done.sweep_owed[0].panes).toEqual([50, 51, 52]);
    for (const p of [52, 51, 50]) sweep(s, fid, p, false);
    ok("sbr_report", { data: { headline: "done" } }, s.sid);
  });

  it("same: false everywhere ends three panes out on each side", () => {
    const s = briefed(61);
    const f = find(s.reviewId, s.sid, 30);
    const fid = f.sweep.finding_id;
    let last: any;
    for (const p of [27, 28, 29, 31, 32, 33]) last = sweep(s, fid, p, false);
    expect(last.panes_owed).toEqual([]);
    expect(last.next).toMatch(/finished/);
    expect(err("sbr_sweep", { finding_id: fid, pane: 34, same: false }, s.sid)).toMatch(/owes no panes/);
    expect(getFindings(s.runId, s.reviewId)).toHaveLength(1);
  });

  it("sweeps to the run's edge and refuses unknown findings and bad panes", () => {
    const s = briefed(5);
    const f = find(s.reviewId, s.sid, 0);
    expect(f.sweep.panes).toEqual([1, 2, 3]);
    expect(err("sbr_sweep", { finding_id: "nope", pane: 1, same: false }, s.sid)).toMatch(/has no sweep/);
    expect(err("sbr_sweep", { finding_id: f.sweep.finding_id, pane: 9, same: false }, s.sid)).toMatch(/pane must be/);
    expect(err("sbr_sweep", { finding_id: f.sweep.finding_id, pane: 1 }, s.sid)).toMatch(/same is required/);
  });

  it("the cold reader does not sweep", () => {
    const s = briefed(8);
    const cold = reviewerSid("cold_read");
    ok("sbr_brief", { review_id: s.reviewId, role: "cold_read" }, cold);
    const f = ok("sbr_finding", { pane: 4, severity: "MAJOR", message: "Cannot tell who acts" }, cold);
    expect(f.sweep).toBe(null);
    expect(err("sbr_sweep", { finding_id: f.finding.id, pane: 3, same: false }, cold)).toMatch(/cold reader does not sweep/);
    // Its report is not held back.
  });
});

describe("an owed sweep holds the review open", () => {
  /// Anatomy walks every pane clear and reports first, then files a finding
  /// on pane 4 (the ledger is shown after the first report); the cold reader
  /// finishes after that.
  function lateFinding() {
    const s = briefed(8);
    for (let p = 0; p < 8; p++) {
      ok("sbr_pane_start", { pane: p }, s.sid);
      ok("sbr_pane_done", { pane: p, result: "clear" }, s.sid);
    }
    ok("sbr_report", { data: { headline: "clear" } }, s.sid);
    const f = find(s.reviewId, s.sid, 4);
    expect(f.sweep.panes).toEqual([1, 2, 3, 5, 6, 7]);
    expect(review(s.runId, s.reviewId).roles.anatomy.status).toBe("live");
    reviewRole(s.reviewId, "cold_read");
    return { ...s, fid: f.sweep.finding_id as string };
  }

  it("keeps the review running, refuses a second report and names the owed panes in the nudge", () => {
    const s = lateFinding();
    expect(review(s.runId, s.reviewId).status).toBe("running");
    expect(err("sbr_report", { data: { headline: "again" } }, s.sid)).toMatch(/sweep is not finished.*panes 1, 2, 3, 5, 6, 7/);
    onAgentEnded({ session_id: s.sid.sessionId, outcome: "completed" });
    const nudge = lastSent(s.host);
    expect(nudge.session_id).toBe(s.sid.sessionId);
    expect(nudge.text).toMatch(/issue sweep still owes: .*panes 1, 2, 3, 5, 6, 7/);
    expect(nudge.text).not.toMatch(/no sbr_report yet/);
    expect(review(s.runId, s.reviewId).status).toBe("running");
    expect(review(s.runId, s.reviewId).roles.anatomy.status).toBe("live");

    // Answering the sweep finishes the role and the review.
    for (const p of [1, 2, 3, 5, 6]) sweep(s, s.fid, p, false);
    expect(review(s.runId, s.reviewId).status).toBe("running");
    sweep(s, s.fid, 7, false);
    const r = review(s.runId, s.reviewId);
    expect(r.roles.anatomy.status).toBe("findings");
    expect(r.status).toBe("done");
  });

  it("a role that stays silent while owing a sweep fails, and the review finishes without it", () => {
    const s = lateFinding();
    for (let i = 0; i < 6 && review(s.runId, s.reviewId).roles.anatomy.status === "live"; i++) {
      onAgentEnded({ session_id: s.sid.sessionId, outcome: "completed" });
    }
    const r = review(s.runId, s.reviewId);
    expect(r.roles.anatomy.status).toBe("failed");
    expect(r.status).toBe("done");
  });
});
