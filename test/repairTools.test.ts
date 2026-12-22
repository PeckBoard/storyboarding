// The repair tools (repairTools.ts; docs/WRITER.md, Repair Tools): what the
// owner's chat session may do to a broken run. Every write needs a dry run's
// confirm token, every session of any run is refused, and the page's own
// guards, backup and verification stay in place. Fake host only.

import { describe, expect, it } from "vitest";
import { hostCalls } from "./fakeHost";
import { get, legacyRun, post, storeSnapshot } from "./legacySeed";
import { countReads, legacyScaleRun } from "./scaleSeed";
import { LIVE_BOX, LIVE_FID, liveRun } from "./liveSeed";
import { ORC, USER, err, ok, reviewerSid, run, seedReviewing, seedRun } from "./seed";
import { failRun, pauseForOwner } from "../src/runs";
import { getActivity, putRun, putSessionIndex } from "../src/store";
import { REPAIR_TOOLS } from "../src/repairTools";
import { API } from "../src/http";
import { dispatch } from "../src/lib";

const BY = "repair by session user-1";
const LOST = "fd-lost";

/// Core's session list: the chat session, plus `more` (id → parent).
function sessions(host: any, more: Record<string, string | null> = {}): void {
  const all: Record<string, string | null> = { "user-1": null, ...more };
  host.handlers.peckboard_list_sessions_brief = () => ({
    sessions: [...Object.entries(all), ...host.sessions.map((s: any) => [s.id, null])].map(([session_id, parent_session_id]) => ({ session_id, parent_session_id })),
  });
}

const REVIEWERS = { "rev-dialogue-1": "s1", "rev-anatomy-1": "s1" };

/// Dry run, then apply with its token.
function apply(tool: string, args: Record<string, unknown>): any {
  const dry = ok(tool, args, USER);
  expect(dry.confirm, JSON.stringify(dry).slice(0, 300)).toMatch(/^rc_/);
  return ok(tool, { ...args, dry_run: false, confirm: dry.confirm }, USER);
}

function problems(runId: string): any[] {
  return ok("sbr_repair_check", { run_id: runId }, USER).problems;
}

const names = (runId: string) => problems(runId).map((p) => p.problem);

/// A large run in the old layout with one anatomy finding that was never
/// saved (its sweep was, carrying dialogue's SB-F002), and anatomy failed.
function brokenLegacy() {
  const s = legacyScaleRun({ entries: 200, findings: 210, channels: 60, sweeps: 12, seen: 1 });
  sessions(s.host, REVIEWERS);
  const docs = s.host.docs as Record<string, any>;
  docs[`sweep/${s.runId}:${s.reviewId}`].items.push({
    finding_id: LOST,
    ledger_id: "SB-F002",
    role: "anatomy",
    origin: 4,
    severity: "MAJOR",
    message: "Left forearm bends backwards",
    fix: "Redraw it",
    left: { limit: 3, hits: [] },
    right: { limit: 4, hits: [] },
    answers: {},
    created_at: "2026-12-01T10:00:00.000Z",
  });
  Object.assign(docs[`reviews/${s.runId}:${s.reviewId}`].roles.anatomy, { status: "failed", sweep_owed: 1 });
  return { ...s, docs };
}

