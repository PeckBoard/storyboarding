// An untriaged backlog never leaves an autonomous run waiting (docs/WRITER.md,
// Autonomous Runs): triage goes on in bounded batches, one fresh findings
// reviewer each, also after a resume, and what it cannot do counts as open.
// The last test resumes a run of the live shape (four reviews, storyboard r4,
// 1,130 open entries, 348 never triaged, proposals past PR-2253) and plays it
// to its end, counting the sessions and turns it costs.

import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARBITER_LIMITS, arbiterDoc, openCases } from "../src/arbiter";
import { AUTO_MS, TRIAGE_BATCH, forgetChecks, takeTriageBatch, triagePending } from "../src/autopilot";
import { getActivity, getRun, getSessionIndex, listReviews, putRun } from "../src/store";
import { getLedgerEntry, ledgerLite, saveLedgerEntry } from "../src/records";
import { similarFinder } from "../src/similar";
import { runHost, setHandlers } from "./fakeHost";
import { BIG_ID, BIG_ROLES, ORC_SID, bigDocs, uidOf } from "./bigSeed.mjs";
import { type Auto, arbitrate, ended, get, ok, post, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

/// Round 1 done with `n` findings, nothing triaged.
function backlog(n: number, settings: Record<string, unknown> = {}): Auto {
  const s = seedAuto({ fixModel: null, settings });
  reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" });
  const f: Record<number, any[]> = {};
  for (let i = 0; i < n; i++) (f[i % 7] ??= []).push({ message: `Problem ${i}: ${"abcdefghij"[i % 10].repeat(5)} ${i * 7919}` });
  reviewAs(s.reviewId, "character", { sessionId: "r-c" }, f);
  return s;
}

describe("triage in batches", () => {
  it("gives each fresh findings reviewer one bounded batch until none is left; a finished batch is no replacement", () => {
    const s = backlog(TRIAGE_BATCH * 2 + 5);
    let sid = "fr-1";
    const sizes: number[] = [];
    for (let i = 0; i < 10 && triagePending(run(s.runId)); i++) {
      const b = ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, { sessionId: sid });
      expect(b.ledger).toHaveLength(b.batch.entries);
      sizes.push(b.batch.entries);
      for (const e of b.ledger) ok("sbr_ledger_update", { ledger_id: e.ledger_id, status: "open", note: "Real." }, { sessionId: sid });
      ended(sid);
      sid = run(s.runId).triage!.session_id!;
    }
    expect(sizes).toEqual([TRIAGE_BATCH, TRIAGE_BATCH, 5]);
    expect(run(s.runId).triage!.batches).toBe(3);
    expect(run(s.runId).replacements?.n.findings_reviewer).toBeUndefined();
    expect(run(s.runId).status).toBe("closed");
  });

  it("a session that stops part-way is asked for the rest of its batch, then replaced", () => {
    const s = backlog(TRIAGE_BATCH + 3);
    const FR = { sessionId: "fr-1" };
    const b = ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    for (const e of b.ledger.slice(0, 10)) ok("sbr_ledger_update", { ledger_id: e.ledger_id, status: "open", note: "Real." }, FR);
    s.host.sent.length = 0;
    expect(ended(FR)).toMatchObject({ nudged: true });
    expect(s.host.sent.pop()!.text).toContain(`${TRIAGE_BATCH - 10} entries of your batch are not set yet`);
    ended(FR);
    expect(ended(FR)).toMatchObject({ replaced: true });
    expect(run(s.runId).replacements!.n.findings_reviewer).toBe(1);
    // The fresh one gets a whole batch of what is left.
    const next = { sessionId: run(s.runId).triage!.session_id! };
    expect(ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, next).batch).toMatchObject({ entries: 33, waiting: 0 });
  });

  it("goes on after a resume, at once and with a fresh session, and after two replacements the rest counts as open", () => {
    const s = backlog(TRIAGE_BATCH + 3);
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, { sessionId: "fr-1" });
    putRun({ ...getRun(s.runId)!, status: "needs-owner", owner_reason: "3 change reviews have run and a BLOCKER is still open (round cap 3)" });
    timer();
    vi.setSystemTime(Date.now() + 1000);
    expect(post("/resume", { id: s.runId }).status).toBe(200);
    const first = run(s.runId).triage!.session_id!;
    expect(first).not.toBe("fr-1");
    expect(s.host.sent.filter((m) => m.session_id === "s1").pop()!.text).toContain("do not spawn one");
    let sid = first;
    for (let i = 0; i < 12 && run(s.runId).status === "reviewing"; i++) {
      ended(sid);
      sid = run(s.runId).triage!.session_id ?? sid;
    }
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings", triage: { given_up: true } });
    expect(get("/run", `id=${s.runId}`).autonomy.report.unsettled).toBe(TRIAGE_BATCH + 3);
  });

  it("does not triage what already has a proposal: its originator or the arbiter settles that", () => {
    const s = backlog(3);
    triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "resolved-by-evidence" }));
    const r = run(s.runId);
    r.triage = null;
    putRun(r);
    const rv = s.host.docs[`reviews/${s.runId}:${s.reviewId}`] as any;
    rv.triaged = [];
    expect(triagePending(run(s.runId))).toBe(null);
    expect(takeTriageBatch(s.runId, s.reviewId, "fr-9")).toBe(null);
  });
});

  it("runs on the drawing reviewers' model, and a triage given up on another one starts again once", () => {
    const s = backlog(TRIAGE_BATCH + 3);
    const r = run(s.runId);
    r.settings.models = { ...r.settings.models, anatomy: "codex:eyes" };
    // As 1.10.0 left it: given up, no model on record, both replacements used.
    r.triage = { review_id: s.reviewId, session_id: null, left: 0, ends: 0, given_up: true };
    r.replacements = { round: s.reviewId, n: { findings_reviewer: 2, arbiter: 1 } };
    r.resumes = [{ at: new Date(Date.now() + 1000).toISOString(), by: "u", from_status: "needs-owner", to_status: "reviewing", note: "", model: null }];
    r.closing = { reason: "round cap", at: new Date().toISOString(), final_review_id: null };
    putRun(r);
    vi.setSystemTime(Date.now() + 60_000);
    timer();
    let sid = run(s.runId).triage!.session_id!;
    expect(sid).toBeTruthy();
    expect(s.host.sessions.find((c) => c.id === sid)!.input.model).toBe("codex:eyes");
    expect(run(s.runId).replacements!.n).toEqual({ arbiter: 1 });
    for (let i = 0; i < 20 && run(s.runId).triage!.session_id; i++) {
      ended(sid);
      sid = run(s.runId).triage!.session_id ?? sid;
    }
    expect(run(s.runId).triage).toMatchObject({ given_up: true, model: "codex:eyes" });
    expect(triagePending(run(s.runId))).toBe(null);
  });

  it("a proposal whose originator has no session goes to the arbiter and does not hold the run for good", () => {
    const s = backlog(2);
    triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "resolved-by-evidence" }));
    // As change reviews before 1.10.0 left computed findings: nobody to ask.
    const ids = ledgerLite(s.runId).map((e) => e.id);
    ids.forEach((id, i) => {
      const e = getLedgerEntry(s.runId, id)!;
      e.originator = { ...e.originator!, session_id: i ? "never-of-this-run" : null };
      e.pending_resolution!.notified = false;
      saveLedgerEntry(s.runId, e);
    });
    timer();
    expect(ledgerLite(s.runId).map((e) => e.status)).toEqual(["needs-decision", "needs-decision"]);
    expect(openCases(run(s.runId)).map((c) => c.ref).sort()).toEqual([...ids].sort());
    arbitrate(s, () => ({ decision: "open", must_change: "Redraw it." }));
    timer();
    expect(run(s.runId).status).toBe("closed");
  });

