// The run chat room and the originating-reviewer agreement (src/room.ts,
// docs/WRITER.md Run Chat Room / Originating-Reviewer Agreement). The example
// finding is SB-F010: the character reviewer's MAJOR on pane 9 of a 12-pane
// fixture run. Only its originating session's explicit agree, or the owner,
// resolves it; nobody else, and never silence.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { channelPosts, roomBusy } from "../src/room";
import { closingReasons } from "../src/rules";
import { getThread } from "../src/threads";
import { deleteSessionIndex, getLedger, getPanes, listChanges, putLedger, putPanes, putRun, putSessionIndex } from "../src/store";
import { runHost, setHandlers } from "./fakeHost";
import { ORC, USER, clearSweep, err, expireBatchWindow, ok, recordFix, reviewRole, reviewerSid, reviews, run } from "./seed";

const LABELS = Array.from({ length: 12 }, (_, i) => `S4-${String(i + 1).padStart(2, "0")}`);
const CH = reviewerSid("character");
const FRAMING = reviewerSid("framing");
const FR = { sessionId: "fr-1" };
const ENV = { sessionId: "env-1" };
const ID = "SB-F010";
const MESSAGE = "Mara's jacket is red here but blue in every other pane";

/// A header-only PNG (imageSize reads the IHDR), salted per pane.
function png(salt: string): string {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(100, 16);
  b.writeUInt32BE(80, 20);
  return Buffer.concat([b, Buffer.from(salt)]).toString("base64");
}

function page(path: string, query = ""): any {
  return JSON.parse(JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query })).payload.body);
}

function post(path: string, body: any): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), user: { id: "u1" } }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

function ended(sid: { sessionId: string }): void {
  dispatch("session.agent.ended", { session_id: sid.sessionId, outcome: "completed" });
}

/// Round 1 of a 12-pane review run: the character reviewer files SB-F010 on
/// pane 9 (with a box, so the fix desk can take it), the framing reviewer
/// SB-F011 on pane 2 (it keeps the ledger unsettled), the findings reviewer
/// is briefed.
function fixture(opts: { fixModel?: boolean } = {}) {
  const files: Record<string, string> = { "manuscript/ch4.md": Buffer.from("MARA: Seal it.").toString("base64") };
  for (const l of LABELS) files[`boards/ch4/${l}.png`] = png(l);
  const host = runHost({}, files);
  const base = host.handlers.peckboard_list_models;
  host.handlers.peckboard_list_models = () => {
    const out: any = base({});
    return { models: [...out.models, { id: "codex:gpt-5-codex", display_name: "Codex", provider: "codex", account_id: null, thinking: true, tier: 3 }] };
  };
  setHandlers(host.handlers);
  const settings: any = { roles: ["character", "framing"], batchWindowSec: 60, roundCap: 5, autonomous: false };
  if (opts.fixModel) settings.fix_model = "codex:gpt-5-codex";
  const runId = ok(
    "sbr_start",
    { folder_id: "f1", title: "Ch4", manuscript: "manuscript/ch4.md", storyboard_source: "boards/ch4", settings },
    USER,
  ).run.id as string;
  ok("sbr_set_panes", { panes: LABELS.map((label) => ({ label, image: `boards/ch4/${label}.png` })) });
  // Nine entries came before (the example finding is SB-F010).
  const ledger = getLedger(runId);
  ledger.next = 10;
  putLedger(ledger);
  const reviewId = ok("sbr_phase", { phase: "review" }).review.id as string;
  const brief = ok("sbr_brief", { review_id: reviewId, role: "character" }, CH);
  for (const pane of brief.review.scope as number[]) {
    ok("sbr_pane_start", { pane }, CH);
    if (pane === 9) {
      const r = ok("sbr_finding", { pane, severity: "MAJOR", message: MESSAGE, box: [0.2, 0.2, 0.3, 0.3], fix: "jacket blue" }, CH);
      if (r.sweep) clearSweep(reviewId, r.sweep, CH);
    }
    ok("sbr_pane_done", { pane, result: pane === 9 ? "finding" : "clear" }, CH);
  }
  ok("sbr_report", { review_id: reviewId, data: { headline: "character done" } }, CH);
  reviewRole(reviewId, "framing", { findings: { 2: { message: "Camera jumps the line between 2 and 3" } } });
  ok("sbr_brief", { review_id: reviewId, role: "findings_reviewer" }, FR);
  return { host, runId, reviewId };
}

