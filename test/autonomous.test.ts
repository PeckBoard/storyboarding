// Autonomous runs end to end (docs/WRITER.md, Autonomous Runs): from round 1
// to the closed run with its report, with no owner action, no needs-owner and
// nobody asked anything.

import { describe, expect, it } from "vitest";
import { arbiterDoc } from "../src/arbiter";
import { reviewBound } from "../src/autopilot";
import { createReview } from "../src/flow";
import { getRound } from "../src/fixdesk";
import { getLedger } from "../src/records";
import { channelPosts } from "../src/room";
import { getActivity, getPanes, getReview, getRun, listReviews, putRun } from "../src/store";
import { listThreads } from "../src/threads";
import { BOX, type Auto, LABELS, arb, arbitrate, ended, err, everySaid, expireWindow, get, ok, personWords, png, post, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

const FR = { sessionId: "fr-1" };
const led = (s: Auto) => Object.values(getLedger(s.runId).entries);
const byMsg = (s: Auto, m: string) => led(s).find((e) => e.message.startsWith(m))!;

/// The fix desk hands in an image for its current ticket, or reports what
/// `conflict` names; its turn ends.
function paint(s: Auto, reviewId: string, conflict?: (t: any) => string[] | null): void {
  for (let guard = 0; guard < 20; guard++) {
    const round = getRound(s.runId, reviewId)!;
    if (round.status !== "working") return;
    const sid = { sessionId: round.session_id! };
    const t = round.tickets.find((x) => x.id === round.current)!;
    const clash = conflict?.(t);
    if (clash?.length) ok("sbr_fix_conflict", { ticket_id: t.id, ledger_ids: clash, note: "One wants the glove red, the other blue." }, sid);
    else {
      const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
      s.host.files[path] = png(100, 80, `fixed ${t.id}`);
      ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
    }
    ended(sid);
  }
}

describe("an autonomous run from start to finish", () => {
  it("settles a dispute, a silent and a gone originator, a tied thread, conflicting asks and a fix image, replaces a silent reviewer, reaches its round cap and closes with a report", () => {
    // Shot grammar, not anatomy, environment or geospatial: those findings are
    // never argued away or called fixed on their own drawing, and this run does both.
    const s = seedAuto({ roles: ["dialogue", "shot_grammar", "character"], roundCap: 1 });
    const statuses = new Set<string>();
    const saw = () => statuses.add(run(s.runId).status);
    const DIA = { sessionId: "rev-dialogue" };
    const SG = { sessionId: "rev-shot_grammar" };
    const CHA = { sessionId: "rev-character" };

    // The dialogue reviewer looks at one pane and goes silent: replaced.
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, DIA);
    ok("sbr_pane_done", { pane: 0, result: "clear" }, DIA);
    ended(DIA);
    ended(DIA);
    expect(ended(DIA)).toMatchObject({ replaced: true });
    const dia = getReview(s.runId, s.reviewId)!.roles.dialogue;
    expect(dia).toMatchObject({ status: "queued", replaced: 1 });
    expect(dia.panes["0"]).toBe("clear");
    expect(s.host.sent.filter((m) => m.session_id === dia.session_id).pop()!.text).toContain("ONLY these panes: 1 (S4-02)");
    expect(err("sbr_pane_done", { pane: 1, result: "clear" }, DIA)).toContain("a fresh session took over");
    const DIA2 = { sessionId: dia.session_id! };

    reviewAs(s.reviewId, "shot_grammar", SG, {
      1: [{ message: "Thumb on the wrong side", box: BOX }],
      4: [{ message: "Glove must be blue", box: BOX, severity: "BLOCKER" }],
      6: [{ message: "Tied framing question" }],
    });
    reviewAs(s.reviewId, "character", CHA, {
      2: [{ message: "Scar is missing", box: [0.5, 0.5, 0.2, 0.2] }],
      4: [{ message: "Glove must be red", box: BOX }],
    });
    reviewAs(s.reviewId, "dialogue", DIA2, { 5: [{ message: "Line 3 has no pane" }] });
    expect(getReview(s.runId, s.reviewId)!.status).toBe("done");
    saw();

    // The shot-grammar and character reviewers debate pane 6; character goes
    // silent, the findings reviewer cannot rule: the arbiter's.
    const thumb = byMsg(s, "Thumb").id;
    const scar = byMsg(s, "Scar").id;
    const line = byMsg(s, "Line 3").id;
    const tied = byMsg(s, "Tied").id;
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    const t = ok("sbr_thread_open", { ledger_ids: [tied], topic: "art", question: "Wider or closer?", invite: ["character"] }, SG);
    ok("sbr_thread_post", { thread_id: t.thread_id, stance: "propose", text: "Pull back.", evidence: "pane 6", proposal: { kind: "art", ledger_ids: [tied], text: "Show both characters full height." } }, SG);
    ended(CHA);
    ended(CHA);
    ok("sbr_thread_rule", { thread_id: t.thread_id, proposal_id: null, reason: "The drawing supports both." }, FR);
    expect(listThreads(s.runId)[0].status).toBe("owner");

    // Triage: a dispute (thumb), a proposal its originator never answers
    // (scar), one whose originator is gone (line), the rest real.
    s.dead.add(DIA2.sessionId);
    const asked = s.host.sent.length;
    triage(s, s.reviewId, FR, (e) => ({ status: [thumb, scar, line].includes(e.ledger_id) ? "resolved-by-evidence" : "open" }));
    // The originators are asked once the triage is done, in one message each;
    // the one that is gone sends its finding to the arbiter then.
    const to = s.host.sent.slice(asked).map((m) => m.session_id);
    for (const id of ["rev-shot_grammar", "rev-character"]) expect(to.filter((x) => x === id)).toHaveLength(1);
    expect(getLedger(s.runId).entries[line].status).toBe("needs-decision");
    ok("sbr_room_post", { channel: thumb, kind: "disagree", proposal: getLedger(s.runId).entries[thumb].pending_resolution!.id, text: "The thumb joint is on the palm side." }, SG);
    ended(SG);
    ended(FR);
    ended(FR);
    ended(CHA);
    ended(CHA);
    ended(CHA);
    for (const id of [thumb, scar, line]) expect(getLedger(s.runId).entries[id].status).toBe("needs-decision");
    // Nothing is painted while cases wait, and the arbiter is at work.
    expect(getRound(s.runId, s.reviewId)).toBe(null);
    const first = arb(s).sessionId;
    expect(s.host.sessions.find((x) => x.id === first)!.input.model).toBe("claude:claude-opus-5");
    saw();

    const kinds = arbitrate(s, (c) => {
      if (c.kind === "thread") return { decision: "choose", proposal_id: "P1" };
      const id = c.findings[0].ledger_id;
      if (id === thumb) return { decision: "open", must_change: "Move the thumb to the palm side." };
      return { decision: id === scar ? "resolved-by-evidence" : "fixed" };
    });
    expect(kinds.sort()).toEqual(["finding", "finding", "finding", "thread"]);
    expect(getLedger(s.runId).entries[scar]).toMatchObject({ status: "resolved-by-evidence", severity: "MAJOR", waiver: null, settled: { kind: "arbiter", by_session: first } });
    expect(channelPosts(s.runId, scar).pop()).toMatchObject({ kind: "decision", author_role: "arbiter", author_session: first });
    expect(listThreads(s.runId)[0]).toMatchObject({ status: "applied", decided_by: "arbiter" });

    // The desk paints what is open, the arbiter's ruling included; two asks
    // on pane 4 contradict each other.
    const round = getRound(s.runId, s.reviewId)!;
    expect(round.status).toBe("working");
    expect(round.tickets.map((x) => x.pane)).toEqual([1, 4]);
    expect(round.tickets[0].asks[0].fix).toBe("Move the thumb to the palm side.");
    paint(s, s.reviewId, (x) => (x.pane === 4 ? x.asks.map((a: any) => a.ledger_id) : null));
    const seen: string[] = [];
    arbitrate(s, (c) => {
      seen.push(c.kind);
      if (c.kind === "conflict") return { decision: "choose", keep: [byMsg(s, "Glove must be blue").id] };
      return { decision: "accept" };
    });
    expect(seen).toEqual(["conflict", "fix_image"]);
    expect(byMsg(s, "Glove must be red")).toMatchObject({ status: "resolved-by-evidence", settled: { kind: "arbiter" } });
    expect(byMsg(s, "Glove must be blue").status).toBe("open");
    // The accepted image is a new revision; the original stays stored. The
    // batch waits for the image the conflict's winner still needs.
    expect(run(s.runId).sb_rev).toBe(2);
    expect(getPanes(s.runId, 1)[1].image).not.toBe(getPanes(s.runId, 2)[1].image);
    const change = listReviews(run(s.runId)).find((r) => r.kind === "change")!;
    expect(change.status).toBe("batching");
    saw();
    expect(getRound(s.runId, s.reviewId)).toMatchObject({ status: "working" });
    expireWindow(s, change.id);
    expect(getReview(s.runId, change.id)!.status).toBe("batching");
    paint(s, s.reviewId);
    expect(arbitrate(s, () => ({ decision: "accept" }))).toEqual(["fix_image"]);
    expect(byMsg(s, "Glove must be blue")).toMatchObject({ status: "fixed", severity: "BLOCKER" });
    // Both images are ONE change and one change review.
    expect(run(s.runId)).toMatchObject({ sb_rev: 3, change_ids: [expect.any(String)] });
    expireWindow(s, change.id);

    // The change review: shot grammar still sees a blocker, so the cap is reached.
    expect(getReview(s.runId, change.id)!.status).toBe("running");
    const again = { 1: [{ message: "Thumb is now missing a joint", severity: "BLOCKER" }] };
    for (const role of ["dialogue", "shot_grammar", "character"]) reviewAs(change.id, role, { sessionId: `c1-${role}` }, role === "shot_grammar" ? again : {});
    let r = run(s.runId);
    expect(r.closing?.reason).toContain("round cap 1");
    expect(r.status).toBe("reviewing");
    saw();
    // What the capped review found is triaged first, by a fresh session.
    expect(listReviews(r).some((x) => x.kind === "final")).toBe(false);
    const FR2 = { sessionId: "fr-2" };
    triage(s, change.id, FR2, () => ({ status: "open" }));
    ended(FR2);
    r = run(s.runId);

    // Its last review starts by itself, on every pane, because the pane
    // changed since round 1. What it finds is reported, not sent round again.
    const last = listReviews(r).find((x) => x.kind === "final")!;
    expect(last).toMatchObject({ status: "running", scope: LABELS.map((_, i) => i) });
    expect(err("sbr_submit_change", { summary: "late", panes: [0] })).toContain("in its last review");
    for (const role of ["dialogue", "shot_grammar", "character"]) reviewAs(last.id, role, { sessionId: `f1-${role}` }, role === "character" ? { 3: [{ message: "Belt buckle flipped" }] } : {});

    r = run(s.runId);
    saw();
    expect(r).toMatchObject({ status: "closed", outcome: "closed_with_open_findings", phase: "close" });
    expect(listReviews(r)).toHaveLength(3);
    expect([...statuses].sort()).toEqual(["closed", "reviewing"]);

    // The report: every unsettled finding with why, the decisions, counts.
    const page = get("/run", `id=${s.runId}`).autonomy;
    expect(page).toMatchObject({ on: true, outcome: "closed_with_open_findings", report: { partial: false, revisions: { storyboard: 3 } } });
    const open = led(s).filter((e) => ["open", "needs-decision"].includes(e.status));
    expect(page.report.unsettled).toBe(open.length);
    const rows = get("/run", `id=${s.runId}&part=report&from=0`).rows;
    expect(rows.map((x: any) => x.id).sort()).toEqual(open.map((e) => e.id).sort());
    expect(rows.find((x: any) => x.message === "Belt buckle flipped")).toMatchObject({ role: "character", pane: 3, label: "S4-04", severity: "MAJOR", why_open: "found in the last review" });
    expect(rows.find((x: any) => x.message.startsWith("Thumb is now")).why_open).toBe("not seen again in the last review, but nobody confirmed it is gone; no fix was made for it in this run");
    const decisions = get("/run", `id=${s.runId}&part=decisions&from=0`).decisions;
    expect(decisions).toHaveLength(page.report.decisions.total);
    expect(decisions[0]).toMatchObject({ n: 1, by_session: first, reason: expect.stringContaining("pane shows it") });
    expect(page.report.models).toMatchObject({ orchestrator: "claude:claude-opus-5", arbiter: "claude:claude-opus-5" });

    // Nobody was asked anything, and no owner did anything.
    expect(getActivity(s.runId).some((l) => /user:/.test(l.text))).toBe(false);
    expect(everySaid(s).flatMap(personWords)).toEqual([]);
    // Nothing starts it again.
    timer();
    for (const id of ["s1", "rev-shot_grammar", first]) ended(id);
    expect(run(s.runId).status).toBe("closed");
    expect(listReviews(run(s.runId))).toHaveLength(3);
  });

  it("closes clear when the final review finds nothing", () => {
    const s = seedAuto();
    for (const role of ["anatomy", "character"]) reviewAs(s.reviewId, role, { sessionId: `r-${role}` });
    const fin = listReviews(run(s.runId)).find((r) => r.kind === "final")!;
    for (const role of ["anatomy", "character"]) reviewAs(fin.id, role, { sessionId: `f-${role}` });
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "clear" });
    expect(get("/run", `id=${s.runId}`).autonomy.report).toMatchObject({ outcome: "clear", unsettled: 0, parts: 0 });
  });

  it("without a fix model, closes at once on the revisions round 1 read: nothing changed, so no second review", () => {
    const s = seedAuto({ fixModel: null });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    triage(s, s.reviewId, FR, () => ({ status: "open" }));
    ended(FR);
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings", closing: { final_review_id: null } });
    expect(listReviews(run(s.runId))).toHaveLength(1);
    expect(get("/run", `id=${s.runId}&part=report&from=0`).rows[0]).toMatchObject({ message: "Six fingers", why_open: "no fix was made for it in this run" });
  });

  it("an entry that came back twice closes the run instead of pausing it", () => {
    const s = seedAuto({ roundCap: 9, fixModel: null });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers", severity: "MINOR" }] });
    const e = led(s)[0];
    const doc = s.host.docs[`ledger/${s.runId}/${e.uid}`] as any;
    doc.regressions = 2;
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    triage(s, s.reviewId, FR, () => ({ status: "open" }));
    ended(FR);
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings" });
    expect(run(s.runId).closing!.reason).toContain("has regressed 2 times");
  });
});

