// What keeps an autonomous run moving (src/autopilot.ts, docs/WRITER.md
// Autonomous Runs): replaced sessions, command approvals, usage limits,
// sessions that vanished, runs from before 1.10.0, and what every session is
// told.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arbiterDoc, arbiterPrompt } from "../src/arbiter";
import { AUTO_MS, forgetChecks, startClosing } from "../src/autopilot";
import { fixDeskPrompt } from "../src/fixdesk";
import {
  AUTONOMOUS_LINE,
  artistNudgeMessage,
  artistPrompt,
  capsOf,
  findingsReviewerInstructions,
  findingsReviewerMessage,
  kickoffMessage,
  nudgeMessage,
  reviewDoneMessage,
  reviewerInstructions,
  systemPrompt,
} from "../src/prompt";
import { getLedger } from "../src/records";
import { resumeBrief, takeStock } from "../src/resume";
import { getReview, getRun, getSessionIndex, listReviews, putRun } from "../src/store";
import { REVIEWER_ROLES, type Run } from "../src/types";
import { hostCalls, runHost, setHandlers } from "./fakeHost";
import { BIG_ID, bigDocs, didOf } from "./bigSeed.mjs";
import { type Auto, BOX, ORC, USER, arb, ended, err, everySaid, get, ok, personWords, post, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

const FR = { sessionId: "fr-1" };
const entries = (s: Auto) => Object.values(getLedger(s.runId).entries);
const limit = (sid: string) => ended(sid, "crashed", "Claude usage limit reached; resets 8am");

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("a silent session is replaced, at most twice a round", () => {
  it("a reviewer, then its role is failed and the report says so", () => {
    const s = seedAuto({ fixModel: null });
    const role = () => getReview(s.runId, s.reviewId)!.roles.anatomy;
    let sid = "r-a";
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: sid });
    for (let n = 1; n <= 2; n++) {
      for (let i = 0; i < 3 && role().session_id === sid; i++) ended(sid);
      expect(role()).toMatchObject({ replaced: n, status: "queued" });
      expect(s.host.terminated).toContain(sid);
      sid = role().session_id!;
      expect(s.host.sent.filter((m) => m.session_id === sid).pop()!.text).toContain("the session before you stopped without finishing");
    }
    ended(sid);
    ended(sid);
    expect(role().status).toBe("failed");
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    // The final review: the role gets its own two chances again.
    const fin = listReviews(run(s.runId)).find((r) => r.kind === "final")!;
    for (const x of ["anatomy", "character"]) reviewAs(fin.id, x, { sessionId: `f-${x}` });
    expect(run(s.runId).status).toBe("closed");
    expect(get("/run", `id=${s.runId}`).autonomy.report.failed_roles).toMatchObject([{ role: "anatomy", review: "Round 1 · full pass" }]);
  });

  it("the orchestrator, with the resume brief; then the run fails with a partial report", () => {
    const s = seedAuto();
    const r = getRun(s.runId)!;
    putRun({ ...r, status: "intake", phase: "environment", review_ids: [], active_review_id: null });
    let sid = "s1";
    ended(sid);
    for (let n = 1; n <= 2; n++) {
      ended(sid);
      const out = ended(sid);
      expect(out, String(n)).toMatchObject({ replaced: true });
      const next = getRun(s.runId)!.session_id!;
      expect(next).not.toBe(sid);
      sid = next;
      const brief = s.host.sent.filter((m) => m.session_id === sid).pop()!.text;
      expect(brief).toContain("You take over as orchestrator");
      expect(brief).toContain("Where things stand:");
      expect(personWords(brief)).toEqual([]);
    }
    ended(sid);
    expect(ended(sid)).toMatchObject({ failed: true });
    expect(getRun(s.runId)).toMatchObject({ status: "failed", error: expect.stringContaining("the orchestrator could not be kept running (2 replacements)") });
    expect(get("/run", `id=${s.runId}`).autonomy.report).toMatchObject({ partial: true, outcome: null });
  });

  it("the findings reviewer, then the entries stand as filed and the run goes on", () => {
    const s = seedAuto({ fixModel: null });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers" }], 3: [{ message: "Elbow" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    let sid = "fr-1";
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, { sessionId: sid });
    for (let i = 0; i < 20 && run(s.runId).status === "reviewing"; i++) {
      ended(sid);
      sid = run(s.runId).triage!.session_id ?? sid;
    }
    expect(run(s.runId)).toMatchObject({ status: "closed", triage: { given_up: true }, replacements: { n: { findings_reviewer: 2 } } });
    expect(entries(s).map((e) => e.status)).toEqual(["open", "open"]);
  });

  it("the arbiter, then what it did not decide is reported", () => {
    const s = seedAuto({ fixModel: null });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    triage(s, s.reviewId, FR, () => ({ status: "needs-decision" }));
    ended(FR);
    const sids = new Set<string>();
    for (let i = 0; i < 20 && run(s.runId).status === "reviewing"; i++) {
      const sid = arb(s).sessionId;
      sids.add(sid);
      ok("sbr_arbiter_next", {}, { sessionId: sid }); // asking is not deciding
      ended(sid);
    }
    expect(sids.size).toBe(3);
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings" });
    expect(arbiterDoc(s.runId).given_up?.why).toContain("without deciding");
    expect(get("/run", `id=${s.runId}&part=report`).rows[0]).toMatchObject({ status: "needs-decision", why_open: expect.stringContaining("nobody could settle it") });
  });

  it("the fix desk, then its tickets are reported as unpainted", () => {
    const s = seedAuto();
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers", box: BOX }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    triage(s, s.reviewId, FR, () => ({ status: "open" }));
    ended(FR);
    const desk = () => (s.host.docs[`fixdesk/${s.runId}:${s.reviewId}`] as any)?.session_id as string;
    const sids = new Set<string>();
    for (let i = 0; i < 20 && run(s.runId).status === "reviewing"; i++) {
      sids.add(desk());
      ended(desk());
    }
    // 1.19.3: a second session that hands nothing in either gives up the TICKET, not the round.
    expect(sids.size).toBe(2);
    expect(run(s.runId).status).toBe("closed");
    expect(get("/run", `id=${s.runId}&part=report`).rows[0].why_open).toContain("No image was handed in");
  });
});