describe("a full repair of a legacy run", () => {
  it("check, migrate in steps, restore, resume; each dry run writes nothing and every record names the session", () => {
    const s = brokenLegacy();
    const quiet = (tool: string, args: Record<string, unknown>) => {
      const before = storeSnapshot(s.host);
      const r = ok(tool, args, USER);
      expect(storeSnapshot(s.host), `${tool} dry run wrote`).toBe(before);
      return r;
    };
    expect(quiet("sbr_repair_check", { run_id: s.runId }).problems.map((p: any) => p.problem)).toEqual(["old_storage_layout", "failed_roles"]);
    // Nothing else may start before the migration.
    expect(err("sbr_restore_origin", { run_id: s.runId, finding_id: LOST }, USER)).toMatch(/old storage layout.*or with sbr_migrate/);
    expect(err("sbr_resume", { run_id: s.runId }, USER)).toMatch(/cannot be resumed until its storage is sound/);

    // Migrate: one bounded step per call, each answering the next token.
    const dry = quiet("sbr_migrate", { run_id: s.runId });
    expect(dry).toMatchObject({ dry_run: true, report: { state: "legacy", counts: { entries: 200 } } });
    let step = ok("sbr_migrate", { run_id: s.runId, dry_run: false, confirm: dry.confirm }, USER);
    expect(step).toMatchObject({ done: false, state: "migrating" });
    expect(step.next).toMatch(/call again/);
    const p = problems(s.runId)[0];
    expect(p.problem).toBe("migration_unfinished");
    expect(p.text).toMatch(/stopped part-way, in \w+ at \d+ of \d+/);
    // The first token is spent.
    const mid = storeSnapshot(s.host);
    expect(err("sbr_migrate", { run_id: s.runId, dry_run: false, confirm: dry.confirm }, USER)).toMatch(/run the dry run again/);
    expect(storeSnapshot(s.host)).toBe(mid);
    let calls = 1;
    while (!step.done) {
      step = ok("sbr_migrate", { run_id: s.runId, dry_run: false, confirm: step.confirm }, USER);
      expect(++calls).toBeLessThan(60);
    }
    expect(calls).toBeGreaterThan(2);
    expect(step).toMatchObject({ state: "migrated", report: { verified: true } });
    expect(step.confirm).toBeUndefined();
    expect(s.docs[`migration/${s.runId}`].by).toBe(BY);
    expect(getActivity(s.runId)[0].text).toMatch(/^Repair by session user-1: storage migrated to per-item records: 200 ledger entries/);
    expect(quiet("sbr_migrate", { run_id: s.runId })).toMatchObject({ nothing_to_do: true });

    // Resume is still refused: the lost finding first.
    expect(names(s.runId)).toEqual(["missing_origin", "failed_roles"]);
    expect(problems(s.runId)[0]).toMatchObject({ fix: `sbr_restore_origin({ run_id: "${s.runId}", finding_id: "${LOST}" })` });
    expect(problems(s.runId)[0].text).toMatch(/anatomy finding fd-lost on pane 4 was never saved.*SB-F002 now belongs to dialogue on pane 2; 1 sweep pane/);
    expect(err("sbr_resume", { run_id: s.runId }, USER)).toMatch(/until a repair is made/);

    const args = { run_id: s.runId, finding_id: LOST, evidence: "elbow reversed", source: "session x events 1-3" };
    const plan = quiet("sbr_restore_origin", args);
    expect(plan).toMatchObject({ dry_run: true, writes: 0, role: "anatomy", finding: { provenance: { by: BY } } });
    const done = ok("sbr_restore_origin", { ...args, dry_run: false, confirm: plan.confirm }, USER);
    expect(done).toMatchObject({ applied: true, verified: true, display_id: plan.display_id });
    const entry = s.docs[`ledger/${s.runId}/${done.uid}`];
    expect(entry.status).toBe("open");
    expect(entry.note).toMatch(/^Restored \(repair by session user-1\) from the sweep item/);
    expect(entry.restored.by).toBe(BY);
    expect(done.room_note).toMatch(/^Restored \(repair by session user-1\)/);
    expect(getActivity(s.runId)[0].text).toBe(`Repair by session user-1: restored finding ${LOST} as ${done.display_id}`);
    expect(quiet("sbr_restore_origin", args)).toMatchObject({ already_restored: true });

    const resume = quiet("sbr_resume", { run_id: s.runId, note: "Carry on." });
    expect(resume.would_change).toMatchObject({ from_status: "reviewing", to_status: "reviewing", note: "Carry on." });
    expect(resume.would_change.sessions.map((x: any) => x.role)).toContain("anatomy");
    s.host.sent.length = 0;
    const back = ok("sbr_resume", { run_id: s.runId, note: "Carry on.", dry_run: false, confirm: resume.confirm }, USER);
    expect(back).toMatchObject({ applied: true, run: { status: "reviewing", now: "Resumed (repair by session user-1): Carry on." } });
    expect(run(s.runId).resumes![0].by).toBe(BY);
    expect(getActivity(s.runId).some((l) => l.text === "Resumed (repair by session user-1): Carry on.")).toBe(true);
    const brief = s.host.sent.find((m) => m.session_id === "s1")!.text;
    expect(brief).toMatch(/^Resumed \(repair by session user-1\)\./);
    expect(brief).toContain("Note from session user-1, not the owner (verbatim):");
    expect(s.host.sent.map((m) => m.text).join("\n")).not.toMatch(/the owner resumed|by owner|Owner's note/);
    expect(names(s.runId)).toEqual([]);
  }, 60000);

  it("aborts a migration under way, in steps, back to the old layout", () => {
    const s = brokenLegacy();
    expect(err("sbr_migrate", { run_id: s.runId, abort: true }, USER)).toMatch(/no migration under way/);
    const old = JSON.stringify(s.docs[`ledger/${s.runId}`]);
    let step = apply("sbr_migrate", { run_id: s.runId });
    while (step.progress.phase === "backup") step = ok("sbr_migrate", { run_id: s.runId, dry_run: false, confirm: step.confirm }, USER);
    // The token of a forward step does not abort.
    expect(err("sbr_migrate", { run_id: s.runId, abort: true, dry_run: false, confirm: step.confirm }, USER)).toMatch(/run the dry run again/);
    step = apply("sbr_migrate", { run_id: s.runId, abort: true });
    while (!step.done) step = ok("sbr_migrate", { run_id: s.runId, abort: true, dry_run: false, confirm: step.confirm }, USER);
    expect(step.report).toMatchObject({ state: "rolled_back", error: `aborted (${BY})` });
    expect(JSON.stringify(s.docs[`ledger/${s.runId}`])).toBe(old);
    expect(getActivity(s.runId)[0].text).toMatch(/^Repair by session user-1: the storage migration was rolled back/);
    expect(problems(s.runId)[0]).toMatchObject({ problem: "migration_rolled_back", text: expect.stringContaining(BY) });
  }, 60000);
});

describe("the confirm token", () => {
  it("is needed, and refused once the run or the arguments changed, writing nothing", () => {
    const s = liveRun();
    sessions(s.host, REVIEWERS);
    const args = { run_id: s.runId, finding_id: LIVE_FID, box: LIVE_BOX };
    const dry = ok("sbr_restore_origin", args, USER);
    let before = storeSnapshot(s.host);
    const refused = (a: Record<string, unknown>, re: RegExp) => {
      expect(err("sbr_restore_origin", { ...args, dry_run: false, ...a }, USER)).toMatch(re);
      expect(storeSnapshot(s.host)).toBe(before);
    };
    refused({}, /run the dry run first/);
    refused({ confirm: "rc_0" }, /run the dry run again/);
    refused({ confirm: dry.confirm, box: [0.1, 0.1, 0.2, 0.2] }, /run the dry run again/);
    refused({ confirm: dry.confirm, evidence: "other" }, /run the dry run again/);
    // Another entry took the next id since.
    s.docs[`ledger/${s.runId}`].next += 1;
    before = storeSnapshot(s.host);
    refused({ confirm: dry.confirm }, /run the dry run again/);
    // A confirm without dry_run: false is still a dry run.
    expect(ok("sbr_restore_origin", { ...args, confirm: dry.confirm }, USER).dry_run).toBe(true);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(apply("sbr_restore_origin", args)).toMatchObject({ applied: true, display_id: "SB-F327" });
  });

  it("sbr_resume: a missing, a stale and a changed-argument token are refused; the valid one resumes", () => {
    const s = seedReviewing();
    sessions(s.host);
    failRun(run(s.runId), "it broke");
    const dry = ok("sbr_resume", { run_id: s.runId, note: "a" }, USER);
    const before = storeSnapshot(s.host);
    expect(err("sbr_resume", { run_id: s.runId, note: "a", dry_run: false }, USER)).toMatch(/run the dry run first/);
    expect(err("sbr_resume", { run_id: s.runId, note: "b", dry_run: false, confirm: dry.confirm }, USER)).toMatch(/run the dry run again/);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(s.host.sent.filter((m) => /resumed/i.test(m.text))).toEqual([]);
    failRun(run(s.runId), "it broke again");
    expect(err("sbr_resume", { run_id: s.runId, note: "a", dry_run: false, confirm: dry.confirm }, USER)).toMatch(/run the dry run again/);
    expect(run(s.runId).status).toBe("failed");
    expect(apply("sbr_resume", { run_id: s.runId, note: "a" }).run.status).toBe("reviewing");
    expect(err("sbr_resume", { run_id: s.runId }, USER)).toMatch(/not stopped/);
  });

  it("finishes half-done writes as a step of its own", () => {
    const s = seedRun();
    sessions(s.host);
    failRun(run(s.runId), "x");
    s.host.docs[`intent/${s.runId}/in1`] = { run_id: s.runId, id: "in1", label: "finding fd-9", at: "2026-01-01", ops: [{ op: "put", c: "ledger", k: `${s.runId}/le_x`, d: { id: "SB-F001" } }] };
    expect(names(s.runId)).toEqual(["half_done_writes", "failed"]);
    const before = storeSnapshot(s.host);
    const dry = ok("sbr_resume", { run_id: s.runId }, USER);
    expect(dry).toMatchObject({ step: "finish_half_done_writes", writes: [{ label: "finding fd-9", documents: [`put ledger/${s.runId}/le_x`] }] });
    expect(storeSnapshot(s.host)).toBe(before);
    expect(ok("sbr_resume", { run_id: s.runId, dry_run: false, confirm: dry.confirm }, USER)).toMatchObject({ applied: true, finished: 1 });
    expect(run(s.runId).status).toBe("failed");
    expect(getActivity(s.runId)[0].text).toBe("Repair by session user-1: finished 1 half-done write(s)");
    expect(names(s.runId)).toEqual(["failed"]);
  });
});

describe("who is refused", () => {
  const TOOLS: [string, Record<string, unknown>][] = [
    ["sbr_repair_check", {}],
    ["sbr_migrate", {}],
    ["sbr_restore_origin", { finding_id: "fd-1" }],
    ["sbr_repair_findings", {}],
    ["sbr_resume", {}],
  ];

  it("covers every repair tool", () => {
    expect(TOOLS.map(([t]) => t)).toEqual(Object.keys(REPAIR_TOOLS));
  });

  it("every session of any run, earlier generations and subagents included, writing nothing", () => {
    const s = seedReviewing();
    sessions(s.host);
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, reviewerSid("anatomy"));
    // A fresh orchestrator replaces s1; the review is then an earlier one.
    failRun(run(s.runId), "x");
    expect(post("/resume", { id: s.runId, model: "claude:claude-sonnet-5-5" }).status).toBe(200);
    const fresh = run(s.runId).session_id!;
    expect(fresh).not.toBe("s1");
    const docs = s.host.docs as Record<string, any>;
    docs[`reviews/${s.runId}:${s.reviewId}`].status = "superseded";
    docs[`runs/${s.runId}`].active_review_id = null;
    for (const role of ["environment_builder", "findings_reviewer", "artist", "fix_desk"]) {
      putSessionIndex(`x-${role}`, { run_id: s.runId, review_id: null, role: role as any });
    }
    // Subagents: a reviewer that has not briefed yet, and its own child.
    sessions(s.host, { unbriefed: "s1", grandchild: "unbriefed" });
    const before = storeSnapshot(s.host);
    const callers = ["s1", fresh, "rev-anatomy-1", "x-environment_builder", "x-findings_reviewer", "x-artist", "x-fix_desk", "unbriefed", "grandchild"];
    for (const sessionId of callers) {
      for (const [tool, args] of TOOLS) {
        // Its own run, and a run it does not belong to.
        for (const run_id of [s.runId, "sb-other"]) {
          expect(err(tool, { ...args, run_id }, { sessionId }), `${tool} by ${sessionId}`).toMatch(/this session is (the|a subagent of the) \w+ of storyboarding run/);
        }
      }
    }
    expect(err("sbr_migrate_dry_run", { run_id: s.runId }, { sessionId: "grandchild" })).toMatch(/subagent of the orchestrator/);
    expect(storeSnapshot(s.host)).toBe(before);
  });

  it("a caller it cannot place: no session id, or an unreadable session list", () => {
    const s = seedRun();
    for (const [tool, args] of TOOLS) {
      expect(err(tool, { ...args, run_id: s.runId }, {})).toMatch(/names no session/);
      expect(err(tool, { ...args, run_id: s.runId }, USER)).toMatch(/session list could not be read/);
    }
  });

  it("the page routes still answer 401 to a session", () => {
    const s = seedRun();
    for (const path of ["/migrate", "/restore-origin", "/resume"]) {
      const out = JSON.parse(dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify({ id: s.runId }), user: { id: "u1" }, session_id: "user-1" }));
      expect(out.payload.status).toBe(401);
    }
  });
});

