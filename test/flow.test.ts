// The flow engine end to end, driven through the real hook dispatch: intake,
// round 1, the batching window, superseding, fixed/still/new, the round cap,
// waivers, the final review and closing (PLAN.md, Reviews and Changes).

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { getFindings, getLedger, getPanes, getReport } from "../src/store";
import {
  ORC,
  USER,
  agreeAll,
  clearSweep,
  call,
  err,
  expireBatchWindow,
  lastSent,
  ok,
  recordFix,
  review,
  reviewRole,
  reviewerSid,
  reviews,
  run,
  seedReviewing,
  seedRun,
  setPanes,
  startFull,
} from "./seed";

const API = "/api/plugin-ui/storyboarding";

function page(path: string, query = ""): any {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query }));
  return JSON.parse(out.payload.body);
}

function post(path: string, body: any, user = "u1"): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", {
      method: "POST",
      path: `${API}${path}`,
      query: "",
      body: JSON.stringify(body),
      user: { id: user },
    }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

// ── Intake ──────────────────────────────────────────────────────────────────

describe("sbr_set_panes", () => {
  it("registers a storyboard revision and stores each image once", () => {
    const seeded = seedRun();
    const r = setPanes(seeded);
    expect(r.sb_rev).toBe(1);
    expect(r.pane_count).toBe(5);
    expect(r.images).toEqual({ stored: 1, reused: 4 });
    const panes = getPanes(seeded.runId, 1);
    expect(panes.map((p) => p.label)).toEqual(["S4-01", "S4-02", "S4-03", "S4-04", "S4-05"]);
    expect(panes[0]).toMatchObject({
      index: 0,
      scene: "S4",
      image_path: "boards/ch4/S4-01.png",
      page_image: null,
      box: null,
    });
    // The image header carries the size read out of the PNG itself.
    const meta: any = seeded.host.docs[`img/${panes[0].image}`];
    expect(meta).toMatchObject({ mime: "image/png", width: 1, height: 1, chunks: 1 });
    const after = run(seeded.runId);
    expect(after).toMatchObject({ sb_rev: 1, pane_count: 5, phase: "environment", status: "intake" });
  });

  it("makes a new revision each time and keeps the old one readable", () => {
    const seeded = seedRun();
    setPanes(seeded);
    const second = ok("sbr_set_panes", {
      panes: [{ label: "S4-01", image: "boards/ch4/S4-01.png" }],
    });
    expect(second.sb_rev).toBe(2);
    expect(getPanes(seeded.runId, 1).length).toBe(5);
    expect(getPanes(seeded.runId, 2).length).toBe(1);
  });

  it("names the field in every refusal", () => {
    const seeded = seedRun();
    expect(err("sbr_set_panes", { panes: [] })).toContain("panes is required");
    expect(err("sbr_set_panes", { panes: [{}] })).toContain("panes[0].label is required");
    expect(err("sbr_set_panes", { panes: [{ label: "A" }] })).toContain(
      "panes[0] needs image (the pane's own file) or page_image",
    );
    expect(err("sbr_set_panes", { panes: [{ label: "A", image: "../../etc/passwd" }] })).toContain(
      "panes[0].image must stay inside the run's folder; '..' is not allowed",
    );
    expect(err("sbr_set_panes", { panes: [{ label: "A", page_image: "boards/ch4/S4-01.png" }] })).toContain(
      "panes[0].box is required when the pane is cut out of a page image",
    );
    expect(
      err("sbr_set_panes", {
        panes: [{ label: "A", page_image: "boards/ch4/S4-01.png", box: [0.5, 0.5, 0.9, 0.1] }],
      }),
    ).toContain("panes[0].box reaches outside the pane");
    expect(err("sbr_set_panes", { panes: [{ label: "A", image: "boards/ch4/notes.txt" }] })).toContain(
      "is not an image this plugin can show",
    );
    expect(err("sbr_set_panes", { panes: [{ label: "A", image: "boards/ch4/missing.png" }] })).toContain(
      "could not be read from the run's folder",
    );
    expect(
      err("sbr_set_panes", {
        panes: [
          { label: "A", image: "boards/ch4/S4-01.png" },
          { label: "A", image: "boards/ch4/S4-02.png" },
        ],
      }),
    ).toContain("panes[1].label 'A' is used by an earlier pane");
    expect(err("sbr_set_panes", { pane: [] })).toContain("unknown argument pane");
  });

  it("is refused to a session that is not the orchestrator", () => {
    const seeded = seedReviewing();
    expect(err("sbr_set_panes", { panes: [] }, USER)).toContain("only a storyboarding run's own sessions");
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    expect(err("sbr_set_panes", { panes: [] }, sid)).toContain("is the anatomy of run");
  });
});

