// Who may be woken, and when (src/wake.ts, docs/WRITER.md Waking Sessions). On
// 1.8.6 the sessions of a run paused for its owner kept answering each
// other's "still paused" posts: every post woke every earlier poster. Nothing
// is sent while a run is paused or over; while it is live a post wakes only
// who owes a reply. Consent is not touched: only the originator's agree, or
// the owner, resolves a finding.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { getLedger, getLedgerEntry } from "../src/records";
import { channelPosts } from "../src/room";
import { getRun, putRun } from "../src/store";
import { WAKE_LIMITS } from "../src/wake";
import { runHost, setHandlers } from "./fakeHost";
import { get, post } from "./legacySeed";
import { ORC, call, err, ok, recordFix, reviewRole, reviewerSid, seedReviewing } from "./seed";
import { BIG_ID, BIG_ROLES, bigDocs, didOf, sidOf } from "./bigSeed.mjs";

const DIA = reviewerSid("dialogue");
const ANA = reviewerSid("anatomy");
const FR = { sessionId: "fr-1" };
const FR2 = { sessionId: "fr-2" };

const ended = (sid: { sessionId: string }) => dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });

/// Round 1 done: SB-F001 is dialogue's, SB-F002 anatomy's; two findings
/// reviewers are in the run.
function fixture(more = 0) {
  const s = seedReviewing({ roundCap: 9 });
  reviewRole(s.reviewId, "dialogue", {
    findings: Object.fromEntries([[1, { message: "Line 12 has no pane" }], ...Array.from({ length: more }, (_, i) => [i + 2, { message: `Another line ${i} is missing` }])]),
  });
  reviewRole(s.reviewId, "anatomy", { findings: { 0: { message: "Six fingers on the right hand" } } });
  ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
  ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR2);
  const ids = Object.values(getLedger(s.runId).entries);
  const mine = ids.filter((e) => e.role === "dialogue").map((e) => e.id);
  s.host.sent.length = 0;
  return { ...s, ID: mine[0], mine };
}

function pause(runId: string, status: "needs-owner" | "cancelled" | "failed" | "closed" = "needs-owner"): void {
  const r = getRun(runId)!;
  r.status = status;
  r.owner_reason = "3 change reviews have run and a BLOCKER is still open (round cap 3)";
  putRun(r);
}

const note = (channel: string, text: string, extra: Record<string, unknown> = {}) => ({ channel, kind: "note", text, ...extra });