describe("a session waiting for a command approval", () => {
  const ask = [{ kind: "agent-start" }, { kind: "agent-tool-use", name: "run_command" }, { kind: "question" }, { kind: "agent-end" }];

  it("is neither counted nor replaced, and the page is told", () => {
    const s = seedAuto();
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    ended("r-a");
    s.events["r-a"] = ask;
    const sent = s.host.sent.length;
    for (let i = 0; i < 6; i++) expect(ended("r-a")).toMatchObject({ approval: true });
    expect(getReview(s.runId, s.reviewId)!.roles.anatomy).toMatchObject({ session_id: "r-a", status: "live" });
    expect(s.host.sent.length).toBe(sent);
    expect(get("/run", `id=${s.runId}`).autonomy.approval_wait).toMatchObject({ session_id: "r-a", role: "anatomy" });
    // Answered: its turns count again.
    s.events["r-a"] = [...ask, { kind: "question-resolved" }, { kind: "agent-end" }];
    ended("r-a");
    expect(run(s.runId).approval_wait).toBe(null);
  });

  it("an ask_user of its own is ordinary silence", () => {
    const s = seedAuto();
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    s.events["r-a"] = [{ kind: "agent-tool-use", name: "mcp__peckboard__ask_user" }, { kind: "question" }, { kind: "agent-end" }];
    for (let i = 0; i < 3; i++) ended("r-a");
    expect(getReview(s.runId, s.reviewId)!.roles.anatomy.replaced).toBe(1);
  });
});