describe("sbr_phase", () => {
  it("starts round 1 over every pane and lists the sessions to spawn", () => {
    const seeded = seedRun();
    setPanes(seeded);
    const r = ok("sbr_phase", { phase: "review", note: "Freezing the revisions" });
    expect(r.review).toMatchObject({ kind: "full", scope: [0, 1, 2, 3, 4], sb_rev: 1, env_rev: 0 });
    expect(r.spawn.map((s: any) => s.role)).toEqual(["dialogue", "anatomy"]);
    expect(r.spawn[0].prompt).toContain(`sbr_brief({ review_id: "${r.review.id}", role: "dialogue" })`);
    expect(r.spawn[0].model).toBe("claude:claude-opus-5");
    const after = run(seeded.runId);
    expect(after).toMatchObject({ status: "reviewing", phase: "review" });
    expect(review(seeded.runId, r.review.id).status).toBe("running");
  });

  it("refuses to review a run with no panes, and does not start round 1 twice", () => {
    const seeded = seedRun();
    expect(err("sbr_phase", { phase: "review" })).toContain("no panes are registered yet");
    setPanes(seeded);
    const first = ok("sbr_phase", { phase: "review" });
    const again = ok("sbr_phase", { phase: "review" });
    expect(again.review.id).toBe(first.review.id);
    expect(again.spawn).toBeUndefined();
    expect(reviews(seeded.runId).length).toBe(1);
  });

  it("names the allowed phases", () => {
    seedRun();
    expect(err("sbr_phase", { phase: "nope" })).toContain("phase must be one of ingest, shot_plan, intake, environment, drawing");
  });

  it("refuses write mode's phases on a review-mode run", () => {
    seedRun();
    expect(err("sbr_phase", { phase: "drawing" })).toContain("phase drawing belongs to write mode");
  });
});

// ── Round 1 ─────────────────────────────────────────────────────────────────

