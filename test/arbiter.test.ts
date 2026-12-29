// The arbiter (src/arbiter.ts, docs/WRITER.md Autonomous Runs): who may use
// its tools, what it may decide, on which evidence, and who wins when the
// owner decides first.

import { describe, expect, it } from "vitest";
import { ARBITER_LIMITS, arbiterDoc, arbiterModel, openCases } from "../src/arbiter";
import { mayReplace } from "../src/autopilot";
import { getRound } from "../src/fixdesk";
import { getLedger, getLedgerEntry, saveLedgerEntry } from "../src/records";
import { channelPosts } from "../src/room";
import { getPanes, getReview, getRun, getSessionIndex, listReviews, putPanes, putRun, putSessionIndex } from "../src/store";
import { listThreads } from "../src/threads";
import { type Role, ROLES } from "../src/types";
import { ORC, type Auto, BOX, USER, arb, arbitrate, ended, err, expireWindow, ok, png, post, reviewAs, run, seedAuto, triage } from "./autoSeed";

const FR = { sessionId: "fr-1" };
const ANA = { sessionId: "r-a" };
const CHA = { sessionId: "r-c" };
/// A drawing reader whose finding may be excused (an anatomy, environment or
/// geospatial finding never is).
const SG = { sessionId: "r-sg" };
const WITH_SG = { roles: ["shot_grammar", "character"] };
const WHY = "The pane shows it plainly, against the sheet.";
const entries = (s: Auto) => Object.values(getLedger(s.runId).entries);

/// Round 1 done with `n` findings; the first \`cases\` sent to the arbiter.
function withCases(n = 2, cases = 1, opts: Parameters<typeof seedAuto>[0] = {}): Auto & { ids: string[] } {
  const s = seedAuto(opts);
  reviewAs(s.reviewId, "anatomy", ANA);
  const f: Record<number, any[]> = {};
  for (let i = 0; i < n; i++) (f[i % 7] ??= []).push({ message: `Problem number ${i} on the pane`, box: BOX });
  reviewAs(s.reviewId, "character", CHA, f);
  const ids = entries(s).map((e) => e.id);
  triage(s, s.reviewId, FR, (e) => ({ status: ids.indexOf(e.ledger_id) < cases ? "needs-decision" : "open" }));
  ended(FR);
  return { ...s, ids };
}

const next = (s: Auto) => ok("sbr_arbiter_next", {}, arb(s)).case;