describe("a run that waits for its owner, or is over", () => {
  it("ten sessions posting on the live-shaped paused run produce zero wakes; every post is stored", () => {
    const host = runHost(bigDocs(1) as Record<string, unknown>);
    setHandlers(host.handlers);
    const sids = [...BIG_ROLES.filter((r) => r !== "cold_read").slice(0, 9).map((r) => sidOf(r, 1)), sidOf("findings_reviewer", 0)];
    const channels = [1, 2, 4, 5].map(didOf);
    const before = channels.map((c) => channelPosts(BIG_ID, c).length);
    for (let round = 0; round < 3; round++) {
      for (const sid of sids) {
        for (const c of channels) {
          const r = ok("sbr_room_post", note(c, `No change (${round}); the run is still paused. Does anyone disagree?`, { mentions: ["orchestrator", "findings_reviewer"] }), { sessionId: sid });
          expect(r.woken).toEqual([]);
          // The run has no `autonomous` setting (it is older): autonomous.
          expect(r.next).toContain("paused and nobody is woken");
        }
        ended({ sessionId: sid });
      }
    }
    expect(host.sent).toEqual([]);
    expect(channels.map((c) => channelPosts(BIG_ID, c).length)).toEqual(before.map((n) => n + 30));
  }, 60000);

  for (const status of ["needs-owner", "cancelled", "failed", "closed"] as const) {
    it(`sends nothing while the run is ${status}: not for a proposal, a turn end, a tick or an owner's note`, () => {
      const s = fixture();
      pause(s.runId, status);
      call("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: "The line is in pane 2 now." }, FR);
      call("sbr_ledger_update", { ledger_id: s.ID, status: "resolved-by-evidence", note: "The manuscript drops the line." }, FR);
      call("sbr_thread_open", { ledger_ids: [s.ID], topic: "art", question: "Which pane?", invite: ["dialogue"] }, FR);
      for (const sid of [DIA, ANA, FR, FR2, ORC]) for (let i = 0; i < 3; i++) ended(sid);
      get("/run", `id=${s.runId}`);
      expect(post("/room/post", { id: s.runId, channel: s.ID, text: "I will look at it tonight." }).json.woken).toBe(0);
      expect(s.host.sent).toEqual([]);
      // Nobody's silence was counted, and nothing was resolved or escalated.
      const e = getLedgerEntry(s.runId, s.ID)!;
      expect(e.status).toBe("open");
      expect(e.pending_resolution?.nudges ?? 0).toBe(0);
    });
  }

  it("an owner's decision still works while it is paused, and wakes nobody", () => {
    const s = fixture();
    pause(s.runId);
    expect(post("/room/decide", { id: s.runId, ledger_id: s.ID, status: "fixed", note: "I redrew it." }).status).toBe(200);
    expect(getLedgerEntry(s.runId, s.ID)).toMatchObject({ status: "fixed", settled: { kind: "owner" } });
    expect(s.host.sent).toEqual([]);
  });

  it("a resume sends one summary to each session that owes something, and none to the others", () => {
    const s = fixture(2);
    pause(s.runId);
    for (const id of s.mine) ok("sbr_room_post", { channel: id, kind: "proposal", proposal: { status: "fixed" }, text: `Pane redrawn for ${id}.` }, FR);
    ok("sbr_room_post", note(s.mine[0], "No change here."), ANA);
    expect(s.host.sent).toEqual([]);
    expect(post("/resume", { id: s.runId, note: "Go on" }).json.error).toBeUndefined();
    const dia = s.host.sent.filter((m) => m.session_id === DIA.sessionId);
    expect(dia).toHaveLength(1);
    for (const id of s.mine) expect(dia[0].text).toContain(id);
    expect(dia[0].text).toContain("Silence is not consent");
    expect(s.host.sent.filter((m) => m.session_id === ANA.sessionId)).toEqual([]);
    for (const id of s.mine) expect(getLedgerEntry(s.runId, id)!.pending_resolution).toMatchObject({ notified: true, escalated: null });
    // Its explicit agree is what resolves it.
    const pid = getLedgerEntry(s.runId, s.mine[0])!.pending_resolution!.id;
    ok("sbr_room_post", { channel: s.mine[0], kind: "agree", proposal: pid, text: "Looked: the line is there." }, DIA);
    expect(getLedgerEntry(s.runId, s.mine[0])!.status).toBe("fixed");
  });

  it("a recorded change goes on with the run and wakes who owes something, once", () => {
    const s = fixture();
    pause(s.runId);
    ok("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: "The line is in pane 2 now." }, FR);
    expect(s.host.sent).toEqual([]);
    recordFix({ summary: "Added the line", panes: [1] });
    expect(getRun(s.runId)!.status).toBe("reviewing");
    expect(s.host.sent.filter((m) => m.session_id === DIA.sessionId)).toHaveLength(1);
    expect(s.host.sent.filter((m) => m.session_id === ORC.sessionId)).toHaveLength(1);
  });
});

describe("a live run", () => {
  it("a real proposal reaches its originator, and nobody else", () => {
    const s = fixture();
    ok("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: "The line is in pane 2 now." }, FR);
    expect(s.host.sent.map((m) => m.session_id)).toEqual([DIA.sessionId]);
    expect(s.host.sent[0].text).toContain('kind: "agree"');
  });

  it("a post wakes nobody who owes nothing: not earlier posters, not a session mentioned without a question", () => {
    const s = fixture();
    ok("sbr_room_post", note(s.ID, "The sheet has the line."), ANA);
    ok("sbr_room_post", note(s.ID, "Seen."), FR);
    ok("sbr_room_post", { channel: s.ID, kind: "evidence", text: "Manuscript line 12.", mentions: ["anatomy"] }, FR2);
    ok("sbr_room_post", note("general", "Done for today."), ANA);
    expect(s.host.sent).toEqual([]);
    const r = ok("sbr_room_post", note(s.ID, "Anatomy: is the hand in pane 1 yours?", { mentions: ["anatomy"] }), FR);
    expect(r.woken).toEqual(["anatomy"]);
    expect(s.host.sent.map((m) => m.session_id)).toEqual([ANA.sessionId]);
  });

  it("two sessions cannot ping-pong: proposals and disagreements on the same evidence end with the owner", () => {
    const s = fixture();
    let turns = 0;
    for (; turns < 100; turns++) {
      const e = getLedgerEntry(s.runId, s.ID)!;
      if (e.status !== "open") break;
      // Each time worded so differently that it is no repeat.
      const words = Array.from({ length: 9 }, (_, i) => `w${turns}x${i}`).join(" ");
      const p = call("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: `${words} fixed` }, FR);
      if (p.error) break;
      ended(FR);
      const pid = getLedgerEntry(s.runId, s.ID)!.pending_resolution!.id;
      call("sbr_room_post", { channel: s.ID, kind: "disagree", proposal: pid, text: `${words} still missing` }, DIA);
      ended(DIA);
    }
    expect(turns).toBeLessThanOrEqual(WAKE_LIMITS.perChannel + 1);
    const e = getLedgerEntry(s.runId, s.ID)!;
    expect(e.status).toBe("needs-decision");
    expect(e.settled ?? null).toBeNull();
    const at = s.host.sent.length;
    expect(at).toBeLessThanOrEqual(6 * WAKE_LIMITS.perChannel);
    // It is the owner's now: posts on it, questions included, wake nobody.
    for (let i = 0; i < 10; i++) {
      for (const sid of [FR, DIA, ANA]) {
        ok("sbr_room_post", note(s.ID, `Question ${i}: what now?`, { mentions: ["dialogue", "findings_reviewer", "orchestrator"] }), sid);
        ended(sid);
      }
    }
    expect(s.host.sent.filter((m) => m.text.includes(s.ID)).length).toBeLessThanOrEqual(at);
  });

  it("two sessions that only ask each other are capped per channel", () => {
    const s = fixture();
    for (let i = 0; i < 40; i++) {
      const salt = Array.from({ length: 8 }, (_, k) => `q${i}k${k}`).join(" ");
      ok("sbr_room_post", note(s.ID, `${salt} what do you think?`, { mentions: ["anatomy"] }), FR);
      ended(ANA);
      ok("sbr_room_post", note(s.ID, `${salt} and you?`, { mentions: ["findings_reviewer"] }), ANA);
      ended(FR);
      ended(FR2);
    }
    const about = s.host.sent.filter((m) => m.text.includes(`room channel ${s.ID}`));
    expect(about.length).toBeLessThanOrEqual(2 * WAKE_LIMITS.perChannel);
  });

  it("a post that repeats its author's last one on unchanged evidence wakes nobody", () => {
    const s = fixture();
    ok("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: "The line is in pane 2 now." }, FR);
    ended(DIA); // nudged once
    ended(ORC);
    s.host.sent.length = 0;
    ok("sbr_room_post", { channel: s.ID, kind: "evidence", text: "Pane 2, second balloon." }, ANA);
    const first = s.host.sent.length;
    ok("sbr_room_post", { channel: s.ID, kind: "evidence", text: "No change: pane 2, second balloon." }, ANA);
    ok("sbr_room_post", { channel: s.ID, kind: "evidence", text: "Still pane 2." }, ANA);
    expect(s.host.sent.length).toBe(first);
    // The same proposal again is the one that is pending: no new PR, no wake.
    const pid = getLedgerEntry(s.runId, s.ID)!.pending_resolution!.id;
    const again = ok("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: "It is in pane 2." }, FR2);
    expect(again).toMatchObject({ post: null, already_pending: pid });
    expect(getLedgerEntry(s.runId, s.ID)!.pending_resolution!.id).toBe(pid);
    expect(s.host.sent.length).toBe(first);
  });

  it("the same proposal after a disagreement, for the same reason on the same evidence, is refused", () => {
    const s = fixture();
    const text = "The line is in pane 2 now, second balloon.";
    ok("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text }, FR);
    const pid = getLedgerEntry(s.runId, s.ID)!.pending_resolution!.id;
    ok("sbr_room_post", { channel: s.ID, kind: "disagree", proposal: pid, text: "That balloon is Ilo's line, not Mara's." }, DIA);
    expect(err("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text }, FR)).toContain("Meet that counterargument");
    expect(getLedgerEntry(s.runId, s.ID)!.pending_resolution).toMatchObject({ id: pid, disputed: true });
  });

  it("many proposals to one originator arrive as one message, then one summary, and each still needs its agree", () => {
    const s = fixture(3);
    for (const id of s.mine) ok("sbr_ledger_update", { ledger_id: id, status: "resolved-by-evidence", note: `The manuscript drops the line of ${id}.` }, FR);
    const to = () => s.host.sent.filter((m) => m.session_id === DIA.sessionId);
    expect(to()).toHaveLength(1);
    const pid = (id: string) => getLedgerEntry(s.runId, id)!.pending_resolution!.id;
    ok("sbr_room_post", { channel: s.mine[0], kind: "agree", proposal: pid(s.mine[0]), text: "Yes: it is gone." }, DIA);
    ended(DIA);
    expect(to()).toHaveLength(2);
    for (const id of s.mine.slice(1)) expect(to()[1].text).toContain(id);
    expect(s.mine.slice(1).map((id) => getLedgerEntry(s.runId, id)!.status)).toEqual(["open", "open", "open"]);
    // Silent from now on: one more nudge, then the owner. Never resolved.
    ended(DIA);
    ended(DIA);
    ended(DIA);
    for (const id of s.mine.slice(1)) expect(getLedgerEntry(s.runId, id)).toMatchObject({ status: "needs-decision", settled: null });
    expect(to()).toHaveLength(3);
  });

  it("only the originator can agree, however the proposal came about", () => {
    const s = fixture();
    pause(s.runId);
    ok("sbr_room_post", { channel: s.ID, kind: "proposal", proposal: { status: "fixed" }, text: "In pane 2." }, FR);
    const pid = getLedgerEntry(s.runId, s.ID)!.pending_resolution!.id;
    for (const sid of [FR, FR2, ANA]) expect(err("sbr_room_post", { channel: s.ID, kind: "agree", proposal: pid, text: "agreed" }, sid)).toContain("only the session that filed");
    expect(getLedgerEntry(s.runId, s.ID)!.status).toBe("open");
  });
});