describe("the full review", () => {
  it("briefs a reviewer with its scope, its panes and no earlier findings", () => {
    const seeded = seedReviewing();
    const sid = reviewerSid("anatomy");
    const brief = ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    expect(brief.review).toMatchObject({ kind: "full", label: "Round 1 · full pass", scope: [0, 1, 2, 3, 4] });
    expect(brief.run.manuscript).toBe("manuscript/ch4.md");
    expect(brief.panes[0]).toMatchObject({ pane: 0, label: "S4-01", image_path: "boards/ch4/S4-01.png" });
    expect(brief.ledger).toEqual([]);
    expect(brief.ledger_note).toContain("round 1");
    expect(brief.report_shape).toContain("panes: array of");
    expect(brief.instructions).toContain("Check hands, joints, posture");
    // The session is now a run session: run control is refused to it.
    expect(err("sbr_start", { folder_id: "f1" }, sid)).toContain("cannot start runs");
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy).toMatchObject({
      status: "live",
      session_id: sid.sessionId,
    });
  });

  it("never gives the cold reader the manuscript or the ledger", () => {
    const seeded = seedReviewing({ roles: ["cold_read"] });
    const brief = ok("sbr_brief", { review_id: seeded.reviewId, role: "cold_read" }, reviewerSid("cold_read"));
    expect(brief.run.manuscript).toBe(null);
    expect(brief.run.references).toEqual([]);
    expect(brief.ledger).toEqual([]);
    expect(brief.ledger_note).toContain("never shown earlier findings");
    expect(brief.instructions).toContain("never shown the manuscript");
  });

  it("refuses a role that is not enabled, a second session for the same role, and another role's brief", () => {
    const seeded = seedReviewing();
    expect(err("sbr_brief", { review_id: seeded.reviewId, role: "framing" }, reviewerSid("framing"))).toContain(
      "framing is not an enabled reviewer",
    );
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    expect(
      err("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, { sessionId: "intruder" }),
    ).toContain("one fresh session per role per review");
    expect(err("sbr_brief", { review_id: seeded.reviewId, role: "dialogue" }, sid)).toContain(
      "already the anatomy of review",
    );
    expect(err("sbr_brief", { review_id: "rv-nope", role: "anatomy" }, { sessionId: "x" })).toContain(
      "is not a storyboarding review",
    );
  });

  it("derives each role's status from its accepted calls and finishes the review", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", {
      findings: { 2: { message: "Line 218 has no pane", severity: "MAJOR" } },
    });
    let state = review(seeded.runId, seeded.reviewId);
    expect(state.roles.dialogue.status).toBe("findings");
    expect(state.roles.dialogue.findings).toBe(1);
    expect(state.status).toBe("running");

    reviewRole(seeded.reviewId, "anatomy");
    state = review(seeded.runId, seeded.reviewId);
    expect(state.roles.anatomy.status).toBe("clear");
    expect(state.status).toBe("done");
    expect(state.tally).toEqual({ fixed: 0, still: 0, new: 0 });

    const after = run(seeded.runId);
    expect(after).toMatchObject({ status: "reviewing", phase: "findings", open_findings: 1 });
    // The orchestrator is told to spawn the findings reviewer.
    expect(lastSent(seeded.host).text).toContain("spawn ONE fresh findings reviewer");
    const ledger = getLedger(seeded.runId);
    expect(Object.keys(ledger.entries)).toEqual(["SB-F001"]);
    expect(ledger.entries["SB-F001"]).toMatchObject({ status: "open", role: "dialogue", pane: 2 });
    // Round 1 findings have no new/still kind: there was nothing to compare.
    expect(getFindings(seeded.runId, seeded.reviewId)[0].kind).toBe(null);
  });

  it("holds the role open until both its panes and its report are in", () => {
    const seeded = seedReviewing({ labels: ["S4-01", "S4-02"] });
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    ok("sbr_pane_start", { pane: 0 }, sid);
    ok("sbr_pane_done", { pane: 0, result: "clear" }, sid);
    const mid = ok("sbr_pane_done", { pane: 1, result: "n/a" }, sid);
    expect(mid.panes_left).toEqual([]);
    expect(mid.next).toContain("Send sbr_report to finish");
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.status).toBe("live");
    const done = ok("sbr_report", { review_id: seeded.reviewId, data: { headline: "clean" } }, sid);
    expect(done.status).toBe("clear");
    expect(getReport(seeded.runId, seeded.reviewId, "anatomy")!.data).toEqual({ headline: "clean" });
  });

  it("refuses a pane outside the scope, and lets a role that reported keep working", () => {
    const seeded = seedReviewing({ labels: ["S4-01", "S4-02"] });
    const { sid } = reviewRole(seeded.reviewId, "anatomy");
    // Its review is still running and the ledger is only shown after the first
    // report, so a finished role may look again and file what it still sees.
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.status).toBe("clear");
    ok("sbr_pane_start", { pane: 0 }, sid);
    const late = ok("sbr_finding", { pane: 0, severity: "MINOR", message: "One more, seen on a second look" }, sid);
    ok("sbr_pane_done", { pane: 0, result: "finding" }, sid);
    // The finding's issue sweep is owed: the role is not finished until it answers it.
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.status).toBe("live");
    clearSweep(seeded.reviewId, late.sweep, sid);
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.status).toBe("findings");
    const other = reviewerSid("dialogue");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "dialogue" }, other);
    expect(err("sbr_pane_start", { pane: 7 }, other)).toContain("pane must be a pane index from 0 to 1");
    expect(err("sbr_pane_done", { pane: 0, result: "maybe" }, other)).toContain(
      "result must be one of clear, finding, n/a",
    );
  });
});

// ── Changes, batching and superseding ───────────────────────────────────────

