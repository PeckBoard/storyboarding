// Resume a stopped run (docs/WRITER.md, Resuming a Run): the owner's
// POST /resume picks a needs-owner, failed or cancelled run back up where it
// stopped, without touching the ledger.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { failRun, pauseForOwner } from "../src/runs";
import { getActivity, getSessionIndex, putRun } from "../src/store";
import { setHandlers } from "./fakeHost";
import { type Host, ok, review, reviewRole, reviewerSid, run, seedReviewing, seedRun } from "./seed";

function post(path: string, body: any, user: string | null = "u1", extra: Record<string, unknown> = {}) {
  const out = JSON.parse(
    dispatch("http.request.authed", {
      method: "POST",
      path: `${API}${path}`,
      query: "",
      body: JSON.stringify(body),
      ...(user ? { user: { id: user } } : {}),
      ...extra,
    }),
  );
  return { status: out.payload.status as number, json: JSON.parse(out.payload.body) };
}

/// Every ledger document of the run (head, index shards, entry records),
/// in key order: the ledger is per-item records since 1.8.0 (records.ts).
function ledgerJson(host: Host, runId: string): string {
  const keys = Object.keys(host.docs)
    .filter((k) => k === `ledger/${runId}` || k.startsWith(`ledger/${runId}:`) || k.startsWith(`ledger/${runId}/`))
    .sort();
  return JSON.stringify(keys.map((k) => [k, host.docs[k]]));
}

/// Make sends to the named sessions fail, as a session that is gone does.
function goneSessions(host: Host, gone: string[]): void {
  setHandlers({
    ...host.handlers,
    peckboard_orchestrate_send: (input: any) => {
      if (gone.includes(input.session_id)) throw new Error(`session ${input.session_id} not found`);
      host.sent.push(input);
      return {};
    },
  });
}

/// Round 1 with dialogue finished (a finding on pane 2) and anatomy briefed
/// with only pane 0 done.
function halfwayReview() {
  const seeded = seedReviewing({ roles: ["dialogue", "anatomy"] });
  reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane", severity: "MAJOR" } } });
  const anatomy = reviewerSid("anatomy");
  ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, anatomy);
  ok("sbr_pane_start", { pane: 0 }, anatomy);
  ok("sbr_pane_done", { pane: 0, result: "clear" }, anatomy);
  return { ...seeded, anatomy };
}