function entry(runId: string) {
  return getLedger(runId).entries[ID];
}

function sentTo(host: ReturnType<typeof runHost>, sid: { sessionId: string }): string[] {
  return host.sent.filter((m) => m.session_id === sid.sessionId).map((m) => m.text);
}

/// The findings reviewer proposes resolved-by-evidence; returns the PR id.
function frProposes(s: ReturnType<typeof fixture>): string {
  const r = ok("sbr_ledger_update", { run_id: s.runId, ledger_id: ID, status: "resolved-by-evidence", note: "The jacket is blue in pane 9: the red is the warning light" }, FR);
  return r.entry.pending_resolution.id as string;
}

/// A change review of pane 9 whose character reviewer is briefed (round 2);
/// framing is left unreviewed so the review keeps running.
function changeReview(s: ReturnType<typeof fixture>): { changeId: string; sid: { sessionId: string }; brief: any } {
  const change = recordFix({ summary: "Recoloured the jacket", panes: [9] });
  expireBatchWindow(s.runId, change.review.id);
  page("/state");
  const sid = reviewerSid("character", 2);
  const brief = ok("sbr_brief", { review_id: change.review.id, role: "character" }, sid);
  return { changeId: change.review.id as string, sid, brief };
}

describe("the originator records and the room channel", () => {
  it("SB-F010 records its originator (role, session, review) at creation, and has its own channel", () => {
    const s = fixture();
    expect(entry(s.runId)).toMatchObject({
      id: ID,
      role: "character",
      pane: 9,
      status: "open",
      originator: { role: "character", session_id: CH.sessionId, review_id: s.reviewId },
      pending_resolution: null,
    });
    const list = ok("sbr_room_read", {}, CH);
    expect(list.channels.map((c: any) => c.channel)).toEqual(expect.arrayContaining(["general", ID, "SB-F011"]));
  });
});