describe("change batching", () => {
  function reviewed(opts: Parameters<typeof seedReviewing>[0] = {}) {
    const seeded = seedReviewing(opts);
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(seeded.reviewId, "anatomy", { findings: { 4: { message: "Six fingers on the right hand" } } });
    return seeded;
  }

  it("puts the first change in a batching review and lets a second join and widen it", () => {
    const seeded = reviewed();
    const first = recordFix({ summary: "Redrew S4-03", panes: [2] });
    expect(first.joined).toBe(false);
    expect(first.review).toMatchObject({ status: "batching", scope: [1, 2, 3], label: "Change review 1" });
    expect(first.review.seconds_left).toBeGreaterThan(50);
    expect(review(seeded.runId, first.review.id).sb_rev).toBe(0);

    const second = recordFix({ summary: "Fixed the hand in S4-05", panes: [4] });
    expect(second.joined).toBe(true);
    expect(second.review.id).toBe(first.review.id);
    expect(second.review.scope).toEqual([1, 2, 3, 4]);
    expect(second.review.change_ids.length).toBe(2);
    // One review, not two.
    expect(reviews(seeded.runId).filter((r) => r.kind === "change").length).toBe(1);
    expect(run(seeded.runId).change_ids!.length).toBe(2);
  });

  it("widens the scope to the later panes a touched set state persists through", () => {
    const seeded = reviewed();
    const r = ok("sbr_submit_change", {
      summary: "Opened hatch D-2 at S4-02",
      panes: [1],
      env_touched: true,
      set_states: ["D-2"],
    });
    // No environment model in this build, so the state is taken to persist to
    // the end of the storyboard: every later pane is re-checked.
    expect(r.review.scope).toEqual([0, 1, 2, 3, 4]);
  });

  it("starts the review when the window has passed, freezing the revisions", () => {
    const seeded = reviewed();
    const r = recordFix({ summary: "Redrew S4-03", panes: [2] });
    expireBatchWindow(seeded.runId, r.review.id);
    // Any tool call, page poll or turn end acts on the deadline: here the
    // page's own poll does it.
    const state = page("/state");
    expect(state.runs[0].phase).toBe("review");
    const started = review(seeded.runId, r.review.id);
    expect(started).toMatchObject({ status: "running", sb_rev: 1, env_rev: 0, batch_deadline: null });
    expect(Object.keys(started.roles)).toEqual(["dialogue", "anatomy"]);
    expect(started.roles.dialogue.panes).toEqual({ "0": "n/a", "1": "pending", "2": "pending", "3": "pending", "4": "n/a" });
    expect(lastSent(seeded.host).text).toContain("Spawn ONE fresh subagent per line");
  });

  it("does not let a late change join a window that has closed", () => {
    const seeded = reviewed();
    const first = recordFix({ summary: "Redrew S4-03", panes: [2] });
    expireBatchWindow(seeded.runId, first.review.id);
    const late = recordFix({ summary: "Redrew S4-01", panes: [0] });
    expect(late.joined).toBe(false);
    expect(late.review.id).not.toBe(first.review.id);
    // The closed window's review is running now; the late change waits in its
    // own batch instead of slipping into a review already under way.
    expect(review(seeded.runId, first.review.id).status).toBe("running");
    expect(review(seeded.runId, late.review.id).status).toBe("batching");
  });

  it("runs one review at a time: a window that closes while one runs waits", () => {
    const seeded = reviewed();
    const first = recordFix({ summary: "Redrew S4-03", panes: [2] });
    expireBatchWindow(seeded.runId, first.review.id);
    page("/state");
    const late = recordFix({ summary: "Redrew S4-01", panes: [0] });
    expireBatchWindow(seeded.runId, late.review.id);
    page("/state");
    expect(review(seeded.runId, late.review.id).status).toBe("batching");

    // When the running one finishes, the waiting one starts.
    reviewRole(first.review.id, "dialogue", { round: 2 });
    reviewRole(first.review.id, "anatomy", { round: 2 });
    page("/state");
    expect(review(seeded.runId, late.review.id).status).toBe("running");
  });

  it("supersedes a running review the new change touches, and stops its sessions", () => {
    const seeded = reviewed();
    const first = recordFix({ summary: "Redrew S4-03", panes: [2] });
    expireBatchWindow(seeded.runId, first.review.id);
    page("/state");
    const sid = reviewerSid("anatomy", 2);
    ok("sbr_brief", { review_id: first.review.id, role: "anatomy" }, sid);

    const second = recordFix({ summary: "Redrew S4-03 again", panes: [2] });
    expect(second.superseded).toBe(first.review.id);
    const old = review(seeded.runId, first.review.id);
    expect(old.status).toBe("superseded");
    expect(old.superseded_by).toBe(second.review.id);
    expect(old.roles.anatomy.status).toBe("stopped");
    expect(seeded.host.terminated).toContain(sid.sessionId);
    // The superseded scope joins the new batch.
    expect(second.review.scope).toEqual([1, 2, 3]);
    expect(err("sbr_pane_start", { pane: 2 }, sid)).toContain("is superseded");
  });

  it("leaves a running review alone when the change is elsewhere", () => {
    const seeded = reviewed({ labels: ["S4-01", "S4-02", "S4-03", "S4-04", "S4-05", "S4-06", "S4-07"] });
    const first = ok("sbr_submit_change", { summary: "Redrew S4-01", panes: [0] });
    expireBatchWindow(seeded.runId, first.review.id);
    page("/state");
    const second = ok("sbr_submit_change", { summary: "Redrew S4-07", panes: [6] });
    expect(second.superseded).toBe(null);
    expect(review(seeded.runId, first.review.id).status).toBe("running");
    expect(second.review.scope).toEqual([5, 6]);
  });

  it("requires a change to say what it touched", () => {
    reviewed();
    expect(err("sbr_submit_change", { summary: "Something" })).toContain("a change must say what it touched");
    expect(err("sbr_submit_change", { summary: "x", panes: [99] })).toContain(
      "panes[0] must be a whole number from 0 to 4",
    );
    expect(err("sbr_submit_change", { panes: [1] })).toContain("summary is required");
  });
});

// ── fixed / still / new ─────────────────────────────────────────────────────