describe("resuming a run", () => {
  it("resumes a needs-owner run to reviewing; the finished role is left alone and the ledger is unchanged", () => {
    const s = halfwayReview();
    pauseForOwner(run(s.runId), { kind: "usage_limit", role: "anatomy", session_id: s.anatomy.sessionId }, "Anatomy hit a usage limit");
    expect(run(s.runId).status).toBe("needs-owner");
    const before = ledgerJson(s.host, s.runId);
    expect(before).toContain("Line 218 has no pane");
    s.host.sent.length = 0;

    const r = post("/resume", { id: s.runId, note: "Limits reset — carry on." });
    expect(r.status).toBe(200);
    expect(r.json.run.status).toBe("reviewing");
    const after = run(s.runId);
    expect(after.owner_pause).toBeNull();
    expect(after.owner_reason).toBeNull();
    expect(ledgerJson(s.host, s.runId)).toBe(before);

    // Dialogue finished: never messaged, never respawned.
    expect(s.host.sent.some((m) => m.session_id === reviewerSid("dialogue").sessionId)).toBe(false);
    expect(review(s.runId, s.reviewId).roles.dialogue.status).toBe("findings");
    // Anatomy owes panes 1–4 only, in its own session.
    const msg = s.host.sent.find((m) => m.session_id === s.anatomy.sessionId);
    expect(msg?.text).toMatch(/check ONLY these panes: 1 \(S4-02\), 2 \(S4-03\), 3 \(S4-04\), 4 \(S4-05\)\./);
    expect(msg?.text).not.toContain("0 (S4-01)");
    expect(r.json.stock.owed).toEqual({ anatomy: [1, 2, 3, 4] });
    expect(r.json.stock.finished).toEqual(["dialogue"]);
    // The orchestrator gets the "Resumed by owner" brief with the note verbatim.
    const brief = s.host.sent.find((m) => m.session_id === "s1");
    expect(brief?.text).toMatch(/^Resumed by owner\./);
    expect(brief?.text).toContain("Limits reset — carry on.");
    expect(brief?.text).toContain("anatomy [1, 2, 3, 4]");
    expect(getActivity(s.runId)[0]?.text ?? "").toContain("Resumed by owner");
    expect(getActivity(s.runId).some((l) => l.text === "Resumed by owner: Limits reset — carry on.")).toBe(true);
  });

  it("resumes a failed run in intake back to intake and moves the reason into the history", () => {
    const s = seedRun();
    failRun(run(s.runId), "the orchestrator ended 2 turns in a row without calling an sbr_* tool");
    s.host.sent.length = 0;
    const r = post("/resume", { id: s.runId, note: "Try again." });
    expect(r.status).toBe(200);
    const after = run(s.runId);
    expect(after.status).toBe("intake");
    expect(after.error).toBeNull();
    expect(after.session_id).toBe("s1");
    expect(after.resumes).toHaveLength(1);
    expect(after.resumes![0]).toMatchObject({
      from_status: "failed",
      to_status: "intake",
      note: "Try again.",
      model: null,
      failed_reason: "the orchestrator ended 2 turns in a row without calling an sbr_* tool",
    });
    expect(s.host.sent.map((m) => m.session_id)).toEqual(["s1"]);
    expect(s.host.sessions).toHaveLength(1);
  });

  it("resumes a cancelled run: the cancelled review runs again and a gone reviewer gets a fresh session", () => {
    const s = halfwayReview();
    const before = ledgerJson(s.host, s.runId);
    expect(post("/cancel", { id: s.runId }).status).toBe(200);
    expect(run(s.runId).status).toBe("cancelled");
    expect(review(s.runId, s.reviewId).roles.anatomy.status).toBe("stopped");

    goneSessions(s.host, [s.anatomy.sessionId]);
    s.host.sent.length = 0;
    const r = post("/resume", { id: s.runId });
    expect(r.status).toBe(200);
    expect(r.json.run.status).toBe("reviewing");
    const rv = review(s.runId, s.reviewId);
    expect(rv.status).toBe("running");
    expect(rv.roles.dialogue.status).toBe("findings");

    // A fresh anatomy session replaced the gone one, on the panes it owes.
    const fresh = s.host.sessions[s.host.sessions.length - 1];
    expect(fresh.input.system_prompt).toBe(
      `Call sbr_brief({ review_id: "${s.reviewId}", role: "anatomy" }) and do exactly what it says.`,
    );
    expect(rv.roles.anatomy.session_id).toBe(fresh.id);
    expect(rv.roles.anatomy.idle_ends).toBe(0);
    expect(rv.roles.anatomy.nudges).toBe(0);
    expect(getSessionIndex(fresh.id)).toMatchObject({ run_id: s.runId, review_id: s.reviewId, role: "anatomy" });
    const kick = s.host.sent.find((m) => m.session_id === fresh.id);
    expect(kick?.text).toContain("1 (S4-02), 2 (S4-03), 3 (S4-04), 4 (S4-05)");
    // Independence: the fresh session is told nothing of another role's findings.
    expect(kick?.text).not.toContain("Line 218");
    expect(r.json.sessions).toContainEqual(
      expect.objectContaining({ role: "anatomy", session_id: fresh.id, action: "replaced" }),
    );
    // The fresh session's brief is accepted.
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: fresh.id });
    expect(brief.role).toBe("anatomy");
    expect(ledgerJson(s.host, s.runId)).toBe(before);
    expect(run(s.runId).resumes![0]).toMatchObject({ from_status: "cancelled", to_status: "reviewing" });
  });

  it("starts a fresh orchestrator on the model the owner picked", () => {
    const s = halfwayReview();
    failRun(run(s.runId), "something broke");
    const r = post("/resume", { id: s.runId, model: "claude:claude-sonnet-5-5" });
    expect(r.status).toBe(200);
    const after = run(s.runId);
    expect(after.session_id).not.toBe("s1");
    expect(after.model).toBe("claude:claude-sonnet-5-5");
    const created = s.host.sessions.find((x) => x.id === after.session_id);
    expect(created?.input.model).toBe("claude:claude-sonnet-5-5");
    expect(getSessionIndex(after.session_id!)).toMatchObject({ role: "orchestrator", run_id: s.runId });
    expect(s.host.terminated).toContain("s1");
    expect(after.resumes![0].model).toBe("claude:claude-sonnet-5-5");
    expect(s.host.sent.some((m) => m.session_id === after.session_id && /^Resumed by owner\./.test(m.text))).toBe(true);
  });

  it("keeps a history of every resume", () => {
    const s = seedRun();
    failRun(run(s.runId), "first");
    expect(post("/resume", { id: s.runId, note: "one" }).status).toBe(200);
    failRun(run(s.runId), "second");
    expect(post("/resume", { id: s.runId, note: "two" }).status).toBe(200);
    const hist = run(s.runId).resumes!;
    expect(hist.map((h) => [h.from_status, h.to_status, h.note, h.failed_reason])).toEqual([
      ["failed", "intake", "one", "first"],
      ["failed", "intake", "two", "second"],
    ]);
    expect(hist[0].by).toBe("user:u1");
    expect(typeof hist[0].at).toBe("string");
  });

  it("refuses a closed run, a live run and an unknown model", () => {
    const s = seedRun();
    expect(post("/resume", { id: s.runId }).json.error).toMatch(/not stopped/);
    const r = run(s.runId);
    r.status = "closed";
    putRun(r);
    const closed = post("/resume", { id: s.runId });
    expect(closed.status).toBe(400);
    expect(closed.json.error).toMatch(/is closed/);
    r.status = "failed";
    putRun(r);
    expect(post("/resume", { id: s.runId, model: "claude:claude-fable-5-2" }).json.error).toMatch(/Fable/);
    expect(post("/resume", { id: s.runId, model: "nope:x" }).json.error).toMatch(/not available/);
  });

  it("refuses a run whose frozen revision or folder is gone", () => {
    const s = halfwayReview();
    failRun(run(s.runId), "x");
    delete s.host.docs[`panes/${s.runId}:1`];
    const r = post("/resume", { id: s.runId });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/storyboard r1.* missing/);

    const t = seedRun();
    failRun(run(t.runId), "x");
    setHandlers({ ...t.host.handlers, peckboard_list_folders: () => ({ folders: [] }) });
    expect(post("/resume", { id: t.runId }).json.error).toMatch(/folder f1 is no longer/);
  });

  it("answers 401 to a session's MCP token", () => {
    const s = seedRun();
    failRun(run(s.runId), "x");
    expect(post("/resume", { id: s.runId }, null).status).toBe(401);
    expect(post("/resume", { id: s.runId }, "u1", { session_id: "s1" }).status).toBe(401);
    expect(run(s.runId).status).toBe("failed");
  });
});