describe("sbr_repair_check", () => {
  it("names the round cap, a pause, a failure, a cancel, a required repair and gone sessions", () => {
    const s = seedReviewing();
    sessions(s.host);
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, reviewerSid("anatomy"));
    sessions(s.host, REVIEWERS);
    expect(ok("sbr_repair_check", { run_id: s.runId }, USER)).toMatchObject({ ok: true, problems: [] });
    const set = (patch: Record<string, unknown>) => putRun({ ...run(s.runId), owner_reason: null, error: null, ...patch } as any);

    set({ status: "needs-owner", owner_reason: "3 change reviews have run and a BLOCKER is still open (round cap 3)" });
    const cap = problems(s.runId);
    expect(cap).toHaveLength(1);
    expect(cap[0].problem).toBe("round_cap");
    expect(cap[0].fix).toMatch(/owner settles the open findings.*no tool raises the cap/);

    set({ status: "reviewing" });
    pauseForOwner(run(s.runId), { kind: "usage_limit", role: "anatomy", session_id: "rev-anatomy-1" }, "anatomy hit a usage limit");
    expect(problems(s.runId)[0]).toMatchObject({ problem: "paused", text: "The run is paused for the owner (usage_limit): anatomy hit a usage limit." });
    set({ status: "failed", error: "it broke" });
    expect(problems(s.runId)[0]).toMatchObject({ problem: "failed", text: "The run failed: it broke." });
    set({ status: "cancelled", now: "Cancelled by the owner" });
    expect(problems(s.runId)[0]).toMatchObject({ problem: "cancelled", text: "The run was cancelled: Cancelled by the owner." });

    set({ status: "failed", error: "it broke", repair_required: { reason: "look at the ledger" } });
    expect(problems(s.runId)[0]).toMatchObject({ problem: "repair_required", text: expect.stringContaining("look at the ledger") });
    expect(problems(s.runId)[1].fix).toMatch(/after the repairs above/);
    set({ status: "failed", error: "it broke", repair_required: null });

    sessions(s.host);
    const gone = problems(s.runId).filter((p) => p.problem === "session_gone");
    expect(gone.map((p) => p.text)).toEqual(["The anatomy session rev-anatomy-1 no longer exists, and the run still needs it."]);
    expect(gone[0].fix).toMatch(/starts a fresh one/);
  });

  it("names a mis-bound sweep origin, which no tool rebinds", () => {
    const s = liveRun();
    sessions(s.host, REVIEWERS);
    const args = { run_id: s.runId, finding_id: LIVE_FID, box: LIVE_BOX };
    apply("sbr_restore_origin", args);
    const key = `sweep/${s.runId}:${s.reviewId}/${LIVE_FID}`;
    s.docs[key] = { ...s.docs[key], ledger_id: "SB-F307", ledger_uid: s.framingUid };
    const p = problems(s.runId).find((x) => x.problem === "mis_bound_origin");
    expect(p.text).toMatch(/bound to SB-F307 .*framing pane 47's entry, not its own/);
    expect(p.fix).toMatch(/No tool rebinds it\. sbr_audit/);
    expect(err("sbr_resume", { run_id: s.runId }, USER)).toMatch(/until a repair is made/);
  });

  it("without run_id: one line per run, reading only", () => {
    const s = legacyRun();
    sessions(s.host, REVIEWERS);
    const before = storeSnapshot(s.host);
    const r = ok("sbr_repair_check", {}, USER);
    expect(r).toMatchObject({ total: 1, not_checked: 0 });
    expect(r.runs).toEqual([{ run_id: s.runId, ok: false, line: expect.stringMatching(/^Chapter 4 — Airlock \(reviewing\): The run is in the old storage layout/) }]);
    expect(storeSnapshot(s.host)).toBe(before);
    expect(err("sbr_repair_check", { run_id: "nope" }, USER)).toBe("run nope not found; call sbr_list for run ids");
  });

  it("stays inside its read budget at 1,200 entries, 3,000 findings and 1,100 channels, listing no large collection", () => {
    const s = legacyScaleRun({ entries: 1200, findings: 3000, channels: 1100, sweeps: 250, seen: 2 });
    sessions(s.host, REVIEWERS);
    const measure = (args: Record<string, unknown>, budget: number) => {
      const before = storeSnapshot(s.host);
      const m = countReads(() => ok("sbr_repair_check", args, USER));
      const listed = hostCalls.filter((c) => c.name === "peckboard_store_list").map((c) => c.input.collection);
      expect(m.reads).toBeLessThanOrEqual(budget);
      for (const c of ["ledger", "findings", "sweep", "room", "backup"]) expect(listed).not.toContain(c);
      expect(storeSnapshot(s.host)).toBe(before);
      return m.out;
    };
    expect(measure({ run_id: s.runId }, 15).problems[0].problem).toBe("old_storage_layout");
    let done = false;
    for (let i = 0; i < 200 && !done; i++) done = post("/migrate", { id: s.runId, dry_run: false }).json.done;
    expect(done).toBe(true);
    const one = measure({ run_id: s.runId }, 340);
    expect(one).toMatchObject({ ok: true, problems: [] });
    expect(one.notes.join(" ")).toMatch(/150 issue sweep\(s\) were not checked/);
    measure({}, 25);
    expect(get("/run", `id=${s.runId}`).status).toBe(200);
  }, 120000);
});

describe("what the repair tools cannot do", () => {
  it("their arguments have no way to settle, waive, accept or raise anything", () => {
    const s = seedReviewing();
    sessions(s.host);
    failRun(run(s.runId), "x");
    for (const extra of ["status", "roundCap", "settings", "waive", "accept"]) {
      expect(err("sbr_resume", { run_id: s.runId, [extra]: 1 }, USER)).toMatch(new RegExp(`unknown argument ${extra}`));
    }
    const cap = run(s.runId).settings.roundCap;
    apply("sbr_resume", { run_id: s.runId });
    expect(run(s.runId).settings.roundCap).toBe(cap);
    expect(ORC.sessionId).toBe("s1");
  });
});