describe("a change review against the ledger", () => {
  function roundOne() {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(seeded.reviewId, "anatomy", { findings: { 2: { message: "Six fingers on the right hand" } } });
    return seeded;
  }

  function startChange(seeded: ReturnType<typeof roundOne>, panes: number[]) {
    const r = recordFix({ summary: "Redrew the pane", panes });
    expireBatchWindow(seeded.runId, r.review.id);
    page("/state");
    return r.review.id as string;
  }

  it("reports a problem found again as still, with the same ledger id", () => {
    const seeded = roundOne();
    const changeId = startChange(seeded, [2]);
    const sid = reviewerSid("anatomy", 2);
    const brief = ok("sbr_brief", { review_id: changeId, role: "anatomy" }, sid);
    // The first look of a change review is its own: no ledger yet.
    expect(brief.ledger).toEqual([]);
    expect(brief.ledger_note).toContain("after your first sbr_report");
    const f = ok("sbr_finding", { pane: 2, severity: "MINOR", message: "six fingers on the right hand!" }, sid);
    expect(f.finding).toMatchObject({ ledger_id: "SB-F002", kind: "still" });
    expect(Object.keys(getLedger(seeded.runId).entries)).toEqual(["SB-F001", "SB-F002"]);
  });

  it("shows the open ledger entries in scope once the reviewer has reported", () => {
    const seeded = roundOne();
    const changeId = startChange(seeded, [2]);
    const sid = reviewerSid("anatomy", 2);
    ok("sbr_brief", { review_id: changeId, role: "anatomy" }, sid);
    for (const pane of [1, 2, 3]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: changeId, data: { headline: "fresh eyes" } }, sid);
    const again = ok("sbr_brief", { review_id: changeId, role: "anatomy" }, sid);
    expect(again.ledger).toEqual([
      expect.objectContaining({ ledger_id: "SB-F002", pane: 2, severity: "MAJOR", status: "open" }),
    ]);
    expect(again.ledger_note).toContain("naming its ledger_id");
  });

  it("tallies fixed, still and new when the review finishes", () => {
    const seeded = roundOne();
    const changeId = startChange(seeded, [2]);
    // Anatomy still sees its problem; dialogue does not see its own any more
    // but finds a new one on another pane in scope.
    reviewRole(changeId, "anatomy", {
      round: 2,
      findings: { 2: { message: "Six fingers on the right hand" } },
    });
    reviewRole(changeId, "dialogue", { round: 2, findings: { 3: { message: "Mara's line lost its pane" } } });

    const done = review(seeded.runId, changeId);
    expect(done.status).toBe("done");
    expect(done.tally).toEqual({ fixed: 1, still: 1, new: 1 });
    const ledger = getLedger(seeded.runId).entries;
    // "No longer found" is a PROPOSAL to the reviewer that filed it, never a
    // resolution by itself (docs/WRITER.md, Originating-Reviewer Agreement).
    expect(ledger["SB-F001"]).toMatchObject({ status: "open", pending_resolution: expect.objectContaining({ status: "fixed" }) });
    expect(ledger["SB-F002"].status).toBe("open");
    expect(ledger["SB-F003"]).toMatchObject({ status: "open", pane: 3, role: "dialogue" });
    expect(run(seeded.runId).open_findings).toBe(3);
    expect(agreeAll(seeded.runId)).toEqual(["SB-F001"]);
    expect(getLedger(seeded.runId).entries["SB-F001"].status).toBe("fixed");
    expect(run(seeded.runId).open_findings).toBe(2);
    const kinds = getFindings(seeded.runId, changeId).map((f) => `${f.ledger_id}:${f.kind}`);
    expect(kinds.sort()).toEqual(["SB-F002:still", "SB-F003:new"]);
  });

  it("counts a finding that comes back after it was fixed as a regression", () => {
    const seeded = roundOne();
    const first = startChange(seeded, [2]);
    reviewRole(first, "anatomy", { round: 2 });
    reviewRole(first, "dialogue", { round: 2 });
    expect(getLedger(seeded.runId).entries["SB-F001"].status).toBe("open");
    agreeAll(seeded.runId);
    expect(getLedger(seeded.runId).entries["SB-F001"].status).toBe("fixed");
    // The anatomy finding is not: its pane still has the very drawing it was
    // found on, so the dialogue finding is the one that comes back.
    expect(getLedger(seeded.runId).entries["SB-F002"].status).toBe("open");

    const second = startChange(seeded, [2]);
    // Same pane image, same environment: re-raising it needs a counter to the
    // stored rationale first (rationale memory), which the room shows after
    // the reviewer's first report.
    const sid = reviewerSid("dialogue", 3);
    const brief = ok("sbr_brief", { review_id: second, role: "dialogue" }, sid);
    for (const pane of brief.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: second, data: { headline: "dialogue" } }, sid);
    expect(err("sbr_finding", { pane: 2, severity: "MAJOR", message: "Line 218 has no pane" }, sid)).toContain('kind: "counter"');
    ok("sbr_room_post", { channel: "SB-F001", kind: "counter", text: "Line 218 still has no pane in this very image." }, sid);
    const again = ok("sbr_finding", { pane: 2, severity: "MAJOR", message: "Line 218 has no pane" }, sid);
    if (again.sweep) clearSweep(second, again.sweep, sid);
    const entry = getLedger(seeded.runId).entries["SB-F001"];
    expect(entry).toMatchObject({ status: "open", regressions: 1 });
  });

  it("never calls an entry fixed on the word of a role the watchdog failed", () => {
    const seeded = roundOne();
    const changeId = startChange(seeded, [2]);
    const anatomy = reviewerSid("anatomy", 2);
    ok("sbr_brief", { review_id: changeId, role: "anatomy" }, anatomy);
    // The brief itself was progress; the next two silent turns are a nudge
    // and then the failure.
    dispatch("session.agent.ended", { session_id: anatomy.sessionId, outcome: "completed" });
    dispatch("session.agent.ended", { session_id: anatomy.sessionId, outcome: "completed" });
    dispatch("session.agent.ended", { session_id: anatomy.sessionId, outcome: "crashed", reason: "oom" });
    reviewRole(changeId, "dialogue", { round: 2 });

    const done = review(seeded.runId, changeId);
    expect(done.status).toBe("done");
    expect(done.roles.anatomy.status).toBe("failed");
    const ledger = getLedger(seeded.runId).entries;
    expect(ledger["SB-F001"]).toMatchObject({ status: "open", pending_resolution: expect.objectContaining({ status: "fixed" }) });
    expect(ledger["SB-F002"].status).toBe("open");
  });
});