describe("the hard bound on reviews", () => {
  it("sends a run past it to its end, and refuses to create more than two beyond", () => {
    const s = seedAuto({ roundCap: 2, fixModel: null });
    expect(reviewBound(run(s.runId))).toBe(8);
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Six fingers", severity: "MINOR" }] });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" });
    // Changes that keep superseding each other: a loop nothing else stops.
    for (let i = 0; i < 40; i++) {
      const res = JSON.parse(JSON.stringify(ok("sbr_get", { id: s.runId }, { sessionId: "user-1" })));
      if (res.run.status !== "reviewing" || run(s.runId).closing?.final_review_id) break;
      const c = ok("sbr_submit_change", { summary: `change ${i}`, panes: [i % 7], ledger_ids: i % 7 === 1 ? [led(s)[0].id] : [] });
      const rv = getReview(s.runId, c.review.id)!;
      if (rv.status === "batching") expireWindow(s, rv.id);
    }
    // Its one finding is triaged before the last review.
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    ok("sbr_ledger_update", { ledger_id: led(s)[0].id, status: "open", note: "Real." }, FR);
    ended(FR);
    const n = listReviews(run(s.runId)).length;
    expect(n).toBeLessThanOrEqual(reviewBound(run(s.runId)) + 2);
    expect(run(s.runId).closing?.reason).toContain("the most this run may have");
    expect(run(s.runId).closing?.final_review_id).toBeTruthy();
    const r = getRun(s.runId)!;
    r.review_ids = [...r.review_ids, ...Array.from({ length: 12 - n }, () => s.reviewId)];
    putRun(r);
    expect(() => createReview(getRun(s.runId)!, "change", [0], [], Date.now())).toThrow(/the most an autonomous run/);
  });

  it("an owner's decision can always overturn the arbiter's, and the entry is worked again", () => {
    const s = seedAuto({ fixModel: null });
    // A character finding: an anatomy one is never called fixed on its own drawing.
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" }, { 1: [{ message: "Six buttons on the coat" }], 2: [{ message: "Scar on the wrong cheek" }] });
    const [a] = led(s);
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    ok("sbr_ledger_update", { ledger_id: a.id, status: "needs-decision", note: "Both read right." }, FR);
    ended(FR);
    const c = ok("sbr_arbiter_next", {}, arb(s)).case;
    ok("sbr_pane_image", { pane: 1 }, arb(s));
    ok("sbr_arbiter_decide", { case_id: c.case_id, evidence: c.evidence, decision: "fixed", reason: "Five buttons can be counted on the pane." }, arb(s));
    expect(getLedger(s.runId).entries[a.id]).toMatchObject({ status: "fixed", settled: { kind: "arbiter" } });
    expect(post("/room/decide", { id: s.runId, ledger_id: a.id, status: "open", note: "I count six." }).status).toBe(200);
    expect(getLedger(s.runId).entries[a.id]).toMatchObject({ status: "open", ruling: { text: "I count six.", routed: false } });
    expect(channelPosts(s.runId, a.id).pop()).toMatchObject({ kind: "decision", author_role: "owner" });
    expect(arbiterDoc(s.runId).decisions).toBe(1);
  });
});