describe("the owner's flow", () => {
  it("writes \"Fix desk waits for triage\" once, not at every turn end", () => {
    const s = backlog(5, { autonomous: false });
    const FR = { sessionId: "fr-1" };
    const b = ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    expect(b.batch).toBeUndefined();
    for (const e of b.ledger.slice(0, 4)) {
      ok("sbr_ledger_update", { ledger_id: e.ledger_id, status: "open", note: "Real." }, FR);
      ended(FR);
    }
    expect(getActivity(s.runId).filter((l) => /Fix desk waits for triage/.test(l.text))).toHaveLength(1);
    ok("sbr_ledger_update", { ledger_id: b.ledger[4].ledger_id, status: "open", note: "Real." }, FR);
    ended(FR);
    expect(s.host.docs[`fixdesk/${s.runId}:${s.reviewId}`]).toBeTruthy();
  });
});

describe("likely duplicates", () => {
  it("are found by a named id or by the same words on nearby panes, and not otherwise", () => {
    const e = (id: string, pane: number, message: string) => ({ id, pane, message, role: "anatomy" }) as any;
    const rows = [
      e("SB-F1009", 4, "The left glove sits on the scanner arm"),
      e("SB-F1052", 90, "Same view as SB-F1009: wrong arm on the scanner"),
      e("SB-F1053", 6, "Left glove sits on the scanner arm again"),
      e("SB-F1054", 40, "The left glove sits on the scanner arm"),
      e("SB-F1055", 4, "Hatch label is mirrored"),
    ];
    const find = similarFinder(rows);
    expect(find(rows[0])).toEqual([{ ledger_id: "SB-F1052", why: "names it" }, { ledger_id: "SB-F1053", why: "same words nearby" }]);
    expect(find(rows[1])).toEqual([{ ledger_id: "SB-F1009", why: "names it" }]);
    expect(find(rows[4])).toEqual([]);
  });
});