// ── Round cap, waivers, the final review and closing ────────────────────────

describe("the round cap", () => {
  it("pauses the run for the owner when the cap leaves a major open", () => {
    const seeded = seedReviewing({ roundCap: 1 });
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(seeded.reviewId, "anatomy");

    const change = recordFix({ summary: "Tried a fix", panes: [2] });
    expireBatchWindow(seeded.runId, change.review.id);
    page("/state");
    reviewRole(change.review.id, "dialogue", {
      round: 2,
      findings: { 2: { message: "Line 218 has no pane" } },
    });
    reviewRole(change.review.id, "anatomy", { round: 2 });

    const after = run(seeded.runId);
    expect(after.status).toBe("needs-owner");
    expect(after.owner_reason).toContain("round cap 1");
    // Nobody is woken for it, the orchestrator included: the owner sees it.
    expect(seeded.host.sent.some((m) => m.text.includes("paused for the owner"))).toBe(false);
    // No final review is started while the run is paused.
    expect(reviews(seeded.runId).some((r) => r.kind === "final")).toBe(false);
  });

  it("lets a recorded change pick the run back up", () => {
    const seeded = seedReviewing({ roundCap: 1 });
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(seeded.reviewId, "anatomy");
    const change = recordFix({ summary: "Tried a fix", panes: [2] });
    expireBatchWindow(seeded.runId, change.review.id);
    page("/state");
    reviewRole(change.review.id, "dialogue", { round: 2, findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(change.review.id, "anatomy", { round: 2 });
    expect(run(seeded.runId).status).toBe("needs-owner");

    recordFix({ summary: "Added the missing pane", panes: [2] });
    const after = run(seeded.runId);
    expect(after.status).toBe("reviewing");
    expect(after.owner_reason).toBe(null);
  });
});

describe("waivers", () => {
  function withMinor() {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "anatomy", {
      findings: { 2: { severity: "MINOR", message: "Six fingers on the right hand" } },
    });
    reviewRole(seeded.reviewId, "dialogue", { findings: { 3: { severity: "MAJOR", message: "Line 218 has no pane" } } });
    return seeded;
  }

  it("is the owner's, through the page, and only for a MINOR", () => {
    const seeded = withMinor();
    const bad = post("/waive", { id: seeded.runId, ledger_id: "SB-F002", note: "ship it" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain("is a MAJOR; only a MINOR finding can be waived");

    const good = post("/waive", { id: seeded.runId, ledger_id: "SB-F001", note: "stylised hand" });
    expect(good.status).toBe(200);
    expect(good.json.entry).toMatchObject({
      status: "waived",
      waiver: { by: "user:u1", note: "stylised hand" },
    });
    expect(good.json.open_findings).toBe(1);
  });

  it("is not reachable as a tool, and a session cannot undo it", () => {
    const seeded = withMinor();
    expect(Object.keys(JSON.parse(dispatch("manifest", {})) ?? {})).toBeTruthy();
    post("/waive", { id: seeded.runId, ledger_id: "SB-F001", note: "stylised hand" });
    const fr = { sessionId: "findings-w" };
    expect(err("sbr_ledger_update", { run_id: seeded.runId, ledger_id: "SB-F001", status: "open" }, fr)).toContain(
      "was waived by the owner; only the owner can change that",
    );
    const refused = call("sbr_waive", { id: seeded.runId });
    expect(refused.error).toContain("does not provide tool 'sbr_waive'");
  });

  it("stays waived when a later review reports the same thing again", () => {
    const seeded = withMinor();
    post("/waive", { id: seeded.runId, ledger_id: "SB-F001", note: "stylised hand" });

    const change = recordFix({ summary: "Redrew the hand", panes: [2] });
    expireBatchWindow(seeded.runId, change.review.id);
    page("/state");
    reviewRole(change.review.id, "anatomy", {
      round: 2,
      findings: { 2: { severity: "MINOR", message: "Six fingers on the right hand" } },
    });

    const entry = getLedger(seeded.runId).entries["SB-F001"];
    expect(entry).toMatchObject({ status: "waived", regressions: 0 });
    expect(entry.waiver).toMatchObject({ by: "user:u1" });
    const again = getFindings(seeded.runId, change.review.id).find((f) => f.ledger_id === "SB-F001");
    expect(again).toMatchObject({ kind: "still" });
  });
});

describe("the final review and closing", () => {
  function settled() {
    const seeded = seedReviewing();
    // A dialogue finding: an anatomy one is never called fixed on the very
    // drawing it was found on, and nothing is redrawn here.
    reviewRole(seeded.reviewId, "anatomy");
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    // The findings reviewer settles the ledger; the orchestrator never does.
    ok("sbr_ledger_update", { run_id: seeded.runId, ledger_id: "SB-F001", status: "fixed", note: "redrawn" }, { sessionId: "findings-s" });
    // … as a proposal its originator (the dialogue reviewer) agrees to.
    agreeAll(seeded.runId);
    return seeded;
  }

  it("starts by itself once the ledger is settled and nothing is pending", () => {
    const seeded = settled();
    const final = reviews(seeded.runId).find((r) => r.kind === "final");
    expect(final).toBeTruthy();
    expect(final).toMatchObject({ status: "running", scope: [0, 1, 2, 3, 4], sb_rev: 1 });
    expect(lastSent(seeded.host).text).toContain("Final review · every pane");
    // Only one, however often the clock is checked.
    page("/state");
    page("/run", `id=${seeded.runId}`);
    expect(reviews(seeded.runId).filter((r) => r.kind === "final").length).toBe(1);
  });

  it("closes the run when every reviewer is clear in it", () => {
    const seeded = settled();
    const finalId = reviews(seeded.runId).find((r) => r.kind === "final")!.id;
    reviewRole(finalId, "anatomy", { round: 9 });
    reviewRole(finalId, "dialogue", { round: 9 });
    const after = run(seeded.runId);
    expect(after).toMatchObject({ status: "closed", phase: "close", open_findings: 0 });
    expect(seeded.host.docs[`activity/${seeded.runId}`]).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Run closed") })]),
    });
  });

  it("does not close when the final review finds something", () => {
    const seeded = settled();
    const finalId = reviews(seeded.runId).find((r) => r.kind === "final")!.id;
    reviewRole(finalId, "anatomy", { round: 9, findings: { 1: { message: "The seal is open again" } } });
    reviewRole(finalId, "dialogue", { round: 9 });
    const after = run(seeded.runId);
    expect(after.status).toBe("reviewing");
    expect(after.phase).toBe("findings");
    expect(after.open_findings).toBe(1);
    expect(review(seeded.runId, finalId).tally).toMatchObject({ new: 1 });
  });

  it("refuses a ledger status only the owner may set, and names the ids it knows", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "anatomy", { findings: { 2: { message: "Six fingers" } } });
    reviewRole(seeded.reviewId, "dialogue");
    const fr = { sessionId: "findings-o" };
    expect(err("sbr_ledger_update", { run_id: seeded.runId, ledger_id: "SB-F001", status: "waived" }, fr)).toContain(
      "status must be one of open, fixed, resolved-by-evidence, needs-decision",
    );
    expect(err("sbr_ledger_update", { run_id: seeded.runId, ledger_id: "SB-F999", status: "fixed" }, fr)).toContain(
      "is not in run",
    );
  });

  it("lets a fresh findings reviewer register itself and then refuses it run control", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "anatomy", { findings: { 2: { message: "Six fingers" } } });
    reviewRole(seeded.reviewId, "dialogue");
    const fr = { sessionId: "findings-1" };
    const r = ok("sbr_ledger_update", { run_id: seeded.runId, ledger_id: "SB-F001", status: "needs-decision" }, fr);
    expect(r.entry.status).toBe("needs-decision");
    expect(seeded.host.docs[`session_index/findings-1`]).toMatchObject({ role: "findings_reviewer" });
    expect(err("sbr_cancel", { id: seeded.runId }, fr)).toContain("cannot cancel runs");
    // It may amend the cold-read comparison rows of another role's report.
    const amended = ok(
      "sbr_report",
      {
        review_id: seeded.reviewId,
        role: "anatomy",
        data: { headline: "checked by the findings reviewer" },
      },
      fr,
    );
    expect(amended.next).toBe("Report amended.");
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.reports).toBe(1);
  });
});