describe("usage limits", () => {
  it("pause the run, which goes on when that session ends any turn that is not a limit; the others that hit one are told", () => {
    const s = seedAuto();
    for (const [role, sid] of [["anatomy", "r-a"], ["character", "r-c"]]) ok("sbr_brief", { review_id: s.reviewId, role }, { sessionId: sid });
    limit("r-a");
    expect(run(s.runId)).toMatchObject({ status: "needs-owner", owner_pause: { kind: "usage_limit", auto: true, session_id: "r-a" } });
    limit("r-c");
    limit("r-a");
    expect(run(s.runId).owner_pause!.also).toEqual(["r-c"]);
    s.host.sent.length = 0;
    // Core delivers its parked turn after the reset; it calls no tool.
    ended("r-a");
    expect(run(s.runId)).toMatchObject({ status: "reviewing", owner_pause: null });
    expect(s.host.sent.map((m) => m.session_id).sort()).toEqual(["r-a", "r-c"]);
    expect(s.host.sent.find((m) => m.session_id === "r-c")!.text).toContain("carry on where you were");
  });

  it("are tried again by the timer when nobody resumes the session (core parks no subagent's turn)", () => {
    const s = seedAuto();
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    limit("r-a");
    s.host.sent.length = 0;
    timer();
    expect(s.host.sent).toEqual([]);
    later(AUTO_MS.probe + 1000);
    timer();
    timer();
    expect(s.host.sent.map((m) => m.session_id)).toEqual(["r-a"]);
    limit("r-a");
    expect(run(s.runId).status).toBe("needs-owner");
    later(AUTO_MS.probe + 1000);
    timer();
    expect(s.host.sent).toHaveLength(2);
    ended("r-a");
    expect(run(s.runId).status).toBe("reviewing");
  });

  it("of a session that was deleted meanwhile do not hold the run", () => {
    const s = seedAuto();
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    limit("r-a");
    s.dead.add("r-a");
    later(AUTO_MS.probe + 1000);
    timer();
    expect(run(s.runId).status).toBe("reviewing");
    expect(getReview(s.runId, s.reviewId)!.roles.anatomy).toMatchObject({ replaced: 1, status: "queued" });
  });
});

describe("sessions nobody hears from", () => {
  it("reviewers the orchestrator never spawned are started by the plugin", () => {
    const s = seedAuto();
    later(AUTO_MS.spawn - 5000);
    timer();
    expect(getReview(s.runId, s.reviewId)!.roles.anatomy.session_id).toBe(null);
    later(10_000);
    timer();
    const roles = getReview(s.runId, s.reviewId)!.roles;
    for (const role of ["anatomy", "character"]) expect(getSessionIndex(roles[role].session_id!)).toMatchObject({ role, review_id: s.reviewId });
  });

  it("a deleted or stuck session is found by the timer and replaced; a working one is left alone", () => {
    const s = seedAuto();
    for (const [role, sid] of [["anatomy", "r-a"], ["character", "r-c"]]) ok("sbr_brief", { review_id: s.reviewId, role }, { sessionId: sid });
    const now = () => new Date().toISOString();
    s.alive = new Map([["s1", now()], ["r-c", now()]]);
    s.dead.add("r-a");
    later(AUTO_MS.check + 1000);
    timer(); // progress was made before it vanished: nudged, which fails, replaced
    expect(getReview(s.runId, s.reviewId)!.roles.anatomy.replaced).toBe(1);
    expect(getReview(s.runId, s.reviewId)!.roles.character).toMatchObject({ session_id: "r-c", status: "live" });
    const fresh = getReview(s.runId, s.reviewId)!.roles.anatomy.session_id!;
    s.alive = new Map([["s1", now()], ["r-c", now()], [fresh, now()]]);
    s.events["r-c"] = [{ kind: "agent-start" }];
    later(AUTO_MS.quiet + 1000);
    s.host.sent.length = 0;
    timer();
    // r-c's turn is still running: not touched. The fresh one is nudged.
    expect(s.host.sent.map((m) => m.session_id)).toEqual([fresh]);
  });

  it("nobody is called gone when core's list cannot be read", () => {
    const s = seedAuto();
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    later(AUTO_MS.check + 1000);
    s.host.sent.length = 0;
    timer();
    expect(s.host.sent).toEqual([]);
  });
});

describe("what still stops a run", () => {
  it("a folder that is gone fails it with the reason", () => {
    const s = seedAuto();
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    triage(s, s.reviewId, FR, () => ({ status: "needs-decision" }));
    s.host.handlers.peckboard_list_folders = () => ({ folders: [] });
    s.host.handlers.peckboard_orchestrate_create_session = () => ({ error: "folder not found" });
    const r = getRun(s.runId)!;
    s.host.docs[`arbiter/${s.runId}`] = undefined as any;
    delete s.host.docs[`arbiter/${s.runId}`];
    void r;
    ended(FR);
    expect(run(s.runId)).toMatchObject({ status: "failed", error: expect.stringContaining("is no longer a Peckboard folder") });
  });
});