describe("who the arbiter is", () => {
  it("is a session the plugin creates for the cases, on a model that reads images and never Fable", () => {
    const s = withCases();
    const sid = arb(s).sessionId;
    expect(getSessionIndex(sid)).toMatchObject({ run_id: s.runId, role: "arbiter", review_id: null });
    expect(s.host.sessions.find((x) => x.id === sid)!.input).toMatchObject({ name: "Storyboard arbiter: Ch4", folder_id: "f1" });
    expect(s.host.sent.some((m) => m.session_id === "s1" && /arbiter/i.test(m.text) && /spawn/i.test(m.text) && /arbiter session/i.test(m.text))).toBe(false);
    const r = getRun(s.runId)!;
    expect(arbiterModel({ ...r, settings: { ...r.settings, arbiter_model: "claude:claude-sonnet-5-5" } })).toBe("claude:claude-sonnet-5-5");
    expect(arbiterModel({ ...r, settings: { ...r.settings, roles: ["dialogue", "anatomy"], models: { dialogue: "x:text", anatomy: "x:eyes" } } })).toBe("x:eyes");
    expect(arbiterModel({ ...r, model: "claude:claude-fable-5-2", settings: { ...r.settings, models: { anatomy: "claude:claude-fable-5-2", character: "claude:claude-fable-5-2" } } })).toBe("claude:claude-opus-5");
  });

  it("refuses every other role, a stranger, and a session with another part in the run", () => {
    const s = withCases();
    const c = next(s);
    const args = { case_id: c.case_id, evidence: c.evidence, decision: "fixed", reason: WHY };
    for (const role of ROLES.filter((r) => r !== "arbiter") as Role[]) {
      const sid = { sessionId: `as-${role}` };
      putSessionIndex(sid.sessionId, { run_id: s.runId, review_id: null, role });
      expect(err("sbr_arbiter_next", {}, sid), role).toContain("only the run's arbiter");
      expect(err("sbr_arbiter_decide", args, sid), role).toContain("only the run's arbiter");
    }
    for (const sid of [ORC, FR, ANA, CHA]) expect(err("sbr_arbiter_decide", args, sid)).toContain("only the run's arbiter");
    expect(err("sbr_arbiter_decide", args, USER)).toContain("the plugin creates that session itself");
    // An index entry alone is not enough: the session must be the one the
    // plugin created last.
    putSessionIndex("forged", { run_id: s.runId, review_id: null, role: "arbiter" });
    expect(err("sbr_arbiter_decide", args, { sessionId: "forged" })).toContain("another arbiter session took over");
    // And it may hold no other part, whatever the index says.
    const me = arb(s).sessionId;
    const r = getRun(s.runId)!;
    for (const [k, name] of [["session_id", "orchestrator"], ["env_session_id", "environment builder"], ["artist_session_id", "artist"]] as const) {
      putRun({ ...r, [k]: me });
      expect(err("sbr_arbiter_decide", args, { sessionId: me })).toContain(`is also run ${s.runId}'s ${name}`);
    }
    putRun(r);
    const e = getLedgerEntry(s.runId, s.ids[0])!;
    saveLedgerEntry(s.runId, { ...e, originator: { ...e.originator!, session_id: me } });
    expect(err("sbr_arbiter_next", {}, { sessionId: me })).toContain("you took part in");
    saveLedgerEntry(s.runId, e);
    expect(getLedgerEntry(s.runId, s.ids[0])!.status).toBe("needs-decision");
  });

  it("can do nothing else in the run", () => {
    const s = withCases(3, 1);
    const me = arb(s);
    const [a, b] = s.ids;
    for (const [tool, args] of [
      ["sbr_room_post", { channel: a, kind: "note", text: "hello there" }],
      ["sbr_thread_open", { ledger_ids: [a], topic: "art", question: "?", invite: ["character"] }],
      ["sbr_ledger_update", { ledger_id: b, status: "fixed" }],
      ["sbr_submit_change", { summary: "x", panes: [0] }],
      ["sbr_brief", { review_id: s.reviewId, role: "anatomy" }],
      ["sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }],
      ["sbr_finding", { pane: 0, severity: "MINOR", message: "mine" }],
      ["sbr_report", { data: {} }],
      ["sbr_phase", { phase: "findings", note: "hi" }],
      ["sbr_set_panes", { panes: [] }],
      ["sbr_fix_accept", { ticket_id: "x" }],
      ["sbr_fix_desk_start", {}],
      ["sbr_env_upsert", { run_id: s.runId, rooms: [] }],
      ["sbr_env_commit", { run_id: s.runId }],
      ["sbr_look_upsert", { run_id: s.runId, character: "mara", state: {} }],
      ["sbr_cancel", { id: s.runId }],
      ["sbr_resume", { run_id: s.runId }],
    ] as [string, any][]) {
      expect(err(tool, args, me).length, tool).toBeGreaterThan(0);
    }
    expect(entries(s).map((e) => e.status)).toEqual(["needs-decision", "open", "open"]);
  });
});

describe("what the arbiter may decide", () => {
  it("never a waiver, a severity, another finding, or a case it was not given", () => {
    const s = withCases(3, 2);
    const me = arb(s);
    const c = next(s);
    const [first, second, third] = s.ids;
    const base = { case_id: c.case_id, evidence: c.evidence, reason: WHY };
    expect(err("sbr_arbiter_decide", { ...base, decision: "waived" }, me)).toContain("decision");
    expect(err("sbr_arbiter_decide", { ...base, decision: "fixed", severity: "MINOR" }, me)).toContain("severity");
    expect(err("sbr_arbiter_decide", { ...base, decision: "accept" }, me)).toContain("a finding case takes");
    const uid = (id: string) => `finding:${getLedgerEntry(s.runId, id)!.uid}`;
    expect(err("sbr_arbiter_decide", { ...base, decision: "fixed", case_id: uid(third) }, me)).toContain("is not a case waiting for you");
    expect(err("sbr_arbiter_decide", { ...base, decision: "fixed", case_id: uid(second) }, me)).toContain("the evidence id is not its own");
    expect(err("sbr_arbiter_decide", { ...base, decision: "fixed", reason: "looks ok" }, me)).toContain("reason must say");
    expect(err("sbr_arbiter_decide", { case_id: c.case_id, evidence: c.evidence, decision: "fixed" }, me)).toContain("reason is required");
    expect(err("sbr_arbiter_decide", { ...base, decision: "fixed" }, me)).toContain("LOOK at pane 0 first");
    expect(err("sbr_arbiter_decide", { ...base, decision: "open" }, me)).toContain("must_change is required");
    expect(entries(s).map((e) => e.status)).toEqual(["needs-decision", "needs-decision", "open"]);
    const before = getLedgerEntry(s.runId, first)!;
    ok("sbr_pane_image", { pane: 0 }, me);
    ok("sbr_arbiter_decide", { ...base, decision: "fixed" }, me);
    expect(getLedgerEntry(s.runId, first)).toMatchObject({ status: "fixed", severity: before.severity, message: before.message, waiver: null, settled: { kind: "arbiter", rationale: WHY, by_session: me.sessionId, evidence: { sb_rev: 1, pane_sha: getPanes(s.runId, 1)[0].image } } });
  });

  it("shows both sides, the proposal, the panes to open and the facts", () => {
    const s = seedAuto(WITH_SG);
    reviewAs(s.reviewId, "shot_grammar", SG, { 2: [{ message: "The hatch is on the wrong wall", box: BOX }] });
    reviewAs(s.reviewId, "character", CHA);
    const id = entries(s)[0].id;
    triage(s, s.reviewId, FR, () => ({ status: "resolved-by-evidence", note: "It is foreshortened." }));
    ok("sbr_room_post", { channel: id, kind: "disagree", proposal: "PR-1", text: "The hatch is on the wrong side of the room." }, SG);
    for (let i = 0; i < 2; i++) for (const x of [FR, SG]) ended(x);
    const c = next(s);
    expect(c).toMatchObject({
      kind: "finding",
      findings: [{ ledger_id: id, pane: 2, severity: "MAJOR", filed_by: "Shot grammar", fix: "fix The hatch is on the wrong wall", proposal: { id: "PR-1", status: "resolved-by-evidence", disputed: true, rationale: "It is foreshortened.", counter: expect.stringContaining("wrong side") } }],
      look_at: [{ pane: 2, neighbours: [{ pane: 1 }, { pane: 3 }] }],
      manuscript: { path: "manuscript/ch4.md" },
    });
    expect(c.findings[0].discussion.map((d: any) => d.kind)).toEqual(["proposal", "disagree"]);
  });

  it("refuses a decision on evidence that changed, and offers the case again", () => {
    const s = withCases();
    const me = arb(s);
    const c = next(s);
    ok("sbr_pane_image", { pane: 0 }, me);
    const panes = getPanes(s.runId, 1);
    putPanes(s.runId, 1, panes.map((p) => (p.index === 0 ? { ...p, image: panes[5].image } : p)));
    const args = { case_id: c.case_id, evidence: c.evidence, decision: "fixed", reason: WHY };
    expect(err("sbr_arbiter_decide", args, me)).toContain("changed since you were given it");
    expect(getLedgerEntry(s.runId, s.ids[0])!.status).toBe("needs-decision");
    const again = next(s);
    expect(again.case_id).toBe(c.case_id);
    expect(again.evidence).not.toBe(c.evidence);
    // The look at the old image does not count for the new one.
    expect(err("sbr_arbiter_decide", { ...args, evidence: again.evidence }, me)).toContain("LOOK at pane 0 first");
    expect(err("sbr_arbiter_decide", { ...args, evidence: "ev_made_up" }, me)).toContain("changed since");
  });

  it("decides a finding at most twice on the same evidence; re-filing needs a counter", () => {
    const s = withCases(1, 1, { fixModel: null });
    const id = s.ids[0];
    for (let n = 1; n <= 2; n++) {
      expect(openCases(run(s.runId)).map((c) => c.ledger_ids[0])).toEqual([id]);
      const c = next(s);
      ok("sbr_arbiter_decide", { case_id: c.case_id, evidence: c.evidence, decision: "open", must_change: "Redraw it.", reason: WHY }, arb(s));
      expect(getLedgerEntry(s.runId, id)!.arbitrated!.n).toBe(n);
      const e = getLedgerEntry(s.runId, id)!;
      saveLedgerEntry(s.runId, { ...e, status: "needs-decision" });
    }
    expect(openCases(run(s.runId))).toEqual([]);
    // New evidence: a case again.
    putRun({ ...getRun(s.runId)!, env_rev: 1 });
    expect(openCases(getRun(s.runId)!)).toHaveLength(1);
    putRun({ ...getRun(s.runId)!, env_rev: 0 });

    const e = getLedgerEntry(s.runId, id)!;
    saveLedgerEntry(s.runId, { ...e, status: "fixed", settled: { status: "fixed", kind: "arbiter", rationale: "Seen.", evidence: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: getPanes(s.runId, 1)[0].image }, by_role: "arbiter", by_session: "x", at: new Date().toISOString() } });
    // A later review on the same evidence.
    const rv = ok("sbr_submit_change", { summary: "Look at pane 0 again", panes: [0] }).review.id;
    expireWindow(s, rv);
    const LATER = { sessionId: "c-c" };
    ok("sbr_brief", { review_id: rv, role: "character" }, LATER);
    for (const pane of getReview(s.runId, rv)!.scope) ok("sbr_pane_done", { pane, result: "clear" }, LATER);
    const report = ok("sbr_report", { data: { headline: "looked" } }, LATER);
    expect(report.status).toBe("clear");
    expect(ok("sbr_brief", { review_id: rv, role: "character" }, LATER).settled_rationales).toMatchObject([{ ledger_id: id, decided_by: "arbiter", rationale: "Seen." }]);
    const refile = { pane: 0, severity: "MAJOR", message: "Problem number 0 on the pane" };
    expect(err("sbr_finding", refile, LATER)).toContain("the arbiter decided");
    ok("sbr_room_post", { channel: id, kind: "counter", text: "The second hand is still wrong there." }, LATER);
    ok("sbr_finding", refile, LATER);
    expect(getLedgerEntry(s.runId, id)!.status).toBe("open");
  });

  it("gets the findings of one view and likely duplicates together, each decided by itself", () => {
    const s = seedAuto({ fixModel: null, ...WITH_SG });
    reviewAs(s.reviewId, "shot_grammar", SG, { 0: [{ message: "The left glove sits on the scanner arm again" }], 6: [{ message: "Boot sole is upside down" }] });
    reviewAs(s.reviewId, "character", CHA, { 1: [{ message: "The left glove sits on the scanner arm" }], 5: [{ message: "Same view as SB-F001, the glove is wrong" }] });
    const id = (m: string) => entries(s).find((e) => e.message.startsWith(m))!.id;
    const [glove, boot, glove2, same] = [id("The left glove sits on the scanner arm again"), id("Boot"), id("The left glove sits on the scanner arm"), id("Same view")];
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    expect(brief.ledger.find((e: any) => e.ledger_id === glove).likely_duplicates).toEqual([{ ledger_id: same, why: "names it" }, { ledger_id: glove2 === glove ? expect.anything() : entries(s).find((e) => e.role === "character" && e.pane === 1)!.id, why: "same words nearby" }]);
    expect(brief.ledger.find((e: any) => e.ledger_id === boot).likely_duplicates).toEqual([]);
    for (const e of brief.ledger) ok("sbr_ledger_update", { ledger_id: e.ledger_id, status: "needs-decision", note: "Both read right." }, FR);
    const me = arb(s);
    const n = ok("sbr_arbiter_next", {}, me);
    // The seed on pane 0, then its likely duplicates on panes 1 and 5. The
    // boot on pane 6 would be a fourth pane: the next group's.
    expect([n.case.look_at.map((l: any) => l.pane), n.waiting]).toEqual([[0, 5, 1], 4]);
    expect(n.same_view).toHaveLength(2);
    expect(n.case.likely_duplicates[0].entries.map((d: any) => [d.ledger_id, d.status])).toContainEqual([same, "needs-decision"]);
    for (const p of [0, 1, 5]) ok("sbr_pane_image", { pane: p }, me);
    const all = [n.case, ...n.same_view];
    const out = ok("sbr_arbiter_decide", {
      decisions: all.map((c: any, i: number) => ({ case_id: c.case_id, evidence: i === 2 ? "ev_old" : c.evidence, reason: WHY, decision: i === 0 ? "fixed" : "resolved-by-evidence" })),
    }, me);
    expect(out, JSON.stringify(out)).toMatchObject({ decided: 2, waiting: 2 });
    expect(out.results[2].refused).toContain("changed since you were given it");
    // Nothing merged or hidden: four entries, each with its own status.
    expect(entries(s).map((e) => e.status).sort()).toEqual(["fixed", "needs-decision", "needs-decision", "resolved-by-evidence"]);
    expect(arbiterDoc(s.runId)).toMatchObject({ batch: 1, handled: 1, decisions: 2 });
    expect(err("sbr_arbiter_decide", { decisions: [] }, me)).toContain("decisions must be a list");
    expect(err("sbr_arbiter_decide", { decisions: [{ case_id: "x" }], reason: WHY }, me)).toContain("belongs inside each entry");
  });

  it("works in batches and hands over to a fresh session at a sensible size", () => {
    const n = ARBITER_LIMITS.session * ARBITER_LIMITS.group + 5;
    const s = withCases(n, n, { fixModel: null });
    const one = arb(s).sessionId;
    const per: Record<string, number> = {};
    let turn = 0;
    const open = () => ({ decision: "open", must_change: "Redraw it." });
    for (let i = 0; i < 60 && openCases(run(s.runId)).length; i++) {
      const sid = arb(s);
      const c = ok("sbr_arbiter_next", {}, sid);
      if (!c.case) {
        expect(turn).toBe(ARBITER_LIMITS.batch);
        turn = 0;
        ended(sid);
        continue;
      }
      expect((c.same_view ?? []).length).toBeLessThan(ARBITER_LIMITS.group);
      ok("sbr_arbiter_decide", { decisions: [c.case, ...(c.same_view ?? [])].map((x: any) => ({ case_id: x.case_id, evidence: x.evidence, reason: WHY, ...open() })) }, sid);
      per[sid.sessionId] = (per[sid.sessionId] ?? 0) + 1;
      turn++;
    }
    expect(Object.values(per)[0]).toBe(ARBITER_LIMITS.session);
    expect(Object.keys(per).length).toBeLessThanOrEqual(3);
    expect(s.host.terminated).toContain(one);
    expect(err("sbr_arbiter_next", {}, { sessionId: one })).toContain("another arbiter session took over");
    // A fresh session for its size is not a replacement.
    expect(getRun(s.runId)!.replacements?.n.arbiter).toBeUndefined();
    expect(mayReplace(s.runId, "arbiter")).toBe(true);
  });
});