describe("failure: nothing but the originator's agree (or the owner) resolves", () => {
  it("findings reviewer resolved-by-evidence → SB-F010 stays open with a pending resolution; the originator is messaged", () => {
    const s = fixture();
    const pid = frProposes(s);
    const e = entry(s.runId);
    expect(e.status).toBe("open");
    expect(e.pending_resolution).toMatchObject({
      id: pid,
      status: "resolved-by-evidence",
      proposer: { role: "findings_reviewer", session_id: FR.sessionId },
      notified: true,
      evidence: { sb_rev: 1, env_rev: 0, pane_sha: getPanes(s.runId, 1)[9].image },
    });
    const msg = sentTo(s.host, CH).pop()!;
    expect(msg).toContain(pid);
    expect(msg).toContain("the red is the warning light");
    expect(msg).toContain('kind: "agree"');
    expect(msg).toContain("silence is not consent");
    const posts = channelPosts(s.runId, ID);
    expect(posts.pop()).toMatchObject({ kind: "proposal", proposal_id: pid, proposed_status: "resolved-by-evidence", author_role: "findings_reviewer" });
  });

  it("the orchestrator's agree, proposal, disagree, counter and ledger update are refused", () => {
    const s = fixture();
    const pid = frProposes(s);
    for (const kind of ["agree", "disagree", "evidence", "counter"]) {
      expect(err("sbr_room_post", { channel: ID, kind, proposal: pid, text: "It is clearly fixed, trust me on this one." }, ORC)).toContain("orchestrator mediates");
    }
    expect(err("sbr_room_post", { channel: ID, kind: "proposal", proposal: { status: "fixed" }, text: "resolve it" }, ORC)).toContain("orchestrator mediates");
    expect(err("sbr_ledger_update", { ledger_id: ID, status: "fixed", note: "x" }, ORC)).toContain("does not decide");
    expect(entry(s.runId).status).toBe("open");
  });

  it("a non-originator's agree is refused (findings reviewer, another reviewer)", () => {
    const s = fixture();
    const pid = frProposes(s);
    for (const sid of [FR, FRAMING]) {
      expect(err("sbr_room_post", { channel: ID, kind: "agree", proposal: pid, text: "agreed" }, sid)).toContain("only the session that filed SB-F010");
    }
    expect(err("sbr_room_post", { channel: ID, kind: "agree", proposal: "PR-99", text: "agreed" }, CH)).toContain(`proposal: "${pid}"`);
    expect(entry(s.runId).status).toBe("open");
  });

  it("disagree without a counterargument is refused; with one the proposal stays pending, disputed", () => {
    const s = fixture();
    const pid = frProposes(s);
    expect(err("sbr_room_post", { channel: ID, kind: "disagree", proposal: pid, text: "" }, CH)).toContain("text");
    expect(err("sbr_room_post", { channel: ID, kind: "disagree", proposal: pid, text: "no" }, CH)).toContain("counterargument");
    const r = ok("sbr_room_post", { channel: ID, kind: "disagree", proposal: pid, text: "The warning light is off in pane 9; the jacket itself is red." }, CH);
    expect(r.disputed).toBe(true);
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: { id: pid, disputed: true } });
    // The proposer hears of it.
    expect(sentTo(s.host, FR).pop()).toContain("disagree");
  });

  it("silence never counts: turn ends without an answer nudge, then escalate to needs-decision — still unresolved", () => {
    const s = fixture();
    const pid = frProposes(s);
    ended(CH);
    expect(sentTo(s.host, CH).pop()).toContain("still needs YOUR answer");
    expect(entry(s.runId).status).toBe("open");
    ended(CH);
    const e = entry(s.runId);
    expect(e.status).toBe("needs-decision");
    expect(e.pending_resolution).toMatchObject({ id: pid, escalated: expect.stringContaining("without agreeing") });
    expect(channelPosts(s.runId, ID).pop()!.text).toContain("goes to the owner");
    // The originator can still agree; needs-decision leaves only that way or by the owner.
    ok("sbr_room_post", { channel: ID, kind: "agree", proposal: pid, text: "Looked again: it is the warning light." }, CH);
    expect(entry(s.runId).status).toBe("resolved-by-evidence");
  });

  it("an originator session that was deleted or cannot be resumed → needs-decision at once, never resolved", () => {
    const s = fixture();
    const send = s.host.handlers.peckboard_orchestrate_send;
    s.host.handlers.peckboard_orchestrate_send = (input: any) => {
      if (input.session_id === CH.sessionId) throw new Error("session not found");
      return send(input);
    };
    frProposes(s);
    expect(entry(s.runId)).toMatchObject({ status: "needs-decision", pending_resolution: { escalated: "the originating session cannot be reached" } });
  });

  it("an originator whose session index is gone (ended for good) → needs-decision", () => {
    const s = fixture();
    deleteSessionIndex(CH.sessionId);
    frProposes(s);
    expect(entry(s.runId).status).toBe("needs-decision");
  });

  it("a change review that no longer finds SB-F010 only proposes fixed", () => {
    const s = fixture();
    const { changeId, sid } = changeReview(s);
    for (const pane of reviews(s.runId).find((r) => r.id === changeId)!.scope) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: changeId, data: { headline: "clear" } }, sid);
    reviewRole(changeId, "framing", { round: 2 });
    expect(reviews(s.runId).find((r) => r.id === changeId)!.status).toBe("done");
    expect(entry(s.runId)).toMatchObject({
      status: "open",
      pending_resolution: { status: "fixed", proposer: { role: "change_review" } },
    });
    expect(sentTo(s.host, CH).pop()).toContain("proposes to set it fixed");
  });

  it("a thread decision applied resolves nothing: SB-F010 stays open", () => {
    const s = fixture();
    const t = ok("sbr_thread_open", { ledger_ids: [ID], topic: "art", question: "Which blue for the jacket?", invite: ["character"] }, FRAMING);
    ok("sbr_thread_post", { thread_id: t.thread_id, stance: "propose", text: "Navy", evidence: "sheet", proposal: { kind: "art", ledger_ids: [ID], text: "navy jacket" } }, FRAMING);
    ok("sbr_thread_post", { thread_id: t.thread_id, stance: "agree", text: "Navy", evidence: "sheet", proposal_id: "P1" }, CH);
    expect(getThread(s.runId, t.thread_id)!.status).toBe("applied");
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: null });
    expect(channelPosts(s.runId, ID).some((p) => p.text.includes("decides the CHANGE, not the finding"))).toBe(true);
  });

  it("the run cannot close (no final review starts) while SB-F010 is pending", () => {
    const s = fixture();
    frProposes(s);
    ok("sbr_ledger_update", { run_id: s.runId, ledger_id: "SB-F011", status: "needs-decision", note: "owner call" }, FR);
    post("/room/decide", { id: s.runId, ledger_id: "SB-F011", status: "fixed", note: "I redrew it" });
    page("/state");
    expect(reviews(s.runId).some((r) => r.kind === "final")).toBe(false);
    const reasons = closingReasons({ kind: "final", status: "done" }, [], Object.values(getLedger(s.runId).entries));
    expect(reasons.join(" ")).toContain("for the originating reviewer's agreement");
    expect(reasons.join(" ")).toContain(`${ID} open (PR-1 pending)`);
  });

  it("the cold reader can neither read nor post in the room", () => {
    const s = fixture();
    const cold = { sessionId: "cold-1" };
    putSessionIndex(cold.sessionId, { run_id: s.runId, review_id: s.reviewId, role: "cold_read" });
    expect(err("sbr_room_read", {}, cold)).toContain("cold reader never");
    expect(err("sbr_room_post", { channel: "general", kind: "note", text: "hello" }, cold)).toContain("cold reader never");
    expect(page("/run", `id=${s.runId}`).room.members.map((m: any) => m.role)).not.toContain("cold_read");
  });

  it("a reviewer mid-review sees no room content for its panes before its first report; then it does, with the stored rationale", () => {
    const s = fixture();
    const pid = frProposes(s);
    ok("sbr_room_post", { channel: ID, kind: "agree", proposal: pid, text: "Yes: the red is the warning light, not the jacket." }, CH);
    const { changeId, sid, brief } = changeReview(s);
    expect(brief.settled_rationales).toEqual([]);
    expect(err("sbr_room_read", { channel: ID }, sid)).toContain("after your first sbr_report");
    expect(err("sbr_room_read", { channel: "general" }, sid)).toContain("after your first sbr_report");
    expect(ok("sbr_room_read", {}, sid).channels.map((c: any) => c.channel)).not.toContain(ID);
    expect(err("sbr_room_post", { channel: ID, kind: "note", text: "x" }, sid)).toContain("after your first sbr_report");
    for (const pane of brief.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: changeId, data: { headline: "clear" } }, sid);
    // The talk of the last round is gone (1.23.0); what was decided is not.
    expect(ok("sbr_room_read", { channel: ID }, sid).posts).toEqual([]);
    const later = ok("sbr_brief", { review_id: changeId, role: "character" }, sid);
    expect(later.settled_rationales).toEqual([
      expect.objectContaining({ ledger_id: ID, status: "resolved-by-evidence", rationale: "Yes: the red is the warning light, not the jacket." }),
    ]);
  });

  it("re-raising SB-F010 on unchanged evidence is refused until a counter to the stored rationale", () => {
    const s = fixture();
    const pid = frProposes(s);
    ok("sbr_room_post", { channel: ID, kind: "agree", proposal: pid, text: "Yes: the red is the warning light." }, CH);
    const { changeId, sid, brief } = changeReview(s);
    for (const pane of brief.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: changeId, data: { headline: "clear" } }, sid);
    const again = { pane: 9, severity: "MAJOR", message: MESSAGE };
    expect(err("sbr_finding", again, sid)).toContain('kind: "counter"');
    expect(err("sbr_room_post", { channel: ID, kind: "counter", text: "short" }, sid)).toContain("counter needs");
    ok("sbr_room_post", { channel: ID, kind: "counter", text: "The warning light is off in this pane; the jacket itself is red." }, sid);
    const r = ok("sbr_finding", again, sid);
    expect(r.finding.ledger_id).toBe(ID);
    if (r.sweep) clearSweep(changeId, r.sweep, sid);
    expect(entry(s.runId)).toMatchObject({ status: "open", regressions: 1 });
  });

  it("an environment builder commit that does not contain the decided patch is refused as the thread's change", () => {
    const s = fixture();
    ok(
      "sbr_env_upsert",
      {
        run_id: s.runId,
        rooms: [{ id: "R1", name: "Airlock", x: 0, y: 0, w: 6, h: 4 }],
        characters: [{ id: "mara", name: "Mara" }],
        items: [{ id: "CT-1", name: "Crate", room: "R1", x: 1, y: 1, w: 0.5, d: 0.5, h: 0.5 }],
      },
      ENV,
    );
    ok("sbr_env_commit", { run_id: s.runId }, ENV);
    const t = ok("sbr_thread_open", { ledger_ids: [ID], topic: "object", question: "Where is the crate in pane 9?", invite: ["environment_builder"] }, CH);
    ok("sbr_thread_post", { thread_id: t.thread_id, stance: "propose", text: "Move it", evidence: "pane 9", proposal: { kind: "object", item: "CT-1", x: 3, y: 2.5 } }, CH);
    ok("sbr_thread_post", { thread_id: t.thread_id, stance: "agree", text: "Yes", evidence: "pane 9", proposal_id: "P1" }, ENV);
    expect(getThread(s.runId, t.thread_id)!.status).toBe("decided");
    const before = listChanges(run(s.runId)).length;
    ok("sbr_env_upsert", { run_id: s.runId, items: [{ id: "CT-1", x: 5 }] }, ENV);
    const wrong = ok("sbr_env_commit", { run_id: s.runId, summary: "issue thread" }, ENV);
    expect(wrong.threads_applied[0]).toMatchObject({ thread_id: t.thread_id, change_id: null, refused: expect.stringContaining("items") });
    expect(listChanges(run(s.runId)).length).toBe(before);
    expect(getThread(s.runId, t.thread_id)!.status).toBe("decided");
    expect(channelPosts(s.runId, ID).some((p) => p.text.includes("NOT recorded"))).toBe(true);
    ok("sbr_env_upsert", { run_id: s.runId, items: [{ id: "CT-1", x: 3, y: 2.5 }] }, ENV);
    const right = ok("sbr_env_commit", { run_id: s.runId }, ENV);
    expect(right.threads_applied[0].change_id).toBeTruthy();
    expect(getThread(s.runId, t.thread_id)!.status).toBe("applied");
    expect(entry(s.runId).status).toBe("open");
  });

  it("fix desk: a session's accept is refused; the owner's accept resolves SB-F010 on the owner's authority", () => {
    const s = fixture({ fixModel: true });
    const tickets = ok("sbr_fix_desk_start", { run_id: s.runId }).tickets;
    const ticket = tickets.find((t: any) => t.pane === 9);
    expect(ticket).toBeTruthy();
    const desk = { sessionId: s.host.sessions[s.host.sessions.length - 1].id };
    const path = `.storyboards/${s.runId}/fixes/${ticket.id}.jpg`;
    s.host.files[path] = png("fixed-9");
    ok("sbr_fix_proposed", { ticket_id: ticket.id, path }, desk);
    for (const sid of [ORC, CH, FR, desk]) expect(err("sbr_fix_accept", { ticket_id: ticket.id }, sid)).toMatch(/cannot accept a fix/);
    expect(entry(s.runId).status).toBe("open");
    expect(post("/fix/accept", { id: s.runId, ticket_id: ticket.id }).status).toBe(200);
    expect(entry(s.runId)).toMatchObject({ status: "fixed", settled: { kind: "owner" } });
    expect(channelPosts(s.runId, ID).pop()).toMatchObject({ kind: "decision", author_role: "owner" });
  });
});