describe("a run from before 1.10.0", () => {
  /// The live run: paused at its round cap, no autonomy or arbiter data.
  function big(scale = 1) {
    const host = runHost(bigDocs(scale) as Record<string, unknown>);
    setHandlers(host.handlers);
    return host;
  }

  it("loads, and stays paused through ticks, turn ends, the timer and its sessions' work", () => {
    const host = big();
    expect(getRun(BIG_ID)!.settings.autonomous).toBeUndefined();
    const view = get("/run", `id=${BIG_ID}`);
    expect(view.autonomy).toMatchObject({ on: true, outcome: null, closing: null, report: null, arbiter: { session_id: null, decided: 0 } });
    later(AUTO_MS.probe * 3);
    for (let i = 0; i < 3; i++) timer();
    for (const k of Object.keys(host.docs).filter((x) => x.startsWith("session_index/"))) ended(k.slice(14));
    expect(getRun(BIG_ID)!.status).toBe("needs-owner");
    expect(host.sessions).toEqual([]);
    expect(host.sent).toEqual([]);
  }, 60000);

  it("paused on an old usage limit does not start by itself either", () => {
    const s = seedAuto();
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    putRun({ ...getRun(s.runId)!, status: "needs-owner", owner_reason: "Anatomy hit a usage limit", owner_pause: { kind: "usage_limit", role: "anatomy", session_id: "r-a", resume_status: "reviewing" } });
    s.host.sent.length = 0;
    later(AUTO_MS.probe * 2);
    timer();
    ok("sbr_pane_done", { pane: 0, result: "clear" }, { sessionId: "r-a" });
    ended("r-a");
    expect(run(s.runId).status).toBe("needs-owner");
    expect(s.host.sent).toEqual([]);
    expect(post("/resume", { id: s.runId }).status).toBe(200);
    expect(run(s.runId).status).toBe("reviewing");
  });

  it("resumed past its round cap: the arbiter works the queue, one last review, then it closes with the report", () => {
    const s = seedAuto({ roundCap: 1 });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers", severity: "BLOCKER" }], 2: [{ message: "Elbow", severity: "BLOCKER" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    // Made as 1.9.0 left it: a change review done, paused at the cap.
    const doc = getReview(s.runId, s.reviewId)!;
    s.host.docs[`reviews/${s.runId}:rvold`] = { ...doc, id: "rvold", kind: "change", round: 1, label: "Change review 1", sb_rev: 1 } as any;
    const [a, b] = entries(s);
    s.host.docs[`ledger/${s.runId}/${a.uid}`] = { ...a, status: "needs-decision", note: "Both read right." } as any;
    for (const k of Object.keys(s.host.docs).filter((x) => x.startsWith("digest/"))) delete s.host.docs[k];
    const r = getRun(s.runId)!;
    putRun({ ...r, sb_rev: 1, env_rev: 0, looks_rev: 1, review_ids: [...r.review_ids, "rvold"], status: "needs-owner", owner_reason: "1 change review have run and a BLOCKER is still open (round cap 1)", settings: { ...r.settings, autonomous: undefined } });
    timer();
    expect(getRun(s.runId)!.status).toBe("needs-owner");

    expect(post("/resume", { id: s.runId, note: "Go on." }).status).toBe(200);
    expect(getRun(s.runId)!.closing!.reason).toContain("round cap 1");
    // Not triaged again: straight to the arbiter.
    expect(s.host.sessions.some((x) => /findings reviewer/.test(x.input.name))).toBe(false);
    const c = ok("sbr_arbiter_next", {}, arb(s));
    expect(c).toMatchObject({ waiting: 1, case: { findings: [{ ledger_id: a.id }] } });
    ok("sbr_arbiter_decide", { case_id: c.case.case_id, evidence: c.case.evidence, decision: "open", must_change: "Five fingers.", reason: "Six can be counted on the pane." }, arb(s));
    ended(arb(s));
    const last = listReviews(getRun(s.runId)!).find((x) => x.kind === "final")!;
    expect(last.status).toBe("running");
    for (const x of ["anatomy", "character"]) reviewAs(last.id, x, { sessionId: `f-${x}` }, x === "anatomy" ? { 1: [{ message: "Six fingers", severity: "BLOCKER" }], 2: [{ message: "Elbow", severity: "BLOCKER" }] } : {});
    expect(getRun(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings" });
    expect(get("/run", `id=${s.runId}&part=report`).rows.map((x: any) => [x.id, x.why_open])).toEqual([
      [a.id, "still there in the last review"],
      [b.id, "still there in the last review"],
    ]);
  });

  for (const scale of [1, 2]) {
    it(`of the live size ×${scale}: the queue, a decision, the timer and the report stay in bounds`, () => {
      const host = big(scale);
      let bytes = 0;
      const read = host.handlers.peckboard_store_get;
      host.handlers.peckboard_store_get = (i: any) => {
        const out = read(i);
        bytes += JSON.stringify(out).length;
        return out;
      };
      host.handlers.peckboard_list_sessions_brief = () => ({ sessions: [] });
      const measure = <T>(name: string, reads: number, kib: number, fn: () => T): T => {
        hostCalls.length = 0;
        bytes = 0;
        const out = fn();
        const n = hostCalls.filter((c) => /store_(get|list)$/.test(c.name)).length;
        const listed = hostCalls.filter((c) => c.name === "peckboard_store_list").map((c) => c.input.collection);
        expect(listed.filter((c) => !["runs", "session_index", "intent", "library", "missed_end"].includes(c)), name).toEqual([]);
        expect(n, `${name}: ${n} reads`).toBeLessThanOrEqual(reads * scale);
        expect(bytes / 1024, `${name}: ${Math.round(bytes / 1024)} KiB`).toBeLessThanOrEqual(kib * scale);
        return out;
      };
      get("/run", `id=${BIG_ID}`);
      // (The first look at a review's findings builds its digest, once.)
      for (const rv of getRun(BIG_ID)!.review_ids) get("/findings", `id=${BIG_ID}&review=${rv}`);
      // It is resumed; its originators are out of the picture here.
      const r = getRun(BIG_ID)!;
      r.status = "reviewing";
      r.owner_reason = null;
      startClosing(r, "3 change reviews have run and a BLOCKER is still open (round cap 3)");
      measure("timer", 120, 3500, () => timer());
      const sid = { sessionId: arbiterDoc(BIG_ID).session_id! };
      expect(sid.sessionId).toBeTruthy();
      measure("GET run", 280, 2900, () => get("/run", `id=${BIG_ID}`));
      const c = measure("sbr_arbiter_next", 150, 3600, () => ok("sbr_arbiter_next", {}, sid));
      expect(c.waiting).toBeGreaterThan(370 * scale);
      expect(JSON.stringify(c).length).toBeLessThan(60_000);
      expect(c.case.findings[0].ledger_id).toBe(didOf(3));
      measure("sbr_arbiter_decide", 200, 4200, () => ok("sbr_arbiter_decide", { case_id: c.case.case_id, evidence: c.case.evidence, decision: "open", must_change: "Move the glove.", reason: "The glove is on the scanner arm." }, sid));
      measure("arbiter turn end", 120, 3500, () => ended(sid));
      // It fails here: the partial report over the whole ledger, in parts.
      s_fail();
      const head = get("/run", `id=${BIG_ID}`).autonomy.report;
      expect(head).toMatchObject({ partial: true, unsettled: 1130 * scale, parts: Math.ceil((1130 * scale) / 100), decisions: { total: 1 } });
      const sizes = Object.entries(host.docs).filter(([k]) => /^(report|arbiter)\//.test(k)).map(([, v]) => JSON.stringify(v).length);
      expect(Math.max(...sizes)).toBeLessThan(100_000);
      const page = measure("report part", 30, 400, () => get("/run", `id=${BIG_ID}&part=report&from=1100`));
      expect(page.rows.length).toBe(scale === 1 ? 30 : 100);

      function s_fail() {
        host.handlers.peckboard_list_folders = () => ({ folders: [] });
        host.handlers.peckboard_orchestrate_create_session = () => ({ error: "folder not found" });
        const doc = arbiterDoc(BIG_ID);
        host.docs[`arbiter/${BIG_ID}`] = { ...doc, session_id: null, status: "idle" };
        measure("the failing timer, with its report", 160, 4000, () => timer());
        expect(getRun(BIG_ID)!.status).toBe("failed");
      }
    }, 120000);
  }
});

describe("what sessions are told", () => {
  it("no prompt, brief, message or nudge asks for, relays to or waits for a person", () => {
    const s = seedAuto({ roles: [...REVIEWER_ROLES] });
    const r = getRun(s.runId)!;
    const review = getReview(s.runId, s.reviewId)!;
    const write: Run = { ...r, mode: "write", source: { kind: "file", path: "c.md" }, artist_model: "codex:x", manuscript_rev: 1, shot_plan_rev: 1 };
    const texts: string[] = [];
    for (const one of [r, write]) {
      for (const tools of [[], ["sbr_env_get", "sbr_geo_checks"]]) texts.push(systemPrompt(one, capsOf(tools)));
      texts.push(kickoffMessage(one), nudgeMessage(one), nudgeMessage({ ...one, pane_count: 0 }), findingsReviewerMessage(one, review, 3), reviewDoneMessage(one, review, 0, null), reviewDoneMessage(one, review, 4, null));
      texts.push(...[findingsReviewerInstructions(one, review, one === write).join("\n"), fixDeskPrompt(one), artistPrompt(one), artistNudgeMessage(one, "S1-01"), arbiterPrompt(one)]);
      texts.push(resumeBrief(one, takeStock(one), "needs-owner", "Paused", "", []));
    }
    for (const role of REVIEWER_ROLES) for (const shown of [true, false]) texts.push(reviewerInstructions({ ...review, kind: "change" }, role, ["S4-01"], shown, true).join("\n"));
    // Every role's brief, from the tool itself.
    for (const role of REVIEWER_ROLES) texts.push(ok("sbr_brief", { review_id: s.reviewId, role }, { sessionId: `x-${role}` }).instructions);
    texts.push(ok("sbr_env_get", { run_id: s.runId }, { sessionId: "env" }).next);
    for (const t of [...texts, ...everySaid(s)]) expect(personWords(t), t.slice(0, 120)).toEqual([]);
    // Every role's own prompt or brief carries the rule.
    for (const t of texts.filter((x) => /^You are|^\S.*reviewer of|ORCHESTRATOR|ARTIST|FIX DESK|ARBITER/.test(x) && x.length > 1500)) expect(t, t.slice(0, 80)).toContain(AUTONOMOUS_LINE);
  });

  it("with settings.autonomous false the owner's flow stands: the cap pauses, nobody arbitrates", () => {
    const s = seedAuto({ roundCap: 1, settings: { autonomous: false } });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers", severity: "BLOCKER" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    triage(s, s.reviewId, FR, () => ({ status: "needs-decision" }));
    ended(FR);
    timer();
    expect(s.host.sessions.some((x) => /arbiter/i.test(x.input.name))).toBe(false);
    expect(s.host.sessions[0].input.system_prompt).toContain("then ask_user, quoting");
    expect(err("sbr_arbiter_next", {}, ORC)).toContain("only the run's arbiter");
    const rv = ok("sbr_submit_change", { summary: "redrawn", panes: [1], ledger_ids: [entries(s)[0].id] }).review.id;
    (s.host.docs[`reviews/${s.runId}:${rv}`] as any).batch_deadline = 1;
    get("/state");
    for (const x of ["anatomy", "character"]) reviewAs(rv, x, { sessionId: `c-${x}` }, x === "anatomy" ? { 1: [{ message: "Six fingers", severity: "BLOCKER" }] } : {});
    expect(run(s.runId)).toMatchObject({ status: "needs-owner", owner_reason: expect.stringContaining("round cap 1") });
    expect(run(s.runId).closing).toBeUndefined();
    void USER;
  });

  it("the setting is checked, and on by default", () => {
    expect(run(seedAuto().runId).settings.autonomous).toBe(true);
    const base = { folder_id: "f1", title: "x", manuscript: "m.md", storyboard_source: "b" };
    expect(err("sbr_start", { ...base, settings: { autonomous: "no" } }, USER)).toContain("settings.autonomous must be true or false");
    expect(err("sbr_start", { ...base, settings: { arbiter_model: "claude:claude-fable-5-2" } }, USER)).toContain("Fable models are not used");
  });
});