describe("a fix image", () => {
  function painted(): Auto & { ticket: string; id: string } {
    const s = seedAuto();
    reviewAs(s.reviewId, "anatomy", ANA, { 1: [{ message: "Six fingers", box: BOX }] });
    reviewAs(s.reviewId, "character", CHA);
    triage(s, s.reviewId, FR, () => ({ status: "open" }));
    ended(FR);
    const round = getRound(s.runId, s.reviewId)!;
    const t = round.tickets[0].id;
    const path = `.storyboards/${s.runId}/fixes/${t}.png`;
    s.host.files[path] = png(100, 80, "fixed");
    ok("sbr_fix_proposed", { ticket_id: t, path }, { sessionId: round.session_id! });
    ended(round.session_id!);
    return { ...s, ticket: t, id: entries(s)[0].id };
  }
  const decide = (s: Auto, c: any, decision: string) => ({ case_id: c.case_id, evidence: c.evidence, decision, reason: WHY });

  it("is accepted only after both images were looked at, through the owner's own path", () => {
    const s = painted();
    const me = arb(s);
    const c = next(s);
    expect(c).toMatchObject({ kind: "fix_image", fix_image: { ticket: s.ticket, pane: 1, asks: [{ ledger_id: s.id }] } });
    expect(err("sbr_arbiter_decide", decide(s, c, "accept"), me)).toContain("LOOK at both images first");
    ok("sbr_pane_image", { pane: 1 }, me);
    expect(err("sbr_arbiter_decide", decide(s, c, "accept"), me)).toContain("LOOK at both images first");
    const before = ok("sbr_pane_image", { pane: 1 }, me);
    const after = ok("sbr_pane_image", { pane: 1, fix: s.ticket }, me);
    expect(after).toMatchObject({ kind: "proposed_fix" });
    expect(after.sha).not.toBe(before.sha);
    expect(err("sbr_pane_image", { pane: 1, fix: s.ticket }, FR)).toContain("the arbiter's look");
    ok("sbr_arbiter_decide", decide(s, c, "accept"), me);
    expect(run(s.runId)).toMatchObject({ sb_rev: 2, status: "reviewing" });
    expect(getPanes(s.runId, 2)[1].image).toBe(after.sha);
    expect(s.host.docs[`img/${before.sha}`]).toBeTruthy();
    expect(getLedgerEntry(s.runId, s.id)).toMatchObject({ status: "fixed", settled: { kind: "arbiter", by_session: me.sessionId } });
    expect(listReviews(run(s.runId)).map((r) => r.kind)).toEqual(["full", "change"]);
    // The owner comes second and is told who decided.
    const late = post("/fix/reject", { id: s.runId, ticket_id: s.ticket, note: "no" });
    expect(late).toMatchObject({ status: 400, json: { error: expect.stringContaining("is accepted (decided already by the arbiter") } });
  });

  it("rejected, the finding stays open and says why in the report", () => {
    const s = painted();
    arbitrate(s, () => ({ decision: "reject", reason: "The new hand still has six fingers." }));
    expect(run(s.runId)).toMatchObject({ sb_rev: 1, status: "closed", outcome: "closed_with_open_findings" });
    expect((s.host.docs[`report/${s.runId}:0`] as any).rows[0].why_open).toContain("its fix image was rejected: The new hand still has six fingers.");
  });

  it("decided by the owner first, is no case any more", () => {
    const s = painted();
    const me = arb(s);
    const c = next(s);
    ok("sbr_pane_image", { pane: 1 }, me);
    ok("sbr_pane_image", { pane: 1, fix: s.ticket }, me);
    expect(post("/fix/accept", { id: s.runId, ticket_id: s.ticket }).status).toBe(200);
    expect(err("sbr_arbiter_decide", decide(s, c, "reject"), me)).toContain("may have been settled meanwhile");
    expect(getLedgerEntry(s.runId, s.id)!.settled).toMatchObject({ kind: "owner" });
    expect(channelPosts(s.runId, s.id).filter((p) => p.kind === "decision").map((p) => p.author_role)).toEqual(["owner"]);
  });
});