describe("valid: agreement, the owner, mediation, rationale memory, unread", () => {
  it("the originator agrees → resolved, with the rationale and evidence stored; nobody is woken for it", () => {
    const s = fixture();
    const pid = frProposes(s);
    const sent = s.host.sent.length;
    const r = ok("sbr_room_post", { channel: ID, kind: "agree", proposal: pid, text: "Agreed: the red is the warning light." }, CH);
    expect(r.applied).toBe(true);
    expect(r.woken).toEqual([]);
    expect(entry(s.runId)).toMatchObject({
      status: "resolved-by-evidence",
      pending_resolution: null,
      settled: { kind: "agree", by_role: "character", by_session: CH.sessionId, rationale: "Agreed: the red is the warning light.", evidence: { pane_sha: getPanes(s.runId, 1)[9].image } },
    });
    expect(s.host.sent.length).toBe(sent);
    expect(channelPosts(s.runId, ID).pop()).toMatchObject({ kind: "agree", proposal_id: pid, author_session: CH.sessionId });
  });

  it("the owner decides directly, without the originator → resolved and recorded on the channel", () => {
    const s = fixture();
    const pid = frProposes(s);
    expect(post("/room/decide", { id: s.runId, ledger_id: ID, status: "fixed" }).status).toBe(400);
    const d = post("/room/decide", { id: s.runId, ledger_id: ID, status: "fixed", note: "I repainted the jacket myself" });
    expect(d.status).toBe(200);
    expect(entry(s.runId)).toMatchObject({ status: "fixed", pending_resolution: null, settled: { kind: "owner", rationale: "I repainted the jacket myself" } });
    const last = channelPosts(s.runId, ID).pop()!;
    expect(last).toMatchObject({ kind: "decision", author_role: "owner", proposal_id: pid, proposed_status: "fixed" });
    // Settled: nobody owes anything, so nobody is woken.
    expect(sentTo(s.host, CH).some((m) => m.includes("the owner decided"))).toBe(false);
  });

  it("the orchestrator's mediation note is posted and wakes who it mentions", () => {
    const s = fixture();
    const before = sentTo(s.host, CH).length;
    const r = ok("sbr_room_post", { channel: ID, kind: "note", text: "Character: can you say which pane the jacket colour is set in?", mentions: ["character"] }, ORC);
    expect(r.post).toBe(1);
    expect(sentTo(s.host, CH).length).toBe(before + 1);
    expect(sentTo(s.host, CH).pop()).toContain("sbr_room_read");
    expect(channelPosts(s.runId, ID)[0]).toMatchObject({ kind: "note", author_role: "orchestrator", mentions: ["character"] });
    expect(err("sbr_room_post", { channel: ID, kind: "note", text: "x", mentions: ["nobody"] }, ORC)).toContain("not a member");
  });

  it("re-raising on changed evidence (a new pane image) is a fresh look and allowed", () => {
    const s = fixture();
    const pid = frProposes(s);
    ok("sbr_room_post", { channel: ID, kind: "agree", proposal: pid, text: "Agreed: warning light." }, CH);
    // A new storyboard revision with a new image on pane 9.
    const panes = getPanes(s.runId, 1).map((p) => (p.index === 9 ? { ...p, image: "new-pane-9-sha" } : p));
    putPanes(s.runId, 2, panes);
    const r0 = run(s.runId);
    r0.sb_rev = 2;
    putRun(r0);
    const { changeId, sid, brief } = changeReview(s);
    for (const pane of brief.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      if (pane === 9) {
        const f = ok("sbr_finding", { pane, severity: "MAJOR", message: MESSAGE }, sid);
        expect(f.finding.ledger_id).toBe(ID);
        if (f.sweep) clearSweep(changeId, f.sweep, sid);
      }
      ok("sbr_pane_done", { pane, result: pane === 9 ? "finding" : "clear" }, sid);
    }
    expect(entry(s.runId)).toMatchObject({ status: "open", regressions: 1 });
  });

  it("notifications and unread counts update for members and the owner", () => {
    const s = fixture();
    frProposes(s);
    let room = page("/run", `id=${s.runId}`).room;
    const ch = room.channels.find((c: any) => c.id === ID);
    expect(ch.unread).toBe(1);
    expect(ch.header).toMatchObject({ ledger_id: ID, role: "character", pane: 9, severity: "MAJOR", status: "open", originator: { role: "character" }, pending_resolution: { id: "PR-1" } });
    expect(room.pending).toBe(1);
    const unread = () => ok("sbr_room_read", {}, CH).channels.find((c: any) => c.channel === ID).unread;
    expect(unread()).toBe(1);
    // The originator reads it: its unread is 0, the owner's is not.
    ok("sbr_room_read", { channel: ID }, CH);
    room = page("/run", `id=${s.runId}`).room;
    expect(unread()).toBe(0);
    expect(room.unread).toBe(1);
    // The owner posts a note (wakes the originator) and reads the channel.
    const before = sentTo(s.host, CH).length;
    expect(post("/room/post", { id: s.runId, channel: ID, text: "Please check pane 9 against the sheet." }).json.woken).toBeGreaterThan(0);
    expect(sentTo(s.host, CH).length).toBe(before + 1);
    expect(post("/room/read", { id: s.runId, channel: ID }).status).toBe(200);
    room = page("/run", `id=${s.runId}`).room;
    expect(room.channels.find((c: any) => c.id === ID).unread).toBe(0);
    expect(unread()).toBeGreaterThan(0);
    const got = page("/room", `id=${s.runId}&channel=${ID}`);
    expect(got.posts.map((p: any) => p.kind)).toEqual(["proposal", "note"]);
    expect(got.posts[0].fingerprint).toMatchObject({ sb_rev: 1, env_rev: 0 });
  });
});