// ── The watchdog ────────────────────────────────────────────────────────────

describe("the watchdog", () => {
  it("leaves the orchestrator alone while the reviewers work", () => {
    const seeded = seedReviewing();
    const before = seeded.host.sent.length;
    dispatch("session.agent.ended", { session_id: "s1", outcome: "completed" });
    dispatch("session.agent.ended", { session_id: "s1", outcome: "completed" });
    expect(run(seeded.runId).status).toBe("reviewing");
    expect(run(seeded.runId).idle_ends).toBe(0);
    expect(seeded.host.sent.length).toBe(before);
  });

  it("nudges the orchestrator once when the run is waiting for it, then fails the run", () => {
    const seeded = seedRun();
    dispatch("session.agent.ended", { session_id: "s1", outcome: "completed" });
    expect(run(seeded.runId).idle_ends).toBe(1);
    expect(lastSent(seeded.host).text).toContain("ended without calling any sbr_* tool");

    dispatch("session.agent.ended", { session_id: "s1", outcome: "completed" });
    const after = run(seeded.runId);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("without calling an sbr_* tool");
  });

  it("counts an accepted tool call as progress", () => {
    const seeded = seedRun();
    dispatch("session.agent.ended", { session_id: "s1", outcome: "completed" });
    expect(run(seeded.runId).idle_ends).toBe(1);
    setPanes(seeded);
    dispatch("session.agent.ended", { session_id: "s1", outcome: "completed" });
    expect(run(seeded.runId).idle_ends).toBe(0);
    expect(run(seeded.runId).status).toBe("intake");
  });

  it("nudges a silent reviewer once, then fails its part of the review", () => {
    const seeded = seedReviewing();
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    // The brief was progress, so the first turn end only records it.
    dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.idle_ends).toBe(0);

    dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.idle_ends).toBe(1);
    expect(lastSent(seeded.host).text).toContain("Call sbr_brief");

    dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
    const state = review(seeded.runId, seeded.reviewId);
    expect(state.roles.anatomy.status).toBe("failed");
    expect(state.roles.anatomy.activity).toContain("Failed:");
    // A failed role does not hold the review open.
    reviewRole(seeded.reviewId, "dialogue");
    expect(review(seeded.runId, seeded.reviewId).status).toBe("done");
  });

  it("resets a reviewer's count when it reports", () => {
    const seeded = seedReviewing();
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
    ok("sbr_pane_start", { pane: 0 }, sid);
    dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.status).toBe("live");
    expect(review(seeded.runId, seeded.reviewId).roles.anatomy.idle_ends).toBe(0);
  });

  it("ignores a session that belongs to no run", () => {
    seedReviewing();
    expect(JSON.parse(dispatch("session.agent.ended", { session_id: "stranger" }))).toEqual({
      verdict: "allow",
      payload: { ok: true },
    });
  });
});

// ── Cancelling ──────────────────────────────────────────────────────────────

describe("cancelling a run", () => {
  it("stops the reviewers and cancels the review that was running", () => {
    const seeded = seedReviewing();
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);
    const r = post("/cancel", { id: seeded.runId });
    expect(r.json).toEqual({ ok: true });
    expect(run(seeded.runId).status).toBe("cancelled");
    const state = review(seeded.runId, seeded.reviewId);
    expect(state.status).toBe("cancelled");
    expect(state.roles.anatomy.status).toBe("stopped");
    expect(seeded.host.terminated).toEqual(expect.arrayContaining([sid.sessionId, "s1"]));
    expect(err("sbr_submit_change", { summary: "x", panes: [1] })).toContain("is cancelled");
  });
});