describe("an issue thread nobody ruled", () => {
  it("decided as no change, its findings come to the arbiter one by one", () => {
    const s = seedAuto(WITH_SG);
    reviewAs(s.reviewId, "shot_grammar", SG, { 1: [{ message: "Tied" }] });
    reviewAs(s.reviewId, "character", CHA);
    const id = entries(s)[0].id;
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    const t = ok("sbr_thread_open", { ledger_ids: [id], topic: "art", question: "Which?", invite: ["character"] }, SG);
    ok("sbr_thread_post", { thread_id: t.thread_id, stance: "propose", text: "A.", evidence: "pane", proposal: { kind: "art", ledger_ids: [id], text: "Do A." } }, SG);
    // The invited session goes silent, then the findings reviewer never rules.
    ended(CHA);
    ended(CHA);
    expect(listThreads(s.runId)[0].ruling_requested).toBeTruthy();
    ended(FR);
    ended(FR);
    expect(listThreads(s.runId)[0]).toMatchObject({ status: "owner", owner_reason: expect.stringContaining("did not rule") });
    const kinds = arbitrate(s, (c) => (c.kind === "thread" ? { decision: "no-change" } : { decision: "resolved-by-evidence" }));
    expect(kinds).toEqual(["thread", "finding"]);
    expect(listThreads(s.runId)[0]).toMatchObject({ status: "closed", ruling: { proposal_id: null } });
    expect(getLedgerEntry(s.runId, id)!.settled!.kind).toBe("arbiter");
    expect(arbiterDoc(s.runId).decisions).toBe(2);
  });
});