const COUNTER = "The warning light is off in pane 9; the jacket itself is red.";

function dispute(pid: string): any {
  return ok("sbr_room_post", { channel: ID, kind: "disagree", proposal: pid, text: COUNTER }, CH);
}

describe("a disputed proposal escalates, never resolves on its own", () => {
  it("disputed, then 2 silent turn ends of the proposer and originator → needs-decision, not resolved", () => {
    const s = fixture();
    const pid = frProposes(s);
    dispute(pid);
    expect(roomBusy(run(s.runId))).toBe(true);
    // The turn the disagree was posted in is not a silent one.
    ended(CH);
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: { id: pid, disputed: true, escalated: null } });
    ended(FR);
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: { dispute_ends: 1, escalated: null } });
    expect(roomBusy(run(s.runId))).toBe(true);
    // Another session's turn end does not count.
    ended(FRAMING);
    expect(entry(s.runId).status).toBe("open");
    ended(CH);
    const e = entry(s.runId);
    expect(e.status).toBe("needs-decision");
    expect(e.pending_resolution).toMatchObject({ id: pid, disputed: true, escalated: `${pid} disputed: ${COUNTER}` });
    expect(e.settled ?? null).toBeNull();
    expect(roomBusy(run(s.runId))).toBe(false);
    expect(channelPosts(s.runId, ID).pop()!.text).toContain(`${pid} disputed`);
  });

  it("the proposer is told how to answer the dispute", () => {
    const s = fixture();
    const pid = frProposes(s);
    dispute(pid);
    const msgs = sentTo(s.host, FR);
    expect(msgs.filter((m) => m.includes("disagree")).length).toBe(1);
    expect(msgs.pop()).toContain("withdraw: true");
  });

  it("disputed, then a new proposal resets the count and asks the originator again", () => {
    const s = fixture();
    const pid = frProposes(s);
    dispute(pid);
    ended(CH);
    ended(FR);
    expect(entry(s.runId).pending_resolution?.dispute_ends).toBe(1);
    const before = sentTo(s.host, CH).length;
    const r = ok("sbr_room_post", { channel: ID, kind: "proposal", proposal: { status: "fixed" }, text: "Pane 9 was redrawn with a blue jacket; see the new image" }, FR);
    const next = r.pending_resolution.id as string;
    expect(next).not.toBe(pid);
    const e = entry(s.runId);
    expect(e.status).toBe("open");
    expect(e.pending_resolution).toMatchObject({ id: next, status: "fixed", disputed: false, escalated: null, notified: true });
    expect(e.pending_resolution?.dispute_ends ?? 0).toBe(0);
    const asked = sentTo(s.host, CH).slice(before);
    expect(asked.some((m) => m.includes(next) && m.includes("proposes to set it fixed"))).toBe(true);
    // The proposer's turn end no longer counts toward a dispute.
    ended(FR);
    ended(FR);
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: { id: next, escalated: null } });
  });

  it("disputed, then withdrawn → the entry stays open with no pending proposal", () => {
    const s = fixture();
    const pid = frProposes(s);
    dispute(pid);
    ok("sbr_room_post", { channel: ID, kind: "proposal", proposal: { withdraw: true }, text: "Fair: the jacket is red." }, FR);
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: null });
    for (let i = 0; i < 3; i++) {
      ended(CH);
      ended(FR);
    }
    expect(entry(s.runId)).toMatchObject({ status: "open", pending_resolution: null });
    expect(roomBusy(run(s.runId))).toBe(false);
  });

  it("a disputed change-review proposal (the plugin's) escalates at once", () => {
    const s = fixture();
    const { changeId, sid } = changeReview(s);
    for (const pane of reviews(s.runId).find((r) => r.id === changeId)!.scope) {
      ok("sbr_pane_start", { pane }, sid);
      ok("sbr_pane_done", { pane, result: "clear" }, sid);
    }
    ok("sbr_report", { review_id: changeId, data: { headline: "clear" } }, sid);
    reviewRole(changeId, "framing", { round: 2 });
    const p = entry(s.runId).pending_resolution!;
    expect(p).toMatchObject({ status: "fixed", proposer: { role: "change_review", session_id: null } });
    const r = dispute(p.id);
    expect(r).toMatchObject({ disputed: true, status: "needs-decision", escalated: `${p.id} disputed: ${COUNTER}` });
    expect(entry(s.runId)).toMatchObject({ status: "needs-decision", pending_resolution: { id: p.id, escalated: `${p.id} disputed: ${COUNTER}` } });
  });

  it("a disputed proposal whose proposer session was deleted escalates at once", () => {
    const s = fixture();
    const pid = frProposes(s);
    deleteSessionIndex(FR.sessionId);
    dispute(pid);
    expect(entry(s.runId)).toMatchObject({ status: "needs-decision", pending_resolution: { id: pid, escalated: `${pid} disputed: ${COUNTER}` } });
    expect(entry(s.runId).settled ?? null).toBeNull();
  });

  it("a proposer that cannot be reached escalates at once", () => {
    const s = fixture();
    const pid = frProposes(s);
    const send = s.host.handlers.peckboard_orchestrate_send;
    s.host.handlers.peckboard_orchestrate_send = (input: any) => {
      if (input.session_id === FR.sessionId) throw new Error("session not found");
      return send(input);
    };
    dispute(pid);
    expect(entry(s.runId).status).toBe("needs-decision");
  });

  it("the run neither closes nor starts its final review while a dispute is open; it does once the owner decides", () => {
    const s = fixture();
    const pid = frProposes(s);
    dispute(pid);
    ok("sbr_ledger_update", { run_id: s.runId, ledger_id: "SB-F011", status: "needs-decision", note: "owner call" }, FR);
    post("/room/decide", { id: s.runId, ledger_id: "SB-F011", status: "fixed", note: "I redrew it" });
    page("/state");
    expect(reviews(s.runId).some((r) => r.kind === "final")).toBe(false);
    const reasons = closingReasons({ kind: "final", status: "done" }, [], Object.values(getLedger(s.runId).entries)).join(" ");
    expect(reasons).toContain(`${ID} open (${pid} disputed)`);
    expect(reasons).toContain("for the originating reviewer's agreement or the owner's decision");
    expect(post("/room/decide", { id: s.runId, ledger_id: ID, status: "fixed", note: "I repainted the jacket blue" }).status).toBe(200);
    expect(entry(s.runId)).toMatchObject({ status: "fixed", pending_resolution: null, settled: { kind: "owner" } });
    page("/state");
    expect(closingReasons({ kind: "final", status: "done" }, [], Object.values(getLedger(s.runId).entries))).toEqual([]);
    expect(reviews(s.runId).some((r) => r.kind === "final")).toBe(true);
  });

  it("the proposer is named by its role's display name, not its id", () => {
    const s = fixture();
    frProposes(s);
    expect(entry(s.runId).pending_resolution!.proposer.via).toBe("the findings reviewer");
    expect(sentTo(s.host, CH).pop()).toContain("the findings reviewer proposes to set it resolved-by-evidence");
  });
});