describe("resuming the live run", () => {
  it("costs a bounded number of sessions and turns, and ends closed with its report", () => {
    const docs = bigDocs(1) as Record<string, any>;
    // 348 of the 500 entries change review 3 found were never triaged; the
    // rest were, and a third of the others wait after their disputes.
    const untriaged = new Set(Array.from({ length: 348 }, (_, k) => k + 1));
    docs[`reviews/${BIG_ID}:rvbig3`].triaged = Array.from({ length: 500 }, (_, k) => k + 1).filter((i) => !untriaged.has(i)).map((i) => `SB-F${String(i).padStart(3, "0")}`);
    for (const i of untriaged) Object.assign(docs[`ledger/${BIG_ID}/${uidOf(i)}`], { status: "open", pending_resolution: null });
    const words = "glove scanner hatch visor panel cable boot strap light vent badge collar seal knob ladder screen".split(" ");
    for (let i = 1; i <= 1130; i++) docs[`ledger/${BIG_ID}/${uidOf(i)}`].message = `${words[i % 16]} ${words[(i * 5) % 13]} drawn wrong, case ${i * 7919} ${words[(i * 11) % 16]}`;
    const host = runHost(docs);
    setHandlers(host.handlers);
    timer();
    expect(host.sent).toEqual([]);
    vi.setSystemTime(Date.now() + 1000);
    expect(post("/resume", { id: BIG_ID, note: "Go on." }).status).toBe(200);
    expect(getRun(BIG_ID)!.closing!.reason).toContain("round cap 3");
    expect(triagePending(getRun(BIG_ID)!)!.left).toHaveLength(348);

    const turns: Record<string, number> = {};
    const sessions: Record<string, Set<string>> = {};
    let read = 0;
    const lastReview = () => listReviews(getRun(BIG_ID)!).find((r) => r.kind === "final");
    let spawned = false;
    /// One turn of a session that was sent something.
    const turn = (sid: string) => {
      const role = getSessionIndex(sid)!.role as string;
      const fresh = host.sessions.some((x) => x.id === sid);
      const kind = role === "arbiter" || (role === "findings_reviewer" && fresh) ? role : sid === ORC_SID ? "orchestrator" : "earlier sessions asked for an answer";
      turns[kind] = (turns[kind] ?? 0) + 1;
      (sessions[kind] ??= new Set()).add(sid);
      const me = { sessionId: sid };
      if (kind === "findings_reviewer") {
        const b = ok("sbr_brief", { review_id: "rvbig3", role }, me);
        // An anatomy, environment or geospatial finding is never excused: it
        // stays open for the fix.
        b.ledger.forEach((e: any, k: number) => ok("sbr_ledger_update", { ledger_id: e.ledger_id, status: k % 4 === 0 && !["anatomy", "environment", "geospatial"].includes(e.role) ? "resolved-by-evidence" : k % 8 === 1 ? "needs-decision" : "open", note: "Compared with the sheet." }, me));
      } else if (kind === "arbiter") {
        for (;;) {
          const n = ok("sbr_arbiter_next", {}, me);
          if (!n.case) break;
          expect(JSON.stringify(n).length).toBeLessThan(60_000);
          ok("sbr_arbiter_decide", { decisions: [n.case, ...(n.same_view ?? [])].map((c: any) => ({ case_id: c.case_id, evidence: c.evidence, decision: "open", must_change: "Move it.", reason: "The pane shows it on the wrong side." })) }, me);
        }
      }
      // The earlier sessions stay silent: the most the arbiter can get.
      ended(sid);
    };
    for (let guard = 0; guard < 400 && getRun(BIG_ID)!.status === "reviewing"; guard++) {
      const due = [...new Set(host.sent.slice(read).map((m) => m.session_id))];
      read = host.sent.length;
      due.forEach((sid) => getSessionIndex(sid) && turn(sid));
      const last = lastReview();
      if (last && !spawned) {
        spawned = true;
        for (const role of BIG_ROLES.filter((r) => r in last.roles)) {
          const me = { sessionId: `last-${role}` };
          ok("sbr_brief", { review_id: last.id, role }, me);
          for (const pane of last.scope) ok("sbr_pane_done", { pane, result: "clear" }, me);
          ok("sbr_report", { data: { headline: "done" } }, me);
          ended(me);
          turns["last review"] = (turns["last review"] ?? 0) + 1;
          (sessions["last review"] ??= new Set()).add(me.sessionId);
        }
      }
      if (!due.length && !last) vi.setSystemTime(Date.now() + AUTO_MS.check), timer();
    }
    const cost = Object.fromEntries(Object.keys(turns).map((k) => [k, { sessions: sessions[k].size, turns: turns[k] }]));
    const end = getRun(BIG_ID)!;
    const seen = JSON.stringify({ ...cost, decided: arbiterDoc(BIG_ID).decisions, status: end.status, now: end.now });
    if (process.env.COST_FILE) writeFileSync(process.env.COST_FILE, JSON.stringify({ seen, triage: end.triage, closing: end.closing, replacements: end.replacements, arbiter: arbiterDoc(BIG_ID), waits: ledgerLite(BIG_ID).filter((e) => e.pending_resolution && !e.pending_resolution.escalated && e.status === "open").length, one: ledgerLite(BIG_ID).find((e) => e.pending_resolution && !e.pending_resolution.escalated && e.status === "open") }, null, 1));
    expect(end, seen).toMatchObject({ status: "closed", outcome: "closed_with_open_findings" });
    expect(openCases(end)).toEqual([]);
    expect(listReviews(end)).toHaveLength(5);
    expect(ledgerLite(BIG_ID)).toHaveLength(1130);
    expect(cost.findings_reviewer.sessions).toBe(Math.ceil(348 / TRIAGE_BATCH));
    expect(cost.findings_reviewer.turns).toBeLessThanOrEqual(12);
    // Far fewer than one turn per case: grouped by view.
    expect(cost.arbiter.turns).toBeLessThanOrEqual(45);
    expect(cost.arbiter.sessions).toBeLessThanOrEqual(16);
    // Every earlier session is asked once for everything, and nudged once.
    const earlier = cost["earlier sessions asked for an answer"];
    expect(earlier.turns).toBeLessThanOrEqual(earlier.sessions * 3);
    expect(arbiterDoc(BIG_ID).decisions / cost.arbiter.turns).toBeGreaterThan(ARBITER_LIMITS.batch * 2);
    // Core findings are still open, so the core reviewers alone (core.ts).
    expect(cost["last review"]).toEqual({ sessions: 3, turns: 3 });
    expect(get("/run", `id=${BIG_ID}`).autonomy.report).toMatchObject({ unsettled: expect.any(Number), revisions: { storyboard: 4 } });
  }, 600000);
});
